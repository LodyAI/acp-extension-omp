import { isAbsolute, normalize, relative, sep } from "node:path";
import type { AgentThought, DiffChange, ToolCallContent } from "acp-sdk-preview/experimental/v2";
import { z } from "zod";

const summary = z.object({
  type: z.literal("thinking"),
  summary: z.literal(true),
  thinking: z.string().min(1),
  redacted: z.literal(false).optional(),
});
export function publicThought(
  messageId: string,
  blocks: unknown,
): (AgentThought & { sessionUpdate: "agent_thought" }) | undefined {
  if (!Array.isArray(blocks)) return;
  const content = blocks.flatMap((block) => {
    const parsed = summary.safeParse(block);
    return parsed.success ? [{ type: "text" as const, text: parsed.data.thinking }] : [];
  });
  return content.length ? { sessionUpdate: "agent_thought", messageId, content } : undefined;
}

const snapshot = z.object({
  path: z.string(),
  oldText: z.string().optional(),
  newText: z.string().optional(),
  op: z.enum(["create", "update", "delete"]).optional(),
  move: z.string().optional(),
  sourcePath: z.string().optional(),
  isError: z.literal(false).optional(),
  snapshotsPruned: z.literal(false).optional(),
  rejected: z.never().optional(),
  errorKind: z.never().optional(),
});

function inside(cwd: string, path: string) {
  if (!isAbsolute(path) || normalize(path) !== path || /[\x00-\x1f\x7f]/.test(path)) return false;
  const name = relative(cwd, path);
  return !!name && name !== ".." && !name.startsWith(".." + sep) && !isAbsolute(name);
}

// A single bounded hunk from exact before/after snapshots, never from tool
// arguments, human-oriented diff previews, terminal output or a filesystem read.
function patch(cwd: string, path: string, before: string, after: string) {
  const name = relative(cwd, path).split(sep).join("/");
  if (
    !/^[A-Za-z0-9_.\/-]+$/.test(name) ||
    before.includes("\0") ||
    after.includes("\0") ||
    before.length + after.length > 128 * 1024
  )
    return;
  const a = before.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const b = after.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let first = 0;
  while (first < a.length && a[first] === b[first]) first++;
  let endA = a.length,
    endB = b.length;
  while (endA > first && endB > first && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const from = Math.max(0, first - 3);
  const context = Math.min(3, a.length - endA);
  const range = (end: number) => [end + context > from ? from + 1 : 0, end + context - from].join(",");
  const line = (prefix: string) => (value: string) =>
    prefix + value + (value.endsWith("\n") ? "" : "\n\\ No newline at end of file\n");
  const text =
    "diff --git a/" +
    name +
    " b/" +
    name +
    "\n--- a/" +
    name +
    "\n+++ b/" +
    name +
    "\n@@ -" +
    range(endA) +
    " +" +
    range(endB) +
    " @@\n" +
    a.slice(from, first).map(line(" ")).join("") +
    a.slice(first, endA).map(line("-")).join("") +
    b.slice(first, endB).map(line("+")).join("") +
    a
      .slice(endA, endA + context)
      .map(line(" "))
      .join("");
  return Buffer.byteLength(text) <= 64 * 1024 ? { format: "git_patch" as const, text } : undefined;
}

export function editContent(
  cwd: string | undefined,
  tool: string,
  details: unknown,
): { content?: ToolCallContent[] } {
  if (!cwd || !isAbsolute(cwd) || tool !== "edit") return {};
  const files = z
    .object({ perFileResults: z.array(z.unknown()).min(1).max(100), rejected: z.never().optional() })
    .safeParse(details);
  const items = files.success ? files.data.perFileResults : [details];
  const paths = new Set<string>();
  const changes: DiffChange[] = [];
  let rendered;
  for (const value of items) {
    const item = snapshot.safeParse(value);
    if (!item.success) return {};
    const { path, op, oldText, newText, move, sourcePath } = item.data;
    if (!inside(cwd, path) || paths.has(path)) return {};
    paths.add(path);
    if (move !== undefined || sourcePath !== undefined) {
      if (
        !sourcePath ||
        move !== path ||
        !inside(cwd, sourcePath) ||
        sourcePath === path ||
        oldText === undefined ||
        newText === undefined ||
        op !== "update"
      )
        return {};
      changes.push({ operation: "move", oldPath: sourcePath, path });
    } else if (op === "create" && oldText === undefined && newText !== undefined)
      changes.push({ operation: "add", path });
    else if (op === "delete" && newText === undefined && oldText !== undefined)
      changes.push({ operation: "delete", path });
    else if ((op === "update" || !op) && oldText !== undefined && newText !== undefined && oldText !== newText) {
      changes.push({ operation: "modify", path });
      if (items.length === 1) rendered = patch(cwd, path, oldText, newText);
    } else return {};
  }
  return { content: [{ type: "diff", changes, ...(rendered ? { patch: rendered } : {}) }] };
}
