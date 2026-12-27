import { expect, it, vi } from "vitest";
import { replayBranch } from "../../candidate/v2/src/history.js";
import { opened, text } from "./peer.js";
import { Background } from "../../candidate/v2/src/background.js";

it("keeps a mixed task open when a detached child finishes first", () => {
  const background = new Background();
  const call = { sessionUpdate: "tool_call_update", name: "task", toolCallId: "mixed" } as const;
  const row = { toolCallId: call.toolCallId, jobId: "child", name: "task", status: "running" } as const;
  background.inline({ ...call, status: "in_progress" });
  expect(background.reconcile([row])).toEqual([]);
  expect(background.reconcile([{ ...row, status: "failed" }])).toEqual([]);
  expect(background.inline({ ...call, status: "completed" })).toMatchObject({ status: "failed" });
  expect(background.reconcile([{ ...row, status: "failed" }])).toEqual([]);
});

it("rejects a job final from another owner even if the parent tool id is reused", () => {
  const entries = [
    {
      id: "a",
      parentId: null,
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", name: "task", id: "task" }] },
    },
    {
      id: "b",
      parentId: "a",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "task",
        toolName: "task",
        isError: false,
        details: { async: { state: "running", type: "task", jobId: "a", jobIds: ["a", "b"] } },
      },
    },
    {
      id: "c",
      parentId: "b",
      type: "custom",
      customType: "job_result",
      data: {
        toolCallId: "task",
        toolName: "task",
        result: { details: { async: { state: "completed", type: "task", jobId: "other" } } },
      },
    },
  ];
  expect(() => replayBranch({ entries, leafId: "c" })).toThrow();
});

