import { createHash } from "node:crypto";
import type { BackgroundWork, SessionUpdate } from "acp-sdk-preview/experimental/v2";
import { z } from "zod";
import { belongsTo, toolOutcome, type ToolOutcome } from "./tool-outcome.js";

export const jobs = z
  .array(
    z.object({
      jobId: z.string().min(1),
      toolCallId: z.string().min(1),
      name: z.enum(["bash", "eval", "task"]),
      process: z.boolean().optional(),
      exitStatus: z.object({ exitCode: z.number().int().optional() }).optional(),
      status: z.enum(["running", "completed", "cancelled", "failed"]),
    }),
  )
  .optional();
type Snapshot = z.infer<typeof jobs>;
// OMP may build the job slug from shell arguments. Never use that slug as a public id.
export const terminalIdFor = (toolCallId: string, jobId: string) =>
  "bash:" +
  createHash("sha256")
    .update(JSON.stringify([toolCallId, jobId]))
    .digest("base64url");

/** A missing job list has no negative information. Only a terminal job row
 * can finish a previously advertised tool. */
export class Background {
  private readonly live = new Map<string, string>();
  private readonly outcomes = new Map<string, "failed" | "cancelled">();
  private readonly inlineTasks = new Set<string>();
  private readonly batches = new Map<string, { group: Set<string>; outcome: ToolOutcome }>();
  private readonly kinds = new Map<string, string>();
  private remember(toolCallId: string, name: string) {
    const prior = this.kinds.get(toolCallId);
    if (prior && prior !== name) throw new Error("Contradictory tool identity");
    this.kinds.set(toolCallId, name);
  }
  private readonly terminals = new Map<string, string>();
  private known = false;

  // Detached jobs may finish while task.batch is still awaiting its blocking
  // subset. Their snapshot alone cannot close the shared tool.
  inline(update: SessionUpdate): SessionUpdate {
    if (update.sessionUpdate !== "tool_call_update" || typeof update.toolCallId !== "string" || !update.status)
      return update;
    const { toolCallId, status } = update;
    if (typeof update.name === "string" && ["task", "bash", "eval"].includes(update.name))
      this.remember(toolCallId, update.name);
    if (status === "in_progress" && update.name === "task") this.inlineTasks.add(toolCallId);
    if (status === "in_progress" || !this.inlineTasks.delete(toolCallId)) return update;
    const prior = this.outcomes.get(toolCallId);
    this.outcomes.delete(toolCallId);
    for (const [jobId, owner] of this.live) if (owner === toolCallId) this.live.delete(jobId);
    return prior && status !== "failed" ? { ...update, status: prior } : update;
  }

  detach(toolCallId: string, outcome: ToolOutcome) {
    const { jobId, jobIds } = outcome.job!.async;
    const group = new Set(jobIds ?? [jobId!]);
    if (this.kinds.get(toolCallId) === "task") this.batches.set(toolCallId, { group, outcome });
    for (const id of group) this.promote(id, toolCallId);
  }

  report(toolCallId: string, details: unknown) {
    const batch = this.batches.get(toolCallId);
    if (!batch) return;
    const next = toolOutcome("task", undefined, details, batch.outcome.inlineFailed);
    if (!belongsTo(batch.group, next.job)) return;
    batch.outcome = next;
  }

  promote(jobId: string, toolCallId: string) {
    const prior = this.live.get(jobId);
    if (prior && prior !== toolCallId) throw new Error("Contradictory job identity");
    this.inlineTasks.delete(toolCallId);
    this.live.set(jobId, toolCallId);
    // The transfer proves identity. Only a full snapshot proves inventory.
    this.known = false;
  }

  get inventory(): BackgroundWork[] | undefined {
    if (!this.known) return;
    const tools = new Set<string>();
    const inventory: BackgroundWork[] = [];
    for (const [jobId, toolCallId] of this.live) {
      const terminalId = this.terminals.get(jobId);
      if (terminalId) inventory.push({ type: "terminal", terminalId });
      else if (!tools.has(toolCallId)) {
        tools.add(toolCallId);
        inventory.push({ type: "tool_call", toolCallId });
      }
    }
    return inventory;
  }

