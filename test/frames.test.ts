// Decoder cases adapted from #27 (98a4106), extended for legacy and current OMP connections.
import { describe, expect, it, vi } from "vitest";
import { RpcFrames } from "../src/frames.js";
import { OmpRpcTransport } from "../src/rpc-transport.js";

const line = (frame: unknown) => Buffer.from(JSON.stringify(frame) + "\n");
const ready = {
  type: "ready",
  protocolVersion: 1,
  supportedProtocolVersions: [1, 2],
  maxFrameBytes: 1 << 20,
  maxReassembledFrameBytes: 64 << 20,
};
const negotiation = {
  type: "response",
  command: "negotiate_protocol",
  id: "hello",
  success: true,
  data: { protocolVersion: 2 },
};

describe("OMP JSONL on the real probe boundary", () => {
  it("decodes a negotiated oversized response, even with UTF-8 split across chunks and reads", () => {
    const frames = new RpcFrames("hello");
    const start = Buffer.concat([line(ready), line(negotiation)]);
    expect([...frames.read(start.subarray(0, 6))]).toEqual([]);
    expect([...frames.read(start.subarray(6))]).toEqual([ready, negotiation]);
    const body = { type: "response", id: "large", data: "跨".repeat(350_000) };
    const bytes = Buffer.from(JSON.stringify(body));
    const size = 256 * 1024;
    const parts = Array.from({ length: 5 }, (_, index) =>
      line({
        type: "rpc_chunk",
        chunkId: "x",
        index,
        count: 5,
        byteLength: bytes.length,
        data: bytes.subarray(index * size, (index + 1) * size).toString("base64"),
      }),
    );
    const trailing = { type: "message_update", delta: "甲乙" };
    const input = Buffer.concat([...parts, line(trailing)]);
    const received = [];
    for (let i = 0; i < input.length; i += 8191) received.push(...frames.read(input.subarray(i, i + 8191)));
    frames.end();
    expect(received).toEqual([body, trailing]);
  });
});

const part = { type: "rpc_chunk", chunkId: "c", count: 4, byteLength: 1 << 20, index: 0, data: "e30=" };
const fullPart = { ...part, data: Buffer.alloc(256 * 1024, 97).toString("base64") };
const read = (frames: RpcFrames, item: unknown) => [...frames.read(line(item))];

it.each([
  [null],
  [{}],
  [false],
  [{ type: "rpc_frame_error" }],
  [{ ...ready, protocolVersion: 2 }],
])("fails on unsupported or malformed ready %j", (frame) => {
  expect(() => read(new RpcFrames("hello"), frame)).toThrow(/OMP/);
});

it("requires the matching successful negotiation before any chunks", () => {
  const frames = new RpcFrames("hello");
  read(frames, ready);
  read(frames, { type: "response", command: "get_state", id: "other", success: true });
  expect(() => read(frames, fullPart)).toThrow();
});

it.each([
  { ...part, index: 1 },
  { ...part, count: 257 },
  { ...part, data: "e30" },
  { ...part, byteLength: 1024 },
  { ...part, data: "e31=" },
  { ...part, chunkId: "" },
  { type: "rpc_frame_error" },
  ready,
  negotiation,
  { type: 123 },
])("rejects invalid negotiated frame %j", (bad) => {
  const frames = new RpcFrames("hello");
  read(frames, ready);
  read(frames, negotiation);
  expect(() => read(frames, bad)).toThrow();
});

it("never leaks received content on JSON errors, invalid UTF-8 or oversized lines", () => {
  for (const input of [Buffer.from("private-content\n"), Buffer.from([0xff, 10]), Buffer.alloc(1 << 20)]) {
    const frames = new RpcFrames("hello");
    expect(() => [...frames.read(input)]).toThrow(/^([A-Za-z ]*OMP[A-Za-z ]*)$/);
  }
});

it("detects a truncated last byte, missing parts, mismatched streams, and interrupted sequences", () => {
  for (const bad of [null, { ...fullPart, index: 1, chunkId: "d" }, { ...fullPart, index: 2 }, { type: "message_end" }]) {
    const frames = new RpcFrames("hello");
    read(frames, ready);
    read(frames, negotiation);
    read(frames, fullPart);
    expect(() => (bad ? read(frames, bad) : frames.end())).toThrow();
  }
  const frames = new RpcFrames("hello");
  read(frames, ready);
  read(frames, negotiation);
  [...frames.read(Buffer.from("{"))];
  expect(() => frames.end()).toThrow();
});

type Frame = Record<string, unknown>;

