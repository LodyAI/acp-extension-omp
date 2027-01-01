import { z } from "zod";
import type { Entry } from "./history.js";

const plainUser = z.strictObject({
  role: z.literal("user"), timestamp: z.number().nonnegative(),
  attribution: z.literal("user").optional(), synthetic: z.literal(false).optional(),
  steering: z.literal(false).optional(), liveSteered: z.literal(false).optional(),
  content: z.union([z.string(), z.array(z.strictObject({ type: z.literal("text"), text: z.string() })).nonempty()]),
});
const message = z.object({ role: z.enum(["assistant", "toolResult"]) });

// The durable cut intentionally hashes public content only. Inspect raw origins separately.
export function supportsTitle(frame: Record<string, unknown>): boolean {
  if ("parentToolCallId" in frame || "parentTaskId" in frame || "subagentId" in frame) return false;
  const raw = frame.message;
  if (!raw || typeof raw !== "object" || !("role" in raw)) return false;
  return raw.role !== "user" || plainUser.safeParse(raw).success;
}

// Call only after both live messages match the durable completed cut. An inactive branch
// or a prior rename (even one that cleared the title) makes this an ambiguous first turn.
export function unnamedFirstTurn(entries: Entry[], snapshot: unknown): boolean {
  if (!snapshot || typeof snapshot !== "object" || !("entries" in snapshot) ||
    !Array.isArray(snapshot.entries) || snapshot.entries.length !== entries.length) return false;
  let first = true;
  for (const row of entries) {
    if (row.type === "title_change" || row.type === "compaction" || row.type === "branch_summary") return false;
    if (row.type !== "message") continue;
    if (!(first ? plainUser : message).safeParse(row.message).success) return false;
    first = false;
  }
  return !first;
}

const privateText = /[\/\\@=$<>\x60{}|]|\p{Cc}|\p{Cs}|[\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069]|[\w+-]{27}|(?:\d[ -]?){4}|\b(?:api[-_ ]?key|token|secret|password|passwd|passcode|passphrase|pin|otp|totp|2fa|mfa|(?:one[- ]time|verification|security|recovery|backup|auth) (?:code|password)|bearer|authorization|private[-_ ]?key|sk-[\w-]+|gh[pousr]_\w+)\b|密[码碼]|密[钥鑰]|令牌|[验驗][证證][码碼]|口令/iu;
const preamble = /^(?:(?:could|would|can) you(?: please)? |please |(?:请(?:你)?|麻烦(?:你)?)(?:帮我)?\s*|帮我\s*)/iu;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// The host can prepend private Role or Config instructions without labelling them. A line
// break is ambiguous unless it starts a known host suffix. Never use text after that break.
const hostSuffix = /^(?:The following are system instructions\.|Use the available Lody MCP tools\b|Project group:|The feedback postId is )/iu;

/** Only extract a subject from an unambiguous single-line request. */
export function generatedTitle(prompt: string): string | undefined {
  const first = prompt.split(/[\r\n\u2028\u2029]/u, 1)[0];
  const suffix = prompt.slice(first.length).trim();
  if (suffix && !hostSuffix.test(suffix)) return;
  const line = first.trim().replace(/[ \t]+/gu, " ");
  if (line.length > 4096 || !/^\p{L}/u.test(line) || privateText.test(line) || hostSuffix.test(line)) return;
  const subject = line.split(/[。！？!?]|[.](?=\s|$)/u, 1)[0].replace(preamble, "").trim();
  if (!/^\p{L}/u.test(subject) || !/\p{L}.*\p{L}/u.test(subject)) return;
  let result = "";
  let length = 0;
  for (const { segment } of graphemes.segment(subject.replace(/^[a-z]/u, (c) => c.toUpperCase()))) {
    if (++length > 56 || result.length + segment.length > 96) return result ? result.trimEnd() + "…" : undefined;
    result += segment;
  }
  return result;
}
