import assert from "node:assert/strict";
import * as acp from "acp-sdk-preview/experimental/v2";
import { z } from "zod";
import { createCandidate } from "./candidate.js";
import type { Fixture } from "./fixture.js";
import type { Frame } from "./frames.js";

const hello = { protocolVersion: 2, info: { name: "loss-fixture", version: "1" } };
const receipt = z.object({ result: z.object({ messageId: z.string().min(1) }) });

/** Drop the ACP response after a real journal insertion. A second request is
 * received by the busy adapter before the link closes. Neither is retried. */
export async function disconnects({ run, model, cwd }: Fixture, stage: (name: string) => void) {
  const baseline = model.requests;
  for (const keyed of [true, false]) {
    const before = model.requests;
    let sessionId = "";
    const submitted = Promise.withResolvers<string>();
    const received = Promise.withResolvers<void>();
    let watch: (frame: Frame) => void = () => {};
    const prompt = [{ type: "text" as const, text: "identical" }];
    stage(keyed ? "discard keyed receipt" : "discard unkeyed receipt");
    await run(
      (frame) => watch(frame),
      async (rpc) => {
        const candidate = createCandidate(rpc, cwd);
        watch = candidate.event;
        let count = 0;
        const toAgent = new TransformStream<acp.AnyMessage, acp.AnyMessage>({
          transform(frame, controller) {
            controller.enqueue(frame);
            if ("method" in frame && frame.method === "session/prompt" && ++count === 2) received.resolve();
          },
        });
        const toClient = new TransformStream<acp.AnyMessage, acp.AnyMessage>({
          transform(frame, controller) {
            const dropped = receipt.safeParse(frame);
            if (dropped.success) submitted.resolve(dropped.data.result.messageId);
            else controller.enqueue(frame);
          },
        });
        const server = candidate.connect({ readable: toAgent.readable, writable: toClient.writable });
        const client = acp.client().connect({ readable: toClient.readable, writable: toAgent.writable });
        try {
          await client.agent.request("initialize", hello);
          sessionId = (await client.agent.request("session/new", { cwd })).sessionId;
          const hold = model.hold();
          const one = client.agent.request("session/prompt", {
            sessionId,
            prompt,
            ...(keyed ? { idempotencyKey: "accepted" } : {}),
          });
          const two = client.agent.request("session/prompt", { sessionId, prompt, idempotencyKey: "waiting" });
          const outcomes = Promise.allSettled([one, two]);
          await Promise.all([submitted.promise, received.promise, hold.started]);
          server.close();
          client.close();
          assert((await outcomes).every((o) => o.status === "rejected"));
          assert.equal(model.requests, before + 1);
        } finally {
          server.close();
          client.close();
        }
      },
    );
    stage("verify loss across restart");
    await run(
      (frame) => watch(frame),
      async (rpc) => {
        const candidate = createCandidate(rpc, cwd);
        watch = candidate.event;
        const users: unknown[] = [];
        const cx = candidate.connectClient(
          acp.client().onNotification("session/update", ({ params }) => {
            if (params.update.sessionUpdate === "user_message") users.push(params.update.messageId);
          }),
        );
        try {
          await cx.agent.request("initialize", hello);
          await cx.agent.request("session/resume", { sessionId, cwd, replayFrom: { type: "start" } });
          const original = await submitted.promise;
          assert.deepEqual(users, [original]);
          // The negative evidence also checks the native idempotency store and model counter.
          const unaccepted = await rpc.request("lookup_submission", {
            sessionFile: sessionId,
            idempotencyKey: "waiting",
          });
          assert.deepEqual(unaccepted, { sessionFile: sessionId, messageId: null });
          if (keyed) {
            const response = await cx.agent.request("session/prompt", {
              sessionId,
              prompt,
              idempotencyKey: "accepted",
            });
            assert.equal(response.messageId, original);
            assert.deepEqual(users, [original]);
          }
          await cx.agent.request("session/close", { sessionId });
          assert.equal(model.requests, before + 1);
        } finally {
          cx.close();
        }
      },
    );
  }
  return {
    droppedAfterInsert: 2,
    disconnectedBeforeInsert: 2,
    automaticRetries: 0,
    explicitKeyedRetries: 1,
    modelRequests: model.requests - baseline,
  };
}
