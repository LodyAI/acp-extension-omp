import * as acp from "acp-sdk-preview/experimental/v2";
import type { Frame } from "../../contract/v2/frames.js";
import { createCandidate } from "../../contract/v2/candidate.js";
import { CommandRejected } from "../../contract/v2/rpc.js";

export const cwd = process.platform === "win32" ? "C:\\work" : "/work";
export const sessionId = cwd + "/session.jsonl";
export const info = { name: "test", version: "1" };
export const initialize = { protocolVersion: 2, info };
export const text = (value: string, key?: string | null): acp.PromptRequest => ({
  sessionId,
  prompt: [{ type: "text", text: value }],
  idempotencyKey: key,
});

export class Native {
  readonly calls: Frame[] = [];
  readonly controls: Frame[] = [];
  readonly keys = new Map<string, string>();
  supportsReceipts = true;
  supportsCatalog = true;
  supportsBinding = true;
  readonly disconnected = new AbortController();
  readonly signal: AbortSignal = this.disconnected.signal;
  bindingId?: string;
  jobs?: object[];
  readonly root = { sessionFile: sessionId, cwd, sessionId: "native" };
  roots = [this.root];
  entries: Frame[] = [];
  emit: (value: Frame) => void = () => {};
  running = false;
  settled = true;
  active?: string;
  beforeInsert?: Promise<void>;
  beforeReceipt?: Promise<void>;
  beforeStop?: Promise<void>;
  beforeRead?: Promise<void>;
  beforeLookup?: Promise<void>;
  beforeList?: Promise<void>;
  beforeAbort?: Promise<void>;
  wrongFile = false;
  rejected = false;
  reused = false;
  fakeId?: string;
  rewrite?: string;
  aborted = false;
  closed = false;
  snapshots = 0;

  append(role: string, value: string) {
    const id = "entry-" + this.entries.length;
    this.entries.push({
      type: "message",
      id,
      parentId: this.entries.at(-1)?.id ?? null,
      message: { role, content: [{ type: "text", text: value }] },
    });
    return id;
  }

  finish(status = "completed", settled = true) {
    const id = this.active;
    this.active = undefined;
    this.running = false;
    this.settled = settled;
    if (status === "completed") this.append("assistant", "done");
    this.emit({ type: "agent_end", messages: [] });
    if (id) this.emit({ type: "prompt_result", id, status, sessionSettled: settled });
    if (settled) this.emit({ type: "session_settled" });
  }

  respond(frame: Frame) {
    this.controls.push(frame);
  }

  async request(type: string, fields: Record<string, unknown> = {}, id?: string): Promise<unknown> {
    this.calls.push({ ...fields, type, id });
    switch (type) {
      case "new_session":
      case "switch_session":
        this.closed = false;
        return { cancelled: false };
      case "list_sessions":
        await this.beforeList;
        return { cwd, sessions: this.roots };
      case "close_session":
        this.closed = true;
        return { cancelled: false };
      case "get_state":
        return this.root;
      case "bind_session":
        this.bindingId = String(fields.bindingId);
        return fields;
      case "read_session": {
        const result = structuredClone({
          ...this.root,
          entries: this.entries,
          sessionFile: this.wrongFile ? "/other" : sessionId,
          leafId: this.entries.at(-1)?.id ?? null,
          running: this.running,
          settled: this.settled,
          jobs: this.jobs,
        });
        this.snapshots++;
        await this.beforeRead;
        return result;
      }
      case "lookup_submission":
        await this.beforeLookup;
        return { sessionFile: sessionId, messageId: this.keys.get(String(fields.idempotencyKey)) ?? null };
      case "submit_prompt": {
        this.aborted = false;
        await this.beforeInsert;
        if (this.aborted) throw new CommandRejected("cancelled");
        if (this.rejected) throw new CommandRejected("not_inserted");
        const key = fields.idempotencyKey;
        if (typeof key === "string" && this.keys.has(key))
          return { sessionFile: sessionId, messageId: this.keys.get(key), reused: true };
        const messageId = this.append("user", this.rewrite ?? String(fields.message));
        if (!this.rewrite) this.entries.at(-1)!.submittedContent = fields.content;
        if (typeof key === "string") this.keys.set(key, messageId);
        this.active = id;
        this.running = true;
        this.settled = false;
        this.emit({ type: "agent_start" });
        await this.beforeReceipt;
        return { sessionFile: sessionId, messageId: this.fakeId ?? messageId, reused: this.reused };
      }
      case "abort":
        this.aborted = true;
        await this.beforeStop;
        if (this.active) this.finish("aborted");
        await this.beforeAbort;
        return;
      default:
        throw new Error("Unexpected native command");
    }
  }
}

type Pair = {
  native: Native;
  updates: acp.SessionUpdate[];
  candidate: ReturnType<typeof createCandidate>;
  connection: acp.ClientConnection;
  agent: acp.ClientContext;
};

export function pair(native = new Native()): Pair {
  const updates: acp.SessionUpdate[] = [];
  const candidate = createCandidate(native, cwd);
  native.emit = (event) =>
    candidate.event({
      type: "session_event",
      ...native.root,
      bindingId: native.bindingId,
      leafId: native.entries.at(-1)?.id ?? null,
      jobs: native.jobs,
      event,
    });
  const connection = candidate.connectClient(
    acp.client().onNotification("session/update", ({ params }) => {
      updates.push(params.update);
    }),
  );
  return { native, updates, candidate, connection, agent: connection.agent };
}

export async function opened(): Promise<Pair> {
  const p = pair();
  await p.agent.request("initialize", initialize);
  await p.agent.request("session/new", { cwd });
  return p;
}
