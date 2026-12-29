import { realpath, stat } from "node:fs/promises";
import assert from "node:assert/strict";
import { live } from "./live.js";
import { disconnects } from "./disconnect.js";
import { sep } from "node:path";
import { z } from "zod";
import { isolated, type Fixture } from "./fixture.js";
import type { Frame } from "./frames.js";
import { CommandRejected } from "./rpc.js";

const state = z.object({
  sessionFile: z.string().min(1),
  sessionId: z.string().min(1),
  model: z.object({ provider: z.literal("probe"), id: z.literal("probe-model") }),
  queuedMessages: z.object({ followUp: z.array(z.string()) }).optional(),
});
const history = z.object({
  entries: z.array(
    z.object({
      id: z.string(),
      type: z.string(),
      message: z.object({ role: z.string() }).optional(),
    }),
  ),
  leafId: z.string().nullable(),
});

let phase = "startup";

async function observe({ home, model, run }: Fixture) {
  const results = new Map<string, PromiseWithResolvers<Frame>>();
  const userIds: unknown[] = [];
  const watch = (frame: Frame) => {
    if (frame.type === "prompt_result" && typeof frame.id === "string") results.get(frame.id)?.resolve(frame);
    if (frame.type === "message_end" && (frame.message as { role?: string })?.role === "user")
      userIds.push(frame.messageId);
  };
  const terminal = (id: string) => {
    const result = Promise.withResolvers<Frame>();
    results.set(id, result);
    return result.promise;
  };
  return run(watch, async (rpc) => {
    phase = "new_session";
    await rpc.request("new_session");
    phase = "initial state";
    const initial = state.parse(await rpc.request("get_state"));
    if (!initial.sessionFile.startsWith(home + sep)) throw new Error("Session outside fixture");
    const persistedAtNew = await stat(initial.sessionFile).then(
      (file) => file.isFile() && file.size > 0,
      () => false,
    );
    phase = "hold";
    const hold = model.hold();
    const first = terminal("first");
    await rpc.request("prompt", { message: "hold" }, "first");
    phase = "model stream";
    await hold.started;
    phase = "busy history page";
    const busyPageRefused = await rpc.request("get_messages_page", { limit: 1 }).then(
      () => false,
      (error) => {
        if (error instanceof CommandRejected && error.code === "session_busy") return true;
        throw error;
      },
    );
    phase = "concurrent enqueue";
    const followUp = { message: "identical", streamingBehavior: "followUp" };
    const second = terminal("second");
    const third = terminal("third");
    await Promise.all([rpc.request("prompt", followUp, "second"), rpc.request("prompt", followUp, "third")]);
    phase = "queued state";
    const queued = state.parse(await rpc.request("get_state"));
    phase = "history before withdrawal";
    const before = history.parse(await rpc.request("get_entries"));
    phase = "withdraw";
    const withdrawn = await rpc.request("abort_and_restore_queue");
    phase = "wait for prompt results";
    const outcomes = await Promise.all([first, second, third]);
    await hold.aborted;
    phase = "readback";
    const after = history.parse(await rpc.request("get_entries"));
    const unchanged = state.parse(await rpc.request("get_state")).sessionFile === initial.sessionFile;
    const persisted = unchanged && (await realpath(initial.sessionFile)).startsWith(home + sep);
    phase = "queue counts";
    return {
      supportsReceipts: rpc.supportsReceipts,
      supportsCatalog: rpc.supportsCatalog,
      supportsBinding: rpc.supportsBinding,
      persistedAtNew,
      persisted,
      busyPageRefused,
      followUpsAtAck: queued.queuedMessages?.followUp.length,
      userEntriesAtAck: before.entries.filter((entry) => entry.message?.role === "user").length,
      withdrawn: z.object({ followUp: z.array(z.unknown()) }).parse(withdrawn).followUp.length,
      aborted: outcomes.map((frame) => frame.status === "aborted"),
      userEntriesAfterStop: after.entries.filter((entry) => entry.message?.role === "user").length,
      userMessages: userIds.length,
      modelRequests: model.requests,
    };
  });
}

