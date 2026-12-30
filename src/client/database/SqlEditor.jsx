import * as React from "react";
import { t } from "../../i18n/core.js";
import { dbStyles as s } from "./styles.js";

const keywords = "SELECT DISTINCT FROM JOIN LEFT RIGHT INNER OUTER ON WHERE AND OR NOT GROUP BY ORDER DESC ASC HAVING LIMIT OFFSET UNION ALL INSERT INTO VALUES UPDATE SET DELETE AS NULL IS LIKE IN BETWEEN CASE WHEN THEN ELSE END COUNT SUM AVG MIN MAX WITH CREATE ALTER TABLE SHOW EXPLAIN RETURNING".split(" ");
const tokens = /--[^\n]*|#[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|\\.|[^'\\])*'?|"(?:""|\\.|[^"\\])*"?|`(?:``|[^`])*`|[a-zA-Z_][\w$]*|\d+(?:\.\d+)?|\s+|./g;
const clauses = new Set("FROM JOIN WHERE GROUP ORDER HAVING LIMIT OFFSET UNION RETURNING VALUES SET".split(" "));

function format(sql) {
  // Preserve quoted text, comments and parameter bindings verbatim.
  if (/\$[\w]*\$|\[|\\|--|#|\/\*/.test(sql)) return null;
  const parts = sql.match(tokens) ?? [];
  return parts.map((part, i) => {
    if (/^\s+$/.test(part) && clauses.has(parts[i + 1]?.toUpperCase())) return "";
    const word = part.toUpperCase();
    if (!keywords.includes(word)) return part;
    return clauses.has(word) ? "\n" + word : word;
  }).join("").trim();
}

export function SqlEditor({ editorRef, value, set, tables, favorites, save }) {
  const layer = React.useRef(null);
  const [skipped, setSkipped] = React.useState(false);
  const [prefix, setPrefix] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const [name, setName] = React.useState("");
  const [group, setGroup] = React.useState("");
  const [chosen, setChosen] = React.useState("");
  const options = prefix ? [...keywords, ...tables].filter(k => k.toLowerCase().startsWith(prefix.toLowerCase()) && k.toLowerCase() !== prefix.toLowerCase()).slice(0, 8) : [];
  const insert = word => {
    const el = editorRef.current;
    if (!el || el.selectionStart < prefix.length) return;
    el.setRangeText(word, el.selectionStart - prefix.length, el.selectionStart, "end");
    set(el.value); setPrefix(""); el.focus();
  };
  /** @type {React.CSSProperties} */
  const style = { ...s.sqlEditor, margin: 0, height: "100%", minHeight: 0, whiteSpace: "pre", overflow: "auto", resize: "none", tabSize: 2 };
  const highlight = value.length < 30000;
  return <>
    <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
      <button style={s.btnSecondary} onClick={() => {
        const formatted = format(value);
        setSkipped(formatted === null);
        if (formatted !== null) set(formatted);
      }}>{t("格式化")}</button>
      {skipped && <small role="status">{t("含注释、转义或特殊引用，已跳过格式化")}</small>}
      <button style={s.btnSecondary} onClick={() => setSaving(!saving)}>{t("收藏 SQL")}</button>
      {!!favorites.length && <select style={{ maxWidth: 180 }} value={chosen} onChange={e => {
        setChosen(e.target.value);
        if (e.target.value) set(favorites[Number(e.target.value)].sql);
      }}>
        <option value="">{t("常用 SQL")}</option>
        {favorites.map((f, i) => <option value={i} key={i}>{f.group} / {f.name}</option>)}
      </select>}
      {chosen && <button style={s.btnSecondary} onClick={() => {
        if (window.confirm(t("删除此收藏？"))) { save(favorites.filter((_, i) => i !== Number(chosen))); setChosen(""); }
      }}>{t("删除")}</button>}
    </div>
    {saving && <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
      <input placeholder={t("分组")} value={group} onChange={e => setGroup(e.target.value)} />
      <input placeholder={t("名称")} value={name} onChange={e => setName(e.target.value)} />
      <button disabled={!name.trim() || !value.trim()} style={s.btnSecondary} onClick={() => {
        save([...favorites, { group: group.trim() || t("默认"), name: name.trim(), sql: value }].sort((a,b) => a.group.localeCompare(b.group)));
        setSaving(false); setChosen(""); setName("");
      }}>{t("保存原文到本机")}</button>
    </div>}
    <div style={{ position: "relative", height: 120, minHeight: 64, resize: "vertical", overflow: "hidden" }}>
      {highlight && <pre ref={layer} aria-hidden="true" style={{ ...style, pointerEvents: "none", overflow: "hidden" }}>
        {(value.match(tokens) ?? []).map((part, i) => {
          const color = keywords.includes(part.toUpperCase()) ? "#6699ef" : /^['"\d]/.test(part) ? "#cd9141" : /^(--|#|\/\*)/.test(part) ? "#719d76" : null;
          return color ? <span key={i} style={{ color }}>{part}</span> : part;
        })}{"\n"}
      </pre>}
      <textarea ref={editorRef} spellCheck={false} value={value} wrap="off" aria-label="SQL"
        style={{ ...style, position: "absolute", inset: 0, ...(highlight ? { background: "transparent", color: "transparent", caretColor: s.sqlEditor.color } : {}) }}
        onScroll={e => { if (layer.current) { layer.current.scrollLeft = e.currentTarget.scrollLeft; layer.current.scrollTop = e.currentTarget.scrollTop; } }}
        onKeyDown={e => {
          if (e.key === "Tab" && options.length) { e.preventDefault(); insert(options[0]); }
          else if (e.key !== "Shift") setPrefix("");
        }}
        onBlur={() => setPrefix("")} onClick={() => setPrefix("")}
        onChange={e => { setSkipped(false); set(e.target.value); setPrefix(e.target.value.slice(0, e.target.selectionStart).match(/[a-zA-Z_]\w*$/)?.[0] ?? ""); }} />
    </div>
    {!!options.length && <div style={{ display: "flex", overflowX: "auto", flexShrink: 0 }}>
      {options.map((word,i) => <button key={i} style={s.btnSecondary} onMouseDown={e => e.preventDefault()} onClick={() => insert(word)}>{word}</button>)}
    </div>}
  </>;
}
