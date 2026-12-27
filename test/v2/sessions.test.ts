import { expect, it, vi } from "vitest";
import { cwd, initialize, opened, pair, sessionId, text } from "./peer.js";
import { terminalIdFor } from "../../candidate/v2/src/background.js";

it("validates workspace, cursor and authorization before switching or reading", async () => {
  const { native, connection, agent, updates } = pair();
  await agent.request("initialize", initialize);
  const other = cwd + "-private";
  expect(await agent.request("session/list", { cwd: other })).toEqual({ sessions: [] });
  await expect(agent.request("session/list", { cursor: "bogus" })).rejects.toMatchObject({ code: -32602 });
  await expect(agent.request("session/new", { cwd: "relative" })).rejects.toMatchObject({ code: -32602 });
  await expect(agent.request("session/resume", { sessionId, cwd: "relative" })).rejects.toMatchObject({
    code: -32602,
  });
  for (const mcpServers of [
    [{ type: "stdio" as const, name: "internal", command: "/bin/echo", args: ["synthetic"] }],
    [
      {
        type: "http" as const,
        name: "lody",
        url: "http://127.0.0.1",
        headers: [{ name: "Authorization", value: "fake" }],
      },
    ],
  ]) {
    await expect(agent.request("session/new", { cwd, mcpServers })).rejects.toMatchObject({ code: -32602 });
    await expect(agent.request("session/resume", { cwd, sessionId, mcpServers })).rejects.toMatchObject({
      code: -32602,
    });
  }
  expect(native.calls).toEqual([]);
  native.roots = [];
  await expect(
    agent.request("session/resume", { cwd, sessionId: other, replayFrom: { type: "start" } }),
  ).rejects.toMatchObject({ code: -32002, data: { sessionId: other } });
  expect(native.calls.map((c) => c.type)).toEqual(["list_sessions"]);
  expect(updates).toEqual([]);
  connection.close();
});

it("replays empty history once, omitted and null replay stay silent, always synchronizes current state", async () => {
  const { agent, updates, connection } = pair();
  await agent.request("initialize", initialize);
  for (const replayFrom of [null, undefined, { type: "start" as const }]) {
    await agent.request("session/resume", { cwd, sessionId, replayFrom });
    expect(updates.splice(0)).toEqual([
      ...(replayFrom ? [{ sessionUpdate: "replay_complete" }] : []),
      { sessionUpdate: "state_update", state: "idle" },
    ]);
  }
  connection.close();
});

it("does not activate first resume before its response and never marks a corrupt replay complete", async () => {
  const { native, connection, updates, agent } = pair();
  await agent.request("initialize", initialize);
  native.entries = [{ id: "y", type: "message", parentId: "missing", message: { role: "user", content: "bad" } }];
  const gate = Promise.withResolvers<void>();
  native.beforeRead = gate.promise;
  const attempt = agent.request("session/resume", { sessionId, cwd, replayFrom: { type: "start" } });
  await vi.waitFor(() => expect(native.snapshots).toBe(1));
  await expect(agent.request("session/prompt", text("too early"))).rejects.toMatchObject({
    code: -32002,
    data: { sessionId },
  });
  // The SDK treats the wire -32002 as successful idempotent close.
  await expect(agent.request("session/close", { sessionId })).resolves.toEqual({});
  expect(native.closed).toBe(false);
  gate.resolve();
  await expect(attempt).rejects.toBeDefined();
  expect(updates).toEqual([]);
  connection.close();
});

it("buffers live events across active replay and resumes by native id without repeating the answer", async () => {
  const { native, connection, updates, agent } = await opened();
  await agent.request("session/prompt", text("active"));
  await vi.waitFor(() => expect(updates.some((e) => e.sessionUpdate === "user_message")).toBe(true));
  updates.splice(0);
  const gate = Promise.withResolvers<void>();
  native.beforeRead = gate.promise;
  const resume = agent.request("session/resume", { sessionId, cwd, replayFrom: { type: "start" } });
  await vi.waitFor(() => expect(native.snapshots).toBe(3));
  native.finish();
  expect(updates).toEqual([]);
  gate.resolve();
  await resume;
  await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ state: "idle" }));
  expect(updates).toMatchObject([
    { sessionUpdate: "user_message", messageId: "entry-0" },
    { sessionUpdate: "replay_complete" },
    { state: "running" },
    { sessionUpdate: "agent_message", messageId: "entry-1" },
    { state: "idle", stopReason: "end_turn" },
  ]);
  expect(native.calls.filter((c) => c.type === "switch_session")).toEqual([]);
  connection.close();
});