function transport() {
  let output!: ReadableStreamDefaultController<Uint8Array>;
  const events: Frame[] = [];
  const pending = new Map<string, (v: Frame) => void>();
  const commands: Frame[] = [];
  const failed = Promise.withResolvers<Error>();
  const rpc = new OmpRpcTransport({
    readable: new ReadableStream({ start(controller) { output = controller; } }),
    writable: new WritableStream({ write(bytes) {
      const value = JSON.parse(Buffer.from(bytes).toString()) as Frame;
      commands.push(value);
      pending.get(String(value.type))?.(value);
    } }),
  }, (event) => events.push(event), (error) => failed.resolve(error));
  function wait(type: string) {
    const sent = commands.find((c) => c.type === type);
    return sent ? Promise.resolve(sent) : new Promise<Frame>((resolve) => pending.set(type, resolve));
  }
  const emit = (...frames: unknown[]) => output.enqueue(Buffer.concat(frames.map(line)));
  function end() { output.close(); }
  return { rpc, events, commands, emit, wait, end, failure: failed.promise };
}

function chunks(id: string, value: Frame) {
  const bytes = Buffer.from(JSON.stringify(value));
  const size = 256 * 1024;
  const count = Math.ceil(bytes.length / size);
  return Array.from({ length: count }, (_, index) => ({
    type: "rpc_chunk", chunkId: id, index, count, byteLength: bytes.length,
    data: bytes.subarray(index * size, (index + 1) * size).toString("base64"),
  }));
}

