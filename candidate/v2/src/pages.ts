import { z } from "zod";
import type { NativeRpc } from "./rpc-transport.js";
import type { Root } from "./session.js";

const id = z.string().min(1);
const page = z.object({
  sessionFile: id,
  sessionId: id,
  cwd: id,
  leafId: id.nullable(),
  running: z.boolean(),
  settled: z.boolean(),
  jobs: z.unknown(),
  children: z.unknown(),
  entries: z.array(z.object({ id, parentId: id.nullable() }).loose()),
  page: z.object({
    snapshot: id,
    baseId: id.nullable(),
    offset: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    next: id.optional(),
  }),
});

export type Window = { messageId: string } | { afterId?: string };
/** A continuation is valid only for the same binding, selected branch, revision and ordered range.
 * No output, including replay_complete, is delivered from an incomplete snapshot. */
export async function readCut(rpc: NativeRpc, root: Root, selection: Window = {}) {
  const { sessionFile, sessionId, cwd } = root;
  if (!rpc.supportsHistoryPages) return { value: await rpc.request("read_session", { sessionFile }), baseId: null };
  const entries: z.infer<typeof page>["entries"] = [];
  const used = new Set<string>();
  let cursor: string | undefined;
  let header: string | undefined;
  let previous: string | null = null;
  while (true) {
    const fields = cursor === undefined ? selection : { cursor };
    const raw: unknown = await rpc.request("read_session", { sessionFile, paged: true, ...fields });
    const { entries: rows, page: meta, ...cut } = page.parse(raw);
    const { snapshot, total, baseId, offset, next } = meta;
    const identity = JSON.stringify({ snapshot, total, baseId, ...cut });
    if (header === undefined) {
      header = identity;
      if (cut.sessionFile !== sessionFile || cut.sessionId !== sessionId || cut.cwd !== cwd)
        throw new Error("Changed history owner");
      if ("messageId" in selection) {
        if (total !== 1 || cut.leafId !== selection.messageId) throw new Error("Wrong message in receipt lookup");
      } else if (baseId !== null && selection.afterId !== baseId) throw new Error("Wrong branch boundary");
      previous = baseId;
    }
    if (
      header !== identity ||
      offset !== entries.length ||
      offset + rows.length > total ||
      (!rows.length && total !== 0)
    )
      throw new Error("Discontinuous history");
    for (const entry of rows) {
      if (entry.parentId !== previous || entry.id === baseId) throw new Error("Broken history parent");
      entries.push(entry);
      previous = entry.id;
    }
    if (next === undefined) {
      if (entries.length !== total || cut.leafId !== previous) throw new Error("Incomplete history");
      return { value: { ...cut, entries }, baseId };
    }
    if (used.has(next) || entries.length === total) throw new Error("Repeated history cursor");
    used.add(next);
    cursor = next;
  }
}
