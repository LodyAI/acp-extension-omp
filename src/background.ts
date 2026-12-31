import { randomUUID } from "node:crypto";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import type { LodyTaskMeta } from "acp-extension-core";
import { z } from "zod";

const id = z.string().refine((value) => !!value.trim());
const tool = z.enum(["bash", "eval"]);
const owner = z.object({ toolName: tool, toolCallId: id });
const job = z.object({
  type: tool, jobId: id, state: z.enum(["running", "completed", "failed", "cancelled"]),
  jobIds: z.never().optional(),
});
const result = z.object({
  details: z.object({ async: job }), content: z.array(z.unknown()).optional(), isError: z.boolean().optional(),
});
const text = z.object({ type: z.literal("text"), text: z.string() });
type Snapshot = { native: z.infer<typeof job>; summary?: string };
type Call = {
  tool: z.infer<typeof tool>;
  early?: Map<string, Snapshot>;
  suppressed?: boolean;
  detached?: { jobId: string; task: LodyTaskMeta };
};

function snapshot(raw: unknown): Snapshot | undefined {
  const data = result.safeParse(raw).data;
  if (!data) return;
  const native = data.details.async;
  // Failed and cancelled updates can carry an exception string in the text slot.
  if (native.state === "failed" || native.state === "cancelled") return { native };
  if (data.isError) return;
  const blocks = data.content?.flatMap((block) => {
    const item = text.safeParse(block).data;
    return item ? [item.text] : [];
  });
  return { native, summary: blocks?.length ? blocks.join("\n") : undefined };
}

/** Only a returning tool can prove that OMP moved its job into the background. */
export class OmpBackground {
  private readonly calls = new Map<string, Call>();

  constructor(
    private readonly sessionId: string,
    private readonly seen: Set<string>,
    private readonly jobs: Set<string>,
    private readonly send: (notification: SessionNotification) => void,
  ) {}

  // Parent settlement retires foreground candidates, never a detached job.
  settle(): void {
    for (const [key, call] of this.calls) {
      if (!call.detached) this.calls.delete(key);
      else call.suppressed = true;
    }
  }

  get wakeCount(): number {
    let count = 0;
    for (const call of this.calls.values()) if (call.detached && !call.suppressed) count++;
    return count;
  }

  observe(frame: Record<string, unknown>, allowStart: boolean): void {
    const first = frame.type === "tool_execution_start";
    const returning = frame.type === "tool_execution_end";
    if (!first && !returning && frame.type !== "tool_execution_update") return;
    if ("parentToolCallId" in frame || "subagentId" in frame || "parentTaskId" in frame) return;
    const parsed = owner.safeParse(frame);
    if (!parsed.success) return;
    const { toolName, toolCallId } = parsed.data;
    if (first) {
      // A late update lacks an activation ID. Never reassign a reused native call.
      if (this.seen.has(toolCallId)) {
        // A detached call still has a precise tool + job identity. Preserve its terminal.
        if (!this.calls.get(toolCallId)?.detached) this.calls.delete(toolCallId);
      } else if (allowStart) this.calls.set(toolCallId, { tool: toolName });
      this.seen.add(toolCallId);
      return;
    }
    const call = this.calls.get(toolCallId);
    if (!call || toolName !== call.tool) return;
    const next = snapshot(returning ? frame.result : frame.partialResult);
    if (!returning) {
      if (!next || next.native.type !== toolName) return;
      if (call.detached) return this.update(toolCallId, call, next);
      // The detached preview can already be stale when its tool result arrives.
      // Keep only the latest public output and first terminal for each candidate.
      const early = call.early ??= new Map();
      const prior = early.get(next.native.jobId);
      if (!prior || prior.native.state === "running") {
        early.set(next.native.jobId, { native: next.native, summary: next.summary ?? prior?.summary });
      }
      return;
    }
    if (call.detached) return;
    if (!next || next.native.type !== toolName || next.native.state !== "running" ||
      (frame.isError !== undefined && frame.isError !== false) || this.jobs.has(next.native.jobId)) {
      this.calls.delete(toolCallId);
      return;
    }
    this.jobs.add(next.native.jobId);
    const task: LodyTaskMeta = {
      version: 1, taskId: randomUUID(), kind: "background", status: "in_progress",
      actor: toolName, description: `Background ${toolName}`, startedAtEpochSeconds: Date.now() / 1000,
      ...(next.summary === undefined ? {} : { summary: next.summary }),
    };
    call.detached = { jobId: next.native.jobId, task };
    this.publish(task, true);
    const early = call.early?.get(next.native.jobId);
    call.early = undefined;
    if (early) this.update(toolCallId, call, early);
  }

  private update(key: string, call: Call, { native, summary }: Snapshot): void {
    const live = call.detached;
    if (!live || live.jobId !== native.jobId) return;
    const task = { ...live.task };
    if (native.state !== "running") {
      this.calls.delete(key);
      task.status = native.state === "completed" ? "completed" : "failed";
      task.endedAtEpochSeconds = Math.max(task.startedAtEpochSeconds!, Date.now() / 1000);
      if (native.state === "failed") task.error = "Background task failed";
      if (native.state === "cancelled") task.error = "Cancelled";
    } else if (summary === undefined || summary === task.summary) return;
    if (summary !== undefined) task.summary = summary;
    live.task = task;
    this.publish(task, false);
  }

  private publish(task: LodyTaskMeta, first: boolean): void {
    const fields = { toolCallId: task.taskId, status: task.status, _meta: { lody: { task } } };
    this.send({ sessionId: this.sessionId, update: first
      ? { ...fields, sessionUpdate: "tool_call", title: task.description!, kind: "execute" }
      : { ...fields, sessionUpdate: "tool_call_update" } });
  }
}
