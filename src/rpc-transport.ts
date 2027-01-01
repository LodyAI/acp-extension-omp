import { RpcFrames } from "./frames.js";

const negotiationId = "omp-protocol-2";

export type OmpStream = {
  writable: WritableStream<Uint8Array>;
  readable: ReadableStream<Uint8Array>;
};

/** A matched unsupported optional operation, without any native diagnostic text. */
export class OmpUnsupportedCommand extends Error {}

const requireCommand = new Set([
  "abort_and_restore_queue", "get_session_lease", "set_ask_dialog", "set_subagent_subscription", "get_subagents",
  "get_subagent_messages", "cancel_subagent", "get_entries", "get_available_commands",
]);

type Pending = {
  issued: boolean;
  command: string;
  resolve(value: unknown, exact: boolean): void;
  reject(error: Error): void;
  onError?: (error: Error) => void;
};
/** Ordered JSONL transport for OMP's RPC mode. */
export class OmpRpcTransport {
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  private readonly pending = new Map<string, Pending>();
  private readonly frames = new RpcFrames(negotiationId);
  private negotiation?: { timer: NodeJS.Timeout; writes: (() => void)[] };
  private partialTimer?: NodeJS.Timeout;
  private sequence = 0;
  private failure: Error | undefined;

  constructor(
    stream: OmpStream,
    private readonly onEvent: (frame: Record<string, unknown>) => void,
    private readonly onFailure: (error: Error) => void
  ) {
    this.writer = stream.writable.getWriter();
    void this.read(stream.readable);
  }

  get chunked(): boolean { return this.frames.chunked; }

  request(type: string, fields: Record<string, unknown> = {}, onResponse?: (data: unknown, exact: boolean) => void): Promise<unknown> {
    const id = `omp-${++this.sequence}`;
    return this.requestWithId(id, type, fields, undefined, onResponse);
  }

  // Optional turn correlation must not hold an already settled prompt on an older runtime.
  optionalSnapshot(command: "get_entries" | "get_state" | "get_available_commands",
    onResponse?: (data: unknown, exact: boolean) => void): Promise<unknown> {
    return this.timedRead(command, {}, 2_000, onResponse);
  }

  // A fresh worker may still be starting. Only expire side-effect-free probes,
  // never abandon an in-flight mutation and silently reuse its worker.
  startupProbe(command: "get_state" | "get_session_lease", fields: Record<string, unknown> = {},
    onResponse?: (data: unknown, exact: boolean) => void): Promise<unknown> {
    return this.timedRead(command, fields, 30_000, onResponse);
  }

  private async timedRead(command: string, fields: Record<string, unknown>, timeout: number,
    onResponse?: (data: unknown, exact: boolean) => void): Promise<unknown> {
    const id = `omp-${++this.sequence}`;
    const pending = this.requestWithId(id, command, fields, undefined, onResponse);
    const timer = setTimeout(() => {
      const record = this.pending.get(id);
      if (!record) return;
      this.pending.delete(id);
      record.reject(new Error("OMP snapshot timed out"));
    }, timeout);
    try { return await pending; }
    finally { clearTimeout(timer); }
  }

  requestWithId(
    id: string,
    type: string,
    fields: Record<string, unknown> = {},
    onError?: (error: Error) => void,
    onResponse?: (data: unknown, exact: boolean) => void,
  ): Promise<unknown> {
    this.assertOpen();
    // Prompts require an established session. Never let an abort pass an unsent prompt.
    if (this.negotiation && type === "prompt") throw new Error("OMP RPC session is not ready");
    return new Promise<unknown>((resolve, reject) => {
      // Capture the exact wire position before the next event in this JSONL batch.
      const entry: Pending = { issued: false, command: type, reject, onError, resolve: (data, exact) => {
        try { onResponse?.(data, exact); resolve(data); }
        catch (error) { reject(error); }
      } };
      this.pending.set(id, entry);
      const write = () => {
        if (this.pending.get(id) !== entry) return; // The optional snapshot may have expired.
        entry.issued = true;
        void this.send({ id, type, ...fields }).catch((error: unknown) => this.fail(error));
      };
      if (this.negotiation && type !== "abort" && type !== "abort_and_restore_queue") this.negotiation.writes.push(write);
      else write();
    });
  }

