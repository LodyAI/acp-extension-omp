import { setImmediate } from "node:timers/promises";
import { appendFile, link, mkdir, readFile, realpath, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { isLodyPromptSuggestion, type LodyPromptSuggestion, isLodySubagentEvent, type RateLimitsUpdate, type LodySteerRequest, type LodySessionActivityUpdate, type LodySessionMeta, type LodySubagentEvent } from "acp-extension-core";
import type { OmpHost } from "../src/connection.js";
import type { DialogHost } from "../src/dialogs.js";
import { tmpdir } from "node:os";
import { basename, join, win32 } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as acp from "@agentclientprotocol/sdk";
import type { SessionUsageUpdate } from "acp-extension-core";
import { startupConfig } from "../src/configuration.js";
import { agentEnd } from "../src/settlement.js";
import { isAbsolutePath } from "../src/state.js";
import { rpcPeer, temporaryDirectory } from "./fixtures.js";

type Peer = ReturnType<typeof peer>;
type State = {
  sessionFile: string;
  sessionId?: string;
  thinkingLevel: string;
  model: { provider: string; id: string; name: string };
  sessionName?: string;
  planModeEnabled?: boolean;
};

function peer(options: Omit<OmpHost, "update" | "usage" | "failure"> = {}) {
  const state: State = {
    sessionFile: join(tmpdir(), "omp-session.jsonl"),
    sessionId: "native-omp-session",
    thinkingLevel: "high",
    model: { provider: "fixture", id: "model", name: "Fixture" },
    sessionName: "Previous user title",
  };
  const models = [
    state.model,
    { provider: "other", id: "family/x", name: "Fixture" },
    { provider: "org/branch", id: "leaf", name: "Branch" },
  ];
  const p = rpcPeer(state, options);
  const { onCommand, reply, emit } = p;
  onCommand("get_session_stats", (command) => reply(command, { sessionFile: state.sessionFile }));
  onCommand("get_available_models", (command) => reply(command, { models }));
  onCommand("fork", (command) => reply(command, { cancelled: false }));
  onCommand("prompt", (command) => {
    reply(command);
    emit({ type: "message_update", messageId: "assistant-1", message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", delta: "hello" } });
    emit({ type: "prompt_result", id: command.id, agentInvoked: true, status: "completed", sessionSettled: true });
  });
  onCommand("abort", (command) => {
    reply(command);
    const prompt = p.received.findLast((candidate) => candidate.type === "prompt");
    if (!prompt) throw new Error("Abort has no active prompt");
    emit({ type: "prompt_result", id: prompt.id, agentInvoked: true, status: "aborted", sessionSettled: true });
  });
  onCommand("set_model", (command) => {
    const selected = models.find((model) => model.provider === command.provider && model.id === command.modelId);
    if (!selected) return emit({ type: "response", id: command.id, command: command.type, success: false });
    state.model = selected;
    reply(command, selected);
  });
  onCommand("set_session_name", (command) => {
    const name = String(command.name).replace(/\p{Cc}/gu, " ").replace(/ +/g, " ").trim();
    if (name) state.sessionName = name;
    emit({ type: "response", id: command.id, command: command.type, success: !!name });
  });
  return { ...p, models };
}

describe("OMP RPC connection", () => {

  describe("038 MCP Apps", () => {
    type Frame = Record<string, unknown>;
    type Send = NonNullable<OmpHost["mcp"]>;
    const alpha = { type: "acp", name: "alpha", serverId: "alpha-private" } as const;
    const beta = { type: "acp", name: "beta", serverId: "beta-private" } as const;
    const inputSchema = { type: "object", properties: { value: { type: "number" } } };
    const tool = { name: "show", inputSchema, description: "Open a card", _meta: { ui: { resourceUri: "ui://card/index" } } };
    const embedded = { name: "edit", inputSchema, _meta: { ui: { visibility: ["app"] } } };
    const args = { value: 1 };
    const complete = (value: Frame) => ({ result: { resultType: "complete", ...value } });
    const done = { content: [{ type: "text", text: "success" }] };
    const once = { outcome: { outcome: "selected", optionId: "once" } } as const;
    const idle = { isSettled: true, isStreaming: false, isCompacting: false, hasPendingAsyncWork: false, queuedMessageCount: 0 };

    function fixture(options: { send?: Send; permission?: OmpHost["permission"]; ready?: boolean } = {}) {
      const sent: Parameters<Send>[0][] = [];
      const activity: string[] = [];
      const approvals: acp.RequestPermissionRequest[] = [];
      const p = peer({
        mcp: async (message, signal) => {
          sent.push(message);
          if (options.send) return options.send(message, signal);
          return complete(message.method === "tools/list" ? { tools: [tool, embedded] } : done);
        },
        permission: async (request, signal) => {
          approvals.push(request);
          return options.permission ? options.permission(request, signal) : once;
        },
        activity: (level) => { activity.push(level.state); },
      });
      Object.assign(p.state, idle);
      if (options.ready !== false) p.emit({ type: "ready" });
      p.onCommand("set_subagent_subscription", (c) => p.reply(c, { level: c.level }));
      const aliases: string[][] = [];
      p.onCommand("set_host_tools", (c) => {
        const toolNames = (c.tools as { name: string }[]).map((t) => t.name);
        aliases.push(toolNames);
        p.reply(c, { toolNames });
      });
      const open = (mcpServers: acp.McpServer[] = [alpha]) => p.connection.newSession({ cwd: "/work", mcpServers });
      const scope = { sessionId: p.state.sessionFile, toolCallId: "call" };
      const app = () => p.connection.mcpApps(scope.sessionId);
      const results: Frame[] = [];
      const turn = (frames?: (start: Frame, call: Frame) => Frame[], index = 0) => {
        const toolName = aliases.at(-1)?.[index];
        const start = { type: "tool_execution_start", toolName, toolCallId: scope.toolCallId, args };
        const call = { type: "host_tool_call", toolName, id: "ticket-" + results.length,
          toolCallId: scope.toolCallId, arguments: args };
        p.onCommand("prompt", (command) => {
          p.onCommand("host_tool_result", (answer) => {
            results.push(answer);
            p.emitBatch([
              { type: "tool_execution_end", toolName, toolCallId: scope.toolCallId, result: answer.result, isError: answer.isError },
              { type: "prompt_result", id: command.id, agentInvoked: true, status: "completed", sessionSettled: true },
            ]);
          });
          p.reply(command);
          p.emitBatch([{ type: "agent_start" }, ...(frames ? frames(start, call) : [start, call])]);
        });
        return p.connection.prompt({ sessionId: scope.sessionId, prompt: [{ type: "text", text: "show" }] });
      };
      const invocations = () => sent.filter((v) => v.method === "tools/call");
      return { p, open, app, sent, invocations, aliases, approvals, activity, results, turn, scope };
    }

    it.each(["new", "load", "resume", "fork"] as const)("registers a new alias after clearing the old owner on %s", async (op) => {
      const f = fixture();
      const directory = await temporaryDirectory("omp-apps-");
      const source = join(directory, "source.jsonl");
      const target = join(directory, "target.jsonl");
      await Promise.all([source, target].map((path) => writeFile(path, '{"type":"session"}\n')));
      f.p.state.sessionFile = source;
      await f.open();
      f.p.onCommand("fork", (c) => {
        f.p.state.sessionFile = target;
        f.p.state.sessionId = "fork";
        f.p.reply(c, { cancelled: false });
      });
      const next = { cwd: directory, sessionId: source, mcpServers: [beta] };
      const { connection } = f.p;
      await (op === "fork" ? connection.forkSession(next) : op === "load" ? connection.loadSession(next) :
        op === "resume" ? connection.resumeSession(next) : connection.newSession(next));
      expect(f.aliases).toEqual([[expect.any(String)], [], [expect.any(String)]]);
      expect(f.aliases[2]).not.toEqual(f.aliases[0]);
      expect(f.sent.map((m) => [m.serverId, m.sessionId])).toEqual([[alpha.serverId, undefined], [beta.serverId, undefined]]);
      const commands = f.p.received.map((c) => c.type);
      const mutation = commands.lastIndexOf(op === "fork" ? "fork" : op === "new" ? "new_session" : "switch_session");
      expect(commands.indexOf("set_host_tools", commands.indexOf("set_host_tools") + 1)).toBeLessThan(mutation);
    });

    it("keeps paginated same-name tools isolated, uses one fallback approval and re-reads app visibility", async () => {
      let visible = true;
      const f = fixture({ send: async ({ method, params, serverId }) => {
        if (method === "tools/list") return complete(params.cursor
          ? { tools: [visible ? embedded : { ...embedded, _meta: { ui: { visibility: ["model"] } } }] }
          : { tools: [tool], nextCursor: "page-2" });
        return complete({ content: [{ type: "text", text: serverId === beta.serverId ? "B" : "A" }] });
      } });
      await f.open([alpha, beta]);
      expect(new Set(f.aliases[0]).size).toBe(2);
      await f.turn(undefined, 1);
      expect(f.approvals).toMatchObject([{ toolCall: { title: "beta · show", rawInput: args } }]);
      expect(f.activity).toContain("requires_action");
      expect(f.activity.at(-1)).toBe("idle");
      expect(f.results).toMatchObject([{ isError: false, result: { content: [{ text: "B" }] } }]);
      expect(await f.app().load(f.scope)).toMatchObject({ app: { server: "beta" }, toolInput: args });
      await f.app().call({ ...f.scope, name: "edit" });
      visible = false;
      await expect(f.app().call({ ...f.scope, name: "edit" })).rejects.toThrow("unavailable");
      expect(f.invocations().map((m) => [m.serverId, m.params.name])).toEqual([[beta.serverId, "show"], [beta.serverId, "edit"]]);
      await f.turn();
      expect(f.results.at(-1)).toMatchObject({ isError: true });
      await expect(f.app().load(f.scope)).rejects.toThrow("unavailable");
    });

    it.each(["no ready", "busy", "duplicate name", "duplicate server", "repeated cursor", "duplicate tool",
      "malformed visibility", "unknown version", "input required", "too large", "hidden tools", "bad reply", "partial install", "changed identity"] as const)(
      "prevents unsafe registration on %s", async (problem) => {
        const f = fixture({ ready: problem !== "no ready", send: async () => {
          if (problem === "repeated cursor") return complete({ tools: [], nextCursor: "again" });
          if (problem === "unknown version") return { error: { code: -32022, message: "private failure" } };
          if (problem === "input required") return { result: { resultType: "input_required", tools: [tool] } };
          if (problem === "duplicate tool") return complete({ tools: [tool, tool] });
          if (problem === "too large") return complete({ tools: [tool], other: "x".repeat(1024 * 1024) });
          if (problem === "hidden tools") return complete({ tools: [embedded, { ...tool, _meta: { ui: { visibility: ["app"] } } }] });
          if (problem === "malformed visibility") return complete({ tools: [{ ...tool, _meta: { ui: { visibility: "app" } } }] });
          return complete({ tools: [tool] });
        } });
        if (problem === "busy") Object.assign(f.p.state, { isStreaming: true });
        if (problem === "bad reply") f.p.onCommand("set_host_tools", (c) => f.p.emit({
          type: "response", id: c.id, success: true, data: { toolNames: (c.tools as { name: string }[]).map((t) => t.name) },
        }));
        if (problem === "partial install") f.p.onCommand("set_host_tools", (c) => f.p.reply(c, { toolNames: [] }));
        if (problem === "changed identity") f.p.onCommand("set_host_tools", (c) => {
          f.p.state.sessionId = "other";
          f.p.reply(c, { toolNames: (c.tools as { name: string }[]).map((t) => t.name) });
        });
        const opened = f.open(problem === "duplicate server" ? [alpha, { ...alpha, name: "duplicate" }] :
          problem === "duplicate name" ? [alpha, { ...beta, name: "alpha" }] : [alpha]);
        if (problem === "hidden tools") await opened;
        else await expect(opened).rejects.toThrow("unavailable");
        if (["bad reply", "partial install", "changed identity"].includes(problem)) {
          expect(f.p.failures).toHaveLength(1);
          await expect(f.open([])).rejects.toThrow();
        } else expect(f.p.received.some((c) => c.type === "set_host_tools")).toBe(false);
      });

    it.each(["partial uninstall", "registration reuse", "new activation fails"] as const)("does not inherit old routes after %s", async (problem) => {
      const f = fixture();
      await f.open();
      await f.turn();
      const old = f.app();
      if (problem === "partial uninstall") f.p.onCommand("set_host_tools", (c) => f.p.reply(c, { toolNames: ["old"] }));
      if (problem === "new activation fails") f.p.onCommand("get_available_models", (c) => f.p.reply(c, { models: [] }));
      await expect(f.open(problem === "registration reuse" ? [{ ...alpha, name: "other" }] : [beta])).rejects.toThrow();
      await expect(old.load(f.scope)).rejects.toThrow("unavailable");
      expect(f.p.failures.length).toBe(problem === "registration reuse" ? 0 : 1);
    });

    it("pairs a host request with its later start without preauthorizing or double dispatching", async () => {
      vi.useFakeTimers();
      try {
        const f = fixture();
        await f.open();
        let later!: Frame;
        const work = f.turn((start, call) => { later = start; return [call]; });
        await vi.advanceTimersByTimeAsync(1_999);
        expect(f.results).toEqual([]);
        expect(f.approvals).toEqual([]);
        expect(f.sent.map((v) => v.method)).toEqual(["tools/list"]);
        await expect(f.app().load(f.scope)).rejects.toThrow("unavailable");
        f.p.emit(later);
        await work;
        await vi.advanceTimersByTimeAsync(2_000);
        expect(f.approvals).toMatchObject([{ toolCall: { toolCallId: "call", rawInput: args } }]);
        expect(f.invocations()).toMatchObject([{ serverId: alpha.serverId, params: { name: "show", arguments: args } }]);
        expect(f.results).toMatchObject([{ id: "ticket-0", isError: false }]);
        await expect(f.app().load(f.scope)).resolves.toMatchObject({ toolInput: args, toolResult: done });
      } finally { vi.useRealTimers(); }
    });

    it.each(["timeout", "native cancel", "prompt cancel", "settled"] as const)(
      "retires an unmatched host request on %s and rejects a replay", async (reason) => {
        vi.useFakeTimers();
        try {
          const f = fixture();
          await f.open();
          let later!: Frame;
          const work = f.turn((start, call) => { later = start; return [call]; });
          await vi.advanceTimersByTimeAsync(0);
          const prompt = f.p.received.find((v) => v.type === "prompt")!;
          if (reason === "timeout") await vi.advanceTimersByTimeAsync(2_000);
          else if (reason === "prompt cancel") await f.p.connection.cancel({ sessionId: f.scope.sessionId });
          else {
            if (reason === "native cancel") f.p.emit({ type: "host_tool_cancel", id: "stop", targetId: "ticket-0" });
            f.p.emit({ type: "prompt_result", id: prompt.id, agentInvoked: true, status: "completed", sessionSettled: true });
          }
          await work;
          await vi.advanceTimersByTimeAsync(2_000);
          if (reason === "timeout") expect(f.results).toMatchObject([{ id: "ticket-0", isError: true }]);
          else expect(f.results).toEqual([]);
          await f.turn((_, call) => [later, { ...call, id: "other-ticket" }]);
          expect(f.results.at(-1)).toMatchObject({ id: "other-ticket", isError: true });
          expect(f.approvals).toEqual([]);
          expect(f.invocations()).toEqual([]);
          await expect(f.app().load(f.scope)).rejects.toThrow("unavailable");
        } finally { vi.useRealTimers(); }
      });

    it.each(["child", "foreign", "wrong alias", "arguments", "approval conflict", "ended", "second start"] as const)(
      "rejects an early host request followed by %s", async (cause) => {
        const f = fixture();
        await f.open();
        f.p.onCommand("extension_ui_response", () => {});
        await f.turn((start, call) => {
          switch (cause) {
            case "child": return [call, { ...start, parentToolCallId: "other" }];
            case "foreign": return [call, { ...start, sessionId: "other" }];
            case "wrong alias": return [call, { ...start, toolName: "unknown" }];
            case "arguments": return [call, { ...start, args: { value: 2 } }];
            case "approval conflict": return [call, { type: "extension_ui_request", id: "ask", approval: true,
              method: "select", toolCallId: "call", title: "Approve?", options: ["Approve Once", "Deny"] }, start];
            case "ended": return [call, { ...start, type: "tool_execution_end", result: {}, isError: true }, start];
            case "second start": return [call, start, start];
          }
        });
        expect(f.results).toMatchObject([{ id: "ticket-0", isError: true }]);
        if (cause !== "second start") expect(f.approvals).toEqual([]);
        expect(f.invocations()).toEqual([]);
        await expect(f.app().load(f.scope)).rejects.toThrow("unavailable");
      });

    it.each(["child", "other file", "wrong start", "duplicate", "wrong owner", "wrong alias", "wrong args",
      "unapproved", "retracted", "after end", "denied", "changed descriptor", "backend error", "missing result"] as const)(
      "never exposes an app result for %s", async (problem) => {
        let first = true;
        const f = fixture({
          permission: async () => problem === "denied" ? { outcome: { outcome: "cancelled" } } : once,
          send: async ({ method }) => {
            if (method === "tools/list") {
              const changed = !first && problem === "changed descriptor";
              first = false;
              return complete({ tools: [changed ? { ...tool, description: "changed" } : tool] });
            }
            if (problem === "backend error") throw new Error("private failure");
            if (problem === "missing result") return complete({ content: "private failure" });
            return complete(done);
          },
        });
        await f.open();
        f.p.onCommand("extension_ui_response", () => {});
        await f.turn((start, call) => {
          const ask = { type: "extension_ui_request", id: "gate", method: "select", title: "Confirm",
            toolCallId: "call", approval: true, options: ["Approve", "Deny"] };
          switch (problem) {
            case "child": return [{ ...start, parentToolCallId: "outer" }, call];
            case "other file": return [{ ...start, sessionFile: "/other.jsonl" }, call];
            case "wrong start": return [{ ...start, toolName: "other" }, call];
            case "duplicate": return [start, start, call];
            case "wrong owner": return [start, { ...call, sessionId: "other" }];
            case "wrong alias": return [start, { ...call, toolName: "other" }];
            case "wrong args": return [start, { ...call, arguments: { value: 2 } }];
            case "unapproved": return [start, ask, call];
            case "retracted": return [start, ask, { type: "extension_ui_request", method: "cancel", id: "undo", targetId: "gate" }, call];
            case "after end": return [start, { type: "agent_end", yielded: true, messages: [] }, call];
            default: return [start, call];
          }
        });
        expect(f.results).toMatchObject([{ isError: true, result: { content: [{ text: "MCP app tool failed." }] } }]);
        expect(f.invocations()).toHaveLength(["backend error", "missing result"].includes(problem) ? 1 : 0);
        expect(JSON.stringify(f.p.updates)).not.toContain("private failure");
        await expect(f.app().load(f.scope)).rejects.toThrow("unavailable");
      });

    it("keeps an MCP error result for the view and ends the native call as failed", async () => {
      const f = fixture({ send: async ({ method }) => complete(method === "tools/list" ?
        { tools: [tool] } : { ...done, isError: true, _meta: { detail: "private" } }) });
      await f.open();
      await f.turn();
      expect(f.results).toMatchObject([{ isError: true }]);
      expect(JSON.stringify(f.results)).not.toContain("private");
      expect(f.p.updates.at(-1)?.update).toMatchObject({ sessionUpdate: "tool_call_update", status: "failed" });
      expect(await f.app().load(f.scope)).toMatchObject({ toolResult: { isError: true, _meta: { detail: "private" } } });
    });

    it.each(["prompt", "native", "timeout", "collision", "disconnect"] as const)("revokes an unanswered host call on %s", async (cause) => {
      vi.useFakeTimers();
      try {
        const pending = Promise.withResolvers<unknown>();
        const started = Promise.withResolvers<AbortSignal>();
        const f = fixture({ send: async ({ method }, signal) => {
          if (method === "tools/list") return complete({ tools: [tool] });
          started.resolve(signal);
          return pending.promise;
        } });
        await f.open();
        const views = f.app();
        const work = f.turn();
        const signal = await started.promise;
        const command = f.p.received.find((v) => v.type === "prompt")!;
        if (cause === "native") {
          f.p.emitBatch([{ type: "host_tool_cancel", id: "stop", targetId: "ticket-0" },
            { type: "prompt_result", id: command.id, agentInvoked: true, status: "aborted", sessionSettled: true }]);
        } else if (cause === "prompt") await f.p.connection.cancel({ sessionId: f.scope.sessionId });
        else if (cause === "collision") f.p.emit({ type: "tool_execution_start", toolCallId: "call", toolName: "other", args });
        else if (cause === "timeout") await vi.advanceTimersByTimeAsync(60_000);
        else f.p.close();
        if (cause === "disconnect") await expect(work).rejects.toThrow("closed");
        else await expect(work).resolves.toEqual({ stopReason: ["timeout", "collision"].includes(cause) ? "end_turn" : "cancelled" });
        expect(signal.aborted).toBe(true);
        pending.resolve(complete(done));
        await expect(views.load(f.scope)).rejects.toThrow("unavailable");
        if (cause === "timeout" || cause === "collision") expect(f.results).toMatchObject([{ isError: true }]);
        else expect(f.results).toEqual([]);
        expect(f.p.updates.some((u) => u.update.sessionUpdate === "tool_call_update" && u.update.status === "completed")).toBe(false);
      } finally { vi.useRealTimers(); }
    });

    it("revokes the fallback permission, including a late selection, without waiting for a non-cooperative peer", async () => {
      vi.useFakeTimers();
      try {
        const waiting = Promise.withResolvers<AbortSignal>();
        const choice = Promise.withResolvers<acp.RequestPermissionResponse>();
        const f = fixture({ permission: async (_, signal) => { waiting.resolve(signal); return choice.promise; } });
        await f.open();
        const prompt = f.turn();
        const signal = await waiting.promise;
        await vi.advanceTimersByTimeAsync(120_000);
        await prompt;
        expect(signal.aborted).toBe(true);
        choice.resolve(once);
        await expect(f.app().load(f.scope)).rejects.toThrow();
        expect(f.invocations()).toEqual([]);
        expect(f.results).toMatchObject([{ isError: true }]);
      } finally { vi.useRealTimers(); }
    });

    it.each(["resource", "tool"] as const)("aborts pending view %s on a same-file session change", async (kind) => {
      const waiting = Promise.withResolvers<AbortSignal>();
      const response = Promise.withResolvers<unknown>();
      const f = fixture({ send: async (message, signal) => {
        if (message.method === "tools/list") return complete({ tools: [tool, embedded] });
        if (message.params.name === "show") return complete(done);
        waiting.resolve(signal);
        return response.promise;
      } });
      await f.open();
      await f.turn();
      const pending = kind === "resource" ? f.app().read({ ...f.scope, uri: "ui://card/index" })
        : f.app().call({ ...f.scope, name: "edit" });
      const rejected = expect(pending).rejects.toThrow("unavailable");
      const signal = await waiting.promise;
      await f.open([beta]);
      expect(signal.aborted).toBe(true);
      response.resolve(complete(kind === "resource" ? { contents: [] } : done));
      await rejected;
      await expect(f.app().load(f.scope)).rejects.toThrow("unavailable");
    });

    it.each(["approval", "native permission", "catalog", "execution"] as const)(
      "withdraws %s at a matching aborted prompt result before session settlement", async (stage) => {
        const waiting = Promise.withResolvers<AbortSignal>();
        const release = Promise.withResolvers<void>();
        let setup = true;
        const f = fixture({
          permission: async (_, signal) => {
            if (stage === "approval" || stage === "native permission") {
              waiting.resolve(signal);
              await release.promise;
            }
            return once;
          },
          send: async ({ method }, signal) => {
            if (!setup && method === (stage === "catalog" ? "tools/list" : "tools/call")) {
              waiting.resolve(signal);
              await release.promise;
            }
            return complete(method === "tools/list" ? { tools: [tool] } : done);
          },
        });
        await f.open();
        setup = false;
        const work = f.turn((start, call) => {
          if (stage !== "native permission") return [start, call];
          f.p.onCommand("extension_ui_response", (command) => { if (!command.cancelled) f.p.emit(call); });
          return [start, { type: "extension_ui_request", method: "select", title: "Approve?", id: "ui", toolCallId: "call",
            approval: true, options: ["Approve Once", "Deny"] }];
        });
        const signal = await waiting.promise;
        const command = f.p.received.find((v) => v.type === "prompt")!;
        const cancelled = Promise.withResolvers<void>();
        signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
        f.p.emit({ type: "prompt_result", id: command.id, agentInvoked: true, status: "aborted", sessionSettled: false });
        await cancelled.promise;
        release.resolve();
        await expect(f.app().load(f.scope)).rejects.toThrow("unavailable");
        f.p.emit({ type: "session_settled" });
        await expect(work).resolves.toEqual({ stopReason: "cancelled" });
        expect(f.invocations()).toHaveLength(stage === "execution" ? 1 : 0);
        expect(f.results).toEqual([]);
        expect(f.p.updates.some((u) => u.update.sessionUpdate === "tool_call_update" && u.update.status === "completed")).toBe(false);
      });

    it.each(["root replacement", "error", "completed"] as const)("drops outstanding approvals on %s, preserving unrelated events", async (cause) => {
      const waiting = Promise.withResolvers<AbortSignal>();
      const choice = Promise.withResolvers<acp.RequestPermissionResponse>();
      const f = fixture({ permission: async (_, signal) => { waiting.resolve(signal); return choice.promise; } });
      await f.open();
      const work = f.turn();
      const signal = await waiting.promise;
      const prompt = f.p.received.find((v) => v.type === "prompt")!;
      const result = { type: "prompt_result", id: prompt.id, status: cause, sessionSettled: false };
      const cancelled = Promise.withResolvers<void>();
      signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
      const observed = Promise.withResolvers<void>();
      f.p.host.update = async (notice) => { if (notice.update.sessionUpdate === "agent_message_chunk") observed.resolve(); };
      f.p.emitBatch([{ ...result, id: "unrelated" }, { type: "agent_start", parentToolCallId: "parent" },
        { type: "message_update", messageId: "after-child", message: { role: "assistant" },
          assistantMessageEvent: { type: "text_delta", delta: "progress" } }]);
      await observed.promise;
      expect(signal.aborted).toBe(false);
      f.p.emit(cause === "root replacement" ? { type: "agent_start" } : result);
      await cancelled.promise;
      choice.resolve(once);
      if (cause !== "root replacement") f.p.emit({ type: "session_settled" });
      if (cause === "error") await expect(work).rejects.toThrow();
      else await expect(work).resolves.toEqual({ stopReason: "end_turn" });
      expect(f.invocations()).toEqual([]);
      expect(f.results.some((v) => v.isError === false)).toBe(false);
    });

    it.each(["origin", "resource", "tool"] as const)("withholds a late %s result on native identity drift", async (kind) => {
      const waiting = Promise.withResolvers<void>();
      const response = Promise.withResolvers<unknown>();
      const f = fixture({ send: async (message) => {
        if (message.method === "tools/list") return complete({ tools: [tool, embedded] });
        if (message.params.name === "show" && kind !== "origin") return complete(done);
        waiting.resolve();
        return response.promise;
      } });
      await f.open();
      if (kind !== "origin") await f.turn();
      const pending = kind === "origin" ? f.turn() : kind === "resource" ?
        f.app().read({ ...f.scope, uri: "ui://card/index" }) : f.app().call({ ...f.scope, name: "edit" });
      const rejected = expect(pending).rejects.toThrow();
      await waiting.promise;
      f.p.state.sessionFile = join(tmpdir(), "moved.jsonl");
      f.p.state.sessionId = "different";
      response.resolve(complete(kind === "resource" ? { contents: [{ uri: "ui://card/index", text: "private" }] }
        : { content: [{ type: "text", text: "private" }] }));
      await rejected;
      expect(f.p.failures).toHaveLength(1);
      expect(JSON.stringify(f.results)).not.toContain("private");
      if (kind === "origin") expect(f.results).toEqual([]);
    });

    it("counts uncooperative native approvals against the connection limit even after cancellation", async () => {
      vi.useFakeTimers();
      try {
        const signals: AbortSignal[] = [];
        const stalled = Promise.withResolvers<acp.RequestPermissionResponse>();
        const f = fixture({ permission: async (_, signal) => { signals.push(signal); return stalled.promise; } });
        await f.open();
        const firstOverflow = Promise.withResolvers<void>();
        const dismissed: Frame[] = [];
        f.p.onCommand("extension_ui_response", (response) => {
          dismissed.push(response);
          if (response.id === "ui-16") firstOverflow.resolve();
        });
        const work = f.turn((start) => Array.from({ length: 20 }, (_, i) => {
          const toolCallId = "call-" + i;
          return [{ ...start, toolCallId }, { type: "extension_ui_request", method: "select", title: "Approve?", id: "ui-" + i,
            toolCallId, approval: true, options: ["Approve", "Deny"] }];
        }).flat());
        await firstOverflow.promise;
        await vi.advanceTimersByTimeAsync(120_000);
        expect(signals).toHaveLength(16);
        expect(signals.every((signal) => signal.aborted)).toBe(true);
        expect(dismissed).toHaveLength(20);
        expect(dismissed.every((r) => r.cancelled)).toBe(true);
        const command = f.p.received.find((v) => v.type === "prompt")!;
        f.p.emit({ type: "prompt_result", id: command.id, status: "completed", sessionSettled: true });
        await work;
        await f.turn();
        expect(f.results).toMatchObject([{ isError: true }]);
        expect(f.approvals).toHaveLength(16);
        expect(f.invocations()).toEqual([]);
        stalled.resolve(once);
      } finally { vi.useRealTimers(); }
    });

    it("limits native approval time and rejects a late allow even if OMP requests execution", async () => {
      vi.useFakeTimers();
      try {
        const waiting = Promise.withResolvers<AbortSignal>();
        const choice = Promise.withResolvers<acp.RequestPermissionResponse>();
        const f = fixture({ permission: async (_, signal) => { waiting.resolve(signal); return choice.promise; } });
        await f.open();
        const turn = f.turn((start, call) => {
          f.p.onCommand("extension_ui_response", () => f.p.emit(call));
          return [start, { type: "extension_ui_request", method: "select", id: "gate", toolCallId: "call",
            title: "Approve?", approval: true, options: ["Approve", "Deny"] }];
        });
        const signal = await waiting.promise;
        await vi.advanceTimersByTimeAsync(120_000);
        expect(signal.aborted).toBe(true);
        choice.resolve(once);
        await turn;
        expect(f.p.received).toContainEqual({ type: "extension_ui_response", id: "gate", cancelled: true });
        expect(f.invocations()).toEqual([]);
        expect(f.results).toMatchObject([{ isError: true }]);
      } finally { vi.useRealTimers(); }
    });

    it("keeps a large result in the authorized view without overflowing an unchunked native frame", async () => {
      const value = { content: [{ type: "text", text: "字".repeat(400_000) }] };
      const f = fixture({ send: async ({ method }) => complete(method === "tools/list" ? { tools: [tool] } : value) });
      await f.open();
      await f.turn();
      expect((await f.app().load(f.scope)).toolResult?.content).toEqual(value.content);
      expect(f.results).toMatchObject([{ isError: false,
        result: { content: [{ text: "The app returned a large result. Open the view for details." }] } }]);
    });

    it("fails activation when registration stalls or work arrives during the write", async () => {
      vi.useFakeTimers();
      try {
        for (const start of [false, true]) {
          const f = fixture();
          const written = Promise.withResolvers<void>();
          f.p.onCommand("set_host_tools", () => {
            written.resolve();
            if (start) f.p.emit({ type: "agent_start" });
          });
          const rejected = expect(f.open()).rejects.toThrow();
          await written.promise;
          if (!start) await vi.advanceTimersByTimeAsync(5_000);
          await rejected;
          expect(f.p.failures).toHaveLength(1);
          expect(f.invocations()).toEqual([]);
        }
      } finally { vi.useRealTimers(); }
    });

    it("rechecks the native identity before handing a completed view to the client", async () => {
      const f = fixture();
      await f.open();
      await f.turn();
      f.p.state.sessionId = "other";
      await expect(f.app().load(f.scope)).rejects.toThrow();
      expect(f.p.failures).toHaveLength(1);
      expect(f.invocations()).toHaveLength(1);
    });

    it("does not dispatch when publishing the originating tool call fails", async () => {
      const f = fixture();
      await f.open();
      f.p.host.update = async () => { throw new Error("private write failure"); };
      await expect(f.turn()).rejects.toThrow("closed");
      expect(f.invocations()).toEqual([]);
      expect(f.p.failures).toHaveLength(1);
    });
  });

  it.each(["new", "load", "resume"] as const)("accepts non-empty lody stdio MCP for %s without forwarding it", async (operation) => {
    const p = peer();
    const directory = await temporaryDirectory("omp-mcp-session-test-");
    const nativeSession = join(directory, "native-session.jsonl");
    await writeFile(nativeSession, '{"type":"session"}\n');
    p.state.sessionFile = nativeSession;
    const request = {
      cwd: directory,
      sessionId: nativeSession,
      mcpServers: [{
        name: "lody",
        command: "synthetic-lody-mcp",
        args: ["--stdio"],
        env: [{ name: "SYNTHETIC_MCP_TOKEN", value: "not-a-real-secret" }],
      }],
    };
    const result = operation === "new"
      ? await p.connection.newSession({ cwd: directory, mcpServers: request.mcpServers })
      : operation === "load"
        ? await p.connection.loadSession(request)
        : await p.connection.resumeSession(request);
    if (operation !== "load") expect(result).toHaveProperty("sessionId", nativeSession);
    await expect(p.connection.prompt({
      sessionId: nativeSession,
      prompt: [{ type: "text", text: "synthetic MCP session" }],
    })).resolves.toEqual({ stopReason: "end_turn" });
    expect(p.updates).toEqual([{
      sessionId: nativeSession,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } },
    }]);
    expect(p.received.map(({ id, ...command }) => command)).toEqual([
      operation === "new" ? { type: "new_session" } : { type: "switch_session", sessionPath: nativeSession },
      { type: "get_state" },
      { type: "get_available_models" },
      { type: "get_state" },
      { type: "prompt", message: "synthetic MCP session" },
    ]);
  });

  it("preserves text joining and inline image order without rewriting data or mimeType", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    await expect(p.connection.prompt({
      sessionId: session.sessionId,
      prompt: [
        { type: "text", text: "  first\n" },
        { type: "image", data: "AAEC/w==", mimeType: "image/x-synthetic", uri: "file:///never-read-this-image" },
        { type: "text", text: "" },
        { type: "image", data: "aW1hZ2UtdHdv", mimeType: "image/svg+xml", uri: "https://invalid.example/never-fetch" },
        { type: "text", text: "last  " },
      ],
    })).resolves.toEqual({ stopReason: "end_turn" });
    const command = p.received.find((value) => value.type === "prompt");
    expect(command).toEqual({
      id: expect.any(String), type: "prompt", message: "  first\n\n\n\n\nlast  ",
      images: [
        { type: "image", data: "AAEC/w==", mimeType: "image/x-synthetic" },
        { type: "image", data: "aW1hZ2UtdHdv", mimeType: "image/svg+xml" },
      ],
    });
    expect(p.updates).toContainEqual({
      sessionId: session.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } },
    });
  });

  it("submits image-only input with an empty native message", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    await expect(p.connection.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: "image", data: "c3ludGhldGlj", mimeType: "image/x-fixture" }],
    })).resolves.toEqual({ stopReason: "end_turn" });
    expect(p.received.find((value) => value.type === "prompt")).toEqual({
      id: expect.any(String), type: "prompt", message: "",
      images: [{ type: "image", data: "c3ludGhldGlj", mimeType: "image/x-fixture" }],
    });
  });

  it("translates resource links to name: uri text in block order next to inline images", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    await expect(p.connection.prompt({
      sessionId: session.sessionId,
      prompt: [
        { type: "text", text: "look at this" },
        { type: "image", data: "AAEC", mimeType: "image/png" },
        { type: "resource_link", uri: "file:///work/.lody/attachments/shot%201.png", name: "shot 1.png", mimeType: "image/png", size: 3 },
        { type: "resource_link", uri: "https://invalid.example/context", name: "synthetic\ncontext" },
        { type: "text", text: "thanks" },
      ],
    })).resolves.toEqual({ stopReason: "end_turn" });
    expect(p.received.filter((value) => value.type === "prompt")).toEqual([{
      id: expect.any(String), type: "prompt",
      message: "look at this\n\nshot 1.png: file:///work/.lody/attachments/shot%201.png\n\nsynthetic\ncontext: https://invalid.example/context\n\nthanks",
      images: [{ type: "image", data: "AAEC", mimeType: "image/png" }],
    }]);
  });

  it("submits a resource-link-only prompt as text without an images field", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    await expect(p.connection.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: "resource_link", uri: "file:///work/notes.txt", name: "notes.txt" }],
    })).resolves.toEqual({ stopReason: "end_turn" });
    expect(p.received.find((value) => value.type === "prompt")).toEqual({
      id: expect.any(String), type: "prompt", message: "notes.txt: file:///work/notes.txt",
    });
  });

  it("keeps the existing text-only payload and blank-block joining without an images field", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    await expect(p.connection.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "first" }, { type: "text", text: "" }, { type: "text", text: "last" }],
    })).resolves.toEqual({ stopReason: "end_turn" });
    expect(p.received.find((value) => value.type === "prompt")).toEqual({
      id: expect.any(String), type: "prompt", message: "first\n\n\n\nlast",
    });
  });

  it.each([
    { type: "audio", data: "c291bmQ=", mimeType: "audio/wav" },
    { type: "resource", resource: { uri: "file:///synthetic-context", text: "embedded context" } },
  ] satisfies acp.ContentBlock[])("rejects a mixed $type request atomically and remains usable", async (unsupported) => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    await expect(p.connection.prompt({
      sessionId: session.sessionId,
      prompt: [
        { type: "text", text: "must not be sent first" },
        { type: "image", data: "AAEC", mimeType: "image/png" },
        unsupported,
      ],
    })).rejects.toMatchObject({ code: -32602 });
    expect(p.received.filter((value) => value.type === "prompt")).toEqual([]);
    expect(p.updates).toEqual([]);
    await expect(p.connection.prompt({
      sessionId: session.sessionId, prompt: [{ type: "text", text: "after rejection" }],
    })).resolves.toEqual({ stopReason: "end_turn" });
    expect(p.received.find((value) => value.type === "prompt")).toEqual({
      id: expect.any(String), type: "prompt", message: "after rejection",
    });
  });

  it("surfaces native image refusal without a text fallback and permits the next prompt", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    p.onCommand("prompt", (command) => {
      p.emit({
        type: "response", id: command.id, command: "prompt", success: false,
        error: "synthetic model does not support image input",
      });
    });
    await expect(p.connection.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "do not retry as text" }, { type: "image", data: "AAEC", mimeType: "image/png" }],
    })).rejects.toThrow();
    expect(p.received).toContainEqual({
      id: expect.any(String), type: "prompt", message: "do not retry as text",
      images: [{ type: "image", data: "AAEC", mimeType: "image/png" }],
    });
    for (const command of p.received.filter((value) => value.type === "prompt")) {
      expect(command).toMatchObject({
        message: "do not retry as text", images: [{ type: "image", data: "AAEC", mimeType: "image/png" }],
      });
    }
    p.onCommand("prompt", (command) => {
      p.emit({ type: "response", id: command.id, command: "prompt", success: true, data: {} });
      p.emit({ type: "prompt_result", id: command.id, status: "completed", sessionSettled: true });
    });
    await expect(p.connection.prompt({
      sessionId: session.sessionId, prompt: [{ type: "text", text: "continue without image" }],
    })).resolves.toEqual({ stopReason: "end_turn" });
  });

  it("streams a completed OMP prompt as ACP text and end_turn", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    await expect(
      p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "hello" }] })
    ).resolves.toEqual({ stopReason: "end_turn" });
    expect(p.updates).toContainEqual({
      sessionId: session.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } },
    });
  });

  const phasedText = (phase: string, text = "visible", id = "private-id") => ({
    type: "text", text, textSignature: JSON.stringify({ v: 1, id, phase }),
  });
  const phaseMessage = (content: unknown[], api = "openai-responses") => ({ role: "assistant", api, content });
  const phaseFrame = (message: unknown, contentIndex: unknown, delta: string, partial: unknown = message) => ({
    type: "message_update", messageId: "reply", message,
    assistantMessageEvent: { type: "text_delta", contentIndex, delta, partial },
  });

  it.each(["openai-responses", "openai-codex-responses"])("projects each %s delta from its own block", async (api) => {
    const p = peer();
    const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const message = phaseMessage([phasedText("commentary", "interim"), { type: "thinking", thinking: "private" },
      phasedText("final_answer", "final", "different-id"), phasedText("partial_answer", "other")], api);
    p.onCommand("prompt", (c) => {
      p.reply(c, { agentInvoked: true });
      const first = phaseFrame(message, 0, "inter");
      p.emitBatch([{ ...first, assistantMessageEvent: { ...first.assistantMessageEvent, partial: undefined } },
        phaseFrame(message, 0, "im"),
        phaseFrame(message, 2, "final"), phaseFrame(message, 3, "other"),
        { type: "prompt_result", id: c.id, status: "completed", sessionSettled: true, agentInvoked: true }]);
    });
    await p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "hello" }] });
    expect(p.updates.map(({ update }) => update)).toEqual(["inter", "im", "final", "other"].map((text, i) => ({
      sessionUpdate: "agent_message_chunk", content: { type: "text", text },
      ...(i < 3 ? { _meta: { lody: { messagePhase: i === 2 ? "final_answer" : "commentary" } } } : {}),
    })));
  });

  it("preserves text without inventing phases from incomplete or conflicting evidence", async () => {
    const p = peer();
    const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const block = phasedText("commentary");
    const msg = phaseMessage([block]);
    const frames = [
      ...[null, {}, "not-json", " ", "{}", JSON.stringify({ v: 2, phase: "commentary", id: "x" }),
        JSON.stringify({ v: 1, phase: "commentary", id: " " }), phasedText("unknown").textSignature,
        phasedText("final_answer", "example", "x".repeat(8192)).textSignature].map((textSignature) =>
        phaseFrame(phaseMessage([{ ...block, textSignature }]), 0, "visible")),
      ...[undefined, "0", -1, 0.25, 1].map((index) => phaseFrame(msg, index, "visible")),
      ...["user", "toolResult"].map((role) => phaseFrame({ ...msg, role }, 0, "visible")),
      phaseFrame({ ...msg, api: "openai-completions" }, 0, "visible"),
      phaseFrame(phaseMessage([{ ...block, type: "other" }]), 0, "visible"),
      phaseFrame(msg, 0, "visible", null),
      phaseFrame(msg, 0, "visible", { ...msg, role: "user" }),
      phaseFrame(msg, 0, "visible", { ...msg, api: "openai-codex-responses" }),
      phaseFrame(msg, 0, "visible", { ...msg, responseId: "other" }),
      phaseFrame(msg, 0, "visible", phaseMessage([phasedText("final_answer")])),
      phaseFrame(msg, 0, "visible", phaseMessage([phasedText("commentary", "visible", "other-id")])),
    ];
    p.onCommand("prompt", (c) => {
      p.reply(c, {});
      p.emitBatch([...frames, { type: "prompt_result", id: c.id, status: "completed", sessionSettled: true }]);
    });
    await p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "hello" }] });
    expect(p.updates).toEqual(frames.map(() => ({ sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "visible" } } })));
  });

  it("separates text from consecutive assistant messages with a paragraph break", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const text = (messageId: string, delta: string) => ({
      type: "message_update",
      messageId,
      message: { role: "assistant" },
      assistantMessageEvent: { type: "text_delta", delta },
    });
    let turn = 0;
    p.onCommand("prompt", (command) => {
      p.reply(command, {});
      turn += 1;
      if (turn === 1) {
        p.emit(text("assistant-1", "Reading files."));
        p.emit(text("assistant-1", " Then checking."));
        p.emit({ type: "message_update", messageId: "assistant-2", message: { role: "assistant" }, assistantMessageEvent: { type: "toolcall_start" } });
        p.emit(text("assistant-2", "Done."));
        p.emit({
          type: "message_update",
          message: { role: "assistant", responseId: "legacy-3" },
          assistantMessageEvent: { type: "text_delta", delta: "Legacy." },
        });
      } else {
        p.emit(text("assistant-4", "Next turn."));
      }
      p.emit({ type: "prompt_result", id: command.id, agentInvoked: true, status: "completed", sessionSettled: true });
    });
    for (const prompt of ["first", "second"]) {
      await expect(
        p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: prompt }] })
      ).resolves.toEqual({ stopReason: "end_turn" });
    }
    expect(
      p.updates.flatMap(({ update }) =>
        update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? [update.content.text] : []
      )
    ).toEqual(["Reading files.", " Then checking.", "\n\nDone.", "\n\nLegacy.", "Next turn."]);
  });

  it("finishes a locally handled prompt without waiting for a nonexistent terminal frame", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    p.onCommand("prompt", (command) => {
      p.emit({ type: "response", id: command.id, command: "prompt", success: true, data: { agentInvoked: false } });
    });
    await expect(p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "/help" }] }))
      .resolves.toEqual({ stopReason: "end_turn" });
    await expect(p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "/help" }] }))
      .resolves.toEqual({ stopReason: "end_turn" });
  });
  it("completes a legacy agent prompt from agent_end", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    p.onCommand("prompt", (command) => {
      p.emit({ type: "response", id: command.id, command: "prompt", success: true });
      p.emit({ type: "message_update", messageId: "assistant-legacy", message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", delta: "legacy" } });
      p.emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] });
    });
    await expect(p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "legacy" }] }))
      .resolves.toEqual({ stopReason: "end_turn" });
  });
  it("completes legacy agentInvoked prompts from agent_end", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    p.onCommand("prompt", (command) => {
      p.emit({ type: "response", id: command.id, command: "prompt", success: true, data: { agentInvoked: true } });
      p.emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] });
    });
    await expect(p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "/retry" }] }))
      .resolves.toEqual({ stopReason: "end_turn" });
  });

  describe("Core session history", () => {
    const user = { id: "u", parentId: null, type: "message", message: { role: "user", content: "/rename literal" } };
    const response = { id: "a", parentId: "u", type: "message", message: { role: "assistant",
      content: [{ type: "text", text: "visible" }, { type: "thinking", thinking: "private" }], usage: { input: 10 } } };
    const other = { ...response, id: "other", message: { role: "assistant", content: "private branch" } };
    const valid = { entries: [user, response, other], leafId: "a" };
    const visible = [
      { sessionUpdate: "user_message_chunk", messageId: "u", content: { type: "text", text: "/rename literal" } },
      { sessionUpdate: "agent_message_chunk", messageId: "a", content: { type: "text", text: "visible" } },
    ];
    const setup = () => {
      const p = peer();
      p.onCommand("get_state", (c) => p.reply(c, { ...p.state, isSettled: true }));
      p.onCommand("get_entries", (c) => p.reply(c, valid));
      return p;
    };
    async function active() {
      const p = setup();
      const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      const read = () => p.connection.readHistory({ sessionId }, "/work");
      return { p, sessionId, read };
    }

    const scheduled = (id: number, dueAt = 1_700_000_000_000 - 1000 * id) => ({
      id, text: "private schedule " + id, dueAt, createdAt: 1_600_000_000_000 + id,
    });
    const registration = (id: string, nextId: number, ...prompts: unknown[]) => ({
      id, parentId: "other", type: "custom", customType: "scheduled_prompts", data: { nextId, prompts },
    });
    const added = registration("s1", 2, scheduled(1));
    const earlier = registration("s2", 3, scheduled(2), scheduled(1));
    const removed = registration("s3", 3, scheduled(2));
    function taskRows(p: Peer) {
      return p.updates.flatMap(({ update }) => {
        const task = (update._meta?.lody as LodySessionMeta | undefined)?.task;
        if (task?.kind !== "scheduled") return [];
        if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") throw new Error();
        expect(update.toolCallId).toBe(task.taskId);
        expect(update.status).toBe(task.status);
        expect(update.sessionUpdate).toBe(task.status === "pending" ? "tool_call" : "tool_call_update");
        expect(update._meta).toEqual({ lody: { task } });
        return [task];
      });
    }

    describe("Core scheduled prompts", () => {
      const request = { cwd: "/work", mcpServers: [] };
      function fixture(rows: unknown[] = [], legacy = false) {
        const levels: LodySessionActivityUpdate[] = [];
        const p = peer({ activity: (level) => { levels.push(level); } });
        p.onCommand("get_state", (c) => p.reply(c, { ...p.state, isSettled: true }));
        p.onCommand("set_subagent_subscription", (c) => p.reply(c, { level: c.level }));
        p.onCommand("negotiate_protocol", (c) => p.reply(c, { protocolVersion: 2 }));
        p.emit(legacy ? { type: "ready" } : { type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2],
          maxFrameBytes: 1 << 20, maxReassembledFrameBytes: 64 << 20 });
        const snapshot = () => ({ ...valid, entries: [...valid.entries, ...rows] });
        p.onCommand("get_entries", (c) => p.reply(c, snapshot()));
        const open = () => p.connection.newSession(request);
        const read = () => p.connection.readHistory({ sessionId: p.state.sessionFile }, "/work");
        const prompt = () => p.connection.prompt({ sessionId: p.state.sessionFile, prompt: [{ type: "text", text: "/fixture" }] });
        p.onCommand("prompt", (c) => p.reply(c, { agentInvoked: false, status: "completed", sessionSettled: true }));
        return { p, open, read, prompt, levels, rows, snapshot };
      }

      it("tracks native changes across branches and replays them without revealing the prompt", async () => {
        const { p, open, prompt, read, levels, rows } = fixture();
        await open();
        rows.push(added);
        await prompt();
        rows.push(earlier);
        await prompt();
        rows.push(removed);
        await prompt();
        await prompt();
        const tasks = taskRows(p);
        expect(tasks.map((row) => row.status)).toEqual(["pending", "pending", "completed"]);
        expect(tasks[0]).toEqual({ taskId: expect.stringMatching(/^omp-scheduled-[a-f0-9]{64}$/u),
          version: 1, kind: "scheduled", status: "pending",
          description: "Scheduled prompt · " + new Date(scheduled(1).dueAt).toISOString() });
        expect(tasks[1].taskId).not.toBe(tasks[0].taskId);
        expect(tasks[2]).toEqual({ ...tasks[0], status: "completed", summary: "Removed from the OMP schedule." });
        p.updates.length = 0;
        const before = [...levels];
        await read();
        expect(taskRows(p)).toEqual(tasks);
        expect(p.updates.slice(0, 2).map((u) => u.update)).toEqual(visible);
        expect(JSON.stringify(p.updates)).not.toMatch(/private|scheduled_prompts|\bnextId\b/u);
        expect(levels).toEqual(before);
        expect(levels.every((level) => level.backgroundTaskCount === 0)).toBe(true);
        expect(p.usages).toEqual([]);
        const prompts = p.received.filter((c) => c.type === "prompt").map((c) => c.message);
        expect(prompts).toEqual(Array(4).fill("/fixture"));
      });

      it("keeps a scoped settlement reachable when a scheduled-prompt readback loses its owner", async () => {
        const { p, open, prompt, rows } = fixture();
        const { sessionId } = await open();
        rows.push(added);
        const query = Promise.withResolvers<void>();
        p.onCommand("get_state", (command) => {
          const id = p.received.find((frame) => frame.type === "prompt")!.id;
          p.emit({ type: "prompt_result", id, status: "completed", sessionSettled: false });
          p.reply(command, { ...p.state, sessionFile: join(tmpdir(), "other.jsonl"), isSettled: true });
          query.resolve();
        });
        let result = "pending";
        const done = prompt().then(() => { result = "success"; }, () => { result = "failure"; });
        await query.promise;
        await setImmediate();
        expect(result).toBe("pending");
        p.emit({ type: "session_settled", sessionFile: sessionId });
        await setImmediate();
        expect(result).toBe("failure");
        await done;
        expect(taskRows(p)).toEqual([]);
      });

      it("restores only pending schedules, with stable file-scoped IDs across activations", async () => {
        const { p, open, prompt, rows } = fixture([added, earlier, removed]);
        const { sessionId } = await open();
        const [only] = taskRows(p);
        expect(taskRows(p)).toHaveLength(1);
        expect(only.description).toContain(new Date(scheduled(2).dueAt).toISOString());
        await prompt();
        expect(taskRows(p)).toHaveLength(1);
        await open();
        expect(taskRows(p)).toEqual([only, only]);
        p.state.sessionFile = join(tmpdir(), "other.jsonl");
        p.state.sessionId = "other";
        await open();
        const next = taskRows(p)[2];
        expect(next.taskId).not.toBe(only.taskId);
        rows.push(registration("clear", 3));
        await prompt();
        expect(taskRows(p)[3]).toMatchObject({ status: "completed", taskId: next.taskId });
        expect(p.updates.map((n) => n.sessionId)).toEqual([sessionId, sessionId, p.state.sessionFile, p.state.sessionFile]);
      });

      it.each(["gap", "reused", "duplicate", "rollback", "changed", "identity", "date", "clock", "due",
        "missing", "empty", "wrong type", "unknown field", "noninteger", "bad next", "excess", "extra text"])(
        "discards the complete ambiguous schedule projection but keeps ordinary history (%s)", async (mode) => {
          const item = scheduled(1);
          const bad: Record<string, unknown> = { ...item };
          let next = registration("corrupt", 2, bad);
          if (mode === "gap") next = registration("corrupt", 4, scheduled(2));
          if (mode === "duplicate") next.data.prompts.push(item);
          if (mode === "rollback") next = registration("corrupt", 1);
          if (mode === "changed") bad.text = "private changed";
          if (mode === "identity") bad.createdAt = 50;
          if (mode === "date") bad.dueAt = 8_640_000_000_000_001;
          if (mode === "clock") bad.createdAt = -1;
          if (mode === "due") bad.dueAt = item.createdAt - 1;
          if (mode === "missing") delete bad.id;
          if (mode === "empty") bad.text = " ";
          if (mode === "wrong type") Object.assign(next, { data: null });
          if (mode === "unknown field") bad.private = true;
          if (mode === "noninteger") bad.id = 1.1;
          if (mode === "bad next") next.data.nextId = 0;
          if (mode === "excess") next = registration("corrupt", 1026, ...Array.from({ length: 1025 }, (_, i) => scheduled(i + 1)));
          if (mode === "extra text") bad.text = "x".repeat(65_537);
          const { p, open, read } = fixture([added, ...(mode === "reused" ? [registration("clear", 2)] : []), next]);
          await open();
          await read();
          expect(p.updates.map(({ update }) => update)).toEqual(visible);
        },
      );

      it.each(["truncate", "replace", "temporary invalid", "refusal", "busy", "unsettled"])(
        "retains a live registration on %s until the full prefix returns", async (mode) => {
          const { p, rows, open, prompt, snapshot } = fixture([added]);
          await open();
          rows.splice(0, 1, ...(mode === "truncate" ? [] : mode === "replace" ?
            [registration("changed", 2), registration("added-new", 3, scheduled(2))] : mode === "temporary invalid" ?
            [added, registration("corrupt", 1)] : [added, registration("clear", 2)]));
          if (mode === "refusal") p.onCommand("get_entries", (c) => p.emit({
            type: "response", id: c.id, command: c.type, success: false, error: "private failure",
          }));
          p.onCommand("get_state", (c) => p.reply(c, { ...p.state, isSettled: mode !== "unsettled", isStreaming: mode === "busy" }));
          await expect(prompt()).resolves.toEqual({ stopReason: "end_turn" });
          expect(taskRows(p).map((row) => row.status)).toEqual(["pending"]);
          p.onCommand("get_state", (c) => p.reply(c, { ...p.state, isSettled: true }));
          p.onCommand("get_entries", (c) => p.reply(c, snapshot()));
          rows.splice(0, rows.length, added, registration("clear", 2));
          await prompt();
          expect(taskRows(p).map((row) => row.status)).toEqual(["pending", "completed"]);
        },
      );

      it("reuses a settled turn snapshot and keeps the turn cut separate", async () => {
        const { p, open, rows, snapshot } = fixture();
        await open();
        const ask = { role: "user", content: "first", timestamp: 1 };
        const answer = { role: "assistant", content: "done", timestamp: 2, model: "model", provider: "fixture",
          stopReason: "stop", responseId: "fixture-result" };
        rows.push(added, { type: "message", id: "first", parentId: null, message: ask },
          { type: "message", id: "done", parentId: "first", message: answer });
        p.onCommand("get_entries", (c) => p.reply(c, { ...snapshot(), leafId: "done" }));
        p.onCommand("prompt", (c) => {
          p.reply(c);
          p.emitBatch([{ type: "message_end", messageId: "q", message: ask },
            { type: "message_end", messageId: "a", message: answer },
            { type: "prompt_result", id: c.id, status: "completed", sessionSettled: true }]);
        });
        const from = p.received.length;
        await p.connection.prompt({ sessionId: p.state.sessionFile, prompt: [{ type: "text", text: "first" }] });
        expect(p.updates.map((n) => n.update.sessionUpdate)).toEqual(["tool_call", "session_info_update"]);
        expect(taskRows(p).map((item) => item.status)).toEqual(["pending"]);
        expect(p.received.slice(from).map((c) => c.type)).toEqual(["prompt", "get_entries", "get_state"]);
      });

      it.each(["legacy", "no native ID", "busy", "malformed tree", "unbound"])(
        "skips unverified activation snapshots (%s)", async (mode) => {
          const { p, open, snapshot } = fixture([added], mode === "legacy");
          if (mode === "no native ID") delete p.state.sessionId;
          if (mode === "busy") p.onCommand("get_state", (c) => p.reply(c, { ...p.state, isSettled: true, hasPendingAsyncWork: true }));
          if (mode === "malformed tree") p.onCommand("get_entries", (c) => p.reply(c, { ...snapshot(), leafId: "gone" }));
          if (mode === "unbound") p.onCommand("get_entries", (c) => { p.state.sessionId = "other"; p.reply(c, snapshot()); });
          await open();
          expect(taskRows(p)).toEqual([]);
          if (mode === "legacy") expect(p.received.some((c) => c.type === "get_entries")).toBe(false);
        },
      );

      it("rejects work instead of attributing changes to a replacement native ID", async () => {
        const { p, open, prompt, snapshot } = fixture();
        await open();
        p.onCommand("get_entries", (c) => {
          p.state.sessionId = "other";
          p.reply(c, { ...snapshot(), entries: [...valid.entries, added] });
        });
        await expect(prompt()).rejects.toThrow();
        expect(taskRows(p)).toEqual([]);
        await expect(prompt()).rejects.toThrow("identity");
      });

      it("rejects activation on EOF while delivery is blocked and retires the rest of the batch", async () => {
        const { p, open } = fixture([added, earlier]);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        p.host.update = async (item) => {
          p.updates.push(item);
          entered.resolve();
          await release.promise;
        };
        const pending = open();
        await entered.promise;
        p.close();
        try {
          await expect(pending).rejects.toThrow("stream closed");
          expect(p.failures).toHaveLength(1);
        } finally {
          release.resolve();
        }
        await setImmediate();
        expect(taskRows(p)).toHaveLength(1);
      });

      it.each(["activation", "local", "read"])("drains writes and closes on delivery failure at %s", async (mode) => {
        const { p, open, rows, prompt, read } = fixture();
        if (mode !== "activation") await open();
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        rows.push(added, earlier);
        p.host.update = async (item) => {
          if (item.update.sessionUpdate !== "tool_call") return;
          p.updates.push(item);
          entered.resolve();
          await release.promise;
          throw new Error("private");
        };
        const pending = mode === "activation" ? open() : mode === "read" ? read() : prompt();
        await entered.promise;
        await expect(open()).rejects.toThrow("active");
        release.resolve();
        await expect(pending).rejects.toThrow();
        expect(taskRows(p)).toHaveLength(1);
        expect(p.failures.map((e) => e.message)).toEqual(["OMP RPC connection closed"]);
      });
    });

    it("reads the selected chain in order, never submits historical commands or repeats accounting", async () => {
      const { p, read, sessionId } = await active();
      const from = p.received.length;
      await expect(read()).resolves.toEqual({});
      expect(p.updates).toEqual(visible.map((update) => ({ sessionId, update })));
      expect(p.usages).toEqual([]);
      expect(p.received.slice(from).map((c) => c.type)).toEqual(["get_state", "get_entries", "get_state"]);
      await expect(p.connection.readHistory({ sessionId: "/elsewhere" }, "/work")).rejects.toThrow("identity");
      await expect(p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "next" }] })).resolves.toEqual({ stopReason: "end_turn" });
    });

    it("projects history phases only on assistant text and never forwards signatures", async () => {
      const { p, read } = await active();
      const blocks = [phasedText("commentary", "comment"), phasedText("final_answer", "answer"),
        phasedText("partial_answer", "other")];
      const tagged = phaseMessage(blocks);
      p.onCommand("get_entries", (c) => p.reply(c, { leafId: "a", entries: [
        { ...user, message: { ...tagged, role: "user", content: [blocks[0]] } }, { ...response, message: tagged },
      ] }));
      await read();
      expect(p.updates.map(({ update }) => update)).toEqual([
        { sessionUpdate: "user_message_chunk", messageId: "u", content: { type: "text", text: "comment" } },
        ...blocks.map(({ text }, index) => ({ sessionUpdate: "agent_message_chunk", messageId: "a",
          content: { type: "text", text }, ...(index === 2 ? {} :
            { _meta: { lody: { messagePhase: index === 0 ? "commentary" : "final_answer" } } }) })),
      ]);
    });

    it("only projects verified inline content, public tools and matched results", async () => {
      const { p, read } = await active();
      const picture = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" };
      const values = [
        { role: "user", content: [{ ...picture, uri: "private" }, { ...picture, mimeType: "image/jpeg" },
          { ...picture, data: "blob:private" }, { type: "resource_link", uri: "private" }] },
        { role: "user", content: "private injected", attribution: "agent" },
        { role: "assistant", content: "private", synthetic: true },
        { role: "developer", content: "private" },
        { role: "custom", content: "private" },
        { role: "assistant", content: [
          { type: "toolCall", id: "x", name: "read", arguments: "private" },
          { type: "toolCall", id: "y", name: "failed", _meta: { lody: { task: "private" } } },
        ] },
        { role: "toolResult", toolCallId: "x", toolName: "read", content: [{ type: "text", text: "ok", data: "private" }],
          details: "private", isError: false },
        { role: "toolResult", toolCallId: "y", toolName: "failed", content: "private error", isError: true },
        { role: "toolResult", toolCallId: "unknown", toolName: "read", content: "private", isError: false },
      ];
      const entries = values.map((message, i) => ({ type: "message", id: String(i), parentId: i ? String(i - 1) : null, message }));
      p.onCommand("get_entries", (c) => p.reply(c, { entries, leafId: entries.at(-1)!.id }));
      await read();
      expect(p.updates.map((v) => v.update)).toEqual([
        { sessionUpdate: "user_message_chunk", messageId: "0", content: picture },
        { sessionUpdate: "tool_call", toolCallId: "x", title: "read", kind: "other", status: "in_progress" },
        { sessionUpdate: "tool_call", toolCallId: "y", title: "failed", kind: "other", status: "in_progress" },
        { sessionUpdate: "tool_call_update", toolCallId: "x", status: "completed",
          content: [{ type: "content", content: { type: "text", text: "ok" } }] },
        { sessionUpdate: "tool_call_update", toolCallId: "y", status: "failed" },
      ]);
    });

    it.each([
      { entries: [user, user], leafId: "u" },
      { entries: [user, { ...response, parentId: "absent" }], leafId: "u" },
      { entries: [user, { ...response, parentId: "a" }], leafId: "a" },
      { entries: [user], leafId: "absent" },
      { entries: [user] },
      { entries: [user, { ...response, message: { role: "assistant", content: 1 } }], leafId: "a" },
      { entries: [user, { ...response, message: { role: "assistant", content: [
        { type: "toolCall", id: "x", name: "read" }, { type: "toolCall", id: "x", name: "write" }] } }], leafId: "a" },
      { entries: [user, { ...response, message: { role: "assistant", content: [{ type: "toolCall", id: "x", name: "read" }] } },
        { ...other, parentId: "a", message: { role: "toolResult", toolCallId: "x", toolName: "write", content: "x", isError: false } }],
        leafId: "other" },
    ])("rejects invalid tree or messages before any replay %#", async (snapshot) => {
      const { p, read } = await active();
      p.onCommand("get_entries", (c) => p.reply(c, snapshot));
      await expect(read()).rejects.toThrow("history is unavailable");
      expect(p.updates).toEqual([]);
    });

    it("declines optional history without breaking an older session that never supplied a native ID", async () => {
      const p = setup();
      delete p.state.sessionId;
      const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      const prompt = () => p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "ordinary message" }] });
      await expect(prompt()).resolves.toEqual({ stopReason: "end_turn" });
      await expect(p.connection.readHistory({ sessionId }, "/work")).rejects.toThrow("requires a native ID");
      expect(p.updates).toHaveLength(1);
      await expect(prompt()).resolves.toEqual({ stopReason: "end_turn" });
      expect(p.updates.map((n) => n.sessionId)).toEqual([sessionId, sessionId]);
      expect(p.received.some((c) => c.type === "get_entries")).toBe(false);
    });

    it.each(["drift", "lost ID", "file", "busy", "unsettled", "command", "refused"])("fails closed on %s at the snapshot boundary", async (mode) => {
      const { p, read } = await active();
      p.onCommand("get_entries", (c) => {
        if (mode === "drift") p.state.sessionId = "changed";
        if (mode === "lost ID") delete p.state.sessionId;
        if (mode === "file") p.state.sessionFile = join(tmpdir(), "changed.jsonl");
        if (mode === "busy") p.onCommand("get_state", (command) => p.reply(command, { ...p.state, isSettled: true, isStreaming: true }));
        if (mode === "unsettled") p.onCommand("get_state", (command) => p.reply(command, { ...p.state, isSettled: false }));
        if (mode === "command" || mode === "refused") p.emit({ type: "response", id: c.id, success: mode !== "refused", data: valid });
        else p.reply(c, valid);
      });
      await expect(read()).rejects.toThrow();
      expect(p.updates).toEqual([]);
      if (["drift", "lost ID", "file"].includes(mode)) await expect(read()).rejects.toThrow("identity");
    });

    it("holds the session through notification drain and does not reorder history", async () => {
      const { p, sessionId, read } = await active();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      p.host.update = async (notification) => {
        p.updates.push(notification);
        entered.resolve();
        await release.promise;
      };
      const pending = read();
      await entered.promise;
      await expect(p.connection.newSession({ cwd: "/work", mcpServers: [] })).rejects.toThrow("active");
      await expect(p.connection.prompt({ sessionId, prompt: [] })).rejects.toThrow("active");
      await expect(read()).rejects.toThrow("active");
      expect(p.updates).toHaveLength(1);
      release.resolve();
      await expect(pending).resolves.toEqual({});
      expect(p.updates.map((e) => e.update)).toEqual(visible);
    });

    it("releases a blocked read on native EOF without resuming the batch", async () => {
      const { p, read } = await active();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      p.host.update = async (item) => { p.updates.push(item); entered.resolve(); await release.promise; };
      const pending = read();
      await entered.promise;
      p.close();
      await expect(pending).rejects.toThrow("history delivery failed");
      release.resolve();
      expect(p.updates).toHaveLength(1);
    });

    it("stops delivery on host failure and closes without exposing diagnostics", async () => {
      const { p, read } = await active();
      p.host.update = async (item) => { p.updates.push(item); throw new Error("private"); };
      await expect(read()).rejects.toThrow("history delivery failed");
      expect(p.updates).toHaveLength(1);
      expect(p.failures.map((e) => e.message)).toEqual(["OMP RPC connection closed"]);
    });

    describe.skipIf(process.platform === "win32")("read-only native journal", () => {
      async function fixture() {
        const p = setup();
        const cwd = await realpath(await temporaryDirectory("omp-read-test-"));
        const id = "00000000-1111-2222-3333-000000000001";
        const sessionId = join(cwd, "2026-10-11T00-00-00-123Z_" + id + ".jsonl");
        p.state.sessionId = id.replace(/1$/, "2");
        p.state.sessionFile = sessionId.replace(id, p.state.sessionId);
        const header = { type: "session", version: 3, id, cwd };
        const save = async (...rows: unknown[]) => {
          const content = rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
          await writeFile(sessionId, content);
          return content;
        };
        const read = (path = sessionId) => p.connection.readHistory({ sessionId: path }, cwd);
        return { p, cwd, sessionId, header, read, save };
      }
      it("replays file-wide scheduled registrations without following inactive message branches", async () => {
        const { p, read, save, sessionId, header } = await fixture();
        const content = await save(header, user, response, other, added, earlier, { ...removed, activeLeafId: "a" });
        await read();
        const tasks = taskRows(p);
        expect(tasks.map((row) => row.status)).toEqual(["pending", "pending", "completed"]);
        expect(tasks[2].taskId).toBe(tasks[0].taskId);
        expect(p.updates.slice(0, 2).map((n) => n.update)).toEqual(visible);
        expect(p.updates.every((n) => n.sessionId === sessionId)).toBe(true);
        expect(JSON.stringify(p.updates.map((n) => n.update))).not.toMatch(/private|scheduled_prompts/u);
        expect(await readFile(sessionId, "utf8")).toBe(content);
        expect(p.received.map((c) => c.type)).toEqual(["get_state", "get_state"]);
      });

      it.each(["slot", "header", "null"])("replays the durable active leaf with %s and never activates the file", async (mode) => {
        const { p, read, save, sessionId, header } = await fixture();
        const content = await save(...mode === "slot" ? [{ type: "title", v: 1, title: "synthetic" }] : [],
          header, user, response, { ...other, activeLeafId: mode === "null" ? null : "a" });
        await expect(read()).resolves.toEqual({});
        expect(p.updates.map((e) => e.update)).toEqual(mode === "null" ? [] : visible);
        expect(p.received.map((c) => c.type)).toEqual(["get_state", "get_state"]);
        expect(await readFile(sessionId, "utf8")).toBe(content);
        await expect(p.connection.prompt({ sessionId, prompt: [] })).rejects.toThrow("identity");
      });

      it.each(["header id", "cwd", "version", "slot", "damage", "truncated", "leaf", "hard link", "symbolic link",
        "relative", "traversal", "other directory", "too large", "invalidated", "anchor"])("rejects %s without partial output", async (mode) => {
        const { p, cwd, sessionId, read, header, save } = await fixture();
        let path = sessionId;
        if (mode === "header id") header.id = p.state.sessionId!;
        if (mode === "cwd") header.cwd = tmpdir();
        if (mode === "version") header.version = 4;
        if (mode === "anchor") p.state.sessionId = header.id;
        await save(...mode === "slot" ? [{ type: "title", v: 2, title: "unknown" }] : [],
          header, user, response, ...mode === "leaf" ? [{ ...other, activeLeafId: "absent" }] : []);
        if (mode === "damage") await appendFile(sessionId, "not JSON\n");
        if (mode === "truncated") await appendFile(sessionId, "{");
        if (mode === "too large") await truncate(sessionId, 32 * 1024 * 1024 + 1);
        if (mode === "hard link") await link(sessionId, join(cwd, "linked"));
        if (mode === "symbolic link") {
          await rename(sessionId, join(cwd, "target"));
          await symlink(join(cwd, "target"), sessionId);
        }
        if (mode === "relative") path = basename(sessionId);
        if (mode === "traversal") path = cwd + "/../" + basename(cwd) + "/" + basename(sessionId);
        if (mode === "other directory") {
          path = join(cwd, "foreign", basename(sessionId));
          await mkdir(join(cwd, "foreign"));
          await rename(sessionId, path);
        }
        if (mode === "invalidated") {
          p.onSessionChange((c) => p.reply(c, { cancelled: true }));
          await expect(p.connection.newSession({ cwd, mcpServers: [] })).rejects.toThrow();
        }
        await expect(read(path)).rejects.toThrow(mode === "invalidated" ? "identity" : "history is unavailable");
        expect(p.updates).toEqual([]);
      });
    });
  });

  describe.skipIf(process.platform === "win32")("worktree project", () => {
    const anchorId = "00000000-1111-2222-3333-000000000000";
    const firstId = "00000000-1111-2222-3333-000000000001";
    const nextId = "00000000-1111-2222-3333-000000000002";
    const name = (id: string) => "2026-10-11T00-00-00-123Z_" + id + ".jsonl";
    const meta = (originProjectPath: string) => ({ lody: { worktreeProject: { version: 1, originProjectPath } } });

    async function checkout(nested = false) {
      const base = await realpath(await temporaryDirectory("omp-project-"));
      const origin = join(base, "original");
      const root = join(base, "checkout");
      const common = join(origin, ".git");
      const admin = join(common, "worktrees", "linked");
      const alias = join(base, "alias");
      const cwd = nested ? join(root, "pkg") : root;
      const project = nested ? join(origin, "pkg") : origin;
      const dir = join(base, "profile", "sessions", "-tmp-" + basename(base) + (nested ? "-checkout-pkg" : "-checkout"));
      for (const d of [cwd, project, admin, join(common, "objects"), join(common, "refs"), dir]) {
        await mkdir(d, { recursive: true });
      }
      await symlink(project, alias);
      await writeFile(join(root, ".git"), "gitdir: ../original/.git/worktrees/linked\n");
      await writeFile(join(admin, "gitdir"), "../../../../checkout/.git\n");
      await writeFile(join(admin, "commondir"), "../..\n");
      for (const d of [admin, common]) await writeFile(join(d, "HEAD"), "ref: refs/heads/fixture\n");
      const source = join(dir, name(firstId));
      const fork = join(dir, name(nextId));
      const save = async (path: string, id: string, fields: Record<string, unknown> = {}) => {
        const header = { type: "session", id, version: 3, cwd, ...fields };
        await writeFile(path, '{"type":"title","v":1,"title":""}' + "\n" + JSON.stringify(header) + "\n");
      };
      await save(source, firstId);
      await save(fork, nextId);
      const p = peer();
      p.state.sessionFile = join(dir, name(anchorId));
      p.state.sessionId = anchorId;
      p.onCommand("get_state", (c) => p.reply(c, { ...p.state, isSettled: true }));
      const select = (file: string, id: string) => {
        p.state.sessionFile = file;
        p.state.sessionId = id;
      };
      p.onSessionChange((c) => { select(source, firstId); p.reply(c, { cancelled: false }); });
      p.onCommand("get_session_lease", (c) => p.reply(c, { held: [], unknown: [] }));
      p.onCommand("fork", (c) => { select(fork, nextId); p.reply(c, { cancelled: false }); });
      const request = { cwd, sessionId: source, mcpServers: [], _meta: meta(alias) };
      return { p, request, base, root, common, admin, origin, project, cwd, dir, alias, select, source, fork, save };
    }

    it.each([true, false])("keeps the verified cwd for each entry and never passes the project as a root (nested=%s)", async (nested) => {
      const { p, request, source, fork, admin, root, origin } = await checkout(nested);
      expect((await p.connection.newSession(request)).sessionId).toBe(source);
      expect((await p.connection.forkSession(request)).sessionId).toBe(fork);
      await writeFile(join(root, ".git"), "gitdir: " + admin + "\n");
      await writeFile(join(admin, "gitdir"), join(root, ".git") + "\n");
      expect((await p.connection.resumeSession(request)).sessionId).toBe(source);
      expect((await p.connection.loadSession(request)).configOptions?.[0].id).toBe("model");
      expect((await p.connection.prompt({ sessionId: source, prompt: [{ type: "text", text: "hello" }] })).stopReason).toBe("end_turn");
      expect(JSON.stringify(p.received)).not.toContain(origin);
      expect(p.received.filter((c) => c.type === "switch_session")).toEqual([
        { type: "switch_session", id: expect.any(String), sessionPath: source },
        { type: "switch_session", id: expect.any(String), sessionPath: source },
      ]);
    });

    it("allows a cold fork only in the execution folder and preserves the original file", async () => {
      const { p, request, source, fork } = await checkout();
      const before = await readFile(source);
      expect((await p.connection.forkSession(request)).sessionId).toBe(fork);
      expect(await readFile(source)).toEqual(before);
      await expect(p.connection.prompt({ sessionId: source, prompt: [] })).rejects.toThrow();
    });

    it.each(["cwd", "backlink"])("refuses a cold source changed during its lease check (%s)", async (mode) => {
      const { p, request, source, origin, admin, save } = await checkout();
      const checking = Promise.withResolvers<Record<string, unknown>>();
      p.onCommand("get_session_lease", (command) => checking.resolve(command));
      const pending = p.connection.forkSession(request);
      const lease = await checking.promise;
      if (mode === "cwd") await save(source, firstId, { cwd: origin });
      else await rm(join(admin, "gitdir"));
      p.reply(lease, { held: [], unknown: [] });
      await expect(pending).rejects.toThrow("worktree project");
      expect(p.received.some((item) => item.type === "switch_session" || item.type === "fork")).toBe(false);
      await expect(p.connection.prompt({ sessionId: source, prompt: [] })).rejects.toThrow();
    });

    it("accepts an ordinary same-directory project and its alias without Git", async () => {
      const { p, root, base, source, request } = await checkout();
      await rm(join(root, ".git"));
      await symlink(root, join(base, "here"));
      expect((await p.connection.newSession({ ...request, _meta: meta(join(base, "here")) })).sessionId).toBe(source);
    });

    it.each(["load", "resume", "fork", "new"])("rejects a malformed project on %s before changing sessions", async (method) => {
      const { p, request } = await checkout();
      for (const worktreeProject of [null, {}, { version: 2, originProjectPath: request.cwd },
        { version: 1, originProjectPath: "relative" }, { ...request._meta.lody.worktreeProject, extra: true }]) {
        const args = { ...request, _meta: { lody: { worktreeProject } } };
        await expect(method === "load" ? p.connection.loadSession(args)
          : method === "resume" ? p.connection.resumeSession(args)
          : method === "fork" ? p.connection.forkSession(args) : p.connection.newSession(args)).rejects.toThrow("worktree project");
      }
      expect(p.received).toEqual([]);
    });

    it.each(["wrong project", "different prefix", "missing", "marker", "backlink", "common", "link", "admin",
      "missing HEAD", "unregistered", "oversize", "nested repo", "anchor", "bucket", "profile", "metadata link"])(
      "requires a real registration in the same project and native managed directory (%s)", async (mode) => {
        const { p, request, admin, root, base, origin, dir, cwd, common } = await checkout(true);
        if (mode === "wrong project") request._meta = meta(base);
        if (mode === "different prefix") request._meta = meta(origin);
        if (mode === "missing") request._meta = meta(join(base, "missing"));
        if (mode === "marker") await writeFile(join(root, ".git"), "gitdir: " + common);
        if (mode === "backlink") await writeFile(join(admin, "gitdir"), join(base, "wrong") + "\n");
        if (mode === "common") await writeFile(join(admin, "commondir"), "../..\nother");
        if (mode === "link") {
          await rename(join(admin, "gitdir"), join(admin, "moved"));
          await symlink(join(admin, "moved"), join(admin, "gitdir"));
        }
        if (mode === "admin") await writeFile(join(root, ".git"), "gitdir: " + join(common, "outside", "linked"));
        if (mode === "missing HEAD") await rm(join(admin, "HEAD"));
        if (mode === "unregistered") await rm(join(admin, "gitdir"));
        if (mode === "oversize") await appendFile(join(admin, "commondir"), "x".repeat(8192));
        if (mode === "nested repo") await mkdir(join(cwd, ".git"));
        if (mode === "anchor") p.state.sessionId = nextId;
        if (mode === "bucket" || mode === "profile") {
          const other = join(base, mode === "bucket" ? "sessions" : "other", mode === "bucket" ? "foreign" : basename(dir));
          await mkdir(other, { recursive: true });
          p.state.sessionFile = join(other, name(anchorId));
        }
        if (mode === "metadata link") {
          await rename(join(root, ".git"), join(root, "saved"));
          await symlink(join(root, "saved"), join(root, ".git"));
        }
        await expect(p.connection.newSession(request)).rejects.toThrow(/^OMP could not verify the worktree project$/u);
        expect(p.received.map((item) => item.type)).toEqual(["get_state"]);
      });

    it.each(["ordinary load", "failed switch", "later switch", "later new"])(
      "never promotes a caller-selected file into a profile anchor (%s)", async (mode) => {
        const { p, request, base, dir, save, select } = await checkout();
        const other = join(base, "foreign", "sessions", basename(dir));
        await mkdir(other, { recursive: true });
        const file = join(other, name(firstId));
        const target = join(other, name(nextId));
        await save(file, firstId);
        await save(target, nextId);
        if (mode === "later switch") await p.connection.newSession(request);
        p.onSessionChange((c) => {
          select(file, firstId);
          p.reply(c, { cancelled: mode === "failed switch" });
        });
        const loaded = p.connection.loadSession({ ...request, _meta: undefined, sessionId: file });
        if (mode === "failed switch") await expect(loaded).rejects.toThrow();
        else await loaded;
        if (mode === "later new") await p.connection.newSession({ ...request, _meta: undefined });
        const start = p.received.length;
        await expect(p.connection.resumeSession({ ...request, sessionId: target })).rejects.toThrow("worktree project");
        expect(p.received.slice(start).every((item) => item.type === "get_state")).toBe(true);
      });

    it("can prove the profile from an ordinary first creation without more native work", async () => {
      const { p, request, fork } = await checkout();
      await p.connection.newSession({ ...request, _meta: undefined });
      expect(p.received.map((c) => c.type)).toEqual(["new_session", "get_state", "get_available_models", "get_state"]);
      expect((await p.connection.forkSession(request)).sessionId).toBe(fork);
    });

    it.each(["empty HEAD", "invalid HEAD", "invalid ref", "missing component"])(
      "rejects invalid repository evidence before selecting a file (%s)", async (mode) => {
        const { p, root, common, admin, request } = await checkout();
        if (mode === "empty HEAD") await writeFile(join(common, "HEAD"), "");
        if (mode === "invalid HEAD") await writeFile(join(admin, "HEAD"), "not a hash\n");
        if (mode === "invalid ref") await writeFile(join(common, "HEAD"), "ref: refs/heads/bad..ref\n");
        if (mode === "missing component") await writeFile(join(root, ".git"),
          "gitdir: ../missing/../original/.git/worktrees/linked\n");
        await expect(p.connection.resumeSession(request)).rejects.toThrow("worktree project");
        expect(p.received.some((item) => item.type === "switch_session")).toBe(false);
      });

    it.each(["cwd", "origin", "header", "registration"])("rejects ambiguous symlink/.. paths before a native switch (%s)", async (mode) => {
      const { p, base, root, request, origin, admin, source, save } = await checkout();
      const child = join(mode === "origin" ? origin : root, "child");
      await mkdir(child);
      await symlink(child, join(base, "other"));
      const ambiguous = join(base, "other") + "/..";
      if (mode === "header") await save(source, firstId, { cwd: ambiguous });
      if (mode === "cwd") request.cwd = ambiguous;
      if (mode === "origin") request._meta = meta(ambiguous);
      if (mode === "registration") {
        await symlink(child, join(admin, "child"));
        await writeFile(join(root, ".git"), "gitdir: " + join(admin, "child") + "/..\n");
      }
      await expect(p.connection.resumeSession(request)).rejects.toThrow("worktree project");
      expect(p.received.some((item) => item.type === "switch_session")).toBe(false);
    });

    it.each(["cwd", "id", "version", "linked", "directory", "additional", "traversal", "broken"])(
      "excludes unsafe source journals before load, resume or fork (%s)", async (mode) => {
        const { p, request, base, source, dir, save, origin } = await checkout();
        if (mode === "cwd") await save(source, firstId, { cwd: origin });
        if (mode === "id") await save(source, nextId);
        if (mode === "version") await save(source, firstId, { version: 2 });
        if (mode === "linked") await link(source, join(base, "link"));
        if (mode === "directory") {
          request.sessionId = join(base, name(firstId));
          await save(request.sessionId, firstId);
        }
        if (mode === "additional") await save(source, firstId, { additionalDirectories: [origin] });
        if (mode === "traversal") request.sessionId = dir + "/../" + basename(dir) + "/" + name(firstId);
        if (mode === "broken") await writeFile(source, '{"type":"session"');
        await expect(p.connection.resumeSession(request)).rejects.toThrow("worktree project");
        await expect(p.connection.loadSession(request)).rejects.toThrow("worktree project");
        await expect(p.connection.forkSession(request)).rejects.toThrow("worktree project");
        expect(p.received.every((item) => item.type === "get_state")).toBe(true);
      });

    it.each(["identity", "header", "repointed", "swapped directory", "backlink", "native ID", "fork"])(
      "rechecks the project after native selection and does not admit a mismatched target (%s)", async (mode) => {
        const { p, request, admin, origin, alias, cwd, source, fork, save, base } = await checkout();
        if (mode === "identity") await save(source, nextId);
        if (mode === "fork") await save(fork, nextId, { cwd: origin });
        const reading = Promise.withResolvers<Record<string, unknown>>();
        if (mode !== "fork" && mode !== "identity") p.onCommand("get_available_models", (c) => reading.resolve(c));
        const pending = mode === "fork" ? p.connection.forkSession(request) : p.connection.newSession(request);
        if (mode !== "fork" && mode !== "identity") {
          const models = await reading.promise;
          if (mode === "header") await save(source, firstId, { cwd: origin });
          if (mode === "repointed") { await rm(alias); await symlink(cwd, alias); }
          if (mode === "swapped directory") {
            await rename(cwd, join(base, "old"));
            await mkdir(cwd);
          }
          if (mode === "backlink") await rm(join(admin, "gitdir"));
          if (mode === "native ID") p.state.sessionId = nextId;
          p.reply(models, { models: p.models });
        }
        await expect(pending).rejects.toThrow();
        await expect(p.connection.prompt({ sessionId: p.state.sessionFile, prompt: [] })).rejects.toThrow();
        expect(p.received.some((c) => c.type === "prompt")).toBe(false);
      });
  });

  const png = "iVBORw0KGgo=";
  function imageReply(data = png, api = "openai-responses") {
    const image = { type: "image", data, mimeType: "image/png", privatePath: "not-public" };
    const call = (id: string) => ({
      type: "image_generation_call", id, status: "completed", result: data, revised_prompt: "not-public",
    });
    return {
      role: "assistant", api, provider: "local", model: "fixture", timestamp: 2, responseId: "native-response",
      stopReason: "stop", content: [image, phasedText("final_answer", "reply"), image],
      providerPayload: { type: "openaiResponsesHistory", provider: "local", items: [
        call("native-image-a"), { type: "message", id: "native-text" }, call("native-image-b"),
      ] },
    };
  }

  describe("Core ImageGeneration", () => {
    type Frame = Record<string, unknown>;
    const begin = { type: "agent_start" };
    const terminal = (id: unknown) => ({ type: "prompt_result", id, status: "completed", sessionSettled: true });
    const images = (p: Peer) => p.updates.flatMap(({ update }) => update.sessionUpdate === "tool_call" ? [update] : []);
    const texts = (p: Peer) => p.updates.flatMap(({ update }) => update.sessionUpdate === "agent_message_chunk" &&
      update.content.type === "text" ? [update.content.text] : []);
    function parts(message = imageReply(), messageId = "reply") {
      const { providerPayload, responseId, ...body } = message;
      const partial = message.api === "openai-codex-responses" ? body : { ...body, responseId };
      const item = (index: number) => ({
        type: "message_update", messageId, message: partial,
        assistantMessageEvent: { type: "image_end", contentIndex: index, content: partial.content[index], partial },
      });
      const delta = (text: string) => ({ ...phaseFrame(partial, 1, text), messageId });
      return {
        start: { type: "message_start", messageId, message: partial },
        first: item(0), a: delta("re"), b: delta("ply"), last: item(2),
        end: { type: "message_end", messageId, message },
      };
    }
    async function setup(ready = true) {
      const p = peer();
      if (ready) p.emit({ type: "ready" });
      p.onCommand("set_subagent_subscription", (c) => p.reply(c, { level: c.level }));
      p.onCommand("get_state", (c) => p.reply(c, { ...p.state, isSettled: true }));
      const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      const prompt = () => p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "paint" }] });
      const run = (frames: Frame[], root: Frame[] = [begin]) => {
        p.onCommand("prompt", (c) => {
          p.reply(c, { agentInvoked: true });
          p.emitBatch([...root, ...frames, terminal(c.id)]);
        });
        return prompt();
      };
      const read = (msg: unknown) => {
        p.onCommand("get_entries", (c) => p.reply(c, {
          entries: [{ id: "entry", type: "message", parentId: null, message: msg }], leafId: "entry",
        }));
        return p.connection.readHistory({ sessionId }, "/work");
      };
      return { p, sessionId, run, read, prompt };
    }

    it.each(["openai-responses", "openai-codex-responses"])("keeps native %s image identities and interleaving", async (api) => {
      const { p, run, read } = await setup();
      const message = imageReply(png, api);
      const frames = Object.values(parts(message));
      await expect(run([...frames, frames.at(-1)!])).resolves.toEqual({ stopReason: "end_turn" });
      const live = images(p);
      expect(live).toHaveLength(2);
      expect(live[0].toolCallId).not.toBe(live[1].toolCallId);
      for (const update of live) expect(update).toEqual({
        sessionUpdate: "tool_call", toolCallId: expect.stringMatching(/^omp-image-[a-f0-9]{64}$/u),
        title: "Image generation", status: "completed", kind: "other", _meta: { lody: { toolName: "ImageGeneration" } },
        content: [{ type: "content", content: { type: "image", data: png, mimeType: "image/png" } }],
      });
      const text = (value: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: value },
        _meta: { lody: { messagePhase: "final_answer" } } });
      expect(p.updates.map((n) => n.update)).toEqual([live[0], text("re"), text("ply"), live[1]]);
      p.updates.length = 0;
      await read(message);
      expect(p.updates.map((n) => n.update)).toEqual([live[0], { ...text("reply"), messageId: "entry" }, live[1]]);
      expect(p.usages).toEqual([]);
      expect(JSON.stringify(p.updates)).not.toMatch(/not-public|native-|private-id/u);
    });

    it.each(["payload", "provider", "result", "status", "duplicate", "extra", "missing", "order",
      "no id", "not generated", "no response", "other api", "synthetic", "failed", "aborted", "user role"])(
      "withholds ambiguous generated output (%s)", async (mode) => {
        const { p, run, read } = await setup();
        const { start, first, a, b, last, end } = parts();
        const message = structuredClone(end.message);
        const payload = message.providerPayload;
        const records = payload.items;
        if (mode === "payload") payload.type = "other";
        if (mode === "provider") payload.provider = "other";
        if (mode === "result") Object.assign(records[0], { result: "private" });
        if (mode === "status") Object.assign(records[2], { status: "in_progress" });
        if (mode === "duplicate") records[2].id = records[0].id;
        if (mode === "extra") records.push({ ...records[2], id: "extra" });
        if (mode === "missing") records.pop();
        if (mode === "order") {
          Object.assign(records[0], { result: "iVBORw0KGgoA" });
          Object.assign(message.content[2], { data: "iVBORw0KGgoA" });
          message.content[0] = { ...end.message.content[0] };
        }
        if (mode === "no id") records[0].id = " ";
        if (mode === "not generated") records[0].type = "function_call";
        if (mode === "no response") message.responseId = " ";
        if (mode === "other api") message.api = "openai-completions";
        if (mode === "synthetic") Object.assign(message, { synthetic: true });
        if (mode === "failed" || mode === "aborted") message.stopReason = mode === "failed" ? "error" : "aborted";
        if (mode === "user role") message.role = "user";
        await run([start, first, a, b, last, { ...end, message }]);
        expect(texts(p)).toEqual(["re", "ply"]);
        await read(message);
        expect(images(p)).toEqual([]);
      });

    it.each(["no ready", "no ownership", "child", "child message", "foreign start", "foreign end", "foreign update",
      "new root", "old message", "other id", "other response", "other provider", "no start", "duplicate start",
      "duplicate image", "no image event", "wrong index", "wrong data", "no end", "early yield", "reordered"])(
      "does not publish an unowned or incomplete image (%s)", async (mode) => {
        const { p, run } = await setup(mode !== "no ready");
        const { start, first, a, b, last, end } = parts();
        const root = mode === "no ownership" ? [] : mode === "child" ? [{ ...begin, parentToolCallId: "foreign" }] : [begin];
        const frames: Frame[] = [
          ...(mode === "old message" ? [{ ...end, message: { role: "assistant", content: [] } }] : []),
          ...(mode === "no start" ? [] : [mode === "foreign start" ? { ...start, sessionFile: "foreign" } : start]),
          ...(mode === "duplicate start" ? [start] : []),
          ...(mode === "no image event" ? [] : [first]),
          ...(mode === "duplicate image" ? [first] : []),
          a, b,
          mode === "foreign update" ? { ...last, sessionId: "wrong" }
            : mode === "wrong index" ? { ...last, assistantMessageEvent: { ...last.assistantMessageEvent, contentIndex: 4 } }
            : mode === "wrong data" ? { ...last, assistantMessageEvent: { ...last.assistantMessageEvent,
                content: { ...last.assistantMessageEvent.content, data: "iVBORw0KGgoA" } } } : last,
          ...(mode === "new root" ? [begin] : mode === "early yield" ? [{ type: "agent_end", yielded: false }] : []),
          ...(mode === "no end" ? [] : [mode === "foreign end" ? { ...end, sessionId: 7 }
            : mode === "child message" ? { ...end, parentTaskId: "foreign" }
            : mode === "other id" ? { ...end, messageId: "other" }
            : mode === "other response" ? { ...end, message: { ...end.message, responseId: "other" } }
            : mode === "other provider" ? { ...end, message: { ...end.message, provider: "other" } } : end]),
        ];
        if (mode === "reordered") frames.splice(1, 4, first, last, a, b);
        await run(frames, root);
        expect(images(p)).toEqual([]);
        // A foreign start fences the entire origin, including later unscoped text.
        expect(texts(p)).toEqual(mode === "foreign start" ? [] : ["re", "ply"]);
      },
    );

    it.each(["openai-responses", "openai-codex-responses"])("rejects reused %s identities across prompts", async (api) => {
      const { p, run } = await setup();
      const msg = imageReply(png, api);
      await run(Object.values(parts(msg)));
      expect(images(p)).toHaveLength(2);
      p.updates.length = 0;
      await run(Object.values(parts(msg, "new-message")));
      await run(Object.values(parts({ ...msg, responseId: "new-response" })));
      expect(images(p)).toEqual([]);
      expect(texts(p).join("")).toBe("replyreply");
    });

    it.each(["iVBORw0KGgo", "iVBORw0KGgo=\n", "R0lGODlh", "blob:sha256:fake", "file:///private", " "])(
      "keeps text and drops invalid inline data %#", async (data) => {
        const { p, run, read } = await setup();
        const message = imageReply(data);
        await run(Object.values(parts(message)));
        await read(message);
        expect(images(p)).toEqual([]);
        expect(texts(p)).toEqual(["re", "ply", "reply"]);
      },
    );

    it.each([4094, 4095])("bounds queued slots even for a trailing image after %i deltas", async (count) => {
      const { p, run } = await setup();
      const { start, first, a, last, end } = parts();
      const text = { ...a, assistantMessageEvent: { ...a.assistantMessageEvent, delta: "a" } };
      await run([start, first, ...Array<Frame>(count).fill(text), last, end]);
      expect(texts(p).join("")).toBe("a".repeat(count));
      expect(images(p)).toHaveLength(count === 4094 ? 2 : 0);
    });

    it("never retains unbounded text behind an unconfirmed image", async () => {
      const { p, run } = await setup();
      const { start, first, a, last, end } = parts();
      const portion = "a".repeat(400_000);
      const frame = { ...a, assistantMessageEvent: { ...a.assistantMessageEvent, delta: portion } };
      await run([start, first, frame, frame, frame, last, end]);
      expect(images(p)).toEqual([]);
      expect(texts(p).map((part) => part.length)).toEqual([400_000, 400_000, 400_000]);
    });

    it("rejects oversized terminal images even in local replay", async () => {
      const { historyUpdates } = await import("../src/history.js");
      const data = Buffer.concat([Buffer.from(png, "base64"), Buffer.alloc(4 * 1024 * 1024 - 7)]).toString("base64");
      const updates = historyUpdates("file", [{ type: "message", id: "entry", parentId: null, message: imageReply(data) }]);
      expect(updates.map((u) => u.sessionUpdate)).toEqual(["agent_message_chunk"]);
    });

    it("drops queued images on cancel but drains already received public text", async () => {
      const { p, sessionId, prompt } = await setup();
      const waiting = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      p.host.update = async (notification) => { p.updates.push(notification); waiting.resolve(); await release.promise; };
      p.onCommand("prompt", (c) => {
        p.reply(c);
        p.emitBatch([begin, phaseFrame(phaseMessage([phasedText("commentary")]), 0, "first", undefined),
          ...Object.values(parts(imageReply(), "other"))]);
      });
      const pending = prompt();
      await waiting.promise;
      const cancelled = p.connection.cancel({ sessionId });
      release.resolve();
      await cancelled;
      await expect(pending).resolves.toEqual({ stopReason: "cancelled" });
      expect(images(p)).toEqual([]);
      expect(texts(p).join("")).toBe("first\n\nreply");
    });

    it("fails pending delivery when the host rejects a generated image", async () => {
      const { p, run } = await setup();
      p.host.update = async ({ update }) => {
        if (update.sessionUpdate === "tool_call") throw new Error("host failure");
      };
      await expect(run(Object.values(parts()))).rejects.toThrow("closed");
      expect(p.failures).toHaveLength(1);
    });
  });

  describe("Core session notices", () => {
    type Frame = Record<string, unknown>;
    const create = { cwd: "/work", mcpServers: [] };
    const limit = { type: "notice", source: "loop", level: "info", message: "Loop limit reached. Loop mode disabled." };
    const saving = { type: "notice", source: "session-persistence", level: "error", message: "private path and args" };
    const begin = { type: "agent_start" };
    const completed = (id: unknown, sessionSettled = true) => ({
      type: "prompt_result", id, agentInvoked: true, status: "completed", sessionSettled,
    });
    const update = (source: string, level: string, message: string) => ({
      sessionUpdate: "session_info_update", _meta: { lody: { notice: { source, level, message } } },
    });
    async function setup(ready = true) {
      const p = peer();
      if (ready) p.emit({ type: "ready" });
      p.onCommand("set_subagent_subscription", (c) => p.reply(c, { level: c.level }));
      await p.connection.newSession(create);
      const prompt = () => p.connection.prompt({ sessionId: p.state.sessionFile, prompt: [{ type: "text", text: "one" }] });
      const run = (frames: Frame[]) => {
        p.onCommand("prompt", (c) => {
          p.reply(c, { agentInvoked: true });
          p.emitBatch([begin, ...frames, completed(c.id)]);
        });
        return prompt();
      };
      return { p, run, prompt };
    }

    it("publishes only known sources and levels with fixed public text", async () => {
      const { p, run } = await setup();
      const known = [
        ["loop", "warning", "OMP reported a problem with the current loop."],
        ["session-persistence", "warning", "OMP reported a change to session storage."],
        ["session-persistence", "error", "OMP could not save the session."],
        ["btw-history", "error", "OMP could not save the side conversation."],
        ["text-tool-calls", "warning", "OMP reported a problem interpreting a tool call."],
        ["media", "warning", "OMP skipped media in this session."],
        ["agent-end", "warning", "OMP reported a problem with post-turn maintenance."],
      ] as const;
      const frames = known.map(([source, level]) => ({ ...saving, source, level }));
      const timed = { ...limit, message: "Loop time limit reached. Loop mode disabled." };
      await expect(run([...frames, ...frames.map((f) => ({ ...f, level: "info" })), timed,
        { ...limit, message: limit.message + " private" }, { ...limit, source: "unknown" },
        { ...saving, source: "agent-end" }, { ...saving, message: " " }, { ...saving, level: "debug" },
        { ...saving, message: "a".repeat(16_385) }, { ...saving, source: "media" }, { ...saving, source: 0 },
        { ...saving, type: "extension_ui_request", method: "notify", id: "ui" },
        { ...saving, type: "command_output" }])).resolves.toEqual({ stopReason: "end_turn" });
      expect(p.updates.map((n) => n.update)).toEqual([
        ...known.map(([source, level, text]) => update(source, level, text)), update("loop", "info", timed.message),
      ]);
      expect(p.usages).toEqual([]);
    });

    it("keeps the post-yield notice in order through final settlement and host drain", async () => {
      const { p, prompt } = await setup();
      const waiting = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const text = (delta: string) => ({ type: "message_update", messageId: "m",
        message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", delta } });
      p.onCommand("prompt", (c) => {
        p.reply(c);
        p.emitBatch([begin, text("first"), completed(c.id, false), begin, text("second"),
          { type: "agent_end", yielded: false }, limit, { type: "session_settled" }, saving]);
      });
      p.host.update = async (n) => {
        p.updates.push(n);
        if (n.update.sessionUpdate === "session_info_update") { waiting.resolve(); await release.promise; }
      };
      const pending = prompt();
      await waiting.promise;
      await expect(p.connection.newSession(create)).rejects.toThrow("active");
      release.resolve();
      await expect(pending).resolves.toEqual({ stopReason: "end_turn" });
      expect(p.updates.map((n) => n.update)).toEqual([
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "first" } },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "second" } },
        update("loop", "info", limit.message),
      ]);
    });

    it("discards child, ambiguous, foreign and unbound notices after selection", async () => {
      const { p, run } = await setup();
      const old = { ...saving, sessionFile: p.state.sessionFile, sessionId: p.state.sessionId };
      p.state.sessionFile = join(tmpdir(), "fresh-notice.jsonl");
      p.state.sessionId = "fresh";
      p.emit(saving);
      await p.connection.newSession(create);
      const current = { ...limit, sessionId: p.state.sessionId, sessionFile: p.state.sessionFile };
      await run([old, saving, ...["parentToolCallId", "parentTaskId", "subagentId", "toolCallId", "requestId"]
        .map((key) => ({ ...current, [key]: "foreign" })),
        { ...current, sessionId: null }, { ...current, sessionFile: null }, { ...current, sessionId: old.sessionId },
        { ...current, sessionFile: old.sessionFile }, { type: "subagent_event", payload: { id: "child", event: current } },
        current, { ...saving, sessionFile: p.state.sessionFile }]);
      expect(p.updates).toEqual([update("loop", "info", limit.message),
        update("session-persistence", "error", "OMP could not save the session.")].map((value) =>
          ({ sessionId: p.state.sessionFile, update: value })));
    });

    it.each(["not ready", "before ack", "early start", "local", "legacy ack", "no start", "child start", "tool start", "request start", "settled", "late"])(
      "does not accept notices without a live admitted root (%s)", async (mode) => {
        const { p, prompt } = await setup(mode !== "not ready");
        p.onCommand("prompt", (c) => {
          const ack = { type: "response", id: c.id, command: mode === "legacy ack" ? undefined : c.type,
            success: true, data: { agentInvoked: mode !== "local" } };
          if (mode === "before ack") return p.emitBatch([saving, ack, begin, completed(c.id)]);
          if (mode === "early start") return p.emitBatch([begin, ack, saving, completed(c.id)]);
          if (mode === "no start") return p.emitBatch([ack, saving, completed(c.id)]);
          if (mode === "request start") return p.emitBatch([ack, { ...begin, requestId: "other" }, saving, completed(c.id)]);
          if (mode === "tool start") return p.emitBatch([ack, { ...begin, toolCallId: "other" }, saving, completed(c.id)]);
          if (mode === "child start") return p.emitBatch([ack, { ...begin, parentTaskId: "child" }, saving, completed(c.id)]);
          if (mode === "late") return p.emitBatch([ack, begin, completed(c.id), saving]);
          if (mode === "local") return p.emitBatch([ack, begin, saving]);
          p.emitBatch([ack, begin, ...(mode === "settled" ? [{ type: "session_settled" }] : []), saving, completed(c.id)]);
        });
        await prompt();
        expect(p.updates).toEqual([]);
      },
    );

    it("revokes notifications at the native abort yield before a delayed result", async () => {
      const { p, prompt } = await setup();
      p.onCommand("prompt", (c) => {
        p.host.update = async (notification) => {
          if (notification.update.sessionUpdate === "session_info_update") throw new Error("unexpected notice");
          p.updates.push(notification);
          p.emit({ ...completed(c.id), status: "aborted" });
        };
        p.reply(c);
        p.emitBatch([begin, { type: "agent_end", yielded: true, messages: [{ role: "assistant", stopReason: "aborted" }] },
          saving, { type: "message_update", message: { role: "assistant" },
            assistantMessageEvent: { type: "text_delta", delta: "barrier" } }]);
      });
      await expect(prompt()).resolves.toEqual({ stopReason: "cancelled" });
      expect(p.failures).toEqual([]);
    });

    it.each(["result", "yield"])("revokes queued and later notices after a native aborted %s", async (mode) => {
      const { p, prompt } = await setup();
      const waiting = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let id: unknown;
      p.host.update = async (n) => { p.updates.push(n); waiting.resolve(); await release.promise; };
      p.onCommand("prompt", (c) => {
        id = c.id;
        p.reply(c);
        p.emitBatch([{ ...begin, resumedToolCallIds: ["tail"] }, limit, saving]);
      });
      const pending = prompt();
      await waiting.promise;
      p.emitBatch([
        { ...completed(id, false), status: mode === "result" ? "aborted" : "completed" },
        ...(mode === "yield" ? [{ type: "agent_end", yielded: true, messages: [{ role: "assistant", stopReason: "aborted" }] }] : []),
        saving, { type: "session_settled" },
      ]);
      release.resolve();
      await expect(pending).resolves.toEqual({ stopReason: "cancelled" });
      expect(p.updates.map((n) => n.update)).toEqual([update("loop", "info", limit.message)]);
    });

    it("drops queued notices on cancellation and ignores events from the abort path", async () => {
      const { p } = await setup();
      const waiting = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      p.host.update = async (n) => { p.updates.push(n); waiting.resolve(); await release.promise; };
      p.onCommand("prompt", (c) => { p.reply(c); p.emitBatch([begin, limit, saving]); });
      const pending = p.connection.prompt({ sessionId: p.state.sessionFile, prompt: [{ type: "text", text: "one" }] });
      await waiting.promise;
      const cancelled = p.connection.cancel({ sessionId: p.state.sessionFile });
      p.emit(saving);
      release.resolve();
      await cancelled;
      await expect(pending).resolves.toEqual({ stopReason: "cancelled" });
      expect(p.updates.map(({ update }) => update)).toEqual([update("loop", "info", limit.message)]);
    });

    it("fails pending work when the host refuses a notice", async () => {
      const { p, run } = await setup();
      p.host.update = async () => { throw new Error("private host error"); };
      await expect(run([limit])).rejects.toThrow("closed");
      expect(p.failures).toHaveLength(1);
    });
  });

  describe("Core prompt suggestions", () => {
    type Frame = Record<string, unknown>;
    const create = { cwd: "/work", mcpServers: [] };
    const draft = (id = "request", text = "draft") => ({ type: "extension_ui_request", method: "set_editor_text", id, text });
    function setup(send?: (hint: LodyPromptSuggestion) => Promise<void>) {
      const hints: LodyPromptSuggestion[] = [];
      const p = peer({ suggestion: (hint) => { hints.push(hint); return send?.(hint); } });
      p.emit({ type: "ready" });
      p.onCommand("set_subagent_subscription", (c) => p.reply(c, { level: c.level }));
      const run = (frames: Frame[], mode = "completed") => {
        p.onCommand("prompt", (c) => {
          const ack = { type: "response", command: "prompt", id: c.id, success: true };
          if (mode === "local") p.emitBatch([...frames, { ...ack, data: { agentInvoked: false } }]);
          else p.emitBatch([ack, ...frames, {
            type: "prompt_result", id: c.id, status: mode, agentInvoked: true, sessionSettled: true,
          }]);
        });
        return p.connection.prompt({ sessionId: p.state.sessionFile, prompt: [{ type: "text", text: "ordinary" }] });
      };
      return { p, run, hints };
    }

    it.each(["", "  keep\n  all whitespace  ", "/rename as a draft", "你".repeat(16_384)])(
      "preserves the final prefill verbatim without submitting it or creating a reply %#", async (text) => {
        const { p, run, hints } = setup();
        const { sessionId } = await p.connection.newSession(create);
        await expect(run([draft("earlier"), draft("final", text), draft("final", "duplicate")], "local"))
          .resolves.toEqual({ stopReason: "end_turn" });
        expect(hints).toEqual([{ sessionId, suggestionId: "final", result: { type: "completed", text } }]);
        expect(isLodyPromptSuggestion(hints[0])).toBe(true);
        expect(p.updates).toEqual([]);
        expect(p.usages).toEqual([]);
        expect(p.received.filter((c) => c.type === "prompt" || c.type === "extension_ui_response" ||
          c.type === "set_session_name").map((c) => c.message)).toEqual(["ordinary"]);
        await run([draft("earlier"), draft("final")]);
        expect(hints).toHaveLength(1);
      },
    );

    it.each([
      { id: " " }, { id: "x".repeat(257) }, { text: null }, { text: "x".repeat(16_385) },
      { parentToolCallId: "nested" }, { subagentId: "child" }, { parentTaskId: "task" }, { secret: true },
      { sessionId: "wrong" }, { sessionFile: "wrong" }, { sessionId: null }, { method: "notify" },
      { method: "setTitle" }, { approval: true }, { sourceTurnId: "untrusted" },
    ])("ignores malformed, foreign or unrelated prefill frames and their replays %#", async (extra) => {
      const { p, run, hints } = setup();
      await p.connection.newSession(create);
      await run([{ ...draft(), ...extra }]);
      if (!("id" in extra)) await run([draft()]);
      expect(hints).toEqual([]);
    });

    it("keeps an editor form separate and remembers ignored UI IDs across preparation and idle gaps", async () => {
      const { p, run, hints } = setup();
      p.onCommand("extension_ui_response", () => {});
      p.emit(draft("before"));
      p.onSessionChange((c) => { p.emit(draft("during")); p.reply(c, { cancelled: false }); });
      await p.connection.newSession(create);
      p.emit(draft("idle"));
      await p.connection.getRateLimits({}); // Cross the RPC reader while no prompt is active.
      await run([
        draft("before"), draft("during"), draft("idle"),
        { type: "extension_ui_request", method: "editor", id: "editor", title: "Edit", prefill: "private" },
        draft("editor"),
      ]);
      expect(hints).toEqual([]);
      expect(p.received.filter((c) => c.type === "extension_ui_response")).toMatchObject([{ id: "editor", cancelled: true }]);
    });

    it.each(["failed", "switch", "cold-fork"])("rejects ambiguous unscoped suggestions after a %s selection", async (first) => {
      const { p, run, hints } = setup();
      if (first === "cold-fork") {
        const cwd = await temporaryDirectory("omp-draft-");
        const source = p.state.sessionFile = join(cwd, "parent.jsonl");
        const target = join(cwd, "child.jsonl");
        await Promise.all([source, target].map((file) => writeFile(file, '{"type":"session"}\n')));
        p.onCommand("fork", (c) => {
          p.state.sessionFile = target;
          p.state.sessionId = "child";
          p.reply(c, { cancelled: false });
        });
        await p.connection.forkSession({ cwd, sessionId: source, mcpServers: [] });
      } else {
        if (first === "failed") {
          p.onSessionChange((c) => p.reply(c, { cancelled: true }));
          await expect(p.connection.newSession(create)).rejects.toThrow("cancelled");
          p.onSessionChange((c) => p.reply(c, { cancelled: false }));
        } else {
          await p.connection.newSession(create);
        }
        p.state.sessionFile = join(tmpdir(), "next.jsonl");
        p.state.sessionId = "next";
        await p.connection.newSession(create);
      }
      await run([draft("late")]);
      expect(hints).toEqual([]);
      await run([{ ...draft("bound"), sessionId: p.state.sessionId, sessionFile: p.state.sessionFile }]);
      expect(hints).toEqual([{ sessionId: p.state.sessionFile, suggestionId: "bound", result: { type: "completed", text: "draft" } }]);
    });

    it.each(["aborted", "error"])("drops an advisory draft if the prompt ends with %s", async (outcome) => {
      const { p, run, hints } = setup();
      await p.connection.newSession(create);
      const answer = run([draft()], outcome);
      if (outcome === "error") await expect(answer).rejects.toThrow();
      else await expect(answer).resolves.toEqual({ stopReason: "cancelled" });
      expect(hints).toEqual([]);
    });

    it.each(["sessionFile", "sessionId"])("invalidates a conflicting %s instead of publishing on the wrong file", async (key) => {
      const { p, run, hints } = setup();
      await p.connection.newSession(create);
      p.onCommand("get_state", (c) => p.reply(c, { [key]: "wrong" }));
      await expect(run([draft()])).rejects.toThrow();
      await expect(run([])).rejects.toThrow("identity");
      expect(hints).toEqual([]);
    });

    it.each(["missing", "rejected"])("suppresses drafts without breaking a prompt if identity evidence is %s", async (mode) => {
      const { p, run, hints } = setup();
      await p.connection.newSession(create);
      p.onCommand("get_state", (c) => mode === "missing" ? p.reply(c, { sessionId: p.state.sessionId })
        : p.emit({ type: "response", id: c.id, command: "get_state", success: false }));
      await expect(run([draft()])).resolves.toEqual({ stopReason: "end_turn" });
      expect(hints).toEqual([]);
    });

    it.each(["completed", "local"])("rejects a %s prompt on EOF during suggestion delivery", async (mode) => {
      const sending = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const { p, run, hints } = setup(async () => { sending.resolve(); await release.promise; });
      await p.connection.newSession(create);
      const result = run([draft()], mode);
      await sending.promise;
      expect(hints).toHaveLength(1);
      await expect(run([])).rejects.toThrow("active");
      p.close();
      await expect(result).rejects.toThrow("closed");
      release.resolve();
    });

    it.each(["stop", "eof", "late hold", "lost binding"])("revokes a queued local suggestion on %s during an earlier write", async (mode) => {
      const { p, run, hints } = setup();
      const { sessionId } = await p.connection.newSession(create);
      const sending = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      p.host.update = async () => { sending.resolve(); await release.promise; released.resolve(); };
      p.onCommand("get_state", (c) => p.emitBatch([
        { type: "message_update", messageId: "late", message: { role: "assistant" },
          assistantMessageEvent: { type: "text_delta", delta: "earlier output" } },
        { type: "response", id: c.id, command: "get_state", success: true,
          data: mode === "lost binding" ? { ...p.state, sessionFile: join(tmpdir(), "other.jsonl") } : p.state },
      ]));
      const response = run([draft()], "local");
      void response.catch(() => {});
      try {
        await sending.promise;
        if (mode === "eof") {
          p.close();
          await expect(response).rejects.toThrow("closed");
        } else if (mode === "late hold" || mode === "lost binding") {
          await setImmediate();
          const id = p.received.find((command) => command.type === "prompt")!.id;
          p.emitBatch([{ type: "prompt_result", id, status: "completed", sessionSettled: false },
            { type: "session_settled", sessionFile: sessionId, sessionId: p.state.sessionId }]);
          await setImmediate();
          release.resolve();
          await expect(response).rejects.toThrow("OMP prompt failed");
        } else {
          const cancelled = p.connection.cancel({ sessionId });
          release.resolve();
          await cancelled;
          await expect(response).resolves.toEqual({ stopReason: "cancelled" });
        }
      } finally {
        release.resolve();
        await released.promise;
      }
      expect(hints).toEqual([]);
    });

    it("discards the staged prefill when Stop races a nominally successful result", async () => {
      const { p, hints } = setup();
      const { sessionId } = await p.connection.newSession(create);
      const written = Promise.withResolvers<void>();
      let ticket: unknown;
      p.onCommand("prompt", (c) => {
        ticket = c.id;
        p.reply(c);
        p.emit(draft());
        written.resolve();
      });
      p.onCommand("abort", (c) => {
        p.reply(c);
        p.emit({ type: "prompt_result", id: ticket, status: "completed", agentInvoked: true, sessionSettled: true });
      });
      const result = p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "fixture" }] });
      await written.promise;
      await p.connection.cancel({ sessionId });
      await expect(result).resolves.toEqual({ stopReason: "end_turn" });
      expect(hints).toEqual([]);
    });

    it("closes on a failed suggestion write", async () => {
      const { p, run } = setup(async () => { throw new Error("private"); });
      await p.connection.newSession(create);
      await expect(run([draft()])).rejects.toThrow("closed");
      expect(p.failures.map((error) => error.message)).toEqual(["OMP RPC connection closed"]);
    });
  });

  describe("Core rate limits", () => {
    type Frame = Record<string, unknown>;
    const reached = { stage: "wrap_up", extraUsage: true };
    const low = { stage: "low_priority", resetsAtSec: 2_000_000_000 };
    const notice = { type: "notice", source: "anthropic-slow-mode", message: "private", level: "info" };
    const create = { cwd: "/work", mcpServers: [] };
    async function open(initial?: unknown, published?: (snapshot: RateLimitsUpdate) => void) {
      const updates: RateLimitsUpdate[] = [];
      const p = peer({ rateLimits: (value) => { updates.push(value); published?.(value); } });
      p.state.model.provider = "anthropic";
      const set = (usageLimit?: unknown) => p.onCommand("get_state", (c) => p.reply(c, { ...p.state, usageLimit }));
      set(initial);
      const { sessionId } = await p.connection.newSession(create);
      const query = () => p.connection.getRateLimits({});
      const prompt = () => p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "fixture" }] });
      return { p, set, sessionId, updates, query, prompt };
    }

    it.each([
      [reached, null, undefined], [{ ...reached, extraUsage: false, resetsAtSec: 3 }, 3, undefined],
      [low, low.resetsAtSec, undefined], [{ ...low, allowanceLeftPercent: 0 }, low.resetsAtSec, 100],
      [{ ...low, allowanceLeftPercent: 100 }, low.resetsAtSec, 0],
      [{ ...low, allowanceLeftPercent: 24.5, internal: "private" }, low.resetsAtSec, 75.5],
    ] as const)("delivers every known quota window without inferring billing or duration %#", async (limit, resets, used) => {
      const f = await open(limit);
      const expected = {
        fetchedAtEpochSeconds: expect.any(Number),
        rateLimits: [{ limitId: "omp:anthropic:subscription", scope: { providerId: "anthropic" }, windows: [
          { usedPercent: 100, windowDurationSeconds: null, resetsAtEpochSeconds: resets },
          ...(used === undefined ? [] : [
            { label: "low_priority", usedPercent: used, windowDurationSeconds: null, resetsAtEpochSeconds: null },
          ]),
        ] }],
      };
      expect(f.updates).toEqual([expected]);
      await expect(f.query()).resolves.toEqual(expected);
      expect(f.updates).toEqual([expected]);
    });

    it.each([null, {}, { stage: "wrap_up" }, { ...reached, resetsAtSec: 0 },
      { ...reached, extraUsage: 1 }, { ...low, resetsAtSec: 0.5 }, { stage: "low_priority" },
      { ...low, allowanceLeftPercent: -1 }, { ...low, allowanceLeftPercent: 101 }, { ...low, allowanceLeftPercent: "0" },
      { stage: "error", accountId: "private" }])("does not silently clear malformed quota data %#", async (malformed) => {
      const f = await open(reached);
      f.set(malformed);
      await expect(f.query()).rejects.toThrow("valid quota");
      expect(f.updates).toHaveLength(1);
      f.set();
      await expect(f.query()).resolves.toEqual({ rateLimits: [] });
      expect(f.updates).toEqual([expect.objectContaining({ rateLimits: [expect.anything()] }), { rateLimits: [] }]);
    });

    it("reports a change and a complete empty snapshot during autonomous work without leaking notice text", async () => {
      const first = Promise.withResolvers<void>();
      const cleared = Promise.withResolvers<void>();
      const f = await open(undefined, (value) => (value.rateLimits.length ? first : cleared).resolve());
      f.set(low);
      f.p.emitBatch([{ ...notice, parentToolCallId: "child" }, { ...notice, sessionId: "other" }, notice]);
      await first.promise;
      f.set();
      f.p.emit({ type: "session_settled" });
      await cleared.promise;
      expect(f.updates.map((item) => item.rateLimits.length)).toEqual([1, 0]);
      expect(JSON.stringify(f.updates)).not.toContain("private");
    });

    it("coalesces notices and rereads changes that arrived during a slow refresh", async () => {
      const done = Promise.withResolvers<void>();
      const f = await open(undefined, (value) => {
        if (value.rateLimits[0]?.windows.length === 2) done.resolve();
      });
      const read = Promise.withResolvers<Frame>();
      f.p.onCommand("get_state", (c) => read.resolve(c));
      f.p.emitBatch([notice, notice, notice]);
      const request = await read.promise;
      f.set({ ...low, allowanceLeftPercent: 55 });
      f.p.reply(request, { ...f.p.state, usageLimit: reached });
      await done.promise;
      expect(f.updates.map((u) => u.rateLimits[0]?.windows.map((w) => w.usedPercent))).toEqual([[100], [100, 45]]);
    });

    it.each(["query", "model-change", "notice"])(
      "follows a session with no initial model when the first selection is observed through %s", async (event) => {
        const published = Promise.withResolvers<RateLimitsUpdate>();
        const p = peer({ rateLimits: published.resolve });
        p.onCommand("get_state", (c) => p.reply(c, { ...p.state, model: undefined }));
        const { sessionId } = await p.connection.newSession(create);
        await expect(p.connection.getRateLimits({ sessionId })).resolves.toEqual({ rateLimits: [] });
        p.state.model.provider = "anthropic";
        p.onCommand("get_state", (c) => p.reply(c, { ...p.state, usageLimit: low }));
        if (event === "query") {
          const next = await p.connection.getRateLimits({ sessionId, modelId: "anthropic/model" });
          expect(next.rateLimits[0].windows[0].usedPercent).toBe(100);
        } else p.emit(event === "notice" ? notice : { type: "model_changed" });
        const snapshot = await published.promise;
        expect(snapshot.rateLimits[0].windows[0].resetsAtEpochSeconds).toBe(low.resetsAtSec);
      },
    );

    it.each(["activation", "config"])(
      "does not publish the superseded quota from a %s state response followed by a model change", async (when) => {
        const updates: RateLimitsUpdate[] = [];
        const delivered = Promise.withResolvers<void>();
        const p = peer({ rateLimits: (value) => {
          updates.push(value);
          if (value.rateLimits[0]?.windows[0].resetsAtEpochSeconds === low.resetsAtSec) delivered.resolve();
        } });
        const sessionId = p.state.sessionFile;
        if (when === "config") {
          p.models[1].provider = "anthropic";
          await p.connection.newSession(create);
        } else p.state.model.provider = "anthropic";
        let before = true;
        p.onCommand("get_state", (c) => {
          if (before) {
            before = false;
            return p.reply(c, p.state);
          }
          p.emitBatch([
            { type: "response", id: c.id, command: "get_state", success: true, data: { ...p.state, usageLimit: reached } },
            { type: "model_changed", sessionId: p.state.sessionId },
          ]);
          p.state.model = p.models[when === "config" ? 0 : 1];
          p.onCommand("get_state", (next) => {
            p.reply(next, p.state);
            p.state.model = p.models[when === "config" ? 1 : 0];
            p.onCommand("get_state", (later) => p.reply(later, { ...p.state, usageLimit: low }));
            p.emit(notice);
          });
        });
        if (when === "config") {
          await p.connection.setSessionConfigOption({ sessionId, configId: "model", value: "anthropic/family/x" });
        } else await p.connection.newSession(create);
        await delivered.promise;
        expect(updates.map((u) => u.rateLimits[0]?.windows[0].resetsAtEpochSeconds)).toEqual([low.resetsAtSec]);
      },
    );

    it.each(["activation", "config"])(
      "observes a new provider even when model_changed immediately follows the %s snapshot", async (when) => {
        const published = Promise.withResolvers<RateLimitsUpdate>();
        const p = peer({ rateLimits: published.resolve });
        p.models[2].provider = "anthropic";
        if (when === "config") await p.connection.newSession(create);
        let before = true;
        p.onCommand("get_state", (c) => {
          if (before) {
            before = false;
            return p.reply(c, p.state);
          }
          p.emitBatch([
            { type: "response", command: "get_state", success: true, id: c.id, data: p.state },
            { type: "model_changed" },
          ]);
          p.state.model = p.models[2];
          p.onCommand("get_state", (next) => p.reply(next, { ...p.state, usageLimit: low }));
        });
        if (when === "config") {
          await p.connection.setSessionConfigOption({ sessionId: p.state.sessionFile, configId: "model", value: "other/family/x" });
        } else await p.connection.newSession(create);
        const update = await published.promise;
        expect(update.rateLimits[0].windows[0].resetsAtEpochSeconds).toBe(low.resetsAtSec);
      },
    );

    it("invalidates a pre-change read and discovers a provider selected by OMP itself", async () => {
      const change = Promise.withResolvers<void>();
      const f = await open(undefined, (snapshot) => {
        if (snapshot.rateLimits.length) change.resolve();
      });
      f.p.state.model = f.p.models[1];
      await expect(f.query()).resolves.toEqual({ rateLimits: [] });
      const read = Promise.withResolvers<Frame>();
      f.p.onCommand("get_state", (c) => read.resolve(c));
      const old = f.query();
      const request = await read.promise;
      const stale = { ...f.p.state, usageLimit: reached };
      f.p.state.model = f.p.models[0];
      f.set(low);
      f.p.emitBatch([{ type: "model_changed" }, { type: "response", id: request.id,
        command: "get_state", success: true, data: stale }]);
      await expect(old).rejects.toThrow("changed");
      await change.promise;
      expect(f.updates).toHaveLength(1);
      expect(f.updates[0].rateLimits[0].windows[0].resetsAtEpochSeconds).toBe(low.resetsAtSec);
    });

    it.each(["session", "model"])("discards a previous %s read, even at an identical path", async (change) => {
      const f = await open(reached);
      const pending = Promise.withResolvers<Frame>();
      f.p.onCommand("get_state", (c) => pending.resolve(c));
      const read = f.query();
      const command = await pending.promise;
      f.set();
      if (change === "model") {
        await f.p.connection.setSessionConfigOption({ sessionId: f.sessionId, configId: "model", value: "other/family/x" });
      } else {
        f.p.state.sessionId = "new";
        await f.p.connection.newSession(create);
      }
      f.p.reply(command, { ...f.p.state, sessionId: "native-omp-session", usageLimit: low });
      await expect(read).rejects.toThrow("changed");
      await expect(f.query()).resolves.toEqual({ rateLimits: [] });
      expect(f.updates.map((u) => u.rateLimits.length)).toEqual([1, 0]);
      expect(f.p.failures).toEqual([]);
    });

    it("does not delay prompt settlement for a failed background read, or replace it with cached data", async () => {
      const f = await open(reached);
      const read = Promise.withResolvers<Frame>();
      f.p.onCommand("get_state", (c) => read.resolve(c));
      await expect(f.prompt()).resolves.toEqual({ stopReason: "end_turn" });
      const pending = await read.promise;
      const again = f.query();
      f.p.emit({ type: "response", command: pending.type, id: pending.id, success: false, error: "private" });
      await expect(again).rejects.toThrow("RPC command failed");
      expect(f.updates).toHaveLength(1);
      f.set();
      await expect(f.query()).resolves.toEqual({ rateLimits: [] });
    });

    it.each([
      { sessionId: "other" }, { sessionFile: "other" },
      { sessionFile: "other", sessionId: undefined }, { sessionId: "other", sessionFile: undefined },
    ])("fails closed on any conflicting identity during a quota query %#", async (change) => {
      const f = await open();
      f.p.onCommand("get_state", (c) => f.p.reply(c, { ...f.p.state, usageLimit: low, ...change }));
      await expect(f.query()).rejects.toThrow("different session");
      await expect(f.query()).rejects.toThrow("closed");
      await expect(f.prompt()).rejects.toThrow();
      expect(f.p.received.some((c) => c.type === "prompt")).toBe(false);
      expect(f.updates).toEqual([]);
    });

    it("ignores private or unsupported provider data and cannot infer an account filter", async () => {
      const f = await open();
      f.p.state.model = f.p.models[1];
      f.set({ ...low, accountId: "private" });
      await expect(f.query()).resolves.toEqual({ rateLimits: [] });
      await expect(f.p.connection.getRateLimits({ accountId: "private" })).resolves.toEqual({ rateLimits: [] });
      expect(f.updates).toEqual([]);
    });

    it("rejects session activation when the initial quota notification cannot be delivered", async () => {
      await expect(open(reached, () => { throw new Error("private"); })).rejects.toThrow("closed");
    });
  });

  describe("Core acknowledged steering", () => {
    type Frame = Record<string, unknown>;
    const message = "please adjust";
    const blocks = [{ type: "text", text: message }];
    const empty = { steering: [] as string[], followUp: [] as string[], liveSteered: 0 };
    const state = { isStreaming: true, isSettled: false, isCompacting: false, queuedMessageCount: 0, queuedMessages: empty };
    const queued = { type: "queue_update", ...empty, steering: [message] };
    const claimed = { ...queued, liveSteered: 1 };
    const drained = { type: "queue_update", ...empty };
    const user = { role: "user", steering: true, attribution: "user", timestamp: 55, content: blocks };
    const start = { type: "message_start", messageId: "injected", message: user };
    const end = { ...start, type: "message_end" };
    const proof = [queued, claimed, start, drained, end];
    const delta = (text: string) => ({ type: "message_update", messageId: "assistant-" + text,
      message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", delta: text } });
    const result = (id: unknown, status = "completed") => ({
      type: "prompt_result", id, status, agentInvoked: true, sessionSettled: true,
    });

    async function open(publish?: () => Promise<void>, holdParent = false) {
      const events: string[] = [];
      const applied: unknown[] = [];
      const p = peer({ steerApplied: async (value) => {
        applied.push(value);
        events.push("applied");
        await publish?.();
      } });
      p.emit({ type: "ready" });
      p.onCommand("set_subagent_subscription", (c) => p.reply(c, { level: c.level }));
      const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      const input = { sessionId, steerId: "unique", prompt: blocks };
      const submit = (other: Partial<LodySteerRequest> = {}) => p.connection.steer({ ...input, ...other });
      const begun = Promise.withResolvers<void>();
      const written = Promise.withResolvers<Frame>();
      const later = Promise.withResolvers<void>();
      let parentId: unknown;
      p.host.update = async ({ update }) => {
        if (update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text") return;
        events.push(update.content.text.trim());
        if (events.length === 1) begun.resolve();
        else later.resolve();
      };
      p.onCommand("get_state", (c) => p.reply(c, { ...p.state, ...state }));
      p.onCommand("prompt", (c) => {
        if (c.streamingBehavior || !holdParent) p.reply(c);
        if (c.streamingBehavior) return written.resolve(c);
        parentId = c.id;
        p.emitBatch([{ type: "agent_start" }, delta("first")]);
      });
      const parent = p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "original" }] });
      void parent.catch(() => {});
      await begun.promise;
      const finish = () => p.emit(result(parentId));
      const stop = () => p.connection.cancel({ sessionId });
      return { p, submit, parent, written: written.promise, parentId, input, events, applied, finish, stop, later: later.promise };
    }

    it.each(["waiting", "local", "prior-run", "unmatched"])(
      "does not steer into an unrelated run with a %s parent acknowledgement", async (mode) => {
        const f = await open(undefined, true);
        if (mode === "unmatched") f.p.emit({ type: "response", id: f.parentId, success: true });
        if (mode === "prior-run") f.p.reply({ id: f.parentId, type: "prompt" });
        if (mode === "local") f.p.reply({ id: f.parentId, type: "prompt" }, { agentInvoked: false });
        f.p.emit(delta("later"));
        await f.later;
        await expect(f.submit()).resolves.toEqual({ outcome: "failed" });
        if (mode === "waiting") f.p.reply({ id: f.parentId, type: "prompt" }, { agentInvoked: false });
        if (mode === "prior-run" || mode === "unmatched") f.finish();
        await expect(f.parent).resolves.toEqual({ stopReason: "end_turn" });
        expect(f.p.received.some((c) => c.streamingBehavior)).toBe(false);
      },
    );

    it.each(["ok", "rejected", "local", "wrong", "missing", "late", "omitted", "bad-data"])(
      "checks the exact steering ticket at its wire position with %s ACK", async (mode) => {
        const f = await open();
        const admitted = Promise.withResolvers<Frame>();
        f.p.onCommand("prompt", (c) => admitted.resolve(c));
        const answer = f.submit();
        void answer.catch(() => {});
        const wire = await admitted.promise;
        const ack: Frame = { type: "response", id: wire.id, command: "prompt", success: true };
        if (mode === "rejected") ack.success = false;
        if (mode === "wrong") ack.command = "other";
        if (mode === "omitted") delete ack.command;
        if (mode === "bad-data") ack.data = { agentInvoked: "true" };
        if (mode === "local") ack.data = { agentInvoked: false };
        f.p.emitBatch([queued, ...(["late", "missing"].includes(mode) ? [] : [ack]),
          ...proof.slice(1), delta("later"), ...(mode === "late" ? [ack] : []), result(f.parentId)]);
        if (mode === "ok") {
          await expect(answer).resolves.toEqual({ outcome: "injected" });
          await expect(f.parent).resolves.toEqual({ stopReason: "end_turn" });
          expect(f.events).toEqual(["first", "applied", "later"]);
        } else {
          await expect(answer).rejects.toThrow("unknown");
          await expect(f.parent).rejects.toThrow();
          expect(f.applied).toEqual([]);
        }
      },
    );

    it.each(["claimed", "recording", "drained"])(
      "prevents an implicit requeue on Stop while the singleton is %s", async (phase) => {
        const f = await open();
        const answer = f.submit();
        void answer.catch(() => {});
        const wire = await f.written;
        f.p.emitBatch([queued, claimed, ...(phase === "claimed" ? [] : [start]),
          ...(phase === "drained" ? [drained] : []), delta("later")]);
        await f.later;
        f.p.onCommand("abort_and_restore_queue", (c) => {
          f.p.emitBatch([drained, result(wire.id, "aborted")]);
          f.p.reply(c, { steering: [{ text: message }], followUp: [] });
        });
        f.p.onCommand("abort", (c) => {
          f.p.reply(c);
          f.p.emitBatch([end, result(wire.id, "aborted"), result(f.parentId, "aborted")]);
        });
        if (phase === "drained") {
          await f.stop();
          await expect(answer).resolves.toEqual({ outcome: "injected" });
          await expect(f.parent).resolves.toEqual({ stopReason: "cancelled" });
          expect(f.applied).toHaveLength(1);
          expect(f.p.received.some((c) => c.type === "abort_and_restore_queue")).toBe(false);
        } else {
          await expect(f.stop()).rejects.toThrow();
          await expect(answer).rejects.toThrow("unknown");
          await expect(f.parent).rejects.toThrow();
          expect(f.applied).toEqual([]);
          expect(f.p.received.some((c) => c.type === "abort")).toBe(false);
          expect(f.p.received.some((c) => c.type === "abort_and_restore_queue")).toBe(true);
        }
      },
    );

    it.each(["aborted", "completed", "not-invoked", "wrong-ticket", "no-drain", "no-ack"])(
      "never treats a restored row alone as a retryable refusal, result %s", async (mode) => {
        const f = await open();
        const admitted = Promise.withResolvers<Frame>();
        f.p.onCommand("prompt", (c) => {
          if (mode !== "no-ack") f.p.reply(c);
          admitted.resolve(c);
        });
        const answer = f.submit();
        void answer.catch(() => {});
        const wire = await admitted.promise;
        f.p.emitBatch([queued, delta("queued")]);
        await f.later;
        const released = Promise.withResolvers<void>();
        f.p.onCommand("abort_and_restore_queue", (c) => {
          if (mode !== "no-drain") f.p.emit(drained);
          f.p.reply(c, { steering: [{ text: message }], followUp: [] });
          f.p.emit(result(f.parentId, "aborted"));
          f.p.emit(delta("after-restore"));
        });
        f.p.host.update = async () => { released.resolve(); };
        const stop = f.stop();
        void stop.catch(() => {});
        if (mode !== "no-ack") {
          await released.promise;
          const pending = await Promise.race([answer.then(() => false, () => false), setImmediate(true)]);
          expect(pending).toBe(true);
          if (mode === "wrong-ticket") {
            f.p.emit(result("other", "aborted"));
            f.p.close();
          } else {
            f.p.emit({ ...result(wire.id, mode === "completed" ? "completed" : "aborted"),
              agentInvoked: mode !== "not-invoked" });
          }
        }
        if (mode === "aborted") {
          await stop;
          await expect(answer).resolves.toEqual({ outcome: "failed" });
          await expect(f.parent).resolves.toEqual({ stopReason: "cancelled" });
        } else {
          await expect(stop).rejects.toThrow();
          await expect(answer).rejects.toThrow("unknown");
          await expect(f.parent).rejects.toThrow();
        }
        expect(f.applied).toEqual([]);
      },
    );

    it("confirms actual consumption exactly once before subsequent output, independently of both prompt tickets", async () => {
      const sending = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const f = await open(async () => { sending.resolve(); await release.promise; });
      const answer = f.submit();
      const duplicate = f.submit();
      const wire = await f.written;
      expect(wire).toMatchObject({ type: "prompt", streamingBehavior: "steer", message });
      expect(wire.id).not.toBe(f.parentId);
      await expect(f.submit({ steerId: "parallel" })).resolves.toEqual({ outcome: "failed" });
      await expect(f.submit({ prompt: [{ type: "text", text: "different" }] })).rejects.toThrow("unknown");
      f.p.emitBatch([queued, delta("before")]);
      await f.later;
      expect(f.applied).toEqual([]);
      f.p.emitBatch([...proof.slice(1), delta("next"), result(wire.id), result(f.parentId)]);
      await sending.promise;
      expect(f.events).toEqual(["first", "before", "applied"]);
      release.resolve();
      await expect(Promise.all([answer, duplicate, f.parent])).resolves.toEqual([
        { outcome: "injected" }, { outcome: "injected" }, { stopReason: "end_turn" },
      ]);
      await expect(f.submit()).resolves.toEqual({ outcome: "injected" });
      expect(f.applied).toEqual([{ sessionId: f.input.sessionId, steerId: f.input.steerId }]);
      expect(f.events).toEqual(["first", "before", "applied", "next"]);
      expect(f.p.received.filter((c) => c.type === "prompt")).toHaveLength(2);
    });

    it.each([
      { sessionId: "wrong" }, { prompt: [] }, { prompt: [{ type: "text", text: " " }] },
      { prompt: [{ type: "text", text: " /rename title" }] }, { prompt: [{ type: "text", text: "!echo" }] },
      { prompt: [...blocks, { type: "image", data: "AQID", mimeType: "image/png" }] },
    ])("refuses an unsupported steer before dispatch %#", async (other) => {
      const f = await open();
      await expect(f.submit(other)).resolves.toEqual({ outcome: "failed" });
      f.finish();
      await expect(f.parent).resolves.toEqual({ stopReason: "end_turn" });
      expect(f.p.received.map((c) => c.type).filter((type) => type === "prompt")).toEqual(["prompt"]);
    });

    it.each([{ isSettled: true }, { isStreaming: false }, { isCompacting: true }, { queuedMessageCount: 1 },
      { queuedMessages: { ...empty, followUp: [message] } }, { queuedMessages: { ...empty, liveSteered: 1 } },
      { queuedMessages: undefined }])("declines stale or incomplete active state %#", async (extra) => {
      const f = await open();
      f.p.onCommand("get_state", (c) => f.p.reply(c, { ...f.p.state, ...state, ...extra }));
      await expect(f.submit()).resolves.toEqual({ outcome: "failed" });
      f.finish();
      await f.parent;
      expect(f.applied).toEqual([]);
    });

    it.each(["stop", "end", "queued", "replace"])("does not submit after %s during the admission read", async (mode) => {
      const f = await open();
      const read = Promise.withResolvers<Frame>();
      f.p.onCommand("get_state", (c) => read.resolve(c));
      const answer = f.submit();
      const command = await read.promise;
      if (mode === "stop") await f.stop();
      else if (mode === "end") f.finish();
      else f.p.emit(mode === "queued" ? queued : { type: "agent_start" });
      f.p.reply(command, { ...f.p.state, ...state });
      await expect(answer).resolves.toEqual({ outcome: "failed" });
      if (mode === "queued" || mode === "replace") f.finish();
      await f.parent;
      expect(f.p.received.some((c) => c.streamingBehavior)).toBe(false);
    });

    it.each(["sessionId", "sessionFile"])("rejects and retires a changed native %s before writing", async (key) => {
      const f = await open();
      f.p.onCommand("get_state", (c) => f.p.reply(c, { ...f.p.state, ...state, [key]: key === "sessionFile" ? join(tmpdir(), "foreign.jsonl") : "foreign" }));
      await expect(f.submit()).resolves.toEqual({ outcome: "failed" });
      await expect(f.parent).rejects.toThrow("closed");
      expect(f.p.received.some((c) => c.streamingBehavior)).toBe(false);
    });

    it.each([
      [queued, { ...queued, steering: [message, message] }], [{ ...queued, followUp: ["foreign"] }],
      [{ ...queued, steering: ["rewritten"] }], [queued, start], [queued, claimed, end],
      [queued, claimed, { ...start, message: { ...user, synthetic: true } }],
      [queued, claimed, { ...start, message: { ...user, attribution: "agent" } }],
      [queued, claimed, { ...start, message: { ...user, steering: false } }],
      [queued, claimed, { ...start, message: { ...user, content: [...blocks, ...blocks] } }],
      [queued, claimed, start, drained, { ...end, messageId: "other" }],
      [queued, claimed, start, drained, { ...end, message: { ...user, timestamp: 56 } }],
      [queued, claimed, start, end], [queued, { type: "agent_start" }], [queued, { type: "session_settled" }],
      [queued, { type: "agent_end", messages: [], yielded: true }],
    ].map((frames) => ({ frames })))("reports unknown delivery on an ambiguous post-write sequence %#", async ({ frames }) => {
      const f = await open();
      const answer = f.submit();
      await f.written;
      f.p.emitBatch(frames);
      await expect(answer).rejects.toThrow("unknown");
      await expect(f.parent).rejects.toThrow("closed");
      expect(f.applied).toEqual([]);
    });

    it.each(["reused", "foreign", "ticket", "parent", "rejected", "eof", "write", "cancel"])(
      "never reports a retryable refusal after an attempted steer and %s", async (mode) => {
        const f = await open(mode === "write" ? async () => { throw new Error("wire failure"); } : undefined);
        if (mode === "reused") f.p.emit({ ...start, message: { role: "assistant" } });
        if (mode === "rejected") f.p.onCommand("prompt", (c) => f.p.emit({
          type: "response", command: c.type, id: c.id, success: false, error: "private error",
        }));
        const answer = f.submit();
        void answer.catch(() => {});
        if (mode !== "rejected") {
          const wire = await f.written;
          if (mode === "eof") f.p.close();
          if (mode === "ticket") f.p.emit(result(wire.id, "aborted"));
          if (mode === "parent") f.p.emit({ ...result(f.parentId), sessionSettled: false });
          if (mode === "foreign") f.p.emitBatch([...proof.map((event) => ({ ...event, sessionFile: "other" })), result(f.parentId)]);
          if (mode === "reused" || mode === "write") f.p.emitBatch(proof);
          if (mode === "cancel") await expect(f.stop()).rejects.toThrow();
        }
        await expect(answer).rejects.toThrow("unknown");
        await expect(f.parent).rejects.toThrow();
        await expect(f.submit()).rejects.toThrow("unknown");
        expect(f.applied).toHaveLength(mode === "write" ? 1 : 0);
      },
    );

    it.each(["before", "after"])("withdraws exactly the sole unsent item with restore ACK %s results", async (order) => {
      const f = await open();
      const answer = f.submit();
      const wire = await f.written;
      f.p.emitBatch([queued, delta("queued")]);
      await f.later;
      f.p.onCommand("abort_and_restore_queue", (c) => {
        const reply = () => f.p.reply(c, { steering: [{ text: message, richText: [message] }], followUp: [] });
        if (order === "before") reply();
        f.p.emitBatch([drained, result(wire.id, "aborted"), result(f.parentId, "aborted")]);
        if (order === "after") reply();
      });
      await f.stop();
      await expect(answer).resolves.toEqual({ outcome: "failed" });
      await expect(f.parent).resolves.toEqual({ stopReason: "cancelled" });
      expect(f.applied).toEqual([]);
      expect(f.p.received.some((c) => c.type === "abort")).toBe(false);
    });

    it.each([{ truncated: true }, { imagesDropped: true }, { steering: [] }, { steering: [{ text: "other" }] },
      { steering: [{ text: message, images: [{}] }] }, { steering: [{ text: message, richText: ["other"] }] },
      { followUp: [{ text: "other" }] }])("does not claim a mismatched or incomplete restoration %#", async (extra) => {
        const f = await open();
        const answer = f.submit();
        void answer.catch(() => {});
        await f.written;
        f.p.emitBatch([queued, delta("queued")]);
        await f.later;
        f.p.onCommand("abort_and_restore_queue", (c) => f.p.reply(c, { steering: [{ text: message }], followUp: [], ...extra }));
        await expect(f.stop()).rejects.toThrow();
        await expect(answer).rejects.toThrow("unknown");
        await expect(f.parent).rejects.toThrow();
        expect(f.applied).toEqual([]);
      });
  });

  describe("Core session activity", () => {
    type Frame = Record<string, unknown>;
    const begin = { type: "agent_start" };
    const yieldTurn = { type: "agent_end", yielded: true, messages: [] };
    const settled = { type: "session_settled" };
    const tool = (id: string, toolName = "task") => ({ type: "tool_execution_start", toolCallId: id, toolName });
    function job(id: string, toolName: string, jobId: string, state: string, end: boolean,
      rows?: string[], jobIds?: string[]) {
      return { ...tool(id, toolName), type: end ? "tool_execution_end" : "tool_execution_update",
        [end ? "result" : "partialResult"]: { details: {
          async: { type: toolName, jobId, jobIds, state },
          progress: rows?.map((status, index) => ({ id: "agent-" + index, index, status })),
        } } };
    }
    async function setup(host: DialogHost = {}, changed?: (level: LodySessionActivityUpdate) => void) {
      const levels: LodySessionActivityUpdate[] = [];
      const p = peer({ ...host, activity: (level) => { levels.push(level); changed?.(level); } });
      const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      const run = (frames: Frame[]) => {
        p.onCommand("prompt", (command) => {
          p.reply(command);
          p.emitBatch([...frames, { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true }]);
        });
        return p.connection.prompt({ sessionId: p.state.sessionFile, prompt: [{ type: "text", text: "fixture" }] });
      };
      const codes = () => levels.map((entry) => [entry.state, entry.backgroundTaskCount]);
      return { p, sessionId, levels, run, codes };
    }

    it("publishes outside ACP prompts, deduplicates unchanged activity and keeps continuations running", async () => {
      const { p, levels, sessionId, run, codes } = await setup();
      p.emitBatch([{ ...begin, sessionId: "other" }, { type: "subagent_event", payload: { event: begin } },
        { ...begin, parentToolCallId: "child" }, begin, begin, { ...yieldTurn, yielded: false },
        { ...yieldTurn, sessionFile: "other" }, { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1, errorMessage: "private" }, yieldTurn,
        { type: "auto_retry_end", attempt: 1, success: true }, settled, begin, settled]);
      await run([]);
      expect(codes()).toEqual([["running", 0], ["idle", 0], ["running", 0], ["idle", 0]]);
      expect(levels.every((level) => level.version === 1 && level.sessionId === sessionId)).toBe(true);
    });

    it.each([true, false])("hands activity and message ownership to the next run in the local ACK batch (settled=%s)", async (sessionSettled) => {
      const { p, sessionId, codes } = await setup();
      p.onCommand("prompt", (command) => p.emitBatch([
        { type: "response", command: "prompt", id: command.id, success: true,
          data: { agentInvoked: false, status: "completed", sessionSettled } },
        ...(sessionSettled ? [] : [settled]),
        begin,
        { type: "message_update", messageId: "next", assistantMessageEvent: { type: "text_delta", delta: "other run" } },
        { type: "message_end", messageId: "next", message: { role: "assistant", provider: "fixture", model: "model",
          usage: { input: 4, output: 2, cacheRead: 0, cacheWrite: 0 } } },
      ]));
      await expect(p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "/help" }] }))
        .resolves.toEqual({ stopReason: "end_turn" });
      expect(p.updates).toEqual([]);
      expect(p.usages).toEqual([]);
      expect(codes()).toEqual([["running", 0]]);
    });

    it.each(["success", "failure", "overlap"])("releases only the command's scoped compaction on %s", async (mode) => {
      const running = Promise.withResolvers<void>();
      const idle = Promise.withResolvers<void>();
      const { p, sessionId, codes } = await setup({}, ({ state }) => {
        if (state === "running") running.resolve();
        if (state === "idle") idle.resolve();
      });
      const start = { type: "auto_compaction_start", action: "shake", reason: "idle" };
      const end = { type: "auto_compaction_end", action: "shake", aborted: false, willRetry: false };
      if (mode === "overlap") {
        p.emit(start);
        await running.promise;
      }
      p.onCommand("prompt", (c) => p.emitBatch([
        { ...start, promptId: c.id },
        { type: "response", id: c.id, command: c.type, success: mode !== "failure", data: { agentInvoked: false } },
      ]));
      const response = p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "/help" }] });
      if (mode === "failure") await expect(response).rejects.toThrow("command failed");
      else await expect(response).resolves.toEqual({ stopReason: "end_turn" });
      if (mode === "overlap") {
        expect(codes()).toEqual([["running", 0]]);
        p.emit(end);
        await idle.promise;
      }
      expect(codes()).toEqual([["running", 0], ["idle", 0]]);
    });

    it("ignores malformed activity frames and reports overlapping compactions without idle gaps", async () => {
      const { run, codes } = await setup();
      await run([{ type: "auto_retry_start" }, { type: "auto_compaction_start", action: "unknown" },
        { type: "manual_compaction_start" }, { type: "auto_compaction_start", reason: "idle", action: "shake" },
        { type: "manual_compaction_end", aborted: true }, { type: "auto_compaction_end", action: "shake" },
        { type: "auto_compaction_end", action: "shake", aborted: false, willRetry: false }]);
      expect(codes()).toEqual([["running", 0], ["idle", 0]]);
    });

    it("discards an already settled batch, foreign results and unverified task calls", async () => {
      const { run, codes } = await setup();
      await run([begin, tool("c"), job("c", "task", "other", "completed", false),
        job("c", "task", "one", "completed", false), job("c", "task", "one", "running", true),
        { ...tool("child"), parentTaskId: "not-root" }, job("child", "task", "two", "running", true),
        tool("broken"), job("broken", "task", "a", "running", true, ["pending", "pending"], ["a", "a"]),
        tool("unknown"), job("unknown", "task", "a", "running", true, undefined, ["a", "b"]),
        { ...tool("wrong"), sessionId: "other" }, tool("wrong"), job("wrong", "task", "three", "running", true),
        yieldTurn]);
      expect(codes()).toEqual([["running", 0], ["idle", 0]]);
    });

    it("combines simultaneous detached tools with a mixed task group, never lifecycle plus jobs", async () => {
      const { run, codes } = await setup();
      const group = (live: string[], state = "running", end = false) =>
        job("c", "task", "first", state, end, [...live, "completed"], ["first", "second"]);
      await run([begin, tool("a", "bash"), tool("b", "eval"), tool("c"),
        job("a", "bash", "job", "running", true), job("b", "eval", "cell", "running", true),
        group(["pending", "pending"], "running", true), yieldTurn,
        { type: "subagent_lifecycle", payload: { status: "started", id: "first", detached: true } },
        group(["running", "completed"]), group(["running", "running"]),
        job("c", "task", "first", "completed", false, ["completed", "completed", "completed"], ["foreign"]),
        group(["failed", "completed"], "failed"), group(["running", "running"]),
        job("b", "eval", "cell", "cancelled", false), job("a", "bash", "job", "completed", false),
        begin, yieldTurn, settled]);
      expect(codes()).toEqual([["running", 0], ["running", 1], ["running", 2], ["running", 4], ["idle", 4],
        ["idle", 3], ["idle", 2], ["idle", 1], ["idle", 0], ["running", 0], ["idle", 0]]);
    });

    it("recognizes a new job on the same parent only with the original progress identities", async () => {
      const { run, codes } = await setup();
      const report = (id: string, state: string, end = false) => job("a", "task", id, state, end, [state]);
      await run([begin, tool("a"), report("one", "running", true), report("one", "completed"), yieldTurn, settled]);
      await run([begin, report("one", "running"), job("a", "task", "bad", "running", false, ["running", "running"]),
        report("wake", "running"), report("one", "completed"), report("wake", "completed"), report("wake", "running"), yieldTurn]);
      const expected = [["running", 0], ["running", 1], ["running", 0], ["idle", 0]];
      expect(codes()).toEqual([...expected, ...expected]);
    });

    it("suppresses wakes at settlement while still forwarding terminal output to the original task", async () => {
      const { p, run, codes } = await setup();
      await run([begin, tool("shell", "bash"), job("shell", "bash", "j", "running", true), yieldTurn]);
      await run([job("shell", "bash", "j", "running", false), job("shell", "bash", "j", "completed", false)]);
      expect(codes()).toEqual([["running", 0], ["running", 1], ["idle", 1], ["idle", 0]]);
      expect(p.updates.map(({ update }) => (update._meta?.lody as LodySessionMeta)?.task?.status))
        .toEqual(["in_progress", "completed"]);
    });

    it("balances overlapping approvals, ignoring unsupported requests, duplicates and stale replies", async () => {
      const held = Promise.withResolvers<acp.RequestPermissionResponse>();
      const { p, codes, run } = await setup({ permission: async () => held.promise });
      const ask = (id: string) => ({
        type: "extension_ui_request", method: "select", approval: true, id, title: "Approve fixture?",
        toolCallId: id, options: ["Approve", "Deny"],
      });
      const withdraw = (id: string) => ({ type: "extension_ui_request", method: "cancel", id: "cancel-" + id, targetId: id });
      p.onCommand("extension_ui_response", () => {});
      await run([begin, ask("unknown"), tool("a", "bash"), tool("b", "bash"), ask("a"), ask("b"),
        withdraw("a"), withdraw("a"), withdraw("b"), yieldTurn]);
      held.resolve({ outcome: { outcome: "selected", optionId: "once" } });
      await run([]);
      expect(codes()).toEqual([["running", 0], ["requires_action", 0], ["running", 0], ["idle", 0]]);
    });

    it("retires activity on a switch and reports initial streaming and compaction from native state", async () => {
      const received = Promise.withResolvers<void>();
      const { p, sessionId, levels, run, codes } = await setup({}, (level) => {
        if (level.backgroundTaskCount === 1) received.resolve();
      });
      p.emitBatch([begin, tool("a", "bash"), job("a", "bash", "j", "running", true)]);
      await received.promise;
      p.state.sessionFile = join(tmpdir(), "another.jsonl");
      p.state.sessionId = "another";
      p.onCommand("get_state", (c) => p.reply(c, { ...p.state, isStreaming: true, isCompacting: true }));
      await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      await run([job("a", "bash", "j", "completed", false), yieldTurn, { type: "manual_compaction_end", aborted: false }]);
      expect(codes()).toEqual([["running", 0], ["running", 1], ["idle", 0], ["running", 0], ["idle", 0]]);
      expect(levels.map((l) => l.sessionId)).toEqual([sessionId, sessionId, sessionId, p.state.sessionFile, p.state.sessionFile]);
    });

    it.each([true, false])("keeps same-batch activity after the final streaming=%s state reply", async (streaming) => {
      const levels: LodySessionActivityUpdate[] = [];
      const p = peer({ activity: (level) => { levels.push(level); } });
      p.onCommand("get_state", (c) => p.emitBatch([{ type: "response", command: c.type, id: c.id, success: true,
        data: { ...p.state, isStreaming: streaming } },
        ...(streaming ? [yieldTurn, settled] : [begin]),
        { ...yieldTurn, sessionFile: "other" }]));
      await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      expect(levels.map((entry) => [entry.state, entry.backgroundTaskCount])).toEqual(
        streaming ? [["running", 0], ["idle", 0]] : [["running", 0]],
      );
    });

    it("replays jobs admitted in the final get_state batch without publishing an unverified binding", async () => {
      const levels: LodySessionActivityUpdate[] = [];
      const p = peer({ activity: (level) => { levels.push(level); } });
      let calls = 0;
      p.onCommand("get_state", (c) => {
        if (++calls === 1) return p.reply(c, p.state);
        p.emitBatch([{ type: "response", command: c.type, id: c.id, success: true, data: { ...p.state, sessionFile: join(tmpdir(), "foreign.jsonl") } },
          begin, tool("a", "bash"), job("a", "bash", "one", "running", true),
          tool("earlier"), job("earlier", "task", "root", "running", true)]);
      });
      await expect(p.connection.newSession({ cwd: "/work", mcpServers: [] })).rejects.toThrow("different session");
      expect(levels).toEqual([]);
      expect(p.updates).toEqual([]);
      calls = 0;
      p.onCommand("get_state", (c) => {
        if (++calls === 1) return p.reply(c, p.state);
        p.emitBatch([{ type: "response", command: c.type, id: c.id, success: true, data: p.state },
          begin, tool("a", "bash"), job("a", "bash", "one", "running", true),
          tool("earlier"), job("earlier", "task", "root", "running", true),
          job("a", "bash", "one", "completed", false), job("earlier", "task", "root", "completed", false),
          tool("b", "bash"), job("b", "bash", "two", "running", true)]);
      });
      await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      expect(levels.map((entry) => [entry.state, entry.backgroundTaskCount])).toEqual([["running", 0], ["running", 1]]);
      expect(p.updates).toHaveLength(1);
    });

    it("does not settle an autonomous run when a new prompt is refused", async () => {
      const started = Promise.withResolvers<void>();
      const { p, sessionId, codes } = await setup({}, (level) => {
        if (level.backgroundTaskCount === 1) started.resolve();
      });
      p.emitBatch([begin, tool("a", "bash"), job("a", "bash", "j", "running", true)]);
      await started.promise;
      p.onCommand("prompt", (c) => p.emit({ type: "response", command: c.type, id: c.id, success: false }));
      await expect(p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "busy" }] })).rejects.toThrow();
      expect(codes()).toEqual([["running", 0], ["running", 1]]);
    });

    it("observes a new native run during the previous prompt's notification drain", async () => {
      const { p, sessionId, codes } = await setup();
      p.onCommand("prompt", (c) => {
        p.reply(c);
        p.emitBatch([{ type: "prompt_result", id: c.id, status: "completed", sessionSettled: true },
          begin, tool("a", "bash"), job("a", "bash", "j", "running", true), yieldTurn]);
      });
      await p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "old" }] });
      expect(codes()).toEqual([["running", 0], ["running", 1], ["idle", 1]]);
      expect(p.updates).toHaveLength(1);
    });

    it("keeps early reductions and matching terminals even if the detached preview is older", async () => {
      const { run, codes } = await setup();
      const group = (rows: string[], end = false) =>
        job("a", "task", "first", "running", end, rows, ["first", "second"]);
      await run([begin, tool("a"), group(["running", "completed"]),
        { ...group(["pending", "pending"], true), isError: true }, yieldTurn,
        tool("b"), job("b", "task", "third", "completed", false, ["completed", "completed"]),
        job("b", "task", "third", "completed", false, ["completed"]),
        job("b", "task", "third", "running", true, ["pending"])]);
      expect(codes()).toEqual([["running", 0], ["running", 1], ["idle", 1], ["idle", 0]]);
    });

    it.each([["bash", "task"], ["task", "bash"], ["task", "task"]])("does not count a job twice across %s / %s", async (a, b) => {
      const { run, codes } = await setup();
      await run([begin, tool("a", a), job("a", a, "same", "running", true), tool("b", b),
        job("b", b, "same", "running", true), job("b", b, "same", "completed", false), yieldTurn,
        job("a", a, "same", "completed", false)]);
      expect(codes()).toEqual([["running", 0], ["running", 1], ["idle", 1], ["idle", 0]]);
    });

    it("does not close the newest single-agent wake with a previous job's late result", async () => {
      const { run, codes } = await setup();
      const row = (id: string, state: string, end = false) => job("a", "task", id, state, end, [state]);
      await run([begin, tool("a"), row("one", "running", true), row("wake", "running"), row("one", "completed"),
        row("wake2", "running"), row("wake", "completed"), yieldTurn, row("wake2", "completed")]);
      expect(codes()).toEqual([["running", 0], ["running", 1], ["idle", 1], ["idle", 0]]);
    });

    it("replaces a sole active wake within a previously completed multi-job group", async () => {
      const { run, codes } = await setup();
      const row = (key: string, state: string, end = false) =>
        job("a", "task", key, state, end, [state, "completed"], ["one", "two"]);
      await run([begin, tool("a"), row("one", "completed", true),
        row("wake", "running"), row("wake2", "running"), row("wake", "completed"), yieldTurn,
        row("wake2", "completed")]);
      expect(codes()).toEqual([["running", 0], ["running", 1], ["idle", 1], ["idle", 0]]);
    });

    it("fails the parent before ACK if an activity notification rejects", async () => {
      const p = peer({ activity: async () => { throw new Error("private wire fault"); } });
      const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      p.onCommand("prompt", () => p.emit(begin));
      await expect(p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "test" }] })).rejects.toThrow("closed");
      expect(p.failures).toHaveLength(1);
    });
  });

  describe("Core background tasks", () => {
    const start = (toolCallId = "call", toolName = "bash") => ({
      type: "tool_execution_start", toolName, toolCallId, args: { command: "private arguments" },
    });
    function frame(kind: "end" | "update", state: string, block?: string | string[], jobId = "private-job",
      toolCallId = "call", toolName = "bash") {
      return { type: "tool_execution_" + kind, toolCallId, toolName,
        [kind === "end" ? "result" : "partialResult"]: {
          details: { async: { type: toolName, jobId, state }, trace: "private trace" },
          ...(block === undefined ? {} : { content: [
            ...[block].flat().map((text) => ({ type: "text", text })),
            { type: "thinking", thinking: "private thought" },
          ] }),
        },
      };
    }
    const detached = frame("end", "running", ["Background bash", "ready"]);
    const done = frame("update", "completed", "done");
    const task = (update: acp.SessionNotification["update"]) =>
      (update._meta?.lody as LodySessionMeta | undefined)?.task;
    const tasks = (p: Peer) => p.updates.map(({ update }) => task(update)).filter((value) => !!value);

    async function setup() {
      const p = peer();
      const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      const turn = (frames: Record<string, unknown>[]) => {
        p.onCommand("prompt", (command) => {
          p.reply(command);
          p.emitBatch([...frames, { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true }]);
        });
        return p.connection.prompt({ sessionId: p.state.sessionFile, prompt: [{ type: "text", text: "fixture" }] });
      };
      return { p, sessionId, turn };
    }

    it("replaces public snapshots, preserves explicit empty output, and never reopens a finished job", async () => {
      const { p, sessionId, turn } = await setup();
      const progress = frame("update", "running", ["line 1", "line 2"]);
      await turn([start(), detached, progress, progress, frame("update", "running"), frame("update", "running", ""),
        frame("update", "running", "final"), frame("update", "completed"), done, detached, progress]);
      const rows = tasks(p);
      const { taskId, startedAtEpochSeconds } = rows[0];
      expect(taskId).toBeTruthy();
      expect(rows.map((row) => [row.status, row.summary])).toEqual([
        ["in_progress", "Background bash\nready"], ["in_progress", "line 1\nline 2"], ["in_progress", ""],
        ["in_progress", "final"], ["completed", "final"],
      ]);
      expect(rows.at(-1)?.endedAtEpochSeconds).toBeGreaterThanOrEqual(startedAtEpochSeconds!);
      for (const [i, item] of p.updates.entries()) {
        expect(item).toMatchObject({ sessionId, update: {
          sessionUpdate: i ? "tool_call_update" : "tool_call", toolCallId: taskId, status: rows[i].status,
          _meta: { lody: { task: { version: 1, kind: "background", actor: "bash", taskId, startedAtEpochSeconds } } },
        } });
      }
      expect(JSON.stringify(p.updates)).not.toContain("private");
    });

    it.each(["completed", "cancelled", "failed"])("preserves a %s update racing a delayed detached result", async (status) => {
      const { p, turn } = await setup();
      const success = status === "completed";
      await turn([start(), frame("update", status, success ? "done" : "private exception"), detached, done]);
      expect(tasks(p)).toMatchObject([
        { status: "in_progress" },
        { status: success ? "completed" : "failed", summary: success ? "done" : "Background bash\nready",
          ...(success ? {} : { error: status === "cancelled" ? "Cancelled" : "Background task failed" }) },
      ]);
      expect(JSON.stringify(p.updates)).not.toContain("private");
    });

    it.each([
      [detached], [start(), frame("update", "running"), done], [start(), done, frame("end", "completed")],
      [start(), { ...detached, isError: true }], [start(), frame("end", "running", "", " ")],
      [start(), { ...detached, toolName: "eval" }], [start(), { ...detached, result: { details: {
        async: { state: "running", jobId: "job", type: "eval" } } } }],
      [start("call", "task"), frame("end", "running", "", "id", "call", "task")],
      [start("call", "monitor"), frame("end", "running", "", "id", "call", "monitor")],
      [{ ...start(), parentToolCallId: "child" }, detached], [start(), { ...detached, subagentId: "child" }],
      [{ type: "subagent_event", payload: { event: start() } }, detached],
      [{ ...start(), sessionId: "other" }, detached], [start(), { ...detached, sessionFile: "other" }],
      [start(), start(), detached],
    ].map((frames) => ({ frames })))("ignores foreground, child and unowned reports %#", async ({ frames }) => {
      const { p, turn } = await setup();
      await turn(frames);
      expect(p.updates).toEqual([]);
    });

    it.each(["bash", "eval"])("keeps a proven live job after a repeated call starts %s", async (name) => {
      const { p, turn } = await setup();
      await turn([start(), detached, start("call", name), frame("end", "running", "wrong", "other", "call", name),
        frame("update", "completed", "wrong", "other", "call", name), done]);
      expect(tasks(p)).toMatchObject([{ status: "in_progress" }, { status: "completed", summary: "done" }]);
      expect(tasks(p)[0].taskId).toBe(tasks(p)[1].taskId);
    });

    it("matches early progress by job and preserves the last public output on failure", async () => {
      const { p, turn } = await setup();
      await turn([start(), frame("update", "completed", "private foreign", "other"),
        frame("update", "running", "latest"), frame("update", "running"),
        frame("update", "failed", "private exception"), done, detached]);
      expect(tasks(p)).toMatchObject([{ status: "in_progress" }, {
        status: "failed", summary: "latest", error: "Background task failed",
      }]);
      expect(JSON.stringify(p.updates)).not.toContain("private");
    });

    it("keeps simultaneous bash and eval jobs apart, including when updates arrive in the next turn", async () => {
      const { p, turn } = await setup();
      await turn([start(), detached, start("cell", "eval"), frame("end", "running", "cell", "b", "cell", "eval"),
        start("alias"), frame("end", "running", "wrong", "private-job", "alias")]);
      expect(tasks(p).map((value) => value.status)).toEqual(["in_progress", "in_progress"]);
      await turn([{ ...done, sessionId: "other" }, { ...done, parentToolCallId: "child" },
        frame("update", "completed", "wrong", "b"), frame("update", "completed", "wrong", "b", "cell", "bash"),
        frame("update", "completed", "cell done", "b", "cell", "eval"), done]);
      const rows = tasks(p);
      expect(rows[0].taskId).not.toBe(rows[1].taskId);
      expect(rows.slice(2)).toMatchObject([
        { taskId: rows[1].taskId, actor: "eval", status: "completed", summary: "cell done" },
        { taskId: rows[0].taskId, actor: "bash", status: "completed", summary: "done" },
      ]);
    });

    it("does not carry candidates, jobs or reused calls over a new activation of the same file", async () => {
      const { p, turn } = await setup();
      await turn([start(), detached, start("partial")]);
      await turn([frame("end", "running", "", "other", "partial")]);
      await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      await turn([done, start(), detached, done, start("new"), frame("end", "running", "new", "private-job", "new")]);
      expect(tasks(p)).toMatchObject([{ status: "in_progress" }, { status: "in_progress", summary: "new" }]);
      expect(tasks(p)[0].taskId).not.toBe(tasks(p)[1].taskId);
    });

    it("waits for a late job terminal after parent abort and settlement, without inventing cancellation", async () => {
      const { p, sessionId } = await setup();
      const visible = Promise.withResolvers<void>();
      const terminal = Promise.withResolvers<void>();
      p.host.update = async (item) => {
        p.updates.push(item);
        if (task(item.update)?.status === "completed") terminal.resolve();
        else visible.resolve();
      };
      p.onCommand("prompt", (command) => {
        p.reply(command);
        p.emitBatch([start(), detached, { type: "prompt_result", id: command.id, status: "completed", sessionSettled: false }]);
      });
      p.onCommand("abort", (command) => {
        p.reply(command);
        p.emitBatch([{ type: "agent_end", yielded: true, messages: [{ role: "assistant", stopReason: "aborted" }] },
          { type: "session_settled" }]);
      });
      const parent = p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "start" }] });
      await visible.promise;
      await p.connection.cancel({ sessionId });
      await expect(parent).resolves.toEqual({ stopReason: "cancelled" });
      expect(tasks(p)).toMatchObject([{ status: "in_progress" }]);
      p.emit(done);
      await terminal.promise;
      expect(tasks(p)).toMatchObject([{ status: "in_progress" }, { status: "completed", summary: "done" }]);
    });

    it("closes on a failed task notification before native ACK", async () => {
      const { p, sessionId } = await setup();
      p.host.update = async () => { throw new Error("private write error"); };
      p.onCommand("prompt", () => p.emitBatch([start(), detached]));
      await expect(p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "run" }] })).rejects.toThrow("closed");
      expect(p.failures).toHaveLength(1);
      expect(JSON.stringify(p.failures)).not.toContain("private");
    });
  });

  describe("Core subagent controls", () => {
    const owner = { id: "fixture", agent: "review", parentToolCallId: "root", index: 0, sessionFile: "/tmp/child.jsonl" };
    const tool = { type: "tool_execution_start", toolName: "task", toolCallId: "root" };
    const lifecycle = (status: string, extra: Record<string, unknown> = {}) => ({
      type: "subagent_lifecycle", payload: { ...owner, status, ...extra },
    });

    async function setup(subscription: "progress" | "off" | "legacy" | "no bus" = "progress",
      subagentEvent?: OmpHost["subagentEvent"]) {
      const p = peer({ subagentEvent });
      p.emit({ type: "ready" });
      p.onCommand("set_subagent_subscription", (c) => {
        if (subscription === "legacy" || subscription === "no bus") {
          p.emit({ type: "response", command: c.type, id: c.id, success: false,
            error: subscription === "legacy" ? "Unknown command: set_subagent_subscription" : "Subagent event bus is unavailable" });
        }
        else p.reply(c, { level: subscription === "off" ? "off" : c.level });
      });
      const roster: Record<string, unknown>[] = [{ ...owner, status: "running" }];
      p.onCommand("get_subagents", (c) => p.reply(c, { subagents: roster }));
      p.onCommand("cancel_subagent", (c) => p.reply(c, { cancelled: c.subagentId === owner.id }));
      p.onCommand("get_subagent_messages", (c) => p.reply(c, {
        sessionFile: owner.sessionFile, messages: [
          { role: "user", content: "private task input" }, { role: "assistant", content: "first" },
          { role: "toolResult", content: "raw tool payload" }, { role: "assistant", content: [
            { type: "thinking", thinking: "private" }, { type: "text", text: "public " }, { type: "text", text: "reply🌲" },
          ] },
        ],
      }));
      const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      const drive = async (frames: Record<string, unknown>[]) => {
        const begun = Promise.withResolvers<void>();
        p.onCommand("prompt", (command) => {
          p.reply(command);
          p.emitBatch([{ type: "prompt_result", id: command.id, status: "completed", sessionSettled: false }, ...frames]);
          begun.resolve();
        });
        const prompt = p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "fixture" }] });
        await begun.promise;
        return { prompt, finish: async () => {
          p.emit({ type: "session_settled" });
          await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
        } };
      };
      return { p, sessionId, roster, drive };
    }

    async function started(subagentEvent?: OmpHost["subagentEvent"]) {
      const fixture = await setup("progress", subagentEvent);
      const { p, sessionId, drive } = fixture;
      const controls = p.connection.subagentControls(sessionId);
      const run = await drive([tool, { ...tool, type: "tool_execution_end" }, lifecycle("started", { detached: true })]);
      const { tasks } = await controls.list({ sessionId });
      expect(tasks).toMatchObject([{ status: "running", subagentType: owner.agent, endedAtEpochSeconds: null }]);
      const taskId = tasks[0].taskId;
      expect(taskId).not.toEqual(owner.id);
      return { ...fixture, ...run, controls, key: { sessionId, taskId } };
    }

    const nested = (event: Record<string, unknown>) => ({ type: "subagent_event", payload: { id: owner.id, event } });
    const text = { type: "message_update", message: { role: "assistant" },
      assistantMessageEvent: { type: "text_delta", delta: "visible", partial: "private" } };
    const progress = { type: "subagent_progress", payload: {
      ...owner, progress: { id: owner.id, agent: owner.agent, index: 0, tokens: 20, toolCount: 3,
        durationMs: 6, contextTokens: 11, contextWindow: 1024, requests: 10, resolvedModel: "fixture",
        task: "private", recentOutput: ["private"] },
    } };
    const recordEvents = () => {
      const events: LodySubagentEvent[] = [];
      return { events, send: (event: LodySubagentEvent) => { events.push(event); } };
    };

    it("keeps a child text phase on its negotiated run without leaking the provider signature", async () => {
      const { events, send } = recordEvents();
      const { p, finish, key } = await started(send);
      const tagged = phaseMessage([phasedText("final_answer")]);
      p.emitBatch([nested(phaseFrame(tagged, 0, "visible")), lifecycle("completed")]);
      await finish();
      const outputs = events.filter((e) => e.type === "output");
      expect(outputs.every(isLodySubagentEvent)).toBe(true);
      expect(outputs).toMatchObject([{ runId: key.taskId, update: { sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "visible" }, _meta: { lody: { messagePhase: "final_answer" } } } }]);
      expect(JSON.stringify(outputs)).not.toContain("private-id");
      expect(p.updates.some(({ update }) => update.sessionUpdate === "agent_message_chunk")).toBe(false);
    });

    it("keeps negotiated snapshots, progress and child-only output on one opaque control run", async () => {
      const { events, send } = recordEvents();
      const { p, key, finish, controls } = await started(send);
      expect(p.received.find((x) => x.type === "set_subagent_subscription")).toMatchObject({ level: "events" });
      const childTool = { toolName: "read", toolCallId: "nested" };
      p.emitBatch([
        lifecycle("started"), { ...progress, payload: { ...progress.payload, parentToolCallId: "unknown" } },
        { ...progress, payload: { ...progress.payload, index: 1 } },
        { ...progress, payload: { ...progress.payload, progress: { ...progress.payload.progress, tokens: -1 } } },
        progress, { ...nested(text), sessionId: "wrong" },
        nested({ ...text, message: { role: "user" } }),
        nested({ ...text, assistantMessageEvent: { type: "thinking_delta", delta: "private" } }),
        nested(text), nested({ ...childTool, type: "tool_execution_start", args: "private" }),
        nested({ ...childTool, type: "tool_execution_end", isError: true, result: "private" }),
        lifecycle("completed"), nested(text), progress, lifecycle("aborted"),
      ]);
      await finish();
      expect(events.every(isLodySubagentEvent)).toBe(true);
      expect(events.every((v) => v.sessionId === key.sessionId && v.runId === key.taskId)).toBe(true);
      expect(events).toMatchObject([
        { type: "snapshot", snapshot: { state: "running", parentToolCallId: "root", support: {
          stream: ["text", "tool"], cancel: true, progress: true, outputRead: "live_tail",
        } } },
        { type: "snapshot", snapshot: { modelId: "fixture" } },
        { type: "progress", progress: { durationMs: 6, totalTokens: 20, toolCallCount: 3,
          contextTokens: 11, contextWindowTokens: 1024 } },
        { type: "output", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "visible" } } },
        { type: "output", update: { sessionUpdate: "tool_call", toolCallId: "nested", status: "in_progress" } },
        { type: "output", update: { sessionUpdate: "tool_call_update", toolCallId: "nested", status: "failed" } },
        { type: "snapshot", snapshot: { state: "completed", support: { cancel: false, outputRead: "final_tail" } } },
      ]);
      expect(JSON.stringify(events)).not.toMatch(/private|child\.jsonl|turnCount/);
      expect(p.updates).toEqual([]);
      expect(p.usages).toEqual([]);
      await expect(controls.output(key)).resolves.toMatchObject({ output: "first\n\npublic reply🌲" });
    });

    it.each(["wake", "reuse", "reactivate"])("fences old authorizations and ambiguous frames on %s", async (mode) => {
      const { events, send } = recordEvents();
      const { p, key, finish, sessionId, drive, roster } = await started(send);
      p.emit(lifecycle("completed"));
      await finish();
      if (mode === "reactivate") await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      const extra = { parentToolCallId: mode === "wake" ? owner.parentToolCallId : "follow-up" };
      Object.assign(roster[0], extra);
      const next = await drive([...(mode === "wake" ? [] : [{ ...tool, toolCallId: extra.parentToolCallId }]),
        lifecycle("started", extra)]);
      const controls = p.connection.subagentControls(sessionId);
      const { tasks } = await controls.list({ sessionId });
      expect(tasks).toHaveLength(1);
      const taskId = tasks[0].taskId;
      expect(taskId).not.toBe(key.taskId);
      await expect(controls.cancel(key)).rejects.toThrow();
      await expect(controls.output(key)).rejects.toThrow();
      await expect(controls.output({ sessionId, taskId })).rejects.toThrow("isolate");
      await expect(controls.cancel({ sessionId, taskId })).resolves.toEqual({});
      p.emitBatch([nested(text), lifecycle("aborted", extra)]);
      await next.finish();
      expect(events.slice(2)).toMatchObject([
        { runId: taskId, snapshot: { state: "running", outputIncomplete: true, support: { stream: [], outputRead: "none" } } },
        { runId: taskId, snapshot: { state: "cancelled", reason: { code: "cancelled" } } },
      ]);
    });

    it.each(["conflict", "missed", "change"])("retires unverifiable runs on %s", async (mode) => {
      const { events, send } = recordEvents();
      const { p, controls, key, finish } = await started(send);
      if (mode === "conflict") p.emit(lifecycle("started", { sessionFile: "/tmp/reused.jsonl" }));
      if (mode === "missed") p.emit({ type: "rpc_frame_error", originalType: "subagent_lifecycle" });
      await finish();
      if (mode === "change") await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      await expect(controls.output(key)).rejects.toThrow();
      await expect(controls.cancel(key)).rejects.toThrow();
      expect(events.at(-1)).toMatchObject({ runId: key.taskId, snapshot: { state: "unknown", outputIncomplete: true,
        reason: { code: mode === "change" ? "disconnected" : "lost" },
        support: { stream: [], cancel: false, progress: false, outputRead: "none" } } });
    });

    const gap = { type: "rpc_frame_error", originalType: "subagent_lifecycle" };
    const unowned = lifecycle("started", { parentToolCallId: undefined });
    it.each(["missing", "unowned", "foreign", "new name"])("revokes even terminal and in-flight reads on %s ownership", async (mode) => {
      const { events, send } = recordEvents();
      const { p, controls, key, finish } = await started(send);
      p.emit(lifecycle("completed"));
      await finish();
      const reading = Promise.withResolvers<Record<string, unknown>>();
      p.onCommand("get_subagent_messages", (command) => reading.resolve(command));
      const pending = controls.output(key);
      const command = await reading.promise;
      p.emitBatch([
        mode === "missing" ? gap : mode === "unowned" ? unowned : mode === "foreign" ?
          { ...lifecycle("started"), sessionId: "elsewhere" } : lifecycle("started", { id: "another", parentToolCallId: "alien" }),
        { type: "response", id: command.id, command: command.type, success: true,
          data: { sessionFile: owner.sessionFile, messages: [{ role: "assistant", content: "different run" }] } },
      ]);
      await expect(pending).rejects.toThrow();
      await expect(controls.output(key)).rejects.toThrow("isolate");
      expect(events).toMatchObject([{ snapshot: { state: "running" } }, { snapshot: { state: "completed" } }]);
    });

    it.each(["gap", "unknown", "unowned"])("accounts for prior %s starts before first authorized use", async (mode) => {
      const { events, send } = recordEvents();
      const { p, sessionId, drive } = await setup("progress", send);
      const { finish } = await drive([mode === "gap" ? gap : mode === "unknown" ?
        lifecycle("started", { parentToolCallId: "not-root" }) : unowned,
        lifecycle("completed"), tool, lifecycle("started"), nested(text), lifecycle("completed")]);
      await finish();
      expect(events).toMatchObject([
        { snapshot: { state: "running", outputIncomplete: true, support: { stream: [], outputRead: "none" } } },
        { snapshot: { state: "completed", support: { outputRead: "none" } } },
      ]);
      await expect(p.connection.subagentControls(sessionId).output({ sessionId, taskId: events[0].runId })).rejects.toThrow("isolate");
    });

    it.each(["gap", "unowned"])("does not grant a pending wake after an intervening %s frame", async (mode) => {
      const { events, send } = recordEvents();
      const { p, controls, sessionId, key, finish, roster } = await started(send);
      p.emit(lifecycle("completed"));
      await finish();
      const recheck = Promise.withResolvers<Record<string, unknown>>();
      p.onCommand("get_subagents", (c) => recheck.resolve(c));
      p.emit(lifecycle("started"));
      const command = await recheck.promise;
      p.onCommand("get_subagents", (c) => p.reply(c, { subagents: roster }));
      p.emitBatch([mode === "gap" ? gap : unowned, {
        type: "response", command: command.type, id: command.id, success: true, data: { subagents: roster },
      }]);
      await expect(controls.list({ sessionId, activeOnly: true })).resolves.toEqual({ tasks: [] });
      await expect(controls.cancel(key)).rejects.toThrow();
      expect(events).toMatchObject([{ snapshot: { state: "running" } }, { snapshot: { state: "completed" } }]);
    });

    it.each(["dropped", "tool", "file"])("marks %s output incomplete without revoking confirmed control", async (mode) => {
      const { events, send } = recordEvents();
      const { p, key, finish, controls } = await started(send);
      p.emitBatch([mode === "dropped" ? { type: "rpc_frame_error", originalType: "subagent_event" } :
        mode === "tool" ? nested({ type: "tool_execution_end", toolCallId: "other", toolName: "print", isError: false }) :
          nested({ ...text, sessionFile: "/tmp/other" }), nested(text), lifecycle("failed")]);
      await finish();
      expect(events.slice(1)).toMatchObject([
        { snapshot: { state: "running", outputIncomplete: true, support: { stream: [], cancel: true } } },
        { snapshot: { state: "failed", reason: { code: "error" }, outputIncomplete: true } },
      ]);
      await expect(controls.output(key)).resolves.toMatchObject({ output: "first\n\npublic reply🌲" });
    });

    it("fails the parent on subagent delivery failure without exposing host diagnostics", async () => {
      const { p, drive } = await setup("progress", async () => { throw new Error("private delivery failure"); });
      const { prompt } = await drive([tool, lifecycle("started")]);
      await expect(prompt).rejects.toThrow("connection closed");
      expect(p.failures.map((error) => error.message)).toEqual(["OMP RPC connection closed"]);
    });

    it("tracks real lifecycle independently of the parent yield, filters output and retains terminal tasks", async () => {
      const { p, sessionId, roster, controls, key, finish } = await started();
      p.emitBatch([lifecycle("started"), lifecycle("failed", { index: 1 }),
        { type: "subagent_event", payload: { id: owner.id, event: { type: "message_end", messageId: "child" } } }]);
      await expect(controls.output(key)).resolves.toEqual({ output: "first\n\npublic reply🌲" });
      await expect(controls.output({ ...key, tail: 2 })).resolves.toEqual({ output: "y🌲" });
      roster.length = 0;
      p.emitBatch([lifecycle("completed", { description: "done" }), lifecycle("aborted"), lifecycle("started")]);
      await finish();
      await expect(controls.list({ sessionId, activeOnly: true })).resolves.toEqual({ tasks: [] });
      await expect(controls.list({ sessionId })).resolves.toMatchObject({
        tasks: [{ taskId: key.taskId, description: "done", status: "completed", endedAtEpochSeconds: expect.any(Number) }],
      });
      expect(p.updates.map((e) => e.update)).toMatchObject([
        { sessionUpdate: "tool_call", toolCallId: key.taskId, status: "in_progress",
          _meta: { lody: { task: { kind: "subagent", parentToolCallId: "root", taskId: key.taskId } } } },
        { sessionUpdate: "tool_call_update", toolCallId: key.taskId, status: "completed" },
      ]);
      expect(JSON.stringify(p.updates)).not.toContain(owner.sessionFile);
      expect(p.usages).toEqual([]);
      await expect(controls.cancel(key)).rejects.toThrow();
      await expect(controls.output({ ...key, taskId: owner.id })).rejects.toThrow();
    });

    it.each(["legacy", "off", "no bus"] as const)("does not emulate controls when the subscription is %s", async (mode) => {
      const { p, sessionId } = await setup(mode);
      expect(() => p.connection.subagentControls(sessionId)).toThrow("unavailable");
    });

    it("rejects events outside the current parent and treats unowned live rows as inaccessible", async () => {
      const { p, sessionId, drive } = await setup();
      const { finish } = await drive([
        { ...tool, sessionId: "wrong" }, lifecycle("started"), { ...tool, parentToolCallId: "outer" },
        lifecycle("started"), tool, { ...lifecycle("started"), sessionFile: "/other" },
        lifecycle("started", { parentToolCallId: "unseen" }), lifecycle("started", { sessionFile: sessionId }),
        lifecycle("started", { sessionFile: "../relative" }), tool, lifecycle("started"),
      ]);
      await finish();
      await expect(p.connection.subagentControls(sessionId).list({ sessionId })).resolves.toEqual({ tasks: [] });
      expect(p.updates).toEqual([]);
      expect(() => p.connection.subagentControls("/other")).toThrow("identity");
    });

    it("does not turn cancel acceptance into a terminal or route a second cancellation", async () => {
      const { p, sessionId, controls, key, finish } = await started();
      await expect(controls.cancel({ ...key, reason: "not forwarded" })).resolves.toEqual({});
      await expect(controls.cancel(key)).rejects.toThrow();
      await expect(controls.list({ sessionId })).resolves.toMatchObject({ tasks: [{ status: "running" }] });
      expect(p.received.filter((r) => r.type === "cancel_subagent")).toEqual([
        { type: "cancel_subagent", id: expect.any(String), subagentId: owner.id },
      ]);
      p.emit(lifecycle("aborted"));
      await finish();
      await expect(controls.list({ sessionId })).resolves.toMatchObject({ tasks: [{ status: "killed" }] });
      expect(p.updates.at(-1)?.update).toMatchObject({ status: "failed", _meta: { lody: { task: { error: "Cancelled" } } } });
    });

    it.each(["parent", "file", "empty", "duplicate", "state", "terminal"])("rechecks %s drift before cancelling", async (change) => {
      const { p, controls, roster, key, finish, prompt } = await started();
      if (change === "parent") roster[0].parentToolCallId = "other";
      if (change === "file") roster[0].sessionFile = "/tmp/other.jsonl";
      if (change === "empty") roster.length = 0;
      if (change === "duplicate") roster.push(roster[0]);
      if (change === "state") p.onCommand("get_state", (c) => p.reply(c, { ...p.state, sessionFile: join(tmpdir(), "other.jsonl") }));
      if (change === "terminal") p.onCommand("get_subagents", (c) => p.emitBatch([
        { type: "response", command: c.type, success: true, id: c.id, data: { subagents: roster } },
        lifecycle("completed"),
      ]));
      await expect(controls.cancel(key)).rejects.toThrow();
      expect(p.received.find((r) => r.type === "cancel_subagent")).toBeUndefined();
      if (change === "state") await expect(prompt).rejects.toThrow("connection closed");
      else await finish();
    });

    it("requires a command match before accepting a native kill", async () => {
      const { p, controls, key, finish } = await started();
      p.onCommand("cancel_subagent", (c) => p.emit({ type: "response", id: c.id, success: true, data: { cancelled: true } }));
      await expect(controls.cancel(key)).rejects.toThrow("command failed");
      p.emit(lifecycle("completed"));
      await finish();
    });

    it("rejects a native cancellation refusal and mismatched output without failing the root", async () => {
      const { p, controls, key, finish } = await started();
      p.onCommand("cancel_subagent", (c) => p.reply(c, { cancelled: false }));
      p.onCommand("get_subagent_messages", (c) => p.reply(c, { sessionFile: "/other", messages: [
        { role: "assistant", content: "private text" },
      ] }));
      await expect(controls.cancel(key)).rejects.toThrow("did not cancel");
      await expect(controls.output(key)).rejects.toThrow("did not confirm");
      await finish();
    });

    it("revokes in-flight reads and old controls after a session change even if paths repeat", async () => {
      const { p, sessionId, key, controls, finish } = await started();
      const reading = Promise.withResolvers<Record<string, unknown>>();
      p.onCommand("get_subagent_messages", (c) => reading.resolve(c));
      const pending = controls.output(key);
      const command = await reading.promise;
      await finish();
      await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      p.reply(command, { sessionFile: owner.sessionFile, messages: [{ role: "assistant", content: "old" }] });
      await expect(pending).rejects.toThrow("ownership");
      await expect(controls.cancel(key)).rejects.toThrow("ownership");
      await expect(p.connection.subagentControls(sessionId).output(key)).rejects.toThrow("not bound");
    });

    it.each(["running", "stale", "terminal", "refused"])("requires roster evidence to reopen a %s same-owner wake", async (mode) => {
      const { p, controls, key, sessionId, finish, roster } = await started();
      p.emit(lifecycle("completed"));
      await finish();
      const query = Promise.withResolvers<Record<string, unknown>>();
      p.onCommand("get_subagents", (c) => query.resolve(c));
      p.emitBatch([lifecycle("started", { detached: true }), lifecycle("started")]);
      const command = await query.promise;
      await expect(controls.output(key)).rejects.toThrow("ownership");
      if (mode === "stale") roster.length = 0;
      p.onCommand("get_subagents", (c) => p.reply(c, { subagents: roster }));
      p.emitBatch([{ type: "response", command: command.type, id: command.id, success: mode !== "refused", data: { subagents: roster } },
        ...mode === "terminal" ? [lifecycle("completed")] : []]);
      const { tasks } = await controls.list({ sessionId, activeOnly: true });
      if (mode === "running") {
        expect(tasks).toMatchObject([{ taskId: key.taskId, status: "running" }]);
        await expect(controls.cancel(key)).resolves.toEqual({});
        expect(p.updates.at(-1)?.update).toMatchObject({ sessionUpdate: "tool_call_update", status: "in_progress" });
      } else {
        expect(tasks).toEqual([]);
        await expect(controls.cancel(key)).rejects.toThrow();
        expect(p.updates.at(-1)?.update).toMatchObject({ status: "completed" });
      }
    });

    it("keeps a legacy child id for a confirmed follow-up but never aliases a different transcript", async () => {
      const { p, sessionId, roster, controls, key, finish, drive } = await started();
      p.emit(lifecycle("completed"));
      await finish();
      let last = key.taskId;
      for (const same of [true, false]) {
        const next = { parentToolCallId: same ? "next" : "another", sessionFile: same ? owner.sessionFile : "/tmp/replacement.jsonl" };
        Object.assign(roster[0], next);
        const turn = await drive([{ ...tool, toolCallId: next.parentToolCallId }, lifecycle("started", next)]);
        const { tasks } = await controls.list({ sessionId });
        expect(tasks[0].taskId === last).toBe(same);
        last = tasks[0].taskId;
        p.emit(lifecycle("completed", next));
        await turn.finish();
      }
      await expect(controls.output(key)).rejects.toThrow("not bound");
    });
  });

  describe("native dialog ownership", () => {
    const tool = { type: "tool_execution_start", toolCallId: "tool-1", toolName: "task", args: { unused: "private" } };
    const request = {
      type: "extension_ui_request", method: "select", id: "dialog-1", title: "Run task?",
      toolCallId: tool.toolCallId, approval: true, options: ["Approve", "Approve task for this session", "Deny"],
    };
    const selected = (optionId: string): acp.RequestPermissionResponse => ({ outcome: { outcome: "selected", optionId } });
    async function harness(dialogs: DialogHost = {}, frames = [tool, request] as Record<string, unknown>[],
      optIn: "yes" | "no" | "legacy" | "malformed" = "yes") {
      const p = peer(dialogs);
      if (dialogs.forms?.core) p.onCommand("set_ask_dialog", (command) => {
        if (optIn === "legacy") p.emit({ type: "response", command: command.type, id: command.id, success: false,
          error: "Unknown command: set_ask_dialog" });
        else p.reply(command, { enabled: optIn === "malformed" ? 1 : optIn === "yes" && command.enabled });
      });
      const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      const replies: Record<string, unknown>[] = [];
      const response = Promise.withResolvers<Record<string, unknown>>();
      const admitted = Promise.withResolvers<unknown>();
      p.onCommand("extension_ui_response", (frame) => { replies.push(frame); response.resolve(frame); });
      p.onCommand("prompt", (command) => {
        p.reply(command);
        p.emitBatch(frames);
        admitted.resolve(command.id);
      });
      const prompt = p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "task fixture" }] });
      const id = await admitted.promise;
      const terminal = { type: "prompt_result", id, status: "completed", sessionSettled: true };
      const finish = async () => {
        p.emit(terminal);
        await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
      };
      return { p, sessionId, terminal, prompt, response: response.promise, replies, finish };
    }

    it.each([
      ["once", "Approve", "Approve"], ["once", "Approve Once", "Approve Once"], ["deny", "Approve", "Deny"],
      ["always", "Approve", undefined], ["error", "Approve", undefined], ["cancelled", "Approve", undefined],
    ])("translates %s only for the exact one-shot %s option", async (choice, label, value) => {
      const seen = Promise.withResolvers<acp.RequestPermissionRequest>();
      const { response, sessionId, finish } = await harness({ permission: async (params) => {
        seen.resolve(params);
        if (choice === "error") throw new Error("private host diagnostic");
        return choice === "cancelled" ? { outcome: { outcome: "cancelled" } } : selected(choice!);
      } }, [tool, { ...request, options: ["Deny", "Approve task for this session", label] }]);
      expect(await seen.promise).toEqual({
        sessionId, toolCall: { toolCallId: "tool-1", title: "Run task?", status: "pending", kind: "other" },
        options: [
          { optionId: "once", name: label, kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      });
      expect(await response).toEqual({ type: "extension_ui_response", id: request.id, ...value ? { value } : { cancelled: true } });
      await finish();
    });

    it.each([
      { approval: false }, { toolCallId: "unknown" }, { parentToolCallId: "outer" }, { planFilePath: "/plan" },
      { options: ["Approve", "Approve Once", "Deny"] }, { options: ["Approve", "Deny", "Deny"] },
      { options: ["Approve always", "Deny"] }, { options: ["Approve"] }, { selectionMarker: "radio" }, { timeout: -1 },
    ])("never grants an ambiguous or unsupported selection %#", async (extra) => {
      const { response, finish } = await harness({ permission: async () => selected("once") }, [tool, { ...request, ...extra }]);
      expect(await response).toEqual({ type: "extension_ui_response", id: request.id, cancelled: true });
      await finish();
    });

    it.each(["cancel", "end", "settled", "abort", "disconnect", "duplicate"])("revokes ownership on %s before any late answer", async (event) => {
      const asked = Promise.withResolvers<AbortSignal>();
      const answer = Promise.withResolvers<acp.RequestPermissionResponse>();
      const revoked = Promise.withResolvers<void>();
      const { p, sessionId, prompt, terminal, replies, response, finish } = await harness({ permission: async (_, signal) => {
        signal.addEventListener("abort", () => revoked.resolve(), { once: true });
        asked.resolve(signal);
        return answer.promise;
      } });
      const signal = await asked.promise;
      if (event === "cancel") p.emit({ type: "extension_ui_request", method: "cancel", id: "closing", targetId: request.id });
      if (event === "end") p.emit({ ...tool, type: "tool_execution_end" });
      if (event === "settled") p.emit(terminal);
      if (event === "duplicate") p.emit(request);
      if (event === "abort") await p.connection.cancel({ sessionId });
      if (event === "disconnect") {
        p.close();
        await expect(prompt).rejects.toThrow("stream closed");
      }
      await revoked.promise;
      expect(signal.aborted).toBe(true);
      answer.resolve(selected("once"));
      if (event === "duplicate") expect(await response).toMatchObject({ cancelled: true });
      if (event === "abort") await expect(prompt).resolves.toEqual({ stopReason: "cancelled" });
      else if (event === "settled") await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
      else if (event !== "disconnect") await finish();
      expect(replies).toEqual(event === "duplicate" ? [{ type: "extension_ui_response", id: request.id, cancelled: true }] : []);
    });

    const ask = {
      type: "extension_ui_request", method: "ask", id: "ask-1", questions: [
        { id: "second", header: "Choice", question: "Choose", options: [
          { label: "A", description: "Alpha", preview: "Sample" }, { label: "B" },
        ] },
        { id: "first", question: "Many", options: [{ label: "X" }, { label: "Y" }], multi: true },
        { id: "text", question: "Details", options: [] },
      ],
    };
    const input = { type: "extension_ui_request", method: "input", title: "Name", id: "input" };
    const accept = (content: Record<string, string | string[]>): acp.CreateElicitationResponse => ({ action: "accept", content });

    it("preserves ordered question ids, alternatives, free text and option metadata through a Core form", async () => {
      const sent = Promise.withResolvers<acp.CreateElicitationRequest>();
      const { response, sessionId, finish } = await harness({ forms: { core: true, request: async (params) => {
        sent.resolve(params);
        return accept({ question_1: ["Y", "X"], question_2: "free", custom_0: "alternative" });
      } } }, [ask]);
      expect(await sent.promise).toMatchObject({
        sessionId, mode: "form", _meta: { lody: { elicitation: { version: 1 } } },
        requestedSchema: { required: ["question_2"], properties: {
          question_0: { title: "Choice", oneOf: [
            { const: "A", description: "Alpha", _meta: { lody: { elicitation: { preview: "Sample" } } } }, { const: "B" },
          ] },
          custom_0: { type: "string", _meta: { lody: { elicitation: { version: 1, customAnswerFor: "question_0" } } } },
          question_1: { type: "array", items: { anyOf: [{ const: "X" }, { const: "Y" }] } },
          question_2: { type: "string", description: "Details" },
        } },
      });
      expect(await response).toEqual({ type: "extension_ui_response", id: ask.id, answers: [
        { id: "second", selectedOptions: [], customInput: "alternative" },
        { id: "first", selectedOptions: ["Y", "X"] },
        { id: "text", selectedOptions: [], customInput: "free" },
      ] });
      await finish();
    });

    it.each([
      { question_0: "unknown" }, { question_0: ["A", "B"] }, { question_1: ["Y", "Y"] },
      { question_1: "X" }, { question_1: [] }, { question_2: ["wrong"] }, { question_2: "  " },
      { custom_0: "also selected" }, { reserved: "ignored?" }, { custom_2: "extra" },
    ] as Record<string, string | string[]>[])("never partially answers malformed question results %#", async (extra) => {
      const { response, finish } = await harness({ forms: { core: true, request: async () => accept({
        question_0: "A", question_1: ["X"], question_2: "text", ...extra,
      }) } }, [ask]);
      expect(await response).toEqual({ type: "extension_ui_response", id: ask.id, cancelled: true });
      await finish();
    });

    it.each([
      [{ ...input, method: "select", options: ["red", "blue"] }, "blue", { value: "blue" }],
      [{ ...input, method: "editor", prefill: "seed" }, "changed", { value: "changed" }],
      [{ ...input, method: "confirm", message: "Continue?" }, "No", { confirmed: false }],
      [{ ...input, method: "confirm", message: "Continue?" }, "Yes", { confirmed: true }],
      [input, "plain", { value: "plain" }],
    ] as const)("uses standard form-only negotiation for dialog %#", async (frame, value, expected) => {
      const sent = Promise.withResolvers<acp.CreateElicitationRequest>();
      const { p, response, finish } = await harness({ forms: { core: false, request: async (params) => {
        sent.resolve(params);
        return accept({ answer: value });
      } } }, [frame]);
      const params = await sent.promise;
      expect(params._meta).toBeUndefined();
      expect(params).toMatchObject({ requestedSchema: { required: ["answer"], properties: { answer: { type: "string" } } } });
      expect(await response).toEqual({ type: "extension_ui_response", id: frame.id, ...expected });
      expect(p.received.some((f) => f.type === "set_ask_dialog")).toBe(false);
      await finish();
    });

    it("marks secret input only for a negotiated Core client and respects decline", async () => {
      const sent = Promise.withResolvers<acp.CreateElicitationRequest>();
      const { response, finish } = await harness({ forms: { core: true, request: async (params) => {
        sent.resolve(params);
        return { action: "decline" };
      } } }, [{ ...input, secret: true }]);
      expect(await sent.promise).toMatchObject({ requestedSchema: { properties: {
        answer: { _meta: { lody: { elicitation: { version: 1, secret: true } } } },
      } } });
      expect(await response).toEqual({ type: "extension_ui_response", id: input.id, cancelled: true });
      await finish();
    });

    it.each([
      { ...input, secret: true }, { ...input, method: "form", html: "<form></form>" },
      { ...input, method: "select", options: ["A"], selectionMarker: "checkbox" },
      { ...input, method: "select", options: ["A", "A"] }, { ...input, approval: true }, ask,
      { ...input, method: "select", toolCallId: "tool", options: ["Approve", "Deny"] },
    ])("keeps unsupported or unnegotiated input out of ordinary forms %#", async (frame) => {
      const sent: unknown[] = [];
      const { response, finish } = await harness({ forms: { core: false, request: async (params) => {
        sent.push(params);
        return accept({ answer: "A" });
      } } }, [frame]);
      expect(await response).toEqual({ type: "extension_ui_response", id: frame.id, cancelled: true });
      expect(sent).toEqual([]);
      await finish();
    });

    it.each(["no", "legacy", "malformed"] as const)("requires native opt-in for structured ask on %s", async (mode) => {
      const { response, finish } = await harness({ forms: { core: true, request: async () => accept({
        question_0: "B", question_1: ["X"], question_2: "text",
      }) } }, [ask], mode);
      expect(await response).toEqual({ type: "extension_ui_response", id: ask.id, cancelled: true });
      await finish();
    });

    it("dismisses an unsignalled extension after abort and respects its actual local terminal", async () => {
      const asked = Promise.withResolvers<AbortSignal>();
      const answer = Promise.withResolvers<acp.CreateElicitationResponse>();
      const { p, sessionId, prompt, terminal, replies } = await harness({ forms: { core: true, request: async (_, signal) => {
        asked.resolve(signal);
        return answer.promise;
      } } }, [input]);
      const signal = await asked.promise;
      p.onCommand("abort", (command) => p.reply(command));
      p.onCommand("extension_ui_response", (reply) => { replies.push(reply); p.emit({ ...terminal, agentInvoked: false }); });
      await p.connection.cancel({ sessionId });
      expect(signal.aborted).toBe(true);
      answer.resolve(accept({ answer: "stale" }));
      await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
      expect(replies).toEqual([{ type: "extension_ui_response", id: input.id, cancelled: true }]);
      expect(p.received.filter((c) => c.type === "abort" || c.type === "extension_ui_response").map((c) => c.type))
        .toEqual(["abort", "extension_ui_response"]);
    });

    it("withdraws a timed out request without selecting any recommended answer", async () => {
      const { vi } = await import("vitest");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const asked = Promise.withResolvers<AbortSignal>();
        const answer = Promise.withResolvers<acp.RequestPermissionResponse>();
        const { response, replies, finish } = await harness({ permission: async (_, signal) => {
          asked.resolve(signal);
          return answer.promise;
        } }, [tool, { ...request, timeout: 35 }]);
        const signal = await asked.promise;
        await vi.advanceTimersByTimeAsync(35);
        expect(signal.aborted).toBe(true);
        expect(await response).toEqual({ type: "extension_ui_response", id: request.id, cancelled: true });
        answer.resolve(selected("once"));
        await finish();
        expect(replies).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("rejects a repeated id even on a different tool in the next prompt", async () => {
      const { p, sessionId, finish, response } = await harness({ permission: async () => selected("once") });
      expect(await response).toMatchObject({ value: "Approve" });
      await finish();
      p.onCommand("prompt", (command) => {
        p.reply(command);
        p.emitBatch([{ ...tool, toolCallId: "second" }, { ...request, toolCallId: "second" }]);
        p.onCommand("extension_ui_response", (frame) => {
          p.emit({ type: "prompt_result", id: command.id, sessionSettled: true, status: frame.cancelled ? "completed" : "error" });
        });
      });
      await expect(p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "again" }] }))
        .resolves.toEqual({ stopReason: "end_turn" });
      expect(p.received.at(-1)).toEqual({ type: "extension_ui_response", id: request.id, cancelled: true });
    });

    it.each([
      [{ ...tool, sessionId: "another" }],
      [{ ...tool, sessionFile: "/other" }],
      [{ ...tool, parentToolCallId: "outer" }],
      [{ type: "subagent_event", payload: { event: tool } }],
      [tool, tool], [tool, { ...tool, type: "tool_execution_end" }],
    ] as Record<string, unknown>[][])("requires a single current root tool start %#", async (...frames) => {
      const { response, finish } = await harness({ permission: async () => selected("once") }, [...frames, request]);
      expect(await response).toMatchObject({ cancelled: true });
      await finish();
    });

    it("fails the active prompt when the response cannot be sent", async () => {
      const answer = Promise.withResolvers<acp.RequestPermissionResponse>();
      const { p, prompt } = await harness({ permission: () => answer.promise });
      p.onCommand("extension_ui_response", () => { throw new Error("synthetic write failure"); });
      answer.resolve(selected("once"));
      await expect(prompt).rejects.toThrow("OMP RPC connection closed");
      expect(p.failures[0].message).not.toContain("synthetic");
    });

    it("keeps prompts with pending native work and separate dialogs distinct", async () => {
      const first = Promise.withResolvers<acp.RequestPermissionResponse>();
      const second = Promise.withResolvers<acp.RequestPermissionResponse>();
      const ready = Promise.withResolvers<void>();
      const { p, terminal, response, replies, prompt } = await harness({ permission: async ({ toolCall }) => {
        if (toolCall.toolCallId === tool.toolCallId) return first.promise;
        ready.resolve();
        return second.promise;
      } });
      p.emitBatch([{ ...terminal, sessionSettled: false },
        { ...tool, toolCallId: "tool-2" }, { ...request, id: "dialog-2", toolCallId: "tool-2" }]);
      await ready.promise;
      second.resolve(selected("deny"));
      expect(await response).toMatchObject({ value: "Deny", id: "dialog-2" });
      const next = Promise.withResolvers<void>();
      p.onCommand("extension_ui_response", (frame) => { replies.push(frame); next.resolve(); });
      first.resolve(selected("once"));
      await next.promise;
      expect(replies[1]).toMatchObject({ value: "Approve", id: "dialog-1" });
      p.emit({ type: "session_settled" });
      await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
    });
  });

  describe("Core goals", () => {
    const goal = {
      id: "native-goal", objective: "fixture", status: "active", tokensUsed: 12, tokenBudget: 80,
      timeUsedSeconds: 2.9, createdAt: 12345, updatedAt: 23456, privateField: "private",
    };
    const start = { type: "agent_start" };
    const end = { type: "agent_end", yielded: true, messages: [{ role: "assistant", stopReason: "stop" }] };
    const settled = { type: "session_settled" };
    const set = { version: 1, action: "set", objective: "fixture" };
    const resume = { version: 1, action: "resume" };

    async function setup(initial: typeof goal | null = null) {
      const p = peer();
      const state = { current: initial, settled: true };
      const snapshot = () => ({ ...p.state, isSettled: state.settled, goal: state.current && { goal: state.current } });
      p.onCommand("get_state", (command) => p.reply(command, snapshot()));
      p.onCommand("goal", (command) => {
        switch (command.op) {
          case "create": case "resume": state.current = goal; break;
          case "pause": state.current = { ...goal, status: "paused" }; break;
          case "drop": state.current = null; break;
        }
        p.emit({ type: "goal_updated", goal: state.current });
        p.reply(command, { goal: state.current });
      });
      const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      const drive = (goalControl: unknown) => p.connection.prompt({
        sessionId, prompt: [{ type: "text", text: "fallback" }], _meta: { lody: { goalControl } },
      });
      const control = (action: "pause" | "clear") => p.connection.controlGoal({ sessionId, action });
      return { p, sessionId, drive, state, control, snapshot };
    }

    it("uses the client's fallback only when idle, then verifies pause, resume and clear", async () => {
      const { p, drive, control } = await setup();
      await expect(drive(set)).resolves.toEqual({ stopReason: "end_turn" });
      const paused = await control("pause");
      expect(paused.goal).toEqual({
        objective: "fixture", status: "paused", tokensUsed: 12, tokenBudget: 80,
        timeUsedSeconds: 2, createdAtEpochSeconds: 12, updatedAtEpochSeconds: 23,
      });
      await expect(drive(resume)).resolves.toEqual({ stopReason: "end_turn" });
      await expect(control("clear")).resolves.toEqual({ goal: null });
      expect(p.received.filter((r) => r.type === "prompt").map((r) => r.message)).toEqual(["fallback", "fallback"]);
      expect(p.updates.filter((u) => u.update.sessionUpdate === "session_info_update")).toHaveLength(4);
      expect(p.updates.at(-1)?.update).toMatchObject({ _meta: { lody: { goal: null } } });
      expect(JSON.stringify(p.updates)).not.toContain("private");
    });

    it("keeps an automatic goal turn owned through yield, supports a live pause and waits for settlement", async () => {
      const { p, state, drive, control } = await setup();
      const activated = Promise.withResolvers<void>();
      p.onCommand("goal", (command) => {
        if (command.op === "create") { state.current = goal; state.settled = false; p.emit(start); }
        if (command.op === "pause") state.current = { ...goal, status: "paused" };
        p.reply(command, { goal: state.current });
      });
      p.host.update = async (u) => { p.updates.push(u); activated.resolve(); };
      const pending = drive(set);
      await activated.promise;
      await expect(control("pause")).resolves.toMatchObject({ goal: { status: "paused" } });
      p.emitBatch([end, { ...settled, sessionId: "unrelated" }]);
      await expect(p.connection.newSession({ cwd: "/work", mcpServers: [] })).rejects.toThrow("still active");
      p.emit(settled);
      await expect(pending).resolves.toEqual({ stopReason: "end_turn" });
      expect(p.received.some((r) => r.type === "prompt")).toBe(false);
    });

    it("holds a native turn starting in the same batch as an earlier idle read-back", async () => {
      const { p, state, snapshot, drive, control } = await setup();
      const activated = Promise.withResolvers<void>();
      p.onCommand("goal", (command) => {
        if (command.op === "create") state.current = goal;
        if (command.op === "pause") state.current = { ...goal, status: "paused" };
        p.reply(command, { goal: state.current });
      });
      p.host.update = async ({ update }) => {
        if (update.sessionUpdate === "session_info_update") activated.resolve();
      };
      p.onCommand("get_state", (command) => {
        if (!state.current || !state.settled) return p.reply(command, snapshot());
        const idle = snapshot();
        state.settled = false;
        p.emitBatch([{ type: "response", command: command.type, id: command.id, success: true, data: idle }, start,
          { type: "message_update", messageId: "goal-one", message: { role: "assistant" },
            assistantMessageEvent: { type: "text_delta", delta: "running" } }]);
      });
      const pending = drive(set);
      await activated.promise;
      await control("pause");
      await expect(drive(resume)).rejects.toThrow("still active");
      p.emitBatch([end, settled]);
      await expect(pending).resolves.toEqual({ stopReason: "end_turn" });
      expect(p.received.some((r) => r.type === "prompt")).toBe(false);
    });

    it.each(["early", "dropped", "error", "mismatch"])("does not resubmit after %s native activation", async (mode) => {
      const { p, drive, state } = await setup();
      p.onCommand("goal", (command) => {
        state.current = mode === "mismatch" ? { ...goal, id: "other" } : goal;
        if (mode !== "dropped") p.emitBatch([start, mode === "error" ?
          { ...end, messages: [{ role: "assistant", stopReason: "error" }] } : end]);
        p.emit(settled);
        p.reply(command, { goal });
      });
      if (mode === "early") await expect(drive(set)).resolves.toEqual({ stopReason: "end_turn" });
      else await expect(drive(set)).rejects.toThrow();
      expect(p.received.some((r) => r.type === "prompt")).toBe(false);
    });

    it("restores budget-limited state, ignores stale or invalid events, and validates a clear read-back", async () => {
      const limited = { ...goal, status: "budget-limited" };
      const { p, control } = await setup(limited);
      expect(p.updates[0].update).toMatchObject({ _meta: { lody: { goal: { status: "limited" } } } });
      p.emitBatch([{ type: "goal_updated", goal: limited }, { type: "goal_updated", goal: {} },
        { type: "goal_updated", goal: null, sessionFile: "/other" }, { type: "goal_updated", goal: null, sessionId: "other" }]);
      p.onCommand("goal", (command) => p.reply(command, { goal: command.op === "drop" ? null : limited }));
      await expect(control("clear")).rejects.toThrow("confirm");
      expect(p.updates).toHaveLength(1);
    });

    it("does not run a fallback for an active goal, unsafe command or invalid metadata", async () => {
      const { p, drive, sessionId } = await setup(goal);
      for (const invalid of [null, { ...set, objective: " " }, { ...resume, version: 2 }, { ...resume, action: "unknown" }, resume]) {
        await expect(drive(invalid)).rejects.toThrow();
      }
      await expect(p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "/rename x" }],
        _meta: { lody: { goalControl: set } } })).rejects.toThrow();
      await expect(p.connection.controlGoal({ sessionId: "/another", action: "clear" })).rejects.toThrow("identity");
      expect(p.received.some((r) => ["prompt", "goal", "set_session_name"].includes(String(r.type)))).toBe(false);
    });

    it.each(["before", "after"])("retires live work when a control loses its session %s mutation", async (timing) => {
      const { p, state, drive, control, snapshot } = await setup();
      const activated = Promise.withResolvers<void>();
      p.host.update = async () => { activated.resolve(); };
      p.onCommand("goal", (command) => {
        if (command.op === "create") { state.current = goal; state.settled = false; p.emit(start); }
        if (command.op === "pause") state.current = { ...goal, status: "paused" };
        p.reply(command, { goal: state.current });
      });
      const pending = drive(set);
      const rejected = expect(pending).rejects.toThrow("connection closed");
      await activated.promise;
      p.onCommand("get_state", (command) => {
        const drift = timing === "before" || state.current?.status === "paused";
        p.reply(command, drift ? { ...snapshot(), sessionId: "other" } : snapshot());
      });
      await expect(control("pause")).rejects.toThrow("different session");
      await rejected;
      expect(p.failures).toHaveLength(1);
    });

    it("delivers a newer drop while the pause notification is draining", async () => {
      const { p, control } = await setup(goal);
      const paused = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const clear = Promise.withResolvers<void>();
      p.host.update = async (notification) => {
        if (notification.update.sessionUpdate !== "session_info_update") return;
        const lody = notification.update._meta?.lody as { goal: unknown };
        if (lody.goal === null) clear.resolve();
        else { paused.resolve(); await release.promise; }
      };
      const pending = control("pause");
      await paused.promise;
      p.emit({ type: "goal_updated", goal: { ...goal, status: "dropped" } });
      release.resolve();
      await pending;
      await clear.promise;
    });

    it("does not submit a fallback after cancellation from the activation snapshot", async () => {
      const { p, state, drive, sessionId } = await setup();
      let cancel: Promise<void> | undefined;
      p.onCommand("goal", (command) => {
        state.current = goal;
        p.reply(command, { goal });
      });
      p.host.update = async () => { cancel = p.connection.cancel({ sessionId }); };
      p.onCommand("abort", (command) => p.reply(command));
      await expect(drive(set)).resolves.toEqual({ stopReason: "cancelled" });
      await cancel;
      expect(p.received.some((r) => r.type === "prompt")).toBe(false);
    });

    it.each(["paused", "dropped", "replaced", "accounting"])("checks a %s goal event in the same batch as the final read", async (change) => {
      const { p, state, snapshot, drive } = await setup();
      p.onCommand("get_state", (command) => {
        const response = { type: "response", command: command.type, id: command.id, success: true, data: snapshot() };
        if (!state.current) return p.emit(response);
        const next = change === "replaced" ? { ...goal, id: "other" } :
          change === "accounting" ? { ...goal, tokensUsed: 42 } : { ...goal, status: change };
        p.emitBatch([response, { type: "goal_updated", goal: next }]);
      });
      if (change === "accounting") {
        await expect(drive(set)).resolves.toEqual({ stopReason: "end_turn" });
        expect(p.updates).toContainEqual(expect.objectContaining({
          update: expect.objectContaining({ _meta: { lody: { goal: expect.objectContaining({ tokensUsed: 42 }) } } }),
        }));
      } else {
        await expect(drive(set)).rejects.toThrow();
        expect(p.received.some((r) => r.type === "prompt")).toBe(false);
      }
    });

    it("handles a restored pause and a clear inside prompts without executing their fallback", async () => {
      const { p, sessionId, drive } = await setup({ ...goal, status: "paused" });
      await expect(p.connection.prompt({ sessionId, prompt: [],
        _meta: { lody: { goalControl: { version: 1, action: "pause" } } } })).resolves.toEqual({ stopReason: "end_turn" });
      await expect(drive({ version: 1, action: "clear" })).resolves.toEqual({ stopReason: "end_turn" });
      expect(p.updates.at(-1)?.update).toMatchObject({ _meta: { lody: { goal: null } } });
      expect(p.received.some((r) => r.type === "prompt" || r.op === "pause")).toBe(false);
    });

    it.each(["before", "after"])("cancels a cold pause %s its native write", async (timing) => {
      const { p, sessionId, drive, state, snapshot } = await setup(goal);
      const read = Promise.withResolvers<Record<string, unknown>>();
      const write = Promise.withResolvers<Record<string, unknown>>();
      if (timing === "before") p.onCommand("get_state", (command) => read.resolve(command));
      p.onCommand("goal", (command) => {
        if (command.op === "pause") write.resolve(command);
        else p.reply(command, { goal: state.current });
      });
      const pending = drive({ version: 1, action: "pause" });
      const command = await (timing === "before" ? read : write).promise;
      const cancel = p.connection.cancel({ sessionId });
      if (timing === "before") p.reply(command, snapshot());
      else {
        state.current = { ...goal, status: "paused" };
        p.reply(command, { goal: state.current });
      }
      await expect(pending).resolves.toEqual({ stopReason: timing === "before" ? "cancelled" : "end_turn" });
      await cancel;
      expect(p.received.some((r) => r.op === "pause")).toBe(timing === "after");
      expect(p.received.some((r) => r.type === "prompt" || r.type === "abort")).toBe(false);
    });

    it("cancels during preflight without starting the goal or submitting the fallback", async () => {
      const { p, drive, sessionId, snapshot } = await setup();
      const read = Promise.withResolvers<Record<string, unknown>>();
      const aborted = Promise.withResolvers<void>();
      p.onCommand("get_state", (command) => read.resolve(command));
      p.onCommand("abort", (command) => { p.reply(command); aborted.resolve(); });
      const pending = drive(set);
      const stateRequest = await read.promise;
      const cancel = p.connection.cancel({ sessionId });
      await aborted.promise;
      p.reply(stateRequest, snapshot());
      await expect(pending).resolves.toEqual({ stopReason: "cancelled" });
      await cancel;
      expect(p.received.some((r) => r.type === "goal" || r.type === "prompt")).toBe(false);
    });
  });

  describe("Core activities", () => {
    const automatic = { type: "auto_compaction_start", action: "shake", reason: "threshold" };
    const manual = { type: "manual_compaction_start" };
    const retry = { type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 415.125, errorMessage: "private" };
    const terminal = (id: unknown) => ({ type: "prompt_result", id, status: "completed", sessionSettled: true });

    async function setup(frames: (id: unknown) => Record<string, unknown>[]) {
      const p = peer();
      const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      p.onCommand("prompt", (command) => {
        p.reply(command);
        p.emitBatch(frames(command.id));
      });
      return { p, run: () => p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "work" }] }) };
    }

    describe("late retry result", () => {
      const begin = { type: "agent_start" };
      const finish = { type: "auto_retry_end", success: true, attempt: 1 };
      const settled = { type: "session_settled" };
      const resume = [begin, retry, { type: "agent_end", yielded: false, messages: [] },
        begin, { type: "agent_end", yielded: true, messages: [{ role: "assistant", stopReason: "stop" }] }];

      afterEach(() => { vi.useRealTimers(); });

      async function open() {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const states: string[] = [];
        const p = peer({ activity: (level) => { states.push(level.state); } });
        p.emit({ type: "ready" });
        p.onCommand("set_subagent_subscription", (c) => p.reply(c, { level: c.level }));
        const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
        const run = (tail: Record<string, unknown>[] = [], before: Record<string, unknown>[] = resume,
          status = "completed") => {
          p.onCommand("prompt", (command) => {
            p.reply(command, { agentInvoked: true });
            p.emitBatch([...before, { ...terminal(command.id), status }, settled, ...tail]);
          });
          return p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "retry" }] });
        };
        return { p, states, sessionId, run };
      }

      it.each([true, false])("pairs a same-batch end with only the last attempt and keeps the prompt outcome (%s)", async (success) => {
        const { p, run } = await open();
        await expect(run([finish, { ...finish, attempt: 2, success, finalError: "private" }, finish],
          [...resume, { ...retry, attempt: 2 }])).resolves.toEqual({ stopReason: "end_turn" });
        expect(p.updates).toMatchObject([
          { update: { sessionUpdate: "tool_call", status: "in_progress" } },
          { update: { sessionUpdate: "tool_call_update", status: success ? "completed" : "failed" } },
        ]);
        if (!success) expect(p.updates[1].update).toMatchObject({ _meta: { lody: { activity: { failureReason: "retry_failed" } } } });
        expect(JSON.stringify(p.updates)).not.toContain("private");
        expect(vi.getTimerCount()).toBe(0);
      });

      it("waits through a separate read, cancel and notification delivery without admitting more work", async () => {
        const { p, run, sessionId, states } = await open();
        const release = Promise.withResolvers<void>();
        const result = Promise.withResolvers<acp.SessionNotification>();
        p.host.update = async (notification) => {
          p.updates.push(notification);
          if (notification.update.sessionUpdate === "tool_call_update") {
            result.resolve(notification);
            await release.promise;
          }
        };
        const pending = run([{ ...finish, sessionId: "other" }, { ...finish, sessionFile: "/elsewhere" },
          { ...finish, attempt: 2 }, { ...finish, success: 1 }, { ...finish, parentToolCallId: "child" },
          { ...begin, subagentId: "child" }, { ...retry, parentTaskId: "child" }, { ...finish, subagentId: "child" },
          { ...finish, promptId: "other" }, { ...finish, sessionId: null }, manual, automatic,
          { type: "manual_compaction_end", aborted: true },
          { type: "auto_compaction_end", action: "shake", aborted: false, willRetry: false }]);
        await vi.advanceTimersByTimeAsync(0);
        expect(p.updates).toHaveLength(1);
        // Session activity also sees independent compactions. They never join the settled prompt.
        expect(states).toEqual(["running", "idle", "running", "idle"]);
        const cancel = p.connection.cancel({ sessionId });
        await expect(run()).rejects.toThrow("still active");
        p.emit({ ...finish, sessionId: p.state.sessionId });
        expect((await result.promise).update).toMatchObject({ status: "completed" });
        await expect(run()).rejects.toThrow("still active");
        release.resolve();
        await expect(pending).resolves.toEqual({ stopReason: "end_turn" });
        await cancel;
        expect(p.received.filter((c) => c.type === "abort" || c.type === "prompt").map((c) => c.type)).toEqual(["prompt"]);
        expect(vi.getTimerCount()).toBe(0);
      });

      it("bounds an orphan once and fences unidentified late retry frames from the next prompt and session activity", async () => {
        const { p, run, states } = await open();
        const pending = run();
        await vi.advanceTimersByTimeAsync(1_500);
        p.emitBatch([settled, settled]);
        await vi.advanceTimersByTimeAsync(499);
        expect(p.updates).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        await expect(pending).resolves.toEqual({ stopReason: "end_turn" });
        expect(p.updates[1].update).toMatchObject({ _meta: { lody: { activity: { failureReason: "interrupted" } } } });
        await run([], [retry, finish, begin, { type: "agent_end", yielded: true, messages: [] }, retry, finish]);
        expect(p.updates).toHaveLength(2);
        expect(states).toEqual(["running", "idle", "running", "idle"]);
        expect(vi.getTimerCount()).toBe(0);
      });

      const message = { role: "assistant", provider: "fixture", model: "model",
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } };
      const otherOutput = [{ type: "message_update", messageId: "new", message,
        assistantMessageEvent: { type: "text_delta", delta: "new output" } },
        { type: "message_end", messageId: "new", message }];

      it.each([begin, retry])("stops waiting when another run starts with $type and excludes its output", async (start) => {
        const { p, run } = await open();
        await run([start, finish, ...otherOutput]);
        expect(p.updates).toHaveLength(2);
        expect(p.updates[1].update).toMatchObject({ _meta: { lody: { activity: { failureReason: "interrupted" } } } });
        expect(p.usages).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);
      });

      it("still fences the next run's text and usage once ambiguous retry events are suppressed", async () => {
        const { p, run } = await open();
        await run([begin, settled]);
        await run([retry, ...otherOutput], [begin, { type: "agent_end", yielded: true, messages: [] }]);
        expect(p.updates).toHaveLength(2);
        expect(p.usages).toEqual([]);
      });

      it("lets an unsettled result wait for settlement first, then a matching retry end", async () => {
        const { p, sessionId } = await open();
        p.onCommand("prompt", (command) => {
          p.reply(command);
          p.emitBatch([...resume, { ...terminal(command.id), sessionSettled: false }]);
        });
        const pending = p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "work" }] });
        await vi.advanceTimersByTimeAsync(3_000);
        expect(p.updates).toHaveLength(1);
        p.emit(settled);
        await vi.advanceTimersByTimeAsync(1_999);
        expect(p.updates).toHaveLength(1);
        p.emit(finish);
        await expect(pending).resolves.toEqual({ stopReason: "end_turn" });
        expect(p.updates[1].update).toMatchObject({ status: "completed" });
        expect(vi.getTimerCount()).toBe(0);
      });

      it.each([{ status: "completed", sessionSettled: false }, { status: "error", sessionSettled: true }])(
        "never reopens or overrides a successful native result with $status/$sessionSettled while waiting", async (extra) => {
          const { p, sessionId } = await open();
          p.onCommand("prompt", (c) => {
            p.reply(c);
            p.emitBatch([...resume, terminal(c.id), settled, { ...terminal(c.id), ...extra }, finish]);
          });
          const pending = p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "work" }] });
          const outcome = pending.then((value) => value.stopReason, () => "rejected");
          await vi.advanceTimersByTimeAsync(0);
          expect(await Promise.race([outcome, Promise.resolve("pending")])).toBe("end_turn");
          expect(p.updates[1].update).toMatchObject({ status: "completed" });
          expect(vi.getTimerCount()).toBe(0);
        },
      );

      it("does not close either consumer on an old attempt before settlement", async () => {
        const { p, run, states } = await open();
        await run([], [begin, retry, { ...retry, attempt: 2 }, { ...finish, success: false },
          { type: "agent_end", yielded: true, messages: [] }, begin, { ...finish, attempt: 2 }]);
        expect(states).toEqual(["running", "idle"]);
        expect(p.updates[1].update).toMatchObject({ status: "completed" });
      });

      it.each(["session_settled", "prompt_result", "agent_end"])("ignores child or unbound %s before actual root settlement", async (type) => {
        const { p, run, sessionId, states } = await open();
        const invalid = [{ parentTaskId: "child" }, { parentToolCallId: "child" }, { subagentId: "child" },
          { sessionId: null }, { sessionId: 42 }, { sessionId: "" }, { sessionId: "wrong" }, { sessionFile: "/other" },
          { promptId: "other" }];
        p.onCommand("prompt", (c) => {
          p.reply(c);
          const fake = type === "session_settled" ? settled : type === "prompt_result" ? terminal(c.id) :
            { type, yielded: true, messages: [{ role: "assistant", stopReason: "error" }] };
          p.emitBatch([...resume, { ...terminal(c.id), sessionSettled: false },
            ...invalid.map((tags) => ({ ...fake, ...tags }))]);
        });
        const pending = p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "work" }] });
        await vi.advanceTimersByTimeAsync(2_001);
        expect(states).toEqual(["running"]);
        expect(p.updates).toHaveLength(1);
        await expect(run()).rejects.toThrow("still active");
        p.emitBatch([{ ...settled, sessionId: p.state.sessionId, sessionFile: sessionId }, finish]);
        await expect(pending).resolves.toEqual({ stopReason: "end_turn" });
        expect(p.updates[1].update).toMatchObject({ status: "completed" });
        expect(states).toEqual(["running", "idle"]);
      });

      it("does not adopt a retry from an autonomous run started before prompt admission", async () => {
        const { p, sessionId } = await open();
        p.onCommand("prompt", (command) => {
          p.emit(begin);
          p.reply(command);
          p.emitBatch([retry, terminal(command.id), settled, finish]);
        });
        const pending = p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "work" }] });
        await expect(pending).resolves.toEqual({ stopReason: "end_turn" });
        expect(p.updates).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);
      });

      it.each(["EOF", "write", "close"])("releases the timer and fails the prompt on %s", async (cause) => {
        const { p, run } = await open();
        const delivery = Promise.withResolvers<void>();
        if (cause === "write") p.host.update = () => delivery.promise;
        const pending = run();
        await vi.advanceTimersByTimeAsync(0);
        expect(vi.getTimerCount()).toBe(1);
        if (cause === "EOF") p.close();
        else if (cause === "close") p.connection.close();
        else delivery.reject(new Error("private failure"));
        await expect(pending).rejects.toThrow("closed");
        expect(vi.getTimerCount()).toBe(0);
        expect(p.failures).toHaveLength(1);
      });

      it.each(["aborted", "error", "autonomous", "switch"])(
        "does not let an orphan after %s close a later prompt's retry or change the session state", async (cause) => {
          const { p, run, states } = await open();
          if (cause === "aborted" || cause === "error") {
            const pending = run([], resume, cause);
            if (cause === "aborted") await expect(pending).resolves.toEqual({ stopReason: "cancelled" });
            else await expect(pending).rejects.toThrow("OMP prompt failed");
            expect(p.updates[1].update).toMatchObject({ status: "failed" });
          } else {
            p.emitBatch([begin, retry, { type: "agent_end", yielded: true, messages: [] }]);
            if (cause === "autonomous") p.emit(settled);
            await vi.advanceTimersByTimeAsync(0);
            if (cause === "switch") await p.connection.newSession({ cwd: "/work", mcpServers: [] });
          }
          const baseline = p.updates.length;
          const levels = states.length;
          const stale = { ...finish, success: false, finalError: "Retry cancelled" };
          await expect(run([], [begin, retry, { type: "agent_end", yielded: true, messages: [] },
            stale, finish, retry, finish])).resolves.toEqual({ stopReason: "end_turn" });
          expect(p.updates.slice(baseline)).toEqual([]);
          expect(states.slice(levels)).toEqual(["running", "idle"]);
          expect(vi.getTimerCount()).toBe(0);
        },
      );
    });

    it("pairs overlapping compaction with one retry sequence across attempt resets, in delivery order", async () => {
      const { p, run } = await setup((id) => [
        { ...automatic, sessionId: "another" }, { ...manual, sessionFile: "/other" },
        { ...automatic, parentTaskId: "child" }, { ...manual, subagentId: null },
        { type: "subagent_event", event: retry }, { ...retry, attempt: -1 },
        { type: "manual_compaction_end", aborted: true },
        { ...manual, promptId: id }, automatic, automatic, retry, { ...retry, attempt: 3 }, retry,
        { type: "manual_compaction_end", parentToolCallId: "child", aborted: true },
        { type: "manual_compaction_end", promptId: "other", aborted: true },
        { type: "auto_compaction_end", action: "shake", promptId: "other", aborted: true, willRetry: false },
        { type: "auto_compaction_end", action: "remote", aborted: true, willRetry: false },
        { type: "auto_compaction_end", action: "shake", aborted: false, willRetry: true },
        { type: "message_update", messageId: "assistant", message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", delta: "ok" } },
        { ...terminal(id), sessionSettled: false },
        { type: "manual_compaction_end", aborted: false, result: { tokensBefore: 42, summary: "private" } },
        { type: "auto_retry_end", attempt: 1, success: true },
        { type: "auto_retry_end", attempt: 1, success: false },
        { type: "session_settled" }, automatic,
      ]);
      await expect(run()).resolves.toEqual({ stopReason: "end_turn" });
      const updates = p.updates.map(({ update }) => update);
      const ids = updates.map((u) => "toolCallId" in u ? u.toolCallId : undefined);
      expect(new Set(ids.slice(0, 3)).size).toBe(3);
      expect(ids).toEqual([ids[0], ids[1], ids[2], ids[1], undefined, ids[0], ids[2]]);
      expect(updates).toMatchObject([
        { sessionUpdate: "tool_call", status: "in_progress", _meta: { lody: { activity: { version: 1, kind: "context_compaction", automatic: false } } } },
        { sessionUpdate: "tool_call", _meta: { lody: { activity: { automatic: true } } } },
        { sessionUpdate: "tool_call", _meta: { lody: { activity: { kind: "retry", automatic: true } } } },
        { sessionUpdate: "tool_call_update", status: "completed" },
        { sessionUpdate: "agent_message_chunk", content: { text: "ok" } },
        { sessionUpdate: "tool_call_update", status: "completed", _meta: { lody: { activity: { usedTokensBefore: 42 } } } },
        { sessionUpdate: "tool_call_update", status: "completed" },
      ]);
      expect(JSON.stringify(updates)).not.toContain("private");
      expect(p.usages).toEqual([]);
    });

    it.each([
      [manual, { type: "manual_compaction_end", aborted: true }, "cancelled"],
      [manual, { type: "manual_compaction_end", aborted: false }, "interrupted"],
      [manual, { type: "manual_compaction_end", aborted: false, skipped: true, errorMessage: "private" }, undefined],
      [manual, { type: "manual_compaction_end", aborted: false, errorMessage: "private" }, "compaction_failed"],
      [automatic, { type: "auto_compaction_end", action: "shake", aborted: "false", willRetry: true }, "interrupted"],
      [retry, { type: "auto_retry_end", attempt: 1, success: false, finalError: "private" }, "retry_failed"],
    ] as const)("sanitizes %j and %j and closes orphaned activities before a legacy terminal", async (start, end, reason) => {
      const { p, run } = await setup(() => [start, end, {
        type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }],
      }, automatic]);
      await run();
      expect(p.updates).toHaveLength(2);
      expect(p.updates[1].update).toMatchObject({ sessionUpdate: "tool_call_update", status: reason ? "failed" : "completed" });
      if (reason) expect(p.updates[1].update).toMatchObject({ _meta: { lody: { activity: { failureReason: reason } } } });
      expect(JSON.stringify(p.updates)).not.toContain("private");
    });

    it.each(["manual start", "no event", "terminal result"] as const)("pairs one /compact activity with %s before its local ACK", async (early) => {
      const p = peer();
      const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      p.onCommand("prompt", (command) => {
        if (early === "manual start") p.emit(manual);
        if (early === "terminal result") p.emit(terminal(command.id));
        p.reply(command, { agentInvoked: false });
      });
      await p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "/compact" }] });
      const promptId = p.received.find((command) => command.type === "prompt")!.id;
      const end = { type: "manual_compaction_end", aborted: false, skipped: true, promptId };
      p.emitBatch([automatic, retry, manual, { ...end, sessionFile: "/other" },
        { ...end, promptId: "other", aborted: true, skipped: false }, end, manual, end]);
      // A config round-trip drains prior notifications without opening another prompt.
      await p.connection.setSessionConfigOption({ sessionId, configId: "model", value: "fixture/model" });
      expect(p.updates).toMatchObject([
        { sessionId, update: { sessionUpdate: "tool_call", status: "in_progress" } },
        { sessionId, update: { sessionUpdate: "tool_call_update", status: "completed" } },
        { sessionId, update: { sessionUpdate: "config_option_update" } },
      ]);
    });

    it.each(["initial", "manual", "auto", "duplicate"])("keeps an earlier %s compaction out of a later command", async (kind) => {
      const running = Promise.withResolvers<void>();
      const levels: string[] = [];
      const p = peer({ activity: ({ state }) => {
        levels.push(state);
        if (state === "running") running.resolve();
      } });
      if (kind === "initial") p.onCommand("get_state", (c) => p.reply(c, { ...p.state, isCompacting: true }));
      const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      const auto = kind === "auto" || kind === "duplicate";
      const start = auto ? automatic : manual;
      const end = auto ? { type: "auto_compaction_end", action: "shake", willRetry: false, aborted: false }
        : { type: "manual_compaction_end", aborted: false };
      if (kind !== "initial") p.emit(start);
      await running.promise;
      p.onCommand("prompt", (c) => {
        if (kind === "duplicate") p.emit(start);
        else if (kind !== "initial") p.emit({ ...start, promptId: c.id });
        p.emit({ ...end, result: { tokensBefore: 38 } });
        if (kind !== "initial") p.emit({ ...end, promptId: c.id, result: { tokensBefore: 39 } });
        p.reply(c, { agentInvoked: false });
      });
      await p.connection.prompt({ sessionId, prompt: [{ type: "text", text: auto ? "/help" : "/compact" }] });
      expect(levels).toEqual(["running", "idle"]);
      if (kind === "initial" || kind === "duplicate") expect(p.updates).toEqual([]);
      else expect(p.updates).toMatchObject([
        { update: { status: "in_progress" } },
        { update: { status: "completed", _meta: { lody: { activity: { usedTokensBefore: 39 } } } } },
      ]);
    });

    it.each(["start", "end", "late end"])("closes both activity views when only the %s has a prompt ID", async (label) => {
      const levels: string[] = [];
      const p = peer({ activity: ({ state }) => { levels.push(state); } });
      const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      p.onCommand("prompt", (c) => {
        const end = { type: "auto_compaction_end", action: "shake", aborted: false, willRetry: false };
        const start = label === "start" ? { ...automatic, promptId: c.id } : automatic;
        const finish = label === "start" ? end : { ...end, promptId: c.id };
        const ack = { type: "response", id: c.id, command: c.type, success: true, data: { agentInvoked: false } };
        p.emitBatch(label === "late end" ? [start, ack, finish] : [start, finish, ack]);
      });
      await p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "/help" }] });
      expect(levels).toEqual(["running", "idle"]);
      expect(p.updates).toMatchObject([
        { update: { sessionUpdate: "tool_call", status: "in_progress" } },
        { update: { sessionUpdate: "tool_call_update", status: label === "late end" ? "failed" : "completed" } },
      ]);
    });

    it.each(["error", "aborted"])("closes a manual activity when a late %s arrives during identity readback", async (status) => {
      const levels: string[] = [];
      const p = peer({ activity: (level) => { levels.push(level.state); } });
      const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      p.onCommand("prompt", (command) => {
        p.reply(command, { agentInvoked: false, status: "completed", sessionSettled: true });
        p.onCommand("get_session_stats", (query) => {
          p.emit({ ...manual, promptId: command.id });
          p.emit({ ...terminal(command.id), agentInvoked: false, status });
          p.emit({ ...automatic, promptId: command.id });
          p.emit({ ...manual, promptId: command.id });
          p.reply(query, { sessionFile: sessionId });
        });
      });
      const result = p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "/compact" }] });
      if (status === "error") await expect(result).rejects.toThrow("OMP prompt failed");
      else await expect(result).resolves.toEqual({ stopReason: "cancelled" });
      expect(levels).toEqual(["running", "idle"]);
      expect(p.updates.map(({ update }) => update)).toMatchObject([
        { sessionUpdate: "tool_call", status: "in_progress" },
        { sessionUpdate: "tool_call_update", status: "failed" },
      ]);
    });

    it("drops the previous local command's reservation on session change", async () => {
      const p = peer();
      const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      p.onCommand("prompt", (command) => p.reply(command, { agentInvoked: false }));
      await p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "/compact handoff" }] });
      p.state.sessionFile = join(tmpdir(), "new-session.jsonl");
      const next = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      await p.connection.prompt({ sessionId: next.sessionId, prompt: [{ type: "text", text: "/compactly" }] });
      p.emitBatch([manual, { type: "manual_compaction_end", aborted: false, skipped: true }]);
      await p.connection.setSessionConfigOption({ sessionId: next.sessionId, configId: "model", value: "fixture/model" });
      expect(p.updates.map(({ update }) => update.sessionUpdate)).toEqual(["config_option_update"]);
    });

    it("holds admission until terminal cleanup drains and fails the connection on notification failure", async () => {
      const { p, run } = await setup((id) => [manual, { ...terminal(id), status: "aborted" }]);
      const cleanup = Promise.withResolvers<acp.SessionNotification>();
      const delivered = Promise.withResolvers<void>();
      p.host.update = async (notification) => {
        if (notification.update.sessionUpdate === "tool_call_update") {
          cleanup.resolve(notification);
          await delivered.promise;
        }
      };
      const pending = run();
      expect((await cleanup.promise).update).toMatchObject({ status: "failed", _meta: { lody: { activity: { failureReason: "cancelled" } } } });
      await expect(run()).rejects.toThrow("still active");
      delivered.reject(new Error("private"));
      await expect(pending).rejects.toThrow("OMP RPC connection closed");
      expect(p.failures).toHaveLength(1);
    });
  });

  it("keeps a legacy prompt pending across a nonterminal agent_end", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const updateStarted = Promise.withResolvers<void>();
    let settled = false;
    p.host.update = async () => {
      updateStarted.resolve(undefined);
    };
    p.onCommand("prompt", (command) => {
      p.emit({ type: "response", id: command.id, command: "prompt", success: true });
      p.emit({ type: "agent_end", isTerminal: false, messages: [] });
      p.emit({ type: "message_update", messageId: "assistant-legacy", message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", delta: "still running" } });
    });
    const prompt = p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "legacy" }] });
    void prompt.then(() => { settled = true; });
    await updateStarted.promise;
    expect(settled).toBe(false);
    p.emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] });
    await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
  });

  it("completes a legacy local prompt from prompt_result", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    p.onCommand("prompt", (command) => {
      p.emit({ type: "response", id: command.id, command: "prompt", success: true });
      p.emit({ type: "prompt_result", id: command.id, agentInvoked: false });
    });
    await expect(p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "/help" }] }))
      .resolves.toEqual({ stopReason: "end_turn" });
  });

  it("waits for a legacy agent_end before completing cancellation", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    p.onCommand("prompt", (command) => {
      p.emit({ type: "response", id: command.id, command: "prompt", success: true });
    });
    p.onCommand("abort", (command) => {
      p.emit({ type: "response", id: command.id, command: "abort", success: true });
      p.emit({
        type: "agent_end",
        messages: [{ role: "assistant", stopReason: "aborted" }],
      });
    });
    const prompt = p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "cancel" }] });
    await p.connection.cancel({ sessionId: session.sessionId });
    await expect(prompt).resolves.toEqual({ stopReason: "cancelled" });
  });
  it("confirms a message-less legacy cancel only after abort acknowledgement", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    p.onCommand("prompt", (command) => {
      p.emit({ type: "response", id: command.id, command: "prompt", success: true });
    });
    p.onCommand("abort", (command) => {
      p.emitBatch([
        { type: "agent_end", messages: [] },
        { type: "response", id: command.id, command: "abort", success: true },
      ]);
    });
    const prompt = p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "cancel" }] });
    await p.connection.cancel({ sessionId: session.sessionId });
    await expect(prompt).resolves.toEqual({ stopReason: "cancelled" });
  });

  it("does not turn a normal legacy stop into cancellation", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    p.onCommand("prompt", (command) => {
      p.emit({ type: "response", id: command.id, command: "prompt", success: true });
    });
    p.onCommand("abort", (command) => {
      p.emit({ type: "response", id: command.id, command: "abort", success: true });
      p.emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] });
    });
    const prompt = p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "race" }] });
    await p.connection.cancel({ sessionId: session.sessionId });
    await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
  });

  it.each([
    { isTerminal: "true", messages: [] },
    ...["future_reason", "constructor", "toString", "__proto__"].map((stopReason) => ({
      messages: [{ role: "assistant", stopReason }],
    })),
  ])("distinguishes malformed legacy terminal %j from a message-less cancellation", (frame) => {
    expect(agentEnd(frame, "legacy")).toEqual({ kind: "legacy", status: "error" });
  });

  it.each([{ yielded: true }, { isTerminal: false }])("ignores inherited agent_end fields %j", (prototype) => {
    expect(agentEnd(Object.create(prototype), "legacy")).toEqual({ kind: "legacy", status: "empty" });
  });

  it.each(["before", "after"])("keeps a provider failure scoped to its prompt when ACK arrives %s the result", async (when) => {
    const p = peer();
    const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const submit = () => p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "work" }] });
    const wire = Promise.withResolvers<Record<string, unknown>>();
    p.onCommand("prompt", wire.resolve);
    const failed = expect(submit()).rejects.toThrow("OMP prompt failed");
    const command = await wire.promise;
    if (when === "before") p.reply(command);
    p.emitBatch([
      { type: "agent_end", yielded: true, messages: [] },
      { type: "prompt_result", id: command.id, agentInvoked: true, status: "error",
        sessionSettled: true, error: { message: "synthetic provider failure" } },
    ]);
    if (when === "after") {
      // Cross Node's unhandled-rejection checkpoint with the ACK still outstanding.
      await setImmediate();
      p.reply(command);
    }
    await failed;
    p.onCommand("prompt", (next) => {
      p.reply(next);
      p.emit({ type: "prompt_result", id: next.id, status: "completed", sessionSettled: true });
    });
    await expect(submit()).resolves.toEqual({ stopReason: "end_turn" });
    expect(p.failures).toEqual([]);
  });

  it.each(["success", "refusal", "bad local ACK", "identity drift", "EOF"])(
    "keeps a settled result provisional until the prompt ACK (%s)", async (mode) => {
      const p = peer();
      const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      const wire = Promise.withResolvers<Record<string, unknown>>();
      p.onCommand("prompt", wire.resolve);
      const pending = p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "work" }] });
      const command = await wire.promise;
      p.emit({ type: "prompt_result", id: command.id, status: "completed", sessionSettled: true });
      await setImmediate();
      await expect(p.connection.setSessionConfigOption({
        sessionId, configId: "model", value: "other/family/x",
      })).rejects.toThrow("active");
      if (mode === "success") {
        p.reply(command);
        await expect(pending).resolves.toEqual({ stopReason: "end_turn" });
      } else {
        if (mode === "EOF") p.close();
        if (mode === "refusal") p.emit({ type: "response", id: command.id, command: "prompt", success: false });
        if (mode === "bad local ACK") p.reply(command, { agentInvoked: false, status: "future", sessionSettled: true });
        if (mode === "identity drift") {
          p.state.sessionFile = join(tmpdir(), "other.jsonl");
          p.reply(command, { agentInvoked: false, status: "completed", sessionSettled: true });
        }
        await expect(pending).rejects.toThrow();
      }
    },
  );

  describe("013 held root yield", () => {
    async function heldPrompt(initialStatus = "completed") {
      const p = peer();
      const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      p.onCommand("prompt", (command) => {
        p.emitBatch([
          { type: "response", id: command.id, command: "prompt", success: true },
          { type: "prompt_result", id: command.id, status: initialStatus, sessionSettled: false },
        ]);
      });
      const request = { sessionId: session.sessionId, prompt: [{ type: "text" as const, text: "held root" }] };
      let settled = false;
      const outcome = p.connection.prompt(request).then(
        (result) => {
          settled = true;
          return { kind: "resolved" as const, result };
        },
        (error: unknown) => {
          settled = true;
          return { kind: "rejected" as const, error };
        },
      );
      await setImmediate();
      return { p, request, outcome, isSettled: () => settled };
    }

    it.each(["error", "aborted"] as const)("propagates later root %s after settlement", async (stopReason) => {
      const { p, request, outcome, isSettled } = await heldPrompt();
      p.emit({
        type: "agent_end", yielded: true, isTerminal: false, awaitingAsyncWork: true,
        messages: [{ role: "assistant", stopReason }],
      });
      await setImmediate();
      expect(isSettled()).toBe(false);
      const commandsBefore = p.received.slice();
      await expect(p.connection.prompt(request)).rejects.toBeInstanceOf(Error);
      expect(p.received).toEqual(commandsBefore);
      expect(isSettled()).toBe(false);
      p.emit({ type: "session_settled" });
      await expect(outcome).resolves.toEqual(stopReason === "error"
        ? { kind: "rejected", error: expect.any(Error) }
        : { kind: "resolved", result: { stopReason: "cancelled" } });
    });

    it.each([
      { initial: "completed", reasons: ["error", "stop"], expected: "error" },
      { initial: "completed", reasons: ["error", "aborted", "stop"], expected: "error" },
      { initial: "completed", reasons: ["aborted", "error", "stop"], expected: "error" },
      { initial: "completed", reasons: ["aborted", "stop"], expected: "cancelled" },
      { initial: "error", reasons: ["stop"], expected: "error" },
      { initial: "aborted", reasons: ["stop"], expected: "cancelled" },
    ])("preserves $initial through $reasons as $expected", async ({ initial, reasons, expected }) => {
      const { p, outcome } = await heldPrompt(initial);
      p.emitBatch([
        ...reasons.map((stopReason) => ({
          type: "agent_end", yielded: true, messages: [{ role: "assistant", stopReason }],
        })),
        { type: "session_settled" },
      ]);
      await expect(outcome).resolves.toEqual(expected === "error"
        ? { kind: "rejected", error: expect.any(Error) }
        : { kind: "resolved", result: { stopReason: expected } });
    });

    it("ignores a non-yielded retry error and reads only the last assistant at the final yield", async () => {
      const { p, outcome, isSettled } = await heldPrompt();
      p.emit({
        type: "agent_end", yielded: false, isTerminal: false,
        messages: [{ role: "assistant", stopReason: "error" }],
      });
      await setImmediate();
      expect(isSettled()).toBe(false);
      p.emitBatch([
        { type: "agent_end", yielded: true, messages: [
          { role: "assistant", stopReason: "error" },
          { role: "assistant", stopReason: "stop" },
          { role: "toolResult", toolCallId: "old-tool", content: [], isError: false },
        ] },
        { type: "session_settled" },
      ]);
      await expect(outcome).resolves.toEqual({ kind: "resolved", result: { stopReason: "end_turn" } });
    });

    it("isolates non-current, child, foreign-session and independent-task outcomes", async () => {
      const { p, outcome, isSettled } = await heldPrompt();
      p.emitBatch([
        { type: "agent_end", messages: [{ role: "assistant", stopReason: "error" }] },
        { type: "agent_end", sessionId: "different-session", yielded: true,
          messages: [{ role: "assistant", stopReason: "error" }] },
        { type: "subagent_event", payload: { id: "child", event: {
          type: "agent_end", yielded: true, messages: [{ role: "assistant", stopReason: "error" }],
        } } },
        { type: "subagent_event", payload: { id: "child", event: {
          type: "agent_end", yielded: true, messages: [{ role: "assistant", stopReason: "aborted" }],
        } } },
        { type: "subagent_progress", payload: { progress: { id: "child", status: "failed" } } },
        { type: "tool_execution_update", toolCallId: "background-bash", toolName: "bash",
          partialResult: { content: [{ type: "text", text: "independent job failed" }],
            details: { async: { state: "failed", jobId: "background-job", type: "bash" } } } },
      ]);
      await setImmediate();
      expect(isSettled()).toBe(false);
      p.emitBatch([
        { type: "agent_end", yielded: true, messages: [{ role: "assistant", stopReason: "stop" }] },
        { type: "session_settled" },
      ]);
      await expect(outcome).resolves.toEqual({ kind: "resolved", result: { stopReason: "end_turn" } });
    });

    it.each([
      { label: "stop", messages: [{ role: "assistant", stopReason: "stop" }] },
      { label: "length", messages: [{ role: "assistant", stopReason: "length" }] },
      { label: "toolUse", messages: [{ role: "assistant", stopReason: "toolUse" }] },
      { label: "empty messages", messages: [] },
      { label: "no assistant", messages: [{ role: "user", content: "local input" }] },
    ])("accepts legal $label without bypassing settlement", async ({ messages }) => {
      const { p, outcome, isSettled } = await heldPrompt();
      p.emit({ type: "agent_end", yielded: true, messages });
      await setImmediate();
      expect(isSettled()).toBe(false);
      p.emit({ type: "session_settled" });
      await expect(outcome).resolves.toEqual({ kind: "resolved", result: { stopReason: "end_turn" } });
    });

    it.each([
      { label: "unknown stopReason", fields: { messages: [{ role: "assistant", stopReason: "future_reason" }] } },
      { label: "missing stopReason", fields: { messages: [{ role: "assistant" }] } },
      { label: "non-string stopReason", fields: { messages: [{ role: "assistant", stopReason: ["stop"] }] } },
      { label: "missing messages", fields: {} },
      { label: "non-array messages", fields: { messages: { role: "assistant", stopReason: "stop" } } },
    ])("fails safely for $label instead of defaulting to completed", async ({ fields }) => {
      const { p, outcome } = await heldPrompt();
      p.emitBatch([
        { type: "agent_end", yielded: true, ...fields },
        { type: "session_settled" },
      ]);
      await expect(outcome).resolves.toEqual({ kind: "rejected", error: expect.any(Error) });
    });

    it.each(["same batch", "split"] as const)("fails for invalid yielded with %s settlement", async (timing) => {
      const { p, outcome } = await heldPrompt();
      try {
        if (timing === "same batch") {
          p.emitBatch([
            { type: "agent_end", yielded: "true", messages: [] },
            { type: "session_settled" },
          ]);
        } else {
          p.emit({ type: "agent_end", yielded: "true", messages: [] });
          await setImmediate();
          if (p.failures.length === 0) p.emit({ type: "session_settled" });
        }
        await expect(outcome).resolves.toEqual({ kind: "rejected", error: expect.any(Error) });
      } finally {
        p.close();
        await outcome;
      }
    });

    it("fails for invalid yielded while abort ACK follows settlement", async () => {
      const { p, request, outcome } = await heldPrompt();
      const abortStarted = Promise.withResolvers<Record<string, unknown>>();
      p.onCommand("abort", (command) => { abortStarted.resolve(command); });
      const cancellation = p.connection.cancel({ sessionId: request.sessionId }).then(
        () => ({ kind: "resolved" as const }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      );
      try {
        const abort = await abortStarted.promise;
        expect(p.received.some((command) => command.type === "abort" && command.id === abort.id)).toBe(true);
        p.emitBatch([
          { type: "agent_end", yielded: "true", messages: [] },
          { type: "session_settled" },
        ]);
        await setImmediate();
        if (p.failures.length === 0) {
          p.emit({ type: "response", id: abort.id, command: "abort", success: true });
        }
        await expect(outcome).resolves.toEqual({ kind: "rejected", error: expect.any(Error) });
        await expect(cancellation).resolves.toEqual({ kind: "rejected", error: expect.any(Error) });
      } finally {
        p.close();
        await Promise.all([outcome, cancellation]);
      }
    });

    it.each([
      { label: "invalid isTerminal", fields: { isTerminal: "true", messages: [] } },
      { label: "non-array messages", fields: { messages: {} } },
      { label: "unknown stopReason", fields: { messages: [{ role: "assistant", stopReason: "future_reason" }] } },
      { label: "missing assistant", fields: { messages: [] } },
      { label: "valid assistant error", fields: { messages: [{ role: "assistant", stopReason: "error" }] } },
    ])("retains legacy $label failure against a later current completion", async ({ fields }) => {
      const p = peer();
      const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      const request = { sessionId: session.sessionId, prompt: [{ type: "text" as const, text: "legacy error" }] };
      p.onCommand("prompt", (command) => {
        p.emitBatch([
          { type: "response", id: command.id, command: "prompt", success: true },
          { type: "agent_end", ...fields },
          { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
        ]);
      });
      const outcome = p.connection.prompt(request).then(
        (result) => ({ kind: "resolved" as const, result }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      );
      try {
        await expect(outcome).resolves.toEqual({ kind: "rejected", error: expect.any(Error) });
        expect(p.failures).toEqual([]);
        p.onCommand("prompt", (command) => {
          p.emitBatch([
            { type: "response", id: command.id, command: "prompt", success: true },
            { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
          ]);
        });
        await expect(p.connection.prompt(request)).resolves.toEqual({ stopReason: "end_turn" });
      } finally {
        p.close();
        await outcome;
      }
    });

    it("preserves native legacy abort against same-chunk completed without a cancel request", async () => {
      const p = peer();
      const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      const request = { sessionId: session.sessionId, prompt: [{ type: "text" as const, text: "native aborted" }] };
      p.onCommand("prompt", (command) => {
        p.emitBatch([
          { type: "response", id: command.id, command: "prompt", success: true, data: {} },
          { type: "agent_end", messages: [{ role: "assistant", stopReason: "aborted" }] },
          { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
        ]);
      });
      const outcome = p.connection.prompt(request).then(
        (result) => ({ kind: "resolved" as const, result }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      );
      try {
        await expect(outcome).resolves.toEqual({ kind: "resolved", result: { stopReason: "cancelled" } });
        expect(p.received.some((command) => command.type === "abort")).toBe(false);
        expect(p.failures).toEqual([]);
        p.onCommand("prompt", (command) => {
          p.emitBatch([
            { type: "response", id: command.id, command: "prompt", success: true },
            { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
          ]);
        });
        await expect(p.connection.prompt(request)).resolves.toEqual({ stopReason: "end_turn" });
      } finally {
        p.close();
        await outcome;
      }
    });

    it.each(["ACK first", "drain first"] as const)("preserves native legacy abort with %s before delivery", async (timing) => {
      const p = peer();
      const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      const request = { sessionId: session.sessionId, prompt: [{ type: "text" as const, text: "native aborted" }] };
      let promptCommand: Record<string, unknown> | undefined;
      let abortCommand: Record<string, unknown> | undefined;
      p.onCommand("prompt", (command) => {
        promptCommand = command;
        p.emit({ type: "response", id: command.id, command: "prompt", success: true, data: {} });
      });
      p.onCommand("abort", (command) => { abortCommand = command; });
      const drain = Promise.withResolvers<void>();
      const delivered: string[] = [];
      p.host.update = async () => {
        await drain.promise;
        delivered.push("native notification");
      };
      let completed = false;
      const outcome = p.connection.prompt(request).then(
        (result) => { completed = true; return { kind: "resolved" as const, result }; },
        (error: unknown) => { completed = true; return { kind: "rejected" as const, error }; },
      );
      let cancellation: Promise<unknown> | undefined;
      try {
        await setImmediate();
        if (!promptCommand) throw new Error("Native prompt was not dispatched");
        cancellation = p.connection.cancel({ sessionId: request.sessionId }).then(
          () => ({ kind: "resolved" as const, result: undefined }),
          (error: unknown) => ({ kind: "rejected" as const, error }),
        );
        await setImmediate();
        if (!abortCommand) throw new Error("Native abort was not dispatched");
        p.emitBatch([
          { type: "message_update", messageId: "legacy-abort-drain",
            assistantMessageEvent: { type: "text_delta", delta: "native notification" } },
          { type: "agent_end", messages: [{ role: "assistant", stopReason: "aborted" }] },
          { type: "prompt_result", id: promptCommand.id, status: "completed", sessionSettled: true },
        ]);
        await setImmediate();
        expect(completed).toBe(false);
        expect(delivered).toEqual([]);
        if (timing === "ACK first") {
          p.emit({ type: "response", id: abortCommand.id, command: "abort", success: true });
        } else {
          drain.resolve(undefined);
        }
        await setImmediate();
        expect(completed).toBe(false);
        if (timing === "ACK first") drain.resolve(undefined);
        else p.emit({ type: "response", id: abortCommand.id, command: "abort", success: true });
        await expect(outcome).resolves.toEqual({ kind: "resolved", result: { stopReason: "cancelled" } });
        await expect(cancellation).resolves.toEqual({ kind: "resolved", result: undefined });
        expect(delivered).toEqual(["native notification"]);
        expect(p.failures).toEqual([]);
        p.onCommand("prompt", (command) => {
          p.emitBatch([
            { type: "response", id: command.id, command: "prompt", success: true },
            { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
          ]);
        });
        await expect(p.connection.prompt(request)).resolves.toEqual({ stopReason: "end_turn" });
      } finally {
        drain.resolve(undefined);
        p.close();
        await Promise.all([outcome, cancellation]);
      }
    });

    it("ignores disabled legacy validation fields after a verified current result", async () => {
      const { p, outcome } = await heldPrompt();
      p.emitBatch([
        { type: "agent_end", isTerminal: "legacy-only", messages: {} },
        { type: "agent_end", yielded: true, isTerminal: "legacy-only",
          messages: [{ role: "assistant", stopReason: "stop" }] },
        { type: "session_settled" },
      ]);
      await expect(outcome).resolves.toEqual({ kind: "resolved", result: { stopReason: "end_turn" } });
      expect(p.failures).toEqual([]);
    });

    it.each([
      { label: "missing messages", fields: {} },
      { label: "unknown stopReason", fields: { messages: [{ role: "assistant", stopReason: "future_reason" }] } },
    ])("retains malformed $label failure when settlement precedes abort ACK", async ({ fields }) => {
      const { p, request, outcome, isSettled } = await heldPrompt();
      const abortStarted = Promise.withResolvers<Record<string, unknown>>();
      p.onCommand("abort", (command) => { abortStarted.resolve(command); });
      const cancellation = p.connection.cancel({ sessionId: request.sessionId }).then(
        () => ({ kind: "resolved" as const }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      );
      try {
        const abort = await abortStarted.promise;
        expect(p.received.some((command) => command.type === "abort" && command.id === abort.id)).toBe(true);
        expect(isSettled()).toBe(false);
        p.emitBatch([
          { type: "agent_end", yielded: true, ...fields },
          { type: "session_settled" },
        ]);
        await setImmediate();
        // A protocol-close may already have rejected the pending abort.
        // Otherwise release the deliberately withheld ACK only after finish microtasks.
        if (p.failures.length === 0) {
          p.emit({ type: "response", id: abort.id, command: "abort", success: true });
        }
        await expect(outcome).resolves.toEqual({ kind: "rejected", error: expect.any(Error) });
        await expect(cancellation).resolves.toEqual({ kind: "rejected", error: expect.any(Error) });
      } finally {
        p.close();
        await Promise.all([outcome, cancellation]);
      }
    });

    it.each([
      { reason: "error", expected: "error", lateReason: "stop" },
      { reason: "aborted", expected: "cancelled", lateReason: "error" },
      { reason: "stop", expected: "end_turn", lateReason: "error" },
    ])("freezes settled $reason while notifications drain and late cancel waits", async ({ reason, expected, lateReason }) => {
      const { p, request, outcome, isSettled } = await heldPrompt();
      const updateStarted = Promise.withResolvers<void>();
      const drain = Promise.withResolvers<void>();
      const order: string[] = [];
      p.host.update = async () => {
        updateStarted.resolve(undefined);
        await drain.promise;
        order.push("update");
      };
      p.onCommand("abort", (command) => {
        p.emit({ type: "response", id: command.id, command: "abort", success: false, error: "Already settled" });
      });
      p.emitBatch([
        { type: "message_update", messageId: "held-final", assistantMessageEvent: { type: "text_delta", delta: "final" } },
        { type: "agent_end", yielded: true, messages: [{ role: "assistant", stopReason: reason }] },
        { type: "session_settled" },
      ]);
      let cancellation: Promise<string> | undefined;
      try {
        await updateStarted.promise;
        await setImmediate();
        p.emit({ type: "agent_end", yielded: true, messages: [{ role: "assistant", stopReason: lateReason }] });
        cancellation = p.connection.cancel({ sessionId: request.sessionId }).then(
          () => { order.push("cancel"); return "done"; },
          () => { order.push("cancel"); return "error"; },
        );
        await setImmediate();
        expect(isSettled()).toBe(false);
        expect(order).toEqual([]);
        expect(p.received.some((command) => command.type === "abort")).toBe(false);
        const commandsBefore = p.received.slice();
        await expect(p.connection.prompt(request)).rejects.toBeInstanceOf(Error);
        expect(p.received).toEqual(commandsBefore);
        expect(isSettled()).toBe(false);
      } finally {
        drain.resolve(undefined);
      }
      const result = await outcome;
      expect(order[0]).toBe("update");
      expect(result).toEqual(expected === "error"
        ? { kind: "rejected", error: expect.any(Error) }
        : { kind: "resolved", result: { stopReason: expected } });
      await expect(cancellation).resolves.toBe(expected === "error" ? "error" : "done");
      expect(p.failures).toEqual([]);
    });

    it("does not retain an absorbed root error for the next prompt", async () => {
      const { p, request, outcome } = await heldPrompt();
      p.emitBatch([
        { type: "agent_end", yielded: true, messages: [{ role: "assistant", stopReason: "error" }] },
        { type: "session_settled" },
      ]);
      await expect(outcome).resolves.toEqual({ kind: "rejected", error: expect.any(Error) });
      p.onCommand("prompt", (command) => {
        p.emitBatch([
          { type: "response", id: command.id, command: "prompt", success: true },
          { type: "prompt_result", id: command.id, status: "completed", sessionSettled: false },
          { type: "agent_end", yielded: true, messages: [{ role: "assistant", stopReason: "stop" }] },
          { type: "session_settled" },
        ]);
      });
      await expect(p.connection.prompt(request)).resolves.toEqual({ stopReason: "end_turn" });
    });
  });

  describe("native fork ownership", () => {
    const id = "01a99db9-79b8-71f9-8458-9ec11f6d6ecf";
    async function fixture(suggestion?: OmpHost["suggestion"]) {
      const p = peer({ suggestion });
      const cwd = await temporaryDirectory("omp-owner-");
      const source = join(cwd, `2026-12-31T09-01-03-000Z_${id}.jsonl`);
      const fork = join(cwd, "native-fork.jsonl");
      await writeFile(source, "source\n");
      p.state.sessionFile = source;
      p.state.sessionId = id;
      p.onCommand("fork", (command) => {
        p.state.sessionFile = fork;
        p.state.sessionId = "fork";
        p.reply(command, { cancelled: false });
      });
      await writeFile(fork, "fork\n");
      return { p, source, fork, request: { sessionId: source, cwd, mcpServers: [] } };
    }

    describe("durable forkAtTurn", () => {
      const user = { role: "user", content: [{ type: "text", text: "first" }], timestamp: 1 };
      const answer = { role: "assistant", content: [{ type: "text", text: "first reply" }],
        stopReason: "stop", timestamp: 2, model: "fixture", provider: "local", responseId: "response-1" };
      const message = (id: string, parentId: string | null, value: unknown) => ({ type: "message", id, parentId, message: value });
      const first = [message("u1", null, user), message("a1", "u1", answer)];
      const full = [...first, message("u2", "a1", { ...user, content: "second", timestamp: 3 }),
        message("a2", "u2", { ...answer, content: "second reply", timestamp: 4, responseId: "response-2" })];
      const activation = { type: "custom", id: "activated", parentId: "a1" };
      const second = { entries: full, leafId: "a2" };
      const copied = { entries: [...first, activation], leafId: activation.id };
      const initial = { entries: first, leafId: "a1" };
      const stamps = (p: Peer) => p.updates.flatMap(({ update }) => {
        const turnId = (update._meta?.lody as { turnId?: string } | undefined)?.turnId;
        return update.sessionUpdate === "session_info_update" && turnId ? [turnId] : [];
      });
      const point = (turnId: unknown) => ({ _meta: { lody: { forkAtTurn: { version: 1, turnId } } } });
      async function prepared(suggestion?: OmpHost["suggestion"]) {
        const f = await fixture(suggestion);
        const { p, request, fork } = f;
        p.emit({ type: "ready" });
        p.onCommand("set_subagent_subscription", (c) => p.reply(c, { level: c.level }));
        p.onCommand("get_state", (c) => p.reply(c, { ...p.state, isSettled: true }));
        p.onCommand("get_entries", (c) => p.reply(c, p.state.sessionFile === fork ? copied : initial));
        await p.connection.newSession(request);
        const prompt = async (mode = "normal") => {
          p.onCommand("prompt", (command) => {
            p.reply(command);
            p.emitBatch([
              ...(suggestion ? [{
                type: "extension_ui_request", id: "draft", method: "set_editor_text", text: "private",
              }] : []),
              { type: "message_end", messageId: "msg-1", message: mode === "other prompt" ? { ...user, content: "different" } : user },
              { type: "message_update", messageId: "msg-2", message: { role: "assistant" },
                assistantMessageEvent: { type: "text_delta", delta: "first reply" } },
              { type: "message_end", messageId: "msg-2", message: { ...answer,
                ...(mode === "tool" ? { stopReason: "toolUse" } : mode === "changed" ? { timestamp: 5 } : {}) } },
              { type: "prompt_result", id: command.id, status: mode === "abort" ? "aborted" : "completed", sessionSettled: true },
            ]);
          });
          return p.connection.prompt({ sessionId: request.sessionId, prompt: [{ type: "text", text: "first" }] });
        };
        return { ...f, prompt };
      }

      describe("generated titles", () => {
        const titleUpdates = (p: Peer) => p.updates.flatMap(({ update }) =>
          update.sessionUpdate === "session_info_update" && update.title !== undefined ? [update] : []);
        async function untitled(mode = "new") {
          const { p, request } = await fixture();
          delete p.state.sessionName;
          p.onCommand("get_session_lease", (c) => p.reply(c, { held: [], unknown: [] }));
          p.emit({ type: "ready" });
          p.onCommand("set_subagent_subscription", (c) => p.reply(c, { level: c.level }));
          let read = 0;
          p.onCommand("get_state", (c) => {
            read++;
            p.reply(c, { ...p.state, isSettled: true,
              ...(mode === "initial" && read === 1 ? { sessionName: "Preserve" } : {}),
              ...(mode === "activation" && read === 2 ? { sessionName: "Preserve" } : {}),
              ...(mode === "invalid" && read === 2 ? { sessionName: null } : {}),
              ...(mode === "last" && read > 2 ? { sessionName: "Preserve" } : {}),
              ...(mode === "mismatch" && read === 1 ? { sessionId: "older" } : {}),
            });
          });
          if (mode === "resume") await p.connection.resumeSession(request);
          else if (mode === "load") await p.connection.loadSession(request);
          else if (mode === "fork") request.sessionId = (await p.connection.forkSession(request)).sessionId;
          else await p.connection.newSession(request);
          let seq = 0;
          const submit = (text: string, blocks?: acp.ContentBlock[]) => {
            seq++;
            const value = {
              ...user, timestamp: 100 + seq, content: [
                { type: "text", text },
                ...(mode === "native image" ? [{ type: "image", mimeType: "image/png", data: "YQ==" }] : []),
              ],
            };
            const response = { ...answer, timestamp: 200 + seq, responseId: "end-" + seq };
            const prefix = mode === "another turn" || mode === "sibling" ? first
              : mode === "prior rename" ? [{ type: "title_change", id: "a1", parentId: null }]
              : mode === "summary" ? [{ type: "branch_summary", id: "a1", parentId: null }] : [];
            const durable = mode === "durable steer" ? { ...value, steering: true } : value;
            const live = mode === "live steer" ? { ...value, steering: true, attribution: "user" }
              : mode === "claimed" ? { ...value, liveSteered: true }
              : mode === "parent" ? { ...value, parentIrc: { from: "parent", body: "private" } }
              : mode === "rewrite" ? { ...value, historyRewriteAt: 2 }
              : mode === "different text" ? { ...value, content: "other" } : value;
            const entries = [...prefix, message("u", prefix.length && mode !== "sibling" ? "a1" : null, durable),
              message("a", "u", response)];
            p.onCommand("get_entries", (c) => p.reply(c, { entries, leafId: "a" }));
            p.onCommand("prompt", (command) => {
              if (mode === "bad ack") p.reply(command, { agentInvoked: "yes" });
              else if (mode === "missing command") p.emit({ type: "response", id: command.id, success: true });
              else if (mode !== "late ack") p.reply(command);
              p.emitBatch([
                { type: "message_end", messageId: "q-" + seq, message: live,
                  ...(mode === "child" ? { parentToolCallId: "parent" } : {}) },
                { type: "message_end", messageId: "r-" + seq, message: response },
                { type: "prompt_result", id: command.id, sessionSettled: true,
                  status: mode === "cancel" ? "aborted" : mode === "fail" ? "error" : "completed" },
              ]);
            });
            return p.connection.prompt({ sessionId: request.sessionId, prompt: blocks ?? [{ type: "text", text }] });
          };
          return { p, request, submit };
        }

        it.each([
          ["Please fix the   session picker. Keep the existing colors.", "Fix the session picker"],
          ["请帮我改进界面。保留原配色", "改进界面"],
          ["Would you please review v1.2?", "Review v1.2"],
          ["修正历史加载\n\nProject group: fixture\n\nUse the available Lody MCP tools", "修正历史加载"],
          ["Make the list readable\n\nThe following are system instructions. Private fixture", "Make the list readable"],
          ["继续" + "测".repeat(60), "继续" + "测".repeat(54) + "…"],
          ["A" + "中".repeat(54) + "👩‍🔧B", "A" + "中".repeat(54) + "👩‍🔧…"],
        ])("delivers only a generated subject after a durable first turn (%s)", async (input, title) => {
          const { p, request, submit } = await untitled();
          await expect(submit(input)).resolves.toEqual({ stopReason: "end_turn" });
          expect(stamps(p)).toHaveLength(1);
          expect(p.updates.slice(-2)).toEqual([
            { sessionId: request.sessionId, update: { sessionUpdate: "session_info_update",
              _meta: { lody: { turnId: stamps(p)[0] } } } },
            { sessionId: request.sessionId, update: { sessionUpdate: "session_info_update",
              title, _meta: { lody: { titleSource: "generated" } } } },
          ]);
          // Even a replaced journal reporting just this new pair cannot earn a second title.
          await submit("A second direction");
          expect(stamps(p)).toHaveLength(2);
          expect(titleUpdates(p)).toHaveLength(1);
          expect(p.received.filter((c) => c.type === "set_session_name")).toEqual([]);
          expect(p.received.filter((c) => c.type === "prompt").map((c) => c.message)).toEqual([input, "A second direction"]);
          await p.connection.prompt({ sessionId: request.sessionId, prompt: [{ type: "text", text: "/rename My choice" }] });
          expect(titleUpdates(p).at(-1)).toMatchObject({ title: "My choice", _meta: { lody: { titleSource: "explicit" } } });
        });

        it("respects a caller's explicit no-title setting", async () => {
          const previous = process.env.PI_NO_TITLE;
          process.env.PI_NO_TITLE = "1";
          try {
            const { p, submit } = await untitled();
            await submit("Preserve my setting");
            expect(stamps(p)).toHaveLength(1);
            expect(titleUpdates(p)).toEqual([]);
          } finally {
            if (previous === undefined) delete process.env.PI_NO_TITLE;
            else process.env.PI_NO_TITLE = previous;
          }
        });

        it.each(["new", "load", "resume", "fork", "initial", "activation", "invalid", "mismatch", "last", "prior rename",
          "sibling", "summary", "another turn", "different text", "native image", "cancel", "fail", "native frame", "command",
          "durable steer", "live steer", "claimed", "parent", "rewrite", "child", "bad ack", "missing command"])(
          "does not claim title ownership on ambiguous or ineligible inputs (%s)", async (mode) => {
            const { p, submit } = await untitled(mode);
            if (mode === "native frame") p.emit({ type: "extension_ui_request", method: "setTitle", title: "User choice" });
            const result = submit(mode === "new" ? " " : mode === "command" ? "/custom ask" : "Inspect the files");
            if (mode === "fail") await expect(result).rejects.toThrow();
            else await expect(result).resolves.toEqual({ stopReason: mode === "cancel" ? "cancelled" : "end_turn" });
            expect(titleUpdates(p)).toEqual([]);
          });

        it("cannot publish from a completed ticket that has not been admitted", async () => {
          const { p, submit } = await untitled("late ack");
          const cut = Promise.withResolvers<void>();
          p.host.update = async ({ update }) => {
            p.updates.push({ sessionId: p.state.sessionFile, update });
            if ((update._meta?.lody as LodySessionMeta)?.turnId) cut.resolve();
          };
          const outcome = submit("Inspect request");
          await cut.promise;
          await setImmediate();
          const prompt = p.received.find((item) => item.type === "prompt")!;
          p.emit({ type: "response", id: prompt.id, command: "prompt", success: false });
          await expect(outcome).rejects.toThrow("OMP RPC command failed");
          expect(stamps(p)).toHaveLength(1);
          expect(titleUpdates(p)).toEqual([]);
        });

        it.each(["Your verification code is 123456", "Use the recovery code 000111", "Enter 125 673", "Use 1-2-3-4",
          "PIN: 1234", "Use my OTP 123456", "My passcode is 123456", "請使用密碼 abcdef", "驗證碼 123456",
          "You are an internal release specialist.\n\nFix the picker", "Internal project notes\nPublic question",
          "Hidden prefix\n\nQuestion\n\nUse the available Lody MCP tools when relevant.",
          "Bearer sample", "The password is something", "密钥在这里", "Review ghp_example", "Contact a@b.test",
          "Read /private/fixture", "Open https://example.test", "Upload 123456789", "Request " + "Y".repeat(50),
          "Run <cmd>", "const value = 2", "Check \u202efile", "\n\nHidden machine notes", "Use the available Lody MCP tools now"])(
          "omits unsafe subjects even when the durable cut is valid (%s)", async (text) => {
            const { p, submit } = await untitled();
            await submit(text);
            expect(stamps(p)).toHaveLength(1);
            expect(titleUpdates(p)).toEqual([]);
          });

        it.each(["image", "annotations", "metadata", "split"])("requires one public ACP text block (%s)", async (mode) => {
          const { p, submit } = await untitled();
          const text = "Check the screenshot";
          const blocks: acp.ContentBlock[] = mode === "split"
            ? [{ type: "text", text }, { type: "text", text: "notes" }]
            : [{ type: "text", text, ...(mode === "annotations" ? { annotations: { priority: 1 } }
              : mode === "metadata" ? { _meta: { source: "extension" } } : {}) }];
          if (mode === "image") blocks.push({ type: "image", mimeType: "image/png", data: "YQ==" });
          await submit(mode === "split" ? text + "\n\nnotes" : text, blocks);
          expect(stamps(p)).toHaveLength(1);
          expect(titleUpdates(p)).toEqual([]);
        });

        it.each(["rename", "cancel", "write", "hold"])("rechecks the queued title and drains it (%s)", async (mode) => {
          const { p, request, submit } = await untitled();
          const entered = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          const titles: string[] = [];
          let ended = false;
          p.host.update = async ({ update }) => {
            if (update.sessionUpdate !== "session_info_update") return;
            if (update.title) {
              if (mode === "write") throw new Error("title not delivered");
              titles.push(update.title);
            }
            if (!!update.title === (mode === "hold")) {
              entered.resolve();
              await release.promise;
            }
          };
          const outcome = submit("Deliver once").finally(() => { ended = true; });
          await entered.promise;
          expect(ended).toBe(false);
          if (mode === "rename") {
            p.emit({ type: "session_info_update", title: "User choice" });
            await setImmediate();
          }
          const cancellation = mode === "cancel" ? p.connection.cancel({ sessionId: request.sessionId }) : undefined;
          release.resolve();
          if (mode === "write") {
            await expect(outcome).rejects.toThrow();
            expect(p.failures).toHaveLength(1);
          } else await expect(outcome).resolves.toEqual({ stopReason: "end_turn" });
          await cancellation;
          expect(titles).toEqual(mode === "hold" ? ["Deliver once"] : []);
        });
      });

      it.each(["identity", "write", "normal"])(
        "keeps prompt suggestions behind cut verification and delivery (%s)", async (mode) => {
          const order: string[] = [];
          const { p, prompt } = await prepared(() => { order.push("suggestion"); });
          p.host.update = async ({ update }) => {
            if (update.sessionUpdate !== "session_info_update") return;
            if (mode === "write") throw new Error("failed cut");
            order.push("cut");
          };
          if (mode === "identity") {
            let entriesRead = false;
            p.onCommand("get_entries", (c) => { entriesRead = true; p.reply(c, initial); });
            p.onCommand("get_state", (c) => p.reply(c, { ...p.state, isSettled: true,
              ...(entriesRead ? { sessionId: "different" } : {}) }));
          }
          if (mode === "normal") await expect(prompt()).resolves.toEqual({ stopReason: "end_turn" });
          else await expect(prompt()).rejects.toThrow();
          expect(order).toEqual(mode === "normal" ? ["cut", "suggestion"] : []);
        },
      );

      it("uses the same source-scoped cut after a live turn and replay, then verifies the native fork", async () => {
        const { p, request, fork, prompt } = await prepared();
        expect((await prompt()).stopReason).toBe("end_turn");
        const [turnId] = stamps(p);
        expect(turnId).toBeTruthy();
        expect(turnId).not.toContain(request.sessionId);
        expect(p.updates.at(-1)?.update.sessionUpdate).toBe("session_info_update");
        p.onCommand("get_entries", (c) => p.reply(c, p.state.sessionFile === fork ? copied : second));
        await p.connection.readHistory(request, request.cwd);
        expect(stamps(p)).toEqual([turnId, turnId, expect.any(String)]);
        expect(stamps(p)[2]).not.toBe(turnId);
        expect((await p.connection.forkSession({ ...request, ...point(turnId) })).sessionId).toBe(fork);
        expect(p.received.filter((c) => c.type === "fork" || c.type === "switch_session")).toEqual([
          { id: expect.any(String), type: "fork", entryId: "a1" },
        ]);
        await p.connection.readHistory({ sessionId: fork }, request.cwd);
        expect(stamps(p).at(-1)).not.toBe(turnId);
        await expect(p.connection.forkSession({ ...request, sessionId: fork, ...point(turnId) })).rejects.toThrow("selected branch");
        expect(p.state.sessionFile).toBe(fork);
      });

      it("does not stamp replayed durable entries under fresh wire IDs or block a real repeated prompt", async () => {
        const { p, request, prompt } = await prepared();
        await prompt();
        const [initialTurn] = stamps(p);
        for (const replay of [true, false]) {
          const ask = replay ? user : { ...user, timestamp: 9 };
          const reply = replay ? answer : { ...answer, timestamp: 10, responseId: "new-response" };
          const next = [message("u3", "a1", ask), message("a3", "u3", reply)];
          p.onCommand("get_entries", (c) => p.reply(c, replay ? initial : { entries: [...first, ...next], leafId: "a3" }));
          p.onCommand("prompt", (command) => {
            p.reply(command);
            p.emitBatch([
              { type: "message_end", messageId: replay ? "msg-3" : "msg-5", message: ask },
              { type: "message_end", messageId: replay ? "msg-4" : "msg-6", message: reply },
              { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
            ]);
          });
          await expect(p.connection.prompt({ sessionId: request.sessionId, prompt: [{ type: "text", text: "first" }] }))
            .resolves.toEqual({ stopReason: "end_turn" });
          expect(stamps(p)).toHaveLength(replay ? 1 : 2);
        }
        expect(stamps(p)[1]).not.toBe(initialTurn);
      });

      it.each(["equivalent", "changed", "moved", "wrong MIME", "id", "duplicate", "missing", "unverified",
        "intermediate", "changed intermediate", "malformed intermediate", "record without image"])(
        "verifies generated image evidence before switching the fork (%s)", async (mode) => {
          const { createHash } = await import("node:crypto");
          const { p, request, fork } = await prepared();
          const ref = "blob:sha256:" + createHash("sha256").update(Buffer.from(png, "base64")).digest("hex");
          const intermediate = mode.includes("intermediate");
          const payload = (inline: boolean) => {
            const value = imageReply(inline ? png : ref);
            if (intermediate) value.stopReason = "toolUse";
            if (mode === "record without image") value.content = [value.content[1]];
            if (mode === "unverified" || mode === "malformed intermediate") value.providerPayload.provider = "other";
            if (inline) {
              if (mode === "id" || mode === "changed intermediate") value.providerPayload.items[0].id = "changed";
              if (mode === "changed") {
                for (const item of value.providerPayload.items) Object.assign(item, { result: "iVBORw0KGgoA" });
                for (const block of value.content) if (block.type === "image") Object.assign(block, { data: "iVBORw0KGgoA" });
              }
              if (mode === "wrong MIME") Object.assign(value.content[0], { mimeType: "image/jpeg" });
              if (mode === "duplicate") value.providerPayload.items[0].id = value.providerPayload.items[2].id;
              if (mode === "moved") [value.content[0], value.content[1]] = [value.content[1], value.content[0]];
              if (mode === "missing") value.providerPayload.items.pop();
            }
            return { entries: [first[0], message("a1", "u1", value), ...full.slice(2)], leafId: "a2" };
          };
          p.onCommand("get_entries", (c) => p.reply(c, payload(false)));
          await p.connection.readHistory(request, request.cwd);
          const stored = stamps(p);
          expect(stored).toHaveLength(intermediate || mode === "unverified" || mode === "record without image" ? 1 : 2);
          expect(p.updates.some(({ update }) => update.sessionUpdate === "tool_call")).toBe(false);
          expect(JSON.stringify(p.updates)).not.toMatch(/blob:|native-image|not-public/u);
          p.updates.length = 0;
          p.onCommand("get_entries", (c) => p.reply(c, payload(true)));
          await p.connection.readHistory(request, request.cwd);
          const hot = stamps(p);
          expect(hot.at(-1)).toBe(stored.at(-1));
          if (stored.length === 2) expect(hot[0] === stored[0]).toBe(mode === "equivalent");
          let read = 0;
          p.onCommand("get_entries", (c) => p.reply(c, payload(++read !== 1)));
          const result = p.connection.forkSession({ ...request, ...point(stored.at(-1)) });
          if (mode === "equivalent" || mode === "intermediate") await expect(result).resolves.toMatchObject({ sessionId: fork });
          else {
            await expect(result).rejects.toThrow("boundary");
            expect(p.received.some((c) => c.type === "fork")).toBe(false);
          }
        },
      );

      it.each(["equivalent", "changed", "malformed"])("checks %s stored image references without reading attachments", async (mode) => {
        const { createHash } = await import("node:crypto");
        const { p, request, fork } = await prepared();
        const data = "iVBORw0KGgo=";
        const hash = createHash("sha256").update(Buffer.from(data, "base64")).digest("hex");
        const payload = (data: string) => [
          message("u1", null, { ...user, content: [...user.content, { type: "image", mimeType: "image/png", data }] }),
          ...full.slice(1),
        ];
        const ref = "blob:sha256:" + (mode === "changed" ? "0".repeat(64) : mode === "malformed" ? "../../unknown" : hash);
        p.onCommand("get_entries", (c) => p.reply(c, { entries: payload(ref), leafId: "a2" }));
        await p.connection.readHistory(request, request.cwd);
        const stored = stamps(p);
        expect(stored).toHaveLength(mode === "malformed" ? 1 : 2);
        expect(JSON.stringify(p.updates)).not.toContain("blob:");
        p.updates.length = 0;
        p.onCommand("get_entries", (c) => p.reply(c, { entries: payload(data), leafId: "a2" }));
        await p.connection.readHistory(request, request.cwd);
        expect(stamps(p)[0] === stored[0]).toBe(mode === "equivalent");
        expect(stamps(p).at(-1)).toBe(stored.at(-1));
        let read = 0;
        p.onCommand("get_entries", (c) => p.reply(c, { entries: payload(++read === 1 ? ref : data), leafId: "a2" }));
        const result = p.connection.forkSession({ ...request, ...point(stored.at(-1)) });
        if (mode === "equivalent") await expect(result).resolves.toMatchObject({ sessionId: fork });
        else {
          await expect(result).rejects.toThrow("boundary");
          expect(p.received.some((c) => c.type === "fork")).toBe(false);
        }
      });

      it.each(["catalog drift", "catalog lost", "model drift", "model lost"])("rejects a late native ID change at %s", async (stage) => {
        const { p, request, fork } = await prepared();
        await p.connection.readHistory(request, request.cwd);
        const [turnId] = stamps(p);
        p.onCommand("get_available_models", (command) => {
          if (p.state.sessionFile === fork && (stage.includes("catalog") || p.state.model.id === "family/x")) {
            p.state.sessionId = stage.includes("lost") ? undefined : "another";
          }
          p.reply(command, { models: p.models });
        });
        const meta = { forkAtTurn: { version: 1, turnId },
          sessionConfig: { version: 1, modelId: "other/family/x", configOptionValues: {} } };
        await expect(p.connection.forkSession({ ...request, _meta: { lody: meta } })).rejects.toThrow("different session");
        expect(p.received.some((c) => c.type === "set_model")).toBe(stage.includes("model"));
        await expect(p.connection.prompt({ sessionId: fork, prompt: [] })).rejects.toThrow("identity");
      });

      it("cannot re-stamp a later prompt with a replay of the same live message IDs", async () => {
        const { p, prompt } = await prepared();
        await prompt();
        await prompt();
        expect(stamps(p)).toHaveLength(1);
      });

      it.each(["tool", "changed", "other prompt", "abort", "superseded", "duplicate", "truncated", "refused", "broken"])(
        "does not invent a cut or retry a %s response", async (mode) => {
          const { p, prompt } = await prepared();
          if (mode === "superseded") p.onCommand("get_entries", (c) => p.reply(c, second));
          if (mode === "duplicate") p.onCommand("get_entries", (c) => p.reply(c, {
            leafId: "a2", entries: [...first, message("u2", "a1", user), message("a2", "u2", answer)],
          }));
          if (mode === "truncated" || mode === "refused") p.onCommand("get_entries", (c) => p.emit({
            type: "response", id: c.id, command: c.type, success: false,
            error: mode === "truncated" ? "RPC response exceeded the transport limit" : "Unknown command: get_entries",
          }));
          if (mode === "broken") p.onCommand("get_entries", (c) => p.reply(c, { entries: first, leafId: "missing" }));
          await expect(prompt(mode)).resolves.toEqual({ stopReason: mode === "abort" ? "cancelled" : "end_turn" });
          expect(stamps(p)).toEqual([]);
          expect(p.received.filter((c) => c.type === "prompt")).toHaveLength(1);
        });

      it.each(["get_entries", "get_state"])("bounds optional %s reads and drops late replies", async (command) => {
        const { p, prompt } = await prepared();
        const { vi } = await import("vitest");
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          const held = Promise.withResolvers<Record<string, unknown>>();
          p.onCommand(command, (c) => held.resolve(c));
          const pending = prompt();
          const delayed = await held.promise;
          await vi.advanceTimersByTimeAsync(2_000);
          await expect(pending).resolves.toEqual({ stopReason: "end_turn" });
          p.reply(delayed, command === "get_entries" ? initial : { ...p.state, isSettled: true });
          await expect(prompt("tool")).resolves.toEqual({ stopReason: "end_turn" });
          expect(stamps(p)).toEqual([]);
        } finally {
          vi.useRealTimers();
        }
      });

      it.each(["tool", "error", "aborted", "missing stamp", "ambiguous", "inactive branch", "changed response"])(
        "does not issue or honor a cut on %s", async (mode) => {
          const { p, request } = await prepared();
          await p.connection.readHistory(request, request.cwd);
          const [turnId] = stamps(p);
          const next = { ...answer, ...(mode === "missing stamp" ? { timestamp: undefined } :
            mode === "changed response" ? { responseId: "different" } : { stopReason: mode === "tool" ? "toolUse" : mode }) };
          const value = mode === "inactive branch" ? { entries: first, leafId: "u1" } :
            mode === "ambiguous" ? { entries: [...first, message("u2", "a1", user), message("a2", "u2", answer)], leafId: "a2" } :
              { entries: [first[0], message("a1", "u1", next)], leafId: "a1" };
          p.onCommand("get_entries", (c) => p.reply(c, value));
          await p.connection.readHistory(request, request.cwd);
          expect(stamps(p)).toHaveLength(mode === "changed response" ? 2 : 1);
          await expect(p.connection.forkSession({ ...request, ...point(turnId) })).rejects.toThrow("selected branch");
          expect(p.received.some((c) => c.type === "fork" || c.type === "switch_session")).toBe(false);
        });

      it.skipIf(process.platform === "win32")("proves a cold cut before activating, then checks ownership again", async () => {
        const p = peer();
        const cwd = await realpath(await temporaryDirectory("omp-durable-cut-"));
        const file = (id: string) => join(cwd, "2026-12-31T09-01-03-000Z_" + id + ".jsonl");
        const sessionId = file(id);
        const request = { sessionId, cwd, mcpServers: [] };
        const header = { type: "session", version: 3, id, cwd };
        await writeFile(sessionId, [header, ...full].map((row) => JSON.stringify(row)).join("\n") + "\n");
        p.state.sessionId = id.replace(/^0/, "1");
        p.state.sessionFile = file(p.state.sessionId);
        p.onCommand("get_state", (c) => p.reply(c, { ...p.state, isSettled: true }));
        await p.connection.readHistory(request, cwd);
        const [turnId] = stamps(p);
        await expect(p.connection.forkSession({ ...request, ...point("omp-v1-" + "0".repeat(64)) })).rejects.toThrow("branch");
        expect(p.received.every((c) => c.type === "get_state")).toBe(true);
        p.onCommand("get_session_lease", (c) => p.reply(c, { held: [], unknown: [] }));
        p.onSessionChange((c) => {
          p.state.sessionId = id;
          p.state.sessionFile = sessionId;
          p.reply(c, { cancelled: false });
        });
        p.onCommand("get_entries", (c) => p.reply(c, { entries: full, leafId: "u1" }));
        await expect(p.connection.forkSession({ ...request, ...point(turnId) })).rejects.toThrow("branch");
        expect(p.received.some((c) => c.type === "fork")).toBe(false);
      });

      it("rejects a fork that silently changes only the public assistant phase", async () => {
        const { p, source, request } = await prepared();
        await p.connection.readHistory(request, request.cwd);
        const [turnId] = stamps(p);
        p.onCommand("get_entries", (c) => {
          const phase = p.state.sessionFile === source ? "commentary" : "final_answer";
          p.reply(c, { entries: [first[0], message("a1", "u1", {
            ...answer, ...phaseMessage([phasedText(phase, "first reply")]),
          })], leafId: "a1" });
        });
        await p.connection.readHistory(request, request.cwd);
        expect(stamps(p)).toEqual([turnId, turnId]);
        await expect(p.connection.forkSession({ ...request, ...point(turnId) })).rejects.toThrow("history");
        expect(p.received.find((c) => c.type === "fork")).toMatchObject({ entryId: "a1" });
      });

      it.each(["extra", "short", "replaced", "same native ID", "drift", "lost source"])(
        "rejects a %s cut instead of advertising an unverified fork", async (mode) => {
          const { p, source, fork, request } = await prepared();
          await p.connection.readHistory(request, request.cwd);
          const [turnId] = stamps(p);
          let firstRead = true;
          p.onCommand("get_entries", (c) => {
            const readingSource = p.state.sessionFile === source;
            if (readingSource && !firstRead && mode === "drift") p.state.sessionId = "replaced";
            const records = readingSource ?
              (mode === "lost source" && !firstRead ? { entries: first, leafId: "u1" } : second) :
              mode === "extra" ? second : mode === "short" ? { entries: first, leafId: "u1" } :
              mode === "replaced" ? { entries: [first[0], message("a1", "u1", { ...answer, content: "changed" })], leafId: "a1" } :
              copied;
            firstRead = false;
            p.reply(c, records);
          });
          if (mode === "same native ID") p.onCommand("fork", (c) => {
            p.state.sessionFile = fork;
            p.reply(c, { cancelled: false });
          });
          await expect(p.connection.forkSession({ ...request, ...point(turnId) })).rejects.toThrow();
          if (mode === "drift" || mode === "lost source") expect(p.received.some((c) => c.type === "fork")).toBe(false);
          await expect(p.connection.prompt({ sessionId: fork, prompt: [] })).rejects.toThrow("identity");
        });

      it.each([null, false, {}, { version: 2 }, { version: 1, turnId: "msg-2" }, { version: 1, turnId: "" },
        { version: 1, turnId: null }, { version: 1, unknown: true }])("rejects a malformed cut %# without any activation", async (forkAtTurn) => {
        const { p, request } = await fixture();
        await expect(p.connection.forkSession({ ...request, _meta: { lody: { forkAtTurn } } })).rejects.toThrow("forkAtTurn");
        expect(p.received).toEqual([]);
      });
    });

    it("snapshots the exact idle owner without reopening the source and retires the old identity", async () => {
      const { p, source, fork, request } = await fixture();
      await p.connection.newSession(request);
      p.onSessionChange(() => { throw new Error("unexpected activation"); });
      expect((await p.connection.forkSession(request)).sessionId).toBe(fork);
      const prompt = [{ type: "text" as const, text: "continue" }];
      await expect(p.connection.prompt({ sessionId: source, prompt })).rejects.toThrow("identity");
      await expect(p.connection.prompt({ sessionId: fork, prompt })).resolves.toEqual({ stopReason: "end_turn" });
    });

    it("rejects native identity drift before a same-path fork", async () => {
      const { p, request } = await fixture();
      await p.connection.newSession(request);
      p.state.sessionId = "different";
      await expect(p.connection.forkSession(request)).rejects.toThrow("different session");
      expect(p.received.some((frame) => frame.type === "fork")).toBe(false);
    });

    it.each(["held", "unknown", "invalid", "refused", "wrong command", "wrong success", "missing command"])("does not activate a source with a %s lease response", async (mode) => {
      const { p, request, source } = await fixture();
      p.onCommand("get_session_lease", (command) => {
        if (mode === "wrong success" || mode === "missing command") {
          p.emit({ type: "response", id: command.id, success: true,
            command: mode === "wrong success" ? "other" : undefined, data: { held: [], unknown: [] } });
        } else if (mode === "refused" || mode === "wrong command") {
          p.emit({ type: "response", id: command.id, success: false,
            command: mode === "refused" ? command.type : "other",
            error: mode === "refused" ? "private" : "Unknown command: get_session_lease" });
        } else p.reply(command, mode === "invalid" ? {} : { held: [], unknown: [], [mode]: [id] });
      });
      await expect(p.connection.forkSession(request)).rejects.toThrow(/ownership|command failed/);
      expect(p.received).toEqual([{ id: expect.any(String), type: "get_session_lease", sessionIds: [id] }]);
      expect(p.state.sessionFile).toBe(source);
    });

    it.each(["free", "unsupported", "raced"])("still requires an exact switch after a %s probe", async (mode) => {
      const { p, request, fork } = await fixture();
      p.onCommand("get_session_lease", (command) => {
        if (mode === "unsupported") p.emit({ type: "response", id: command.id, command: command.type,
          success: false, error: "Unknown command: get_session_lease" });
        else p.reply(command, { held: [], unknown: [] });
      });
      p.onSessionChange((command) => {
        if (mode === "raced") p.state.sessionFile = join(tmpdir(), "different.jsonl");
        p.reply(command, { cancelled: false });
      });
      if (mode === "raced") await expect(p.connection.forkSession(request)).rejects.toThrow("different session");
      else expect((await p.connection.forkSession(request)).sessionId).toBe(fork);
    });
  });

  it("rejects a legacy terminal agent error", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    p.onCommand("prompt", (command) => {
      p.emit({ type: "response", id: command.id, command: "prompt", success: true });
      p.emit({
        type: "agent_end",
        isTerminal: true,
        messages: [{ role: "assistant", stopReason: "error", errorMessage: "synthetic legacy provider failure" }],
      });
    });
    await expect(p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "fail" }] }))
      .rejects.toThrow("OMP prompt failed");
  });
  describe("014 post-local identity", () => {
    function observe<T>(promise: Promise<T>) {
      return promise.then(
        (value) => ({ kind: "resolved" as const, value }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      );
    }

    function statsReply(p: Peer, command: Record<string, unknown>, sessionFile: string) {
      p.emit({ type: "response", id: command.id, command: "get_session_stats", success: true, data: {
        sessionFile, tokens: { input: 9_000_000, output: 8_000_000 }, cost: 7_000_000,
        credits: 6_000_000, contextUsage: { tokens: 5_000_000 },
      } });
    }

    function normalAgent(p: Peer, usageInput?: number) {
      p.onCommand("prompt", (command) => {
        p.emitBatch([
          { type: "response", id: command.id, command: "prompt", success: true, data: { agentInvoked: true } },
          ...(usageInput === undefined ? [] : [{
            type: "message_end", messageId: `normal-${String(command.id)}`, message: {
              role: "assistant", provider: "fixture", model: "model",
              usage: { input: usageInput, output: 1, cacheRead: 0, cacheWrite: 0 },
            },
          }]),
          { type: "prompt_result", id: command.id, agentInvoked: true, status: "completed", sessionSettled: true },
        ]);
      });
    }

    async function identityPeer() {
      const p = peer();
      const cwd = await temporaryDirectory("omp-local-identity-");
      const source = join(cwd, "A.jsonl");
      const target = join(cwd, "B.jsonl");
      await writeFile(source, '{"type":"session","id":"native-omp-session"}\n');
      p.state.sessionFile = source;
      p.onCommand("get_session_stats", (command) => { statsReply(p, command, source); });
      const session = await p.connection.newSession({ cwd, mcpServers: [] });
      const request = { sessionId: session.sessionId, prompt: [{ type: "text" as const, text: "local operation" }] };
      return { p, cwd, source, target, request };
    }

    it.each([
      { label: "legacy ACK", carrier: "ACK", current: false },
      { label: "current ACK", carrier: "ACK", current: true },
      { label: "legacy result", carrier: "result", current: false },
      { label: "current result", carrier: "result", current: true },
    ])("rejects moved native file after $label without dispatching old A", async ({ carrier, current }) => {
      const { p, source, target, request } = await identityPeer();
      const nativeId = p.state.sessionId;
      let command: Record<string, unknown> | undefined;
      p.onCommand("prompt", (value) => { command = value; });
      // The stats identity is fixture-owned B, never copied from the query or ACP request.
      p.onCommand("get_session_stats", (query) => { statsReply(p, query, target); });
      const start = p.received.length;
      const outcome = observe(p.connection.prompt(request));
      try {
        await setImmediate();
        if (!command) throw new Error("Native prompt was not dispatched");
        await rename(source, target);
        p.state.sessionFile = target;
        const local = { agentInvoked: false, ...(current ? { status: "completed", sessionSettled: true } : {}) };
        p.emitBatch([
          { type: "response", id: command.id, command: "prompt", success: true,
            data: carrier === "ACK" ? local : {} },
          ...(carrier === "result" ? [{ type: "prompt_result", id: command.id, ...local }] : []),
        ]);
        await expect(outcome).resolves.toEqual({ kind: "rejected", error: expect.any(Error) });
        expect(p.state.sessionId).toBe(nativeId);
        expect(p.received.slice(start).map((frame) => frame.type)).toEqual(["prompt", "get_session_stats"]);
        const commandsBefore = p.received.slice();
        await expect(p.connection.prompt(request)).rejects.toBeInstanceOf(Error);
        expect(p.received).toEqual(commandsBefore);
        expect(p.failures).toEqual([]);
        expect(p.usages).toEqual([]);
      } finally {
        p.close();
        await outcome;
      }
    });

    it.each([true, false])("keeps settlement in the ACK batch (second result=%s)", async (alsoResult) => {
      const { p, source, request } = await identityPeer();
      let query: Record<string, unknown> | undefined;
      const markers: string[] = [];
      p.onCommand("get_session_stats", (command) => { query = command; });
      p.host.update = async (notification) => {
        const update = notification.update;
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          markers.push(update.content.text);
        }
      };
      p.onCommand("prompt", (command) => {
        const local = { agentInvoked: false, status: "completed", sessionSettled: false };
        p.emitBatch([
          { type: "response", id: command.id, command: "prompt", success: true, data: local },
          ...(alsoResult ? [{ type: "prompt_result", id: command.id, ...local }] : []),
          { type: "session_settled" },
          { type: "message_update", messageId: "same-chunk-settle",
            assistantMessageEvent: { type: "text_delta", delta: "settled-read" } },
        ]);
      });
      let completed = false;
      const outcome = observe(p.connection.prompt(request)).then((value) => { completed = true; return value; });
      try {
        await setImmediate();
        if (!query) throw new Error("Same-chunk settlement did not start the identity probe");
        expect(markers).toEqual(["settled-read"]);
        expect(completed).toBe(false);
        p.emitBatch([
          { type: "response", id: query.id, command: "get_session_stats", success: true, data: { sessionFile: source } },
          { type: "message_update", messageId: "same-chunk-settle",
            assistantMessageEvent: { type: "text_delta", delta: "probe-reply-read" } },
        ]);
        await setImmediate();
        expect(markers).toEqual(["settled-read", "probe-reply-read"]);
        // Fail on an observable still-held operation, not on awaiting its timeout.
        expect(completed).toBe(true);
        await expect(outcome).resolves.toEqual({ kind: "resolved", value: { stopReason: "end_turn" } });
        await expect(p.connection.cancel({ sessionId: request.sessionId })).resolves.toBeUndefined();
        expect(p.received.some((command) => command.type === "abort")).toBe(false);
        normalAgent(p);
        await expect(p.connection.prompt(request)).resolves.toEqual({ stopReason: "end_turn" });
        expect(p.received.filter((command) => command.type === "get_session_stats")).toHaveLength(1);
      } finally {
        p.close();
        await outcome;
      }
    });

    it.each(["error", "aborted"].flatMap((stopReason) => [
      { stopReason, alsoResult: true }, { stopReason, alsoResult: false },
    ]))("preserves root $stopReason within a local ACK batch (second result=$alsoResult)", async ({ stopReason, alsoResult }) => {
      const { p, source, request } = await identityPeer();
      let query: Record<string, unknown> | undefined;
      p.onCommand("get_session_stats", (command) => { query = command; });
      p.onCommand("prompt", (command) => {
        p.emitBatch([
          { type: "response", id: command.id, command: "prompt", success: true,
            data: { agentInvoked: false, status: "completed", sessionSettled: alsoResult } },
          ...(alsoResult ? [{ type: "prompt_result", id: command.id, agentInvoked: false,
            status: "completed", sessionSettled: false }] : []),
          { type: "agent_end", yielded: true, messages: [{ role: "assistant", stopReason }] },
          { type: "session_settled" },
        ]);
      });
      const outcome = observe(p.connection.prompt(request));
      let cancellation: Promise<unknown> | undefined;
      try {
        await setImmediate();
        if (!query) throw new Error("Settled root outcome did not start its identity query");
        cancellation = observe(p.connection.cancel({ sessionId: request.sessionId }));
        await setImmediate();
        expect(p.received.some((command) => command.type === "abort")).toBe(false);
        statsReply(p, query, source);
        await expect(outcome).resolves.toEqual(stopReason === "error"
          ? { kind: "rejected", error: expect.any(Error) }
          : { kind: "resolved", value: { stopReason: "cancelled" } });
        await expect(cancellation).resolves.toEqual(stopReason === "error"
          ? { kind: "rejected", error: expect.any(Error) }
          : { kind: "resolved", value: undefined });
        normalAgent(p);
        await expect(p.connection.prompt(request)).resolves.toEqual({ stopReason: "end_turn" });
        expect(p.received.filter((command) => command.type === "get_session_stats")).toHaveLength(1);
      } finally {
        p.close();
        await Promise.all([outcome, cancellation]);
      }
    });

    it.each(["error", "aborted", "completed"])("applies a current %s ACK before later frames in the same read", async (status) => {
      const { p, request } = await identityPeer();
      p.onCommand("prompt", (command) => p.emitBatch([
        { type: "response", id: command.id, command: "prompt", success: true,
          data: { agentInvoked: false, status, sessionSettled: false } },
        // Once current settlement is known, legacy ends no longer carry status.
        ...(status === "completed" ? [{ type: "agent_end", messages: [{ role: "assistant", stopReason: "aborted" }] }] : []),
        { type: "prompt_result", id: command.id, agentInvoked: false, status: "completed", sessionSettled: true },
      ]));
      const result = p.connection.prompt(request);
      if (status === "error") await expect(result).rejects.toThrow("OMP prompt failed");
      else await expect(result).resolves.toEqual({ stopReason: status === "aborted" ? "cancelled" : "end_turn" });
    });

    it("retains an earlier empty legacy stop when abort and local acknowledgements arrive together", async () => {
      const { p, request } = await identityPeer();
      const sent = Promise.withResolvers<Record<string, unknown>>();
      p.onCommand("prompt", sent.resolve);
      const pending = p.connection.prompt(request);
      const command = await sent.promise;
      p.onCommand("abort", (abort) => p.emitBatch([
        { type: "agent_end", messages: [] },
        { type: "response", id: abort.id, command: "abort", success: true },
        { type: "response", id: command.id, command: "prompt", success: true,
          data: { agentInvoked: false, status: "completed", sessionSettled: true } },
      ]));
      await p.connection.cancel({ sessionId: request.sessionId });
      await expect(pending).resolves.toEqual({ stopReason: "cancelled" });
    });

    it("checks identity only after an unsettled local ACK supersedes an early legacy end", async () => {
      const { p, request, target } = await identityPeer();
      const wire = Promise.withResolvers<Record<string, unknown>>();
      p.onCommand("prompt", wire.resolve);
      const pending = observe(p.connection.prompt(request));
      const command = await wire.promise;
      p.emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] });
      await setImmediate();
      p.reply(command, { agentInvoked: false, status: "completed", sessionSettled: false });
      await setImmediate();
      expect(p.received.some((c) => c.type === "get_session_stats")).toBe(false);
      p.onCommand("get_session_stats", (c) => statsReply(p, c, target));
      p.emit({ type: "session_settled" });
      expect(await pending).toMatchObject({ kind: "rejected" });
      await expect(p.connection.prompt(request)).rejects.toThrow("session identity");
    });

    it("keeps same-file help successful and ignores stats accounting without changing usage scope", async () => {
      const { p, request } = await identityPeer();
      normalAgent(p, 3);
      await expect(p.connection.prompt(request)).resolves.toEqual({ stopReason: "end_turn" });
      const beforeUsage = p.usages.slice();
      const scope = p.usages.at(-1)?._meta?.lody?.usageScopeId;
      expect(scope).toBeDefined();
      p.onCommand("prompt", (command) => {
        p.emit({ type: "response", id: command.id, command: "prompt", success: true, data: { agentInvoked: false } });
      });
      await expect(p.connection.prompt({
        ...request, prompt: [{ type: "text", text: "/help" }],
      })).resolves.toEqual({ stopReason: "end_turn" });
      expect(p.received.filter((frame) => frame.type === "get_session_stats")).toHaveLength(1);
      expect(p.usages).toEqual(beforeUsage);
      normalAgent(p, 5);
      await expect(p.connection.prompt(request)).resolves.toEqual({ stopReason: "end_turn" });
      expect(p.usages.at(-1)?._meta?.lody?.usageScopeId).toBe(scope);
      expect(p.usages.at(-1)?.sessionId).toBe(request.sessionId);
      expect(p.received.filter((frame) => frame.type === "get_session_stats")).toHaveLength(1);
    });

    it.each([true, false].flatMap((legacy) => [{ legacy, success: true }, { legacy, success: false }]))(
      "rejects identity drift between a local result and its ACK (legacy=$legacy, success=$success)",
      async ({ legacy, success }) => {
        const { p, request, target } = await identityPeer();
        const wire = Promise.withResolvers<Record<string, unknown>>();
        p.onCommand("prompt", wire.resolve);
        const pending = observe(p.connection.prompt(request));
        const command = await wire.promise;
        const local = { agentInvoked: false, ...(legacy ? {} : { status: "completed", sessionSettled: true }) };
        p.emit({ type: "prompt_result", id: command.id, ...local });
        await setImmediate();
        p.onCommand("get_session_stats", (c) => statsReply(p, c, target));
        p.emit({ type: "response", command: "prompt", id: command.id, success, data: local });
        expect(await pending).toMatchObject({ kind: "rejected" });
        normalAgent(p);
        await expect(p.connection.prompt(request)).rejects.toThrow("session identity");
        expect(p.received.filter((c) => c.type === "prompt")).toEqual([command]);
      },
    );

    it.each(["text rejection", "image rejection", "local error ACK", "local error result"] as const)(
      "preserves same-file %s and allows the next ordinary prompt",
      async (mode) => {
        const { p, request } = await identityPeer();
        p.onCommand("prompt", (command) => {
          if (mode === "text rejection" || mode === "image rejection") {
            p.emit({ type: "response", id: command.id, command: "prompt", success: false, error: "private-provider-failure" });
          } else {
            const local = { agentInvoked: false, status: "error", sessionSettled: true };
            p.emitBatch([
              { type: "response", id: command.id, command: "prompt", success: true,
                data: mode === "local error ACK" ? local : {} },
              ...(mode === "local error result" ? [{ type: "prompt_result", id: command.id, ...local }] : []),
            ]);
          }
        });
        const prompt: acp.ContentBlock[] = mode === "image rejection"
          ? [{ type: "image", data: "AAEC", mimeType: "image/x-fixture" }]
          : request.prompt;
        const outcome = await observe(p.connection.prompt({ ...request, prompt }));
        expect(outcome).toEqual({ kind: "rejected", error: expect.any(Error) });
        expect(p.received.filter((frame) => frame.type === "get_session_stats")).toHaveLength(1);
        expect(p.failures).toEqual([]);
        normalAgent(p);
        await expect(p.connection.prompt(request)).resolves.toEqual({ stopReason: "end_turn" });
        expect(p.received.filter((frame) => frame.type === "get_session_stats")).toHaveLength(1);
      },
    );

    it.each([
      { label: "missing file", data: {}, localStatus: "completed" },
      { label: "empty file", data: { sessionFile: "" }, localStatus: "completed" },
      { label: "non-string file", data: { sessionFile: 42 }, localStatus: "error" },
      { label: "malformed stats", data: null, localStatus: "completed" },
      { label: "unsupported stats", data: undefined, localStatus: "error" },
    ])("invalidates identity for $label without adopting or restoring a session", async ({ data, localStatus }) => {
      const { p, source, request } = await identityPeer();
      p.onCommand("get_session_stats", (command) => {
        p.emit({ type: "response", id: command.id, command: "get_session_stats", success: data !== undefined,
          data, error: "private-stats-diagnostic" });
      });
      p.onCommand("prompt", (command) => {
        p.emitBatch([
          { type: "response", id: command.id, command: "prompt", success: true },
          { type: "prompt_result", id: command.id, agentInvoked: false, status: localStatus, sessionSettled: true },
        ]);
      });
      const start = p.received.length;
      const outcome = await observe(p.connection.prompt(request));
      expect(outcome).toEqual({ kind: "rejected", error: expect.any(Error) });
      if (outcome.kind === "rejected") {
        expect(String(outcome.error)).not.toContain(source);
        expect(String(outcome.error)).not.toContain("private-stats");
      }
      expect(p.received.slice(start).map((command) => command.type)).toEqual(["prompt", "get_session_stats"]);
      const commandsBefore = p.received.slice();
      await expect(p.connection.prompt(request)).rejects.toBeInstanceOf(Error);
      expect(p.received).toEqual(commandsBefore);
      expect(p.failures).toEqual([]);
    });

    it("compares the raw file exactly and recovers only through explicit session preparation", async () => {
      const { p, cwd, source, request } = await identityPeer();
      p.onCommand("get_session_stats", (command) => { statsReply(p, command, ` ${source}`); });
      p.onCommand("prompt", (command) => {
        p.emit({ type: "response", id: command.id, command: "prompt", success: true, data: { agentInvoked: false } });
      });
      await expect(observe(p.connection.prompt(request))).resolves.toEqual({ kind: "rejected", error: expect.any(Error) });
      await expect(p.connection.prompt(request)).rejects.toBeInstanceOf(Error);
      p.onCommand("get_session_stats", (command) => { statsReply(p, command, source); });
      const prepared = await p.connection.newSession({ cwd, mcpServers: [] });
      expect(prepared.sessionId).toBe(source);
      normalAgent(p);
      await expect(p.connection.prompt(request)).resolves.toEqual({ stopReason: "end_turn" });
    });

    it("waits for current settlement before probing and blocks all admissions during the query", async () => {
      const { p, cwd, source, request } = await identityPeer();
      let query: Record<string, unknown> | undefined;
      p.onCommand("get_session_stats", (command) => { query = command; });
      p.onCommand("prompt", (command) => {
        const local = { agentInvoked: false, status: "completed", sessionSettled: false };
        p.emitBatch([
          { type: "response", id: command.id, command: "prompt", success: true, data: local },
          { type: "prompt_result", id: command.id, ...local },
        ]);
      });
      let completed = false;
      const outcome = observe(p.connection.prompt(request)).then((value) => { completed = true; return value; });
      try {
        await setImmediate();
        expect(completed).toBe(false);
        expect(query).toBeUndefined();
        p.emit({ type: "session_settled" });
        await setImmediate();
        if (!query) throw new Error("Post-local identity query was not dispatched at settlement");
        expect(completed).toBe(false);
        const commandsBefore = p.received.slice();
        await expect(p.connection.prompt(request)).rejects.toBeInstanceOf(Error);
        await expect(p.connection.newSession({ cwd, mcpServers: [] })).rejects.toBeInstanceOf(Error);
        await expect(p.connection.loadSession({ cwd, mcpServers: [], sessionId: source })).rejects.toBeInstanceOf(Error);
        await expect(p.connection.resumeSession({ cwd, mcpServers: [], sessionId: source })).rejects.toBeInstanceOf(Error);
        await expect(p.connection.forkSession({ cwd, mcpServers: [], sessionId: source })).rejects.toBeInstanceOf(Error);
        expect(p.received).toEqual(commandsBefore);
        statsReply(p, query, source);
        await expect(outcome).resolves.toEqual({ kind: "resolved", value: { stopReason: "end_turn" } });
        expect(p.received.filter((command) => command.type === "get_session_stats")).toHaveLength(1);
      } finally {
        p.close();
        await outcome;
      }
    });

    it("preserves stable notification drain and late-cancel settlement while the query is pending", async () => {
      const { p, source, request } = await identityPeer();
      let query: Record<string, unknown> | undefined;
      p.onCommand("get_session_stats", (command) => { query = command; });
      const drain = Promise.withResolvers<void>();
      const delivered: string[] = [];
      p.host.update = async (notification) => {
        await drain.promise;
        const update = notification.update;
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          delivered.push(update.content.text);
        }
      };
      p.onCommand("prompt", (command) => {
        p.emitBatch([
          { type: "response", id: command.id, command: "prompt", success: true },
          { type: "message_update", messageId: "local-drain", assistantMessageEvent: { type: "text_delta", delta: "first" } },
          { type: "prompt_result", id: command.id, agentInvoked: false, status: "completed", sessionSettled: true },
        ]);
      });
      let completed = false;
      const outcome = observe(p.connection.prompt(request)).then((value) => { completed = true; return value; });
      let cancellation: Promise<unknown> | undefined;
      try {
        await setImmediate();
        if (!query) throw new Error("Post-local identity query did not start before notification drain");
        cancellation = observe(p.connection.cancel({ sessionId: request.sessionId }));
        expect(p.received.some((command) => command.type === "abort")).toBe(false);
        statsReply(p, query, source);
        p.emit({ type: "message_update", messageId: "local-drain",
          assistantMessageEvent: { type: "text_delta", delta: "late" } });
        await setImmediate();
        expect(completed).toBe(false);
        expect(delivered).toEqual([]);
        drain.resolve(undefined);
        await expect(outcome).resolves.toEqual({ kind: "resolved", value: { stopReason: "end_turn" } });
        await expect(cancellation).resolves.toEqual({ kind: "resolved", value: undefined });
        expect(delivered).toEqual(["first", "late"]);
        expect(p.received.filter((command) => command.type === "get_session_stats")).toHaveLength(1);
      } finally {
        drain.resolve(undefined);
        p.close();
        await Promise.all([outcome, cancellation]);
      }
    });

    it("keeps a legacy local query behind the original abort ACK barrier without inventing cancelled", async () => {
      const { p, source, request } = await identityPeer();
      let query: Record<string, unknown> | undefined;
      let abort: Record<string, unknown> | undefined;
      p.onCommand("get_session_stats", (command) => { query = command; });
      p.onCommand("abort", (command) => { abort = command; });
      p.onCommand("prompt", (command) => {
        p.emit({ type: "response", id: command.id, command: "prompt", success: true, data: { agentInvoked: false } });
      });
      let completed = false;
      const outcome = observe(p.connection.prompt(request)).then((value) => { completed = true; return value; });
      let cancellation: Promise<unknown> | undefined;
      try {
        await setImmediate();
        if (!query) throw new Error("Legacy local query was not dispatched");
        cancellation = observe(p.connection.cancel({ sessionId: request.sessionId }));
        await setImmediate();
        if (!abort) throw new Error("Legacy cancellation did not dispatch abort");
        statsReply(p, query, source);
        await setImmediate();
        expect(completed).toBe(false);
        p.emit({ type: "response", id: abort.id, command: "abort", success: true });
        await expect(outcome).resolves.toEqual({ kind: "resolved", value: { stopReason: "end_turn" } });
        await expect(cancellation).resolves.toEqual({ kind: "resolved", value: undefined });
        expect(p.received.filter((command) => command.type === "get_session_stats")).toHaveLength(1);
      } finally {
        p.close();
        await Promise.all([outcome, cancellation]);
      }
    });

    it.each([true, false])("rejects proof from before a late settlement requirement (legacy ACK=%s)", async (legacy) => {
      const { p, request, source, target } = await identityPeer();
      const queried = Promise.withResolvers<Record<string, unknown>>();
      p.onCommand("get_session_stats", queried.resolve);
      p.onCommand("prompt", (command) => p.reply(command, legacy ? { agentInvoked: false }
        : { agentInvoked: false, status: "completed", sessionSettled: true }));
      const outcome = observe(p.connection.prompt(request));
      const query = await queried.promise;
      const id = p.received.find((command) => command.type === "prompt")!.id;
      p.emitBatch([
        { type: "prompt_result", id, agentInvoked: false, status: "completed", sessionSettled: false },
        { type: "response", id: query.id, command: "get_session_stats", success: true, data: { sessionFile: source } },
      ]);
      await setImmediate();
      await expect(p.connection.prompt(request)).rejects.toThrow("work is still active");
      p.state.sessionFile = target;
      p.emit({ type: "session_settled", sessionFile: source });
      expect(await outcome).toMatchObject({ kind: "rejected" });
      await expect(p.connection.prompt(request)).rejects.toThrow("session identity");
      expect(p.received.filter((command) => command.type === "get_session_stats")).toHaveLength(1);
    });

    it("retains a late current false error result after command rejection without a second query", async () => {
      const { p, source, request } = await identityPeer();
      let query: Record<string, unknown> | undefined;
      let command: Record<string, unknown> | undefined;
      p.onCommand("get_session_stats", (value) => { query = value; });
      p.onCommand("prompt", (value) => {
        command = value;
        p.emit({ type: "response", id: value.id, command: "prompt", success: false, error: "private-local-failure" });
      });
      let completed = false;
      const outcome = observe(p.connection.prompt(request)).then((value) => { completed = true; return value; });
      try {
        await setImmediate();
        if (!query || !command) throw new Error("Command failure did not reach its conditional identity query");
        p.emit({ type: "prompt_result", id: command.id, agentInvoked: false, status: "error", sessionSettled: false });
        await setImmediate();
        statsReply(p, query, source);
        await setImmediate();
        expect(completed).toBe(false);
        p.emit({ type: "session_settled" });
        await expect(outcome).resolves.toEqual({ kind: "rejected", error: expect.any(Error) });
        expect(p.received.filter((value) => value.type === "get_session_stats")).toHaveLength(1);
        normalAgent(p);
        await expect(p.connection.prompt(request)).resolves.toEqual({ stopReason: "end_turn" });
      } finally {
        p.close();
        await outcome;
      }
    });

    it.each(["EOF", "notification failure"] as const)("does not revive identity from a query after %s", async (failure) => {
      const { p, source, request } = await identityPeer();
      let query: Record<string, unknown> | undefined;
      p.onCommand("get_session_stats", (command) => { query = command; });
      p.onCommand("prompt", (command) => {
        p.emit({ type: "response", id: command.id, command: "prompt", success: true, data: { agentInvoked: false } });
      });
      const outcome = observe(p.connection.prompt(request));
      try {
        await setImmediate();
        if (!query) throw new Error("Local identity query was not pending at failure");
        if (failure === "EOF") {
          // EOF rejects the pending query; its continuation must not restore the active or A.
          p.close();
        } else {
          p.host.update = async () => { throw new Error("private-notification-failure"); };
          p.emit({ type: "message_update", messageId: "query-failure", assistantMessageEvent: { type: "text_delta", delta: "fail" } });
          await setImmediate();
          statsReply(p, query, source);
        }
        await expect(outcome).resolves.toEqual({ kind: "rejected", error: expect.any(Error) });
        await setImmediate();
        const commandsBefore = p.received.slice();
        await expect(p.connection.prompt(request)).rejects.toBeInstanceOf(Error);
        expect(p.received).toEqual(commandsBefore);
        expect(p.failures).not.toEqual([]);
      } finally {
        p.close();
        await outcome;
      }
    });

    it.each([true, undefined, "false"])("does not probe normal outcomes with non-local marker %s", async (marker) => {
      const { p, request } = await identityPeer();
      p.onCommand("prompt", (command) => {
        p.emitBatch([
          { type: "response", id: command.id, command: "prompt", success: true, data: { agentInvoked: true } },
          { type: "prompt_result", id: "another-prompt", agentInvoked: false, status: "completed", sessionSettled: true },
          { type: "prompt_result", id: command.id, agentInvoked: marker, status: "completed", sessionSettled: true },
        ]);
      });
      await expect(p.connection.prompt(request)).resolves.toEqual({ stopReason: "end_turn" });
      expect(p.received.some((command) => command.type === "get_session_stats")).toBe(false);
    });
  });

  it("rejects a local result that also carries a current error status", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    p.onCommand("prompt", (command) => {
      p.emit({ type: "response", id: command.id, command: "prompt", success: true });
      p.emit({
        type: "prompt_result",
        id: command.id,
        agentInvoked: false,
        status: "error",
        sessionSettled: true,
        error: { message: "local provider failure" },
      });
    });
    await expect(p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "fail" }] }))
      .rejects.toThrow("OMP prompt failed");
  });
  it("waits for session settlement when a local result carries current fields", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const usageSeen = Promise.withResolvers<void>();
    p.host.usage = () => {
      usageSeen.resolve(undefined);
    };
    p.onCommand("prompt", (command) => {
      p.emit({ type: "response", id: command.id, command: "prompt", success: true });
      p.emit({ type: "prompt_result", id: command.id, agentInvoked: false, status: "completed", sessionSettled: false });
      p.emit({
        type: "message_end",
        messageId: "local-message",
        message: {
          role: "assistant",
          provider: "fixture",
          model: "model",
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        },
      });
    });
    const request = { sessionId: session.sessionId, prompt: [{ type: "text" as const, text: "local" }] };
    const prompt = p.connection.prompt(request);
    await usageSeen.promise;
    await expect(p.connection.prompt(request)).rejects.toThrow("active");
    p.emit({ type: "session_settled" });
    await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
  });
  it("waits for queued notifications before resolving the terminal prompt", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const gate = Promise.withResolvers<void>();
    const updateStarted = Promise.withResolvers<void>();
    p.host.update = async (notification) => {
      updateStarted.resolve(undefined);
      await gate.promise;
      p.updates.push(notification);
    };
    let settled = false;
    const prompt = p.connection.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "ordered" }],
    });
    void prompt.then(() => {
      settled = true;
    });
    await updateStarted.promise;
    expect(settled).toBe(false);
    expect(p.updates).toHaveLength(0);
    gate.resolve(undefined);
    await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
    expect(p.updates).toHaveLength(1);
  });
  it.each([
    ["text-reject", true, false],
    ["text-reject", false, false],
    ["usage-reject", true, false],
    ["usage-reject", false, false],
    ["text-throw", true, false],
    ["text-throw", false, false],
    ["text-reject", true, true],
    ["usage-reject", true, true],
  ] as const)("fails promptly after %s (ACK: %s, terminal queued: %s)", async (mode, acknowledge, terminal) => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const delivered: string[] = [];
    const failNotification = () => {
      started.resolve();
      if (mode === "text-throw") throw "synthetic-private-notification-error";
      return gate.promise;
    };
    p.host.update = (notification) => {
      const update = notification.update;
      if (update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text") {
        throw new Error("Expected text notification");
      }
      const text = update.content.text;
      if (text === "fail") return failNotification();
      delivered.push(text);
      return Promise.resolve();
    };
    p.host.usage = () => {
      if (mode === "usage-reject") return failNotification();
      delivered.push("usage");
    };
    p.onCommand("prompt", (command) => {
      p.emitBatch([
        ...(acknowledge ? [{ type: "response", id: command.id, command: "prompt", success: true }] : []),
        { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "first" } },
        ...(mode === "usage-reject" ? [] : [
          { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "fail" } },
        ]),
        {
          type: "message_end",
          messageId: "usage-1",
          message: {
            role: "assistant", provider: "fixture", model: "model",
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
          },
        },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "after failure" } },
        ...(terminal ? [{ type: "prompt_result", id: command.id, status: "completed", sessionSettled: true }] : []),
      ]);
    });
    let outcome = "pending";
    let rejection: Error | undefined;
    const prompt = p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "fail" }] });
    const observed = prompt.then(
      () => { outcome = "resolved"; },
      (error: Error) => { rejection = error; outcome = "rejected"; },
    );
    await started.promise;
    if (mode !== "text-throw") {
      expect(outcome).toBe("pending");
      expect(p.failures).toEqual([]);
      gate.reject(new Error("synthetic-private-notification-error"));
    }
    await observed;
    expect(outcome).toBe("rejected");
    expect(rejection?.message).not.toContain("synthetic-private");
    expect(p.failures).toHaveLength(1);
    expect(p.failures[0]?.message).not.toContain("synthetic-private");
    expect(delivered).toEqual(["first"]);
    const commandsBefore = p.received.length;
    await expect(p.connection.newSession({ cwd: "/work", mcpServers: [] })).rejects.toThrow();
    expect(p.received).toHaveLength(commandsBefore);
  });
  it("drains notifications enqueued after settlement starts before resolving", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const gate = Promise.withResolvers<void>();
    const firstStarted = Promise.withResolvers<void>();
    const order: string[] = [];
    p.host.update = async (notification) => {
      if (p.updates.length === 0) {
        firstStarted.resolve(undefined);
        await gate.promise;
      }
      p.updates.push(notification);
      order.push(`update:${(notification.update as { content?: { text?: string } }).content?.text ?? "?"}`);
    };
    p.host.usage = () => {
      order.push("usage");
    };
    p.onCommand("prompt", (command) => {
      p.emitBatch([
        { type: "response", id: command.id, command: "prompt", success: true },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "first" } },
        { type: "prompt_result", id: command.id, agentInvoked: true, status: "completed", sessionSettled: true },
      ]);
    });
    const prompt = p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "tail" }] });
    void prompt.then(() => { order.push("terminal"); });
    await firstStarted.promise;
    p.emitBatch([
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "late" } },
      { type: "message_end", messageId: "late-usage", message: {
        role: "assistant", provider: "fixture", model: "model",
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      } },
    ]);
    gate.resolve();
    await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
    expect(order).toEqual(["update:first", "update:late", "usage", "terminal"]);
  });

  it("rejects RPC agentInvoked:false when response data carries current error status", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    p.onCommand("prompt", (command) => {
      p.emit({
        type: "response",
        id: command.id,
        command: "prompt",
        success: true,
        data: { agentInvoked: false, status: "error", sessionSettled: true, error: { message: "secret" } },
      });
    });
    await expect(p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "/help" }] }))
      .rejects.toThrow("OMP prompt failed");
  });
  it("waits for settlement when RPC agentInvoked:false carries sessionSettled:false", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const received = Promise.withResolvers<void>();
    p.host.update = async () => received.resolve();
    p.onCommand("prompt", (command) => {
      p.reply(command, { agentInvoked: false, status: "completed", sessionSettled: false });
      p.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "local output" } });
    });
    const request = { sessionId: session.sessionId, prompt: [{ type: "text" as const, text: "/help" }] };
    const prompt = p.connection.prompt(request);
    await received.promise;
    await expect(p.connection.prompt(request)).rejects.toThrow("active");
    p.emit({ type: "session_settled" });
    await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
  });
  it("rejects non-string status that String() would coerce into a valid current status", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    p.onCommand("prompt", (command) => {
      p.emit({
        type: "response",
        id: command.id,
        command: "prompt",
        success: true,
        data: { agentInvoked: false, status: ["completed"], sessionSettled: true },
      });
    });
    await expect(p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "/help" }] }))
      .rejects.toThrow("OMP prompt failed");
  });

  it("waits for queued notifications before rejecting a failed prompt command", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const gate = Promise.withResolvers<void>();
    const updateStarted = Promise.withResolvers<void>();
    p.host.update = async (notification) => {
      updateStarted.resolve(undefined);
      await gate.promise;
      p.updates.push(notification);
      order.push("delivered");
    };
    const order: string[] = [];
    p.onCommand("prompt", (command) => {
      p.emitBatch([
        { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "before failure" } },
        { type: "response", id: command.id, command: "prompt", success: false, error: "synthetic RPC failure" },
      ]);
    });
    const prompt = p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "failure" }] });
    void prompt.catch(() => { order.push("rejected"); });
    await updateStarted.promise;
    await expect(p.connection.newSession({ cwd: "/work", mcpServers: [] })).rejects.toThrow("active");
    gate.resolve();
    await expect(prompt).rejects.toThrow("OMP RPC command failed");
    expect(order).toEqual(["delivered", "rejected"]);
    expect(p.updates).toHaveLength(1);
  });
  it("does not let a prompt RPC failure be overwritten by a same-batch legacy terminal", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    p.onCommand("prompt", (command) => {
      p.emitBatch([
        { type: "response", id: command.id, command: "prompt", success: false, error: "provider-secret" },
        { type: "agent_end", messages: [] },
      ]);
    });
    await expect(p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "failure race" }] }))
      .rejects.toThrow("OMP RPC command failed");
  });
  it("captures the session identity when queuing a notification", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const gate = Promise.withResolvers<void>();
    const firstUpdateStarted = Promise.withResolvers<void>();
    let updateCount = 0;
    p.host.update = async (notification) => {
      if (updateCount++ === 0) {
        firstUpdateStarted.resolve(undefined);
        await gate.promise;
      }
      p.updates.push(notification);
    };
    p.onCommand("prompt", (command) => {
      p.emitBatch([
        { type: "response", id: command.id, command: "prompt", success: true },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "first" } },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "second" } },
        { type: "prompt_result", id: command.id, agentInvoked: true, status: "completed", sessionSettled: true },
      ]);
    });
    const prompt = p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "identity" }] });
    await firstUpdateStarted.promise;
    await expect(p.connection.newSession({ cwd: "/work", mcpServers: [] })).rejects.toThrow("active");
    await expect(p.connection.loadSession({ sessionId: session.sessionId, cwd: "/work", mcpServers: [] }))
      .rejects.toThrow("active");
    await expect(p.connection.resumeSession({ sessionId: session.sessionId, cwd: "/work", mcpServers: [] }))
      .rejects.toThrow("active");
    gate.resolve(undefined);
    await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
    expect(p.updates).toHaveLength(2);
    expect(p.updates[0]?.sessionId).toBe(session.sessionId);
    expect(p.updates[1]?.sessionId).toBe(session.sessionId);
  });

  it("keeps replacement prompts blocked until native session settlement", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const delivered = Promise.withResolvers<void>();
    p.host.update = async () => { delivered.resolve(undefined); };
    p.onCommand("prompt", (command) => {
      p.emit({ type: "response", id: command.id, command: "prompt", success: true, data: {} });
      p.emit({ type: "prompt_result", id: command.id, status: "completed", sessionSettled: false });
      p.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "background result" } });
    });
    const request = { sessionId: session.sessionId, prompt: [{ type: "text" as const, text: "wait" }] };
    const prompt = p.connection.prompt(request);
    await delivered.promise;
    await expect(p.connection.prompt(request)).rejects.toThrow("active");
    p.emit({ type: "session_settled" });
    await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
  });

  it.each(["messageId", "responseId"] as const)("keeps missing usage out of the %s ledger until a measured zero arrives", async (key) => {
    const p = peer();
    const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const end = (usage: object) => ({
      type: "message_end", ...(key === "messageId" ? { messageId: "zero" } : {}),
      message: { role: "assistant", responseId: "alias", provider: "fixture", model: "meter", usage },
    });
    p.onCommand("prompt", (command) => p.emitBatch([
      { type: "response", id: command.id, command: "prompt", success: true },
      end({ ...zero, tokensMissing: true, cost: { total: 0 } }),
      end({ ...zero, tokensMissing: true, input: 99, cost: { total: 1 } }),
      end({ ...zero, tokensMissing: false, cost: {} }),
      end({ ...zero }),
      { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
    ]));
    await p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "meter" }] });
    expect(p.usages).toHaveLength(1);
    const row = p.usages[0]!.modelUsage!["fixture/meter"]!;
    expect(row).toMatchObject({ inputTokens: 0, outputTokens: 0 });
    expect(row).not.toHaveProperty("costUSD");
    expect(p.usages[0]!.delta?.usage).not.toHaveProperty("costUSD");
  });

  it("counts reasoning once when native totals already include it, keeping cache and legacy buckets intact", async () => {
    const p = peer();
    const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const end = (messageId: string, fields: object) => ({
      type: "message_end", messageId,
      message: { role: "assistant", provider: "fixture", model: messageId, usage: {
        input: 4, output: 10, reasoningTokens: 8, cacheRead: 2, cacheWrite: 1, ...fields,
      } },
    });
    p.onCommand("prompt", (command) => p.emitBatch([
      { type: "response", id: command.id, command: "prompt", success: true },
      end("included", { totalTokens: 17 }),
      end("included", { totalTokens: 17 }),
      end("separate", { totalTokens: 25 }),
      end("legacy", {}),
      end("impossible", { totalTokens: 17, reasoningTokens: 11 }),
      { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
    ]));
    await p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "usage" }] });
    expect(p.usages).toHaveLength(3);
    for (const row of [p.usages[0].usage, p.usages[0].delta?.usage, p.usages[2].modelUsage?.["fixture/included"]]) {
      expect(row).toMatchObject({
        inputTokens: 4, outputTokens: 2, reasoningOutputTokens: 8, cacheReadInputTokens: 2, cacheCreationInputTokens: 1,
      });
    }
    for (const model of ["separate", "legacy"]) {
      expect(p.usages[2].modelUsage?.["fixture/" + model]).toMatchObject({ outputTokens: 10, reasoningOutputTokens: 8 });
    }
  });

  it.each([true, false])("does not add late reasoning detail across aliases (initial total present: %s)", async (initialTotal) => {
    const p = peer();
    const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const end = (output: number, fields: object, legacy = false) => ({
      type: "message_end", ...(legacy ? {} : { messageId: "one" }),
      message: { role: "assistant", provider: "fixture", model: "meter", responseId: "alias", usage: {
        input: 0, output, totalTokens: output, cacheRead: 0, cacheWrite: 0, ...fields,
      } },
    });
    p.onCommand("prompt", (command) => p.emitBatch([
      { type: "response", id: command.id, command: "prompt", success: true },
      end(5, initialTotal ? {} : { totalTokens: undefined }),
      end(5, { reasoningTokens: 3 }),
      end(5, { reasoningTokens: 3, totalTokens: undefined, cost: { total: 0.25 } }, true),
      end(10, { reasoningTokens: 3 }),
      end(10, {}, true),
      end(10, { reasoningTokens: 8 }),
      { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
    ]));
    await p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "corrections" }] });
    const combined = (row: SessionUsageUpdate["usage"]) => row.outputTokens + (row.reasoningOutputTokens ?? 0);
    expect(p.usages.map((update) => combined(update.modelUsage!["fixture/meter"]))).toEqual([5, 5, 10]);
    expect(p.usages.map((update) => combined(update.delta!.usage))).toEqual([5, 0, 5]);
    expect(p.usages[0].usage).not.toHaveProperty("costUSD");
    expect(p.usages[1].usage.costUSD).toBe(0.25);
  });

  it.each([
    { name: "late cost without total", first: { output: 5, reasoningTokens: 3, totalTokens: 5 },
      second: { output: 5, reasoningTokens: 3 }, later: { output: 8, reasoningTokens: 3, totalTokens: 8 } },
    { name: "cache read reclassification", first: { input: 5, totalTokens: 5 },
      second: { input: 2, cacheRead: 3, totalTokens: 5 }, later: { input: 5, cacheRead: 3, totalTokens: 8 } },
    { name: "cache write reclassification", first: { cacheRead: 5, totalTokens: 5 },
      second: { cacheRead: 4, cacheWrite: 2, totalTokens: 6 }, later: { cacheRead: 6, cacheWrite: 2, totalTokens: 8 } },
  ])("never bills the same token twice on $name", async ({ first, second, later }) => {
    const p = peer();
    const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const end = (counts: object, withCost = false) => ({
      type: "message_end", ...(withCost ? {} : { messageId: "top" }),
      message: { role: "assistant", provider: "fixture", model: "meter", responseId: "alias", usage: {
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...counts, ...(withCost ? { cost: { total: 0.5 } } : {}),
      } },
    });
    p.onCommand("prompt", (command) => p.emitBatch([
      { type: "response", id: command.id, command: "prompt", success: true },
      end(first), end(second, true), end(second, true), end(later),
      { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
    ]));
    await p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "usage" }] });
    const sum = (row: SessionUsageUpdate["usage"]) => row.inputTokens + row.cacheReadInputTokens
      + (row.cacheCreationInputTokens ?? 0) + row.outputTokens + (row.reasoningOutputTokens ?? 0);
    expect(p.usages.map((event) => sum(event.modelUsage!["fixture/meter"]))).toEqual([5, 5, 8]);
    expect(p.usages.map((event) => sum(event.delta!.usage))).toEqual([5, 0, 3]);
    expect(p.usages[1].usage.costUSD).toBe(0.5);
  });

  it("does not combine distinct provider/model pairs with the same display key", async () => {
    const p = peer();
    const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const end = (messageId: string, provider: string, model: string, output: number) => ({
      type: "message_end", messageId, message: { role: "assistant", provider, model,
        usage: { input: 0, output, cacheRead: 0, cacheWrite: 0, totalTokens: output } },
    });
    p.onCommand("prompt", (command) => p.emitBatch([
      { type: "response", id: command.id, command: "prompt", success: true },
      end("first", "org/a", "b", 5),
      end("first", "org", "a/b", 12),
      end("second", "org", "a/b", 9),
      end("third", "org/a", "b", 2),
      { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
    ]));
    await p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "attribution" }] });
    expect(p.usages.map((event) => event.modelUsage?.["org/a/b"].outputTokens)).toEqual([5, 7]);
  });

  it("does not let a frame with no reasoning detail change an established disjoint layout", async () => {
    const p = peer();
    const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const end = (output: number, details: object) => ({
      type: "message_end", messageId: "one",
      message: { role: "assistant", provider: "fixture", model: "meter",
        usage: { input: 0, output, cacheRead: 0, cacheWrite: 0, ...details } },
    });
    p.onCommand("prompt", (command) => p.emitBatch([
      { type: "response", id: command.id, command: "prompt", success: true },
      end(2, { reasoningTokens: 3, totalTokens: 5 }),
      end(2, { totalTokens: 2 }),
      end(3, { reasoningTokens: 4, cost: { total: 0.25 } }),
      { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
    ]));
    await p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "usage" }] });
    expect(p.usages).toHaveLength(2);
    expect(p.usages[1].usage).toMatchObject({ outputTokens: 3, reasoningOutputTokens: 4, costUSD: 0.25 });
  });

  it("accounts each OMP message id once without inventing a missing cost", async () => {
    const p = peer();
    p.onCommand("prompt", (command) => {
      p.emit({ type: "response", id: command.id, command: command.type, success: true, data: {} });
      const message = {
        role: "assistant",
        provider: "fixture",
        model: "model",
        usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 18 },
      };
      p.emit({ type: "message_end", messageId: "operation-1", message });
      p.emit({ type: "message_end", messageId: "operation-1", message });
      p.emit({ type: "prompt_result", id: command.id, agentInvoked: true, status: "completed", sessionSettled: true });
    });
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    await p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "usage" }] });
    expect(p.usages).toHaveLength(1);
    const usage = p.usages[0];
    expect(usage?.modelUsage).toMatchObject({
      "fixture/model": { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 2, cacheCreationInputTokens: 1 },
    });
    expect(usage?.modelUsage?.["fixture/model"]?.costUSD).toBeUndefined();
  });
  it("accounts legacy message_end usage by responseId", async () => {
    const p = peer();
    p.onCommand("prompt", (command) => {
      p.emit({ type: "response", id: command.id, command: "prompt", success: true });
      p.emit({
        type: "message_end",
        message: {
          role: "assistant",
          provider: "fixture",
          model: "legacy-model",
          responseId: "legacy-response-1",
          usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 18 },
        },
      });
      p.emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] });
    });
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    await p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "legacy usage" }] });
    expect(p.usages).toHaveLength(1);
    expect(p.usages[0]?.modelUsage).toMatchObject({
      "fixture/legacy-model": { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 2, cacheCreationInputTokens: 1 },
    });
  });
  it("does not attribute a late message_end to a replacement session", async () => {
    const p = peer();
    await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const directory = await temporaryDirectory("omp-late-usage-test-");
    const replacement = join(directory, "replacement.jsonl");
    await writeFile(replacement, '{"type":"session"}\n');
    p.state.sessionFile = replacement;
    await p.connection.loadSession({ sessionId: replacement, cwd: "/work", mcpServers: [] });
    p.emit({
      type: "message_end",
      messageId: "old-message",
      message: {
        role: "assistant",
        provider: "fixture",
        model: "old-model",
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      },
    });
    await setImmediate();
    expect(p.usages).toHaveLength(0);
  });

  it.each(["message_start", "message_update", "message_end", "idle", "wrong-session"] as const)(
    "ignores proven stale %s messages while a replacement prompt is active",
    async (origin) => {
      const p = peer();
      const first = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      const old = {
        messageId: "old-generation",
        message: {
          role: "assistant", provider: "fixture", model: "old-model",
          usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 },
        },
      };
      p.onCommand("prompt", (command) => {
        p.emitBatch([
          { type: "response", id: command.id, command: "prompt", success: true },
          ...(origin.startsWith("message_") ? [{
            ...old, type: origin,
            assistantMessageEvent: { type: "text_delta", delta: "original" },
          }] : []),
          { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
        ]);
      });
      await p.connection.prompt({ sessionId: first.sessionId, prompt: [{ type: "text", text: "first" }] });
      p.state.sessionFile = join(tmpdir(), "replacement-generation.jsonl");
      p.state.sessionId = "replacement-native-id";
      const current = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      if (origin === "idle") {
        p.emit({ ...old, type: "message_start" });
        await setImmediate();
      }
      const updateCount = p.updates.length;
      const usageCount = p.usages.length;
      p.onCommand("prompt", (command) => {
        const identity = origin === "wrong-session" ? { sessionId: "native-omp-session" } : {};
        p.emitBatch([
          { type: "response", id: command.id, command: "prompt", success: true },
          { ...old, ...identity, type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "STALE" } },
          { ...old, ...identity, type: "message_end" },
          { type: "message_update", messageId: "fresh-current", sessionId: "replacement-native-id",
            assistantMessageEvent: { type: "text_delta", delta: "CURRENT" } },
          { type: "message_end", messageId: "fresh-current", sessionId: "replacement-native-id",
            message: { ...old.message, model: "current-model", usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0 } } },
          { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
        ]);
      });
      await expect(p.connection.prompt({ sessionId: current.sessionId, prompt: [{ type: "text", text: "current" }] }))
        .resolves.toEqual({ stopReason: "end_turn" });
      expect(p.updates.slice(updateCount)).toEqual([{
        sessionId: current.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "CURRENT" } },
      }]);
      expect(p.usages.slice(usageCount)).toHaveLength(1);
      expect(Object.keys(p.usages.at(-1)?.modelUsage ?? {})).toEqual(["fixture/current-model"]);
      expect(p.usages.at(-1)?.modelUsage).toMatchObject({
        "fixture/current-model": { inputTokens: 3, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      });
    },
  );

  it.each(["current", "legacy"] as const)("accounts fresh %s usage through repeated new/load/resume generations", async (protocol) => {
    const p = peer();
    const directory = await temporaryDirectory("omp-generations-");
    const target = join(directory, "native.jsonl");
    await writeFile(target, '{"type":"session"}\n');
    p.state.sessionFile = target;
    const scopes = new Set<string>();
    for (const [index, operation] of ["new", "load", "resume", "new", "load", "resume"].entries()) {
      const request = { cwd: directory, mcpServers: [], sessionId: target };
      if (operation === "new") await p.connection.newSession(request);
      else if (operation === "load") await p.connection.loadSession(request);
      else await p.connection.resumeSession(request);
      p.onCommand("prompt", (command) => {
        const id = `fresh-${index}`;
        const message = {
          role: "assistant", provider: "fixture", model: "model",
          ...(protocol === "legacy" ? { responseId: id } : {}),
          usage: { input: 4, output: 2, cacheRead: 0, cacheWrite: 0 },
        };
        const frame = { type: "message_end", ...(protocol === "current" ? { messageId: id } : {}), message };
        p.emitBatch([
          { type: "response", id: command.id, command: "prompt", success: true },
          frame, frame,
          { ...frame, message: { ...message, usage: { ...message.usage, output: 3 } } },
          { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
        ]);
      });
      await expect(p.connection.prompt({ sessionId: target, prompt: [{ type: "text", text: "usage" }] }))
        .resolves.toEqual({ stopReason: "end_turn" });
      expect(p.usages).toHaveLength((index + 1) * 2);
      expect(p.usages.at(-1)?.modelUsage?.["fixture/model"]).toMatchObject({ inputTokens: 4, outputTokens: 3 });
      expect(p.usages.at(-1)?.modelUsage?.["fixture/model"]?.costUSD).toBeUndefined();
      const scope = p.usages.at(-1)?._meta?.lody?.usageScopeId;
      expect(scope).toBeDefined();
      expect(scopes.has(scope!)).toBe(false);
      scopes.add(scope!);
    }
  });

  it.each(["current", "legacy"] as const)("ignores old %s message IDs after cancellation and a session switch", async (protocol) => {
    const p = peer();
    const first = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const message = {
      role: "assistant", provider: "fixture", model: "old-model",
      ...(protocol === "legacy" ? { responseId: "cancelled-message" } : {}),
      usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 },
    };
    const identity = protocol === "current" ? { messageId: "cancelled-message" } : {};
    const started = Promise.withResolvers<void>();
    p.onCommand("prompt", (command) => {
      p.emitBatch([
        { type: "response", id: command.id, command: "prompt", success: true },
        { type: "message_start", ...identity, message },
      ]);
      started.resolve(undefined);
    });
    const pending = p.connection.prompt({ sessionId: first.sessionId, prompt: [{ type: "text", text: "cancel" }] });
    await started.promise;
    await p.connection.cancel({ sessionId: first.sessionId });
    await expect(pending).resolves.toEqual({ stopReason: "cancelled" });
    p.state.sessionFile = join(tmpdir(), "after-cancel.jsonl");
    const current = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    p.onCommand("prompt", (command) => {
      p.emitBatch([
        { type: "response", id: command.id, command: "prompt", success: true },
        { type: "message_end", ...identity, message },
        { type: "prompt_result", id: command.id, sessionId: "wrong-native",
          status: "error", sessionSettled: true },
        { type: "message_end", messageId: "after-cancel-current", message: {
          ...message, responseId: "after-cancel-response", model: "current-model",
          usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 },
        } },
        { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
      ]);
    });
    await expect(p.connection.prompt({ sessionId: current.sessionId, prompt: [{ type: "text", text: "after" }] }))
      .resolves.toEqual({ stopReason: "end_turn" });
    expect(p.usages).toHaveLength(1);
    expect(Object.keys(p.usages[0]?.modelUsage ?? {})).toEqual(["fixture/current-model"]);
    expect(p.usages[0]?.modelUsage?.["fixture/current-model"]).toMatchObject({ inputTokens: 2, outputTokens: 1 });
  });

  it.each(["dual-to-legacy", "legacy-to-dual", "preseen-top", "preseen-response"] as const)("retains old responseId provenance across %s representations", async (representation) => {
    const p = peer();
    const message = {
      role: "assistant", provider: "fixture", model: "old-model", responseId: "old-response",
      usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 },
    };
    const first = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    p.onCommand("prompt", (command) => p.emitBatch([
      { type: "response", id: command.id, command: "prompt", success: true },
      { type: "message_start", ...(representation === "dual-to-legacy" || representation === "preseen-response"
        ? { messageId: "old-top" } : {}), message: representation === "preseen-response" ? { role: "assistant" } : message },
      { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
    ]));
    await p.connection.prompt({ sessionId: first.sessionId, prompt: [{ type: "text", text: "first" }] });
    const current = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    p.onCommand("prompt", (command) => p.emitBatch([
      { type: "response", id: command.id, command: "prompt", success: true },
      ...(representation === "preseen-top" ? [{ type: "message_start", messageId: "late-top" }] : []),
      ...(representation === "preseen-response" ? [{ type: "message_start", message: { responseId: "old-response" } }] : []),
      { type: "message_end", ...(representation !== "dual-to-legacy" ? {
        messageId: representation === "preseen-response" ? "old-top" : "late-top",
      } : {}), message },
      ...(representation === "preseen-top" ? [{ type: "message_end", messageId: "late-top", message: { ...message, responseId: undefined } }] : []),
      ...(representation === "preseen-response" ? [{ type: "message_end", message }] : []),
      { type: "message_end", messageId: "fresh-top", message: { ...message, responseId: "fresh-response", model: "current-model",
        usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0 } } },
      { type: "message_end", message: { ...message, responseId: "fresh-response", model: "current-model",
        usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0 } } },
      { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
    ]));
    await expect(p.connection.prompt({ sessionId: current.sessionId, prompt: [{ type: "text", text: "current" }] }))
      .resolves.toEqual({ stopReason: "end_turn" });
    expect(p.usages).toHaveLength(2);
    expect(Object.keys(p.usages.at(-1)?.modelUsage ?? {})).toEqual(["fixture/current-model"]);
    expect(p.usages.at(-1)?.modelUsage?.["fixture/current-model"]).toMatchObject({ inputTokens: 3, outputTokens: 2 });
  });

  it.each(["top-first", "response-first", "top-accounted", "response-accounted"] as const)("merges separately observed aliases without double accounting (%s)", async (order) => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const top = { type: "message_start", messageId: "separate-top" };
    const legacy = { type: "message_start", message: { responseId: "separate-response" } };
    const message = { role: "assistant", provider: "fixture", model: "model", responseId: "separate-response",
      usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0 } };
    p.onCommand("prompt", (command) => p.emitBatch([
      { type: "response", id: command.id, command: "prompt", success: true },
      ...(order.startsWith("top") ? [top, legacy] : [legacy, top]),
      ...(order === "top-accounted" ? [{ type: "message_end", messageId: "separate-top", message: { ...message, responseId: undefined } }] : []),
      ...(order === "response-accounted" ? [{ type: "message_end", message }] : []),
      { type: "message_end", messageId: "separate-top", message },
      { type: "message_end", message },
      { type: "message_end", message: { ...message, usage: { ...message.usage, output: 2 } } },
      { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
    ]));
    await p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "aliases" }] });
    expect(p.usages).toHaveLength(2);
    expect(p.usages.at(-1)?.modelUsage?.["fixture/model"]).toMatchObject({ inputTokens: 3, outputTokens: 2 });
  });

  it.each(["initially", "after-switch"] as const)("accounts fresh usage with native sessionId absent %s", async (absence) => {
    const p = peer();
    if (absence === "initially") delete p.state.sessionId;
    const first = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    p.onCommand("prompt", (command) => p.emitBatch([
      { type: "response", id: command.id, command: "prompt", success: true },
      { type: "message_start", messageId: "known-old-without-native" },
      { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
    ]));
    await p.connection.prompt({ sessionId: first.sessionId, prompt: [{ type: "text", text: "old" }] });
    delete p.state.sessionId;
    const current = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const message = { role: "assistant", provider: "fixture", model: "model",
      usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0 } };
    p.onCommand("prompt", (command) => p.emitBatch([
      { type: "response", id: command.id, command: "prompt", success: true },
      { type: "message_end", messageId: "known-old-without-native", message },
      { type: "message_end", sessionId: "unverifiable-native-id", messageId: "fresh-without-native", message },
      { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
    ]));
    await expect(p.connection.prompt({ sessionId: current.sessionId, prompt: [{ type: "text", text: "current" }] }))
      .resolves.toEqual({ stopReason: "end_turn" });
    expect(p.usages).toHaveLength(1);
    expect(p.usages[0]?.modelUsage?.["fixture/model"]).toMatchObject({ inputTokens: 3, outputTokens: 2 });
  });

  it.each(["messageId", "responseId"] as const)("does not confuse an old %s with an unassociated fresh ID in the other namespace", async (oldKind) => {
    const p = peer();
    const first = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    p.onCommand("prompt", (command) => p.emitBatch([
      { type: "response", id: command.id, command: "prompt", success: true },
      { type: "message_start", ...(oldKind === "messageId" ? { messageId: "same-string" } : { message: { responseId: "same-string" } }) },
      { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
    ]));
    await p.connection.prompt({ sessionId: first.sessionId, prompt: [{ type: "text", text: "old" }] });
    const current = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const message = { role: "assistant", provider: "fixture", model: "model",
      ...(oldKind === "messageId" ? { responseId: "same-string" } : {}),
      usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0 } };
    p.onCommand("prompt", (command) => p.emitBatch([
      { type: "response", id: command.id, command: "prompt", success: true },
      { type: "message_end", ...(oldKind === "responseId" ? { messageId: "same-string" } : {}), message },
      { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
    ]));
    await expect(p.connection.prompt({ sessionId: current.sessionId, prompt: [{ type: "text", text: "fresh" }] }))
      .resolves.toEqual({ stopReason: "end_turn" });
    expect(p.usages).toHaveLength(1);
    expect(p.usages[0]?.modelUsage?.["fixture/model"]).toMatchObject({ inputTokens: 3, outputTokens: 2 });
  });

  it("waits for OMP's terminal abort before completing cancellation", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    p.onCommand("prompt", (command) => {
      p.emit({ type: "response", id: command.id, command: command.type, success: true, data: {} });
    });
    const prompt = p.connection.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "wait" }],
    });
    await p.connection.cancel({ sessionId: session.sessionId });
    await expect(prompt).resolves.toEqual({ stopReason: "cancelled" });
  });
  it("keeps new work blocked until a terminal-before-ack cancellation settles", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const abort = Promise.withResolvers<Record<string, unknown>>();
    p.onCommand("prompt", (command) => p.reply(command));
    p.onCommand("abort", (command) => {
      p.emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: "aborted" }] });
      abort.resolve(command);
    });
    const prompt = p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "cancel" }] });
    const cancellation = p.connection.cancel({ sessionId: session.sessionId });
    const command = await abort.promise;
    await expect(p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "too early" }] }))
      .rejects.toThrow("active");
    await expect(p.connection.newSession({ cwd: "/work", mcpServers: [] })).rejects.toThrow("active");
    p.reply(command);
    await expect(cancellation).resolves.toBeUndefined();
    p.onCommand("prompt", (next) => {
      p.reply(next);
      p.emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] });
    });
    await expect(prompt).resolves.toEqual({ stopReason: "cancelled" });
    await expect(p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "after ack" }] }))
      .resolves.toEqual({ stopReason: "end_turn" });
  });

  describe.each([
    { status: "completed", stopReason: "end_turn", cancelResult: "done" },
    { status: "aborted", stopReason: "cancelled", cancelResult: "done" },
    { status: "error", stopReason: "error", cancelResult: "error" },
  ])("late cancel after $status settlement", ({ status, stopReason, cancelResult }) => {
    it.each(["prompt_result", "session_settled"] as const)(
      "skips abort after native settlement via %s while notifications drain",
      async (settlement) => {
        const p = peer();
        const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
        const updateStarted = Promise.withResolvers<void>();
        const drain = Promise.withResolvers<void>();
        const order: string[] = [];
        p.host.update = async () => {
          updateStarted.resolve(undefined);
          await drain.promise;
          order.push("update");
        };
        p.onCommand("prompt", (command) => {
          p.emitBatch([
            { type: "response", id: command.id, command: "prompt", success: true },
            { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "last" } },
            { type: "prompt_result", id: command.id, status, sessionSettled: settlement === "prompt_result" },
            ...(settlement === "session_settled" ? [{ type: "session_settled" }] : []),
          ]);
        });
        p.onCommand("abort", (command) => {
          p.emit({ type: "response", id: command.id, command: "abort", success: false, error: "Already settled" });
        });
        const request = { sessionId: session.sessionId, prompt: [{ type: "text" as const, text: "late cancel" }] };
        const prompt = p.connection.prompt(request).then(
          (result) => { order.push("prompt"); return result.stopReason; },
          () => { order.push("prompt"); return "error"; },
        );
        await updateStarted.promise;
        const cancellation = p.connection.cancel({ sessionId: session.sessionId }).then(
          () => { order.push("cancel"); return "done"; },
          () => { order.push("cancel"); return "error"; },
        );
        try {
          await setImmediate();
          expect(p.received.filter((command) => command.type === "abort")).toEqual([]);
          expect(order).toEqual([]);
          await expect(p.connection.prompt(request)).rejects.toThrow("active");
          await expect(p.connection.newSession({ cwd: "/work", mcpServers: [] })).rejects.toThrow("active");
        } finally {
          drain.resolve(undefined);
        }
        await expect(prompt).resolves.toBe(stopReason);
        await expect(cancellation).resolves.toBe(cancelResult);
        expect(order).toEqual(["update", "prompt", "cancel"]);
        expect(p.failures).toEqual([]);
        await expect(p.connection.newSession({ cwd: "/work", mcpServers: [] })).resolves.toHaveProperty("sessionId");
      },
    );
  });

  describe.each(["completed", "aborted", "error"] as const)("cancel settlement for %s", (status) => {
    it.each(["before cancel", "before ACK", "after ACK", "settled before ACK"] as const)(
      "waits for native settlement and notification drain with terminal %s",
      async (timing) => {
        const p = peer();
        const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
        const promptStarted = Promise.withResolvers<Record<string, unknown>>();
        const abortStarted = Promise.withResolvers<Record<string, unknown>>();
        p.onCommand("prompt", (command) => {
          p.emit({ type: "response", id: command.id, command: "prompt", success: true });
          promptStarted.resolve(command);
        });
        p.onCommand("abort", (command) => { abortStarted.resolve(command); });
        const request = { sessionId: session.sessionId, prompt: [{ type: "text" as const, text: "wait" }] };
        const order: string[] = [];
        const prompt = p.connection.prompt(request).then(
          (result) => { order.push("prompt"); return result.stopReason; },
          () => { order.push("prompt"); return "error"; },
        );
        const command = await promptStarted.promise;
        const terminal = { type: "prompt_result", id: command.id, status, sessionSettled: false };
        if (timing === "before cancel") {
          p.emit(terminal);
          await setImmediate();
        }
        const cancellation = p.connection.cancel({ sessionId: session.sessionId }).then(
          () => { order.push("cancel"); return "done"; },
          () => { order.push("cancel"); return "error"; },
        );
        const abort = await abortStarted.promise;
        if (timing !== "before cancel" && timing !== "after ACK") p.emit(terminal);
        if (timing === "settled before ACK") {
          p.emit({ type: "session_settled" });
          await setImmediate();
          expect(order).toEqual([]);
        }
        p.emit({ type: "response", id: abort.id, command: "abort", success: true });
        if (timing === "after ACK") {
          await setImmediate();
          p.emit(terminal);
        }
        if (timing !== "settled before ACK") {
          await setImmediate();
          expect(order).toEqual([]);
          const sent = p.received.length;
          await expect(p.connection.prompt(request)).rejects.toThrow("active");
          const switchRequest = { sessionId: session.sessionId, cwd: "/work", mcpServers: [] };
          await expect(p.connection.newSession(switchRequest)).rejects.toThrow("active");
          await expect(p.connection.loadSession(switchRequest)).rejects.toThrow("active");
          await expect(p.connection.resumeSession(switchRequest)).rejects.toThrow("active");
          expect(p.received).toHaveLength(sent);
          const updateStarted = Promise.withResolvers<void>();
          const drain = Promise.withResolvers<void>();
          p.host.update = async () => {
            updateStarted.resolve(undefined);
            await drain.promise;
            order.push("update");
          };
          p.host.usage = () => { order.push("usage"); };
          p.emitBatch([
            { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "last" } },
            {
              type: "message_end",
              messageId: "last",
              message: {
                role: "assistant", provider: "fixture", model: "model",
                usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
              },
            },
            { type: "session_settled" },
          ]);
          await updateStarted.promise;
          await expect(p.connection.prompt(request)).rejects.toThrow("active");
          expect(order).toEqual([]);
          drain.resolve(undefined);
        }
        await expect(prompt).resolves.toBe(status === "completed" ? "end_turn" : status === "aborted" ? "cancelled" : "error");
        await expect(cancellation).resolves.toBe(status === "error" ? "error" : "done");
        expect(order).toEqual(timing === "settled before ACK" ? ["prompt", "cancel"] : ["update", "usage", "prompt", "cancel"]);
        expect(p.failures).toEqual([]);
        await expect(p.connection.newSession({ cwd: "/work", mcpServers: [] })).resolves.toHaveProperty("sessionId");
      },
    );
  });

  describe.each(["rejected", "transport failure"] as const)("abort %s", (failure) => {
    it.each(["no terminal", "unsettled terminal", "settled terminal"] as const)(
      "closes the connection and refuses replacement work with %s",
      async (terminal) => {
        const p = peer();
        const directory = await temporaryDirectory("omp-abort-failure-test-");
        p.state.sessionFile = join(directory, "existing.jsonl");
        await writeFile(p.state.sessionFile, '{"type":"session"}\n');
        const session = await p.connection.newSession({ cwd: directory, mcpServers: [] });
        const promptStarted = Promise.withResolvers<Record<string, unknown>>();
        const abortStarted = Promise.withResolvers<Record<string, unknown>>();
        p.onCommand("prompt", (command) => {
          p.emit({ type: "response", id: command.id, command: "prompt", success: true });
          promptStarted.resolve(command);
        });
        p.onCommand("abort", (command) => { abortStarted.resolve(command); });
        const request = { sessionId: session.sessionId, prompt: [{ type: "text" as const, text: "running" }] };
        const prompt = p.connection.prompt(request).then(
          () => "resolved",
          () => "rejected",
        );
        const command = await promptStarted.promise;
        const cancellation = p.connection.cancel({ sessionId: session.sessionId });
        const cancelled = expect(cancellation).rejects.toThrow();
        const abort = await abortStarted.promise;
        if (terminal !== "no terminal") {
          p.emit({ type: "prompt_result", id: command.id, status: "completed", sessionSettled: terminal === "settled terminal" });
          await setImmediate();
        }
        if (failure === "rejected") {
          p.emit({ type: "response", id: abort.id, command: "abort", success: false, error: "fixture-secret" });
        } else {
          p.close();
        }
        await cancelled;
        await expect(prompt).resolves.toBe("rejected");
        expect(p.failures).toHaveLength(1);
        expect(p.failures[0]?.message).not.toContain("fixture-secret");
        const sent = p.received.length;
        await expect(p.connection.prompt(request)).rejects.toThrow();
        const switchRequest = { sessionId: session.sessionId, cwd: directory, mcpServers: [] };
        await expect(p.connection.loadSession(switchRequest)).rejects.toThrow();
        await expect(p.connection.resumeSession(switchRequest)).rejects.toThrow();
        await expect(p.connection.newSession(switchRequest)).rejects.toThrow();
        expect(p.received).toHaveLength(sent);
      },
    );
  });

  it("rejects an exact resume when OMP selects another native session", async () => {
    const p = peer();
    const previous = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    p.state.sessionFile = join(tmpdir(), "other.jsonl");
    const directory = await temporaryDirectory("omp-session-test-");
    const expected = join(directory, "expected.jsonl");
    await writeFile(expected, '{"type":"session"}\n');
    await expect(
      p.connection.resumeSession({ sessionId: expected, cwd: "/work", mcpServers: [] })
    ).rejects.toThrow("different session");
    await expect(p.connection.prompt({ sessionId: previous.sessionId, prompt: [{ type: "text", text: "old identity" }] }))
      .rejects.toThrow("identity");
  });

  it("requires a drive or complete UNC root for Windows identities", () => {
    for (const value of [
      "/tmp/x", "\\folder\\x", "C:relative", "\\\\server", "\\\\?\\UNC\\server", "\\\\?\\C:relative", "\\\\.\\pipe\\name",
    ]) {
      expect(isAbsolutePath(value, win32)).toBe(false);
    }
    for (const value of [
      "C:/folder/x", "C:\\x", "\\\\server\\share\\x", "\\\\?\\C:\\folder\\x", "\\\\?\\UNC\\host\\share\\x",
    ]) {
      expect(isAbsolutePath(value, win32)).toBe(true);
    }
  });

  it("does not export a relative native identity or adopt it for later prompts", async () => {
    const p = peer();
    p.state.sessionFile = "native-relative.jsonl";
    await expect(p.connection.newSession({ cwd: "/work", mcpServers: [] })).rejects.toThrow();
    await expect(p.connection.prompt({
      sessionId: p.state.sessionFile, prompt: [{ type: "text", text: "unverified" }],
    })).rejects.toThrow("identity");
    expect(p.received.some((command) => command.type === "prompt")).toBe(false);
  });

  it("rejects a missing native session instead of creating an empty replacement", async () => {
    const p = peer();
    const directory = await temporaryDirectory("omp-missing-test-");
    p.state.sessionFile = join(directory, "missing.jsonl");
    await expect(p.connection.loadSession({ sessionId: p.state.sessionFile, cwd: "/work", mcpServers: [] }))
      .rejects.toThrow();
    expect(p.received.some((command) => command.type === "switch_session")).toBe(false);
  });
  it.each([
    ["load", "missing"], ["load", "empty"], ["load", "directory"],
    ["resume", "missing"], ["resume", "empty"], ["resume", "directory"],
  ] as const)("invalid %s session switch (%s) invalidates the previous ACP identity", async (operation, kind) => {
    const p = peer();
    const previous = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const directory = await temporaryDirectory("omp-invalid-switch-test-");
    const target = kind === "directory" ? directory : join(directory, `${kind}.jsonl`);
    if (kind === "empty") await writeFile(target, "");
    const request = { sessionId: target, cwd: "/work", mcpServers: [] };
    const changed = operation === "load" ? p.connection.loadSession(request) : p.connection.resumeSession(request);
    await expect(changed).rejects.toThrow();
    expect(p.received.some((command) => command.type === "switch_session")).toBe(false);
    await expect(p.connection.prompt({ sessionId: previous.sessionId, prompt: [{ type: "text", text: "old identity" }] }))
      .rejects.toThrow("identity");
    expect(p.received.some((command) => command.type === "prompt")).toBe(false);
  });

  it.each([
    ["new", "rejected"], ["new", "cancelled"],
    ["load", "rejected"], ["load", "cancelled"],
    ["resume", "rejected"], ["resume", "cancelled"],
  ] as const)("failed %s session switch (%s) stays closed until a fresh session is verified", async (operation, failure) => {
    const p = peer();
    const previous = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const directory = await temporaryDirectory("omp-failed-switch-test-");
    const target = join(directory, "replacement.jsonl");
    await writeFile(target, '{"type":"session"}\n');
    const started = Promise.withResolvers<Record<string, unknown>>();
    p.onSessionChange((command) => started.resolve(command));
    const request = { sessionId: target, cwd: "/work", mcpServers: [] };
    const changed = operation === "new" ? p.connection.newSession(request)
      : operation === "load" ? p.connection.loadSession(request) : p.connection.resumeSession(request);
    const command = await started.promise;
    const oldPrompt = { sessionId: previous.sessionId, prompt: [{ type: "text" as const, text: "old identity" }] };
    await expect(p.connection.prompt(oldPrompt)).rejects.toThrow("active");
    const rejected = expect(changed).rejects.toThrow(failure === "rejected" ? "OMP RPC command failed" : "cancelled");
    p.emit({
      type: "response", id: command.id, command: command.type,
      success: failure !== "rejected", data: { cancelled: true },
    });
    await rejected;
    await expect(p.connection.prompt(oldPrompt)).rejects.toThrow("identity");
    expect(p.received.some((command) => command.type === "prompt")).toBe(false);
    p.emitBatch([
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "stale text" } },
      {
        type: "message_end", messageId: "stale-message",
        message: {
          role: "assistant", provider: "fixture", model: "model",
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        },
      },
    ]);
    await setImmediate();
    expect(p.updates).toEqual([]);
    expect(p.usages).toEqual([]);

    p.onSessionChange((next) => p.emit({
      type: "response", id: next.id, command: next.type, success: true, data: { cancelled: false },
    }));
    p.state.sessionFile = target;
    const fresh = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    expect(fresh.sessionId).toBe(target);
    await expect(p.connection.prompt(oldPrompt)).rejects.toThrow("identity");
    await expect(p.connection.prompt({ ...oldPrompt, sessionId: fresh.sessionId })).resolves.toEqual({ stopReason: "end_turn" });
    expect(p.updates).toEqual([{
      sessionId: target,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } },
    }]);
  });

  it.each(["new", "load", "resume"] as const)("refuses session %s while a prompt is active", async (operation) => {
    const p = peer();
    const directory = await temporaryDirectory("omp-busy-test-");
    p.state.sessionFile = join(directory, "existing.jsonl");
    await writeFile(p.state.sessionFile, '{"type":"session"}\n');
    const session = await p.connection.newSession({ cwd: directory, mcpServers: [] });
    p.onCommand("prompt", (command) => {
      p.emit({ type: "response", id: command.id, command: "prompt", success: true, data: {} });
    });
    const prompt = p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "wait" }] });
    void prompt.catch(() => undefined);
    const request = { sessionId: session.sessionId, cwd: directory, mcpServers: [] };
    const changed = operation === "new" ? p.connection.newSession(request)
      : operation === "load" ? p.connection.loadSession(request) : p.connection.resumeSession(request);
    await expect(changed).rejects.toThrow("active");
    await p.connection.cancel({ sessionId: session.sessionId });
    await expect(prompt).resolves.toEqual({ stopReason: "cancelled" });
  });

  it("does not admit a prompt while a replacement native session is being prepared", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    const replacement = p.connection.newSession({ cwd: "/work", mcpServers: [] });
    await expect(p.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "race" }] }))
      .rejects.toThrow("active");
    await replacement;
  });

  it("fails an active ACP prompt when OMP's RPC stream closes", async () => {
    const p = peer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    p.onCommand("prompt", (command) => {
      p.emit({ type: "response", id: command.id, command: command.type, success: true, data: {} });
    });
    const prompt = p.connection.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "wait" }],
    });
    p.close();
    await expect(prompt).rejects.toThrow("OMP RPC stream closed");
  });
});

describe("015 model config connection", () => {

  async function setup() {
    const p = peer();
    const directory = await temporaryDirectory("omp-model-config-");
    const source = join(directory, "source.jsonl");
    await writeFile(source, '{"type":"session"}\n');
    p.state.sessionFile = source;
    const session = await p.connection.newSession({ cwd: directory, mcpServers: [] });
    return { p, directory, source, session };
  }

  async function accountedPrompt(p: Peer, sessionId: string, replay: Record<string, unknown>[] = []) {
    p.onCommand("prompt", (command) => {
      const model = p.state.model;
      p.reply(command);
      p.emitBatch([
        ...replay,
        { type: "message_update", messageId: `normal-${String(command.id)}`, assistantMessageEvent: {
          type: "text_delta", delta: `${model.provider}/${model.id}`,
        } },
        { type: "message_end", messageId: `normal-${String(command.id)}`, message: {
          role: "assistant", provider: model.provider, model: model.id,
          usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0 },
        } },
        { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
      ]);
    });
    await expect(p.connection.prompt({
      sessionId, prompt: [{ type: "text", text: "native model accounting" }],
    })).resolves.toEqual({ stopReason: "end_turn" });
  }

  it.each(["preflight", "set", "catalog", "state", "notification"] as const)(
    "retains accounting, busy ownership and excluded message origins while model %s is held",
    async (phase) => {
      const { p, directory, source, session } = await setup();
      await accountedPrompt(p, session.sessionId);
      const previousScope = p.usages[0]?._meta?.lody?.usageScopeId;
      const previousUsage = structuredClone(p.usages);
      const started = Promise.withResolvers<void>();
      const notificationGate = Promise.withResolvers<void>();
      let release: (() => void) | undefined;
      let mutated = false;
      p.onCommand("get_state", (command) => {
        if ((phase === "preflight" && !mutated) || (phase === "state" && mutated)) {
          release = () => { p.reply(command, p.state); };
          started.resolve();
        } else p.reply(command, p.state);
      });
      p.onCommand("set_model", (command) => {
        const selected = p.models.find((model) => model.provider === command.provider && model.id === command.modelId);
        if (!selected) throw new Error("Fixture did not find the raw provider/model pair");
        const respond = () => {
          mutated = true;
          p.state.model = selected;
          p.reply(command, selected);
        };
        if (phase === "set") {
          release = respond;
          started.resolve();
        } else respond();
      });
      p.onCommand("get_available_models", (command) => {
        if (phase === "catalog" && mutated) {
          release = () => { p.reply(command, { models: p.models }); };
          started.resolve();
        } else p.reply(command, { models: p.models });
      });
      p.host.update = async (notification) => {
        if (phase === "notification" && notification.update.sessionUpdate === "config_option_update") {
          release = () => { notificationGate.resolve(); };
          started.resolve();
          await notificationGate.promise;
        }
        p.updates.push(notification);
      };
      let finished = false;
      const pending = p.connection.setSessionConfigOption({
        sessionId: session.sessionId, configId: "model", value: "other/family/x",
      });
      const outcome = pending.then(
        (value) => { finished = true; return { ok: true as const, value }; },
        (error: unknown) => { finished = true; return { ok: false as const, error }; },
      );
      const unrelated: Record<string, unknown>[] = [];
      for (const nativeIdentity of [p.state.sessionId, undefined]) {
        const prefix = nativeIdentity ? "same-native" : "without-session";
        const identity = nativeIdentity ? { sessionId: nativeIdentity } : {};
        unrelated.push(
          { type: "message_update", ...identity, messageId: `${prefix}-message`, message: { responseId: `${prefix}-response` },
            assistantMessageEvent: { type: "text_delta", delta: "UNRELATED-CONTROL-TEXT" } },
          { type: "message_end", ...identity, messageId: `${prefix}-message`, message: {
            role: "assistant", responseId: `${prefix}-response`, provider: "unowned", model: "background",
            usage: { input: 900, output: 800, cacheRead: 0, cacheWrite: 0 },
          } },
          { type: "message_update", ...identity, message: { responseId: `${prefix}-legacy` },
            assistantMessageEvent: { type: "text_delta", delta: "UNRELATED-LEGACY-TEXT" } },
          { type: "message_end", ...identity, message: {
            role: "assistant", responseId: `${prefix}-legacy`, provider: "unowned", model: "legacy",
            usage: { input: 700, output: 600, cacheRead: 0, cacheWrite: 0 },
          } },
          ...["stop", "error", "aborted"].map((stopReason) => ({
            type: "agent_end", ...identity, messages: [{ role: "assistant", stopReason }],
          })),
          { type: "agent_end", ...identity, yielded: true, messages: [{ role: "assistant", stopReason: "error" }] },
          { type: "prompt_result", ...identity, id: "unrelated-prompt", status: "completed", sessionSettled: true },
          { type: "session_settled", ...identity },
        );
      }
      try {
        await Promise.race([
          started.promise,
          outcome.then(() => { throw new Error("Model mutation did not reach its owned gate"); }),
        ]);
        p.emitBatch(unrelated);
        await setImmediate();
        expect(finished).toBe(false);
        expect(p.usages).toEqual(previousUsage);
        expect(p.updates.filter((notification) => notification.update.sessionUpdate === "agent_message_chunk")).toHaveLength(1);
        const beforeAdmissions = p.received.slice();
        const workspace = { cwd: directory, sessionId: source, mcpServers: [] };
        await expect(p.connection.prompt({ sessionId: source, prompt: [{ type: "text", text: "busy" }] })).rejects.toThrow();
        await expect(p.connection.newSession(workspace)).rejects.toThrow();
        await expect(p.connection.loadSession(workspace)).rejects.toThrow();
        await expect(p.connection.resumeSession(workspace)).rejects.toThrow();
        await expect(p.connection.forkSession(workspace)).rejects.toThrow();
        await expect(p.connection.setSessionConfigOption({
          sessionId: source, configId: "model", value: "fixture/model",
        })).rejects.toThrow();
        await p.connection.cancel({ sessionId: source });
        expect(p.received).toEqual(beforeAdmissions);
        const continueOperation = release;
        release = undefined;
        if (!continueOperation) throw new Error("Native model gate has no producer");
        continueOperation();
        const result = await pending;
        expect(result.configOptions[0]).toMatchObject({ currentValue: "other/family/x", category: "model" });
        expect(p.updates.filter((notification) => notification.update.sessionUpdate === "config_option_update")).toEqual([{
          sessionId: source, update: { sessionUpdate: "config_option_update", configOptions: result.configOptions },
        }]);
        const replay = unrelated.filter((frame) => frame.type === "message_update" || frame.type === "message_end");
        await accountedPrompt(p, source, replay);
        expect(p.usages).toHaveLength(2);
        expect(p.usages[1]?._meta?.lody?.usageScopeId).toBe(previousScope);
        expect(p.usages[1]?.modelUsage).toMatchObject({
          "fixture/model": { inputTokens: 3 },
          "other/family/x": { inputTokens: 3 },
        });
        expect(p.usages[1]?.modelUsage?.["unowned/background"]).toBeUndefined();
        expect(p.updates.flatMap((notification) => {
          const update = notification.update;
          return update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? [update.content.text] : [];
        })).toEqual(["fixture/model", "other/family/x"]);
      } finally {
        release?.();
        notificationGate.resolve();
        await outcome;
      }
    },
  );

  it.each(["prompt", "cancel", "identity"] as const)(
    "refuses a setter while native %s ownership is still active",
    async (phase) => {
      const { p, source } = await setup();
      const promptStarted = Promise.withResolvers<Record<string, unknown>>();
      const heldControl = Promise.withResolvers<Record<string, unknown>>();
      p.onCommand("prompt", (command) => {
        promptStarted.resolve(command);
        p.reply(command, phase === "identity" ? { agentInvoked: false } : {});
      });
      p.onCommand("get_session_stats", (command) => { heldControl.resolve(command); });
      p.onCommand("abort", (command) => { heldControl.resolve(command); });
      const pending = p.connection.prompt({ sessionId: source, prompt: [{ type: "text", text: "own turn" }] });
      const observed = pending.then((value) => value, () => undefined);
      const promptCommand = await promptStarted.promise;
      let cancellation: Promise<void> | undefined;
      let control: Record<string, unknown> | undefined;
      try {
        if (phase === "cancel") cancellation = p.connection.cancel({ sessionId: source });
        if (phase !== "prompt") control = await heldControl.promise;
        const before = p.received.slice();
        await expect(p.connection.setSessionConfigOption({
          sessionId: source, configId: "model", value: "other/family/x",
        })).rejects.toThrow();
        expect(p.received).toEqual(before);
      } finally {
        if (control) p.reply(control, phase === "identity" ? { sessionFile: source } : {});
        if (phase !== "identity") p.emit({
          type: "prompt_result", id: promptCommand.id,
          status: phase === "cancel" ? "aborted" : "completed", sessionSettled: true,
        });
        await observed;
        await cancellation;
      }
    },
  );

  it("does not acknowledge a model change after a config notification fails", async () => {
    const { p, source } = await setup();
    p.host.update = async () => { throw new Error("private-config-notification-failure"); };
    await expect(p.connection.setSessionConfigOption({
      sessionId: source, configId: "model", value: "other/family/x",
    })).rejects.toThrow();
    expect(p.failures).toHaveLength(1);
    expect(p.updates).toEqual([]);
    const nativeBefore = p.received.length;
    await expect(p.connection.prompt({ sessionId: source, prompt: [{ type: "text", text: "closed" }] })).rejects.toThrow();
    expect(p.received.slice(nativeBefore).filter((command) => command.type === "prompt")).toEqual([]);
  });

  it.each(["set_model", "get_available_models", "get_state"] as const)(
    "fails the model transaction on EOF while %s is outstanding",
    async (query) => {
      const { p, source } = await setup();
      const started = Promise.withResolvers<void>();
      p.onCommand(query, () => started.resolve());
      const pending = p.connection.setSessionConfigOption({
        sessionId: source, configId: "model", value: "other/family/x",
      });
      const outcome = pending.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await Promise.race([
        started.promise,
        outcome.then(() => { throw new Error("Model request did not reach EOF gate"); }),
      ]);
      p.close();
      await expect(pending).rejects.toThrow();
      expect(p.updates).toEqual([]);
      expect(p.usages).toEqual([]);
      expect(p.failures).toHaveLength(1);
    },
  );
});

describe("015 model catalog preparation readback", () => {
  it.each(["file", "model"] as const)("reads the real %s again after an asynchronous catalog refresh", async (changed) => {
    const p = peer();
    const directory = await temporaryDirectory("omp-model-refresh-");
    const source = join(directory, "A.jsonl");
    const target = join(directory, "B.jsonl");
    await Promise.all([source, target].map((file) => writeFile(file, '{"type":"session"}\n')));
    p.state.sessionFile = source;
    const catalog = Promise.withResolvers<Record<string, unknown>>();
    p.onCommand("get_available_models", (command) => { catalog.resolve(command); });
    const pending = p.connection.newSession({ cwd: directory, mcpServers: [] });
    const outcome = pending.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    let held: Record<string, unknown> | undefined;
    try {
      held = await catalog.promise;
      if (changed === "file") p.state.sessionFile = target;
      else p.state.model = p.models[1]!;
      p.reply(held, { models: p.models });
      held = undefined;
      if (changed === "file") {
        await expect(pending).rejects.toThrow();
        const before = p.received.length;
        for (const sessionId of [source, target]) {
          await expect(p.connection.prompt({
            sessionId, prompt: [{ type: "text", text: "unverified catalog identity" }],
          })).rejects.toThrow();
        }
        expect(p.received.slice(before).filter((command) => command.type === "prompt")).toEqual([]);
        p.onCommand("get_available_models", (command) => { p.reply(command, { models: p.models }); });
        const recovered = await p.connection.newSession({ cwd: directory, mcpServers: [] });
        expect(recovered.sessionId).toBe(target);
        await expect(p.connection.prompt({
          sessionId: target, prompt: [{ type: "text", text: "explicit exact recovery" }],
        })).resolves.toEqual({ stopReason: "end_turn" });
      } else {
        const result = await pending;
        expect(result.sessionId).toBe(source);
        expect(result.configOptions?.[0]).toMatchObject({ currentValue: "other/family/x" });
      }
    } finally {
      if (held) p.reply(held, { models: p.models });
      await outcome;
    }
  });
});

describe("Exclusive session notifications", () => {
  it.each(["model", "rename"])("delivers every notification admitted during a %s change before success", async (kind) => {
    // Sweep both sides of the handoff. No single microtask count defines when ownership changes.
    for (let gap = 0; gap <= 16; gap++) {
      const p = peer();
      const { sessionId } = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
      const release = Promise.withResolvers<void>();
      const held = Promise.withResolvers<boolean>();
      const trigger = kind === "model" ? "config_option_update" : "agent_message_chunk";
      let delivery: "pending" | "sent" | "entered" = "pending";
      p.host.update = async ({ update }) => {
        if (update.sessionUpdate === trigger) {
          function send(remaining: number): void {
            if (remaining) return queueMicrotask(() => send(remaining - 1));
            delivery = "sent";
            p.emit({ type: "goal_updated", goal: null });
            // Check admission just after the reader enqueues the new update, without a native command.
            queueMicrotask(() => held.resolve(p.connection.getRateLimits({ accountId: "probe" })
              .then(() => false, () => true)));
          }
          send(gap);
        } else if (delivery === "sent" && update.sessionUpdate === "session_info_update") {
          delivery = "entered";
          await release.promise;
        }
      };
      const operation = kind === "model"
        ? p.connection.setSessionConfigOption({ sessionId, configId: "model", value: "other/family/x" })
        : p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "/rename Next" }] });
      let finished = false;
      const result = operation.then(() => { finished = true; });
      const exclusive = await held.promise;
      await setImmediate();
      release.resolve();
      expect(delivery).toBe("entered");
      if (exclusive) expect(finished).toBe(false);
      await result;
    }
  });

  it("rejects on EOF without waiting for a held config notification to become deliverable", async () => {
    const p = peer();
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    p.host.update = async (notification) => {
      if (notification.update.sessionUpdate === "config_option_update") {
        entered.resolve();
        await gate.promise;
      }
    };
    const pending = p.connection.setSessionConfigOption({
      sessionId: session.sessionId, configId: "model", value: "other/family/x",
    });
    const outcome = pending.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    try {
      await Promise.race([
        entered.promise,
        outcome.then(() => { throw new Error("Configuration did not reach its notification gate"); }),
      ]);
      p.close();
      await expect(pending).rejects.toThrow();
      expect(p.failures).toHaveLength(1);
      expect(p.usages).toEqual([]);
    } finally {
      gate.resolve();
      p.close();
      await outcome;
    }
  });
});

describe("015 explicit title connection consumer", () => {

  async function setup() {
    const p = peer();
    const directory = await temporaryDirectory("omp-explicit-title-");
    const source = join(directory, "A.jsonl");
    const target = join(directory, "B.jsonl");
    await Promise.all([source, target].map((file) => writeFile(file, '{"type":"session"}\n')));
    p.state.sessionFile = source;
    const session = await p.connection.newSession({ cwd: directory, mcpServers: [] });
    return { p, directory, source, target, session };
  }

  const explicitTitle = (sessionId: string, title: string): acp.SessionNotification => ({
    sessionId,
    update: { sessionUpdate: "session_info_update", title, _meta: { lody: { titleSource: "explicit" } } },
  });
  const renameConfirmation = (sessionId: string, title: string): acp.SessionNotification => ({
    sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Session renamed to "${title}".` } },
  });
  // Gates match the confirmation text, so an ordinary reply chunk can never be held in its place.
  const isRenameConfirmation = (notification: acp.SessionNotification, title: string) => {
    const update = notification.update;
    return update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" &&
      update.content.text === `Session renamed to "${title}".`;
  };

  function ordinaryPrompt(
    p: Peer,
    sessionId: string,
    replay: Record<string, unknown>[] = [],
    root: "completed" | "error" | "aborted" = "completed",
  ) {
    p.onCommand("prompt", (command) => {
      p.reply(command);
      p.emitBatch([
        ...replay,
        { type: "message_update", messageId: `ordinary-title-${String(command.id)}`,
          assistantMessageEvent: { type: "text_delta", delta: "ordinary real prompt" } },
        { type: "message_end", messageId: `ordinary-title-${String(command.id)}`, message: {
          role: "assistant", provider: "fixture", model: "model",
          usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0 },
        } },
        { type: "prompt_result", id: command.id, agentInvoked: true, status: "completed", sessionSettled: root === "completed" },
        ...(root === "completed" ? [] : [
          { type: "agent_end", yielded: true, messages: [{ role: "assistant", stopReason: root }] },
          { type: "session_settled" },
        ]),
      ]);
    });
    return p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "an ordinary non-control prompt" }] });
  }

  function unrelatedActivity(nativeId: string | undefined, requestId = "unowned-prompt") {
    const frames: Record<string, unknown>[] = [];
    for (const sessionId of [nativeId, undefined]) {
      const prefix = sessionId ? "same-native-title" : "without-session-title";
      const identity = sessionId ? { sessionId } : {};
      frames.push(
        { type: "message_start", ...identity, messageId: `${prefix}-message`, message: { responseId: `${prefix}-response` } },
        { type: "message_update", ...identity, messageId: `${prefix}-message`, message: { responseId: `${prefix}-response` },
          assistantMessageEvent: { type: "text_delta", delta: "UNOWNED TITLE CONTROL TEXT" } },
        { type: "message_end", ...identity, messageId: `${prefix}-message`, message: {
          role: "assistant", responseId: `${prefix}-response`, provider: "unowned", model: "background",
          usage: { input: 900, output: 800, cacheRead: 0, cacheWrite: 0 },
        } },
        { type: "message_update", ...identity, message: { responseId: `${prefix}-legacy` },
          assistantMessageEvent: { type: "text_delta", delta: "UNOWNED RESPONSE ALIAS" } },
        { type: "message_end", ...identity, message: {
          role: "assistant", responseId: `${prefix}-legacy`, provider: "unowned", model: "legacy",
          usage: { input: 700, output: 600, cacheRead: 0, cacheWrite: 0 },
        } },
        ...["stop", "error", "aborted"].map((stopReason) => ({
          type: "agent_end", ...identity, messages: [{ role: "assistant", stopReason }],
        })),
        { type: "agent_end", ...identity, yielded: true, messages: [{ role: "assistant", stopReason: "error" }] },
        { type: "agent_end", ...identity, yielded: true },
        { type: "agent_end", ...identity, yielded: "not-a-boolean", messages: [] },
        { type: "prompt_result", ...identity, id: requestId, agentInvoked: false, status: "completed", sessionSettled: true },
        { type: "session_settled", ...identity },
        { type: "session_info_update", ...identity, title: "Unknown native title is not explicit" },
      );
    }
    return frames;
  }

  it.each([
    { label: "no arguments", prompt: [{ type: "text", text: "/rename" }] },
    { label: "whitespace arguments", prompt: [{ type: "text", text: "/rename   " }] },
    { label: "leading text", prompt: [{ type: "text", text: " /rename Named" }] },
    { label: "different case", prompt: [{ type: "text", text: "/Rename Named" }] },
    { label: "different command", prompt: [{ type: "text", text: "/renamed Named" }] },
    { label: "colon form", prompt: [{ type: "text", text: "/rename:Named" }] },
    { label: "embedded instruction", prompt: [{ type: "text", text: "discuss /rename Named" }] },
    { label: "multiple text blocks", prompt: [{ type: "text", text: "/rename Named" }, { type: "text", text: "extra" }] },
    {
      label: "mixed image",
      prompt: [{ type: "text", text: "/rename Named" }, { type: "image", data: "AAEC", mimeType: "image/x-synthetic" }],
    },
    {
      label: "resource link attachment",
      prompt: [{ type: "text", text: "/rename Named" }, { type: "resource_link", uri: "file:///work/notes.txt", name: "notes.txt" }],
    },
  ] satisfies { label: string; prompt: acp.ContentBlock[] }[])(
    "leaves $label on the ordinary native route and never tags unknown title frames explicit",
    async ({ prompt }) => {
      const { p, source } = await setup();
      p.onCommand("prompt", (command) => {
        p.emit({ type: "session_info_update", title: "Generated or unknown", sessionId: p.state.sessionId });
        p.reply(command, { agentInvoked: false });
      });
      const before = p.received.length;
      await expect(p.connection.prompt({ sessionId: source, prompt })).resolves.toEqual({ stopReason: "end_turn" });
      expect(p.updates).toEqual([]);
      expect(p.usages).toEqual([]);
      const commands = p.received.slice(before);
      expect(commands.filter((command) => command.type === "set_session_name")).toEqual([]);
      expect(commands.filter((command) => command.type === "prompt")).toEqual([expect.objectContaining({
        type: "prompt",
        message: prompt.flatMap((block) =>
          block.type === "text" ? [block.text] : block.type === "resource_link" ? [`${block.name}: ${block.uri}`] : []
        ).join("\n\n"),
      })]);
      expect(commands.filter((command) => command.type === "get_session_stats")).toHaveLength(1);
    },
  );

  it("does not turn a nonempty input cleaned to an empty native title into success or lose same-file recovery", async () => {
    const { p, source } = await setup();
    const before = p.received.length;
    await expect(p.connection.prompt({
      sessionId: source, prompt: [{ type: "text", text: `/rename ${String.fromCharCode(1, 128)}` }],
    })).rejects.toThrow();
    expect(p.updates).toEqual([]);
    expect(p.usages).toEqual([]);
    expect(p.received.slice(before).map((command) => command.type)).toEqual(["set_session_name", "get_session_stats"]);
    await expect(ordinaryPrompt(p, source)).resolves.toEqual({ stopReason: "end_turn" });
    expect(p.failures).toEqual([]);
  });

  it.each(["set_session_name", "get_session_stats", "get_state", "notification", "confirmation"] as const)(
    "isolates every unrelated native output and completion while title %s is held",
    async (phase) => {
      const { p, directory, source } = await setup();
      await expect(ordinaryPrompt(p, source)).resolves.toEqual({ stopReason: "end_turn" });
      const scope = p.usages[0]?._meta?.lody?.usageScopeId;
      const accounting = structuredClone(p.usages);
      const started = Promise.withResolvers<void>();
      const notificationGate = Promise.withResolvers<void>();
      let release: (() => void) | undefined;
      let gated = false;
      p.onCommand("set_session_name", (command) => {
        p.state.sessionName = String(command.name).replace(/\p{Cc}/gu, " ").replace(/ +/g, " ").trim();
        const respond = () => { p.emit({ type: "response", id: command.id, command: command.type, success: true }); };
        if (phase === "set_session_name" && !gated) {
          gated = true;
          release = respond;
          started.resolve();
        } else respond();
      });
      p.onCommand("get_session_stats", (command) => {
        const respond = () => { p.reply(command, { sessionFile: p.state.sessionFile, cost: 999, tokens: { input: 999 } }); };
        if (phase === "get_session_stats" && !gated) {
          gated = true;
          release = respond;
          started.resolve();
        } else respond();
      });
      p.onCommand("get_state", (command) => {
        if (phase === "get_state" && !gated) {
          gated = true;
          release = () => { p.reply(command, p.state); };
          started.resolve();
        } else p.reply(command, p.state);
      });
      p.host.update = async (notification) => {
        const holds = phase === "notification"
          ? notification.update.sessionUpdate === "session_info_update"
          : phase === "confirmation" && isRenameConfirmation(notification, "Verified explicit name");
        if (holds && !gated) {
          gated = true;
          release = () => { notificationGate.resolve(); };
          started.resolve();
          await notificationGate.promise;
        }
        p.updates.push(notification);
      };
      const before = p.received.length;
      const updatesBefore = p.updates.length;
      let finished = false;
      const pending = p.connection.prompt({
        sessionId: source, prompt: [{ type: "text", text: "/rename Verified explicit name" }],
      });
      const outcome = pending.then(
        (value) => { finished = true; return { ok: true as const, value }; },
        (error: unknown) => { finished = true; return { ok: false as const, error }; },
      );
      try {
        await Promise.race([
          started.promise,
          outcome.then(() => { throw new Error("Explicit title did not reach its owned producer gate"); }),
        ]);
        const setter = p.received.slice(before).find((command) => command.type === "set_session_name");
        const unowned = unrelatedActivity(p.state.sessionId, String(setter?.id ?? "unowned-prompt"));
        p.emitBatch(unowned);
        await setImmediate();
        expect(finished).toBe(false);
        expect(p.usages).toEqual(accounting);
        expect(p.failures).toEqual([]);
        expect(p.updates.filter((notification) => notification.update.sessionUpdate === "agent_message_chunk")).toHaveLength(1);
        const nativeBeforeAdmissions = p.received.slice();
        const workspace = { cwd: directory, sessionId: source, mcpServers: [] };
        await expect(p.connection.prompt({ sessionId: source, prompt: [{ type: "text", text: "still busy" }] })).rejects.toThrow();
        await expect(p.connection.newSession(workspace)).rejects.toThrow();
        await expect(p.connection.loadSession(workspace)).rejects.toThrow();
        await expect(p.connection.resumeSession(workspace)).rejects.toThrow();
        await expect(p.connection.forkSession(workspace)).rejects.toThrow();
        await expect(p.connection.setSessionConfigOption({
          sessionId: source, configId: "model", value: "other/family/x",
        })).rejects.toThrow();
        expect(p.received).toEqual(nativeBeforeAdmissions);
        const resume = release;
        release = undefined;
        if (!resume) throw new Error("Owned title producer is missing");
        resume();
        await expect(pending).resolves.toEqual({ stopReason: "end_turn" });
        expect(p.updates.filter((notification) => notification.update.sessionUpdate === "session_info_update")).toEqual([
          explicitTitle(source, "Verified explicit name"),
        ]);
        // The whole control produced exactly the title and then its confirmation; nothing unowned was forwarded.
        expect(p.updates.slice(updatesBefore)).toEqual([
          explicitTitle(source, "Verified explicit name"),
          renameConfirmation(source, "Verified explicit name"),
        ]);
        expect(p.received.slice(before).filter((command) => command.type === "prompt" || command.type === "abort")).toEqual([]);
        expect(p.received.slice(before).filter((command) => command.type === "get_session_stats")).toHaveLength(1);
        const replay = unowned.filter((frame) => frame.type === "message_start" || frame.type === "message_update" || frame.type === "message_end");
        await expect(ordinaryPrompt(p, source, replay)).resolves.toEqual({ stopReason: "end_turn" });
        expect(p.usages).toHaveLength(2);
        expect(p.usages[1]?._meta?.lody?.usageScopeId).toBe(scope);
        expect(p.usages[1]?.modelUsage).toMatchObject({ "fixture/model": { inputTokens: 6, outputTokens: 4 } });
        expect(p.usages[1]?.modelUsage?.["unowned/background"]).toBeUndefined();
        expect(p.updates.flatMap((notification) => {
          const update = notification.update;
          return update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? [update.content.text] : [];
        })).toEqual(["ordinary real prompt", 'Session renamed to "Verified explicit name".', "ordinary real prompt"]);
      } finally {
        release?.();
        notificationGate.resolve();
        await outcome;
      }
    },
  );

  const titleFailures = [
    { failure: "setter-error", stage: "stats", invalidate: false },
    { failure: "stats-file-B", stage: "stats", invalidate: true },
    { failure: "stats-file-missing", stage: "stats", invalidate: true },
    { failure: "stats-file-empty", stage: "stats", invalidate: true },
    { failure: "stats-file-malformed", stage: "stats", invalidate: true },
    { failure: "stats-error", stage: "stats", invalidate: true },
    { failure: "state-file-B", stage: "state", invalidate: true },
    { failure: "state-file-missing", stage: "state", invalidate: true },
    { failure: "state-file-empty", stage: "state", invalidate: true },
    { failure: "state-file-malformed", stage: "state", invalidate: true },
    { failure: "state-error", stage: "state", invalidate: true },
    { failure: "name-missing", stage: "state", invalidate: false },
    { failure: "name-malformed", stage: "state", invalidate: false },
    { failure: "name-mismatch", stage: "state", invalidate: false },
  ] as const;
  it.each(titleFailures.flatMap((entry) => [false, true].map((cancel) => ({ ...entry, cancel }))))(
    "keeps $failure authoritative over unrelated outcomes and cancel=$cancel",
    async ({ failure, stage, invalidate, cancel }) => {
      const { p, directory, source, target } = await setup();
      const started = Promise.withResolvers<void>();
      let held: Record<string, unknown> | undefined;
      let gated = false;
      p.onCommand("set_session_name", (command) => {
        if (failure === "setter-error") {
          p.emit({ type: "response", id: command.id, command: command.type, success: false, error: "PRIVATE-TITLE-DIAGNOSTIC" });
        } else {
          p.state.sessionName = String(command.name);
          p.emit({ type: "response", id: command.id, command: command.type, success: true });
        }
      });
      p.onCommand("get_session_stats", (command) => {
        if (stage === "stats" && !gated) {
          gated = true;
          held = command;
          started.resolve();
        } else p.reply(command, { sessionFile: p.state.sessionFile });
      });
      p.onCommand("get_state", (command) => {
        if (stage === "state" && !gated) {
          gated = true;
          held = command;
          started.resolve();
        } else p.reply(command, p.state);
      });
      const before = p.received.length;
      const pending = p.connection.prompt({
        sessionId: source, prompt: [{ type: "text", text: "/rename Requested explicit name" }],
      });
      const outcome = pending.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      let cancellation: Promise<unknown> | undefined;
      try {
        await Promise.race([
          started.promise,
          outcome.then(() => { throw new Error("Explicit title did not reach its failure-readback gate"); }),
        ]);
        if (cancel) cancellation = p.connection.cancel({ sessionId: source }).then(() => undefined, () => undefined);
        p.emitBatch(unrelatedActivity(p.state.sessionId));
        if (!held) throw new Error("Native title readback is not held");
        const command = held;
        held = undefined;
        if (failure === "stats-error" || failure === "state-error") {
          p.emit({ type: "response", id: command.id, command: command.type, success: false, error: "PRIVATE-READBACK-DIAGNOSTIC" });
        } else {
          const data: Record<string, unknown> = stage === "stats" ? { sessionFile: source } : { ...p.state };
          if (failure.endsWith("file-B")) {
            p.state.sessionFile = target;
            data.sessionFile = target;
          } else if (failure.endsWith("file-missing")) delete data.sessionFile;
          else if (failure.endsWith("file-empty")) data.sessionFile = "";
          else if (failure.endsWith("file-malformed")) data.sessionFile = 123;
          else if (failure === "name-missing") delete data.sessionName;
          else if (failure === "name-malformed") data.sessionName = 123;
          else if (failure === "name-mismatch") {
            p.state.sessionName = "Another actual native title";
            data.sessionName = p.state.sessionName;
          }
          p.reply(command, data);
        }
        const result = await outcome;
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(String(result.error)).not.toContain("PRIVATE-TITLE-DIAGNOSTIC");
          expect(String(result.error)).not.toContain("PRIVATE-READBACK-DIAGNOSTIC");
        }
        await cancellation;
        expect(p.updates).toEqual([]);
        expect(p.usages).toEqual([]);
        expect(p.failures).toEqual([]);
        const control = p.received.slice(before);
        expect(control.filter((command) => command.type === "set_session_name")).toHaveLength(1);
        expect(control.filter((command) => command.type === "get_session_stats")).toHaveLength(1);
        expect(control.filter((command) => command.type === "get_state")).toHaveLength(stage === "state" ? 1 : 0);
        expect(control.filter((command) => command.type === "prompt" || command.type === "abort")).toEqual([]);
        if (invalidate) {
          const nativeBefore = p.received.length;
          for (const sessionId of [source, target]) {
            await expect(p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "not adopted or restored" }] })).rejects.toThrow();
          }
          expect(p.received.slice(nativeBefore).filter((command) => command.type === "prompt")).toEqual([]);
          p.emit({ type: "response", id: command.id, command: command.type, success: true, data: { ...p.state, sessionFile: source } });
          await expect(p.connection.prompt({ sessionId: source, prompt: [{ type: "text", text: "late A cannot restore" }] })).rejects.toThrow();
          p.state.sessionFile = source;
          p.onCommand("get_state", (query) => { p.reply(query, p.state); });
          p.onCommand("get_session_stats", (query) => { p.reply(query, { sessionFile: p.state.sessionFile }); });
          const recovered = await p.connection.newSession({ cwd: directory, mcpServers: [] });
          expect(recovered.sessionId).toBe(source);
        }
        await expect(ordinaryPrompt(p, source)).resolves.toEqual({ stopReason: "end_turn" });
      } finally {
        if (held) p.reply(held, stage === "stats" ? { sessionFile: source } : p.state);
        await outcome;
        await cancellation;
      }
    },
  );

  it.each(["set_session_name", "get_session_stats", "get_state", "notification", "confirmation"] as const)(
    "keeps local cancel within its own %s wait and never sends native abort",
    async (phase) => {
      const { p, source } = await setup();
      // Once the title is committed, a cancel only waits for the title and its confirmation to drain.
      const committed = phase === "notification" || phase === "confirmation";
      const started = Promise.withResolvers<void>();
      const notificationGate = Promise.withResolvers<void>();
      let release: (() => void) | undefined;
      let gated = false;
      p.onCommand("set_session_name", (command) => {
        p.state.sessionName = String(command.name);
        const respond = () => { p.emit({ type: "response", id: command.id, command: command.type, success: true }); };
        if (phase === "set_session_name" && !gated) {
          gated = true; release = respond; started.resolve();
        } else respond();
      });
      p.onCommand("get_session_stats", (command) => {
        if (phase === "get_session_stats" && !gated) {
          gated = true;
          release = () => { p.reply(command, { sessionFile: p.state.sessionFile }); };
          started.resolve();
        } else p.reply(command, { sessionFile: p.state.sessionFile });
      });
      p.onCommand("get_state", (command) => {
        if (phase === "get_state" && !gated) {
          gated = true; release = () => { p.reply(command, p.state); }; started.resolve();
        } else p.reply(command, p.state);
      });
      p.host.update = async (notification) => {
        const holds = phase === "notification"
          ? notification.update.sessionUpdate === "session_info_update"
          : phase === "confirmation" && isRenameConfirmation(notification, "Local cancel boundary");
        if (holds && !gated) {
          gated = true; release = () => { notificationGate.resolve(); }; started.resolve();
          await notificationGate.promise;
        }
        p.updates.push(notification);
      };
      const before = p.received.length;
      const pending = p.connection.prompt({
        sessionId: source, prompt: [{ type: "text", text: "/rename Local cancel boundary" }],
      });
      let finished = false;
      const outcome = pending.then(
        (value) => { finished = true; return { ok: true as const, value }; },
        (error: unknown) => { finished = true; return { ok: false as const, error }; },
      );
      let cancellation: Promise<void> | undefined;
      let cancelFinished = false;
      try {
        await Promise.race([
          started.promise,
          outcome.then(() => { throw new Error("Local title cancel did not reach its gate"); }),
        ]);
        cancellation = p.connection.cancel({ sessionId: source });
        void cancellation.then(() => { cancelFinished = true; }, () => { cancelFinished = true; });
        p.emitBatch(unrelatedActivity(p.state.sessionId));
        await setImmediate();
        expect(finished).toBe(false);
        expect(cancelFinished).toBe(false);
        expect(p.received.slice(before).filter((command) => command.type === "abort" || command.type === "prompt")).toEqual([]);
        const resume = release;
        release = undefined;
        if (!resume) throw new Error("Cancelled title producer is missing");
        resume();
        await expect(pending).resolves.toEqual({ stopReason: committed ? "end_turn" : "cancelled" });
        await cancellation;
        expect(p.received.slice(before).filter((command) => command.type === "get_session_stats")).toHaveLength(1);
        expect(p.received.slice(before).filter((command) => command.type === "get_state")).toHaveLength(
          phase === "get_state" || committed ? 1 : 0,
        );
        expect(p.updates).toEqual(committed ? [
          explicitTitle(source, "Local cancel boundary"),
          renameConfirmation(source, "Local cancel boundary"),
        ] : []);
        expect(p.usages).toEqual([]);
        await expect(ordinaryPrompt(p, source)).resolves.toEqual({ stopReason: "end_turn" });
      } finally {
        release?.();
        notificationGate.resolve();
        await outcome;
        await cancellation?.catch(() => undefined);
      }
    },
  );

  it.each(["set_session_name", "get_session_stats", "get_state", "notification", "confirmation"] as const)(
    "fails globally on EOF while title %s is held without waiting for an unrelated outcome",
    async (phase) => {
      const { p, source } = await setup();
      const started = Promise.withResolvers<void>();
      const notificationGate = Promise.withResolvers<void>();
      let held: Record<string, unknown> | undefined;
      let gated = false;
      let closed = false;
      p.onCommand("set_session_name", (command) => {
        p.state.sessionName = String(command.name);
        if (phase === "set_session_name" && !gated) {
          gated = true; held = command; started.resolve();
        } else p.emit({ type: "response", id: command.id, command: command.type, success: true });
      });
      p.onCommand("get_session_stats", (command) => {
        if (phase === "get_session_stats" && !gated) {
          gated = true; held = command; started.resolve();
        } else p.reply(command, { sessionFile: p.state.sessionFile });
      });
      p.onCommand("get_state", (command) => {
        if (phase === "get_state" && !gated) {
          gated = true; held = command; started.resolve();
        } else p.reply(command, p.state);
      });
      p.host.update = async (notification) => {
        const holds = phase === "notification"
          ? notification.update.sessionUpdate === "session_info_update"
          : phase === "confirmation" && isRenameConfirmation(notification, "EOF cannot acknowledge me");
        if (holds && !gated) {
          gated = true; started.resolve();
          await notificationGate.promise;
        }
      };
      const pending = p.connection.prompt({
        sessionId: source, prompt: [{ type: "text", text: "/rename EOF cannot acknowledge me" }],
      });
      const outcome = pending.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      try {
        await Promise.race([
          started.promise,
          outcome.then(() => { throw new Error("Title operation did not reach its EOF gate"); }),
        ]);
        p.emitBatch(unrelatedActivity(p.state.sessionId));
        p.close();
        closed = true;
        await expect(pending).rejects.toThrow();
        expect(p.failures).toHaveLength(1);
        expect(p.usages).toEqual([]);
      } finally {
        notificationGate.resolve();
        if (held && !closed) {
          if (phase === "set_session_name") p.emit({ type: "response", id: held.id, command: held.type, success: true });
          else p.reply(held, phase === "get_session_stats" ? { sessionFile: source } : p.state);
        }
        await outcome;
      }
    },
  );

  it("does not confirm a rename when the connection fails right after the title is delivered", async () => {
    const { p, source } = await setup();
    const titleHandled = Promise.withResolvers<void>();
    p.host.update = async (notification) => {
      p.updates.push(notification);
      if (notification.update.sessionUpdate !== "session_info_update") return;
      // Close inside the title handler and let the EOF land before it returns, so the failure precedes the confirmation send.
      p.close();
      await setImmediate();
      titleHandled.resolve();
    };
    await expect(p.connection.prompt({
      sessionId: source, prompt: [{ type: "text", text: "/rename Delivered then lost" }],
    })).rejects.toThrow();
    // The prompt already failed on EOF; wait until the title send has returned and any wrongly sent confirmation would have arrived.
    await titleHandled.promise;
    await setImmediate();
    expect(p.updates).toEqual([explicitTitle(source, "Delivered then lost")]);
    expect(p.failures).toHaveLength(1);
    expect(p.usages).toEqual([]);
  });

  it.each(["session_info_update", "agent_message_chunk"] as const)(
    "fails the rename without a success response when the %s send rejects",
    async (failing) => {
      const { p, source } = await setup();
      const attempted: string[] = [];
      p.host.update = async (notification) => {
        attempted.push(notification.update.sessionUpdate);
        if (notification.update.sessionUpdate === failing) throw new Error("synthetic rename output failure");
        p.updates.push(notification);
      };
      await expect(p.connection.prompt({
        sessionId: source, prompt: [{ type: "text", text: "/rename Output cannot be delivered" }],
      })).rejects.toThrow();
      // A rejected title send never reaches the confirmation; a rejected confirmation leaves the title delivered.
      await setImmediate();
      expect(attempted).toEqual(
        failing === "session_info_update" ? ["session_info_update"] : ["session_info_update", "agent_message_chunk"],
      );
      expect(p.updates).toEqual(
        failing === "session_info_update" ? [] : [explicitTitle(source, "Output cannot be delivered")],
      );
      expect(p.failures).toHaveLength(1);
      expect(p.usages).toEqual([]);
    },
  );

  it.each(["error", "aborted"] as const)("retains ordinary NativePrompt root %s after a completed title control", async (root) => {
    const { p, source } = await setup();
    await expect(p.connection.prompt({
      sessionId: source, prompt: [{ type: "text", text: "/rename Before a real prompt" }],
    })).resolves.toEqual({ stopReason: "end_turn" });
    const prompt = ordinaryPrompt(p, source, [], root);
    if (root === "error") await expect(prompt).rejects.toThrow();
    else await expect(prompt).resolves.toEqual({ stopReason: "cancelled" });
    expect(p.failures).toEqual([]);
    await expect(ordinaryPrompt(p, source)).resolves.toEqual({ stopReason: "end_turn" });
  });
});

describe("018 startup session model", () => {
  const operations = ["new", "load", "resume", "fork"] as const;
  type Operation = typeof operations[number];

  async function setup(operation: Operation, booleanConfig = false) {
    const p = peer({ booleanConfig });
    const directory = await temporaryDirectory("omp-startup-model-");
    const source = join(directory, "source.jsonl");
    const target = join(directory, "target.jsonl");
    await Promise.all([source, target].map((file) => writeFile(file, '{"type":"session"}\n')));
    p.state.sessionFile = operation === "fork" ? source : target;
    p.onCommand("fork", (command) => {
      p.state.sessionFile = target;
      p.reply(command, { cancelled: false });
    });
    function start(sessionConfig?: unknown) {
      const request = {
        cwd: directory, sessionId: operation === "fork" ? source : target, mcpServers: [],
        ...(sessionConfig === undefined ? {} : { _meta: { lody: { sessionConfig } } }),
      };
      return operation === "new" ? p.connection.newSession(request)
        : operation === "load" ? p.connection.loadSession(request)
        : operation === "resume" ? p.connection.resumeSession(request) : p.connection.forkSession(request);
    }
    return { p, source, target, start };
  }

  describe("035 independent plan mode", () => {
    const command = { name: "plan", source: "builtin" };
    const idle = { isSettled: true, isStreaming: false, isCompacting: false, hasPendingAsyncWork: false, queuedMessageCount: 0 };
    const config = (plan_mode: unknown) => ({ version: 1, configOptionValues: { plan_mode } });

    async function fixture(operation: Operation = "new", enabled = true, ready = true) {
      const base = await setup(operation, enabled);
      const { p, target } = base;
      Object.assign(p.state, idle, { planModeEnabled: false });
      if (ready) p.emit({ type: "ready" });
      p.onCommand("set_subagent_subscription", (c) => p.reply(c, { level: c.level }));
      p.onCommand("get_available_commands", (c) => p.reply(c, { commands: [command] }));
      const toggle = (c: Record<string, unknown>) => {
        p.state.planModeEnabled = c.message === "/plan on";
        p.reply(c, { agentInvoked: false });
      };
      p.onCommand("prompt", toggle);
      const choose = (value: boolean) => p.connection.setSessionConfigOption({
        sessionId: target, configId: "plan_mode", type: "boolean", value,
      });
      return { ...base, choose, toggle };
    }

    it.each(operations)("combines %s model and boolean selections before delivery", async (operation) => {
      const { p, start, choose, target } = await fixture(operation);
      const result = await start({ ...config(true), modelId: "org/branch/leaf" });
      expect(result.configOptions).toMatchObject([
        { id: "model", currentValue: "org/branch/leaf" }, { id: "plan_mode", type: "boolean", currentValue: true },
      ]);
      expect(p.state.planModeEnabled).toBe(true);
      expect((await choose(true)).configOptions).toEqual(result.configOptions);
      expect(p.updates).toEqual([]);
      const changed = await choose(false);
      expect(changed.configOptions).toMatchObject([
        { id: "model", currentValue: "org/branch/leaf" }, { id: "plan_mode", currentValue: false },
      ]);
      expect(p.updates).toEqual([{ sessionId: target,
        update: { sessionUpdate: "config_option_update", configOptions: changed.configOptions } }]);
      const selected = await p.connection.setSessionConfigOption({ sessionId: target, configId: "model", value: "other/family/x" });
      expect(selected.configOptions).toMatchObject([
        { id: "model", currentValue: "other/family/x" }, { id: "plan_mode", currentValue: false },
      ]);
      expect(p.received.filter((c) => c.type === "prompt").map((c) => c.message)).toEqual(["/plan on", "/plan off"]);
      expect(p.usages).toEqual([]);
    });

    it.each(["missing capability", "missing ready", "no id", "no state", "absent command", "shadow", "alias", "duplicate", "unsupported"])(
      "omits an unproven boolean option (%s)", async (reason) => {
        const { p, start, choose } = await fixture("new", reason !== "missing capability", reason !== "missing ready");
        if (reason === "no id") delete p.state.sessionId;
        if (reason === "no state") delete p.state.planModeEnabled;
        if (reason === "absent command") p.onCommand("get_available_commands", (c) => p.reply(c, { commands: [] }));
        if (reason === "shadow") p.onCommand("get_available_commands", (c) => p.reply(c, { commands: [{ ...command, source: "extension" }] }));
        if (reason === "alias" || reason === "duplicate") p.onCommand("get_available_commands", (c) =>
          p.reply(c, { commands: [command, reason === "alias" ? { name: "p", source: "extension", aliases: ["plan"] } : command] }));
        if (reason === "unsupported") p.onCommand("get_available_commands", (c) =>
          p.emit({ type: "response", id: c.id, command: c.type, success: false, error: "Unknown command: get_available_commands" }));
        expect((await start()).configOptions).toMatchObject([{ id: "model" }]);
        await expect(choose(true)).rejects.toThrow();
        await expect(start(config(true))).rejects.toThrow();
        expect(p.received.some((c) => c.type === "prompt")).toBe(false);
      },
    );

    it("rejects malformed booleans before selecting a session or invoking a command", async () => {
      const { p, target, start } = await fixture();
      for (const value of ["true", null, 1, {}, "/plan on"]) await expect(start(config(value))).rejects.toThrow();
      expect(p.received).toEqual([]);
      await start(config(false));
      await expect(p.connection.setSessionConfigOption({ sessionId: target, configId: "plan_mode", value: "true" })).rejects.toThrow();
      expect(p.received.some((c) => c.type === "prompt")).toBe(false);
    });

    it("supports plan mode without a default model and discards it on session switch", async () => {
      const { p, start } = await fixture();
      p.onCommand("get_state", (c) => p.reply(c, { ...p.state, model: undefined }));
      expect((await start(config(true))).configOptions).toMatchObject([{ id: "plan_mode", currentValue: true }]);
      delete p.state.planModeEnabled;
      p.state.sessionFile = join(tmpdir(), "next-plan-session.jsonl");
      expect((await start()).configOptions).toEqual([]);
    });

    it.each(["missing", "ambiguous", "unexpected"])("validates the model catalog before a plan change (%s)", async (reason) => {
      const { p, start, choose } = await fixture();
      if (reason === "unexpected") {
        await start();
        p.state.model = { provider: "removed", id: "x", name: "Unavailable" };
        await expect(choose(true)).rejects.toThrow();
      } else {
        p.onCommand("get_available_models", (c) => {
          const models = p.state.model !== p.models[1] ? p.models : reason === "missing" ? [p.models[0]] :
            [...p.models, { provider: "other/family", id: "x", name: "Conflict" }];
          p.reply(c, { models });
        });
        await expect(start({ ...config(true), modelId: "other/family/x" })).rejects.toThrow();
      }
      expect(p.received.some((c) => c.type === "prompt")).toBe(false);
    });

    it("retains the full catalog until a native model becomes active", async () => {
      const { p, start, choose, target } = await fixture();
      p.onCommand("get_state", (c) => p.reply(c, { ...p.state, model: undefined }));
      expect((await start()).configOptions).toMatchObject([{ id: "plan_mode" }]);
      p.onCommand("get_state", (c) => p.reply(c, p.state));
      await p.connection.prompt({ sessionId: target, prompt: [{ type: "text", text: "/plan on" }] });
      expect(p.updates.at(-1)?.update).toMatchObject({ sessionUpdate: "config_option_update", configOptions: [
        { id: "model", currentValue: "fixture/model" }, { id: "plan_mode", currentValue: true },
      ] });
      expect((await choose(false)).configOptions).toMatchObject([{ id: "model" }, { id: "plan_mode", currentValue: false }]);
    });

    it.each(["revoked", "overtaken", "busy", "queued", "incomplete", "changed id", "changed file", "missing command on state"])(
      "refuses stale plan controls before writing (%s)", async (reason) => {
        const { p, start, choose } = await fixture();
        await start();
        if (reason === "overtaken") p.onCommand("get_available_commands", (c) => {
          p.emit({ type: "available_commands_update", commands: [{ ...command, source: "extension" }] });
          p.reply(c, { commands: [command] });
        });
        if (reason === "revoked") p.onCommand("get_available_commands", (c) => p.emitBatch([
          { type: "response", command: c.type, id: c.id, success: true, data: { commands: [command] } },
          { type: "available_commands_update", commands: [] },
        ]));
        if (reason === "busy") Object.assign(p.state, { isSettled: false });
        if (reason === "queued") Object.assign(p.state, { queuedMessageCount: 1 });
        if (reason === "incomplete") Object.assign(p.state, { isStreaming: undefined });
        if (reason === "changed id") p.state.sessionId = "foreign";
        if (reason === "changed file") p.state.sessionFile = "other";
        if (reason === "missing command on state") p.onCommand("get_state", (c) => p.emit({ type: "response", id: c.id, success: true, data: p.state }));
        await expect(choose(true)).rejects.toThrow();
        expect(p.received.some((c) => c.type === "prompt")).toBe(false);
      },
    );

    it.each(["agent_start", "manual_compaction_start", "auto_compaction_start", "tool_execution_start"])(
      "rejects a stale idle snapshot followed by %s before dispatch", async (type) => {
        for (const path of ["setter", "startup", "before-model", "model"]) {
          const { p, start, choose } = await fixture();
          if (path === "setter") await start();
          let catalog = path === "setter";
          p.onCommand("get_available_commands", (c) => { catalog = true; p.reply(c, { commands: [command] }); });
          p.onCommand("get_state", (c) => {
            if (!catalog || (path === "model" && p.state.model !== p.models[1])) return p.reply(c, p.state);
            p.emitBatch([{ type: "response", id: c.id, command: c.type, success: true, data: p.state }, { type }]);
          });
          const result = path === "setter" ? choose(true) : start({
            ...config(true), ...(path.endsWith("model") ? { modelId: "other/family/x" } : {}),
          });
          await expect(result).rejects.toThrow();
          if (path === "before-model") expect(p.state.model).toBe(p.models[0]);
          expect(p.received.some((c) => c.type === "prompt")).toBe(false);
        }
      },
    );

    it.each(["not local", "rejected", "wrong ticket", "unknown fields", "missing command", "model changed", "wrong id",
      "wrong file", "wrong mode", "busy", "work", "UI", "catalog", "EOF"])(
      "retires the connection after an uncertain command (%s)", async (reason) => {
        const { p, start, choose } = await fixture();
        await start();
        p.onCommand("prompt", (c) => {
          if (reason === "EOF") return p.close();
          p.state.planModeEnabled = reason !== "wrong mode";
          if (reason === "model changed") p.state.model = p.models[1];
          if (reason === "wrong id") p.state.sessionId = "foreign";
          if (reason === "wrong file") p.state.sessionFile = "other";
          if (reason === "busy") Object.assign(p.state, { isStreaming: true });
          const ack = { type: "response", command: reason === "missing command" ? undefined : c.type, id: c.id,
            success: reason !== "rejected", data: { agentInvoked: reason === "not local",
              ...(reason === "unknown fields" ? { queued: true } : {}) } };
          if (reason === "wrong ticket") return p.emitBatch([{ ...ack, id: "foreign" }, { ...ack, success: false }]);
          if (reason === "work") return p.emitBatch([ack, { type: "agent_start" }]);
          if (reason === "UI") return p.emitBatch([ack, { type: "extension_ui_request", method: "confirm" }]);
          if (reason === "catalog") return p.emitBatch([ack, { type: "available_commands_update", commands: [] }]);
          p.emit(ack);
        });
        await expect(choose(true)).rejects.toThrow();
        expect(p.failures).toHaveLength(1);
        await expect(start()).rejects.toThrow();
        expect(p.updates).toEqual([]);
      },
    );

    it("bounds a missing local ACK and blocks other commands until retirement", async () => {
      const { p, start, choose, target } = await fixture();
      await start();
      const started = Promise.withResolvers<void>();
      p.onCommand("prompt", () => started.resolve());
      vi.useFakeTimers();
      try {
        const pending = expect(choose(true)).rejects.toThrow();
        await started.promise;
        await expect(choose(false)).rejects.toThrow();
        await expect(start()).rejects.toThrow();
        await expect(p.connection.prompt({ sessionId: target, prompt: [{ type: "text", text: "concurrent" }] })).rejects.toThrow();
        await vi.advanceTimersByTimeAsync(5000);
        await pending;
        expect(p.failures).toHaveLength(1);
      } finally { vi.useRealTimers(); }
    });

    it("refreshes local slash commands once and detects a native exit after a model turn", async () => {
      const { p, start, target } = await fixture();
      await start();
      const prompt = (text: string) => p.connection.prompt({ sessionId: target, prompt: [{ type: "text", text }] });
      await prompt("/plan on");
      await prompt("/plan on");
      p.onCommand("prompt", (c) => {
        p.state.planModeEnabled = false;
        p.reply(c, { agentInvoked: true });
        p.emit({ type: "prompt_result", id: c.id, status: "completed", sessionSettled: true, agentInvoked: true });
      });
      await expect(prompt("next")).resolves.toEqual({ stopReason: "end_turn" });
      expect(p.updates.map(({ update }) => update)).toMatchObject([true, false].map((currentValue) => ({
        sessionUpdate: "config_option_update", configOptions: [{ id: "model" }, { id: "plan_mode", currentValue }],
      })));
    });

    it.each(["setter", "slash"])("rejects a failed %s configuration notification", async (reason) => {
      const { p, start, choose, target } = await fixture();
      await start();
      p.host.update = async () => { throw new Error("fixture"); };
      await expect(reason === "setter" ? choose(true) :
        p.connection.prompt({ sessionId: target, prompt: [{ type: "text", text: "/plan on" }] })).rejects.toThrow();
      expect(p.failures).toHaveLength(1);
    });
  });

  async function firstPrompt(p: Peer, sessionId: string, expectedModel: string) {
    p.onCommand("prompt", (command) => {
      const model = p.state.model;
      const messageId = `startup-${String(command.id)}`;
      p.reply(command);
      p.emitBatch([
        { type: "message_start", messageId, message: { role: "assistant" } },
        { type: "message_update", messageId, message: { role: "assistant" },
          assistantMessageEvent: { type: "text_delta", delta: `${model.provider}/${model.id}` } },
        { type: "message_end", messageId, message: { role: "assistant", provider: model.provider, model: model.id } },
        { type: "prompt_result", id: command.id, status: "completed", sessionSettled: true },
      ]);
    });
    await expect(p.connection.prompt({
      sessionId, prompt: [{ type: "text", text: "first prompt model" }],
    })).resolves.toEqual({ stopReason: "end_turn" });
    expect(p.updates.filter((notification) => notification.update.sessionUpdate === "agent_message_chunk"))
      .toEqual([{
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: expectedModel } },
      }]);
  }

  it.each(operations)("applies %s startup modelId before delivery and the first observable prompt", async (operation) => {
    const { p, target, start } = await setup(operation);
    const result = await start({
      version: 1, modelId: "org/branch/leaf", configOptionValues: { model: "other/family/x" },
    });
    expect(result.configOptions).toEqual([expect.objectContaining({ currentValue: "org/branch/leaf" })]);
    if ("sessionId" in result) expect(result.sessionId).toBe(target);
    expect(p.received.filter((command) => command.type === "set_model")).toEqual([
      expect.objectContaining({ provider: "org/branch", modelId: "leaf" }),
    ]);
    await firstPrompt(p, target, "org/branch/leaf");
  });

  it.each(operations)("consumes %s startup model option without splitting its native id", async (operation) => {
    const { p, target, start } = await setup(operation);
    const result = await start({ version: 1, configOptionValues: { model: "other/family/x" } });
    expect(result.configOptions).toEqual([expect.objectContaining({ currentValue: "other/family/x" })]);
    expect(p.received.filter((command) => command.type === "set_model")).toEqual([
      expect.objectContaining({ provider: "other", modelId: "family/x" }),
    ]);
    await firstPrompt(p, target, "other/family/x");
  });

  it.each(operations)("accepts %s startup model without a native default model", async (operation) => {
    const { p, target, start } = await setup(operation);
    let applied = false;
    p.onCommand("get_state", (command) => p.reply(command, { ...p.state, model: applied ? p.state.model : undefined }));
    p.onCommand("set_model", (command) => {
      applied = true;
      p.state.model = p.models[1]!;
      p.reply(command, p.state.model);
    });
    const result = await start({ version: 1, modelId: "other/family/x" });
    expect(result.configOptions).toEqual([expect.objectContaining({ currentValue: "other/family/x" })]);
    await firstPrompt(p, target, "other/family/x");
  });

  it.each(operations)("keeps %s startup metadata extensible and permits later live model selection", async (operation) => {
    const { p, target, start } = await setup(operation);
    await start({
      version: 1, modelId: "org/branch/leaf", configOptionValues: { model: "ignored/missing" },
      futureField: { enabled: true },
    });
    const result = await p.connection.setSessionConfigOption({
      sessionId: target, configId: "model", value: "other/family/x",
    });
    expect(result.configOptions).toEqual([expect.objectContaining({ currentValue: "other/family/x" })]);
    await firstPrompt(p, target, "other/family/x");
  });

  it.each(operations)("preserves the %s default for absent or empty startup configuration", async (operation) => {
    for (const config of [undefined, { version: 1 }, { version: 1, configOptionValues: {} }]) {
      const { p, target, start } = await setup(operation);
      const result = await start(config);
      expect(result.configOptions).toEqual([expect.objectContaining({ currentValue: "fixture/model" })]);
      expect(p.received.some((command) => command.type === "set_model")).toBe(false);
      await firstPrompt(p, target, "fixture/model");
    }
  });

  it.for([
    null, [], {}, { version: 2 }, { version: "1" },
    { version: 1, modelId: "" }, { version: 1, modelId: " " }, { version: 1, modelId: false },
    { version: 1, configOptionValues: [] }, { version: 1, configOptionValues: null },
    { version: 1, configOptionValues: { model: "" } },
    { version: 1, configOptionValues: { model: true } },
    { version: 1, modelId: "other/family/x", configOptionValues: { model: false } },
    { version: 1, configOptionValues: { thinking: "high" } },
    { version: 1, modelId: "other/family/x", configOptionValues: { thinking: "high" } },
  ])("rejects malformed sessionConfig %j", (sessionConfig) => {
    expect(() => startupConfig({ _meta: { lody: { sessionConfig } } }, {})).toThrow("configuration is invalid");
  });

  it.each(operations)("rejects malformed %s startup configuration before native session mutation", async (operation) => {
    const { p, start } = await setup(operation);
    await expect(start({ version: 1, modelId: "other/family/x", configOptionValues: { thinking: "high" } }))
      .rejects.toThrow("configuration is invalid");
    expect(p.received).toEqual([]);
  });

  it.each(operations)("rejects unknown %s startup models without delivering a usable identity", async (operation) => {
    const { p, target, start } = await setup(operation);
    await expect(start({ version: 1, modelId: "missing/model" })).rejects.toThrow();
    expect(p.received.some((command) => command.type === "set_model")).toBe(false);
    await expect(p.connection.prompt({
      sessionId: target, prompt: [{ type: "text", text: "must not run" }],
    })).rejects.toThrow();
    expect(p.received.some((command) => command.type === "prompt")).toBe(false);
  });

  it.each(operations)("does not fall back from an unknown explicit %s modelId to the model option", async (operation) => {
    const { p, start } = await setup(operation);
    await expect(start({
      version: 1, modelId: "missing/model", configOptionValues: { model: "other/family/x" },
    })).rejects.toThrow();
    expect(p.received.some((command) => command.type === "set_model" || command.type === "prompt")).toBe(false);
  });

  it.each(operations)("withholds %s startup identity when native model application fails", async (operation) => {
    for (const failure of ["reject", "response", "model", "identity", "catalog", "eof"] as const) {
      const { p, target, start } = await setup(operation);
      if (failure === "catalog") p.models.push({ provider: "other/family", id: "x", name: "Ambiguous" });
      p.onCommand("set_model", (command) => {
        if (failure === "reject") {
          p.emit({ type: "response", id: command.id, command: command.type, success: false, error: "refused" });
        } else if (failure === "eof") {
          p.close();
        } else {
          const selected = p.models[1]!;
          if (failure !== "model") p.state.model = selected;
          if (failure === "identity") p.state.sessionFile = join(tmpdir(), "different-startup-session.jsonl");
          p.reply(command, failure === "response" ? p.models[0] : selected);
        }
      });
      await expect(start({ version: 1, modelId: "other/family/x" })).rejects.toThrow();
      await expect(p.connection.prompt({
        sessionId: target, prompt: [{ type: "text", text: "failed startup must not run" }],
      })).rejects.toThrow();
      expect(p.received.some((command) => command.type === "prompt")).toBe(false);
    }
  });

  it.each(operations)("holds %s admission through startup model readback", async (operation) => {
    const { p, target, start } = await setup(operation);
    const started = Promise.withResolvers<void>();
    let held: Record<string, unknown> | undefined;
    let applied = false;
    p.onCommand("set_model", (command) => {
      applied = true;
      p.state.model = p.models[1]!;
      p.reply(command, p.state.model);
    });
    p.onCommand("get_state", (command) => {
      if (applied) {
        held = command;
        started.resolve();
      } else p.reply(command, p.state);
    });
    let delivered = false;
    const pending = start({ version: 1, modelId: "other/family/x" });
    const outcome = pending.then(
      (value) => { delivered = true; return { ok: true as const, value }; },
      (error: unknown) => { delivered = true; return { ok: false as const, error }; },
    );
    try {
      await Promise.race([
        started.promise,
        outcome.then(() => { throw new Error("Startup delivered before native model readback"); }),
      ]);
      expect(delivered).toBe(false);
      await expect(p.connection.prompt({
        sessionId: target, prompt: [{ type: "text", text: "not ready" }],
      })).rejects.toThrow();
      await expect(p.connection.newSession({ cwd: "/", mcpServers: [] })).rejects.toThrow();
      expect(p.received.some((command) => command.type === "prompt")).toBe(false);
      if (!held) throw new Error("Startup readback has no request");
      p.reply(held, p.state);
      held = undefined;
      await pending;
      await firstPrompt(p, target, "other/family/x");
    } finally {
      if (held) p.reply(held, p.state);
      await outcome;
    }
  });
});
