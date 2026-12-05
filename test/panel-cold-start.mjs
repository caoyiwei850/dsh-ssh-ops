import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

// Cold start with several servers open: only the pane on screen may attach a
// terminal. Every hidden pane used to keep its own XtermView mounted, so a page
// reload built N terminals and asked the host for N buffered histories at once
// — megabytes queued ahead of every other UI message on the shared WebSocket,
// which is the freeze reported over a tunnelled link.
test("a cold start attaches only the visible pane's terminal", async () => {
  const dir = mkdtempSync(join(process.cwd(), "node_modules", ".panel-cold-start-"));
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const previous = {
    navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator")
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  // The xterm addons are UMD bundles that assign themselves onto `self`.
  globalThis.self = dom.window;
  Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  // xterm's theme watcher subscribes to this; jsdom has no matchMedia.
  const media = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  dom.window.matchMedia = media;
  globalThis.matchMedia = media;
  // The terminal view fits itself from a ResizeObserver and the first paint's
  // rAF; jsdom has neither on the Node global.
  const animationFrame = (cb) => setTimeout(() => cb(Date.now()), 16);
  globalThis.requestAnimationFrame = animationFrame;
  globalThis.cancelAnimationFrame = (handle) => clearTimeout(handle);
  class StubResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver = StubResizeObserver;
  dom.window.ResizeObserver = StubResizeObserver;
  // jsdom ships no canvas backend and xterm needs one to measure glyphs.
  const context = new Proxy({}, {
    get(target, prop) {
      if (prop === "measureText") return (text) => ({ width: String(text).length * 8, actualBoundingBoxAscent: 10, actualBoundingBoxDescent: 3 });
      if (prop === "getImageData") return (x, y, w, h) => ({ data: new Uint8ClampedArray(Math.max(1, w * h * 4)) });
      if (prop === "createLinearGradient") return () => ({ addColorStop() {} });
      if (prop in target) return target[prop];
      return () => {};
    },
    set(target, prop, value) { target[prop] = value; return true; }
  });
  dom.window.HTMLCanvasElement.prototype.getContext = () => context;

  let root;
  try {
    const output = join(dir, "panel.cjs");
    await build({
      entryPoints: ["src/client/SshPanel.jsx"],
      outfile: output,
      bundle: true,
      platform: "node",
      format: "cjs",
      external: ["react"],
      logLevel: "silent"
    });
    const { SshPanel } = createRequire(import.meta.url)(output);
    const { createRoot } = await import("react-dom/client");

    let connections = [
      { connectionId: "c1", name: "one", host: "h1", port: 22, username: "root", connected: true, sessions: ["s1"] },
      { connectionId: "c2", name: "two", host: "h2", port: 22, username: "root", connected: true, sessions: ["s2"] },
      { connectionId: "c3", name: "three", host: "h3", port: 22, username: "root", connected: true, sessions: ["s3"] }
    ];
    // Streams that stay open and silent: the assertion is about how many
    // sessions were asked for, not about output.
    const attached = [];
    const writes = [];
    const pins = [];
    let completeFirstWrite;
    const firstWrite = new Promise((resolve) => { completeFirstWrite = resolve; });
    const api = {
      list: async () => ({ connections }),
      profileList: async () => ({ profiles: [] }),
      groupList: async () => ({ groups: [] }),
      batchTaskList: async () => ({ tasks: [] }),
      agentSettingsGet: async () => ({ features: null }),
      languageGet: async () => ({ language: "zh", autoApplySystemLanguage: true }),
      languageSave: async () => ({}),
      streamTerminal: async (sessionId) => { attached.push(sessionId); return null; },
      read: () => new Promise(() => {}),
      resize: async () => ({}),
      write: (sessionId, data) => {
        writes.push([sessionId, data]);
        return writes.length === 1 ? firstWrite : Promise.resolve();
      },
      execPolicyGet: async () => ({ policy: null }),
      selectConnection: async (input) => {
        if (typeof input === "object") pins.push(input);
        return {};
      }
    };

    await act(async () => {
      root = createRoot(document.getElementById("root"));
      root.render(React.createElement(SshPanel, { api, credentials: undefined, conversationId: "chat-a" }));
    });
    // refreshConnections() resolves on a microtask; adoption follows it.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

    assert.equal(attached.length, 1, `exactly one session may be streamed on a cold start, got ${attached.join(",")}`);
    assert.deepEqual(attached, ["s1"], "the first pane's active server is the one that attaches");
    assert.equal(document.querySelectorAll(".xterm").length, 1, "only one terminal is built");

    // Switching server tabs moves the terminal, it does not stack a second one.
    const secondTab = [...document.querySelectorAll("button")].find((button) => button.textContent === "two");
    assert.ok(secondTab, "the second server's tab is rendered");
    const input = document.querySelector(".xterm-helper-textarea");
    for (const data of ["first", "queued"]) {
      const paste = new dom.window.Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(paste, "clipboardData", { value: { getData: () => data } });
      input.dispatchEvent(paste);
    }
    assert.deepEqual(writes, [["s1", "first"]], "the second write waits for the first");
    await act(async () => { secondTab.click(); });
    await act(async () => { completeFirstWrite(); });
    assert.deepEqual(writes, [["s1", "first"], ["s1", "queued"]], "queued input survives switching servers");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

    assert.equal(attached.length, 2, "the newly selected server attaches on demand");
    assert.deepEqual(attached, ["s1", "s2"]);
    assert.equal(document.querySelectorAll(".xterm").length, 1, "the previous pane's terminal is unmounted, not duplicated");
    const button = (name) => [...document.querySelectorAll("button")].find((item) => item.textContent === name || item.getAttribute("aria-label") === name);
    const pinDescription = (name) => document.getElementById(button(name).getAttribute("aria-describedby")).textContent;
    assert.equal(button("将当前服务器固定到对话").nextElementSibling, button("终端外观"), "pin sits beside the palette");
    assert.match(pinDescription("将当前服务器固定到对话"), /切换终端标签/);
    await act(async () => button("将当前服务器固定到对话").click());
    assert.deepEqual(pins, [{ connectionId: "c2", conversationId: "chat-a" }]);
    assert.equal(button("取消固定目标").getAttribute("aria-pressed"), "true");
    assert.equal(button("取消固定目标").querySelector("svg").getAttribute("fill"), "currentColor");
    assert.equal(pinDescription("取消固定目标"), "此对话的 Agent 目标：two");
    await act(async () => button("one").click());
    assert.match(document.body.textContent, /此对话的 Agent 目标：two/);
    assert.equal(button("管理对话固定目标").getAttribute("aria-pressed"), "false");
    assert.equal(button("管理对话固定目标").querySelector("svg").getAttribute("fill"), "none");
    assert.equal(pinDescription("管理对话固定目标"), "此对话的 Agent 目标：two");
    await act(async () => button("管理对话固定目标").click());
    assert.equal(button("管理对话固定目标").hasAttribute("aria-describedby"), false);
    await act(async () => button("将当前服务器固定到对话").click());
    assert.deepEqual(pins.at(-1), { connectionId: "c1", conversationId: "chat-a" }, "changing the pin does not clear it first");
    await act(async () => button("取消固定目标").click());
    assert.deepEqual(pins.at(-1), { connectionId: null, conversationId: "chat-a" });
    connections = [];
    await act(async () => {
      root.render(React.createElement(SshPanel, { key: "offline", api, conversationId: "chat-b" }));
    });
    assert.equal(pinDescription("将当前服务器固定到对话"), "连接服务器后即可固定。");
    assert.equal(button("文件").disabled, false, "the transfer center is reachable without a connection");
    await act(async () => button("文件").click());
    const summary = [...document.querySelectorAll("summary")].find((item) => item.textContent === "传输");
    await act(async () => summary.click());
    assert.equal(summary.parentElement.open, true);
    assert.equal(button("上传文件"), undefined, "offline transfer menu only exposes tasks");
    await act(async () => button("传输任务").click());
    assert.equal(summary.parentElement.open, false);
    assert.match(document.querySelector('section[aria-label="传输任务"]').textContent, /暂无传输任务/);
  } finally {
    if (root) await act(async () => root.unmount());
    dom.window.close();
    rmSync(dir, { recursive: true, force: true });
    delete globalThis.window; delete globalThis.document;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT; delete globalThis.matchMedia; delete globalThis.self;
    delete globalThis.requestAnimationFrame; delete globalThis.cancelAnimationFrame; delete globalThis.ResizeObserver;
    if (previous.navigator) Object.defineProperty(globalThis, "navigator", previous.navigator);
  }
});
