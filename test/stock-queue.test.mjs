import { expect, it } from "vitest";
import { SerialProbe } from "../scripts/stock-queue.mjs";

function fixture() {
  const sent = [];
  const abort = Promise.withResolvers();
  const lane = new SerialProbe("file", (id) => {
    const result = Promise.withResolvers();
    sent.push({ id, ...result });
    return result.promise;
  }, () => abort.promise);
  return { lane, sent, abort };
}

it("dispatches equal inputs separately and in order, without early acknowledgement", async () => {
  const { lane, sent } = fixture();
  const one = lane.submit("file", "same");
  const two = lane.submit("file", "same");
  const three = lane.submit("file", "later");
  expect(sent.map((x) => x.id)).toEqual(["same"]);
  sent[0].resolve("one");
  await expect(one).resolves.toBe("one");
  expect(sent.map((x) => x.id)).toEqual(["same", "same"]);
  sent[1].resolve("two");
  await expect(two).resolves.toBe("two");
  expect(sent[2].id).toBe("later");
  sent[2].resolve("three");
  await expect(three).resolves.toBe("three");
});

it.each(["ack-first", "terminal-first"])("cancels only the prior batch and waits for both barriers: %s", async (order) => {
  const { lane, sent, abort } = fixture();
  const first = lane.submit("file", "running");
  const stale = Promise.allSettled([lane.submit("file", "same"), lane.submit("file", "same")]);
  const stopping = lane.cancel("file");
  const next = lane.submit("file", "after");
  for (const item of await stale) expect(item).toMatchObject({ status: "rejected", reason: { code: -32800 } });
  if (order === "ack-first") abort.resolve();
  else sent[0].resolve("aborted");
  await new Promise((done) => setImmediate(done));
  expect(sent).toHaveLength(1);
  if (order === "ack-first") sent[0].resolve("aborted");
  else abort.resolve();
  await stopping;
  expect(await first).toBe("aborted");
  expect(sent.map((x) => x.id)).toEqual(["running", "after"]);
  sent[1].resolve("ok");
  expect(await next).toBe("ok");
});

it("a second stop withdraws only newly waiting inputs without duplicating abort", async () => {
  const stop = Promise.withResolvers();
  const active = Promise.withResolvers();
  let aborts = 0;
  const lane = new SerialProbe("file", () => active.promise, () => {
    aborts++;
    return stop.promise;
  });
  const first = lane.submit("file", "front");
  const stopping = lane.cancel("file");
  const queued = lane.submit("file", "next");
  const again = lane.cancel("file");
  await expect(queued).rejects.toMatchObject({ code: -32800 });
  expect(aborts).toBe(1);
  active.resolve("aborted");
  stop.resolve();
  await Promise.all([first, stopping, again]);
});

it("failed cancellation closes admission and never retries a pending input", async () => {
  const { lane, sent, abort } = fixture();
  const pending = Promise.allSettled([lane.submit("file", "first"), lane.cancel("file"), lane.submit("file", "after")]);
  abort.reject(new Error("lost ack"));
  for (const result of await pending) expect(result.status).toBe("rejected");
  sent[0].resolve("late");
  await expect(lane.submit("file", "no retry")).rejects.toThrow();
  expect(sent).toHaveLength(1);
});

it("does not publish a provisional terminal when abort acknowledgement later fails", async () => {
  const { lane, sent, abort } = fixture();
  const pending = Promise.allSettled([lane.submit("file", "first"), lane.cancel("file"), lane.submit("file", "after")]);
  sent[0].resolve("aborted");
  await new Promise((done) => setImmediate(done));
  abort.reject(new Error("lost ack"));
  expect((await pending).map((r) => r.status)).toEqual(["rejected", "rejected", "rejected"]);
  expect(sent).toHaveLength(1);
});

it("does not send an abort after disconnection", async () => {
  let sentAfterClose = false;
  let disconnected = false;
  const current = Promise.withResolvers();
  const lane = new SerialProbe("file", () => current.promise, async () => {
    if (disconnected) sentAfterClose = true;
  });
  const pending = Promise.allSettled([lane.submit("file", "first"), lane.cancel("file")]);
  disconnected = true;
  lane.close();
  current.resolve("late");
  for (const result of await pending) expect(result.status).toBe("rejected");
  expect(sentAfterClose).toBe(false);
});

it("rejects a foreign identity and clears active and queued work on loss of the connection", async () => {
  const { lane, sent } = fixture();
  const work = Promise.allSettled([lane.submit("file", "first"), lane.submit("file", "pending")]);
  await expect(lane.submit("other", "wrong")).rejects.toThrow();
  await expect(lane.cancel("other")).rejects.toThrow();
  lane.close();
  for (const item of await work) expect(item.status).toBe("rejected");
  sent[0].resolve("late");
  await expect(lane.submit("file", "never")).rejects.toThrow();
  expect(sent).toHaveLength(1);
});
