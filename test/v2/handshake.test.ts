import * as acp from "acp-sdk-preview/experimental/v2";
import { expect, it } from "vitest";
import { createCandidate } from "../../contract/v2/candidate.js";
import { cwd, info, initialize, Native, pair, sessionId } from "./peer.js";

it("checks the raw version before parameters, gates notifications, and locks initialization on first request", async () => {
  const native = new Native();
  const input = new TransformStream<acp.AnyMessage>();
  const output = new TransformStream<acp.AnyMessage>();
  const connection = createCandidate(native, cwd).connect({
    readable: input.readable,
    writable: output.writable,
  });
  const writer = input.writable.getWriter();
  const reader = output.readable.getReader();
  let id = 0;
  async function send(method: string, params: object) {
    await writer.write({ jsonrpc: "2.0", method, params, id: ++id });
    const { value } = await reader.read();
    expect(value).toMatchObject({ jsonrpc: "2.0", id });
    return value;
  }
  await writer.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
  expect(await send("session/new", { cwd })).toMatchObject({ error: { code: -32600 } });
  for (const protocolVersion of [undefined, null, "2", -1, 2.5, 65536]) {
    expect(await send("initialize", { protocolVersion })).toMatchObject({ error: { code: -32602 } });
  }
  for (const protocolVersion of [0, 1]) {
    expect(await send("initialize", { protocolVersion })).toMatchObject({
      error: { code: -32022, data: { requested: protocolVersion, supported: [2] } },
    });
  }
  expect(await send("session/list", {})).toMatchObject({ error: { code: -32600 } });
  expect(native.calls).toEqual([]);
  expect(await send("initialize", { protocolVersion: 65535, info: false, capabilities: "future" })).toMatchObject({
    result: { protocolVersion: 2, capabilities: { session: {} } },
  });
  expect(await send("initialize", initialize)).toMatchObject({ result: { protocolVersion: 2 } });
  expect(await send("initialize", { info, protocolVersion: 1 })).toMatchObject({ error: { code: -32022 } });
  expect(await send("session/list", {})).toMatchObject({ result: { sessions: [{ sessionId, cwd }] } });
  expect(await send("initialize", initialize)).toMatchObject({ error: { code: -32600 } });
  connection.close();
});

it.each(["supportsReceipts", "supportsCatalog", "supportsBinding"] as const)(
  "refuses to promise sessions without native %s",
  async (key) => {
    const native = new Native();
    native[key] = false;
    const p = pair(native);
    await expect(p.agent.request("initialize", initialize)).rejects.toMatchObject({ code: -32603 });
    expect(native.calls).toEqual([]);
    p.connection.close();
  },
);

it("rejects a prompt injected at replay_complete before the first resume response is written", async () => {
  const native = new Native();
  const outgoing: acp.AnyMessage[] = [];
  let receive!: ReadableStreamDefaultController<acp.AnyMessage>;
  const readable = new ReadableStream<acp.AnyMessage>({
    start(controller) {
      receive = controller;
    },
  });
  const send = (id: number, method: string, params: object) =>
    receive.enqueue({ jsonrpc: "2.0", id, method, params });
  const initialized = Promise.withResolvers<void>();
  const early = Promise.withResolvers<acp.AnyMessage>();
  const resumed = Promise.withResolvers<void>();
  const writable = new WritableStream<acp.AnyMessage>({
    write(frame) {
      outgoing.push(frame);
      if ("id" in frame && frame.id === 1) initialized.resolve();
      if ("id" in frame && frame.id === 2) resumed.resolve();
      if ("id" in frame && frame.id === 3) early.resolve(frame);
      if (
        "method" in frame &&
        frame.method === "session/update" &&
        JSON.stringify(frame.params).includes('"replay_complete"')
      ) {
        send(3, "session/prompt", { sessionId, prompt: [{ type: "text", text: "early" }] });
      }
    },
  });
  const peer = createCandidate(native, cwd).connect({ readable, writable });
  send(1, "initialize", initialize);
  await initialized.promise;
  send(2, "session/resume", { sessionId, cwd, replayFrom: { type: "start" } });
  expect(await early.promise).toMatchObject({ error: { code: -32002, data: { sessionId } } });
  await resumed.promise;
  expect(native.calls.some((call) => call.type === "submit_prompt")).toBe(false);
  expect(outgoing.findIndex((frame) => "id" in frame && frame.id === 2)).toBeGreaterThan(1);
  peer.close();
});

it.each([false, true])("keeps an activation private while writing the response (failure=%s)", async (failWrite) => {
  const native = new Native();
  const inbound = new TransformStream<acp.AnyMessage>();
  const input = inbound.writable.getWriter();
  const blocked = Promise.withResolvers<void>();
  const attempted = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const early = Promise.withResolvers<acp.AnyMessage>();
  const closing = Promise.withResolvers<acp.AnyMessage>();
  const peer = createCandidate(native, cwd).connect({
    readable: inbound.readable,
    writable: new WritableStream<acp.AnyMessage>({
      async write(frame) {
        if (!("id" in frame)) return;
        if (frame.id === 1) ready.resolve();
        if (frame.id === 2) {
          attempted.resolve();
          await blocked.promise;
          if (failWrite) throw new Error("sink closed");
        }
        if (frame.id === 3) early.resolve(frame);
        if (frame.id === 4) closing.resolve(frame);
      },
    }),
  });
  const send = (id: number, method: string, params: object) => input.write({ jsonrpc: "2.0", id, method, params });
  await send(1, "initialize", initialize);
  await ready.promise;
  await send(2, "session/resume", { sessionId, cwd, replayFrom: { type: "start" } });
  await attempted.promise;
  await send(3, "session/prompt", { sessionId, prompt: [{ type: "text", text: "premature" }] });
  await send(4, "session/close", { sessionId });
  await new Promise((resolve) => setImmediate(resolve));
  blocked.resolve();
  if (failWrite) await peer.closed.catch(() => {});
  else
    for (const response of [early, closing])
      expect(await response.promise).toMatchObject({ error: { code: -32002, data: { sessionId } } });
  expect(native.closed).toBe(false);
  expect(native.calls.some((call) => call.type === "submit_prompt")).toBe(false);
  peer.close();
});
