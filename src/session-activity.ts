import type { LodySessionActivityState, LodySessionActivityUpdate } from "acp-extension-core";
import { z } from "zod";
import type { ActivityEvent, CompactionKey, OmpActivities } from "./activities.js";

const id = z.string().refine((s) => !!s.trim());
const payload = z.object({ details: z.unknown() });
const dispatch = z.object({
  async: z.object({
    type: z.literal("task"), jobId: id, jobIds: z.array(id).nonempty().optional(),
    state: z.enum(["running", "completed", "failed", "cancelled"]),
  }),
  progress: z.array(z.object({
    id, index: z.number().int().nonnegative(),
    status: z.enum(["pending", "running", "completed", "failed", "aborted"]),
  })).optional(),
});
type Report = z.infer<typeof dispatch>;
type Group = {
  initial: string[];
  members?: string;
  count: number;
  jobs: Set<string>;
  live: Set<string>;
};
type Candidate = { early?: Map<string, Report>; group?: Group };

function members(report: Report): string | undefined {
  return report.progress && JSON.stringify(report.progress.map((entry) => [entry.index, entry.id]));
}

// OMP returns one shared snapshot per task call. Inline rows have settled by tool return.
// A later wake has a new jobId but retains the original batch and progress identities.
function apply(group: Group, report: Report, claimed: Set<string>): void {
  const { async: job, progress } = report;
  if (JSON.stringify(job.jobIds) !== JSON.stringify(group.initial.length > 1 ? group.initial : undefined)) return;
  if (members(report) !== group.members) return;
  const fresh = !group.jobs.has(job.jobId);
  if (fresh ? !group.members || job.state !== "running" || claimed.has(job.jobId) : !group.live.has(job.jobId)) return;
  let count = 0;
  if (job.state === "running") {
    if (!progress && group.initial.length !== 1) return;
    count = progress?.filter(({ status }) => status === "pending" || status === "running").length ?? 1;
    if (!count || count > group.initial.length || (!fresh && count > group.count)) return;
  }
  // A lone live row belongs to this wake, even in a previously larger batch.
  if (fresh && count === 1) group.live.clear();
  claimed.add(job.jobId);
  group.jobs.add(job.jobId);
  if (count) group.live.add(job.jobId);
  else group.live.clear();
  group.count = count;
}

export class OmpSessionActivity {
  private readonly calls = new Map<string, Candidate>();
  // A native pair can outlive a command. Remember who actually received its
  // start so a late end cannot be credited to the next tool with the same name.
  private readonly native = new Map<CompactionKey | "initial", string | undefined>();
  private readonly bound = new Map<CompactionKey, OmpActivities>();
  private retrying = false;
  private waiting = false;
  private shells = 0;
  private root = false;
  private previous: LodySessionActivityState = "idle";
  private previousCount = 0;

  constructor(
    private readonly sessionId: string,
    private readonly seen: Set<string>,
    private readonly claimed: Set<string>,
    private readonly send?: (level: LodySessionActivityUpdate) => void,
  ) {}

  get running(): boolean { return this.root; }

  begin(streaming: boolean, compacting: boolean): void {
    this.root = streaming;
    if (compacting) this.native.set("initial", undefined);
    this.publish();
  }

  dialog(waiting: boolean): void {
    this.waiting = waiting;
    this.publish();
  }

  settle(): void {
    this.root = false;
    this.retrying = false;
    this.native.clear();
    this.bound.clear();
    this.shells = 0;
    for (const [id, call] of this.calls) {
      if (call.group) {
        call.group.count = 0;
        call.group.live.clear();
      } else this.calls.delete(id);
    }
    this.publish();
  }

  retire(): void {
    this.waiting = false;
    this.settle();
  }

  releaseCompactions(owner: OmpActivities): void {
    for (const [key, tool] of this.bound) if (tool === owner) this.bound.delete(key);
    this.publish();
  }

