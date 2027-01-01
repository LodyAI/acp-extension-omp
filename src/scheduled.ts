import { createHash } from "node:crypto";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import type { LodyTaskMeta } from "acp-extension-core";
import { z } from "zod";
import type { Entry } from "./history.js";

type Update = SessionNotification["update"];
type Registration = { identity: string; taskId: string; description: string };
type Change = { signature: string; updates: Update[] };
export type Schedules = { changes: Change[]; pending: Update[] };

const id = z.number().int().positive();
const time = z.number().int().nonnegative().max(8_640_000_000_000_000);
const snapshot = z.strictObject({
  nextId: id,
  prompts: z.array(z.strictObject({
    id, createdAt: time, dueAt: time, text: z.string().max(65_536).refine((text) => !!text.trim()),
  })).max(1024),
});
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function update({ taskId, description }: Registration, removed = false): Update {
  // Only the registration ended. Delivery, cancellation and model outcome are not observable here.
  const status = removed ? "completed" : "pending";
  const task: LodyTaskMeta = {
    version: 1, taskId, kind: "scheduled", status, description,
    ...(removed ? { summary: "Removed from the OMP schedule." } : {}),
  };
  const fields = { toolCallId: taskId, status, _meta: { lody: { task } } } as const;
  return removed ? { ...fields, sessionUpdate: "tool_call_update" }
    : { ...fields, sessionUpdate: "tool_call", kind: "other", title: description };
}

// OMP stores a full pending list in append order. Its scheduler follows the file, not the selected leaf.
// A missing or malformed snapshot must never manufacture a removal from otherwise valid history.
export function schedules(file: string, all: Entry[]): Schedules | undefined {
  const changes: Change[] = [];
  let live = new Map<number, Registration>();
  let next = 1;
  let count = 0;
  for (const row of all) {
    if (row.type !== "custom" || row.customType !== "scheduled_prompts") continue;
    const raw = row.data;
    if (!raw || typeof raw !== "object" || !("prompts" in raw) || !Array.isArray(raw.prompts) ||
      raw.prompts.length > 1024 || changes.length >= 4096 || (count += raw.prompts.length) > 65_536) return;
    const data = snapshot.safeParse(raw).data;
    if (!data || data.nextId < next) return;
    const current = new Map<number, Registration>();
    const updates: Update[] = [];
    // The array is sorted by due time, not by the order IDs were allocated.
    for (const item of data.prompts) {
      if (item.id >= data.nextId || current.has(item.id) || item.dueAt < item.createdAt) return;
      const identity = hash([item.createdAt, item.dueAt, item.text]);
      const prior = live.get(item.id);
      if (prior) {
        if (prior.identity !== identity) return;
        current.set(item.id, prior);
      } else {
        if (item.id < next) return;
        const taskId = "omp-scheduled-" + hash([file, item.id, item.createdAt]);
        const description = "Scheduled prompt · " + new Date(item.dueAt).toISOString();
        const registration = { identity, taskId, description };
        current.set(item.id, registration);
        updates.push(update(registration));
      }
    }
    if (changes.length && updates.length !== data.nextId - next) return;
    for (const [key, item] of live) if (!current.has(key)) updates.push(update(item, true));
    next = data.nextId;
    live = current;
    const signature = hash([row.id, next, Array.from(live, ([key, item]) => [key, item.identity])]);
    changes.push({ signature, updates });
  }
  return { changes, pending: Array.from(live.values(), (item) => update(item)) };
}

/** Discard delayed or rewritten snapshots. Never infer completion from a missing suffix. */
export class ScheduleCursor {
  private signatures?: string[];

  observe(snapshot: Schedules): Update[] {
    const prior = this.signatures;
    if (prior?.some((value, index) => snapshot.changes[index]?.signature !== value)) return [];
    this.signatures = snapshot.changes.map((change) => change.signature);
    return prior ? snapshot.changes.slice(prior.length).flatMap((change) => change.updates) : snapshot.pending;
  }
}
