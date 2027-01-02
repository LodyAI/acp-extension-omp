import { realpath, stat } from "node:fs/promises";
import type { ArchiveAction, ArchiveChannel } from "./archive.js";
import type { LodySessionArchiveRequest, LodySessionArchiveResponse } from "acp-extension-core";
import path from "node:path";
import { RequestError } from "@agentclientprotocol/sdk";
import type * as acp from "@agentclientprotocol/sdk";
import { basename } from "node:path";
import { z } from "zod";
import { createPlanModeConfigOption, LODY_PLAN_MODE_CONFIG_ID } from "acp-extension-core";
import { OmpApps } from "./mcp-apps.js";
import { servers, type McpRequest, type Server } from "./mcp-transport.js";
import { rootNoticeStart, runNotice } from "./notices.js";
import { ImageSequence, hasImage } from "./images.js";
import { streamPhase } from "./message-phase.js";
import { OmpPlanMode } from "./plan-mode.js";
import { SessionUsageAccumulator, type LodyPromptSuggestion, type LodySessionActivityUpdate, type LodySubagentEvent, type SessionUsageUpdate } from "acp-extension-core";

import {
  goalAction, goalSnapshot, readGoal, verifyGoal,
  type GoalAction, type GoalRequest, type NativeGoal,
} from "./goals.js";
import { completedTurn, messageEvidence, requestedCut, throughTurn } from "./cuts.js";
import { activeHistory, archiveDigest, coldHistory, defaultSessionName, historyUpdates, journal, startupSnapshot, verifyForkHistory, type Journal } from "./history.js";
import { ScheduleCursor, schedules, type Schedules } from "./scheduled.js";
import type { LodySessionHistoryReadRequest, LodySessionHistoryReadResponse } from "acp-extension-core";
import { OmpSubagents, SubagentHistory } from "./subagents.js";
import { OmpDialogs, type DialogHost } from "./dialogs.js";
import type { LodySteerApplied, LodySteerRequest, LodySteerResponse } from "acp-extension-core";
import { acceptedPrompt, OmpSteering } from "./steering.js";
import type { RateLimitsGetRequest, RateLimitsSnapshot, RateLimitsUpdate } from "acp-extension-core";
import { OmpRateLimits } from "./rate-limits.js";
import { OmpSessionActivity } from "./session-activity.js";
import { bindProject, nativeDirectory, requestedProject, type ProjectBinding } from "./project.js";
import { generatedTitle, supportsTitle, unnamedFirstTurn } from "./titles.js";
import { OmpBackground } from "./background.js";
import { activityFrame, OmpActivities, OmpRetrySequence } from "./activities.js";
import { OmpRpcTransport, OmpUnsupportedCommand, type OmpStream } from "./rpc-transport.js";

export type OmpHost = DialogHost & {
  booleanConfig?: boolean;
  mcp?: McpRequest;
  update(notification: acp.SessionNotification): Promise<void>;
  usage(usage: SessionUsageUpdate): void | Promise<void>;
  suggestion?(value: LodyPromptSuggestion): void | Promise<void>;
  rateLimits?(value: RateLimitsUpdate): void | Promise<void>;
  steerApplied?(value: LodySteerApplied): void | Promise<void>;
  activity?(level: LodySessionActivityUpdate): void | Promise<void>;
  subagentEvent?(event: LodySubagentEvent): void | Promise<void>;
  failure(error: Error): void;
};

const ompModelSchema = z.object({
  provider: z.string().min(1),
  id: z.string().min(1),
  name: z.string().min(1),
});
const ompModelsSchema = z.object({ models: z.array(ompModelSchema) });

const startupModelIdSchema = z.string().refine((value) => value.trim().length > 0);
const startupSessionConfigSchema = z.object({
  version: z.literal(1),
  modelId: startupModelIdSchema.optional(),
  configOptionValues: z.strictObject({
    model: startupModelIdSchema.optional(),
    [LODY_PLAN_MODE_CONFIG_ID]: z.boolean().optional(),
  }).optional(),
});

type Startup = { model?: string; plan?: boolean; servers?: Server[] };
export type StartupFork = {
  snapshot: Awaited<ReturnType<typeof startupSnapshot>>;
  startup: Startup;
  project?: ProjectBinding;
};
type OmpModel = z.infer<typeof ompModelSchema>;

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

const emptyForkQueue = z.object({ steering: z.tuple([]), followUp: z.tuple([]), liveSteered: z.literal(0) });
const leaseReport = z.strictObject({ held: z.array(z.string()), unknown: z.array(z.string()) });
const sessionIdentitySchema = z.object({ sessionFile: z.string().min(1) });
const sessionTitleSchema = z.object({ sessionName: z.string().min(1) });
const editorPrefill = z.strictObject({
  type: z.literal("extension_ui_request"), method: z.literal("set_editor_text"),
  id: z.string().max(256).refine((value) => !!value.trim()), text: z.string().max(16_384),
  sessionId: z.string().min(1).optional(), sessionFile: z.string().min(1).optional(),
});
const explicitRenamePrefix = /^\/rename(?=\s)/u;
const nativeTitleControlCharacters = /[\x00-\x1f\x7f-\x9f]/g;
const nativeTitleSpaces = / +/g;

type OmpState = z.infer<typeof ompStateSchema>;

function idle(state: OmpState): boolean {
  return state.isSettled === true && !state.isStreaming && !state.isCompacting &&
    !state.hasPendingAsyncWork && (state.queuedMessageCount ?? 0) <= 0;
}

type ActivePrompt = {
  id: string;
  activities: OmpActivities;
  goal?: {
    phase: "checking" | "activating" | "native";
    started: boolean;
    yielded: boolean;
    settled: boolean;
  };
  resolve(value: acp.PromptResponse): void;
  reject(error: Error): void;
  done: Promise<acp.PromptResponse>;
  generation: number;
  sessionFile: string;
  localHandled?: boolean;
  promptResultReceived?: boolean;
  identityProbe?: Promise<boolean>;
  completion?: Promise<void>;
  terminal?: Record<string, unknown>;
  legacyTerminal: boolean;
  abortState?: "requested" | "acknowledged";
  pendingLegacyCancel?: boolean;
  commandFailure?: Error;
  outcome?: "completed" | "aborted" | "error";
  textMessageKey?: string;
  images?: ImageSequence;
  submittedText?: string;
  planChecked?: boolean;
  schedulesChecked?: boolean;
  title?: string;
  suggestion?: LodyPromptSuggestion;
  userEvidence?: string;
  assistantEvidence?: string;
  cutChecked?: boolean;
  activityReleased?: boolean;
  admittedRoot?: boolean;
  superseded?: boolean;
  admitted?: boolean;
  rootRun?: "active" | "ended";
  noticeRun?: "open" | "settled" | "cancelled";
};

type TitleControl = {
  generation: number;
  sessionFile: string;
  resolve(value: acp.PromptResponse): void;
  reject(error: Error): void;
  done: Promise<acp.PromptResponse>;
  identityProbe?: Promise<boolean>;
  cancelled: boolean;
  committed: boolean;
};

type MessageOrigin = {
  generation: number;
  usageId: string;
  accounted?: { model: string; inclusive: boolean; tokens: TokenCounts };
  ids: string[];
};

const assistantStopReasons: Record<string, true> = {
  stop: true,
  length: true,
  toolUse: true,
  aborted: true,
  error: true,
};

const currentPromptStatuses = new Set(["completed", "aborted", "error"]);

function hasOwn(frame: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(frame, key);
}

function lastAssistantMessage(messages: readonly unknown[]): Record<string, unknown> | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const value = messages[index];
    if (value === null || typeof value !== "object") continue;
    const message = value as Record<string, unknown>;
    if (message.role === "assistant") return message;
  }
  return undefined;
}

function absorbPromptOutcome(active: ActivePrompt, status: unknown): void {
  if (status === "aborted") active.noticeRun = "cancelled";
  if (
    status === "error" ||
    (status === "aborted" && active.outcome !== "error") ||
    (status === "completed" && active.outcome === undefined)
  ) {
    active.outcome = status;
  }
}

/** Apply current-protocol status/settlement rules; returns true when the prompt is still waiting. */
function applyCurrentPromptSettlement(
  active: ActivePrompt,
  frame: Record<string, unknown>,
  source: "ack" | "result",
  finish: (active: ActivePrompt, frame: Record<string, unknown>) => void,
  fail: (error: Error) => void,
): boolean {
  if (
    typeof frame.status !== "string" ||
    !currentPromptStatuses.has(frame.status) ||
    typeof frame.sessionSettled !== "boolean"
  ) {
    fail(new Error("OMP terminal result does not provide verified status and settlement"));
    return false;
  }
  // A delayed ACK continuation must not undo a real result, root yield or settlement.
  if (source === "ack" && active.promptResultReceived) return active.terminal?.sessionSettled !== true;
  if (source === "result") active.promptResultReceived = true;
  active.legacyTerminal = false;
  if (frame.sessionSettled) finish(active, frame);
  else {
    absorbPromptOutcome(active, frame.status);
    active.terminal = frame;
  }
  return !frame.sessionSettled;
}

const assistantMessageSchema = z.object({
  role: z.literal("assistant"),
  provider: z.string().min(1),
  model: z.string().min(1),
  usage: z.object({
    input: z.number().int().nonnegative(),
    output: z.number().int().nonnegative(),
    cacheRead: z.number().int().nonnegative(),
    cacheWrite: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative().optional(),
    reasoningTokens: z.number().int().nonnegative().optional(),
    // A missing measurement is not a zero snapshot, even if OMP supplied a cost.
    tokensMissing: z.literal(false).optional(),
    cost: z.object({ total: z.number().nonnegative().optional() }).nullish(),
  }),
});

type TokenCounts = {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  reasoningOutputTokens: number;
};

function usageCounters(usage: z.infer<typeof assistantMessageSchema>["usage"], previous: MessageOrigin["accounted"]) {
  const { input, output, cacheRead, cacheWrite, totalTokens, reasoningTokens = 0 } = usage;
  const sum = input + output + cacheRead + cacheWrite;
  // Old frames without totals used disjoint buckets. A later cost-only
  // correction cannot erase evidence that output already includes reasoning.
  if (totalTokens !== undefined && totalTokens !== sum && totalTokens !== sum + reasoningTokens) return;
  // With zero reasoning the two totals coincide, so that frame cannot
  // establish or change the layout for later corrections.
  const inclusive = reasoningTokens > 0 && totalTokens !== undefined
    ? totalTokens === sum
    : previous?.inclusive ?? false;
  if (inclusive && reasoningTokens > output) return;
  const tokens: TokenCounts = {
    inputTokens: input,
    outputTokens: inclusive ? output - reasoningTokens : output,
    reasoningOutputTokens: reasoningTokens,
    cacheReadInputTokens: cacheRead,
    cacheCreationInputTokens: cacheWrite,
  };
  // Core takes a maximum per bucket. If any bucket moves backwards,
  // mixing both snapshots could bill a reclassification as new tokens.
  // Retain the last representable vector but still allow a cost correction.
  if (previous && (Object.keys(tokens) as (keyof TokenCounts)[]).some((key) => tokens[key] < previous.tokens[key])) {
    return { inclusive, tokens: previous.tokens };
  }
  return { inclusive, tokens };
}

const assistantUsageFrameSchema = z.object({
  messageId: z.string().min(1),
  message: assistantMessageSchema,
});

const legacyAssistantUsageFrameSchema = z.object({
  message: assistantMessageSchema.extend({ responseId: z.string().min(1) }),
});

const textMessageUpdateFrameSchema = z.object({
  assistantMessageEvent: z.object({ type: z.literal("text_delta"), delta: z.string().min(1) }),
});

