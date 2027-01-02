import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import type { SessionUsageUpdate } from "acp-extension-core";
import { onTestFinished } from "vitest";
import { OmpRpcConnection, type OmpHost } from "../src/connection.js";

type Frame = Record<string, unknown>;
type Handler = (command: Frame) => void;

export async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

// Use the actual byte streams and RPC decoder. Each scenario supplies only its
// command responses. Unknown commands fail instead of receiving a default ACK.
export function rpcPeer<S>(state: S, options: Omit<OmpHost, "update" | "usage" | "failure"> = {}) {
  const received: Frame[] = [];
  const updates: SessionNotification[] = [];
  const usages: SessionUsageUpdate[] = [];
  const failures: Error[] = [];
  const handlers = new Map<string, Handler>();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let output!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;
  const readable = new ReadableStream<Uint8Array>({ start(controller) { output = controller; } });
  const writable = new WritableStream<Uint8Array>({
    write(bytes) {
      const command: Frame = JSON.parse(decoder.decode(bytes));
      received.push(command);
      const handler = handlers.get(String(command.type));
      if (!handler) throw new Error(`Unexpected command: ${String(command.type)}`);
      return handler(command);
    },
  });
  const host: OmpHost = {
    ...options,
    update: async (value) => { updates.push(value); },
    usage: (value) => { usages.push(value); },
    failure: (error) => { failures.push(error); },
  };
  const emitBatch = (frames: Frame[]) =>
    output.enqueue(encoder.encode(frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n"));
  const emit = (frame: Frame) => emitBatch([frame]);
  const reply = (command: Frame, data: unknown = {}) =>
    emit({ type: "response", id: command.id, command: command.type, success: true, data });
  function onCommand(type: string, handler: Handler) {
    handlers.set(type, handler);
  }
  function onSessionChange(handler: Handler) {
    onCommand("new_session", handler);
    onCommand("switch_session", handler);
  }
  function close() {
    if (closed) return;
    closed = true;
    output.close();
  }
  onTestFinished(close);
  onSessionChange((command) => reply(command, { cancelled: false }));
  onCommand("get_state", (command) => reply(command, state));
  return {
    connection: new OmpRpcConnection({ readable, writable }, host),
    state, host, received, updates, usages, failures, emit, emitBatch, reply, onCommand, onSessionChange, close,
  };
}
