import { expect, it } from "vitest";
import { Native, cwd, sessionId, pair, initialize, text } from "./peer.js";
import type { Frame } from "../../contract/v2/frames.js";
const select = (value: string) => ({ configId: "model", type: "id" as const, value });
const wanted = select("p/b");
const secondary = cwd + "/other.jsonl";

class Configured extends Native {
  supportsWorkspaceControls = true;
  other = { ...this.root, sessionFile: secondary, sessionId: "second", title: "Offline" };
  override roots = [this.root, this.other];
  model = "a";
  title = "";
  mismatch = false;
  drift = false;
  models = ["a", "b"];
  override async request(type: string, fields: Record<string, unknown> = {}, id?: string): Promise<unknown> {
    if (type === "list_sessions") {
      this.calls.push({ type });
      return { cwd, sessions: [{ ...this.root, title: this.title || undefined }, this.other] };
    }
    if (type === "workspace_options") {
      this.calls.push({ type, ...fields });
      const target = fields.sessionFile === secondary ? this.other : this.root;
      const current = target === this.other ? "b" : this.model;
      return {
        ...(fields.sessionFile ? target : {}),
        cwd,
        models: this.models.map((id) => ({ id, provider: "p", apiKey: "secret", image: id === "b" })),
        current: { provider: "p", id: current },
      };
    }
    if (type === "set_model") {
      this.calls.push({ type, ...fields });
      if (!this.drift) this.model = String(fields.modelId);
      return { provider: "p", id: fields.modelId };
    }
    if (type === "rename_session") {
      this.calls.push({ type, ...fields });
      const target = fields.sessionFile === secondary ? this.other : this.root;
      if (target === this.other) this.other.title = String(fields.title);
      else this.title = String(fields.title);
      return { ...target, sessionId: this.mismatch ? "wrong" : target.sessionId, title: fields.title };
    }
    return super.request(type, fields, id);
  }
}
async function setup() {
  const native = new Configured();
  const p = pair(native);
  const hello = await p.agent.request("initialize", initialize);
  return { ...p, native, hello };
}

it("queries new and inactive options without binding, switching, writing, or sending events", async () => {
  const { agent, native, updates, connection, hello } = await setup();
  try {
    expect(hello.capabilities?.session).toMatchObject({ options: {}, title: {} });
    const result = await agent.request("session/options", { cwd });
    expect(result.configOptions).toMatchObject([
      { configId: "model", category: "model", currentValue: "p/a", options: [{ value: "p/a" }, { value: "p/b" }] },
    ]);
    expect(JSON.stringify(result)).not.toContain("secret");
    expect((await agent.request("session/options", { cwd, sessionId: secondary })).configOptions).toMatchObject([
      { currentValue: "p/b" },
    ]);
    await expect(agent.request("session/options", { cwd, sessionId: "not-ours" })).rejects.toMatchObject({
      code: -32002,
      data: { sessionId: "not-ours" },
    });
    expect(native.calls.every((c) => ["list_sessions", "workspace_options"].includes(c.type))).toBe(true);
    expect(updates).toEqual([]);
  } finally {
    connection.close();
  }
});

it("fails closed rather than exposing a model preview from a changed workspace", async () => {
  class Foreign extends Configured {
    override async request(type: string, fields: Record<string, unknown> = {}, id?: string): Promise<unknown> {
      const result = await super.request(type, fields, id);
      if (type === "workspace_options") return { ...(result as object), cwd: cwd + "-foreign" };
      return result;
    }
  }
  const { agent, connection } = pair(new Foreign());
  try {
    await agent.request("initialize", initialize);
    await expect(agent.request("session/options", { cwd })).rejects.toMatchObject({ code: -32603 });
  } finally {
    connection.close();
  }
});

it("does not accept malformed or duplicate initial values, even for unknown option IDs", async () => {
  const { agent, native, connection } = await setup();
  try {
    for (const configOptions of [
      [wanted, wanted],
      [{ ...wanted, configId: "unknown", type: "_other" }],
      [{ ...wanted, configId: "unknown", type: "boolean", value: "true" }],
    ]) {
      await expect(
        agent.request("session/new", { cwd, configOptions: configOptions as ReturnType<typeof select>[] }),
      ).rejects.toMatchObject({ code: -32602 });
    }
    expect(native.calls).toEqual([]);
  } finally {
    connection.close();
  }
});

