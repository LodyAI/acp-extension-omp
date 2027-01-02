import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import { z } from "zod";
import { generations, hasImage, imageReference, inlineImage } from "./images.js";
import { historyPhase } from "./message-phase.js";
import { turns, verifyCut } from "./cuts.js";
import { schedules } from "./scheduled.js";
import { isDeepStrictEqual } from "node:util";

// A conventional name is necessary for discovery. It never establishes ownership by itself.
export const defaultSessionName = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.jsonl$/u;
const id = z.string().refine((v) => !!v.trim());
export const historyRequest = z.strictObject({ sessionId: id });
const entry = z.object({
  id, parentId: id.nullable(), activeLeafId: id.nullable().optional(), type: id, message: z.unknown(),
  customType: z.unknown().optional(), data: z.unknown().optional(), mode: z.unknown().optional(),
});
const snapshot = z.object({ entries: z.array(entry).max(100_000), leafId: id.nullable() });
const header = z.object({ type: z.literal("session"), id, cwd: id, version: z.literal(3) });
const title = z.object({ type: z.literal("title"), v: z.literal(1), title: z.string() });
const fileLimit = 32 * 1024 * 1024;
export type Entry = z.infer<typeof entry>;
export type Journal = { active: Entry[]; all: Entry[] };
type Update = SessionNotification["update"];

function invalid(): never {
  throw new Error("OMP session history is unavailable");
}

/** As in the previous v2 candidate, validate the cut before projecting a single message. */
function branch(entries: Entry[], leaf: string | null): Entry[] {
  const index = new Map(entries.map((row) => [row.id, row]));
  if (index.size !== entries.length) invalid();
  const verified = new Set<string>();
  for (const item of entries) {
    if (item.type === "session" || item.type === "title") invalid();
    const path = new Set<string>();
    let cursor: string | null = item.id;
    while (cursor !== null && !verified.has(cursor)) {
      const row = index.get(cursor);
      if (!row || path.has(cursor)) invalid();
      path.add(cursor);
      cursor = row.parentId;
    }
    for (const key of path) verified.add(key);
  }
  const active: Entry[] = [];
  while (leaf !== null) {
    const row = index.get(leaf);
    if (!row) invalid();
    active.push(row);
    leaf = row.parentId;
  }
  return active.reverse();
}

export function journal(value: unknown): Journal {
  const parsed = snapshot.safeParse(value);
  if (!parsed.success) invalid();
  const { entries, leafId } = parsed.data;
  return { active: branch(entries, leafId), all: entries };
}

export function activeHistory(value: unknown): Entry[] {
  return journal(value).active;
}

function unchanged(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.nlink === b.nlink &&
    a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
}

// Read only a stable, owned, single-link regular file. The project check also uses
// this for Git's bounded one-line worktree registration records.
export async function readOwnedText(file: string, limit: number, headerOnly = false): Promise<string> {
  const before = await lstat(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || !process.getuid || before.uid !== BigInt(process.getuid()) ||
    !before.size || (!headerOnly && before.size > limit) || !constants.O_NOFOLLOW || await realpath(file) !== file) invalid();
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!unchanged(before, await handle.stat({ bigint: true }))) invalid();
    const bytes = Buffer.alloc(Math.min(Number(before.size), limit));
    for (let offset = 0; offset < bytes.byteLength;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.byteLength - offset, offset);
      if (!bytesRead) invalid();
      offset += bytesRead;
    }
    if (!unchanged(before, await handle.stat({ bigint: true })) || await realpath(file) !== file ||
      !unchanged(before, await lstat(file, { bigint: true }))) invalid();
    const complete = headerOnly ? bytes.subarray(0, bytes.lastIndexOf(10) + 1) : bytes;
    return new TextDecoder("utf-8", { fatal: true }).decode(complete);
  } finally {
    await handle.close();
  }
}

async function readJournal(file: string): Promise<string> {
  const text = await readOwnedText(file, fileLimit);
  if (!text.endsWith("\n")) invalid();
  return text;
}

const projectHeader = header.extend({ additionalDirectories: z.tuple([]).optional() });

export async function verifyProjectHeader(file: string, nativeId: string, cwd: string): Promise<void> {
  const lines = (await readOwnedText(file, 64 * 1024, true)).split("\n", 2);
  const first: unknown = JSON.parse(lines[0]);
  const session = projectHeader.parse(title.safeParse(first).success ? JSON.parse(lines[1]) : first);
  // OMP resolves the recorded cwd lexically before entering it. An alias followed
  // by ".." could otherwise pass realpath here and execute in another directory.
  if (session.id !== nativeId || !isAbsolute(session.cwd) || resolve(session.cwd) !== session.cwd ||
    await realpath(session.cwd) !== cwd) invalid();
}

