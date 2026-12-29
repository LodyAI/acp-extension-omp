import * as acp from "acp-sdk-preview/experimental/v2";
import { LODY_EXTENSION_METHODS } from "acp-extension-core";
import { it, expect, vi } from "vitest";
import { Native, initialize, sessionId, cwd, text, pair } from "./peer.js";
const key = "ai.lody/goal";
const action = "ai.lody/goal_control";
const method = LODY_EXTENSION_METHODS.sessionGoal;
const goalCaps = {
  version: 1,
  actions: ["set", "pause", "resume", "clear"],
  controlActions: ["pause", "clear"],
  promptActions: ["set", "resume"],
};
const hello = { ...initialize, capabilities: { _meta: { [key]: goalCaps } } };
const creation = { version: 1, action: "set", objective: "ship fixture" };
const meta = (control: object) => ({ [action]: control, lody: { goalControl: control } });
const prompt = { ...text("go", "goal-1"), _meta: meta(creation) };
class Goals extends Native {
  supportsGoalPrompts = true;
  goal: object | null = null;
  transitions: string[] = [];
  override async request(type: string, fields: Record<string, unknown> = {}, id?: string): Promise<unknown> {
    const transition = (op: string) => {
      this.transitions.push(op);
      this.goal =
        op === "drop"
          ? null
          : {
              objective: creation.objective,
              status: op === "pause" ? "paused" : "active",
              id: "private",
              tokensUsed: 13,
              createdAt: 1_001,
              updatedAt: 3_501,
              timeUsedSeconds: 1.9,
            };
      this.emit({ type: "goal_updated", goal: this.goal });
    };
    if (type === "submit_prompt" && fields.goalControl)
      transition((fields.goalControl as { action: string }).action);
    if (type === "goal") {
      this.calls.push({ type, ...fields });
      if (fields.op !== "get") transition(String(fields.op));
      return { goal: this.goal, state: null };
    }
    return super.request(type, fields, id);
  }
}
const control = (agent: acp.ClientContext, action: string, file = sessionId) =>
  agent.request(method, { action, sessionId: file });

it("applies a doubly encoded goal once on insertion, keeps controls out of the prompt queue, and verifies durable state", async () => {
  const native = new Goals();
  const { agent, updates, connection } = pair(native);
  try {
    const opening = await agent.request("initialize", hello);
    expect(opening.capabilities?._meta?.[key]).toEqual(goalCaps);
    await agent.request("session/new", { cwd });
    const [a, b] = await Promise.all([
      agent.request("session/prompt", prompt),
      agent.request("session/prompt", prompt),
    ]);
    expect(a).toEqual(b);
    expect(native.transitions).toEqual(["set"]);
    expect(native.calls.find((c) => c.type === "submit_prompt")).toMatchObject({
      goalControl: { action: "set", objective: creation.objective },
    });
    const paused = await control(agent, "pause");
    expect(paused).toEqual({
      goal: {
        objective: creation.objective,
        status: "paused",
        tokensUsed: 13,
        createdAtEpochSeconds: 1,
        updatedAtEpochSeconds: 3,
        timeUsedSeconds: 1,
      },
    });
    expect(JSON.stringify(updates)).not.toContain("private");
    expect(
      updates.some((u) => u.sessionUpdate === "session_info_update" && Object.hasOwn(u._meta ?? {}, key)),
    ).toBe(true);
    expect(native.running).toBe(true);
    native.finish();
    await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ state: "idle" }));
    await agent.request("session/prompt", { ...text("continue"), _meta: meta({ version: 1, action: "resume" }) });
    expect(await control(agent, "clear")).toEqual({ goal: null });
    expect(native.transitions).toEqual(["set", "pause", "resume", "drop"]);
    expect(native.calls.filter((c) => c.type === "submit_prompt")).toHaveLength(2);
  } finally {
    connection.close();
  }
});

it("does not run out-of-band starts, cross-root edits, conflicting metadata or a queued cancelled goal", async () => {
  const native = new Goals();
  const { connection, agent } = pair(native);
  try {
    await agent.request("initialize", hello);
    await agent.request("session/new", { cwd });
    await expect(control(agent, "resume")).rejects.toMatchObject({ code: -32602 });
    await expect(control(agent, "pause", "other")).rejects.toMatchObject({ code: -32002 });
    const collision = { ...meta(creation), lody: { goalControl: { version: 1, action: "resume" } } };
    for (const _meta of [
      collision,
      meta({ ...creation, version: 2 }),
      meta({ ...creation, objective: " " }),
      meta({ version: 1, action: "clear" }),
    ])
      await expect(agent.request("session/prompt", { ...prompt, _meta })).rejects.toMatchObject({ code: -32602 });
    await agent.request("session/prompt", text("ordinary"));
    const queued = expect(agent.request("session/prompt", prompt)).rejects.toMatchObject({ code: -32800 });
    await agent.notify("session/cancel", { sessionId });
    await queued;
    expect(native.transitions).toEqual([]);
  } finally {
    connection.close();
  }
});

it("requires both native and client capabilities for Core goal and never assumes steering, advisor, loop or fork", async () => {
  for (const native of [new Native(), new Goals()]) {
    const { agent, connection } = pair(native);
    try {
      const init = await agent.request("initialize", native instanceof Goals ? initialize : hello);
      expect(init.capabilities?._meta?.[key]).toBeUndefined();
      await agent.request("session/new", { cwd });
      await expect(control(agent, "pause")).rejects.toMatchObject({ code: -32601 });
      await expect(agent.request("session/prompt", prompt)).rejects.toMatchObject({ code: -32602 });
      for (const method of [
        LODY_EXTENSION_METHODS.sessionSteer,
        "_lody/session/loop",
        "_lody/session/advisor",
        "_lody/session/fork",
      ] as const)
        await expect(agent.request(method, { sessionId })).rejects.toMatchObject({ code: -32601 });
      expect(native.calls.some((c) => c.type === "submit_prompt" || c.type === "goal")).toBe(false);
    } finally {
      connection.close();
    }
  }
});
