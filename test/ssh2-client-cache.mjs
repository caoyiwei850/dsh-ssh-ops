// Regression guard for the "Client is not a constructor" failure after plugin
// hot-reload (DSH 0.4.0-rc.2 + dsh-ssh-ops 0.4.20, Node 24 host).
//
// Two layers:
//  1. Structural: neither the source nor the shipped host bundle may import
//     ssh2 through a static ESM import. Node's ESM->CJS translator statically
//     preparses ssh2's index.js and caches unloaded placeholders for its
//     require()d files; a hot-reload eviction that removes the UTF-8 ESM job
//     and require.cache entries cannot clear the CJS loader's private resolve
//     cache, so re-evaluating ssh2 yields an empty circular-require proxy for
//     Client (`{}`) and `new Client()` throws TypeError.
//  2. Recovery: if ssh2's CJS entry is already an unloaded placeholder when
//     shared.js loads (the state left by an earlier ESM import + eviction),
//     loading shared.js must drop ssh2's require.cache entries, require it
//     again and expose a constructible Client.
//
// lib/ is a build output and never committed, so a fresh clone regenerates it
// here on demand — `npm test` passes without a prior manual `npm run build`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";

const ROOT = new URL("..", import.meta.url);
const SRC = new URL("../src/service/shared.js", import.meta.url);
const LIB = new URL("../lib/index.js", import.meta.url);

if (!existsSync(LIB)) {
  execFileSync(process.execPath, ["scripts/build-host.mjs"], { cwd: ROOT, stdio: "inherit" });
}

// Static ssh2 imports — a regression here re-enters Node's ESM->CJS preparse.
// Matches `import ssh2 from "ssh2"`, named/namespace imports and side-effect
// `import "ssh2"`; dynamic `await import("ssh2")` (not used by this plugin)
// would not match.
const STATIC_SSH2_IMPORT = /^\s*import\s+(?:[^'"]*\bfrom\s+)?["']ssh2["']/m;

// ── 1. structural lock ──────────────────────────────────────────────────────
for (const [label, url] of [["src/service/shared.js", SRC], ["lib/index.js", LIB]]) {
  const text = readFileSync(url, "utf8");
  const hit = text.match(STATIC_SSH2_IMPORT);
  assert.equal(hit, null, `${label}: static ssh2 ESM import crept back in: ${hit?.[0]}`);
  // esbuild renames the local `require` binding (for example `require2`) in
  // lib/index.js, so accept any numeric suffix.
  assert.match(text, /\brequire\d*\("ssh2"\)/, `${label}: ssh2 must be loaded through CommonJS require`);
}

// ── 2. recovery from an unloaded placeholder in require.cache ───────────────
const require = createRequire(import.meta.url);
const resolved = require.resolve("ssh2");
// Node's CJS loader returns an empty circular-require proxy for an unloaded
// cache entry; this mirrors the placeholder an earlier ESM preparse leaves
// behind. Plain object works because _load only consults loaded/exports here.
require.cache[resolved] = {
  id: resolved,
  filename: resolved,
  loaded: false,
  exports: {},
  children: [],
  paths: []
};

const { Client } = await import("../src/service/shared.js");
assert.equal(typeof Client, "function", "Client must recover from the poisoned ssh2 cache");
const client = new Client();
assert.ok(client instanceof Client);
assert.equal(typeof client.connect, "function");
