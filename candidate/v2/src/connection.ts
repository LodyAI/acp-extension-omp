import manifest from "../package.json" with { type: "json" };
import { isAbsolute } from "node:path";
import * as acp from "acp-sdk-preview/experimental/v2";
import { z } from "zod";
import type { NativeRpc } from "./rpc-transport.js";
import type { Frame } from "./frames.js";
import { NativeSession, root } from "./session.js";
import { Activation } from "./activation.js";
import { preview, resumeModel, startingModel, storeTitle, sameWorkspace } from "./configuration.js";
import { goalMeta, negotiatedGoals, statusAction } from "./goals.js";
import { LODY_EXTENSION_METHODS } from "acp-extension-core";

const catalog = z.object({ cwd: z.string(), sessions: z.array(root) });
const identity = root.pick({ sessionFile: true, sessionId: true });
const changed = z.object({ cancelled: z.literal(false) });
const timed = z.object({
  _meta: z.object({
    "ai.lody/usage": z.object({ version: z.literal(1), completionTime: z.literal(1) }),
  }),
});

function validateSetup(params: acp.NewSessionRequest | acp.ResumeSessionRequest) {
  acp.assertSupportedMcpServers(params.mcpServers, {});
  if (!isAbsolute(params.cwd) || params.additionalDirectories?.length || params.systemPrompt != null)
    throw acp.RequestError.invalidParams();
}

async function safe<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof acp.RequestError) throw error;
    throw acp.RequestError.internalError();
  }
}

