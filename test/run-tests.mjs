import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("runner distinguishes Node option values from explicit suites", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ssh-test-runner-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["scripts", "test"]) mkdirSync(join(root, dir));
  copyFileSync(new URL("../scripts/run-tests.mjs", import.meta.url), join(root, "scripts/run-tests.mjs"));
  writeFileSync(join(root, "test-sshd.mjs"), 'throw Error("unexpected default discovery")');
  for (const name of ["first", "second"]) {
    writeFileSync(join(root, "test", name + ".mjs"), `console.log("ran-${name}")`);
  }
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  function run(...args) {
    const result = spawnSync(process.execPath, ["scripts/run-tests.mjs", ...args], {
      cwd: root, env, encoding: "utf8", timeout: 15000
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /ran-first/);
    return result.stdout;
  }
  for (const args of [[], ["--test-concurrency", "2"], ["--test-concurrency=2"]]) {
    assert.match(run(...args), /ran-second/);
  }
  assert.doesNotMatch(run("--test-concurrency", "2", "test/first.mjs"), /ran-second/);
});
