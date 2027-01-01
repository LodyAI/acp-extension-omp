import { randomUUID } from "node:crypto";
import { streamPhase } from "./message-phase.js";
import { isAbsolute } from "node:path";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import { LodySubagentEmitter, type LodySubagentEvent, type LodySubagentSupport, type LodySubagentProgress } from "acp-extension-core";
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
const count = z.number().nonnegative().optional();
const progress = ownership.omit({ id: true }).extend({
  progress: z.object({
    id, agent: id, index: z.number().int().nonnegative(), durationMs: count, toolCount: count,
    tokens: count, contextTokens: count, contextWindow: count, resolvedModel: id.optional(),
  }),
});
const nested = z.object({ id, event: z.object({ type: id }).passthrough() });
const delta = z.object({
  message: z.object({ role: z.literal("assistant") }),
  assistantMessageEvent: z.object({ type: z.literal("text_delta"), delta: z.string().min(1) }),
});
const tool = z.object({ toolCallId: id, toolName: id, isError: z.boolean().optional() });
const transcript = z.object({ sessionFile: id, messages: z.array(z.unknown()) });
const message = z.object({ role: z.literal("assistant"), content: z.union([z.string(), z.array(z.unknown())]) });
const textBlock = z.object({ type: z.literal("text"), text: z.string() });

type Owner = z.infer<typeof ownership>;
type Child = {
  owner: Owner;
  task: LodySubagentTask;
  cancelling: boolean;
  readable: boolean;
  stream: boolean;
  tools: Map<string, string>;
};

type Access = { stream: boolean; readable: boolean };
type EventDelivery = { history: SubagentHistory; send(event: LodySubagentEvent): void };
const observedStart = z.object({ id, sessionFile: id.refine(isAbsolute), status: z.literal("started") });

/** Evidence of reuse outlives owners and includes starts which cannot grant control. */
export class SubagentHistory {
  private readonly names = new Set<string>();
  private readonly files = new Set<string>();
  private gap = false;

  record(start?: { id: string; sessionFile: string }): Access {
    if (!start) this.gap = true;
    const access = {
      stream: !!start && !this.gap && !this.names.has(start.id),
      readable: !!start && !this.gap && !this.files.has(start.sessionFile),
    };
    if (start && !this.gap) {
      this.files.add(start.sessionFile);
      this.names.add(start.id);
    }
    return access;
  }

  unowned(frame: Record<string, unknown>, current?: OmpSubagents): void {
    if (frame.type === "rpc_frame_error" && frame.originalType === "subagent_lifecycle") {
      this.record();
      current?.revoke();
    } else if (frame.type === "subagent_lifecycle" && z.object({ status: z.literal("started") }).safeParse(frame.payload).success) {
      const start = observedStart.safeParse(frame.payload).data;
      this.record(start);
      current?.revoke(start);
    }
  }
}