/** One connection, one native worker and its immutable workspace. */
export function createConnection(rpc: NativeRpc, cwd: string) {
  if (!isAbsolute(cwd)) throw new Error("Invalid workspace");
  const activation = new Activation();
  let session: NativeSession | undefined;
  let transition = false;
  let usage = false;
  let forms = false;
  let goals = false;
  let failed = false;
  let connection: acp.AgentConnection | undefined;
  function fail() {
    if (failed) return;
    failed = true;
    session?.fail();
    activation.close();
    connection?.close(acp.RequestError.internalError());
  }
  rpc.signal.addEventListener("abort", fail, { once: true });

  async function list() {
    const data = catalog.parse(await rpc.request("list_sessions"));
    // On macOS the process may spell /private/var as /var. Verify the trusted workspace
    // directories only. A sessionFile is always compared byte for byte, never canonicalized.
    if (
      !(await sameWorkspace(data.cwd, cwd)) ||
      data.sessions.some((s) => s.cwd !== data.cwd || !isAbsolute(s.sessionFile)) ||
      new Set(data.sessions.map((s) => s.sessionFile)).size !== data.sessions.length
    )
      throw acp.RequestError.internalError();
    return data.sessions;
  }

  function active(id: string, requestId: string | number) {
    if (!activation.eligible(requestId, id) || !session?.active || session.id !== id)
      throw acp.RequestError.sessionNotFound(id);
    return session;
  }

  async function listed(sessionId: string) {
    const item = (await list()).find((item) => item.sessionFile === sessionId);
    if (!item) throw acp.RequestError.sessionNotFound(sessionId);
    if (session?.id === sessionId && session.identity.sessionId !== item.sessionId)
      throw acp.RequestError.internalError();
    return item;
  }

  function controls(method: string) {
    if (!rpc.supportsWorkspaceControls) throw acp.RequestError.methodNotFound(method);
  }

  async function exclusive<T>(action: () => Promise<T>) {
    if (transition || failed) throw acp.RequestError.invalidRequest();
    transition = true;
    try {
      return await safe(action);
    } finally {
      transition = false;
    }
  }

  const app = acp
    .agent()
    .onConnect((cx) => {
      connection = cx;
      if (rpc.signal.aborted || failed) {
        cx.close(acp.RequestError.internalError());
        return;
      }
      cx.signal.addEventListener("abort", fail, { once: true });
    })
    .onRequest("initialize", async ({ params }) => {
      const acceptsForms = params.capabilities?.elicitation?.form != null;
      await rpc.start?.();
      if (!rpc.supportsReceipts || !rpc.supportsCatalog || !rpc.supportsBinding)
        throw acp.RequestError.internalError();
      usage = timed.safeParse(params.capabilities).success;
      forms = acceptsForms && rpc.supportsBoundForms === true;
      goals = negotiatedGoals(rpc, params.capabilities);
      return {
        protocolVersion: 2,
        info: { name: manifest.name, version: manifest.version },
        capabilities: {
          session: {
            ...(rpc.supportsWorkspaceControls ? { options: {}, title: {} } : {}),
            ...(rpc.supportsPromptImages ? { prompt: { image: {} } } : {}),
          },
          ...(usage || goals
            ? {
                _meta: {
                  ...(usage ? { "ai.lody/usage": { version: 1, completionTime: 1 } } : {}),
                  ...(goals ? goalMeta : {}),
                },
              }
            : {}),
        },
      };
    })
    .onRequest("session/list", ({ params }) =>
      safe(async () => {
        if (params.cursor != null || (params.cwd != null && !isAbsolute(params.cwd)))
          throw acp.RequestError.invalidParams();
        if (params.cwd != null && !(await sameWorkspace(params.cwd, cwd))) return { sessions: [] };
        return {
          sessions: (await list()).map((item) => ({
            sessionId: item.sessionFile,
            cwd,
            ...(item.title ? { title: item.title } : {}),
          })),
        };
      }),
    )
    .onRequest("session/options", ({ params }) =>
      safe(async () => {
        controls("session/options");
        if (params.additionalDirectories?.length || !isAbsolute(params.cwd)) throw acp.RequestError.invalidParams();
        if (!(await sameWorkspace(params.cwd, cwd))) {
          if (params.sessionId != null) throw acp.RequestError.sessionNotFound(params.sessionId);
          throw acp.RequestError.invalidParams();
        }
        return preview(rpc, cwd, params.sessionId == null ? undefined : await listed(params.sessionId));
      }),
    )
    .onRequest("session/set_config_option", ({ params, requestId }) =>
      exclusive(async () => {
        controls("session/set_config_option");
        const target = active(params.sessionId, requestId);
        if (params.configId !== "model" || params.type !== "id" || typeof params.value !== "string")
          throw acp.RequestError.invalidParams();
        return target.setModel(params.value);
      }),
    )
    .onRequest("session/set_title", ({ params }) =>
      exclusive(async () => {
        controls("session/set_title");
        const item = await listed(params.sessionId);
        const title = await storeTitle(rpc, item, params.title);
        if ((await listed(params.sessionId)).title !== title) throw acp.RequestError.internalError();
        if (session?.active && session.id === params.sessionId) await session.titleChanged(title);
        return { title };
      }),
    )
    .onRequest("session/new", ({ params, client, requestId }) =>
      exclusive(async () => {
        validateSetup(params);
        if (!(await sameWorkspace(params.cwd, cwd))) throw acp.RequestError.invalidParams();
        const selection = startingModel(params.configOptions, !!rpc.supportsWorkspaceControls);
        if (session) throw acp.RequestError.invalidRequest();
        changed.parse(await rpc.request("new_session"));
        const state = identity.parse(await rpc.request("get_state"));
        const entry = (await list()).find(
          (s) => s.sessionFile === state.sessionFile && s.sessionId === state.sessionId,
        );
        if (!entry) throw acp.RequestError.internalError();
        session = new NativeSession(entry, rpc, client, usage, fail, forms, goals);
        await session.open(false, false, undefined, selection);
        activation.expose(requestId, session.id);
        return { sessionId: session.id, ...session.settings };
      }),
    )
    .onRequest("session/resume", ({ params, client, requestId }) =>
      exclusive(async () => {
        validateSetup(params);
        const { sessionId, replayFrom } = params;
        const selection = startingModel(params.configOptions, !!rpc.supportsWorkspaceControls);
        if (replayFrom != null && replayFrom.type !== "start") throw acp.RequestError.invalidParams();
        if (session) {
          const bound = session;
          if (bound.id !== sessionId) throw acp.RequestError.sessionNotFound(sessionId);
          // Reserve the replay before resolving a directory alias. Native
          // updates can arrive while either filesystem or catalog I/O waits.
          await bound.open(
            true,
            replayFrom != null,
            async () => {
              if (!(await sameWorkspace(params.cwd, cwd))) return false;
              const allowed = (await list()).some(
                (entry) => entry.sessionFile === sessionId && bound.identity.sessionId === entry.sessionId,
              );
              if (allowed && replayFrom) activation.onReply(requestId, bound.children.beginReplay());
              return allowed;
            },
            selection,
          );
          return bound.settings;
        }
        if (!(await sameWorkspace(params.cwd, cwd))) throw acp.RequestError.sessionNotFound(sessionId);
        const entry = (await list()).find((item) => item.sessionFile === sessionId);
        if (!entry) throw acp.RequestError.sessionNotFound(sessionId);
        const target = await resumeModel(rpc, entry, selection);
        changed.parse(
          await rpc.request("switch_session", {
            sessionPath: sessionId,
            workspaceSessionId: entry.sessionId,
            ...target,
          }),
        );
        session = new NativeSession(entry, rpc, client, usage, fail, forms, goals);
        if (replayFrom) activation.onReply(requestId, session.children.beginReplay());
        await session.open(true, replayFrom != null, undefined, target ? selection : undefined);
        activation.expose(requestId, sessionId);
        return session.settings;
      }),
    )
    .onRequest("session/close", ({ params, requestId }) => {
      if (session?.children.has(params.sessionId)) throw acp.RequestError.invalidParams();
      const current = active(params.sessionId, requestId);
      return exclusive(async () => {
        await current.close();
        activation.hide();
        session = undefined;
        return {};
      });
    })
    .onRequest(LODY_EXTENSION_METHODS.sessionGoal, z.unknown(), ({ params, requestId }) =>
      exclusive(async () => {
        if (!goals) throw acp.RequestError.methodNotFound(LODY_EXTENSION_METHODS.sessionGoal);
        const parsed = statusAction.safeParse(params);
        if (!parsed.success) throw acp.RequestError.invalidParams();
        return active(parsed.data.sessionId, requestId).goals.change(parsed.data.action);
      }),
    )
    .onRequest("session/prompt", ({ params, signal, requestId }) =>
      active(params.sessionId, requestId).submissions.submit(params, signal),
    )
    .onNotification("session/cancel", ({ params }) => {
      if (session?.active && session.id === params.sessionId) session.cancel();
    });

  function connect(stream: acp.Stream): acp.AgentConnection {
    if (connection) throw new Error("Already connected");
    return app.connect(activation.wrap(stream));
  }

  function connectClient(client: acp.ClientApp): acp.ClientConnection {
    const inbound = new TransformStream<acp.AnyMessage>();
    const outbound = new TransformStream<acp.AnyMessage>();
    const server = connect({ readable: inbound.readable, writable: outbound.writable });
    const peer = client.connect({ readable: outbound.readable, writable: inbound.writable });
    peer.signal.addEventListener("abort", () => server.close(), { once: true });
    server.signal.addEventListener("abort", () => peer.close(), { once: true });
    return peer;
  }

  return {
    connect,
    connectClient,
    event: (frame: Frame) => session?.event(frame),
    fail,
    get current() {
      return session;
    },
  };
}
