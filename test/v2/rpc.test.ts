import { PassThrough } from "node:stream";
import { once } from "node:events";
import { expect, it } from "vitest";
import { ProbeRpc } from "../../contract/v2/rpc.js";

function open() {
  const from = new PassThrough();
  const to = new PassThrough();
  const events: string[] = [];
  const receive = () => once(to, "data").then(([bytes]) => JSON.parse(bytes.toString()));
  const send = (frame: object) => from.write(JSON.stringify(frame) + "\n");
  const rpc = new ProbeRpc(from, to, (frame) => events.push(frame.type));
  return { rpc, receive, send, events, from, to };
}

async function negotiated() {
  const p = open();
  const hello = p.receive();
  p.send({
    type: "ready",
    protocolVersion: 1,
    supportedProtocolVersions: [1, 2],
    maxFrameBytes: 1 << 20,
    maxReassembledFrameBytes: 64 << 20,
  });
  const request = await hello;
  expect(request).toMatchObject({ type: "negotiate_protocol", protocolVersion: 2 });
  p.send({ type: "response", id: request.id, command: request.type, success: true, data: { protocolVersion: 2 } });
  await p.rpc.ready;
  return p;
}

it("keeps OMP ACK, terminal and unrelated commands distinct when two replies cross", async () => {
  const p = await negotiated();
  const first = p.receive();
  const ack = p.rpc.request("prompt", { message: "synthetic" }, "p");
  expect(await first).toEqual({ id: "p", type: "prompt", message: "synthetic" });
  const second = p.receive();
  const state = p.rpc.request("get_state");
  const id = (await second).id;
  p.send({ type: "response", id, command: "get_state", success: true, data: { isSettled: false } });
  p.send({ type: "response", id: "p", command: "prompt", success: true });
  p.send({ type: "prompt_result", id: "p", status: "completed", sessionSettled: true });
  await expect(ack).resolves.toBeUndefined();
  await expect(state).resolves.toEqual({ isSettled: false });
  expect(p.events).toEqual(["prompt_result"]);
  p.from.end();
});

it.each(["EOF", "bad-id", "bad-command", "invalid", "write"] as const)(
  "rejects the request and terminal waiter on %s without leaking remote strings",
  async (kind) => {
    const p = await negotiated();
    const next = p.receive();
    const result = p.rpc.request("prompt", { message: "private" });
    const terminal = p.rpc.untilClosed(new Promise(() => {}));
    const { id } = await next;
    const pending = Promise.allSettled([result, terminal]);
    if (kind === "EOF") p.from.end();
    if (kind === "write") p.to.destroy(new Error("private"));
    if (kind === "invalid") p.from.write("private\n");
    if (kind === "bad-command" || kind === "bad-id") {
      p.send({
        type: "response",
        command: kind === "bad-command" ? "private" : "prompt",
        id: kind === "bad-id" ? "private" : id,
        success: true,
      });
    }
    for (const item of await pending) {
      expect(item.status).toBe("rejected");
      if (item.status === "rejected") expect(item.reason.message).not.toContain("private");
    }
    await expect(p.rpc.request("get_state")).rejects.toThrow(/OMP/);
    p.from.end();
  },
);

it("rejects the initial handshake on loss before ready", async () => {
  const p = open();
  p.from.end();
  await expect(p.rpc.ready).rejects.toThrow(/OMP/);
});
