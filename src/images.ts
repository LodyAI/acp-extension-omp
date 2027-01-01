import { createHash } from "node:crypto";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import { LODY_TOOL_NAMES, type LodySessionMeta } from "acp-extension-core";
import { z } from "zod";

const blob = /^blob:sha256:[a-f0-9]{64}$/u;
const mime = z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]);
// Reuse the candidate's inline image boundary. Never resolve an attachment or fetch a URI.
const maxImageBytes = 4 * 1024 * 1024;
export const inlineImage = z
  .object({
    type: z.literal("image"),
    mimeType: mime,
    data: z
      .string()
      .min(1)
      .max(4 * Math.ceil(maxImageBytes / 3)),
  })
  .refine(({ data, mimeType }) => {
    if (data.length > 4 * Math.ceil(maxImageBytes / 3)) return false;
    const bytes = Buffer.from(data, "base64");
    if (bytes.length > maxImageBytes || bytes.toString("base64") !== data) return false;
    switch (mimeType) {
      case "image/png":
        return bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
      case "image/jpeg":
        return bytes.subarray(0, 3).toString("hex") === "ffd8ff";
      case "image/gif":
        return ["GIF87a", "GIF89a"].includes(bytes.toString("latin1", 0, 6));
      case "image/webp":
        return bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP";
    }
  });

// Session persistence externalizes images by SHA-256 of their decoded bytes. Never open a blob.
export function imageReference(value: string): string | undefined {
  if (blob.test(value)) return value;
  if (value.startsWith("blob:")) return;
  const bytes = Buffer.from(value, "base64");
  if (!bytes.length || bytes.toString("base64") !== value) return;
  return "blob:sha256:" + createHash("sha256").update(bytes).digest("hex");
}

const id = z.string().max(1024).refine((value) => !!value.trim());
const origin = z.object({
  role: z.literal("assistant"), api: z.enum(["openai-responses", "openai-codex-responses"]),
  provider: id, responseId: id, model: id, synthetic: z.literal(false).optional(),
});
// Codex Responses stamps responseId only on the terminal message.
const partial = origin.extend({ responseId: id.optional() });
const generated = origin.extend({
  stopReason: z.enum(["stop", "length", "toolUse"]),
  content: z.array(z.unknown()),
  providerPayload: z.object({
    type: z.literal("openaiResponsesHistory"), provider: id, items: z.array(z.unknown()),
  }),
});
const call = z.object({
  type: z.literal("image_generation_call"), id, status: z.literal("completed"), result: z.string(),
});
const external = z.object({ type: z.literal("image"), mimeType: mime, data: z.string().regex(blob) });

type Update = SessionNotification["update"];
type Evidence = { type: "image"; toolCallId: string; mimeType: string; data: string };
type Generation = { evidence: Evidence; update?: Update };
const isType = (value: unknown, name: string) =>
  !!value && typeof value === "object" && "type" in value && value.type === name;

export function hasImage(message: unknown): boolean {
  if (!message || typeof message !== "object") return false;
  if ("content" in message && Array.isArray(message.content) &&
    message.content.some((block) => isType(block, "image"))) return true;
  // Truncation can leave only the provider's generation record. It still needs image proof.
  const payload = "providerPayload" in message ? message.providerPayload : undefined;
  return !!payload && typeof payload === "object" && "items" in payload && Array.isArray(payload.items) &&
    payload.items.some((item) => isType(item, "image_generation_call"));
}

