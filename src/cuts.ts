import { createHash } from "node:crypto";
import { z } from "zod";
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
const blob = /^blob:sha256:[a-f0-9]{64}$/u;
const cut = z.strictObject({ version: z.literal(1), turnId: z.string().regex(/^omp-v1-[a-f0-9]{64}$/u).optional() });

export function requestedCut(lody: unknown): string | undefined {
  if (!lody || typeof lody !== "object" || !("forkAtTurn" in lody)) return;
  const parsed = cut.safeParse(lody.forkAtTurn);
  if (!parsed.success) throw new Error("Invalid OMP historical forkAtTurn");
  return parsed.data.turnId;
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Session persistence externalizes images by SHA-256 of their decoded bytes. Never open a blob.
function imageReference(value: string): string | undefined {
  if (blob.test(value)) return value;
  if (value.startsWith("blob:")) return;
  const bytes = Buffer.from(value, "base64");
  if (!bytes.length || bytes.toString("base64") !== value) return;
  return "blob:sha256:" + createHash("sha256").update(bytes).digest("hex");
}

/** The transport message ID is ephemeral. Compare both public messages with their durable versions. */
export function messageEvidence(value: unknown, submittedText?: string): string | undefined {
  const parsed = data.safeParse(value);
  if (!parsed.success) return;
  const m = parsed.data;
  if (m.role === "user" && m.attribution !== undefined && m.attribution !== "user") return;
  if (m.role === "assistant" && (!m.model || !m.provider || (m.stopReason !== "stop" && m.stopReason !== "length"))) return;
  const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
  const visible = [];
  for (const block of blocks) {
    const chunk = text.safeParse(block);
    if (chunk.success) visible.push(chunk.data);
    else if (m.role === "user") {
      const picture = image.safeParse(block);
      if (!picture.success) return;
      const ref = imageReference(picture.data.data);
      if (!ref) return;
      visible.push({ ...picture.data, data: ref });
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
  // Never discard an unverified user image from both sides of a copy comparison.
  if (!before) {
    for (const value of [left, right]) {
      const item = z.object({ role: z.literal("user"), content: z.array(z.unknown()) }).safeParse(value);
      if (item.success && item.data.content.some((block) =>
        z.object({ type: z.literal("image") }).safeParse(block).success)) return true;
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