describe("OMP RPC transport negotiation", () => {
  it.each([undefined, { type: "ready" }, { ...ready, supportedProtocolVersions: [1] },
    { ...ready, maxFrameBytes: 2 ** 31 }, { ...ready, maxReassembledFrameBytes: 1024 }])(
    "retains ordinary JSONL when output chunking is not established (%j)", async (declaration) => {
      const f = transport();
      if (declaration) f.emit(declaration);
      const result = f.rpc.request("get_state");
      const call = await f.wait("get_state");
      f.emit({ type: "response", id: call.id, command: call.type, success: true, data: { sessionFile: "file" } });
      await expect(result).resolves.toEqual({ sessionFile: "file" });
      expect(f.commands).toEqual([call]);
      expect(f.events).toEqual(declaration ? [declaration] : []);
      f.end();
    });

  it("locks a legacy connection before late ready can queue a stopped prompt", async () => {
    const f = transport();
    const opened = f.rpc.request("new_session");
    const original = await f.wait("new_session");
    f.emit({ type: "response", command: "new_session", id: original.id, success: true, data: {} }, ready);
    await opened;
    expect((await f.failure).message).toBe("OMP RPC connection failed");
    expect(() => f.rpc.request("prompt", { message: "never sent" })).toThrow();
    expect(f.commands).toEqual([original]);
    f.end();
  });

  it("never defers a prompt behind an abort during initial negotiation", async () => {
    const f = transport();
    f.emit(ready);
    const hello = await f.wait("negotiate_protocol");
    expect(() => f.rpc.request("prompt", { message: "never sent" })).toThrow("not ready");
    const stop = f.rpc.request("abort");
    const abort = await f.wait("abort");
    f.emit({ type: "response", id: abort.id, command: "abort", success: true }, { ...negotiation, id: hello.id });
    await stop;
    expect(f.commands).toEqual([hello, abort]);
    f.end();
  });

  it("applies the ACK at its exact position and delivers consecutive large events and a response in order", async () => {
    const f = transport();
    const request = f.rpc.request("get_entries");
    const call = await f.wait("get_entries");
    f.emit(ready);
    const hello = await f.wait("negotiate_protocol");
    expect(hello).toEqual({ id: expect.any(String), type: "negotiate_protocol", protocolVersion: 2 });
    expect(f.events).toEqual([ready]);
    const body = "response𠮷".repeat(92_000);
    const event = { type: "message_update", messageId: "m", assistantMessageEvent: { type: "text_delta", delta: body } };
    const result = { entries: [{ type: "message", message: { role: "assistant", content: body } }] };
    const end = { type: "message_end", messageId: "m" };
    f.emit({ ...negotiation, id: hello.id }, ...chunks("rpc-7", event),
      ...chunks("rpc-3", { type: "response", id: call.id, command: call.type, success: true, data: result }), end);
    await expect(request).resolves.toEqual(result);
    expect(f.events).toEqual([ready, event, end]);
    f.end();
  });

  it("does not re-emit a replayed chunk group or confuse different IDs with identical content", () => {
    const frames = new RpcFrames("hello");
    read(frames, ready);
    read(frames, negotiation);
    const large = { type: "message_end", messageId: "one", padding: "A".repeat(1 << 20) };
    const original = Buffer.concat(chunks("x", large).map(line));
    expect([...frames.read(original)]).toEqual([large]);
    expect([...frames.read(Buffer.concat(chunks("y", large).map(line)))]).toEqual([large]);
    expect(() => [...frames.read(original)]).toThrow("Invalid OMP chunk");
  });

  it("keeps native UI replies and abort flowing while gating future reads and forgetting expired snapshots", async () => {
    vi.useFakeTimers();
    try {
      const f = transport();
      f.emit(ready);
      const hello = await f.wait("negotiate_protocol");
      const expired = expect(f.rpc.optionalSnapshot("get_entries")).rejects.toThrow("timed out");
      const state = f.rpc.request("get_state");
      const ui = { type: "extension_ui_response", id: "cancel-startup", cancelled: true };
      await f.rpc.send(ui);
      const abort = f.rpc.request("abort");
      const cancelled = await f.wait("abort");
      expect(f.commands).toEqual([hello, ui, cancelled]);
      f.emit({ type: "response", command: "abort", id: cancelled.id, success: true });
      await abort;
      // OMP holds ordinary commands during extension startup, including protocol negotiation.
      await vi.advanceTimersByTimeAsync(15_000);
      await expired;
      f.emit({ ...negotiation, id: hello.id });
      const read = await f.wait("get_state");
      f.emit({ type: "response", command: "get_state", id: read.id, success: true, data: { isSettled: true } });
      expect(await state).toEqual({ isSettled: true });
      expect(f.commands).toEqual([hello, ui, cancelled, read]);
      f.end();
    } finally { vi.useRealTimers(); }
  });

  it.each(["wrong id", "wrong command", "wrong version", "refused", "contradiction", "no ACK", "chunk before ACK",
    "EOF", "partial", "stalled", "nested", "lost root", "forged ACK", "duplicate ACK", "early response"] as const)(
    "rejects pending and gated work without leaking body or repeating commands on %s", async (problem) => {
      vi.useFakeTimers();
      try {
        const f = transport();
        const task = expect(f.rpc.request("new_session")).rejects.toThrow(/^OMP RPC (connection failed|stream closed)$/);
        const original = await f.wait("new_session");
        f.emit(ready);
        const hello = await f.wait("negotiate_protocol");
        const queued = expect(f.rpc.requestWithId("future", "get_state")).rejects.toThrow(/^OMP RPC (connection failed|stream closed)$/);
        const ack = { ...negotiation, id: hello.id };
        const privateBody = "private".repeat(170_000);
        switch (problem) {
          case "wrong id": f.emit({ ...negotiation, id: "other" }); break;
          case "wrong command": f.emit({ ...ack, command: "get_state" }); break;
          case "wrong version": f.emit({ ...ack, data: { protocolVersion: 1 } }); break;
          case "refused": f.emit({ ...ack, success: false, error: "private" }); break;
          case "contradiction": f.emit({ ...ack, error: "private" }); break;
          case "no ACK": await vi.advanceTimersByTimeAsync(30_000); break;
          case "chunk before ACK": f.emit(fullPart); break;
          case "EOF": f.end(); break;
          case "partial": f.emit(ack, fullPart); f.end(); break;
          case "stalled":
            f.emit(ack, fullPart);
            await f.wait("get_state");
            await vi.advanceTimersByTimeAsync(29_999);
            f.emit({ ...fullPart, index: 1 });
            await vi.advanceTimersByTimeAsync(1);
            break;
          case "nested": f.emit(ack, ...chunks("id", { ...fullPart, data: privateBody })); break;
          case "lost root": f.emit(ack, { type: "rpc_frame_error", originalType: "message_update", error: "private" }); break;
          case "forged ACK": f.emit(ack, ...chunks("id", { ...ack, privateBody })); break;
          case "duplicate ACK": f.emit(ack, ack); break;
          case "early response": f.emit({ type: "response", id: "future", command: "get_state", success: true }); break;
        }
        await Promise.all([task, queued]);
        expect((await f.failure).message).not.toContain("private");
        expect(f.events).toEqual([ready]);
        expect(f.commands.slice(0, 2)).toEqual([original, hello]);
        expect(f.commands.filter((v) => v.type === "new_session")).toEqual([original]);
        if (problem !== "EOF" && problem !== "partial") f.end();
      } finally { vi.useRealTimers(); }
    });
});
