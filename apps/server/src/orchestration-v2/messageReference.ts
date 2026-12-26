import { isAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";

import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import { withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";

export function conversationMessage({ item }: OrchestrationV2ProjectedTurnItem) {
  if (item.status === "pending") return null;
  if (item.type === "user_message" && (item.idleCompaction || item.createdBy === "system"))
    return null;
  if (item.type === "assistant_message" && item.streaming) return null;
  const message =
    item.type === "user_message" || item.type === "assistant_message" ? item : undefined;
  const text =
    message?.text ??
    (item.type === "dynamic_tool" && item.status === "completed"
      ? sentMessageFromToolItem(item)
      : undefined);
  if (text === undefined || (!text.trim() && !message?.attachments?.length)) return null;
  const attachmentOnly =
    !text.trim() ||
    (item.type === "user_message" &&
      !!item.attachments?.length &&
      isAttachmentOnlyBootstrapPrompt(text));
  return {
    author: item.type === "user_message" && item.createdBy === "user" ? "User" : "Agent",
    timestamp: DateTime.formatIso(
      item.type === "user_message" ? (item.startedAt ?? item.updatedAt) : item.updatedAt,
    ),
    text: attachmentOnly ? "" : withoutWebhookUrlToken(text),
    attachmentOnly,
  };
}
