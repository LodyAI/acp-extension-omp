import { RequestError } from "@agentclientprotocol/sdk";

// Experiment only. A resolved dispatch means a native terminal result, never
// an ACP v2 insertion receipt. The shipping V1 endpoint does not use this.
export class SerialProbe {
  #pending = [];
  #active;
  #stopping;
  #closed;
  #file;
  #dispatch;
  #abort;

  constructor(file, dispatch, abort) {
    this.#file = file;
    this.#dispatch = dispatch;
    this.#abort = abort;
  }

  #check(file) {
    if (this.#closed) throw this.#closed;
    if (!file || file !== this.#file) throw new Error("Wrong session");
  }

  async submit(file, input) {
    this.#check(file);
    const task = { ...Promise.withResolvers(), input };
    this.#pending.push(task);
    void this.#pump();
    return task.promise;
  }

  async #pump() {
    if (this.#closed || this.#active || this.#stopping) return;
    const task = this.#pending.shift();
    if (!task) return;
    this.#active = task;
    try {
      const result = await this.#dispatch(task.input);
      if (this.#stopping) await this.#stopping.ack;
      if (this.#closed) return;
      this.#active = undefined;
      task.resolve(result);
      void this.#pump();
    } catch (error) {
      this.close(error);
    }
  }

  async cancel(file) {
    this.#check(file);
    for (const task of this.#pending.splice(0)) task.reject(RequestError.requestCancelled());
    if (this.#stopping) return this.#stopping.promise;
    if (!this.#active) return;

    const stop = this.#stopping = Promise.withResolvers();
    const terminal = this.#active.promise;
    // A second cancel may withdraw newer inputs, but must not send another abort.
    stop.ack = (async () => this.#abort())();
    Promise.all([terminal, stop.ack]).then(() => {
      if (this.#closed) return;
      this.#stopping = undefined;
      stop.resolve();
      void this.#pump();
    }, (error) => this.close(error));
    return stop.promise;
  }

  close(error) {
    if (this.#closed) return;
    this.#closed = error instanceof Error ? error : new Error("Disconnected");
    this.#active?.reject(this.#closed);
    this.#stopping?.reject(this.#closed);
    this.#active = this.#stopping = undefined;
    for (const task of this.#pending.splice(0)) task.reject(this.#closed);
  }
}
