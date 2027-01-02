import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { rpcPeer, temporaryDirectory } from "./fixtures.js";

type Frame = Record<string, unknown>;
type Operation = "new" | "load" | "resume";
type Peer = ReturnType<typeof preparationPeer>;

function preparationPeer() {
  const p = rpcPeer({ sessionFile: join(tmpdir(), "previous-preparation.jsonl"), sessionId: "native-preparation" });
  let promptSequence = 0;
  p.onCommand("get_available_models", (command) => p.reply(command, { models: [] }));
  p.onCommand("prompt", (command) => {
    p.reply(command);
    p.emit({ type: "message_end", messageId: "prep-" + ++promptSequence, message: {
      role: "assistant", provider: "fixture", model: "prep-model",
      usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0 },
    } });
    p.emit({ type: "prompt_result", id: command.id, status: "completed", sessionSettled: true });
  });
  return p;
}

function change(p: Peer, operation: Operation, target: string) {
  const request = { sessionId: target, cwd: "/work", mcpServers: [] };
  return operation === "new" ? p.connection.newSession(request)
    : operation === "load" ? p.connection.loadSession(request) : p.connection.resumeSession(request);
}
function prompt(p: Peer, sessionId: string) {
  return p.connection.prompt({ sessionId, prompt: [{ type: "text", text: "prepare" }] });
}
function stale(p: Peer) {
  p.emit({ type: "message_update", messageId: "stale-preparation", assistantMessageEvent: { type: "text_delta", delta: "STALE" } });
  p.emit({ type: "message_end", messageId: "stale-preparation", message: {
    role: "assistant", provider: "fixture", model: "stale-model",
    usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 },
  } });
}

const operations = ["new", "load", "resume"] as const;

