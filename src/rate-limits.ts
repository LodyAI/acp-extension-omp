import type { RateLimitsGetRequest, RateLimitsSnapshot, RateLimitsUpdate, RateLimitWindow } from "acp-extension-core";
import { z } from "zod";
import type { OmpRpcTransport } from "./rpc-transport.js";

const id = z.string().refine((value) => !!value.trim());
export const limitsRequest = z.strictObject({
  sessionId: id.optional(), accountId: id.optional(), modelId: id.optional(),
});
const epoch = z.number().int().positive();
const limit = z.discriminatedUnion("stage", [
  z.object({ stage: z.literal("wrap_up"), resetsAtSec: epoch.optional(), extraUsage: z.boolean() }),
  z.object({
    stage: z.literal("low_priority"), resetsAtSec: epoch,
    allowanceLeftPercent: z.number().min(0).max(100).optional(),
  }),
]);
const identity = z.object({ sessionFile: id, sessionId: id });
const model = z.object({ provider: id, id });
const state = identity.extend({ model: model.optional(), usageLimit: z.unknown().optional() });
type Reading = { modelId?: string; snapshot: RateLimitsSnapshot };
type Selection = {
  sessionFile: string;
  sessionId: string;
  watch: boolean;
  revision: number;
  pending?: Promise<Reading>;
  refreshAgain?: boolean;
};

// OMP currently reports only a reached Claude subscription limit. The separate
// low-priority budget can outlive that limit and has no reset time on this wire.
function snapshot(provider: string | undefined, raw: unknown): RateLimitsSnapshot | undefined {
  if (raw === undefined) return { rateLimits: [] };
  if (!provider) return;
  if (provider !== "anthropic") return { rateLimits: [] };
  const current = limit.safeParse(raw).data;
  if (!current) return;
  const windows: RateLimitWindow[] = [{
    usedPercent: 100, windowDurationSeconds: null, resetsAtEpochSeconds: current.resetsAtSec ?? null,
  }];
  if (current.stage === "low_priority" && current.allowanceLeftPercent !== undefined) {
    windows.push({
      label: "low_priority", usedPercent: 100 - current.allowanceLeftPercent,
      windowDurationSeconds: null, resetsAtEpochSeconds: null,
    });
  }
  return {
    rateLimits: [{ limitId: "omp:anthropic:subscription", scope: { providerId: provider }, windows }],
    fetchedAtEpochSeconds: Math.floor(Date.now() / 1000),
  };
}

export class OmpRateLimits {
  private selected?: Selection;
  private preparing?: z.infer<typeof identity> & { stale?: boolean };
  private previous = "[]";

  constructor(
    private readonly rpc: OmpRpcTransport,
    private readonly send: (value: RateLimitsUpdate) => void,
  ) {}

  // Mark the wire position of the final state response before validation resumes.
  prepare(value: unknown): void {
    this.preparing = identity.safeParse(value).data;
  }

  bind(value: unknown): void {
    const pending = this.preparing;
    this.preparing = undefined;
    const current = state.safeParse(value).data;
    if (!current) return this.retire();
    const { sessionFile, sessionId } = current;
    const provider = current.model?.provider;
    this.selected = { sessionFile, sessionId, watch: provider === "anthropic", revision: 0 };
    if (pending?.stale) return this.refresh(true);
    const full = snapshot(provider, current.usageLimit);
    if (full) this.publish(full);
  }

  retire(clear = true): void {
    this.selected = this.preparing = undefined;
    if (clear) this.publish({ rateLimits: [] });
  }

  async query(filter: RateLimitsGetRequest): Promise<RateLimitsSnapshot> {
    const owner = this.selected;
    if (!owner || filter.accountId !== undefined ||
      (filter.sessionId !== undefined && filter.sessionId !== owner.sessionFile)) return { rateLimits: [] };
    const revision = owner.revision;
    const reading = await this.read(owner);
    if (owner !== this.selected || revision !== owner.revision) throw new Error("OMP quota selection changed");
    if (filter.modelId !== undefined && filter.modelId !== reading.modelId) return { rateLimits: [] };
    return reading.snapshot;
  }

  event(frame: Record<string, unknown>, promptId?: string): void {
    const owner = this.preparing ?? this.selected;
    if (!owner || "parentToolCallId" in frame || "subagentId" in frame || "parentTaskId" in frame ||
      ("sessionFile" in frame && frame.sessionFile !== owner.sessionFile) ||
      ("sessionId" in frame && frame.sessionId !== owner.sessionId && frame.sessionId !== owner.sessionFile)) return;
    const changed = frame.type === "model_changed";
    const notice = frame.type === "notice" && frame.source === "anthropic-slow-mode";
    if (!changed && !notice && frame.type !== "session_settled" &&
      !(frame.type === "prompt_result" && promptId && frame.id === promptId)) return;
    if (this.preparing) {
      this.preparing.stale = true;
      return;
    }
    this.refresh(changed || (notice && !this.selected?.watch));
  }

  private refresh(modelChanged = false): void {
    const owner = this.selected;
    if (!owner) return;
    if (modelChanged) {
      // A native model_changed carries no model ID. Discard any pre-change read.
      owner.watch = true;
      owner.revision++;
    }
    if (!owner.watch) return;
    if (owner.pending) owner.refreshAgain = true;
    else void this.read(owner).catch(() => {}); // Advisory refreshes never fail a conversation turn.
  }

  private read(owner: Selection): Promise<Reading> {
    return owner.pending ??= this.observe(owner).finally(() => {
      owner.pending = undefined;
      if (owner === this.selected && owner.refreshAgain) {
        owner.refreshAgain = false;
        // A newer notice can follow a read which did not yet have a selected model.
        void this.read(owner).catch(() => {});
      }
    });
  }

  private async observe(owner: Selection): Promise<Reading> {
    const revision = owner.revision;
    const raw = await this.rpc.optionalSnapshot("get_state");
    if (owner !== this.selected) throw new Error("OMP quota selection changed");
    // One conflicting identity is conclusive, even if OMP omitted the other field.
    if (raw && typeof raw === "object" &&
      (("sessionFile" in raw && raw.sessionFile !== owner.sessionFile) ||
        ("sessionId" in raw && raw.sessionId !== owner.sessionId))) {
      this.rpc.close();
      throw new Error("OMP selected a different session");
    }
    if (revision !== owner.revision) throw new Error("OMP quota selection changed");
    const current = state.safeParse(raw).data;
    const full = current && snapshot(current.model?.provider, current.usageLimit);
    if (!current || !full) throw new Error("OMP did not provide a valid quota snapshot");
    const selectedModel = current.model;
    owner.watch = selectedModel?.provider === "anthropic";
    this.publish(full);
    return {
      modelId: selectedModel && selectedModel.provider + "/" + selectedModel.id,
      snapshot: full,
    };
  }

  private publish(full: RateLimitsSnapshot): void {
    const key = JSON.stringify(full.rateLimits);
    if (key === this.previous) return;
    this.previous = key;
    this.send(full);
  }
}
