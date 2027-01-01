import type { LodyNotice } from "acp-extension-core";
import { z } from "zod";

const identity = z.string().refine((value) => !!value.trim());
export const rootNoticeStart = z.strictObject({
  type: z.literal("agent_start"), sessionId: identity.optional(), sessionFile: identity.optional(),
  resumedToolCallIds: z.array(identity).optional(),
});
const notice = z.strictObject({
  type: z.literal("notice"), source: z.string(), level: z.enum(["info", "warning", "error"]),
  message: z.string().max(16_384).refine((value) => !!value.trim()),
  sessionId: identity.optional(), sessionFile: identity.optional(),
});

const loopLimits = new Set(["Loop limit reached. Loop mode disabled.", "Loop time limit reached. Loop mode disabled."]);

function description({ source, level, message }: z.infer<typeof notice>): string | undefined {
  switch (source) {
    case "loop":
      if (level === "info" && loopLimits.has(message)) return message;
      if (level === "warning") return "OMP reported a problem with the current loop.";
      break;
    case "session-persistence":
      if (level === "error") return "OMP could not save the session.";
      if (level === "warning") return "OMP reported a change to session storage.";
      break;
    case "btw-history":
      if (level === "error") return "OMP could not save the side conversation.";
      break;
    case "text-tool-calls":
      if (level === "warning") return "OMP reported a problem interpreting a tool call.";
      break;
    case "media":
      if (level === "warning") return "OMP skipped media in this session.";
      break;
    case "agent-end":
      if (level === "warning") return "OMP reported a problem with post-turn maintenance.";
      break;
  }
}

/** OMP diagnostics may contain command lines, paths or provider errors. Only public descriptions cross ACP. */
export function runNotice(frame: unknown, file: string, nativeId: string, allowUnscoped: boolean): LodyNotice | undefined {
  const value = notice.safeParse(frame).data;
  if (!value || (value.sessionId && value.sessionId !== nativeId && value.sessionId !== file) ||
    (value.sessionFile && value.sessionFile !== file) ||
    (!value.sessionId && !value.sessionFile && !allowUnscoped)) return;
  const message = description(value);
  if (message) return { level: value.level, source: value.source, message };
}