it("closes only after pending submissions are withdrawn and the final cancelled state is delivered", async () => {
  const { native, agent, updates, connection } = await opened();
  await agent.request("session/prompt", text("active"));
  const attempt = agent.request("session/prompt", text("pending"));
  const rejected = expect(attempt).rejects.toMatchObject({ code: -32800 });
  await agent.request("session/close", { sessionId });
  await rejected;
  expect(native.closed).toBe(true);
  expect(updates.at(-1)).toMatchObject({ state: "idle", stopReason: "cancelled" });
  const count = updates.length;
  native.emit({ type: "agent_start" });
  await expect(agent.request("session/prompt", text("old"))).rejects.toMatchObject({ code: -32002 });
  expect(updates).toHaveLength(count);
  await agent.request("session/resume", { cwd, sessionId });
  expect(native.closed).toBe(false);
  connection.close();
});

it("freezes traffic before the asynchronous catalog check at the start of a repeated replay", async () => {
  const { native, agent, updates, connection } = await opened();
  await agent.request("session/prompt", text("active"));
  await vi.waitFor(() => expect(updates.some((e) => e.sessionUpdate === "user_message")).toBe(true));
  const gate = Promise.withResolvers<void>();
  native.beforeList = gate.promise;
  updates.splice(0);
  const resume = agent.request("session/resume", { sessionId, cwd, replayFrom: { type: "start" } });
  await vi.waitFor(() => expect(native.calls.at(-1)?.type).toBe("list_sessions"));
  native.finish();
  await new Promise((resolve) => setImmediate(resolve));
  const early = updates.splice(0);
  gate.resolve();
  await resume;
  await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ state: "idle" }));
  expect(early).toEqual([]);
  expect(updates.filter((e) => e.sessionUpdate === "agent_message")).toHaveLength(1);
  expect(updates.filter((e) => e.sessionUpdate === "state_update")).toMatchObject([
    { state: "idle", stopReason: "end_turn" },
  ]);
  connection.close();
});

it.each([false, true])(
  "orders a delayed result before a complete later wake (receipt delayed=%s)",
  async (delayed) => {
    const { native, updates, connection, agent } = await opened();
    const gate = Promise.withResolvers<void>();
    if (delayed) native.beforeReceipt = gate.promise;
    const receipt = agent.request("session/prompt", text("turn"));
    if (!delayed) await receipt;
    await vi.waitFor(() => expect(native.active).toBeTruthy());
    const id = native.active;
    native.active = undefined;
    native.append("assistant", "answer");
    native.emit({ type: "agent_end", yielded: true, isTerminal: false, messages: [] });
    const result = () => native.emit({ type: "prompt_result", id, status: "completed", sessionSettled: false });
    if (delayed) result();
    native.emit({ type: "agent_start" });
    native.emit({ type: "answer_delta", messageId: "wake", delta: "later" });
    native.append("assistant", "later");
    native.entries.at(-1)!.streamMessageId = "wake";
    if (!delayed) result();
    native.emit({ type: "agent_end", yielded: true, messages: [{ role: "assistant", stopReason: "error" }] });
    native.emit({ type: "session_settled" });
    await new Promise((resolve) => setImmediate(resolve));
    gate.resolve();
    expect(await receipt).toMatchObject({ messageId: "entry-0" });
    await vi.waitFor(() =>
      expect(updates.filter((e) => e.sessionUpdate === "state_update" && e.state === "idle")).toHaveLength(2),
    );
    expect(updates).toMatchObject([
      { state: "running" },
      { sessionUpdate: "user_message", messageId: "entry-0" },
      { sessionUpdate: "agent_message", messageId: "entry-1" },
      { state: "idle", stopReason: "end_turn" },
      { state: "running" },
      { sessionUpdate: "agent_message_chunk", messageId: "wake" },
      { state: "idle", stopReason: "error" },
    ]);
    connection.close();
  },
);

