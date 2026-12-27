import { expect, it, vi } from "vitest";
import { Native, cwd, initialize, sessionId, pair } from "./peer.js";
import { replayBranch } from "../../contract/v2/history.js";
const png = {
  type: "image" as const,
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
};
const marker = { type: "image" };
const link = { type: "resource_link" as const, name: "reference", uri: "file:///read-nothing" };
const label = { type: "text" as const, text: "describe" };

class Vision extends Native {
  supportsPromptImages = true;
  override async request(type: string, fields: Record<string, unknown> = {}, id?: string) {
    if (type === "submit_prompt") this.beforeReceipt = Promise.resolve();
    const value = await super.request(type, fields, id);
    if (type === "submit_prompt") {
      const entry = this.entries.at(-1)!;
      entry.message = {
        role: "user",
        content: [
          ...(fields.message ? [{ type: "text", text: fields.message }] : []),
          ...(Array.isArray(fields.images) ? fields.images : []),
        ],
      };
    }
    return value;
  }
}
for (const mixed of [false, true]) {
  it(
    "keeps actual image bytes in order without injecting whitespace, metadata or duplicate payloads: mixed=" +
      mixed,
    async () => {
      const native = new Vision();
      const { agent, updates, connection } = pair(native);
      try {
        const hello = await agent.request("initialize", initialize);
        expect(hello.capabilities?.session?.prompt).toMatchObject({ image: {} });
        await agent.request("session/new", { cwd });
        const image = { ...png, uri: "file:///secret", _meta: { key: "private" } };
        const prompt = mixed ? [label, image, link] : [image];
        const response = await agent.request("session/prompt", { sessionId, prompt });
        expect(native.calls.find((c) => c.type === "submit_prompt")).toMatchObject({
          images: [png],
          message: mixed ? "describe\n" + JSON.stringify({ name: link.name, uri: link.uri }) : "",
          content: mixed ? [label, marker, link] : [marker],
        });
        const sent = JSON.stringify(native.calls);
        expect(sent.split(png.data)).toHaveLength(2);
        expect(sent).not.toMatch(/secret|private/);
        await vi.waitFor(() =>
          expect(updates).toContainEqual({
            sessionUpdate: "user_message",
            ...response,
            content: mixed ? [label, png, link] : [png],
          }),
        );
      } finally {
        connection.close();
      }
    },
  );
}

it("declines images on legacy peers and malformed or excessive pictures before sending any part", async () => {
  for (const native of [new Vision(), new Native()]) {
    const { agent, connection } = pair(native);
    try {
      await agent.request("initialize", initialize);
      await agent.request("session/new", { cwd });
      for (const image of native instanceof Vision
        ? [
            { ...png, data: "invalid!" },
            { ...png, mimeType: "image/jpeg" },
            { ...png, mimeType: "image/svg+xml" },
            { ...png, data: "A".repeat(5600000) },
          ]
        : [png]) {
        await expect(agent.request("session/prompt", { sessionId, prompt: [label, image] })).rejects.toMatchObject({
          code: -32602,
        });
      }
      expect(native.calls.some((c) => c.type === "submit_prompt")).toBe(false);
    } finally {
      connection.close();
    }
  }
});

it("refuses a replay with missing images or a forged stored image payload", () => {
  for (const submittedContent of [[marker, marker], [png]]) {
    const first = {
      id: "u",
      type: "message",
      parentId: null,
      submittedContent,
      message: { role: "user", content: [png] },
    };
    expect(() => replayBranch({ entries: [first], leafId: "u" })).toThrow();
  }
});

it("never replays a layout with text or links that were not inserted", () => {
  for (const original of [{ type: "text", text: "private-original" }, link]) {
    const stored = {
      type: "message",
      id: "u",
      parentId: null,
      submittedContent: [original, marker],
      message: { role: "user", content: [{ type: "text", text: "changed" }, png] },
    };
    expect(() => replayBranch({ entries: [stored], leafId: "u" })).toThrow();
  }
});
