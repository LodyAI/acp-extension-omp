import { expect, it } from "vitest";
import { classify, sleepApproval, counters } from "../scripts/stock-evidence.mjs";

const approval = {
  type: "extension_ui_request", id: "ask-1", toolCallId: "bash-stock-7",
  method: "select", approval: true, title: "Allow tool: bash\nCommand: sleep 0.6", options: ["Approve", "Deny"],
};

it("only allows one matching, single-use sleep approval", () => {
  expect(sleepApproval(approval, 7)).toEqual({ type: "extension_ui_response", id: "ask-1", value: "Approve" });
  for (const change of [
    { id: undefined }, { id: " " }, { method: "input" }, { approval: false },
    { options: "Always Approve" }, { options: ["Approve", "Approve"] }, { options: ["Approve for session"] },
    { toolCallId: "bash-stock-8" }, { title: approval.title + "\nother" },
  ]) expect(() => sleepApproval({ ...approval, ...change }, 7)).toThrow();
});

it("projects only numeric usage and rejects arbitrary diagnostic payloads", () => {
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  expect(counters({ ...zero, extra: "sentinel" })).toEqual({ missingFlag: null, counters: [0, 0, 0, 0], cost: null });
  for (const change of [
    { tokensMissing: "sentinel" }, { output: { secret: "sentinel" } }, { cost: { total: "sentinel" } }, { input: -1 },
  ]) expect(() => counters({ ...zero, ...change })).toThrow();
});

it("reports unobserved boundaries separately from counterexamples and never grants a cutover", () => {
  const restored = { targetEntriesAfter: 1, keyVisible: true, automaticRequests: 0, sameEntries: true };
  const sample = {
    nativeQueue: { queued: 0, usersAtAck: 3 },
    approvalAndWake: { settledAtYield: true, settled: true, atYield: 1, afterWake: 1 },
    interruptedInQueue: restored, interruptedAfterInsert: restored,
    sameKey: { requests: 1, uniqueEntries: 1 }, unkeyed: { reusedWireId: false },
    commandAndMeter: { localRename: false, missing: { missingFlag: true }, zero: { missingFlag: false } },
  };
  const clean = classify(sample);
  expect(clean).toMatchObject({ decision: "unverified", findings: [], exitCode: 3 });
  expect(clean.unverified).toContain("background-wake");
  const fail = classify({ ...sample, nativeQueue: { queued: 2, usersAtAck: 1 } });
  expect(fail).toMatchObject({ decision: "blocked", findings: ["ack-before-insertion"], exitCode: 2 });
  const notMeasured = { counters: [5, 7, 0, 0], missingFlag: null, cost: null };
  const ambiguous = classify({
    ...sample,
    sameKey: { uniqueEntries: 2, requests: 2, callsPerPass: [2, 0], addedPerPass: [2, 0] },
    commandAndMeter: { missing: notMeasured, zero: notMeasured },
  });
  expect(ambiguous.findings).toEqual([]);
  const measured = { ...notMeasured, counters: [0, 0, 0, 0] };
  const observed = classify({
    ...sample,
    sameKey: { uniqueEntries: 2, requests: 2, callsPerPass: [1, 1], addedPerPass: [1, 1] },
    commandAndMeter: { missing: measured, zero: measured },
  });
  expect(observed.findings).toEqual(["key-passthrough-executed-twice", "missing-usage-indistinguishable"]);
});
