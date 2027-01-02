// 手动验收可选归档。仅在本次创建的临时 profile 放置参考扩展。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { Readable, Writable } from "node:stream";
import { ClientSideConnection, ndJsonStream } from "@agentclientprotocol/sdk";
import { LODY_EXTENSION_METHODS as methods } from "acp-extension-core";
import { createCompletionServer } from "./loopback-model.mjs";
import commonLody from "./expected-lody-capabilities.json" with { type: "json" };

const [, , entry, executable] = process.argv;
if (process.platform === "win32" || !entry || !executable || !isAbsolute(entry) || !isAbsolute(executable)) {
  throw new Error("POSIX: node scripts/archive-probe.mjs /absolute/dist/index.js /absolute/omp");
}

const root = await mkdtemp(join(await realpath(tmpdir()), "omp-archive-probe-"));
const home = join(root, "home");
const agent = join(home, ".omp", "profiles", "probe", "agent");
const cwd = join(root, "workspace");
const bin = join(root, "bin");
const env = {
  HOME: home, USERPROFILE: home, OMP_PROFILE: "probe", PI_NO_TITLE: "1",
  PATH: bin + ":/usr/bin:/bin", TMPDIR: root, TMP: root, TEMP: root,
  XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"),
  XDG_CACHE_HOME: join(home, ".cache"),
};
let calls = 0;
const endpoint = createCompletionServer((_, response) => {
  calls++;
  response.writeHead(200, { "content-type": "text/event-stream" });
  const chunk = (data) => response.write("data: " + JSON.stringify({
    id: "probe-" + calls, model: "fixture", object: "chat.completion.chunk", created: 1, ...data,
  }) + "\n\n");
  chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "fixture answer" }, finish_reason: null }] });
  chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
  chunk({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
  response.end("data: [DONE]\n\n");
});

const stop = new AbortController();
for (const name of ["SIGINT", "SIGTERM"]) process.on(name, () => stop.abort());
function bounded(promise, ms, signal) {
  let timer;
  let cancel;
  const expired = new Promise((_, reject) => {
    cancel = () => reject(new Error("Probe stopped"));
    timer = setTimeout(cancel, ms);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
  });
  return Promise.race([promise, expired]).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  });
}

