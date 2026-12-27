import { expect, it } from "vitest";
import { LiveUsage } from "../../contract/v2/usage.js";

const terminal = (messageId: string, model: string, time: string, input: number) => ({
  type: "message_end",
  messageId,
  completedAtMs: Date.parse(time) + 120000,
  message: {
    role: "assistant",
    provider: "mock",
    model,
    completedAt: Date.parse(time),
    usage: { input, output: 0, cacheRead: 0, cacheWrite: 0 },
  },
});
const first = terminal("a", "A", "2026-12-25T23:59:00+08:00", 3);
const second = terminal("b", "B", "2026-12-26T00:01:00+08:00", 5);

it("keeps a single cumulative scope with distinct completion instants and disjoint deltas", () => {
  const meter = new LiveUsage("/file");
  const a = meter.observe(first);
  expect(meter.observe(first)).toBeUndefined();
  const b = meter.observe(second);
  expect(a?._meta.lody.usageScopeId).toBe(b?._meta.lody.usageScopeId);
  expect(a?._meta.lody.completedAtMs).toBe(first.message.completedAt);
  expect(b?._meta.lody.completedAtMs).toBe(second.message.completedAt);
  expect(a?.delta?.modelUsage["mock/A"].inputTokens).toBe(3);
  expect(b?.delta?.modelUsage["mock/B"].inputTokens).toBe(5);
  expect(b?.delta?.modelUsage["mock/A"].inputTokens).toBe(0);
  expect(b?.modelUsage?.["mock/A"].inputTokens).toBe(3);
  expect(b?.usage).not.toHaveProperty("costUSD");
  const after = new LiveUsage("/file").observe(first);
  expect(after?._meta.lody.usageScopeId).not.toBe(a?._meta.lody.usageScopeId);
});

it("bills only terminal live assistants with a trustworthy timestamp, differentiating zero from unknown", () => {
  const meter = new LiveUsage("/file");
  const zero = terminal("zero", "A", "2026-12-26T00:01:00+08:00", 0);
  for (const event of [
    { ...first, type: "message_update" },
    { ...first, type: "agent_end" },
    { ...first, type: "message" },
    { ...first, message: { ...first.message, role: "user" } },
  ])
    expect(meter.observe(event)).toBeUndefined();
  expect(meter.observe({ ...first, message: { ...first.message, completedAt: undefined } })).toBeUndefined();
  expect(
    meter.observe({
      ...zero,
      message: { ...zero.message, usage: { ...zero.message.usage, cost: { total: 0 }, tokensMissing: true } },
    }),
  ).toBeUndefined();
  expect(meter.incomplete).toBe(true);
  const real = meter.observe({
    ...zero,
    message: { ...zero.message, usage: { ...zero.message.usage, cost: { total: 0 } } },
  });
  expect(real?.usage).toMatchObject({ inputTokens: 0, costUSD: 0 });
});

it("preserves a known operation cost after a prior unknown cost without estimating the cumulative total", () => {
  const meter = new LiveUsage("/file");
  const snapshots = [undefined, 0.0001, 0].map((amount, index) => {
    const event = index === 0 ? first : terminal("a" + index, "A", "2026-12-26T00:01:00+08:00", 5);
    return meter.observe({
      ...event,
      message: {
        ...event.message,
        usage: { ...event.message.usage, ...(amount === undefined ? {} : { cost: { total: amount } }) },
      },
    });
  });
  expect(snapshots.map((s) => s?.usage.costUSD)).toEqual([undefined, 0.0001, 0]);
  expect(snapshots.map((s) => s?.delta?.modelUsage["mock/A"].costUSD)).toEqual([undefined, undefined, undefined]);
  expect(snapshots.at(-1)?.modelUsage?.["mock/A"]).not.toHaveProperty("costUSD");
});
