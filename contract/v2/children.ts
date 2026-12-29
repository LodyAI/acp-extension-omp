import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import * as acp from "acp-sdk-preview/experimental/v2";
import { z } from "zod";
import { bounded, type Fixture } from "./fixture.js";

const hello = { protocolVersion: 2, info: { name: "child-fixture", version: "1" } };
const call = z.object({ type: z.literal("tool_call"), toolCall: z.object({ toolCallId: z.string() }) });
const activity = z.object({
  sessionUpdate: z.literal("state_update"),
  state: z.string(),
  stopReason: z.string().optional(),
  background: z.array(z.unknown()).optional(),
});
const association = z.object({
  sessionUpdate: z.literal("subagent_update"),
  sessionId: z.string().min(1),
  capabilities: z.object({ cancel: z.never().optional() }),
  state: z.object({ state: z.string() }).optional(),
});
const label = z.object({ type: z.literal("subagent"), sessionId: z.string() });
async function until(test: () => boolean) {
  const deadline = performance.now() + 20_000;
  while (!test()) {
    if (performance.now() >= deadline) throw new Error("Child deadline");
    await delay(15);
  }
}

/** One allow-once decision per isolated run, for the synthetic, tool-free task only. */
export async function verifyChildren({ model, cwd, cli }: Fixture, entry: string, stage: (name: string) => void) {
  for (const mode of ["waiting", "detached", "close"] as const) {
    let sessionId = "";
    let childId = "";
    let approved = false;
    const trace: acp.UpdateSessionNotification[] = [];
    const rootEvents = () => trace.filter((e) => e.sessionId === sessionId).map((e) => e.update);
    const active = () =>
      rootEvents().flatMap((e) => {
        const m = association.safeParse(e);
        return m.success && m.data.state?.state === "running" ? [m.data.sessionId] : [];
      });
    const childStates = () =>
      trace
        .filter((e) => e.sessionId === childId && e.update.sessionUpdate === "state_update")
        .map((e) => activity.parse(e.update));
    const events = () =>
      rootEvents().flatMap((e) => {
        const m = activity.safeParse(e);
        return m.success ? [m.data] : [];
      });
    const toolCallId = "task-probe-" + (model.requests + 1);
    const app = () =>
      acp
        .client()
        .onNotification("session/update", (ctx) => {
          trace.push(ctx.params);
        })
        .onRequest("session/request_permission", ({ params }) => {
          const parsed = call.safeParse(params.subject);
          const once = params.options.find((option) => option.kind === "allow_once");
          const owned = rootEvents().some(
            (e) => e.sessionUpdate === "tool_call_update" && e.toolCallId === toolCallId && e.name === "task",
          );
          if (
            approved ||
            !once ||
            params.sessionId !== sessionId ||
            !owned ||
            !parsed.success ||
            parsed.data.toolCall.toolCallId !== toolCallId
          )
            return { outcome: { outcome: "cancelled" as const } };
          approved = true;
          return { outcome: { outcome: "selected" as const, optionId: once.optionId } };
        });
    stage("child " + mode + " start");
    await cli(entry, app(), async (agent) => {
      await agent.request("initialize", hello);
      sessionId = (await agent.request("session/new", { cwd })).sessionId;
      const hold = model.hold(true);
      try {
        model.respondWith(mode === "waiting" ? "blocking" : "child");
        await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "local task" }] });
        await bounded("child start", hold.started, 16000);
        assert(approved);
        await until(() => active().length > 0);
        childId = active()[0];
        assert.notEqual(childId, sessionId);
        assert(!(await agent.request("session/list", { cwd })).sessions.some((s) => s.sessionId === childId));
        stage("child " + mode + " action");
        if (mode === "waiting") {
          await agent.notify("session/cancel", { sessionId });
          await bounded("waiting child abort", hold.aborted, 12_000);
          await until(() => events().at(-1)?.stopReason === "cancelled");
          assert.equal(childStates().at(-1)?.stopReason, "cancelled");
        } else {
          const listed = () =>
            events()
              .at(-1)
              ?.background?.some(
                (item) => label.safeParse(item).success && label.parse(item).sessionId === childId,
              );
          await until(() => events().at(-1)?.state === "idle" && !!listed());
          const announcement = trace.findIndex(
            (e) => e.sessionId === sessionId && e.update.sessionUpdate === "subagent_update",
          );
          assert(announcement >= 0 && trace.findIndex((e) => e.sessionId === childId) > announcement);
          if (mode === "close") {
            await agent.request("session/close", { sessionId });
            await bounded("background stop", hold.aborted, 12_000);
            return;
          }
          await agent.notify("session/cancel", { sessionId });
          const response = await agent.request("session/resume", { sessionId, cwd });
          assert(response);
          assert(listed());
          assert.equal(childStates().at(-1)?.state, "running");
          hold.release();
          await until(
            () =>
              childStates().at(-1)?.stopReason === "end_turn" &&
              events().at(-1)?.state === "idle" &&
              events().at(-1)?.background?.length === 0,
          );
          await until(() =>
            events().some(
              (e, i, all) => e.state === "running" && all.slice(0, i).some((item) => item.state === "idle"),
            ),
          );
          await until(() => events().at(-1)?.state === "idle");
        }
        await agent.request("session/close", { sessionId });
      } finally {
        hold.release();
      }
    });
    if (mode !== "close") {
      stage("child " + mode + " replay");
      const before = model.requests;
      trace.length = 0;
      await cli(entry, app(), async (agent) => {
        await agent.request("initialize", hello);
        await agent.request("session/resume", { sessionId, cwd, replayFrom: { type: "start" } });
        const markers = trace.filter((e) => e.update.sessionUpdate === "replay_complete").map((e) => e.sessionId);
        assert.deepEqual(markers, [childId, sessionId]);
        assert.equal(model.requests, before);
        assert.equal(childStates().at(-1)?.state, "unknown");
        await agent.request("session/close", { sessionId });
      });
    }
  }
  return { parentStopsWait: true, detachedSurvivesCancel: true, closeStopsDetached: true, childMarkers: true };
}
