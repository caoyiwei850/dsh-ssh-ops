/** Database connection / profile editor form. */
import * as React from "react";
import { t } from "../../i18n/core.js";
import { environmentLabel } from "./DbStatus.jsx";
import { DB_TYPES, typeMeta } from "./helpers.js";
import { dbStyles } from "./styles.js";
const { useEffect, useRef, useState } = React;

export function ConnectForm({ initialProfile, sshProfiles, onSubmit, onCancel }) {
  const [type, setType] = useState(initialProfile?.type ?? "mysql");
  const [host, setHost] = useState(initialProfile?.host ?? "");
  const [port, setPort] = useState(String(initialProfile?.port ?? 3306));
  const [database, setDatabase] = useState(initialProfile?.database ?? "");
  const [username, setUsername] = useState(initialProfile?.username ?? "");
  const [password, setPassword] = useState("");
  const [ssl, setSsl] = useState(initialProfile?.ssl ?? "disabled");
  const [sshProfileId, setSshProfileId] = useState(initialProfile?.sshProfileId ?? "");
  const [name, setName] = useState(initialProfile?.name ?? "");
  const [environment, setEnvironment] = useState(initialProfile?.environment ?? "none");
  const [readOnly, setReadOnly] = useState(initialProfile ? initialProfile.readOnly ?? false : true);
  const [queryTimeout, setQueryTimeout] = useState(initialProfile?.queryTimeoutMs == null ? "" : String(initialProfile.queryTimeoutMs / 1000));
  const [saveProfile, setSaveProfile] = useState(true);
  const [busy, setBusy] = useState(false);
  const formRef = useRef(null);

  const onTypeChange = (t) => {
    setType(t);
    setPort(String(typeMeta(t).port));
  };

  const onSshTunnelChange = (id) => {
    setSshProfileId(id);
    // When tunneling through an SSH server, the database is usually on that
    // server — default host to 127.0.0.1 (as seen from the SSH server) so the
    // user doesn't have to type it.
    if (id && !host.trim()) setHost("127.0.0.1");
  };

  const [probe, setProbe] = useState("");
  const submit = async (e, testing = false) => {
    e?.preventDefault?.();
    if (!canSubmit) return;
    setBusy(true);
    try {
      const info = await onSubmit({ testing, environment, readOnly, type, host, port, database, username, password, ssl, sshProfileId, name, saveProfile, queryTimeout });
      if (testing && info) setProbe(t("登录及基础读取通过") + " · " + info.probe + (info.tunnel ? " · SSH" : ""));
    } finally {
      setBusy(false);
    }
  };

  // Esc to cancel
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") onCancel(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  const inputStyle = dbStyles.input;
  const isNoSql = type === "redis" || type === "mongodb";
  const isFile = type === "sqlite";
  // SQLite is addressed by file path; every other type needs host (+ port).
  const canSubmit = isFile ? database.trim().length > 0 : host.trim().length > 0;

  return (
    <form onChange={() => setProbe("")} ref={formRef} onSubmit={submit} style={dbStyles.form}>
      <div style={dbStyles.formTitle}>{initialProfile ? t("编辑数据库连接") : t("新建数据库连接")}</div>
      {initialProfile && <div>{t("保存后对下次连接生效，当前连接不受影响。")}</div>}

      <div style={dbStyles.formRow}>
        <label style={dbStyles.formLabel}>{t("类型")}</label>
        <select value={type} onChange={(e) => onTypeChange(e.target.value)} style={inputStyle}>
          {DB_TYPES.map((type) => <option key={type.value} value={type.value}>{type.label}</option>)}
        </select>
      </div>

      {isFile ? (
        <div style={dbStyles.formRow}>
          <label style={dbStyles.formLabel}>{t("数据库文件")}<input value={database} onChange={(e) => setDatabase(e.target.value)} placeholder="/path/to/database.db" style={inputStyle} autoFocus required />
          </label>
        </div>
      ) : (
        <div style={dbStyles.formRow2}>
          <label style={dbStyles.formLabel2}>{t("主机")}<input value={host} onChange={(e) => setHost(e.target.value)} placeholder={sshProfileId ? t("127.0.0.1（从 SSH 服务器看）") : t("数据库地址")} style={inputStyle} autoFocus required />
          </label>
          <label style={dbStyles.formLabel2w}>{t("端口")}<input value={port} onChange={(e) => setPort(e.target.value)} inputMode="numeric" style={inputStyle} />
          </label>
        </div>
      )}

      <div style={dbStyles.formRow2}>
        <label style={dbStyles.formLabel2}>
          {isFile ? t("备注") : isNoSql ? t("库名 / 索引") : t("数据库名")}
          <input value={isFile ? name : database} onChange={(e) => (isFile ? setName(e.target.value) : setDatabase(e.target.value))} placeholder={isFile ? t("可选") : type === "redis" ? "0" : t("可选")} style={inputStyle} />
        </label>
        <label style={dbStyles.formLabel2w}>{t("名称")}<input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("可选")} style={inputStyle} />
        </label>
      </div>

      <div style={dbStyles.formRow2}>
        <label style={dbStyles.formLabel2w}>{t("查询超时（秒）")}
          <input value={queryTimeout} onChange={(e) => setQueryTimeout(e.target.value)} inputMode="numeric" placeholder={t("默认 35；0 不限制")} style={inputStyle} title={t("单条语句的死线。慢库跑大查询/大导出时调大；0 表示不限制单条语句（仍受整体调用预算约束）")} />
        </label>
        <label style={dbStyles.formLabel2} />
      </div>

      <div style={dbStyles.formRow2}>
        <label style={dbStyles.formLabel2}>
          {type === "redis" ? t("（无需）") : t("用户名")}
          <input value={username} onChange={(e) => setUsername(e.target.value)} placeholder={type === "redis" ? "" : t("可选")} style={inputStyle} disabled={type === "redis"} />
        </label>
        <label style={dbStyles.formLabel2w}>
          {type === "redis" ? t("密码") : t("密码")}
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder={initialProfile ? t("留空保留原密码") : t("可选")} style={inputStyle} />
        </label>
      </div>

      <div style={dbStyles.formRow2}>
        <label style={dbStyles.formLabel2w}>
          SSL
          <select value={ssl} onChange={(e) => setSsl(e.target.value)} style={inputStyle}>
            <option value="disabled">{t("不加密")}</option>
            <option value="preferred">{t("加密（不验证）")}</option>
            <option value="verify">{t("加密 + 验证 CA")}</option>
          </select>
        </label>
        <label style={dbStyles.formLabel2}>{t("SSH 隧道")}<select value={sshProfileId} onChange={(e) => onSshTunnelChange(e.target.value)} style={inputStyle}>
            <option value="">{t("不使用")}</option>
            {sshProfiles.map((p) => <option key={p.profileId} value={p.profileId}>{p.name} ({p.host})</option>)}
          </select>
        </label>
      </div>

      <label style={dbStyles.checkRow}>{t("环境")}
        <select style={inputStyle} value={environment} onChange={e => setEnvironment(e.target.value)}>
          {["none", "production", "test", "development"].map(env => <option key={env} value={env}>{environmentLabel(env)}</option>)}
        </select>
      </label>
      <label style={dbStyles.checkRow}>
        <input type="checkbox" checked={readOnly} onChange={e => setReadOnly(e.target.checked)} />
        {initialProfile ? t("只读（下次连接生效）") : t("只读")}
      </label>
      {!initialProfile && <label style={dbStyles.checkRow}>
        <input type="checkbox" checked={saveProfile} onChange={(e) => setSaveProfile(e.target.checked)} />{t("保存为数据库资源（下次一键连接）")}</label>
      }

      {probe && <div role="status">{probe}</div>}
      <div style={dbStyles.formActions}>
        <button type="button" style={dbStyles.btnSecondary} disabled={busy || !canSubmit}
          onClick={e => { setProbe(""); submit(e, true); }}>{t("测试连接")}</button>
        <button type="button" onClick={onCancel} style={dbStyles.btnSecondary}>{t("取消 (Esc)")}</button>
        <button type="submit" disabled={busy || !canSubmit} style={dbStyles.btnPrimary}>{busy ? (initialProfile ? t("保存中…") : t("连接中…")) : (initialProfile ? t("保存") : t("连接"))}</button>
      </div>
    </form>
  );
}
