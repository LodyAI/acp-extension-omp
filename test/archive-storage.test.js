import { createHash } from "node:crypto";
import { linkSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { changeTitle } from "../examples/omp-title-marker.js";

const id = "10000000-1111-2222-3333-000000000001";
const name = "2027-01-01T00-00-00-000Z_" + id + ".jsonl";
const updatedAt = "2027-01-01T00:00:00.000Z";
const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Fixed-width test double. Real serialization is verified separately with both official builds.
function render({ title, source, updatedAt }) {
  const slot = { type: "title", v: 1, title, source, updatedAt, pad: "" };
  const line = () => JSON.stringify(slot) + "\n";
  while (Buffer.byteLength(line()) > 256) slot.title = slot.title.slice(0, -1);
  slot.pad = " ".repeat(256 - Buffer.byteLength(line()));
  return line();
}

function fixture(title = "保留原名 synthetic", source = "user") {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "omp-archive-")));
  dirs.push(cwd);
  const file = join(cwd, name);
  const anchor = { sessionId: "startup", sessionFile: join(cwd, "startup"), cwd };
  const body = JSON.stringify({ type: "session", version: 3, id, cwd }) + "\n";
  const original = Buffer.from(render({ title, source: source || undefined, updatedAt }) + body);
  writeFileSync(file, original);
  const read = () => readFileSync(file);
  const digest = () => createHash("sha256").update(read()).digest("hex");
  const control = { busy: false, writes: [], active: true };
  const api = {
    MemorySessionStorage: class {
      writeTextSync() {}
      async updateSessionTitle(_, update) { this.value = render(update); }
      async readText() { return this.value; }
    },
    FileSessionStorage: class {
      claimSession(nativeId, path) {
        if (nativeId !== id || path !== file || control.busy) return null;
        control.busy = true;
        return () => { control.busy = false; };
      }
      async updateSessionTitle(path, update) {
        if (!control.busy || file !== path) throw new Error("no lease");
        const bytes = Buffer.concat([Buffer.from(render(update)), original.subarray(256)]);
        control.writes.push(bytes);
        if (control.write) return control.write(bytes, control.writes.length);
        writeFileSync(file, bytes);
      }
    },
  };
  const act = (action = "archive", hash = digest()) =>
    changeTitle({ name, action, digest: hash }, anchor, api, () => control.active);
  return { file, read, original, control, act, anchor };
}

describe.skipIf(process.platform === "win32")("optional native OMP title storage", () => {
  it.each([["", ""], ["保留原名", "user"], ["automatic", "auto"], ["title\nwith quotes \"", "user"]])(
    "changes only the title and restores exact bytes with source %s/%s", async (title, source) => {
      const { read, act, original, control } = fixture(title, source);
      await act("unarchive");
      await act();
      const archived = read();
      expect(archived.subarray(256)).toEqual(original.subarray(256));
      const slot = JSON.parse(archived.subarray(0, 256));
      expect(slot.title).toMatch(/^\[Lody archived [a-f0-9]{16}\]/u);
      expect(slot.title.endsWith(title)).toBe(true);
      expect(slot.updatedAt).toBe(updatedAt);
      expect(slot.source).toBe(source || undefined);
      await act();
      expect(read()).toEqual(archived);
      await act("unarchive");
      await act("unarchive");
      expect(read()).toEqual(original);
      expect(control.writes).toEqual([archived, original]);
      expect(control.busy).toBe(false);
    },
  );

  it.each(["[Lody archived unsupported] note", "[Lody archived 0000000000000000] user", "中".repeat(50)])(
    "refuses ambiguous markers and truncated updates without losing %s", async (title) => {
      const { read, act, original, control } = fixture(title);
      await expect(act()).rejects.toThrow();
      if (title.startsWith("[")) await expect(act("unarchive")).rejects.toThrow();
      expect(read()).toEqual(original);
      expect(control.writes).toEqual([]);
      expect(control.busy).toBe(false);
    },
  );

  it.each(["startup", "busy", "stale", "unavailable", "hardlink", "symlink", "cwd", "legacy", "noncanonical"])(
    "refuses %s and preserves the current bytes", async (reason) => {
      const { file, read, act, control, anchor } = fixture();
      if (reason === "startup") anchor.sessionId = id;
      if (reason === "busy") control.busy = true;
      if (reason === "unavailable") control.active = false;
      if (reason === "hardlink") linkSync(file, file + ".other");
      if (reason === "symlink") { renameSync(file, file + ".other"); symlinkSync(file + ".other", file); }
      if (reason === "cwd") anchor.cwd = tmpdir();
      if (reason === "legacy") writeFileSync(file, read().subarray(256));
      if (reason === "noncanonical") writeFileSync(file, read().toString().replace('"pad"', '"bad"'));
      const before = read();
      await expect(act("archive", reason === "stale" ? "0".repeat(64) : undefined)).rejects.toThrow();
      expect(read()).toEqual(before);
      expect(control.writes).toEqual([]);
      expect(control.busy).toBe(reason === "busy");
    },
  );

  it.each([0, 34, 57, 100, 255, 256, "readback"])("restores only its own partial or full write (%s)", async (at) => {
    const { file, read, act, original, control } = fixture();
    control.write = (next, attempt) => {
      if (attempt === 2) return writeFileSync(file, next);
      const cut = at === "readback" ? 41 : at;
      writeFileSync(file, Buffer.concat([next.subarray(0, cut), original.subarray(cut)]));
      if (at !== "readback") throw new Error("synthetic short write");
    };
    await expect(act()).rejects.toThrow();
    expect(read()).toEqual(original);
    expect(control.writes).toHaveLength(at === 0 ? 1 : 2);
    expect(control.busy).toBe(false);
  });

  it.each(["identity", "body", "unknown", "restore error", "restore ignored"])(
    "never reports success or retries after %s", async (reason) => {
      const { file, read, act, control } = fixture();
      control.write = (next, count) => {
        if (count > 1) {
          if (reason === "restore ignored") return;
          throw new Error("write failed");
        }
        if (reason === "identity") renameSync(file, file + ".old");
        const changed = Buffer.from(next);
        if (reason === "body") changed[260] = 0;
        if (reason === "unknown") changed[60] = 0;
        writeFileSync(file, changed);
        throw new Error("synthetic failure");
      };
      await expect(act()).rejects.toThrow();
      expect(control.busy).toBe(false);
      expect(control.writes).toHaveLength(reason.startsWith("restore") ? 2 : 1);
      if (reason === "body" || reason === "unknown") expect(read()[reason === "body" ? 260 : 60]).toBe(0);
      else expect(read()).toEqual(control.writes[0]);
    },
  );
});
