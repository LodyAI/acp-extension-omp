import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import type {
  LodyMcpAppLoadRequest, LodyMcpAppLoadResponse, LodyMcpAppResourceReadRequest, LodyMcpAppResourceReadResponse,
  LodyMcpAppToolCallMeta, LodyMcpAppToolCallRequest, LodyMcpAppToolCallResponse, LodyMcpCallToolResult,
} from "acp-extension-core";
import { z } from "zod";
import type { DialogHost } from "./dialogs.js";
import type { OmpRpcTransport } from "./rpc-transport.js";
import { descriptor, McpTransport, unavailable, wireSize, type McpRequest, type Server, type Tool } from "./mcp-transport.js";

type Frame = Record<string, unknown>;
type Update = SessionNotification["update"];
type Identity = { sessionFile: string; sessionId: string };
type Route = { server: Server; tool: Tool; app: LodyMcpAppToolCallMeta };
type Session = Identity & { routes: Map<string, Route>; controller: AbortController };
type Invocation = {
  owner: Session;
  route: Route;
  scope: LodyMcpAppLoadRequest;
  args: Frame;
  controller: AbortController;
  gate?: { id: string; allowed: boolean };
  ticket?: string;
  waitingForStart?: NodeJS.Timeout;
  answered?: boolean;
  announced?: boolean;
  result?: LodyMcpCallToolResult;
  finished?: boolean;
  bytes: number;
};

const id = z.string().min(1).max(512).refine((v) => v.trim() === v && !/[\x00-\x1f\x7f]/.test(v));
const file = z.string().min(1).max(16_384);
const scope = { sessionFile: file.optional(), sessionId: id.optional() };
const args = z.record(z.string(), z.unknown());
const start = z.strictObject({ ...scope, type: z.literal("tool_execution_start"), toolCallId: id, toolName: id, args });
const request = z.strictObject({
  ...scope, type: z.literal("host_tool_call"), id, toolCallId: id, toolName: id, arguments: args,
});
const end = z.strictObject({
  ...scope, type: z.literal("tool_execution_end"), toolCallId: id, toolName: id, result: z.unknown(), isError: z.boolean(),
});
const selection = z.object({
  sessionFile: file, sessionId: id, isStreaming: z.literal(false), isSettled: z.literal(true),
  isCompacting: z.literal(false), hasPendingAsyncWork: z.literal(false), queuedMessageCount: z.literal(0),
});
const registered = z.strictObject({ toolNames: z.array(id) });
const text = z.object({
  type: z.literal("text"), text: z.string(),
  annotations: z.object({ audience: z.array(z.enum(["assistant", "user"])).optional() }).optional(),
});

function matches(frame: Frame, owner: Identity): boolean {
  return (!("sessionFile" in frame) || owner.sessionFile === frame.sessionFile) &&
    (!("sessionId" in frame) || owner.sessionId === frame.sessionId);
}

function toolInfo(item: Invocation) {
  const { server, tool } = item.route.app;
  return { title: server + " · " + tool, rawInput: item.args };
}

/** The host supplies the transport. No server process, endpoint or credential is passed to OMP. */
export class OmpApps {
  private readonly mcp: McpTransport;
  private owner?: Session;
  private installed = false;
  private configuring = false;
  private working = false;
  private readonly calls = new Map<string, Invocation>();
  private readonly registrations = new Map<string, string>();
  private readonly tickets = new Set<string>();
  private readonly seen = new Set<string>();
  private bytes = 0;
  private waiting = 0;
  private views = 0;

  constructor(
    private readonly rpc: OmpRpcTransport,
    send: McpRequest,
    private readonly permission: DialogHost["permission"],
    private readonly publish: (notice: SessionNotification, allow?: () => boolean) => Promise<void>,
    private readonly dialog: (pending: boolean) => void,
  ) {
    this.mcp = new McpTransport(send);
  }

  get registered(): boolean { return this.installed; }

