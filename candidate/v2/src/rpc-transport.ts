import type { Readable, Writable } from "node:stream";
import { RpcFrames, type Frame } from "./frames.js";

type Pending = {
  command: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
};

export class CommandRejected extends Error {
  constructor(readonly code?: string) {
    super("OMP command rejected");
  }
}

export interface NativeRpc {
  start?(): Promise<void>;
  readonly supportsBoundForms?: boolean;
  readonly supportsReceipts: boolean;
  readonly supportsCatalog: boolean;
  readonly supportsBinding: boolean;
  readonly supportsWorkspaceControls?: boolean;
  readonly supportsPromptImages?: boolean;
  readonly supportsWorkspaceChildren?: boolean;
  readonly supportsHistoryPages?: boolean;
  readonly supportsGoalPrompts?: boolean;
  readonly signal: AbortSignal;
  request(command: string, fields?: Record<string, unknown>, id?: string): Promise<unknown>;
  respond(frame: Frame): void;
}

const HELLO = "omp-negotiate";

export class RpcTransport implements NativeRpc {
  supportsReceipts = false;
  supportsCatalog = false;
  supportsBinding = false;
  supportsWorkspaceControls = false;
  supportsPromptImages = false;
  supportsBoundForms = false;
  supportsWorkspaceChildren = false;
  supportsHistoryPages = false;
  supportsGoalPrompts = false;
  private readonly disconnected = new AbortController();
  readonly signal: AbortSignal = this.disconnected.signal;
  private readonly decoder = new RpcFrames(HELLO);
  private readonly opened = Promise.withResolvers<void>();
  private readonly pending = new Map<string, Pending>();
  private readonly ended = Promise.withResolvers<never>();
  private sequence = 0;
  private error?: Error;
  private negotiated = false;
  readonly ready = this.opened.promise;

  constructor(
    input: Readable,
    private readonly output: Writable,
    onEvent: (frame: Frame) => void,
  ) {
    void this.ended.promise.catch(() => {});
    input.on("error", () => this.fail("OMP read failed"));
    output.on("error", () => this.fail("OMP write failed"));
    input.on("end", () => {
      try {
        this.decoder.end();
      } catch {
        return this.fail("Truncated OMP stream");
      }
      this.fail("OMP stream closed");
    });
    input.on("close", () => this.fail("OMP stream closed"));
    input.on("data", (chunk: Buffer) => {
      if (this.error) return;
      try {
        for (const frame of this.decoder.read(chunk)) {
          if (frame.type === "ready") {
            this.supportsReceipts = frame.supportsPromptReceipts === true;
            this.supportsCatalog = frame.supportsSessionCatalog === true;
            this.supportsBinding = frame.supportsSessionBinding === true;
            this.supportsWorkspaceControls = frame.supportsWorkspaceControls === true;
            this.supportsPromptImages = frame.supportsPromptImages === true;
            this.supportsBoundForms = frame.supportsBoundForms === true;
            this.supportsWorkspaceChildren = frame.supportsWorkspaceChildren === true;
            this.supportsHistoryPages = frame.supportsHistoryPages === true;
            this.supportsGoalPrompts = frame.supportsGoalPrompts === true;
            this.send({ type: "negotiate_protocol", id: HELLO, protocolVersion: 2 });
          } else if (frame.type !== "response") {
            onEvent(frame);
          } else if (frame.id === HELLO) {
            this.negotiated = true;
            this.opened.resolve();
          } else {
            const pending = typeof frame.id === "string" ? this.pending.get(frame.id) : undefined;
            if (!pending || pending.command !== frame.command || typeof frame.success !== "boolean") {
              return this.fail("Unexpected OMP response");
            }
            this.pending.delete(frame.id as string);
            if (frame.success) pending.resolve(frame.data);
            else {
              const known = ["cancelled", "not_inserted", "session_busy", "ambiguous"];
              const code = typeof frame.code === "string" && known.includes(frame.code) ? frame.code : undefined;
              pending.reject(new CommandRejected(code));
            }
          }
        }
      } catch {
        this.fail("Invalid OMP stream");
      }
    });
  }

  close() {
    this.fail("OMP closed");
  }

  private fail(message: string): void {
    if (this.error) return;
    this.error = new Error(message);
    this.disconnected.abort(this.error);
    this.opened.reject(this.error);
    this.ended.reject(this.error);
    for (const task of this.pending.values()) task.reject(this.error);
    this.pending.clear();
  }

  private send(frame: Frame): void {
    this.output.write(JSON.stringify(frame) + "\n", (error) => {
      if (error) this.fail("OMP write failed");
    });
  }

  respond(frame: Frame): void {
    if (!this.negotiated || this.error || frame.type !== "extension_ui_response") {
      throw new Error("Invalid OMP control");
    }
    this.send(frame);
  }

  // Stop waiting for terminal events if the process dies after a successful ACK.
  untilClosed<T>(promise: Promise<T>): Promise<T> {
    return Promise.race([promise, this.ended.promise]);
  }

  async request(
    command: string,
    fields: Record<string, unknown> = {},
    id = "omp-" + ++this.sequence,
  ): Promise<unknown> {
    if (!this.negotiated) await this.ready;
    if (this.error) throw this.error;
    if (!id || id === HELLO || this.pending.has(id)) throw new Error("Invalid OMP request id");
    const task = Promise.withResolvers<unknown>();
    this.pending.set(id, { command, ...task });
    try {
      this.send({ ...fields, type: command, id });
    } catch {
      this.fail("OMP write failed");
    }
    return task.promise;
  }
}
