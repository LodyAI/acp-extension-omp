import type * as acp from "acp-sdk-preview/experimental/v2";
import { z } from "zod";
import type { Frame } from "./frames.js";
import type { NativeRpc } from "./rpc-transport.js";
import { editContent } from "./projection.js";
import { belongsTo, toolOutcome, type ToolOutcome } from "./tool-outcome.js";

const id = z.string().min(1);
const select = z.object({
  id,
  approval: z.literal(true),
  parentToolCallId: z.never().optional(),
  method: z.literal("select"),
  toolCallId: id,
  title: id,
  options: z.array(id),
  timeout: z.number().positive().max(2_147_483_647).optional(),
});
const tool = z.object({ toolCallId: id, toolName: id });
const question = z.object({
  id,
  method: z.literal("form"),
  parentToolCallId: z.never().optional(),
  toolCallId: id,
  approval: z.never().optional(),
  timeout: z.number().positive().max(2_147_483_647).optional(),
  choice: z.object({
    field: z
      .string()
      .regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,62}$/)
      .refine((field) => !Object.hasOwn(Object.prototype, field) && field !== "prototype"),
    question: id.max(2048),
    options: z
      .array(z.object({ label: id.max(512), value: id.max(1024) }))
      .min(1)
      .max(64)
      .refine(
        (options) =>
          new Set(options.map((o) => o.label)).size === options.length &&
          new Set(options.map((o) => o.value)).size === options.length,
      ),
  }),
});
type Answer = { value: string } | { data: Record<string, string> };
type Wait = { controller: AbortController; toolCallId: string; timer?: NodeJS.Timeout };

type Host = {
  cwd: string;
  forms: boolean;
  accepts(): boolean;
  promoted(toolCallId: string, outcome: ToolOutcome): void;
  progress(toolCallId: string, details: unknown): void;
  enqueue(task: () => Promise<void>): void;
  update(update: acp.SessionUpdate): Promise<void>;
  waiting(value: boolean): Promise<void>;
  fail(): void;
};

/** Approval and question have different response types but share revocation and lifetime.
 * Neither arbitrary HTML, remembered grants nor implicit defaults cross this boundary. */
export class Permissions {
  private readonly tools = new Map<string, { name: string; generation: number; latest?: ToolOutcome }>();
  private readonly reserved = new Set<string>();
  private readonly pending = new Map<string, Wait>();
  // Native UI callbacks can run before the corresponding start frame is drained.
  // Hold only the validated choice, never the raw form or a permission grant.
  private readonly early = new Map<
    string,
    { form: z.infer<typeof question>; deadline?: number; timer: NodeJS.Timeout }
  >();
  private generation = 0;
  private revoked = false;

  constructor(
    private readonly sessionId: string,
    private readonly client: acp.AgentContext,
    private readonly rpc: NativeRpc,
    private readonly host: Host,
  ) {}

  private retire(id: string) {
    const task = this.pending.get(id);
    if (!task) return;
    this.pending.delete(id);
    clearTimeout(task.timer);
    task.controller.abort();
    return task;
  }

  begin(generation: number) {
    this.cancel();
    this.generation = generation;
    this.revoked = false;
  }

  retain(updates: acp.SessionUpdate[]) {
    for (const update of updates)
      if (update.sessionUpdate === "tool_call_update" && typeof update.toolCallId === "string")
        this.reserved.add(update.toolCallId);
  }

  cancel() {
    this.revoked = true;
    for (const item of this.early.values()) clearTimeout(item.timer);
    this.early.clear();
    for (const id of this.pending.keys()) this.retire(id);
  }

  async finish(generation: number, cancelled: boolean) {
    if (this.generation === generation) this.cancel();
    for (const [toolCallId, tool] of this.tools) {
      if (tool.generation !== generation) continue;
      this.tools.delete(toolCallId);
      await this.host.update({
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: cancelled ? "cancelled" : "failed",
      });
    }
  }

