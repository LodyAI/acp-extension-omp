import { z } from "zod";
import type { LodySessionMeta } from "acp-extension-core";

const assistant = z.object({
  role: z.literal("assistant"),
  api: z.enum(["openai-responses", "openai-codex-responses"]),
  responseId: z.string().optional(),
  synthetic: z.literal(false).optional(),
  content: z.unknown(),
});
const part = z.object({
  type: z.literal("text"), text: z.string(), textSignature: z.string().max(4096),
});
const signature = z.strictObject({
  v: z.literal(1), id: z.string().refine((id) => !!id.trim()),
  phase: z.enum(["commentary", "final_answer"]),
});
const delta = z.object({ type: z.literal("text_delta"), contentIndex: z.number().int().nonnegative(), partial: z.unknown().optional() });

function metadata(raw?: string) {
  if (raw?.startsWith("{")) {
    try {
      const result = signature.safeParse(JSON.parse(raw));
      if (result.success) {
        const lody = { messagePhase: result.data.phase } satisfies LodySessionMeta;
        return { _meta: { lody } };
      }
    } catch {
      // A provider signature can also be opaque. It is never part of the public text.
    }
  }
  return {};
}

export function historyPhase(message: unknown, block: unknown) {
  return assistant.safeParse(message).success ? metadata(part.safeParse(block).data?.textSignature) : {};
}

function signatureAt(message: z.infer<typeof assistant>, index: number): string | undefined {
  if (Array.isArray(message.content)) return part.safeParse(message.content[index]).data?.textSignature;
}

/** One Responses message can carry multiple phases. Never borrow the phase of an adjacent block. */
export function streamPhase(frame: Record<string, unknown>) {
  const event = delta.safeParse(frame.assistantMessageEvent).data;
  const message = assistant.safeParse(frame.message).data;
  if (!event || !message) return {};
  const raw = signatureAt(message, event.contentIndex);
  if (event.partial !== undefined) {
    const other = assistant.safeParse(event.partial).data;
    if (!other || other.api !== message.api || other.responseId !== message.responseId ||
      signatureAt(other, event.contentIndex) !== raw) return {};
  }
  return metadata(raw);
}
