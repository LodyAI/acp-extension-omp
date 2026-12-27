import type { ChildProcess } from "node:child_process";
import { writeSync } from "node:fs";
import { constants } from "node:os";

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
export async function reap(owned?: ChildProcess): Promise<void> {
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
}
