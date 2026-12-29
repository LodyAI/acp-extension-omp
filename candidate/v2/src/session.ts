import { randomUUID } from "node:crypto";
import * as acp from "acp-sdk-preview/experimental/v2";
import { LODY_EXTENSION_METHODS } from "acp-extension-core";
import { z } from "zod";
import { replayBranch, isMessage, type TranscriptUpdate } from "./history.js";
import { Plans } from "./plans.js";
import { Children } from "./children.js";
import { readCut, type Window } from "./pages.js";
import { Goals } from "./goals.js";
import { Submissions, type Outcome } from "./submissions.js";
import { LiveUsage } from "./usage.js";
import { Permissions } from "./permissions.js";
import { Background, jobs } from "./background.js";
import { configure, confirmModel } from "./configuration.js";
import { publicThought } from "./projection.js";

const publicKey = (u: TranscriptUpdate) => u.sessionUpdate + "\0" + u.messageId;
import type { NativeRpc } from "./rpc-transport.js";
import type { Frame } from "./frames.js";

export const root = z.object({
  sessionId: z.string().min(1),
  sessionFile: z.string().min(1),
  cwd: z.string().min(1),
  title: z.string().min(1).optional(),
});
export type Root = z.infer<typeof root>;
const snapshot = root.extend({
  running: z.boolean(),
  settled: z.boolean(),
  jobs,
  children: z.array(z.unknown()).optional(),
});

export class NativeSession {
  readonly submissions: Submissions;
  readonly usage: LiveUsage;
  private readonly permissions: Permissions;
  private readonly background = new Background();
  private plans = new Plans();
  readonly children: Children;
  readonly goals: Goals;
  private seen = new Set<string>();
  private lastPublishedLeaf?: string;
  // Only the active, already published prefix is needed to bridge an in-flight replay.
  private readonly streaming = new Map<string, string>();
  private readonly streamOwner = new Map<string, number>();
  private stateRevision = 0;
  private running = false;
  private generation = 0;
  private lastYield = -1;
  private readonly bindingId = randomUUID();
  private state: acp.SessionUpdate = { sessionUpdate: "state_update", state: "idle" };
  private tail = Promise.resolve();
  private failed = false;
  private closing = false;
  private replaying = false;
  private configuring = false;
  private options?: acp.SessionConfigOption[];
  private opened = false;
  settled = false;

  constructor(
    readonly identity: Root,
    private readonly rpc: NativeRpc,
    private readonly client: acp.AgentContext,
    private readonly timedUsage: boolean,
    private readonly fatal: () => void,
    private readonly forms: boolean,
    goalEnabled: boolean,
  ) {
    this.usage = new LiveUsage(this.id);
    this.children = new Children(this.identity, client, (update) => this.notify(update));
    this.goals = new Goals(rpc, goalEnabled);
    this.permissions = new Permissions(this.id, client, rpc, {
      cwd: this.identity.cwd,
      forms,
      accepts: () =>
        this.active && this.running && this.generation !== this.lastYield && !this.submissions.stoppingRun,
      promoted: (toolCallId, outcome) => this.enqueue(async () => this.background.detach(toolCallId, outcome)),
      progress: (toolCallId, details) => this.enqueue(async () => this.background.report(toolCallId, details)),
      enqueue: (action) => this.enqueue(action),
      update: (update) => this.notify(this.background.inline(update)),
      waiting: async (waiting) => {
        if (!this.running || this.closing || this.submissions.stopAcknowledged) return;
        const next = waiting ? "requires_action" : "running";
        if (this.state.sessionUpdate === "state_update" && this.state.state === next) return;
        this.state = waiting
          ? { sessionUpdate: "state_update", state: "requires_action" }
          : { sessionUpdate: "state_update", state: "running" };
        await this.notify(this.state);
      },
      fail: () => this.fail(),
    });
    this.submissions = new Submissions(this.id, rpc, {
      goalEnabled,
      stop: () => this.permissions.cancel(),
      busy: () => this.running,
      foreground: () => this.running && this.lastYield !== this.generation,
      canDispatch: () => this.settled && !this.replaying && !this.configuring,
      echo: (messageId) => {
        this.enqueue(async () => {
          const cut = await this.read({ messageId });
          const inserted = cut.messages.find((update) => update.messageId === messageId);
          if (inserted?.sessionUpdate !== "user_message") throw acp.RequestError.internalError();
          await this.publish(inserted);
        });
      },
      finish: (ready, generation = this.generation) => {
        if (generation === this.generation) this.permissions.cancel();
        return this.enqueue(async () => {
          const result = await ready;
          if (result && !this.failed) await this.finish(result, generation, result.messageId);
        });
      },
      fail: () => this.fail(),
    });
  }

