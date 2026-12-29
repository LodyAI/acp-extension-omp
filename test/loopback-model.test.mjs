import { once } from "node:events";
import { expect, it } from "vitest";
import { createCompletionServer } from "../scripts/loopback-model.mjs";

it("model discovery and invalid requests cannot consume the next synthetic completion", async () => {
  const calls = [];
  const endpoint = createCompletionServer((messages, response) => {
    calls.push(messages);
    response.end("completion");
  });
  try {
    endpoint.listen(0, "127.0.0.1");
    await once(endpoint, "listening");
    const base = "http://127.0.0.1:" + endpoint.address().port + "/v1";
    const post = (path, body) => fetch(base + path, { method: "POST", body });
    const messages = [{ role: "user", content: "synthetic" }];
    const valid = JSON.stringify({ messages });
    expect((await fetch(base + "/models")).status).toBe(404);
    expect((await post("/models", valid)).status).toBe(404);
    expect((await fetch(base + "/chat/completions")).status).toBe(404);
    for (const invalid of ["", "{", "null", "{}", '{"messages":[]}', '{"messages":[null]}']) {
      expect((await post("/chat/completions", invalid)).status).toBe(400);
    }
    for (const message of [
      { role: "user" }, { role: "" }, { role: "user", content: 123 },
      { role: "user", content: [null] }, { role: "user", content: [{ type: "image_url" }] },
      { role: "assistant", content: null },
    ]) {
      const body = JSON.stringify({ messages: [message] });
      expect((await post("/chat/completions", body)).status).toBe(400);
    }
    for (const extra of [
      { role: "unknown", content: "not chat" }, { role: "assistant", content: 123 },
      { role: "user", content: [{ type: "image_url", image_url: { url: "" } }] },
    ]) {
      const body = JSON.stringify({ messages: [...messages, extra] });
      expect((await post("/chat/completions", body)).status).toBe(400);
    }
    expect(calls).toEqual([]);
    const response = await post("/chat/completions", valid);
    expect(await response.text()).toBe("completion");
    const followUp = [
      { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AQID" } }] },
      { role: "assistant", content: null, tool_calls: [] }, { role: "tool", content: "result" },
    ];
    const next = await post("/chat/completions", JSON.stringify({ messages: followUp }));
    expect(await next.text()).toBe("completion");
    expect(calls).toEqual([messages, followUp]);
  } finally {
    endpoint.close();
    endpoint.closeAllConnections();
  }
});
