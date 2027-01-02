import type * as acp from "@agentclientprotocol/sdk";
import { createPlanModeConfigOption, LODY_PLAN_MODE_CONFIG_ID } from "acp-extension-core";
import { z } from "zod";
import { servers, type McpRequest, type Server } from "./mcp-transport.js";
import type { OmpModel, OmpState } from "./state.js";

const startupModelIdSchema = z.string().refine((value) => value.trim().length > 0);
const startupSessionConfigSchema = z.object({
  version: z.literal(1),
  modelId: startupModelIdSchema.optional(),
  configOptionValues: z.strictObject({
    model: startupModelIdSchema.optional(),
    [LODY_PLAN_MODE_CONFIG_ID]: z.boolean().optional(),
  }).optional(),
});

export type Startup = { model?: string; plan?: boolean; servers?: Server[] };

export function startupConfig(
  request: { _meta?: acp.NewSessionRequest["_meta"]; mcpServers?: acp.McpServer[] | null },
  capabilities: { booleanConfig?: boolean; mcp?: McpRequest },
): Startup {
  const lody = request._meta?.lody;
  const startup: Startup = {};
  if (lody && typeof lody === "object" && "sessionConfig" in lody) {
    const parsed = startupSessionConfigSchema.safeParse(lody.sessionConfig);
    if (!parsed.success) throw new Error("OMP startup session configuration is invalid");
    const options = parsed.data.configOptionValues;
    startup.model = parsed.data.modelId ?? options?.model;
    startup.plan = options?.[LODY_PLAN_MODE_CONFIG_ID];
    if (startup.plan !== undefined && !capabilities.booleanConfig) {
      throw new Error("OMP startup configuration option is not supported");
    }
  }
  if (capabilities.mcp) startup.servers = servers(request.mcpServers);
  return startup;
}

type Catalog = ReadonlyMap<string, OmpModel>;

export function modelCatalog(models: readonly OmpModel[]): Catalog {
  const modelChoices = new Map<string, OmpModel>();
  for (const model of models) {
    const value = `${model.provider}/${model.id}`;
    const previous = modelChoices.get(value);
    if (previous && (previous.provider !== model.provider || previous.id !== model.id)) {
      throw new Error("OMP model catalog contains ambiguous values");
    }
    if (!previous) modelChoices.set(value, model);
  }
  return modelChoices;
}

export function checkCurrentModel(catalog: Catalog, state: OmpState): string | undefined {
  if (!state.model) return;
  const value = state.model.provider + "/" + state.model.id;
  const model = catalog.get(value);
  if (!model || model.provider !== state.model.provider || model.id !== state.model.id) {
    throw new Error("OMP current model is not available in the catalog");
  }
  return value;
}

// The advertised options and their write authority change together. A native
// catalog without a current model is valid but has no writable model option.
export function sessionConfiguration(catalog: Catalog, state: OmpState, plan: boolean | undefined) {
  const configOptions: acp.SessionConfigOption[] = plan === undefined ? [] : [createPlanModeConfigOption(plan)];
  const current = checkCurrentModel(catalog, state);
  if (current) configOptions.unshift({
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: current,
    options: Array.from(catalog, ([value, model]) => ({ value, name: model.name })),
  });
  return { catalog, current, plan, configOptions };
}

export type SessionConfiguration = Readonly<ReturnType<typeof sessionConfiguration>>;
type Selection = { kind: "model"; model: OmpModel } | { kind: "plan"; enabled: boolean };

export function selectOption(config: SessionConfiguration, request: acp.SetSessionConfigOptionRequest): Selection {
  if (config.current && request.configId === "model" && typeof request.value === "string") {
    const model = config.catalog.get(request.value);
    if (model) return { kind: "model", model };
  }
  if (config.plan !== undefined && request.configId === LODY_PLAN_MODE_CONFIG_ID &&
    "type" in request && request.type === "boolean" && typeof request.value === "boolean") {
    return { kind: "plan", enabled: request.value };
  }
  throw new Error("OMP configuration option is not available");
}
