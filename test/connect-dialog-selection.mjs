import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

const temp = mkdtempSync(join(process.cwd(), "node_modules", ".ssh-connect-"));
const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/" });
globalThis.window = dom.window;
globalThis.document = window.document;
Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: window.localStorage });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let root;
try {
  const bundle = join(temp, "dialog.cjs");
  await build({ entryPoints: ["src/client/panel/ConnectDialog.jsx"], outfile: bundle, bundle: true, platform: "node", format: "cjs", external: ["react"] });
  const { ConnectDialog } = createRequire(import.meta.url)(bundle);
  const { createRoot } = await import("react-dom/client");
  const calls = [];
  const api = {
    profileList: async () => ({ profiles: ["alpha", "beta"].map(name => ({ name, profileId: name, host: name, port: 22, username: "tester" })) }),
    profileConnect: async args => { calls.push(args); throw new Error("deliberate stop before SSH"); }
  };
  await act(async () => {
    root = createRoot(document.getElementById("root"));
    root.render(React.createElement(ConnectDialog, { api, onClose: () => assert.fail("unexpected close") }));
  });
  const button = name => [...document.querySelectorAll("button")].find(b => b.textContent.includes(name));
  const click = el => act(async () => el.click());
  await click([...document.querySelectorAll("div")].find(d => d.textContent === "alpha"));
  assert.ok(button("连接并打开"));
  const search = document.querySelector('input[type="search"]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(search, "beta");
    search.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  assert.equal(button("连接并打开"), undefined);
  await click(document.querySelector(".dsh-ssh-ops-connect-quick"));
  assert.deepEqual(calls.map(c => c.profileId), ["beta"]);
  await click(button("高级连接选项"));
  await click(button("ProxyJump"));
  await click(button("添加跳板"));
  await click(button("临时连接"));
  assert.equal(button("添加跳板")?.parentElement.querySelectorAll("select").length, 0);
  await click(button("已保存的服务器"));
  assert.equal(button("添加跳板").parentElement.querySelectorAll("select").length, 1);
} finally {
  if (root) await act(async () => root.unmount());
  dom.window.close();
  rmSync(temp, { recursive: true, force: true });
}
