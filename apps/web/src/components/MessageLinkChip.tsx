import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MessageContextRecord } from "@t3tools/contracts/composerContext";

import { hostedMessageLink } from "@t3tools/shared/threadLinks";
import { messageReferenceError } from "@t3tools/client-runtime/errors";
import { restoreMessageLinks } from "@t3tools/client-runtime/thread-reference";
import { useAtomValue } from "@effect/atom-react";
import { openAssistantCitation, useSideChatParentId } from "../lib/assistantCitationNavigation";
import { useConnectedEnvironmentIds } from "../state/environments";
import { useLinkedEnvironments } from "../state/peerLinks";
import { Link, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect } from "react";
import { type ComposerThreadTarget, useComposerDraftStore } from "../composerDraftStore";
import { orchestrationEnvironment } from "../state/orchestration";
import { toastManager } from "./ui/toast";
import { useEnvironmentQuery } from "../state/query";
import { environmentServerConfigsAtom } from "../state/server";

export function DraftMessagePreview({
  record,
  target,
  environmentId,
}: {
  record: MessageContextRecord;
  target: ComposerThreadTarget;
  environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const supported = useAtomValue(environmentServerConfigsAtom).get(
    environmentId,
  )?.messageReferences;
  const { data, isSuccess, isPending, error, failure, refresh } = useEnvironmentQuery(
    supported
      ? orchestrationEnvironment.messagePreview({ environmentId, input: record.ref })
      : null,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- сохраняем ответ сервера в черновике, которому принадлежит запрос
  useEffect(() => {
    if (messageReferenceError(failure) === "incompatible") {
      const store = useComposerDraftStore.getState();
      const draft = store.getComposerDraft(target);
      if (draft?.threadContexts.includes(record)) {
        store.setPrompt(target, restoreMessageLinks(draft.prompt, [record]));
        store.setThreadContexts(
          target,
          draft.threadContexts.filter((r) => r !== record),
        );
        toastManager.add({
          type: "warning",
          title: gt`Message preview unavailable. Retry or remove the link.`,
        });
      }
      return;
    }
    if (data && isSuccess && !isPending)
      useComposerDraftStore.getState().setMessagePreview(target, record, data);
  }, [data, isSuccess, isPending, record, target, failure, gt]);
  return error ? (
    <button
      type="button"
      className="text-xs text-destructive"
      onClick={refresh}
    >{gt`Retry`}</button>
  ) : null;
}

export function MessageLinkChip({
  record,
  via,
}: {
  record: MessageContextRecord;
  via?: EnvironmentId | null | undefined;
}) {
  const gt = useGT();
  const { preview, ref } = record;
  const navigate = useNavigate();
  const parentThreadId = useSideChatParentId(ref);
  const connected = useConnectedEnvironmentIds().includes(ref.environmentId);
  const linked = useLinkedEnvironments(
    !connected && via && via !== ref.environmentId ? via : null,
    ref.environmentId,
  ).has(ref.environmentId);
  const opening = preview?.attachmentOnly ? gt`Attachment` : preview?.opening;
  const author = preview?.author === "User" ? gt`User` : gt`Agent`;
  return (
    <Link
      to="/$environmentId/$threadId"
      params={{ environmentId: ref.environmentId, threadId: ref.threadId }}
      search={{ item: ref.itemId }}
      onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
          return;
        event.preventDefault();
        if (linked && via) {
          void navigate({
            to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
            params: {
              viaEnvironmentId: via,
              linkedEnvironmentId: ref.environmentId,
              linkedThreadId: ref.threadId,
            },
            search: { item: ref.itemId },
          });
          return;
        }
        openAssistantCitation(navigate, ref, parentThreadId);
      }}
      data-markdown-copy={hostedMessageLink(ref)}
      className="inline-flex max-w-full flex-col rounded-md border border-border bg-muted/50 px-2 py-1 align-middle text-xs no-underline hover:bg-muted"
      title={opening}
      draggable={false}
    >
      {preview ? (
        <>
          <span className="truncate font-medium">
            {preview.title} · {author} ·{" "}
            {new Date(preview.timestamp).toLocaleTimeString([], {
              hour: "2-digit",
              minute: "2-digit",
            })}
          </span>
          <span className="line-clamp-2 whitespace-normal text-muted-foreground">{opening}</span>
        </>
      ) : (
        gt`Message link`
      )}
    </Link>
  );
}