  get id() {
    return this.identity.sessionFile;
  }
  get active() {
    return this.opened && !this.closing && !this.failed;
  }

  fail() {
    if (this.failed) return;
    this.failed = true;
    this.permissions.cancel();
    this.submissions.fail();
    this.fatal();
  }

  private enqueue(action: () => Promise<void>) {
    const next = this.tail.then(async () => {
      if (this.failed) throw acp.RequestError.internalError();
      await action();
    });
    this.tail = next.catch(() => this.fail());
    return next;
  }

  private async notify(update: acp.SessionUpdate) {
    if (this.failed) throw acp.RequestError.internalError();
    if (update.sessionUpdate === "state_update") {
      const background = this.children.inventory(this.background.inventory);
      if (background !== undefined) update = { ...update, background };
    }
    await this.client.notify("session/update", { sessionId: this.id, update });
    if (update.sessionUpdate === "state_update") this.stateRevision++;
  }

  private async publish(update: TranscriptUpdate) {
    if (this.seen.has(publicKey(update))) return;
    this.seen.add(publicKey(update));
    if (update.sessionUpdate === "agent_thought") return this.notify(update);
    const prefix = this.streaming.get(update.messageId);
    this.streaming.delete(update.messageId);
    if (
      update.sessionUpdate === "agent_message" &&
      prefix !== undefined &&
      update.content?.map((block) => (block.type === "text" ? block.text : "")).join("") === prefix
    )
      return;
    await this.notify(update);
  }

  private async read(selection: Window = {}) {
    const { value, baseId } = await readCut(this.rpc, this.identity, selection);
    const cut = snapshot.parse(value);
    if (cut.sessionFile !== this.id || cut.sessionId !== this.identity.sessionId || cut.cwd !== this.identity.cwd) {
      throw acp.RequestError.internalError();
    }
    const plans = new Plans();
    const associations: unknown[] = [];
    const updates = replayBranch(value, undefined, plans, associations, baseId);
    const messages = updates.filter(isMessage);
    return { ...cut, updates, messages, value, plans, associations, baseId };
  }

  get settings(): Pick<acp.NewSessionResponse, "configOptions"> {
    return this.options ? { configOptions: this.options } : {};
  }

  async setModel(value: string): Promise<acp.SetSessionConfigOptionResponse> {
    this.configuring = true;
    try {
      let invalid = false;
      await this.enqueue(async () => {
        try {
          this.options = await configure(this.rpc, this.identity, value, true);
        } catch (err) {
          if (err instanceof acp.RequestError && err.code === -32602) {
            invalid = true;
            return;
          }
          throw err;
        }
        if (!this.options) throw acp.RequestError.internalError();
        await this.notify({ sessionUpdate: "config_option_update", configOptions: this.options });
      });
      if (invalid || !this.options) throw acp.RequestError.invalidParams();
      return { configOptions: this.options };
    } finally {
      this.configuring = false;
      this.submissions.pump();
    }
  }

  async titleChanged(title: string) {
    await this.enqueue(() => this.notify({ sessionUpdate: "session_info_update", title }));
  }

