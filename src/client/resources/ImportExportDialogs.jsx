/** Import source picker, OpenSSH config importer, and encrypted backup dialogs. */
import * as React from "react";
import { t } from "../../i18n/core.js";
import { Field } from "./FormControls.jsx";
import { styles } from "./styles.js";
const { useEffect, useState } = React;

export function ImportSourceDialog({ onSelect, onClose }) {
  return <div style={styles.backdrop}><div className="dsh-ssh-ops-resource-modal" style={styles.dialog} role="dialog" aria-modal="true" aria-label={t("导入服务器")}>
    <div style={styles.dialogTitle}>{t("导入服务器")}</div>
    <div style={styles.actions}>
      <button type="button" onClick={onClose} style={styles.secondary}>{t("取消")}</button>
      <button type="button" onClick={() => onSelect("import")} style={styles.secondary}>{t("加密备份文件")}</button>
      <button type="button" onClick={() => onSelect("ssh-config")} style={styles.primary}>{t("从 SSH 配置导入")}</button>
    </div>
  </div></div>;
}


export function OpenSshImportDialog({ api, groups, profiles, onClose, onImported }) {
  const [preview, setPreview] = useState(null);
  const [selected, setSelected] = useState(new Set());
  const [group, setGroup] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    api.openSshImport().then(({ preview: value }) => {
      if (!active) return;
      setPreview(value);
      setSelected(new Set(value.entries.filter((entry) => !entry.existing && !entry.unsupported).map((entry) => entry.name)));
    }).catch((cause) => { if (active) setError(cause.message); });
    return () => { active = false; };
  }, [api]);

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const { imported } = await api.openSshImport({ fingerprint: preview.fingerprint, names: [...selected], groupId: group || null });
      setResult(imported);
      await onImported();
    } catch (cause) {
      setError(cause.message);
    } finally {
      setBusy(false);
    }
  };
  const aliases = new Map((preview?.entries ?? []).map((entry) => [entry.name.toLowerCase(), entry]));
  const savedByName = new Map(profiles.map((profile) => [profile.name.toLowerCase(), profile]));
  const missingHops = (entry) => entry.hops.filter((hop) => {
    const alias = hop.toLowerCase();
    const target = aliases.get(alias);
    if (!target || target.unsupported || alias === entry.name.toLowerCase()) return true;
    if (!target.existing) return !selected.has(target.name);
    const saved = savedByName.get(alias);
    return saved?.host !== target.host || saved?.port !== target.port || saved?.username !== target.username;
  });
  return <div style={styles.backdrop}><div className="dsh-ssh-ops-resource-modal" style={styles.dialog} role="dialog" aria-modal="true" aria-label={t("从 SSH 配置导入")}>
    <div style={styles.dialogTitle}>{t("从 SSH 配置导入")}</div>
    <p style={styles.hint}>{t("读取 DSH 宿主的 ~/.ssh/config。导入后请在服务器设置中补填密码或私钥。")}</p>
    {!preview && !error && <div role="status">{t("处理中…")}</div>}
    {preview?.entries.length === 0 && <p>{t("没有找到可列出的 SSH 主机。")}</p>}
    {preview?.entries.length > 0 && !result && <>
      <Field label={t("分组")}><select value={group} onChange={(event) => setGroup(event.target.value)} disabled={busy} style={styles.input}>
        <option value="">{t("未分组")}</option>
        {groups.map((item) => <option key={item.groupId} value={item.groupId}>{item.name}</option>)}
      </select></Field>
      <div style={{ maxHeight: 280, overflow: "auto" }}>
        {preview.entries.map((entry) => <label key={entry.name} style={{ display: "block", padding: "4px 0" }}>
          <input type="checkbox" checked={selected.has(entry.name)} disabled={busy || entry.existing || entry.unsupported} onChange={(event) => {
            const checked = event.target.checked;
            setSelected((previous) => {
              const next = new Set(previous);
              if (checked) next.add(entry.name);
              else next.delete(entry.name);
              return next;
            });
          }} />
          {entry.name} · {entry.username}@{entry.host}:{entry.port}
          {entry.hops.length > 0 && <> · {entry.hops.join(" → ")}</>}
          {entry.existing && <> · {t("已存在")}</>}
          {entry.proxy && <> · {t("代理")} {entry.proxy.type === "socks5" ? "SOCKS5" : "HTTP CONNECT"} {entry.proxy.host}:{entry.proxy.port}</>}
          {entry.unsupported && <> · {t("配置暂不支持")} · {entry.issues.join(", ")}</>}
          {!entry.existing && !entry.unsupported && <> · {entry.authKind === "key" ? t("需补填私钥") : t("需补填密码")}</>}
          {!entry.existing && missingHops(entry).length > 0 && <> · {t("缺少可用跳板：")} {missingHops(entry).join(", ")}</>}
        </label>)}
      </div>
    </>}
    {error && <div style={styles.error} role="alert">{error}</div>}
    {result && <div role="status">
      {t(`已导入 ${result.created} 台服务器。`)}
      {result.skipped.length > 0 && <p>{t("已存在")} · {result.skipped.join(", ")}</p>}
      {result.details.length > 0 && <ul style={{ maxHeight: 180, overflow: "auto" }}>{result.details.map(({ name, reason, items }) => <li key={name}>
        {name} · {{ unsupported: t("配置暂不支持"), cycle: t("跳板链存在循环"), repeated: t("跳板链包含重复服务器"), missing: t("缺少可用跳板："), save: t("保存服务器失败") }[reason]} {items.join(", ")}
      </li>)}</ul>}
    </div>}
    <div style={styles.actions}>
      <button type="button" onClick={onClose} disabled={busy} style={styles.secondary}>{t("关闭")}</button>
      {!result && <button type="button" onClick={submit} disabled={busy || selected.size === 0} style={styles.primary}>{busy ? t("处理中…") : t("导入")}</button>}
    </div>
  </div></div>;
}


