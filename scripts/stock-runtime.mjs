import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { OmpRpcTransport } from "../dist/rpc-transport.js";
import { createCompletionServer } from "./loopback-model.mjs";

// One-shot instructions for a synthetic model. Only counts escape the fixture.
function localModel() {
  let requests = 0;
  let omissions = 0;
  let next;
  const server = createCompletionServer((_, response) => {
    const id = "stock-" + ++requests;
    const instruction = next;
    next = undefined;
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const emit = (data) => response.write("data: " + JSON.stringify({
      id, object: "chat.completion.chunk", created: 1, model: "fixture", ...data,
    }) + "\n\n");
    const tool = instruction?.tool;
    const delta = tool ? {
      tool_calls: [{ index: 0, type: "function", id: "bash-" + id, function: {
        name: "bash", arguments: JSON.stringify(tool),
      } }],
    } : { content: "fixture answer" };
    emit({ choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] });
    if (instruction?.started) {
      response.once("close", instruction.closed.resolve);
      instruction.started.resolve();
      return;
    }
    emit({ choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] });
    if (instruction?.omitUsage) omissions++;
    else {
      emit({ choices: [], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } });
    }
    response.end("data: [DONE]\n\n");
  });
  return {
    server,
    get count() { return requests; },
    get omissions() { return omissions; },
    hold() {
      next = { started: Promise.withResolvers(), closed: Promise.withResolvers() };
      return { started: next.started.promise, closed: next.closed.promise };
    },
    omitUsage() { next = { omitUsage: true }; },
    requestApproval() { next = { tool: { command: "echo fixture" } }; },
    requestBackground() { next = { tool: { command: "sleep 0.6", timeout: 1 } }; },
  };
}

function signal(child, name) {
  if (!child.pid) return false;
  try { return process.kill(-child.pid, name); }
  catch (error) {
    if (error.code === "ESRCH") return false;
    // A disappearing process group can briefly give EPERM on macOS. Keep
    // polling, but do not count a failed signal as a successful interruption.
    if (error.code === "EPERM") return name === 0;
    throw error;
  }
}

async function reap(child, closed, crash) {
  let timeout;
  try {
    const killed = crash && child.exitCode === null && signal(child, "SIGKILL");
    if (!killed) child.stdin.end();
    let forced = false;
    for (const name of [0, "SIGTERM", "SIGKILL"]) {
      if (!signal(child, 0)) break;
      if (name && signal(child, name)) forced = true;
      const end = performance.now() + 2000;
      while (signal(child, 0) && performance.now() < end) await delay(25);
    }
    if (signal(child, 0)) throw new Error("Native process group survived");
    const [code, exitSignal] = await Promise.race([closed, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error("Native streams did not close")), 2000);
    })]);
    if (crash ? !killed || exitSignal !== "SIGKILL" : forced || code !== 0 || exitSignal !== null) {
      throw new Error("Unexpected native exit");
    }
  } finally {
    clearTimeout(timeout);
    child.stdin.destroy();
    child.stdout.destroy();
    child.unref();
  }
}

