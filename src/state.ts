import path from "node:path";
import { z } from "zod";

export const ompModelSchema = z.object({
  provider: z.string().min(1),
  id: z.string().min(1),
  name: z.string().min(1),
});
export const ompModelsSchema = z.object({ models: z.array(ompModelSchema) });

export type OmpModel = z.infer<typeof ompModelSchema>;

// Validate without resolving or rewriting OMP's opaque sessionFile.
export function isAbsolutePath(value: string, paths: path.PlatformPath = path): boolean {
  if (!paths.isAbsolute(value) || value.includes("\0")) return false;
  if (paths.sep === "/") return true;
  // Windows also calls drive-relative roots absolute. Inspect a copy only:
  // accept a qualified drive, a UNC share, or their extended-length forms.
  const windows = value.replaceAll("/", "\\");
  const extended = windows.startsWith("\\\\?\\");
  const root = extended ? windows.slice(4) : windows;
  if (/^[a-z]:\\/i.test(root)) return true;
  if (extended ? !/^UNC\\/i.test(root) : !root.startsWith("\\\\")) return false;
  const [server, share] = root.slice(extended ? 4 : 2).split("\\");
  return [server, share].every((part) => !!part && ![".", "..", "?"].includes(part));
}

const ompStateSchema = z.object({
  sessionFile: z.string().refine((file) => isAbsolutePath(file)).optional(),
  sessionId: z.string().optional(),
  model: ompModelSchema.optional(),
  sessionName: z.unknown().optional(),
  planModeEnabled: z.unknown().optional(),
  goal: z.unknown().optional(),
  usageLimit: z.unknown().optional(),
  thinkingLevel: z.string().optional(),
  isStreaming: z.boolean().optional(),
  isCompacting: z.boolean().optional(),
  queuedMessageCount: z.number().optional(),
  queuedMessages: z.unknown().optional(),
  hasPendingAsyncWork: z.boolean().optional(),
  isSettled: z.boolean().optional(),
});

export type OmpState = z.infer<typeof ompStateSchema>;

export function asState(value: unknown): OmpState {
  const parsed = ompStateSchema.safeParse(value);
  if (!parsed.success) throw new Error("OMP did not return a session state");
  return parsed.data;
}

// Older workers omit idle fields. Model selection and an owned fork only reject
// reported work. History and schedules also require an affirmative settlement.
export function reportsWork(state: OmpState): boolean {
  return !!(state.isStreaming || state.isCompacting || state.hasPendingAsyncWork ||
    (state.queuedMessageCount ?? 0) > 0 || state.isSettled === false);
}

export function reportedIdle(state: OmpState): boolean {
  return state.isSettled === true && !reportsWork(state);
}

// Plan commands, MCP registration and startup forks require all five facts.
export const verifiedIdle = z.object({
  isSettled: z.literal(true),
  isStreaming: z.literal(false),
  isCompacting: z.literal(false),
  hasPendingAsyncWork: z.literal(false),
  queuedMessageCount: z.literal(0),
});
