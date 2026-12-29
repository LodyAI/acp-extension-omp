import assert from "node:assert/strict";
import * as acp from "acp-sdk-preview/experimental/v2";
import { LODY_EXTENSION_METHODS } from "acp-extension-core";
import { z } from "zod";
import { bounded, type Fixture } from "./fixture.js";
import type { Frame } from "./frames.js";

const identity = z.object({ sessionFile: z.string().min(1), sessionId: z.string().min(1) });
const history = z.object({
  entries: z.array(z.object({ id: z.string().min(1), message: z.object({ role: z.string() }).optional() })),
  leafId: z.string().min(1),
});
const cut = z.object({ tree: z.array(z.unknown()).min(1), leafId: z.string().min(1) });
const notCancelled = z.object({ cancelled: z.literal(false) });

/** Separate worker for an experiment that deliberately moves a leaf and creates a native file.
 * Nothing here is a callable ACP control. No builtin command is sent as prompt text. */
export async function verifyModes(
  { cwd, model, run, cli }: Fixture,
  entry: string,
  stage: (label: string) => void,
) {
  stage("disabled ACP methods");
  const before = model.requests;
  await cli(entry, acp.client(), async (agent) => {
    const init = await agent.request("initialize", {
      protocolVersion: 2,
      info: { name: "negative-fixture", version: "1" },
    });
    const features = init.capabilities?._meta ?? {};
    for (const key of [
      "ai.lody/steering",
      "ai.lody/goal",
      "ai.lody/fork_at_turn",
      "ai.lody/subagent",
      "ai.lody/task",
      "ai.lody/plan_mode",
      "ai.lody/loop",
      "ai.lody/advisor",
    ])
      assert(!Object.hasOwn(features, key));
    const roots = (await agent.request("session/list", { cwd })).sessions.map((item) => item.sessionId);
    const opened = await agent.request("session/new", { cwd });
    const { sessionId } = opened;
    assert.equal(opened.availableCommands?.length ?? 0, 0);
    await assert.rejects(agent.request("session/delete", { sessionId }), { code: -32601 });
    await assert.rejects(agent.request("terminal/cancel", { sessionId, terminalId: "not-advertised" }), {
      code: -32601,
    });
    await assert.rejects(agent.request("tool_call/cancel", { sessionId, toolCallId: "not-advertised" }), {
      code: -32601,
    });
    for (const method of [
      "session/fork",
      "session/load",
      LODY_EXTENSION_METHODS.sessionGoal,
      LODY_EXTENSION_METHODS.sessionSteer,
      "_lody/session/loop",
      "_lody/session/advisor",
      "_lody/session/navigate_tree",
      "_lody/session/plan_mode",
    ] as const) {
      stage("disabled " + method);
      await assert.rejects(agent.request(method, { sessionId, action: "pause" }), { code: -32601 });
    }
    stage("resume rejects MCP without activating or replacing the root");
    await agent.request("session/close", { sessionId });
    await assert.rejects(
      agent.request("session/resume", {
        cwd,
        sessionId,
        mcpServers: [{ type: "stdio", name: "blocked", command: "not-run", args: [], env: [] }],
      }),
      { code: -32602 },
    );
    const after = (await agent.request("session/list", { cwd })).sessions.map((item) => item.sessionId);
    assert.deepEqual(after.sort(), [...roots, sessionId].sort());
  });
  assert.equal(model.requests, before);
  let terminal = Promise.withResolvers<Frame>();
  let seq = 0;
  const onFrame = (f: Frame) => {
    if (f.type === "prompt_result" && f.id === "probe-mode-" + seq) terminal.resolve(f);
  };
  await run(onFrame, async (rpc) => {
    stage("advisor and loop inventory");
    notCancelled.parse(await rpc.request("new_session"));
    const state = await rpc.request("get_state");
    const original = identity.parse(state);
    z.object({ advisorEnabled: z.boolean(), advisors: z.array(z.unknown()), loop: z.unknown() }).parse(state);
    assert(Object.hasOwn(state as object, "loop"));
    const { commands } = z
      .object({ commands: z.array(z.object({ name: z.string(), source: z.string() })) })
      .parse(await rpc.request("get_available_commands"));
    for (const name of ["advisor", "loop"])
      assert(commands.some((item) => item.name === name && item.source === "builtin"));
    const send = async (message: string) => {
      terminal = Promise.withResolvers<Frame>();
      await rpc.request("prompt", { message }, "probe-mode-" + ++seq);
    };
    stage("native tree and navigation");
    for (const message of ["one", "two"]) {
      await send(message);
      assert.equal((await bounded("native turn", terminal.promise)).status, "completed");
    }
    const rows = history.parse(await rpc.request("get_entries"));
    const tree = cut.parse(await rpc.request("get_tree"));
    assert.equal(rows.leafId, tree.leafId);
    const target = rows.entries.find((e) => e.message?.role === "assistant");
    assert(target && target.id !== tree.leafId);
    notCancelled.parse(await rpc.request("navigate_tree", { entryId: target.id, summarize: false }));
    assert.equal(cut.parse(await rpc.request("get_tree")).leafId, target.id);
    assert.deepEqual(identity.parse(await rpc.request("get_state")), original);
    stage("native fork, separate file");
    notCancelled.parse(await rpc.request("fork"));
    const clone = identity.parse(await rpc.request("get_state"));
    assert.notEqual(clone.sessionFile, original.sessionFile);
    assert.notEqual(clone.sessionId, original.sessionId);
    stage("steering acknowledgement is revocable");
    const hold = model.hold();
    try {
      await send("held native turn");
      await bounded("turn started", hold.started);
      await rpc.request("steer", { message: "withdrawn" });
      const queued = z
        .object({ queuedMessages: z.object({ steering: z.array(z.string()) }) })
        .parse(await rpc.request("get_state"));
      assert.deepEqual(queued.queuedMessages.steering, ["withdrawn"]);
      const restored = z
        .object({ steering: z.array(z.object({ text: z.string() })) })
        .parse(await rpc.request("abort_and_restore_queue"));
      assert.deepEqual(restored.steering, [{ text: "withdrawn" }]);
      await bounded("held turn aborted", hold.aborted);
      assert.equal((await bounded("cancel receipt", terminal.promise)).status, "aborted");
    } finally {
      hold.release();
    }
  });
  assert.equal(model.requests - before, 3);
  return {
    nativeTree: true,
    navigationPreservedIdentity: true,
    nativeForkChangedFile: true,
    steeringWithdrawn: 1,
    unsupportedControlsRejected: true,
  };
}
