import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import * as acp from "acp-sdk-preview/experimental/v2";
import { expect, it } from "vitest";
import { serve } from "../../candidate/v2/src/server.js";
import { initialize } from "./peer.js";

const peer = String.raw`
const send = obj=>process.stdout.write(JSON.stringify(obj)+"\n");
const mode=process.argv[1];
if (mode!=="timeout") send({type:"ready",protocolVersion:1,supportedProtocolVersions:[1,2],
  maxFrameBytes:1<<20,maxReassembledFrameBytes:64<<20,supportsPromptReceipts:mode!=="old",
  supportsSessionBinding:true,supportsSessionCatalog:true});
require("node:readline").createInterface({input:process.stdin}).on("line", line=>{
  const {id,type}=JSON.parse(line);
  if (type==="negotiate_protocol") return send({type:"response",command:type,id,success:true,data:{protocolVersion:2}});
  if (mode==="bad") process.stdout.write("not JSON\n");
  if (mode==="exit") process.exit(9);
  if (mode==="eof") process.stdout.end();
  if (type==="list_sessions"&&mode==="stream-eof") process.stderr.write("fixture-eof\n");
  if (type==="list_sessions"&&mode==="ok")send({type:"response",id,command:type,success:true,data:{cwd:process.cwd(),sessions:[]}});
});
`;

function run(mode: string) {
  const input = new TransformStream<acp.AnyMessage>();
  const result = new TransformStream<acp.AnyMessage>();
  const errors: Error[] = [];
  const children: ChildProcess[] = [];
  let eofWhileAlive = false;
  const calls: string[][] = [];
  const server = serve(
    { readable: input.readable, writable: result.writable },
    {
      onFailure: (err) => errors.push(err),
      startupMs: mode === "timeout" ? 100 : 5000,
      spawnProcess(command, args, options) {
        calls.push([command, ...args]);
        if (mode === "missing") throw new Error("secret diagnostic");
        const child = spawn(process.execPath, ["-e", peer, mode], options);
        if (mode === "stream-eof") {
          // Windows keeps a duplicate stdio handle until the child exits.
          // End the adapter's input after the real peer receives the request.
          const source = child.stdout!;
          const input = source.pipe(new PassThrough());
          child.stdout = input;
          createInterface({ input: child.stderr! }).on("line", (line) => {
            if (line !== "fixture-eof") return;
            source.unpipe(input);
            input.end();
          });
        }
        child.stdout!.once("end", () => {
          eofWhileAlive = child.exitCode === null && child.signalCode === null;
        });
        children.push(child);
        return child;
      },
    },
  );
  const writer = input.writable.getWriter();
  const client = acp.client().connect({
    readable: result.readable,
    writable: new WritableStream({
      write(message) {
        return writer.write(message);
      },
    }),
  });
  return {
    server,
    client,
    agent: client.agent,
    errors,
    children,
    calls,
    eofWhileAlive: () => eofWhileAlive,
    eof: () => writer.close(),
  };
}

it("rejects a raw V1 initialize without ever spawning OMP", async () => {
  const input = new TransformStream<acp.AnyMessage>();
  const result = new TransformStream<acp.AnyMessage>();
  const calls: string[] = [];
  const server = serve(
    { readable: input.readable, writable: result.writable },
    {
      onFailure: () => calls.push("failed"),
      spawnProcess() {
        calls.push("spawn");
        throw new Error("unexpected launch");
      },
    },
  );
  const writer = input.writable.getWriter();
  const reader = result.readable.getReader();
  try {
    await writer.write({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    expect((await reader.read()).value).toMatchObject({
      id: 1,
      error: { code: -32022, data: { requested: 1, supported: [2] } },
    });
    expect(calls).toEqual([]);
  } finally {
    await writer.close();
    await server.closed;
  }
});

it("gates native launch on v2 initialization, shares one worker and reaps it at parent EOF", async () => {
  const { server, agent, client, calls, children, errors, eof } = run("ok");
  try {
    expect(calls).toEqual([]);
    for (let i = 0; i < 2; i++)
      expect(await agent.request("initialize", initialize)).toMatchObject({
        protocolVersion: 2,
        info: { name: "acp-extension-omp" },
      });
    expect(await agent.request("session/list", {})).toEqual({ sessions: [] });
    expect(calls).toEqual([["omp", "--mode", "rpc"]]);
    await eof();
    await server.closed;
    expect(errors).toEqual([]);
    expect(children[0].signalCode !== null || children[0].exitCode !== null).toBe(true);
  } finally {
    client.close();
    await server.close();
  }
});

it("declines the v2 session group on an unpatched peer", async () => {
  const { server, client, agent } = run("old");
  try {
    await expect(agent.request("initialize", initialize)).rejects.toMatchObject({ code: -32603 });
    await expect(agent.request("session/list", {})).rejects.toMatchObject({ code: -32600 });
  } finally {
    client.close();
    await server.close();
  }
});

// Retain the physical live-child stdout half-close wherever Node supports it.
it.each(["bad", "exit", "stream-eof", ...(process.platform === "win32" ? [] : ["eof"]), "missing", "timeout"])(
  "tears down on native %s without recovery or provider output",
  async (mode) => {
    const { server, client, agent, errors, calls, children, eofWhileAlive } = run(mode);
    try {
      const ready = agent.request("initialize", initialize);
      if (mode === "timeout" || mode === "missing") await expect(ready).rejects.toBeDefined();
      else {
        await ready;
        await expect(agent.request("session/list", {})).rejects.toBeDefined();
      }
      await server.closed;
      if (mode === "eof" || mode === "stream-eof") expect(eofWhileAlive()).toBe(true);
      expect(calls).toHaveLength(1);
      expect(errors).toHaveLength(1);
      expect(errors[0].message).not.toMatch(/secret|not JSON/);
      if (children.length) expect(children[0].signalCode !== null || children[0].exitCode !== null).toBe(true);
    } finally {
      client.close();
      await server.close();
    }
  },
  10000,
);
