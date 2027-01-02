// Optional OMP extension for local 19.9.0/19.9.1/19.9.2 profiles. Not part of the npm package.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { Socket } from "node:net";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

const namePattern = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.jsonl$/u;
const width = 256;
const prefix = "[Lody archived ";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

function check(valid) {
  if (!valid) throw new Error("OMP title change unavailable");
}

function mark(id, value) {
  const tag = hash(JSON.stringify([id, value])).slice(0, 16);
  return prefix + tag + "]" + (value === "" ? "" : " " + value);
}

function nextTitle(id, title, action) {
  if (!title.startsWith(prefix)) return action === "archive" ? mark(id, title) : title;
  const match = /^\[Lody archived [0-9a-f]{16}\](?: ([\s\S]+))?$/u.exec(title);
  const plain = match?.[1] ?? "";
  check(match && mark(id, plain) === title && !plain.startsWith(prefix));
  return action === "archive" ? title : plain;
}

function inspect(file, prior) {
  const info = lstatSync(file, { bigint: true });
  check(info.isFile() && info.nlink === 1n && info.uid === BigInt(process.getuid()) && info.size > 256n &&
    info.size <= 32n * 1024n * 1024n && realpathSync(file) === file);
  if (prior) check(prior.dev === info.dev && prior.ino === info.ino && prior.size === info.size);
  return info;
}

function read(file, prior) {
  const stat = inspect(file, prior);
  const fd = openSync(file, constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDONLY);
  try {
    const opened = fstatSync(fd, { bigint: true });
    check(opened.isFile() && opened.dev === stat.dev && opened.ino === stat.ino);
    const bytes = readFileSync(fd);
    const after = inspect(file, stat);
    check(BigInt(bytes.length) === stat.size && after.ctimeNs === stat.ctimeNs && after.mtimeNs === stat.mtimeNs);
    return bytes;
  } finally { closeSync(fd); }
}

async function preview(api, update) {
  const memory = new api.MemorySessionStorage();
  memory.writeTextSync("title", "");
  await memory.updateSessionTitle("title", update);
  const text = await memory.readText("title");
  const bytes = Buffer.from(text);
  // The native serializer silently shortens oversized titles.
  check(bytes.length === width && bytes.indexOf(10) === width - 1 && JSON.parse(text).title === update.title);
  return bytes;
}

// A failed in-place native write may have replaced just a prefix of the slot.
function ownWrite(bytes, expected, original) {
  let i = 0;
  while (i < width && bytes[i] === expected[i]) i++;
  return i > 0 && bytes.subarray(i).equals(original.subarray(i));
}

export async function changeTitle(request, anchor, api, current) {
  const { name, action, digest } = request;
  check(typeof name === "string" && (action === "archive" || action === "unarchive"));
  const id = namePattern.exec(name)?.[1];
  check(id && id !== anchor.sessionId && current());
  const file = join(dirname(anchor.sessionFile), name);
  check(file !== anchor.sessionFile);
  const stat = inspect(file);
  const storage = new api.FileSessionStorage();
  const release = storage.claimSession(id, file);
  check(typeof release === "function");
  try {
    const original = read(file, stat);
    check(hash(original) === digest && original.indexOf(10) === width - 1);
    const end = original.indexOf(10, width);
    check(end > width);
    const header = JSON.parse(original.subarray(width, end).toString("utf8"));
    check(header.type === "session" && header.version === 3 && header.id === id &&
      isAbsolute(header.cwd) && resolve(header.cwd) === header.cwd && realpathSync(header.cwd) === anchor.cwd);
    const slot = original.subarray(0, width);
    const { title, source, updatedAt } = JSON.parse(slot.toString("utf8"));
    check(typeof title === "string" && typeof updatedAt === "string" &&
      (source === undefined || source === "auto" || source === "user"));
    const prior = { title, source, updatedAt };
    check((await preview(api, prior)).equals(slot));
    const update = { ...prior, title: nextTitle(id, title, action) };
    const expected = await preview(api, update);
    check(current() && read(file, stat).equals(original));
    if (update.title === title) return;

    const outcome = () => {
      const after = read(file, stat);
      check(after.subarray(width).equals(original.subarray(width)));
      return after.subarray(0, width);
    };
    try {
      await storage.updateSessionTitle(file, update);
      check(outcome().equals(expected));
    } catch (error) {
      // Never overwrite an unrelated change, switch files or retry the requested mutation.
      const bytes = outcome();
      if (!bytes.equals(slot) && ownWrite(bytes, expected, slot) && current()) {
        await storage.updateSessionTitle(file, prior);
        check(outcome().equals(slot));
      }
      throw error;
    }
  } finally { release(); }
}