  reconcile(rows: Snapshot, refresh = false): SessionUpdate[] {
    this.known = rows !== undefined;
    if (!rows) return [];
    const updates: SessionUpdate[] = [];
    const visited = new Set<string>();
    const previous = new Set(this.live.values());
    const names = new Map<string, string>();
    for (const row of rows) {
      const { jobId, toolCallId, name, status } = row;
      const active = this.live.get(jobId);
      if (visited.has(jobId) || (active && active !== toolCallId)) throw new Error("Contradictory job identity");
      this.remember(toolCallId, name);
      names.set(toolCallId, name);
      visited.add(jobId);
      if (name === "bash") {
        if (!row.process) {
          if (active || status === "running") this.known = false;
          continue;
        }
        const terminalId = terminalIdFor(toolCallId, jobId);
        if (!row.exitStatus) {
          if (!this.terminals.has(jobId) || refresh) {
            updates.push({ sessionUpdate: "terminal_update", terminalId });
            updates.push({
              sessionUpdate: "tool_call_update",
              toolCallId,
              name,
              title: name,
              status: "in_progress",
              content: [{ type: "terminal", terminalId }],
            });
          }
          this.terminals.set(jobId, terminalId);
          this.live.set(jobId, toolCallId);
          continue;
        }
        if (status === "running") throw new Error("Conflicting terminal exit");
        if (active) {
          updates.push({ sessionUpdate: "terminal_update", terminalId, exitStatus: row.exitStatus });
          if (!this.terminals.has(jobId))
            updates.push({
              sessionUpdate: "tool_call_update",
              toolCallId,
              content: [{ type: "terminal", terminalId }],
            });
          this.terminals.delete(jobId);
        }
      } else if (this.terminals.has(jobId) || row.process || row.exitStatus) throw new Error("Changed job kind");
      if (status === "running") {
        this.live.set(jobId, toolCallId);
      } else if (active) {
        this.live.delete(jobId);
      }
    }
    if ([...this.live.keys()].some((id) => !visited.has(id))) this.known = false;
    // A single task call can fan out to multiple jobs. Do not end the shared
    // call when the first sibling finishes, or forget a failed sibling.
    const current = new Set(this.live.values());
    for (const { toolCallId, status } of rows) {
      if (!previous.has(toolCallId) && !current.has(toolCallId) && !this.inlineTasks.has(toolCallId)) continue;
      if (names.get(toolCallId) === "bash" && current.has(toolCallId)) continue;
      if (status === "failed" || (status === "cancelled" && !this.outcomes.has(toolCallId)))
        this.outcomes.set(toolCallId, status);
    }
    for (const [toolCallId, name] of names) {
      if (this.inlineTasks.has(toolCallId)) continue;
      if (current.has(toolCallId)) {
        if (name !== "bash" && (!previous.has(toolCallId) || refresh))
          updates.push({ sessionUpdate: "tool_call_update", toolCallId, name, title: name, status: "in_progress" });
      } else if (previous.has(toolCallId)) {
        const batch = this.batches.get(toolCallId)?.outcome;
        this.batches.delete(toolCallId);
        const evidence = batch?.status === "running" ? batch.pendingFailure : batch?.status;
        const manager = this.outcomes.get(toolCallId);
        // The manager retains past attempts. A correlated aggregate from the
        // native task already accounts for the latest wake of every member.
        const status = batch?.inlineFailed
          ? "failed"
          : batch?.status === "running" && manager === "failed"
            ? "failed"
            : (evidence ?? manager ?? "completed");
        updates.push({
          sessionUpdate: "tool_call_update",
          toolCallId,
          status,
        });
        this.outcomes.delete(toolCallId);
      }
    }
    return updates;
  }
}
