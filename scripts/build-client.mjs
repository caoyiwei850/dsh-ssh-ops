/**
 * Build the client face as a CJS bundle with react external; xterm, the fit
 * addon and zod are inlined so the browser module table needs no extra row.
 * Then wrap the output into the window.__ModuleLoader__.load({ id, factory })
 * contract.
 */
import { build } from "esbuild";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cjsOut = resolve(rootDir, "lib/client.cjs");
const clientOut = resolve(rootDir, "lib/client.js");

// The settings page shows the package version; inject it as a constant so
// the bundle never carries the whole manifest.
const manifest = JSON.parse(readFileSync(resolve(rootDir, "package.json"), "utf8"));

const worker = await build({
  entryPoints: [resolve(rootDir, "src/client/terminal-display/highlight-worker.js")],
  bundle: true, write: false, platform: "browser", format: "iife", target: "es2022", minify: true
});

await build({
  entryPoints: [resolve(rootDir, "src/client/index.jsx")],
  outfile: cjsOut,
  format: "cjs",
  platform: "browser",
  target: "es2022",
  bundle: true,
  sourcemap: false,
  // Whitespace + syntax minification cuts ~22% of the browser parse payload
  // (1.9 MB -> 1.5 MB). Identifiers are deliberately NOT mangled: releases
  // ship without source maps, so readable names in user-reported stack
  // traces are worth the extra ~250 KB.
  minifyWhitespace: true,
  minifySyntax: true,
  define: { __DSH_SSH_OPS_VERSION__: JSON.stringify(manifest.version), __DSH_HIGHLIGHT_WORKER_SOURCE__: JSON.stringify(worker.outputFiles[0].text) },
  // xterm/zod are inlined; react stays external (resolved by the host page
  // through the ModuleLoader seed table).
  external: ["react", "react/*", "@deepseek-ai/*"],
  logLevel: "info"
});

const raw = readFileSync(cjsOut, "utf8");
const indented = raw.split("\n").map((line) => {
  const normalized = line.trimEnd();
  return normalized ? "\t\t" + normalized : "";
}).join("\n");
const wrapped =
  "window.__ModuleLoader__.load({\n\tid: \"dsh-ssh-ops\",\n\tfactory: (require) => {\n\t\tvar module = { exports: {} };\n\t\tvar exports = module.exports;\n" +
  indented +
  "\n\t\treturn module.exports;\n\t}\n});\n";
writeFileSync(clientOut, wrapped, "utf8");
rmSync(cjsOut, { force: true });
console.log("build-client: wrote " + clientOut + " (" + wrapped.length + " bytes)");
