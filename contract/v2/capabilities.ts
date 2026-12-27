import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { sep } from "node:path";
import * as acp from "acp-sdk-preview/experimental/v2";
import { z } from "zod";
import { isolated, type Fixture } from "./fixture.js";
import { verifyChildren } from "./children.js";
import { verifyActions } from "./actions.js";
import { verifyModes } from "./modes.js";
import { verifyGoals } from "./goals.js";

const types = (input: unknown) =>
  z
    .array(z.object({ type: z.string() }))
    .parse(input)
    .map((item) => item.type);
const image = {
  type: "image" as const,
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
};
const text = (text: string) => ({ type: "text" as const, text });
const link = { type: "resource_link" as const, uri: "file:///never-dereference", name: "fixture-link" };
const modelOption = (value: string) => ({ configId: "model", type: "id" as const, value: "probe/" + value });
const vision = modelOption("probe-vision");
const base = modelOption("probe-model");
const hello = { protocolVersion: 2, info: { name: "isolated-client", version: "1" } };
const readModel = (result: acp.SessionOptionsResponse) =>
  z.object({ configId: z.literal("model"), currentValue: z.string() }).parse(result.configOptions?.[0])
    .currentValue;
const digest = async (file: string) =>
  createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
let stage = "startup";
async function until(check: () => boolean) {
  const deadline = performance.now() + 20_000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error("Event deadline");
    await delay(15);
  }
}