const task = { toolCallId: "multiple", toolName: "task" };
it.each(["early", "late", "foreign", "stale"])(
  "honors only the latest matching task report when its return races cancellation: %s",
  async (mode) => {
    const { native, updates, agent, connection } = await opened();
    const details = (state: string, jobId = "a") => ({
      async: { type: "task", state, jobId },
      progress: [{ id: "child", status: state === "failed" ? "aborted" : state }],
    });
    const final = details("failed", mode === "foreign" ? "elsewhere" : "a");
    const progress = (value: object) =>
      native.emit({ type: "tool_execution_update", ...task, partialResult: { details: value } });
    try {
      await agent.request("session/prompt", text("task"));
      native.emit({ type: "tool_execution_start", ...task });
      if (mode !== "late") progress(final);
      if (mode === "stale") progress(details("running"));
      native.emit({ type: "tool_execution_end", ...task, isError: false, result: { details: details("running") } });
      if (mode === "late") progress(final);
      native.jobs = [{ name: "task", jobId: "a", toolCallId: task.toolCallId, status: "failed" }];
      native.finish();
      await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ state: "idle" }));
      const terminal = updates.flatMap((e) =>
        e.sessionUpdate === "tool_call_update" && e.status !== "in_progress" ? [e.status] : [],
      );
      expect(terminal).toEqual([["early", "late"].includes(mode) ? "cancelled" : "failed"]);
    } finally {
      connection.close();
    }
  },
);
it.each(["schedule", "cancel", "wake", "woken-after-failure", "other"])(
  "correlates aggregate detached job results and original batch identities: %s",
  async (mode) => {
    const { agent, native, connection, updates } = await opened();
    const failed = mode === "schedule";
    const cancelled = mode === "cancel";
    const wake = mode === "wake" || mode === "woken-after-failure";
    const origin = { type: "task", jobId: "a", ...(wake ? { jobIds: ["a", "b"] } : {}) };
    const expected = failed ? "failed" : cancelled ? "cancelled" : "completed";
    const progress = (...states: string[]) => states.map((status, i) => ({ status, id: i ? "b" : "a" }));
    const promoted = {
      async: { ...origin, state: "running" },
      progress: progress("running", failed ? "failed" : wake ? "running" : "completed"),
    };
    const final = {
      async: {
        ...origin,
        state: failed || cancelled ? "failed" : "completed",
        ...(wake ? { jobId: "a-2", wakeOf: "a" } : mode === "other" ? { jobId: "x", state: "failed" } : {}),
      },
      progress: progress(cancelled ? "aborted" : "completed", failed ? "failed" : "completed"),
    };
    const row = { jobId: "a", toolCallId: task.toolCallId, name: "task", status: "running" };
    try {
      await agent.request("session/prompt", text("mix"));
      native.emit({ type: "tool_execution_start", ...task });
      native.emit({ type: "tool_execution_end", ...task, isError: false, result: { details: promoted } });
      native.jobs = wake ? [row, { ...row, jobId: "b" }] : [row];
      native.finish("completed", false);
      await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ state: "idle" }));
      native.emit({ type: "tool_execution_update", ...task, partialResult: { details: final } });
      native.jobs = (wake ? ["a", "b", "a-2"] : ["a"]).map((jobId) => ({
        ...row,
        jobId,
        status: cancelled ? "cancelled" : mode === "woken-after-failure" && jobId === "a" ? "failed" : "completed",
      }));
      native.emit({ type: "session_settled" });
      await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ background: [] }));
      const statuses = updates.flatMap((e) =>
        e.sessionUpdate === "tool_call_update" && e.status ? [e.status] : [],
      );
      expect(statuses).toEqual(["in_progress", expected]);
      const entries = [
        {
          id: "a",
          parentId: null,
          type: "message",
          message: { role: "assistant", content: [{ type: "toolCall", name: "task", id: task.toolCallId }] },
        },
        {
          id: "b",
          parentId: "a",
          type: "message",
          message: { role: "toolResult", ...task, isError: false, details: promoted },
        },
        {
          id: "c",
          parentId: "b",
          type: "custom",
          customType: "job_result",
          data: { ...task, result: { details: final } },
        },
      ];
      if (mode === "other") expect(() => replayBranch({ entries, leafId: "c" })).toThrow();
      else expect(replayBranch({ entries, leafId: "c" }).at(-1)).toMatchObject({ status: expected });
    } finally {
      connection.close();
    }
  },
);
const jobs = (status: string) => [{ jobId: "child", name: "task", toolCallId: task.toolCallId, status }];
const details = (state: string) => ({
  results: [{ id: "inline" }],
  async: { type: "task", jobId: "child", state },
});
const examples = [
  { isError: true, state: "running", end: "completed", expected: "failed" },
  { isError: true, state: "completed", expected: "failed" },
  { isError: false, state: "failed", expected: "failed" },
  { isError: false, state: "running", end: "failed", expected: "failed" },
  { isError: true, state: "running", end: "cancelled", expected: "failed" },
  { isError: false, state: "running", end: "completed", expected: "completed" },
];
it.each(examples)(
  "combines inline and detached task results once in live and restored output $isError/$state/$end",
  async ({ isError, state, end, expected }) => {
    const { agent, native, connection, updates } = await opened();
    const statuses = () =>
      updates.flatMap((u) => (u.sessionUpdate === "tool_call_update" && u.status ? [u.status] : []));
    try {
      await agent.request("session/prompt", text("mix"));
      native.emit({ type: "tool_execution_start", ...task });
      native.emit({ type: "tool_execution_end", ...task, isError, result: { details: details(state) } });
      native.jobs = jobs(state);
      native.finish("completed", !end);
      await vi.waitFor(() =>
        expect(
          connection.signal.aborted ||
            (updates.at(-1)?.sessionUpdate === "state_update" &&
              updates.some((e) => e.sessionUpdate === "state_update" && e.state === "idle")),
        ).toBe(true),
      );
      expect(connection.signal.aborted).toBe(false);
      if (end) {
        expect(statuses()).toEqual(["in_progress"]);
        native.jobs = jobs(end);
        native.emit({ type: "session_settled" });
      }
      await vi.waitFor(() => expect(statuses()).toEqual(["in_progress", expected]));
      const events = [
        {
          type: "message",
          message: { role: "assistant", content: [{ type: "toolCall", id: task.toolCallId, name: "task" }] },
        },
        { type: "message", message: { role: "toolResult", ...task, isError, details: details(state) } },
      ] as object[];
      if (end)
        events.push({
          type: "custom",
          customType: "job_result",
          data: { ...task, result: { details: details(end) } },
        });
      for (const sequence of end ? [events, [events[0], events[2], events[1]]] : [events]) {
        const entries = sequence.map((e, i) => ({ ...e, id: String(i), parentId: i === 0 ? null : String(i - 1) }));
        const output = replayBranch({ entries, leafId: entries.at(-1)?.id });
        expect(
          output.flatMap((u) => (u.sessionUpdate === "tool_call_update" && u.status ? [u.status] : [])),
        ).toEqual(statuses());
      }
    } finally {
      connection.close();
    }
  },
);

it("keeps ordinary contradictory results closed", () => {
  const entries = [
    {
      id: "a",
      parentId: null,
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", name: "bash", id: "shell" }] },
    },
    {
      id: "b",
      parentId: "a",
      type: "message",
      message: {
        role: "toolResult",
        toolName: "bash",
        toolCallId: "shell",
        isError: true,
        details: { async: { type: "bash", state: "running", jobId: "job" } },
      },
    },
  ];
  expect(() => replayBranch({ entries, leafId: "b" })).toThrow();
});
