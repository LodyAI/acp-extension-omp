import * as acp from "acp-sdk-preview/experimental/v2";
import { expect, it, vi } from "vitest";
import { join } from "node:path";
import { createCandidate } from "../../contract/v2/candidate.js";
import { Native, cwd, sessionId, text, initialize } from "./peer.js";
import type { Frame } from "../../contract/v2/frames.js";
const file = join(cwd, "child.jsonl");
const child = {
  id: "probe",
  sessionFile: file,
  ownerSessionId: "native",
  parentToolCallId: "spawn",
  agent: "task",
  detached: true,
  status: "started",
};
const finish = { ...child, status: "completed" };
it("observes a kept-alive child waking inside the same parent call, ignores duplicate edges and late terminals", async () => {
  const { native, updates, connection, emit } = await setup();
  try {
    native.jobs = [{ jobId: "probe", toolCallId: "spawn", name: "task", status: "running" }];
    const first = { ...child, run: 1 },
      next = { ...child, run: 2 };
    emit(first);
    emit({ ...first, status: "completed" });
    emit(first);
    emit(next);
    emit(next);
    emit({ ...first, status: "aborted" });
    emit({ ...next, status: "failed" });
    emit(next);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const events = updates.flatMap((e) =>
      e.sessionId === file && e.update.sessionUpdate === "state_update" ? [e.update] : [],
    );
    expect(events).toMatchObject([
      { state: "running" },
      { state: "idle", stopReason: "end_turn" },
      { state: "running" },
      { state: "idle", stopReason: "error" },
    ]);
    expect(updates.filter((e) => e.update.sessionUpdate === "subagent_update")).toHaveLength(4);
  } finally {
    connection.close();
  }
});
it("rejects old child terminals crossing a running wake snapshot", async () => {
  const { native, agent, updates, connection, emit } = await setup();
  try {
    native.jobs = [{ jobId: "probe", toolCallId: "spawn", name: "task", status: "running" }];
    emit({ ...child, run: 1 });
    native.children = [{ ...child, run: 2 }];
    await agent.request("session/resume", { sessionId, cwd, replayFrom: { type: "start" } });
    updates.length = 0;
    emit({ ...finish, run: 1 });
    emit({ ...child, run: 2, status: "failed" });
    await vi.waitFor(() => expect(updates.some((e) => e.sessionId === file)).toBe(true));
    expect(updates.filter((e) => e.sessionId === file)).toMatchObject([
      { update: { state: "idle", stopReason: "error" } },
    ]);
  } finally {
    connection.close();
  }
});
class Tree extends Native {
  supportsWorkspaceChildren = true;
  children: object[] = [];
  override async request(type: string, fields: Record<string, unknown> = {}, id?: string): Promise<unknown> {
    if (type === "set_subagent_subscription") {
      this.calls.push({ type, ...fields });
      return { level: fields.level };
    }
    const response = await super.request(type, fields, id);
    return type === "read_session" ? { ...(response as object), children: this.children } : response;
  }
}
async function setup() {
  const native = new Tree();
  const candidate = createCandidate(native, cwd);
  const updates: acp.UpdateSessionNotification[] = [];
  const connection = candidate.connectClient(
    acp.client().onNotification("session/update", (ctx) => {
      updates.push(ctx.params);
    }),
  );
  const { agent } = connection;
  native.emit = (event) =>
    candidate.event({
      ...native.root,
      bindingId: native.bindingId,
      type: "session_event",
      event,
      jobs: native.jobs,
      leafId: native.entries.at(-1)?.id ?? null,
    });
  const emit = (value: object) => native.emit({ type: "workspace_child", child: value });
  await agent.request("initialize", initialize);
  await agent.request("session/new", { cwd });
  return { native, agent, updates, connection, emit, candidate };
}

it("publishes only proven direct children, announces before listing, never hard-kills a child on cancel", async () => {
  const { native, agent, updates, connection, emit } = await setup();
  try {
    expect(native.calls).toContainEqual({ type: "set_subagent_subscription", level: "progress" });
    await agent.request("session/prompt", text("task"));
    native.emit({ type: "subagent_lifecycle", payload: child });
    emit({ ...child, ownerSessionId: "other" });
    emit({ ...child, sessionFile: sessionId });
    native.jobs = [{ jobId: "probe", toolCallId: "spawn", name: "task", status: "running" }];
    emit(child);
    emit(child);
    await vi.waitFor(() =>
      expect(updates.some((e) => e.sessionId === file && e.update.sessionUpdate === "state_update")).toBe(true),
    );
    native.finish("completed", false);
    await vi.waitFor(() =>
      expect(updates.at(-1)?.update).toMatchObject({
        state: "idle",
        background: [
          { type: "tool_call", toolCallId: "spawn" },
          { type: "subagent", sessionId: file },
        ],
      }),
    );
    const associated = updates.filter((e) => e.update.sessionUpdate === "subagent_update");
    expect(associated).toHaveLength(1);
    expect(associated[0]).toMatchObject({
      sessionId,
      update: { sessionId: file, capabilities: {}, state: { state: "running" } },
    });
    expect(associated[0]?.update).not.toHaveProperty("capabilities.cancel");
    await agent.notify("session/cancel", { sessionId: file });
    await agent.notify("session/cancel", { sessionId });
    await expect(agent.request("session/close", { sessionId: file })).rejects.toMatchObject({ code: -32602 });
    expect(native.calls.some((c) => c.type === "cancel_subagent" || c.type === "abort")).toBe(false);
    native.jobs = [{ jobId: "probe", toolCallId: "spawn", name: "task", status: "completed" }];
    emit(finish);
    emit(finish);
    await vi.waitFor(() => expect(updates.at(-1)?.update).toMatchObject({ state: "idle", background: [] }));
    expect(updates.filter((e) => e.sessionId === file)).toMatchObject([
      { update: { state: "running" } },
      { update: { state: "idle", stopReason: "end_turn" } },
    ]);
  } finally {
    connection.close();
  }
});