async function observeRestart({ run, model }: Fixture) {
  const baseline = model.requests;
  let file = "";
  let localRename = false;
  let renameRequests = 0;
  const wireIds: string[] = [];
  let durableIds: string[] = [];
  for (const restart of [false, true]) {
    const terminal = Promise.withResolvers<Frame>();
    const watch = (event: Frame) => {
      if (event.type === "prompt_result" && event.id === "copy") terminal.resolve(event);
      if (
        event.type === "message_end" &&
        typeof event.messageId === "string" &&
        (event.message as { role?: string } | undefined)?.role === "user"
      )
        wireIds.push(event.messageId);
    };
    await run(watch, async (rpc) => {
      phase = "reopen exact file";
      if (restart) await rpc.request("switch_session", { sessionPath: file });
      else await rpc.request("new_session");
      const current = state.parse(await rpc.request("get_state"));
      if (!restart) file = current.sessionFile;
      assert(current.sessionFile === file);
      phase = "same input after restart";
      await rpc.request("prompt", { message: "same" }, "copy");
      assert.equal((await terminal.promise).status, "completed");
      const before = history.parse(await rpc.request("get_entries"));
      const ids = before.entries.filter((item) => item.message?.role === "user").map((entry) => entry.id);
      assert.deepEqual(ids.slice(0, durableIds.length), durableIds);
      assert.equal(ids.length, durableIds.length + 1);
      durableIds = ids;
      if (restart) {
        phase = "native slash routing";
        const beforeRename = model.requests;
        const ack = z
          .object({ agentInvoked: z.boolean() })
          .parse(await rpc.request("prompt", { message: "/rename synthetic" }, "rename"));
        const renamed = z.object({ sessionName: z.string().optional() }).parse(await rpc.request("get_state"));
        const after = history.parse(await rpc.request("get_entries"));
        renameRequests = model.requests - beforeRename;
        localRename =
          !ack.agentInvoked &&
          renamed.sessionName === "synthetic" &&
          after.entries.filter((item) => item.message?.role === "user").length === ids.length;
      }
    });
  }
  assert.equal(wireIds.length, 2);
  assert.equal(new Set(durableIds).size, 2);
  return {
    durableUsers: durableIds.length,
    processMessageIdReused: wireIds[0] === wireIds[1],
    localRenameWithoutInsertion: localRename,
    renameRequests,
    modelRequests: model.requests - baseline,
  };
}

try {
  const requireCandidate = process.argv[2] === "--require-candidate";
  const binary = process.argv[requireCandidate ? 3 : 2];
  if (!binary) throw new Error("Pass an OMP binary");
  const report = await isolated(binary, async (fixture) => {
    const queue = await observe(fixture);
    assert(queue.persistedAtNew && queue.persisted);
    assert.equal(queue.followUpsAtAck, 2);
    assert.equal(queue.userEntriesAtAck, 1);
    assert.equal(queue.withdrawn, 2);
    assert.deepEqual(queue.aborted, [true, true, true]);
    assert.equal(queue.userEntriesAfterStop, 1);
    assert.equal(queue.userMessages, 1);
    assert.equal(queue.modelRequests, 1);
    const restart = await observeRestart(fixture);
    phase = "native capabilities";
    const supported = queue.supportsReceipts && queue.supportsCatalog && queue.supportsBinding;
    const stage = (name: string) => {
      phase = name;
    };
    const candidate = supported
      ? {
          ...(await live(fixture, stage)),
          loss: await disconnects(fixture, stage),
        }
      : "blocked";
    return { version: fixture.version, sha256: fixture.sha256, queue, restart, candidate };
  });
  console.log(JSON.stringify(report, null, 2));
  if (requireCandidate && report.candidate === "blocked") process.exitCode = 2;
} catch (error) {
  const detail =
    error instanceof z.ZodError
      ? "unexpected native shape"
      : error instanceof assert.AssertionError
        ? "assertion"
        : error instanceof Error && error.message.endsWith(" timed out")
          ? "timeout"
          : "request failed";
  console.error("OMP v2 probe failed", phase, detail);
  process.exitCode = 1;
}
