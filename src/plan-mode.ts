import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { OmpRpcTransport } from "./rpc-transport.js";

const catalog = z.object({
  commands: z.array(z.object({
    name: z.string().min(1), source: z.string().min(1),
    aliases: z.array(z.string()).optional(),
  })),
});
const localAck = z.strictObject({ agentInvoked: z.literal(false) });

function builtin(value: unknown): boolean {
  const result = catalog.safeParse(value);
  if (!result.success) return false;
  const namesPlan = (name: string) => name.trim().replace(/^\//, "").toLowerCase() === "plan";
  const matches = result.data.commands.filter((item) => namesPlan(item.name) || item.aliases?.some(namesPlan));
  return matches.length === 1 && matches[0].name === "plan" && matches[0].source === "builtin";
}

type State = {
  sessionId?: string;
  sessionFile?: string;
  model?: { provider: string; id: string };
  planModeEnabled?: unknown;
  isSettled?: boolean;
  isStreaming?: boolean;
  isCompacting?: boolean;
  queuedMessageCount?: number;
  hasPendingAsyncWork?: boolean;
};

function idle(state: State): boolean {
  return state.isSettled === true && state.isStreaming === false && state.isCompacting === false &&
    state.hasPendingAsyncWork === false && state.queuedMessageCount === 0;
}

/** Stock RPC exposes only a local slash command. Never admit a model turn as a configuration change. */
export class OmpPlanMode {
  private available = false;
  private revocations = 0;
  private writing = false;
  private interveningWork = false;

  constructor(private readonly rpc: OmpRpcTransport) {}

  reset(): void {
    this.available = false;
  }

  // Called at the wire position of the preflight response, before any batched events.
  markState(): void {
    this.interveningWork = false;
  }

  observe(frame: Record<string, unknown>): void {
    if (frame.type === "available_commands_update" && !builtin(frame)) {
      this.available = false;
      this.revocations++;
    }
    if (typeof frame.type === "string" &&
      /^(?:agent_start|turn_start|message_.*|tool_execution_.*|prompt_result|extension_ui_request|auto_retry_start|auto_compaction_start|manual_compaction_start)$/.test(frame.type)) {
      this.interveningWork = true;
    }
    if (this.writing && (!this.available || this.interveningWork)) this.rpc.close();
  }

  async discover(): Promise<void> {
    this.available = false;
    // An independent update may overtake a query. Neither order of a conflicting pair can authorize a write.
    const revision = this.revocations;
    try {
      await this.rpc.optionalSnapshot("get_available_commands", (data) => {
        this.available = revision === this.revocations && builtin(data);
      });
    } catch {
      this.available = false;
    }
  }

  value(state: State): boolean | undefined {
    if (this.available && state.sessionFile?.trim() && state.sessionId?.trim() &&
      typeof state.planModeEnabled === "boolean") return state.planModeEnabled;
  }

  assertReady(state: State): void {
    if (this.value(state) === undefined) throw new Error("OMP plan mode is unavailable");
    if (this.interveningWork || !idle(state)) throw new Error("OMP work is still active");
  }

  async apply<T extends State>(before: T, enabled: boolean, readBack: () => Promise<T>, activation = false): Promise<T> {
    this.assertReady(before);
    this.writing = before.planModeEnabled !== enabled;
    // Even a no-op at startup needs a final read at which the session can start receiving events.
    if (!this.writing && !activation) return before;
    const timer = setTimeout(() => this.rpc.close(), 5_000);
    try {
      if (this.writing) {
        await this.rpc.requestWithId("plan-" + randomUUID(), "prompt", {
          message: enabled ? "/plan on" : "/plan off",
        }, undefined, (data, exact) => {
          if (!exact || !localAck.safeParse(data).success) throw new Error("OMP did not handle the plan command locally");
        });
      }
      const after = await readBack();
      if (after.sessionFile !== before.sessionFile || after.sessionId !== before.sessionId ||
        after.model?.id !== before.model?.id || after.model?.provider !== before.model?.provider ||
        this.interveningWork || !idle(after) || this.value(after) !== enabled) {
        throw new Error("OMP plan mode was not confirmed");
      }
      return after;
    } catch (error) {
      // After dispatch the command may have been intercepted or partially applied.
      if (this.writing) this.rpc.close();
      throw error;
    } finally {
      clearTimeout(timer);
      this.writing = false;
    }
  }
}
