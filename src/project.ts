import { constants } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { LodyWorktreeProject } from "acp-extension-core";
import { z } from "zod";
import { defaultSessionName, readOwnedText, verifyProjectHeader } from "./history.js";

export const projectSupported = !!process.getuid && !!constants.O_NOFOLLOW && !!constants.O_NONBLOCK;
const project = z.strictObject({
  version: z.literal(1), originProjectPath: z.string().refine(isAbsolute),
}) satisfies z.ZodType<LodyWorktreeProject>;

type Selection = { sessionId?: string; sessionFile?: string };
export type ProjectBinding = { verify(state: Selection): Promise<void> };

function invalid(): never {
  throw new Error("OMP could not verify the worktree project");
}

export function requestedProject(lody: unknown): string | undefined {
  if (!lody || typeof lody !== "object" || !("worktreeProject" in lody)) return;
  const parsed = project.safeParse(lody.worktreeProject);
  if (!projectSupported || !parsed.success) invalid();
  return parsed.data.originProjectPath;
}

async function directory(path: string) {
  const stat = await lstat(path, { bigint: true });
  if (!stat.isDirectory() || await realpath(path) !== path) invalid();
  return { path, dev: stat.dev, ino: stat.ino };
}

async function pointer(file: string, prefix = ""): Promise<string> {
  const value = (await readOwnedText(file, 8192)).replace(/\r?\n$/u, "");
  if (!value.startsWith(prefix) || value.length === prefix.length || /[\n\r\0]/u.test(value)) invalid();
  const raw = value.slice(prefix.length);
  const path = resolve(dirname(file), raw);
  if (await realpath(isAbsolute(raw) ? raw : dirname(file) + "/" + raw) !== path ||
    await realpath(path) !== path) invalid();
  return path;
}

async function verifyHead(dir: string): Promise<void> {
  const value = (await readOwnedText(join(dir, "HEAD"), 8192)).replace(/\r?\n$/u, "");
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(value)) return;
  if (!value.startsWith("ref: refs/") || value.endsWith(".") || value.includes("..") ||
    value.includes("@{") || /[\x00-\x20\x7f~^:?*\\\[]/u.test(value.slice(5)) ||
    value.slice(5).split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".lock"))) invalid();
}

// OMP's worktreeFamily groups the same relative folder in all registered checkouts.
// Match both directions of Git's registration, without running any project commands.
async function checkout(path: string) {
  for (let root = path; ; root = dirname(root)) {
    const marker = join(root, ".git");
    const stat = await lstat(marker).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") invalid();
    });
    if (!stat) {
      if (root === dirname(root)) invalid();
      continue;
    }
    let common = marker;
    if (stat.isFile()) {
      const admin = await pointer(marker, "gitdir: ");
      if (basename(dirname(admin)) !== "worktrees") invalid();
      common = dirname(dirname(admin));
      if (await pointer(join(admin, "commondir")) !== common ||
        await pointer(join(admin, "gitdir")) !== marker) invalid();
      await verifyHead(admin);
    } else if (!stat.isDirectory()) invalid();
    const identity = await directory(common);
    await verifyHead(common);
    if (!(await lstat(join(common, "objects"))).isDirectory() ||
      !(await lstat(join(common, "refs"))).isDirectory()) invalid();
    return { common: identity, prefix: relative(root, path) };
  }
}

async function family(cwd: string, origin: string) {
  if (!isAbsolute(cwd) || resolve(cwd) !== cwd || resolve(origin) !== origin) invalid();
  const actual = await directory(await realpath(cwd));
  const project = await directory(await realpath(origin));
  if (actual.path === project.path) return { actual, project };
  const repo = await checkout(actual.path);
  if (!isDeepStrictEqual(repo, await checkout(project.path))) invalid();
  return { actual, project, repo };
}

// Match OMP's managed directory names only as a check on the native selection.
// Their encoding is lossy. Never open a journal by constructing one of these paths.
async function managed(dir: string, cwd: string): Promise<boolean> {
  if (basename(dirname(dir)) !== "sessions") return false;
  const name = basename(dir);
  const encode = (path: string) => path.replace(/[/\\:]/gu, "-");
  if (name === "--" + encode(cwd.slice(1)) + "--") return true;
  for (const [root, prefix] of [[tmpdir(), "-tmp"], [homedir(), "-"]]) {
    const part = relative(await realpath(root), cwd);
    if (part.startsWith("..") || isAbsolute(part)) continue;
    if (!part) return name === prefix;
    return name === (prefix === "-" ? "-" : "-tmp-") + encode(part);
  }
  return false;
}

function journal(file: string | undefined, dir: string): string {
  if (!file || !isAbsolute(file) || resolve(file) !== file || dirname(file) !== dir) invalid();
  return defaultSessionName.exec(basename(file))?.[1] ?? invalid();
}

/** Only the pristine native process or its first ordinary new_session can supply this path. */
export function nativeDirectory({ sessionId, sessionFile }: Selection): string | undefined {
  if (!sessionId || !sessionFile || !isAbsolute(sessionFile) || resolve(sessionFile) !== sessionFile ||
    defaultSessionName.exec(basename(sessionFile))?.[1] !== sessionId) return;
  return dirname(sessionFile);
}

export async function bindProject(cwd: string, origin: string, anchor: Selection,
  source: string | undefined, pristine: boolean, trusted: string | undefined): Promise<ProjectBinding> {
  try {
    const proof = await family(cwd, origin);
    if (!trusted || !anchor.sessionFile || dirname(anchor.sessionFile) !== trusted) invalid();
    const dir = await directory(trusted);
    if (journal(anchor.sessionFile, dir.path) !== anchor.sessionId || !await managed(dir.path, proof.actual.path)) invalid();
    // A fresh OMP process can reserve a path without writing any header yet.
    if (!pristine && anchor.sessionFile !== source) await verifyProjectHeader(anchor.sessionFile, anchor.sessionId, proof.actual.path);
    if (source) await verifyProjectHeader(source, journal(source, dir.path), proof.actual.path);
    return {
      async verify({ sessionFile, sessionId }) {
        try {
          if (!sessionFile || !sessionId || (!source && anchor.sessionId === sessionId) ||
            journal(sessionFile, dir.path) !== sessionId ||
            !isDeepStrictEqual(dir, await directory(dir.path)) ||
            !isDeepStrictEqual(proof, await family(cwd, origin))) invalid();
          await verifyProjectHeader(sessionFile, sessionId, proof.actual.path);
        } catch { invalid(); }
      },
    };
  } catch { invalid(); }
}