function listen(socket, anchor, api, current) {
  let bytes = Buffer.alloc(0);
  let busy = false;
  socket.on("data", async (chunk) => {
    if (busy || bytes.length + chunk.length > 1024) return socket.destroy();
    bytes = Buffer.concat([bytes, chunk]);
    const end = bytes.indexOf(10);
    if (end === -1) return;
    if (end !== bytes.length - 1) return socket.destroy();
    busy = true;
    try {
      const request = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      bytes = Buffer.alloc(0);
      const { id, action, name, digest } = request;
      check(Object.keys(request).length === 4 && typeof id === "string" && /^[a-f0-9-]{36}$/u.test(id) &&
        (action === "archive" || action === "unarchive") && typeof name === "string" && namePattern.test(name) &&
        typeof digest === "string" && /^[0-9a-f]{64}$/u.test(digest));
      let ok = false;
      try {
        await changeTitle(request, anchor, api, current);
        ok = true;
      } catch { /* No paths, title or diagnostic crosses the channel. */ }
      if (!socket.destroyed) socket.write(JSON.stringify({ id, action, name, ok }) + "\n");
    } catch { socket.destroy(); }
    finally { busy = false; }
  });
}

export default function titleMarker(pi) {
  const nonce = process.env.ACP_OMP_ARCHIVE_CHANNEL;
  if (process.env.ACP_OMP_ARCHIVE !== "1" || !nonce || !/^[a-f0-9-]{36}$/u.test(nonce) ||
    !process.getuid || !constants.O_NOFOLLOW || !constants.O_NONBLOCK) return;
  delete process.env.ACP_OMP_ARCHIVE_CHANNEL;
  let socket;
  pi.on("session_shutdown", () => { socket?.destroy(); });
  pi.on("session_start", async (_event, ctx) => {
    if (socket) { socket.destroy(); return; }
    try {
      socket = new Socket({ fd: 3, readable: true, writable: true });
      socket.on("error", () => socket.destroy());
      socket.on("end", () => socket.destroy());
      const library = "@oh-my-pi/pi-coding-agent";
      const api = await import(library);
      check(["19.9.0", "19.9.1", "19.9.2"].includes(api.VERSION) && api.SESSION_TITLE_SLOT_BYTES === width &&
        typeof api.FileSessionStorage?.prototype.claimSession === "function" &&
        typeof api.FileSessionStorage.prototype.updateSessionTitle === "function" &&
        typeof api.MemorySessionStorage?.prototype.updateSessionTitle === "function");
      const manager = ctx.sessionManager;
      const anchor = { sessionFile: manager.getSessionFile(), sessionId: manager.getSessionId(), cwd: realpathSync(manager.getCwd()) };
      const current = () => !socket.destroyed && manager.getSessionFile() === anchor.sessionFile &&
        manager.getSessionId() === anchor.sessionId && manager.getSessionDir() === dirname(anchor.sessionFile) &&
        realpathSync(manager.getCwd()) === anchor.cwd && realpathSync(process.cwd()) === anchor.cwd && ctx.isIdle();
      check(current() && namePattern.exec(basename(anchor.sessionFile))?.[1] === anchor.sessionId);
      listen(socket, anchor, api, current);
      socket.write(JSON.stringify({ ...anchor, nonce, protocol: 1, version: api.VERSION }) + "\n");
    } catch { socket?.destroy(); }
  });
}
