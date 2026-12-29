import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [mode, binary, requestedEntry, expected] = process.argv.slice(2);
const entry = requestedEntry
  ? resolve(requestedEntry)
  : fileURLToPath(new URL("../candidate/v2/dist/index.js", import.meta.url));
if (
  !binary ||
  !["smoke", "capability", "contract"].includes(mode) ||
  (expected !== undefined && (mode !== "capability" || expected !== "expect-blocked"))
) {
  console.error("Usage: <smoke|capability|contract> <omp> [installed entry] [expect-blocked]");
  process.exit(1);
}
function run(script, args) {
  const path = fileURLToPath(new URL("../.probe-dist/contract/v2/" + script + ".js", import.meta.url));
  const child = spawnSync(process.execPath, [path, ...args], { stdio: "inherit" });
  if (child.error || child.signal) process.exit(1);
  if (child.status !== 0) process.exit(child.status ?? 1);
}
if (mode === "contract") run("probe", ["--require-candidate", binary]);
run("capabilities", [binary, entry, mode === "smoke" ? "smoke" : (expected ?? "full")]);
