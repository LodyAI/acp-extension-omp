#!/usr/bin/env node
const fs = require("node:fs");
const { dirname, join } = require("node:path");
const readline = require("node:readline");
const { mode, modelCase, forkCase, sessionFile, forkFile, modelCatalog: models } = require("./scenario.json");
// Node resolves __dirname through symlinks. OMP identities keep the spelling supplied by the fixture.
const otherSession = join(dirname(sessionFile), "other-session.jsonl");
const args = process.argv.slice(2);
if (mode === "exit") process.exit(23);
if (mode === "abort-rejected" || mode === "ignore-eof") {
  fs.writeFileSync(join(__dirname, "child.pid"), String(process.pid));
}
if (mode === "ignore-eof") {
  process.on("SIGTERM", () => {});
  const holdOpen = require("node:net").createServer();
  holdOpen.listen(0, "127.0.0.1");
  // Bounds the orphan if the test runner dies before its cleanup runs.
  setTimeout(() => process.exit(0), 30_000);
}
if (args.join(" ") !== "--mode rpc") process.exit(42);
if (mode === "eof") process.stdout.end();
if (mode === "malformed") process.stdout.write("not-json\n");
const input = readline.createInterface({ input: process.stdin });
let currentSession = mode === "fork-session"
  ? otherSession : sessionFile;
let forked = false;
let fixtureReleased = false;
let heldSwitch;
let heldPrompt;
let modelMutation = false;
let modelRecovered = false;
let currentTitle = "Previous user title";
let goal = null;
let holdModelType;
let heldModelResponse;
let currentModel = models[0];
if (modelCase === "rate-limits") currentModel = models[0] = { ...models[0], provider: "anthropic" };
const emit = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
let planModeEnabled = modelCase === "planning" ? false : undefined;
let hostTool;
let hostPrompt;
if (planModeEnabled !== undefined || ["suggestions", "apps"].includes(modelCase)) emit({ type: "ready" });
const availableModels = () => {
  if (mode !== "model-config") return [models[0], models[3]];
  if (modelCase === "empty") return [];
  if (modelCase === "missing-current") return models.slice(1);
  if (modelCase === "conflict" ||
      (modelMutation && !modelRecovered && modelCase === "post-catalog-conflict")) {
    return [...models, { provider: "org", id: "branch/leaf", name: "Ambiguous" }];
  }
  return models;
};
const modelResponse = (command, response) => {
  if (command.type === holdModelType) {
    holdModelType = undefined;
    heldModelResponse = response;
    process.stderr.write("synthetic-model-held:" + command.type + "\n");
  } else response();
};
const respond = (command, data, success = true, error) =>
  emit({ type: "response", id: command.id, command: command.type, success, data, error });