/** Only a never-activated native process can supply the current profile's project directory. */
async function coldRecord(file: string, cwd: string, anchor?: string, nativeId?: string) {
  try {
    if (!anchor || !nativeId || !isAbsolute(anchor) || resolve(anchor) !== anchor ||
      defaultSessionName.exec(basename(anchor))?.[1] !== nativeId || !isAbsolute(file) ||
      resolve(file) !== file || dirname(file) !== dirname(anchor)) invalid();
    const sessionId = defaultSessionName.exec(basename(file))?.[1];
    if (!sessionId) invalid();
    const text = await readJournal(file);
    const lines = text.slice(0, -1).split("\n", 100_003);
    if (lines.length > 100_002) invalid();
    const first: unknown = JSON.parse(lines[0]);
    const slot = title.safeParse(first).success;
    const metadata: unknown = slot ? JSON.parse(lines[1]) : first;
    const session = header.parse(metadata);
    if (session.id !== sessionId || !isAbsolute(session.cwd) || resolve(session.cwd) !== session.cwd ||
      await realpath(session.cwd) !== await realpath(cwd)) invalid();
    const records: unknown[] = lines.slice(slot ? 2 : 1).map((line) => JSON.parse(line));
    const entries = z.array(entry).max(100_000).parse(records);
    const last = entries.at(-1);
    const active = branch(entries, last?.activeLeafId !== undefined ? last.activeLeafId : last?.id ?? null);
    return { journal: { active, all: entries }, text, metadata, records };
  } catch {
    // Never forward a filesystem path, validation values, or partial JSON to the ACP peer.
    invalid();
  }
}

export async function coldHistory(file: string, cwd: string, anchor?: string, nativeId?: string): Promise<Journal> {
  return (await coldRecord(file, cwd, anchor, nativeId)).journal;
}

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

// OMP hydrates external images before serving get_entries. Normalize only the
// two native image fields. Compare all other fields, even ones ACP omits.
function comparableRecord(row: unknown): unknown {
  if (!object(row) || row.type !== "message" || !object(row.message) || !hasImage(row.message)) return row;
  const message = { ...row.message };
  if (Array.isArray(message.content)) {
    message.content = message.content.map((item: unknown) => {
      if (!object(item) || item.type !== "image") return item;
      const inline = inlineImage.safeParse(item).data;
      return inline ? { ...item, data: imageReference(inline.data) } : item;
    });
  }
  const payload = message.providerPayload;
  if (object(payload) && payload.type === "openaiResponsesHistory" && Array.isArray(payload.items)) {
    const items = payload.items.map((item: unknown) => {
      if (!object(item) || item.type !== "image_generation_call" || typeof item.result !== "string") return item;
      return { ...item, result: imageReference(item.result) ?? item.result };
    });
    message.providerPayload = { ...payload, items };
  }
  return { ...row, message };
}

// --fork copies every record, including off-branch history. Only an entire, completed
// active chain is equivalent to the requested cut. Never copy a later turn to trim it.
export async function startupSnapshot(file: string, cwd: string, anchor: string, anchorId: string,
  turnId?: string, expected?: Entry[]) {
  const source = await coldRecord(file, cwd, anchor, anchorId);
  const parent = projectHeader.safeParse(source.metadata).data;
  const { active, all } = source.journal;
  const last = turns(file, active).at(-1);
  const activation = (row: Entry) => row.type === "custom" && row.customType === "session_activation";
  if (!parent || parent.id === anchorId || !last || (turnId && last.turnId !== turnId) ||
    all.length !== active.length || all.some((row, i) => row !== active[i]) ||
    active.slice(last.index + 1).some((row) => !activation(row)) ||
    // The scheduler follows the whole file. Even a later interactive resume
    // must not arm a second copy of the parent's pending prompts.
    schedules(file, all)?.pending.length !== 0 ||
    all.some((row) => row.type === "mode_change" &&
      (row.mode === "goal" || row.mode === "goal_paused" || (row.data && typeof row.data === "object" && "goal" in row.data)))) invalid();

  if (expected) verifyForkHistory(file, expected, active);
  const targetId = randomUUID();
  const sameSource = async () => {
    if (await readJournal(file) !== source.text) invalid();
  };
  return {
    file, parentId: parent.id, targetId, sameSource,
    async verifyCopy(target: string, raw: unknown) {
      if (defaultSessionName.exec(basename(target))?.[1] !== targetId || target === file || target === anchor) invalid();
      const copy = await coldRecord(target, cwd, anchor, anchorId);
      const receipt = projectHeader.extend({ parentSession: z.literal(parent.id), forkTrigger: z.literal("fork") });
      const stored = copy.journal.all;
      const observed = journal(raw);
      const live = z.object({ entries: z.array(z.unknown()) }).parse(raw).entries;
      if (!receipt.safeParse(copy.metadata).success || stored.length !== all.length + 1 ||
        copy.journal.active.length !== stored.length || !activation(stored[all.length]) ||
        observed.active.length !== stored.length || live.length !== stored.length ||
        !isDeepStrictEqual(source.records, copy.records.slice(0, -1)) ||
        copy.records.some((row, i) => !isDeepStrictEqual(comparableRecord(row), comparableRecord(live[i])))) invalid();
      verifyForkHistory(file, active, observed.active);
      await sameSource();
    },
  };
}

