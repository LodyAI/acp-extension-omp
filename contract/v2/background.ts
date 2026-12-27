import type { BackgroundWork, SessionUpdate } from "acp-sdk-preview/experimental/v2";
import { z } from "zod";

export const jobs = z
  .array(
    z.object({
      jobId: z.string().min(1),
      toolCallId: z.string().min(1),
      name: z.enum(["bash", "eval"]),
      status: z.enum(["running", "completed", "cancelled", "failed"]),
    }),
  )
  .optional();
type Snapshot = z.infer<typeof jobs>;

/** A missing job list has no negative information. Only a terminal job row
 * can finish a previously advertised tool. */
export class Background {
  private readonly live = new Map<string, string>();
  private known = false;

  promote(jobId: string, toolCallId: string) {
    const prior = this.live.get(jobId);
    if (prior && prior !== toolCallId) throw new Error("Contradictory job identity");
    this.live.set(jobId, toolCallId);
    // The transfer proves identity. Only a full snapshot proves inventory.
    this.known = false;
  }

  get inventory(): BackgroundWork[] | undefined {
    if (!this.known) return;
    return [...this.live.values()].map((toolCallId) => ({ type: "tool_call", toolCallId }));
  }

  reconcile(rows: Snapshot, refresh = false): SessionUpdate[] {
    this.known = rows !== undefined;
    if (!rows) return [];
    const updates: SessionUpdate[] = [];
    const visited = new Set<string>();
    for (const row of rows) {
      const { jobId, toolCallId, name, status } = row;
      const active = this.live.get(jobId);
      if (visited.has(jobId) || (active && active !== toolCallId)) throw new Error("Contradictory job identity");
      visited.add(jobId);
      if (status === "running") {
        this.live.set(jobId, toolCallId);
        if (!active || refresh)
          updates.push({
            sessionUpdate: "tool_call_update",
            toolCallId,
            title: name,
            name,
            status: "in_progress",
          });
      } else if (active) {
        this.live.delete(jobId);
        updates.push({ sessionUpdate: "tool_call_update", toolCallId, status });
      }
    }
    if ([...this.live.keys()].some((id) => !visited.has(id))) this.known = false;
    return updates;
  }
}
