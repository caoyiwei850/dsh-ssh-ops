/** Run test/*.mjs by default, or forward explicit test paths to Node. */
import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
// Keep option values out of the positional paths. Falling back to Node's
// default discovery would also start the standalone test-sshd.mjs server.
const valueOptions = [
  "test-concurrency", "test-name-pattern", "test-skip-pattern", "test-timeout",
  "test-reporter", "test-reporter-destination", "test-shard", "test-isolation",
  "test-coverage-include", "test-coverage-exclude", "test-coverage-lines",
  "test-coverage-branches", "test-coverage-functions", "test-rerun-failures",
  "import", "loader", "conditions", "env-file", "inspect-port"
];
const { positionals } = parseArgs({
  args,
  strict: false,
  options: {
    ...Object.fromEntries(valueOptions.map((name) => [name, { type: "string", multiple: true }])),
    require: { type: "string", multiple: true, short: "r" }
  }
});
if (!positionals.length) {
  const files = readdirSync(resolve(root, "test"), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".mjs"))
    .map((entry) => `test/${entry.name}`).sort();
  if (!files.length) throw new Error("No test/*.mjs suites found");
  args.push(...files);
}
const result = spawnSync(process.execPath, ["--test", ...args], { cwd: root, stdio: "inherit" });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