// Register observations before sending. Never infer an identity from the text
// or from the frame's position in the stream.
const sessions = new WeakMap();
async function run(binary, cwd, env, action, crash) {
  const child = spawn(binary, ["--mode", "rpc"], { cwd, env, detached: true, stdio: ["pipe", "pipe", "ignore"] });
  const closed = once(child, "close");
  const failed = Promise.withResolvers();
  const waiting = new Set();
  let stopped = false;
  function stop(error) {
    if (stopped) return;
    stopped = true;
    failed.reject(error);
    for (const item of waiting) item.reject(error);
    waiting.clear();
  }
  void closed.catch(stop);
  function event(type, id, matches = () => true) {
    if (stopped) throw new Error("Probe stopped");
    const result = Promise.withResolvers();
    // A disconnect can precede the ACK and the consumer awaiting this frame.
    void result.promise.catch(() => {});
    waiting.add({ type, id, matches, ...result });
    return result.promise;
  }
  const ready = event("ready");
  const rpc = new OmpRpcTransport({
    writable: Writable.toWeb(child.stdin), readable: Readable.toWeb(child.stdout),
  }, (frame) => {
    if (stopped) return;
    const session = sessions.get(rpc);
    if (session && ((frame.sessionId != null && frame.sessionId !== session.sessionId && frame.sessionId !== session.sessionFile)
      || (frame.sessionFile != null && frame.sessionFile !== session.sessionFile))) return;
    for (const item of waiting) {
      if (item.type === frame.type && (item.id === undefined || item.id === frame.id) && item.matches(frame)) {
        waiting.delete(item);
        item.resolve(frame);
      }
    }
  }, stop);
  let interrupted = false;
  const interrupt = () => {
    if (interrupted) signal(child, "SIGKILL");
    interrupted = true;
    stop(new Error("Interrupted"));
    rpc.close();
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  const timeout = setTimeout(interrupt, 30000);
  for (const name of signals) process.on(name, interrupt);
  try {
    const prompt = (id, message, fields = {}) => {
      const quiet = Promise.withResolvers();
      void quiet.promise.catch(() => {});
      const terminal = event("prompt_result", id, (frame) => {
        // Arm at the matching yield, inside the frame callback. An earlier
        // turn's settlement must not release us, even in the same read.
        if (frame.sessionSettled === false) void event("session_settled").then(quiet.resolve, quiet.reject);
        else quiet.resolve();
        return true;
      });
      return { terminal, quiet: quiet.promise, ack: rpc.requestWithId(id, "prompt", { message, ...fields }) };
    };
    return await Promise.race([failed.promise, ready.then(() => action({ rpc, event, prompt }))]);
  } finally {
    clearTimeout(timeout);
    try {
      await reap(child, closed, crash);
      if (interrupted) throw new Error("Interrupted during cleanup");
    } finally {
      for (const name of signals) process.off(name, interrupt);
    }
  }
}

export async function withStockRuntime(executable, test) {
  if (!executable || !isAbsolute(executable) || process.platform === "win32") {
    throw new Error("Expected an absolute POSIX path to the installed OMP");
  }
  const binary = await realpath(executable);
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(binary)) digest.update(chunk);
  const model = localModel();
  const root = await mkdtemp(join(await realpath(tmpdir()), "omp-stock-"));
  const home = join(root, "home");
  const cwd = join(root, "workspace");
  const profile = "stock-probe";
  const config = join(home, ".omp", "profiles", profile, "agent");
  const env = {
    HOME: home, USERPROFILE: home, OMP_PROFILE: profile, PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    TMPDIR: root, TMP: root, TEMP: root, XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"), XDG_DATA_HOME: join(home, ".local/share"),
    OMP_SKIP_SETUP: "1", OMP_SKIP_VERSION_CHECK: "1", PI_TEST_RUNTIME: "1",
    PI_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1,localhost",
  };
  try {
    await mkdir(cwd);
    await mkdir(config, { recursive: true });
    const probe = spawnSync(binary, ["--version"], { cwd, env, encoding: "utf8", timeout: 15000 });
    if (probe.status !== 0 || !/^omp\/\d+\.\d+\.\d+$/.test(probe.stdout.trim())) throw new Error("Version unavailable");
    model.server.listen(0, "127.0.0.1");
    await once(model.server, "listening");
    await writeFile(join(config, "models.yml"), JSON.stringify({ providers: {
      probe: { api: "openai-completions", auth: "none",
        baseUrl: "http://127.0.0.1:" + model.server.address().port + "/v1",
        models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"], contextWindow: 262144, maxTokens: 256 }] },
    } }));
    await writeFile(join(config, "config.yml"), JSON.stringify({
      modelRoles: { default: "probe/fixture", smol: "probe/fixture", slow: "probe/fixture" },
      tools: { approvalMode: "always-ask" },
    }));
    return await test({
      model, version: probe.stdout.trim(), sha256: digest.digest("hex"), profile,
      run: (action, { crash = false } = {}) => run(binary, cwd, env, action, crash),
      async open(rpc, previous) {
        const result = previous ? await rpc.request("switch_session", { sessionPath: previous.sessionFile })
          : await rpc.request("new_session");
        if (result?.cancelled) throw new Error("Session refused");
        const state = await rpc.request("get_state");
        const { sessionFile, sessionId } = state;
        if (typeof sessionId !== "string" || !sessionId || !isAbsolute(sessionFile) || !(await realpath(sessionFile)).startsWith(home + sep)
          || !(await stat(sessionFile)).size || state.model?.provider !== "probe" || state.model.id !== "fixture"
          || (previous && (sessionFile !== previous.sessionFile || sessionId !== previous.sessionId))) {
          throw new Error("Unverified fixture session");
        }
        const identity = { sessionFile, sessionId };
        sessions.set(rpc, identity);
        return identity;
      },
    });
  } finally {
    model.server.closeAllConnections();
    model.server.close();
    await rm(root, { force: true, recursive: true });
  }
}
