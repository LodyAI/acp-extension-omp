import { RequestError, type PromptRequest, type SessionUpdate } from "acp-sdk-preview/experimental/v2";
import type { LodyGoalCapability, LodyGoalSnapshot, LodyGoalControlResponse } from "acp-extension-core";
import { z } from "zod";
import type { NativeRpc } from "./rpc-transport.js";

const namespace = "ai.lody/goal";
const actions = ["set", "pause", "resume", "clear"] as const;
export const goalMeta = {
  [namespace]: {
    version: 1,
    actions,
    controlActions: ["pause", "clear"],
    promptActions: ["set", "resume"],
  } satisfies LodyGoalCapability,
};
const client = z.object({
  _meta: z.object({
    [namespace]: z.object({
      version: z.literal(1),
      actions: z.array(z.string()),
      promptActions: z.array(z.string()),
      controlActions: z.array(z.string()),
    }),
  }),
});
export function negotiatedGoals(rpc: NativeRpc, capabilities: unknown) {
  const parsed = client.safeParse(capabilities);
  if (!rpc.supportsGoalPrompts || !parsed.success) return false;
  const peer = parsed.data._meta[namespace];
  return actions.every(
    (action) =>
      peer.actions.includes(action) &&
      (action === "set" || action === "resume" ? peer.promptActions : peer.controlActions).includes(action),
  );
}
export const statusAction = z.object({ sessionId: z.string().min(1), action: z.enum(["pause", "clear"]) });
const control = z.discriminatedUnion("action", [
  z.strictObject({
    version: z.literal(1),
    action: z.literal("set"),
    objective: z.string().trim().min(1).max(8192),
  }),
  z.strictObject({ version: z.literal(1), action: z.literal("resume") }),
]);
export type GoalAction = { action: "set"; objective: string } | { action: "resume" };

export function promptAction(meta: PromptRequest["_meta"], enabled: boolean): GoalAction | undefined {
  const canonical = meta?.["ai.lody/goal_control"];
  const legacy = (meta?.lody as { goalControl?: unknown } | undefined)?.goalControl;
  if (canonical === undefined && legacy === undefined) return;
  if (!enabled) throw RequestError.invalidParams();
  const parsed = control.safeParse(canonical === undefined ? legacy : canonical);
  if (!parsed.success) throw RequestError.invalidParams();
  if (legacy !== undefined && canonical !== undefined) {
    const second = control.safeParse(legacy);
    if (!second.success || JSON.stringify(second.data) !== JSON.stringify(parsed.data))
      throw RequestError.invalidParams();
  }
  const { version: _, ...action } = parsed.data;
  return action;
}
const raw = z.object({
  objective: z.string().min(1),
  status: z.enum(["active", "paused", "budget-limited", "complete", "dropped"]),
  tokensUsed: z.number().int().nonnegative(),
  tokenBudget: z.number().int().positive().optional(),
  timeUsedSeconds: z.number().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
function goalOf(value: unknown): LodyGoalSnapshot | null {
  const { goal } = z.object({ goal: raw.nullable() }).parse(value);
  if (!goal || goal.status === "dropped") return null;
  const { createdAt, updatedAt, status, timeUsedSeconds, ...publicFields } = goal;
  return {
    ...publicFields,
    status: status === "budget-limited" ? "limited" : status,
    timeUsedSeconds: Math.floor(timeUsedSeconds),
    createdAtEpochSeconds: Math.floor(createdAt / 1000),
    updatedAtEpochSeconds: Math.floor(updatedAt / 1000),
  };
}

export class Goals {
  private previous?: string;
  constructor(
    private readonly rpc: NativeRpc,
    readonly enabled: boolean,
  ) {}
  async change(action: "pause" | "clear"): Promise<LodyGoalControlResponse> {
    const result = goalOf(await this.rpc.request("goal", { op: action === "pause" ? "pause" : "drop" }));
    const goal = goalOf(await this.rpc.request("goal", { op: "get" }));
    if (
      action === "clear"
        ? result !== null || goal !== null
        : goal?.status !== "paused" || result?.status !== "paused" || goal.objective !== result.objective
    )
      throw RequestError.internalError();
    return { goal };
  }
  event(value: unknown, force = false): SessionUpdate | undefined {
    if (!this.enabled) return;
    const goal = goalOf(value);
    const key = JSON.stringify(goal);
    if (!force && key === this.previous) return;
    this.previous = key;
    return { sessionUpdate: "session_info_update", _meta: { [namespace]: goal } };
  }
  async current(): Promise<SessionUpdate | undefined> {
    if (!this.enabled) return;
    return this.event(await this.rpc.request("goal", { op: "get" }), true);
  }
}
