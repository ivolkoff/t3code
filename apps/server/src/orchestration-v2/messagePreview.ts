import {
  MessagePreviewError,
  type MessageRef,
  type MessagePreview,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import { CommandId, type ThreadId, type RunId } from "@t3tools/contracts/baseSchemas";

import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerThreadRelay from "../peer/PeerThreadRelay.ts";
import { withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { conversationMessage } from "./messageReference.ts";

const clipped = (value: string, limit: number) =>
  withoutWebhookUrlToken(value)
    .slice(0, limit)
    .replace(/[\uD800-\uDBFF]$/, "");
const unavailable = () => new MessagePreviewError({ reason: "unavailable" });

export const localMessagePreview = Effect.fn("ThreadManagement.localMessagePreview")(function* ({
  threadId,
  itemId,
}: Pick<MessageRef, "threadId" | "itemId">) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
  if (!shell || shell.deletedAt !== null) return yield* unavailable();
  const { items } = yield* threads
    .getTimelinePage(threadId, { itemId, limit: 1, view: "conversation" })
    .pipe(Effect.mapError(unavailable));
  const message = items[0] && conversationMessage(items[0]);
  if (!message) return yield* unavailable();
  return {
    title: clipped(shell.title, 200),
    author: message.author,
    timestamp: message.timestamp,
    opening: clipped(message.text, 300),
    attachmentOnly: message.attachmentOnly,
  } satisfies MessagePreview;
});

export const getMessagePreview = Effect.fn("ThreadManagement.getMessagePreview")(function* (
  ref: MessageRef,
) {
  const server = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  if (server._tag === "None") return yield* unavailable();
  if (ref.environmentId === (yield* server.value.getEnvironmentId))
    return yield* localMessagePreview(ref);
  const relay = yield* Effect.serviceOption(PeerThreadRelay.PeerThreadRelay);
  if (relay._tag === "None") return yield* unavailable();
  return yield* relay.value.messagePreview(ref).pipe(
    Effect.mapError(
      ({ reason }) =>
        new MessagePreviewError({
          reason:
            reason === "incompatible"
              ? reason
              : reason === "unreachable"
                ? "offline"
                : reason === "thread_not_found"
                  ? "unavailable"
                  : "not-linked",
        }),
    ),
  );
});

export const verifyMessageReferences = Effect.fn("ThreadMessageIntake.verifyMessageReferences")(
  function* (
    message:
      | { readonly text: string; readonly context?: OrchestrationMessageContext | undefined }
      | undefined,
    commandId: CommandId,
    edit?: { threadId: ThreadId; runId: RunId },
    launchCreatedRun?: (id: CommandId) => Effect.Effect<boolean>,
  ) {
    if (!message) return;
    const records = (message.context?.records ?? []).filter(
      (r) => r.kind === "message" && "ref" in r,
    );
    if (!records.length && !message.text.includes("t3-context://v1/message/")) return;
    const threads = yield* ThreadManagement.ThreadManagementService;
    if (yield* threads.hasReceipt(commandId)) {
      if (
        !launchCreatedRun ||
        (yield* launchCreatedRun(commandId)) ||
        (yield* threads.hasReceipt(CommandId.make(`${commandId}:initial-message`)))
      )
        return;
    }
    const refs = collectComposerContextReferences(message.text).filter((r) => r.kind === "message");
    if (refs.some((r) => !records.some((record) => record.contextId === r.contextId)))
      return yield* unavailable();
    let original: OrchestrationMessageContext | undefined;
    if (edit && records.length) {
      const { runs } = yield* threads
        .getThreadRecords(edit.threadId, ["runs"], { runIds: [edit.runId] })
        .pipe(Effect.mapError(unavailable));
      const run = runs.find((r) => r.id === edit.runId && r.status === "queued");
      if (run)
        original = (yield* threads
          .getMessagesById(edit.threadId, [run.userMessageId])
          .pipe(Effect.mapError(unavailable))).get(run.userMessageId)?.context;
    }
    for (const record of records) {
      if (!("ref" in record) || !refs.some((r) => r.contextId === record.contextId))
        return yield* unavailable();
      const link = parseThreadLinkHref(record.href);
      if (
        !link ||
        link.environmentId !== record.ref.environmentId ||
        link.threadId !== record.ref.threadId ||
        link.itemId !== record.ref.itemId
      )
        return yield* unavailable();
      if (original?.records.some((old) => Equal.equals(old, record))) continue;
      const preview = yield* getMessagePreview(record.ref);
      if (!Equal.equals(preview, record.preview))
        return yield* new MessagePreviewError({ reason: "changed" });
    }
  },
);
