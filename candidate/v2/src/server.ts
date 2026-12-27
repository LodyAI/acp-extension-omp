import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import type { AnyMessage, Stream } from "acp-sdk-preview/experimental/v2";
import { createConnection } from "./connection.js";
import { RpcTransport, type NativeRpc } from "./rpc-transport.js";
import { reap } from "./lifecycle.js";

export type ServeOptions = {
  onFailure(error: Error): void;
  /** @internal The CLI supplies neither override. */
  spawnProcess?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  startupMs?: number;
};

/** The process cwd, selected by the launcher, is the immutable authorized workspace. */
export function serve(stream: Stream, options: ServeOptions) {
  const cwd = process.cwd();
  const stopped = new AbortController();
  let child: ChildProcess | undefined;
  let worker: RpcTransport | undefined;
  let opening: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let parentEnded = false;
  let failed = false;

  function report() {
    if (failed) return;
    failed = true;
    try {
      options.onFailure(new Error("ACP v2 connection failed"));
    } catch {
      /* teardown still owns the worker */
    }
  }
  function close(): Promise<void> {
    if (closing) return closing;
    closing = Promise.resolve()
      .then(async () => {
        stopped.abort();
        worker?.close();
        connection.close();
        await reap(child);
      })
      .catch((error) => {
        report();
        throw error;
      });
    return closing;
  }
  function abort() {
    if (closing || parentEnded) return;
    report();
    void close().catch(() => {});
  }
  function forceKill() {
    if (!child?.pid) return;
    try {
      if (process.platform === "win32") child.kill("SIGKILL");
      else process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }

  async function launch() {
    if (closing || parentEnded) throw new Error("Connection is closing");
    child = (options.spawnProcess ?? spawn)("omp", ["--mode", "rpc"], {
      cwd,
      stdio: "pipe",
      // Register the optional tool. The final successful initialize decides
      // whether it can be enabled when the first session is bound.
      env: { ...process.env, OMP_RPC_BOUND_ASK: "1" },
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    child.on("error", abort);
    child.once("exit", abort);
    if (!child.stdin || !child.stdout || !child.stderr) throw new Error("Missing OMP pipes");
    child.stderr.on("error", abort);
    child.stderr.resume();
    worker = new RpcTransport(child.stdout, child.stdin, (frame) => agent.event(frame));
    worker.signal.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(abort, options.startupMs ?? 30000);
    try {
      await worker.ready;
    } finally {
      clearTimeout(timeout);
    }
  }

  const rpc: NativeRpc = {
    signal: stopped.signal,
    start: () =>
      (opening ??= launch().catch(() => {
        abort();
        throw new Error("OMP startup failed");
      })),
    get supportsReceipts() {
      return worker?.supportsReceipts === true;
    },
    get supportsCatalog() {
      return worker?.supportsCatalog === true;
    },
    get supportsBinding() {
      return worker?.supportsBinding === true;
    },
    get supportsWorkspaceControls() {
      return worker?.supportsWorkspaceControls === true;
    },
    get supportsPromptImages() {
      return worker?.supportsPromptImages === true;
    },
    get supportsBoundForms() {
      return worker?.supportsBoundForms === true;
    },
    get supportsWorkspaceChildren() {
      return worker?.supportsWorkspaceChildren === true;
    },
    get supportsHistoryPages() {
      return worker?.supportsHistoryPages === true;
    },
    get supportsGoalPrompts() {
      return worker?.supportsGoalPrompts === true;
    },
    request: (command, fields, id) => {
      if (!worker || closing) return Promise.reject(new Error("OMP not running"));
      return worker.request(command, fields, id);
    },
    respond: (frame) => {
      if (!worker || closing) throw new Error("OMP not running");
      worker.respond(frame);
    },
  };
  const agent = createConnection(rpc, cwd);
  const boundary = new TransformStream<AnyMessage, AnyMessage>({
    flush() {
      parentEnded = true;
    },
  });
  void stream.readable.pipeTo(boundary.writable, { signal: stopped.signal }).catch(abort);
  const connection = agent.connect({ readable: boundary.readable, writable: stream.writable });
  const closed = connection.closed.then(() => {
    if (!closing && !parentEnded) abort();
    return close();
  });
  void closed.catch(report);
  return { connection, closed, close, forceKill };
}
