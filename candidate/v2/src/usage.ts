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
    this.seen.add(messageId);
    const { usage } = message;
    const snapshot = this.ledger.update(this.sessionId, messageId, {
      [message.provider + "/" + message.model]: {
        inputTokens: usage.input,
        outputTokens: usage.output,
        cacheReadInputTokens: usage.cacheRead,
        cacheCreationInputTokens: usage.cacheWrite,
        ...(usage.reasoningTokens === undefined ? {} : { reasoningOutputTokens: usage.reasoningTokens }),
        ...(usage.cost?.total === undefined ? {} : { costUSD: usage.cost.total }),
      },
    });
    if (!snapshot?.delta || !snapshot._meta?.lody) {
      this.incomplete = true;
      return;
    }
    return {
      ...snapshot,
      _meta: {
        lody: {
          ...snapshot._meta.lody,
          completedAtMs,
          usageOperationId: messageId,
          usageModel: message.provider + "/" + message.model,
        },
      },
    };
  }
}
