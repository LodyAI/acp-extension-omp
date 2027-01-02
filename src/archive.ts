import { randomUUID } from "node:crypto";
import { basename, isAbsolute, resolve } from "node:path";
import type { Duplex } from "node:stream";
import type { LodySessionArchiveRequest } from "acp-extension-core";
import { z } from "zod";
import { defaultSessionName } from "./history.js";

export const archiveRequest = z.strictObject({
  sessionId: z.string().refine((file) => isAbsolute(file) && resolve(file) === file),
}) satisfies z.ZodType<LodySessionArchiveRequest>;

export type ArchiveAction = "archive" | "unarchive";
const hello = z.strictObject({
  protocol: z.literal(1), nonce: z.string(), version: z.enum(["19.9.0", "19.9.1", "19.9.2"]),
  cwd: z.string(), sessionFile: archiveRequest.shape.sessionId, sessionId: z.string(),
}).refine(({ sessionFile, sessionId }) => defaultSessionName.exec(basename(sessionFile))?.[1] === sessionId);
const reply = z.strictObject({ id: z.string(), action: z.string(), name: z.string(), ok: z.boolean() });
type Hello = z.infer<typeof hello>;

/** One private, inherited pipe. No listening socket, RPC command, or automatic extension installation. */
export class ArchiveChannel {
  private bytes = Buffer.alloc(0);
  private closed = false;
  private timer?: NodeJS.Timeout;
  private receive?: (value: unknown) => void;
  private mutation = false;
  private readonly greeting: Promise<Hello | undefined>;
  private anchor?: Hello;

  constructor(private readonly pipe: Duplex, nonce: string, private readonly failed: (error: Error) => void) {
    this.greeting = this.wait(5_000).then((value) => {
      const parsed = hello.safeParse(value);
      if (this.closed || !parsed.success || parsed.data.nonce !== nonce) {
        this.close();
        return;
      }
      return parsed.data;
    });
    pipe.on("error", () => this.close());
    pipe.once("end", () => this.close());
    pipe.once("close", () => this.close());
    pipe.on("data", (chunk: Buffer) => {
      if (!this.receive || this.bytes.length + chunk.length > 8192) return this.close();
      this.bytes = Buffer.concat([this.bytes, chunk]);
      const end = this.bytes.indexOf(10);
      if (end === -1) return;
      if (end !== this.bytes.length - 1) return this.close();
      try {
        const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(this.bytes));
        this.bytes = Buffer.alloc(0);
        clearTimeout(this.timer);
        this.receive(value);
        this.receive = undefined;
      } catch { this.close(); }
    });
  }

  private wait(ms: number): Promise<unknown> {
    return new Promise((resolve) => {
      this.receive = resolve;
      this.timer = setTimeout(() => this.close(), ms);
    });
  }

  async pair(verify: (anchor: Hello) => Promise<void>): Promise<boolean> {
    const anchor = await this.greeting;
    if (anchor && !this.closed) {
      try {
        await verify(anchor);
        if (!this.closed) this.anchor = anchor;
      } catch { this.close(); }
    }
    return !!this.identity;
  }

  get identity(): Hello | undefined {
    return this.closed ? undefined : this.anchor;
  }

  async change(action: ArchiveAction, name: string, digest: string): Promise<boolean> {
    if (!this.identity || this.mutation) return false;
    const id = randomUUID();
    this.mutation = true;
    const pending = this.wait(10_000);
    try {
      this.pipe.write(JSON.stringify({ id, action, name, digest }) + "\n");
    } catch { this.close(); }
    const result = reply.safeParse(await pending);
    if (this.closed || !result.success || result.data.id !== id || result.data.action !== action || result.data.name !== name) {
      this.close();
      return false;
    }
    this.mutation = false;
    return result.data.ok;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.receive?.(undefined);
    this.receive = undefined;
    this.pipe.destroy();
    // A lost acknowledgement may still have a native writer. Retire the whole connection.
    if (this.mutation) this.failed(new Error("OMP archive outcome is unknown"));
  }
}
