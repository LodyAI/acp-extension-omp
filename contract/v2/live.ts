import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import * as acp from "acp-sdk-preview/experimental/v2";
import { LODY_EXTENSION_METHODS } from "acp-extension-core";
import { z } from "zod";
import { createCandidate } from "./candidate.js";
import { type Fixture } from "./fixture.js";
import type { Frame } from "./frames.js";

const timedUsage = z.object({
  _meta: z.object({
    lody: z.object({
      completedAtMs: z.number().int().positive(),
      usageScopeId: z.string(),
      usageOperationId: z.string(),
    }),
  }),
  usage: z.object({ outputTokens: z.number(), reasoningOutputTokens: z.number().optional() }),
  modelUsage: z.record(z.string(), z.object({ inputTokens: z.number() })),
});

async function waitFor(test: () => boolean) {
  const deadline = performance.now() + 12_000;
  while (!test()) {
    if (performance.now() > deadline) throw new Error("Missing candidate event");
    await delay(10);
  }
}

/** SDK-to-SDK, real native subprocess. Each run owns a fresh connection and closes before the next. */
export async function live(fixture: Fixture, stage: (name: string) => void) {
  const { cwd, model, run } = fixture;
  const baseline = model.requests;
  let sessionId = "";
  let messageId = "";
  let firstScope = "";
  let replyId: string | undefined;
  const prompt = (value: string, key?: string) => ({
    sessionId,
    prompt: [{ type: "text" as const, text: value }],
    idempotencyKey: key,
  });
  for (const restart of [false, true]) {
    let emit: (frame: Frame) => void = () => {};
    await run(
      (frame) => emit(frame),
      async (rpc) => {
        const candidate = createCandidate(rpc, cwd);
        let backgroundTrial = false;
        let fixtureTool: string | undefined;
        emit = (frame) => {
          const native = frame.event as Frame | undefined;
          if (
            backgroundTrial &&
            native?.type === "tool_execution_start" &&
            native.toolName === "bash" &&
            typeof native.toolCallId === "string" &&
            native.toolCallId.startsWith("bash-probe-") &&
            z.object({ command: z.literal("sleep 0.6"), timeout: z.literal(1) }).safeParse(native.args).success
          ) {
            fixtureTool = native.toolCallId;
          }
          candidate.event(frame);
        };
        const events: acp.SessionUpdate[] = [];
        const samples: z.infer<typeof timedUsage>[] = [];
        const order: string[] = [];
        const permission = Promise.withResolvers<acp.RequestPermissionRequest>();
        const withdrawn = Promise.withResolvers<void>();
        const connection = candidate.connectClient(
          acp
            .client()
            .onRequest("session/request_permission", async ({ params, signal }) => {
              if (backgroundTrial) {
                // This isolated model authors one harmless timer. No other tool, action or remembered grant.
                const once = params.options.find((option) => option.kind === "allow_once");
                if (
                  once &&
                  fixtureTool &&
                  params.sessionId === sessionId &&
                  params.title.includes("sleep 0.6") &&
                  params.subject?.type === "tool_call" &&
                  z.object({ toolCallId: z.literal(fixtureTool) }).safeParse(params.subject.toolCall).success
                ) {
                  return { outcome: { outcome: "selected", optionId: once.optionId } };
                }
                return { outcome: { outcome: "cancelled" } };
              }
              signal.addEventListener("abort", () => withdrawn.resolve(), { once: true });
              permission.resolve(params);
              await withdrawn.promise;
              return { outcome: { outcome: "cancelled" } };
            })
            .onNotification("session/update", ({ params: { update } }) => {
              events.push(update);
              order.push(update.sessionUpdate === "state_update" ? String(update.state) : update.sessionUpdate);
            })
            .onNotification(LODY_EXTENSION_METHODS.sessionUsageUpdate, timedUsage, ({ params }) => {
              samples.push(params);
              order.push("usage");
            }),
        );
        const { agent } = connection;
        const idleCount = () => order.filter((s) => s === "idle").length;
        try {
          stage("candidate initialize");
          const init = await agent.request("initialize", {
            protocolVersion: 2,
            info: { name: "fixture", version: "1" },
            capabilities: { _meta: { "ai.lody/usage": { version: 1, completionTime: 1 } } },
          });
          assert.equal(init.protocolVersion, 2);
          if (restart) {
            stage("restart replay");
            await agent.request("session/resume", { cwd, sessionId, replayFrom: { type: "start" } });
            assert.equal(events.filter((e) => e.sessionUpdate === "replay_complete").length, 1);
            assert.equal(
              events.filter((e) => e.sessionUpdate === "user_message" && e.messageId === messageId).length,
              1,
            );
            assert(
              events.some(
                (e) =>
                  e.sessionUpdate === "user_message" &&
                  Array.isArray(e.content) &&
                  e.content.some((b) => b.type === "resource_link"),
              ),
            );
            assert.equal(samples.length, 0);
            assert(events.some((e) => e.sessionUpdate === "agent_message" && e.messageId === replyId));
            assert.equal(order.at(-1), "idle");
            stage("restart keyed retry");
            const again = await agent.request("session/prompt", prompt("/rename literal", "once"));
            assert.equal(again.messageId, messageId);
            assert.equal(model.requests - baseline, 2);
            stage("restart new turn");
            const fresh = await agent.request("session/prompt", prompt("/rename literal"));
            assert.notEqual(fresh.messageId, messageId);
            await waitFor(() => idleCount() === 2);
            assert.equal(samples.length, 1);
            assert.notEqual(samples[0]._meta.lody.usageScopeId, firstScope);
            assert.equal(samples[0].modelUsage["probe/probe-model"].inputTokens, 10);
            assert.deepEqual(samples[0].usage, { outputTokens: 3, reasoningOutputTokens: 2 });
            stage("concurrent identical text");
            const twins = await Promise.all([
              agent.request("session/prompt", prompt("same")),
              agent.request("session/prompt", prompt("same")),
            ]);
            assert.notEqual(twins[0].messageId, twins[1].messageId);
            await waitFor(() => idleCount() === 4);
            for (const twin of twins) {
              assert.equal(
                events.filter((e) => e.sessionUpdate === "user_message" && e.messageId === twin.messageId).length,
                1,
              );
            }
            stage("permission and cancellation");
            model.respondWith("approval");
            await agent.request("session/prompt", prompt("approval"));
            const request = await permission.promise;
            assert.equal(request.subject?.type, "tool_call");
            assert.equal(order.at(-1), "requires_action");
            assert.deepEqual(
              request.options.map((o) => o.kind),
              ["allow_once", "reject_once"],
            );
            const pending = assert.rejects(agent.request("session/prompt", prompt("earlier")), { code: -32800 });
            await agent.notify("session/cancel", { sessionId });
            await Promise.all([pending, withdrawn.promise]);
            await waitFor(() => idleCount() === 5);
            assert.equal(Reflect.get(events.at(-1)!, "stopReason"), "cancelled");
            assert.equal(model.requests - baseline, 6);
            stage("provider rejection after insertion");
            model.respondWith("error");
            const failed = await agent.request("session/prompt", prompt("native error"));
            assert(failed.messageId);
            await waitFor(() => idleCount() === 6);
            assert.equal(Reflect.get(events.at(-1)!, "stopReason"), "error");
            stage("background wake");
            backgroundTrial = true;
            model.respondWith("background");
            const start = events.length;
            await agent.request("session/prompt", prompt("timer"));
            await waitFor(() => idleCount() >= 8);
            const wake = events.slice(start);
            assert(fixtureTool);
            const firstIdle = wake.findIndex((e) => e.sessionUpdate === "state_update" && e.state === "idle");
            assert(firstIdle > 0);
            const [{ terminalId }] = z
              .tuple([z.object({ type: z.literal("terminal"), terminalId: z.string().min(1) })])
              .parse(Reflect.get(wake[firstIdle], "background"));
            assert(
              wake
                .slice(0, firstIdle)
                .some((e) => e.sessionUpdate === "terminal_update" && e.terminalId === terminalId && !e.exitStatus),
            );
            assert(
              wake
                .slice(0, firstIdle)
                .some(
                  (e) =>
                    e.sessionUpdate === "tool_call_update" &&
                    e.toolCallId === fixtureTool &&
                    Array.isArray(e.content) &&
                    e.content.some((c) => c.type === "terminal" && c.terminalId === terminalId),
                ),
            );
            assert(
              wake
                .slice(0, firstIdle)
                .some(
                  (e) =>
                    e.sessionUpdate === "tool_call_update" &&
                    e.toolCallId === fixtureTool &&
                    e.status === "in_progress",
                ),
            );
            const later = wake.slice(firstIdle + 1);
            const exit = later.findIndex(
              (e) =>
                e.sessionUpdate === "terminal_update" &&
                e.terminalId === terminalId &&
                z.object({ exitCode: z.literal(0) }).safeParse(e.exitStatus).success,
            );
            assert(
              exit >= 0 &&
                exit <
                  later.findIndex(
                    (e) =>
                      e.sessionUpdate === "state_update" && Array.isArray(e.background) && !e.background.length,
                  ),
            );
            assert(
              later.some(
                (e) =>
                  e.sessionUpdate === "tool_call_update" &&
                  e.toolCallId === fixtureTool &&
                  e.status === "completed",
              ),
            );
            assert(later.some((e) => e.sessionUpdate === "state_update" && e.state === "running"));
            assert.deepEqual(Reflect.get(later.at(-1)!, "background"), []);
            await waitFor(() => candidate.current?.settled === true);
          } else {
            stage("candidate new and catalog");
            sessionId = (await agent.request("session/new", { cwd })).sessionId;
            stage("candidate list");
            assert((await agent.request("session/list", { cwd })).sessions.some((s) => s.sessionId === sessionId));
            stage("candidate foreign resume");
            await assert.rejects(agent.request("session/resume", { cwd, sessionId: sessionId + ".other" }), {
              code: -32002,
            });
            stage("literal admission");
            const hold = model.hold();
            const input = prompt("/rename literal", "once");
            const [one, two] = await Promise.all([
              agent.request("session/prompt", input),
              agent.request("session/prompt", input),
            ]);
            assert.equal(one.messageId, two.messageId);
            messageId = one.messageId;
            await hold.started;
            assert.equal(idleCount(), 0);
            stage("partial text before idle");
            await waitFor(() => order.includes("agent_message_chunk"));
            stage("active replay");
            await agent.request("session/resume", { cwd, sessionId, replayFrom: { type: "start" } });
            assert(order.includes("replay_complete"));
            assert.equal(order.at(-1), "running");
            stage("withdraw and send after cancel");
            const early = Promise.allSettled(
              ["a", "b"].map((key) => agent.request("session/prompt", prompt("same", key))),
            );
            await agent.notify("session/cancel", { sessionId });
            const after = agent.request("session/prompt", {
              sessionId,
              prompt: [
                { type: "text", text: "link" },
                { type: "resource_link", uri: "file:///synthetic-unread", name: "example" },
              ],
            });
            for (const result of await early) {
              assert(result.status === "rejected" && result.reason.code === -32800);
            }
            await hold.aborted;
            await after;
            await waitFor(() => idleCount() === 2);
            assert.equal(model.requests - baseline, 2);
            const idle = events.filter((e) => e.sessionUpdate === "state_update" && e.state === "idle");
            assert.equal(Reflect.get(idle[0], "stopReason"), "cancelled");
            assert.equal(Reflect.get(idle[1], "stopReason"), "end_turn");
            // The held response sent text but never returned a usage frame.
            // Only the subsequent complete operation is an accounting row.
            assert.equal(samples.length, 1);
            assert.equal(candidate.current?.usage.incomplete, true);
            assert(order.lastIndexOf("running") > order.indexOf("idle"));
            const chunks = events
              .slice(order.lastIndexOf("running") + 1)
              .flatMap((e) =>
                e.sessionUpdate === "agent_message_chunk" && e.content && typeof e.content === "object" ? [e] : [],
              );
            assert(chunks.length > 0);
            replyId = z.string().min(1).parse(chunks[0].messageId);
            assert(chunks.every((e) => e.messageId === replyId));
            assert.equal(chunks.map((e) => Reflect.get(e.content as object, "text")).join(""), "synthetic answer");
            assert(order.lastIndexOf("agent_message_chunk") < order.lastIndexOf("idle"));
            assert(order.lastIndexOf("usage") > order.lastIndexOf("running"));
            assert(order.lastIndexOf("usage") < order.lastIndexOf("idle"));
            firstScope = samples.at(-1)!._meta.lody.usageScopeId;
          }
          stage("candidate close");
          const before = await agent.request("session/list", { cwd });
          await agent.request("session/close", { sessionId });
          assert.deepEqual(await agent.request("session/list", { cwd }), before);
          await assert.rejects(agent.request("session/prompt", prompt("closed")), { code: -32002 });
        } finally {
          connection.close();
        }
      },
    );
  }
  assert.equal(model.requests - baseline, 10);
  return {
    restarts: 1,
    modelRequests: 10,
    unmeteredAbortOmitted: true,
    retries: 2,
    withdrawn: 3,
    activeReplay: true,
    scopeRotated: true,
    backgroundWake: true,
    permissionStopped: true,
    postInsertionError: true,
    distinctUnkeyed: true,
  };
}