/** Only terminal Responses history pairs a generated image with a stable native call ID. */
export function generations(value: unknown): Map<number, Generation> | undefined {
  const message = generated.safeParse(value).data;
  if (!message || message.providerPayload.provider !== message.provider) return;
  const records = message.providerPayload.items.filter((item) => isType(item, "image_generation_call"));
  if (!records.length || records.length > 64) return;
  const ids = new Set<string>();
  const result = new Map<number, Generation>();
  for (const [index, block] of message.content.entries()) {
    if (!isType(block, "image")) continue;
    const record = call.safeParse(records[result.size]).data;
    if (!record || ids.has(record.id)) return;
    ids.add(record.id);
    const inline = inlineImage.safeParse(block).data;
    const picture = inline ?? external.safeParse(block).data;
    if (!picture || picture.data !== record.result) return;
    const data = imageReference(picture.data);
    if (!data) return;
    const toolCallId = "omp-image-" + createHash("sha256")
      .update(JSON.stringify([message.provider, message.responseId, record.id])).digest("hex");
    const evidence: Evidence = { type: "image", toolCallId, mimeType: picture.mimeType, data };
    const lody = { toolName: LODY_TOOL_NAMES.imageGeneration } satisfies LodySessionMeta;
    result.set(index, { evidence, update: inline ? {
      sessionUpdate: "tool_call", toolCallId, title: "Image generation", status: "completed", kind: "other",
      content: [{ type: "content", content: inline }], _meta: { lody },
    } : undefined });
  }
  return result.size === records.length ? result : undefined;
}

type Frame = Record<string, unknown>;
const imageEnd = z.object({ type: z.literal("image_end"), contentIndex: z.number().int().nonnegative(), content: inlineImage });
const delta = z.object({ type: z.literal("text_delta"), contentIndex: z.number().int().nonnegative(), delta: z.string() });
type Slot = { index: number; mimeType: string; data: string } | { text: Update };

/** Buffer only public text after an image until the terminal payload proves the interleaving. */
export class ImageSequence {
  private readonly slots: Slot[] = [];
  private index = -1;
  private characters = 0;
  private count = 0;

  private constructor(
    readonly messageId: string, private readonly identity: z.infer<typeof partial>,
    private readonly publish: (update: Update) => void,
  ) {}

  static start(frame: Frame, known: (response: string) => boolean, publish: (update: Update) => void) {
    const message = partial.safeParse(frame.message).data;
    const messageId = id.safeParse(frame.messageId).data;
    if (!message || !messageId ||
      (message.responseId ? known(message.responseId) : message.api !== "openai-codex-responses")) return;
    return new ImageSequence(messageId, message, publish);
  }

  matches(frame: Frame, known: (response: string) => boolean): boolean {
    if (frame.messageId !== this.messageId || frame.type === "message_start") return false;
    const message = partial.safeParse(frame.message).data;
    if (!message || message.api !== this.identity.api || message.provider !== this.identity.provider ||
      message.model !== this.identity.model) return false;
    if (!this.identity.responseId && frame.type === "message_end") {
      return !!message.responseId && !known(message.responseId);
    }
    return message.responseId === this.identity.responseId;
  }

  observe(frame: Frame): boolean {
    const event = frame.assistantMessageEvent;
    if (isType(event, "image_end")) {
      const image = imageEnd.safeParse(event).data;
      if (!image || image.contentIndex <= this.index || this.count === 64 || this.slots.length >= 4096) return false;
      const data = imageReference(image.content.data);
      if (!data) return false;
      this.index = image.contentIndex;
      this.count++;
      this.slots.push({ index: this.index, mimeType: image.content.mimeType, data });
    } else if (isType(event, "text_delta")) {
      const part = delta.safeParse(event).data;
      if (!part || part.contentIndex < this.index ||
        (part.contentIndex === this.index && this.slots.length && !("text" in this.slots.at(-1)!))) return false;
      this.index = part.contentIndex;
      if (this.count && (this.slots.length >= 4096 || (this.characters += part.delta.length) > 1_048_576)) return false;
    }
    return true;
  }

  text(update: Update): void {
    if (this.count) this.slots.push({ text: update });
    else this.publish(update);
  }

  finish(message?: unknown): boolean {
    const images = this.count && message ? generations(message) : undefined;
    const verified = !!images && images.size === this.count && this.slots.every((slot) => {
      if ("text" in slot) return true;
      const image = images.get(slot.index);
      return !!image?.update && image.evidence.mimeType === slot.mimeType && image.evidence.data === slot.data;
    });
    for (const slot of this.slots) {
      if ("text" in slot) this.publish(slot.text);
      else if (verified) this.publish(images.get(slot.index)!.update!);
    }
    return verified;
  }
}
