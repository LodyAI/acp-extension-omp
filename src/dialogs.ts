import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { z } from "zod";
import type { OmpApps } from "./mcp-apps.js";
import { prepareForm, type FormHost, type FormReply } from "./elicitation.js";

type Frame = Record<string, unknown>;
type Reply = FormReply;
type Pending = { toolCallId: string | undefined; controller: AbortController; timer?: NodeJS.Timeout };

export type DialogHost = {
  forms?: FormHost;
  permission?(request: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse>;
};

const id = z.string().refine((s) => s.trim().length > 0);
const timeout = z.number().int().positive().max(2_147_483_647).optional();
const approval = z.object({
  method: z.literal("select"), approval: z.literal(true), title: id,
  toolCallId: id, parentToolCallId: z.never().optional(), planFilePath: z.never().optional(),
  selectionMarker: z.never().optional(), markableCount: z.never().optional(), checkedIndices: z.never().optional(),
  options: z.array(z.string().min(1)), timeout,
});
const blocking = new Set(["select", "confirm", "input", "editor", "form", "ask"]);

/** One connection. A UI id cannot authorize two requests, even across prompts. */
export class OmpDialogs {
  private sessionId?: string;
  askEnabled = false;
  private readonly tools = new Map<string, string>();
  private readonly usedTools = new Set<string>();
  private readonly reserved = new Set<string>();
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly host: DialogHost,
    private readonly send: (frame: Frame) => void,
    private readonly waiting: (pending: boolean) => void,
    private readonly apps?: Pick<OmpApps, "decision" | "permissionInfo">,
  ) {}

  begin(sessionId: string): void {
    this.close();
    this.sessionId = sessionId;
  }

  close(options?: { dismissForms: boolean }): void {
    this.sessionId = undefined;
    this.tools.clear();
    this.usedTools.clear();
    for (const [key, task] of this.pending) {
      this.revoke(key);
      // OMP abort does not dismiss extension dialogs that lack a native cancellation signal.
      if (options?.dismissForms && task.toolCallId === undefined) this.reply(key, { cancelled: true });
    }
  }

  observe(frame: Frame): void {
    if (frame.type === "tool_execution_start" || frame.type === "tool_execution_end") {
      const key = frame.toolCallId;
      if (!this.sessionId || typeof key !== "string" || !key.trim()) return;
      const start = frame.type === "tool_execution_start";
      const fresh = !this.usedTools.has(key);
      this.usedTools.add(key);
      if (start && fresh && !("parentToolCallId" in frame) &&
        typeof frame.toolName === "string" && frame.toolName.trim()) {
        this.tools.set(key, frame.toolName);
      } else {
        this.tools.delete(key);
        for (const [id, task] of this.pending) {
          if (task.toolCallId !== key) continue;
          this.revoke(id);
          if (start) this.reply(id, { cancelled: true });
        }
      }
      return;
    }
    if (frame.type !== "extension_ui_request" || typeof frame.id !== "string" || !frame.id.trim()) return;
    if (frame.method === "cancel" && typeof frame.targetId === "string") {
      this.revoke(frame.targetId);
      return;
    }
    if (typeof frame.method !== "string" || !blocking.has(frame.method)) return;
    const requestId = frame.id;
    if (this.reserved.has(requestId)) {
      this.revoke(requestId);
      return this.reply(requestId, { cancelled: true });
    }
    this.reserved.add(requestId);
    const sessionId = this.sessionId;
    if (sessionId && this.host.forms && frame.approval !== true) {
      const form = prepareForm(frame, sessionId, this.host.forms, this.askEnabled);
      if (form) return this.wait(requestId, undefined, form.timeout, form.ask);
    }
    const parsed = approval.safeParse(frame);
    const ask = this.host.permission;
    if (!sessionId || !ask || !parsed.success || !this.tools.has(parsed.data.toolCallId)) {
      return this.reply(requestId, { cancelled: true });
    }
    const { toolCallId, title, options, timeout } = parsed.data;
    const app = this.apps?.permissionInfo(toolCallId, this.tools.get(toolCallId)!, requestId);
    // A second prompt for the same tool is not a second independently verified call.
    this.tools.delete(toolCallId);
    if (app === null) return this.reply(requestId, { cancelled: true });
    const once = options.filter((label) => label === "Approve" || label === "Approve Once");
    if (once.length !== 1 || options.filter((label) => label === "Deny").length !== 1) {
      return this.reply(requestId, { cancelled: true });
    }
    this.wait(requestId, toolCallId, timeout, async (signal) => {
      const { outcome } = await (app?.request ?? ask)({
        sessionId, toolCall: { toolCallId, title, status: "pending", kind: "other", ...app?.info },
        options: [
          { optionId: "once", name: once[0], kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      }, signal);
      if (outcome.outcome === "selected") {
        if (outcome.optionId === "once") return { value: once[0] };
        if (outcome.optionId === "deny") return { value: "Deny" };
      }
      return { cancelled: true };
    });
  }

  private wait(id: string, toolCallId: string | undefined, timeout: number | undefined, ask: (signal: AbortSignal) => Promise<Reply>): void {
    const task: Pending = { toolCallId, controller: new AbortController() };
    this.pending.set(id, task);
    if (this.pending.size === 1) this.waiting(true);
    const deliver = (reply: Reply) => {
      if (this.pending.get(id) !== task) return;
      this.pending.delete(id);
      if (!this.pending.size) this.waiting(false);
      clearTimeout(task.timer);
      if (toolCallId) this.apps?.decision(toolCallId, id, "value" in reply &&
        (reply.value === "Approve" || reply.value === "Approve Once"));
      this.reply(id, reply);
    };
    if (timeout !== undefined) {
      task.timer = setTimeout(() => {
        deliver({ cancelled: true });
        task.controller.abort();
      }, timeout);
    }
    // Never place the user's response on the notification drain: cancellation must still progress.
    void ask(task.controller.signal).then(deliver, () => deliver({ cancelled: true }));
  }

  private revoke(id: string): void {
    const task = this.pending.get(id);
    if (!task) return;
    this.pending.delete(id);
    if (!this.pending.size) this.waiting(false);
    clearTimeout(task.timer);
    task.controller.abort();
  }

  private reply(id: string, reply: Reply): void {
    this.send({ type: "extension_ui_response", id, ...reply });
  }
}