  private async verify(owner: Session, idle = false): Promise<void> {
    if (owner !== this.owner || owner.controller.signal.aborted) unavailable();
    const state = await this.rpc.optionalSnapshot("get_state", (_, exact) => {
      if (!exact) unavailable();
      if (idle) this.working = false;
    });
    if (owner !== this.owner || owner.controller.signal.aborted) unavailable();
    if (!state || typeof state !== "object" || !("sessionFile" in state) || !("sessionId" in state) ||
      state.sessionFile !== owner.sessionFile || state.sessionId !== owner.sessionId) {
      this.rpc.close();
      unavailable();
    }
    if (idle && (this.working || !selection.safeParse(state).success)) unavailable();
  }

  private async register(routes: Map<string, Route>): Promise<void> {
    const tools = Array.from(routes, ([name, { tool }]) => ({
      name, description: tool.description?.trim() || tool.name, label: tool.name,
      parameters: tool.inputSchema, loadMode: "essential",
    }));
    // Keep host messages below OMP's unchunked 1 MiB frame limit, including the envelope.
    if (wireSize(tools) > 1024 * 1024 - 1024) unavailable();
    const timer = setTimeout(() => this.rpc.close(), 5_000);
    this.configuring = true;
    try {
      const result = await this.rpc.requestWithId("apps-" + randomUUID(), "set_host_tools", { tools }, undefined,
        (_, exact) => { if (!exact) unavailable(); });
      if (!isDeepStrictEqual(registered.safeParse(result).data?.toolNames, [...routes.keys()])) unavailable();
      this.installed = routes.size > 0;
    } catch {
      this.rpc.close();
      unavailable();
    } finally {
      clearTimeout(timer);
      this.configuring = false;
    }
  }