for (const replay of [false, true])
  for (const [status, stopReason] of [
    ["completed", "end_turn"],
    ["failed", "error"],
    ["aborted", "cancelled"],
  ] as const) {
    it("retains a bound child " + status + " during resume (replay=" + replay + ")", async () => {
      const { native, agent, updates, connection, emit } = await setup();
      const gate = Promise.withResolvers<void>();
      try {
        native.jobs = [{ jobId: "probe", toolCallId: "spawn", name: "task", status: "running" }];
        emit(child);
        await vi.waitFor(() =>
          expect(
            updates.some(
              (u) =>
                u.sessionId === file && u.update.sessionUpdate === "state_update" && u.update.state === "running",
            ),
          ).toBe(true),
        );
        updates.length = 0;
        const before = native.calls.length;
        native.beforeList = gate.promise;
        const resuming = agent.request("session/resume", {
          sessionId,
          cwd,
          ...(replay ? { replayFrom: { type: "start" as const } } : {}),
        });
        await vi.waitFor(() =>
          expect(native.calls.slice(before).some((c) => c.type === "list_sessions")).toBe(true),
        );
        native.entries = [child, { ...child, status }].map((data, i) => ({
          type: "custom",
          id: "child-" + i,
          customType: "rpc_child_state",
          parentId: i ? "child-0" : null,
          data,
        }));
        native.jobs = [
          {
            jobId: "probe",
            toolCallId: "spawn",
            name: "task",
            status: status === "aborted" ? "cancelled" : status,
          },
        ];
        emit({ ...child, status });
        gate.resolve();
        await resuming;
        emit({ ...child, status });
        const terminal = () =>
          updates.filter(
            (u) => u.sessionId === file && u.update.sessionUpdate === "state_update" && u.update.state === "idle",
          );
        await vi.waitFor(() => expect(terminal()).toHaveLength(1));
        expect(terminal()[0].update).toMatchObject({ stopReason });
        updates.length = 0;
        await agent.request("session/resume", { sessionId, cwd, replayFrom: { type: "start" } });
        expect(terminal()).toHaveLength(1);
        expect(terminal()[0].update).toMatchObject({ stopReason });
        expect(
          updates.filter((u) => u.sessionId === file && u.update.sessionUpdate === "replay_complete"),
        ).toHaveLength(1);
      } finally {
        gate.resolve();
        connection.close();
      }
    });
  }

it("replays a child exactly once per file, handles reuse, ignores stale ends and refreshes only observed current state", async () => {
  const { native, agent, updates, connection, emit } = await setup();
  try {
    const next = { ...child, parentToolCallId: "second" };
    const rows = [child, finish, next];
    native.entries = rows.map((data, index): Frame => ({
      type: "custom",
      customType: "rpc_child_state",
      id: "e" + index,
      parentId: index ? "e" + (index - 1) : null,
      data,
    }));
    native.children = [next];
    native.jobs = [{ jobId: "probe", toolCallId: "second", name: "task", status: "running" }];
    await agent.request("session/resume", { sessionId, cwd, replayFrom: { type: "start" } });
    const markers = updates.filter((e) => e.update.sessionUpdate === "replay_complete");
    expect(markers.map((e) => e.sessionId)).toEqual([file, sessionId]);
    expect(updates[0]).toMatchObject({ sessionId, update: { sessionUpdate: "subagent_update", sessionId: file } });
    expect(updates.at(-1)?.update).toMatchObject({
      state: "idle",
      background: expect.arrayContaining([{ type: "subagent", sessionId: file }]),
    });
    const before = updates.length;
    emit(finish);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(updates.length).toBe(before);
    native.children = [];
    native.jobs = undefined;
    updates.length = 0;
    await agent.request("session/resume", { sessionId, cwd, replayFrom: { type: "start" } });
    expect(
      updates.some(
        (e) => e.sessionId === file && e.update.sessionUpdate === "state_update" && e.update.state === "unknown",
      ),
    ).toBe(true);
    expect(updates.at(-1)?.update).not.toHaveProperty("background");
  } finally {
    connection.close();
  }
});
