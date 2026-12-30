import * as React from "react";
import { t } from "../../i18n/core.js";
import { downloadCsv, downloadJson } from "./helpers.js";
import { Environment } from "./DbStatus.jsx";
import { dbStyles } from "./styles.js";

export function AuditPane({ visible = true, api, conversationId, connections, locate }) {
  const [data, setData] = React.useState({ entries: [], days: 30 });
  const [error, setError] = React.useState("");
  const [source, setSource] = React.useState("");
  const [session, setSession] = React.useState("");
  const [target, setTarget] = React.useState("");
  const [date, setDate] = React.useState("");
  const [limit, setLimit] = React.useState(50);
  const load = React.useCallback(async days => {
    try {
      setData(await api.dbAudit(days));
      setError("");
    } catch (err) { setError(err.message); }
  }, [api]);
  React.useEffect(() => { if (visible) load(); }, [load, visible]);
  if (!visible) return null;
  const sessions = [...new Set(data.entries.map(e => e.conversation).filter(Boolean))];
  const entries = data.entries.filter(e => (!source || source === e.source)
    && (!session || session === e.conversation)
    && (!date || new Date(e.at).toDateString() === new Date(date + "T00:00:00").toDateString())
    && [e.target, e.connection, e.sql, e.action, e.transaction, e.error, e.environment].join(" ").toLowerCase().includes(target.trim().toLowerCase()));
  const exportLog = csv => {
    const columns = ["at", "source", "conversation", "environment", "target", "connection", "action", "sql", "transaction", "status", "rows", "duration", "error"];
    const rows = entries.map(e => {
      const row = { ...e, at: new Date(e.at).toISOString() };
      if (csv) for (const key of columns) {
        if (typeof row[key] === "string" && /^\s*[=+@-]/.test(row[key])) row[key] = "'" + row[key];
      }
      return row;
    });
    if (csv) downloadCsv("db-audit.csv", columns, rows);
    else downloadJson("db-audit.json", columns, rows);
  };
  const reasons = {
    "db-read-only": t("连接只读或授权已到期"), "db-bound": t("与对话绑定不符"),
    "db-once-batch": t("一次授权仅允许一条 SQL 语句"),
    "db-confirm": t("批量写入需要人工确认"), "db-once-tx": t("一次写入不支持事务"),
    "unsafe-sql": t("高危 SQL"), "readonly-sql": t("非只读查询")
  };
  const states = { dbTxBegin: t("已开启"), dbTxCommit: t("已提交"), dbTxRollback: t("已回滚"), dbTxExecute: t("事务内执行") };
  const labels = { ok: t("成功"), blocked: t("已拦截"), failed: t("失败"), quarantined: t("已隔离") };
  return <section style={{ ...dbStyles.queryPane, minWidth: 0, fontSize: 12, overflowY: "auto" }}>
    <strong>{t("操作日志")} · {entries.length}</strong>
    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
      <select value={session} style={{ maxWidth: "100%" }} onChange={e => setSession(e.target.value)}>
        <option value="">{t("全部对话")}</option>
        {sessions.map(id => <option key={id} value={id}>{id === conversationId ? t("当前对话") : id}</option>)}
      </select>
      <select value={source} onChange={e => setSource(e.target.value)}>
        <option value="">{t("全部来源")}</option><option>AI</option><option value="UI">{t("人工")}</option>
      </select>
      <input type="date" value={date} onChange={e => setDate(e.target.value)} />
      <input style={{ minWidth: 0, flex: 1, flexBasis: 130 }} value={target} onChange={e => setTarget(e.target.value)} placeholder={t("数据库、连接或操作")} />
      <button disabled={!entries.length} style={dbStyles.btnSecondary} onClick={() => exportLog(true)}>{t("导出 CSV")}</button>
      <button disabled={!entries.length} style={dbStyles.btnSecondary} onClick={() => exportLog(false)}>{t("导出 JSON")}</button>
      <button style={dbStyles.btnSecondary} onClick={() => load()}>{t("刷新")}</button>
    </div>
    <label>{t("保留天数（最多 1000 条）")} <select value={data.days} onChange={e => {
      const days = Number(e.target.value);
      if (days >= data.days || window.confirm(t("缩短期限会立即删除过期日志，继续？"))) load(days);
    }}>{[1, 7, 30, 90, 180, 365].map(n => <option key={n}>{n}</option>)}</select></label>
    {error && <div style={dbStyles.errorBar}>{error}</div>}
    {entries.slice(0, limit).map(e => <div key={e.eventId ?? JSON.stringify(e)} style={{ borderTop: "1px solid #8884", padding: "6px 0", overflowWrap: "anywhere" }}>
      <strong style={{ color: e.status === "ok" ? "inherit" : "#d97706" }}>{labels[e.status]} · {e.action}</strong>
      {" · "}{e.source === "AI" ? "AI" : t("人工")} · {new Date(e.at).toLocaleString()}
      <div><Environment env={e.environment} /> · {e.target} · {e.connection}</div>
      <div>{e.conversation === conversationId ? t("当前对话") : e.conversation || "—"} · {e.duration} ms {e.rows != null && " · " + e.rows + " " + t("行")}</div>
      {e.transaction && <div>{e.transaction} · {e.status === "ok" ? states[e.action] : labels[e.status]}</div>}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
        {e.conversation && <button style={dbStyles.btnSecondary} onClick={() => setSession(e.conversation)}>{t("查看此对话记录")}</button>}
        {e.connection && <button style={dbStyles.btnSecondary} onClick={() => setTarget(e.connection)}>{t("查看此连接记录")}</button>}
        {connections.some(c => c.dbConnectionId === e.connection) && <button style={dbStyles.btnSecondary} onClick={() => locate(e.connection)}>{t("定位连接")}</button>}
      </div>
      <code>{e.sql} {reasons[e.error]} {e.error}</code>
    </div>)}
    {entries.length > limit && <button style={dbStyles.btnSecondary} onClick={() => setLimit(limit + 50)}>{t("加载更多")}</button>}
  </section>;
}
