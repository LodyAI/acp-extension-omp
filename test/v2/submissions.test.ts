import { expect, it, vi } from "vitest";
import { opened, sessionId, text } from "./peer.js";

it("returns an actual receipt before idle, coalesces keys and allows same-text unkeyed turns", async () => {
  const { native, agent, updates, connection } = await opened();
  const prompt = text("/rename literal", "One");
  const replies = await Promise.all([
    agent.request("session/prompt", prompt),
    agent.request("session/prompt", prompt),
  ]);
  expect(replies).toEqual([{ messageId: "entry-0" }, { messageId: "entry-0" }]);
  expect(native.calls.filter((c) => c.type === "submit_prompt")).toHaveLength(1);
  expect(native.running).toBe(true);
  expect(await agent.request("session/prompt", prompt)).toEqual(replies[0]);
  const second = agent.request("session/prompt", text("/rename literal", null));
  const third = agent.request("session/prompt", text("/rename literal"));
  native.finish();
  expect(await second).toEqual({ messageId: "entry-2" });
  native.finish();
  expect(await third).toEqual({ messageId: "entry-4" });
  native.finish();
  await vi.waitFor(() =>
    expect(updates.filter((e) => e.sessionUpdate === "state_update" && e.state === "idle")).toHaveLength(3),
  );
  expect(updates.flatMap((e) => (e.sessionUpdate === "user_message" ? [e.messageId] : []))).toEqual([
    "entry-0",
    "entry-2",
    "entry-4",
  ]);
  connection.close();
});

it("cancels only earlier work, waits for abort ACK and cancelled idle before running a new prompt", async () => {
  const { native, agent, updates, connection } = await opened();
  await agent.request("session/prompt", text("active"));
  const blocked = Promise.withResolvers<void>();
  native.beforeAbort = blocked.promise;
  const earlier = Promise.allSettled([1, 2].map(() => agent.request("session/prompt", text("a", "retry"))));
  await agent.notify("session/cancel", { sessionId });
  const after = agent.request("session/prompt", text("a", "retry"));
  expect(await earlier).toMatchObject([1, 2].map(() => ({ status: "rejected", reason: { code: -32800 } })));
  await vi.waitFor(() => expect(native.aborted).toBe(true));
  expect(native.calls.filter((c) => c.type === "submit_prompt")).toHaveLength(1);
  expect(updates.some((e) => e.sessionUpdate === "state_update" && e.state === "idle")).toBe(false);
  blocked.resolve();
  await after;
  await vi.waitFor(() => expect(updates.filter((e) => e.sessionUpdate === "state_update")).toHaveLength(3));
  expect(updates.filter((e) => e.sessionUpdate === "state_update")).toMatchObject([
    { state: "running" },
    { state: "idle", stopReason: "cancelled" },
    { state: "running" },
  ]);
  native.finish();
  await agent.request("session/close", { sessionId });
  connection.close();
});

it("releases keys on refusal and cancels coalesced callers during admission with no echo", async () => {
  const { native, agent, updates, connection } = await opened();
  const p = text("same", "a");
  native.rejected = true;
  await expect(agent.request("session/prompt", p)).rejects.toBeDefined();
  native.rejected = false;
  const hold = Promise.withResolvers<void>();
  native.beforeInsert = hold.promise;
  const answers = Promise.allSettled([1, 2].map(() => agent.request("session/prompt", p)));
  await vi.waitFor(() => expect(native.calls.filter((c) => c.type === "submit_prompt")).toHaveLength(2));
  await agent.notify("session/cancel", { sessionId });
  await vi.waitFor(() => expect(native.aborted).toBe(true));
  hold.resolve();
  expect(await answers).toMatchObject([1, 2].map(() => ({ status: "rejected", reason: { code: -32800 } })));
  expect(updates).toEqual([]);
  expect(await agent.request("session/prompt", p)).toEqual({ messageId: "entry-0" });
  native.finish("error");
  await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ state: "idle", stopReason: "error" }));
  connection.close();
});

