/** Shared credential editor, host-key fingerprint popup, and update guidance modal. */
import * as React from "react";
import { t } from "../../i18n/core.js";
import { privateKeyProblem } from "../pemkey.js";
import { credentialWrite } from "./helpers.js";
import { Field } from "./FormControls.jsx";
import { styles } from "./styles.js";
const { useRef, useState } = React;

// eslint-disable-next-line no-undef
const PLUGIN_VERSION = typeof __DSH_SSH_OPS_VERSION__ === "string" ? __DSH_SSH_OPS_VERSION__ : "dev";
const GITHUB_URL = "https://github.com/caoyiwei850/dsh-ssh-ops";

export function SharedCredentialEditor({ initial, credentials, api, onClose, onSaved }) {
  const [name, setName] = useState(initial?.name ?? ""); const [authKind, setAuthKind] = useState(initial?.authKind ?? "key"); const [secret, setSecret] = useState(""); const [passphrase, setPassphrase] = useState(""); const [secondary, setSecondary] = useState(""); const [error, setError] = useState(null); const [busy, setBusy] = useState(false); const fileInput = useRef(null);
  const importKey = async (file) => {
    if (!file) return;
    if (file.size > 1024 * 1024) return setError(t("私钥文件不能超过 1 MB"));
    try { const text = await file.text(); if (!text.trim()) throw new Error(t("所选私钥文件为空")); const problem = privateKeyProblem(text); if (problem) throw new Error(problem); setSecret(text); setError(null); } catch (cause) { setError(cause?.message ?? t("无法读取私钥文件")); }
  };
  const save = async () => { if (!name.trim()) return setError(t("请填写凭据名称")); if (authKind === "key" && secret) { const problem = privateKeyProblem(secret, passphrase); if (problem) return setError(problem); } setBusy(true); try { const saved = await api.credentialSave({ ...(initial?.credentialId ? { credentialId: initial.credentialId } : {}), name: name.trim(), authKind }); const ref = authKind === "password" ? saved.credentialRefs.password : saved.credentialRefs.privateKey; if (secret) await credentialWrite(credentials, ref, secret); if (authKind === "key" && passphrase) await credentialWrite(credentials, saved.credentialRefs.passphrase, passphrase); const secondaryRef = authKind === "password" ? saved.credentialRefs.privateKey : saved.credentialRefs.password; if (secondary.trim()) await credentialWrite(credentials, secondaryRef, secondary); await onSaved(); onClose(); } catch (cause) { setError(cause?.message ?? String(cause)); } finally { setBusy(false); } };
  return <div style={styles.backdrop} onClick={onClose}><div className="dsh-ssh-ops-resource-modal" style={styles.dialog} onClick={(event) => event.stopPropagation()} onDragOver={(event) => { if (authKind === "key") event.preventDefault(); }} onDrop={(event) => { if (authKind !== "key") return; event.preventDefault(); importKey(event.dataTransfer.files?.[0]); }}><div style={styles.dialogTitle}>{initial ? t("编辑共享凭据") : t("新增共享凭据")}</div><Field label={t("名称")}><input value={name} onChange={(event) => setName(event.target.value)} placeholder={t("生产环境运维私钥")} style={styles.input} /></Field><Field label={t("认证方式")}><select value={authKind} onChange={(event) => setAuthKind(event.target.value)} style={styles.input}><option value="key">{t("PEM / 私钥")}</option><option value="password">{t("密码")}</option></select></Field><Field label={authKind === "key" ? t("私钥") : t("密码")} hint={initial?.credentialConfigured ? t("已保存；留空保持不变") : ""}>{authKind === "key" ? <><textarea value={secret} onChange={(event) => setSecret(event.target.value)} rows={4} style={{ ...styles.input, fontFamily: "monospace" }} /><input ref={fileInput} type="file" accept=".pem,.key,.rsa,.ed25519,.txt,text/plain" onChange={(event) => { importKey(event.target.files?.[0]); event.target.value = ""; }} style={{ display: "none" }} /><button type="button" onClick={() => fileInput.current?.click()} style={styles.secondary}>{t("选择私钥文件")}</button><small style={styles.hint}>{t("也可将 PEM / 私钥文件拖入此窗口。")}</small></> : <input type="password" value={secret} onChange={(event) => setSecret(event.target.value)} style={styles.input} />}</Field>{authKind === "key" && <Field label={t("私钥口令")}><input type="password" value={passphrase} onChange={(event) => setPassphrase(event.target.value)} style={styles.input} /></Field>}<Field label={authKind === "password" ? t("第二因素：私钥（可选）") : t("第二因素：密码（可选）")} hint={initial?.secondaryConfigured ? t("已保存；留空保持不变") : t("双因素设备（AuthenticationMethods password+publickey）才需要填写")}>{authKind === "password" ? <textarea value={secondary} onChange={(event) => setSecondary(event.target.value)} rows={4} style={{ ...styles.input, fontFamily: "monospace" }} /> : <input type="password" value={secondary} onChange={(event) => setSecondary(event.target.value)} style={styles.input} />}</Field>{error && <div style={styles.error}>{error}</div>}<div style={styles.actions}><button type="button" onClick={onClose} style={styles.secondary}>{t("取消")}</button><button type="button" disabled={busy} onClick={save} style={styles.primary}>{busy ? t("保存中…") : t("保存凭据")}</button></div></div></div>;
}