it("ignores unavailable initial values and legacy hints, applies the standard selection once before replay", async () => {
  const { agent, native, connection, updates } = await setup();
  try {
    const opened = await agent.request("session/new", {
      cwd,
      configOptions: [select("gone"), { configId: "x", type: "boolean", value: true }],
      _meta: { model: "p/b" },
    });
    expect(opened.configOptions).toMatchObject([{ currentValue: "p/a" }]);
    native.append("user", "hello");
    const resumed = await agent.request("session/resume", {
      cwd,
      sessionId,
      replayFrom: { type: "start" },
      configOptions: [wanted],
      _meta: { model: "p/a" },
    });
    expect(resumed.configOptions).toMatchObject([{ currentValue: "p/b" }]);
    expect(native.calls.filter((c) => c.type === "set_model")).toEqual([
      { type: "set_model", provider: "p", modelId: "b" },
    ]);
    expect(native.calls.findLastIndex((c) => c.type === "read_session")).toBeGreaterThan(
      native.calls.findIndex((c) => c.type === "set_model"),
    );
    expect(updates.map((u) => u.sessionUpdate)).toEqual(["user_message", "replay_complete", "state_update"]);
  } finally {
    connection.close();
  }
});

class SavedModel extends Configured {
  override model = "retired";
  override models = ["a", "b"];
  fault?: "identity" | "drift" | "removed";
  override async request(type: string, fields: Record<string, unknown> = {}, id?: string): Promise<unknown> {
    if (type === "switch_session") {
      this.calls.push({ type, ...fields });
      if (fields.provider === "p" && typeof fields.modelId === "string" && this.models.includes(fields.modelId)) {
        this.model = this.fault === "drift" ? "a" : fields.modelId;
        if (this.fault === "removed") this.models = ["a"];
      } else if (!this.models.includes(this.model)) throw new Error("stored model unavailable");
      return { cancelled: false };
    }
    const result = await super.request(type, fields, id);
    if (type === "workspace_options" && this.fault === "identity")
      return { ...(result as object), sessionId: "replaced" };
    return result;
  }
}

it("supplies an available replacement once during cold switch, before binding and replay", async () => {
  const native = new SavedModel();
  native.models.push("special/id[x]");
  native.append("user", "first");
  const { agent, updates, connection } = pair(native);
  try {
    await agent.request("initialize", initialize);
    const result = await agent.request("session/resume", {
      cwd,
      sessionId,
      replayFrom: { type: "start" },
      configOptions: [select("p/special/id[x]")],
      _meta: { model: "p/a" },
    });
    expect(result.configOptions).toMatchObject([{ currentValue: "p/special/id[x]" }]);
    expect(native.calls.map((c) => c.type)).toEqual([
      "list_sessions",
      "workspace_options",
      "switch_session",
      "bind_session",
      "workspace_options",
      "read_session",
    ]);
    expect(native.calls.filter((c) => c.type === "workspace_options")).toEqual(
      Array(2).fill({ type: "workspace_options", sessionFile: sessionId, sessionId: "native" }),
    );
    expect(native.calls.find((c) => c.type === "switch_session")).toEqual({
      type: "switch_session",
      sessionPath: sessionId,
      workspaceSessionId: "native",
      provider: "p",
      modelId: "special/id[x]",
    });
    expect(updates.map((u) => u.sessionUpdate)).toEqual(["user_message", "replay_complete", "state_update"]);
  } finally {
    connection.close();
  }
});

it.each(["identity", "drift", "removed"] as const)(
  "rejects %s during cold model selection without replay or follow-up writes",
  async (fault) => {
    const native = new SavedModel();
    native.fault = fault;
    const { agent, connection, updates } = pair(native);
    try {
      await agent.request("initialize", initialize);
      await expect(
        agent.request("session/resume", { cwd, sessionId, configOptions: [wanted], replayFrom: { type: "start" } }),
      ).rejects.toBeDefined();
      expect(native.calls.filter((c) => c.type === "switch_session")).toHaveLength(fault === "identity" ? 0 : 1);
      expect(native.calls.filter((c) => c.type === "workspace_options")).toHaveLength(fault === "identity" ? 1 : 2);
      expect(native.calls.filter((c) => c.type === "bind_session")).toHaveLength(fault === "identity" ? 0 : 1);
      expect(
        native.calls.some((c) => ["set_model", "new_session", "read_session", "submit_prompt"].includes(c.type)),
      ).toBe(false);
      expect(updates).toEqual([]);
    } finally {
      connection.close();
    }
  },
);

