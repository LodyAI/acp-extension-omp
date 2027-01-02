import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeSync } from "node:fs";
import { constants } from "node:os";
import { Duplex, Readable, Writable } from "node:stream";
import { AgentSideConnection, RequestError, type Agent, type ClientCapabilities, type Stream } from "@agentclientprotocol/sdk";
import {
  LODY_EXTENSION_METHODS as methods, supportsLodyPromptSuggestions, supportsLodySubagentEvents,
  type LodyExtensionCapabilities, type LodyExtensionNotificationMap, type LodyExtensionRequestHandlers,
} from "acp-extension-core";
import { supportsApps, loadApp, readApp, callApp } from "./mcp-transport.js";
import { limitsRequest } from "./rate-limits.js";
import { projectSupported } from "./project.js";
import { ArchiveChannel, archiveRequest, type ArchiveAction } from "./archive.js";
import { historyRequest } from "./history.js";
import { cancelRequest, listRequest, outputRequest } from "./subagents.js";
import { steeringCapability, steerRequest } from "./steering.js";
import { formHost } from "./elicitation.js";
import { goalCapability, goalRequest } from "./goals.js";
import packageJson from "../package.json" with { type: "json" };

import { isAbsolutePath, OmpRpcConnection, type StartupFork } from "./connection.js";

const FORK_STARTUP_MS = 30_000;
const SHUTDOWN_GRACE_MS = 1_000;
const SHUTDOWN_POLL_MS = 25;

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** Signal 0 probes the OMP process group; anything but ESRCH means a member is still there. */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function stdioOpen(child: ChildProcess): boolean {
  return [child.stdout, child.stderr].some((stream) => stream != null && !stream.closed && !stream.destroyed);
}

/** Deadlines are on the monotonic `performance.now()` clock, so wall-clock steps cannot stretch a wait. */
async function waitUntil(done: () => boolean, deadline: number): Promise<boolean> {
  while (!done()) {
    if (performance.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, SHUTDOWN_POLL_MS));
  }
  return true;
}

async function waitForExit(child: ChildProcess): Promise<boolean> {
  if (hasExited(child)) return true;
  return new Promise<boolean>((resolve) => {
    const finish = (exited: boolean): void => {
      clearTimeout(timeout);
      child.removeListener("exit", onExit);
      resolve(exited);
    };
    const onExit = (): void => finish(true);
    const timeout = setTimeout(() => finish(hasExited(child)), SHUTDOWN_GRACE_MS);
    child.once("exit", onExit);
    if (hasExited(child)) finish(true);
  });
}

const SHUTDOWN_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

type SignalTarget = Pick<NodeJS.EventEmitter, "on" | "removeListener"> & {
  readonly pid: number;
  kill(pid: number, signal: NodeJS.Signals): boolean;
  exit(code: number): void;
};

/**
 * The detached OMP process group never sees signals sent to the adapter, so reap it first,
 * then re-raise the same signal. Handlers stay up after the first signal: a second one must
 * SIGKILL the group before Node's default exit, or a SIGTERM-ignoring grandchild is orphaned
 * when the grace timer dies with the process. Re-raise once; close() finishing later must not
 * raise again.
 *
 * Only POSIX exits by the signal itself. On Windows libuv re-raises SIGINT/SIGTERM as
 * TerminateProcess(…, 1), so the status is 1; SIGHUP is ENOSYS there and takes the 128+n fallback.
 */
export function closeOnSignals(
  close: () => Promise<void>,
  target: SignalTarget = process,
  forceKill: () => void = () => undefined,
): void {
  const listeners = new Map<NodeJS.Signals, () => void>();
  let shuttingDown = false;
  let reRaised = false;

  const reRaise = (signal: NodeJS.Signals): void => {
    if (reRaised) return;
    reRaised = true;
    for (const [registered, registeredListener] of listeners) target.removeListener(registered, registeredListener);
    try {
      target.kill(target.pid, signal);
    } catch {
      // Windows cannot raise every signal (SIGHUP is ENOSYS); keep a non-zero, signal-numbered status.
      target.exit(128 + constants.signals[signal]);
    }
  };

  for (const signal of SHUTDOWN_SIGNALS) {
    const listener = (): void => {
      if (shuttingDown) {
        try {
          forceKill();
        } catch {
          // Still exit by the second signal; a failed kill must not skip the re-raise.
        }
        reRaise(signal);
        return;
      }
      shuttingDown = true;
      void close()
        .catch(() => undefined)
        .finally(() => {
          reRaise(signal);
        });
    };
    listeners.set(signal, listener);
    target.on(signal, listener);
  }
}