  async prepare(values: Server[], state: unknown): Promise<void> {
    const selected = selection.safeParse(state).data;
    if (!selected) unavailable();
    const owner: Session = { sessionFile: selected.sessionFile, sessionId: selected.sessionId,
      controller: new AbortController(), routes: new Map() };
    this.owner = owner;
    const timeout = setTimeout(() => owner.controller.abort(), 20_000);
    try {
      const prefix = "app_" + randomUUID().replaceAll("-", "").slice(0, 16) + "_";
      for (const server of values) {
        const previous = this.registrations.get(server.serverId);
        if (previous ? previous !== server.name : this.registrations.size >= 1024) unavailable();
        this.registrations.set(server.serverId, server.name);
        // Session setup has not returned an ACP identity yet.
        const tools = await this.mcp.catalog(server, undefined, owner.controller.signal);
        for (const tool of tools.values()) {
          const app = descriptor(server, tool);
          if (!app) continue;
          if (owner.routes.size >= 64) unavailable();
          const alias = prefix + owner.routes.size + "_" + tool.name.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 32);
          owner.routes.set(alias, { server, tool, app });
        }
      }
      if (!owner.routes.size) { this.retire(); return; }
      await this.verify(owner, true);
      if (this.working || owner.controller.signal.aborted) unavailable();
      await this.register(owner.routes);
      await this.verify(owner, true);
    } catch {
      this.retire();
      if (this.installed) this.rpc.close();
      unavailable();
    } finally { clearTimeout(timeout); }
  }

  retire(): void {
    this.owner?.controller.abort();
    this.owner = undefined;
    for (const item of this.calls.values()) {
      clearTimeout(item.waitingForStart);
      item.controller.abort();
    }
    this.calls.clear();
    this.bytes = 0;
  }

  async clear(): Promise<void> {
    this.retire();
    if (this.installed) await this.register(new Map());
  }

  settle(reply = false): void {
    for (const item of this.calls.values()) {
      if (!item.finished) this.revoke(item, reply);
    }
  }

  private active(item: Invocation): boolean {
    return this.owner === item.owner && !item.owner.controller.signal.aborted && !item.controller.signal.aborted &&
      this.calls.get(item.scope.toolCallId) === item;
  }

  private update(item: Invocation, update: Update, allow?: () => boolean): Promise<void> {
    return this.publish({ sessionId: item.scope.sessionId, update }, allow);
  }

  private reserve(bytes: number, more: number): boolean {
    for (const previous of this.calls.values()) {
      if (this.bytes + bytes <= 16 * 1024 * 1024 && this.calls.size + more <= 128) return true;
      if (previous.finished) this.revoke(previous);
    }
    return this.bytes + bytes <= 16 * 1024 * 1024 && this.calls.size + more <= 128;
  }

  private revoke(item: Invocation, reply = true): void {
    if (this.calls.get(item.scope.toolCallId) !== item) return;
    clearTimeout(item.waitingForStart);
    this.calls.delete(item.scope.toolCallId);
    item.controller.abort();
    this.bytes -= item.bytes;
    if (reply && item.ticket && !item.answered) this.answer(item.ticket);
    if (item.announced && !item.finished) {
      void this.update(item, { sessionUpdate: "tool_call_update", toolCallId: item.scope.toolCallId,
        status: "failed" }).catch(() => this.rpc.close());
    }
  }

  // Capture the actual one-shot decision only when the owning dialog delivers its reply.
  permissionInfo(toolCallId: string, name: string, uiId: string) {
    const route = this.owner?.routes.get(name);
    if (!route) return;
    const item = this.calls.get(toolCallId);
    const ask = this.permission;
    if (!ask || !item || item.route !== route || item.gate?.id !== uiId || item.ticket ||
      item.finished || !this.active(item)) return null;
    const request: typeof ask = (params, signal) =>
      this.mcp.bounded(AbortSignal.any([item.controller.signal, signal]), 120_000, (cancel) => ask(params, cancel));
    return { info: toolInfo(item), request };
  }

  decision(toolCallId: string, uiId: string, allowed: boolean): void {
    const item = this.calls.get(toolCallId);
    if (item?.gate?.id === uiId && !item.ticket && this.active(item)) item.gate.allowed = allowed;
  }

  // OMP can issue a ticket before broadcasting the start, or ask for native
  // approval after the start and only then issue a ticket. Neither frame alone
  // authorizes execution. Retain both in the same bounded invocation table.
  private pair(frame: Frame, admitted: boolean, item: Invocation | undefined, ticket?: string): boolean {
    const owner = this.owner;
    if (!owner || !admitted || !matches(frame, owner)) return false;
    const value = ticket ? request.safeParse(frame).data : start.safeParse(frame).data;
    if (!value) return false;
    const route = owner.routes.get(value.toolName);
    const input = value.type === "host_tool_call" ? value.arguments : value.args;
    if (!route || !isDeepStrictEqual(input, ticket ? frame.arguments : frame.args)) return false;
    if (!item) {
      const bytes = wireSize(input);
      if (bytes > 256 * 1024 || !this.reserve(bytes, 1)) return false;
      const pending: Invocation = {
        owner, route, args: input, scope: { sessionId: owner.sessionFile, toolCallId: value.toolCallId },
        controller: new AbortController(), bytes, ticket,
      };
      this.bytes += bytes;
      this.calls.set(value.toolCallId, pending);
      if (ticket) pending.waitingForStart = setTimeout(() => this.revoke(pending), 2_000);
      return true;
    }
    if (!this.active(item) || item.route !== route || !isDeepStrictEqual(input, item.args)) return false;
    if (ticket) {
      if (item.ticket || (item.gate && !item.gate.allowed)) return false;
      item.ticket = ticket;
    } else {
      if (!item.waitingForStart || !item.ticket) return false;
      clearTimeout(item.waitingForStart);
      item.waitingForStart = undefined;
    }
    void this.execute(item, item.ticket);
    return true;
  }

  observe(frame: Frame, admitted: boolean): void {
    if (frame.type === "agent_start" || frame.type === "tool_execution_start" ||
      frame.type === "manual_compaction_start" || frame.type === "auto_compaction_start") {
      this.working = true;
      if (this.configuring) { this.rpc.close(); return; }
    }
    const owner = this.owner;
    const key = typeof frame.toolCallId === "string" ? frame.toolCallId : undefined;
    const item = key ? this.calls.get(key) : undefined;
    if (frame.type === "tool_execution_start" || frame.type === "host_tool_call" || frame.type === "tool_execution_end") {
      // Never evict a tombstone and later assign an old view ID to a different invocation.
      const fresh = key && !this.seen.has(key) && this.seen.size < 32_768 && id.safeParse(key).success;
      if (fresh) this.seen.add(key);
      if (frame.type !== "tool_execution_end") {
        let ticket: string | undefined;
        if (frame.type === "host_tool_call") {
          ticket = id.safeParse(frame.id).data;
          if (!ticket || this.tickets.has(ticket) || this.tickets.size >= 32_768) { this.rpc.close(); return; }
          this.tickets.add(ticket);
        }
        if ((!fresh && !item) || !this.pair(frame, admitted, item, ticket)) {
          if (item && (!ticket || !item.finished)) this.revoke(item);
          if (ticket) this.answer(ticket);
        }
        return;
      }
    }
    if (frame.type === "extension_ui_request") {
      if (frame.method === "cancel") {
        for (const pending of this.calls.values()) {
          if (pending.gate && pending.gate.id === frame.targetId && !pending.finished) this.revoke(pending);
        }
      } else if (item && !item.finished && (frame.method === "select" || frame.approval === true)) {
        if (item.gate || item.ticket || !admitted || !matches(frame, item.owner) || typeof frame.id !== "string" ||
          "parentToolCallId" in frame || "subagentId" in frame || "parentTaskId" in frame) this.revoke(item);
        else item.gate = { id: frame.id, allowed: false };
      }
      return;
    }
    if (frame.type === "host_tool_cancel") {
      const target = id.safeParse(frame.targetId).data;
      if (target && this.tickets.size < 32_768) this.tickets.add(target);
      for (const pending of this.calls.values()) {
        if (pending.ticket && pending.ticket === frame.targetId && !pending.finished) this.revoke(pending, false);
      }
      return;
    }
    if (frame.type === "tool_execution_end" && item && !item.finished) {
      const value = end.safeParse(frame).data;
      if (!value || !matches(frame, item.owner) || item.owner.routes.get(value.toolName) !== item.route ||
        !item.answered || !item.result || value.isError !== !!item.result.isError) return this.revoke(item);
      item.finished = true;
      void this.update(item, { sessionUpdate: "tool_call_update", toolCallId: item.scope.toolCallId,
        status: value.isError ? "failed" : "completed" }).catch(() => this.rpc.close());
    }
  }

  private answer(ticket: string, result?: LodyMcpCallToolResult): void {
    let content = result?.content.flatMap((block) => {
      const value = text.safeParse(block).data;
      const audience = value?.annotations?.audience;
      return value && (!audience || audience.includes("assistant")) ? [{ type: "text", text: value.text }] : [];
    });
    if (content && wireSize(content) > 256 * 1024) {
      content = [{ type: "text", text: "The app returned a large result. Open the view for details." }];
    }
    void this.rpc.send({ type: "host_tool_result", id: ticket, isError: !result || !!result.isError, result: {
      content: content?.length ? content : [{ type: "text", text: result && !result.isError
        ? "The app returned no text." : "MCP app tool failed." }], details: {},
    } }).catch(() => this.rpc.close());
  }

  private async approve(item: Invocation): Promise<void> {
    if (item.gate) {
      if (!item.gate.allowed) unavailable();
      return;
    }
    const ask = this.permission;
    if (!ask) unavailable();
    if (++this.waiting === 1) this.dialog(true);
    try {
      const { outcome } = await this.mcp.bounded(item.controller.signal, 120_000, (signal) => ask({
        sessionId: item.scope.sessionId, toolCall: {
          toolCallId: item.scope.toolCallId, ...toolInfo(item), kind: "other", status: "pending",
        },
        options: [
          { optionId: "once", name: "Approve", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      }, signal));
      if (outcome.outcome !== "selected" || outcome.optionId !== "once") unavailable();
    } finally {
      if (--this.waiting === 0) this.dialog(false);
    }
  }

  private async execute(item: Invocation, ticket: string): Promise<void> {
    const { route, scope, owner } = item;
    try {
      await this.approve(item);
      if (!this.active(item)) return;
      await this.verify(owner);
      if (!this.active(item)) return;
      const tools = await this.mcp.catalog(route.server, { sessionId: scope.sessionId }, item.controller.signal);
      if (!isDeepStrictEqual(tools.get(route.tool.name), route.tool) || !this.active(item)) unavailable();
      await this.verify(owner);
      if (!this.active(item)) return;
      await this.update(item, {
        sessionUpdate: "tool_call", toolCallId: scope.toolCallId, title: toolInfo(item).title, kind: "other",
        status: "in_progress", _meta: { is_mcp_tool_call: true, lody: { mcpApp: route.app } },
      }, () => {
        if (!this.active(item)) return false;
        item.announced = true;
        return true;
      });
      if (!this.active(item)) return;
      await this.verify(owner);
      if (!this.active(item)) return;
      const result = await this.mcp.invoke(route.server, scope, route.tool.name, item.args, item.controller.signal);
      if (!this.active(item)) return;
      await this.verify(owner);
      if (!this.active(item)) return;
      const bytes = wireSize(result);
      if (!this.reserve(bytes, 0)) unavailable();
      item.bytes += bytes;
      this.bytes += bytes;
      item.result = result;
      item.answered = true;
      this.answer(ticket, result);
    } catch {
      if (!this.active(item)) return;
      this.revoke(item);
    }
  }

  private async view<T>(scope: LodyMcpAppLoadRequest, query: (item: Invocation) => T | Promise<T>): Promise<T> {
    const item = this.calls.get(scope.toolCallId);
    if (!item?.announced || scope.sessionId !== item.scope.sessionId || !this.active(item) || this.views >= 16) unavailable();
    this.views++;
    try {
      await this.verify(item.owner);
      if (!this.active(item)) unavailable();
      const response = query(item);
      if (!(response instanceof Promise)) return response;
      const result = await response;
      if (!this.active(item)) unavailable();
      await this.verify(item.owner);
      if (!this.active(item)) unavailable();
      return result;
    } finally {
      this.views--;
    }
  }

  load(request: LodyMcpAppLoadRequest): Promise<LodyMcpAppLoadResponse> {
    return this.view(request, (item) => ({
      app: item.route.app, toolInput: item.args, toolResult: item.result ?? null,
    }));
  }

  read(request: LodyMcpAppResourceReadRequest): Promise<LodyMcpAppResourceReadResponse> {
    return this.view(request, (item) =>
      this.mcp.read(item.route.server, item.scope, request.uri, item.controller.signal));
  }

  call(request: LodyMcpAppToolCallRequest): Promise<LodyMcpAppToolCallResponse> {
    return this.view(request, async (item) => {
      const server = item.route.server;
      const tools = await this.mcp.catalog(server, item.scope, item.controller.signal);
      const tool = tools.get(request.name);
      const visibility = tool?._meta?.ui?.visibility;
      if (!tool || (visibility && !visibility.includes("app")) || !this.active(item)) unavailable();
      await this.verify(item.owner);
      if (!this.active(item)) unavailable();
      return this.mcp.invoke(server, item.scope, request.name, request.arguments ?? {}, item.controller.signal);
    });
  }
}
