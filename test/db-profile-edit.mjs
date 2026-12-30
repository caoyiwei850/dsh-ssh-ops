import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

// Exercise the real component and RPC boundary with a host that cannot show prompt().
test("saved database editor opens and updates without reconnecting or replacing a blank password", async () => {
  const dir = mkdtempSync(join(process.cwd(), "node_modules", ".db-edit-test-"));
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/" });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.prompt = () => null;
  let root;
  try {
    const output = join(dir, "component.cjs");
    await build({ entryPoints: ["src/client/SshDatabase.jsx"], outfile: output, bundle: true, platform: "node", format: "cjs", external: ["react"], logLevel: "silent" });
    const { SshDatabase } = createRequire(import.meta.url)(output);
    const { createRoot } = await import("react-dom/client");
    const profile = { dbProfileId: "11111111-1111-4111-8111-111111111111", name: "example", type: "postgresql", host: "db.example", port: 5432, database: "mydb", username: "user", ssl: "preferred", sshProfileId: null, queryTimeoutMs: 60000, connected: false };
    let saved;
    let connects = 0;
    const api = {
      dbListConnections: async () => ({ connections: [] }),
      dbProfileList: async () => ({ profiles: [profile] }),
      profileList: async () => ({ profiles: [] }),
      dbProfileSave: async (payload) => { saved = payload; return { profile }; },
      dbProfileConnect: async () => { connects++; return {}; }
    };
    await act(async () => { root = createRoot(document.getElementById("root")); root.render(React.createElement(SshDatabase, { api })); });
    const edit = [...document.querySelectorAll("button")].find((button) => button.textContent === "✎");
    assert.ok(edit);
    await act(async () => edit.click());
    assert.match(document.querySelector("form")?.textContent ?? "", /编辑数据库连接/);
    const host = document.querySelector('input[placeholder="数据库地址"]');
    assert.equal(host.value, "db.example");
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(host, "new.example");
      host.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    const form = document.querySelector("form");
    await act(async () => form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
    assert.equal(saved.dbProfileId, profile.dbProfileId);
    assert.equal(saved.host, "new.example");
    assert.equal(saved.queryTimeoutMs, profile.queryTimeoutMs);
    assert.equal(saved.password, undefined);
    assert.equal(saved.readOnly, false);
    assert.equal(connects, 0);
    assert.equal(document.querySelector("form"), null);
    const button = text => [...document.querySelectorAll("button")].find(b => b.textContent === text);
    await act(async () => button("＋").click());
    assert.equal(document.querySelector('form input[type="checkbox"]').checked, true);
    api.dbAudit = async () => ({ days: 30, entries: [
      { source: "AI", action: "execute", status: "blocked", error: "db-once-batch", sql: "UPDATE ?", at: 1, target: "testdb", conversation: "chat" }
    ] });
    await act(async () => button("操作日志").click());
    assert.match(document.querySelector("section").textContent, /已拦截.*UPDATE/);
    assert.match(document.querySelector("section").textContent, /一次授权仅允许一条/);
    await act(async () => button("查看此对话记录").click());
    await act(async () => button("返回").click());
    await act(async () => button("操作日志").click());
    assert.equal(document.querySelector("section select").value, "chat");
    const downloads = [];
    const createUrl = URL.createObjectURL;
    try {
      URL.createObjectURL = blob => { downloads.push(blob); return createUrl(blob); };
      window.HTMLAnchorElement.prototype.click = () => {};
      await act(async () => button("导出 CSV").click());
      await act(async () => button("导出 JSON").click());
      assert.match(await downloads[0].text(), /testdb/);
      assert.equal(JSON.parse(await downloads[1].text())[0].sql, "UPDATE ?");
    } finally { URL.createObjectURL = createUrl; }
    await act(async () => button("返回").click());
    assert.ok(document.querySelector("form"));
    const c = { ...profile, name: "active", environment: "production", readOnly: true, dbConnectionId: "db-panel" };
    api.dbListConnections = async () => ({ connections: [c] });
    api.dbListTables = async () => ({ tables: [] });
    const calls = [];
    api.dbSetMode = async (...args) => { calls.push(args); c.readOnly = false; };
    api.dbBind = async id => { calls.push(id); c.bound = true; };
    await act(async () => root.render(React.createElement(SshDatabase, { key: "panel", api, conversationId: "chat" })));
    const name = [...document.querySelectorAll("div")].find(d => d.textContent.endsWith("只读 · active"));
    await act(async () => name.click());
    const grant = document.querySelector('select[aria-label="写入授权"]');
    assert.ok(grant);
    window.confirm = () => true;
    await act(async () => {
      grant.value = "5";
      grant.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    await act(async () => button("绑定当前对话").click());
    assert.deepEqual(calls, [["db-panel", false, "5"], "db-panel"]);
    assert.ok(button("解除绑定"));
    assert.ok(button("读写 · 切换为只读"));
    const inputText = async (field, value) => act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set.call(field, value);
      field.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    const query = [];
    api.dbQuery = async (_id, sql) => {
      query.push(sql);
      return { columns: ["n"], rows: [{ n: 12 }, { n: 3 }], rowCount: 2 };
    };
    const editor = document.querySelector('textarea[aria-label="SQL"]');
    await inputText(editor, "SELECT 'hidden_value'; DELETE FROM items");
    await act(async () => {
      editor.setSelectionRange(0, 21);
      editor.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    });
    assert.deepEqual(query, ["SELECT 'hidden_value'"]);
    assert.doesNotMatch(JSON.stringify(window.localStorage), /hidden_value/);
    assert.match(JSON.stringify(window.localStorage), /SELECT/);
    await act(async () => document.querySelector("th button").click());
    assert.equal(document.querySelector("td").textContent, "3");
    await inputText(document.querySelector('input[placeholder="搜索当前结果"]'), "12");
    assert.equal(document.querySelectorAll("td").length, 1);
    await act(async () => document.querySelector('button[title="新查询"]').click());
    assert.equal(document.querySelectorAll("textarea").length, 2);
    await act(async () => button("SQL 1").click());
    assert.match(editor.value, /hidden_value/);
    await act(async () => button("收藏 SQL").click());
    await inputText(document.querySelector('input[placeholder="名称"]'), "Demo");
    await act(async () => button("保存原文到本机").click());
    assert.match(JSON.stringify(window.localStorage), /Demo/);
    await act(async () => button("清空历史").click());
    assert.equal(JSON.parse(window.localStorage.getItem("dsh-ssh-ops:db-history:postgresql:db.example:5432:mydb:user")).length, 0);
    await inputText(editor, "select * from demo where name='from here'");
    await act(async () => button("格式化").click());
    const formatted = editor.value;
    assert.equal(formatted, "SELECT *\nFROM demo\nWHERE name='from here'");
    await act(async () => button("格式化").click());
    assert.equal(editor.value, formatted);
    await inputText(editor, "select 1 -- comment");
    await act(async () => button("格式化").click());
    assert.match(document.body.textContent, /已跳过格式化/);
    await inputText(editor, "DELETE FROM demo");
    api.dbExecute = async () => { throw Object.assign(new Error("confirmation"), { code: "db-confirm" }); };
    window.confirm = () => false;
    await act(async () => editor.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })));
    assert.equal(JSON.parse(window.localStorage.getItem("dsh-ssh-ops:db-history:postgresql:db.example:5432:mydb:user")).length, 0);
    const noConfirm = () => { throw new Error("unexpected confirmation"); };
    window.confirm = noConfirm;
    const mode = [...document.querySelectorAll("select")].find(el => el.value === "masked");
    for (const value of ["off", "masked"]) {
      await act(async () => { mode.value = value; mode.dispatchEvent(new window.Event("change", { bubbles: true })); });
      assert.equal(mode.value, value);
    }
    c.once = true;
    let refreshes = 0;
    api.dbListConnections = async () => { refreshes++; return { connections: [{ ...c, once: false, readOnly: true }] }; };
    api.dbExecute = async () => { throw new Error("write failed"); };
    await act(async () => editor.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })));
    assert.ok(refreshes > 0);
    assert.ok(document.querySelector('select[aria-label="写入授权"]'));
    assert.match(document.body.textContent, /write failed/);
  } finally {
    if (root) await act(async () => root.unmount());
    dom.window.close();
    rmSync(dir, { recursive: true, force: true });
    delete globalThis.window; delete globalThis.document; delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    if (previousNavigator) Object.defineProperty(globalThis, "navigator", previousNavigator);
    else delete globalThis.navigator;
  }
});