it("never substitutes a default for an unavailable saved model, or forwards an unknown target", async () => {
  for (const configOptions of [undefined, [select("p/gone")]]) {
    const native = new SavedModel();
    const { agent, connection } = pair(native);
    try {
      await agent.request("initialize", initialize);
      await expect(agent.request("session/resume", { cwd, sessionId, configOptions })).rejects.toMatchObject({
        code: -32603,
      });
      native.model = "a";
      const result = await agent.request("session/resume", { cwd, sessionId, configOptions });
      expect(result.configOptions).toMatchObject([{ currentValue: "p/a" }]);
      expect(native.calls.filter((c) => c.type === "switch_session")).toEqual(
        Array(2).fill({ type: "switch_session", sessionPath: sessionId, workspaceSessionId: "native" }),
      );
      expect(native.calls.some((c) => c.type === "set_model")).toBe(false);
    } finally {
      connection.close();
    }
  }
});

it("verifies a busy model change and rejects removed models without a second native selection", async () => {
  const { agent, native, connection, updates } = await setup();
  try {
    await agent.request("session/new", { cwd });
    await agent.request("session/prompt", text("run"));
    const changed = await agent.request("session/set_config_option", { sessionId, ...wanted });
    expect(changed.configOptions).toMatchObject([{ currentValue: "p/b" }]);
    expect(updates.at(-1)).toMatchObject({
      sessionUpdate: "config_option_update",
      configOptions: changed.configOptions,
    });
    native.models = ["b"];
    for (const change of [
      select("p/a"),
      { ...wanted, configId: "other" },
      { ...wanted, type: "boolean" as const, value: true },
    ]) {
      await expect(agent.request("session/set_config_option", { sessionId, ...change })).rejects.toMatchObject({
        code: -32602,
      });
    }
    expect(native.calls.filter((c) => c.type === "set_model")).toHaveLength(1);
    expect(native.running).toBe(true);
  } finally {
    connection.close();
  }
});

it("does not report success on a drifting model or title readback", async () => {
  for (const field of ["model", "title"]) {
    const { agent, native, connection } = await setup();
    try {
      await agent.request("session/new", { cwd });
      native.drift = native.mismatch = true;
      const response =
        field === "model"
          ? agent.request("session/set_config_option", { sessionId, ...wanted })
          : agent.request("session/set_title", { sessionId, title: "wrong" });
      await expect(response).rejects.toBeDefined();
    } finally {
      connection.close();
    }
  }
});

it("renames only listed exact files, including inactive sessions, and updates only the active transcript", async () => {
  const { agent, native, connection, updates } = await setup();
  try {
    await agent.request("session/new", { cwd });
    await expect(agent.request("session/set_title", { sessionId, title: "  " })).rejects.toMatchObject({
      code: -32602,
    });
    await expect(agent.request("session/set_title", { sessionId: "foreign", title: "no" })).rejects.toMatchObject({
      code: -32002,
    });
    expect(await agent.request("session/set_title", { sessionId: secondary, title: "  new  " })).toEqual({
      title: "new",
    });
    expect(updates).toEqual([]);
    expect(await agent.request("session/set_title", { sessionId, title: "now" })).toEqual({ title: "now" });
    expect(updates).toEqual([{ sessionUpdate: "session_info_update", title: "now" }]);
    expect((await agent.request("session/list", {})).sessions).toMatchObject([
      { sessionId, title: "now" },
      { sessionId: secondary, title: "new" },
    ]);
    expect(native.calls.filter((c: Frame) => c.type === "rename_session")).toHaveLength(2);
    expect(native.calls.some((c) => c.type === "switch_session")).toBe(false);
  } finally {
    connection.close();
  }
});
