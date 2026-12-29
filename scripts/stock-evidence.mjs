import assert from "node:assert/strict";

// A malformed dialog must never produce a reply, even if it looks like approval.
export function sleepApproval(frame, sequence) {
  assert(frame.type === "extension_ui_request" && frame.method === "select" && frame.approval === true);
  assert(typeof frame.id === "string" && frame.id.trim() !== "");
  assert(frame.toolCallId === "bash-stock-" + sequence && frame.title === "Allow tool: bash\nCommand: sleep 0.6");
  assert(Array.isArray(frame.options) && frame.options.every((option) => typeof option === "string")
    && frame.options.filter((option) => option === "Approve").length === 1);
  return { type: "extension_ui_response", id: frame.id, value: "Approve" };
}

export function counters(usage) {
  const values = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite];
  assert(values.every((value) => Number.isSafeInteger(value) && value >= 0));
  const cost = usage.cost?.total ?? null;
  assert(cost === null || (Number.isFinite(cost) && cost >= 0));
  assert(usage.tokensMissing === undefined || typeof usage.tokensMissing === "boolean");
  return { missingFlag: usage.tokensMissing ?? null, counters: values, cost };
}

export function classify(report) {
  const findings = [];
  const unverified = [
    "authorized-catalog", "atomic-live-replay", "descendant-close", "lody-v2-clients", "daily-accounting",
  ];
  const { nativeQueue, approvalAndWake: wake, interruptedInQueue, interruptedAfterInsert, sameKey } = report;
  if (nativeQueue.queued > 0 && nativeQueue.usersAtAck < 3) findings.push("ack-before-insertion");
  if (wake.settledAtYield || !wake.settled || wake.atYield >= wake.afterWake) unverified.push("background-wake");
  if (interruptedInQueue.targetEntriesBefore !== 0 || interruptedInQueue.queued !== 1) unverified.push("before-insert");
  if (interruptedAfterInsert.targetEntriesBefore !== 1) unverified.push("after-insert");
  if (interruptedAfterInsert.targetEntriesAfter === 1 && !interruptedAfterInsert.keyVisible) {
    findings.push("no-recoverable-key-in-entries");
  }
  const onceEach = (values) => values?.length === 2 && values.every((v) => v === 1);
  if (sameKey.uniqueEntries === 2 && onceEach(sameKey.callsPerPass) && onceEach(sameKey.addedPerPass)) {
    findings.push("key-passthrough-executed-twice");
  } else unverified.push("key-passthrough");
  if ([interruptedInQueue, interruptedAfterInsert].some((sample) =>
    !sample.sameEntries || sample.automaticRequests !== 0)) findings.push("unexpected-restart-effect");
  if (report.unkeyed.reusedWireId) findings.push("wire-id-reused");
  if (report.commandAndMeter.localRename) findings.push("native-command-interpreted");
  const { missing, zero } = report.commandAndMeter;
  if (zero.counters?.length === 4 && zero.counters.every((n) => n === 0)
    && JSON.stringify(missing) === JSON.stringify(zero)) {
    findings.push("missing-usage-indistinguishable");
  }
  // Native experiments cannot certify the clients or the ledger.
  return { findings, unverified, decision: findings.length ? "blocked" : "unverified", exitCode: findings.length ? 2 : 3 };
}
