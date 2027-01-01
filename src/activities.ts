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

/** One native sequence feeds both session activity and the prompt's tool notifications. */
export class OmpRetrySequence {
  private open?: { attempt: number; owner?: OmpActivities };
  private lost = false;

  accept(frame: Record<string, unknown>, owner?: OmpActivities): boolean {
    if (this.lost) return false;
    const event = activityFrame.safeParse(frame).data;
    if (event?.type === "auto_retry_start") {
      // Attempt numbering can restart on model changes. Only a single end is emitted.
      if (this.open && this.open.owner !== owner) {
        this.abandon();
        return false;
      }
      this.open = { owner, attempt: event.attempt };
      return true;
    }
    if (event?.type !== "auto_retry_end" || !this.open ||
      this.open.attempt !== event.attempt || this.open.owner !== owner) return false;
    this.open = undefined;
    return true;
  }

  abandon(): void {
    // An unpaired end carries no cross-prompt ID. It can collide with any future attempt.
    if (!this.open) return;
    this.lost = true;
    this.open = undefined;
  }
}

/** A single root prompt owns these pairs, including while it waits for session_settled. */
export class OmpActivities {
  private readonly open = new Map<ActivityKey, Activity>();
  private settled = false;
  private late?: { done: Promise<void>; release(): void; lost(): void };

  constructor(private readonly send: (update: acp.SessionNotification["update"]) => void) {}

  accept(frame: Record<string, unknown>): void {
    if (this.settled && !(this.late && frame.type === "auto_retry_end")) return;
    if (typeof frame.type !== "string" || !/^(?:auto_retry|(?:auto|manual)_compaction)_/.test(frame.type)) return;
    const parsed = activityFrame.safeParse(frame);
    if (!parsed.success) return;
    const event = parsed.data;
    switch (event.type) {
      case "auto_retry_start":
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

  get retryDrain(): Promise<void> | undefined {
    return this.late?.done;
  }

  settle(cancelled: boolean, onRetryLost?: () => void): void {
    if (this.settled) {
      if (!onRetryLost) this.interruptRetry();
      return;
    }
    this.settled = true;
    // OMP can persist retry annotations after the successful prompt has settled.
    if (onRetryLost && this.open.has("retry")) {
      let resolve!: () => void;
      const done = new Promise<void>((finish) => { resolve = finish; });
      const timer = setTimeout(() => this.interruptRetry(), 2_000);
      this.late = { done, release: () => { clearTimeout(timer); resolve(); }, lost: onRetryLost };
    }
    for (const key of this.open.keys()) {
      if (key !== "retry" || !this.late) this.end(key, cancelled ? "cancelled" : "interrupted");
    }
  }

  interruptRetry(): void {
    if (!this.late) return;
    this.late.lost();
    this.end("retry", "interrupted");
  }

  dispose(): void {
    this.late?.release();
    this.late = undefined;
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
    if (key === "retry") this.dispose();
    const activity: LodyActivityMeta = { ...entry.meta };
    if (failureReason) activity.failureReason = failureReason;
    if (usedTokensBefore !== undefined) activity.usedTokensBefore = usedTokensBefore;
    this.send({
      sessionUpdate: "tool_call_update", toolCallId: entry.toolCallId, status: failureReason ? "failed" : "completed",
      _meta: { lody: { activity } },
    });
  }
}
