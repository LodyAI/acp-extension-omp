import { RequestError, type PromptRequest } from "@agentclientprotocol/sdk";
import type { LodyGoalCapability, LodyGoalSnapshot } from "acp-extension-core";
import { z } from "zod";

export const goalCapability = {
  version: 1,
  actions: ["set", "pause", "resume", "clear"],
  controlActions: ["pause", "clear"],
  promptActions: ["set", "resume", "pause", "clear"],
} satisfies LodyGoalCapability;

const control = z.discriminatedUnion("action", [
  z.strictObject({ version: z.literal(1), action: z.literal("set"), objective: z.string().trim().min(1) }),
  z.strictObject({ version: z.literal(1), action: z.literal("resume") }),
  z.strictObject({ version: z.literal(1), action: z.literal("pause") }),
  z.strictObject({ version: z.literal(1), action: z.literal("clear") }),
]);
export const goalRequest = z.strictObject({ sessionId: z.string().min(1), action: z.enum(["pause", "clear"]) });
export type GoalAction = z.infer<typeof control>;
export type GoalRequest = z.infer<typeof goalRequest>;

export function goalAction(meta: PromptRequest["_meta"]): GoalAction | undefined {
  const lody = meta?.lody;
  if (!lody || typeof lody !== "object" || !("goalControl" in lody)) return;
  const parsed = control.safeParse(lody.goalControl);
  if (!parsed.success) throw RequestError.invalidParams();
  return parsed.data;
}

// The v2 candidate's native status/time mapping also applies to stock RPC.
// Keep the native id for read-back checks only, never in the public snapshot.
const raw = z.object({
  id: z.string().min(1),
  objective: z.string().min(1),
  status: z.enum(["active", "paused", "budget-limited", "complete", "dropped"]),
  tokensUsed: z.number().int().nonnegative(),
  tokenBudget: z.number().int().positive().optional(),
  timeUsedSeconds: z.number().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
const envelope = z.object({ goal: raw.nullable() });
export type NativeGoal = z.infer<typeof raw> | null;

export function readGoal(value: unknown): NativeGoal | undefined {
  const parsed = envelope.safeParse(value);
  if (!parsed.success) return;
  const goal = parsed.data.goal;
  return goal?.status === "dropped" ? null : goal;
}

export function goalSnapshot(goal: NativeGoal): LodyGoalSnapshot | null {
  if (!goal) return null;
  const { id: _id, createdAt, updatedAt, status, timeUsedSeconds, ...fields } = goal;
  if (status === "dropped") return null;
  return {
    ...fields,
    status: status === "budget-limited" ? "limited" : status,
    timeUsedSeconds: Math.floor(timeUsedSeconds),
    createdAtEpochSeconds: Math.floor(createdAt / 1000),
    updatedAtEpochSeconds: Math.floor(updatedAt / 1000),
  };
}

export function verifyGoal(value: unknown): NativeGoal {
  const goal = readGoal(value);
  if (goal === undefined) throw new Error("OMP returned an invalid goal");
  return goal;
}
