import { expect, it } from "vitest";
import { replayBranch } from "../../contract/v2/history.js";

const message = (id: string, parentId: string | null, role: string, text: string) => ({
  type: "message",
  id,
  parentId,
  message: {
    role,
    content: [
      { type: "text", text },
      { type: "thinking", thinking: "hidden" },
    ],
    usage: { input: 90 },
  },
});

it("replays only the selected branch in native order, without billing or exposing thought/private fields", () => {
  const entries = [
    { type: "model_change", id: "a", parentId: null },
    message("b", "a", "user", "one"),
    message("c", "b", "assistant", "discarded"),
    message("d", "b", "assistant", "answer"),
  ];
  expect(replayBranch({ entries, leafId: "d" })).toEqual([
    { sessionUpdate: "user_message", messageId: "b", content: [{ type: "text", text: "one" }] },
    { sessionUpdate: "agent_message", messageId: "d", content: [{ type: "text", text: "answer" }] },
  ]);
});

it.each([
  [{ entries: [message("b", "a", "user", "one")], leafId: "b" }],
  [{ entries: [message("b", "b", "user", "one")], leafId: "b" }],
  [{ entries: [message("a", null, "user", "x"), message("a", null, "user", "y")], leafId: "a" }],
  [{ entries: [], leafId: "a" }],
  [{ entries: [{ id: "a", type: "message", parentId: null }], leafId: "a" }],
])("rejects missing, cyclic, duplicated or corrupt entries before emitting a marker", (history) => {
  expect(() => replayBranch(history)).toThrow();
});

it("preserves literal typed links without dereferencing or replaying untrusted fields", () => {
  const content = [
    { type: "text", text: "see" },
    { type: "resource_link", uri: "file:///private", name: "doc" },
  ];
  expect(
    replayBranch({
      entries: [
        {
          ...message("a", null, "user", "server projection"),
          submittedContent: content.map((block) => ({ ...block, _meta: { private: true } })),
        },
      ],
      leafId: "a",
    }),
  ).toEqual([{ sessionUpdate: "user_message", messageId: "a", content }]);
  expect(replayBranch({ entries: [], leafId: null })).toEqual([]);
});

it("restores the life of a retained tool without exposing arguments, result bytes or hidden thoughts", () => {
  const entries = [
    {
      type: "message",
      id: "a",
      parentId: null,
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "task", name: "bash", arguments: { data: "private" } }],
      },
    },
    {
      type: "message",
      id: "b",
      parentId: "a",
      message: {
        role: "toolResult",
        toolCallId: "task",
        toolName: "bash",
        isError: false,
        content: [{ type: "text", text: "private" }],
        details: { async: { state: "running" } },
      },
    },
    {
      type: "custom",
      customType: "job_result",
      id: "c",
      parentId: "b",
      data: {
        toolCallId: "task",
        result: { details: { async: { state: "completed" } } },
      },
    },
  ];
  const replay = replayBranch({ entries, leafId: "c" });
  expect(replay).toMatchObject([
    { sessionUpdate: "tool_call_update", toolCallId: "task", name: "bash", status: "in_progress" },
    { sessionUpdate: "tool_call_update", toolCallId: "task", status: "completed" },
  ]);
  expect(JSON.stringify(replay)).not.toContain("private");
});
