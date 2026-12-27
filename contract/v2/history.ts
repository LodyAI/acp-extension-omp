import { z } from "zod";
import type { AgentMessage, ToolCallUpdate, UserMessage } from "acp-sdk-preview/experimental/v2";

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

// Deliberately omit arbitrary client metadata. Never fetch a URI or reinterpret a block as a command.
export const inputBlocks = z.array(z.discriminatedUnion("type", [text, link])).min(1);
export type Blocks = z.infer<typeof inputBlocks>;

export function literalText(blocks: Blocks): string {
  return blocks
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
const transcript = z.object({ entries: z.array(entry), leafId: id.nullable() });
const nativeMessage = z.object({ role: id, content: z.unknown(), synthetic: z.boolean().optional() });
const toolCall = z.object({ type: z.literal("toolCall"), id, name: id });
const toolResult = z.object({ toolCallId: id, isError: z.boolean().optional(), details: z.unknown() });
const asyncState = z.object({
  async: z.object({ state: z.enum(["running", "failed", "cancelled", "completed"]) }),
});

export type TranscriptUpdate =
  | (UserMessage & { sessionUpdate: "user_message" })
  | (AgentMessage & { sessionUpdate: "agent_message" });
type ReplayUpdate = TranscriptUpdate | (ToolCallUpdate & { sessionUpdate: "tool_call_update" });

/** Validate the complete cut before sending even one update. An off-branch entry is not replay. */
export function replayBranch(value: unknown, through?: string | null): ReplayUpdate[] {
  const { entries, leafId } = transcript.parse(value);
  const index = new Map(entries.map((item) => [item.id, item]));
  if (index.size !== entries.length) throw new Error("Duplicate native entry");
  const branch: z.infer<typeof entry>[] = [];
  let cursor = leafId;
  while (cursor !== null) {
    const item = index.get(cursor);
    if (!item) throw new Error("Broken native history");
    index.delete(cursor);
    cursor = item.parentId;
    branch.push(item);
  }
  if (through === null) return [];
  if (through !== undefined) {
    const end = branch.findIndex((item) => item.id === through);
    if (end < 0) throw new Error("Terminal leaf left the active branch");
    branch.splice(0, end);
  }
  const updates: ReplayUpdate[] = [];
  const messageIds = new Set<string>();
  const activeTools = new Set<string>();
  function finishTool(value: unknown) {
    const result = toolResult.parse(value);
    const job = asyncState.safeParse(result.details);
    const status = job.success
      ? job.data.async.state
      : result.isError === true
        ? "failed"
        : result.isError === false
          ? "completed"
          : undefined;
    if (!status || status === "running" || !activeTools.delete(result.toolCallId)) return;
    updates.push({ sessionUpdate: "tool_call_update", toolCallId: result.toolCallId, status });
  }
  for (const item of branch.reverse()) {
    if (item.type === "custom" && item.customType === "job_result") {
      const data = z
        .object({ toolCallId: id, result: z.object({ details: z.unknown(), isError: z.boolean().optional() }) })
        .parse(item.data);
      finishTool({ toolCallId: data.toolCallId, ...data.result });
    }
    if (item.type !== "message") continue;
    const msg = nativeMessage.parse(item.message);
    if (msg.role === "toolResult") finishTool(item.message);
    if (msg.synthetic || (msg.role !== "user" && msg.role !== "assistant")) continue;
    const blocks =
      typeof msg.content === "string"
        ? [{ type: "text", text: msg.content }]
        : z.array(z.object({ type: id }).loose()).parse(msg.content);
    if (
      msg.role === "user" &&
      !item.submittedContent &&
      blocks.some((b) => b.type !== "text" && b.type !== "thinking")
    ) {
      throw new Error("Unsupported user history");
    }
    const content =
      msg.role === "user" && item.submittedContent !== undefined
        ? inputBlocks.parse(item.submittedContent)
        : blocks.filter((block) => block.type === "text").map((block) => text.parse(block));
    // No hidden thought, signature, raw tool arguments or billing information on this surface.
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
        activeTools.add(call.id);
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
