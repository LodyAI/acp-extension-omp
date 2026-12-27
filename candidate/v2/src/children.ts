import { dirname, isAbsolute, relative, sep } from "node:path";
import type { AgentContext, BackgroundWork, SessionUpdate, StateUpdate } from "acp-sdk-preview/experimental/v2";
import { z } from "zod";
import type { Root } from "./session.js";

const id = z.string().min(1);
const row = z.object({
  sessionFile: id,
  id,
  agent: id,
  ownerSessionId: id,
  run: z.number().int().positive().optional(),
  parentToolCallId: id,
  detached: z.boolean(),
  status: z.enum(["started", "completed", "failed", "aborted"]),
});
type Row = z.infer<typeof row>;
type Status = Row["status"] | "unknown";
function state(status: Status): StateUpdate {
  switch (status) {
    case "started":
      return { state: "running" };
    case "completed":
      return { state: "idle", stopReason: "end_turn" };
    case "failed":
      return { state: "idle", stopReason: "error" };
    case "aborted":
      return { state: "idle", stopReason: "cancelled" };
    case "unknown":
      return { state: "unknown" };
  }
}

/** One association per actual child transcript. A task label is not an identity.
 * Only OMP can attest the parent's registration and distinguish detached execution. */
export class Children {
  private readonly known = new Map<string, { row: Row; status: Status; observed: boolean }>();
  private markers?: Set<string>;
  constructor(
    private readonly root: Root,
    private readonly client: AgentContext,
    private readonly update: (update: SessionUpdate) => Promise<void>,
  ) {}
  has(file: string) {
    return this.known.has(file);
  }
  beginReplay() {
    const markers = (this.markers = new Set<string>());
    return () => {
      if (this.markers === markers) this.markers = undefined;
    };
  }
  private parse(value: unknown) {
    const parsed = row.safeParse(value);
    if (!parsed.success) return;
    const child = parsed.data;
    if (
      child.ownerSessionId !== this.root.sessionId ||
      child.sessionFile === this.root.sessionFile ||
      !isAbsolute(child.sessionFile)
    )
      return;
    const path = relative(dirname(this.root.sessionFile), child.sessionFile);
    if (!path || path === ".." || path.startsWith(".." + sep) || isAbsolute(path)) return;
    return child;
  }
  private async announce(child: Row, status?: Status) {
    const sessionId = child.sessionFile;
    await this.update({
      sessionUpdate: "subagent_update",
      sessionId,
      title: child.agent,
      capabilities: {},
      ...(status ? { state: state(status) } : {}),
    });
    if (this.markers && !this.markers.has(sessionId)) {
      this.markers.add(sessionId);
      // This bridge retains the association, not a second copy of child content.
      await this.client.notify("session/update", { sessionId, update: { sessionUpdate: "replay_complete" } });
    }
    if (status)
      await this.client.notify("session/update", {
        sessionId,
        update: { sessionUpdate: "state_update", ...state(status) },
      });
  }
  async replay(history: unknown[]) {
    const entries = new Map<string, Row>();
    for (const raw of history) {
      const child = this.parse(raw);
      if (child) entries.set(child.sessionFile, child);
    }
    for (const child of entries.values()) {
      // Historical associations cannot overwrite the current binding's run
      // identity. Its terminal event may already be queued behind the cut.
      if (!this.known.get(child.sessionFile)?.observed)
        this.known.set(child.sessionFile, { row: child, status: "unknown", observed: false });
      await this.announce(child);
    }
  }
  async refresh(snapshot: unknown[] | undefined) {
    const active = new Map<string, Row>();
    for (const value of snapshot ?? []) {
      const child = this.parse(value);
      if (!child || child.status !== "started" || active.has(child.sessionFile))
        throw new Error("Invalid child snapshot");
      active.set(child.sessionFile, child);
    }
    for (const [file, child] of active) {
      const previous = this.known.get(file);
      if (previous?.observed && previous.row.run !== undefined) {
        if (child.run === undefined || child.run < previous.row.run) throw new Error("Stale child snapshot");
        if (
          child.run === previous.row.run &&
          (previous.row.id !== child.id ||
            previous.row.parentToolCallId !== child.parentToolCallId ||
            !["started", "unknown"].includes(previous.status))
        )
          throw new Error("Conflicting child snapshot");
      }
      this.known.set(file, { row: child, status: "started", observed: true });
    }
    for (const [file, record] of this.known) {
      if (!active.has(file) && record.status === "started") record.status = "unknown";
      await this.announce(record.row, record.status);
    }
  }
  async event(value: unknown) {
    const child = this.parse(value);
    if (!child) return false;
    const previous = this.known.get(child.sessionFile);
    const same =
      previous?.row.parentToolCallId === child.parentToolCallId &&
      previous.row.id === child.id &&
      previous.row.run === child.run;
    if (child.status === "started") {
      if (previous?.observed && previous.row.run !== undefined) {
        if (child.run === undefined || child.run <= previous.row.run) return false;
      } else if (previous?.status === "started" || (same && previous?.status !== "unknown")) return false;
    } else if (!same || !previous?.observed || (previous.status !== "started" && previous.status !== "unknown"))
      return false;
    this.known.set(child.sessionFile, { row: child, status: child.status, observed: true });
    await this.announce(child, child.status);
    return child.detached;
  }
  inventory(tools: BackgroundWork[] | undefined): BackgroundWork[] | undefined {
    if (!tools) return;
    const rows = [...tools];
    for (const { row, status } of this.known.values()) {
      if (!row.detached || status !== "started") continue;
      if (!tools.some((tool) => tool.type === "tool_call" && tool.toolCallId === row.parentToolCallId)) return;
      rows.push({ type: "subagent", sessionId: row.sessionFile });
    }
    return rows;
  }
}
