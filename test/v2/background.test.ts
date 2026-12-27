import { expect, it } from "vitest";
import { Background, terminalIdFor } from "../../candidate/v2/src/background.js";
import { replayBranch } from "../../candidate/v2/src/history.js";

it("does not expose command-derived job IDs in live terminals, inventories or replay", () => {
  const bg = new Background();
  const start = { name: "bash" as const, toolCallId: "shell", status: "running" as const, process: true };
  const rows = ["printf-privatecanary", "cat-privatecanary.txt"].map((jobId) => ({ ...start, jobId }));
  const frames = bg.reconcile(rows);
  const ids = frames.flatMap((u) => (u.sessionUpdate === "terminal_update" ? [u.terminalId] : []));
  expect(new Set(ids).size).toBe(2);
  expect(bg.inventory).toEqual(ids.map((terminalId) => ({ type: "terminal", terminalId })));
  const history = replayBranch({
    leafId: "b",
    entries: [
      {
        type: "message",
        id: "a",
        parentId: null,
        message: { role: "assistant", content: [{ type: "toolCall", id: start.toolCallId, name: start.name }] },
      },
      {
        type: "message",
        id: "b",
        parentId: "a",
        message: {
          role: "toolResult",
          toolCallId: start.toolCallId,
          toolName: start.name,
          isError: false,
          details: { async: { state: "running", type: "bash", jobId: rows[0].jobId } },
        },
      },
    ],
  });
  expect(history).toContainEqual({ sessionUpdate: "terminal_update", terminalId: ids[0] });
  expect(JSON.stringify([frames, bg.inventory, history])).not.toMatch(/privatecanary|printf|cat-private/);
});

it("does not settle a shared call when one of its detached children finishes and another is active", () => {
  const jobs = new Background();
  const a = { name: "task" as const, toolCallId: "shared", jobId: "a", status: "running" as const };
  const b = { ...a, jobId: "b" };
  expect(jobs.reconcile([a, b])).toHaveLength(1);
  expect(jobs.inventory).toEqual([{ type: "tool_call", toolCallId: "shared" }]);
  expect(jobs.reconcile([{ ...a, status: "failed" }, b])).toEqual([]);
  expect(jobs.reconcile(undefined)).toEqual([]);
  expect(jobs.inventory).toBeUndefined();
  expect(jobs.reconcile([{ ...b, status: "completed" }])).toEqual([
    { sessionUpdate: "tool_call_update", toolCallId: "shared", status: "failed" },
  ]);
  expect(jobs.inventory).toEqual([]);
  expect(
    jobs.reconcile([
      { ...a, status: "failed" },
      { ...b, status: "completed" },
    ]),
  ).toEqual([]);
});

it("uses a complete supplied list, including all siblings at first observation, and preserves missing jobs as unknown", () => {
  const inventory = new Background();
  const a = { name: "task" as const, toolCallId: "both", jobId: "a", status: "running" as const };
  const b = { ...a, jobId: "b" };
  inventory.promote("a", "both");
  expect(inventory.reconcile([{ ...a, status: "completed" }, b])).toEqual([]);
  expect(inventory.reconcile([])).toEqual([]);
  expect(inventory.inventory).toBeUndefined();
  expect(inventory.reconcile([{ ...b, status: "cancelled" }])).toMatchObject([{ status: "cancelled" }]);
  expect(inventory.inventory).toEqual([]);
});

it("rejects inconsistent ownership or different native operations under one call id", () => {
  const a = { name: "task" as const, toolCallId: "shared", jobId: "a", status: "running" as const };
  for (const rows of [
    [a, a],
    [a, { ...a, jobId: "another", name: "bash" as const }],
  ]) {
    expect(() => new Background().reconcile(rows)).toThrow();
  }
});
it("checks tool kind across subsequent snapshots even if a job id is stable", () => {
  const bg = new Background();
  const job = { toolCallId: "a", jobId: "a", name: "eval", status: "running" } as const;
  bg.reconcile([job]);
  expect(() => bg.reconcile([{ ...job, name: "task", status: "completed" }])).toThrow();
});

it("publishes a terminal before listing, keeps it until proven exit, never lists the owning shell twice", () => {
  const jobs = new Background();
  const shell = {
    name: "bash" as const,
    toolCallId: "call",
    jobId: "j",
    status: "running" as const,
    process: true,
  };
  const terminalId = terminalIdFor("call", "j");
  jobs.promote("j", "call");
  const emitted = jobs.reconcile([shell]);
  expect(emitted).toMatchObject([
    { sessionUpdate: "terminal_update", terminalId },
    { sessionUpdate: "tool_call_update", toolCallId: "call", content: [{ type: "terminal", terminalId }] },
  ]);
  expect(jobs.inventory).toEqual([{ type: "terminal", terminalId }]);
  expect(jobs.reconcile([{ ...shell, status: "cancelled" }])).toEqual([]);
  expect(jobs.inventory).toEqual([{ type: "terminal", terminalId }]);
  expect(jobs.reconcile([{ ...shell, status: "cancelled", exitStatus: {} }])).toEqual([
    { sessionUpdate: "terminal_update", terminalId, exitStatus: {} },
    { sessionUpdate: "tool_call_update", toolCallId: "call", status: "cancelled" },
  ]);
  expect(jobs.inventory).toEqual([]);
});

it("requires native process proof, preserves failure codes and omits command and output", () => {
  const inventory = new Background();
  const bash = { name: "bash" as const, toolCallId: "two", jobId: "j2", status: "running" as const };
  inventory.reconcile([bash]);
  expect(inventory.inventory).toBeUndefined();
  const raw = { ...bash, process: true, command: "secret", output: "private" };
  const all = [
    ...inventory.reconcile([raw]),
    ...inventory.reconcile([{ ...raw, status: "failed", exitStatus: { exitCode: 4 } }]),
  ];
  expect(all.at(-2)).toMatchObject({ sessionUpdate: "terminal_update", exitStatus: { exitCode: 4 } });
  expect(JSON.stringify(all)).not.toMatch(/secret|private/);
});
