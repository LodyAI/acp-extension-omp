// Decode terminal evidence only after the connection has established frame ownership.
// Keep native messages and diagnostics out of the state retained during host delivery.
type Frame = Record<string, unknown>;
export type PromptStatus = "completed" | "aborted" | "error";
type Result =
  | { status: PromptStatus; settled: boolean }
  | { status: "completed"; settled?: never };

export function promptResult(frame: Frame): Result | undefined {
  if (frame.agentInvoked === false && !Object.hasOwn(frame, "status") && !Object.hasOwn(frame, "sessionSettled")) {
    return { status: "completed" };
  }
  const { status, sessionSettled } = frame;
  if ((status === "completed" || status === "aborted" || status === "error") && typeof sessionSettled === "boolean") {
    return { status, settled: sessionSettled };
  }
}

// An absent assistant is meaningful for cancellation. A present but malformed
// assistant must never be mistaken for a message-less stop.
export function assistantStatus(messages: unknown): PromptStatus | "invalid" | undefined {
  if (!Array.isArray(messages)) return "invalid";
  const last = messages.findLast((message: unknown): message is Frame =>
    !!message && typeof message === "object" && "role" in message && message.role === "assistant");
  if (!last) return;
  switch (last.stopReason) {
    case "stop": case "length": case "toolUse": return "completed";
    case "aborted": case "error": return last.stopReason;
    default: return "invalid";
  }
}

type End =
  | { kind: "yield"; status?: PromptStatus }
  | { kind: "legacy"; status: PromptStatus | "empty" };

export function agentEnd(frame: Frame, mode: "legacy" | "current" | "waiting"): End | undefined {
  if (Object.hasOwn(frame, "yielded")) {
    if (typeof frame.yielded !== "boolean") throw new Error("OMP root yield does not provide a verified yield marker");
    // Retry errors have yielded:false. A true yield only refines a pending native result.
    if (!frame.yielded || mode !== "waiting") return { kind: "yield" };
    if (!Object.hasOwn(frame, "messages") || !Array.isArray(frame.messages)) {
      throw new Error("OMP root yield does not provide verified messages");
    }
    const status = assistantStatus(frame.messages);
    if (status === "invalid") throw new Error("OMP root yield does not provide a verified stop reason");
    return { kind: "yield", status: status ?? "completed" };
  }
  if (mode !== "legacy") return;
  if (Object.hasOwn(frame, "isTerminal")) {
    if (frame.isTerminal === false) return;
    if (frame.isTerminal !== true) return { kind: "legacy", status: "error" };
  }
  const status = Object.hasOwn(frame, "messages") ? assistantStatus(frame.messages) : undefined;
  return { kind: "legacy", status: status === "invalid" ? "error" : status ?? "empty" };
}
