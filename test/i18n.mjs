/**
 * The bilingual message layer (Chinese source, English overlay; engine and
 * dictionary inversion adapted from alexeyfadeev's PR #26). What must hold:
 * - Chinese is the default, so an untouched install reads exactly as before;
 * - a string with no dictionary entry stays Chinese in both languages;
 * - interpolated messages are translated with their values substituted, which
 *   is the part most likely to break silently;
 * - switching language changes the wording without a reload;
 * - every dictionary entry keeps matching segment counts, so the pattern
 *   engine never silently skips a hand-edited entry;
 * - every t() call site has a dictionary entry (the extract checker) and no
 *   user-facing Chinese string bypasses t().
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readHostLanguage } from "../src/client/locale.js";
import {
  DEFAULT_LANGUAGE,
  EN_MESSAGES,
  LANGUAGES,
  LANGUAGE_LABELS,
  getLanguage,
  normalizeLanguage,
  setLanguage,
  subscribeLanguage,
  t
} from "../src/i18n/core.js";

// ── supported languages ────────────────────────────────────────────────────
assert.deepEqual(LANGUAGES, ["zh", "en"], "the plugin ships two languages");
assert.equal(DEFAULT_LANGUAGE, "zh", "Chinese is the source language and the default");
assert.deepEqual(Object.keys(LANGUAGE_LABELS).sort(), ["en", "zh"], "each language has a label for the combobox");

assert.equal(normalizeLanguage("zh"), "zh");
assert.equal(normalizeLanguage("en"), "en");
assert.equal(normalizeLanguage("fr"), DEFAULT_LANGUAGE, "unsupported stored values use the plugin default");
assert.equal(readHostLanguage({
  getSnapshot: () => ({ active: "ja" }),
  bind: () => () => "SSH Terminal"
}), "en", "the panel follows the host dictionary fallback for additional languages");
assert.equal(readHostLanguage({
  getLocale: () => ({ active: "zh-Hant" }),
  bind: () => () => "SSH 终端" // i18n-ignore: host dictionary probe
}), "zh");
assert.equal(normalizeLanguage(undefined), DEFAULT_LANGUAGE);
assert.equal(normalizeLanguage(null), DEFAULT_LANGUAGE);

// ── Chinese is a pass-through ──────────────────────────────────────────────
{
  setLanguage("zh");
  assert.equal(getLanguage(), "zh");
  const chinese = "删除会话日志";
  assert.equal(t(chinese), chinese, "the Chinese wording is what the source already says");
  assert.equal(t("PostgreSQL"), "PostgreSQL", "an unknown string is returned unchanged, never blank");
  assert.equal(t(""), "", "an empty string survives");
  assert.equal(t(undefined), undefined, "a non-string survives so a message is never blanked");
  assert.equal(t(42), 42);
}

// ── English lookup, exact and interpolated ─────────────────────────────────
{
  setLanguage("en");
  assert.equal(t("连接"), "Connect", "an exact dictionary entry translates");
  assert.equal(t("连接服务器"), "Connect to a server", "longer keys stay distinct");
  assert.equal(t("没有这一条"), "没有这一条", "a string without an entry stays Chinese instead of blanking");
  const translated = t("约 42 行");
  assert.equal(translated, "~ 42 rows", "interpolated values ride into the English form");
  assert.equal(t("删除所选（3）"), "Delete selected (3)", "full-width parentheses patterns match too");
  // Template keys keep their source escapes (`\n`, `\``, `\x1b`), while t()
  // receives the cooked text at runtime: multiline and code-fence messages
  // must translate, and captured values must not be unescaped themselves.
  const approval = t(
    "AI 请求在 10.0.0.5 上执行危险命令，已被执行策略（Standard）拦截：\n" +
    "rm -rf /tmp/example\n" +
    "风险类别：Delete files or directories\n" +
    "批准=本次执行；拒绝=命令不会运行。"
  );
  assert.equal(
    approval,
    "The AI asks to run a dangerous command on 10.0.0.5, blocked by the execution policy (Standard):\n" +
    "rm -rf /tmp/example\n" +
    "Risk category: Delete files or directories\n" +
    "Approve = run it once; reject = the command will not run.",
    "multiline template escapes match runtime text"
  );
  const escapedValue = t(
    "AI 请求在 h 上执行危险命令，已被执行策略（Standard）拦截：\n" +
    "printf 'a\\nb'\n" +
    "风险类别：X\n" +
    "批准=本次执行；拒绝=命令不会运行。"
  );
  assert.ok(escapedValue.includes("printf 'a\\nb'"), "captured values keep literal backslash sequences");
  const deletion = t("AI 请求删除 host 上的：\n/tmp/a\\nb\n批准后优先执行移入回收站的可逆删除；拒绝则不会删除任何内容。");
  assert.ok(deletion.startsWith("The AI asks to delete the following on host:\n/tmp/a\\nb\nApproving"));
  const blockedSql = t(
    "⚠️ 已拦截：policy\nSQL 未执行，请在数据库面板 SQL 编辑器粘贴执行：\n" +
    "```sql\nDROP TABLE example\n```\n" +
    "请勿重试/绕行，由人工执行。"
  );
  assert.ok(blockedSql.startsWith("⚠️ Blocked: policy\n"), "newline escapes match runtime text");
  assert.ok(blockedSql.includes("```sql\nDROP TABLE example\n```"), "escaped backticks match runtime backticks");
  const terminalGone = t("\r\n\u001b[31m[终端会话已失效：DSH 服务已重启或该连接已关闭。请到 设置 → SSH 资源 重新连接]\u001b[0m\r\n");
  assert.equal(
    terminalGone,
    "\r\n\u001b[31m[Terminal session is no longer valid: the DSH service restarted or the connection was closed. Reconnect from Settings → SSH Resources]\u001b[0m\r\n",
    "exact entries with raw control escapes match runtime text"
  );
  setLanguage("zh");
}

// ── switching notifies subscribers, values re-resolve ──────────────────────
{
  const seen = [];
  const unsubscribe = subscribeLanguage((language) => seen.push(language));
  setLanguage("en");
  assert.deepEqual(seen, ["en"], "subscribers hear the change");
  assert.equal(t("连接"), "Connect");
  setLanguage("zh");
  assert.deepEqual(seen, ["en", "zh"]);
  assert.equal(t("连接"), "连接");
  unsubscribe();
  setLanguage("en");
  assert.deepEqual(seen, ["en", "zh"], "an unsubscribed listener hears nothing more");
  setLanguage("zh");
}

// ── dictionary hygiene: every entry is pattern-compilable ──────────────────
{
  let entries = 0;
  for (const [zh, en] of Object.entries(EN_MESSAGES)) {
    const zhSegments = zh.split(/\$\{[^}]*\}/).length;
    const enSegments = en.split(/\$\{[^}]*\}/).length;
    assert.equal(enSegments, zhSegments, `segment count drift (dictionary is hand-edited): ${zh.slice(0, 50)}`);
    entries += 1;
  }
  assert.ok(entries > 500, `the dictionary is substantial (${entries} entries), not a stub`);
}

// ── every call site is covered, nothing bypasses t() ───────────────────────
{
  // fileURLToPath: on Windows, URL.pathname is "/D:/…" which node cannot
  // execute directly (found by alexeyfadeev in PR #28).
  const checker = fileURLToPath(new URL("../scripts/i18n-extract.mjs", import.meta.url));
  try {
    execFileSync(process.execPath, [checker, "--quiet"], { stdio: "pipe" });
  } catch (error) {
    const output = String(error.stderr ?? error.stdout ?? "");
    assert.fail(`i18n extract checker reports drift:\n${output.slice(0, 2000)}`);
  }
}

console.log("i18n: zh source default, en overlay, interpolation, switching, catalog hygiene, call-site coverage all passed");
