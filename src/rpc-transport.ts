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
  command: string;
  resolve(value: unknown, exact: boolean): void;
  reject(error: Error): void;
  onError?: (error: Error) => void;
};
/** Ordered JSONL transport for OMP's RPC mode. */
export class OmpRpcTransport {
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  private readonly pending = new Map<string, Pending>();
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

  request(type: string, fields: Record<string, unknown> = {}, onResponse?: (data: unknown, exact: boolean) => void): Promise<unknown> {
    const id = `omp-${++this.sequence}`;
    return this.requestWithId(id, type, fields, undefined, onResponse);
  }

  // Optional turn correlation must not hold an already settled prompt on an older runtime.
  async optionalSnapshot(command: "get_entries" | "get_state" | "get_available_commands",
    onResponse?: (data: unknown, exact: boolean) => void): Promise<unknown> {
    const id = `omp-${++this.sequence}`;
    const pending = this.requestWithId(id, command, {}, undefined, onResponse);
    const timer = setTimeout(() => {
      const record = this.pending.get(id);
      if (!record) return;
      this.pending.delete(id);
      record.reject(new Error("OMP optional snapshot timed out"));
    }, 2_000);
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
    return new Promise<unknown>((resolve, reject) => {
      // Capture the exact wire position before the next event in this JSONL batch.
      this.pending.set(id, { command: type, reject, onError, resolve: (data, exact) => {
        try { onResponse?.(data, exact); resolve(data); }
        catch (error) { reject(error); }
      } });
      void this.send({ id, type, ...fields }).catch((error: unknown) => this.fail(error));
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
    const decoder = new TextDecoder();
    let buffered = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffered += decoder.decode(value, { stream: true });
        for (;;) {
          const separator = buffered.indexOf("\n");
          if (separator < 0) break;
          const line = buffered.slice(0, separator);
          buffered = buffered.slice(separator + 1);
          if (!line) continue;
          this.handle(JSON.parse(line) as Record<string, unknown>);
        }
      }
      if (buffered.trim()) this.handle(JSON.parse(buffered) as Record<string, unknown>);
      this.fail(new Error("OMP RPC stream closed"));
    } catch (error) {
      this.fail(error);
    } finally {
      reader.releaseLock();
    }
  }

  private handle(frame: Record<string, unknown>): void {
    if (frame.type === "response" && typeof frame.id === "string") {
      const pending = this.pending.get(frame.id);
      if (!pending) return;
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
