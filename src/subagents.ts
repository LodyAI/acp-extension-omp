import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import type {
  LodySubagentCancelRequest, LodySubagentCancelResponse, LodySubagentOutputRequest,
  LodySubagentOutputResponse, LodySubagentTask, LodySubagentsListRequest, LodySubagentsListResponse,
  LodyTaskMeta,
} from "acp-extension-core";
import { z } from "zod";
import type { OmpRpcTransport } from "./rpc-transport.js";

const id = z.string().refine((s) => !!s.trim());
const maximumTail = 65_536;
export const listRequest = z.strictObject({ sessionId: id, activeOnly: z.boolean().optional() });
export const cancelRequest = z.strictObject({ sessionId: id, taskId: id, reason: z.string().optional() });
export const outputRequest = z.strictObject({ sessionId: id, taskId: id, tail: z.number().int().positive().max(maximumTail).optional() });
const ownership = z.object({
  id, agent: id, parentToolCallId: id, sessionFile: id.refine(isAbsolute), index: z.number().int().nonnegative(),
});
const lifecycle = ownership.extend({
  status: z.enum(["started", "completed", "failed", "aborted"]), detached: z.boolean().optional(),
  description: z.string().optional(),
});
const roster = z.object({ subagents: z.array(z.object({ id }).passthrough()) });
const member = ownership.extend({ status: z.enum(["running", "pending"]) });
const transcript = z.object({ sessionFile: id, messages: z.array(z.unknown()) });
const message = z.object({ role: z.literal("assistant"), content: z.union([z.string(), z.array(z.unknown())]) });
const textBlock = z.object({ type: z.literal("text"), text: z.string() });

type Owner = z.infer<typeof ownership>;
type Child = {
  owner: Owner;
  task: LodySubagentTask;
  cancelling: boolean;
};

function sameOwner(a: Owner, b: Owner): boolean {
  return a.id === b.id && a.agent === b.agent && a.index === b.index &&
    a.sessionFile === b.sessionFile && a.parentToolCallId === b.parentToolCallId;
}

function tailOf(messages: unknown[], limit: number): string {
  let tail = "";
  for (const raw of messages) {
    const parsed = message.safeParse(raw);
    if (!parsed.success) continue;
    const content = parsed.data.content;
    const text = typeof content === "string" ? content : content.flatMap((block) => {
      const parsed = textBlock.safeParse(block);
      return parsed.success ? [parsed.data.text] : [];
    }).join("");
    // Keep enough UTF-16 code units for at most limit Unicode code points.
    if (text) tail = (tail ? tail + "\n\n" + text : text).slice(-2 * limit);
  }
  return Array.from(tail).slice(-limit).join("");
}

/** One activation of a parent file. Only OMP owns transcript access and cancellation. */
export class OmpSubagents {
  private readonly parents = new Set<string>();
  private readonly children = new Map<string, Child>();
  private readonly rechecks = new Map<Child, Promise<void>>();
  private retired = false;

  constructor(
    private readonly sessionId: string,
    private readonly rpc: Pick<OmpRpcTransport, "request">,
    private readonly seenTaskCalls: Set<string>,
    private readonly verifyRoot: () => Promise<void>,
    private readonly send: (notification: SessionNotification) => void,
  ) {}

  retire(): void {
    this.retired = true;
    this.parents.clear();
    this.children.clear();
    this.rechecks.clear();
  }

  settle(): void {
    this.parents.clear();
  }

  observe(frame: Record<string, unknown>, allowStart: boolean): void {
    if (this.retired) return;
    if (frame.type === "tool_execution_start" && allowStart && frame.toolName === "task" &&
      typeof frame.toolCallId === "string" && frame.toolCallId.trim() && !("parentToolCallId" in frame)) {
      // The task tool can finish before its detached children start.
      if (this.seenTaskCalls.has(frame.toolCallId)) this.parents.delete(frame.toolCallId);
      else {
        this.seenTaskCalls.add(frame.toolCallId);
        this.parents.add(frame.toolCallId);
      }
      return;
    }
    if (frame.type !== "subagent_lifecycle") return;
    const parsed = lifecycle.safeParse(frame.payload);
    if (!parsed.success) return;
    const event = parsed.data;
    if (event.sessionFile === this.sessionId) return;
    const previous = this.children.get(event.id);
    const now = Math.floor(Date.now() / 1000);
    if (event.status === "started") {
      if (previous?.task.status === "running") return;
      if (previous && previous.owner.parentToolCallId === event.parentToolCallId) {
        // A wake can reuse every field of a completed child. A replayed start alone proves nothing.
        if (sameOwner(previous.owner, event) && !this.rechecks.has(previous)) {
          const check = this.running().then((rows) => {
            const current = rows.get(event.id);
            if (this.rechecks.get(previous) === check && this.children.get(event.id) === previous &&
              current && sameOwner(previous.owner, current)) this.start(event, previous, now);
          }, () => { /* No verified roster, no new control authority. */ }).finally(() => {
            if (this.rechecks.get(previous) === check) this.rechecks.delete(previous);
          });
          this.rechecks.set(previous, check);
        }
      } else if (allowStart && this.parents.has(event.parentToolCallId)) {
        this.start(event, previous, now);
      }
      return;
    }
    if (!previous || !sameOwner(previous.owner, event)) return;
    this.rechecks.delete(previous);
    if (previous.task.status !== "running") return;
    previous.task = {
      ...previous.task, status: event.status === "aborted" ? "killed" : event.status,
      endedAtEpochSeconds: Math.max(now, previous.task.startedAtEpochSeconds),
      description: event.description?.trim() || previous.task.description,
    };
    this.publish(previous, false);
    // Match upstream's bound on retained transcript references without evicting live runs.
    const finished = [...this.children.values()].filter((child) => child.task.status !== "running");
    if (finished.length > 256) this.children.delete(finished[0].owner.id);
  }