  async open(resume: boolean, replay: boolean, authorize?: () => Promise<boolean>, selection?: string) {
    if (this.replaying || this.closing) throw acp.RequestError.invalidRequest();
    this.replaying = true;
    try {
      let authorized = true;
      let deferredRevision: number | undefined;
      await this.enqueue(async () => {
        // Reserve the replay cut synchronously, before even the catalog read.
        if (authorize && !(await authorize())) {
          authorized = false;
          return;
        }
        if (!this.opened) {
          const binding = {
            bindingId: this.bindingId,
            sessionFile: this.id,
            sessionId: this.identity.sessionId,
            ...(this.rpc.supportsBoundForms ? { choiceForms: this.forms } : {}),
          };
          z.object({
            bindingId: z.literal(binding.bindingId),
            sessionFile: z.literal(this.id),
            sessionId: z.literal(binding.sessionId),
            ...(this.rpc.supportsBoundForms ? { choiceForms: z.literal(this.forms) } : {}),
          }).parse(await this.rpc.request("bind_session", binding));
          if (this.rpc.supportsWorkspaceChildren)
            z.object({ level: z.literal("progress") }).parse(
              await this.rpc.request("set_subagent_subscription", { level: "progress" }),
            );
        }
        // Cold resume applied its validated target in switch_session. A
        // changed directory or a different selection must stop replay here.
        this.options =
          resume && !this.opened && selection !== undefined
            ? await confirmModel(this.rpc, this.identity, selection)
            : await configure(this.rpc, this.identity, selection);
        const cut = await this.read();
        if (!this.opened && !resume && (cut.updates.length || cut.running)) throw acp.RequestError.internalError();
        if (!this.opened || replay) this.plans = cut.plans;
        this.settled = cut.settled;
        if (!this.opened) this.submissions.retain(cut.messages.map((message) => message.messageId));
        if (!this.opened && this.rpc.supportsHistoryPages && !cut.running)
          this.lastPublishedLeaf = z.object({ leafId: z.string().nullable() }).parse(cut.value).leafId ?? undefined;
        if (!this.opened) this.permissions.retain(cut.updates);
        if (!this.opened || replay) this.seen = new Set(cut.messages.map(publicKey));
        if (replay) {
          for (const update of cut.updates) await this.notify(update);
          for (const [messageId, prefix] of this.streaming) {
            if (this.seen.has("agent_message\0" + messageId)) continue;
            await this.notify({ sessionUpdate: "agent_message", messageId, content: [] });
            await this.notify({
              sessionUpdate: "agent_message_chunk",
              messageId,
              content: { type: "text", text: prefix },
            });
          }
          if (this.rpc.supportsWorkspaceChildren) await this.children.replay(cut.associations);
          await this.notify({ sessionUpdate: "replay_complete" });
        }
        if (!this.opened) {
          this.running = cut.running;
          this.state = cut.running
            ? { sessionUpdate: "state_update", state: "running" }
            : { sessionUpdate: "state_update", state: "idle" };
        }
        if (resume) {
          const goal = await this.goals.current();
          if (goal) await this.notify(goal);
          if (this.rpc.supportsWorkspaceChildren) await this.children.refresh(cut.children);
          for (const update of this.background.reconcile(cut.jobs, true)) await this.notify(update);
          const active =
            this.state.sessionUpdate === "state_update" &&
            (this.state.state === "running" || this.state.state === "requires_action");
          // A terminal or wake can arrive during catalog authorization. Its
          // queued updates (including usage and abort ACK) own the next state.
          if (this.opened && active !== cut.running) deferredRevision = this.stateRevision;
          else await this.notify(this.state);
        }
      });
      if (!authorized) throw acp.RequestError.sessionNotFound(this.id);
      if (deferredRevision !== undefined) {
        await this.enqueue(async () => {
          if (this.stateRevision !== deferredRevision) return;
          this.state = { sessionUpdate: "state_update", state: "unknown" };
          await this.notify(this.state);
        });
      }
      this.opened = true;
    } finally {
      this.replaying = false;
      this.submissions.pump();
    }
  }

