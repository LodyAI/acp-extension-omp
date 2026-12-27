import { randomUUID } from "node:crypto";
import { RequestError, type PromptRequest, type PromptResponse } from "acp-sdk-preview/experimental/v2";
import { z } from "zod";
import { inputBlocks, literalText, type Blocks } from "./history.js";
import { CommandRejected, type NativeRpc } from "./rpc-transport.js";
import type { Frame } from "./frames.js";
import { jobs } from "./background.js";
import { promptAction, type GoalAction } from "./goals.js";

const receipt = z.object({ sessionFile: z.string(), messageId: z.string().min(1), reused: z.boolean() });
const outcome = z.object({
  id: z.string(),
  status: z.enum(["completed", "aborted", "error"]),
  sessionSettled: z.boolean(),
  leafId: z.string().min(1).nullable(),
  jobs,
});
export type Outcome = z.infer<typeof outcome>;
const checkpoint = outcome.pick({ leafId: true, jobs: true });
type Completion = Outcome & { messageId: string };

type Submission = {
  id: string;
  content: Blocks;
  goalControl?: GoalAction;
  key?: string;
  response: PromiseWithResolvers<PromptResponse>;
  stage: "queued" | "checking" | "admitting" | "inserted";
  terminal?: Outcome;
  messageId?: string;
  completion?: PromiseWithResolvers<Completion | undefined>;
  cancelled?: boolean;
  generation?: number;
  yielded?: z.infer<typeof checkpoint>;
};

type Hooks = {
  goalEnabled: boolean;
  stop(): void;
  busy(): boolean;
  foreground(): boolean;
  canDispatch(): boolean;
  echo(messageId: string): void;
  finish(result: Promise<Completion | undefined>, generation?: number): Promise<void>;
  fail(): void;
};

/** One native admission at a time. The original command id owns the terminal event,
 * even when the terminal crosses the insertion receipt on the wire. */
export class Submissions {
  private readonly pending: Submission[] = [];
  private readonly keyed = new Map<string, Submission>();
  private readonly inserted = new Map<string, string>();
  private readonly receiptIds = new Map<string, string | undefined>();
  private readonly retained = new Set<string>();
  private readonly drained = new Set<() => void>();
  private active?: Submission;
  private stopping?: Promise<void>;
  private failed = false;

  constructor(
    private readonly file: string,
    private readonly rpc: NativeRpc,
    private readonly hooks: Hooks,
  ) {}

  retain(ids: Iterable<string>) {
    for (const id of ids) this.retained.add(id);
  }

  started(generation: number) {
    if (this.active && !this.active.terminal && !this.active.yielded) this.active.generation = generation;
  }

  // A queued output drain can outlive its native foreground. Later wakes
  // must own their own ends even when the previous receipt is still active.
  yielded(generation: number, envelope: Frame) {
    if (!this.active || this.active.generation !== generation) return false;
    const cut = checkpoint.safeParse(envelope);
    if (!cut.success) {
      this.hooks.fail();
      return true;
    }
    this.active.yielded = cut.data;
    this.finish(this.active);
    return true;
  }

  get stopAcknowledged() {
    return this.stopping;
  }

  get stoppingRun() {
    return !!this.stopping || (!!this.active?.cancelled && !this.active.yielded);
  }

