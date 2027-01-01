import { createHash } from "node:crypto";
import { z } from "zod";
import { generations, hasImage, imageReference } from "./images.js";
import type { Entry } from "./history.js";

const key = z.string().min(1);
const data = z.object({
  role: z.enum(["user", "assistant"]), content: z.union([z.string(), z.array(z.unknown())]),
  timestamp: z.number().nonnegative(), synthetic: z.literal(false).optional(),
  attribution: z.string().optional(), provider: key.optional(), model: key.optional(), responseId: key.optional(),
  stopReason: key.optional(),
});
const nativeRole = z.object({ role: key });
const nonPublic = z.object({ type: z.enum(["thinking", "redactedThinking"]) });
const text = z.object({ type: z.literal("text"), text: z.string() });
const image = z.object({ type: z.literal("image"), mimeType: key, data: key });
const cut = z.strictObject({ version: z.literal(1), turnId: z.string().regex(/^omp-v1-[a-f0-9]{64}$/u).optional() });

export function requestedCut(lody: unknown): string | undefined {
  if (!lody || typeof lody !== "object" || !("forkAtTurn" in lody)) return;
  const parsed = cut.safeParse(lody.forkAtTurn);
  if (!parsed.success) throw new Error("Invalid OMP historical forkAtTurn");
  return parsed.data.turnId;
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** The transport message ID is ephemeral. Compare both public messages with their durable versions. */
export function messageEvidence(value: unknown, submittedText?: string): string | undefined {
  const parsed = data.safeParse(value);
  if (!parsed.success) return;
  const m = parsed.data;
  if (m.role === "user" && m.attribution !== undefined && m.attribution !== "user") return;
  if (m.role === "assistant" && (!m.model || !m.provider || (m.stopReason !== "stop" && m.stopReason !== "length"))) return;
  const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
  const visible = [];
  const containsImage = m.role === "assistant" && hasImage(value);
  const images = containsImage ? generations(value) : undefined;
  if (containsImage && !images) return;
  for (const [index, block] of blocks.entries()) {
    const chunk = text.safeParse(block);
    if (chunk.success) visible.push(chunk.data);
    else if (m.role === "user") {
      const picture = image.safeParse(block);
      if (!picture.success) return;
      const ref = imageReference(picture.data.data);
      if (!ref) return;
      visible.push({ ...picture.data, data: ref });
    } else if (images?.has(index)) {
      visible.push(images.get(index)!.evidence);
    } else if (!nonPublic.safeParse(block).success) {
      return;
    }
  }
  if (!visible.length || !visible.some((item) => item.type !== "text" || item.text.trim())) return;
  if (submittedText !== undefined &&
    visible.flatMap((item) => item.type === "text" ? [item.text] : []).join("") !== submittedText) return;
  return hash([m.role, m.timestamp, m.provider, m.model, m.responseId, m.stopReason, visible]);
}

type Turn = { turnId: string; user: string; assistant: string; index: number };

/** Intermediate tools, assistant retries and incomplete final messages cannot create a cut. */
export function turns(file: string, entries: Entry[]): Turn[] {
  const result: Turn[] = [];
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  let user: string | undefined;
  let pending: Turn | undefined;
  for (const [index, item] of entries.entries()) {
    if (item.type !== "message") continue;
    const role = nativeRole.safeParse(item.message).data?.role;
    if (role === "user") {
      if (pending) result.push(pending);
      user = messageEvidence(item.message);
      pending = undefined;
    } else if (role === "assistant" || role === "toolResult") {
      pending = undefined;
      const assistant = messageEvidence(item.message);
      if (user && assistant) {
        const signature = user + assistant;
        if (seen.has(signature)) ambiguous.add(signature);
        seen.add(signature);
        const turnId = "omp-v1-" + hash([file, item.id, user, assistant]);
        pending = { turnId, user, assistant, index };
      }
    }
  }
  if (pending) result.push(pending);
  return result.filter((turn) => !ambiguous.has(turn.user + turn.assistant));
}

export function completedTurn(file: string, entries: Entry[], user: string, assistant: string): string | undefined {
  const matches = turns(file, entries).filter((turn) => turn.user === user && turn.assistant === assistant);
  if (matches.length !== 1 || entries.slice(matches[0].index + 1).some((row) => row.type === "message")) return;
  return matches[0].turnId;
}

export function throughTurn(file: string, entries: Entry[], turnId: string): Entry[] {
  const point = turns(file, entries).find((turn) => turn.turnId === turnId);
  if (!point) throw new Error("OMP forkAtTurn is not on the selected branch");
  return entries.slice(0, point.index + 1);
}

function changedMessage(left: unknown, right: unknown): boolean {
  const before = messageEvidence(left);
  if (before !== messageEvidence(right)) return true;
  // An intermediate assistant tool turn has no cut of its own. Still compare every image.
  if (!before && [left, right].some((message) => {
    const role = nativeRole.safeParse(message).data?.role;
    return (role === "user" || role === "assistant") && hasImage(message);
  })) {
    const a = generations(left);
    const b = generations(right);
    if (!a || !b || a.size !== b.size) return true;
    for (const [index, picture] of a) {
      if (hash(picture.evidence) !== hash(b.get(index)?.evidence ?? null)) return true;
    }
  }
  return false;
}

export function verifyCut(source: Entry[], selected: Entry[]): void {
  if (selected.length < source.length ||
    source.some((row, index) => row.id !== selected[index].id || row.type !== selected[index].type ||
      row.parentId !== selected[index].parentId || (row.type === "message" &&
        changedMessage(row.message, selected[index].message))) ||
    selected.slice(source.length).some((row) => row.type !== "custom")) {
    throw new Error("OMP did not preserve the requested fork boundary");
  }
}