function assistantMessageKey(frame: Record<string, unknown>): string | undefined {
  if (typeof frame.messageId === "string" && frame.messageId) return `message:${frame.messageId}`;
  const message = frame.message;
  const responseId =
    message !== null && typeof message === "object" ? (message as Record<string, unknown>).responseId : undefined;
  return typeof responseId === "string" && responseId ? `response:${responseId}` : undefined;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function asState(value: unknown): OmpState {
  const parsed = ompStateSchema.safeParse(value);
  if (!parsed.success) throw new Error("OMP did not return a session state");
  return parsed.data;
}

function promptContent(blocks: acp.ContentBlock[]) {
  const text: string[] = [];
  let images: { type: "image"; data: string; mimeType: string }[] | undefined;
  for (const block of blocks) {
    if (block.type === "text") text.push(block.text);
    else if (block.type === "image") (images ??= []).push({ type: "image", data: block.data, mimeType: block.mimeType });
    // OMP's prompt has no link field; it gets the location as text and reads the file with its own tools.
    else if (block.type === "resource_link") text.push(`${block.name}: ${block.uri}`);
    else throw RequestError.invalidParams(undefined, "OMP ACP adapter does not support this prompt content");
  }
  const message = text.join("\n\n");
  return images ? { message, images } : { message };
}

/** ACP translation for one OMP RPC session process. */
export class OmpRpcConnection {
  private readonly rpc: OmpRpcTransport;
  private readonly dialogs: OmpDialogs;
  private readonly apps?: OmpApps;
  private readonly steering: OmpSteering;
  private readonly limits: OmpRateLimits;
  private readonly plan: OmpPlanMode;
  private displayedPlan?: boolean;
  private askNegotiated = false;
  private ready = false;
  private subagentSubscription?: boolean;
  private subagents?: OmpSubagents;
  private background?: OmpBackground;
  private schedules?: ScheduleCursor;
  private activity?: OmpSessionActivity;
  private readonly retries = new OmpRetrySequence();
  private activationFrames?: Record<string, unknown>[];
  private pendingStartupFork?: { observedWork: boolean };
  private readonly seenActivityCalls = new Set<string>();
  private readonly seenBackgroundCalls = new Set<string>();
  private readonly seenTaskCalls = new Set<string>();
  private readonly seenTurnMessages = new Set<string>();
  private readonly seenUiIds = new Set<string>();
  private acceptUnscopedUi = false;
  private titleEligible = false;
  private readonly issuedTurns = new Set<string>();
  private readonly childHistory = new SubagentHistory();
  private sessionId = "";
  private nativeSessionId = "";
  private sessionGeneration = 0;
  private pristine = true;
  private projectDirectory?: string;
  private interruptSessionDrain?: () => void;
  private readonly messageGenerations = new Map<string, MessageOrigin>();
  private active: ActivePrompt | undefined;
  private manualCompaction?: { owner: string; activity: OmpActivities };
  private cancellationInFlight: ActivePrompt | undefined;
  private titleControl: TitleControl | undefined;
  private sessionChanging = false;
  private goalChanging = false;
  private goalPrompt?: { controller: AbortController; done: Promise<acp.PromptResponse> };
  private lastGoal: string | undefined;
  private currentGoal?: NativeGoal;
  private goalRevision = 0;
  private models: OmpModel[] = [];
  private modelChoices = new Map<string, OmpModel>();
  private modelChangeFailure: { reject(error: Error): void } | undefined;
  private failure: Error | undefined;
  private usage = new SessionUsageAccumulator();
  private readonly usageModels = new Map<string, Pick<OmpModel, "provider" | "id">>();
  private notificationTail = Promise.resolve();
  private notificationFailure: Error | undefined;

  constructor(stream: OmpStream, private readonly host: OmpHost) {
    this.rpc = new OmpRpcTransport(stream, (frame) => this.event(frame), (error) => this.fail(error));
    this.plan = new OmpPlanMode(this.rpc);
    this.limits = new OmpRateLimits(this.rpc, (value) => {
      if (this.host.rateLimits) this.enqueueNotification(() => this.host.rateLimits!(value));
    });
    this.steering = new OmpSteering(this.rpc, (value) => {
      if (this.active) this.active.cutChecked = true;
      this.enqueueNotification(() => this.host.steerApplied!(value));
      return this.notificationTail;
    });
    let nativeDialog = false;
    let appDialog = false;
    if (host.mcp) this.apps = new OmpApps(this.rpc, host.mcp, host.permission, (notice, allow) => {
      this.enqueueNotification(() => { if (!allow || allow()) return this.host.update(notice); });
      return this.notificationTail;
    }, (pending) => {
      appDialog = pending;
      this.activity?.dialog(nativeDialog || appDialog);
    });
    this.dialogs = new OmpDialogs(host, (frame) => {
      void this.rpc.send(frame).catch(() => this.rpc.close());
    }, (pending) => {
      nativeDialog = pending;
      this.activity?.dialog(nativeDialog || appDialog);
    }, this.apps);
  }

  async getRateLimits(filter: RateLimitsGetRequest): Promise<RateLimitsSnapshot> {
    if (this.failure) throw this.failure;
    if (this.sessionChanging) throw new Error("OMP session change in progress");
    return this.limits.query(filter);
  }

  async newSession(request: acp.NewSessionRequest): Promise<acp.NewSessionResponse> {
    if (this.active || this.sessionChanging || this.goalChanging || this.cancellationInFlight) throw new Error("OMP work is still active");
    const startup = this.startupConfig(request._meta);
    if (this.apps) startup.servers = servers(request.mcpServers);
    this.sessionChanging = true;
    try {
      const origin = requestedProject(request._meta?.lody);
      const project = origin ? await this.project(request.cwd, origin) : undefined;
      const initial = this.pristine;
      if (this.apps) await this.apps.clear();
      this.invalidateSession("single");
      this.titleEligible = !process.env.PI_NO_TITLE;
      const result = await this.rpc.request("new_session");
      if (this.cancelled(result)) throw new Error("OMP cancelled session creation");
      const state = await this.readState();
      const response = await this.prepareSession(state, startup, project ? state.sessionId : undefined, project);
      if (initial && !project && this.nativeSessionId === state.sessionId) this.projectDirectory = nativeDirectory(state);
      return response;
    } finally {
      this.sessionChanging = false;
    }
  }

  async resumeSession(request: acp.ResumeSessionRequest): Promise<acp.NewSessionResponse> {
    return this.openExactSession(request);
  }

  async loadSession(request: acp.LoadSessionRequest): Promise<acp.LoadSessionResponse> {
    const result = await this.openExactSession(request);
    return { configOptions: result.configOptions };
  }

  private async project(cwd: string, origin: string, source?: string): Promise<ProjectBinding> {
    const anchor = await this.historyState(this.sessionId, this.nativeSessionId);
    if (this.pristine) this.projectDirectory = nativeDirectory(anchor);
    return bindProject(cwd, origin, anchor, source, this.pristine, this.projectDirectory);
  }

  private async historyState(file?: string, nativeId?: string, optional = false): Promise<OmpState> {
    const state = optional ? asState(await this.rpc.optionalSnapshot("get_state"))
      : this.pristine ? asState(await this.rpc.startupProbe("get_state")) : await this.readState();
    if (file && (state.sessionFile !== file || (nativeId && state.sessionId !== nativeId))) {
      this.invalidateSession();
      throw new Error("OMP selected a different session");
    }
    if (file && !nativeId) throw new Error("OMP session history requires a native ID");
    if (!idle(state)) throw new Error("OMP session is not idle");
    return state;
  }

  private requireArchiveConnection(): void {
    if (this.failure || !this.pristine || this.active || this.sessionChanging || this.goalChanging || this.cancellationInFlight) {
      throw new Error("OMP archive requires an idle, unused connection");
    }
  }

  async pairArchive(channel: ArchiveChannel, cwd: string): Promise<boolean> {
    return channel.pair(async (anchor) => {
      this.requireArchiveConnection();
      this.sessionChanging = true;
      try {
        if (await realpath(cwd) !== anchor.cwd) throw new Error("OMP archive project mismatch");
        await this.historyState(anchor.sessionFile, anchor.sessionId, true);
      } finally { this.sessionChanging = false; }
    });
  }

  async archive(channel: ArchiveChannel, action: ArchiveAction, { sessionId }: LodySessionArchiveRequest): Promise<LodySessionArchiveResponse> {
    this.requireArchiveConnection();
    const anchor = channel.identity;
    const name = basename(sessionId);
    if (!anchor || sessionId === anchor.sessionFile || defaultSessionName.exec(name)?.[1] === anchor.sessionId) {
      throw new Error("OMP archive target is unavailable");
    }
    this.sessionChanging = true;
    try {
      await this.historyState(anchor.sessionFile, anchor.sessionId, true);
      const digest = await archiveDigest(sessionId, anchor.cwd, anchor.sessionFile, anchor.sessionId);
      await this.historyState(anchor.sessionFile, anchor.sessionId, true);
      if (this.failure || !await channel.change(action, name, digest) || this.failure) {
        throw new Error("OMP archive was not confirmed");
      }
      return {};
    } finally { this.sessionChanging = false; }
  }

  private async snapshotHistory(file: string, cwd: string): Promise<Journal> {
    if (!this.pristine) this.assertSession(file);
    const before = await this.historyState(this.sessionId, this.nativeSessionId);
    const entries = this.pristine
      ? await coldHistory(file, cwd, before.sessionFile, before.sessionId)
      : journal(await this.rpc.request("get_entries"));
    await this.historyState(before.sessionFile, before.sessionId);
    return entries;
  }

  async readHistory({ sessionId }: LodySessionHistoryReadRequest, cwd: string): Promise<LodySessionHistoryReadResponse> {
    if (this.active || this.sessionChanging || this.goalChanging || this.cancellationInFlight || this.manualCompaction?.activity.manualRunning) {
      throw new Error("OMP work is still active");
    }
    this.sessionChanging = true;
    try {
      const snapshot = await this.snapshotHistory(sessionId, cwd);
      const updates = historyUpdates(sessionId, snapshot.active);
      if (this.pristine || this.rpc.chunked) {
        const tasks = schedules(sessionId, snapshot.all);
        if (tasks) for (const change of tasks.changes) {
          updates.push(...change.updates);
          if (updates.length > 100_000) throw new Error("OMP session history is unavailable");
        }
      }
      if (this.failure) throw this.failure;
      this.enqueueNotification(async () => {
        for (const update of updates) {
          if (this.failure) return;
          await this.host.update({ sessionId, update });
        }
      });
      await this.drainSessionNotifications();
      if (this.failure || this.notificationFailure) throw new Error("OMP history delivery failed");
      return {};
    } finally {
      this.sessionChanging = false;
    }
  }

  async forkSession(request: acp.ForkSessionRequest,
    launch?: (plan: StartupFork) => Promise<acp.ForkSessionResponse>): Promise<acp.ForkSessionResponse> {
    if (request.additionalDirectories?.length) throw new Error("OMP additional workspace roots are not supported");
    const turnId = requestedCut(request._meta?.lody);
    if (!request.sessionId) throw new Error("OMP native session id is required");
    if (this.active || this.sessionChanging || this.goalChanging || this.cancellationInFlight) throw new Error("OMP work is still active");
    const startup = this.startupConfig(request._meta);
    if (this.apps) startup.servers = servers(request.mcpServers);
    this.sessionChanging = true;
    try {
      const origin = requestedProject(request._meta?.lody);
      const project = origin ? await this.project(request.cwd, origin, request.sessionId) : undefined;
      const initial = this.pristine;
      const owned = request.sessionId === this.sessionId;
      const nativeId = this.nativeSessionId;
      // A cold switch can write to the source. Verify the durable cut before changing any binding.
      const expected = turnId ? throughTurn(request.sessionId, (await this.snapshotHistory(request.sessionId, request.cwd)).active, turnId) : undefined;
      if (this.apps) await this.apps.clear();
      // A lease lookup or a rejected cold cut selects nothing. A pristine
      // worker remains a valid history anchor until we actually try to switch.
      if (!initial) this.invalidateSession();
      const source = await this.forkSource(request.sessionId, owned, nativeId, !!turnId, project);
      if (source === "held") {
        if (!initial || !launch) throw new Error("OMP fork source ownership is unavailable");
        const anchor = await this.startupState();
        const snapshot = await startupSnapshot(request.sessionId, request.cwd, anchor.sessionFile,
          anchor.sessionId, turnId, expected);
        const current = await this.startupState();
        if (current.sessionFile !== anchor.sessionFile || current.sessionId !== anchor.sessionId) {
          throw new Error("OMP fork anchor changed");
        }
        return await launch({ snapshot, startup, project });
      }
      if (
        source.isStreaming || source.isCompacting || source.hasPendingAsyncWork ||
        (source.queuedMessageCount ?? 0) > 0 || source.isSettled === false
      ) throw new Error("OMP work is still active");
      if (expected && turnId) {
        const fileId = defaultSessionName.exec(basename(request.sessionId))?.[1];
        if (source.isSettled !== true || !source.sessionId || (fileId && fileId !== source.sessionId)) {
          throw new Error("OMP fork source is unverified");
        }
        const selected = activeHistory(await this.rpc.request("get_entries"));
        verifyForkHistory(request.sessionId, expected, throughTurn(request.sessionId, selected, turnId));
        await this.historyState(request.sessionId, source.sessionId);
      }
      if (project) await project.verify(source);
      const result = z.object({ cancelled: z.boolean() }).safeParse(
        await this.rpc.request("fork", expected ? { entryId: expected.at(-1)!.id } : {}),
      );
      if (!result.success) throw new Error("OMP returned an invalid fork response");
      if (result.data.cancelled) throw new Error("OMP cancelled session fork");
      const state = await this.readState();
      if (!state.sessionFile) throw new Error("OMP did not provide a persistent native session");
      if (state.sessionFile === request.sessionId) throw new Error("OMP fork did not select a different session");
      await this.requireSessionFile(state.sessionFile);
      if (expected) {
        if (!state.sessionId || state.sessionId === source.sessionId) throw new Error("OMP did not provide a new fork identity");
        verifyForkHistory(request.sessionId, expected, activeHistory(await this.rpc.request("get_entries")));
        await this.historyState(state.sessionFile, state.sessionId);
      }
      if (project && state.sessionId === source.sessionId) throw new Error("OMP did not provide a new fork identity");
      return await this.prepareSession(state, startup, expected || project ? state.sessionId : undefined, project);
    } finally {
      this.sessionChanging = false;
    }
  }

  async setSessionConfigOption(request: acp.SetSessionConfigOptionRequest): Promise<acp.SetSessionConfigOptionResponse> {
    if (this.active || this.sessionChanging || this.goalChanging || this.cancellationInFlight) throw new Error("OMP work is still active");
    this.assertSession(request.sessionId);
    const selected = request.configId === "model" && typeof request.value === "string"
      ? this.modelChoices.get(request.value)
      : undefined;
    const plan = request.configId === LODY_PLAN_MODE_CONFIG_ID && this.displayedPlan !== undefined &&
      "type" in request && request.type === "boolean" && typeof request.value === "boolean" ? request.value : undefined;
    if (!selected && plan === undefined) throw new Error("OMP configuration option is not available");
    this.sessionChanging = true;
    const failed = deferred<never>();
    this.modelChangeFailure = failed;
    void failed.promise.catch(() => undefined);
    let identityVerified = false;
    let mutationStarted = false;
    try {
      if (plan !== undefined) await this.plan.discover();
      const before = await this.readState(false, false, plan !== undefined);
      if (before.sessionFile !== request.sessionId || (this.nativeSessionId && before.sessionId !== this.nativeSessionId)) {
        throw new Error("OMP selected a different session");
      }
      identityVerified = true;
      if (
        before.isStreaming || before.isCompacting || before.hasPendingAsyncWork ||
        (before.queuedMessageCount ?? 0) > 0 || before.isSettled === false
      ) throw new Error("OMP work is still active");
      let configuration;
      if (selected) {
        mutationStarted = true;
        this.limits.retire(false);
        const { state, models } = await this.applyModel(request.sessionId, selected);
        if (this.nativeSessionId && state.sessionId !== this.nativeSessionId) throw new Error("OMP selected a different session");
        configuration = this.modelConfiguration(state, models);
        this.limits.bind(state);
      } else {
        this.modelConfiguration(before, this.models);
        const state = await this.plan.apply(before, plan!, () => this.readState(false, false, true));
        mutationStarted = true;
        configuration = this.modelConfiguration(state, this.models);
        if (this.failure) throw this.failure;
        if (configuration.plan === this.displayedPlan && state === before &&
          configuration.modelChoices.size === this.modelChoices.size) {
          return { configOptions: configuration.configOptions };
        }
      }
      this.models = configuration.models;
      this.modelChoices = configuration.modelChoices;
      this.displayedPlan = configuration.plan;
      this.enqueueNotification(() => {
        if (this.failure) return;
        return this.host.update({
          sessionId: request.sessionId,
          update: { sessionUpdate: "config_option_update", configOptions: configuration.configOptions },
        });
      });
      for (;;) {
        const observed = this.notificationTail;
        await Promise.race([observed, failed.promise]);
        if (this.failure) throw this.failure;
        if (this.notificationTail === observed) break;
      }
      return { configOptions: configuration.configOptions };
    } catch (error) {
      if (mutationStarted || !identityVerified || this.failure) this.invalidateSession();
      throw this.promptError(error);
    } finally {
      if (this.modelChangeFailure === failed) this.modelChangeFailure = undefined;
      this.sessionChanging = false;
    }
  }

  private publishGoal(goal: NativeGoal): void {
    const sessionId = this.sessionId;
    this.currentGoal = goal;
    const snapshot = goalSnapshot(goal);
    const key = JSON.stringify(snapshot);
    if (!sessionId || key === this.lastGoal) return;
    this.lastGoal = key;
    this.enqueueNotification(() => this.host.update({
      sessionId, update: { sessionUpdate: "session_info_update", _meta: { lody: { goal: snapshot } } },
    }));
  }

  private async goalState(sessionFile: string) {
    const revision = this.goalRevision;
    const state = await this.readState();
    if (state.sessionFile !== sessionFile || this.sessionId !== sessionFile ||
      (this.nativeSessionId && this.nativeSessionId !== state.sessionId)) {
      this.invalidateSession();
      // A live prompt can no longer be cancelled or attributed once its binding is lost.
      if (this.active) this.rpc.close();
      throw new Error("OMP selected a different session");
    }
    const goal = state.goal === null ? null : verifyGoal(state.goal);
    return { goal, settled: state.isSettled, revision };
  }

  async controlGoal(request: GoalRequest) {
    const result = await this.changeGoal(request);
    if (!result) throw new Error("OMP goal control was cancelled");
    return result;
  }

  private async goalControlPrompt(request: GoalRequest): Promise<acp.PromptResponse> {
    const controller = new AbortController();
    const done = this.changeGoal(request, controller.signal).then((result): acp.PromptResponse =>
      ({ stopReason: result ? "end_turn" : "cancelled" }));
    this.goalPrompt = { controller, done };
    try {
      return await done;
    } finally {
      if (this.goalPrompt?.done === done) this.goalPrompt = undefined;
    }
  }

  private async changeGoal(request: GoalRequest, signal?: AbortSignal) {
    this.assertSession(request.sessionId);
    if (this.sessionChanging || this.goalChanging || this.cancellationInFlight) throw new Error("OMP work is still active");
    this.goalChanging = true;
    try {
      const before = await this.goalState(request.sessionId);
      const pause = request.action === "pause";
      // A restored OMP goal may already have been paused by the native runtime.
      const already = pause ? before.goal?.status === "paused" : before.goal === null;
      if (pause && !already && before.goal?.status !== "active") throw new Error("OMP goal is not active");
      if (signal?.aborted) return;
      const changed = already ? before.goal :
        verifyGoal(await this.rpc.request("goal", { op: pause ? "pause" : "drop" }));
      const readback = verifyGoal(await this.rpc.request("goal", { op: "get" }));
      const after = await this.goalState(request.sessionId);
      for (const goal of [changed, readback, after.goal]) {
        if (pause ? !goal || goal.status !== "paused" || goal.id !== before.goal?.id ||
            goal.objective !== before.goal.objective : goal !== null) {
          throw new Error("OMP did not confirm the goal change");
        }
      }
      if (after.revision === this.goalRevision) this.publishGoal(after.goal);
      await this.notificationTail;
      if (this.failure) throw this.failure;
      return { goal: goalSnapshot(after.goal) };
    } finally {
      this.goalChanging = false;
    }
  }

  /** Return a fallback binding only when OMP has scheduled no work. */
  private async activateGoal(active: ActivePrompt, action: Extract<GoalAction, { action: "set" | "resume" }>) {
    this.goalChanging = true;
    const turn: NonNullable<ActivePrompt["goal"]> = {
      phase: "checking", started: false, yielded: false, settled: false,
    };
    active.goal = turn;
    let mutated = false;
    try {
      const before = await this.goalState(active.sessionFile);
      if (before.settled !== true) throw new Error("OMP goal requires an idle session");
      if (action.action === "resume" && before.goal?.status !== "paused") throw new Error("OMP goal is not paused");
      if (active.abortState) {
        void this.finishPrompt(active, { status: "aborted" });
        return;
      }
      turn.phase = "activating";
      const result = await this.rpc.request("goal", action.action === "set"
        ? { op: "create", objective: action.objective } : { op: "resume" });
      mutated = true;
      const changed = verifyGoal(result);
      const after = await this.goalState(active.sessionFile);
      const expected = action.action === "set" ? action.objective : before.goal?.objective;
      if (active.abortState && after.settled === true && !turn.started) {
        void this.finishPrompt(active, { status: "aborted" });
        return;
      }
      if (after.settled === undefined || !changed || !after.goal || changed.id !== after.goal.id ||
        (action.action === "resume" && changed.id !== before.goal?.id) ||
        changed.objective !== expected || after.goal.objective !== expected) {
        throw new Error("OMP did not verify goal activation");
      }
      if (after.revision === this.goalRevision) this.publishGoal(after.goal);
      // get_state includes pending RPC continuations, even before their agent_start.
      // A complete run can also race ahead of the activation response.
      if (turn.started || turn.settled || !after.settled || active.abortState) {
        turn.phase = "native";
        if (turn.settled) this.finishGoalTurn(active);
        return;
      }
      if (after.goal.status !== "active" || changed.status !== "active") throw new Error("OMP did not activate goal");
      return after.goal;
    } catch (error) {
      // No fallback after an uncertain mutation. A live native turn must not outlast its owner.
      if ((mutated || turn.started) && !turn.settled) this.rpc.close();
      throw error;
    } finally {
      this.goalChanging = false;
    }
  }

  private receiveGoalTurn(active: ActivePrompt, frame: Record<string, unknown>): boolean {
    const turn = active.goal!;
    if (frame.type === "agent_start") {
      turn.started = true;
      turn.yielded = false;
      turn.settled = false;
    } else if (frame.type === "agent_end") {
      if (turn.started && frame.yielded === true) {
        const assistant = Array.isArray(frame.messages) ? lastAssistantMessage(frame.messages) : undefined;
        const reason = assistant?.stopReason;
        turn.yielded = true;
        absorbPromptOutcome(active, reason === "aborted" ? "aborted" :
          reason === "stop" || reason === "length" || reason === "toolUse" ? "completed" : "error");
      }
    } else if (frame.type === "session_settled") {
      turn.settled = true;
      if (turn.phase === "native") this.finishGoalTurn(active);
    } else return false;
    return true;
  }

  private finishGoalTurn(active: ActivePrompt): void {
    const status = active.abortState ? "aborted" : active.goal?.yielded ? active.outcome : "error";
    void this.finishPrompt(active, { status, sessionSettled: true });
  }

  async prompt(request: acp.PromptRequest): Promise<acp.PromptResponse> {
    if (this.active || this.sessionChanging || this.goalChanging || this.cancellationInFlight) throw new Error("OMP work is still active");
    this.assertSession(request.sessionId);
    const action = goalAction(request._meta);
    const first = this.titleEligible;
    this.titleEligible = false;
    if (action?.action === "pause" || action?.action === "clear") {
      return this.goalControlPrompt({ sessionId: request.sessionId, action: action.action });
    }
    const block = request.prompt.length === 1 ? request.prompt[0] : undefined;
    if (!action && block?.type === "text" && explicitRenamePrefix.test(block.text)) {
      const title = block.text.slice("/rename".length).trim();
      if (title) return this.beginTitleControl(request.sessionId, title);
    }
    const content = promptContent(request.prompt);
    if (action && (!content.message.trim() || content.message.trimStart().startsWith("/"))) {
      throw new Error("OMP goal fallback requires a non-command prompt");
    }
    const requestId = `prompt-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const pending = deferred<acp.PromptResponse>();
    const sessionId = request.sessionId;
    const notify = (update: acp.SessionNotification["update"]) => {
      this.enqueueNotification(() => this.host.update({ sessionId, update }));
    };
    // OMP can acknowledge a local /compact before it emits either manual event.
    // Reserve just that pair, without holding the ACP prompt open for optional work.
    if (!action && block?.type === "text" && /^\/compact(?:\s|$)/u.test(block.text)) {
      this.clearManualCompaction();
      this.manualCompaction = { owner: requestId, activity: new OmpActivities(notify) };
    }
    const active: ActivePrompt = {
      id: requestId,
      submittedText: content.message,
      title: first && !action && !this.currentGoal && block?.type === "text" && !block.annotations && !block._meta
        ? generatedTitle(block.text) : undefined,
      activities: new OmpActivities(notify),
      ...pending,
      done: pending.promise,
      generation: this.sessionGeneration,
      sessionFile: request.sessionId,
      legacyTerminal: !action,
    };
    this.active = active;
    this.dialogs.begin(sessionId);
    try {
      if (action) {
        const fallback = await this.activateGoal(active, action);
        if (!fallback || this.active !== active) return pending.promise;
        if (active.goal?.started || active.goal?.settled) {
          active.goal.phase = "native";
          if (active.goal.settled) this.finishGoalTurn(active);
          return pending.promise;
        }
        // Delivering the activation snapshot can itself trigger session/cancel.
        if (active.abortState) {
          void this.finishPrompt(active, { status: "aborted" });
          return pending.promise;
        }
        // A pause, drop or replacement can immediately follow get_state in the same batch.
        if (this.goalChanging || this.currentGoal?.id !== fallback.id || this.currentGoal.status !== "active" ||
          this.currentGoal.objective !== fallback.objective) throw new Error("OMP goal changed before dispatch");
        active.goal = undefined;
        active.legacyTerminal = true;
      }
      const result = await this.rpc.requestWithId(
        requestId,
        "prompt",
        content,
        (error) => {
          if (this.active === active) active.commandFailure = error;
        },
        (data, exact) => {
          if (this.active === active) active.admitted = exact && acceptedPrompt(data);
        },
      );
      const invoked = z.object({ agentInvoked: z.boolean() }).safeParse(result);
      if (invoked.success && this.active === active && !invoked.data.agentInvoked) {
        active.localHandled = true;
        const record =
          result !== null && typeof result === "object"
            ? (result as Record<string, unknown>)
            : {};
        if (!hasOwn(record, "status") && !hasOwn(record, "sessionSettled")) {
          // Return the owned result immediately. EOF must reject it even during a stalled host write.
          if (!active.promptResultReceived) void this.finishPrompt(active, { status: "completed" });
        } else {
          applyCurrentPromptSettlement(
            active,
            record,
            "ack",
            (target, frame) => {
              void this.finishPrompt(target, frame);
            },
            (error) => this.fail(error),
          );
        }
      }
    } catch (error) {
      if (this.active === active) {
        active.commandFailure = this.promptError(error);
        if (active.terminal?.sessionSettled !== false) {
          void this.finishPrompt(active, {
            status: "error",
            error: { message: active.commandFailure.message },
          });
        }
      }
    }
    return pending.promise;
  }

  steer(input: LodySteerRequest): Promise<LodySteerResponse> {
    const owner = this.active;
    return this.steering.submit(input, this.nativeSessionId, () =>
      !!owner && this.ready && !!this.host.steerApplied && this.active === owner &&
      this.sessionId === input.sessionId && owner.sessionFile === this.sessionId &&
      !!owner.admitted && owner.rootRun === "active" && !owner.terminal && !owner.promptResultReceived &&
      !owner.commandFailure && !owner.abortState && !owner.completion && !owner.goal && !owner.localHandled);
  }

  async cancel(request: acp.CancelNotification): Promise<void> {
    this.assertSession(request.sessionId);
    if (this.cancellationInFlight) throw new Error("OMP cancellation is still active");
    const goal = this.goalPrompt;
    if (goal) {
      goal.controller.abort();
      await goal.done;
      return;
    }
    const title = this.titleControl;
    if (title) {
      if (!title.committed) title.cancelled = true;
      await title.done;
      return;
    }
    const active = this.active;
    if (!active) return;
    this.cancellationInFlight = active;
    try {
      if (active.terminal?.sessionSettled === true) {
        await active.done;
        return;
      }
      active.abortState = "requested";
      this.apps?.settle();
      const abort = this.steering.abort();
      this.dialogs.close({ dismissForms: true });
      await abort;
      active.abortState = "acknowledged";
      if (active.terminal && active.terminal.sessionSettled !== false) void this.finishPrompt(active, active.terminal);
      else if (active.pendingLegacyCancel) void this.finishPrompt(active, { status: "aborted" });
      await active.done;
    } catch (error) {
      if (active.abortState === "requested") this.rpc.close();
      throw error;
    } finally {
      if (this.cancellationInFlight === active) this.cancellationInFlight = undefined;
    }
  }

  private beginTitleControl(sessionFile: string, title: string): Promise<acp.PromptResponse> {
    const pending = deferred<acp.PromptResponse>();
    const control: TitleControl = {
      resolve: pending.resolve,
      reject: pending.reject,
      done: pending.promise,
      sessionFile,
      generation: this.sessionGeneration,
      cancelled: false,
      committed: false,
    };
    this.titleControl = control;
    this.sessionChanging = true;
    void this.completeTitleControl(control, title);
    return control.done;
  }

  private async completeTitleControl(control: TitleControl, title: string): Promise<void> {
    let commandFailure: Error | undefined;
    try {
      if (this.failure) throw this.failure;
      if (control.cancelled) {
        control.resolve({ stopReason: "cancelled" });
        return;
      }
      try {
        await this.rpc.request("set_session_name", { name: title });
      } catch (error) {
        if (this.failure) throw error;
        commandFailure = this.promptError(error);
      }
      if (this.failure) throw this.failure;
      control.identityProbe ??= this.verifyLocalIdentity(control);
      const verified = await control.identityProbe;
      if (this.failure) throw this.failure;
      if (!verified || commandFailure) throw commandFailure ?? new Error("OMP prompt failed");
      if (control.cancelled) {
        control.resolve({ stopReason: "cancelled" });
        return;
      }
      let state: unknown;
      try {
        state = await this.rpc.request("get_state");
      } catch (error) {
        this.verifySessionIdentity(control, undefined);
        throw error;
      }
      if (!this.verifySessionIdentity(control, state)) throw new Error("OMP prompt failed");
      const expectedTitle = title.replace(nativeTitleControlCharacters, " ").replace(nativeTitleSpaces, " ").trim();
      const actual = sessionTitleSchema.safeParse(state);
      if (!actual.success || !expectedTitle || actual.data.sessionName !== expectedTitle) throw new Error("OMP prompt failed");
      if (this.failure) throw this.failure;
      if (control.cancelled) {
        control.resolve({ stopReason: "cancelled" });
        return;
      }
      control.committed = true;
      const confirmedTitle = actual.data.sessionName;
      this.enqueueNotification(async () => {
        if (this.failure || this.titleControl !== control) return;
        await this.host.update({
          sessionId: control.sessionFile,
          update: {
            sessionUpdate: "session_info_update",
            title: confirmedTitle,
            _meta: { lody: { titleSource: "explicit" } },
          },
        });
        if (this.failure || this.titleControl !== control) return;
        // A title-only turn has nothing a host can show as output; OMP's own UI confirms a rename with this sentence.
        await this.host.update({
          sessionId: control.sessionFile,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `Session renamed to "${confirmedTitle}".` },
          },
        });
      });
      for (;;) {
        const observed = this.notificationTail;
        await Promise.race([observed, control.done]);
        if (this.failure) throw this.failure;
        if (this.notificationTail === observed) break;
      }
      control.resolve({ stopReason: "end_turn" });
    } catch (error) {
      if (this.failure && this.titleControl === control) this.invalidateSession();
      control.reject(commandFailure ?? this.promptError(error));
    } finally {
      if (this.titleControl === control) {
        this.titleControl = undefined;
        this.sessionChanging = false;
      }
    }
  }

  close(): void {
    this.rpc.close();
  }

  private async openExactSession(request: acp.ResumeSessionRequest | acp.LoadSessionRequest): Promise<acp.NewSessionResponse> {
    const nativeSession = request.sessionId;
    const startup = this.startupConfig(request._meta);
    if (this.apps) startup.servers = servers(request.mcpServers);
    if (!nativeSession) throw new Error("OMP native session id is required");
    if (this.active || this.sessionChanging || this.goalChanging || this.cancellationInFlight) throw new Error("OMP work is still active");
    this.sessionChanging = true;
    try {
      const origin = requestedProject(request._meta?.lody);
      const project = origin ? await this.project(request.cwd, origin, nativeSession) : undefined;
      if (this.apps) await this.apps.clear();
      this.invalidateSession("single");
      const state = await this.switchSession(nativeSession, project);
      return await this.prepareSession(state, startup, project ? state.sessionId : undefined, project);
    } finally {
      this.sessionChanging = false;
    }
  }

  private async requireSessionFile(sessionFile: string): Promise<void> {
    if (!isAbsolutePath(sessionFile)) throw new Error("OMP native session file is invalid");
    const file = await stat(sessionFile);
    if (!file.isFile() || file.size === 0) throw new Error("OMP native session file is invalid");
  }

  private assertForkIdle(state: OmpState): void {
    if (!this.ready || this.pendingStartupFork?.observedWork || state.isSettled !== true ||
      state.queuedMessageCount !== 0 || state.hasPendingAsyncWork !== false ||
      (state.queuedMessages !== undefined && !emptyForkQueue.safeParse(state.queuedMessages).success) ||
      state.isStreaming !== false || state.isCompacting !== false || state.goal != null) {
      throw new Error("OMP could not confirm an idle native session");
    }
  }

  private async startupState() {
    const read = async () => {
      const state = asState(await this.rpc.startupProbe("get_state", {}, (_, exact) => {
        if (!exact) throw new Error("OMP did not identify the state response");
      }));
      this.assertForkIdle(state);
      if (!state.sessionFile || !state.sessionId) throw new Error("OMP fork identity is unavailable");
      return { ...state, sessionFile: state.sessionFile, sessionId: state.sessionId };
    };
    const state = await read();
    // A command sent before ready can finish before the protocol ACK. A subsequent
    // read waits behind negotiation and must still identify the same session.
    if (this.rpc.chunked) return state;
    const confirmed = await read();
    if (!this.rpc.chunked || confirmed.sessionId !== state.sessionId || confirmed.sessionFile !== state.sessionFile) {
      throw new Error("OMP fork identity changed during startup");
    }
    return confirmed;
  }

  /** Called only for a new, unpublished RPC worker started with the native --fork flag. */
  async adoptStartupFork({ snapshot, startup, project }: StartupFork): Promise<acp.ForkSessionResponse> {
    if (!this.pristine || this.sessionChanging) throw new Error("OMP session already selected");
    this.sessionChanging = true;
    this.invalidateSession();
    this.pendingStartupFork = { observedWork: false };
    try {
      const state = await this.startupState();
      if (state.sessionId !== snapshot.targetId) throw new Error("OMP did not start the requested fork");
      await snapshot.verifyCopy(state.sessionFile, await this.rpc.request("get_entries"));
      const verified = await this.startupState();
      if (verified.sessionFile !== state.sessionFile || verified.sessionId !== state.sessionId) {
        throw new Error("OMP fork identity changed");
      }
      const response = await this.prepareSession(verified, startup, snapshot.targetId, project);
      this.projectDirectory = nativeDirectory(verified);
      return response;
    } finally {
      this.pendingStartupFork = undefined;
      this.sessionChanging = false;
    }
  }

  private async forkSource(sessionFile: string, owned: boolean, nativeId: string, needsLease: boolean,
    project?: ProjectBinding): Promise<OmpState | "held"> {
    if (owned) {
      // Reopening even our own journal records a new activation. Snapshot it in place.
      await this.requireSessionFile(sessionFile);
      const state = await this.readState();
      if (state.sessionFile !== sessionFile || (nativeId && nativeId !== state.sessionId)) {
        throw new Error("OMP selected a different session");
      }
      return state;
    }
    const id = defaultSessionName.exec(basename(sessionFile))?.[1];
    if (id) {
      try {
        const report = leaseReport.safeParse(await this.rpc.startupProbe("get_session_lease", { sessionIds: [id] }));
        if (report.success && !report.data.unknown.length && report.data.held.length === 1 && report.data.held[0] === id) {
          return "held";
        }
        if (!report.success || report.data.held.length || report.data.unknown.length) {
          throw new Error("OMP fork source is busy or its ownership is unknown");
        }
      } catch (error) {
        if (needsLease || !(error instanceof OmpUnsupportedCommand)) throw error;
      }
    }
    // The lease can change after the query. Always verify the file OMP actually selected.
    return this.switchSession(sessionFile, project);
  }

  private async switchSession(nativeSession: string, project?: ProjectBinding): Promise<OmpState> {
    await this.requireSessionFile(nativeSession);
    // Checking a lease or a historical cut can outlive the original registration.
    if (project) await project.verify({
      sessionFile: nativeSession, sessionId: defaultSessionName.exec(basename(nativeSession))?.[1],
    });
    if (this.pristine) this.invalidateSession();
    const result = await this.rpc.request("switch_session", { sessionPath: nativeSession });
    if (this.cancelled(result)) throw new Error("OMP cancelled session resume");
    const state = await this.readState();
    if (state.sessionFile !== nativeSession) throw new Error("OMP selected a different session");
    return state;
  }

  private startupConfig(metadata: acp.NewSessionRequest["_meta"]): Startup {
    const lody = metadata?.lody;
    if (!lody || typeof lody !== "object" || !("sessionConfig" in lody)) return {};
    const parsed = startupSessionConfigSchema.safeParse(lody.sessionConfig);
    if (!parsed.success) throw new Error("OMP startup session configuration is invalid");
    const options = parsed.data.configOptionValues;
    const plan = options?.[LODY_PLAN_MODE_CONFIG_ID];
    if (plan !== undefined && !this.host.booleanConfig) {
      throw new Error("OMP startup configuration option is not supported");
    }
    return { model: parsed.data.modelId ?? options?.model, plan };
  }

  mcpApps(sessionId: string): OmpApps {
    this.assertSession(sessionId);
    if (this.failure || this.sessionChanging || !this.apps) throw new Error("MCP app is unavailable");
    return this.apps;
  }

  subagentControls(sessionId: string): OmpSubagents {
    this.assertSession(sessionId);
    if (this.sessionChanging || !this.subagents) throw new Error("OMP subagent control is unavailable");
    return this.subagents;
  }

  private async subscribeSubagents(): Promise<void> {
    if (!this.ready || this.subagentSubscription !== undefined) return;
    try {
      const level = this.host.subagentEvent ? "events" : "progress";
      const result = await this.rpc.request("set_subagent_subscription", { level });
      this.subagentSubscription = z.object({ level: z.literal(level) }).safeParse(result).success;
    } catch (error) {
      if (!(error instanceof OmpUnsupportedCommand)) throw error;
      this.subagentSubscription = false;
    }
  }

  private async prepareSession(state: OmpState, startup: Startup, requiredNativeId?: string,
    project?: ProjectBinding): Promise<acp.NewSessionResponse> {
    try {
      if (project) await project.verify(state);
      if (startup.servers?.length) {
        if (!this.ready || !this.apps) throw new Error("MCP app is unavailable");
        await this.apps.prepare(startup.servers, state);
        requiredNativeId = state.sessionId;
      }
      return await this.bindSession(state, startup, requiredNativeId, project);
    } catch (error) {
      this.apps?.retire();
      if (this.apps?.registered) this.rpc.close();
      throw error;
    } finally {
      // Even a rejected activation may have started work with unscoped late frames.
      for (const frame of this.activationFrames ?? []) this.reserveUnownedTool(frame);
      this.activationFrames = undefined;
    }
  }

  private async bindSession(state: OmpState, startup: Startup, requiredNativeId?: string,
    project?: ProjectBinding): Promise<acp.NewSessionResponse> {
    if (!state.sessionFile) throw new Error("OMP did not provide a persistent native session");
    await this.subscribeSubagents();
    // Native ask always offers a free-text alternative, which needs Core's customAnswerFor.
    if (this.host.forms?.core && !this.askNegotiated) {
      try {
        const result = await this.rpc.request("set_ask_dialog", { enabled: true });
        this.dialogs.askEnabled = z.object({ enabled: z.literal(true) }).safeParse(result).success;
      } catch (error) {
        if (!(error instanceof OmpUnsupportedCommand)) throw error;
      }
      this.askNegotiated = true;
    }
    let models = await this.readModels();
    const planning = this.host.booleanConfig && this.ready && !!state.sessionId?.trim() &&
      typeof state.planModeEnabled === "boolean";
    if (planning) {
      await this.plan.discover();
      requiredNativeId = state.sessionId;
    }
    const choosingPlan = startup.plan !== undefined;
    const registrations = this.rpc.chunked && state.sessionId?.trim() && idle(state)
      ? await this.readSchedules(state.sessionFile) : undefined;
    const strict = choosingPlan || !!this.pendingStartupFork;
    let current = await this.readState(startup.model === undefined && !choosingPlan, undefined, strict);
    if (current.sessionFile !== state.sessionFile || (requiredNativeId && current.sessionId !== requiredNativeId)) {
      throw new Error("OMP selected a different session");
    }
    if (this.pendingStartupFork) this.assertForkIdle(current);
    if (choosingPlan) this.plan.assertReady(current);
    if (startup.model !== undefined) {
      const selected = this.modelCatalog(models).get(startup.model);
      if (!selected) throw new Error("OMP startup model is not available");
      if (
        current.isStreaming || current.isCompacting || current.hasPendingAsyncWork ||
        (current.queuedMessageCount ?? 0) > 0 || current.isSettled === false
      ) throw new Error("OMP work is still active");
      ({ state: current, models } = await this.applyModel(state.sessionFile, selected, !choosingPlan, strict));
      if (this.pendingStartupFork) this.assertForkIdle(current);
      if (requiredNativeId && current.sessionId !== requiredNativeId) throw new Error("OMP selected a different session");
    }
    if (startup.plan !== undefined) {
      // A rejected model selection must not be followed by another native mutation.
      this.modelConfiguration(current, models);
      current = await this.plan.apply(current, startup.plan, () => this.readState(true, true, true), true);
    }
    if (project) await project.verify(current);
    if (this.pendingStartupFork) this.assertForkIdle(current);
    const configuration = this.modelConfiguration(current, models);
    if (choosingPlan && configuration.plan !== startup.plan) throw new Error("OMP plan mode is unavailable");
    if (this.failure) throw this.failure;
    this.sessionId = state.sessionFile;
    this.nativeSessionId = current.sessionId ?? "";
    this.titleEligible &&= !!this.nativeSessionId && state.sessionId === this.nativeSessionId &&
      state.isSettled === true && current.isSettled === true && state.goal == null && current.goal == null;
    this.limits.bind(current);
    this.sessionGeneration += 1;
    this.usage = new SessionUsageAccumulator();
    this.usageModels.clear();
    this.models = configuration.models;
    this.modelChoices = configuration.modelChoices;
    this.displayedPlan = configuration.plan;
    if (this.rpc.chunked && this.nativeSessionId.trim()) {
      this.schedules = new ScheduleCursor();
      if (registrations && state.sessionId === current.sessionId && idle(current)) this.reportSchedules(registrations);
    }
    const jobs = new Set<string>();
    if (this.host.activity) {
      this.activity = new OmpSessionActivity(this.sessionId, this.seenActivityCalls, jobs,
        (level) => this.enqueueNotification(() => this.host.activity!(level)));
      this.activity.begin(current.isStreaming === true, current.isCompacting === true);
    }
    this.background = new OmpBackground(this.sessionId, this.seenBackgroundCalls, jobs,
      (notification) => this.enqueueNotification(() => this.host.update(notification)));
    if (this.subagentSubscription) {
      const file = this.sessionId;
      const nativeId = this.nativeSessionId;
      const generation = this.sessionGeneration;
      this.subagents = new OmpSubagents(file, this.rpc, this.seenTaskCalls, async () => {
        const state = await this.readState();
        if (state.sessionFile !== file || (nativeId && state.sessionId !== nativeId)) {
          if (this.sessionGeneration === generation && this.sessionId === file && !this.sessionChanging) {
            this.invalidateSession();
            if (this.active) this.rpc.close();
          }
          throw new Error("OMP selected a different session");
        }
      }, (notification) => this.enqueueNotification(() => this.host.update(notification)),
      this.host.subagentEvent ? {
        history: this.childHistory,
        send: (event) => this.enqueueNotification(() => this.host.subagentEvent!(event)),
      } : undefined);
    }
    const buffered = this.activationFrames;
    this.activationFrames = undefined;
    for (const frame of buffered ?? []) this.event(frame);
    const restored = readGoal(current.goal);
    if (restored) this.publishGoal(restored);
    if (restored || this.activity || this.host.rateLimits || registrations?.pending.length) {
      await this.drainSessionNotifications();
      if (this.failure) throw this.failure;
    }
    return { sessionId: this.sessionId, configOptions: configuration.configOptions };
  }

  private async applyModel(sessionFile: string, selected: OmpModel, activation = false, exact = false) {
    const applied = ompModelSchema.parse(await this.rpc.request("set_model", {
      provider: selected.provider, modelId: selected.id,
    }));
    if (applied.provider !== selected.provider || applied.id !== selected.id) {
      throw new Error("OMP selected a different model");
    }
    const models = await this.readModels();
    const state = await this.readState(activation, true, exact);
    if (state.sessionFile !== sessionFile) throw new Error("OMP selected a different session");
    if (!state.model || state.model.provider !== selected.provider || state.model.id !== selected.id) {
      throw new Error("OMP selected a different model");
    }
    if (this.failure) throw this.failure;
    return { state, models };
  }

  private async readModels(): Promise<OmpModel[]> {
    const result = ompModelsSchema.safeParse(await this.rpc.request("get_available_models"));
    if (!result.success) throw new Error("OMP did not return an available model catalog");
    return result.data.models;
  }

  private modelCatalog(models: OmpModel[]): Map<string, OmpModel> {
    const modelChoices = new Map<string, OmpModel>();
    for (const model of models) {
      const value = `${model.provider}/${model.id}`;
      const previous = modelChoices.get(value);
      if (previous && (previous.provider !== model.provider || previous.id !== model.id)) {
        throw new Error("OMP model catalog contains ambiguous values");
      }
      if (!previous) modelChoices.set(value, model);
    }
    return modelChoices;
  }

  private modelConfiguration(state: OmpState, models: OmpModel[]) {
    const modelChoices = this.modelCatalog(models);
    const plan = this.plan.value(state);
    const configOptions: acp.SessionConfigOption[] = plan === undefined ? [] : [createPlanModeConfigOption(plan)];
    if (!state.model) {
      modelChoices.clear();
      return { configOptions, modelChoices, plan, models };
    }
    const currentValue = `${state.model.provider}/${state.model.id}`;
    const current = modelChoices.get(currentValue);
    if (!current || current.provider !== state.model.provider || current.id !== state.model.id) {
      throw new Error("OMP current model is not available in the catalog");
    }
    configOptions.unshift({
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue,
      options: Array.from(modelChoices, ([value, model]) => ({ value, name: model.name })),
    });
    return { configOptions, modelChoices, plan, models };
  }

  private clearManualCompaction(): void {
    this.manualCompaction?.activity.settle(false);
    this.manualCompaction = undefined;
  }

  private invalidateSession(next?: "single"): void {
    this.retries.abandon();
    this.apps?.retire();
    // A failed selection may have switched files. A cold fork opens more than one.
    this.titleEligible = false;
    this.acceptUnscopedUi = next === "single" && this.pristine;
    // A failed switch may still have selected a file. Its directory is never a cold-read anchor.
    this.pristine = false;
    this.limits.retire();
    this.subagents?.retire();
    this.subagents = undefined;
    this.background = undefined;
    this.schedules = undefined;
    this.activity?.retire();
    this.activity = undefined;
    this.dialogs.close();
    this.clearManualCompaction();
    this.lastGoal = undefined;
    this.currentGoal = undefined;
    this.sessionId = "";
    this.nativeSessionId = "";
    this.models = [];
    this.modelChoices.clear();
    this.plan.reset();
    this.displayedPlan = undefined;
  }

  private async readState(activation = false, selection = activation, strict = false): Promise<OmpState> {
    const state = asState(await this.rpc.request("get_state", {}, (raw, exact) => {
      if (strict && !exact) throw new Error("OMP did not identify the state response");
      if (strict) this.plan.markState();
      if (activation && this.host.activity) this.activationFrames = [];
      if (selection && this.host.rateLimits) this.limits.prepare(raw);
    }));
    if (state.sessionName !== undefined) this.preserveTitle();
    return state;
  }

  private preserveTitle(): void {
    this.titleEligible = false;
    if (this.active) this.active.title = undefined;
  }

  private reserveUnownedTool(frame: Record<string, unknown>): void {
    if (frame.type !== "tool_execution_start" || typeof frame.toolCallId !== "string") return;
    this.seenBackgroundCalls.add(frame.toolCallId);
    this.seenActivityCalls.add(frame.toolCallId);
    this.seenTaskCalls.add(frame.toolCallId);
  }

  private prefill(frame: Record<string, unknown>): void {
    if (typeof frame.id !== "string" || frame.id.length > 256 || this.seenUiIds.has(frame.id)) return;
    this.seenUiIds.add(frame.id);
    const active = this.active;
    if (!this.ready || !this.nativeSessionId || !this.sessionId || !active || active.goal ||
      active.abortState || active.commandFailure || active.completion || active.terminal?.sessionSettled ||
      active.sessionFile !== this.sessionId || this.sessionChanging) return;
    const hint = editorPrefill.safeParse(frame).data;
    if (!hint || (hint.sessionFile !== undefined && hint.sessionFile !== this.sessionId) ||
      (hint.sessionId !== undefined && hint.sessionId !== this.nativeSessionId && hint.sessionId !== this.sessionId) ||
      (!hint.sessionFile && !hint.sessionId && !this.acceptUnscopedUi)) return;
    active.suggestion = {
      sessionId: this.sessionId, suggestionId: hint.id, result: { type: "completed", text: hint.text },
    };
  }

  private publishNotice(frame: Record<string, unknown>): void {
    const active = this.active;
    const sessionId = this.sessionId;
    if (!this.ready || !this.nativeSessionId?.trim() || !sessionId || this.sessionChanging ||
      !active?.admitted || active.noticeRun !== "open" || active.goal || active.localHandled ||
      active.sessionFile !== sessionId || active.generation !== this.sessionGeneration ||
      active.abortState || active.commandFailure || active.completion || active.terminal?.sessionSettled === true) return;
    const notice = runNotice(frame, sessionId, this.nativeSessionId, this.acceptUnscopedUi);
    if (!notice) return;
    this.enqueueNotification(() => {
      if (this.failure || this.active !== active || this.sessionId !== sessionId || active.abortState ||
        active.commandFailure || active.localHandled || active.noticeRun === "cancelled") return;
      return this.host.update({ sessionId, update: { sessionUpdate: "session_info_update", _meta: { lody: { notice } } } });
    });
  }

  private imageStart(active: ActivePrompt, frame: Record<string, unknown>): ImageSequence | undefined {
    const sessionId = active.sessionFile;
    return ImageSequence.start(frame, (id) => this.messageGenerations.has("response:" + id), (update) => {
      this.enqueueNotification(() => {
        if (update.sessionUpdate === "tool_call" &&
          (this.failure || this.active !== active || this.sessionId !== sessionId ||
            active.generation !== this.sessionGeneration || active.abortState || active.commandFailure ||
            active.localHandled || active.noticeRun === "cancelled")) return;
        return this.host.update({ sessionId, update });
      });
    });
  }

  private flushImages(active: ActivePrompt, message?: unknown): boolean {
    const images = active.images;
    active.images = undefined;
    return images?.finish(message) ?? false;
  }

  private event(frame: Record<string, unknown>): void {
    // An idle response and the first work event can share a read. Until a startup
    // fork is bound, no prompt can own that work. A later idle poll cannot undo it.
    if (this.pendingStartupFork && !this.sessionId && typeof frame.type === "string" &&
      (/^(?:agent|turn|message|tool_execution|auto_retry|manual_compaction|auto_compaction)_start$/.test(frame.type) ||
        (frame.type === "queue_update" && !emptyForkQueue.safeParse(frame).success) ||
        (frame.type === "goal_updated" && frame.goal != null))) {
      this.pendingStartupFork.observedWork = true;
    }
    this.plan.observe(frame);
    if (this.failure) return;
    const owner = this.active;
    this.apps?.observe(frame, !!owner?.admitted && owner.rootRun === "active" && owner.noticeRun === "open" &&
      !owner.abortState && !owner.commandFailure && !owner.goal && !owner.terminal && !owner.completion &&
      !this.sessionChanging && owner.sessionFile === this.sessionId);
    if (this.failure) return;
    if (frame.type === "title_change" || frame.type === "session_title_changed" ||
      (frame.type === "session_info_update" && hasOwn(frame, "title")) ||
      (frame.type === "extension_ui_request" && frame.method === "setTitle")) this.preserveTitle();
    if (this.host.suggestion && frame.type === "extension_ui_request") this.prefill(frame);
    // Only the verified final state may anchor events between its reply and activation.
    if (this.activationFrames && typeof frame.type === "string" &&
      /^(?:agent_start|agent_end|session_settled|(?:auto_retry|manual_compaction|auto_compaction)_(?:start|end)|tool_execution_(?:start|end|update))$/.test(frame.type)) {
      this.activationFrames.push(frame);
      return;
    }
    if (frame.type === "ready" && !this.sessionGeneration && !this.sessionId) {
      this.ready = true;
      return;
    }
    const wrongSession =
      (typeof frame.sessionId === "string" && !!this.nativeSessionId &&
        frame.sessionId !== this.nativeSessionId && frame.sessionId !== this.sessionId) ||
      (hasOwn(frame, "sessionFile") && frame.sessionFile !== this.sessionId);
    const unbound = wrongSession || (hasOwn(frame, "sessionId") &&
      frame.sessionId !== this.nativeSessionId && frame.sessionId !== this.sessionId);
    const child = "parentToolCallId" in frame || "subagentId" in frame || "parentTaskId" in frame;
    const retry = frame.type === "auto_retry_start" || frame.type === "auto_retry_end";
    // Check ownership before either activity consumer or the terminal handlers can act.
    // A steering ticket has its own prompt_result ID, distinct from the root prompt.
    if (retry || frame.type === "agent_start" || frame.type === "agent_end" ||
      frame.type === "prompt_result" || frame.type === "session_settled") {
      const id = frame.type === "prompt_result" ? frame.id : owner?.id;
      if (child || unbound || (hasOwn(frame, "sessionId") && !frame.sessionId) ||
        (hasOwn(frame, "promptId") && frame.promptId !== id) || (hasOwn(frame, "id") && frame.id !== id)) return;
    }
    if (this.host.rateLimits) this.limits.event(frame, this.active?.id);
    if (frame.type === "notice") return this.publishNotice(frame);
    if (!this.background || unbound) this.reserveUnownedTool(frame);
    if (this.host.subagentEvent && (!this.subagents || unbound)) {
      this.childHistory.unowned(frame, this.subagents);
    }
    let generated = false;
    const reused = frame.type === "message_start" && typeof frame.messageId === "string" &&
      this.messageGenerations.has("message:" + frame.messageId);
    if (frame.type === "message_start" || frame.type === "message_update" || frame.type === "message_end") {
      if (this.active?.title && !supportsTitle(frame)) this.preserveTitle();
      const eligible = owner?.admitted && this.ready && this.nativeSessionId.trim() && !unbound &&
        owner.rootRun === "active" && owner.noticeRun === "open" && !owner.goal && !owner.localHandled &&
        !owner.abortState && !owner.commandFailure && !owner.completion && !owner.terminal &&
        !this.sessionChanging && owner.sessionFile === this.sessionId && owner.generation === this.sessionGeneration && !child;
      // Check both aliases before acceptMessage records the new native origin.
      const start = eligible && !reused && frame.type === "message_start" ? this.imageStart(owner, frame) : undefined;
      const matches = owner?.images?.matches(frame, (id) => this.messageGenerations.has("response:" + id));
      const accepted = this.acceptMessage(frame, wrongSession);
      if (owner?.images) {
        if (!accepted || !eligible || !matches) this.flushImages(owner);
        else if (frame.type === "message_end") generated = this.flushImages(owner, frame.message);
        else if (!owner.images.observe(frame)) this.flushImages(owner);
      }
      if (!accepted) return;
      if (owner && start) owner.images = start;
    } else if (wrongSession) return;
    const active = this.active;
    if (!this.sessionId && frame.type === "extension_ui_request" && !hasOwn(frame, "sessionId")) {
      // A native dialog may block session preparation. No prompt owns it yet.
      this.dialogs.observe(frame);
      return;
    }
    if (this.sessionId && (!hasOwn(frame, "sessionId") ||
      frame.sessionId === this.nativeSessionId || frame.sessionId === this.sessionId)) {
      if (active && !child) {
        if (active.terminal?.sessionSettled === true && (frame.type === "agent_start" ||
          (frame.type === "auto_retry_start" && activityFrame.safeParse(frame).success))) {
          active.superseded = true;
          active.activities.interruptRetry();
        }
        // A run starting before admission may belong to an autonomous continuation.
        if (frame.type === "agent_start") {
          active.rootRun = active.admitted && !active.rootRun && !this.activity?.running ? "active" : "ended";
          // A retry can have several agent_start frames separated by yielded:false.
          // Keep the first admission proof even after rootRun stops allowing tools.
          if (active.rootRun === "active") active.admittedRoot = true;
          // The final loop notice follows agent_end but still precedes session_settled.
          if (active.rootRun === "active" && !active.noticeRun && rootNoticeStart.safeParse(frame).success) {
            active.noticeRun = "open";
          }
        }
        // A yielded abort can precede the corresponding terminal response.
        if (frame.type === "agent_end" && frame.yielded === true && Array.isArray(frame.messages) &&
          lastAssistantMessage(frame.messages)?.stopReason === "aborted") active.noticeRun = "cancelled";
        if (frame.type === "agent_end" || frame.type === "session_settled") active.rootRun = "ended";
        if (active.rootRun === "ended") {
          this.flushImages(active);
          this.apps?.settle(frame.type === "agent_start");
        }
        if (frame.type === "session_settled" && active.noticeRun === "open") active.noticeRun = "settled";
      }
      // A new root still fences the old prompt's text and usage when retry projection is disabled.
      const retryOwner = active && (!this.ready || active.admittedRoot) && !active.superseded ? active.activities : undefined;
      if (retry && !this.retries.accept(frame, retryOwner)) return;
      if (!active && frame.type === "session_settled") this.retries.abandon();
      this.steering.observe(frame, reused);
      if (this.failure) return;
      const allowTool = !!active && !active.commandFailure && !active.abortState &&
        active.goal?.phase !== "checking" && active.terminal?.sessionSettled !== true && !active.completion;
      const observeRoot = allowTool || (this.activity?.running === true &&
        (!active || active.activityReleased || !!active.commandFailure));
      this.background?.observe(frame, observeRoot);
      if (frame.type === "session_settled") this.background?.settle();
      this.activity?.observe(frame, observeRoot, this.background?.wakeCount ?? 0);
      this.subagents?.observe(frame, allowTool);
      if (active?.goal?.phase !== "checking") this.dialogs.observe(frame);
      if (frame.type === "goal_updated") {
        const goal = readGoal(frame);
        // An event can follow a read-back in the same JSONL batch, before its await resumes.
        if (goal !== undefined) {
          this.goalRevision++;
          this.publishGoal(goal);
        }
        return;
      }
      if (active?.goal && active.goal.phase !== "checking" && this.receiveGoalTurn(active, frame)) return;
      const manual = this.manualCompaction?.activity;
      if (manual && (frame.type === "manual_compaction_start" || frame.type === "manual_compaction_end")) {
        const started = manual.manualRunning;
        manual.accept(frame);
        if (started && !manual.manualRunning) this.clearManualCompaction();
      } else if (!retry || retryOwner) {
        active?.activities.accept(frame);
      }
    }
    if (frame.type === "agent_end" && active) {
      if (active.commandFailure || active.terminal?.sessionSettled === true) return;
      if (hasOwn(frame, "yielded")) {
        if (typeof frame.yielded !== "boolean") {
          throw new Error("OMP root yield does not provide a verified yield marker");
        }
        active.legacyTerminal = false;
        const terminal = active.terminal;
        if (!frame.yielded || terminal?.sessionSettled !== false) return;
        if (!hasOwn(frame, "messages") || !Array.isArray(frame.messages)) {
          throw new Error("OMP root yield does not provide verified messages");
        }
        const assistantMessage = lastAssistantMessage(frame.messages);
        const stopReason = assistantMessage?.stopReason;
        if (assistantMessage && (typeof stopReason !== "string" || !hasOwn(assistantStopReasons, stopReason))) {
          throw new Error("OMP root yield does not provide a verified stop reason");
        }
        // Only a true yield contributes; retry errors have yielded:false.
        absorbPromptOutcome(active, stopReason === "error" || stopReason === "aborted" ? stopReason : "completed");
        return;
      }
      if (!active.legacyTerminal) return;
      if (hasOwn(frame, "isTerminal")) {
        if (typeof frame.isTerminal !== "boolean") {
          void this.finishPrompt(active, { status: "error" });
          return;
        }
        if (frame.isTerminal === false) return;
      }
      if (hasOwn(frame, "messages") && !Array.isArray(frame.messages)) {
        void this.finishPrompt(active, { status: "error" });
        return;
      }
      const messages = hasOwn(frame, "messages") && Array.isArray(frame.messages) ? frame.messages : [];
      const assistantMessage = lastAssistantMessage(messages);
      if (!assistantMessage) {
        if (active.abortState === "requested") {
          active.pendingLegacyCancel = true;
          return;
        }
        if (active.abortState === "acknowledged") {
          void this.finishPrompt(active, { status: "aborted" });
          return;
        }
        void this.finishPrompt(active, { status: "error" });
        return;
      }
      const assistantStopReason = assistantMessage.stopReason;
      if (typeof assistantStopReason !== "string" || !hasOwn(assistantStopReasons, assistantStopReason)) {
        void this.finishPrompt(active, { status: "error" });
        return;
      }
      if (assistantStopReason === "error") {
        void this.finishPrompt(active, { status: "error" });
        return;
      }
      void this.finishPrompt(active, {
        status: assistantStopReason === "aborted" ? "aborted" : "completed",
      });
      return;
    }
    if (frame.type === "prompt_result" && typeof frame.id === "string") {
      if (!active || active.id !== frame.id) return;
      // A duplicate result cannot reopen an already settled success while notifications drain.
      if (active.promptResultReceived && active.terminal?.sessionSettled === true && active.outcome === "completed" &&
        !active.abortState && !active.commandFailure) return;
      // A matching native result ends tool authority even when settlement is still pending.
      this.apps?.settle();
      this.steering.endRun();
      if (this.failure) return;
      if (frame.agentInvoked === false) active.localHandled = true;
      const hasCurrentSettlement = hasOwn(frame, "status") || hasOwn(frame, "sessionSettled");
      if (frame.agentInvoked === false && !hasCurrentSettlement) {
        active.promptResultReceived = true;
        void this.finishPrompt(active, { status: "completed" });
        return;
      }
      applyCurrentPromptSettlement(
        active,
        frame,
        "result",
        (target, terminal) => {
          void this.finishPrompt(target, terminal);
        },
        (error) => this.fail(error),
      );
      return;
    }
    if (frame.type === "session_settled" && this.active?.terminal) {
      void this.finishPrompt(this.active, { ...this.active.terminal, sessionSettled: true });
      return;
    }
    if (frame.type === "message_end" && active) {
      this.accountUsage(frame);
      if (this.ready && !active.completion && active.terminal?.sessionSettled !== true) {
        const role = z.object({ role: z.string() }).safeParse(frame.message).data?.role;
        const id = typeof frame.messageId === "string" && frame.messageId ? frame.messageId : undefined;
        const fresh = id && !this.seenTurnMessages.has(id);
        if (id) this.seenTurnMessages.add(id);
        if (role === "user") {
          if (!active.admitted || !fresh || active.userEvidence) active.title = undefined;
          active.userEvidence = fresh ? messageEvidence(frame.message, active.submittedText) : undefined;
          active.assistantEvidence = undefined;
        } else if (role === "assistant" || role === "toolResult") {
          active.assistantEvidence = fresh && (generated || !hasImage(frame.message)) ? messageEvidence(frame.message) : undefined;
        }
      }
    }
    if (frame.type === "message_update") this.forwardMessage(frame);
  }

  private acceptMessage(frame: Record<string, unknown>, wrongSession: boolean): boolean {
    const active = this.active;
    const generation =
      active && !active.superseded && active.goal?.phase !== "checking" && this.sessionId && !this.sessionChanging && !wrongSession
        ? active.generation
        : 0;
    const message = frame.message;
    const responseIdValue =
      message !== null && typeof message === "object"
        ? (message as Record<string, unknown>).responseId
        : undefined;
    const responseId = typeof responseIdValue === "string" && responseIdValue ? `response:${responseIdValue}` : undefined;
    const messageId = typeof frame.messageId === "string" && frame.messageId ? `message:${frame.messageId}` : undefined;
    const messageOrigin = messageId ? this.messageGenerations.get(messageId) : undefined;
    const responseOrigin = responseId ? this.messageGenerations.get(responseId) : undefined;
    if (messageId || responseId) {
      // Co-observed aliases carry the oldest evidence, even if both were seen separately.
      let origin = messageOrigin ?? responseOrigin;
      if (messageOrigin && responseOrigin && messageOrigin !== responseOrigin) {
        const keepResponse =
          responseOrigin.generation < messageOrigin.generation ||
          (responseOrigin.generation === messageOrigin.generation && responseOrigin.accounted && !messageOrigin.accounted);
        origin = keepResponse ? responseOrigin : messageOrigin;
        const other = keepResponse ? messageOrigin : responseOrigin;
        for (const id of other.ids) {
          this.messageGenerations.set(id, origin);
          origin.ids.push(id);
        }
      }
      origin ??= { generation, usageId: messageId ?? responseId!, ids: [] };
      if (this.modelChangeFailure || this.titleControl) origin.generation = 0;
      if (messageId && !messageOrigin) {
        this.messageGenerations.set(messageId, origin);
        origin.ids.push(messageId);
      }
      if (responseId && !responseOrigin && responseId !== messageId) {
        this.messageGenerations.set(responseId, origin);
        origin.ids.push(responseId);
      }
      if (origin.generation !== generation) return false;
    }
    return generation !== 0;
  }

  private forwardMessage(frame: Record<string, unknown>): void {
    if (!this.sessionId || !this.active) return;
    const parsed = textMessageUpdateFrameSchema.safeParse(frame);
    if (!parsed.success) return;
    const sessionId = this.sessionId;
    const active = this.active;
    // OMP narrates between tool calls as separate assistant messages, but ACP text
    // chunks carry no message boundary; without a break the host renders one run-on paragraph.
    const messageKey = assistantMessageKey(frame);
    const separator =
      messageKey !== undefined && active.textMessageKey !== undefined && messageKey !== active.textMessageKey
        ? "\n\n"
        : "";
    if (messageKey !== undefined) active.textMessageKey = messageKey;
    const phase = streamPhase(frame);
    const update = {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: separator + parsed.data.assistantMessageEvent.delta },
      ...phase,
    } satisfies acp.SessionNotification["update"];
    if (active.images) active.images.text(update);
    else this.enqueueNotification(() => this.host.update({ sessionId, update }));
  }

  private accountUsage(frame: Record<string, unknown>): void {
    const sessionId = this.sessionId;
    const parsed = assistantUsageFrameSchema.safeParse(frame);
    let message: z.infer<typeof assistantMessageSchema>;
    let messageId: string;
    if (parsed.success) {
      message = parsed.data.message;
      messageId = `message:${parsed.data.messageId}`;
    } else {
      const legacyParsed = legacyAssistantUsageFrameSchema.safeParse(frame);
      if (!legacyParsed.success) return;
      message = legacyParsed.data.message;
      messageId = `response:${legacyParsed.data.message.responseId}`;
    }
    const origin = this.messageGenerations.get(messageId);
    if (!origin) return;
    const model = `${message.provider}/${message.model}`;
    if (origin.accounted && origin.accounted.model !== model) return;
    // A slash in either part can make two native pairs share one Core key.
    const owner = this.usageModels.get(model);
    if (owner && (owner.provider !== message.provider || owner.id !== message.model)) return;

    const counts = usageCounters(message.usage, origin.accounted);
    if (!counts) return;
    if (!owner) this.usageModels.set(model, { provider: message.provider, id: message.model });
    origin.accounted = { model, ...counts };
    const row = {
      ...counts.tokens,
      ...(message.usage.cost?.total === undefined ? {} : { costUSD: message.usage.cost.total }),
    };
    const usage = this.usage.update(sessionId, origin.usageId, { [model]: row });
    if (usage) this.enqueueNotification(() => this.host.usage(usage));
  }

  // Activation and history reads hold sessionChanging exclusively. A stalled client write
  // must not hide a native stream failure from the request that owns the session.
  private async drainSessionNotifications(): Promise<void> {
    if (this.failure) return;
    const failed = deferred<void>();
    this.interruptSessionDrain = () => failed.resolve();
    try {
      await Promise.race([this.notificationTail, failed.promise]);
    } finally {
      this.interruptSessionDrain = undefined;
    }
  }

  private enqueueNotification(task: () => void | Promise<void>): void {
    const run = this.notificationTail.then(async () => {
      if (this.notificationFailure) return;
      try {
        await task();
      } catch (error) {
        this.notificationFailure = error instanceof Error ? error : new Error(String(error));
        this.rpc.close();
      }
    });
    this.notificationTail = run.catch(() => undefined);
  }

  private finishPrompt(active: ActivePrompt, frame: Record<string, unknown>): Promise<void> {
    if (this.active !== active) return Promise.resolve();
    this.flushImages(active);
    absorbPromptOutcome(active, frame.status);
    if (frame.sessionSettled === true) active.terminal = frame;
    if (active.terminal?.sessionSettled !== false) {
      this.steering.endRun();
      if (this.active !== active) return Promise.resolve();
      this.subagents?.settle();
      if (!active.activityReleased && (active.terminal?.sessionSettled === true ||
        (!active.commandFailure && !active.localHandled && active.legacyTerminal))) {
        active.activityReleased = true;
        this.background?.settle();
        this.activity?.settle();
      }
      this.apps?.settle();
      this.dialogs.close();
      const waitForRetry = this.ready && !!this.nativeSessionId.trim() && active.admittedRoot &&
        active.promptResultReceived && active.terminal?.sessionSettled === true && active.outcome === "completed" &&
        !active.localHandled && !active.abortState && !active.commandFailure && !active.goal &&
        active.generation === this.sessionGeneration && active.sessionFile === this.sessionId;
      active.activities.settle(active.outcome === "aborted", waitForRetry ? () => this.retries.abandon() : undefined);
      if (!active.activities.retryDrain) this.retries.abandon();
      if (this.manualCompaction?.owner === active.id && (!active.localHandled || active.outcome !== "completed" || active.commandFailure)) {
        this.clearManualCompaction();
      }
    }
    if (active.completion) return active.completion;
    const completion: Promise<void> = this.completePrompt(active, frame).finally(() => {
      if (active.completion !== completion) return;
      active.completion = undefined;
      // Settlement or abort ACK can arrive while the shared completion is returning.
      if (this.active === active && active.terminal &&
        active.terminal.sessionSettled !== false && active.abortState !== "requested") {
        void this.finishPrompt(active, active.terminal);
      }
    });
    active.completion = completion;
    return completion;
  }

  private async verifyLocalIdentity(operation: ActivePrompt | TitleControl): Promise<boolean> {
    try {
      return this.verifySessionIdentity(operation, await this.rpc.request("get_session_stats"));
    } catch {
      // An unsupported/rejected query cannot prove the original file identity.
      return this.verifySessionIdentity(operation, undefined);
    }
  }

  private verifySessionIdentity(operation: ActivePrompt | TitleControl, value: unknown): boolean {
    if (this.active !== operation && this.titleControl !== operation) return false;
    const result = sessionIdentitySchema.safeParse(value);
    if (result.success && result.data.sessionFile === operation.sessionFile) return true;
    if (operation.generation === this.sessionGeneration) this.invalidateSession();
    return false;
  }

  private async publishSuggestion(active: ActivePrompt, draft: LodyPromptSuggestion): Promise<void> {
    const send = this.host.suggestion;
    if (!send) return;
    const raw = await this.rpc.optionalSnapshot("get_state").catch(() => undefined);
    if (this.active !== active || active.sessionFile !== this.sessionId || this.failure ||
      !raw || typeof raw !== "object") return;
    if (("sessionFile" in raw && raw.sessionFile !== this.sessionId) ||
      ("sessionId" in raw && raw.sessionId !== this.nativeSessionId)) {
      this.invalidateSession();
      absorbPromptOutcome(active, "error");
      return;
    }
    if (!("sessionFile" in raw && "sessionId" in raw) || active.abortState || active.commandFailure ||
      active.outcome !== "completed") return;
    this.enqueueNotification(() => {
      // A preceding write can keep the draft queued across Stop, invalidation or EOF.
      if (this.failure || this.active !== active || active.sessionFile !== this.sessionId ||
        active.generation !== this.sessionGeneration || active.abortState || active.commandFailure ||
        active.outcome !== "completed" || active.terminal?.sessionSettled === false) return;
      return send(draft);
    });
  }

  private async readSchedules(file: string): Promise<Schedules | undefined> {
    try {
      return schedules(file, journal(await this.rpc.optionalSnapshot("get_entries")).all);
    } catch {
      // Unsupported, oversized or incomplete history gives no scheduling evidence.
      return;
    }
  }

  private reportSchedules(snapshot: Schedules): void {
    const sessionId = this.sessionId;
    const generation = this.sessionGeneration;
    for (const update of this.schedules?.observe(snapshot) ?? []) {
      this.enqueueNotification(() => {
        if (this.failure || this.sessionId !== sessionId || this.sessionGeneration !== generation) return;
        return this.host.update({ sessionId, update });
      });
    }
  }

  private async refreshSchedules(active: ActivePrompt): Promise<void> {
    try {
      const snapshot = await this.readSchedules(active.sessionFile);
      if (!snapshot?.changes.length || this.active !== active) return;
      await this.historyState(active.sessionFile, this.nativeSessionId, true);
      if (this.active === active && !active.abortState && !active.commandFailure &&
        active.generation === this.sessionGeneration && active.outcome === "completed") this.reportSchedules(snapshot);
    } catch {
      if (this.sessionId !== active.sessionFile) absorbPromptOutcome(active, "error");
    }
  }

  private async publishCut(active: ActivePrompt, user: string, assistant: string): Promise<void> {
    try {
      const file = active.sessionFile;
      const saved = await this.rpc.optionalSnapshot("get_entries");
      const { active: entries, all } = journal(saved);
      const turnId = completedTurn(file, entries, user, assistant);
      if (!turnId || this.issuedTurns.has(turnId) || this.active !== active) return;
      const state = await this.historyState(file, this.nativeSessionId, true);
      if (this.active !== active || active.abortState || active.commandFailure || active.outcome !== "completed" ||
        active.localHandled || this.sessionId !== file) return;
      const scheduled = this.schedules && schedules(file, all);
      if (scheduled) this.reportSchedules(scheduled);
      this.issuedTurns.add(turnId);
      this.enqueueNotification(() => this.host.update({
        sessionId: file, update: { sessionUpdate: "session_info_update", _meta: { lody: { turnId } } },
      }));
      if (active.title && active.admitted && state.sessionName === undefined && state.goal == null && unnamedFirstTurn(entries, saved)) {
        this.enqueueNotification(() => {
          if (!active.title || !active.admitted || this.failure || this.active !== active ||
            this.cancellationInFlight === active || file !== this.sessionId ||
            active.abortState || active.commandFailure || active.localHandled || active.outcome !== "completed" ||
            active.terminal?.sessionSettled !== true || this.currentGoal) return;
          return this.host.update({
            sessionId: file, update: { sessionUpdate: "session_info_update", title: active.title,
              _meta: { lody: { titleSource: "generated" } } },
          });
        });
      }
    } catch {
      // Unsupported/oversized optional history cannot change the result of an already settled prompt.
      if (this.sessionId !== active.sessionFile) absorbPromptOutcome(active, "error");
    }
  }

  private async refreshPlan(active: ActivePrompt): Promise<void> {
    try {
      const state = asState(await this.rpc.optionalSnapshot("get_state", (_, exact) => {
        if (!exact) throw new Error("OMP did not identify the state response");
      }));
      if (this.active !== active || this.failure || active.sessionFile !== this.sessionId) return;
      if (state.sessionId !== this.nativeSessionId || state.sessionFile !== this.sessionId) {
        this.invalidateSession();
        absorbPromptOutcome(active, "error");
        return;
      }
      if (this.plan.value(state) === this.displayedPlan) return;
      const configuration = this.modelConfiguration(state, this.models);
      this.modelChoices = configuration.modelChoices;
      this.displayedPlan = configuration.plan;
      this.enqueueNotification(() => {
        if (this.failure || this.active !== active || this.sessionId !== active.sessionFile) return;
        return this.host.update({ sessionId: active.sessionFile,
          update: { sessionUpdate: "config_option_update", configOptions: configuration.configOptions } });
      });
    } catch {
      // Optional refresh cannot change a settled model outcome. A setter always probes afresh.
    }
  }

  private async completePrompt(active: ActivePrompt, frame: Record<string, unknown>): Promise<void> {
    let identityVerified = true;
    for (;;) {
      const retry = active.activities.retryDrain;
      if (retry) {
        await retry;
        if (this.active !== active) return;
        continue;
      }
      if (active.localHandled || active.commandFailure) {
        active.identityProbe ??= this.verifyLocalIdentity(active);
        identityVerified = await active.identityProbe;
      }
      if (this.active !== active) return;
      const observed = this.notificationTail;
      await observed;
      if (this.active !== active) return;
      if (this.notificationTail !== observed) continue;
      // A local ACK or rejection may have arrived during notification drain.
      if ((active.localHandled || active.commandFailure) && !active.identityProbe) continue;
      if (!active.planChecked && identityVerified && !active.commandFailure && this.displayedPlan !== undefined &&
        (this.displayedPlan || active.localHandled || /^\s*\/plan(?:\s|$)/i.test(active.submittedText ?? "")) &&
        active.terminal?.sessionSettled !== false) {
        active.planChecked = true;
        await this.refreshPlan(active);
        continue;
      }
      if (this.schedules && active.localHandled && !active.schedulesChecked && identityVerified && !active.abortState &&
        !active.commandFailure && active.outcome === "completed" && active.terminal?.sessionSettled === true) {
        active.schedulesChecked = true;
        await this.refreshSchedules(active);
        continue;
      }
      if (!active.cutChecked && !active.abortState && !active.localHandled && !active.commandFailure &&
        active.outcome === "completed" && active.terminal?.sessionSettled === true && this.nativeSessionId &&
        active.userEvidence && active.assistantEvidence) {
        active.cutChecked = true;
        await this.publishCut(active, active.userEvidence, active.assistantEvidence);
        continue;
      }
      if (active.suggestion && !active.abortState && !active.commandFailure && identityVerified &&
        active.outcome === "completed" && active.terminal?.sessionSettled !== false &&
        (active.admitted || active.localHandled)) {
        const draft = active.suggestion;
        active.suggestion = undefined;
        await this.publishSuggestion(active, draft);
        continue;
      }
      break;
    }
    if (active.terminal?.sessionSettled === false) return;
    const terminal = active.terminal ?? frame;
    const status = active.commandFailure || !identityVerified ? "error" : active.outcome;
    if (this.cancellationInFlight === active && active.abortState === "requested") {
      active.terminal = terminal;
      return;
    }
    this.active = undefined;
    if (this.cancellationInFlight === active) this.cancellationInFlight = undefined;
    if (status === "completed") active.resolve({ stopReason: "end_turn" });
    else if (status === "aborted") active.resolve({ stopReason: "cancelled" });
    else active.reject(active.commandFailure ?? new Error(this.errorMessage(terminal)));
  }

  private fail(error: Error): void {
    const safe = this.safeError(error);
    this.failure = safe;
    this.apps?.retire();
    this.steering.close();
    this.limits.retire(false);
    this.subagents?.retire();
    this.subagents = undefined;
    this.background = undefined;
    this.schedules = undefined;
    this.activity = undefined;
    this.dialogs.close();
    this.interruptSessionDrain?.();
    this.modelChangeFailure?.reject(safe);
    this.titleControl?.reject(safe);
    const active = this.active;
    this.active = undefined;
    this.cancellationInFlight = undefined;
    this.retries.abandon();
    active?.activities.dispose();
    active?.reject(safe);
    this.host.failure(safe);
  }

  private assertSession(sessionId: string): void {
    if (!this.sessionId || sessionId !== this.sessionId) throw new Error("OMP session identity does not match");
  }

  private cancelled(value: unknown): boolean {
    return z.object({ cancelled: z.literal(true) }).safeParse(value).success;
  }

  private errorMessage(_frame: Record<string, unknown>): string {
    return "OMP prompt failed";
  }

  private promptError(error: unknown): Error {
    return this.safeError(error instanceof Error ? error : new Error("OMP prompt failed"));
  }

  private safeError(error: Error): Error {
    const allowed = [
      "OMP RPC command failed",
      "OMP RPC connection closed",
      "OMP RPC stream closed",
      "OMP RPC connection failed",
      "OMP prompt failed",
    ];
    return new Error(allowed.includes(error.message) ? error.message : "OMP prompt failed");
  }
}
