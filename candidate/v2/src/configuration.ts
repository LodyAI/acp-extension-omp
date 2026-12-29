import * as acp from "acp-sdk-preview/experimental/v2";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import type { NativeRpc } from "./rpc-transport.js";
import type { Root } from "./session.js";

// Only provider and id are public. Models can also carry API keys, custom headers,
// endpoints and other provider-specific data. Never spread the native object.
const id = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[^\x00-\x1f\x7f]+$/);
const model = z.object({ provider: id.refine((x) => !x.includes("/")), id });
const directory = z.object({
  cwd: z.string(),
  sessionFile: z.string().optional(),
  sessionId: z.string().optional(),
  current: model.optional(),
  models: z.array(model),
});
const option = z.discriminatedUnion("type", [
  z.object({ configId: z.string(), type: z.literal("id"), value: z.string() }),
  z.object({ configId: z.string(), type: z.literal("boolean"), value: z.boolean() }),
]);

export function startingModel(raw: unknown, supported: boolean) {
  if (raw === undefined) return;
  const entries = z.array(option).safeParse(raw);
  if (
    !entries.success ||
    (!supported && entries.data.length) ||
    new Set(entries.data.map((item) => item.configId)).size !== entries.data.length
  )
    throw acp.RequestError.invalidParams();
  const selection = entries.data.find((item) => item.configId === "model");
  return selection?.type === "id" ? selection.value : undefined;
}

const name = (item: z.infer<typeof model>) => item.provider + "/" + item.id;
// Resolve only workspace spellings (e.g. /tmp and /private/tmp). Never resolve a sessionFile.
export async function sameWorkspace(actual: string, expected: string) {
  if (!isAbsolute(actual) || !isAbsolute(expected)) return false;
  if (actual === expected) return true;
  try {
    const [requested, workspace] = await Promise.all([realpath(actual), realpath(expected)]);
    return requested === workspace;
  } catch {
    // A dangling or inaccessible alias cannot identify this workspace.
    return false;
  }
}
async function catalog(rpc: NativeRpc, root: Root | undefined, cwd: string) {
  const fields = root ? { sessionFile: root.sessionFile, sessionId: root.sessionId } : {};
  const snapshot = directory.parse(await rpc.request("workspace_options", fields));
  if (
    snapshot.sessionFile !== root?.sessionFile ||
    snapshot.sessionId !== root?.sessionId ||
    !(await sameWorkspace(snapshot.cwd, cwd)) ||
    (root && snapshot.cwd !== root.cwd)
  )
    throw acp.RequestError.internalError();
  const models = new Map(snapshot.models.map((item) => [name(item), item]));
  if (models.size !== snapshot.models.length) throw acp.RequestError.internalError();
  const current = snapshot.current && name(snapshot.current);
  const configOptions: acp.SessionConfigOption[] =
    current && models.has(current)
      ? [
          {
            type: "select",
            category: "model",
            configId: "model",
            name: "Model",
            currentValue: current,
            options: Array.from(models.keys(), (value) => ({ value, name: value })),
          },
        ]
      : [];
  return { models, current, configOptions };
}

export async function preview(rpc: NativeRpc, cwd: string, root?: Root): Promise<acp.SessionOptionsResponse> {
  const { configOptions } = await catalog(rpc, root, cwd);
  return { configOptions };
}

// A retired saved model can prevent OMP from opening the file at all.
// Send an explicitly selected, available replacement with the switch itself.
export async function resumeModel(rpc: NativeRpc, root: Root, selection?: string) {
  if (selection === undefined) return;
  const target = (await catalog(rpc, root, root.cwd)).models.get(selection);
  if (target) return { provider: target.provider, modelId: target.id };
}

export async function confirmModel(
  rpc: NativeRpc,
  root: Root,
  selection: string,
): Promise<acp.SessionConfigOption[]> {
  const actual = await catalog(rpc, root, root.cwd);
  if (actual.current !== selection || !actual.configOptions.length) throw acp.RequestError.internalError();
  return actual.configOptions;
}

export async function configure(
  rpc: NativeRpc,
  root: Root,
  selection?: string,
  strict = false,
): Promise<acp.SessionConfigOption[] | undefined> {
  if (!rpc.supportsWorkspaceControls) return;
  const before = await catalog(rpc, root, root.cwd);
  if (selection === undefined) return before.configOptions;
  const target = before.models.get(selection);
  if (!target || !before.configOptions.length) {
    if (strict) throw acp.RequestError.invalidParams();
    return before.configOptions;
  }
  if (before.current === selection) return before.configOptions;
  const applied = model.parse(await rpc.request("set_model", { provider: target.provider, modelId: target.id }));
  if (name(applied) !== selection) throw acp.RequestError.internalError();
  return confirmModel(rpc, root, selection);
}

export async function storeTitle(rpc: NativeRpc, root: Root, title: string) {
  const normalized = title.trim().replace(/\s+/gu, " ");
  if (!normalized || /[\x00-\x1f\x7f]/.test(normalized))
    throw acp.RequestError.invalidParams(undefined, "A non-empty, printable session title is required");
  const { sessionFile, sessionId } = root;
  const result = z
    .object({
      sessionFile: z.literal(sessionFile),
      sessionId: z.literal(sessionId),
      title: z.string().trim().min(1),
    })
    .parse(await rpc.request("rename_session", { sessionFile, sessionId, title: normalized }));
  return result.title;
}