// Bind the native mutation to the exact bytes validated here, including the selected leaf.
export async function archiveDigest(file: string, cwd: string, anchor: string, nativeId: string): Promise<string> {
  const { text } = await coldRecord(file, cwd, anchor, nativeId);
  return createHash("sha256").update(text).digest("hex");
}

const message = z.object({
  role: id, content: z.unknown(), synthetic: z.boolean().optional(), attribution: z.unknown(),
});
const text = z.object({ type: z.literal("text"), text: z.string() });
const call = z.object({ type: z.literal("toolCall"), id, name: id });
const result = z.object({ toolCallId: id, toolName: id, isError: z.boolean() });

export function verifyForkHistory(file: string, source: Entry[], selected: Entry[]): void {
  verifyCut(source, selected);
  // Compare the projected transcript as well as the entry chain, including intermediate tool results.
  // verifyCut has already compared image identities, including externalized representations.
  const publicTranscript = (rows: Entry[]) => historyUpdates(file, rows, false).filter(
    (update) => update.sessionUpdate !== "user_message_chunk" || update.content.type !== "image",
  );
  if (!isDeepStrictEqual(publicTranscript(source), publicTranscript(selected))) invalid();
}

export function historyUpdates(file: string, entries: Entry[], includeGenerated = true): Update[] {
  const cuts = new Map(turns(file, entries).map((turn) => [entries[turn.index].id, turn.turnId]));
  const updates: Update[] = [];
  const tools = new Map<string, string>();
  const seen = new Set<string>();
  for (const row of entries) {
    if (row.type !== "message") continue;
    const parsed = message.safeParse(row.message);
    if (!parsed.success) invalid();
    const { role, content, synthetic, attribution } = parsed.data;
    if (synthetic || (role === "user" && attribution !== undefined && attribution !== "user")) continue;
    if (role !== "user" && role !== "assistant" && role !== "toolResult") continue;
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
    if (!Array.isArray(blocks)) invalid();
    if (role === "toolResult") {
      const data = result.safeParse(row.message);
      if (!data.success) invalid();
      const { toolCallId, toolName, isError } = data.data;
      if (!tools.has(toolCallId)) continue;
      if (toolName !== tools.get(toolCallId)) invalid();
      tools.delete(toolCallId);
      const body = isError ? [] : blocks.flatMap((block) => {
        const value = text.safeParse(block);
        return value.success ? [{ type: "content" as const, content: value.data }] : [];
      });
      updates.push({ sessionUpdate: "tool_call_update", toolCallId,
        status: isError ? "failed" : "completed", ...(body.length ? { content: body } : {}) });
      continue;
    }
    const images = role === "assistant" && hasImage(row.message) ? generations(row.message) : undefined;
    for (const [index, block] of blocks.entries()) {
      const value = text.safeParse(block);
      if (value.success) {
        updates.push({ sessionUpdate: role === "user" ? "user_message_chunk" : "agent_message_chunk",
          content: value.data, messageId: row.id, ...historyPhase(row.message, block) });
      } else if (role === "user") {
        const inline = inlineImage.safeParse(block);
        if (inline.success) updates.push({ sessionUpdate: "user_message_chunk", content: inline.data, messageId: row.id });
      } else if (images?.has(index)) {
        const { evidence, update } = images.get(index)!;
        if (seen.has(evidence.toolCallId)) invalid();
        seen.add(evidence.toolCallId);
        if (includeGenerated && update) updates.push(update);
      } else {
        const tool = call.safeParse(block);
        if (!tool.success) continue;
        const { id: toolCallId, name } = tool.data;
        if (seen.has(toolCallId)) invalid();
        seen.add(toolCallId);
        tools.set(toolCallId, name);
        updates.push({ sessionUpdate: "tool_call", title: name, toolCallId, status: "in_progress", kind: "other" });
      }
      if (updates.length > 100_000) invalid();
    }
    const turnId = cuts.get(row.id);
    if (turnId) updates.push({ sessionUpdate: "session_info_update", _meta: { lody: { turnId } } });
  }
  return updates;
}
