import type * as NodeFS from "node:fs";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { constants, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import {
  LODY_EXTENSION_METHODS as methods, type LodyClientExtensionCapabilities,
  type LodyExtensionCapabilities, type LodyExtensionRequestMap,
} from "acp-extension-core";
import type * as acp from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import commonLody from "../scripts/expected-lody-capabilities.json" with { type: "json" };
import { ArchiveChannel } from "../src/archive.js";
import { closeOnSignals, serve } from "../src/server.js";

const expectedLody = process.platform === "win32" ? commonLody : { ...commonLody, worktreeProject: { version: 1 } };

// node:fs live bindings are not configurable, so vi.spyOn(writeSync) cannot see the diagnostic.
const fsControl = vi.hoisted(() => ({
  failFd2: false,
  writes: [] as string[],
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFS>();
  return {
    ...actual,
    writeSync: ((fd: number, data: string | NodeJS.ArrayBufferView, ...rest: never[]) => {
      if (fd === 2 && fsControl.failFd2) {
        fsControl.writes.push(String(data));
        throw new Error("synthetic stderr EPIPE");
      }
      return actual.writeSync(fd, data as never, ...rest);
    }) as typeof actual.writeSync,
  };
});

type SyntheticSpawn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const tempDirectories: string[] = [];

// Every wait names its bound: a forced close needs two real 1s grace periods (SIGTERM, then SIGKILL).
const RPC_TIMEOUT_MS = 3_000;
const FORCED_CLOSE_TIMEOUT_MS = 6_000;
const STDIO_RELEASE_BOUND_MS = 2_500;

function withTimeout<T>(promise: Promise<T>, label: string, ms: number): Promise<T> {
  // Integration boundary: protect against a real ACP/child-process deadlock.
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function restorePath(value: string | undefined): void {
  if (value === undefined) delete process.env.PATH;
  else process.env.PATH = value;
}


type ForkCase = "success" | "source-missing" | "source-empty" | "wrong-source" | "cancelled" | "busy"
  | "invalid-fork" | "same-file" | "missing-file" | "empty-file" | "missing-identity" | "empty-identity" | "state-failure"
  | "streaming" | "compacting" | "pending-async" | "queued" | "hold-switch" | "hold-prompt";

const modelCatalog = [
  { provider: "fixture", id: "model", name: "Fixture" },
  { provider: "other", id: "family/x", name: "Fixture" },
  { provider: "org/branch", id: "leaf", name: "Branch" },
  { provider: "fixture", id: "fork-model", name: "Fork model" },
];
type ModelCase = "success" | "apps" | "planning" | "suggestions" | "rate-limits" | "conflict" | "empty" | "missing-current" | "malformed-catalog" | "catalog-error"
  | "set-error" | "set-invalid" | "set-wrong-return" | "state-mismatch" | "state-error" | "state-missing"
  | "state-wrong-file" | "post-catalog-conflict" | "streaming" | "compacting" | "pending-async" | "queued" | "unsettled";

async function fakeOmp(
  mode: "serve" | "mcp-session" | "fork-session" | "model-config" | "title-control" | "notify" | "exit" | "eof" | "malformed" | "missing" | "ignore-eof" | "abort-rejected",
  forkCase: ForkCase = "success",
  modelCase: ModelCase = "success",
) {
  const directory = await mkdtemp(join(tmpdir(), "acp-extension-omp-test-"));
  tempDirectories.push(directory);
  if (mode === "missing") return directory;
  const executable = join(directory, "omp");
  const sessionFile = mode === "mcp-session" || mode === "model-config" || mode === "title-control" ? join(directory, "native-session.jsonl")
    : mode === "fork-session" ? join(directory, "source-session.jsonl") : join(tmpdir(), "fake-omp-session.jsonl");
  const forkFile = join(directory, "native fork 精确.jsonl");
  if (mode === "mcp-session" || mode === "model-config" || mode === "title-control" || (mode === "fork-session" && forkCase !== "source-missing")) {
    await writeFile(sessionFile, forkCase === "source-empty" ? "" : '{"type":"session","id":"synthetic-source"}\n');
  }
  if ((mode === "fork-session" || mode === "model-config") && forkCase !== "missing-file") {
    await writeFile(forkFile, forkCase === "empty-file" ? "" : '{"type":"session","id":"synthetic-fork"}\n');
  }
  if (mode === "fork-session" || mode === "model-config" || mode === "title-control") {
    await writeFile(join(directory, "other-session.jsonl"), '{"type":"session","id":"synthetic-other"}\n');
  }
  const source = `#!/usr/bin/env node
const readline = require("node:readline");
const args = process.argv.slice(2);
if (${JSON.stringify(mode)} === "exit") process.exit(23);
if (${JSON.stringify(mode)} === "abort-rejected") {
  require("node:fs").writeFileSync(require("node:path").join(__dirname, "child.pid"), String(process.pid));
}
if (${JSON.stringify(mode)} === "ignore-eof") {
  process.on("SIGTERM", () => {});
  require("node:fs").writeFileSync(require("node:path").join(__dirname, "child.pid"), String(process.pid));
  const holdOpen = require("node:net").createServer();
  holdOpen.listen(0, "127.0.0.1");
  // Bounds the orphan if the test runner dies before its cleanup runs.
  setTimeout(() => process.exit(0), 30_000);
}
if (args.join(" ") !== "--mode rpc") process.exit(42);
if (${JSON.stringify(mode)} === "eof") process.stdout.end();
if (${JSON.stringify(mode)} === "malformed") process.stdout.write("not-json\\n");
const input = readline.createInterface({ input: process.stdin });
let currentSession = ${JSON.stringify(mode)} === "fork-session"
  ? require("node:path").join(__dirname, "other-session.jsonl") : ${JSON.stringify(sessionFile)};
let forked = false;
let fixtureReleased = false;
let heldSwitch;
let heldPrompt;
let currentModel = ${JSON.stringify(modelCatalog[0])};
let modelMutation = false;
let modelRecovered = false;
let currentTitle = "Previous user title";
let goal = null;
let holdModelType;
let heldModelResponse;
const models = ${JSON.stringify(modelCatalog)};
if (${JSON.stringify(modelCase)} === "rate-limits") currentModel = models[0] = { ...models[0], provider: "anthropic" };
const emit = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
let planModeEnabled = ${JSON.stringify(modelCase)} === "planning" ? false : undefined;
let hostTool;
let hostPrompt;
if (planModeEnabled !== undefined || ["suggestions", "apps"].includes(${JSON.stringify(modelCase)})) emit({ type: "ready" });
const availableModels = () => {
  if (${JSON.stringify(mode)} !== "model-config") return [models[0], models[3]];
  if (${JSON.stringify(modelCase)} === "empty") return [];
  if (${JSON.stringify(modelCase)} === "missing-current") return models.slice(1);
  if (${JSON.stringify(modelCase)} === "conflict" ||
      (modelMutation && !modelRecovered && ${JSON.stringify(modelCase)} === "post-catalog-conflict")) {
    return [...models, { provider: "org", id: "branch/leaf", name: "Ambiguous" }];
  }
  return models;
};
const modelResponse = (command, response) => {
  if (command.type === holdModelType) {
    holdModelType = undefined;
    heldModelResponse = response;
    process.stderr.write("synthetic-model-held:" + command.type + "\\n");
  } else response();
};
const respond = (command, data, success = true, error) =>
  process.stdout.write(JSON.stringify({ type: "response", id: command.id, command: command.type, success, data, error }) + "\\n");
const switchToSource = (command) => {
  // The selected path is independent fixture state, never an echo of sessionPath.
  currentSession = !fixtureReleased && ${JSON.stringify(forkCase)} === "wrong-source"
    ? require("node:path").join(__dirname, "other-session.jsonl") : ${JSON.stringify(sessionFile)};
  forked = false;
  respond(command, { cancelled: false });
};
input.on("line", (line) => {
  if (!["serve", "mcp-session", "fork-session", "model-config", "title-control", "notify", "ignore-eof", "abort-rejected"].includes(${JSON.stringify(mode)})) return;
  const command = JSON.parse(line);
  if (command.type === "set_subagent_subscription") return respond(command, { level: command.level });
  if (planModeEnabled !== undefined) {
    if (command.type === "get_available_commands") return respond(command, { commands: [{ name: "plan", source: "builtin" }] });
    if (command.type === "prompt" && ["/plan on", "/plan off"].includes(command.message)) {
      planModeEnabled = command.message === "/plan on";
      return respond(command, { agentInvoked: false });
    }
  }
  if (command.type === "prompt" && ${JSON.stringify(modelCase)} === "suggestions") {
    emit({ type: "extension_ui_request", id: "prefill", method: "set_editor_text", text: "  local draft  " });
    return respond(command, { agentInvoked: false });
  }
  if (command.type === "fixture_hold") {
    holdModelType = command.command;
    return;
  }
  if (command.type === "fixture_recover") {
    modelRecovered = true;
    currentSession = ${JSON.stringify(sessionFile)};
    currentModel = models[0];
    currentTitle = "Previous user title";
    process.stderr.write("synthetic-model-recovered\\n");
    return;
  }
  if (command.type === "fixture_release") {
    fixtureReleased = true;
    process.stderr.write("synthetic-fixture-released\\n");
    if (heldModelResponse) {
      const response = heldModelResponse;
      heldModelResponse = undefined;
      response();
    }
    if (heldSwitch) { switchToSource(heldSwitch); heldSwitch = undefined; }
    if (heldPrompt) {
      process.stdout.write(JSON.stringify({ type: "prompt_result", id: heldPrompt.id, status: "completed", sessionSettled: true }) + "\\n");
      heldPrompt = undefined;
    }
    return;
  }
  if (${JSON.stringify(mode)} === "mcp-session" || ${JSON.stringify(mode)} === "fork-session" || ${JSON.stringify(mode)} === "model-config" || ${JSON.stringify(mode)} === "title-control") {
    require("node:fs").appendFileSync(require("node:path").join(__dirname, "rpc-commands.jsonl"), line + "\\n");
  }
  if (${JSON.stringify(modelCase)} === "apps") {
    if (command.type === "set_host_tools") {
      hostTool = command.tools[0]?.name;
      return respond(command, { toolNames: command.tools.map(tool => tool.name) });
    }
    if (command.type === "prompt" && hostTool) {
      hostPrompt = command.id;
      respond(command, { agentInvoked: true });
      emit({ type: "agent_start" });
      emit({ type: "tool_execution_start", toolName: hostTool, toolCallId: "origin", args: { card: 1 } });
      emit({ type: "extension_ui_request", id: "ui", method: "select", approval: true, toolCallId: "origin",
        title: "Approve native call?", options: ["Approve Once", "Approve for session", "Deny"] });
      return;
    }
    if (command.type === "extension_ui_response" && command.id === "ui" && command.value === "Approve Once") {
      emit({ type: "host_tool_call", id: "host", toolName: hostTool, toolCallId: "origin", arguments: { card: 1 } });
      return;
    }
    if (command.type === "host_tool_result" && command.id === "host") {
      emit({ type: "tool_execution_end", toolCallId: "origin", toolName: hostTool, result: command.result, isError: command.isError });
      emit({ type: "prompt_result", id: hostPrompt, agentInvoked: true, status: "completed", sessionSettled: true });
      return;
    }
  }
  if (command.type === "switch_session" && ${JSON.stringify(mode)} === "fork-session") {
    if (${JSON.stringify(forkCase)} === "hold-switch") {
      heldSwitch = command;
      process.stderr.write("synthetic-switch-held\\n");
    } else switchToSource(command);
  } else if (command.type === "new_session" || command.type === "switch_session") {
    respond(command, { cancelled: false });
  } else if (command.type === "fork") {
    if (${JSON.stringify(forkCase)} === "busy") respond(command, undefined, false, "synthetic session busy");
    else if (${JSON.stringify(forkCase)} === "cancelled") respond(command, { cancelled: true });
    else if (${JSON.stringify(forkCase)} === "invalid-fork") respond(command, { cancelled: "false" });
    else {
      forked = true;
      currentModel = models[3];
      currentSession = ${JSON.stringify(forkCase)} === "same-file" ? ${JSON.stringify(sessionFile)} : ${JSON.stringify(forkFile)};
      respond(command, { cancelled: false });
    }
  } else if (command.type === "get_available_models") {
    modelResponse(command, () => {
      if (${JSON.stringify(mode)} === "model-config" && !modelRecovered && ${JSON.stringify(modelCase)} === "catalog-error")
        respond(command, undefined, false, "private-catalog-error");
      else if (${JSON.stringify(mode)} === "model-config" && !modelRecovered && ${JSON.stringify(modelCase)} === "malformed-catalog")
        respond(command, { models: [{ provider: "", id: "broken", name: "Broken" }] });
      else respond(command, { models: availableModels() });
    });
  } else if (command.type === "set_model") {
    modelResponse(command, () => {
      modelMutation = true;
      const selected = availableModels().find((model) => model.provider === command.provider && model.id === command.modelId);
      if (!selected || (!modelRecovered && ${JSON.stringify(modelCase)} === "set-error"))
        respond(command, undefined, false, "private-set-error");
      else if (!modelRecovered && ${JSON.stringify(modelCase)} === "set-invalid") respond(command, { cancelled: true });
      else {
        currentModel = selected;
        respond(command, !modelRecovered && ${JSON.stringify(modelCase)} === "set-wrong-return" ? models[0] : currentModel);
      }
    });
  } else if (command.type === "get_entries") {
    respond(command, { entries: [
      { id: "start", type: "message", parentId: null, message: { role: "user", content: "fixture" } },
      { id: "visible", type: "message", parentId: "start", message: { role: "assistant", content: "answer" } },
      { id: "other", type: "message", parentId: "start", message: { role: "assistant", content: "off branch" } },
    ], leafId: "visible" });
  } else if (command.type === "goal") {
    if (command.op === "create") goal = { id: "fixture", objective: command.objective, status: "active",
      tokensUsed: 0, timeUsedSeconds: 0, createdAt: 12000, updatedAt: 14000 };
    if (command.op === "pause") goal.status = "paused";
    if (command.op === "drop") goal = null;
    respond(command, { goal });
  } else if (command.type === "set_session_name") {
    modelResponse(command, () => {
      const cleaned = command.name.replace(/\\p{Cc}/gu, " ").replace(/ +/g, " ").trim();
      if (!cleaned) respond(command, undefined, false, "synthetic native rejected empty title");
      else {
        currentTitle = cleaned;
        require("node:fs").appendFileSync(currentSession, JSON.stringify({ type: "synthetic-title-write", title: currentTitle }) + "\\n");
        respond(command);
      }
    });
  } else if (command.type === "get_session_stats") {
    modelResponse(command, () => respond(command, {
      sessionFile: currentSession, sessionId: forked ? "native-fork-id" : "native-source-id",
      tokens: { input: 900, output: 800 }, cost: 777,
    }));
  } else if (command.type === "get_state") {
    modelResponse(command, () => {
    if ((forked && ${JSON.stringify(forkCase)} === "state-failure") ||
        (modelMutation && !modelRecovered && ${JSON.stringify(modelCase)} === "state-error")) {
      respond(command, undefined, false, "synthetic state unavailable");
    } else respond(command, {
      sessionFile: forked && ${JSON.stringify(forkCase)} === "missing-identity" ? undefined
        : forked && ${JSON.stringify(forkCase)} === "empty-identity" ? ""
        : modelMutation && !modelRecovered && ${JSON.stringify(modelCase)} === "state-missing" ? undefined
        : modelMutation && !modelRecovered && ${JSON.stringify(modelCase)} === "state-wrong-file"
          ? require("node:path").join(__dirname, "other-session.jsonl") : currentSession,
      sessionId: forked ? "native-fork-id" : "native-source-id",
      planModeEnabled,
      goal: goal && { goal },
      usageLimit: currentModel.provider === "anthropic"
        ? { stage: "low_priority", resetsAtSec: 2000000000, allowanceLeftPercent: 24, internal: "private" } : undefined,
      sessionName: ${JSON.stringify(mode)} === "title-control" ? currentTitle : undefined,
      isStreaming: !fixtureReleased && ((currentSession === ${JSON.stringify(sessionFile)} && ${JSON.stringify(forkCase)} === "streaming") || ${JSON.stringify(modelCase)} === "streaming"),
      isCompacting: !fixtureReleased && ((currentSession === ${JSON.stringify(sessionFile)} && ${JSON.stringify(forkCase)} === "compacting") || ${JSON.stringify(modelCase)} === "compacting"),
      isSettled: fixtureReleased || (currentSession !== ${JSON.stringify(sessionFile)} || !["streaming", "compacting", "pending-async", "queued"].includes(${JSON.stringify(forkCase)})) && ${JSON.stringify(modelCase)} !== "unsettled",
      hasPendingAsyncWork: !fixtureReleased && ((currentSession === ${JSON.stringify(sessionFile)} && ${JSON.stringify(forkCase)} === "pending-async") || ${JSON.stringify(modelCase)} === "pending-async"),
      queuedMessageCount: !fixtureReleased && ((currentSession === ${JSON.stringify(sessionFile)} && ${JSON.stringify(forkCase)} === "queued") || ${JSON.stringify(modelCase)} === "queued") ? 1 : 0,
      model: ${JSON.stringify(mode)} === "model-config"
        ? modelMutation && !modelRecovered && ${JSON.stringify(modelCase)} === "state-mismatch" ? models[0] : currentModel
        : { provider: "fixture", id: forked ? "fork-model" : "model", name: forked ? "Fork model" : "Fixture", input: ["text", "image"] },
    });
    });
  } else if (command.type === "prompt" && ${JSON.stringify(mode)} === "title-control" && /^\\/rename\\s*$/.test(command.message)) {
    currentTitle = "Generated fixture title";
    emit({ type: "session_info_update", title: currentTitle, sessionId: "native-source-id" });
    respond(command, { agentInvoked: false });
  } else if (command.type === "prompt" && ${JSON.stringify(mode)} === "notify") {
    // No ACK or terminal: notification failure must terminate this otherwise-live work.
    process.stdout.write(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "synthetic" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "message_end", messageId: "usage-1", message: { role: "assistant", provider: "fixture", model: "model", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } }) + "\\n");
  } else if (command.type === "prompt") {
    if (${JSON.stringify(mode)} === "fork-session" && ${JSON.stringify(forkCase)} === "hold-prompt") {
      heldPrompt = command;
      process.stderr.write("synthetic-prompt-held\\n");
      respond(command, {});
      return;
    }
    process.stdout.write(JSON.stringify({ type: "response", id: command.id, command: "prompt", success: true }) + "\\n");
    if (${JSON.stringify(mode)} === "mcp-session" || ${JSON.stringify(mode)} === "fork-session" || ${JSON.stringify(mode)} === "model-config" || ${JSON.stringify(mode)} === "title-control") {
      if (${JSON.stringify(mode)} === "fork-session") {
        require("node:fs").appendFileSync(currentSession, JSON.stringify({ type: "synthetic-prompt-write" }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "message_update", sessionId: forked ? "native-fork-id" : "native-source-id", assistantMessageEvent: { type: "text_delta", delta: "synthetic fork reply" } }) + "\\n");
      }
      if (${JSON.stringify(mode)} === "model-config") {
        emit({ type: "message_update", messageId: "reply-" + command.id, assistantMessageEvent: { type: "text_delta", delta: currentModel.provider + "/" + currentModel.id } });
        emit({ type: "message_end", messageId: "reply-" + command.id, message: {
          role: "assistant", provider: currentModel.provider, model: currentModel.id,
          usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0 },
        } });
      }
      if (${JSON.stringify(mode)} === "title-control") {
        emit({ type: "session_info_update", title: "Unknown native title frame", sessionId: "native-source-id" });
        emit({ type: "message_update", messageId: "ordinary-" + command.id, assistantMessageEvent: { type: "text_delta", delta: "ordinary native prompt" } });
      }
      process.stdout.write(JSON.stringify({ type: "prompt_result", id: command.id, agentInvoked: true, status: "completed", sessionSettled: true }) + "\\n");
    }
  } else if (command.type === "abort") {
    process.stdout.write(JSON.stringify({ type: "response", id: command.id, command: "abort", success: false }) + "\\n");
  }
});
`;
  await Promise.all([
    writeFile(executable, source, "utf8"),
    writeFile(join(directory, "omp-runner.cjs"), source, "utf8"),
  ]);
  await chmod(executable, 0o755);
  return directory;
}

// Windows fixtures launch Node directly so serve owns the runner PID without a .cmd shell.
function syntheticSpawn(directory: string, onSpawn?: (child: ChildProcess) => void): SyntheticSpawn {
  return (command, args, options) => {
    if (command !== "omp") throw new Error(`Expected synthetic OMP command, got ${command}`);
    const child = process.platform === "win32"
      ? spawn(process.execPath, [join(directory, "omp-runner.cjs"), ...args], options)
      : spawn(command, args, options);
    onSpawn?.(child);
    return child;
  };
}

// Answers the synthetic OMP RPC commands that session/new needs, for in-process ChildProcess doubles.
function answerRpc(stdin: PassThrough, stdout: PassThrough): void {
  let buffered = "";
  stdin.on("data", (bytes: Buffer) => {
    buffered += bytes.toString();
    for (;;) {
      const separator = buffered.indexOf("\n");
      if (separator < 0) break;
      const command = JSON.parse(buffered.slice(0, separator)) as { id: string; type: string };
      buffered = buffered.slice(separator + 1);
      const data = command.type === "get_state"
        ? { sessionFile: join(tmpdir(), "fake-omp-session.jsonl"), model: { provider: "fixture", id: "model", name: "Fixture" } }
        : command.type === "get_available_models" ? { models: [modelCatalog[0]] } : {};
      stdout.write(`${JSON.stringify({ type: "response", id: command.id, success: true, data })}\n`);
    }
  });
}

function noSuchProcess(): NodeJS.ErrnoException {
  const error = new Error("No such process") as NodeJS.ErrnoException;
  error.code = "ESRCH";
  return error;
}

type Deferred<T> = {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
};

type PendingRequest = Deferred<unknown>;

type Harness = {
  request<T>(method: string, params: Record<string, unknown>): Promise<T>;
  notify(method: string, params: Record<string, unknown>): void;
  respond(id: number, result: unknown): void;
  inputEvents: ("eof" | "error" | "cancel")[];
  endInput(): void;
  errorInput(reason: unknown): void;
  closed: Promise<void>;
  isClosed(): boolean;
  close(): Promise<void>;
  serverClose(): Promise<void>;
};

function harness(
  spawnProcess?: SyntheticSpawn,
  onParentFailure: (error: Error) => void = () => {},
  onOutput: (message: { id?: number; method?: string; result?: unknown; params?: unknown }, controller: WritableStreamDefaultController) => void | Promise<void> = () => {},
): Harness {
  let input!: ReadableStreamDefaultController<Uint8Array>;
  const pending = new Map<number, PendingRequest>();
  let nextId = 0;
  let buffered = "";
  const inputEvents: ("eof" | "error" | "cancel")[] = [];
  const output = new WritableStream<Uint8Array>({
    async write(bytes, controller) {
      buffered += decoder.decode(bytes, { stream: true });
      for (;;) {
        const separator = buffered.indexOf("\n");
        if (separator < 0) return;
        const line = buffered.slice(0, separator);
        buffered = buffered.slice(separator + 1);
        if (!line) continue;
        const message = JSON.parse(line) as { id?: number; method?: string; result?: unknown; params?: unknown; error?: { message?: string; code?: number } };
        await onOutput(message, controller);
        if (message.method || message.id === undefined) continue;
        const request = pending.get(message.id);
        if (!request) continue;
        pending.delete(message.id);
        if (message.error) request.reject(Object.assign(new Error(message.error.message ?? "ACP request failed"), { code: message.error.code }));
        else request.resolve(message.result);
      }
    },
  });
  const inputStream = new ReadableStream<Uint8Array>({
    start(controller) {
      input = controller;
    },
    cancel() {
      inputEvents.push("cancel");
    },
  });
  const server = serve(ndJsonStream(output, inputStream), {
    onParentFailure,
    ...(spawnProcess ? { spawnProcess } : {}),
  });
  return {
    inputEvents,
    endInput() {
      input.close();
      inputEvents.push("eof");
    },
    errorInput(reason: unknown) {
      input.error(reason);
      inputEvents.push("error");
    },
    closed: server.connection.closed,
    request<T>(method: string, params: Record<string, unknown>) {
      const id = ++nextId;
      const result = Promise.withResolvers<unknown>();
      pending.set(id, result);
      input.enqueue(encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`));
      return result.promise as Promise<T>;
    },
    respond(id: number, result: unknown) {
      input.enqueue(encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`));
    },
    notify(method: string, params: Record<string, unknown>) {
      input.enqueue(encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`));
    },
    isClosed() {
      return server.connection.signal.aborted;
    },
    async close() {
      try {
        input.close();
      } catch {
        // The ACP input may already be closed after a child failure.
      }
      await server.close();
    },
    serverClose: server.close,
  };
}

async function closeCauseFixture(
  mode: "serve" | "notify" | "title-control",
  onOutput: Parameters<typeof harness>[2] = () => {},
) {
  const directory = await fakeOmp(mode);
  const previousPath = process.env.PATH;
  const previousExitCode = process.exitCode;
  process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
  process.exitCode = 0;
  const trace: string[] = [];
  const failures: Error[] = [];
  const exited = Promise.withResolvers<void>();
  let child: ChildProcess | undefined;
  const client = harness(syntheticSpawn(directory, (owned) => {
    child = owned;
    owned.once("exit", () => {
      trace.push("owned-child-exit");
      exited.resolve();
    });
  }), (error) => {
    trace.push("parent-failure");
    failures.push(error);
  }, onOutput);
  void client.closed.then(() => { trace.push("sdk-closed"); });
  return {
    directory, client, failures, trace, exited: exited.promise,
    get child() { return child; },
    async cleanup() {
      const result = await Promise.allSettled([client.close()]);
      restorePath(previousPath);
      process.exitCode = previousExitCode;
      return result;
    },
  };
}

describe("016 ACP close cause", () => {
  it("reports one parent failure and exit 1 when a real output write rejects with parent input open", async () => {
    const writeFault = Promise.withResolvers<void>();
    const responses: { id?: number; result?: unknown }[] = [];
    let faultCount = 0;
    const fixture = await closeCauseFixture("notify", (message) => {
      if (message.method === "session/update") {
        faultCount += 1;
        fixture.trace.push("output-write-rejected");
        writeFault.resolve();
        throw new Error("synthetic real output rejection");
      }
      responses.push(message);
    });
    let cleanup: PromiseSettledResult<void>[] = [];
    try {
      await fixture.client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const session = await fixture.client.request<acp.NewSessionResponse>("session/new", {
        cwd: fixture.directory, mcpServers: [],
      });
      const successesBefore = responses.filter((message) => message.id !== undefined && message.result !== undefined).length;
      let pendingSucceeded = false;
      void fixture.client.request("session/prompt", {
        sessionId: session.sessionId, prompt: [{ type: "text", text: "notification failure without caller EOF" }],
      }).then(() => { pendingSucceeded = true; }, () => {});
      await withTimeout(writeFault.promise, "016 real output write rejection", RPC_TIMEOUT_MS);
      await withTimeout(fixture.client.closed, "016 SDK close after write rejection", RPC_TIMEOUT_MS);
      await withTimeout(fixture.exited, "016 owned OMP exit after write rejection", FORCED_CLOSE_TIMEOUT_MS);
      expect(fixture.client.inputEvents).not.toContain("eof");
      expect(fixture.client.inputEvents).not.toContain("error");
      expect(faultCount).toBe(1);
      expect(pendingSucceeded).toBe(false);
      expect(responses.filter((message) => message.id !== undefined && message.result !== undefined)).toHaveLength(successesBefore);
      expect(fixture.child?.pid).toBeDefined();
      expect(processExists(fixture.child!.pid!)).toBe(false);
      if (process.platform !== "win32") expect(processExists(-fixture.child!.pid!)).toBe(false);
      expect(process.exitCode).toBe(1);
      expect(fixture.failures).toHaveLength(1);
      expect(fixture.trace.indexOf("output-write-rejected")).toBeLessThan(fixture.trace.indexOf("sdk-closed"));
      expect(fixture.trace.indexOf("parent-failure")).toBeLessThan(fixture.trace.indexOf("sdk-closed"));
    } finally {
      cleanup = await fixture.cleanup();
    }
    expect(cleanup[0]?.status).toBe("fulfilled");
  });

  it("closes from actual decoded input EOF without explicit server close and leaves exit 0", async () => {
    const fixture = await closeCauseFixture("serve");
    let cleanup: PromiseSettledResult<void>[] = [];
    try {
      await fixture.client.request("session/new", { cwd: fixture.directory, mcpServers: [] });
      fixture.trace.push("parent-input-eof-requested");
      fixture.client.endInput();
      await withTimeout(fixture.client.closed, "016 decoded EOF SDK close", RPC_TIMEOUT_MS);
      await withTimeout(fixture.exited, "016 decoded EOF owned process exit", FORCED_CLOSE_TIMEOUT_MS);
      expect(fixture.client.inputEvents).toEqual(["eof"]);
      expect(fixture.trace.indexOf("parent-input-eof-requested")).toBeLessThan(fixture.trace.indexOf("sdk-closed"));
      expect(fixture.failures).toEqual([]);
      expect(process.exitCode).toBe(0);
      expect(fixture.child?.pid).toBeDefined();
      expect(processExists(fixture.child!.pid!)).toBe(false);
      if (process.platform !== "win32") expect(processExists(-fixture.child!.pid!)).toBe(false);
    } finally {
      cleanup = await fixture.cleanup();
    }
    expect(cleanup[0]?.status).toBe("fulfilled");
  });

  it.each([
    { label: "an Error whose text resembles normal closure", reason: new Error("ACP connection closed") },
    { label: "an undefined error reason", reason: undefined },
  ])("does not treat an actual errored input as graceful EOF: $label", async ({ reason }) => {
    const fixture = await closeCauseFixture("serve");
    let cleanup: PromiseSettledResult<void>[] = [];
    try {
      await fixture.client.request("session/new", { cwd: fixture.directory, mcpServers: [] });
      fixture.trace.push("parent-input-error-requested");
      fixture.client.errorInput(reason);
      await withTimeout(fixture.client.closed, "016 errored source SDK close", RPC_TIMEOUT_MS);
      await withTimeout(fixture.exited, "016 errored source owned process exit", FORCED_CLOSE_TIMEOUT_MS);
      expect(fixture.client.inputEvents).toContain("error");
      expect(fixture.client.inputEvents).not.toContain("eof");
      expect(fixture.failures).toHaveLength(1);
      expect(process.exitCode).toBe(1);
      expect(fixture.child?.pid).toBeDefined();
      expect(processExists(fixture.child!.pid!)).toBe(false);
      if (process.platform !== "win32") expect(processExists(-fixture.child!.pid!)).toBe(false);
    } finally {
      cleanup = await fixture.cleanup();
    }
    expect(cleanup[0]?.status).toBe("fulfilled");
  });

  it("keeps explicit close graceful when its derived decoded EOF follows", async () => {
    const fixture = await closeCauseFixture("serve");
    let cleanup: PromiseSettledResult<void>[] = [];
    try {
      await fixture.client.request("session/new", { cwd: fixture.directory, mcpServers: [] });
      fixture.trace.push("explicit-close-requested");
      await withTimeout(fixture.client.serverClose(), "016 explicit server close", FORCED_CLOSE_TIMEOUT_MS);
      fixture.client.endInput();
      await withTimeout(fixture.client.closed, "016 EOF after explicit close", RPC_TIMEOUT_MS);
      expect(fixture.failures).toEqual([]);
      expect(process.exitCode).toBe(0);
      expect(fixture.child?.pid).toBeDefined();
      expect(processExists(fixture.child!.pid!)).toBe(false);
      if (process.platform !== "win32") expect(processExists(-fixture.child!.pid!)).toBe(false);
    } finally {
      cleanup = await fixture.cleanup();
    }
    expect(cleanup[0]?.status).toBe("fulfilled");
  });

  it("keeps a decoded EOF first cause when an already-entered output write rejects later", async () => {
    const entered = Promise.withResolvers<void>();
    const releaseWrite = Promise.withResolvers<void>();
    const rejected = Promise.withResolvers<void>();
    const fixture = await closeCauseFixture("notify", async (message) => {
      if (message.method !== "session/update") return;
      fixture.trace.push("output-write-entered");
      entered.resolve();
      try {
        await releaseWrite.promise;
      } catch (error) {
        fixture.trace.push("output-write-rejected");
        rejected.resolve();
        throw error;
      }
    });
    let cleanup: PromiseSettledResult<void>[] = [];
    try {
      const session = await fixture.client.request<acp.NewSessionResponse>("session/new", {
        cwd: fixture.directory, mcpServers: [],
      });
      let pendingSucceeded = false;
      void fixture.client.request("session/prompt", {
        sessionId: session.sessionId, prompt: [{ type: "text", text: "held real output write" }],
      }).then(() => { pendingSucceeded = true; }, () => {});
      await withTimeout(entered.promise, "016 output sink entered", RPC_TIMEOUT_MS);
      fixture.trace.push("parent-input-eof-requested");
      fixture.client.endInput();
      await withTimeout(fixture.client.closed, "016 EOF wins before held write rejects", RPC_TIMEOUT_MS);
      await withTimeout(fixture.exited, "016 EOF first owned process exit", FORCED_CLOSE_TIMEOUT_MS);
      expect(fixture.trace).not.toContain("output-write-rejected");
      expect(fixture.failures).toEqual([]);
      expect(process.exitCode).toBe(0);
      releaseWrite.reject(new Error("synthetic late output rejection"));
      await withTimeout(rejected.promise, "016 release rejected output producer", RPC_TIMEOUT_MS);
      // Drain the already-rejected Writable/SDK promise chain, not a wall-clock success delay.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(fixture.trace.indexOf("sdk-closed")).toBeLessThan(fixture.trace.indexOf("output-write-rejected"));
      expect(fixture.client.inputEvents).toEqual(["eof"]);
      expect(pendingSucceeded).toBe(false);
      expect(fixture.failures).toEqual([]);
      expect(process.exitCode).toBe(0);
      expect(fixture.child?.pid).toBeDefined();
      expect(processExists(fixture.child!.pid!)).toBe(false);
      if (process.platform !== "win32") expect(processExists(-fixture.child!.pid!)).toBe(false);
    } finally {
      releaseWrite.resolve();
      cleanup = await fixture.cleanup();
    }
    expect(cleanup[0]?.status).toBe("fulfilled");
  });
});

afterEach(async () => {
  for (const directory of tempDirectories.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("Core title-marker archive over ACP", () => {
  const initial = { protocolVersion: 1, clientCapabilities: {} };
  const parameter = (file: string) => ({ sessionId: file });
  const archive = "_lody/session/archive";
  const undo = "_lody/session/unarchive";
  const anchorId = "11111111-1111-1111-1111-111111111111";
  const targetId = "22222222-2222-2222-2222-222222222222";
  const name = (id: string) => "2027-01-01T00-00-00-000Z_" + id + ".jsonl";
  const line = (value: unknown) => Buffer.from(JSON.stringify(value) + "\n");

  afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

  async function fixture(problem = "", version = "19.9.1") {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "omp-archive-acp-")));
    tempDirectories.push(directory);
    const target = join(directory, name(targetId));
    const anchor = { sessionId: anchorId, sessionFile: join(directory, name(anchorId)) };
    const log = Buffer.concat([
      line({ type: "title", v: 1, title: "do not forward" }),
      line({ type: "session", version: 3, id: targetId, cwd: process.cwd() }),
    ]);
    await writeFile(target, log);
    const commands: string[] = [];
    const writes: Record<string, string>[] = [];
    const pending = Promise.withResolvers<void>();
    let respond!: (ok: boolean) => void;
    const state = { ...anchor, isSettled: true };
    const spawn: SyntheticSpawn = (command, args, options) => {
      expect([command, ...args]).toEqual(["omp", "--mode", "rpc"]);
      expect(options.cwd).toBe(process.cwd());
      expect(options.stdio).toEqual(["pipe", "pipe", "pipe", "pipe"]);
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      stderr.end(); // This double has no child exit to release its diagnostic pipe.
      stdin.on("data", (chunk) => {
        const frame = JSON.parse(chunk);
        commands.push(frame.type);
        const data = frame.type === "get_state" ? state : {};
        stdout.write(line({ type: "response", command: frame.type, id: frame.id, success: true, data }));
      });
      const pipe = new Duplex({
        read() {},
        write(chunk, _encoding, done) {
          const request = JSON.parse(chunk.toString());
          writes.push(request);
          const { id, name, action } = request;
          respond = (ok) => { pipe.push(line({ id, name, action, ok })); };
          if (problem === "pause") pending.resolve();
          else respond(problem !== "refuse");
          done();
        },
      });
      const greeting = line({
        nonce: problem === "nonce" ? "wrong" : options.env?.ACP_OMP_ARCHIVE_CHANNEL,
        protocol: 1, version,
        cwd: problem === "cwd" ? directory : process.cwd(),
        sessionFile: problem === "file" ? join(directory, "other", name(anchorId)) : anchor.sessionFile,
        sessionId: problem === "id" ? targetId : anchor.sessionId,
      });
      if (problem === "missing") pipe.push(null);
      else {
        pipe.push(greeting.subarray(0, 10));
        pipe.push(greeting.subarray(10));
      }
      return Object.assign(new EventEmitter(), { stdin, stdout, stderr, stdio: [stdin, stdout, stderr, pipe] }) as unknown as ChildProcess;
    };
    vi.stubEnv("ACP_OMP_ARCHIVE", "1");
    const client = harness(spawn);
    const capability = async () => {
      const result = await client.request<{ agentCapabilities: { _meta: { lody: { sessionArchive?: unknown } } } }>("initialize", initial);
      return result.agentCapabilities._meta.lody.sessionArchive;
    };
    return { client, capability, state, log, target, commands, writes, pending: pending.promise, respond: () => respond(true) };
  }

  it("keeps each Core capability conditional while supporting the whole set on a paired, negotiated client", async () => {
    const { client, commands, writes } = await fixture();
    try {
      const offered = {
        promptSuggestions: { version: 1 }, subagentEvents: { version: 1 },
        elicitation: { version: 1, answerNotes: true }, mcpApps: { version: 1 },
      } satisfies Required<LodyClientExtensionCapabilities>;
      const response = await client.request<acp.InitializeResponse>("initialize", {
        protocolVersion: 1, clientCapabilities: { _meta: { lody: offered } },
      });
      const all = {
        ...commonLody, worktreeProject: { version: 1 }, mcpApps: { version: 1 },
        sessionArchive: { version: 1, mode: "title-marker" },
      } satisfies Record<keyof LodyExtensionCapabilities, unknown>;
      expect(response.agentCapabilities?._meta?.lody).toEqual(all);
      expect(response.agentCapabilities?.mcpCapabilities).toEqual({ acp: true });
      expect(response.agentCapabilities).not.toHaveProperty("loadSession");
      expect(commands).toEqual(["get_state"]);
      expect(writes).toEqual([]);
    } finally { await client.close(); }
  });

  it("never starts an archive process or enables either method by default", async () => {
    vi.stubEnv("ACP_OMP_ARCHIVE", undefined);
    let launched = false;
    const client = harness(() => { launched = true; throw new Error("unexpected launch"); });
    try {
      await client.request("initialize", initial);
      for (const method of [archive, undo]) await expect(client.request(method, parameter("/unused"))).rejects.toMatchObject({ code: -32600 });
      expect(launched).toBe(false);
    } finally { await client.close(); }
  });

  it.each(["19.9.3", "19.9.2-beta.1", "19.9.20", "19.10.0"])("refuses an unverified archive version %s", async (version) => {
    const { client, capability, target, writes } = await fixture("", version);
    try {
      expect(await capability()).toBeUndefined();
      for (const method of [archive, undo]) {
        await expect(client.request(method, parameter(target))).rejects.toMatchObject({ code: -32600 });
      }
      expect(writes).toEqual([]);
    } finally { await client.close(); }
  });

  it.each(["missing", "nonce", "cwd", "file", "id"])("does not advertise a bridge with a %s mismatch", async (problem) => {
    const { client, capability, target, writes } = await fixture(problem);
    try {
      expect(await capability()).toBeUndefined();
      await expect(client.request(archive, parameter(target))).rejects.toMatchObject({ code: -32600 });
      expect(writes).toEqual([]);
    } finally { await client.close(); }
  });

  it.each(["19.9.0", "19.9.1", "19.9.2"])("uses only the verified cold identity, digest and action on %s", async (version) => {
    const { client, capability, target, commands, writes, state, log } = await fixture("", version);
    try {
      await expect(client.request(archive, parameter(target))).rejects.toMatchObject({ code: -32600 });
      expect(await capability()).toEqual({ version: 1, mode: "title-marker" });
      for (const params of [null, {}, { sessionId: 3 }, { sessionId: target, title: "no" }, parameter("relative")]) {
        await expect(client.request(archive, params as Record<string, unknown>)).rejects.toBeDefined();
      }
      await expect(client.request(archive, parameter(state.sessionFile))).rejects.toMatchObject({ code: -32600 });
      await expect(client.request(archive, parameter(target + ".other"))).rejects.toMatchObject({ code: -32600 });
      state.isSettled = false;
      await expect(client.request(archive, parameter(target))).rejects.toMatchObject({ code: -32600 });
      state.isSettled = true;
      for (const method of [archive, undo]) await expect(client.request(method, parameter(target))).resolves.toEqual({});
      expect(writes).toEqual(["archive", "unarchive"].map((action) => ({
        action, name: name(targetId), digest: createHash("sha256").update(log).digest("hex"), id: expect.any(String),
      })));
      expect(writes[0].id).not.toBe(writes[1].id);
      expect(new Set(commands)).toEqual(new Set(["get_state"]));
      state.sessionId = targetId;
      await expect(client.request(archive, parameter(target))).rejects.toMatchObject({ code: -32600 });
      expect(writes).toHaveLength(2);
    } finally { await client.close(); }
  });

  it("rejects a native refusal without returning a title or path", async () => {
    const { client, capability, target } = await fixture("refuse");
    try {
      await capability();
      await expect(client.request(archive, parameter(target))).rejects.toMatchObject({ code: -32600, message: "Invalid request: OMP could not confirm the archive change" });
    } finally { await client.close(); }
  });

  it("excludes session changes and other requests while a native writer holds the target", async () => {
    const { client, capability, target, pending, respond, writes, commands } = await fixture("pause");
    try {
      await capability();
      const result = client.request(archive, parameter(target));
      await pending;
      await expect(client.request(undo, parameter(target))).rejects.toMatchObject({ code: -32600 });
      await expect(client.request("session/new", { cwd: process.cwd(), mcpServers: [] })).rejects.toBeDefined();
      await expect(client.request("_lody/session/history/read", parameter(target))).rejects.toBeDefined();
      expect(new Set(commands)).toEqual(new Set(["get_state"]));
      expect(writes).toHaveLength(1);
      respond();
      await expect(result).resolves.toEqual({});
    } finally { await client.close(); }
  });

  it.each(["timeout", "oversized", "utf8", "extra", "id", "action", "name", "close"])(
    "retires a lost or ambiguous native outcome (%s), with no replay", async (fault) => {
      vi.useFakeTimers();
      const failures: Error[] = [];
      const pipe = new Duplex({
        read() {},
        write(chunk, _encoding, done) {
          const { id, action, name } = JSON.parse(chunk.toString());
          const ack = line({ id, action, name, ok: true, ...(["id", "action", "name"].includes(fault) ? { [fault]: "other" } : {}) });
          if (fault === "oversized") pipe.push(Buffer.alloc(8193));
          else if (fault === "utf8") pipe.push(Buffer.from([0xff, 10]));
          else if (fault === "extra") pipe.push(Buffer.concat([ack, ack]));
          else if (fault === "close") pipe.push(null);
          else if (fault !== "timeout") pipe.push(ack);
          done();
        },
      });
      const channel = new ArchiveChannel(pipe, "nonce", (error) => failures.push(error));
      pipe.push(line({ protocol: 1, nonce: "nonce", version: "19.9.0", cwd: process.cwd(),
        sessionId: anchorId, sessionFile: join(process.cwd(), name(anchorId)) }));
      expect(await channel.pair(async () => {})).toBe(true);
      const action = channel.change("archive", name(targetId), "a".repeat(64));
      if (fault === "timeout") await vi.advanceTimersByTimeAsync(10_000);
      expect(await action).toBe(false);
      expect(await channel.change("unarchive", name(targetId), "b".repeat(64))).toBe(false);
      expect(failures.map((error) => error.message)).toEqual(["OMP archive outcome is unknown"]);
      expect(pipe.destroyed).toBe(true);
    },
  );

  it("stops waiting for an absent optional extension without retiring ordinary OMP", async () => {
    vi.useFakeTimers();
    const failures: Error[] = [];
    const pipe = new PassThrough();
    const channel = new ArchiveChannel(pipe, "nonce", (error) => failures.push(error));
    const result = channel.pair(async () => { throw new Error("unexpected handshake"); });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await result).toBe(false);
    expect(failures).toEqual([]);
    expect(pipe.destroyed).toBe(true);
  });
});

describe.skipIf(process.platform === "win32")("native startup fork over ACP", () => {
  const parent = "01a2d0f9-dffa-756f-9056-4b14be4cb151";
  const anchor = "01a2d0f9-ebc6-75c8-b059-c5e99912660b";
  const name = (id: string) => "2027-01-01T00-00-00-000Z_" + id + ".jsonl";
  const line = (row: unknown) => JSON.stringify(row) + "\n";
  const user = { type: "message", id: "u", parentId: null, message: { role: "user", content: "hello", timestamp: 1 } };
  const answer = { type: "message", id: "a", parentId: "u",
    message: { role: "assistant", content: "response", provider: "fixture", model: "model", timestamp: 2, stopReason: "stop" } };
  const activation = { type: "custom", id: "c", parentId: "a", customType: "session_activation" };

  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs(); });

  type LateWork = {
    after: "get_available_models" | "set_model";
    state?: Record<string, unknown>;
    event?: Record<string, unknown>;
  };

  async function fixture(problem = "", late?: LateWork) {
    vi.stubEnv("ACP_OMP_ARCHIVE", "0");
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "omp held source ")));
    tempDirectories.push(cwd);
    const source = join(cwd, name(parent));
    const project = problem === "cut" || problem === "earlier" ? process.cwd() : cwd;
    const original = { type: "session", version: 3, id: parent, cwd: project };
    const header = problem === "extra root" ? { ...original, additionalDirectories: [cwd] }
      : problem === "wrong project" ? { ...original, cwd: dirname(cwd) } : original;
    const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(1024)]);
    const digest = "blob:sha256:" + createHash("sha256").update(png).digest("hex");
    const generated = (data: string, result = data) => ({ ...answer, message: { ...answer.message,
      api: "openai-responses", responseId: "response-1",
      content: [{ type: "image", mimeType: "image/png", data }],
      providerPayload: { type: "openaiResponsesHistory", provider: "fixture",
        items: [{ type: "image_generation_call", status: "completed", id: "g", result }] },
    } });
    const picture = (data: string) => ({ ...user, message: { ...user.message,
      content: [{ type: "text", text: "hello" }, { type: "image", mimeType: "image/png", data }] } });
    const scheduled = { type: "custom", customType: "scheduled_prompts", id: "s", parentId: null,
      data: { nextId: 2, prompts: [{ id: 1, createdAt: 10, dueAt: 100, text: "later" }] } };
    const rows = problem === "partial" ? [user] : problem === "sibling" ? [user, { ...answer, id: "old" }, answer]
      : problem === "goal" ? [user, { type: "mode_change", id: "mode", parentId: "u", mode: "goal" }, { ...answer, parentId: "mode" }]
      : problem === "scheduled" ? [scheduled, { ...user, parentId: "s" }, answer]
      : problem.startsWith("image") ? [picture(digest), answer]
      : problem.startsWith("generated") ? [user, generated(digest)]
      : problem === "earlier" ? [user, answer, { ...user, id: "u2", parentId: "a", message: { ...user.message, timestamp: 3 } },
        { ...answer, id: "a2", parentId: "u2", message: { ...answer.message, timestamp: 4 } }]
      : [user, answer];
    const bytes = [header, ...rows].map(line).join("");
    await writeFile(source, bytes);
    const processes: ChildProcess[] = [];
    const commands: string[] = [];
    const launched: string[][] = [];
    const errors: Error[] = [];
    const draining = Promise.withResolvers<void>();
    const drained = Promise.withResolvers<void>();
    const checking = Promise.withResolvers<void>();
    const stalled = Promise.withResolvers<void>();
    const cuts: string[] = [];
    const output: unknown[] = [];
    let target = "";
    const start: SyntheticSpawn = (file, args, options) => {
      const isFork = args.includes("--fork");
      if (processes.some((p) => p.exitCode === null)) throw new Error("overlapping processes");
      launched.push([file, ...args]);
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const child = Object.assign(new EventEmitter(), {
        pid: 931000 + launched.length, exitCode: null, signalCode: null, stdin, stdout, stderr,
        stdio: [stdin, stdout, stderr], unref() {},
      }) as unknown as ChildProcess;
      processes.push(child);
      const next = isFork ? args.at(-1)! : anchor;
      const sessionFile = join(cwd, name(next));
      const state = { sessionId: next, sessionFile, isSettled: true, isStreaming: false, isCompacting: false,
        queuedMessageCount: 0, hasPendingAsyncWork: false, model: modelCatalog[0] };
      const copy = { ...original, id: next, parentSession: problem === "parent" ? anchor : parent, forkTrigger: "fork" };
      const records = [...rows, { ...activation, parentId: rows.at(-1)!.id }];
      const send = (value: unknown) => stdout.write(line(value));
      if (isFork) target = sessionFile;
      const stored = problem === "storage" ? [user, { ...answer, message: { ...answer.message, content: "changed" } }, activation]
        : records;
      const prepared = isFork ? writeFile(sessionFile, [copy, ...stored].map(line).join("")) : undefined;
      let early = isFork && problem === "early state";
      const ready = () => send({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2],
        maxFrameBytes: 1 << 20, maxReassembledFrameBytes: 64 << 20 });
      if (!early) ready();
      stdin.on("data", async (chunk) => {
        const command = JSON.parse(chunk);
        commands.push(command.type);
        const reply = (data: unknown) => send({ id: command.id, type: "response", command: command.type, success: true, data });
        if (command.type === "negotiate_protocol") return reply({ protocolVersion: 2 });
        if (command.type === "get_session_lease") {
          if (problem === "lease timeout") { stalled.resolve(); await drained.promise; }
          return reply({
            held: problem === "other lease" ? [anchor] : problem === "multiple" ? [anchor, parent] : [parent],
            unknown: problem === "unknown" ? [parent] : [], ...(problem === "ambiguous" ? { error: true } : {}),
          });
        }
        if (command.type === "get_state") {
          if (isFork) {
            await prepared;
            checking.resolve();
            if (early) { early = false; ready(); }
            if (problem === "stall") return;
            if (problem === "exit") { child.emit("exit", 2, null); return; }
            if (problem === "child") return reply({ ...state, sessionId: anchor });
            if (problem === "busy") return reply({ ...state, isStreaming: true });
            if (late && commands.includes(late.after)) {
              const response = { id: command.id, type: "response", command: command.type, success: true,
                data: { ...state, ...late.state } };
              return stdout.write(line(response) + (late.event ? line(late.event) : ""));
            }
          }
          return reply(state);
        }
        if (command.type === "get_entries") {
          if (problem === "copy timeout") { stalled.resolve(); return; }
          if (problem === "changed") await writeFile(source, bytes + line(activation));
          const imageBytes = problem === "image changed" ? Buffer.concat([png, Buffer.from([1])]) : png;
          const image = imageBytes.toString("base64");
          const entries = problem.startsWith("image") ? [picture(image), answer, activation]
            : problem.startsWith("generated") ? [user, generated(image, problem === "generated changed" ? "AAAA" : image), activation]
            : problem === "rpc" ? [user, { ...answer, message: { ...answer.message, content: "unrelated" } }, activation]
            : problem === "extra" ? [...records, { ...activation, id: "extra", parentId: "c", customType: "other" }] : records;
          return reply({ entries, leafId: entries.at(-1)?.id });
        }
        if (command.type === "get_available_models") return reply({ models: modelCatalog });
        if (command.type === "set_model") { state.model = modelCatalog[1]; return reply(state.model); }
        if (command.type === "set_subagent_subscription") return reply({ level: command.level });
        if (command.type === "prompt") {
          reply({});
          send({ type: "prompt_result", id: command.id, status: "completed", agentInvoked: true, sessionSettled: true });
          return;
        }
        reply({});
      });
      return child;
    };

    vi.spyOn(process, "kill").mockImplementation(((pid: number, signal: NodeJS.Signals | number) => {
      const child = processes.find((p) => p.pid === -pid);
      if (!child || child.exitCode !== null) throw noSuchProcess();
      if (signal === 0) return true;
      const exit = () => {
        for (const stream of [child.stdin, child.stdout, child.stderr]) stream!.destroy();
        Object.assign(child, { exitCode: 0 });
        child.emit("exit", 0, null);
      };
      if (problem === "stuck") { draining.resolve(); return true; }
      if (child === processes[0] && signal === "SIGTERM" && problem === "wait") {
        draining.resolve();
        void drained.promise.then(exit);
      } else queueMicrotask(exit);
      return true;
    }) as typeof process.kill);
    const client = harness(start, (error) => { errors.push(error); }, (frame) => {
      if (frame.method) output.push(frame);
      if (frame.method === "session/update") {
        const turn = (frame.params as acp.SessionNotification).update._meta?.lody as { turnId?: string } | undefined;
        if (turn?.turnId) cuts.push(turn.turnId);
      }
    });
    await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const request = { cwd: project, sessionId: source, mcpServers: [] };
    const fork = (meta: unknown = {}) => client.request<acp.ForkSessionResponse>("session/fork", { ...request, _meta: { lody: meta } });
    return { source, bytes, client, commands, processes, launched, errors, output, fork, request, draining, drained, checking, cuts, stalled,
      target: () => target };
  }

  it("retires only the probe, then binds the independently verified native child with the requested model", async () => {
    const f = await fixture();
    try {
      const next = await f.fork({ sessionConfig: { version: 1, modelId: "other/family/x" } });
      const id = f.launched[1].at(-1);
      expect(f.launched).toEqual([["omp", "--mode", "rpc"], ["omp", "--mode", "rpc", "--fork", f.source, "--session-id", id]]);
      expect(id).toMatch(/^[a-f0-9-]{36}$/u);
      expect(f.processes[0].exitCode).toBe(0);
      expect(f.processes[1].exitCode).toBeNull();
      expect(next.sessionId).toBe(f.target());
      expect(next.configOptions).toContainEqual(expect.objectContaining({ currentValue: "other/family/x" }));
      expect(await readFile(f.source, "utf8")).toBe(f.bytes);
      expect(f.commands).not.toContain("switch_session");
      expect(f.commands).not.toContain("fork");
      expect(f.commands).not.toContain("prompt");
      const prompt = [{ type: "text", text: "next" }];
      await expect(f.client.request("session/prompt", { sessionId: f.source, prompt })).rejects.toThrow();
      await expect(f.client.request("session/prompt", { sessionId: next.sessionId, prompt })).resolves.toEqual({ stopReason: "end_turn" });
    } finally { await f.client.close(); }
    expect(f.processes.every((p) => p.exitCode === 0)).toBe(true);
    expect(f.errors).toEqual([]);
  });

  it("waits for the v2 acknowledgement when the child's first state precedes it", async () => {
    const f = await fixture("early state");
    try {
      const fork = await f.fork();
      expect(fork.sessionId).toBe(f.target());
      expect(f.errors).toEqual([]);
    } finally { await f.client.close(); }
  });

  it.each(["cut", "earlier"])("uses a history cut only at the durable tip (%s)", async (mode) => {
    const f = await fixture(mode);
    try {
      await f.client.request(methods.sessionHistoryRead, { sessionId: f.source });
      expect(f.cuts).toHaveLength(mode === "cut" ? 1 : 2);
      const fork = f.fork({ forkAtTurn: { version: 1, turnId: f.cuts[0] } });
      if (mode === "cut") {
        expect((await fork).sessionId).toBe(f.target());
      } else {
        await expect(fork).rejects.toThrow();
        expect(f.launched).toHaveLength(1);
        const latest = f.cuts[1];
        f.cuts.length = 0;
        await f.client.request(methods.sessionHistoryRead, { sessionId: f.source });
        expect(f.cuts.at(-1)).toBe(latest);
        const next = await f.fork({ forkAtTurn: { version: 1, turnId: latest } });
        expect(next.sessionId).toBe(f.target());
      }
      expect(await readFile(f.source, "utf8")).toBe(f.bytes);
      expect(f.commands).not.toContain("switch_session");
    } finally { await f.client.close(); }
  });

  it.each(["unknown", "multiple", "ambiguous", "other lease", "sibling", "partial", "goal", "scheduled", "wrong project", "extra root"])(
    "does not start a fork for %s evidence", async (problem) => {
      const f = await fixture(problem);
      try {
        await expect(f.fork()).rejects.toThrow();
        expect(f.launched).toEqual([["omp", "--mode", "rpc"]]);
        expect(f.commands).not.toContain("switch_session");
        expect(f.commands).not.toContain("prompt");
        expect(await readFile(f.source, "utf8")).toBe(f.bytes);
        expect(f.errors).toEqual([]);
      } finally { await f.client.close(); }
    });

  it.each(["image", "generated"])("verifies the persisted digest of an inline %s block", async (mode) => {
    const f = await fixture(mode);
    try {
      const fork = await f.fork();
      expect(fork.sessionId).toBe(f.target());
      expect(await readFile(f.source, "utf8")).toBe(f.bytes);
      expect(f.output).toEqual([]);
    } finally { await f.client.close(); }
  });

  it.each(["parent", "storage", "rpc", "extra", "child", "changed", "busy", "image changed", "generated changed"])(
    "does not publish a fork with inconsistent %s evidence", async (problem) => {
      const f = await fixture(problem);
      try {
        await expect(f.fork()).rejects.toThrow();
        expect(f.launched).toHaveLength(2);
        expect(f.output).toEqual([]);
        expect(f.processes.every((p) => p.exitCode === 0)).toBe(true);
        expect(f.commands).not.toContain("switch_session");
        expect(f.commands).not.toContain("prompt");
        expect(f.errors).toEqual([]);
        await expect(f.client.request("session/prompt", { sessionId: f.target(), prompt: [{ type: "text", text: "no" }] })).rejects.toThrow();
      } finally { await f.client.close(); }
    });

  it.each([
    { isStreaming: true }, { isCompacting: true }, { isSettled: false }, { queuedMessageCount: 1 },
    { hasPendingAsyncWork: true }, { hasPendingAsyncWork: undefined }, { goal: { status: "active" } },
    { queuedMessages: { steering: ["still pending"], followUp: [], liveSteered: 0 } },
  ])("refuses a fork that no longer has a verified idle state after model discovery (%j)", async (state) => {
    const f = await fixture("", { after: "get_available_models", state });
    try {
      await expect(f.fork()).rejects.toThrow();
      expect(f.output).toEqual([]);
      expect(f.processes[1].exitCode).toBe(0);
      expect(f.errors).toEqual([]);
    } finally { await f.client.close(); }
  });

  it.each([
    { after: "get_available_models", state: { goal: { status: "active" } } },
    { after: "get_available_models", event: { type: "agent_start" } },
    { after: "set_model", state: { isStreaming: true } },
    { after: "set_model", state: { queuedMessageCount: undefined } },
    { after: "set_model", event: { type: "agent_start" } },
    { after: "set_model", event: { type: "goal_updated", goal: { status: "active" } } },
    { after: "set_model", event: { type: "queue_update", steering: [], followUp: ["later"], liveSteered: 0 } },
  ] satisfies LateWork[])("rejects late work during fork configuration (%j)", async (late) => {
    const f = await fixture("", late);
    try {
      await expect(f.fork({ sessionConfig: { version: 1, modelId: "other/family/x" } })).rejects.toThrow();
      expect(f.commands.includes("set_model")).toBe(late.after === "set_model");
      expect(f.output).toEqual([]);
      expect(f.processes[1].exitCode).toBe(0);
      expect(f.errors).toEqual([]);
    } finally { await f.client.close(); }
  });

  it("accepts a verified empty queue at the final binding", async () => {
    const empty = { steering: [], followUp: [], liveSteered: 0 };
    const f = await fixture("", { after: "get_available_models", state: { queuedMessages: empty },
      event: { type: "queue_update", ...empty } });
    try {
      const next = await f.fork();
      expect(next.sessionId).toBe(f.target());
      expect(f.output).toEqual([]);
    } finally { await f.client.close(); }
  });

  it("keeps work out during retirement and refuses a changed source before spawning", async () => {
    const f = await fixture("wait");
    try {
      const rejected = expect(f.fork()).rejects.toThrow();
      await withTimeout(f.draining.promise, "draining probe", RPC_TIMEOUT_MS);
      await expect(f.client.request("session/new", { cwd: f.request.cwd, mcpServers: [] })).rejects.toThrow();
      await expect(f.fork()).rejects.toThrow();
      await writeFile(f.source, f.bytes + line(activation));
      f.drained.resolve();
      await rejected;
      expect(f.launched).toHaveLength(1);
      expect(f.errors).toEqual([]);
    } finally { f.drained.resolve(); await f.client.close(); }
  });

  it.each(["lease timeout", "copy timeout"])("bounds %s and never returns a provisional session", async (mode) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const f = await fixture(mode);
    try {
      const failed = expect(f.fork()).rejects.toThrow();
      await f.stalled.promise;
      if (mode === "copy timeout") {
        await expect(f.client.request("session/new", { cwd: f.request.cwd, mcpServers: [] })).rejects.toThrow();
        await expect(f.client.request(methods.sessionHistoryRead, { sessionId: f.target() })).rejects.toThrow();
      }
      await vi.advanceTimersByTimeAsync(30_000);
      await failed;
      f.drained.resolve();
      expect(f.launched).toHaveLength(mode === "copy timeout" ? 2 : 1);
      expect(f.processes.at(-1)!.exitCode).toBe(mode === "copy timeout" ? 0 : null);
      expect(f.output).toEqual([]);
      expect(f.errors).toEqual([]);
    } finally { f.drained.resolve(); await f.client.close(); }
  });

  it.each(["stuck", "exit"])("treats an unreaped probe or unexpected child exit as terminal (%s)", async (mode) => {
    const previousExitCode = process.exitCode;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const f = await fixture(mode);
    fsControl.failFd2 = true;
    try {
      let success = false;
      void f.fork().then(() => { success = true; }, () => {});
      await (mode === "stuck" ? f.draining : f.checking).promise;
      await vi.advanceTimersByTimeAsync(2_100);
      await f.client.closed;
      expect(f.errors).toHaveLength(1);
      expect(f.errors[0].message).toMatch(mode === "stuck" ? /did not exit/ : /exited/);
      expect(f.launched).toHaveLength(mode === "stuck" ? 1 : 2);
      expect(success).toBe(false);
      expect(process.exitCode).toBe(1);
      if (mode === "stuck") await expect(f.client.serverClose()).rejects.toThrow("did not exit");
      else await f.client.serverClose();
    } finally {
      fsControl.failFd2 = false;
      await f.client.close().catch(() => {});
      process.exitCode = previousExitCode;
    }
  });

  it.each(["wait", "stall"])("joins retirement on parent close during %s without starting extra work", async (mode) => {
    const f = await fixture(mode);
    let delivered = false;
    try {
      void f.fork().then(() => { delivered = true; }, () => {});
      await withTimeout((mode === "wait" ? f.draining : f.checking).promise, "handoff phase", RPC_TIMEOUT_MS);
      const closing = f.client.close();
      f.drained.resolve();
      await withTimeout(closing, "retirement", RPC_TIMEOUT_MS);
      expect(f.launched).toHaveLength(mode === "wait" ? 1 : 2);
      expect(f.processes.every((p) => p.exitCode === 0)).toBe(true);
      expect(f.errors).toEqual([]);
      expect(delivered).toBe(false);
    } finally { f.drained.resolve(); await f.client.close(); }
  });
});

describe("Core extensions over ACP", () => {
  it("routes each Core request through its own admission checks before starting a default runtime", async () => {
    vi.stubEnv("ACP_OMP_ARCHIVE", undefined);
    let started = false;
    const client = harness(() => { started = true; throw new Error("unexpected OMP launch"); });
    try {
      await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const expected = {
        [methods.sessionArchive]: -32600, [methods.sessionUnarchive]: -32600,
        [methods.mcpAppsLoad]: -32600, [methods.mcpAppsResourceRead]: -32600, [methods.mcpAppsToolCall]: -32600,
        [methods.subagentsList]: -32602, [methods.subagentsCancel]: -32602, [methods.subagentsOutput]: -32602,
        [methods.sessionHistoryRead]: -32602, [methods.sessionGoal]: -32602,
        [methods.sessionSteer]: { outcome: "failed" }, [methods.rateLimitsGet]: { rateLimits: [] },
      } satisfies { [K in keyof LodyExtensionRequestMap]: number | LodyExtensionRequestMap[K]["result"] };
      for (const [method, result] of Object.entries(expected)) {
        const reply = client.request(method, {});
        if (typeof result === "number") await expect(reply).rejects.toMatchObject({ code: result });
        else await expect(reply).resolves.toEqual(result);
      }
      for (const sessionId of ["relative.jsonl", join(process.cwd(), "invalid\0name.jsonl")]) {
        await expect(client.request(methods.sessionHistoryRead, { sessionId })).rejects.toMatchObject({ code: -32602 });
      }
      for (const method of ["_lody/unsupported", "__proto__", "constructor", methods.sessionUsageUpdate]) {
        await expect(client.request(method, {})).rejects.toMatchObject({ code: -32601 });
      }
      expect(started).toBe(false);
    } finally { await client.close(); vi.unstubAllEnvs(); }
  });

  it.each([undefined, 1, 2])("negotiates prompt suggestions with client version %s", async (version) => {
    const directory = await fakeOmp("model-config", "success", "suggestions");
    const previousPath = process.env.PATH;
    process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
    const visible: unknown[] = [];
    const client = harness(syntheticSpawn(directory), undefined, (frame) => {
      if (frame.method) visible.push({ method: frame.method, params: frame.params });
    });
    try {
      const clientCapabilities = version ? { _meta: { lody: { promptSuggestions: { version } } } } : {};
      await client.request("initialize", { protocolVersion: 1, clientCapabilities });
      const { sessionId } = await client.request<acp.NewSessionResponse>("session/new", { cwd: directory, mcpServers: [] });
      await expect(client.request("session/prompt", {
        sessionId, prompt: [{ type: "text", text: "/fixture" }],
      })).resolves.toEqual({ stopReason: "end_turn" });
      expect(visible).toEqual(version === 1 ? [{
        method: "_lody/session/prompt_suggestion",
        params: { sessionId, suggestionId: "prefill", result: { type: "completed", text: "  local draft  " } },
      }] : []);
    } finally {
      restorePath(previousPath);
      await client.close();
    }
  });

  it("queries rate limits before and after selection and clears the full snapshot on a model change", async () => {
    const directory = await fakeOmp("model-config", "success", "rate-limits");
    const previousPath = process.env.PATH;
    process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
    let child: ChildProcess | undefined;
    const updates: unknown[] = [];
    const client = harness(syntheticSpawn(directory, (value) => { child = value; }), undefined, (frame) => {
      if (frame.method === "_lody/rate_limits/update") updates.push(frame.params);
    });
    const query = (filter: Record<string, unknown>) => client.request("_lody/rate_limits/get", filter);
    try {
      await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      await expect(query({})).resolves.toEqual({ rateLimits: [] });
      for (const filter of [{ sessionId: " " }, { accountId: 42 }, { modelId: null }, { provider: "other" }]) {
        await expect(query(filter)).rejects.toThrow();
      }
      expect(child).toBeUndefined();
      const { sessionId } = await client.request<acp.NewSessionResponse>("session/new", { cwd: directory, mcpServers: [] });
      const full = {
        fetchedAtEpochSeconds: expect.any(Number),
        rateLimits: [{ limitId: "omp:anthropic:subscription", scope: { providerId: "anthropic" }, windows: [
          { usedPercent: 100, windowDurationSeconds: null, resetsAtEpochSeconds: 2000000000 },
          { label: "low_priority", usedPercent: 76, windowDurationSeconds: null, resetsAtEpochSeconds: null },
        ] }],
      };
      expect(updates).toEqual([full]);
      await expect(query({ sessionId, modelId: "anthropic/model" })).resolves.toEqual(full);
      for (const filter of [{ sessionId: "unknown" }, { accountId: "unverified" }, { modelId: "other/family/x" }]) {
        await expect(query(filter)).resolves.toEqual({ rateLimits: [] });
      }
      expect(updates).toEqual([full]);
      await client.request("session/set_config_option", { sessionId, configId: "model", value: "other/family/x" });
      await expect(query({})).resolves.toEqual({ rateLimits: [] });
      expect(updates).toEqual([full, { rateLimits: [] }]);
    } finally {
      restorePath(previousPath);
      await client.close();
    }
  });

  it("returns an empty history result after delivering only the selected branch", async () => {
    const directory = await fakeOmp("model-config");
    const previousPath = process.env.PATH;
    process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
    const notifications: unknown[] = [];
    const client = harness(syntheticSpawn(directory), undefined, (frame) => {
      if (frame.method === "session/update") notifications.push(frame.params);
    });
    try {
      await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const { sessionId } = await client.request<acp.NewSessionResponse>("session/new", { cwd: directory, mcpServers: [] });
      const method = "_lody/session/history/read";
      await expect(client.request(method, { sessionId, cwd: "/other" })).rejects.toThrow();
      await expect(client.request(method, { sessionId: " " })).rejects.toThrow();
      await expect(client.request(method, { sessionId })).resolves.toEqual({});
      expect(notifications).toMatchObject([
        { sessionId, update: { sessionUpdate: "user_message_chunk", content: { text: "fixture" } } },
        { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "answer" } } },
      ]);
    } finally {
      restorePath(previousPath);
      await client.close();
    }
  });

  it("routes only supported goal actions and publishes verified state on the bound session", async () => {
    const directory = await fakeOmp("model-config");
    const previousPath = process.env.PATH;
    process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
    const updates: unknown[] = [];
    const client = harness(syntheticSpawn(directory), undefined, (frame) => {
      if (frame.method === "session/update") updates.push(frame.params);
    });
    try {
      await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const { sessionId } = await client.request<acp.NewSessionResponse>("session/new", { cwd: directory, mcpServers: [] });
      const method = "_lody/session/goal";
      await expect(client.request(method, { sessionId, action: "set", objective: "unexpected" })).rejects.toThrow();
      await expect(client.request("_lody/unsupported", { sessionId })).rejects.toThrow();
      await expect(client.request("session/prompt", {
        sessionId, prompt: [{ type: "text", text: "fallback" }],
        _meta: { lody: { goalControl: { version: 1, action: "set", objective: "example" } } },
      })).resolves.toEqual({ stopReason: "end_turn" });
      await expect(client.request(method, { sessionId, action: "pause" })).resolves.toMatchObject({
        goal: { objective: "example", status: "paused", createdAtEpochSeconds: 12 },
      });
      await expect(client.request(method, { sessionId, action: "clear" })).resolves.toEqual({ goal: null });
      expect(updates.at(-1)).toMatchObject({ sessionId, update: { sessionUpdate: "session_info_update", _meta: { lody: { goal: null } } } });
    } finally {
      restorePath(previousPath);
      await client.close();
    }
  });
});

describe("015 model config ACP consumer", () => {
  it("lists the exact native catalog across providers and slashes on session/new", async () => {
    const directory = await fakeOmp("model-config");
    const previousPath = process.env.PATH;
    process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
    const client = harness(syntheticSpawn(directory));
    try {
      const initialized = await client.request<acp.InitializeResponse>("initialize", {
        protocolVersion: 1, clientCapabilities: {},
      });
      expect(initialized.agentCapabilities).toEqual({
        promptCapabilities: { image: true, embeddedContext: false },
        sessionCapabilities: { resume: {}, fork: {} },
        _meta: { lody: expectedLody },
      });
      const session = await withTimeout(client.request<acp.NewSessionResponse>("session/new", {
        cwd: directory, mcpServers: [],
      }), "015 catalog session/new", RPC_TIMEOUT_MS);
      expect(session.sessionId).toBe(join(directory, "native-session.jsonl"));
      expect(session.configOptions).toEqual([{
        id: "model", name: expect.any(String), category: "model", type: "select", currentValue: "fixture/model",
        options: [
          { value: "fixture/model", name: "Fixture" },
          { value: "other/family/x", name: "Fixture" },
          { value: "org/branch/leaf", name: "Branch" },
          { value: "fixture/fork-model", name: "Fork model" },
        ],
      }]);
    } finally {
      restorePath(previousPath);
      await client.close();
    }
  });

  it.each([
    { clientCapabilities: {}, supported: false },
    { clientCapabilities: { plan: {} }, supported: false },
    { clientCapabilities: { session: { configOptions: { boolean: null } } }, supported: false },
    { clientCapabilities: { session: { configOptions: { boolean: {} } } }, supported: true },
  ])("negotiates boolean plan_mode with $clientCapabilities", async ({ clientCapabilities, supported }) => {
    const directory = await fakeOmp("model-config", "success", "planning");
    const previousPath = process.env.PATH;
    process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
    const client = harness(syntheticSpawn(directory));
    try {
      await client.request("initialize", { protocolVersion: 1, clientCapabilities });
      const session = await client.request<acp.NewSessionResponse>("session/new", { cwd: directory, mcpServers: [] });
      const plan = session.configOptions?.find((option) => option.id === "plan_mode");
      const choice = client.request<acp.SetSessionConfigOptionResponse>("session/set_config_option", {
        sessionId: session.sessionId, configId: "plan_mode", type: "boolean", value: true,
      });
      if (supported) {
        expect(plan).toMatchObject({ type: "boolean", currentValue: false });
        expect((await choice).configOptions).toMatchObject([{ id: "model" }, { id: "plan_mode", currentValue: true }]);
      } else {
        expect(plan).toBeUndefined();
        await expect(choice).rejects.toThrow();
      }
    } finally {
      restorePath(previousPath);
      await client.close();
    }
  });

  it("uses standard set_config_option and the native provider/id pair for A to B to A", async () => {
    const directory = await fakeOmp("model-config");
    const previousPath = process.env.PATH;
    process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
    const notifications: acp.SessionNotification[] = [];
    const sequence: string[] = [];
    const client = harness(syntheticSpawn(directory), undefined, (message) => {
      if (message.method === "session/update") {
        notifications.push(message.params as acp.SessionNotification);
        sequence.push("update");
      }
    });
    try {
      const session = await client.request<acp.NewSessionResponse>("session/new", { cwd: directory, mcpServers: [] });
      for (const value of ["other/family/x", "org/branch/leaf", "fixture/model"]) {
        const before = notifications.length;
        const result = await withTimeout(client.request<acp.SetSessionConfigOptionResponse>("session/set_config_option", {
          sessionId: session.sessionId, configId: "model", value,
        }), "015 standard model setter", RPC_TIMEOUT_MS);
        sequence.push("response");
        expect(result.configOptions).toEqual([{
          id: "model", name: expect.any(String), category: "model", type: "select", currentValue: value,
          options: modelCatalog.map((model) => ({ value: `${model.provider}/${model.id}`, name: model.name })),
        }]);
        expect(notifications.slice(before)).toEqual([{
          sessionId: session.sessionId,
          update: { sessionUpdate: "config_option_update", configOptions: result.configOptions },
        }]);
        await expect(client.request("session/prompt", {
          sessionId: session.sessionId, prompt: [{ type: "text", text: "observe actual model" }],
        })).resolves.toEqual({ stopReason: "end_turn" });
        expect(notifications.at(-1)?.update).toEqual({
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: value },
        });
      }
      const commands = (await readFile(join(directory, "rpc-commands.jsonl"), "utf8"))
        .trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(commands.filter((command) => command.type === "set_model").map(({ id, ...command }) => command)).toEqual([
        { type: "set_model", provider: "other", modelId: "family/x" },
        { type: "set_model", provider: "org/branch", modelId: "leaf" },
        { type: "set_model", provider: "fixture", modelId: "model" },
      ]);
      expect(sequence.slice(0, 2)).toEqual(["update", "response"]);
    } finally {
      restorePath(previousPath);
      await client.close();
    }
  });

  it.each([
    { configId: "other", value: "fixture/model" },
    { configId: "model", value: "not-listed/model" },
    { configId: "model", value: true, type: "boolean" },
    { sessionId: join(tmpdir(), "unprepared-model-session.jsonl"), configId: "model", value: "fixture/model" },
  ])("rejects an unlisted config choice before native mutation: $configId/$value", async (choice) => {
    const directory = await fakeOmp("model-config");
    const previousPath = process.env.PATH;
    process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
    const notifications: unknown[] = [];
    const client = harness(syntheticSpawn(directory), undefined, (message) => {
      if (message.method === "session/update") notifications.push(message.params);
    });
    try {
      const session = await client.request<acp.NewSessionResponse>("session/new", { cwd: directory, mcpServers: [] });
      await expect(client.request("session/set_config_option", { sessionId: session.sessionId, ...choice })).rejects.toThrow();
      const commands = (await readFile(join(directory, "rpc-commands.jsonl"), "utf8"))
        .trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(commands.filter((command) => command.type === "set_model")).toEqual([]);
      expect(notifications).toEqual([]);
      await expect(client.request("session/prompt", {
        sessionId: session.sessionId, prompt: [{ type: "text", text: "validation did not change session" }],
      })).resolves.toEqual({ stopReason: "end_turn" });
    } finally {
      restorePath(previousPath);
      await client.close();
    }
  });

  it.each(["conflict", "empty", "missing-current", "malformed-catalog", "catalog-error"] satisfies ModelCase[])(
    "rejects session preparation with an unrepresentable native catalog: %s",
    async (failure) => {
      const directory = await fakeOmp("model-config", "success", failure);
      const previousPath = process.env.PATH;
      process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
      const client = harness(syntheticSpawn(directory));
      try {
        await expect(client.request("session/new", { cwd: directory, mcpServers: [] })).rejects.toThrow();
        await expect(client.request("session/prompt", {
          sessionId: join(directory, "native-session.jsonl"), prompt: [{ type: "text", text: "not prepared" }],
        })).rejects.toThrow();
        const commands = (await readFile(join(directory, "rpc-commands.jsonl"), "utf8"))
          .trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
        expect(commands.filter((command) => command.type === "prompt" || command.type === "set_model")).toEqual([]);
      } finally {
        restorePath(previousPath);
        await client.close();
      }
    },
  );

  it.each([
    "set-error", "set-invalid", "set-wrong-return", "state-mismatch", "state-error",
    "state-missing", "state-wrong-file", "post-catalog-conflict",
  ] satisfies ModelCase[])("invalidates unverified model changes and recovers only by exact preparation: %s", async (failure) => {
    const directory = await fakeOmp("model-config", "success", failure);
    const previousPath = process.env.PATH;
    process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
    const notifications: unknown[] = [];
    const recovered = Promise.withResolvers<void>();
    let child: ChildProcess | undefined;
    const client = harness(syntheticSpawn(directory, (owned) => {
      child = owned;
      let stderr = "";
      owned.stderr?.on("data", (bytes: Buffer) => {
        stderr += bytes.toString();
        if (stderr.includes("synthetic-model-recovered")) recovered.resolve();
      });
    }), undefined, (message) => {
      if (message.method === "session/update") notifications.push(message.params);
    });
    try {
      const session = await client.request<acp.NewSessionResponse>("session/new", { cwd: directory, mcpServers: [] });
      await expect(client.request("session/set_config_option", {
        sessionId: session.sessionId, configId: "model", value: "other/family/x",
      })).rejects.toThrow();
      expect(notifications).toEqual([]);
      await expect(client.request("session/prompt", {
        sessionId: session.sessionId, prompt: [{ type: "text", text: "unverified old identity" }],
      })).rejects.toThrow();
      const beforeRecovery = (await readFile(join(directory, "rpc-commands.jsonl"), "utf8"))
        .trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(beforeRecovery.filter((command) => command.type === "set_model")).toHaveLength(1);
      expect(beforeRecovery.filter((command) => command.type === "prompt")).toEqual([]);
      child?.stdin?.write(`${JSON.stringify({ type: "fixture_recover" })}\n`);
      await withTimeout(recovered.promise, "015 native model recovery", RPC_TIMEOUT_MS);
      const resumed = await client.request<acp.NewSessionResponse>("session/resume", {
        cwd: directory, sessionId: session.sessionId, mcpServers: [],
      });
      expect(resumed.sessionId).toBe(session.sessionId);
      expect(resumed.configOptions?.[0]).toMatchObject({ currentValue: "fixture/model", category: "model" });
      await expect(client.request("session/prompt", {
        sessionId: session.sessionId, prompt: [{ type: "text", text: "verified recovery" }],
      })).resolves.toEqual({ stopReason: "end_turn" });
    } finally {
      restorePath(previousPath);
      await client.close();
    }
  });

  it.each(["streaming", "compacting", "pending-async", "queued", "unsettled"] satisfies ModelCase[])(
    "refuses a model mutation when native state reports %s",
    async (busy) => {
      const directory = await fakeOmp("model-config", "success", busy);
      const previousPath = process.env.PATH;
      process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
      const client = harness(syntheticSpawn(directory));
      try {
        const session = await client.request<acp.NewSessionResponse>("session/new", { cwd: directory, mcpServers: [] });
        await expect(client.request("session/set_config_option", {
          sessionId: session.sessionId, configId: "model", value: "other/family/x",
        })).rejects.toThrow();
        const commands = (await readFile(join(directory, "rpc-commands.jsonl"), "utf8"))
          .trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
        expect(commands.filter((command) => command.type === "set_model")).toEqual([]);
      } finally {
        restorePath(previousPath);
        await client.close();
      }
    },
  );

  it.each(["new", "load", "resume", "fork"] as const)(
    "keeps standard session/%s busy until its independent native catalog response",
    async (operation) => {
      const directory = await fakeOmp("model-config");
      const source = join(directory, "native-session.jsonl");
      const previousPath = process.env.PATH;
      process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
      const held = Promise.withResolvers<void>();
      let child: ChildProcess | undefined;
      const client = harness(syntheticSpawn(directory, (owned) => {
        child = owned;
        let stderr = "";
        owned.stderr?.on("data", (bytes: Buffer) => {
          stderr += bytes.toString();
          if (stderr.includes("synthetic-model-held:get_available_models")) held.resolve();
        });
        owned.stdin?.write(`${JSON.stringify({ type: "fixture_hold", command: "get_available_models" })}\n`);
      }));
      const request = { cwd: directory, sessionId: source, mcpServers: [] };
      const pending = client.request<acp.NewSessionResponse | acp.LoadSessionResponse>(`session/${operation}`, request);
      let finished = false;
      const outcome = pending.then(
        (value) => { finished = true; return { ok: true as const, value }; },
        (error: unknown) => { finished = true; return { ok: false as const, error }; },
      );
      try {
        await withTimeout(Promise.race([
          held.promise,
          outcome.then(() => { throw new Error("ACP preparation completed before the native catalog response"); }),
        ]), "015 catalog admission gate", RPC_TIMEOUT_MS);
        expect(finished).toBe(false);
        for (const competing of ["new", "load", "resume", "fork"]) {
          await expect(client.request(`session/${competing}`, request)).rejects.toThrow();
        }
        await expect(client.request("session/prompt", {
          sessionId: source, prompt: [{ type: "text", text: "catalog is not prepared" }],
        })).rejects.toThrow();
        await expect(client.request("session/set_config_option", {
          sessionId: source, configId: "model", value: "other/family/x",
        })).rejects.toThrow();
        child?.stdin?.write(`${JSON.stringify({ type: "fixture_release" })}\n`);
        const result = await withTimeout(pending, "015 complete session preparation", RPC_TIMEOUT_MS);
        expect(result.configOptions).toEqual([{
          id: "model", name: expect.any(String), category: "model", type: "select",
          currentValue: operation === "fork" ? "fixture/fork-model" : "fixture/model",
          options: modelCatalog.map((model) => ({ value: `${model.provider}/${model.id}`, name: model.name })),
        }]);
        if ("sessionId" in result) expect(result.sessionId).toBe(operation === "fork"
          ? join(directory, "native fork 精确.jsonl") : source);
      } finally {
        child?.stdin?.write(`${JSON.stringify({ type: "fixture_release" })}\n`);
        restorePath(previousPath);
        await client.close();
      }
    },
  );
});

describe("OMP ACP server lifecycle", () => {
  it("rejects relative paths before launching OMP for any session entry", async () => {
    const spawnProcess = vi.fn(() => { throw new Error("unexpected launch"); });
    const client = harness(spawnProcess);
    try {
      for (const method of ["session/new", "session/load", "session/resume", "session/fork"]) {
        for (const cwd of [".", "sibling", "../other", "", tmpdir() + "\0suffix"]) {
          await expect(client.request(method, { cwd, sessionId: join(tmpdir(), "active.jsonl"), mcpServers: [] }))
            .rejects.toMatchObject({ code: -32602 });
        }
        if (method !== "session/new") {
          await expect(client.request(method, { cwd: tmpdir(), sessionId: "relative.jsonl", mcpServers: [] }))
            .rejects.toMatchObject({ code: -32602 });
        }
      }
      expect(spawnProcess).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it("keeps the active session usable after invalid ACP paths or unsupported input", async () => {
    const directory = await fakeOmp("mcp-session");
    const previousPath = process.env.PATH;
    process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
    const client = harness(syntheticSpawn(directory));
    try {
      const { sessionId } = await client.request<acp.NewSessionResponse>("session/new", { cwd: directory, mcpServers: [] });
      const log = join(directory, "rpc-commands.jsonl");
      const before = await readFile(log, "utf8");
      await expect(client.request("session/new", { cwd: ".", mcpServers: [] })).rejects.toMatchObject({ code: -32602 });
      await expect(client.request("session/resume", { cwd: directory, sessionId: "./other", mcpServers: [] }))
        .rejects.toMatchObject({ code: -32602 });
      await expect(client.request("session/prompt", {
        sessionId, prompt: [
          { type: "text", text: "do not submit" },
          { type: "audio", data: "AQID", mimeType: "audio/wav" },
        ],
      })).rejects.toMatchObject({ code: -32602 });
      expect(await readFile(log, "utf8")).toBe(before);
      await expect(client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "still usable" }] }))
        .resolves.toEqual({ stopReason: "end_turn" });
    } finally {
      restorePath(previousPath);
      await client.close();
    }
  });

  it("launches OMP with only the supported RPC arguments", async () => {
    const directory = await fakeOmp("serve");
    const previousPath = process.env.PATH;
    process.env.PATH = [directory, previousPath ?? ""].join(delimiter);
    const client = harness(process.platform === "win32" ? syntheticSpawn(directory) : undefined);
    try {
      const initialized = await client.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      // Exact match: usage, resume, fork and images are advertised; load (no history replay), MCP and
      // embedded context must not appear unreviewed.
      expect(initialized).toEqual({
        protocolVersion: 1,
        agentInfo: { name: "omp-rpc", version: packageJson.version },
        agentCapabilities: {
          promptCapabilities: { image: true, embeddedContext: false },
          sessionCapabilities: { resume: {}, fork: {} },
          _meta: { lody: expectedLody },
        },
        authMethods: [],
      });
      const capabilities = (initialized as acp.InitializeResponse).agentCapabilities ?? {};
      expect(capabilities).not.toHaveProperty("loadSession");
      expect(capabilities).not.toHaveProperty("mcpCapabilities");
      const session = await withTimeout(
        client.request<{ sessionId: string }>("session/new", { cwd: directory, mcpServers: [] }),
        "session/new",
        RPC_TIMEOUT_MS
      );
      expect(session.sessionId).toBe(join(tmpdir(), "fake-omp-session.jsonl"));
    } finally {
      restorePath(previousPath);
      await client.close();
    }
  });

  it.each([undefined, null, 1, {}, { version: "1" }, { version: 2 }])("requires first-initialize MCP Apps v1 (%j)", async (value) => {
    const client = harness(() => { throw new Error("unexpected OMP spawn"); });
    try {
      for (const mcpApps of [value, { version: 1 }]) {
        const reply = await client.request<acp.InitializeResponse>("initialize", {
          protocolVersion: 1, clientCapabilities: { _meta: { lody: { mcpApps } } },
        });
        expect(reply.agentCapabilities).not.toHaveProperty("mcpCapabilities");
        expect(reply.agentCapabilities?._meta?.lody).toEqual(expectedLody);
      }
      for (const op of ["load", "resource/read", "tool/call"]) {
        await expect(client.request("_lody/mcp_apps/" + op, {})).rejects.toMatchObject({ code: -32600 });
      }
    } finally { await client.close(); }
  });

  it("binds all three MCP Apps methods to the approved, model-visible call over ACP", async () => {
    const directory = await fakeOmp("mcp-session", "success", "apps");
    const previousPath = process.env.PATH;
    process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
    const server = { name: "cards", type: "acp", serverId: "opaque-registration" };
    const sessionId = join(directory, "native-session.jsonl");
    const scope = { sessionId, toolCallId: "origin" };
    const resourceUri = "ui://cards/panel";
    const inputSchema = { type: "object", properties: { card: { type: "number" } } };
    const app = { version: 1, server: server.name, tool: "show", resourceUri, appName: "Panel" };
    const tools = [
      { name: "show", title: "Panel", inputSchema, _meta: { ui: { resourceUri }, private: "view-only" } },
      { name: "save", inputSchema, _meta: { ui: { visibility: ["app"] } } },
      { name: "background", inputSchema, _meta: { ui: { visibility: ["model"] } } },
    ];
    const toolResult = { resultType: "complete", _meta: { value: "view-only" }, structuredContent: { number: 1 },
      content: [{ type: "text", text: "model info", _meta: { note: "view-only" } },
        { type: "text", text: "view-only", annotations: { audience: ["user"] } },
        { type: "resource", resource: { uri: resourceUri, text: "view-only" } }] };
    const read = { resultType: "complete", contents: [{ uri: resourceUri, text: "<b>view-only</b>",
      mimeType: "text/html;profile=mcp-app" }] };
    const saved = { resultType: "complete", content: [{ type: "text", text: "saved" }] };
    const original = Promise.withResolvers<number>();
    const messages: Record<string, unknown>[] = [];
    const approvals: unknown[] = [];
    const notices: unknown[] = [];
    const client = harness(process.platform === "win32" ? syntheticSpawn(directory) : undefined, undefined, (frame) => {
      if (frame.method === "session/update") notices.push(frame.params);
      if (frame.id === undefined) return;
      if (frame.method === "session/request_permission") {
        approvals.push(frame.params);
        client.respond(frame.id, { outcome: { outcome: "selected", optionId: "once" } });
      } else if (frame.method === "mcp/message") {
        const message = frame.params as { method: string; params: { name?: string } };
        messages.push(message);
        if (message.method === "tools/call" && message.params.name === "show") original.resolve(frame.id);
        else client.respond(frame.id, { result: message.method === "tools/list" ? { resultType: "complete", tools }
          : message.method === "resources/read" ? read : saved });
      }
    });
    try {
      const init = await client.request<acp.InitializeResponse>("initialize", {
        protocolVersion: 1, clientCapabilities: { _meta: { lody: { mcpApps: { version: 1 } } } },
      });
      expect(init.agentCapabilities?.mcpCapabilities).toEqual({ acp: true });
      expect(init.agentCapabilities?._meta?.lody).toEqual({ ...expectedLody, mcpApps: { version: 1 } });
      await expect(client.request("_lody/mcp_apps/load", scope)).rejects.toMatchObject({ code: -32602 });
      await client.request("session/new", { cwd: directory, mcpServers: [
        server, { name: "ignore", command: "not-a-process", args: [], env: [{ name: "TOKEN", value: "view-only" }] },
      ] });
      expect(messages).toHaveLength(1);
      expect(messages[0]).not.toHaveProperty("sessionId");
      const prompt = client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "show card" }] });
      const ticket = await withTimeout(original.promise, "MCP tools/call", RPC_TIMEOUT_MS);
      expect(approvals).toMatchObject([{ sessionId, toolCall: { toolCallId: "origin", title: "cards · show", rawInput: { card: 1 } },
        options: [{ kind: "allow_once" }, { kind: "reject_once" }] }]);
      expect(notices).toContainEqual({ sessionId, update: { sessionUpdate: "tool_call", toolCallId: "origin",
        status: "in_progress", title: "cards · show", kind: "other", _meta: { is_mcp_tool_call: true, lody: { mcpApp: app } } } });
      await expect(client.request("_lody/mcp_apps/load", scope)).resolves.toEqual({ app, toolInput: { card: 1 }, toolResult: null });
      client.respond(ticket, { result: toolResult });
      await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
      expect(notices).toContainEqual({ sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "origin", status: "completed" } });
      await expect(client.request("_lody/mcp_apps/load", scope)).resolves.toEqual({ app, toolInput: { card: 1 }, toolResult });
      await expect(client.request("_lody/mcp_apps/resource/read", { ...scope, uri: resourceUri })).resolves.toEqual(read);
      const invoke = "_lody/mcp_apps/tool/call";
      await expect(client.request(invoke, { ...scope, name: "save", arguments: { card: 2 } })).resolves.toEqual(saved);
      for (const bad of [{ name: "save", serverId: "other" }, { name: "save", sessionId: "other" },
        { name: "save", toolCallId: "other" }, { name: "save", arguments: [] }, { name: "background" }, { name: "missing" }]) {
        await expect(client.request(invoke, { ...scope, ...bad })).rejects.toMatchObject({ code: -32602 });
      }
      expect(messages.filter((m) => m.method === "tools/call")).toMatchObject([
        { ...scope, params: { name: "show", arguments: { card: 1 } } }, { ...scope, params: { name: "save", arguments: { card: 2 } } },
      ]);
      expect(messages[1]).toMatchObject({ sessionId, method: "tools/list" });
      for (const message of messages.slice(2)) expect(message).toMatchObject(scope);
      expect(new Set(messages.map((m) => m.requestId)).size).toBe(messages.length);
      for (const message of messages) expect(message).toMatchObject({
        serverId: server.serverId, requestId: expect.any(String),
        params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: packageJson.name, version: packageJson.version },
          "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/ui": {
            mimeTypes: ["text/html;profile=mcp-app"],
          } } } } },
      });
      await client.request("session/resume", { cwd: directory, sessionId, mcpServers: [] });
      await expect(client.request("_lody/mcp_apps/load", scope)).rejects.toMatchObject({ code: -32602 });
      const raw = await readFile(join(directory, "rpc-commands.jsonl"), "utf8");
      expect(raw).not.toMatch(/opaque-registration|not-a-process|view-only|ui:\/\/|serverId|mcpServers/);
      const commands = raw.trim().split("\n").map((s) => JSON.parse(s) as Record<string, unknown>);
      expect(commands.filter((m) => m.type === "set_host_tools")).toMatchObject([
        { tools: [{ parameters: inputSchema, label: "show", loadMode: "essential" }] }, { tools: [] },
      ]);
      expect(commands.find((m) => m.type === "host_tool_result")).toEqual({ type: "host_tool_result", id: "host",
        result: { content: [{ type: "text", text: "model info" }], details: {} }, isError: false });
    } finally {
      restorePath(previousPath);
      await client.close();
    }
  });

  it.for(["new", "load", "resume"] as const)("accepts non-empty lody stdio MCP for session/%s without forwarding it", async (operation) => {
    const directory = await fakeOmp("mcp-session");
    const nativeSession = join(directory, "native-session.jsonl");
    const previousPath = process.env.PATH;
    process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
    const client = harness(process.platform === "win32" ? syntheticSpawn(directory) : undefined);
    try {
      await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const result = await withTimeout(
        client.request<{ sessionId?: string }>(`session/${operation}`, {
          cwd: directory,
          ...(operation === "new" ? {} : { sessionId: nativeSession }),
          mcpServers: [{
            name: "lody",
            command: "synthetic-lody-mcp",
            args: ["--stdio"],
            env: [{ name: "SYNTHETIC_MCP_TOKEN", value: "not-a-real-secret" }],
          }],
        }),
        `session/${operation}`,
        RPC_TIMEOUT_MS,
      );
      if (operation !== "load") expect(result.sessionId).toBe(nativeSession);
      await expect(withTimeout(
        client.request("session/prompt", {
          sessionId: nativeSession,
          prompt: [{ type: "text", text: "synthetic MCP session" }],
        }),
        "session/prompt",
        RPC_TIMEOUT_MS,
      )).resolves.toEqual({ stopReason: "end_turn" });
      const commands = (await readFile(join(directory, "rpc-commands.jsonl"), "utf8"))
        .trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(commands.map(({ id, ...command }) => command)).toEqual([
        operation === "new" ? { type: "new_session" } : { type: "switch_session", sessionPath: nativeSession },
        { type: "get_state" },
        { type: "get_available_models" },
        { type: "get_state" },
        { type: "prompt", message: "synthetic MCP session" },
      ]);
    } finally {
      restorePath(previousPath);
      await client.close();
    }
  });

  it.each(["cold", "warm"] as const)("forks the exact source on a %s ACP connection and only prompts the new identity", async (temperature) => {
    const directory = await fakeOmp("fork-session");
    const source = join(directory, "source-session.jsonl");
    const fork = join(directory, "native fork 精确.jsonl");
    const original = await readFile(source, "utf8");
    const notifications: unknown[] = [];
    const previousPath = process.env.PATH;
    process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
    const client = harness(syntheticSpawn(directory), undefined, (message) => {
      if (message.method === "session/update") notifications.push(message.params);
    });
    try {
      await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const previous = temperature === "warm"
        ? await client.request<acp.NewSessionResponse>("session/new", { cwd: directory, mcpServers: [] }) : undefined;
      const request: acp.ForkSessionRequest = {
        cwd: directory, sessionId: source, additionalDirectories: [],
        mcpServers: [{ name: "lody", command: "synthetic-lody-mcp", args: ["--stdio"], env: [] }],
        _meta: { lody: { turnId: "ordinary-current-turn-correlation" } },
      };
      const result = await withTimeout(client.request<acp.ForkSessionResponse>("session/fork", request), "session/fork", RPC_TIMEOUT_MS);
      expect(result.sessionId).toBe(fork);
      expect(result.configOptions).toContainEqual(expect.objectContaining({
        id: "model", category: "model", currentValue: "fixture/fork-model",
      }));
      for (const obsolete of [source, ...(previous ? [previous.sessionId] : [])]) {
        await expect(client.request("session/prompt", {
          sessionId: obsolete, prompt: [{ type: "text", text: "obsolete identity" }],
        })).rejects.toThrow();
      }
      await expect(withTimeout(client.request("session/prompt", {
        sessionId: result.sessionId, prompt: [{ type: "text", text: "continue fork" }],
      }), "fork prompt", RPC_TIMEOUT_MS)).resolves.toEqual({ stopReason: "end_turn" });
      expect(notifications).toContainEqual({
        sessionId: fork,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "synthetic fork reply" } },
      });
      expect(await readFile(source, "utf8")).toBe(original);
      expect(await readFile(fork, "utf8")).toContain("synthetic-prompt-write");
      const commands = (await readFile(join(directory, "rpc-commands.jsonl"), "utf8"))
        .trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      const opened = commands.findIndex((command) => command.type === "switch_session");
      const forked = commands.findIndex((command) => command.type === "fork");
      expect(commands[opened]).toEqual({ id: expect.any(String), type: "switch_session", sessionPath: source });
      expect(commands[forked]).toEqual({ id: expect.any(String), type: "fork" });
      expect(commands.slice(opened + 1, forked)).toContainEqual({ id: expect.any(String), type: "get_state" });
      const prompted = commands.findIndex((command) => command.type === "prompt");
      expect(commands.slice(forked + 1, prompted)).toContainEqual({ id: expect.any(String), type: "get_state" });
      for (const command of commands.filter((value) => value.type === "prompt")) {
        expect(command).toEqual({ id: expect.any(String), type: "prompt", message: "continue fork" });
      }
      for (const command of commands) expect(command).not.toHaveProperty("mcpServers");
    } finally {
      restorePath(previousPath);
      await client.close();
    }
  });

  it.each([
    "source-missing", "source-empty", "wrong-source", "cancelled", "busy", "invalid-fork",
    "same-file", "missing-file", "empty-file", "missing-identity", "empty-identity", "state-failure",
    "streaming", "compacting", "pending-async", "queued",
  ] satisfies ForkCase[])("rejects session/fork %s without reporting a new session", async (failure) => {
    const directory = await fakeOmp("fork-session", failure);
    const source = join(directory, "source-session.jsonl");
    const sourceBytes = failure === "source-missing" ? undefined : await readFile(source, "utf8");
    const previousPath = process.env.PATH;
    process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
    const released = Promise.withResolvers<void>();
    let child: ChildProcess | undefined;
    const client = harness(syntheticSpawn(directory, (owned) => {
      child = owned;
      let stderr = "";
      owned.stderr?.on("data", (bytes: Buffer) => {
        stderr += bytes.toString();
        if (stderr.includes("synthetic-fixture-released")) released.resolve();
      });
    }));
    try {
      await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const previous = await client.request<acp.NewSessionResponse>("session/new", { cwd: directory, mcpServers: [] });
      const outcome = await withTimeout(client.request("session/fork", {
        cwd: directory, sessionId: source, mcpServers: [],
      }).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      ), `fork ${failure}`, RPC_TIMEOUT_MS);
      expect(outcome.ok).toBe(false);
      const commands = (await readFile(join(directory, "rpc-commands.jsonl"), "utf8"))
        .trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      if (["source-missing", "source-empty", "wrong-source", "streaming", "compacting", "pending-async", "queued"].includes(failure)) {
        expect(commands.filter((command) => command.type === "fork")).toEqual([]);
      } else {
        expect(commands).toContainEqual({ id: expect.any(String), type: "fork" });
      }
      if (sourceBytes === undefined) await expect(readFile(source)).rejects.toThrow();
      else expect(await readFile(source, "utf8")).toBe(sourceBytes);
      if (!["source-missing", "source-empty"].includes(failure)) {
        for (const identity of [previous.sessionId, source, join(directory, "native fork 精确.jsonl")]) {
          await expect(client.request("session/prompt", {
            sessionId: identity, prompt: [{ type: "text", text: "unverified fork must not prompt" }],
          })).rejects.toThrow();
        }
        child?.stdin?.write(`${JSON.stringify({ type: "fixture_release" })}\n`);
        await withTimeout(released.promise, "native fixture release", RPC_TIMEOUT_MS);
        await withTimeout(
          client.request("session/resume", { cwd: directory, sessionId: source, mcpServers: [] }),
          "prepare after failed fork", RPC_TIMEOUT_MS,
        );
        await expect(withTimeout(client.request("session/prompt", {
          sessionId: source, prompt: [{ type: "text", text: "after verified recovery" }],
        }), "prompt after failed fork recovery", RPC_TIMEOUT_MS)).resolves.toEqual({ stopReason: "end_turn" });
      }
    } finally {
      restorePath(previousPath);
      await client.close();
    }
  });

  it.each([
    { label: "invalid forkAtTurn", extra: { _meta: { lody: { forkAtTurn: { version: 1, turnId: "synthetic-history-turn" } } } } },
    { label: "additional roots", extra: { additionalDirectories: ["/synthetic/extra-root"] } },
  ])("rejects unsupported fork $label instead of silently doing a full fork", async ({ extra }) => {
    const directory = await fakeOmp("fork-session");
    const previousPath = process.env.PATH;
    process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
    const client = harness(syntheticSpawn(directory));
    try {
      const current = await client.request<acp.NewSessionResponse>("session/new", { cwd: directory, mcpServers: [] });
      await expect(client.request("session/fork", {
        cwd: directory, sessionId: join(directory, "source-session.jsonl"), mcpServers: [], ...extra,
      })).rejects.toThrow();
      await expect(withTimeout(client.request("session/prompt", {
        sessionId: current.sessionId, prompt: [{ type: "text", text: "still current" }],
      }), "prompt after unsupported fork", RPC_TIMEOUT_MS)).resolves.toEqual({ stopReason: "end_turn" });
      const commands = (await readFile(join(directory, "rpc-commands.jsonl"), "utf8"))
        .trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(commands.filter((command) => command.type === "fork" || command.type === "switch_session")).toEqual([]);
    } finally {
      restorePath(previousPath);
      await client.close();
    }
  });

  it("rejects a warm fork for a different cwd without changing the current session", async () => {
    const directory = await fakeOmp("fork-session");
    const previousPath = process.env.PATH;
    process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
    const client = harness(syntheticSpawn(directory));
    try {
      const current = await client.request<acp.NewSessionResponse>("session/new", { cwd: directory, mcpServers: [] });
      await expect(client.request("session/fork", {
        cwd: tmpdir(), sessionId: join(directory, "source-session.jsonl"), mcpServers: [],
      })).rejects.toThrow();
      await expect(withTimeout(client.request("session/prompt", {
        sessionId: current.sessionId, prompt: [{ type: "text", text: "same cwd" }],
      }), "prompt after cwd rejection", RPC_TIMEOUT_MS)).resolves.toEqual({ stopReason: "end_turn" });
      const commands = (await readFile(join(directory, "rpc-commands.jsonl"), "utf8"))
        .trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(commands.filter((command) => command.type === "fork" || command.type === "switch_session")).toEqual([]);
    } finally {
      restorePath(previousPath);
      await client.close();
    }
  });

  it.each(["hold-prompt", "hold-switch"] as const)("keeps fork mutually exclusive with %s work", async (mode) => {
    const directory = await fakeOmp("fork-session", mode);
    const previousPath = process.env.PATH;
    process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
    const held = Promise.withResolvers<void>();
    let child: ChildProcess | undefined;
    const client = harness(syntheticSpawn(directory, (owned) => {
      child = owned;
      let stderr = "";
      owned.stderr?.on("data", (bytes: Buffer) => {
        stderr += bytes.toString();
        if (stderr.includes(mode === "hold-prompt" ? "synthetic-prompt-held" : "synthetic-switch-held")) held.resolve();
      });
    }));
    try {
      const current = await client.request<acp.NewSessionResponse>("session/new", { cwd: directory, mcpServers: [] });
      const request = { cwd: directory, sessionId: join(directory, "source-session.jsonl"), mcpServers: [] };
      const inFlight = mode === "hold-prompt"
        ? client.request("session/prompt", { sessionId: current.sessionId, prompt: [{ type: "text", text: "held" }] })
        : client.request("session/resume", request);
      // Attach immediately: an assertion failure must not leave an unhandled shutdown rejection.
      const settled = inFlight.then((value) => ({ value }), (error: unknown) => ({ error }));
      await withTimeout(held.promise, mode, RPC_TIMEOUT_MS);
      await expect(client.request("session/fork", request)).rejects.toThrow();
      child?.stdin?.write(`${JSON.stringify({ type: "fixture_release" })}\n`);
      expect(await withTimeout(settled, "release held work", RPC_TIMEOUT_MS)).not.toHaveProperty("error");
      const commands = (await readFile(join(directory, "rpc-commands.jsonl"), "utf8"))
        .trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(commands.filter((command) => command.type === "fork")).toEqual([]);
    } finally {
      restorePath(previousPath);
      await client.close();
    }
  });

  it("blocks prompts and competing session changes until fork preparation completes", async () => {
    const directory = await fakeOmp("fork-session", "hold-switch");
    const previousPath = process.env.PATH;
    process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
    const held = Promise.withResolvers<void>();
    let child: ChildProcess | undefined;
    const client = harness(syntheticSpawn(directory, (owned) => {
      child = owned;
      let stderr = "";
      owned.stderr?.on("data", (bytes: Buffer) => {
        stderr += bytes.toString();
        if (stderr.includes("synthetic-switch-held")) held.resolve();
      });
    }));
    try {
      const current = await client.request<acp.NewSessionResponse>("session/new", { cwd: directory, mcpServers: [] });
      const request = { cwd: directory, sessionId: join(directory, "source-session.jsonl"), mcpServers: [] };
      const pending = client.request<acp.ForkSessionResponse>("session/fork", request);
      const settled = pending.then((value) => ({ value }), (error: unknown) => ({ error }));
      await withTimeout(Promise.race([
        held.promise,
        settled.then((result) => {
          if ("error" in result) throw result.error;
          throw new Error("Fork completed before exact source preparation");
        }),
      ]), "fork source preparation", RPC_TIMEOUT_MS);
      for (const method of ["session/new", "session/resume", "session/fork"]) {
        await expect(client.request(method, request)).rejects.toThrow();
      }
      await expect(client.request("session/prompt", {
        sessionId: current.sessionId, prompt: [{ type: "text", text: "cannot race fork" }],
      })).rejects.toThrow();
      child?.stdin?.write(`${JSON.stringify({ type: "fixture_release" })}\n`);
      expect(await withTimeout(settled, "prepared fork", RPC_TIMEOUT_MS)).toMatchObject({
        value: { sessionId: join(directory, "native fork 精确.jsonl") },
      });
    } finally {
      restorePath(previousPath);
      await client.close();
    }
  });

  it("routes image-only ACP prompts without advertising image support or fetching uri", async () => {
    const directory = await fakeOmp("mcp-session");
    const previousPath = process.env.PATH;
    process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
    const client = harness(syntheticSpawn(directory));
    try {
      const current = await client.request<acp.NewSessionResponse>("session/new", { cwd: directory, mcpServers: [] });
      await expect(withTimeout(client.request("session/prompt", {
        sessionId: current.sessionId,
        prompt: [{ type: "image", data: "AAECA/8=", mimeType: "image/x-synthetic", uri: "file:///not-a-real-image" }],
      }), "image-only ACP prompt", RPC_TIMEOUT_MS)).resolves.toEqual({ stopReason: "end_turn" });
      const commands = (await readFile(join(directory, "rpc-commands.jsonl"), "utf8"))
        .trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(commands.find((command) => command.type === "prompt")).toEqual({
        id: expect.any(String), type: "prompt", message: "",
        images: [{ type: "image", data: "AAECA/8=", mimeType: "image/x-synthetic" }],
      });
    } finally {
      restorePath(previousPath);
      await client.close();
    }
  });

  it.for(["exit", "eof", "malformed", "missing"] as const)("closes the actual ACP connection after OMP %s", async (mode, { skip }) => {
    // A live Node process cannot EOF its stdout on Windows: libuv duplicates the stdio pipe handle and never closes fds 0-2.
    if (mode === "eof" && process.platform === "win32") skip();
    const directory = await fakeOmp(mode);
    const previousPath = process.env.PATH;
    const previousExitCode = process.exitCode;
    // Keep "missing" free of any directory that could hold a real omp.
    process.env.PATH = mode === "missing" ? directory : [directory, dirname(process.execPath)].join(delimiter);
    const client = harness(mode === "missing" || process.platform !== "win32" ? undefined : syntheticSpawn(directory));
    try {
      await client.request<{ agentInfo: { name: string } }>("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      void client
        .request("session/new", { cwd: directory, mcpServers: [] })
        .catch(() => undefined);
      await withTimeout(client.closed, "ACP connection.closed", RPC_TIMEOUT_MS);
      expect(client.isClosed()).toBe(true);
      expect(process.exitCode).toBe(1);
    } finally {
      restorePath(previousPath);
      process.exitCode = previousExitCode;
      await client.close();
    }
  });
  it.each(["text-reject", "usage-reject", "output-closed"] as const)(
    "closes ACP and reaps OMP after SDK notification %s without a terminal",
    async (mode) => {
      const directory = await fakeOmp("notify");
      const previousPath = process.env.PATH;
      const previousExitCode = process.exitCode;
      process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
      let child: ChildProcess | undefined;
      const exited = Promise.withResolvers<void>();
      const responses: { id?: number; method?: string; result?: unknown }[] = [];
      const client = harness(
        syntheticSpawn(directory, (owned) => {
          child = owned;
          owned.once("exit", () => exited.resolve());
        }),
        undefined,
        (message, controller) => {
          responses.push(message);
          const text = message.method === "session/update";
          const usage = message.method === "_lody/session/usage_update";
          if (mode === "output-closed" && text) controller.error(new Error("synthetic-private-output-closed"));
          if ((mode === "text-reject" && text) || (mode === "usage-reject" && usage)) {
            throw new Error("synthetic-private-writable-rejection");
          }
        },
      );
      try {
        const session = await withTimeout(
          client.request<{ sessionId: string }>("session/new", { cwd: directory, mcpServers: [] }),
          "session/new",
          RPC_TIMEOUT_MS,
        );
        void client.request("session/prompt", {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "synthetic" }],
        }).catch(() => undefined);
        await withTimeout(client.closed, "ACP closure after notification failure", RPC_TIMEOUT_MS);
        await withTimeout(exited.promise, "OMP exit after notification failure", FORCED_CLOSE_TIMEOUT_MS);
        expect(client.isClosed()).toBe(true);
        const failedMethod = mode === "usage-reject" ? "_lody/session/usage_update" : "session/update";
        expect(responses.some((message) => message.method === failedMethod)).toBe(true);
        expect(responses.some((message) => message.id === 2 && message.result !== undefined)).toBe(false);
        expect(child?.pid).toBeDefined();
        expect(processExists(child!.pid!)).toBe(false);
      } finally {
        restorePath(previousPath);
        try {
          await client.close();
        } finally {
          process.exitCode = previousExitCode;
        }
      }
    },
    3 * FORCED_CLOSE_TIMEOUT_MS,
  );

  it("closes ACP and reaps the OMP child when abort is rejected during a prompt", async () => {
    const directory = await fakeOmp("abort-rejected");
    const previousPath = process.env.PATH;
    const previousExitCode = process.exitCode;
    let ownedChild: ChildProcess | undefined;
    const failures: Error[] = [];
    process.env.PATH = [directory, dirname(process.execPath)].join(delimiter);
    const client = harness(syntheticSpawn(directory, (child) => { ownedChild = child; }), (error) => { failures.push(error); });
    try {
      await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const session = await withTimeout(
        client.request<{ sessionId: string }>("session/new", { cwd: directory, mcpServers: [] }),
        "session/new", RPC_TIMEOUT_MS,
      );
      void client.request("session/prompt", {
        sessionId: session.sessionId, prompt: [{ type: "text", text: "keep running" }],
      }).catch(() => undefined);
      client.notify("session/cancel", { sessionId: session.sessionId });
      await withTimeout(client.closed, "ACP close after abort rejection", RPC_TIMEOUT_MS);
      expect(client.isClosed()).toBe(true);
      expect(failures).toHaveLength(1);
      expect(process.exitCode).toBe(1);
      await withTimeout(client.serverClose(), "OMP cleanup after abort rejection", FORCED_CLOSE_TIMEOUT_MS);
      const pid = Number(await readFile(join(directory, "child.pid"), "utf8"));
      expect(pid).toBe(ownedChild?.pid);
      expect(processExists(pid)).toBe(false);
    } finally {
      restorePath(previousPath);
      process.exitCode = previousExitCode;
      await client.close();
    }
  }, FORCED_CLOSE_TIMEOUT_MS);
  // Real child-process exit and the production grace period require the OS clock; fake timers cannot terminate this process.
  it("force-terminates an OMP child that ignores stdin EOF", async () => {
    const previousExitCode = process.exitCode;
    const directory = await fakeOmp("ignore-eof");
    const previousPath = process.env.PATH;
    let fixturePid: number | undefined;
    let ownedChild: ChildProcess | undefined;
    const spawnProcess = syntheticSpawn(directory, (child) => { ownedChild = child; });
    process.env.PATH = [directory, dirname(process.execPath), previousPath ?? ""].join(delimiter);
    const client = harness(spawnProcess);
    try {
      await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      await withTimeout(
        client.request("session/new", { cwd: directory, mcpServers: [] }),
        "session/new",
        RPC_TIMEOUT_MS
      );
      fixturePid = Number(await readFile(join(directory, "child.pid"), "utf8"));
      expect(fixturePid).toBeGreaterThan(0);
      const child = ownedChild;
      if (!child) throw new Error("serve did not spawn its OMP child");
      expect(fixturePid).toBe(child.pid);
      await withTimeout(client.close(), "ACP server close", FORCED_CLOSE_TIMEOUT_MS);
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
      expect(processExists(fixturePid)).toBe(false);
    } finally {
      restorePath(previousPath);
      try {
        await client.close();
      } finally {
        try {
          if (ownedChild && ownedChild.exitCode === null && ownedChild.signalCode === null) {
            const exited = Promise.withResolvers<void>();
            ownedChild.once("exit", () => exited.resolve());
            ownedChild.kill("SIGKILL");
            await withTimeout(exited.promise, "synthetic OMP cleanup", RPC_TIMEOUT_MS);
          } else if (fixturePid !== undefined && processExists(fixturePid)) {
            process.kill(fixturePid, "SIGKILL");
          }
        } finally {
          process.exitCode = previousExitCode;
        }
      }
    }
  }, 3 * FORCED_CLOSE_TIMEOUT_MS);
  it.each(["false", "async-error"] as const)("handles forced-kill failure races (%s)", async (failureMode) => {
    const previousExitCode = process.exitCode;

    async function runScenario(exitAfterForce: boolean): Promise<void> {
      const killCalls: NodeJS.Signals[] = [];
      const child = Object.assign(new EventEmitter(), {
        pid: process.platform === "win32" ? 123_456_789 : Number.MAX_SAFE_INTEGER,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        unref: vi.fn(),
        kill(signal: NodeJS.Signals) {
          killCalls.push(signal);
          if (signal === "SIGKILL") {
            if (failureMode === "false") {
              if (exitAfterForce) queueMicrotask(exitChild);
              return false;
            }
            queueMicrotask(() => {
              child.emit("error", new Error("synthetic child kill failure"));
              if (exitAfterForce) exitChild();
            });
            return true;
          }
          return false;
        },
      });

      function exitChild(): void {
        child.exitCode = 0;
        child.emit("exit", 0, null);
      }

      answerRpc(child.stdin, child.stdout);

      const killSpy = process.platform === "win32"
        ? undefined
        : vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
            if (signal === "SIGTERM") return true;
            // The double's process group lives exactly as long as the double itself.
            if (signal === 0) {
              if (child.exitCode !== null) throw noSuchProcess();
              return true;
            }
            if (signal === "SIGKILL") {
              if (failureMode === "false") {
                if (exitAfterForce) queueMicrotask(exitChild);
                throw noSuchProcess();
              }
              queueMicrotask(() => {
                child.emit("error", new Error("synthetic child kill failure"));
                if (exitAfterForce) exitChild();
              });
              return true;
            }
            return true;
          }) as typeof process.kill);
      const failures: Error[] = [];
      const client = harness(
        // A structural double: serve only touches pid, stdio, exit state, kill, unref and events.
        () => child as unknown as ChildProcess,
        (error) => failures.push(error)
      );
      try {
        await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
        await client.request("session/new", { cwd: tmpdir(), mcpServers: [] });
        // writeSync(2) is synchronous, so the signal path cannot lose this line on an async pipe.
        fsControl.failFd2 = true;
        fsControl.writes.length = 0;
        try {
          if (exitAfterForce) {
            await withTimeout(client.close(), "ACP server close", FORCED_CLOSE_TIMEOUT_MS);
          } else {
            await expect(withTimeout(client.close(), "ACP server close", FORCED_CLOSE_TIMEOUT_MS)).rejects.toThrow(/terminat|kill/i);
          }
        } finally {
          fsControl.failFd2 = false;
        }
        if (exitAfterForce) {
          expect(child.exitCode).toBe(0);
          expect(process.exitCode).toBe(previousExitCode);
          expect(failures).toEqual([]);
          // Stdio is released on every path now; unref and the diagnostic mark only the failure branch.
          expect(child.unref).not.toHaveBeenCalled();
          expect(fsControl.writes).toEqual([]);
        } else {
          expect(process.exitCode).toBe(1);
          expect(failures).toHaveLength(1);
          expect(failures[0]?.message).toMatch(/terminat|kill/i);
          // The adapter must not stay alive on a child it could not terminate.
          expect(child.unref).toHaveBeenCalledOnce();
          expect([child.stdin.destroyed, child.stdout.destroyed, child.stderr.destroyed]).toEqual([true, true, true]);
          expect(fsControl.writes.join("")).toMatch(/did not exit after force termination/);
        }
        if (process.platform === "win32") expect(killCalls).toEqual(["SIGKILL"]);
      } finally {
        killSpy?.mockRestore();
        child.stdout.destroy();
        child.stdin.destroy();
        child.stderr.destroy();
        process.exitCode = previousExitCode;
      }
    }

    await runScenario(false);
    await runScenario(true);
  }, 3 * FORCED_CLOSE_TIMEOUT_MS);
  it("delivers OMP's last stderr output written after its exit", async () => {
    const previousExitCode = process.exitCode;
    // Exits on the close request, then flushes a final diagnostic before its pipes end, as a real OMP may.
    const child = Object.assign(new EventEmitter(), {
      pid: process.platform === "win32" ? 123_456_789 : Number.MAX_SAFE_INTEGER,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      unref: vi.fn(),
      kill: vi.fn(() => true),
    });
    answerRpc(child.stdin, child.stdout);
    child.stdin.on("finish", () => {
      child.exitCode = 0;
      child.emit("exit", 0, null);
      setTimeout(() => {
        child.stderr.end("omp: final diagnostic\n");
        child.stdout.end();
      }, 300);
    });
    const killSpy = process.platform === "win32"
      ? undefined
      : vi.spyOn(process, "kill").mockImplementation(((_pid: number, signal?: NodeJS.Signals | number) => {
          if (signal === 0 && child.exitCode !== null) throw noSuchProcess();
          return true;
        }) as typeof process.kill);
    const forwarded: string[] = [];
    const client = harness(() => child as unknown as ChildProcess);
    try {
      await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      await client.request("session/new", { cwd: tmpdir(), mcpServers: [] });
      const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
        forwarded.push(String(chunk));
        return true;
      }) as typeof process.stderr.write);
      try {
        await withTimeout(client.close(), "ACP server close", FORCED_CLOSE_TIMEOUT_MS);
      } finally {
        stderrSpy.mockRestore();
      }
      expect(forwarded.join("")).toContain("omp: final diagnostic");
    } finally {
      killSpy?.mockRestore();
      child.stdout.destroy();
      child.stdin.destroy();
      child.stderr.destroy();
      process.exitCode = previousExitCode;
    }
  }, 3 * FORCED_CLOSE_TIMEOUT_MS);
  it("delivers OMP's last stderr output written after force-kill", async () => {
    const previousExitCode = process.exitCode;
    let groupAlive = true;
    const child = Object.assign(new EventEmitter(), {
      pid: process.platform === "win32" ? 123_456_789 : Number.MAX_SAFE_INTEGER,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      unref: vi.fn(),
      kill: vi.fn((signal: NodeJS.Signals) => {
        if (signal === "SIGKILL") onForceKill();
        return true;
      }),
    });
    // Destroy can race the late write on the unfixed deadline; don't surface that as an unhandled error.
    child.stdout.on("error", () => undefined);
    child.stderr.on("error", () => undefined);
    answerRpc(child.stdin, child.stdout);

    const realNow = performance.now.bind(performance);
    let skew = 0;
    // SIGKILL confirmation can land after the absolute drain deadline (grace start + two grace
    // periods). Jumping the monotonic clock there reproduces that without racing the 1s boundaries.
    let lateDiagnostic: NodeJS.Timeout | undefined;
    function onForceKill(): void {
      skew = 5_000;
      groupAlive = false;
      child.signalCode = "SIGKILL";
      child.emit("exit", null, "SIGKILL");
      lateDiagnostic = setTimeout(() => {
        child.stderr.end("omp: final diagnostic\n");
        child.stdout.end();
      }, 300);
    }

    const killSpy = process.platform === "win32"
      ? undefined
      : vi.spyOn(process, "kill").mockImplementation(((_pid: number, signal?: NodeJS.Signals | number) => {
          if (signal === "SIGTERM") return true;
          if (signal === 0) {
            if (!groupAlive) throw noSuchProcess();
            return true;
          }
          if (signal === "SIGKILL") {
            onForceKill();
            return true;
          }
          return true;
        }) as typeof process.kill);
    const forwarded: string[] = [];
    const client = harness(() => child as unknown as ChildProcess);
    try {
      await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      await client.request("session/new", { cwd: tmpdir(), mcpServers: [] });
      const clock = vi.spyOn(performance, "now").mockImplementation(() => realNow() + skew);
      const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
        forwarded.push(String(chunk));
        return true;
      }) as typeof process.stderr.write);
      try {
        await withTimeout(client.close(), "ACP server close", FORCED_CLOSE_TIMEOUT_MS);
      } finally {
        stderrSpy.mockRestore();
        clock.mockRestore();
      }
      expect(forwarded.join("")).toContain("omp: final diagnostic");
    } finally {
      clearTimeout(lateDiagnostic);
      killSpy?.mockRestore();
      child.stdout.destroy();
      child.stdin.destroy();
      child.stderr.destroy();
      process.exitCode = previousExitCode;
    }
  }, 3 * FORCED_CLOSE_TIMEOUT_MS);
  it("releases OMP stdio when the child exits but inherited pipes stay open", async () => {
    const previousExitCode = process.exitCode;
    const signals: (NodeJS.Signals | number | undefined)[] = [];
    // Exits on the close request but never ends its pipes, as when a grandchild still holds them.
    const child = Object.assign(new EventEmitter(), {
      pid: process.platform === "win32" ? 123_456_789 : Number.MAX_SAFE_INTEGER,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      unref: vi.fn(),
      kill: vi.fn(() => true),
    });
    answerRpc(child.stdin, child.stdout);
    child.stdin.on("finish", () => {
      child.exitCode = 0;
      child.emit("exit", 0, null);
    });
    const killSpy = process.platform === "win32"
      ? undefined
      : vi.spyOn(process, "kill").mockImplementation(((_pid: number, signal?: NodeJS.Signals | number) => {
          signals.push(signal);
          if (signal === 0 && child.exitCode !== null) throw noSuchProcess();
          return true;
        }) as typeof process.kill);
    const failures: Error[] = [];
    const client = harness(() => child as unknown as ChildProcess, (error) => failures.push(error));
    try {
      await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      await client.request("session/new", { cwd: tmpdir(), mcpServers: [] });
      const started = performance.now();
      const closing = client.close();
      // A wall-clock step back mid-close (NTP, VM resume) must not stretch the bounded wait.
      const realNow = Date.now.bind(Date);
      const clockSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() - 60_000);
      try {
        await withTimeout(closing, "ACP server close", FORCED_CLOSE_TIMEOUT_MS);
      } finally {
        clockSpy.mockRestore();
      }
      // Two 1s grace periods bound the release; the slack covers polling and slow runners.
      expect(performance.now() - started).toBeLessThan(STDIO_RELEASE_BOUND_MS);
      expect([child.stdout.destroyed, child.stderr.destroyed]).toEqual([true, true]);
      expect(failures).toEqual([]);
      expect(process.exitCode).toBe(previousExitCode);
      expect(child.unref).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();
      expect(signals).not.toContain("SIGKILL");
    } finally {
      killSpy?.mockRestore();
      child.stdout.destroy();
      child.stdin.destroy();
      child.stderr.destroy();
      process.exitCode = previousExitCode;
    }
  }, 3 * FORCED_CLOSE_TIMEOUT_MS);
  it.each(["SIGTERM", "SIGINT", "SIGHUP"] as const)("reaps OMP before re-raising %s", async (signal) => {
    const directory = await fakeOmp("serve");
    const previousPath = process.env.PATH;
    let ownedChild: ChildProcess | undefined;
    process.env.PATH = [directory, dirname(process.execPath), previousPath ?? ""].join(delimiter);
    const client = harness(syntheticSpawn(directory, (child) => { ownedChild = child; }));
    const target = Object.assign(new EventEmitter(), { pid: 4242, kill: vi.fn(() => true), exit: vi.fn() });
    try {
      closeOnSignals(client.serverClose, target);
      await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      await withTimeout(client.request("session/new", { cwd: directory, mcpServers: [] }), "session/new", RPC_TIMEOUT_MS);
      const child = ownedChild;
      if (!child) throw new Error("serve did not spawn its OMP child");
      const reraised = Promise.withResolvers<void>();
      target.kill.mockImplementation(() => {
        reraised.resolve();
        return true;
      });
      target.emit(signal);
      await withTimeout(reraised.promise, "signal re-raise", RPC_TIMEOUT_MS);
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
      expect(target.kill).toHaveBeenCalledExactlyOnceWith(4242, signal);
      expect(target.listenerCount(signal)).toBe(0);
    } finally {
      restorePath(previousPath);
      await client.close();
      if (ownedChild && ownedChild.exitCode === null && ownedChild.signalCode === null) ownedChild.kill("SIGKILL");
    }
  });
  it("re-raises the signal when closing OMP fails", async () => {
    const target = Object.assign(new EventEmitter(), { pid: 4242, kill: vi.fn(() => true), exit: vi.fn() });
    const reraised = Promise.withResolvers<void>();
    target.kill.mockImplementation(() => {
      reraised.resolve();
      return true;
    });
    closeOnSignals(() => Promise.reject(new Error("OMP child process did not exit after force termination")), target);
    target.emit("SIGTERM");
    await withTimeout(reraised.promise, "signal re-raise", RPC_TIMEOUT_MS);
    expect(target.kill).toHaveBeenCalledExactlyOnceWith(4242, "SIGTERM");
  });
  it("exits with the signal status when re-raising is unsupported", async () => {
    const exited = Promise.withResolvers<void>();
    const target = Object.assign(new EventEmitter(), {
      pid: 4242,
      kill: vi.fn(() => {
        const error = new Error("function not implemented") as NodeJS.ErrnoException;
        error.code = "ENOSYS";
        throw error;
      }),
      exit: vi.fn(() => exited.resolve()),
    });
    closeOnSignals(() => Promise.resolve(), target);
    target.emit("SIGHUP");
    await withTimeout(exited.promise, "signal exit fallback", RPC_TIMEOUT_MS);
    expect(target.kill).toHaveBeenCalledExactlyOnceWith(4242, "SIGHUP");
    expect(target.exit).toHaveBeenCalledExactlyOnceWith(128 + constants.signals.SIGHUP);
  });
  it("force-kills and exits on a second shutdown signal during grace", async () => {
    const closing = Promise.withResolvers<void>();
    const forceKill = vi.fn();
    const target = Object.assign(new EventEmitter(), {
      pid: 4242,
      kill: vi.fn(() => true),
      exit: vi.fn(),
    });
    closeOnSignals(() => closing.promise, target, forceKill);
    target.emit("SIGTERM");
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) expect(target.listenerCount(signal)).toBe(1);
    expect(forceKill).not.toHaveBeenCalled();
    expect(target.kill).not.toHaveBeenCalled();

    target.emit("SIGINT");
    expect(forceKill).toHaveBeenCalledOnce();
    expect(target.kill).toHaveBeenCalledExactlyOnceWith(4242, "SIGINT");
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) expect(target.listenerCount(signal)).toBe(0);

    closing.resolve();
    await closing.promise;
    await Promise.resolve();
    // close() finishing must not re-raise the first signal on top of the second.
    expect(target.kill).toHaveBeenCalledExactlyOnceWith(4242, "SIGINT");
    expect(target.exit).not.toHaveBeenCalled();
  });
  it("exits by the second signal when re-raising it is unsupported", async () => {
    const closing = Promise.withResolvers<void>();
    const forceKill = vi.fn();
    const target = Object.assign(new EventEmitter(), {
      pid: 4242,
      kill: vi.fn(() => {
        const error = new Error("function not implemented") as NodeJS.ErrnoException;
        error.code = "ENOSYS";
        throw error;
      }),
      exit: vi.fn(),
    });
    closeOnSignals(() => closing.promise, target, forceKill);
    target.emit("SIGTERM");
    target.emit("SIGINT");
    expect(forceKill).toHaveBeenCalledOnce();
    expect(target.kill).toHaveBeenCalledExactlyOnceWith(4242, "SIGINT");
    expect(target.exit).toHaveBeenCalledExactlyOnceWith(128 + constants.signals.SIGINT);
    closing.resolve();
    await closing.promise;
    await Promise.resolve();
    expect(target.kill).toHaveBeenCalledOnce();
    expect(target.exit).toHaveBeenCalledOnce();
  });
});

describe("015 explicit title ACP consumer", () => {
  it("publishes only a verified explicit title from a literal rename prompt", async () => {
    const updates: acp.SessionNotification[] = [];
    const usage: unknown[] = [];
    const order: string[] = [];
    const fixture = await closeCauseFixture("title-control", (message) => {
      if (message.method === "session/update") {
        const notification = message.params as acp.SessionNotification;
        updates.push(notification);
        order.push(notification.update.sessionUpdate);
      }
      if (message.method === "_lody/session/usage_update") usage.push(message.params);
      const result = message.result as { stopReason?: unknown } | undefined;
      if (result?.stopReason !== undefined) order.push(`stop:${String(result.stopReason)}`);
    });
    let cleanup: PromiseSettledResult<void>[] = [];
    try {
      const initialized = await fixture.client.request<acp.InitializeResponse>("initialize", {
        protocolVersion: 1, clientCapabilities: {},
      });
      expect(initialized.agentCapabilities).toEqual({
        promptCapabilities: { image: true, embeddedContext: false },
        sessionCapabilities: { resume: {}, fork: {} },
        _meta: { lody: expectedLody },
      });
      const session = await fixture.client.request<acp.NewSessionResponse>("session/new", {
        cwd: fixture.directory, mcpServers: [],
      });
      expect(session.sessionId).toBe(join(fixture.directory, "native-session.jsonl"));
      await expect(fixture.client.request("session/prompt", {
        sessionId: session.sessionId, prompt: [{ type: "text", text: "/rename  用户 标题 / A  " }],
      })).resolves.toEqual({ stopReason: "end_turn" });
      expect(updates.filter((notification) => notification.update.sessionUpdate === "session_info_update")).toEqual([{
        sessionId: session.sessionId,
        update: {
          sessionUpdate: "session_info_update", title: "用户 标题 / A",
          _meta: { lody: { titleSource: "explicit" } },
        },
      }]);
      // The verified rename is confirmed in the title's own session, after the title and before the prompt response.
      expect(updates.filter((notification) => notification.update.sessionUpdate === "agent_message_chunk")).toEqual([{
        sessionId: session.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: 'Session renamed to "用户 标题 / A".' },
        },
      }]);
      expect(order).toEqual(["session_info_update", "agent_message_chunk", "stop:end_turn"]);
      expect(usage).toEqual([]);
      const commands = (await readFile(join(fixture.directory, "rpc-commands.jsonl"), "utf8"))
        .trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(commands.filter((command) => command.type === "set_session_name").map(({ id, ...command }) => command)).toEqual([
        { type: "set_session_name", name: "用户 标题 / A" },
      ]);
      expect(commands.filter((command) => command.type === "prompt")).toEqual([]);
      const renamed = commands.findIndex((command) => command.type === "set_session_name");
      expect(commands.slice(renamed).map((command) => command.type)).toEqual([
        "set_session_name", "get_session_stats", "get_state",
      ]);
      const journal = (await readFile(session.sessionId, "utf8")).trim().split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(journal).toContainEqual({ type: "synthetic-title-write", title: "用户 标题 / A" });
    } finally {
      cleanup = await fixture.cleanup();
    }
    expect(cleanup[0]?.status).toBe("fulfilled");
  });

  it.each([
    { label: "same already stored user name", raw: "Previous user title", expected: "Previous user title" },
    {
      label: "C0 C1 and repeated ASCII spaces",
      raw: `Alpha  Beta${String.fromCharCode(10)}Gamma${String.fromCharCode(0, 128)} Delta`,
      expected: "Alpha Beta Gamma Delta",
    },
  ])("uses the native persisted readback for $label", async ({ raw, expected }) => {
    const updates: acp.SessionNotification[] = [];
    const fixture = await closeCauseFixture("title-control", (message) => {
      if (message.method === "session/update") updates.push(message.params as acp.SessionNotification);
    });
    let cleanup: PromiseSettledResult<void>[] = [];
    try {
      const session = await fixture.client.request<acp.NewSessionResponse>("session/new", {
        cwd: fixture.directory, mcpServers: [],
      });
      await expect(fixture.client.request("session/prompt", {
        sessionId: session.sessionId, prompt: [{ type: "text", text: `/rename   ${raw}   ` }],
      })).resolves.toEqual({ stopReason: "end_turn" });
      expect(updates).toEqual([{
        sessionId: session.sessionId,
        update: {
          sessionUpdate: "session_info_update", title: expected,
          _meta: { lody: { titleSource: "explicit" } },
        },
      }, {
        sessionId: session.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `Session renamed to "${expected}".` },
        },
      }]);
      const commands = (await readFile(join(fixture.directory, "rpc-commands.jsonl"), "utf8"))
        .trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(commands.filter((command) => command.type === "set_session_name").map((command) => command.name)).toEqual([raw]);
      expect(commands.filter((command) => command.type === "prompt")).toEqual([]);
      expect((await readFile(session.sessionId, "utf8")).split("\n").filter(Boolean)
        .map((line) => JSON.parse(line))).toContainEqual({ type: "synthetic-title-write", title: expected });
    } finally {
      cleanup = await fixture.cleanup();
    }
    expect(cleanup[0]?.status).toBe("fulfilled");
  });

  it.each(["/rename", "/rename   "])("keeps generated %s on the native prompt route without explicit ownership", async (text) => {
    const updates: acp.SessionNotification[] = [];
    const fixture = await closeCauseFixture("title-control", (message) => {
      if (message.method === "session/update") updates.push(message.params as acp.SessionNotification);
    });
    let cleanup: PromiseSettledResult<void>[] = [];
    try {
      const session = await fixture.client.request<acp.NewSessionResponse>("session/new", {
        cwd: fixture.directory, mcpServers: [],
      });
      await expect(fixture.client.request("session/prompt", {
        sessionId: session.sessionId, prompt: [{ type: "text", text }],
      })).resolves.toEqual({ stopReason: "end_turn" });
      expect(updates.filter((notification) => notification.update.sessionUpdate === "session_info_update")).toEqual([]);
      const commands = (await readFile(join(fixture.directory, "rpc-commands.jsonl"), "utf8"))
        .trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(commands.filter((command) => command.type === "set_session_name")).toEqual([]);
      expect(commands.filter((command) => command.type === "prompt")).toEqual([{
        id: expect.any(String), type: "prompt", message: text,
      }]);
    } finally {
      cleanup = await fixture.cleanup();
    }
    expect(cleanup[0]?.status).toBe("fulfilled");
  });

  it("fails and reaps the actual connection when the explicit title output write rejects", async () => {
    const rejected = Promise.withResolvers<void>();
    const successfulResponses: unknown[] = [];
    const fixture = await closeCauseFixture("title-control", (message) => {
      const notification = message.params as acp.SessionNotification | undefined;
      if (message.method === "session/update" && notification?.update.sessionUpdate === "session_info_update") {
        rejected.resolve();
        throw new Error("synthetic title output failure");
      }
      if (message.id !== undefined && message.result !== undefined) successfulResponses.push(message.result);
    });
    let cleanup: PromiseSettledResult<void>[] = [];
    try {
      const session = await fixture.client.request<acp.NewSessionResponse>("session/new", {
        cwd: fixture.directory, mcpServers: [],
      });
      const successfulBefore = successfulResponses.length;
      const pending = fixture.client.request("session/prompt", {
        sessionId: session.sessionId, prompt: [{ type: "text", text: "/rename No false success" }],
      });
      const outcome = pending.then((value) => ({ value }), (error: unknown) => ({ error }));
      await withTimeout(Promise.race([
        rejected.promise,
        outcome.then(() => { throw new Error("Explicit title did not reach its real failing output sink"); }),
      ]), "015 title output rejection", RPC_TIMEOUT_MS);
      await withTimeout(fixture.client.closed, "015 title failed SDK close", RPC_TIMEOUT_MS);
      await withTimeout(fixture.exited, "015 title owned group cleanup", FORCED_CLOSE_TIMEOUT_MS);
      expect(successfulResponses).toHaveLength(successfulBefore);
      expect(fixture.failures).toHaveLength(1);
      expect(process.exitCode).toBe(1);
      expect(fixture.child?.pid).toBeDefined();
      expect(processExists(fixture.child!.pid!)).toBe(false);
      if (process.platform !== "win32") expect(processExists(-fixture.child!.pid!)).toBe(false);
    } finally {
      cleanup = await fixture.cleanup();
    }
    expect(cleanup[0]?.status).toBe("fulfilled");
  });

  it("fails and reaps the actual connection when the rename confirmation output write rejects", async () => {
    const rejected = Promise.withResolvers<void>();
    const successfulResponses: unknown[] = [];
    const delivered: string[] = [];
    const fixture = await closeCauseFixture("title-control", (message) => {
      const notification = message.params as acp.SessionNotification | undefined;
      if (message.method === "session/update" && notification) {
        if (notification.update.sessionUpdate === "agent_message_chunk") {
          rejected.resolve();
          throw new Error("synthetic rename confirmation output failure");
        }
        delivered.push(notification.update.sessionUpdate);
      }
      if (message.id !== undefined && message.result !== undefined) successfulResponses.push(message.result);
    });
    let cleanup: PromiseSettledResult<void>[] = [];
    try {
      const session = await fixture.client.request<acp.NewSessionResponse>("session/new", {
        cwd: fixture.directory, mcpServers: [],
      });
      const successfulBefore = successfulResponses.length;
      const pending = fixture.client.request("session/prompt", {
        sessionId: session.sessionId, prompt: [{ type: "text", text: "/rename Title lands but no success" }],
      });
      const outcome = pending.then((value) => ({ value }), (error: unknown) => ({ error }));
      await withTimeout(Promise.race([
        rejected.promise,
        outcome.then(() => { throw new Error("Rename confirmation did not reach its real failing output sink"); }),
      ]), "020 rename confirmation output rejection", RPC_TIMEOUT_MS);
      await withTimeout(fixture.client.closed, "020 rename confirmation failed SDK close", RPC_TIMEOUT_MS);
      await withTimeout(fixture.exited, "020 rename confirmation owned group cleanup", FORCED_CLOSE_TIMEOUT_MS);
      // The title was already delivered; the prompt still must not report success.
      expect(delivered).toEqual(["session_info_update"]);
      // The rejected write also breaks the SDK output stream, so no response could be written either way.
      // This case proves close and reaping; the connection-level "send rejects" case proves the prompt itself fails.
      expect(successfulResponses).toHaveLength(successfulBefore);
      expect(fixture.failures).toHaveLength(1);
      expect(process.exitCode).toBe(1);
      expect(fixture.child?.pid).toBeDefined();
      expect(processExists(fixture.child!.pid!)).toBe(false);
      if (process.platform !== "win32") expect(processExists(-fixture.child!.pid!)).toBe(false);
    } finally {
      cleanup = await fixture.cleanup();
    }
    expect(cleanup[0]?.status).toBe("fulfilled");
  });
});
