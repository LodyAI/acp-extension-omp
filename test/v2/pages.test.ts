import { it, expect, vi } from "vitest";
import { Native, sessionId, cwd, pair, initialize, text } from "./peer.js";
import type { Frame } from "../../contract/v2/frames.js";
class Paged extends Native {
  supportsHistoryPages = true;
  fault = "";
  private next: Frame[] = [];
  override async request(command: string, fields: Record<string, unknown> = {}, id?: string): Promise<unknown> {
    if (command !== "read_session") return super.request(command, fields, id);
    this.calls.push({ type: command, ...fields });
    const header = { ...this.root, running: this.running, settled: this.settled, jobs: this.jobs };
    if (!fields.paged) throw new Error("Do not request the whole transcript");
    if (fields.cursor) {
      const part = this.next.shift();
      if (!part) throw new Error("Unexpected cursor");
      if (this.fault === "different") return { ...part, sessionId: "changed" };
      if (this.fault === "leaf") return { ...part, leafId: "changed" };
      const page = part.page as object;
      if (this.fault === "revision") return { ...part, page: { ...page, snapshot: "other" } };
      if (this.fault === "truncated") return { ...part, page: { ...page, next: undefined } };
      if (this.fault === "loop") return { ...part, page: { ...page, next: fields.cursor } };
      if (this.fault === "gap") return { ...part, page: { ...page, offset: 55 } };
      return part;
    }
    let rows = this.entries.slice();
    const tail = this.entries.findIndex((e) => e.id === fields.afterId);
    if (tail >= 0) rows = rows.slice(tail + 1);
    if (fields.messageId) rows = rows.filter((e) => e.id === fields.messageId);
    const last = rows.at(-1)?.id ?? fields.afterId ?? null;
    const baseId = rows[0]?.parentId ?? fields.afterId ?? null;
    const pages = Array.from({ length: Math.max(1, rows.length) }, (_, i) => ({
      ...header,
      type: "page",
      entries: rows.slice(i, i + 1),
      leafId: last,
      page: {
        snapshot: "cut",
        offset: i,
        total: rows.length,
        baseId,
        next: i + 1 < rows.length ? "c" + (i + 1) : undefined,
      },
    }));
    this.next = pages.slice(1);
    return pages[0];
  }
}
it("assembles a stable branch, fetches echoes by id, and bounds subsequent reads to the unseen suffix", async () => {
  const native = new Paged();
  for (const name of ["a", "b", "c"]) native.append("user", name);
  const { connection, updates, agent } = pair(native);
  try {
    await agent.request("initialize", initialize);
    await agent.request("session/resume", { cwd, sessionId, replayFrom: { type: "start" } });
    expect(updates.map((e) => e.sessionUpdate)).toEqual([
      "user_message",
      "user_message",
      "user_message",
      "replay_complete",
      "state_update",
    ]);
    const r = await agent.request("session/prompt", text("new"));
    await vi.waitFor(() =>
      expect(updates.at(-1)).toMatchObject({ sessionUpdate: "user_message", messageId: r.messageId }),
    );
    native.finish();
    await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ state: "idle" }));
    expect(native.calls.some((c) => c.type === "read_session" && c.messageId === r.messageId)).toBe(true);
    expect(native.calls.some((c) => c.type === "read_session" && c.afterId === "entry-2")).toBe(true);
    expect(updates.filter((e) => e.sessionUpdate === "user_message")).toHaveLength(4);
  } finally {
    connection.close();
  }
});
it.each(["different", "leaf", "revision", "truncated", "loop", "gap"])(
  "fails before any partial replay on %s pages",
  async (fault) => {
    const native = new Paged();
    native.fault = fault;
    for (const value of ["a", "b", "c"]) native.append("user", value);
    const { connection, agent, updates } = pair(native);
    try {
      await agent.request("initialize", initialize);
      await expect(
        agent.request("session/resume", { cwd, sessionId, replayFrom: { type: "start" } }),
      ).rejects.toBeDefined();
      expect(updates).toEqual([]);
    } finally {
      connection.close();
    }
  },
);
