import { createServer } from "node:http";

const roles = new Set(["system", "developer", "user", "assistant", "tool", "function"]);

// Check the subset used by the isolated fixtures, including tool continuations.
function validChat(messages) {
  if (!Array.isArray(messages)) return false;
  let foundUser = false;
  for (const message of messages) {
    if (!roles.has(message?.role)) return false;
    if (message.role === "user") foundUser = true;
    const parts = message.content;
    if (typeof parts === "string") continue;
    if (message.role === "assistant" && parts == null && Array.isArray(message.tool_calls)) continue;
    if (!Array.isArray(parts) || !parts.length || !parts.every((part) =>
      (part?.type === "text" && typeof part.text === "string") ||
      (part?.type === "image_url" && typeof part.image_url?.url === "string" && part.image_url.url.length > 0)
    )) return false;
  }
  return foundUser;
}

// OMP can discover models before or during a turn. Only actual chat requests
// may change the probe's counters, history, or pending cancellation.
export function createCompletionServer(complete) {
  return createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      request.resume();
      response.writeHead(404).end();
      return;
    }

    let body = "";
    let messages;
    try {
      request.setEncoding("utf8");
      for await (const chunk of request) body += chunk;
      messages = JSON.parse(body)?.messages;
    } catch {
      // Bad or interrupted requests must never leak payloads to the test log.
    }
    if (!validChat(messages)) {
      response.writeHead(400).end();
      return;
    }
    complete(messages, response, body);
  });
}