  execution(frame: Frame) {
    const parsed = tool.safeParse(frame);
    if (!parsed.success) return this.host.fail();
    const { toolCallId, toolName } = parsed.data;
    const start = frame.type === "tool_execution_start";
    const partial = frame.type === "tool_execution_update";
    let status: "in_progress" | "completed" | "cancelled" | "failed" = "in_progress";
    if (start) {
      // A duplicate or reused id could transfer a live approval to another
      // operation. Fail this binding rather than rebinding by name or time.
      if (this.reserved.has(toolCallId)) return this.host.fail();
      this.reserved.add(toolCallId);
      this.tools.set(toolCallId, { name: toolName, generation: this.generation });
    } else if (partial) {
      if (toolName === "task" && !this.tools.has(toolCallId)) {
        this.host.progress(toolCallId, (frame.partialResult as Frame | undefined)?.details);
        return;
      }
      const owner = this.tools.get(toolCallId);
      if (owner?.name !== toolName || owner.generation !== this.generation) return;
      if (toolName === "task") {
        // OMP can send the job's final progress before returning an earlier
        // running snapshot. Retain only the latest typed state, never output.
        try {
          owner.latest = toolOutcome(toolName, undefined, (frame.partialResult as Frame | undefined)?.details);
        } catch {
          delete owner.latest;
        }
      }
    } else {
      const owner = this.tools.get(toolCallId);
      if (!owner) return;
      if (owner.name !== toolName) return this.host.fail();
      this.tools.delete(toolCallId);
      for (const [id, task] of this.pending) {
        if (task.toolCallId === toolCallId && this.retire(id) && !this.pending.size)
          this.host.enqueue(() => this.host.waiting(false));
      }
      let outcome: ToolOutcome;
      try {
        outcome = toolOutcome(toolName, frame.isError, (frame.result as Frame | undefined)?.details);
      } catch {
        return this.host.fail();
      }
      if (outcome.status === "running") {
        if (!outcome.job?.async.jobId || outcome.job.async.wakeOf) return this.host.fail();
        const { jobId, jobIds } = outcome.job.async;
        const latest = owner.latest;
        if (latest?.job && latest.status !== "running" && belongsTo(new Set(jobIds ?? [jobId]), latest.job)) {
          outcome = { ...outcome, status: latest.status, pendingFailure: latest.pendingFailure };
        }
        this.host.promoted(toolCallId, outcome);
        return;
      }
      if (!outcome.status || typeof frame.isError !== "boolean") return this.host.fail();
      status = outcome.status;
    }
    this.host.enqueue(() =>
      this.host.update({
        sessionUpdate: "tool_call_update",
        toolCallId,
        title: toolName,
        name: toolName,
        status,
        ...(status === "completed"
          ? editContent(this.host.cwd, toolName, (frame.result as Frame | undefined)?.details)
          : {}),
      }),
    );
    if (start)
      for (const [id, item] of this.early) {
        if (item.form.toolCallId !== toolCallId) continue;
        clearTimeout(item.timer);
        this.early.delete(id);
        this.dialog({
          type: "extension_ui_request",
          ...item.form,
          timeout: item.deadline === undefined ? undefined : item.deadline - performance.now(),
        });
      }
    return true;
  }

