import * as React from "react";
import { t } from "../../i18n/core.js";
import { auditSql } from "../../db-safety.js";
import { dbStyles as s } from "./styles.js";
import { isSqlDriver } from "./helpers.js";
import { QueryPane } from "./QueryPane.jsx";

function read(key, fallback) {
  try { return JSON.parse(window.localStorage.getItem(key)) ?? fallback; }
  catch { return fallback; }
}

export function QueryTabs(props) {
  const { connection: c, onError, previewTable } = props;
  const sql = isSqlDriver(c.type);
  const [tabs, setTabs] = React.useState([1]);
  const [active, setActive] = React.useState(1);
  const next = React.useRef(2);
  const legacyKey = ["dsh-ssh-ops", "db-history", c.type, c.host, c.port, c.database ?? "", c.username ?? ""].join(":");
  const key = c.sshConnectionId ? legacyKey + ":ssh:" + (c.sshProfileId || c.sshStorageId || c.sshConnectionId) : legacyKey;
  const mask = entry => ({ ...entry, masked: true, sql: sql ? auditSql(entry.sql) : c.type + " ?" });
  const [mode, setMode] = React.useState(() => read(key + ":mode", "masked"));
  const [history, setHistory] = React.useState(() => {
    const list = read(key, []);
    if (!Array.isArray(list) || mode === "off") return [];
    return list.filter(e => typeof e?.sql === "string").map(e => mode === "raw" || e.masked ? e : mask(e));
  });
  const [favorites, setFavorites] = React.useState(() => read(key + ":saved", []));
  const write = (suffix, data) => {
    try { window.localStorage.setItem(key + suffix, JSON.stringify(data)); }
    catch { onError(t("无法保存到浏览器本地存储")); }
  };
  const clear = () => { setHistory([]); write("", []); };
  const change = value => {
    if (value === "raw" && !window.confirm(t("原文历史可能包含敏感信息，确认保存在本机？"))) return;
    if (value !== "raw" && history.length && !window.confirm(t("将清除本连接已有历史，确认继续？"))) return;
    if (value !== "raw") clear();
    setMode(value);
    write(":mode", value);
  };
  const pushHistory = entry => {
    // Re-read mode on completion: a long query can outlive a privacy change.
    const current = read(key + ":mode", "masked");
    if (current === "off" || mode === "off") return;
    const item = current === "raw" && mode === "raw" ? entry : mask(entry);
    const previous = read(key, []);
    const list = Array.isArray(previous) ? previous.filter(e => typeof e?.sql === "string") : [];
    const safe = current === "raw" ? list : list.map(e => e.masked ? e : mask(e));
    const updated = [item, ...safe.filter(e => e.sql !== item.sql)].slice(0, 50);
    setHistory(updated);
    write("", updated);
  };
  const save = list => { setFavorites(list); write(":saved", list); };
  const close = id => {
    if (!window.confirm(t("关闭标签将丢弃此页编辑内容，继续？"))) return;
    const remaining = tabs.filter(n => n !== id);
    setTabs(remaining);
    if (active === id) setActive(remaining.at(-1));
  };
  return <>
    <div style={{ display: "flex", gap: 4, flexWrap: "wrap", paddingInline: 8, fontSize: 11 }}>
      {sql && !previewTable && <>
        {tabs.map(id => <span key={id}>
          <button style={id === active ? s.btnPrimary : s.btnSecondary} onClick={() => setActive(id)}>SQL {id}</button>
          {tabs.length > 1 && <button style={s.iconBtn} onClick={() => close(id)}>×</button>}
        </span>)}
        <button style={s.iconBtn} title={t("新查询")} onClick={() => {
          const id = next.current++;
          setTabs([...tabs, id]); setActive(id);
        }}>＋</button>
      </>}
      <select value={mode} onChange={e => change(e.target.value)}>
        <option value="masked">{t("历史脱敏")}</option>
        <option value="off">{t("关闭历史")}</option>
        <option value="raw">{t("原文历史")}</option>
      </select>
      <button style={s.btnSecondary} onClick={() => { if (window.confirm(t("清空本连接查询历史？"))) clear(); }}>{t("清空历史")}</button>
    </div>
    {tabs.map(id => <div key={id} style={{ display: active === id ? "flex" : "none", flex: 1, minHeight: 0, minWidth: 0 }}>
      <QueryPane {...props} previewTable={id === active ? previewTable : null} history={history} pushHistory={pushHistory} favorites={favorites} save={save} />
    </div>)}
  </>;
}
