import * as React from "react";
import { t } from "../../i18n/core.js";
import { dbStyles } from "./styles.js";

export function environmentLabel(env) {
  return ({ production: t("生产"), test: t("测试"), development: t("开发") })[env] ?? t("未标记");
}

export function Environment({ env }) {
  const color = { production: "#f87171", test: "#eab308", development: "#22c55e" }[env];
  return <span style={{ color, fontWeight: 600 }}>{environmentLabel(env)}</span>;
}

export function DbStatus({ api, connection: c, conversationId, refresh, onError }) {
  const [now, setNow] = React.useState(Date.now);
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => {
    if (!c.expiresAt) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [c.expiresAt]);
  const seconds = Math.max(0, Math.ceil((c.expiresAt - now) / 1000));
  const readOnly = c.readOnly || (c.expiresAt && !seconds);
  const target = [environmentLabel(c.environment), c.name, c.host, c.database, c.username, c.dbConnectionId].filter(Boolean).join(" · ");
  const apply = async fn => {
    setBusy(true);
    try { await fn(); await refresh(); }
    catch (err) { onError(err.message); }
    finally { setBusy(false); }
  };
  return <div style={{ padding: 8, fontSize: 12, overflowWrap: "anywhere", borderBottom: "1px solid #8884" }}>
    <Environment env={c.environment} /> · {[c.database || c.name, c.username, c.dbConnectionId].filter(Boolean).join(" · ")}
    <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 6, marginTop: 5 }}>
      {readOnly ? <select aria-label={t("写入授权")} disabled={busy} value="" onChange={e => {
        const duration = e.target.value;
        if (!duration || !window.confirm([target, t("人工和 AI 共享本次写入授权，确认开启？"), e.target.selectedOptions[0].text].join("\n"))) return;
        apply(() => api.dbSetMode(c.dbConnectionId, false, duration));
      }}>
        <option value="">{t("只读")}</option>
        <option value="once">{t("允许一次写入")}</option>
        <option value="5">{t("读写 5 分钟")}</option>
        <option value="30">{t("读写 30 分钟")}</option>
        <option value="session">{t("读写至断开")}</option>
      </select> : <>
        {c.once ? t("允许一次写入") : c.expiresAt ? Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0") : null}
        <button disabled={busy} style={dbStyles.btnSecondary} onClick={() => apply(() => api.dbSetMode(c.dbConnectionId, true))}>{t("读写 · 切换为只读")}</button>
      </>}
      {conversationId && <button disabled={busy} style={dbStyles.btnSecondary} onClick={() => apply(() => api.dbBind(c.bound ? null : c.dbConnectionId))}>
        {c.bound ? t("解除绑定") : t("绑定当前对话")}
      </button>}
    </div>
    {c.transactions?.map(tx => <div key={tx}>
      {readOnly ? t("授权已失效，未提交的事务只能回滚") : t("待处理事务")} · {tx}
      <button style={dbStyles.btnSecondary} disabled={busy} onClick={() => {
        if (window.confirm(t("确认回滚此事务的全部未提交更改？") + " " + tx)) apply(() => api.dbTxRollback(tx));
      }}>{t("回滚")}</button>
    </div>)}
  </div>;
}
