import * as acp from "acp-sdk-preview/experimental/v2";
import { expect, it, vi } from "vitest";
import { Native, sessionId, cwd, initialize, text } from "./peer.js";
import { createCandidate } from "../../contract/v2/candidate.js";
const ask = {
  type: "extension_ui_request",
  id: "q1",
  toolCallId: "ask1",
  method: "form",
  html: "<form>private</form>",
  choice: {
    field: "color",
    question: "Color?",
    options: [
      { label: "Red", value: "r" },
      { label: "Green", value: "g" },
    ],
  },
};
async function scenario(advertise = true, lateStart = false) {
  const native = new Native();
  Object.assign(native, { supportsBoundForms: true });
  const candidate = createCandidate(native, cwd);
  const asked: acp.CreateElicitationRequest[] = [];
  const updates: acp.SessionUpdate[] = [];
  let signal: AbortSignal | undefined;
  const reply = Promise.withResolvers<acp.CreateElicitationResponse>();
  native.emit = (event) =>
    candidate.event({
      ...native.root,
      type: "session_event",
      bindingId: native.bindingId,
      event,
      leafId: native.entries.at(-1)?.id ?? null,
    });
  const connection = candidate.connectClient(
    acp
      .client()
      .onNotification("session/update", (ctx) => {
        updates.push(ctx.params.update);
      })
      .onRequest("elicitation/create", (ctx) => {
        asked.push(ctx.params);
        signal = ctx.signal;
        return reply.promise;
      }),
  );
  const { agent } = connection;
  await agent.request("initialize", {
    ...initialize,
    capabilities: advertise ? { elicitation: { form: {} } } : {},
  });
  await agent.request("session/new", { cwd });
  await agent.request("session/prompt", text("ask"));
  if (!lateStart) native.emit({ type: "tool_execution_start", toolName: "ask", toolCallId: "ask1" });
  return { native, connection, agent, updates, asked, reply, withdrawn: () => signal?.aborted };
}
it.each([true, false])("does not route a nested form to a root tool, even with late start %s", async (late) => {
  const { native, connection, asked, reply } = await scenario(true, late);
  try {
    native.emit({ ...ask, parentToolCallId: "other-parent" });
    if (late) native.emit({ type: "tool_execution_start", toolName: "ask", toolCallId: "ask1" });
    reply.resolve({ action: "accept", content: { answer: "Green" } });
    await vi.waitFor(() => expect(native.controls).toHaveLength(1));
    expect(native.controls).toEqual([{ type: "extension_ui_response", id: ask.id, cancelled: true }]);
    expect(asked).toEqual([]);
  } finally {
    connection.close();
  }
});

it("elicits one typed choice on the correct tool without granting permission or relaying native HTML", async () => {
  const { native, connection, asked, updates, reply } = await scenario();
  try {
    native.emit(ask);
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    expect(asked).toEqual([
      {
        sessionId,
        toolCallId: "ask1",
        mode: "form",
        message: "Color?",
        requestedSchema: {
          type: "object",
          required: ["answer"],
          properties: { answer: { type: "string", enum: ["Red", "Green"] } },
        },
      },
    ]);
    expect(updates.at(-1)).toMatchObject({ state: "requires_action" });
    reply.resolve({ action: "accept", content: { answer: "Green" } });
    await vi.waitFor(() =>
      expect(native.controls).toEqual([{ type: "extension_ui_response", id: "q1", data: { color: "g" } }]),
    );
    expect(updates.at(-1)).toMatchObject({ state: "running" });
  } finally {
    connection.close();
  }
});

it.each([true, false])("applies only the most recent successful form negotiation at bind (%s)", async (enabled) => {
  const native = new Native();
  Object.assign(native, { supportsBoundForms: true });
  const candidate = createCandidate(native, cwd);
  const peer = candidate.connectClient(acp.client());
  try {
    for (const form of [!enabled, enabled]) {
      await peer.agent.request("initialize", {
        ...initialize,
        capabilities: form ? { elicitation: { form: {} } } : {},
      });
    }
    await peer.agent.request("session/new", { cwd });
    expect(native.calls.find((c) => c.type === "bind_session")).toMatchObject({ choiceForms: enabled });
  } finally {
    peer.close();
  }
});

it.each([
  "unsupported",
  "unknown",
  "wrong",
  "duplicate",
  "timeout",
  "cancel",
  "stop",
  "late",
  "decline",
  "invalid",
])("never submits defaults or stale choices: %s", async (branch) => {
  const { native, connection, agent, asked, reply, withdrawn } = await scenario(branch !== "unsupported");
  try {
    const choice =
      branch === "duplicate"
        ? { ...ask.choice, options: [ask.choice.options[0], ask.choice.options[0]] }
        : ask.choice;
    native.emit({
      ...ask,
      choice,
      toolCallId: branch === "unknown" ? "elsewhere" : "ask1",
      ...(branch === "wrong" ? { approval: true } : {}),
      ...(branch === "timeout" ? { timeout: 250 } : {}),
    });
    if (["unsupported", "unknown", "wrong", "duplicate"].includes(branch)) {
      await vi.waitFor(() => expect(native.controls).toHaveLength(1));
      expect(asked).toHaveLength(0);
    } else {
      await vi.waitFor(() => expect(asked).toHaveLength(1));
      if (branch === "stop") await agent.notify("session/cancel", { sessionId });
      if (branch === "cancel")
        native.emit({ type: "extension_ui_request", method: "cancel", id: "c1", targetId: "q1" });
      if (branch === "late")
        native.emit({ type: "tool_execution_end", toolName: "ask", toolCallId: "ask1", isError: true });
      if (branch === "decline" || branch === "invalid") {
        reply.resolve(
          branch === "decline" ? { action: "decline" } : { action: "accept", content: { answer: "not-listed" } },
        );
        await vi.waitFor(() => expect(native.controls).toHaveLength(1));
      } else {
        await vi.waitFor(() => expect(withdrawn()).toBe(true));
        reply.resolve({ action: "accept", content: { answer: "Red" } });
      }
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (["stop", "cancel", "late"].includes(branch)) expect(native.controls).toEqual([]);
    else expect(native.controls).toEqual([{ type: "extension_ui_response", id: "q1", cancelled: true }]);
  } finally {
    connection.close();
  }
});

it("joins a native form that races ahead of its tool start", async () => {
  const { native, connection, asked, updates, reply } = await scenario(true, true);
  try {
    native.emit(ask);
    expect(native.controls).toEqual([]);
    native.emit({ type: "tool_execution_start", toolName: "ask", toolCallId: "ask1" });
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    expect(updates.at(-2)).toMatchObject({ sessionUpdate: "tool_call_update", toolCallId: "ask1" });
    reply.resolve({ action: "cancel" });
    await vi.waitFor(() => expect(native.controls).toHaveLength(1));
  } finally {
    connection.close();
  }
});
