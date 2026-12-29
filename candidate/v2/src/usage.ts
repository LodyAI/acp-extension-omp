import { SessionUsageAccumulator, type SessionUsageUpdate } from "acp-extension-core";
import { z } from "zod";
import type { Frame } from "./frames.js";

const counter = z.number().int().nonnegative();
const terminal = z.object({
  messageId: z.string().min(1),
  message: z.object({
    completedAt: z.number().int().positive().max(8_640_000_000_000_000),
    role: z.literal("assistant"),
    provider: z.string().min(1),
    model: z.string().min(1),
    usage: z.object({
      input: counter,
      output: counter,
      cacheRead: counter,
      cacheWrite: counter,
      reasoningTokens: counter.optional(),
      tokensMissing: z.literal(false).optional(),
      cost: z.object({ total: z.number().nonnegative().optional() }).nullish(),
    }),
  }),
});

export type TimedUsage = SessionUsageUpdate & {
  _meta: { lody: { usageScopeId: string; completedAtMs: number; usageOperationId: string; usageModel: string } };
};

/** One live accounting lifetime. A replay is a different data path, never a billing source. */
export class LiveUsage {
  private readonly ledger = new SessionUsageAccumulator();
  private readonly seen = new Set<string>();
  private readonly hasReasoningDetail = new Set<string>();
  incomplete = false;

  constructor(private readonly sessionId: string) {}

  observe(frame: Frame): TimedUsage | undefined {
    if (frame.type !== "message_end" || (frame.message as { role?: unknown } | null)?.role !== "assistant") return;
    const result = terminal.safeParse(frame);
    if (!result.success) {
      this.incomplete = true;
      return;
    }
    const { message, messageId } = result.data;
    const completedAtMs = message.completedAt;
    if (this.seen.has(messageId)) return;
    const { usage } = message;
    const model = message.provider + "/" + message.model;
    // OMP counts reasoning inside output. Core and both Lody consumers add
    // the two buckets, so they must be disjoint before accumulation.
    const reasoning = usage.reasoningTokens;
    if (reasoning !== undefined && reasoning > usage.output) {
      this.incomplete = true;
      return;
    }
    this.seen.add(messageId);
    const snapshot = this.ledger.update(this.sessionId, messageId, {
      [model]: {
        inputTokens: usage.input,
        outputTokens: usage.output - (reasoning ?? 0),
        cacheReadInputTokens: usage.cacheRead,
        cacheCreationInputTokens: usage.cacheWrite,
        ...(reasoning === undefined ? {} : { reasoningOutputTokens: reasoning }),
        ...(usage.cost?.total === undefined ? {} : { costUSD: usage.cost.total }),
      },
    });
    if (!snapshot?.delta || !snapshot._meta?.lody) {
      this.incomplete = true;
      return;
    }
    // Core zero-fills absent counters in the returned copy. Preserve absence
    // on this operation and in models with no reported breakdown so far.
    if (reasoning === undefined) {
      delete snapshot.usage.reasoningOutputTokens;
      delete snapshot.delta.usage.reasoningOutputTokens;
      delete snapshot.delta.modelUsage[model].reasoningOutputTokens;
    } else {
      this.hasReasoningDetail.add(model);
    }
    for (const [name, row] of Object.entries(snapshot.modelUsage ?? {})) {
      if (!this.hasReasoningDetail.has(name)) {
        delete row.reasoningOutputTokens;
        delete snapshot.delta.modelUsage[name].reasoningOutputTokens;
      }
    }
    return {
      ...snapshot,
      _meta: {
        lody: {
          ...snapshot._meta.lody,
          completedAtMs,
          usageOperationId: messageId,
          usageModel: model,
        },
      },
    };
  }
}
