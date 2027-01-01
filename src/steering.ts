import { createHash, randomUUID } from "node:crypto";
import type { LodySteerApplied, LodySteerRequest, LodySteerResponse, LodySteeringCapability } from "acp-extension-core";
import { z } from "zod";
import type { OmpRpcTransport } from "./rpc-transport.js";

export const steeringCapability = {
  version: 1, transport: "request", upstreamTurn: "same", configPolicy: "active",
} as const satisfies LodySteeringCapability;

const admission = z.strictObject({ agentInvoked: z.literal(true).optional() }).optional();
export function acceptedPrompt(value: unknown): boolean {
  return admission.safeParse(value).success;
}

const id = z.string().refine((value) => !!value.trim());
const text = z.object({ type: z.literal("text"), text: z.string() });
export const steerRequest = z.strictObject({ sessionId: id, steerId: id, prompt: z.array(z.unknown()) });
const queue = z.object({
  steering: z.array(z.string()), followUp: z.array(z.string()), liveSteered: z.number().int().nonnegative(),
});
const identity = z.object({ sessionFile: id, sessionId: id });
const state = identity.extend({
  isStreaming: z.literal(true), isSettled: z.literal(false),
  isCompacting: z.literal(false), queuedMessageCount: z.literal(0), queuedMessages: queue,
});
const user = z.object({
  messageId: id,
  message: z.object({
    role: z.literal("user"), steering: z.literal(true), attribution: z.literal("user"),
    synthetic: z.literal(false).optional(), parentIrc: z.never().optional(),
    timestamp: z.number().nonnegative(), content: z.tuple([text]),
  }),
});
const restored = z.object({
  steering: z.tuple([z.object({
    text: z.string(), richText: z.tuple([z.string()]).optional(),
    images: z.never().optional(), audios: z.never().optional(),
  })]),
  followUp: z.tuple([]), truncated: z.never().optional(), imagesDropped: z.never().optional(),
});

type Frame = Record<string, unknown>;
type Phase = "checking" | "sent" | "queued" | "claimed" | "recording" | "publishing" | "restoring";
type Attempt = {
  receipt: LodySteerApplied;
  wireId: string;
  phase: Phase;
  message: string;
  started?: { id: string; timestamp: number };
  accepted?: boolean;
  drained?: boolean;
  aborted?: boolean;
  wake?: () => void;
  resolve(value: LodySteerResponse): void;
  reject(error: Error): void;
};
type RecordOfRequest = { digest: string; result: Promise<LodySteerResponse> };
const unknown = () => new Error("OMP steer delivery is unknown");

/** Only a proved refusal returns failed. Lody may retry that verdict, never an internal error. */
export class OmpSteering {
  private readonly requests = new Map<string, RecordOfRequest>();
  private pending?: Attempt;

  constructor(
    private readonly rpc: OmpRpcTransport,
    private readonly publish: (value: LodySteerApplied) => Promise<void>,
  ) {}

  submit(input: LodySteerRequest, nativeId: string, live: () => boolean): Promise<LodySteerResponse> {
    const { sessionId, steerId } = input;
    const digest = createHash("sha256").update(JSON.stringify([sessionId, input.prompt])).digest("hex");
    const previous = this.requests.get(steerId);
    if (previous) return previous.digest === digest ? previous.result : Promise.reject(unknown());
    const blocks = z.array(text).safeParse(input.prompt).data;
    const message = blocks?.map((block) => block.text).join("\n\n");
    const result = new Promise<LodySteerResponse>((resolve, reject) => {
      if (!message?.trim() || /^\s*[\/!]/u.test(message) || this.pending || !nativeId || !live()) {
        return resolve({ outcome: "failed" });
      }
      const attempt: Attempt = {
        receipt: { sessionId, steerId }, wireId: "steer-" + randomUUID(), phase: "checking", message, resolve, reject,
      };
      this.pending = attempt;
      void this.admit(attempt, nativeId, live);
    });
    this.requests.set(steerId, { digest, result });
    return result;
  }

  private async admit(item: Attempt, nativeId: string, live: () => boolean): Promise<void> {
    try {
      const response = await this.rpc.optionalSnapshot("get_state");
      if (this.pending !== item) return;
      const selected = identity.safeParse(response).data;
      if (selected && (selected.sessionFile !== item.receipt.sessionId || selected.sessionId !== nativeId)) {
        this.refuse(item);
        this.rpc.close();
        return;
      }
      const current = state.safeParse(response).data;
      if (!current || current.queuedMessages.steering.length || current.queuedMessages.followUp.length ||
        current.queuedMessages.liveSteered || !live()) return this.refuse(item);
      item.phase = "sent";
      await this.rpc.requestWithId(item.wireId, "prompt", {
        message: item.message, streamingBehavior: "steer",
      }, undefined, (data, exact) => {
        // A queue edit can precede admission. Require this ticket's ACK on the wire
        // before allowing a later message_end in the same batch to publish.
        if (this.pending !== item) return;
        if (!exact || !acceptedPrompt(data)) return this.uncertain(item);
        item.accepted = true;
      });
    } catch {
      if (this.pending !== item) return;
      if (item.phase === "checking") this.refuse(item);
      else this.uncertain(item);
    }
  }