async function verify(fixture: Fixture, entry: string, mode: string) {
  const { cli, cwd, model, home } = fixture;
  const updates: acp.SessionUpdate[] = [];
  const decisions: acp.CreateElicitationRequest[] = [];
  const app = () =>
    acp
      .client()
      .onNotification("session/update", ({ params }) => {
        updates.push(params.update);
      })
      .onRequest("elicitation/create", ({ params }) => {
        decisions.push(params);
        const schema = z.object({
          mode: z.literal("form"),
          toolCallId: z.string().startsWith("ask-probe-"),
          sessionId: z.literal(sessionId),
          message: z.literal("Color?"),
          requestedSchema: z.object({
            properties: z.object({ answer: z.object({ enum: z.tuple([z.literal("Red"), z.literal("Green")]) }) }),
          }),
        });
        if (!schema.safeParse(params).success) return { action: "cancel" as const };
        return { action: "accept" as const, content: { answer: "Green" } };
      });
  const idle = () =>
    updates.filter((event) => event.sessionUpdate === "state_update" && event.state === "idle").length;
  let sessionId = "";
  stage = "CLI initialize";
  const supported = await cli(entry, app(), async (agent) => {
    const result = await agent.request("initialize", hello).catch((error) => {
      if (error.code !== -32603) throw error;
      return undefined;
    });
    if (!result) {
      await assert.rejects(agent.request("session/list", {}), { code: -32600 });
      assert.equal(model.requests, 0);
      return false;
    }
    if (mode === "expect-blocked") throw new Error("Unexpectedly accepted a blocked version");
    assert.equal(result.protocolVersion, 2);
    assert.equal(result.info?.name, "acp-extension-omp");
    const caps = result.capabilities?.session;
    assert(caps?.options && caps.title && caps.prompt?.image);
    assert(!caps.mcp && !Object.hasOwn(caps, "fork"));
    stage = "non-mutating discovery";
    assert.deepEqual((await agent.request("session/list", { cwd })).sessions, []);
    const options = await agent.request("session/options", { cwd });
    assert.equal(readModel(options), base.value);
    assert.deepEqual((await agent.request("session/list", { cwd })).sessions, []);
    assert.equal(updates.length, 0);
    stage = "MCP and setup rejection";
    for (const server of [
      {
        type: "http" as const,
        name: "denied",
        url: "http://127.0.0.1:1/private",
        headers: [{ name: "Authorization", value: "synthetic" }],
      },
      { type: "stdio" as const, name: "denied", command: "denied", args: [], env: [] },
    ]) {
      await assert.rejects(agent.request("session/new", { cwd, mcpServers: [server] }), { code: -32602 });
    }
    await assert.rejects(agent.request("session/new", { cwd, configOptions: [base, vision] }), { code: -32602 });
    assert.deepEqual((await agent.request("session/list", { cwd })).sessions, []);
    stage = "activation";
    const opened = await agent.request("session/new", {
      cwd,
      configOptions: [modelOption("removed")],
      _meta: { model: vision.value },
    });
    assert.equal(readModel(opened), base.value);
    sessionId = opened.sessionId;
    assert(sessionId.startsWith(home + sep));
    stage = "active title";
    assert.deepEqual(await agent.request("session/set_title", { sessionId, title: "  Active   root  " }), {
      title: "Active root",
    });
    assert.deepEqual(updates.at(-1), { sessionUpdate: "session_info_update", title: "Active root" });
    if (mode !== "smoke") {
      stage = "text only model rejects image";
      await assert.rejects(agent.request("session/prompt", { sessionId, prompt: [image] }), { code: -32602 });
      assert.equal(model.requests, 0);
      stage = "model change under active foreground";
      const hold = model.hold();
      const before = idle();
      const receipt = await agent.request("session/prompt", { sessionId, prompt: [text("first turn")] });
      assert(receipt.messageId);
      await hold.started;
      const switched = await agent.request("session/set_config_option", { sessionId, ...vision });
      assert.equal(readModel(switched), vision.value);
      assert.equal(idle(), before);
      hold.release();
      await until(() => idle() === before + 1);
      assert.equal(model.received[0]?.model, "probe-model");
      stage = "image only";
      for (const mixed of [false, true]) {
        if (mixed) stage = "image link and caption";
        const index = idle();
        const prompt = mixed ? [text("fixture-caption"), image, link] : [image];
        const answer = await agent.request("session/prompt", { sessionId, prompt });
        await until(() => idle() === index + 1);
        assert.deepEqual(model.received.at(-1), {
          model: "probe-vision",
          images: 1,
          label: mixed,
          visibleLink: mixed,
        });
        const echo = updates.find(
          (event) => event.sessionUpdate === "user_message" && event.messageId === answer.messageId,
        );
        assert(echo?.sessionUpdate === "user_message");
        assert.deepEqual(
          types(echo.content),
          prompt.map((b) => b.type),
        );
      }
      assert.equal(model.requests, 3);
    }
    stage = "close and inactive title";
    await agent.request("session/close", { sessionId });
    const count = updates.length;
    assert.deepEqual(await agent.request("session/set_title", { sessionId, title: "Offline" }), {
      title: "Offline",
    });
    const fileBefore = await digest(sessionId);
    const actual = await agent.request("session/options", { cwd, sessionId });
    assert.equal(readModel(actual), mode === "smoke" ? base.value : vision.value);
    assert.equal(await digest(sessionId), fileBefore);
    assert.equal(updates.length, count);
    const roots = (await agent.request("session/list", { cwd })).sessions;
    assert.equal(roots.length, 1);
    assert.equal(roots[0].sessionId, sessionId);
    assert.equal(roots[0].title, "Offline");
    return true;
  });
  if (!supported) {
    stage = "verify missing native prerequisites";
    const prerequisites = await fixture.run(
      () => {},
      async (rpc) => ({
        insertion: rpc.supportsReceipts,
        catalog: rpc.supportsCatalog,
        binding: rpc.supportsBinding,
      }),
    );
    assert(!Object.values(prerequisites).every(Boolean));
    assert.equal(model.requests, 0);
    return { supported: false, blocked: "missing native contract", prerequisites, modelRequests: model.requests };
  }
  stage = "cold resume and config";
  updates.length = 0;
  await cli(entry, app(), async (agent) => {
    await agent.request("initialize", hello);
    const previous = model.requests;
    const root = await agent.request("session/resume", {
      sessionId,
      cwd,
      configOptions: [base],
      replayFrom: { type: "start" },
    });
    assert.equal(readModel(root), base.value);
    assert.equal(updates.filter((e) => e.sessionUpdate === "replay_complete").length, 1);
    assert.equal(updates.filter((e) => e.sessionUpdate === "config_option_update").length, 0);
    assert.equal(model.requests, previous);
    if (mode !== "smoke") {
      const users = updates.flatMap((e) => (e.sessionUpdate === "user_message" ? [types(e.content)] : []));
      assert.deepEqual(users, [["text"], ["image"], ["text", "image", "resource_link"]]);
      stage = "confirmed resumed model";
      const before = idle();
      await agent.request("session/prompt", { sessionId, prompt: [text("after resume")] });
      await until(() => idle() === before + 1);
      assert.equal(model.received.at(-1)?.model, "probe-model");
      assert.equal(
        model.requests,
        previous + 1,
        "A text model must not silently call a second provider on historical images",
      );
    }
    await agent.request("session/close", { sessionId });
  });
  if (mode === "full") {
    stage = "native ask and todo tools";
    updates.length = 0;
    const interactive = { ...hello, capabilities: { elicitation: { form: {} } } };
    let planId = "";
    const turn = async (agent: acp.ClientContext, action: "question" | "plan" | "advance" | "remove") => {
      stage = "native " + action;
      const count = idle();
      model.respondWith(action);
      const receipt = await agent.request("session/prompt", { sessionId, prompt: [text("exercise " + action)] });
      assert(receipt.messageId);
      await until(() => idle() === count + 1);
      assert.equal(Reflect.get(updates.at(-1)!, "stopReason"), "end_turn");
    };
    await cli(entry, app(), async (agent) => {
      stage = "enable forms on the second initialize";
      await agent.request("initialize", hello);
      await agent.request("initialize", interactive);
      sessionId = (await agent.request("session/new", { cwd })).sessionId;
      const beforeAsk = model.requests;
      await turn(agent, "question");
      assert.equal(model.askTools[beforeAsk], true);
      assert.equal(decisions.length, 1);
      assert(model.answerObserved);
      const states = updates.flatMap((e) => (e.sessionUpdate === "state_update" ? [e.state] : []));
      assert.deepEqual(states, ["running", "requires_action", "running", "idle"]);
      await turn(agent, "plan");
      await turn(agent, "advance");
      const plans = updates.flatMap((event) => (event.sessionUpdate === "plan_update" ? [event.plan] : []));
      const schema = z.object({
        type: z.literal("items"),
        planId: z.string().min(1),
        entries: z.array(z.object({ status: z.string() })),
      });
      assert.equal(plans.length, 2);
      const [first, second] = plans.map((plan) => schema.parse(plan));
      planId = first.planId;
      assert.equal(second.planId, planId);
      assert.deepEqual(
        first.entries.map((item) => item.status),
        ["in_progress", "pending"],
      );
      assert.deepEqual(
        second.entries.map((item) => item.status),
        ["completed", "in_progress"],
      );
      await agent.request("session/close", { sessionId });
    });
    stage = "replay plan with stable id";
    updates.length = 0;
    await cli(entry, app(), async (agent) => {
      await agent.request("initialize", interactive);
      await agent.request("initialize", hello);
      const before = model.requests;
      await agent.request("session/resume", { sessionId, cwd, replayFrom: { type: "start" } });
      assert.equal(model.requests, before);
      const plans = updates.flatMap((event) => (event.sessionUpdate === "plan_update" ? [event.plan] : []));
      assert.deepEqual(
        plans.map((plan) => z.object({ planId: z.string() }).parse(plan).planId),
        [planId, planId],
      );
      assert.equal(decisions.length, 1);
      await turn(agent, "remove");
      assert.equal(model.askTools[before], false);
      assert.deepEqual(
        updates.filter((e) => e.sessionUpdate === "plan_removed"),
        [{ sessionUpdate: "plan_removed", planId }],
      );
      await agent.request("session/close", { sessionId });
    });
  }
  const actions =
    mode === "full"
      ? await verifyActions(fixture, entry, (name) => {
          stage = name;
        })
      : undefined;
  const modes =
    mode === "full"
      ? await verifyModes(fixture, entry, (name) => {
          stage = name;
        })
      : undefined;
  const goals =
    mode === "full"
      ? await verifyGoals(fixture, entry, (name) => {
          stage = name;
        })
      : undefined;
  const children =
    mode === "full"
      ? await verifyChildren(fixture, entry, (name) => {
          stage = name;
        })
      : undefined;
  return {
    supported: true,
    mode,
    modelRequests: model.requests,
    restored: true,
    offlineTitle: true,
    discoveryPure: true,
    mcpRejected: true,
    ...(mode === "full"
      ? { question: true, planReplay: true, planRemoval: true, children, goals, modes, actions }
      : {}),
  };
}

try {
  const [binary, entry, mode = "full"] = process.argv.slice(2);
  if (!binary || !entry || !["smoke", "full", "expect-blocked"].includes(mode))
    throw new Error("Invalid arguments");
  const report = await isolated(binary, async (fixture) => ({
    version: fixture.version,
    sha256: fixture.sha256,
    entry: await digest(entry),
    ...(await verify(fixture, entry, mode)),
  }));
  console.log(JSON.stringify(report, null, 2));
  if (report.supported === (mode === "expect-blocked")) process.exitCode = 2;
} catch (error) {
  const detail =
    error instanceof assert.AssertionError
      ? "assertion"
      : error instanceof acp.RequestError
        ? "ACP " + error.code
        : error instanceof Error && error.message.endsWith("timed out")
          ? "timeout"
          : "request failed";
  console.error("V2 capability check failed", stage, detail);
  process.exitCode = 1;
}
