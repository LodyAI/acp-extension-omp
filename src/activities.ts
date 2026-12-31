import { randomUUID } from "node:crypto";
import type * as acp from "@agentclientprotocol/sdk";
import type { LodyActivityMeta } from "acp-extension-core";
import { z } from "zod";

const action = z.enum(["context-full", "remote", "handoff", "shake", "spotlight", "smolscan", "snapcompact"]);
const count = z.number().int().nonnegative();
const compactionEnd = {
  aborted: z.boolean(),
  skipped: z.boolean().optional(),
  errorMessage: z.string().optional(),
  result: z.object({ tokensBefore: count }).optional(),
};
export const activityFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("auto_compaction_start"), action, reason: z.enum(["threshold", "overflow", "idle", "incomplete"]) }),
  z.object({ type: z.literal("auto_compaction_end"), action, willRetry: z.boolean(), ...compactionEnd }),
  z.object({ type: z.literal("manual_compaction_start"), mode: z.string().optional() }),
  z.object({ type: z.literal("manual_compaction_end"), ...compactionEnd }),
  // Stock OMP emits fractional backoff jitter even though its table calls delayMs an integer.
  z.object({ type: z.literal("auto_retry_start"), attempt: count.positive(), maxAttempts: count, delayMs: z.number().nonnegative(), errorMessage: z.string() }),
  z.object({ type: z.literal("auto_retry_end"), attempt: count.positive(), success: z.boolean(), finalError: z.string().optional() }),
]);

type ActivityKey = z.infer<typeof action> | "manual" | "retry";
type Activity = { toolCallId: string; meta: LodyActivityMeta };

/** A single root prompt owns these pairs, including while it waits for session_settled. */
export class OmpActivities {
  private readonly open = new Map<ActivityKey, Activity>();
  private settled = false;

  constructor(private readonly send: (update: acp.SessionNotification["update"]) => void) {}

  accept(frame: Record<string, unknown>): void {
    if (this.settled || typeof frame.type !== "string" || !/^(?:auto_retry|(?:auto|manual)_compaction)_/.test(frame.type)) return;
    const parsed = activityFrame.safeParse(frame);
    if (!parsed.success) return;
    const event = parsed.data;
    switch (event.type) {
      case "auto_retry_start":
        // OMP can restart attempt numbering on model changes and emits only one end.
        return this.start("retry");
      case "auto_retry_end":
        return this.end("retry", event.success ? undefined : event.finalError === "Retry cancelled" ? "cancelled" : "retry_failed");
      case "auto_compaction_start":
        return this.start(event.action);
      case "manual_compaction_start":
        return this.start("manual");
      case "auto_compaction_end":
      case "manual_compaction_end": {
        // A skipped action can include a diagnostic. Shake/spotlight can succeed without a summary.
        let reason: string | undefined;
        if (event.aborted) reason = "cancelled";
        else if (!event.skipped && event.errorMessage !== undefined) reason = "compaction_failed";
        else if (event.type === "manual_compaction_end" && !event.skipped && !event.result) reason = "interrupted";
        const tokens = reason || event.skipped ? undefined : event.result?.tokensBefore;
        return this.end(event.type === "manual_compaction_end" ? "manual" : event.action, reason, tokens);
      }
    }
  }

  get manualRunning(): boolean {
    return this.open.has("manual");
  }

  settle(cancelled: boolean): void {
    this.settled = true;
    for (const key of this.open.keys()) this.end(key, cancelled ? "cancelled" : "interrupted");
  }

  private start(key: ActivityKey): void {
    if (this.open.has(key)) return;
    const toolCallId = `omp-activity-${randomUUID()}`;
    const kind = key === "retry" ? "retry" : "context_compaction";
    const meta: LodyActivityMeta = { version: 1, kind, automatic: key !== "manual" };
    this.open.set(key, { toolCallId, meta });
    this.send({
      sessionUpdate: "tool_call", toolCallId, status: "in_progress",
      title: kind === "retry" ? "Retry" : "Compact context", kind: "other",
      _meta: { lody: { activity: meta } },
    });
  }

  private end(key: ActivityKey, failureReason?: string, usedTokensBefore?: number): void {
    const entry = this.open.get(key);
    if (!entry) return;
    this.open.delete(key);
    const activity: LodyActivityMeta = { ...entry.meta };
    if (failureReason) activity.failureReason = failureReason;
    if (usedTokensBefore !== undefined) activity.usedTokensBefore = usedTokensBefore;
    this.send({
      sessionUpdate: "tool_call_update", toolCallId: entry.toolCallId, status: failureReason ? "failed" : "completed",
      _meta: { lody: { activity } },
    });
  }
}