  private async finish(result: Omit<Outcome, "id">, generation: number, userId?: string) {
    const cut = await this.read({ afterId: this.lastPublishedLeaf });
    if (userId) {
      const inserted = cut.messages.find((update) => update.messageId === userId);
      if (inserted?.sessionUpdate !== "user_message") throw acp.RequestError.internalError();
      await this.publish(inserted);
    }
    // Snapshot I/O can finish after another wake has already appended text.
    // Include only ancestors of this terminal and same-run persisted streams.
    const included = new Set(
      replayBranch(cut.value, result.leafId, undefined, undefined, cut.baseId).flatMap((u) =>
        isMessage(u) ? [u.messageId] : [],
      ),
    );
    for (const update of cut.messages) {
      const owner = this.streamOwner.get(update.messageId);
      if (owner === undefined ? included.has(update.messageId) : owner === generation) await this.publish(update);
    }
    for (const [id, owner] of this.streamOwner) {
      if (owner !== generation) continue;
      this.streaming.delete(id);
      this.streamOwner.delete(id);
    }
    if (this.rpc.supportsHistoryPages && result.leafId) this.lastPublishedLeaf = result.leafId;
    if (this.submissions.stopAcknowledged) await this.submissions.stopAcknowledged;
    if (this.failed) return;
    await this.permissions.finish(generation, result.status === "aborted");
    for (const update of this.background.reconcile(result.jobs)) await this.notify(update);
    if (this.generation === generation) {
      this.settled = result.sessionSettled || cut.settled;
      this.running = false;
    }
    const idle = { sessionUpdate: "state_update", state: "idle" } as const;
    this.state =
      result.status === "completed"
        ? { ...idle, stopReason: "end_turn" }
        : result.status === "aborted"
          ? { ...idle, stopReason: "cancelled" }
          : { ...idle, stopReason: "error" };
    await this.notify(this.state);
    this.submissions.pump();
  }

