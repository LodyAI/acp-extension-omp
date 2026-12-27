import assert from "node:assert/strict";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import * as acp from "acp-sdk-preview/experimental/v2";
import { z } from "zod";
import { bounded, type Fixture } from "./fixture.js";

const hello = { protocolVersion: 2, info: { name: "isolated-edit", version: "1" } };
const completed = z.object({
  sessionUpdate: z.literal("tool_call_update"),
  status: z.literal("completed"),
  toolCallId: z.string(),
  content: z.tuple([
    z.object({
      type: z.literal("diff"),
      changes: z.tuple([z.object({ operation: z.literal("modify"), path: z.string() })]),
      patch: z.object({ format: z.literal("git_patch"), text: z.string() }),
    }),
  ]),
});

export async function verifyActions({ cwd, model, cli }: Fixture, entry: string, stage: (label: string) => void) {
  const file = join(cwd, "probe.txt");
  await writeFile(file, "before\n", { flag: "wx" });
  const updates: acp.SessionUpdate[] = [];
  let done = Promise.withResolvers<void>();
  let sessionId = "";
  let expected = "";
  let permitted = false;
  const app = () =>
    acp
      .client()
      .onNotification("session/update", ({ params }) => {
        updates.push(params.update);
        if (params.update.sessionUpdate === "state_update" && params.update.state === "idle") done.resolve();
      })
      .onRequest("session/request_permission", ({ params }) => {
        // No shell. Only the mock-issued request for the one disposable file.
        const subject = z.object({
          type: z.literal("tool_call"),
          toolCall: z.object({ toolCallId: z.literal(expected) }),
        });
        const once = params.options.find((option) => option.kind === "allow_once");
        if (
          !permitted &&
          once &&
          sessionId === params.sessionId &&
          expected &&
          subject.safeParse(params.subject).success &&
          params.title.includes("probe.txt")
        ) {
          permitted = true;
          return { outcome: { outcome: "selected" as const, optionId: once.optionId } };
        }
        return { outcome: { outcome: "cancelled" as const } };
      });
  const observed = () => {
    const diffs = updates.flatMap((update) => {
      const parsed = completed.safeParse(update);
      return parsed.success ? [parsed.data] : [];
    });
    assert.equal(diffs.length, 1);
    const edit = diffs[0];
    assert.equal(edit.toolCallId, expected);
    // macOS can report the workspace as /tmp or /private/tmp. Only compare this known fixture file.
    assert.equal(realpathSync(edit.content[0].changes[0].path), realpathSync(file));
    assert.match(edit.content[0].patch.text, /-before\n\+after/);
    return edit;
  };
  stage("CLI tool call on temporary file");
  const actual = await cli(entry, app(), async (agent) => {
    await agent.request("initialize", hello);
    sessionId = (await agent.request("session/new", { cwd })).sessionId;
    for (const trial of ["inspect", "edit"] as const) {
      stage("CLI " + trial);
      permitted = false;
      expected = (trial === "edit" ? "edit" : "read") + "-probe-" + (model.requests + 1);
      done = Promise.withResolvers<void>();
      model.respondWith(trial);
      await agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: trial + " only probe.txt" }],
      });
      await bounded("tool completion", done.promise);
      assert(
        updates.some(
          (u) => u.sessionUpdate === "tool_call_update" && u.toolCallId === expected && u.status === "completed",
        ),
      );
    }
    assert.equal(await readFile(file, "utf8"), "after\n");
    const result = observed();
    await agent.request("session/close", { sessionId });
    return result;
  });
  updates.length = 0;
  stage("CLI diff replay");
  const before = model.requests;
  await cli(entry, app(), async (agent) => {
    await agent.request("initialize", hello);
    await agent.request("session/resume", { sessionId, cwd, replayFrom: { type: "start" } });
    assert.deepEqual(observed(), actual);
    assert.equal(model.requests, before);
    await agent.request("session/close", { sessionId });
  });
  return { liveDiff: true, replayDiff: true };
}