  submit(params: PromptRequest, signal: AbortSignal): Promise<PromptResponse> {
    const content = inputBlocks.safeParse(params.prompt);
    const key = params.idempotencyKey ?? undefined;
    if (
      !content.success ||
      // A single joined text field is persisted by OMP. A receipt must survive
      // a restart with the same content, including separators and link JSON.
      literalText(content.data).length > 500_000 ||
      (!this.rpc.supportsPromptImages && content.data.some((block) => block.type === "image")) ||
      (key !== undefined && (typeof key !== "string" || !key || Array.from(key).length > 255))
    )
      throw RequestError.invalidParams();
    if (this.failed) throw RequestError.internalError();
    const goalControl = promptAction(params._meta, this.hooks.goalEnabled);
    if (goalControl && content.data.some((block) => block.type !== "text")) throw RequestError.invalidParams();
    const previous = key && this.inserted.get(key);
    if (previous) return Promise.resolve({ messageId: previous });
    const shared = key ? this.keyed.get(key) : undefined;
    const item: Submission = shared ?? {
      id: randomUUID(),
      key,
      content: content.data,
      goalControl,
      response: Promise.withResolvers<PromptResponse>(),
      stage: key ? "checking" : "queued",
    };
    if (!shared) {
      if (key) this.keyed.set(key, item);
      this.pending.push(item);
      if (key)
        void this.lookup(item, key).catch(() => {
          if (this.pending.includes(item)) this.hooks.fail();
        });
    }
    const cancel = () => this.withdraw(item);
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
    this.pump();
    return item.response.promise.finally(() => signal.removeEventListener("abort", cancel));
  }

  private reject(item: Submission, error: RequestError) {
    item.completion?.resolve(undefined);
    if (item.key && this.keyed.get(item.key) === item) this.keyed.delete(item.key);
    item.response.reject(error);
  }

  private withdraw(item: Submission) {
    // A request-local withdrawal is best effort. After native handoff even a
    // pending reply can already own a durable insertion. Only session/cancel
    // or close may stop the foreground run.
    if (item.stage === "inserted" || this.active === item) return;
    const index = this.pending.indexOf(item);
    if (index >= 0) {
      if (item.stage === "checking") {
        // Only the journal can say whether this is a retry of an insertion
        // which already predates the cancellation cut.
        item.cancelled = true;
        if (item.key && this.keyed.get(item.key) === item) this.keyed.delete(item.key);
        return;
      }
      this.pending.splice(index, 1);
      this.reject(item, RequestError.requestCancelled());
      this.pump();
    }
  }

  cancel() {
    // Cut the queue synchronously. Input received after this notification belongs to the next turn.
    for (const item of this.pending.splice(0)) {
      if (item.stage === "checking") {
        item.cancelled = true;
        if (item.key && this.keyed.get(item.key) === item) this.keyed.delete(item.key);
        this.pending.push(item);
      } else this.reject(item, RequestError.requestCancelled());
    }
    if (this.active?.key && this.keyed.get(this.active.key) === this.active) this.keyed.delete(this.active.key);
    if ((this.active && !this.active.terminal && !this.active.yielded) || this.hooks.foreground())
      void this.stopNative();
  }

  private stopNative() {
    if (this.active && !this.active.yielded) this.active.cancelled = true;
    this.hooks.stop();
    return (this.stopping ??= this.rpc.request("abort").then(
      () => {
        this.stopping = undefined;
        this.pump();
      },
      () => this.hooks.fail(),
    ));
  }

  async drain() {
    if (this.failed) throw RequestError.internalError();
    if (this.active || this.stopping || this.hooks.busy() || this.pending.length) {
      await new Promise<void>((resolve) => this.drained.add(resolve));
    }
    if (this.failed) throw RequestError.internalError();
  }

  fail() {
    this.failed = true;
    if (this.active) this.reject(this.active, RequestError.internalError());
    for (const item of this.pending.splice(0)) this.reject(item, RequestError.internalError());
    this.active = undefined;
    this.wake();
  }

  private wake() {
    for (const resolve of this.drained) resolve();
    this.drained.clear();
  }

  pump() {
    if (this.failed || this.stopping || this.active || this.hooks.busy()) return;
    if (this.pending[0]?.stage === "checking" || (this.pending.length && !this.hooks.canDispatch())) return;
    const item = this.pending.shift();
    if (!item) return this.wake();
    this.active = item;
    void this.admit(item).catch(() => this.hooks.fail());
  }