  private start(event: z.infer<typeof lifecycle>, previous: Child | undefined, now: number): void {
    const sameChild = previous?.owner.sessionFile === event.sessionFile;
    const task: LodySubagentTask = {
      taskId: sameChild ? previous.task.taskId : randomUUID(),
      status: "running", startedAtEpochSeconds: now, endedAtEpochSeconds: null,
      description: event.description?.trim() || event.agent, subagentType: event.agent,
    };
    const child: Child = { owner: event, task, cancelling: false };
    this.children.delete(event.id);
    this.children.set(event.id, child);
    this.publish(child, !sameChild);
  }

  private publish(child: Child, first: boolean): void {
    const { owner, task } = child;
    const status = task.status === "running" ? "in_progress" : task.status === "completed" ? "completed" : "failed";
    const meta: LodyTaskMeta = {
      version: 1, kind: "subagent", status, taskId: task.taskId, parentToolCallId: owner.parentToolCallId,
      actor: owner.agent, description: task.description, startedAtEpochSeconds: task.startedAtEpochSeconds,
      ...(task.endedAtEpochSeconds === null ? {} : { endedAtEpochSeconds: task.endedAtEpochSeconds }),
      ...(task.status === "killed" ? { error: "Cancelled" } : {}),
    };
    const fields = { toolCallId: task.taskId, status: meta.status, _meta: { lody: { task: meta } } };
    this.send({ sessionId: this.sessionId, update: first
      ? { ...fields, sessionUpdate: "tool_call", title: task.description, kind: "other" }
      : { ...fields, sessionUpdate: "tool_call_update" } });
  }

  private assertCurrent(child?: Child): void {
    if (this.retired || (child && (this.children.get(child.owner.id) !== child || this.rechecks.has(child)))) {
      throw new Error("OMP subagent ownership changed");
    }
  }

  private find(taskId: string): Child {
    this.assertCurrent();
    const child = [...this.children.values()].find((item) => item.task.taskId === taskId);
    if (!child) throw new Error("OMP subagent is not bound to this session");
    return child;
  }

  private async running(): Promise<Map<string, Owner>> {
    await this.verifyRoot();
    this.assertCurrent();
    const parsed = roster.safeParse(await this.rpc.request("get_subagents"));
    this.assertCurrent();
    if (!parsed.success) throw new Error("OMP did not return a subagent list");
    const known = new Map<string, Owner>();
    const seen = new Set<string>();
    for (const entry of parsed.data.subagents) {
      if (seen.has(entry.id)) throw new Error("OMP returned conflicting subagents");
      seen.add(entry.id);
      const current = member.safeParse(entry);
      if (current.success) known.set(entry.id, current.data);
    }
    return known;
  }

  async list({ activeOnly }: LodySubagentsListRequest): Promise<LodySubagentsListResponse> {
    if (this.rechecks.size) await Promise.all(this.rechecks.values());
    this.assertCurrent();
    const running = await this.running();
    this.assertCurrent();
    await this.verifyRoot();
    this.assertCurrent();
    const tasks = [];
    for (const child of this.children.values()) {
      const current = running.get(child.owner.id);
      if (child.task.status === "running" ? current && sameOwner(child.owner, current) : !activeOnly) {
        tasks.push({ ...child.task });
      }
    }
    return { tasks };
  }

  async cancel({ taskId }: LodySubagentCancelRequest): Promise<LodySubagentCancelResponse> {
    const child = this.find(taskId);
    if (child.cancelling || child.task.status !== "running") throw new Error("OMP subagent is not cancellable");
    child.cancelling = true;
    let accepted = false;
    try {
      const current = (await this.running()).get(child.owner.id);
      this.assertCurrent(child);
      if (child.task.status !== "running" || !current || !sameOwner(child.owner, current)) {
        throw new Error("OMP did not confirm a running subagent");
      }
      const result = await this.rpc.request("cancel_subagent", { subagentId: child.owner.id });
      this.assertCurrent(child);
      if (!z.object({ cancelled: z.literal(true) }).safeParse(result).success) {
        throw new Error("OMP did not cancel the subagent");
      }
      // Only a lifecycle frame can close the task. Don't issue another kill while it is pending.
      accepted = true;
      return {};
    } finally {
      if (!accepted) child.cancelling = false;
    }
  }

  async output({ taskId, tail = maximumTail }: LodySubagentOutputRequest): Promise<LodySubagentOutputResponse> {
    const child = this.find(taskId);
    await this.verifyRoot();
    this.assertCurrent(child);
    const result = transcript.safeParse(await this.rpc.request("get_subagent_messages", { subagentId: child.owner.id }));
    this.assertCurrent(child);
    await this.verifyRoot();
    this.assertCurrent(child);
    if (!result.success || result.data.sessionFile !== child.owner.sessionFile) {
      throw new Error("OMP did not confirm the subagent transcript");
    }
    return { output: tailOf(result.data.messages, tail) };
  }
}