/** Green shield when a host's fingerprint is trusted; grey/dim when not. */

export function HostKeyPopup({ host, port, known, copied, onCopy, onForget, forgetBusy, onClose }) {
  const key = `${host}:${port}`;
  return (
    <div style={styles.backdrop} onClick={onClose}>
      <div style={styles.dialog} onClick={(event) => event.stopPropagation()}>
        <div style={styles.dialogTitle}>{t(`主机指纹 · ${host}:${port}`)}</div>
        <div style={styles.meta}>{known.algorithm || "ssh-host-key"}</div>
        <Field label={t("SHA-256 指纹")} hint={t("可与此服务器上 ssh-keygen -lf /etc/ssh/ssh_host_*_key.pub 的输出比对")}>
          <div style={styles.fingerprint}>SHA256:{known.fingerprint}</div>
        </Field>
        <div style={styles.meta}>{t(`首次信任 ${new Date(known.firstSeenAt).toLocaleString()} · 最近 ${new Date(known.lastSeenAt).toLocaleString()}`)}</div>
        <div style={styles.actions}>
          <button type="button" onClick={() => onCopy(host, port, known.fingerprint)} style={styles.secondary}>{copied === key ? t("已复制") : t("复制指纹")}</button>
          <button type="button" disabled={forgetBusy === key} onClick={() => onForget(host, port)} style={styles.danger}>{forgetBusy === key ? t("忘记中…") : t("忘记指纹")}</button>
          <button type="button" onClick={onClose} style={styles.secondary}>{t("关闭")}</button>
        </div>
      </div>
    </div>
  );
}

export function UpdateGuidance({ kind, openManager, onClose }) {
  return (
    <div style={styles.backdrop} onClick={onClose}>
      <div className="dsh-ssh-ops-resource-modal" style={styles.dialog} onClick={(event) => event.stopPropagation()} role="dialog" aria-modal="true" aria-label={t("插件更新")}>
        <div style={styles.dialogTitle}>{t("插件更新")}</div>
        <p style={styles.updateIntro}>{t(`当前版本：v${PLUGIN_VERSION}`)}</p>
        {kind === null ? <p style={styles.updateBody}>{t("正在读取安装方式…")}</p> : kind === "local" ? <p style={styles.updateBody}>{t("当前为本地链接安装，请在源码目录更新。插件不会自动替换此链接。")}</p> : kind === "git" ? <p style={styles.updateBody}>{t("当前通过 Git 安装，请按原安装方式更新；更新前请确认来源和本地修改。")}</p> : <>
          <p style={styles.updateBody}>{t("请打开 DSH 左侧的插件管理页面，找到 dsh-ssh-ops 并检查可用更新。")}</p>
          {kind === "unknown" && <p style={styles.updateBody}>{t("无法确认安装来源；请先在插件管理页面确认，避免覆盖本地链接。")}</p>}
          <p style={styles.updateBody}>{t("旧版 DSH 如果没有更新功能，请参考安装说明手动更新。")}</p>
          <a style={styles.updateBody} href={`${GITHUB_URL}/blob/main/INSTALL.md`} target="_blank" rel="noreferrer">{t("查看安装说明")}</a>
          <p style={styles.updateBody}>{t("更新可能中断 SSH 连接和正在进行的传输，请先完成当前操作。")}</p>
          {openManager && <button type="button" style={styles.primary} onClick={() => { openManager(); onClose(); }}>{t("打开插件管理")}</button>}
        </>}
        <div style={styles.actions}><button type="button" style={styles.secondary} onClick={onClose}>{t("关闭")}</button></div>
      </div>
    </div>
  );
}
