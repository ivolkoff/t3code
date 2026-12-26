import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import {
  OrchestrationV2ThreadLaunchError,
  OrchestrationV2DispatchCommandError,
} from "@t3tools/contracts/orchestrationV2";
import { MessagePreviewError } from "@t3tools/contracts/composerContext";

import * as Schema from "effect/Schema";

const isOrchestrationDispatchCommandError = Schema.is(OrchestrationDispatchCommandError);
const isOrchestrationV2ThreadLaunchError = Schema.is(OrchestrationV2ThreadLaunchError);

export function wasBootstrapThreadDeleted(error: unknown): boolean {
  return (
    isOrchestrationDispatchCommandError(error) && error.bootstrapThreadDisposition === "deleted"
  );
}

export function wasBootstrapThreadNotCreated(error: unknown): boolean {
  return (
    isOrchestrationDispatchCommandError(error) && error.bootstrapThreadDisposition === "not-created"
  );
}

const isMessagePreviewError = Schema.is(MessagePreviewError);
const isDispatchError = Schema.is(OrchestrationV2DispatchCommandError);
export function messageReferenceError(error: unknown) {
  if (isMessagePreviewError(error)) return error.reason;
  return isDispatchError(error) || isOrchestrationV2ThreadLaunchError(error)
    ? error.messageReferenceError
    : undefined;
}
export function wasLaunchThreadIdTaken(error: unknown): boolean {
  return isOrchestrationV2ThreadLaunchError(error) && error.threadIdTaken === true;
}
