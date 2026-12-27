import { strict as assert } from "node:assert";
import * as acp from "acp-sdk-preview/experimental/v2";
import { LODY_EXTENSION_METHODS } from "acp-extension-core";
import { z } from "zod";
import { setTimeout as delay } from "node:timers/promises";
import { bounded, type Fixture } from "./fixture.js";

const key = "ai.lody/goal";
const capability = {
  version: 1,
  actions: ["set", "pause", "resume", "clear"],
  controlActions: ["pause", "clear"],
  promptActions: ["set", "resume"],
};
const hello = {
  protocolVersion: 2,
  info: { name: "goals-test", version: "1" },
  capabilities: { _meta: { [key]: capability } },
};
const objective = "Keep the synthetic goal scoped to this session";
const snapshot = z.object({ objective: z.literal(objective), status: z.string() }).nullable();
const result = z.object({ goal: snapshot });
export async function verifyGoals({ model, cwd, cli }: Fixture, entry: string, stage: (name: string) => void) {
  let sessionId = "";
  const history: (string | null)[] = [];
  const start = model.requests;
  let idle = 0;
  const app = () =>
    acp.client().onNotification("session/update", ({ params: { update } }) => {
      if (update.sessionUpdate === "state_update" && update.state === "idle") idle++;
      if (update.sessionUpdate === "session_info_update" && update._meta && Object.hasOwn(update._meta, key)) {
        const value = snapshot.parse((update._meta as Record<string, unknown>)[key]);
        history.push(value?.status ?? null);
      }
    });
  const waitIdle = async (previous: number) => {
    const deadline = performance.now() + 10_000;
    while (idle === previous) {
      if (performance.now() >= deadline) throw new Error("Goal did not settle");
      await delay(20);
    }
  };
  const prompt = (action: "set" | "resume") => {
    const control = { action, version: 1, ...(action === "set" ? { objective } : {}) };
    return {
      sessionId,
      prompt: [{ type: "text" as const, text: "owned goal turn" }],
      idempotencyKey: "goal-" + action,
      _meta: { "ai.lody/goal_control": control, lody: { goalControl: control } },
    };
  };
  const method = LODY_EXTENSION_METHODS.sessionGoal;
  let id = "";
  stage("negotiated goal and prompt insertion");
  await cli(entry, app(), async (agent) => {
    const opened = await agent.request("initialize", hello);
    assert.deepEqual(opened.capabilities?._meta?.[key], capability);
    sessionId = (await agent.request("session/new", { cwd })).sessionId;
    await assert.rejects(agent.request(method, { sessionId, action: "set", objective }), { code: -32602 });
    const hold = model.hold();
    try {
      const receipt = await agent.request("session/prompt", prompt("set"));
      id = receipt.messageId;
      await bounded("goal turn", hold.started, 12_000);
      assert.equal(history.at(-1), "active");
      assert.equal((await agent.request("session/prompt", prompt("set"))).messageId, id);
      stage("pause goal without starting a turn");
      assert.equal(
        result.parse(await agent.request(method, { sessionId, action: "pause" })).goal?.status,
        "paused",
      );
      assert.equal(model.requests, start + 1);
      const count = idle;
      hold.release();
      await waitIdle(count);
      assert.equal(history.at(-1), "paused");
    } finally {
      hold.release();
    }
    await agent.request("session/close", { sessionId });
  });
  stage("paused goal resumes once across process restart");
  history.length = 0;
  await cli(entry, app(), async (agent) => {
    await agent.request("initialize", hello);
    await agent.request("session/resume", { cwd, sessionId, replayFrom: { type: "start" } });
    assert.equal(history.at(-1), "paused");
    assert.equal((await agent.request("session/prompt", prompt("set"))).messageId, id);
    assert.equal(model.requests, start + 1);
    const count = idle;
    await agent.request("session/prompt", prompt("resume"));
    await waitIdle(count);
    assert.equal(history.at(-1), "active");
    stage("clear goal");
    assert.equal(result.parse(await agent.request(method, { sessionId, action: "clear" })).goal, null);
    assert.equal(history.at(-1), null);
    await agent.request("session/close", { sessionId });
  });
  assert.equal(model.requests - start, 2);
  return { set: true, pause: true, resume: true, clear: true, modelRequests: 2 };
}
