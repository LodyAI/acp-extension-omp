import assert from "node:assert/strict";
import { platform, arch, release } from "node:os";
import { withStockRuntime } from "./stock-runtime.mjs";
import { SerialProbe } from "./stock-queue.mjs";
import { counters, classify, sleepApproval } from "./stock-evidence.mjs";

// A synthetic marker, never added to the text. The ordinary RPC prompt does
// not specify this field. Test direct passthrough, not an ACP v2 session.
const key = "stock-probe-key-25";

async function history(rpc) {
  const { entries } = await rpc.request("get_entries");
  const users = entries.filter((entry) => entry.message?.role === "user");
  const ids = users.map((entry) => entry.id);
  assert(ids.every((id) => typeof id === "string" && id.length));
  return { ids, keyVisible: JSON.stringify(entries).includes(key) };
}

async function send(peer, id, message, fields) {
  const turn = peer.prompt(id, message, fields);
  await turn.ack;
  const terminal = await turn.terminal;
  assert(typeof terminal.sessionSettled === "boolean");
  await turn.quiet;
  return terminal;
}

async function nativeQueue({ run, open, model }) {
  return run(async (peer) => {
    const { rpc } = peer;
    const file = await open(rpc);
    const start = model.count;
    const stream = model.hold();
    const front = peer.prompt("front", "hold");
    await front.ack;
    await stream.started;
    const pair = ["b", "c"].map((id) => peer.prompt(id, "identical", { streamingBehavior: "followUp" }));
    await Promise.all(pair.map((turn) => turn.ack));
    const state = await rpc.request("get_state");
    assert(state.sessionFile === file.sessionFile);
    const before = await history(rpc);
    assert(Array.isArray(state.queuedMessages.followUp));
    const withdrawn = await rpc.request("abort_and_restore_queue");
    const results = await Promise.all([front, ...pair].map((turn) => turn.terminal));
    await stream.closed;
    assert(results.every((r) => r.status === "aborted"));
    const after = await history(rpc);
    assert(Array.isArray(withdrawn.followUp) && withdrawn.followUp.length === state.queuedMessages.followUp.length);
    assert(after.ids.length === before.ids.length && before.ids.every((id, i) => id === after.ids[i]));
    assert(model.count - start === 1);
    const counts = { acknowledged: pair.length, queued: state.queuedMessages.followUp.length,
      usersAtAck: before.ids.length, withdrawn: withdrawn.followUp.length, usersAfterStop: after.ids.length,
      requests: model.count - start };
    assert((await send(peer, "fresh", "fresh")).status === "completed");
    return { ...counts, requestsWithFreshTurn: model.count - start };
  });
}

// Interrupt exactly our own test group, then read the same file without
// retrying. A deliberate duplicate in a separate clean case follows below.
async function interrupt({ model, run, open }, queued) {
  let file;
  let occupied = [];
  const before = await run(async ({ rpc, prompt }) => {
    file = await open(rpc);
    const stream = model.hold();
    if (queued) {
      await prompt("occupy", "hold").ack;
      await stream.started;
      occupied = (await history(rpc)).ids;
      assert(occupied.length === 1);
    }
    const turn = prompt("target", "identical", {
      idempotencyKey: key, ...(queued ? { streamingBehavior: "followUp" } : {}),
    });
    await turn.ack;
    await stream.started;
    const state = await rpc.request("get_state");
    const seen = await history(rpc);
    assert(state.sessionFile === file.sessionFile && Array.isArray(state.queuedMessages.followUp));
    return { queueLength: state.queuedMessages.followUp.length, ...seen };
  }, { crash: true });
  const requests = model.count;
  const after = await run(async ({ rpc }) => {
    await open(rpc, file);
    return history(rpc);
  });
  assert(occupied.every((id) => before.ids.includes(id) && after.ids.includes(id)));
  return { acknowledged: true, queued: before.queueLength,
    targetEntriesBefore: before.ids.length - occupied.length, targetEntriesAfter: after.ids.length - occupied.length,
    sameEntries: before.ids.length === after.ids.length && before.ids.every((id, i) => id === after.ids[i]),
    keyVisible: after.keyVisible, automaticRequests: model.count - requests };
}

async function repeat({ model, run, open }, withKey) {
  const start = model.count;
  const callsPerPass = [];
  const addedPerPass = [];
  let file, first, firstWireId;
  for (const pass of [1, 2]) {
    const result = await run(async (peer) => {
      const { rpc, event } = peer;
      file = await open(rpc, file);
      const before = await history(rpc);
      if (pass === 1) assert(before.ids.length === 0);
      else assert(first && before.ids.length === 1 && before.ids[0] === first);
      const calls = model.count;
      const user = event("message_end", undefined, (frame) => frame.message?.role === "user");
      const response = await send(peer, "copy-" + pass, "identical", withKey ? { idempotencyKey: key } : {});
      assert(response.status === "completed");
      const after = await history(rpc);
      assert(before.ids.every((id, i) => after.ids[i] === id));
      const added = after.ids.length - before.ids.length;
      callsPerPass.push(model.count - calls);
      addedPerPass.push(added);
      if (pass === 1 || !withKey) assert(added === 1 && model.count === calls + 1);
      const wireId = added ? (await user).messageId : null;
      if (added) assert(typeof wireId === "string" && wireId);
      if (pass === 1) {
        first = after.ids[0];
        firstWireId = wireId;
      }
      return { users: after.ids.length, uniqueEntries: new Set(after.ids).size, keyVisible: after.keyVisible,
        reusedWireId: firstWireId === wireId, restoredKeyVisible: before.keyVisible, requests: model.count - start,
        callsPerPass, addedPerPass };
    });
    if (pass === 2) return result;
  }
}