describe("OMP session preparation", () => {
  async function setup() {
    const p = preparationPeer();
    const directory = await temporaryDirectory("omp-prepare-");
    const target = join(directory, "target.jsonl");
    await writeFile(target, '{"type":"session"}\n');
    const previous = await p.connection.newSession({ cwd: directory, mcpServers: [] });
    await prompt(p, previous.sessionId);
    return { p, target, previous };
  }

  it("keeps a real model-free state and an empty catalog free of invented model configuration", async () => {
    const p = preparationPeer();
    const session = await p.connection.newSession({ cwd: "/work", mcpServers: [] });
    expect(session.sessionId).toBe(p.state.sessionFile);
    expect(session.configOptions).toEqual([]);
    await expect(prompt(p, session.sessionId)).resolves.toEqual({ stopReason: "end_turn" });
    expect(p.usages[0]?.modelUsage?.["fixture/prep-model"]?.inputTokens).toBe(3);
  });

  it.each(operations.flatMap((operation) => (["rejected", "missing", "empty"] as const).map((failure) => ({ operation, failure }))))(
    "$operation get_state $failure invalidates identity and permits verified recovery",
    async ({ operation, failure }) => {
      const { p, target, previous } = await setup();
      const before = p.received.length;
      const oldScope = p.usages[0]?._meta?.lody?.usageScopeId;
      p.onCommand("get_state", (command) => {
        stale(p);
        if (failure === "rejected") p.emit({ type: "response", id: command.id, command: "get_state", success: false });
        else p.reply(command, failure === "missing" ? { sessionId: "unusable-native" } : { sessionFile: "", sessionId: "unusable-native" });
      });
      await expect(change(p, operation, target)).rejects.toThrow();
      await expect(prompt(p, previous.sessionId)).rejects.toThrow("identity");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(p.received.slice(before).map((command) => command.type)).toEqual([
        operation === "new" ? "new_session" : "switch_session", "get_state",
      ]);
      expect(p.updates).toEqual([]);
      expect(p.usages).toHaveLength(1);
      p.onCommand("get_state", (command) => p.reply(command, p.state));
      p.state.sessionFile = target;
      // Exercise each public recovery operation, not only newSession.
      await change(p, operation, target);
      await expect(prompt(p, previous.sessionId)).rejects.toThrow("identity");
      await expect(prompt(p, target)).resolves.toEqual({ stopReason: "end_turn" });
      expect(p.usages).toHaveLength(2);
      expect(p.usages[1]?.sessionId).toBe(target);
      expect(Object.keys(p.usages[1]?.modelUsage ?? {})).toEqual(["fixture/prep-model"]);
      expect(p.usages[1]?.modelUsage).toMatchObject({
        "fixture/prep-model": { inputTokens: 3, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      });
      expect(p.usages[1]?._meta?.lody?.usageScopeId).toBeDefined();
      expect(p.usages[1]?._meta?.lody?.usageScopeId).not.toBe(oldScope);
      expect(p.failures).toEqual([]);
    },
  );

  it.each(["load", "resume"] as const)("rejects %s selecting another file and allows subsequent exact recovery", async (operation) => {
    const { p, target, previous } = await setup();
    const before = p.received.length;
    await expect(change(p, operation, target)).rejects.toThrow("different session");
    await expect(prompt(p, previous.sessionId)).rejects.toThrow("identity");
    expect(p.received.slice(before).map((command) => command.type)).toEqual(["switch_session", "get_state"]);
    stale(p);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(p.updates).toEqual([]);
    expect(p.usages).toHaveLength(1);
    p.state.sessionFile = target;
    await change(p, operation, target);
    await expect(prompt(p, target)).resolves.toEqual({ stopReason: "end_turn" });
    expect(p.usages[1]?.sessionId).toBe(target);
    expect(p.usages[1]?.modelUsage?.["fixture/prep-model"]?.inputTokens).toBe(3);
    expect(p.usages[1]?._meta?.lody?.usageScopeId).toBeDefined();
    expect(p.usages[1]?._meta?.lody?.usageScopeId).not.toBe(p.usages[0]?._meta?.lody?.usageScopeId);
  });

  it.each(["load", "resume"] as const)("fails %s on EOF after switch ACK without admitting fallback work", async (operation) => {
    const { p, target, previous } = await setup();
    const before = p.received.length;
    p.onCommand("get_state", () => p.close());
    await expect(change(p, operation, target)).rejects.toThrow("stream closed");
    await expect(prompt(p, previous.sessionId)).rejects.toThrow("identity");
    await expect(change(p, "new", target)).rejects.toThrow("stream closed");
    expect(p.received.slice(before).map((command) => command.type)).toEqual(["switch_session", "get_state"]);
    expect(p.updates).toEqual([]);
    expect(p.usages).toHaveLength(1);
    expect(p.failures.map((error) => error.message)).toEqual(["OMP RPC stream closed"]);
  });

  it.each(operations.flatMap((first) => operations.map((second) => ({ first, second }))))(
    "blocks $second while $first is waiting for get_state, then releases admission",
    async ({ first, second }) => {
      const { p, target, previous } = await setup();
      const prepared = Promise.withResolvers<Frame>();
      let initialRead = true;
      p.onCommand("get_state", (command) => {
        if (initialRead) {
          initialRead = false;
          prepared.resolve(command);
        } else p.reply(command, p.state);
      });
      p.state.sessionFile = target;
      const before = p.received.length;
      const pending = change(p, first, target);
      const command = await prepared.promise;
      await expect(change(p, second, target)).rejects.toThrow("active");
      await expect(prompt(p, previous.sessionId)).rejects.toThrow("active");
      stale(p);
      p.reply(command, p.state);
      await pending;
      expect(p.received.slice(before).map((value) => value.type)).toEqual([
        first === "new" ? "new_session" : "switch_session", "get_state", "get_available_models", "get_state",
      ]);
      expect(p.updates).toEqual([]);
      expect(p.usages).toHaveLength(1);
      await expect(prompt(p, previous.sessionId)).rejects.toThrow("identity");
      await expect(prompt(p, target)).resolves.toEqual({ stopReason: "end_turn" });
      p.onCommand("get_state", (command) => p.reply(command, p.state));
      await change(p, second, target);
      await expect(prompt(p, target)).resolves.toEqual({ stopReason: "end_turn" });
      expect(p.usages.map((value) => value.modelUsage?.["fixture/prep-model"]?.inputTokens)).toEqual([3, 3, 3]);
      expect(new Set(p.usages.map((value) => value._meta?.lody?.usageScopeId)).size).toBe(3);
    },
  );
});