  event(envelope: Frame) {
    if (this.failed || (!this.opened && !this.replaying)) return;
    if (envelope.type !== "session_event" || envelope.bindingId !== this.bindingId) return;
    if (envelope.sessionId !== this.identity.sessionId || envelope.sessionFile !== this.id) return this.fail();
    const frame = envelope.event as Frame | undefined;
    if (
      !frame ||
      typeof frame.type !== "string" ||
      frame.type === "binding_lost" ||
      (frame.sessionFile !== undefined && frame.sessionFile !== this.id) ||
      (frame.sessionId !== undefined && frame.sessionId !== this.identity.sessionId)
    )
      return this.fail();
    switch (frame.type) {
      case "agent_start":
        this.generation++;
        this.permissions.begin(this.generation);
        this.submissions.started(this.generation);
        this.running = true;
        this.settled = false;
        this.enqueue(async () => {
          for (const update of this.background.reconcile(jobs.parse(envelope.jobs))) await this.notify(update);
          this.state = { sessionUpdate: "state_update", state: "running" };
          await this.notify(this.state);
        });
        break;
      case "answer_delta": {
        const { messageId, delta } = frame;
        if (typeof messageId !== "string" || !messageId || typeof delta !== "string") return this.fail();
        this.streamOwner.set(messageId, this.generation);
        if (delta)
          this.enqueue(async () => {
            if (this.seen.has("agent_message\0" + messageId)) return;
            this.streaming.set(messageId, (this.streaming.get(messageId) ?? "") + delta);
            await this.notify({
              sessionUpdate: "agent_message_chunk",
              messageId,
              content: { type: "text", text: delta },
            });
          });
        break;
      }
      case "message_end": {
        if (typeof frame.messageId === "string" && (frame.message as Frame | undefined)?.role === "assistant") {
          this.streamOwner.set(frame.messageId, this.generation);
          const thought = publicThought(frame.messageId, (frame.message as Frame).content);
          if (thought) this.enqueue(() => this.publish(thought));
        }
        const sample = this.usage.observe(frame);
        if (sample && this.timedUsage) {
          this.enqueue(() => this.client.notify(LODY_EXTENSION_METHODS.sessionUsageUpdate, sample));
        }
        break;
      }
      case "prompt_result":
        this.submissions.terminal({ ...frame, jobs: envelope.jobs, leafId: envelope.leafId });
        break;
      case "session_settled": {
        const generation = this.generation;
        this.enqueue(async () => {
          if (this.generation !== generation) return;
          this.settled = true;
          const known = this.background.inventory !== undefined;
          const changed = this.background.reconcile(jobs.parse(envelope.jobs));
          for (const update of changed) await this.notify(update);
          if (changed.length || known !== (this.background.inventory !== undefined)) await this.notify(this.state);
          this.submissions.pump();
        });
        break;
      }
      case "agent_end":
        if (frame.yielded === false || (frame.isTerminal === false && frame.yielded !== true)) break;
        if (this.lastYield === this.generation) break;
        this.lastYield = this.generation;
        this.permissions.cancel();
        // A background wake can own a run without a submitted prompt. Only use an explicit terminal.
        if (this.running && !this.submissions.yielded(this.generation, envelope)) {
          const generation = this.generation;
          const last = Array.isArray(frame.messages)
            ? frame.messages.findLast((m) => m?.role === "assistant")
            : undefined;
          this.enqueue(async () => {
            if (!["stop", "aborted", "error"].includes(last?.stopReason)) {
              this.state = { sessionUpdate: "state_update", state: "unknown" };
              await this.notify(this.state);
              return;
            }
            await this.finish(
              {
                status: last.stopReason === "stop" ? "completed" : last.stopReason,
                sessionSettled: false,
                leafId: z.string().min(1).nullable().parse(envelope.leafId),
                jobs: jobs.parse(envelope.jobs),
              },
              generation,
            );
          });
        }
        break;
      case "goal_updated":
        this.enqueue(async () => {
          const event = this.goals.event(frame);
          if (event) await this.notify(event);
        });
        break;
      case "workspace_child":
        if (this.rpc.supportsWorkspaceChildren)
          this.enqueue(async () => {
            if (!(await this.children.event(frame.child))) return;
            for (const update of this.background.reconcile(jobs.parse(envelope.jobs))) await this.notify(update);
            await this.notify(this.state);
          });
        break;
      case "todo_updated":
        this.enqueue(async () => {
          const event = this.plans.edit(envelope.leafId, frame.phases);
          if (event) await this.notify(event);
        });
        break;
      case "tool_execution_start":
      case "tool_execution_update":
      case "tool_execution_end":
        if (this.permissions.execution(frame) && frame.type === "tool_execution_end" && frame.toolName === "todo") {
          this.enqueue(async () => {
            const event = this.plans.tool({ ...frame, details: (frame.result as Frame | undefined)?.details });
            if (event) await this.notify(event);
          });
        }
        break;
      case "extension_ui_request":
        this.permissions.dialog(frame);
        break;
    }
  }

  cancel() {
    this.submissions.cancel();
    this.permissions.cancel();
  }

  async close() {
    if (this.closing || this.replaying) throw acp.RequestError.invalidRequest();
    this.closing = true;
    let timer: NodeJS.Timeout | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(acp.RequestError.internalError()), 5_000);
      });
      await Promise.race([this.release(), deadline]);
    } catch {
      this.fail();
      throw acp.RequestError.internalError();
    } finally {
      clearTimeout(timer);
      this.closing = false;
    }
  }

  private async release() {
    if (this.state.sessionUpdate === "state_update" && this.state.state === "unknown") {
      throw acp.RequestError.internalError();
    }
    this.cancel();
    await this.submissions.drain();
    await this.tail;
    if (this.failed) throw acp.RequestError.internalError();
    const result = await this.rpc.request("close_session", { sessionFile: this.id });
    z.object({ cancelled: z.literal(false) }).parse(result);
    await this.tail;
    if (this.failed) throw acp.RequestError.internalError();
    this.opened = false;
  }
}