it("checks the native text limit on the joined literal before submitting any part of it", async () => {
  const { agent, native, connection } = await opened();
  try {
    const part = { type: "text" as const, text: "🙂".repeat(125_000) };
    await expect(agent.request("session/prompt", { sessionId, prompt: [part, part] })).rejects.toMatchObject({
      code: -32602,
    });
    expect(native.calls.some((c) => c.type === "submit_prompt")).toBe(false);
    await expect(agent.request("session/prompt", text("a".repeat(500_000)))).resolves.toMatchObject({
      messageId: "entry-0",
    });
  } finally {
    connection.close();
  }
});

it("rejects invalid keys and unsupported blocks atomically, sends resource links literally", async () => {
  const { native, agent, connection } = await opened();
  for (const params of [
    text("test", ""),
    text("test", "x".repeat(256)),
    {
      sessionId,
      prompt: [
        { type: "text" as const, text: "ok" },
        { type: "image" as const, data: "YQ==", mimeType: "image/png" },
      ],
    },
  ])
    await expect(agent.request("session/prompt", params)).rejects.toMatchObject({ code: -32602 });
  expect(native.calls.some((c) => c.type === "submit_prompt")).toBe(false);
  const link = { type: "resource_link" as const, name: "doc", uri: "file:///unreadable" };
  await agent.request("session/prompt", { sessionId, prompt: [link] });
  expect(native.calls.find((c) => c.type === "submit_prompt")).toMatchObject({ content: [link] });
  connection.close();
});

it("echoes the inserted projection after a native input hook, without publishing the original", async () => {
  const { native, agent, updates, connection } = await opened();
  native.rewrite = "sanitized";
  await agent.request("session/prompt", text("private-placeholder"));
  native.finish();
  await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ state: "idle" }));
  expect(JSON.stringify(updates)).not.toContain("private-placeholder");
  expect(updates).toContainEqual({
    sessionUpdate: "user_message",
    messageId: "entry-0",
    content: [{ type: "text", text: "sanitized" }],
  });
  connection.close();
});

it.each(["duplicate", "unkeyed-reuse"])("fails closed for a contradictory %s receipt", async (kind) => {
  const { native, agent, updates, connection } = await opened();
  await agent.request("session/prompt", text("same"));
  native.finish();
  await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ state: "idle" }));
  if (kind === "duplicate") native.fakeId = "entry-0";
  else native.reused = true;
  await expect(agent.request("session/prompt", text("same"))).rejects.toBeDefined();
  await connection.closed;
  expect(native.calls.filter((c) => c.type === "submit_prompt")).toHaveLength(2);
});

it("does not send abort after the terminal while updates are draining", async () => {
  const { native, agent, updates, connection } = await opened();
  await agent.request("session/prompt", text("complete"));
  await vi.waitFor(() => expect(updates.some((e) => e.sessionUpdate === "user_message")).toBe(true));
  const gate = Promise.withResolvers<void>();
  native.beforeRead = gate.promise;
  native.finish();
  await agent.notify("session/cancel", { sessionId });
  gate.resolve();
  await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ state: "idle" }));
  expect(native.calls.some((c) => c.type === "abort")).toBe(false);
  connection.close();
});

it("returns a retained key while another run is active without queuing a second insertion", async () => {
  const { native, agent, connection } = await opened();
  native.keys.set("retained", "original");
  await agent.request("session/prompt", text("new"));
  const retry = agent.request("session/prompt", text("same", "retained"));
  await vi.waitFor(() => expect(native.calls.some((c) => c.type === "lookup_submission")).toBe(true));
  expect(await retry).toEqual({ messageId: "original" });
  expect(native.calls.filter((c) => c.type === "submit_prompt")).toHaveLength(1);
  native.finish();
  connection.close();
});

