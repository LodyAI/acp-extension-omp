import { expect, it, vi } from "vitest";
import { opened, text, sessionId, cwd } from "./peer.js";
import { replayBranch } from "../../contract/v2/history.js";
const tasks = (status: string) => [
  {
    name: "Prepare",
    tasks: [
      { content: "test", status, notes: ["secret"] },
      { content: "review", status: "pending" },
    ],
  },
];
const todo = (toolCallId: string, phases: object[], op = "init") => ({
  role: "toolResult",
  toolName: "todo",
  toolCallId,
  isError: false,
  details: { op, phases, storage: "session" },
});
const entry = (id: string, parentId: string | null, message: object) => ({
  id,
  parentId,
  type: "message",
  message,
});
it("replays only committed plans on the selected branch, replaces in full and does not recycle a removed identity", () => {
  const init = entry("a", null, todo("tool1", tasks("in_progress")));
  const fork = entry("x", "a", todo("foreign", tasks("abandoned"), "drop"));
  const invalid = entry("b", "a", { ...todo("denied", [], "rm"), isError: true });
  const view = entry("c", "b", todo("read", [], "view"));
  const done = entry("d", "c", todo("tool2", tasks("completed"), "done"));
  const removed = { type: "custom", id: "e", parentId: "d", customType: "user_todo_edit", data: { phases: [] } };
  const again = entry("f", "e", todo("tool3", tasks("abandoned")));
  const updates = replayBranch({ entries: [init, fork, invalid, view, done, removed, again], leafId: "f" });
  expect(updates).toMatchObject([
    {
      sessionUpdate: "plan_update",
      plan: {
        planId: "todo:tool:tool1",
        type: "items",
        entries: [{ status: "in_progress", content: "Prepare: test", priority: "medium" }, { status: "pending" }],
      },
    },
    {
      sessionUpdate: "plan_update",
      plan: { planId: "todo:tool:tool1", entries: [{ status: "completed" }, { status: "pending" }] },
    },
    { sessionUpdate: "plan_removed", planId: "todo:tool:tool1" },
    {
      sessionUpdate: "plan_update",
      plan: { planId: "todo:tool:tool3", entries: [{ status: "cancelled" }, { status: "pending" }] },
    },
  ]);
  expect(JSON.stringify(updates)).not.toMatch(/secret|foreign/);
});

it("merges duplicate tool and edit snapshots and never treats malformed todo data as a removal", async () => {
  const { agent, native, updates, connection } = await opened();
  try {
    await agent.request("session/prompt", text("plan"));
    const msg = todo("tool1", tasks("in_progress"));
    const start = { type: "tool_execution_start", toolName: "todo", toolCallId: "tool1" };
    native.emit(start);
    native.emit({ ...start, type: "tool_execution_end", isError: false, result: { details: msg.details } });
    native.entries.push(entry("a", "entry-0", msg));
    native.emit({ type: "todo_updated", phases: msg.details.phases });
    native.emit({ type: "todo_updated", phases: "corrupt" });
    native.emit({ type: "todo_updated", phases: tasks("completed") });
    native.emit({ type: "todo_updated", phases: [{ name: "empty", tasks: [] }] });
    native.emit({ type: "todo_updated", phases: [] });
    await vi.waitFor(() => expect(updates.filter((u) => u.sessionUpdate === "plan_removed")).toHaveLength(1));
    expect(updates.filter((u) => u.sessionUpdate === "plan_update")).toHaveLength(2);
    expect(updates.at(-1)).toMatchObject({ planId: "todo:tool:tool1" });
    await agent.request("session/resume", { sessionId, cwd, replayFrom: { type: "start" } });
    expect(updates.slice(-3).map((u) => u.sessionUpdate)).toEqual([
      "plan_update",
      "replay_complete",
      "state_update",
    ]);
  } finally {
    connection.close();
  }
});