async function serial({ model, run, open }) {
  return run(async (peer) => {
    const { rpc } = peer;
    const { sessionFile } = await open(rpc);
    const start = model.count;
    let id = 0;
    const lane = new SerialProbe(sessionFile, (message) => send(peer, "serial-" + ++id, message),
      () => rpc.request("abort"));
    try {
      const stream = model.hold();
      const first = lane.submit(sessionFile, "hold");
      // Observe a failure even if it precedes the first streamed byte.
      await Promise.race([stream.started, first.then(() => { throw new Error("Early terminal"); })]);
      const submit = () => lane.submit(sessionFile, "identical");
      const stale = Promise.allSettled([submit(), submit()]);
      const waiting = (await rpc.request("get_state")).queuedMessages.followUp.length;
      const stopping = lane.cancel(sessionFile);
      const fresh = Promise.all([submit(), submit()]);
      const [cancelled, previous, , delivered] = await Promise.all([first, stale, stopping, fresh]);
      await stream.closed;
      const rows = await history(rpc);
      assert((await rpc.request("get_state")).sessionFile === sessionFile);
      assert(waiting === 0 && cancelled.status === "aborted" && rows.ids.length === 3 && new Set(rows.ids).size === 3);
      assert(previous.every((t) => t.status === "rejected" && t.reason.code === -32800));
      assert(delivered.every((t) => t.status === "completed") && model.count - start === 3);
      return { waitingInOMP: waiting, cancellation: cancelled.status,
        withdrawn: previous.length, freshCompletions: delivered.length,
        users: rows.ids.length, requests: model.count - start };
    } finally {
      lane.close();
    }
  });
}

async function approvalAndWake({ model, run, open }) {
  return run(async (peer) => {
    const { rpc, event } = peer;
    await open(rpc);
    const start = model.count;
    const ask = event("extension_ui_request", undefined, (f) => f.method === "select");
    model.requestApproval();
    const pending = peer.prompt("permission", "fixture");
    await pending.ack;
    const dialog = await ask;
    assert(dialog.approval && dialog.toolCallId === "bash-stock-" + (start + 1));
    await rpc.request("abort");
    assert((await pending.terminal).status === "aborted");
    assert((await send(peer, "next", "after stop")).status === "completed");

    // Only this synthetic, single-use sleep may run in the disposable workspace.
    const before = model.count;
    const request = event("extension_ui_request", undefined, (f) => f.method === "select");
    model.requestBackground();
    const background = peer.prompt("background", "fixture");
    await background.ack;
    const approval = await request;
    await rpc.send(sleepApproval(approval, before + 1));
    const yielded = await background.terminal;
    assert(yielded.status === "completed" && typeof yielded.sessionSettled === "boolean");
    const atYield = model.count - before;
    await background.quiet;
    const state = await rpc.request("get_state");
    assert(typeof state.isSettled === "boolean");
    return { cancelledDuringApproval: true, continued: true, settledAtYield: yielded.sessionSettled,
      atYield, afterWake: model.count - before, settled: state.isSettled };
  });
}

async function commandAndMeter({ model, run, open }) {
  return run(async (peer) => {
    const { rpc, event } = peer;
    await open(rpc);
    async function measure(omit) {
      const start = model.count;
      const omissions = model.omissions;
      if (omit) model.omitUsage();
      const end = event("message_end", undefined, (frame) => frame.message?.role === "assistant");
      assert((await send(peer, omit ? "missing" : "zero", "measure")).status === "completed");
      const { usage } = (await end).message;
      assert(model.count === start + 1 && model.omissions === omissions + Number(omit));
      const sample = counters(usage);
      if (!omit) assert(sample.counters.every((n) => n === 0));
      return sample;
    }
    const missing = await measure(true);
    const zero = await measure(false);
    const before = await history(rpc);
    const local = await peer.prompt("rename", "/rename local-probe").ack;
    const state = await rpc.request("get_state");
    return { missing, zero, localRename: local.agentInvoked === false && state.sessionName === "local-probe",
      addedUsers: (await history(rpc)).ids.length - before.ids.length };
  });
}

let phase = "setup";
try {
  const report = await withStockRuntime(process.argv[2], async (fixture) => {
    const result = { version: fixture.version, sha256: fixture.sha256, profile: fixture.profile,
      node: process.version, os: [platform(), release(), arch()].join("/") };
    for (const [name, scenario] of Object.entries({
      nativeQueue, serial, approvalAndWake,
      interruptedInQueue: (f) => interrupt(f, true), interruptedAfterInsert: (f) => interrupt(f, false),
      unkeyed: (f) => repeat(f, false), sameKey: (f) => repeat(f, true), commandAndMeter,
    })) {
      phase = name;
      result[name] = await scenario(fixture);
    }
    return result;
  });
  const decision = classify(report);
  console.log(JSON.stringify({ ...report, ...decision }, null, 2));
  process.exitCode = decision.exitCode;
} catch {
  console.error("Stock RPC observation failed at " + phase);
  process.exitCode = 1;
}