it("ends an observed promoted tool even when the first job snapshot is already complete", async () => {
  const { native, updates, agent, connection } = await opened();
  await agent.request("session/prompt", text("tool"));
  const tool = { toolName: "eval", toolCallId: "tool" };
  native.emit({ type: "tool_execution_start", ...tool });
  native.emit({
    type: "tool_execution_end",
    ...tool,
    result: { details: { async: { state: "running", jobId: "job" } } },
  });
  native.jobs = [{ jobId: "job", name: "eval", toolCallId: "tool", status: "completed" }];
  native.finish();
  await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ state: "idle", background: [] }));
  expect(updates.filter((e) => e.sessionUpdate === "tool_call_update")).toMatchObject([
    { status: "in_progress" },
    { status: "completed" },
  ]);
  connection.close();
});

it("reports the first verified empty inventory after an unknown one", async () => {
  const { native, updates, agent, connection } = await opened();
  await agent.request("session/prompt", text("job"));
  native.finish("completed", false);
  await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ state: "idle" }));
  expect(updates.at(-1)).not.toHaveProperty("background");
  native.jobs = [];
  native.emit({ type: "session_settled" });
  await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ state: "idle", background: [] }));
  connection.close();
});

it("does not let a prior async idle or a retry pause end a later wake", async () => {
  const { native, agent, updates, connection } = await opened();
  await agent.request("session/prompt", text("turn"));
  native.finish("completed", false);
  native.running = true;
  native.emit({ type: "agent_start" });
  await vi.waitFor(() =>
    expect(updates.filter((e) => e.sessionUpdate === "state_update" && e.state === "running")).toHaveLength(2),
  );
  native.emit({
    type: "agent_end",
    isTerminal: false,
    yielded: false,
    messages: [{ role: "assistant", stopReason: "error" }],
  });
  const next = agent.request("session/prompt", text("next"));
  await new Promise((resolve) => setImmediate(resolve));
  expect(updates.at(-1)).toMatchObject({ state: "running" });
  expect(native.calls.filter((c) => c.type === "submit_prompt")).toHaveLength(1);
  native.running = false;
  native.emit({
    type: "agent_end",
    isTerminal: true,
    yielded: true,
    messages: [{ role: "assistant", stopReason: "stop" }],
  });
  native.emit({ type: "session_settled" });
  await next;
  native.finish();
  connection.close();
});

it("publishes a promoted tool before idle, refreshes it on resume and keeps cancel from killing the job", async () => {
  const { agent, native, updates, connection } = await opened();
  const job = { jobId: "bg", name: "bash", toolCallId: "call", status: "running", process: true };
  native.jobs = [];
  await agent.request("session/prompt", text("run"));
  native.emit({ type: "tool_execution_start", toolCallId: "call", toolName: "bash" });
  native.emit({
    type: "tool_execution_end",
    toolCallId: "call",
    toolName: "bash",
    result: {
      details: {
        async: { state: "running", jobId: "bg" },
      },
    },
  });
  native.jobs = [job];
  native.finish("completed", false);
  const terminalId = terminalIdFor("call", "bg");
  const expected = { state: "idle", background: [{ type: "terminal", terminalId }] };
  await vi.waitFor(() => expect(updates.at(-1)).toMatchObject(expected));
  await agent.notify("session/cancel", { sessionId });
  await agent.request("session/resume", { cwd, sessionId });
  expect(native.calls.some((c) => c.type === "abort")).toBe(false);
  expect(updates.slice(-3)).toMatchObject([
    { sessionUpdate: "terminal_update", terminalId },
    { toolCallId: "call", status: "in_progress" },
    expected,
  ]);
  native.jobs = [{ ...job, status: "completed", exitStatus: { exitCode: 0 } }];
  native.emit({ type: "agent_start" });
  native.emit({ type: "agent_end", yielded: true, messages: [{ role: "assistant", stopReason: "stop" }] });
  native.emit({ type: "session_settled" });
  await vi.waitFor(() =>
    expect(updates.slice(-4)).toMatchObject([
      { sessionUpdate: "terminal_update", terminalId, exitStatus: { exitCode: 0 } },
      { toolCallId: "call", status: "completed" },
      { state: "running", background: [] },
      { state: "idle", background: [] },
    ]),
  );
  connection.close();
});

