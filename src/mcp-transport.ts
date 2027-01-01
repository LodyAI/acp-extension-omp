import { randomUUID } from "node:crypto";
import type { ClientCapabilities, McpServer } from "@agentclientprotocol/sdk";
import type {
  LodyClientExtensionCapabilities, LodyMcpAppResourceReadResponse, LodyMcpAppToolCallMeta, LodyMcpCallToolResult,
} from "acp-extension-core";
import { z } from "zod";
import packageJson from "../package.json" with { type: "json" };

type Json = Record<string, unknown>;
type Scope = { sessionId: string; toolCallId?: string };
type Message = {
  serverId: string;
  requestId: string;
  method: "tools/list" | "tools/call" | "resources/read";
  params: Json;
} & Partial<Scope>;

export type McpRequest = (message: Message, signal: AbortSignal) => Promise<unknown>;
const extension = z.object({ mcpApps: z.object({ version: z.literal(1) }) });
export function supportsApps(client?: ClientCapabilities): boolean {
  const parsed: LodyClientExtensionCapabilities | undefined = extension.safeParse(client?._meta?.lody).data;
  return parsed?.mcpApps?.version === 1;
}

const id = z.string().min(1).max(512).refine((s) => s.trim() === s && !/[\x00-\x1f\x7f]/.test(s));
const server = z.object({ name: id, serverId: id });
export type Server = z.infer<typeof server>;
const toolName = z.string().regex(/^[a-zA-Z0-9._-]{1,128}$/);
const object = z.record(z.string(), z.unknown());
const uiUri = z.string().max(4096).regex(/^ui:\/\/[^\s/?#]+[^\s]*$/u);
const ui = z.object({
  resourceUri: uiUri.optional(),
  visibility: z.array(z.enum(["model", "app"])).optional(),
});
const tool = z.object({
  name: toolName, title: z.string().max(512).optional(), description: z.string().max(16_384).optional(),
  inputSchema: z.looseObject({ type: z.literal("object") }),
  _meta: z.object({ ui: ui.optional() }).optional(),
});
export type Tool = z.infer<typeof tool>;
const page = z.object({ tools: z.array(tool).max(512), nextCursor: z.string().min(1).max(8192).optional() });
const reply = z.looseObject({
  content: z.array(z.unknown()), structuredContent: object.optional(), isError: z.boolean().optional(), _meta: object.optional(),
});
const resource = z.looseObject({ contents: z.array(z.looseObject({
  uri: z.string().min(1), mimeType: z.string().optional(), text: z.string().optional(),
  blob: z.string().optional(), _meta: object.optional(),
}).refine((value) => (value.text === undefined) !== (value.blob === undefined))) });
const call = z.strictObject({ sessionId: z.string().min(1), toolCallId: id });
export const loadApp = call;
export const readApp = call.extend({ uri: z.string().min(1).max(4096) });
export const callApp = call.extend({ name: toolName, arguments: object.optional() });

export function unavailable(): never {
  throw new Error("MCP app is unavailable");
}

export function wireSize(value: unknown): number {
  const json = JSON.stringify(value);
  return json === undefined ? Infinity : Buffer.byteLength(json);
}

export function servers(values?: McpServer[] | null): Server[] {
  const result: Server[] = [];
  for (const value of values ?? []) {
    if (!("type" in value) || value.type !== "acp") continue;
    const item = server.safeParse(value).data;
    if (!item || result.length >= 8 || result.some((s) => s.serverId === item.serverId || s.name === item.name)) unavailable();
    result.push(item);
  }
  return result;
}

export function descriptor(server: Server, tool: Tool): LodyMcpAppToolCallMeta | undefined {
  const ui = tool._meta?.ui;
  if (!ui?.resourceUri || (ui.visibility && !ui.visibility.includes("model"))) return;
  return { version: 1, server: server.name, tool: tool.name, resourceUri: ui.resourceUri,
    ...(tool.title?.trim() ? { appName: tool.title } : {}) };
}

// The SDK sends $/cancel_request, but can still wait indefinitely for an uncooperative peer.
// Release our waiter on abort, and keep counting outstanding SDK promises until their response.
export class McpTransport {
  private pending = 0;

  constructor(private readonly request: McpRequest) {}

  async bounded<T>(owner: AbortSignal, timeout: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (owner.aborted || this.pending >= 16) unavailable();
    const controller = new AbortController();
    const signal = AbortSignal.any([owner, controller.signal]);
    const timer = setTimeout(() => controller.abort(), timeout);
    let stopped!: () => void;
    try {
      return await new Promise<T>((resolve, reject) => {
        stopped = () => reject(new Error("MCP operation cancelled"));
        signal.addEventListener("abort", stopped, { once: true });
        if (signal.aborted) return stopped();
        this.pending++;
        const release = () => { this.pending--; };
        try {
          run(signal).then((value) => { release(); resolve(value); }, (error) => { release(); reject(error); });
        } catch (error) {
          release();
          reject(error);
        }
      });
    } catch {
      return unavailable();
    } finally {
      signal.removeEventListener("abort", stopped);
      clearTimeout(timer);
    }
  }

  // ACP's stateless MCP draft uses serverId/requestId. SDK 1.3's older connectionId DTO is incompatible.
  private async send(server: Server, scope: Scope | undefined, method: Message["method"], params: Json,
    signal: AbortSignal): Promise<Json> {
    const message: Message = {
      serverId: server.serverId, requestId: randomUUID(), method, ...scope,
      params: { ...params, _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: packageJson.name, version: packageJson.version },
        "io.modelcontextprotocol/clientCapabilities": {
          extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },
        },
      } },
    };
    const value = await this.bounded(signal, method === "tools/list" ? 10_000 : 60_000,
      (cancel) => this.request(message, cancel));
    if (signal.aborted || wireSize(value) > 4 * 1024 * 1024 || !value || typeof value !== "object" ||
      !("result" in value) || !value.result || typeof value.result !== "object" ||
      !("resultType" in value.result) || value.result.resultType !== "complete") unavailable();
    return value.result as Json;
  }

  async catalog(server: Server, scope: Scope | undefined, signal: AbortSignal): Promise<Map<string, Tool>> {
    const tools = new Map<string, Tool>();
    const cursors = new Set<string>();
    let size = 0;
    let cursor: string | undefined;
    do {
      const data = await this.send(server, scope, "tools/list", cursor ? { cursor } : {}, signal);
      size += wireSize(data);
      if (size > 1024 * 1024) unavailable();
      const parsed = page.safeParse(data).data;
      if (!parsed) unavailable();
      for (const item of parsed.tools) {
        if (tools.size >= 512 || tools.has(item.name)) unavailable();
        tools.set(item.name, item);
      }
      cursor = parsed.nextCursor;
      if (cursor) {
        if (cursors.size >= 7 || cursors.has(cursor)) unavailable();
        cursors.add(cursor);
      }
    } while (cursor);
    return tools;
  }

  async invoke(server: Server, scope: Scope, name: string, args: Json, signal: AbortSignal): Promise<LodyMcpCallToolResult> {
    if (wireSize(args) > 256 * 1024) unavailable();
    const data = await this.send(server, scope, "tools/call", { name, arguments: args }, signal);
    if (!reply.safeParse(data).success) unavailable();
    return data as LodyMcpCallToolResult;
  }

  async read(server: Server, scope: Scope, uri: string, signal: AbortSignal): Promise<LodyMcpAppResourceReadResponse> {
    const data = await this.send(server, scope, "resources/read", { uri }, signal);
    if (!resource.safeParse(data).success) unavailable();
    return data as LodyMcpAppResourceReadResponse;
  }
}