  async send(frame: Record<string, unknown>): Promise<void> {
    this.assertOpen();
    await this.writer.write(new TextEncoder().encode(`${JSON.stringify(frame)}\n`));
  }

  close(): void {
    this.fail(new Error("OMP RPC connection closed"));
    void this.writer.close().catch(() => undefined);
  }

  private assertOpen(): void {
    if (this.failure) throw this.failure;
  }

  private fail(error: unknown): void {
    if (this.failure) return;
    this.frames.discard();
    clearTimeout(this.partialTimer);
    clearTimeout(this.negotiation?.timer);
    this.negotiation = undefined;
    const message =
      error instanceof Error &&
      ["OMP RPC connection closed", "OMP RPC stream closed"].includes(error.message)
        ? error.message
        : "OMP RPC connection failed";
    this.failure = new Error(message);
    for (const pending of this.pending.values()) {
      pending.onError?.(this.failure);
      pending.reject(this.failure);
    }
    this.pending.clear();
    this.onFailure(this.failure);
  }

  private async read(readable: ReadableStream<Uint8Array>): Promise<void> {
    const reader = readable.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (this.failure) return;
        if (done) break;
        for (const frame of this.frames.read(value)) {
          clearTimeout(this.partialTimer);
          this.partialTimer = undefined;
          this.handle(frame);
          if (this.failure) return;
        }
        // Deadline covers the whole logical frame. Additional bytes cannot extend it.
        if (this.frames.incomplete && !this.partialTimer) {
          this.partialTimer = setTimeout(() => this.fail(new Error("Incomplete OMP frame")), 30_000);
        }
      }
      this.frames.end();
      this.fail(new Error("OMP RPC stream closed"));
    } catch (error) {
      this.fail(error);
    } finally {
      reader.releaseLock();
    }
  }

  private handle(frame: Record<string, unknown>): void {
    if (frame.type === "ready" && this.frames.negotiating) {
      // Preserve synchronous ready delivery and the ability to answer a blocking startup dialog.
      // OMP can still be running startup hooks after ready. Match its own RPC client's command deadline.
      const timer = setTimeout(() => this.fail(new Error("Incomplete OMP negotiation")), 30_000);
      this.negotiation = { timer, writes: [] };
      void this.send({ id: negotiationId, type: "negotiate_protocol", protocolVersion: 2 }).catch((error) => this.fail(error));
    }
    if (frame.type === "response" && frame.id === negotiationId) {
      // RpcFrames verified the exact ACK before decoding the very next line in this batch.
      const active = this.negotiation;
      if (!active) throw new Error("Unexpected OMP protocol response");
      this.negotiation = undefined;
      clearTimeout(active.timer);
      for (const write of active.writes) write();
      return;
    }
    if (frame.type === "response" && typeof frame.id === "string") {
      const pending = this.pending.get(frame.id);
      if (!pending) return;
      if (!pending.issued) throw new Error("Premature OMP response");
      this.pending.delete(frame.id);
      const matches = frame.command === pending.command ||
        (frame.command === undefined && !requireCommand.has(pending.command));
      if (frame.success === true && matches) pending.resolve(frame.data, frame.command === pending.command);
      else {
        const unsupported = frame.success === false && frame.command === pending.command &&
          (frame.error === `Unknown command: ${pending.command}` ||
            (pending.command === "set_subagent_subscription" && frame.error === "Subagent event bus is unavailable"));
        const error = unsupported ? new OmpUnsupportedCommand("OMP RPC command is not supported")
          : new Error("OMP RPC command failed");
        pending.onError?.(error);
        pending.reject(error);
      }
      return;
    }
    this.onEvent(frame);
  }
}