function support(child: Child): LodySubagentSupport {
  const running = child.task.status === "running";
  return {
    stream: child.stream ? ["text", "tool"] : [], progress: true, cancel: running,
    outputRead: !child.readable ? "none" : running ? "live_tail" : "final_tail",
  };
}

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
  private readonly events?: LodySubagentEmitter;

  constructor(
    private readonly sessionId: string,
    private readonly rpc: Pick<OmpRpcTransport, "request" | "close">,
    private readonly seenTaskCalls: Set<string>,
    private readonly verifyRoot: () => Promise<void>,
    private readonly send: (notification: SessionNotification) => void,
    private readonly delivery?: EventDelivery,
  ) {
    if (delivery) this.events = new LodySubagentEmitter(sessionId, delivery.send);
  }

  private deliver(pending: Promise<void>): void {
    // Emitter callbacks insert into the same ordered notification queue as the parent.
    void pending.catch(() => this.rpc.close());
  }

  retire(): void {
    this.retired = true;
    for (const child of this.children.values()) this.lose(child, "disconnected");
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
    if (this.events && frame.type === "subagent_progress") return this.onProgress(frame.payload);
    if (this.events && frame.type === "subagent_event") return this.onOutput(frame.payload);
    if (this.events && frame.type === "rpc_frame_error") {
      this.delivery?.history.unowned(frame, this);
      if (frame.originalType === "subagent_event") {
        for (const child of this.children.values()) this.incomplete(child);
      }
    }
    if (frame.type !== "subagent_lifecycle") return;
    const parsed = lifecycle.safeParse(frame.payload);
    if (!parsed.success || parsed.data.sessionFile === this.sessionId) {
      this.delivery?.history.unowned(frame, this);
      return;
    }
    const event = parsed.data;
    const previous = this.children.get(event.id);
    const now = Math.floor(Date.now() / 1000);
    if (event.status === "started") {
      if (previous?.task.status === "running") {
        if (!sameOwner(previous.owner, event)) this.delivery?.history.unowned(frame, this);
        return;
      }
      // Remember even starts without a recognized parent, before a roster check can race another frame.
      const access = this.delivery?.history.record(event);
      if (this.events) this.revoke(event, previous && sameOwner(previous.owner, event) ? previous : undefined);
      if (previous && previous.owner.parentToolCallId === event.parentToolCallId) {
        // A wake can reuse every field of a completed child. A replayed start alone proves nothing.
        if (sameOwner(previous.owner, event) && !this.rechecks.has(previous)) {
          const check = this.running().then((rows) => {
            const current = rows.get(event.id);
            if (this.rechecks.get(previous) === check && this.children.get(event.id) === previous &&
              current && sameOwner(previous.owner, current)) this.start(event, previous, now, access);
          }, () => { /* No verified roster, no new control authority. */ }).finally(() => {
            if (this.rechecks.get(previous) === check) this.rechecks.delete(previous);
          });
          this.rechecks.set(previous, check);
        }
      } else if (allowStart && this.parents.has(event.parentToolCallId)) {
        this.start(event, previous, now, access);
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

  revoke(start?: { id: string; sessionFile: string }, checking?: Child): void {
    for (const child of this.children.values()) {
      if (start && child.owner.id !== start.id && child.owner.sessionFile !== start.sessionFile) continue;
      if (checking !== child) this.rechecks.delete(child);
      child.readable = false;
      this.lose(child, "lost");
    }
  }

  private start(event: z.infer<typeof lifecycle>, previous: Child | undefined, now: number, access?: Access): void {
    const sameChild = previous?.owner.sessionFile === event.sessionFile;
    const task: LodySubagentTask = {
      taskId: !this.events && sameChild ? previous.task.taskId : randomUUID(),
      status: "running", startedAtEpochSeconds: now, endedAtEpochSeconds: null,
      description: event.description?.trim() || event.agent, subagentType: event.agent,
    };
    const child: Child = {
      owner: event, task, cancelling: false, tools: new Map(),
      readable: access?.readable ?? true, stream: access?.stream ?? false,
    };
    this.children.delete(event.id);
    this.children.set(event.id, child);
    if (this.events) {
      this.deliver(this.events.start(event.id, {
        state: "running", parentToolCallId: event.parentToolCallId,
        name: event.agent, description: task.description, startedAtEpochSeconds: now,
        support: support(child), ...(!child.stream ? { outputIncomplete: true } : {}),
      }));
      // Core allocates the opaque run ID before emitting the first snapshot.
      task.taskId = this.events.get(event.id)!.runId;
    } else this.publish(child, !sameChild);
  }

  private lose(child: Child, code: "disconnected" | "lost"): void {
    if (!this.events || child.task.status !== "running") return;
    child.task.status = "lost";
    child.readable = child.stream = false;
    child.tools.clear();
    this.deliver(this.events.snapshot(child.owner.id, {
      state: "unknown", reason: { code }, outputIncomplete: true,
      support: { cancel: false, stream: [], progress: false, outputRead: "none" },
    }));
  }

  private incomplete(child: Child): void {
    if (!this.events || !child.stream || child.task.status !== "running") return;
    child.stream = false;
    child.tools.clear();
    this.deliver(this.events.snapshot(child.owner.id, { outputIncomplete: true, support: support(child) }));
  }

  private onProgress(payload: unknown): void {
    const frame = progress.safeParse(payload);
    if (!this.events || !frame.success) return;
    const { progress: p, ...parent } = frame.data;
    const child = this.children.get(p.id);
    if (child?.task.status !== "running" || p.agent !== parent.agent || p.index !== parent.index ||
      !sameOwner(child.owner, { ...parent, id: p.id })) return;
    const fields: LodySubagentProgress = {};
    if (p.durationMs !== undefined) fields.durationMs = p.durationMs;
    if (p.toolCount !== undefined) fields.toolCallCount = p.toolCount;
    if (p.tokens !== undefined) fields.totalTokens = p.tokens;
    if (p.contextTokens !== undefined) fields.contextTokens = p.contextTokens;
    if (p.contextWindow !== undefined) fields.contextWindowTokens = p.contextWindow;
    if (p.resolvedModel && this.events.get(p.id)?.snapshot.modelId !== p.resolvedModel) {
      this.deliver(this.events.snapshot(p.id, { modelId: p.resolvedModel }));
    }
    if (Object.keys(fields).length) this.deliver(this.events.progress(p.id, fields));
  }

  private onOutput(payload: unknown): void {
    const frame = nested.safeParse(payload);
    if (!this.events || !frame.success) return;
    const { id, event } = frame.data;
    const child = this.children.get(id);
    if (!child?.stream || child.task.status !== "running") return;
    // These frames have no verified parent or run key. Only a first, unambiguous ID can stream.
    if (("sessionFile" in event && event.sessionFile !== child.owner.sessionFile) ||
      ("parentToolCallId" in event && event.parentToolCallId !== child.owner.parentToolCallId)) {
      return this.incomplete(child);
    }
    if (event.type === "message_update") {
      const parsed = delta.safeParse(event);
      if (parsed.success) this.deliver(this.events.output(id, {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: parsed.data.assistantMessageEvent.delta },
        ...streamPhase(event),
      }));
      return;
    }
    if (event.type !== "tool_execution_start" && event.type !== "tool_execution_end") return;
    const parsed = tool.safeParse(event);
    if (!parsed.success) return this.incomplete(child);
    const { toolCallId, toolName, isError } = parsed.data;
    if (event.type === "tool_execution_start") {
      if (child.tools.has(toolCallId)) return this.incomplete(child);
      child.tools.set(toolCallId, toolName);
      this.deliver(this.events.output(id, {
        sessionUpdate: "tool_call", toolCallId, title: toolName, kind: "other", status: "in_progress",
      }));
    } else {
      if (child.tools.get(toolCallId) !== toolName || isError === undefined) return this.incomplete(child);
      child.tools.delete(toolCallId);
      this.deliver(this.events.output(id, {
        sessionUpdate: "tool_call_update", toolCallId, status: isError ? "failed" : "completed",
      }));
    }
  }

  private publish(child: Child, first: boolean): void {
    const { owner, task } = child;
    if (this.events) {
      const state = task.status === "completed" ? "completed" : task.status === "killed" ? "cancelled" : "failed";
      this.deliver(this.events.snapshot(owner.id, {
        state, endedAtEpochSeconds: task.endedAtEpochSeconds ?? undefined, description: task.description, support: support(child),
        ...(state === "cancelled" ? { reason: { code: "cancelled" } } : state === "failed" ? { reason: { code: "error" } } : {}),
      }));
      return;
    }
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
    if (!child.readable) throw new Error("OMP cannot isolate this subagent output");
    await this.verifyRoot();
    this.assertCurrent(child);
    const result = transcript.safeParse(await this.rpc.request("get_subagent_messages", { subagentId: child.owner.id }));
    this.assertCurrent(child);
    await this.verifyRoot();
    this.assertCurrent(child);
    if (!child.readable || !result.success || result.data.sessionFile !== child.owner.sessionFile) {
      throw new Error("OMP did not confirm the subagent transcript");
    }
    return { output: tailOf(result.data.messages, tail) };
  }
}
