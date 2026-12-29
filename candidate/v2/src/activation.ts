import type * as acp from "acp-sdk-preview/experimental/v2";
import { LODY_EXTENSION_METHODS } from "acp-extension-core";

type Id = string | number;

/** The SDK dispatches handlers concurrently. An early prompt can reach its
 * handler after the resume handler returned but before its reply crossed the
 * stream. Record eligibility on ingress and publish it only with the reply. */
export class Activation {
  private visible?: string;
  private readonly premature = new Set<Id>();
  private readonly setup = new Map<Id, string>();
  private readonly replies = new Map<Id, () => void>();

  onReply(id: Id, action: () => void) {
    this.replies.set(id, action);
  }
  private sink?: WritableStreamDefaultWriter<acp.AnyMessage>;

  close() {
    void this.sink?.abort(new Error("ACP connection closed")).catch(() => {});
  }

  expose(requestId: Id, file: string) {
    this.setup.set(requestId, file);
  }

  hide() {
    this.visible = undefined;
  }

  eligible(requestId: Id, file: string) {
    return this.visible === file && !this.premature.has(requestId);
  }

  wrap(stream: acp.Stream): acp.Stream {
    const sink = (this.sink = stream.writable.getWriter());
    const readable = stream.readable.pipeThrough(
      new TransformStream<acp.AnyMessage, acp.AnyMessage>(
        {
          transform: (frame, output) => {
            if (frame && typeof frame === "object" && "method" in frame) {
              const file = (frame.params as { sessionId?: unknown } | null)?.sessionId;
              if (
                (frame.method === "session/prompt" ||
                  frame.method === "session/close" ||
                  frame.method === "session/set_config_option" ||
                  frame.method === LODY_EXTENSION_METHODS.sessionGoal) &&
                "id" in frame &&
                frame.id !== null &&
                file !== this.visible
              )
                this.premature.add(frame.id);
              if (frame.method === "session/cancel" && file !== this.visible) return;
            }
            output.enqueue(frame);
          },
        },
        undefined,
        { highWaterMark: 16 },
      ),
    );
    const writable = new WritableStream<acp.AnyMessage>({
      write: async (frame) => {
        await sink.ready;
        await sink.write(frame);
        if ("id" in frame && frame.id !== null && !("method" in frame)) {
          const file = this.setup.get(frame.id);
          if (file && "result" in frame) this.visible = file;
          this.setup.delete(frame.id);
          this.replies.get(frame.id)?.();
          this.replies.delete(frame.id);
          this.premature.delete(frame.id);
        }
      },
      close: () => sink.close(),
      abort: (reason) => sink.abort(reason),
    });
    return { readable, writable };
  }
}
