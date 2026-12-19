/**
 * Discover and run all `test/*.mjs` suites with `node --test`.
 * Passing explicit file/flag arguments forwards them straight to `node --test`.
 */
import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const extraArgs = process.argv.slice(2);
const hasTarget = extraArgs.some((arg) => !arg.startsWith("-"));
const targets = hasTarget
  ? []
  : readdirSync(resolve(root, "test"))
      .filter((name) => name.endsWith(".mjs"))
      .sort()
      .map((name) => `test/${name}`);

const result = spawnSync(process.execPath, ["--test", ...extraArgs, ...targets], {
  cwd: root,
  stdio: "inherit"
});

process.exit(result.status ?? 1);
