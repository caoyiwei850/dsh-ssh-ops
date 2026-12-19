import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import test from "node:test";
import SshOpsService from "../src/index.js";

test("every exported service method is installed with its original descriptor", async () => {
  const dir = new URL("../src/service/", import.meta.url);
  const groups = [];
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".js"))) {
    const exports = await import(new URL(file, dir));
    for (const [name, group] of Object.entries(exports)) {
      if (!name.endsWith("Methods")) continue;
      groups.push(name);
      for (const key of Reflect.ownKeys(group.prototype)) {
        if (key === "constructor") continue;
        assert.deepEqual(Object.getOwnPropertyDescriptor(SshOpsService.prototype, key),
          Object.getOwnPropertyDescriptor(group.prototype, key), name + "." + String(key));
      }
    }
  }
  assert.equal(groups.length, 12, "update the expected method group count when adding or removing modules");
});