  observe(frame: Frame, reused: boolean): void {
    const item = this.pending;
    if (!item || item.phase === "publishing") return;
    if ("parentToolCallId" in frame || "subagentId" in frame || "parentTaskId" in frame) return;
    if (frame.type === "agent_start" && item.phase === "restoring") return this.uncertain(item);
    if (frame.type === "agent_start" || frame.type === "agent_end" || frame.type === "session_settled") {
      return this.endRun();
    }
    if (item.phase === "checking") {
      if (frame.type === "queue_update") this.refuse(item);
      return;
    }
    if (frame.type === "prompt_result" && frame.id === item.wireId) {
      if (item.phase !== "restoring" || !item.accepted || item.aborted ||
        frame.status !== "aborted" || frame.agentInvoked !== true || typeof frame.sessionSettled !== "boolean") {
        return this.uncertain(item);
      }
      item.aborted = true;
      item.wake?.();
      return;
    }
    if (frame.type === "queue_update") {
      const snapshot = queue.safeParse(frame).data;
      if (!snapshot || snapshot.followUp.length) return this.uncertain(item);
      const { steering, liveSteered } = snapshot;
      if (!steering.length && !liveSteered) {
        if (item.phase !== "restoring" && item.phase !== "recording") return this.uncertain(item);
        item.drained = true;
        return;
      }
      if (steering.length !== 1 || steering[0] !== item.message) return this.uncertain(item);
      if (item.phase === "sent" && liveSteered === 0) item.phase = "queued";
      else if (item.phase === "queued" && liveSteered === 1) item.phase = "claimed";
      else this.uncertain(item);
      return;
    }
    if (frame.type !== "message_start" && frame.type !== "message_end") return;
    if (!z.object({ role: z.literal("user") }).safeParse(frame.message).success) return;
    const receipt = user.safeParse(frame).data;
    if (!receipt || receipt.message.content[0].text !== item.message) return this.uncertain(item);
    if (frame.type === "message_start") {
      if (reused || item.phase !== "claimed") return this.uncertain(item);
      item.started = { id: receipt.messageId, timestamp: receipt.message.timestamp };
      item.phase = "recording";
      return;
    }
    if (!item.accepted || item.phase !== "recording" || !item.drained || item.started?.id !== receipt.messageId ||
      item.started.timestamp !== receipt.message.timestamp) return this.uncertain(item);
    // Occupy the parent notification queue now, even if the next delta is in this batch.
    item.phase = "publishing";
    void this.publish(item.receipt).then(() => {
      if (this.pending !== item) return;
      this.pending = undefined;
      item.resolve({ outcome: "injected" });
    }, () => this.uncertain(item));
  }

  endRun(): void {
    const item = this.pending;
    if (!item || item.phase === "publishing" || item.phase === "restoring") return;
    if (item.phase === "checking") this.refuse(item);
    else this.uncertain(item);
  }

  async abort(): Promise<void> {
    const item = this.pending;
    if (item?.phase === "checking") this.refuse(item);
    if (!item || item.phase === "checking" || item.phase === "publishing" || item.drained) {
      await this.rpc.request("abort");
      return;
    }
    if (item.phase === "sent" || !item.accepted) {
      // Neither an ordinary abort (which can drain) nor a full queue flush is safe yet.
      this.uncertain(item);
      throw unknown();
    }
    // A plain abort can also requeue live steering before the transcript records it.
    // Withdraw that singleton too, but it may already have reached the provider.
    const unclaimed = item.phase === "queued";
    item.phase = "restoring";
    const result = restored.safeParse(await this.rpc.request("abort_and_restore_queue")).data;
    if (this.pending !== item) return;
    const row = result?.steering[0];
    if (!unclaimed || !row || row.text !== item.message || (row.richText && row.richText[0] !== item.message)) {
      return this.uncertain(item);
    }
    // OMP defers prompt_result. The restore response alone cannot identify the ticket.
    if (!item.aborted) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await new Promise<void>((resolve) => {
          item.wake = resolve;
          timer = setTimeout(resolve, 2_000);
        });
      } finally {
        clearTimeout(timer);
        item.wake = undefined;
      }
    }
    if (this.pending !== item) return;
    if (item.aborted && item.drained) this.refuse(item);
    else this.uncertain(item);
  }

  close(): void {
    const item = this.pending;
    if (!item) return;
    if (item.phase === "checking") this.refuse(item);
    else {
      this.pending = undefined;
      item.wake?.();
      item.reject(unknown());
    }
  }

  private refuse(item: Attempt): void {
    this.pending = undefined;
    item.resolve({ outcome: "failed" });
  }

  private uncertain(item: Attempt): void {
    if (this.pending !== item) return;
    this.close();
    // The input may already have crossed into an unowned native run.
    this.rpc.close();
  }
}