  dialog(frame: Frame) {
    if (frame.method === "cancel" && typeof frame.targetId === "string") {
      clearTimeout(this.early.get(frame.targetId)?.timer);
      this.early.delete(frame.targetId);
      if (this.retire(frame.targetId) && !this.pending.size) this.host.enqueue(() => this.host.waiting(false));
      return;
    }
    if (!["select", "input", "editor", "form", "ask", "confirm"].includes(String(frame.method))) return;
    if (typeof frame.id !== "string" || !frame.id || this.pending.has(frame.id) || this.early.has(frame.id))
      return this.host.fail();
    if (frame.method === "form") {
      const form = question.safeParse(frame);
      const source = form.success ? this.tools.get(form.data.toolCallId) : undefined;
      if (
        form.success &&
        !source &&
        this.host.forms &&
        !this.revoked &&
        this.host.accepts() &&
        this.early.size < 16
      ) {
        const { id, timeout } = form.data;
        const timer = setTimeout(
          () => {
            if (!this.early.delete(id)) return;
            try {
              this.rpc.respond({ type: "extension_ui_response", id, cancelled: true });
            } catch {
              this.host.fail();
            }
          },
          Math.min(400, timeout ?? 400),
        );
        this.early.set(id, {
          form: form.data,
          timer,
          deadline: timeout === undefined ? undefined : performance.now() + timeout,
        });
        return;
      }
      if (
        !this.host.forms ||
        this.revoked ||
        !this.host.accepts() ||
        !form.success ||
        source?.name !== "ask" ||
        source.generation !== this.generation
      ) {
        this.rpc.respond({ type: "extension_ui_response", id: frame.id, cancelled: true });
        return;
      }
      const { choice, toolCallId } = form.data;
      this.wait(form.data, async (signal) => {
        const response = await this.client.request(
          "elicitation/create",
          {
            sessionId: this.sessionId,
            toolCallId,
            mode: "form",
            message: choice.question,
            requestedSchema: {
              type: "object",
              properties: { answer: { type: "string", enum: choice.options.map((o) => o.label) } },
              required: ["answer"],
            },
          },
          { cancellationSignal: signal, stopWaitingOnCancel: true },
        );
        if (response.action !== "accept") return;
        const result = z.strictObject({ answer: id }).safeParse(response.content);
        if (!result.success) return;
        const selected = choice.options.find((option) => option.label === result.data.answer);
        if (selected) return { data: { [choice.field]: selected.value } };
      });
      return;
    }
    const parsed = select.safeParse(frame);
    const labels = parsed.success ? parsed.data.options : [];
    const allow = labels.filter((label) => label === "Approve" || label === "Approve Once");
    if (
      this.revoked ||
      !this.host.accepts() ||
      !parsed.success ||
      allow.length !== 1 ||
      labels.filter((label) => label === "Deny").length !== 1 ||
      this.tools.get(parsed.data.toolCallId)?.generation !== this.generation ||
      frame.selectionMarker != null
    ) {
      this.rpc.respond({ type: "extension_ui_response", id: frame.id, cancelled: true });
      return;
    }
    const { title, toolCallId } = parsed.data;
    this.wait(parsed.data, async (signal) => {
      const choices = [
        { optionId: "once", kind: "allow_once", name: allow[0] },
        { optionId: "deny", kind: "reject_once", name: "Deny" },
      ];
      const { outcome } = await this.client.request(
        "session/request_permission",
        {
          sessionId: this.sessionId,
          title,
          subject: { type: "tool_call", toolCall: { toolCallId, title, status: "paused" } },
          options: choices,
        },
        { cancellationSignal: signal, stopWaitingOnCancel: true },
      );
      const picked = outcome.outcome === "selected" && choices.find((c) => c.optionId === outcome.optionId);
      return picked ? { value: picked.name } : undefined;
    });
  }

  private wait(
    { id, toolCallId, timeout, method }: { id: string; toolCallId: string; timeout?: number; method: string },
    ask: (signal: AbortSignal) => Promise<Answer | undefined>,
  ) {
    const task: Wait = { controller: new AbortController(), toolCallId };
    this.pending.set(id, task);
    const allowed = () =>
      !this.revoked &&
      this.host.accepts() &&
      this.pending.get(id) === task &&
      this.tools.get(toolCallId)?.generation === this.generation &&
      !task.controller.signal.aborted;
    const deliver = (answer?: Answer, timedOut?: boolean) => {
      if (!allowed()) return;
      this.pending.delete(id);
      clearTimeout(task.timer);
      if (timedOut) task.controller.abort();
      try {
        this.rpc.respond({
          type: "extension_ui_response",
          id,
          ...(answer ?? { cancelled: true, ...(timedOut && method === "select" ? { timedOut } : {}) }),
        });
        if (!this.pending.size) this.host.enqueue(() => this.host.waiting(false));
      } catch {
        this.host.fail();
      }
    };
    if (timeout !== undefined) task.timer = setTimeout(() => deliver(undefined, true), timeout);
    this.host.enqueue(async () => {
      if (!allowed()) return;
      await this.host.waiting(true);
      if (!allowed()) return;
      void ask(task.controller.signal).then(
        (answer) => deliver(answer),
        () => deliver(),
      );
    });
  }
}
