import { z } from "zod";
import type { AgentMessage, AgentThought, ToolCallUpdate, UserMessage } from "acp-sdk-preview/experimental/v2";
import { publicThought, editContent } from "./projection.js";
import { belongsTo, toolOutcome } from "./tool-outcome.js";
import { Plans, type PlanEvent } from "./plans.js";
import { terminalIdFor } from "./background.js";
import type { TerminalUpdate } from "acp-sdk-preview/experimental/v2";

const text = z.object({ type: z.literal("text"), text: z.string() });
const link = z.object({
  type: z.literal("resource_link"),
  uri: z.string().min(1),
  name: z.string(),
  title: z.string().nullish(),
  description: z.string().nullish(),
  mimeType: z.string().nullish(),
  size: z.number().int().nonnegative().nullish(),
});

const maxImageBytes = 4 * 1024 * 1024;
const image = z
  .object({
    type: z.literal("image"),
    mimeType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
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
// Deliberately omit arbitrary client metadata. Never fetch a URI or reinterpret a block as a command.
export const inputBlocks = z
  .array(z.discriminatedUnion("type", [text, link, image]))
  .min(1)
  .refine((blocks) => {
    const pictures = blocks.filter((block) => block.type === "image");
    return (
      pictures.length <= 8 &&
      pictures.reduce((size, block) => size + Buffer.byteLength(block.data, "base64"), 0) <= maxImageBytes
    );
  });
export type Blocks = z.infer<typeof inputBlocks>;

export function literalText(blocks: Blocks): string {
  return blocks
    .filter((block) => block.type !== "image")
    .map((block) =>
      block.type === "text"
        ? block.text
        : JSON.stringify({
            name: block.name,
            uri: block.uri,
            title: block.title ?? undefined,
            description: block.description ?? undefined,
            mimeType: block.mimeType ?? undefined,
            size: block.size ?? undefined,
          }),
    )
    .join("\n");
}

function submitted(layout: unknown, blocks: { type: string }[]): Blocks {
  const images = blocks.filter((block) => block.type === "image").map((block) => image.parse(block));
  const slots = z
    .array(z.discriminatedUnion("type", [text, link, z.strictObject({ type: z.literal("image") })]))
    .min(1)
    .parse(layout);
  let index = 0;
  const result = slots.map((slot) => (slot.type === "image" ? images[index++] : slot));
  if (index !== images.length) throw new Error("Image count changed");
  const layoutBlocks = inputBlocks.parse(result);
  const insertedText = blocks.filter((block) => block.type === "text").map((block) => text.parse(block).text);
  if (insertedText.length > 1 || literalText(layoutBlocks) !== (insertedText[0] ?? ""))
    throw new Error("Unverified input layout");
  return layoutBlocks;
}

const id = z.string().min(1);
const entry = z.object({
  id,
  parentId: id.nullable(),
  type: id,
  message: z.unknown(),
  submittedContent: z.unknown(),
  streamMessageId: id.optional(),
  customType: z.string().optional(),
  data: z.unknown(),
});
const transcript = z.object({ entries: z.array(entry), leafId: id.nullable(), cwd: z.string().optional() });
const nativeMessage = z.object({ role: id, content: z.unknown(), synthetic: z.boolean().optional() });
const toolCall = z.object({ type: z.literal("toolCall"), id, name: id });
const toolResult = z.object({
  toolCallId: id,
  toolName: id.optional(),
  isError: z.boolean().optional(),
  details: z.unknown(),
});

export type TranscriptUpdate =
  | (AgentThought & { sessionUpdate: "agent_thought" })
  | (UserMessage & { sessionUpdate: "user_message" })
  | (AgentMessage & { sessionUpdate: "agent_message" });
type ReplayUpdate =
  | TranscriptUpdate
  | PlanEvent
  | (ToolCallUpdate & { sessionUpdate: "tool_call_update" })
  | (TerminalUpdate & { sessionUpdate: "terminal_update" });
export function isMessage(update: ReplayUpdate): update is TranscriptUpdate {
  return (
    update.sessionUpdate === "user_message" ||
    update.sessionUpdate === "agent_message" ||
    update.sessionUpdate === "agent_thought"
  );
}

/** Validate the complete cut before sending even one update. An off-branch entry is not replay. */
export function replayBranch(
  value: unknown,
  through?: string | null,
  plans = new Plans(),
  children?: unknown[],
  baseId: string | null = null,
): ReplayUpdate[] {
  const { entries, leafId, cwd } = transcript.parse(value);
  const index = new Map(entries.map((item) => [item.id, item]));
  if (index.size !== entries.length) throw new Error("Duplicate native entry");
  const branch: z.infer<typeof entry>[] = [];
  let cursor = leafId;
  while (cursor !== baseId) {
    if (cursor === null) throw new Error("Missing history boundary");
    const item = index.get(cursor);
    if (!item) throw new Error("Broken native history");
    index.delete(cursor);
    cursor = item.parentId;
    branch.push(item);
  }
  if (through === null || through === baseId) return [];
  if (through !== undefined) {
    const end = branch.findIndex((item) => item.id === through);
    if (end < 0) throw new Error("Terminal leaf left the active branch");
    branch.splice(0, end);
  }
  const updates: ReplayUpdate[] = [];
  const messageIds = new Set<string>();
  const activeTools = new Map<string, string>();
  const terminalJobs = new Map<string, string>();
  const inlineFailures = new Set<string>();
  const detached = new Map<string, Set<string>>();
  const earlyJobs = new Map<string, unknown>();
  const toolIds = new Set<string>();
  function finishTool(value: unknown, jobResult = false) {
    const result = toolResult.parse(value);
    const name = activeTools.get(result.toolCallId);
    if (!name) return;
    if (result.toolName && result.toolName !== name) throw new Error("Tool result owner changed");
    // OMP can persist the last progress frame before the ordinary toolResult
    // when a job settles while its blocking siblings are still running.
    if (jobResult && !detached.has(result.toolCallId)) {
      earlyJobs.set(result.toolCallId, value);
      return;
    }
    const { status, job, inlineFailed } = toolOutcome(
      name,
      result.isError,
      result.details,
      inlineFailures.has(result.toolCallId),
    );
    const group = detached.get(result.toolCallId);
    if (jobResult && group?.size && !belongsTo(group, job)) throw new Error("Job result owner changed");
    if (name === "bash" && job?.async.type === "bash" && job.async.jobId) {
      const { toolCallId } = result;
      const terminalId = terminalIdFor(toolCallId, job.async.jobId);
      if (status === "running") {
        terminalJobs.set(toolCallId, terminalId);
        updates.push({ sessionUpdate: "terminal_update", terminalId });
        updates.push({
          sessionUpdate: "tool_call_update",
          toolCallId,
          content: [{ type: "terminal", terminalId }],
        });
      } else if (terminalJobs.get(toolCallId) === terminalId) {
        updates.push({
          sessionUpdate: "terminal_update",
          terminalId,
          exitStatus: job.exitCode === undefined ? {} : { exitCode: job.exitCode },
        });
      }
    }
    if (status === "running") {
      detached.set(result.toolCallId, new Set(job?.async.jobIds ?? (job?.async.jobId ? [job.async.jobId] : [])));
      if (inlineFailed) inlineFailures.add(result.toolCallId);
      const early = earlyJobs.get(result.toolCallId);
      if (early && earlyJobs.delete(result.toolCallId)) finishTool(early, true);
      return;
    }
    if (!status || !activeTools.delete(result.toolCallId)) return;
    const diff = status === "completed" ? editContent(cwd, name, result.details) : {};
    updates.push({ sessionUpdate: "tool_call_update", toolCallId: result.toolCallId, status, ...diff });
  }
  for (const item of branch.reverse()) {
    if (item.type === "custom" && item.customType === "rpc_child_state") children?.push(item.data);
    if (item.type === "custom" && item.customType === "user_todo_edit") {
      const event = plans.edit(item.id, (item.data as { phases?: unknown } | undefined)?.phases);
      if (event) updates.push(event);
    }
    if (item.type === "custom" && item.customType === "job_result") {
      const data = z
        .object({
          toolCallId: id,
          toolName: id.optional(),
          result: z.object({ details: z.unknown(), isError: z.boolean().optional() }),
        })
        .parse(item.data);
      finishTool({ toolCallId: data.toolCallId, toolName: data.toolName, ...data.result }, true);
    }
    if (item.type !== "message") continue;
    const msg = nativeMessage.parse(item.message);
    if (msg.role === "toolResult") {
      finishTool(item.message);
      const event = plans.tool(item.message);
      if (event) updates.push(event);
    }
    if (msg.synthetic || (msg.role !== "user" && msg.role !== "assistant")) continue;
    const blocks =
      typeof msg.content === "string"
        ? [{ type: "text", text: msg.content }]
        : z.array(z.object({ type: id }).loose()).parse(msg.content);
    if (
      msg.role === "user" &&
      !item.submittedContent &&
      blocks.some((b) => b.type !== "text" && b.type !== "thinking" && b.type !== "image")
    ) {
      throw new Error("Unsupported user history");
    }
    const content =
      msg.role === "user" && item.submittedContent !== undefined
        ? submitted(item.submittedContent, blocks)
        : blocks
            .filter((block) => block.type === "text" || (msg.role === "user" && block.type === "image"))
            .map((block) => (block.type === "image" ? image.parse(block) : text.parse(block)));
    // No hidden thought, signature, raw tool arguments or billing information on this surface.
    if (msg.role === "assistant") {
      const thought = publicThought(item.streamMessageId ?? item.id, blocks);
      if (thought) updates.push(thought);
    }
    if (content.length) {
      const messageId = msg.role === "assistant" ? (item.streamMessageId ?? item.id) : item.id;
      if (messageIds.has(messageId)) throw new Error("Duplicate public id");
      messageIds.add(messageId);
      updates.push({
        sessionUpdate: msg.role === "user" ? "user_message" : "agent_message",
        messageId,
        content,
      });
    }
    if (msg.role === "assistant")
      for (const block of blocks) {
        if (block.type !== "toolCall") continue;
        const call = toolCall.parse(block);
        if (toolIds.has(call.id)) throw new Error("Reused tool call identity");
        toolIds.add(call.id);
        activeTools.set(call.id, call.name);
        updates.push({
          sessionUpdate: "tool_call_update",
          toolCallId: call.id,
          name: call.name,
          title: call.name,
          status: "in_progress",
        });
      }
  }
  return updates;
}