let phase = "setup";
async function run(optIn, paired, check) {
  stop.signal.throwIfAborted();
  const child = spawn(process.execPath, [entry], {
    cwd, env: optIn ? { ...env, ACP_OMP_ARCHIVE: "1" } : env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  child.on("error", () => stop.abort());
  child.stdin.on("error", () => {});
  try {
    const connection = new ClientSideConnection(() => ({
      sessionUpdate() {}, extNotification() {},
      requestPermission: () => ({ outcome: { outcome: "cancelled" } }),
    }), ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
    const request = (method, params) => bounded(connection.request(method, params), 30_000, stop.signal);
    const clientCapabilities = paired ? { _meta: { lody: {
      mcpApps: { version: 1 }, promptSuggestions: { version: 1 }, subagentEvents: { version: 1 },
      elicitation: { version: 1, answerNotes: true },
    } } } : {};
    const { agentCapabilities } = await request("initialize", { protocolVersion: 1, clientCapabilities });
    assert.deepEqual(agentCapabilities._meta?.lody, {
      ...commonLody, worktreeProject: { version: 1 },
      ...(paired ? { sessionArchive: { version: 1, mode: "title-marker" }, mcpApps: { version: 1 } } : {}),
    });
    assert.deepEqual(agentCapabilities.mcpCapabilities, paired ? { acp: true } : undefined);
    if (!paired) await assert.rejects(request(methods.sessionArchive, { sessionId: join(cwd, "unused") }), { code: -32600 });
    return await check(request);
  } finally {
    // 先交给适配器按 EOF 回收自己拥有的进程组。需要强制关闭时本次验收失败。
    child.stdin.end();
    try { assert.equal(await bounded(closed, 10_000), 0); }
    catch (error) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        try { await bounded(closed, 10_000); }
        catch { child.kill("SIGKILL"); await bounded(closed, 5_000); }
      }
      throw error;
    }
  }
}

const slot = (bytes) => {
  assert.equal(bytes.indexOf(10), 255);
  return JSON.parse(bytes.subarray(0, 256).toString("utf8"));
};
async function checkTitle(title, overflow = false) {
  phase = "extension only and source creation";
  const before = calls;
  const sessionId = await run(false, false, async (request) => {
    const { sessionId } = await request("session/new", { cwd, mcpServers: [] });
    assert.ok(sessionId.startsWith(join(agent, "sessions") + sep) && await realpath(sessionId) === sessionId);
    for (const text of ["archive fixture", ...(title ? ["/rename " + title] : [])]) {
      const result = await request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
      assert.equal(result.stopReason, "end_turn");
    }
    assert.equal(calls, before + 1);
    const original = await readFile(sessionId);
    assert.equal(slot(original).title, title);
    phase = "active writer exclusion";
    await run(true, true, async (archive) => {
      await assert.rejects(archive(methods.sessionArchive, { sessionId }), { code: -32600 });
      assert.deepEqual(await readFile(sessionId), original);
    });
    return sessionId;
  });

  const original = await readFile(sessionId);
  if (overflow) {
    phase = "marker capacity";
    assert.ok(slot(original).pad.length < 33);
    await run(true, true, async (request) => {
      await assert.rejects(request(methods.sessionArchive, { sessionId }), { code: -32600 });
    });
    assert.deepEqual(await readFile(sessionId), original);
    assert.equal(calls, before + 1);
    return;
  }
  const mutate = async (request, method) => {
    assert.deepEqual(await request(method, { sessionId }), {});
    return readFile(sessionId);
  };
  phase = "archive";
  const marked = await run(true, true, async (request) => {
    const changed = await mutate(request, methods.sessionArchive);
    const next = slot(changed);
    assert.match(next.title, /^\[Lody archived [0-9a-f]{16}\]/u);
    assert.equal(next.title.replace(/^\[Lody archived [0-9a-f]{16}\] ?/u, ""), title);
    assert.deepEqual(next, { ...slot(original), title: next.title, pad: next.pad });
    assert.deepEqual(changed.subarray(256), original.subarray(256));
    return changed;
  });
  phase = "repeated archive and exact restore";
  await run(true, true, async (request) => {
    const stamp = async () => (await stat(sessionId, { bigint: true })).mtimeNs;
    const markedAt = await stamp();
    assert.deepEqual(await mutate(request, methods.sessionArchive), marked);
    assert.equal(await stamp(), markedAt);
    assert.deepEqual(await mutate(request, methods.sessionUnarchive), original);
    const restoredAt = await stamp();
    assert.deepEqual(await mutate(request, methods.sessionUnarchive), original);
    assert.equal(await stamp(), restoredAt);
  });
  assert.deepEqual(await readFile(sessionId), original);
  assert.equal(calls, before + 1);
}

try {
  await Promise.all([mkdir(agent, { recursive: true }), mkdir(cwd), mkdir(bin)]);
  await symlink(await realpath(executable), join(bin, "omp"));
  const version = spawnSync("omp", ["--version"], { cwd, env, encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL" });
  assert.equal(version.status, 0);
  assert.match(version.stdout.trim(), /^omp\/\d+\.\d+\.\d+$/u);
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  await writeFile(join(agent, "models.yml"), `providers:
  probe:
    baseUrl: http://127.0.0.1:${endpoint.address().port}/v1
    api: openai-completions
    auth: none
    models:
      - id: fixture
        name: Probe
        reasoning: false
        input: [text]
        contextWindow: 262144
        maxTokens: 256
`);
  await writeFile(join(agent, "config.yml"),
    "modelRoles:\n  default: probe/fixture\n  smol: probe/fixture\n  slow: probe/fixture\n");
  phase = "switch only";
  await run(true, false, async () => {});
  assert.equal(calls, 0);
  await mkdir(join(agent, "extensions"));
  await copyFile(new URL("../examples/omp-title-marker.js", import.meta.url), join(agent, "extensions", "omp-title-marker.js"));
  await checkTitle("");
  await checkTitle("保留原名 · fixture");
  await checkTitle("长".repeat(46), true);
  stop.signal.throwIfAborted();
  console.log(`${version.stdout.trim()} 归档配对、写租约、标题容量与字节还原通过，模型请求仅用于 ${calls} 个测试会话。`);
} catch {
  console.error("归档探针未通过，失败阶段为 " + phase);
  process.exitCode = 1;
} finally {
  endpoint.closeAllConnections();
  endpoint.close();
  await rm(root, { recursive: true, force: true });
}