  observeActivity(frame: ActivityEvent, shells: number, target?: OmpActivities): void {
    this.shells = shells;
    if (frame.type === "auto_retry_start") this.retrying = true;
    else if (frame.type === "auto_retry_end") this.retrying = false;
    else {
      const key = "action" in frame ? frame.action : "manual";
      const start = frame.type === "manual_compaction_start" || frame.type === "auto_compaction_start";
      const original = this.native.get(key);
      // The original ID can close a native pair after its tool has gone away.
      // An unlabelled end prefers the older native pair over a fresh reservation.
      const nativeEnd = frame.promptId === undefined
        ? this.native.has(key) || this.native.has("initial") : frame.promptId === original;
      if (!start && nativeEnd) {
        if (target?.promptId !== original) target = undefined;
        this.native.delete("initial");
        this.native.delete(key);
      } else if (frame.promptId !== undefined && frame.promptId !== target?.promptId) return;
      else if (!start) {
        if (target && this.bound.get(key) === target) this.bound.delete(key);
      } else if (target && (frame.promptId !== undefined || target.scope === "manual")) {
        if (original === target.promptId) this.native.delete(key);
        this.bound.set(key, target);
      } else {
        if (this.native.has(key) || (target && this.bound.get(key) === target)) return;
        if (this.native.has("initial")) target = undefined;
        this.native.set(key, target?.promptId);
      }
    }
    this.publish();
    target?.accept(frame);
  }

  observe(frame: Record<string, unknown>, allowStart: boolean, shells: number): void {
    this.shells = shells;
    switch (frame.type) {
      case "agent_start": this.root = true; break;
      case "agent_end":
        if (Array.isArray(frame.messages) && (frame.yielded === true ||
          (frame.yielded === undefined && (frame.isTerminal === undefined || frame.isTerminal === true)))) this.root = false;
        break;
      case "session_settled": return this.settle();
      case "tool_execution_start":
      case "tool_execution_end":
      case "tool_execution_update":
        if (this.send && frame.toolName === "task" && typeof frame.toolCallId === "string" && frame.toolCallId.trim()) {
          this.task(frame.toolCallId, frame, allowStart);
        }
        break;
      default: return;
    }
    this.publish();
  }

  private task(key: string, frame: Record<string, unknown>, allowStart: boolean): void {
    if (frame.type === "tool_execution_start") {
      if (this.seen.has(key)) {
        if (!this.calls.get(key)?.group) this.calls.delete(key);
      } else if (allowStart) this.calls.set(key, {});
      this.seen.add(key);
      return;
    }
    const call = this.calls.get(key);
    if (!call) return;
    const end = frame.type === "tool_execution_end";
    const raw = end ? frame.result : frame.partialResult;
    const report = dispatch.safeParse(payload.safeParse(raw).data?.details).data;
    const signature = report && JSON.stringify([report.async.jobId, report.async.jobIds, members(report)]);
    if (!end) {
      if (!report || !signature) return;
      if (call.group) apply(call.group, report, this.claimed);
      else {
        const early = call.early ??= new Map();
        const prior = early.get(signature);
        if (!prior || prior.async.state === "running") early.set(signature, report);
      }
      return;
    }
    if (call.group) return;
    if (!report || !signature) {
      this.calls.delete(key);
      return;
    }
    const initial = report.async.jobIds ?? [report.async.jobId];
    if (initial[0] !== report.async.jobId || new Set(initial).size !== initial.length ||
      initial.some((id) => this.claimed.has(id)) ||
      (report.async.jobIds && initial.length < 2) || (initial.length > 1 && !report.progress) ||
      (report.progress && (new Set(report.progress.map((row) => row.id)).size !== report.progress.length ||
        new Set(report.progress.map((row) => row.index)).size !== report.progress.length))) {
      this.calls.delete(key);
      return;
    }
    const group = { initial, members: members(report), count: 0, jobs: new Set(initial), live: new Set<string>() };
    group.count = report.async.state === "running"
      ? report.progress?.filter(({ status }) => status === "pending" || status === "running").length ?? 1 : 0;
    if (group.count > initial.length || (report.async.state === "running" && !group.count)) {
      this.calls.delete(key);
      return;
    }
    for (const id of initial) this.claimed.add(id);
    call.group = group;
    if (group.count) group.live.add(report.async.jobId);
    const early = call.early?.get(signature);
    if (early) apply(group, early, this.claimed);
    call.early = undefined;
  }

  private publish(): void {
    if (!this.send) return;
    const state = this.waiting ? "requires_action" :
      this.root || this.retrying || this.native.size || this.bound.size ? "running" : "idle";
    let count = this.shells;
    for (const call of this.calls.values()) count += call.group?.count ?? 0;
    if (this.previous === state && this.previousCount === count) return;
    this.previous = state;
    this.previousCount = count;
    this.send({ version: 1, sessionId: this.sessionId, state, backgroundTaskCount: count });
  }
}