/** One OMP RPC process per ACP connection; OMP remains installed by the user. */
export type ServeOptions = {
  onParentFailure(error: Error): void;
  /** @internal Synthetic-test injection only; production launches `omp` directly. */
  spawnProcess?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
};

export function serve(stream: Stream, options: ServeOptions) {
  const archiveOptIn = projectSupported && process.env.ACP_OMP_ARCHIVE === "1";
  let archive: ArchiveChannel | undefined;
  let pairing: Promise<boolean> | undefined;
  let child: ChildProcess | undefined;
  let runtime: OmpRpcConnection | undefined;
  let cwd: string | undefined;
  let capabilities: ClientCapabilities | undefined;
  let closing: Promise<void> | undefined;
  let retiring: Promise<void> | undefined;
  let handingOff = false;
  let parentFailed = false;
  let closeRequested = false;
  const parentAbort = new AbortController();
  const parentInput = new TransformStream({
    flush() {
      // Decoded EOF is graceful before the SDK can observe done and close itself.
      if (!parentFailed) closeRequested = true;
    },
  });
  const reportParentFailure = (error: Error): void => {
    process.exitCode = 1;
    if (parentFailed) return;
    parentFailed = true;
    try {
      options.onParentFailure(error);
    } catch {
      // Preserve the original adapter failure.
    }
    void stream.writable.abort(error).catch(() => undefined);
    parentAbort.abort(error);
  };

  const abortParent = (error: Error): void => {
    if (parentFailed || closeRequested) return;
    reportParentFailure(error);
    void close(true).catch(() => undefined);
  };

  // Close and a native startup fork join the same bounded retirement. Keep the
  // process group reachable by forceKill until termination has been confirmed.
  const retire = (): Promise<void> => {
    if (retiring) return retiring;
    const owned = child;
    const previous = runtime;
    runtime = undefined;
    retiring = (async () => {
      archive?.close();
      previous?.close();
      if (!owned?.pid) return;
      const pid = owned.pid;
      const posix = process.platform !== "win32";
      // On POSIX the whole OMP process group must be gone, not only its leader.
      const settled = (): boolean => hasExited(owned) && (!posix || !groupAlive(pid));
      const graceEnds = performance.now() + SHUTDOWN_GRACE_MS;
      if (!posix) owned.stdin?.end();
      else {
        try {
          process.kill(-pid, "SIGTERM");
        } catch {
          // The owned process may have exited before the signal was delivered.
        }
      }

      if (!((await waitForExit(owned)) && (await waitUntil(settled, graceEnds)))) {
        let killError: Error | undefined;
        const recordKillError = (error: Error): void => {
          killError ??= error;
        };
        owned.on("error", recordKillError);
        try {
          const sent = posix ? process.kill(-pid, "SIGKILL") : owned.kill("SIGKILL");
          if (!sent && !hasExited(owned)) killError ??= new Error("OMP force-termination signal was not accepted");
        } catch (error) {
          killError ??= error instanceof Error ? error : new Error(String(error));
        }
        const forceEnds = performance.now() + SHUTDOWN_GRACE_MS;
        const exited = await waitForExit(owned);
        owned.removeListener("error", recordKillError);
        if (!exited || !hasExited(owned) || !(await waitUntil(settled, forceEnds))) {
          // Release what could not be terminated so its handle and pipes no longer keep the adapter alive.
          owned.unref();
          owned.stdin?.destroy();
          owned.stdout?.destroy();
          owned.stderr?.destroy();
          const what = hasExited(owned) ? "OMP process group" : "OMP child process";
          const stuck = new Error(`${what} did not exit after force termination`, { cause: killError });
          try {
            // Synchronous: the signal path re-raises as soon as close() rejects, and an async
            // pipe write can be dropped before the process exits.
            writeSync(2, `acp-extension-omp: ${stuck.message} (pid ${pid})\n`);
          } catch {
            // The diagnostic is best effort; the rejection below still carries the original failure.
          }
          throw stuck;
        }
      }

      // A descendant that inherited OMP's stdio can hold the pipes open after OMP exits (on Windows the
      // tree is not ours to kill). Drain for one grace period after the group is confirmed gone. The
      // old absolute deadline (grace start + two periods) has usually already passed on the force-kill
      // path, which would destroy the pipes and drop OMP's last diagnostics.
      if (!(await waitUntil(() => !stdioOpen(owned), performance.now() + SHUTDOWN_GRACE_MS))) {
        owned.stdin?.destroy();
        owned.stdout?.destroy();
        owned.stderr?.destroy();
      }
    })().then(() => {
      owned?.stderr?.unpipe(process.stderr);
      child = undefined;
      retiring = undefined;
    }, (error: unknown) => {
      const failure = error instanceof Error ? error : new Error(String(error));
      reportParentFailure(failure);
      throw failure;
    });
    return retiring;
  };

  const close = (failure = false): Promise<void> => {
    if (!failure) closeRequested = true;
    return closing ??= retire();
  };

  void stream.readable.pipeTo(parentInput.writable, { signal: parentAbort.signal }).catch((error: unknown) => {
    abortParent(error instanceof Error ? error : new Error("ACP parent input failed"));
  });

  const connection = new AgentSideConnection((client): Agent => {
    const send = <K extends keyof LodyExtensionNotificationMap>(method: K) =>
      (value: LodyExtensionNotificationMap[K]) => client.extNotification(method, value);
    const notifications = {
      [methods.sessionUsageUpdate]: send(methods.sessionUsageUpdate),
      [methods.rateLimitsUpdate]: send(methods.rateLimitsUpdate),
      [methods.sessionSteerApplied]: send(methods.sessionSteerApplied),
      [methods.sessionActivityUpdate]: send(methods.sessionActivityUpdate),
      [methods.sessionPromptSuggestion]: send(methods.sessionPromptSuggestion),
      [methods.subagentEvent]: send(methods.subagentEvent),
    } satisfies { [K in keyof LodyExtensionNotificationMap]: (value: LodyExtensionNotificationMap[K]) => Promise<void> };

    const start = (directory: string, snapshot?: StartupFork["snapshot"]) => {
      if (closing || closeRequested || parentFailed || child || retiring) throw new Error("OMP process unavailable");
      cwd = directory;
      capabilities ??= {};
      const nonce = archiveOptIn ? randomUUID() : undefined;
      const args = ["--mode", "rpc"];
      if (snapshot) args.push("--fork", snapshot.file, "--session-id", snapshot.targetId);
      const owned = child = (options.spawnProcess ?? spawn)("omp", args, {
        cwd,
        env: nonce ? { ...process.env, ACP_OMP_ARCHIVE_CHANNEL: nonce } : process.env,
        stdio: nonce ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
      if (nonce && child.stdio[3] instanceof Duplex) archive = new ArchiveChannel(child.stdio[3], nonce, abortParent);
      child.stderr!.pipe(process.stderr, { end: false });
      const onFailure = (error: Error) => {
        if (child === owned && runtime) abortParent(error);
      };
      child.once("error", (error) => onFailure(error instanceof Error ? error : new Error(String(error))));
      child.once("exit", (code, signal) => {
        onFailure(new Error(`OMP RPC process exited (${signal ?? code ?? "unknown"})`));
      });
      runtime = new OmpRpcConnection(
        {
          writable: Writable.toWeb(child.stdin!) as unknown as WritableStream<Uint8Array>,
          readable: Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>,
        },
        {
          update: (notification) => client.sessionUpdate(notification),
          mcp: supportsApps(capabilities) ? (message, cancellationSignal) =>
            client.request("mcp/message", message, { cancellationSignal }) : undefined,
          booleanConfig: capabilities?.session?.configOptions?.boolean != null,
          forms: formHost(capabilities, (request, cancellationSignal) =>
            client.request("elicitation/create", request, { cancellationSignal })),
          permission: (request, cancellationSignal) =>
            client.request("session/request_permission", request, { cancellationSignal }),
          usage: notifications[methods.sessionUsageUpdate],
          rateLimits: notifications[methods.rateLimitsUpdate],
          steerApplied: notifications[methods.sessionSteerApplied],
          activity: notifications[methods.sessionActivityUpdate],
          suggestion: supportsLodyPromptSuggestions(capabilities) ? notifications[methods.sessionPromptSuggestion] : undefined,
          subagentEvent: supportsLodySubagentEvents(capabilities) ? notifications[methods.subagentEvent] : undefined,
          failure: onFailure,
        }
      );
      return runtime;
    };
    const get = async (directory?: string, sessionFile?: string) => {
      if (closing || closeRequested || parentFailed || handingOff) throw new Error("ACP connection closed");
      if (directory !== undefined && !isAbsolutePath(directory)) {
        throw RequestError.invalidParams(undefined, "Expected an absolute working directory");
      }
      if (sessionFile !== undefined && !isAbsolutePath(sessionFile)) {
        throw RequestError.invalidParams(undefined, "Expected an absolute OMP session file");
      }
      if (directory && cwd && directory !== cwd) {
        throw RequestError.invalidRequest(undefined, "Use another ACP connection for a different working directory");
      }
      if (runtime) return runtime;
      if (!directory) throw RequestError.invalidRequest(undefined, "Create or resume a session first");
      return start(directory);
    };
    const launch = async (owner: OmpRpcConnection, plan: StartupFork) => {
      if (closing || closeRequested || parentFailed || handingOff || !cwd || runtime !== owner) {
        throw RequestError.invalidRequest();
      }
      handingOff = true;
      let timer: NodeJS.Timeout | undefined;
      try {
        await retire();
        if (closing || closeRequested || parentFailed) throw RequestError.invalidRequest();
        const { snapshot } = plan;
        await plan.project?.verify({ sessionFile: snapshot.file, sessionId: snapshot.parentId });
        await snapshot.sameSource();
        const candidate = start(cwd, snapshot);
        const result = await Promise.race([
          candidate.adoptStartupFork(plan),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("OMP fork timed out")), FORK_STARTUP_MS);
          }),
        ]);
        if (closing || closeRequested || parentFailed || runtime !== candidate) throw RequestError.invalidRequest();
        return result;
      } catch {
        await retire();
        throw RequestError.invalidRequest(undefined, "OMP could not verify the native fork");
      } finally {
        clearTimeout(timer);
        handingOff = false;
      }
    };
    const changeArchive = async (action: ArchiveAction, params: unknown) => {
      if (!runtime || !archive?.identity) throw RequestError.invalidRequest();
      const request = archiveRequest.safeParse(params);
      if (!request.success) throw RequestError.invalidParams();
      try { return await runtime.archive(archive, action, request.data); }
      catch { throw RequestError.invalidRequest(undefined, "OMP could not confirm the archive change"); }
    };
    const withApp = async <T>(operation: (owner: OmpRpcConnection) => Promise<T>) => {
      if (!supportsApps(capabilities)) throw RequestError.invalidRequest();
      if (!runtime) throw RequestError.invalidParams();
      try { return await operation(runtime); }
      catch { throw RequestError.invalidParams(); }
    };

    // Keep the SDK boundary untrusted. Core checks the complete method set and response
    // types, while each handler still validates its own wire payload and negotiated scope.
    const requests = {
      [methods.sessionArchive]: (params: unknown) => changeArchive("archive", params),
      [methods.sessionUnarchive]: (params: unknown) => changeArchive("unarchive", params),
      [methods.mcpAppsLoad]: (params: unknown) => withApp(async (owner) => {
        const request = loadApp.parse(params);
        return owner.mcpApps(request.sessionId).load(request);
      }),
      [methods.mcpAppsResourceRead]: (params: unknown) => withApp(async (owner) => {
        const request = readApp.parse(params);
        return owner.mcpApps(request.sessionId).read(request);
      }),
      [methods.mcpAppsToolCall]: (params: unknown) => withApp(async (owner) => {
        const request = callApp.parse(params);
        return owner.mcpApps(request.sessionId).call(request);
      }),
      [methods.rateLimitsGet]: async (params: unknown) => {
        const request = limitsRequest.safeParse(params);
        if (!request.success) throw RequestError.invalidParams();
        // Without an observed OMP lane there is nothing to query. Do not pin cwd.
        return runtime ? runtime.getRateLimits(request.data) : { rateLimits: [] };
      },
      [methods.sessionSteer]: async (params: unknown) => {
        const request = steerRequest.safeParse(params);
        if (!request.success || !runtime) return { outcome: "failed" };
        return runtime.steer(request.data);
      },
      [methods.sessionHistoryRead]: async (params: unknown) => {
        const request = historyRequest.safeParse(params);
        if (!request.success) throw RequestError.invalidParams();
        const directory = cwd ?? process.cwd();
        return (await get(directory, request.data.sessionId)).readHistory(request.data, directory);
      },
      [methods.subagentsList]: async (params: unknown) => {
        const request = listRequest.safeParse(params);
        if (!request.success) throw RequestError.invalidParams();
        return (await get()).subagentControls(request.data.sessionId).list(request.data);
      },
      [methods.subagentsCancel]: async (params: unknown) => {
        const request = cancelRequest.safeParse(params);
        if (!request.success) throw RequestError.invalidParams();
        return (await get()).subagentControls(request.data.sessionId).cancel(request.data);
      },
      [methods.subagentsOutput]: async (params: unknown) => {
        const request = outputRequest.safeParse(params);
        if (!request.success) throw RequestError.invalidParams();
        return (await get()).subagentControls(request.data.sessionId).output(request.data);
      },
      [methods.sessionGoal]: async (params: unknown) => {
        const request = goalRequest.safeParse(params);
        if (!request.success) throw RequestError.invalidParams();
        return (await get()).controlGoal(request.data);
      },
    } satisfies Required<LodyExtensionRequestHandlers>;
    const accepts = (name: string): name is keyof typeof requests => Object.hasOwn(requests, name);

    return {
      initialize: async (request) => {
        capabilities ??= request.clientCapabilities ?? {};
        if (archiveOptIn) {
          pairing ??= get(process.cwd()).then((owner) => archive ? owner.pairArchive(archive, process.cwd()) : false);
          await pairing;
        }
        return {
          protocolVersion: 1,
          agentInfo: { name: "omp-rpc", version: packageJson.version },
          agentCapabilities: {
            ...(supportsApps(capabilities) ? { mcpCapabilities: { acp: true } } : {}),
            promptCapabilities: { image: true, embeddedContext: false },
            // loadSession stays unadvertised: session/load must replay history and this adapter only switches files.
            sessionCapabilities: { resume: {}, fork: {} },
            _meta: { lody: {
              ...(supportsApps(capabilities) ? { mcpApps: { version: 1 } } : {}),
              ...(archive?.identity ? { sessionArchive: { version: 1, mode: "title-marker" } } : {}),
              ...(projectSupported ? { worktreeProject: { version: 1 } } : {}),
              usage: { version: 1 }, compaction: { version: 1 }, goal: goalCapability,
              sessionTitle: { version: 1 }, promptSuggestions: { version: 1 }, rateLimits: { version: 1, query: true },
              steering: steeringCapability,
              sessionActivity: { version: 1 }, tasks: { version: 1, background: true, scheduled: true },
              subagents: { version: 1, lifecycle: true, list: true, cancel: true, output: true },
              subagentEvents: { version: 1 }, sessionHistory: { version: 1 }, forkAtTurn: { version: 1 },
            } satisfies LodyExtensionCapabilities },
          },
          authMethods: [],
        };
      },
      extMethod: async (method, params) => {
        if (!accepts(method)) throw RequestError.methodNotFound(method);
        if (handingOff || closing || parentFailed || closeRequested) throw RequestError.invalidRequest();
        return requests[method](params);
      },
      authenticate: async () => {
        throw RequestError.invalidRequest(undefined, "Authenticate through OMP on the execution machine");
      },
      newSession: async (request) => {
        return (await get(request.cwd)).newSession(request);
      },
      resumeSession: async (request) => {
        return (await get(request.cwd, request.sessionId)).resumeSession(request);
      },
      loadSession: async (request) => {
        return (await get(request.cwd, request.sessionId)).loadSession(request);
      },
      unstable_forkSession: async (request) => {
        const owner = await get(request.cwd, request.sessionId);
        return owner.forkSession(request, projectSupported && !archiveOptIn ? (plan) => launch(owner, plan) : undefined);
      },
      setSessionConfigOption: async (request) => (await get()).setSessionConfigOption(request),
      prompt: async (request) => (await get()).prompt(request),
      cancel: async (request) => (await get()).cancel(request),
    };
  }, { readable: parentInput.readable, writable: stream.writable });
  connection.signal.addEventListener("abort", () => {
    if (closeRequested) void close().catch(() => undefined);
    else {
      const reason: unknown = connection.signal.reason;
      abortParent(reason instanceof Error ? reason : new Error("ACP connection closed unexpectedly"));
    }
  }, { once: true });
  // Second shutdown signal: Node's default exit wins before the grace timer can SIGKILL.
  const forceKill = (): void => {
    const owned = child;
    const pid = owned?.pid;
    if (!pid) return;
    try {
      if (process.platform === "win32") owned.kill("SIGKILL");
      else process.kill(-pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  };
  return { connection, close, forceKill };
}
