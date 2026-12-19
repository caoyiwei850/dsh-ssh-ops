// Source text of the whole SshOpsService host half. The service is authored
// across src/index.js and the method modules in src/service/ (installed by
// applyMixins), so wiring-contract tests match against all of them at once.
import { readFileSync, readdirSync } from "node:fs";

export function readHostServiceSource() {
  const serviceDir = new URL("../../src/service/", import.meta.url);
  const files = [new URL("../../src/index.js", import.meta.url)];
  for (const name of readdirSync(serviceDir).sort()) {
    if (name.endsWith(".js")) files.push(new URL(name, serviceDir));
  }
  return files.map((file) => readFileSync(file, "utf8")).join("\n");
}
