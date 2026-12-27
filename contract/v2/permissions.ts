import type * as acp from "acp-sdk-preview/experimental/v2";
import { z } from "zod";
import type { Frame } from "./frames.js";
import type { NativeRpc } from "./rpc.js";

const id = z.string().min(1);
const select = z.object({
  id,
  approval: z.literal(true),
  method: z.literal("select"),
  toolCallId: id,
  title: id,
  options: z.array(id),
  timeout: z.number().positive().max(2_147_483_647).optional(),
});
const tool = z.object({ toolCallId: id, toolName: id });
type Wait = { controller: AbortController; toolCallId: string; timer?: NodeJS.Timeout };

type Host = {
  accepts(): boolean;
  promoted(jobId: string, toolCallId: string): void;
  enqueue(task: () => Promise<void>): void;
  update(update: acp.SessionUpdate): Promise<void>;
  waiting(value: boolean): Promise<void>;
  fail(): void;
};

/** This binding accepts only OMP's labelled, single-call approvals on a known live tool.
 * Session-wide grants, extension forms, and arbitrary selects never acquire permission. */
export class Permissions {
  private readonly tools = new Map<string, { name: string; generation: number }>();
  private readonly pending = new Map<string, Wait>();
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

  cancel() {
    this.revoked = true;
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
    if (start) this.tools.set(toolCallId, { name: toolName, generation: this.generation });
    else {
      if (this.tools.get(toolCallId)?.name !== toolName) return;
      this.tools.delete(toolCallId);
      for (const [id, task] of this.pending) {
        if (task.toolCallId === toolCallId) this.retire(id);
      }
      const detached = z
        .object({
          details: z.object({
            async: z.object({ state: z.literal("running"), jobId: id }),
          }),
        })
        .safeParse(frame.result);
      if (detached.success) {
        this.host.promoted(detached.data.details.async.jobId, toolCallId);
        return;
      }
    }
    this.host.enqueue(() =>
      this.host.update({
        sessionUpdate: "tool_call_update",
        toolCallId,
        title: toolName,
        name: toolName,
        status: start ? "in_progress" : frame.isError === true ? "failed" : "completed",
      }),
    );
  }

  dialog(frame: Frame) {
    if (frame.method === "cancel" && typeof frame.targetId === "string") {
      if (this.retire(frame.targetId) && !this.pending.size) this.host.enqueue(() => this.host.waiting(false));
      return;
    }
    if (!["select", "input", "editor", "form", "ask", "confirm"].includes(String(frame.method))) return;
    if (typeof frame.id !== "string" || !frame.id || this.pending.has(frame.id)) return this.host.fail();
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
    const { id, title, toolCallId, timeout } = parsed.data;
    const task: Wait = { controller: new AbortController(), toolCallId };
    this.pending.set(id, task);
    const allowed = () =>
      !this.revoked &&
      this.host.accepts() &&
      this.pending.get(id) === task &&
      this.tools.get(toolCallId)?.generation === this.generation &&
      !task.controller.signal.aborted;
    const deliver = (value?: string, timedOut?: boolean) => {
      if (!allowed()) return;
      this.pending.delete(id);
      clearTimeout(task.timer);
      if (timedOut) task.controller.abort();
      try {
        this.rpc.respond({
          type: "extension_ui_response",
          id,
          ...(value ? { value } : { cancelled: true, ...(timedOut ? { timedOut } : {}) }),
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
      const choices = [
        { optionId: "once", kind: "allow_once", name: allow[0] },
        { optionId: "deny", kind: "reject_once", name: "Deny" },
      ];
      void this.client
        .request(
          "session/request_permission",
          {
            sessionId: this.sessionId,
            title,
            subject: { type: "tool_call", toolCall: { toolCallId, title, status: "paused" } },
            options: choices,
          },
          { cancellationSignal: task.controller.signal, stopWaitingOnCancel: true },
        )
        .then(
          ({ outcome }) => {
            const choice =
              outcome.outcome === "selected" && choices.find((option) => option.optionId === outcome.optionId);
            deliver(choice ? choice.name : undefined);
          },
          () => deliver(),
        );
    });
  }
}
