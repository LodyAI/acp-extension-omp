import * as acp from "acp-sdk-preview/experimental/v2";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createCandidate } from "../../contract/v2/candidate.js";
import { Native, initialize } from "./peer.js";

class DirectoryPeer extends Native {
  supportsWorkspaceControls = true;
  override async request(type: string, fields: Record<string, unknown> = {}, id?: string) {
    if (type === "list_sessions" || type === "workspace_options") {
      this.calls.push({ type, ...fields });
      if (type === "list_sessions") return { cwd: this.root.cwd, sessions: [this.root] };
      return { cwd: this.root.cwd, models: [], ...(fields.sessionFile ? this.root : {}) };
    }
    const data = await super.request(type, fields, id);
    return type === "read_session" ? { ...(data as object), sessionFile: this.root.sessionFile } : data;
  }
}

async function workspace() {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "omp-cwd-"));
  const cwd = join(dir, "repo");
  const alias = join(dir, "link");
  const other = join(dir, "other");
  const missing = join(dir, "broken");
  const sessionId = join(cwd, "root.jsonl");
  const native = new DirectoryPeer();
  try {
    await mkdir(cwd);
    await mkdir(other);
    await writeFile(sessionId, "synthetic");
    const link = process.platform === "win32" ? "junction" : "dir";
    await symlink(cwd, alias, link);
    const removed = join(dir, "removed");
    await mkdir(removed);
    await symlink(removed, missing, link);
    await rm(removed, { recursive: true });
    Object.assign(native.root, { cwd, sessionFile: sessionId });
    const updates: acp.SessionUpdate[] = [];
    const peer = createCandidate(native, cwd).connectClient(
      acp.client().onNotification("session/update", ({ params }) => {
        updates.push(params.update);
      }),
    );
    await peer.agent.request("initialize", initialize);
    return {
      cwd,
      alias,
      other,
      missing,
      sessionId,
      native,
      updates,
      agent: peer.agent,
      async close() {
        peer.close();
        await rm(dir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    await rm(dir, { recursive: true, force: true });
    throw err;
  }
}

it("accepts an alias for the worker directory across list, preview, creation and both forms of resume", async () => {
  const { cwd, alias, sessionId, native, updates, agent, close } = await workspace();
  try {
    expect((await agent.request("session/list", { cwd: alias })).sessions).toEqual([{ sessionId, cwd }]);
    expect(await agent.request("session/options", { cwd: alias })).toMatchObject({ configOptions: [] });
    expect(await agent.request("session/options", { sessionId, cwd: alias })).toMatchObject({ configOptions: [] });
    expect(await agent.request("session/new", { cwd: alias })).toMatchObject({ sessionId });
    await agent.request("session/resume", { cwd: alias, sessionId, replayFrom: { type: "start" } });
    expect(native.calls.filter((c) => c.type === "switch_session")).toHaveLength(0);
    await agent.request("session/close", { sessionId });
    await agent.request("session/resume", { cwd: alias, sessionId, replayFrom: { type: "start" } });
    expect(native.calls.filter((c) => c.type === "switch_session")).toMatchObject([{ sessionPath: sessionId }]);
    expect(updates.filter((u) => u.sessionUpdate === "replay_complete")).toHaveLength(2);
    expect(native.calls.some((c) => c.cwd === alias)).toBe(false);
  } finally {
    await close();
  }
});

it("does not treat a session file alias, another workspace, or a dangling link as authority", async () => {
  const { cwd, alias, other, missing, sessionId, native, updates, agent, close } = await workspace();
  try {
    for (const directory of [other, missing]) {
      expect(await agent.request("session/list", { cwd: directory })).toEqual({ sessions: [] });
      await expect(agent.request("session/options", { cwd: directory })).rejects.toMatchObject({ code: -32602 });
      await expect(agent.request("session/options", { sessionId, cwd: directory })).rejects.toMatchObject({
        code: -32002,
      });
      await expect(agent.request("session/new", { cwd: directory })).rejects.toMatchObject({ code: -32602 });
      await expect(agent.request("session/resume", { cwd: directory, sessionId })).rejects.toMatchObject({
        code: -32002,
      });
    }
    expect(native.calls).toEqual([]);
    const fileAlias = join(alias, "root.jsonl");
    expect(await realpath(fileAlias)).toBe(await realpath(sessionId));
    await expect(agent.request("session/resume", { cwd, sessionId: fileAlias })).rejects.toMatchObject({
      code: -32002,
    });
    expect(native.calls.some((c) => c.type === "switch_session")).toBe(false);
    await agent.request("session/new", { cwd });
    const n = native.calls.length;
    await expect(
      agent.request("session/resume", { cwd: other, sessionId, replayFrom: { type: "start" } }),
    ).rejects.toMatchObject({ code: -32002 });
    expect(native.calls.length).toBe(n);
    expect(updates).toEqual([]);
    await agent.request("session/close", { sessionId });
  } finally {
    await close();
  }
});
