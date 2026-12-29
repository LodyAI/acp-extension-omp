import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type Frame } from "./frames.js";
import { ProbeRpc } from "./rpc.js";
import { Readable, Writable } from "node:stream";
import * as acp from "acp-sdk-preview/experimental/v2";

export async function bounded<T>(label: string, task: Promise<T>, ms = 30_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
  });
  try {
    return await Promise.race([task, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// POSIX only. Test sessions own a detached group, including OMP's helper processes.
async function shutdown(child: ChildProcess, closed: Promise<void>) {
  child.stdin?.end();
  const pid = child.pid;
  if (!pid) return;
  const signal = (sig: NodeJS.Signals | 0) => {
    try {
      return process.kill(-pid, sig);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return false;
      // A disappearing group can transiently return EPERM on macOS. Treat it
      // as live until ESRCH, including at the final hard deadline.
      if (code === "EPERM") return true;
      throw error;
    }
  };
  for (const sig of [0, "SIGTERM", "SIGKILL"] as const) {
    if (!signal(sig)) break;
    const deadline = performance.now() + (sig === 0 ? 3000 : 1500);
    while (signal(0) && performance.now() < deadline) await delay(25);
  }
  try {
    if (signal(0)) throw new Error("OMP process group survived");
    await bounded("stdio", closed, 1500);
  } finally {
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.unref();
  }
}

const commands = {
  inspect: { name: "read", args: { path: "probe.txt" } },
  edit: { name: "edit", args: { path: "probe.txt", edits: [{ op: "update", diff: "@@\n-before\n+after\n" }] } },
  child: {
    name: "task",
    args: {
      agent: "task",
      name: "probe",
      task: "Reply with one word",
      solutionSpace: "No tools. No changes.",
      tools: [],
    },
  },
  blocking: {
    name: "task",
    args: {
      agent: "fixture-blocking",
      name: "probe",
      task: "Reply with one word",
      solutionSpace: "No tools. No changes.",
      tools: [],
    },
  },
  approval: { name: "bash", args: { command: "echo synthetic-approval-probe" } },
  background: { name: "bash", args: { command: "sleep 0.6", timeout: 1 } },
  question: {
    name: "ask",
    args: {
      html: '<form><label>Color?<select name="color"><option value="r">Red</option><option value="g">Green</option></select></label></form>',
    },
  },
  plan: { name: "todo", args: { op: "init", list: [{ phase: "Probe", items: ["step one", "step two"] }] } },
  advance: { name: "todo", args: { op: "done", task: "step one" } },
  remove: { name: "todo", args: { op: "rm", phase: "Probe" } },
} as const;
type Trial = keyof typeof commands | "error";
export class Model {
  requests = 0;
  readonly received: { model: string; images: number; visibleLink: boolean; label: boolean }[] = [];
  private next?: Trial;
  answerObserved = false;
  readonly askTools: boolean[] = [];
  readonly route = "/" + randomUUID() + "/v1";
  private pause?: { started: () => void; aborted: () => void; release: Promise<void>; child: boolean };
  readonly server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== this.route + "/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    let delegated = false;
    try {
      const chunks: Buffer[] = [];
      for await (const data of request) chunks.push(Buffer.from(data));
      const { model, messages, tools } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      this.askTools.push(Array.isArray(tools) && tools.some((tool) => tool.function?.name === "ask"));
      if (messages.at(-1)?.role === "tool" && /Green|\bg\b/.test(JSON.stringify(messages.at(-1)?.content)))
        this.answerObserved = true;
      const content = messages.findLast((item: { role: string }) => item.role === "user")?.content;
      const parts = Array.isArray(content) ? content : [];
      const text = typeof content === "string" ? content : parts.map((chunk) => chunk.text).join("");
      delegated = Array.isArray(tools) && text.includes("Reply with one word");
      if (!["probe-model", "probe-vision"].includes(model)) throw new Error("Unexpected synthetic model");
      this.received.push({
        model,
        images: parts.filter(
          (chunk) => chunk.type === "image_url" && /^data:image\/(webp|png);base64,/.test(chunk.image_url?.url),
        ).length,
        visibleLink: text.includes("file:///never-dereference") && text.includes("fixture-link"),
        label: text.includes("fixture-caption"),
      });
    } catch {
      response.writeHead(400).end();
      return;
    }
    const id = "probe-" + ++this.requests;
    const next = this.next;
    this.next = undefined;
    if (next === "error") {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Synthetic rejection", type: "invalid_request_error" } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const send = (chunk: object) =>
      response.write(
        "data: " +
          JSON.stringify({
            id,
            object: "chat.completion.chunk",
            created: 1,
            model: this.received[Number(id.slice("probe-".length)) - 1].model,
            ...chunk,
          }) +
          "\n\n",
      );
    if (next) {
      const { name, args } = commands[next];
      send({
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: name + "-" + id,
                  type: "function",
                  function: { name, arguments: JSON.stringify(args) },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      });
      send({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
      send({
        choices: [],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 5,
          total_tokens: 15,
          completion_tokens_details: { reasoning_tokens: 2 },
        },
      });
      response.end("data: [DONE]\n\n");
      return;
    }
    send({
      choices: [{ index: 0, delta: { role: "assistant", content: "synthetic answer" }, finish_reason: null }],
    });
    if (this.pause && (!this.pause.child || delegated)) {
      const hold = this.pause;
      response.on("close", hold.aborted);
      hold.started();
      this.pause = undefined;
      await Promise.race([hold.release, once(response, "close")]);
      if (response.destroyed) return;
    }
    send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    send({
      choices: [],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
        completion_tokens_details: { reasoning_tokens: 2 },
      },
    });
    response.end("data: [DONE]\n\n");
  });

  respondWith(next: Trial) {
    this.next = next;
  }

  hold(child = false) {
    const started = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    this.pause = { started: started.resolve, aborted: aborted.resolve, release: release.promise, child };
    return { started: started.promise, aborted: aborted.promise, release: release.resolve };
  }
}

export type Fixture = {
  version: string;
  sha256: string;
  home: string;
  cwd: string;
  model: Model;
  cli<T>(entry: string, app: acp.ClientApp, scenario: (agent: acp.ClientContext) => Promise<T>): Promise<T>;
  run<T>(events: (frame: Frame) => void, scenario: (rpc: ProbeRpc) => Promise<T>): Promise<T>;
};

/** Real user-provided binary only. No inherited profile, environment, keychain or request log. */
export async function isolated<T>(binary: string, check: (fixture: Fixture) => Promise<T>): Promise<T> {
  if (process.platform === "win32") throw new Error("Probe requires POSIX process groups");
  const executable = await realpath(binary);
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(executable)) digest.update(chunk);
  const base = await mkdtemp(join(await realpath(tmpdir()), "omp-v2-"));
  const home = join(base, "home");
  const cwd = join(base, "workspace");
  const config = join(home, ".omp", "profiles", "probe", "agent");
  const model = new Model();
  const bin = join(base, "bin");
  const env = {
    PATH: bin + ":/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: home,
    USERPROFILE: home,
    OMP_PROFILE: "probe",
    OMP_RPC_BOUND_ASK: "1",
    TMPDIR: base,
    TMP: base,
    TEMP: base,
    OMP_SKIP_SETUP: "1",
    PI_TEST_RUNTIME: "1",
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    PI_PROXY: "http://127.0.0.1:1",
    NO_PROXY: "127.0.0.1,localhost",
  };
  try {
    await mkdir(cwd);
    await mkdir(bin);
    await symlink(executable, join(bin, "omp"));
    await mkdir(config, { recursive: true });
    await mkdir(join(config, "agents"));
    await writeFile(
      join(config, "agents", "fixture-blocking.md"),
      "---\nname: fixture-blocking\ndescription: local test helper\nblocking: true\n---\nRespond in a single word. No tools.\n",
    );
    const version = spawnSync(executable, ["--version"], { cwd, env, encoding: "utf8", timeout: 15_000 });
    if (version.status !== 0 || !/^omp\/\d+\.\d+\.\d+$/.test(version.stdout.trim()))
      throw new Error("Invalid OMP version");
    model.server.listen(0, "127.0.0.1");
    await once(model.server, "listening");
    const address = model.server.address();
    if (!address || typeof address === "string") throw new Error("No loopback listener");
    await writeFile(
      join(config, "models.yml"),
      JSON.stringify({
        providers: {
          probe: {
            baseUrl: "http://127.0.0.1:" + address.port + model.route,
            api: "openai-completions",
            auth: "none",
            models: [
              {
                id: "probe-model",
                name: "Probe",
                input: ["text"],
                reasoning: false,
                contextWindow: 262144,
                maxTokens: 256,
              },
              {
                id: "probe-vision",
                name: "Vision",
                input: ["text", "image"],
                reasoning: false,
                contextWindow: 262144,
                maxTokens: 256,
              },
            ],
          },
        },
      }),
    );
    await writeFile(
      join(config, "config.yml"),
      JSON.stringify({
        modelRoles: { default: "probe/probe-model", smol: "probe/probe-model", slow: "probe/probe-model" },
        tools: { approvalMode: "always-ask" },
        edit: { mode: "patch" },
      }),
    );
    let running = false;
    return await check({
      version: version.stdout.trim(),
      sha256: digest.digest("hex"),
      home,
      cwd,
      model,
      async cli(entry, app, scenario) {
        if (running) throw new Error("Concurrent CLI test");
        const executable = await realpath(entry);
        running = true;
        const child = spawn(process.execPath, [executable], { cwd, env, stdio: "pipe", detached: true });
        child.stderr.resume();
        const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
        const peer = app.connect(
          acp.ndJsonStream(
            Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
            Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
          ),
        );
        try {
          const result = await bounded(
            "CLI scenario",
            Promise.race([
              scenario(peer.agent),
              closed.then(() => {
                throw new Error("Unexpected CLI exit");
              }),
            ]),
            100_000,
          );
          child.stdin.end();
          await bounded("CLI shutdown", closed, 12_000);
          if (child.exitCode !== 0) throw new Error("Unclean exit");
          return result;
        } finally {
          peer.close();
          try {
            await shutdown(child, closed);
          } finally {
            running = false;
          }
        }
      },
      async run(events, scenario) {
        if (running) throw new Error("Concurrent OMP probe");
        running = true;
        const child = spawn(executable, ["--mode", "rpc"], { env, cwd, detached: true, stdio: "pipe" });
        const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
        child.stderr.resume();
        const rpc = new ProbeRpc(child.stdout, child.stdin, events);
        child.on("error", () => child.stdout.destroy());
        const interrupted = Promise.withResolvers<never>();
        const cancel = () => interrupted.reject(new Error("Probe interrupted"));
        process.once("SIGTERM", cancel);
        process.once("SIGINT", cancel);
        try {
          await bounded("RPC negotiation", Promise.race([rpc.ready, interrupted.promise]));
          return await bounded(
            "RPC scenario",
            Promise.race([rpc.untilClosed(scenario(rpc)), interrupted.promise]),
            60_000,
          );
        } finally {
          try {
            await shutdown(child, closed);
          } finally {
            process.off("SIGTERM", cancel);
            process.off("SIGINT", cancel);
            running = false;
          }
        }
      },
    });
  } finally {
    model.server.closeAllConnections();
    if (model.server.listening) await new Promise<void>((resolve) => model.server.close(() => resolve()));
    await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
