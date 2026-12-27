import { describe, expect, it } from "vitest";
import { RpcFrames } from "../../contract/v2/frames.js";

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
const read = (frames: RpcFrames, item: unknown) => [...frames.read(line(item))];

it.each([
  [null],
  [{}],
  [false],
  [{ type: "rpc_frame_error" }],
  [{ ...ready, maxFrameBytes: 2 ** 31 }],
  [{ ...ready, supportedProtocolVersions: [1] }],
  [{ ...ready, protocolVersion: 2 }],
])("fails on unsupported or malformed ready %j", (frame) => {
  expect(() => read(new RpcFrames("hello"), frame)).toThrow(/OMP/);
});

it("requires the matching successful negotiation before any chunks", () => {
  const frames = new RpcFrames("hello");
  read(frames, ready);
  read(frames, { ...negotiation, id: "other" });
  expect(() => read(frames, part)).toThrow();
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
  for (const bad of [null, { ...part, index: 1, chunkId: "d" }, { ...part, index: 2 }, { type: "message_end" }]) {
    const frames = new RpcFrames("hello");
    read(frames, ready);
    read(frames, negotiation);
    read(frames, part);
    expect(() => (bad ? read(frames, bad) : frames.end())).toThrow();
  }
  const frames = new RpcFrames("hello");
  read(frames, ready);
  read(frames, negotiation);
  [...frames.read(Buffer.from("{"))];
  expect(() => frames.end()).toThrow();
});