const switchToSource = (command) => {
  // The selected path is independent fixture state, never an echo of sessionPath.
  currentSession = !fixtureReleased && forkCase === "wrong-source"
    ? otherSession : sessionFile;
  forked = false;
  respond(command, { cancelled: false });
};
input.on("line", (line) => {
  if (!["serve", "mcp-session", "fork-session", "model-config", "title-control", "notify", "ignore-eof", "abort-rejected"].includes(mode)) return;
  const command = JSON.parse(line);
  if (command.type === "set_subagent_subscription") return respond(command, { level: command.level });
  if (planModeEnabled !== undefined) {
    if (command.type === "get_available_commands") return respond(command, { commands: [{ name: "plan", source: "builtin" }] });
    if (command.type === "prompt" && ["/plan on", "/plan off"].includes(command.message)) {
      planModeEnabled = command.message === "/plan on";
      return respond(command, { agentInvoked: false });
    }
  }
  if (command.type === "prompt" && modelCase === "suggestions") {
    emit({ type: "extension_ui_request", id: "prefill", method: "set_editor_text", text: "  local draft  " });
    return respond(command, { agentInvoked: false });
  }
  if (command.type === "fixture_hold") {
    holdModelType = command.command;
    if (command.selectOther) currentSession = otherSession;
    return;
  }
  if (command.type === "fixture_recover") {
    modelRecovered = true;
    currentSession = sessionFile;
    currentModel = models[0];
    currentTitle = "Previous user title";
    process.stderr.write("synthetic-model-recovered\n");
    return;
  }
  if (command.type === "fixture_release") {
    fixtureReleased = true;
    process.stderr.write("synthetic-fixture-released\n");
    if (heldModelResponse) {
      const response = heldModelResponse;
      heldModelResponse = undefined;
      response();
    }
    if (heldSwitch) { switchToSource(heldSwitch); heldSwitch = undefined; }
    if (heldPrompt) {
      emit({ type: "prompt_result", id: heldPrompt.id, status: "completed", sessionSettled: true });
      heldPrompt = undefined;
    }
    return;
  }
  if (mode === "mcp-session" || mode === "fork-session" || mode === "model-config" || mode === "title-control") {
    fs.appendFileSync(join(__dirname, "rpc-commands.jsonl"), line + "\n");
  }
  if (modelCase === "apps") {
    if (command.type === "set_host_tools") {
      hostTool = command.tools[0]?.name;
      return respond(command, { toolNames: command.tools.map(tool => tool.name) });
    }
    if (command.type === "prompt" && hostTool) {
      hostPrompt = command.id;
      respond(command, { agentInvoked: true });
      emit({ type: "agent_start" });
      emit({ type: "tool_execution_start", toolName: hostTool, toolCallId: "origin", args: { card: 1 } });
      emit({ type: "extension_ui_request", id: "ui", method: "select", approval: true, toolCallId: "origin",
        title: "Approve native call?", options: ["Approve Once", "Approve for session", "Deny"] });
      return;
    }
    if (command.type === "extension_ui_response" && command.id === "ui" && command.value === "Approve Once") {
      emit({ type: "host_tool_call", id: "host", toolName: hostTool, toolCallId: "origin", arguments: { card: 1 } });
      return;
    }
    if (command.type === "host_tool_result" && command.id === "host") {
      emit({ type: "tool_execution_end", toolCallId: "origin", toolName: hostTool, result: command.result, isError: command.isError });
      emit({ type: "prompt_result", id: hostPrompt, agentInvoked: true, status: "completed", sessionSettled: true });
      return;
    }
  }
  if (command.type === "switch_session" && mode === "fork-session") {
    if (forkCase === "hold-switch") {
      heldSwitch = command;
      process.stderr.write("synthetic-switch-held\n");
    } else switchToSource(command);
  } else if (command.type === "new_session" || command.type === "switch_session") {
    respond(command, { cancelled: false });
  } else if (command.type === "fork") {
    if (forkCase === "busy") respond(command, undefined, false, "synthetic session busy");
    else if (forkCase === "cancelled") respond(command, { cancelled: true });
    else if (forkCase === "invalid-fork") respond(command, { cancelled: "false" });
    else {
      forked = true;
      currentModel = models[3];
      currentSession = forkCase === "same-file" ? sessionFile : forkFile;
      respond(command, { cancelled: false });
    }
  } else if (command.type === "get_available_models") {
    modelResponse(command, () => {
      if (mode === "model-config" && !modelRecovered && modelCase === "catalog-error")
        respond(command, undefined, false, "private-catalog-error");
      else if (mode === "model-config" && !modelRecovered && modelCase === "malformed-catalog")
        respond(command, { models: [{ provider: "", id: "broken", name: "Broken" }] });
      else respond(command, { models: availableModels() });
    });
  } else if (command.type === "set_model") {
    modelResponse(command, () => {
      modelMutation = true;
      const selected = availableModels().find((model) => model.provider === command.provider && model.id === command.modelId);
      if (!selected || (!modelRecovered && modelCase === "set-error"))
        respond(command, undefined, false, "private-set-error");
      else if (!modelRecovered && modelCase === "set-invalid") respond(command, { cancelled: true });
      else {
        currentModel = selected;
        respond(command, !modelRecovered && modelCase === "set-wrong-return" ? models[0] : currentModel);
      }
    });
  } else if (command.type === "get_entries") {
    respond(command, { entries: [
      { id: "start", type: "message", parentId: null, message: { role: "user", content: "fixture" } },
      { id: "visible", type: "message", parentId: "start", message: { role: "assistant", content: "answer" } },
      { id: "other", type: "message", parentId: "start", message: { role: "assistant", content: "off branch" } },
    ], leafId: "visible" });
  } else if (command.type === "goal") {
    if (command.op === "create") goal = { id: "fixture", objective: command.objective, status: "active",
      tokensUsed: 0, timeUsedSeconds: 0, createdAt: 12000, updatedAt: 14000 };
    if (command.op === "pause") goal.status = "paused";
    if (command.op === "drop") goal = null;
    respond(command, { goal });
  } else if (command.type === "set_session_name") {
    modelResponse(command, () => {
      const cleaned = command.name.replace(/\p{Cc}/gu, " ").replace(/ +/g, " ").trim();
      if (!cleaned) respond(command, undefined, false, "synthetic native rejected empty title");
      else {
        currentTitle = cleaned;
        fs.appendFileSync(currentSession, JSON.stringify({ type: "synthetic-title-write", title: currentTitle }) + "\n");
        respond(command);
      }
    });
  } else if (command.type === "get_session_stats") {
    modelResponse(command, () => respond(command, {
      sessionFile: currentSession, sessionId: forked ? "native-fork-id" : "native-source-id",
      tokens: { input: 900, output: 800 }, cost: 777,
    }));
  } else if (command.type === "get_state") {
    modelResponse(command, () => {
      if ((forked && forkCase === "state-failure") ||
          (modelMutation && !modelRecovered && modelCase === "state-error")) {
        respond(command, undefined, false, "synthetic state unavailable");
        return;
      }
      const busy = (reason) => !fixtureReleased && ((currentSession === sessionFile && forkCase === reason) || modelCase === reason);
      respond(command, {
        sessionFile: forked && forkCase === "missing-identity" ? undefined
          : forked && forkCase === "empty-identity" ? ""
          : modelMutation && !modelRecovered && modelCase === "state-missing" ? undefined
          : modelMutation && !modelRecovered && modelCase === "state-wrong-file"
            ? otherSession : currentSession,
        sessionId: forked ? "native-fork-id" : "native-source-id",
        planModeEnabled,
        goal: goal && { goal },
        usageLimit: currentModel.provider === "anthropic"
          ? { stage: "low_priority", resetsAtSec: 2000000000, allowanceLeftPercent: 24, internal: "private" } : undefined,
        sessionName: mode === "title-control" ? currentTitle : undefined,
        isStreaming: busy("streaming"),
        isCompacting: busy("compacting"),
        isSettled: fixtureReleased || (currentSession !== sessionFile || !["streaming", "compacting", "pending-async", "queued"].includes(forkCase)) && modelCase !== "unsettled",
        hasPendingAsyncWork: busy("pending-async"),
        queuedMessageCount: busy("queued") ? 1 : 0,
        model: mode === "model-config"
          ? modelMutation && !modelRecovered && modelCase === "state-mismatch" ? models[0] : currentModel
          : { provider: "fixture", id: forked ? "fork-model" : "model", name: forked ? "Fork model" : "Fixture", input: ["text", "image"] },
      });
    });
  } else if (command.type === "prompt" && mode === "title-control" && /^\/rename\s*$/.test(command.message)) {
    currentTitle = "Generated fixture title";
    emit({ type: "session_info_update", title: currentTitle, sessionId: "native-source-id" });
    respond(command, { agentInvoked: false });
  } else if (command.type === "prompt" && mode === "notify") {
    // No ACK or terminal: notification failure must terminate this otherwise-live work.
    emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "synthetic" } });
    emit({ type: "message_end", messageId: "usage-1", message: { role: "assistant", provider: "fixture", model: "model", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } });
  } else if (command.type === "prompt") {
    if (mode === "fork-session" && forkCase === "hold-prompt") {
      heldPrompt = command;
      process.stderr.write("synthetic-prompt-held\n");
      respond(command, {});
      return;
    }
    respond(command);
    if (mode === "mcp-session" || mode === "fork-session" || mode === "model-config" || mode === "title-control") {
      if (mode === "fork-session") {
        fs.appendFileSync(currentSession, JSON.stringify({ type: "synthetic-prompt-write" }) + "\n");
        emit({ type: "message_update", sessionId: forked ? "native-fork-id" : "native-source-id", assistantMessageEvent: { type: "text_delta", delta: "synthetic fork reply" } });
      }
      if (mode === "model-config") {
        emit({ type: "message_update", messageId: "reply-" + command.id, assistantMessageEvent: { type: "text_delta", delta: currentModel.provider + "/" + currentModel.id } });
        emit({ type: "message_end", messageId: "reply-" + command.id, message: {
          role: "assistant", provider: currentModel.provider, model: currentModel.id,
          usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0 },
        } });
      }
      if (mode === "title-control") {
        emit({ type: "session_info_update", title: "Unknown native title frame", sessionId: "native-source-id" });
        emit({ type: "message_update", messageId: "ordinary-" + command.id, assistantMessageEvent: { type: "text_delta", delta: "ordinary native prompt" } });
      }
      emit({ type: "prompt_result", id: command.id, agentInvoked: true, status: "completed", sessionSettled: true });
    }
  } else if (command.type === "abort") {
    respond(command, undefined, false);
  }
});
