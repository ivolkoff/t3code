import type { EventHookRun } from "@t3tools/contracts/eventHooks";

import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";

const formatDuration = (ms: number, resolve: MessageResolver) =>
  ms < 1_000
    ? resolve(msg({ context: "milliseconds, abbreviated" })`${{ ms }} ms`)
    : resolve(msg({ context: "seconds, abbreviated" })`${{ seconds: (ms / 1_000).toFixed(1) }} s`);

/** `nowMinute` is `useNowMinute()`: UTC truncated to the minute, without a zone suffix. */
export function eventHookRunStatus(
  run: EventHookRun,
  nowMinute: string,
  resolve: MessageResolver = mSource,
) {
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const { outcome } = run;
  const result =
    outcome._tag === "TimedOut"
      ? resolve(msg("Timed out after 30 s"))
      : outcome._tag === "SpawnFailed"
        ? resolve(msg({ context: "a hook command did not start" })`Failed to start`)
        : `${outcome.code === null ? resolve(msg({ context: "process was killed" })`Killed`) : resolve(msg({ context: "process exit code" })`exit ${{ code: outcome.code }}`)} · ${formatDuration(run.durationMs, resolve)}`;
  const parts = [
    run.test ? resolve(msg({ context: "a test run of a hook" })`Test`) : null,
    result,
    formatRelativeTimeLabel(run.startedAt, resolve, nowMs),
  ];
  return {
    label: parts.filter(Boolean).join(" · "),
    dot: outcome._tag === "Exited" && outcome.code === 0 ? "bg-success" : "bg-destructive",
  };
}