it("never publishes successful cancellation if the abort ACK is lost", async () => {
  const { native, agent, updates, connection } = await opened();
  await agent.request("session/prompt", text("turn"));
  const gate = Promise.withResolvers<void>();
  native.beforeAbort = gate.promise;
  await agent.notify("session/cancel", { sessionId });
  await vi.waitFor(() => expect(native.aborted).toBe(true));
  gate.reject(new Error("unconfirmed stop"));
  await connection.closed;
  expect(updates.some((e) => e.sessionUpdate === "state_update" && e.state === "idle")).toBe(false);
});

it("discards delayed frames from old activations of the same file and unbound frames", async () => {
  const { native, agent, candidate, updates, connection } = await opened();
  const stale = native.bindingId;
  await agent.request("session/close", { sessionId });
  await agent.request("session/resume", { sessionId, cwd });
  expect(native.bindingId).not.toEqual(stale);
  updates.splice(0);
  for (const frame of [
    { type: "agent_start" },
    {
      type: "message_end",
      messageId: "old",
      message: { role: "assistant", model: "old", provider: "p" },
    },
  ]) {
    candidate.event({ ...frame, sessionFile: "/foreign" });
    candidate.event({ type: "session_event", ...native.root, bindingId: stale, event: frame });
  }
  await new Promise((resolve) => setImmediate(resolve));
  expect(updates).toEqual([]);
  expect(candidate.current?.usage.incomplete).toBe(false);
  await agent.request("session/close", { sessionId });
  connection.close();
});

it("on unobservable background completion sends unknown and fails close without hanging", async () => {
  const { native, agent, updates, connection } = await opened();
  native.emit({ type: "agent_start" });
  native.emit({ type: "agent_end", yielded: true, messages: [] });
  await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ state: "unknown" }));
  await expect(agent.request("session/close", { sessionId })).rejects.toBeDefined();
  await connection.closed;
  expect(updates.some((e) => e.sessionUpdate === "state_update" && e.state === "idle")).toBe(false);
});

it("closes the ACP connection and wakes queued traffic on native EOF after insertion", async () => {
  const { native, agent, updates, connection } = await opened();
  const receipt = await agent.request("session/prompt", text("accepted"));
  const next = agent.request("session/prompt", text("pending"));
  const refused = expect(next).rejects.toBeDefined();
  await new Promise((resolve) => setImmediate(resolve));
  native.disconnected.abort();
  await refused;
  await connection.closed;
  expect(receipt).toEqual({ messageId: "entry-0" });
  expect(native.calls.filter((c) => c.type === "submit_prompt")).toHaveLength(1);
  expect(updates.some((e) => e.sessionUpdate === "state_update" && e.state === "idle")).toBe(false);
});

it("uses the same native stream identity for partial replay, live deltas and the retained reply", async () => {
  const { agent, native, updates, connection } = await opened();
  await agent.request("session/prompt", text("stream"));
  const messageId = "reply";
  native.emit({ type: "answer_delta", messageId, delta: "do" });
  await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ sessionUpdate: "agent_message_chunk", messageId }));
  updates.splice(0);
  await agent.request("session/resume", { sessionId, cwd, replayFrom: { type: "start" } });
  expect(updates.slice(-4)).toMatchObject([
    { sessionUpdate: "agent_message", messageId, content: [] },
    { sessionUpdate: "agent_message_chunk", messageId, content: { text: "do" } },
    { sessionUpdate: "replay_complete" },
    { state: "running" },
  ]);
  native.emit({ type: "answer_delta", messageId, delta: "ne" });
  native.finish();
  native.entries.at(-1)!.streamMessageId = messageId;
  await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ state: "idle" }));
  const live = updates.slice(updates.findIndex((u) => u.sessionUpdate === "replay_complete") + 1);
  expect(live.filter((u) => u.sessionUpdate === "agent_message_chunk")).toMatchObject([
    { messageId, content: { text: "ne" } },
  ]);
  expect(live.some((u) => u.sessionUpdate === "agent_message")).toBe(false);
  updates.splice(0);
  await agent.request("session/resume", { sessionId, cwd, replayFrom: { type: "start" } });
  expect(updates.filter((e) => e.sessionUpdate === "agent_message")).toMatchObject([
    { messageId, content: [{ text: "done" }] },
  ]);
  connection.close();
});

