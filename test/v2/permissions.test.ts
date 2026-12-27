import * as acp from "acp-sdk-preview/experimental/v2";
import { expect, it, vi } from "vitest";
import { Native, cwd, initialize, sessionId, text } from "./peer.js";
import { createCandidate } from "../../contract/v2/candidate.js";

const start = { type: "tool_execution_start", toolName: "bash", toolCallId: "tool" };
const select = {
  type: "extension_ui_request",
  method: "select",
  id: "choice",
  toolCallId: "tool",
  approval: true,
  title: "Allow one operation?",
  options: ["Approve", "Remember", "Deny"],
};

async function setup(ask = true) {
  const native = new Native();
  const candidate = createCandidate(native, cwd);
  const updates: acp.SessionUpdate[] = [];
  const request = Promise.withResolvers<acp.ClientRequestContext<acp.RequestPermissionRequest>>();
  const answer = Promise.withResolvers<acp.RequestPermissionResponse>();
  native.emit = (event) =>
    candidate.event({
      type: "session_event",
      ...native.root,
      bindingId: native.bindingId,
      leafId: native.entries.at(-1)?.id ?? null,
      event,
    });
  const cx = candidate.connectClient(
    acp
      .client()
      .onNotification("session/update", ({ params }) => {
        updates.push(params.update);
      })
      .onRequest("session/request_permission", (ctx) => {
        request.resolve(ctx);
        return answer.promise;
      }),
  );
  const { agent } = cx;
  await agent.request("initialize", initialize);
  await agent.request("session/new", { cwd });
  await agent.request("session/prompt", text("first"));
  native.emit(start);
  if (ask) native.emit(select);
  return { native, agent, updates, request, answer, cx };
}

it("binds a one-shot permission to the native tool, waits for the user, and resumes once", async () => {
  const { native, updates, answer, request, cx } = await setup();
  const { params } = await request.promise;
  expect(params).toMatchObject({ sessionId, subject: { type: "tool_call", toolCall: { toolCallId: "tool" } } });
  expect(params.options.map((o) => o.kind)).toEqual(["allow_once", "reject_once"]);
  expect(updates.at(-1)).toMatchObject({ state: "requires_action" });
  expect(native.controls).toEqual([]);
  answer.resolve({ outcome: { outcome: "selected", optionId: params.options[1].optionId } });
  await vi.waitFor(() =>
    expect(native.controls).toEqual([{ type: "extension_ui_response", id: "choice", value: "Deny" }]),
  );
  await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ state: "running" }));
  native.emit({ ...start, type: "tool_execution_end", isError: true });
  native.finish();
  await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ state: "idle" }));
  expect(updates.filter((u) => u.sessionUpdate === "tool_call_update")).toMatchObject([
    { toolCallId: "tool", status: "in_progress" },
    { toolCallId: "tool", status: "failed" },
  ]);
  cx.close();
});

it("cancels the actual permission request and earlier queued prompts, ignoring late answers", async () => {
  const { native, agent, request, answer, updates, cx } = await setup();
  const { signal, params } = await request.promise;
  const pending = expect(agent.request("session/prompt", text("pending"))).rejects.toMatchObject({ code: -32800 });
  await agent.notify("session/cancel", { sessionId });
  await pending;
  await vi.waitFor(() => expect(signal.aborted).toBe(true));
  answer.resolve({ outcome: { outcome: "selected", optionId: params.options[0].optionId } });
  await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ state: "idle", stopReason: "cancelled" }));
  expect(native.controls).toEqual([]);
  expect(native.calls.filter((c) => c.type === "submit_prompt")).toHaveLength(1);
  cx.close();
});

it.each(["cancel", "close", "yield"])("cannot open a fresh permission from a tool after %s", async (boundary) => {
  const { agent, native, cx, request, answer, updates } = await setup(false);
  const gate = Promise.withResolvers<void>();
  native.beforeStop = gate.promise;
  let exposed = false;
  void request.promise.then(() => {
    exposed = true;
  });
  answer.resolve({ outcome: { outcome: "selected", optionId: "once" } });
  const closing = boundary === "close" ? agent.request("session/close", { sessionId }) : undefined;
  if (boundary === "cancel") await agent.notify("session/cancel", { sessionId });
  if (boundary === "yield") native.emit({ type: "agent_end", yielded: true, messages: [] });
  else await vi.waitFor(() => expect(native.aborted).toBe(true));
  native.emit(select);
  await new Promise((resolve) => setImmediate(resolve));
  gate.resolve();
  if (boundary === "yield") native.finish();
  await closing;
  await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ state: "idle" }));
  expect(exposed).toBe(false);
  expect(native.controls.some((frame) => frame.value === "Approve")).toBe(false);
  if (!closing) {
    await agent.request("session/prompt", text("next"));
    native.emit({ ...start, toolCallId: "next-tool" });
    native.emit({ ...select, id: "next", toolCallId: "next-tool" });
    await vi.waitFor(() => expect(native.controls.at(-1)).toMatchObject({ id: "next", value: "Approve" }));
    native.finish();
  }
  cx.close();
});