it.each(["delayed", "ended", "coalesced"])(
  "does not abort a native run after handing off a single cancelled request: %s",
  async (scenario) => {
    const { native, agent, updates, connection } = await opened();
    const hold = Promise.withResolvers<void>();
    try {
      native.beforeReceipt = hold.promise;
      const controller = new AbortController();
      const params = text("direct", scenario === "coalesced" ? "one" : undefined);
      const first = agent.request("session/prompt", params, { cancellationSignal: controller.signal });
      const second = scenario === "coalesced" ? agent.request("session/prompt", params) : first;
      await vi.waitFor(() => expect(native.running).toBe(true));
      if (scenario === "ended") native.finish();
      controller.abort();
      await new Promise<void>((resolve) => setImmediate(resolve));
      hold.resolve();
      const ids = await Promise.all([first, second]);
      expect(ids).toEqual([{ messageId: "entry-0" }, { messageId: "entry-0" }]);
      expect(native.aborted).toBe(false);
      expect(native.calls.filter((c) => c.type === "submit_prompt")).toHaveLength(1);
      if (scenario !== "ended") native.finish();
      await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ stopReason: "end_turn" }));
    } finally {
      hold.resolve();
      connection.close();
    }
  },
);
it("still withdraws a queued individual request without aborting the current run", async () => {
  const { native, agent, connection } = await opened();
  try {
    await agent.request("session/prompt", text("running"));
    const ctl = new AbortController();
    const pending = agent.request("session/prompt", text("held"), { cancellationSignal: ctl.signal });
    const rejected = expect(pending).rejects.toMatchObject({ code: -32800 });
    await new Promise<void>((resolve) => setImmediate(resolve));
    ctl.abort();
    await rejected;
    expect(native.aborted).toBe(false);
    expect(native.running).toBe(true);
    native.finish();
  } finally {
    connection.close();
  }
});

it.each([false, true])(
  "keeps a same-key successor behind its original receipt across cancellation (early end=%s)",
  async (early) => {
    const { native, agent, updates, connection } = await opened();
    const gate = Promise.withResolvers<void>();
    const stop = Promise.withResolvers<void>();
    native.beforeReceipt = gate.promise;
    if (!early) native.beforeStop = stop.promise;
    const input = text("same", "retry");
    const first = agent.request("session/prompt", input);
    await vi.waitFor(() => expect(native.keys.has("retry")).toBe(true));
    await agent.notify("session/cancel", { sessionId });
    const next = agent.request("session/prompt", input);
    const receipts = Promise.allSettled([first, next]);
    await vi.waitFor(() => expect(native.aborted).toBe(true));
    await new Promise((resolve) => setImmediate(resolve));
    gate.resolve();
    stop.resolve();
    expect(await receipts).toMatchObject(
      [1, 2].map(() => ({ status: "fulfilled", value: { messageId: "entry-0" } })),
    );
    await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ state: "idle", stopReason: "cancelled" }));
    expect(updates.filter((e) => e.sessionUpdate === "user_message")).toHaveLength(1);
    expect(native.calls.filter((c) => c.type === "submit_prompt")).toHaveLength(1);
    await agent.request("session/prompt", text("again"));
    native.finish();
    connection.close();
  },
);

it("a same-key request after the stop cut survives a prior cancelled native admission", async () => {
  const { native, agent, connection } = await opened();
  const hold = Promise.withResolvers<void>();
  native.beforeInsert = hold.promise;
  const p = text("same", "key");
  const before = expect(agent.request("session/prompt", p)).rejects.toMatchObject({ code: -32800 });
  await vi.waitFor(() => expect(native.calls.some((c) => c.type === "submit_prompt")).toBe(true));
  await agent.notify("session/cancel", { sessionId });
  await vi.waitFor(() => expect(native.aborted).toBe(true));
  const after = agent.request("session/prompt", p);
  await new Promise((resolve) => setImmediate(resolve));
  hold.resolve();
  await before;
  expect(await after).toEqual({ messageId: "entry-0" });
  native.finish();
  connection.close();
});