it("finishes a fast background wake while the prior terminal still waits on its snapshot", async () => {
  const { native, agent, updates, connection } = await opened();
  await agent.request("session/prompt", text("turn"));
  await vi.waitFor(() => expect(updates.some((e) => e.sessionUpdate === "user_message")).toBe(true));
  const hold = Promise.withResolvers<void>();
  native.beforeRead = hold.promise;
  native.finish("completed", false);
  await vi.waitFor(() => expect(native.snapshots).toBe(3));
  native.emit({ type: "agent_start" });
  native.emit({ type: "agent_end", yielded: true, messages: [{ role: "assistant", stopReason: "stop" }] });
  native.emit({ type: "session_settled" });
  hold.resolve();
  await vi.waitFor(() =>
    expect(updates.filter((e) => e.sessionUpdate === "state_update")).toMatchObject([
      { state: "running" },
      { state: "idle" },
      { state: "running" },
      { state: "idle" },
    ]),
  );
  await agent.request("session/prompt", text("next"));
  native.finish();
  connection.close();
});

it("rejects new receipts that reuse a user id from before this activation", async () => {
  const { native, agent, connection } = pair();
  native.fakeId = native.append("user", "old");
  await agent.request("initialize", initialize);
  await agent.request("session/resume", { sessionId, cwd });
  await expect(agent.request("session/prompt", text("fresh"))).rejects.toBeDefined();
  await connection.closed;
});

it.each(["cancel", "close"])(
  "joins the native lookup across %s before deciding whether to cancel",
  async (action) => {
    const { native, agent, connection } = await opened();
    native.keys.set("retained", "prior");
    const gate = Promise.withResolvers<void>();
    native.beforeLookup = gate.promise;
    const replies = Promise.allSettled(
      ["retained", "fresh"].map((key) => agent.request("session/prompt", text("same", key))),
    );
    await vi.waitFor(() => expect(native.calls.filter((c) => c.type === "lookup_submission")).toHaveLength(2));
    const cancellation =
      action === "cancel"
        ? agent.notify("session/cancel", { sessionId })
        : agent.request("session/close", { sessionId });
    await new Promise((resolve) => setImmediate(resolve));
    expect(native.closed).toBe(false);
    gate.resolve();
    await cancellation;
    expect(await replies).toMatchObject([
      { status: "fulfilled", value: { messageId: "prior" } },
      { status: "rejected", reason: { code: -32800 } },
    ]);
    expect(native.calls.some((c) => c.type === "submit_prompt")).toBe(false);
    connection.close();
  },
);

it("does not drain the next wake's text in the previous turn's snapshot", async () => {
  const { native, updates, connection, agent } = await opened();
  await agent.request("session/prompt", text("run"));
  await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ sessionUpdate: "user_message" }));
  updates.splice(0);
  native.finish("completed", false);
  native.emit({ type: "agent_start" });
  native.emit({ type: "answer_delta", messageId: "wake-id", delta: "later wake" });
  native.append("assistant", "later wake");
  native.entries.at(-1)!.streamMessageId = "wake-id";
  native.emit({ type: "agent_end", yielded: true, messages: [{ role: "assistant", stopReason: "stop" }] });
  native.emit({ type: "session_settled" });
  await vi.waitFor(() =>
    expect(updates.filter((e) => e.sessionUpdate === "state_update" && e.state === "idle")).toHaveLength(2),
  );
  expect(updates).toMatchObject([
    { sessionUpdate: "agent_message", messageId: "entry-1" },
    { state: "idle" },
    { state: "running" },
    { sessionUpdate: "agent_message_chunk", messageId: "wake-id", content: { text: "later wake" } },
    { state: "idle" },
  ]);
  connection.close();
});