export function ResourceBackupDialog({ mode, api, onClose, onImported }) {
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [importResult, setImportResult] = useState(null);
  const [skipDuplicates, setSkipDuplicates] = useState(true);
  const [preview, setPreview] = useState(null);
  const submit = async () => {
    if (password.length < 12) return setError(t("备份口令至少需要 12 个字符。"));
    if (mode === "export" && password !== confirmation) return setError(t("两次输入的备份口令不一致。"));
    if (mode === "import" && !file) return setError(t("请选择加密备份文件。"));
    if (file?.size > 64 * 1024 * 1024) return setError(t("备份文件超过 64 MB。"));
    setBusy(true); setError("");
    try {
      if (mode === "export") {
        const { archive } = await api.resourceBackupExport(password);
        const url = URL.createObjectURL(new Blob([archive], { type: "application/json" }));
        const link = document.createElement("a"); link.href = url; link.download = `dsh-ssh-resources-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
        setSuccess(t("加密备份已生成，请妥善保存文件和口令。"));
      } else {
        if (!preview) {
          const archive = await file.text();
          setPreview({ ...await api.resourceBackupPreview(password, archive), archive });
          return;
        }
        const result = await api.resourceBackupImport(password, preview.archive, skipDuplicates);
        setImportResult(result);
        await onImported();
        setSuccess(t(`已导入 ${result.profiles} 台服务器、${result.groups} 个分组和 ${result.credentials} 个共享凭据。`));
      }
      setPassword(""); setConfirmation("");
    } catch (cause) { setError(cause?.message ?? t("备份操作失败。")); }
    finally { setBusy(false); }
  };
  return <div style={styles.backdrop}><div className="dsh-ssh-ops-resource-modal" style={styles.dialog} role="dialog" aria-modal="true" aria-label={mode === "export" ? t("导出服务器") : t("导入服务器")}>
    <div style={styles.dialogTitle}>{mode === "export" ? t("导出服务器") : t("导入服务器")}</div>
    <p style={styles.hint}>{mode === "export" ? t("备份包含服务器配置、分组、共享凭据、密码、私钥和已信任的主机指纹。文件使用口令加密；忘记口令将无法恢复。") : t("导入会新增服务器和凭据，相同名称的分组会复用，不会覆盖现有服务器。可选择跳过重复服务器；主机指纹冲突时会拒绝导入。")}</p>
    <p style={styles.hint}>{t("备份不包含数据库连接、全局 AI 策略或本机工作区绑定。")}</p>
    {mode === "import" && <Field label={t("加密备份文件")}><input type="file" accept=".json,application/json" disabled={busy || Boolean(success)} onChange={(event) => { setFile(event.target.files?.[0] ?? null); setPreview(null); }} /></Field>}
    <Field label={t("备份口令")}><input type="password" autoComplete="new-password" value={password} disabled={busy || Boolean(success)} onChange={(event) => { setPassword(event.target.value); setPreview(null); }} style={styles.input} /></Field>
    {mode === "export" && <Field label={t("再次输入口令")}><input type="password" autoComplete="new-password" value={confirmation} onChange={(event) => setConfirmation(event.target.value)} style={styles.input} /></Field>}
    {preview && !success && <div role="status">
      {t(`备份包含 ${preview.profiles} 台服务器、${preview.groups} 个分组和 ${preview.credentials} 个共享凭据。`)}
      {preview.duplicates.length > 0 && <p style={{ maxHeight: 120, overflow: "auto" }}>{t("以下服务器可能重复：")} {preview.duplicates.join(", ")}</p>}
      <label><input type="checkbox" checked={skipDuplicates} disabled={busy} onChange={(event) => setSkipDuplicates(event.target.checked)} /> {t("跳过重复服务器")}</label>
    </div>}
    {importResult?.skipped > 0 && <p>{t(`已跳过 ${importResult.skipped} 台重复服务器。`)}</p>}
    {importResult?.retained?.length > 0 && <p>{t("以下跳板无法确认与现有记录等同，已保留备份中的版本：")} {importResult.retained.join(", ")}</p>}
    {error && <div role="alert" style={styles.error}>{error}</div>}{success && <div role="status">{success}</div>}
    <div style={styles.actions}><button type="button" onClick={onClose} disabled={busy} style={styles.secondary}>{t("关闭")}</button><button type="button" onClick={submit} disabled={busy || Boolean(success)} style={styles.primary}>{busy ? t("处理中…") : mode === "export" ? t("导出") : preview ? t("确认导入") : t("预览备份")}</button></div>
  </div></div>;
}