  // A retained message can be acknowledged even while a different turn runs.
  // Only a missing key enters the FIFO, at the position reserved on receipt.
  private async lookup(item: Submission, key: string) {
    const predecessor = this.active;
    if (predecessor?.key === key && predecessor.stage === "admitting") {
      // Cancel can split two same-key requests while the original native
      // receipt is still in flight. Resolve that admission before looking up
      // a journal entry it may already have written.
      await predecessor.response.promise.catch(() => undefined);
      if (!this.pending.includes(item)) return;
      const existing = this.inserted.get(key);
      if (existing) {
        this.accept(item, existing, true);
        this.pending.splice(this.pending.indexOf(item), 1);
        this.pump();
        return;
      }
    }
    if (this.stopping) await this.stopping;
    if (!this.pending.includes(item)) return;
    const prior = await this.rpc.request("lookup_submission", { sessionFile: this.file, idempotencyKey: key });
    const index = this.pending.indexOf(item);
    if (index < 0) return;
    const found = z
      .object({ sessionFile: z.literal(this.file), messageId: z.string().min(1).nullable() })
      .parse(prior);
    if (found.messageId) {
      this.accept(item, found.messageId, true);
      this.pending.splice(index, 1);
    } else if (item.cancelled) {
      this.pending.splice(index, 1);
      this.reject(item, RequestError.requestCancelled());
    } else {
      item.stage = "queued";
    }
    this.pump();
  }

  private async admit(item: Submission) {
    const { key, content } = item;
    item.stage = "admitting";
    try {
      const images = content.filter((block) => block.type === "image");
      const result = receipt.parse(
        await this.rpc.request(
          "submit_prompt",
          {
            sessionFile: this.file,
            content: content.map((block) => (block.type === "image" ? { type: "image" } : block)),
            ...(images.length ? { images } : {}),
            message: literalText(content),
            ...(item.goalControl ? { goalControl: item.goalControl } : {}),
            ...(key ? { idempotencyKey: key } : {}),
          },
          item.id,
        ),
      );
      if (this.active !== item) return;
      if (result.sessionFile !== this.file) throw new Error("Changed session");
      this.accept(item, result.messageId, result.reused);
    } catch (error) {
      if (this.active !== item) return;
      if (!(error instanceof CommandRejected) || !["cancelled", "not_inserted"].includes(error.code ?? "")) {
        // Loss or ambiguity is fatal. Never dispatch again, even with the same key.
        throw error;
      }
      this.reject(
        item,
        error.code === "cancelled" ? RequestError.requestCancelled() : RequestError.invalidParams(),
      );
      this.active = undefined;
      this.pump();
    }
  }

  private accept(item: Submission, messageId: string, reused: boolean) {
    if (
      (reused && (!item.key || item.completion)) ||
      (!reused && this.retained.has(messageId)) ||
      (this.receiptIds.has(messageId) && (!reused || this.receiptIds.get(messageId) !== item.key))
    ) {
      throw new Error("Contradictory native receipt");
    }
    this.receiptIds.set(messageId, item.key);
    item.stage = "inserted";
    item.messageId = messageId;
    if (item.key) {
      this.inserted.set(item.key, messageId);
      if (this.keyed.get(item.key) === item) this.keyed.delete(item.key);
    }
    item.response.resolve({ messageId });
    if (reused) {
      if (this.active === item) {
        this.active = undefined;
        this.pump();
      }
    } else {
      if (!item.completion) this.hooks.echo(messageId);
      this.finish(item);
    }
  }

  terminal(frame: Frame) {
    const item = this.active;
    if (!item || frame.id !== item.id || item.terminal) return;
    const parsed = outcome.safeParse(frame);
    if (!parsed.success) return this.hooks.fail();
    item.terminal = parsed.data;
    this.finish(item);
  }

  private finish(item: Submission) {
    if (!item.yielded && !item.terminal) return;
    if (!item.completion) {
      // Reserve the output position at the yield. Native prompt_result is
      // deferred and a full later wake can overtake it on the wire.
      item.completion = Promise.withResolvers<Completion | undefined>();
      void this.hooks.finish(item.completion.promise, item.generation).then(
        () => {
          if (this.active !== item) return;
          this.active = undefined;
          this.pump();
        },
        () => this.hooks.fail(),
      );
    }
    if (item.terminal && item.messageId) {
      item.completion.resolve({ ...item.terminal, ...item.yielded, messageId: item.messageId });
    }
  }
}
