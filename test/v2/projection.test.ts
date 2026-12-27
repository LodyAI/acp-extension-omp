import { join } from "node:path";
import { it, expect, vi } from "vitest";
import { opened, text, cwd } from "./peer.js";
import { replayBranch } from "../../contract/v2/history.js";

const file = join(cwd, "hello.txt");
const snapshots = {
  path: file,
  op: "update",
  oldText: "before\n",
  newText: "after\n",
  diff: "not a patch",
  meta: { secret: true },
};
const start = { type: "tool_execution_start", toolCallId: "edit-test", toolName: "edit", args: { raw: "private" } };
const content = [
  { type: "thinking", thinking: "private", summary: false },
  { type: "thinking", thinking: "secret" },
  { type: "thinking", thinking: "summary", summary: true, thinkingSignature: "signed" },
  { type: "redactedThinking", data: "private" },
  { type: "toolCall", name: "edit", id: "edit-test", arguments: { private: 1 } },
  { type: "text", text: "answer" },
];
const entry = { id: "answer", type: "message", parentId: null, message: { role: "assistant", content } };

it("projects only an explicitly public summary and one authorized diff on the same native call, live and on replay", async () => {
  const { agent, native, updates, connection } = await opened();
  try {
    await agent.request("session/prompt", text("test"));
    native.emit({ type: "message_end", messageId: "answer", message: entry.message });
    native.emit(start);
    native.emit({ ...start, type: "tool_execution_update", partialResult: { stdout: "private" } });
    native.emit({ ...start, type: "tool_execution_update", toolCallId: "unknown" });
    native.emit({
      ...start,
      type: "tool_execution_end",
      isError: false,
      result: { details: snapshots, content: [{ type: "text", text: "private" }] },
    });
    native.emit({ ...start, type: "tool_execution_end", isError: false, result: { details: snapshots } });
    await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ status: "completed" }));
    const result = {
      type: "message",
      id: "result",
      parentId: "answer",
      message: {
        role: "toolResult",
        toolCallId: "edit-test",
        toolName: "edit",
        isError: false,
        details: snapshots,
      },
    };
    const history = replayBranch({ cwd, entries: [entry, result], leafId: "result" });
    for (const rows of [updates, history]) {
      expect(rows).toContainEqual({
        sessionUpdate: "agent_thought",
        messageId: "answer",
        content: [{ type: "text", text: "summary" }],
      });
      expect(JSON.stringify(rows)).not.toMatch(/private|secret|signed|not a patch/);
      expect(rows.at(-1)).toMatchObject({
        sessionUpdate: "tool_call_update",
        toolCallId: "edit-test",
        status: "completed",
        content: [
          {
            type: "diff",
            changes: [{ operation: "modify", path: file }],
            patch: { format: "git_patch", text: expect.stringContaining("-before\n+after") },
          },
        ],
      });
    }
    expect(updates.filter((e) => e.sessionUpdate === "tool_call_update")).toHaveLength(3);
    expect(history).toContainEqual({
      sessionUpdate: "agent_message",
      messageId: "answer",
      content: [{ type: "text", text: "answer" }],
    });
  } finally {
    connection.close();
  }
});
it.each([
  { diff: "fake" },
  { ...snapshots, snapshotsPruned: true },
  { ...snapshots, path: join(cwd, "..", "private.txt") },
  { ...snapshots, newText: "before\n" },
  { ...snapshots, isError: true },
  { ...snapshots, rejected: "denied" },
  { ...snapshots, op: "create" },
  { ...snapshots, path: "relative" },
])("does not infer edits from untrusted, rejected or incomplete results", (details) => {
  const result = {
    type: "message",
    id: "result",
    parentId: "answer",
    message: { role: "toolResult", toolCallId: "edit-test", isError: false, details },
  };
  expect(replayBranch({ cwd, entries: [entry, result], leafId: "result" }).at(-1)).not.toHaveProperty("content");
});

it("never accepts a different tool's result or a failed operation as file evidence", () => {
  for (const fields of [
    { toolName: "bash", isError: false },
    { toolName: "edit", isError: true },
  ]) {
    const result = {
      type: "message",
      id: "result",
      parentId: "answer",
      message: { role: "toolResult", toolCallId: "edit-test", details: snapshots, ...fields },
    };
    const replay = () => replayBranch({ cwd, entries: [entry, result], leafId: "result" });
    if (fields.toolName !== "edit") expect(replay).toThrow();
    else expect(replay().at(-1)).toMatchObject({ status: "failed" });
  }
});
