import { ConnectionDiagnostics } from "./ConnectionDiagnostics.jsx";
/**
 * Durable SSH resource management for its first-class Settings section. Server coordinates
 * live in the host storage domain; secrets only cross the web boundary through
 * DSH's credentials.set/unset API and are never put in React state after save.
 */
import * as React from "react";
import { sshUiRequestSurface, sshUiSetConnections, sshUiSetError, sshUiSetFeatures, sshUiSetProjectTarget } from "./store.js";
import { requestPaneOpen } from "./pane-selection.js";
import { privateKeyProblem } from "./pemkey.js";
import { t } from "../i18n/core.js";
import { useLanguage } from "./locale.js";
import { ResourceWorkspaces } from "./ResourceWorkspaces.jsx";
import { TIER_ORDER, execPolicyLabel, execPolicyLooseningDetail } from "./exec-policy-ui.js";
import { inspectInstallation } from "./update-guidance.js";

/** Injected at build time from package.json (scripts/build-client.mjs). */
// eslint-disable-next-line no-undef
const PLUGIN_VERSION = typeof __DSH_SSH_OPS_VERSION__ === "string" ? __DSH_SSH_OPS_VERSION__ : "dev";
const GITHUB_URL = "https://github.com/caoyiwei850/dsh-ssh-ops";

/** GitHub mark (octicon, 16px, fill). */
function GitHubMarkIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
    </svg>
  );
}

/** Host refresh glyph (dsh-client-ui-primitives IconRefreshOutlineArtwork, 1.3px stroke). */
function RefreshIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
      <path d="M14.5001 8C14.5 9.28552 14.1188 10.5422 13.4045 11.611C12.6903 12.6799 11.6752 13.5129 10.4875 14.0049C9.29982 14.4968 7.99295 14.6255 6.73212 14.3747C5.4713 14.124 4.31314 13.505 3.4041 12.596C2.49514 11.687 1.87614 10.5288 1.62537 9.26798C1.37459 8.00716 1.50331 6.70028 1.99525 5.51261C2.48719 4.32494 3.32025 3.30981 4.3891 2.59557C5.45795 1.88134 6.71458 1.50008 8.0001 1.5C9.9001 1.5 11.7001 2.3 13.0001 3.6L14.5001 5.1" />
      <path d="M14.4999 1.5V5.1H10.8999" />
    </svg>
  );
}

const { useEffect, useRef, useState } = React;
const LEGACY_PROFILES_KEY = "dsh-ssh-ops.server-profiles.v1";

// Evaluated per render: a module-level object would freeze the labels in
// whatever language was active at import time.
const hostKeyModeLabels = () => ({
  "accept-new": t("默认（首次信任，变化才拒）"),
  verify: t("严格（拒绝未知主机）"),
  off: t("关闭校验（不推荐）")
});

function emptyForm(defaultUsername) {
  return {
    profileId: undefined,
    name: "",
    host: "",
    port: "22",
    username: (defaultUsername ?? "").trim() || "root",
    authKind: "password",
    hostKeyMode: "accept-new",
    agentForward: false,
    downloadRemoteHash: false,
    groupId: "",
    credentialId: "",
    defaultProjectPath: "",
    loginCommand: "",
    execPolicy: "",
    // Outbound proxy (empty type = direct connection). The password is written
    // straight to the credential store and never kept in component state after
    // save, matching the SSH secret fields above.
    proxyType: "",
    proxyHost: "",
    proxyPort: "",
    proxyUsername: "",
    proxySecret: "",
    clearProxySecret: false,
    proxyJump: [],
    secret: "",
    passphrase: "",
    secondary: "",
    clearSecret: false,
    clearPassphrase: false,
    clearSecondary: false
  };
}

function profileToForm(profile) {
  return {
    ...emptyForm(),
    profileId: profile.profileId,
    name: profile.name,
    host: profile.host,
    port: String(profile.port),
    username: profile.username,
    authKind: profile.authKind,
    hostKeyMode: profile.hostKeyMode ?? "accept-new",
    agentForward: profile.agentForward === true,
    downloadRemoteHash: profile.downloadRemoteHash === true,
    groupId: profile.groupId ?? "",
    credentialId: profile.credentialId ?? "",
    defaultProjectPath: profile.defaultProjectPath ?? "",
    loginCommand: profile.loginCommand ?? "",
    execPolicy: profile.execPolicy ?? "",
    proxyType: profile.proxy?.type ?? "",
    proxyHost: profile.proxy?.host ?? "",
    proxyPort: profile.proxy ? String(profile.proxy.port) : "",
    proxyUsername: profile.proxy?.username ?? "",
    proxyJump: (profile.proxyJump ?? []).map((hop) => ({ ...hop, authKind: hop.authKind ?? "credential", password: "", privateKey: "", passphrase: "" }))
  };
}

async function credentialWrite(credentials, ref, value) {
  const response = await credentials.set(ref, value);
  if (response && !response.ok) throw new Error(response.error?.message ?? t("无法保存凭据"));
}

async function credentialUnset(credentials, ref) {
  const response = await credentials.unset(ref);
  if (response && !response.ok) throw new Error(response.error?.message ?? t("无法清除凭据"));
}

function readLegacyProfiles() {
  try {
    const value = JSON.parse(localStorage.getItem(LEGACY_PROFILES_KEY) ?? "[]");
    if (!Array.isArray(value)) return [];
    return value.filter((profile) => profile && typeof profile.host === "string" && typeof profile.username === "string");
  } catch {
    return [];
  }
}

/** Migrate only non-secret coordinates from older browser-local profiles. */
export async function migrateLegacyProfiles(api) {
  const legacy = readLegacyProfiles().filter((p) => String(p.host ?? "").trim() !== "");
  if (legacy.length === 0) return false;
  const remaining = [];
  for (const profile of legacy) {
    try {
      await api.profileSave({
        name: String(profile.name || profile.host).trim() || "SSH server",
        host: String(profile.host).trim(),
        port: Number(profile.port) || 22,
        username: String(profile.username).trim(),
        authKind: profile.authKind === "key" ? "key" : "password"
      });
    } catch {
      remaining.push(profile);
    }
  }
  try {
    if (remaining.length === 0) localStorage.removeItem(LEGACY_PROFILES_KEY);
    else localStorage.setItem(LEGACY_PROFILES_KEY, JSON.stringify(remaining));
  } catch {}
  return true;
}

function ResourceEditor({ initial, groups, profiles, sharedCredentials = [], credentials, api, defaultUsername = null, onClose, onSaved }) {
  const [form, setForm] = useState(() => initial ? profileToForm(initial) : emptyForm(defaultUsername));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const keyFileInput = useRef(null);
  // Two tabs instead of one ever-growing form: 基本 carries the coordinates and
  // credentials, 高级选项 the rarely-touched knobs. The dialog always opens on
  // 基本 — an editor that jumps tabs based on what is configured feels random
  // (operator ruling on the earlier auto-advance behavior).
  const [formTab, setFormTab] = useState("basic");
  const set = (key) => (event) => {
    const { type, checked, value } = event.target;
    setForm((current) => ({
      ...current,
      ...(["host", "port", "username"].includes(key) && value !== current[key] ? { downloadRemoteHash: false } : {}),
      [key]: type === "checkbox" ? checked : value
    }));
  };
  const addJump = () => setForm((current) => ({ ...current, proxyJump: [...current.proxyJump, { profileId: "" }] }));
  const updateJump = (index, key, value) => setForm((current) => ({ ...current, proxyJump: current.proxyJump.map((hop, i) => i === index ? { ...hop, [key]: value } : hop) }));
  const removeJump = (index) => setForm((current) => ({ ...current, proxyJump: current.proxyJump.filter((_, i) => i !== index) }));

  const importKey = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (file.size > 1024 * 1024) return setError(t("私钥文件不能超过 1 MB"));
    try {
      const secret = await file.text();
      if (!secret.trim()) throw new Error(t("所选私钥文件为空"));
      setForm((current) => ({ ...current, secret }));
      setError(null);
    } catch (cause) {
      setError(cause?.message ?? t("无法读取私钥文件"));
    }
  };

  const submit = async () => {
    if (!form.name.trim() || !form.host.trim() || !form.username.trim()) {
      setError(t("请填写名称、主机和用户名"));
      return;
    }
    if (!credentials) {
      setError(t("当前 DSH 未提供凭据服务，不能安全保存 SSH 认证信息"));
      return;
    }
    if (form.proxyJump.some((hop) => !hop.profileId)) {
      setError(t("请选择每台跳板服务器"));
      return;
    }
    if (form.proxyType) {
      const port = Number(form.proxyPort);
      if (!form.proxyHost.trim() || !Number.isInteger(port) || port < 1 || port > 65535) {
        setError(t("请填写代理地址和 1-65535 之间的端口"));
        return;
      }
    }
    setBusy(true);
    setError(null);
    try {
      // A truncated paste is the most common way a saved key ends up
      // "valid-looking but rejected by the server": catch it before anything
      // is persisted instead of surfacing later as a bare auth failure.
      if (form.authKind === "key" && form.secret.trim()) {
        const problem = privateKeyProblem(form.secret, form.passphrase);
        if (problem) {
          setError(problem);
          return;
        }
      }
      const saved = await api.profileSave({
        ...(form.profileId ? { profileId: form.profileId } : {}),
        name: form.name.trim(),
        host: form.host.trim(),
        port: Number(form.port) || 22,
        username: form.username.trim(),
        authKind: form.authKind,
        hostKeyMode: form.hostKeyMode,
        agentForward: form.agentForward === true,
        downloadRemoteHash: form.downloadRemoteHash,
        groupId: form.groupId || null,
        credentialId: form.credentialId || null,
        defaultProjectPath: form.defaultProjectPath.trim() || null,
        loginCommand: form.loginCommand.trim() || null,
        execPolicy: form.execPolicy || null,
        proxy: form.proxyType
          ? {
              type: form.proxyType,
              host: form.proxyHost.trim(),
              port: Number(form.proxyPort),
              ...(form.proxyUsername.trim() ? { username: form.proxyUsername.trim() } : {})
            }
          : null,
        proxyJump: form.proxyJump.map((hop) => ({ profileId: hop.profileId }))
      });
      const primaryRef = form.authKind === "password" ? saved.credentialRefs.password : saved.credentialRefs.privateKey;
      if (form.secret.trim()) await credentialWrite(credentials, primaryRef, form.secret);
      else if (form.clearSecret) await credentialUnset(credentials, primaryRef);
      if (form.authKind === "key") {
        if (form.passphrase) await credentialWrite(credentials, saved.credentialRefs.passphrase, form.passphrase);
        else if (form.clearPassphrase) await credentialUnset(credentials, saved.credentialRefs.passphrase);
      }
      // Proxy password: same rule as the SSH secrets — written only when the
      // operator typed one, cleared only when they asked to clear it.
      // Removing the proxy must not leave its password behind: the clear
      // checkbox disappears once the type is empty, so clear it here as well.
      // A password belongs to ONE proxy endpoint. Keeping it when the operator
      // points the resource at a different proxy would send proxy A's secret to
      // proxy B — a third party — and the placeholder ("leave empty to keep it")
      // makes that silent.
      const proxyIdentityChanged = initial !== undefined
        && (initial.proxy?.type ?? "") + "|" + (initial.proxy?.host ?? "") + "|" + (initial.proxy?.port ?? "") + "|" + (initial.proxy?.username ?? "")
          !== form.proxyType + "|" + form.proxyHost.trim() + "|" + (form.proxyType ? String(Number(form.proxyPort)) : "") + "|" + form.proxyUsername.trim();
      // Order matters: without a proxy, or against a different endpoint, the
      // typed value belongs to a configuration that no longer exists. Checking
      // "did they type something" first would store it as an orphan.
      if (!form.proxyType || proxyIdentityChanged) await credentialUnset(credentials, saved.credentialRefs.proxyPassword);
      else if (form.proxySecret.trim()) await credentialWrite(credentials, saved.credentialRefs.proxyPassword, form.proxySecret);
      else if (form.clearProxySecret) await credentialUnset(credentials, saved.credentialRefs.proxyPassword);
      // Optional second factor for dual-factor devices (AuthenticationMethods
      // password,publickey or the reverse): stored in the opposite-kind slot.
      const secondaryRef = form.authKind === "password" ? saved.credentialRefs.privateKey : saved.credentialRefs.password;
      if (form.secondary.trim()) await credentialWrite(credentials, secondaryRef, form.secondary);
      else if (form.clearSecondary) await credentialUnset(credentials, secondaryRef);
      // The saved username becomes the next new-server prefill: the host has
      // already persisted it by now; hand it up so this session's state keeps
      // up without a settings round-trip.
      await onSaved({ username: form.username.trim() });
      onClose();
    } catch (cause) {
      setError(cause?.message ?? String(cause));
    } finally {
      setBusy(false);
    }
  };

  const primaryConfigured = initial?.credentialConfigured;
  return (
    <div style={styles.backdrop} onClick={busy ? undefined : onClose}>
      <div className="dsh-ssh-ops-resource-modal" style={{ ...styles.dialog, width: 520 }} onClick={(event) => event.stopPropagation()}>
        <div style={styles.dialogTitle}>{form.profileId ? t("编辑 SSH 资源") : t("新增 SSH 资源")}</div>
        {/* Two fixed tabs, no sliding thumb: the thumb is sized for the
            three-tab settings strip and a half-width one reads as a stray box
            here. A plain selected state is enough for two choices. */}
        <div style={styles.formTabs} role="tablist" aria-label={t("资源信息与高级选项")}>
          <button type="button" role="tab" aria-selected={formTab === "basic"} onClick={() => setFormTab("basic")} style={formTab === "basic" ? styles.formTabActive : styles.formTab}>{t("基本")}</button>
          <button type="button" role="tab" aria-selected={formTab === "advanced"} onClick={() => setFormTab("advanced")} style={formTab === "advanced" ? styles.formTabActive : styles.formTab}>{t("高级选项")}</button>
        </div>
        {/* One shared 3-column grid for the coordinate rows: every column
            boundary sits at 1/3 and 2/3, so the three rows line up. */}
        {formTab === "basic" && <>
        <div style={styles.formGrid}>
          <Field label={t("名称")}><input value={form.name} onChange={set("name")} placeholder={t("阿里云生产环境")} style={styles.input} /></Field>
          <Field label={t("主机")} style={{ gridColumn: "span 2" }}><input value={form.host} onChange={set("host")} placeholder={t("example.com 或 IP 地址")} style={styles.input} /></Field>
          <Field label={t("端口")}><input value={form.port} onChange={set("port")} inputMode="numeric" style={styles.input} /></Field>
          <Field label={t("用户名")}><input value={form.username} onChange={set("username")} style={styles.input} /></Field>
          <Field label={t("分组")}>
            <select value={form.groupId} onChange={set("groupId")} style={styles.input}>
              <option value="">{t("未分组")}</option>
              {groups.map((group) => <option key={group.groupId} value={group.groupId}>{group.name}</option>)}
            </select>
          </Field>
          <Field label={t("认证方式")}>
            <select value={form.authKind} onChange={set("authKind")} style={styles.input}>
              <option value="password">{t("密码")}</option>
              <option value="key">{t("PEM / 私钥")}</option>
            </select>
          </Field>
          <Field label={t("共享凭据")} style={{ gridColumn: "span 2" }}>
            <select value={form.credentialId} onChange={set("credentialId")} style={styles.input}><option value="">{t("此服务器专属凭据")}</option>{sharedCredentials.filter((item) => item.authKind === form.authKind).map((item) => <option key={item.credentialId} value={item.credentialId}>{item.name}</option>)}</select>
          </Field>
        </div>
        <Field label={form.authKind === "password" ? t("密码") : t("私钥（PEM / .key）")} hint={primaryConfigured ? t("已保存；留空保持不变") : t("保存后仅显示已配置状态")}>
          {form.authKind === "password" ? (
            <input type="password" value={form.secret} onChange={set("secret")} style={styles.input} />
          ) : (
            <>
              <textarea value={form.secret} onChange={set("secret")} rows={4} style={{ ...styles.input, fontFamily: "monospace" }} />
              <input ref={keyFileInput} type="file" accept=".pem,.key,.rsa,.ed25519,.txt,text/plain" onChange={importKey} style={{ display: "none" }} />
              <button type="button" onClick={() => keyFileInput.current?.click()} style={styles.secondary}>{t("导入 PEM / 私钥文件")}</button>
            </>
          )}
          {primaryConfigured && <Check label={t("清除已保存的认证信息")} checked={form.clearSecret} onChange={set("clearSecret")} />}
        </Field>
        {form.authKind === "key" && (
          <Field label={t("私钥口令")} hint={initial?.passphraseConfigured ? t("已保存；留空保持不变") : t("可选")}>
            <input type="password" value={form.passphrase} onChange={set("passphrase")} style={styles.input} />
            {initial?.passphraseConfigured && <Check label={t("清除已保存的私钥口令")} checked={form.clearPassphrase} onChange={set("clearPassphrase")} />}
          </Field>
        )}
        <Field label={t("跳板机（ProxyJump）")}>
          {form.proxyJump.map((hop, index) => <div key={index} style={styles.jumpRow}><select value={hop.profileId ?? ""} onChange={(event) => updateJump(index, "profileId", event.target.value)} style={styles.input}><option value="">{t("选择已保存服务器")}</option>{profiles.filter((profile) => profile.profileId !== form.profileId).map((profile) => <option key={profile.profileId} value={profile.profileId}>{profile.name} · {profile.username}@{profile.host}:{profile.port}</option>)}</select><button type="button" onClick={() => removeJump(index)} style={styles.danger}>{t("移除")}</button></div>)}
          <button type="button" onClick={addJump} style={styles.secondary}>{t("＋ 添加跳板机")}</button>
        </Field>
        </>}
        {formTab === "advanced" && (
          <div style={styles.credentialColumns}>
            <Field label={t("默认项目目录")}>
              <input value={form.defaultProjectPath} onChange={set("defaultProjectPath")} placeholder={t("例如 /srv/apps/my-service")} style={styles.input} />
            </Field>
            <Field label={t("登录命令（可选）")} hint={t("设置后终端以该命令作为登录会话打开，替代服务器默认 shell")}>
              <input value={form.loginCommand} onChange={set("loginCommand")} placeholder={t("例如 bash -l")} style={styles.input} title={t("在默认 shell 不兼容的服务器（如 zsh）上填 bash -l 可临时改用 bash；命令即整个登录会话，想要正常 profile 加载请带 -l；留空按服务器默认。")} />
            </Field>
            {/* Workspace-level counterpart of 默认项目目录: that field is the
                resource-wide default path, this one pins a specific DSH
                workspace to a directory on this very server. */}
            <div style={{ gridColumn: "span 2", minWidth: 0 }}>
              {form.profileId
                ? <ResourceWorkspaces api={api} profileId={form.profileId} projectPath={form.defaultProjectPath} />
                : <div style={styles.advNotice}>{t("远程工作区需要先保存这台服务器——保存后回到「高级选项」即可把工作区绑定到它的目录。")}</div>}
            </div>
            <div style={{ gridColumn: "span 2", minWidth: 0 }}>
              <Field label={t("网络代理（可选）")} hint={t("作用于本资源建立的第一条连接：有跳板机时是第一台跳板。")}>
                <div style={{ display: "grid", gap: 6 }}>
                  <select value={form.proxyType} onChange={set("proxyType")} style={styles.input}>
                    <option value="">{t("不使用代理")}</option>
                    <option value="socks5">SOCKS5</option>
                    <option value="http">HTTP CONNECT</option>
                  </select>
                  {form.proxyType && <>
                    <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 2fr) minmax(0, 1fr)", gap: 6 }}>
                      <input value={form.proxyHost} onChange={set("proxyHost")} placeholder={t("代理地址，如 127.0.0.1")} style={styles.input} />
                      <input value={form.proxyPort} onChange={set("proxyPort")} placeholder={form.proxyType === "socks5" ? "1080" : "8080"} inputMode="numeric" style={styles.input} />
                    </div>
                    <input value={form.proxyUsername} onChange={set("proxyUsername")} placeholder={t("代理用户名（可选，无需认证可留空）")} style={styles.input} />
                    <input type="password" value={form.proxySecret} onChange={set("proxySecret")} placeholder={initial?.proxyPasswordConfigured ? t("已保存代理密码；留空保持不变") : t("代理密码（可选）")} style={styles.input} />
                    {initial?.proxyPasswordConfigured && <Check label={t("清除已保存的代理密码")} checked={form.clearProxySecret} onChange={set("clearProxySecret")} />}
                  </>}
                </div>
              </Field>
            </div>
            <Field label={t("主机指纹校验")}>
              <select value={form.hostKeyMode} onChange={set("hostKeyMode")} style={styles.input}>
                <option value="accept-new">{hostKeyModeLabels()["accept-new"]}</option>
                <option value="verify">{hostKeyModeLabels().verify}</option>
                <option value="off">{hostKeyModeLabels().off}</option>
              </select>
            </Field>
            <Field label={t("第二因素（可选）")}>
              {form.authKind === "password" ? (
                <textarea
                  value={form.secondary}
                  onChange={(event) => {
                    set("secondary")(event);
                    // Match the single-line inputs around it when empty; pasted
                    // PEM grows the box up to a small cap, then it scrolls.
                    const el = event.target;
                    el.style.height = "auto";
                    el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
                  }}
                  rows={1}
                  style={{ ...styles.input, fontFamily: "monospace", resize: "none", overflowY: "auto" }}
                  placeholder={t("双因素设备才需要填写")}
                  title={t("防火墙/交换机启用 AuthenticationMethods password+publickey 双因素认证时填写；PEM 可直接粘贴，输入框随内容自动长高")}
                />
              ) : (
                <input
                  type="password"
                  value={form.secondary}
                  onChange={set("secondary")}
                  style={styles.input}
                  placeholder={t("双因素设备才需要填写")}
                  title={t("防火墙/交换机启用 AuthenticationMethods publickey,password 双因素认证时填写")}
                />
              )}
              {initial?.secondaryConfigured && <Check label={t("清除已保存的第二因素")} checked={form.clearSecondary} onChange={set("clearSecondary")} />}
            </Field>
            <Field label={t("SSH Agent 转发")} hint={t("连接后可从这台服务器的终端用本机密钥继续登录更深层的机器")}>
              <Check label={t("转发本机 ssh-agent（需本机已运行）")} checked={form.agentForward} onChange={set("agentForward")} />
            </Field>
            <Field label={t("下载校验")} hint={t("仅在 SSH 命令与 SFTP 使用同一文件系统且相同路径指向同一文件时开启。")}>
              <Check label={t("在服务器上计算 SHA-256，避免重复传输")} checked={form.downloadRemoteHash} onChange={set("downloadRemoteHash")} />
            </Field>
            <Field label={t("执行策略")} hint={t("覆盖全局 AI 命令拦截档位；生产机保持「跟随全局设置」即可")}>
              <select value={form.execPolicy} onChange={set("execPolicy")} style={styles.input}>
                <option value="">{t("跟随全局设置")}</option>
                <option value="standard">{t("标准")}</option>
                <option value="custom">{t("自定义放行")}</option>
                <option value="allowAll">{t("全部放行")}</option>
              </select>
            </Field>
          </div>
        )}
        {error && <div style={styles.error} role="alert">{error}</div>}
        <div style={styles.actions}>
          <button type="button" disabled={busy} onClick={onClose} style={styles.secondary}>{t("取消")}</button>
          <button type="button" disabled={busy} onClick={submit} style={styles.primary}>{busy ? t("保存中…") : t("保存资源")}</button>
        </div>
      </div>
    </div>
  );
}

function Field({ label, hint, children, style }) {
  return <label style={{ ...styles.field, ...style }}><span>{label}</span>{hint && <small style={styles.hint}>{hint}</small>}{children}</label>;
}

function Check({ label, checked, onChange }) {
  return <label style={styles.check}><input type="checkbox" checked={checked} onChange={onChange} />{label}</label>;
}

function ImportSourceDialog({ onSelect, onClose }) {
  return <div style={styles.backdrop}><div className="dsh-ssh-ops-resource-modal" style={styles.dialog} role="dialog" aria-modal="true" aria-label={t("导入服务器")}>
    <div style={styles.dialogTitle}>{t("导入服务器")}</div>
    <div style={styles.actions}>
      <button type="button" onClick={onClose} style={styles.secondary}>{t("取消")}</button>
      <button type="button" onClick={() => onSelect("import")} style={styles.secondary}>{t("加密备份文件")}</button>
      <button type="button" onClick={() => onSelect("ssh-config")} style={styles.primary}>{t("从 SSH 配置导入")}</button>
    </div>
  </div></div>;
}

function OpenSshImportDialog({ api, groups, profiles, onClose, onImported }) {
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

function ResourceBackupDialog({ mode, api, onClose, onImported }) {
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

function SharedCredentialEditor({ initial, credentials, api, onClose, onSaved }) {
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
function ShieldIcon({ trusted }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ display: "block" }}>
      <path d="M12 3.2 19 6v5.1c0 4.2-2.7 7.9-7 9.7-4.3-1.8-7-5.5-7-9.7V6l7-2.8Z" stroke={trusted ? "#30c77a" : "#9aa3af"} strokeWidth="1.8" strokeLinejoin="round" />
      {trusted && <path d="m8.7 12.1 2.1 2.1 4.5-4.7" stroke="#30c77a" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />}
    </svg>
  );
}

function ActionIcon({ kind }) {
  const common = { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true };
  if (kind === "connect") return <svg {...common}><path d="M9 15 15 9" /><path d="M10 6h8v8" /><path d="M19 14v3a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h3" /></svg>;
  if (kind === "disconnect") return <svg {...common}><path d="M8 8 16 16M16 8l-8 8" /><path d="M19 14v3a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h3" /></svg>;
  if (kind === "edit") return <svg {...common}><path d="m5 19 3.8-.8L18 9a2.1 2.1 0 0 0-3-3l-9.2 9.2L5 19Z" /><path d="m13.5 7.5 3 3" /></svg>;
  if (kind === "delete") return <svg {...common}><path d="M4 7h16M10 11v5m4-5v5M9 7l1-2h4l1 2m-9 0 1 12h10l1-12" /></svg>;
  return <svg {...common}><path d="M8 8v8m8-8v8" /></svg>;
}

/** Modal to view / copy / forget one trusted host's fingerprint. */
function HostKeyPopup({ host, port, known, copied, onCopy, onForget, forgetBusy, onClose }) {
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

export function SshResources({ api, credentials, pluginManager, openPluginManager }) {
  // Repaint on language change: every t() call below re-evaluates per render.
  useLanguage();
  const [profiles, setProfiles] = useState([]);
  const [sharedCredentials, setSharedCredentials] = useState([]);
  const [credentialEditor, setCredentialEditor] = useState(null);
  const [backupMode, setBackupMode] = useState(null);
  const [groups, setGroups] = useState([]);
  // Resource groups begin collapsed, keeping a long server list compact until
  // the user opens the group they need. This is display-only state.
  const [expandedGroups, setExpandedGroups] = useState(() => new Set());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [editor, setEditor] = useState(null);
  const [connecting, setConnecting] = useState(null);
  const [newGroupName, setNewGroupName] = useState("");
  const [resourceQuery, setResourceQuery] = useState("");
  const [connectedProfiles, setConnectedProfiles] = useState(null);
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [setupTab, setSetupTab] = useState("groups");
  const [featureSettings, setFeatureSettings] = useState(null);
  const [diagnosisProfile, setDiagnosisProfile] = useState(null);
  const [featureSaving, setFeatureSaving] = useState(false);
  const [knownHosts, setKnownHosts] = useState([]);
  const [forgetBusy, setForgetBusy] = useState(null);
  const [copiedHostKey, setCopiedHostKey] = useState(null);
  const [hostKeyPopup, setHostKeyPopup] = useState(null);
  // null = not loaded yet; the checkbox stays disabled until the host answers.
  const [agentAutoConnect, setAgentAutoConnect] = useState(null);
  const [agentSaving, setAgentSaving] = useState(false);
  // Execution policy (AI high-risk command gate): null = loading; the segment
  // and checklist stay disabled until the host answers.
  const [execPolicy, setExecPolicy] = useState(null);
  const [execPolicyAllow, setExecPolicyAllow] = useState([]);
  const [exactRules, setExactRules] = useState([]);
  const [ruleDraft, setRuleDraft] = useState("");
  const [policyCategories, setPolicyCategories] = useState([]);
  const [policySaving, setPolicySaving] = useState(false);
  // Username the new-server form prefills: auto-remembered host-side from the
  // last profileSave (issue #36 feedback) — no manual knob, null falls back
  // to "root". Loaded once with the rest of the settings; updated locally
  // again whenever an editor saves.
  const [defaultUsername, setDefaultUsername] = useState(null);
  const [updateOpen, setUpdateOpen] = useState(false);
  const [installKind, setInstallKind] = useState(null);
  const updateSequence = React.useRef(0);
  const openUpdateDialog = async () => {
    const sequence = ++updateSequence.current;
    setInstallKind(null);
    setUpdateOpen(true);
    const kind = await inspectInstallation(pluginManager);
    if (sequence === updateSequence.current) setInstallKind(kind);
  };

  const refresh = async ({ showLoading = true } = {}) => {
    // Poll ticks must not flip the loading flag: the list would unmount and
    // remount every 5 seconds (flicker, scroll and focus loss).
    if (showLoading) setLoading(true);
    try {
      const [profileResult, groupResult, knownResult, credentialResult] = await Promise.all([
        api.profileList(),
        api.groupList(),
        api.listKnownHosts?.().catch(() => ({ hosts: [] })) ?? { hosts: [] },
        api.credentialList()
      ]);
      setProfiles(profileResult.profiles);
      setGroups(groupResult.groups);
      setKnownHosts(knownResult.hosts ?? []);
      setSharedCredentials(credentialResult.credentials ?? []);
      // Deliberately no setError(null) here: this also runs on a 5s poll, and
      // wiping the banner would erase a connect failure before anyone reads it.
      // User actions clear the error when they start.
    } catch (cause) {
      setError(cause?.message ?? String(cause));
    } finally {
      if (showLoading) setLoading(false);
    }
  };

  useEffect(() => {
    let alive = true;
    (async () => {
      try { await migrateLegacyProfiles(api); } catch {}
      // The auto-connect switch is a stored operator setting, not polled live
      // data: load it once and let the toggle own it from there.
      try {
        const settings = await api.agentSettingsGet();
        if (alive) {
          if (settings.features) {
            setFeatureSettings(settings);
            sshUiSetFeatures(settings.features);
          }
          setAgentAutoConnect(settings.agentAutoConnect === true);
          setExecPolicy(settings.execPolicy ?? "standard");
          setExecPolicyAllow(settings.execPolicyAllow ?? []);
          setExactRules(settings.execPolicyExact ?? []);
          setRuleDraft((settings.execPolicyExact ?? []).join("\n"));
          setPolicyCategories(settings.categories ?? []);
          setDefaultUsername(settings.defaultUsername ?? null);
        }
      } catch {
        if (alive) {
          setAgentAutoConnect(false);
          setExecPolicy("standard");
        }
      }
      if (alive) await refresh();
    })();
    // The connected badge reflects live server-side connections, which also
    // change from outside this page (SSH panel ×, agent, disconnects). Poll
    // so the badge and its 断开 control never go stale.
    let checking = false;
    const refreshStatus = async () => {
      if (checking || document.hidden) return;
      checking = true;
      try {
        const { profileIds } = await api.profileConnectionStatus();
        if (alive) setConnectedProfiles(new Set(profileIds));
      } catch { /* Keep the last known connection status. */ }
      finally { checking = false; }
    };
    void refreshStatus();
    const timer = setInterval(refreshStatus, 5000);
    return () => { alive = false; clearInterval(timer); };
  }, [api]);

  const toggleAgentAutoConnect = async (event) => {
    const next = event.target.checked;
    setAgentSaving(true);
    try {
      const saved = await api.agentSettingsSave(next);
      setAgentAutoConnect(saved.agentAutoConnect === true);
      setError(null);
    } catch (cause) {
      // Optimistic flip is rolled back so the checkbox never lies about what
      // the host will enforce.
      setError(cause?.message ?? String(cause));
      setAgentAutoConnect(!next);
    } finally {
      setAgentSaving(false);
    }
  };

  const saveFeature = async (key, value) => {
    setFeatureSaving(true);
    try {
      const saved = await api.saveFeatureSettings({ [key]: value });
      setFeatureSettings(saved);
      sshUiSetFeatures(saved.features);
      setError(null);
    } catch (error) {
      setError(error?.message ?? String(error));
    } finally {
      setFeatureSaving(false);
    }
  };

  /**
   * Persist the global execution policy and (for the custom tier) the released
   * categories. Saves carry the auto-connect switch too, since the settings
   * row is one record — the current state travels with the policy.
   */
  const saveExecPolicy = async (policy, allow, exact) => {
    setPolicySaving(true);
    try {
      const saved = await api.agentSettingsSave(agentAutoConnect === true, policy, allow, undefined, exact);
      setExecPolicy(saved.execPolicy ?? "standard");
      setExecPolicyAllow(saved.execPolicyAllow ?? []);
      setExactRules(saved.execPolicyExact ?? []);
      if (exact !== undefined) setRuleDraft((saved.execPolicyExact ?? []).join("\n"));
      setError(null);
    } catch (cause) {
      setError(cause?.message ?? String(cause));
    } finally {
      setPolicySaving(false);
    }
  };

  const chooseExecPolicy = (policy) => {
    if (policySaving || execPolicy === null || policy === execPolicy) return;
    // Loosening is the direction that can destroy data, so it asks first —
    // the same rule (and the same wording) the terminal panel's policy pill
    // follows. Tightening applies at once, because nobody needs to confirm
    // making the gate stricter.
    if (TIER_ORDER[policy] > TIER_ORDER[execPolicy]) {
      const detail = execPolicyLooseningDetail(policy, execPolicyAllow.length);
      if (!window.confirm(`${t(`确认放宽为「${execPolicyLabel(policy)}」？`)}\n\n${detail}`)) return;
    }
    void saveExecPolicy(policy, execPolicyAllow);
  };

  const saveExactRules = () => {
    const rules = [...new Set(ruleDraft.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
    if (rules.some((rule) => !exactRules.includes(rule)) && !window.confirm(t("保存后，AI 可在使用自定义放行策略的连接上直接执行新增的精确命令。继续吗？"))) return;
    void saveExecPolicy("custom", execPolicyAllow, rules);
  };

  const togglePolicyCategory = (key) => {
    if (policySaving) return;
    const next = execPolicyAllow.includes(key)
      ? execPolicyAllow.filter((item) => item !== key)
      : [...execPolicyAllow, key];
    void saveExecPolicy("custom", next);
  };

  const connect = async (profile) => {
    setConnecting(profile.profileId);
    setError(null);
    try {
      // Fast-fail budget: an unreachable host settles in ~15s with a clear
      // error instead of a minute of silent retrying; the user can also
      // cancel the pending handshake explicitly.
      const connection = await api.profileConnect({ profileId: profile.profileId, readyTimeout: 15000, retries: 0 });
      const session = await api.openSession(connection.connectionId, 100, 30);
      if (profile.defaultProjectPath) {
        await api.changeDirectory(session.sessionId, profile.defaultProjectPath);
        sshUiSetProjectTarget(connection.connectionId, profile.defaultProjectPath);
      }
      const listed = await api.list();
      sshUiSetConnections(listed.connections);
      // This page owns no pane, so queue the connection for one to pick up and
      // ask the host to reveal the terminal. Without both halves a connect here
      // opened nothing and the new server never appeared in the panel.
      requestPaneOpen(connection.connectionId);
      // A successful connect must clear any stale panel error (e.g. an earlier
      // host-key mismatch) so the error bar doesn't linger after recovery.
      sshUiSetError(null);
      sshUiRequestSurface();
      await refresh();
    } catch (cause) {
      if (cause?.code === "connect-cancelled") return;
      const message = cause?.message ?? String(cause);
      sshUiSetError(message);
      setError(message);
    } finally {
      setConnecting(null);
    }
  };

  const cancelConnect = async (profile) => {
    try { await api.cancelProfileConnect({ profileId: profile.profileId }); } catch {}
    setConnecting(null);
  };

  const remove = async (profile) => {
    if (!window.confirm(t(`删除 SSH 资源“${profile.name}”？这会删除该资源保存的凭据，但不会断开已经建立的连接。`))) return;
    try {
      await api.profileDelete(profile.profileId);
      // Also drop the saved host-key trust record so the deleted server does
      // not linger in the "trusted hosts (not saved as resources)" group.
      try { await api.forgetHostKey(profile.host, profile.port); } catch {}
      await refresh();
    } catch (cause) {
      setError(cause?.message ?? String(cause));
    }
  };

  const disconnectProfile = async (profile) => {
    setError(null);
    try {
      await api.profileDisconnect(profile.profileId);
      await refresh();
    } catch (cause) {
      setError(cause?.message ?? String(cause));
    }
  };

  const createGroup = async () => {
    const name = newGroupName.trim();
    if (!name) return;
    setCreatingGroup(true);
    try {
      await api.groupSave({ name });
      setNewGroupName("");
      await refresh();
    } catch (cause) {
      setError(cause?.message ?? String(cause));
    } finally {
      setCreatingGroup(false);
    }
  };

  const deleteGroup = async (group) => {
    if (!window.confirm(t(`删除分组“${group.name}”？其中 ${group.profileCount} 台服务器会移到“未分组”，不会断开已建立的连接。`))) return;
    try {
      await api.groupDelete(group.groupId);
      await refresh();
    } catch (cause) {
      setError(cause?.message ?? String(cause));
    }
  };

  const forgetHost = async (host, port, confirmMessage) => {
    if (!window.confirm(confirmMessage ?? t(`忘记 ${host}:${port} 的主机指纹？下次连接将重新信任该服务器当前指纹。仅当服务器被合法重装/更换时才应操作。`))) return;
    const key = `${host}:${port}`;
    setForgetBusy(key);
    try {
      await api.forgetHostKey(host, port);
      await refresh();
    } catch (cause) {
      setError(cause?.message ?? String(cause));
    } finally {
      setForgetBusy(null);
    }
  };

  const copyHostFingerprint = async (host, port, fingerprint) => {
    const key = `${host}:${port}`;
    try {
      if (!navigator.clipboard?.writeText) throw new Error(t("当前环境不支持复制到剪贴板"));
      await navigator.clipboard.writeText(`SHA256:${fingerprint}`);
      setCopiedHostKey(key);
      setTimeout(() => setCopiedHostKey((current) => current === key ? null : current), 1500);
    } catch (cause) {
      setError(cause?.message ?? t("无法复制主机指纹"));
    }
  };

  const removeSharedCredential = async (item) => {
    if (!window.confirm(t(`删除共享凭据“${item.name}”？仍被服务器或跳板机引用时不会删除。`))) return;
    try {
      await api.credentialDelete(item.credentialId);
      await refresh({ showLoading: false });
    } catch (cause) {
      setError(cause?.message ?? String(cause));
    }
  };

  const groupedProfiles = new Map(groups.map((group) => [group.groupId, []]));
  const ungrouped = [];
  const query = resourceQuery.trim().toLowerCase();
  let visibleProfiles = 0;
  for (const saved of profiles) {
    if (query && ![saved.name, saved.host, `${saved.host}:${saved.port}`, saved.username, saved.groupName].some((value) => value?.toLowerCase().includes(query))) continue;
    visibleProfiles += 1;
    const profile = connectedProfiles ? { ...saved, connected: connectedProfiles.has(saved.profileId) } : saved;
    const bucket = profile.groupId === null ? undefined : groupedProfiles.get(profile.groupId);
    if (bucket === undefined) ungrouped.push(profile);
    else bucket.push(profile);
  }
  // Known hosts addressed by host:port so each saved-server card shows a green
  // shield when trusted; hosts trusted without a saved resource get a tail row.
  const knownByHost = new Map(knownHosts.map((h) => [`${h.host}:${h.port}`, h]));
  const matchedHostKeys = new Set(profiles.map((p) => `${p.host}:${p.port}`));
  const unmatchedKnownHosts = knownHosts.filter((h) => !matchedHostKeys.has(`${h.host}:${h.port}`));

  const toggleGroup = (key) => {
    setExpandedGroups((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const renderProfiles = (items) => items.length === 0 ? null : <div style={styles.list}>{items.map((profile) => (
    <div key={profile.profileId} style={styles.card}>
      <div style={styles.cardMain}>
        <div style={styles.cardTitle}>{profile.name}{profile.connected && <span style={styles.connected}>{t("已连接")}</span>}</div>
        <div style={styles.address}>{profile.username}@{profile.host}:{profile.port}</div>
        {profile.defaultProjectPath && <div style={styles.meta}>{t(`项目：${profile.defaultProjectPath}`)}</div>}
      </div>
      <div style={styles.cardActions}>
        {(() => {
          const kh = knownByHost.get(`${profile.host}:${profile.port}`);
          return (
            <button type="button" disabled={!kh} onClick={() => kh && setHostKeyPopup(kh)} title={kh ? t(`已信任主机指纹（${kh.algorithm}）· 点击查看/复制/忘记`) : t("尚未信任该主机指纹")} aria-label={kh ? t(`查看 ${profile.host}:${profile.port} 的主机指纹`) : t("尚未信任主机指纹")} style={styles.iconButton}><ShieldIcon trusted={!!kh} /></button>
          );
        })()}
        {typeof api.profileDiagnose === "function" && <button type="button" onClick={() => setDiagnosisProfile(profile)} style={styles.actionTextButton}>{t("测试连接")}</button>}
        {profile.connected && <button type="button" onClick={() => disconnectProfile(profile)} title={t("断开连接")} aria-label={t(`断开 ${profile.name}`)} style={styles.actionTextButton}>{t("断开")}</button>}
        <button type="button" disabled={connecting === profile.profileId || !profile.credentialConfigured} onClick={() => connect(profile)} title={connecting === profile.profileId ? t("连接中") : profile.defaultProjectPath ? t(`进入项目 ${profile.defaultProjectPath}`) : t("连接并打开终端")} aria-label={profile.defaultProjectPath ? t(`进入 ${profile.name} 的项目目录`) : t(`连接 ${profile.name}`)} style={{ ...styles.actionTextButton, ...styles.actionTextPrimary }}>{connecting === profile.profileId ? t("连接中") : profile.defaultProjectPath ? t("进入项目") : t("连接")}</button>
        {connecting === profile.profileId && <button type="button" onClick={() => cancelConnect(profile)} title={t("取消连接")} aria-label={t(`取消连接 ${profile.name}`)} style={styles.iconButton}><ActionIcon kind="disconnect" /></button>}
        <button type="button" onClick={() => setEditor({ mode: "edit", profile })} title={t("编辑服务器")} aria-label={t(`编辑 ${profile.name}`)} style={styles.iconButton}><ActionIcon kind="edit" /></button>
        <button type="button" onClick={() => remove(profile)} title={t("删除服务器")} aria-label={t(`删除 ${profile.name}`)} style={{ ...styles.iconButton, ...styles.iconDanger }}><ActionIcon kind="delete" /></button>
      </div>
    </div>
  ))}</div>;

  return (
    <div style={styles.page}>
      <ResourceFormTheme />
      <div style={styles.pageHeader}>
        <div style={styles.titleRow}>
          <h2 style={styles.heading}>{t("SSH 资源")}</h2>
          <span className="dsh-ssh-ops-version" title={t("当前安装的插件版本")}>v{PLUGIN_VERSION}</span>
        </div>
        <div style={styles.titleLinks}>
          <a className="dsh-ssh-ops-ubtn outline" href={GITHUB_URL} target="_blank" rel="noreferrer" title={GITHUB_URL}>
            <span className="dsh-ssh-ops-ubtn-icon"><GitHubMarkIcon /></span>GitHub
          </a>
          <button type="button" className="dsh-ssh-ops-ubtn outline" onClick={openUpdateDialog}>
            <span className="dsh-ssh-ops-ubtn-icon"><RefreshIcon /></span>{t("更新指引")}
          </button>
        </div>
      </div>
      <div className="dsh-ssh-ops-segmented" style={styles.segmented} role="tablist" aria-label={t("SSH 资源设置")}>
        <span className="dsh-ssh-ops-segmented-thumb" aria-hidden="true" style={{ ...styles.segmentThumb, transform: `translateX(calc(${["groups", "credentials", "policy", "features"].indexOf(setupTab)} * (100% + 3px)))` }} />
        <button type="button" role="tab" aria-selected={setupTab === "groups"} onClick={() => setSetupTab("groups")} className="dsh-ssh-ops-segment" style={setupTab === "groups" ? styles.segmentActive : styles.segment}>{t("服务器分组")}</button>
        <button type="button" role="tab" aria-selected={setupTab === "credentials"} onClick={() => setSetupTab("credentials")} className="dsh-ssh-ops-segment" style={setupTab === "credentials" ? styles.segmentActive : styles.segment}>{t("共享 SSH 凭据")}</button>
        <button type="button" role="tab" aria-selected={setupTab === "policy"} onClick={() => setSetupTab("policy")} className="dsh-ssh-ops-segment" style={setupTab === "policy" ? styles.segmentActive : styles.segment}>{t("AI 命令执行策略")}</button>
        <button type="button" role="tab" aria-selected={setupTab === "features"} onClick={() => setSetupTab("features")} className="dsh-ssh-ops-segment" style={setupTab === "features" ? styles.segmentActive : styles.segment}>{t("功能开关")}</button>
      </div>
      {error && <div style={styles.error} role="alert">{error}</div>}
      {setupTab === "features" && (featureSettings?.features ? <div style={styles.featureGrid}>
        <section style={styles.groupPanel}>
          <h3 style={styles.sectionTitle}>{t("对话中的 AI 工具")}</h3>
          <p style={styles.sectionHint} role="status">{featureSettings.toolRestartRequired ? t("工具设置已保存，重启 DSH 后生效。") : t("修改 AI 工具开关后需重启 DSH。")}</p>
          <div style={styles.settingRows}>
            {[
              ["dbTools", t("数据库工具")],
              ["tunnelTools", t("端口转发工具")],
              ["logTools", t("会话日志工具")]
            ].map(([key, label]) => <label key={key} style={styles.settingRow}>
              <span>{label}{key === "dbTools" && featureSettings.dbToolsLocked && <small style={styles.settingDetail}>{t("数据库工具已由 DSH_SSH_OPS_REGISTER_DB_TOOLS 环境变量关闭。")}</small>}</span>
              <input type="checkbox" style={styles.settingCheck} checked={featureSettings.features[key] !== false} disabled={featureSaving || (key === "dbTools" && featureSettings.dbToolsLocked)} onChange={(event) => saveFeature(key, event.target.checked)} />
            </label>)}
          </div>
        </section>
        <section style={styles.groupPanel}>
          <h3 style={styles.sectionTitle}>{t("SSH 面板内的可选标签")}</h3>
          <p style={styles.sectionHint}>{t("控制面板内显示的子标签。终端始终可用，保存后立即生效。")}</p>
          <div style={styles.settingRows}>
            {[
              ["showDatabase", t("数据库")],
              ["showTunnels", t("转发")],
              ["showSnippets", t("快捷命令")],
              ["showLogs", t("日志")]
            ].map(([key, label]) => <label key={key} style={styles.settingRow}>
              <span>{label}</span>
              <input type="checkbox" style={styles.settingCheck} checked={featureSettings.features[key] !== false} disabled={featureSaving} onChange={(event) => saveFeature(key, event.target.checked)} />
            </label>)}
          </div>
        </section>
      </div> : <div style={styles.empty}>{t("暂时无法读取功能开关，请确认宿主插件已重新加载。")}</div>)}
      {setupTab === "credentials" && <section style={styles.groupPanel}>
        <div style={styles.sectionBar}>
          <h3 style={styles.sectionTitle}>{t("共享 SSH 凭据")}</h3>
          <button type="button" onClick={() => setCredentialEditor({})} style={styles.primary}>{t("新增共享凭据")}</button>
        </div>
        {loading ? <div style={styles.empty}>{t("加载 SSH 资源中…")}</div> : sharedCredentials.length === 0 ? (
          <div style={styles.empty}>{t("还没有共享凭据。")}</div>
        ) : <div style={styles.settingRows}>
          {sharedCredentials.map((item) => <div key={item.credentialId} style={styles.settingRow}>
            <div>
              <div style={styles.credentialName}>{item.name}</div>
              <small style={styles.settingDetail}>
                {item.authKind === "key" ? t("私钥") : t("密码")}
                {item.secondaryConfigured ? " + " + (item.authKind === "key" ? t("密码") : t("私钥")) : ""}
                {" · "}{item.credentialConfigured ? t("已保存") : t("未配置")}
              </small>
            </div>
            <div style={styles.credentialActions}>
              <button type="button" onClick={() => setCredentialEditor(item)} title={t(`编辑共享凭据 ${item.name}`)} aria-label={t(`编辑共享凭据 ${item.name}`)} style={styles.iconButton}><ActionIcon kind="edit" /></button>
              <button type="button" onClick={() => removeSharedCredential(item)} title={t(`删除共享凭据 ${item.name}`)} aria-label={t(`删除共享凭据 ${item.name}`)} style={{ ...styles.iconButton, ...styles.iconDanger }}><ActionIcon kind="delete" /></button>
            </div>
          </div>)}
        </div>}
      </section>}
      {setupTab === "policy" && <div style={styles.sectionStack}>
        <section style={styles.groupPanel}>
          <h3 style={styles.sectionTitle}>{t("AI 命令执行策略")}</h3>
          <p style={styles.sectionHint}>{t("控制 AI（agent）发起的破坏性命令拦截强度。你在右侧终端亲手敲的命令不受影响。")}</p>
          <div style={styles.policySegments} role="radiogroup" aria-label={t("AI 命令执行策略")}>
            {["standard", "custom", "allowAll"].map((tier) => (
              <button
                key={tier}
                type="button"
                role="radio"
                aria-checked={execPolicy === tier}
                disabled={execPolicy === null || policySaving}
                onClick={() => chooseExecPolicy(tier)}
                style={{
                  ...styles.policySegment,
                  ...(tier === "allowAll" ? styles.policySegmentAllowAll : {}),
                  ...(execPolicy === tier ? { ...styles.policySegmentActive, ...(tier === "allowAll" ? styles.policySegmentAllowAllActive : {}) } : {})
                }}
                title={
                  tier === "standard" ? t("破坏性命令一律拦截，由操作者在会话内审批后才执行")
                  : tier === "custom" ? t("放行勾选的类别及精确匹配的命令")
                  : t("AI 可直接执行任何命令，含不可逆删除（不进回收站）")
                }
              >
                {tier === "standard" ? t("标准") : tier === "custom" ? t("自定义放行") : t("全部放行")}
              </button>
            ))}
          </div>
          {execPolicy === "custom" && (
            <div style={styles.sectionStack}>
              <div style={styles.policyChecklist}>
                {policyCategories.map((category) => (
                  <label key={category.key} style={styles.policyCheckItem}>
                    <input
                      type="checkbox"
                      checked={execPolicyAllow.includes(category.key)}
                      disabled={policySaving || execPolicy === null}
                      onChange={() => togglePolicyCategory(category.key)}
                      style={styles.policyCheckBox}
                    />
                    <span>{t(category.label)}</span>
                  </label>
                ))}
              </div>
              <Field label={t("精确放行命令")} hint={t("每行一条完整命令，最多 32 条。命令和参数须完全匹配。规则作用于所有采用「自定义放行」的连接。")}>
                <textarea value={ruleDraft} rows={4} spellCheck={false} disabled={policySaving} onChange={(event) => setRuleDraft(event.target.value)} style={{ ...styles.input, fontFamily: "monospace" }} />
                <button type="button" disabled={policySaving || ruleDraft === exactRules.join("\n")} onClick={saveExactRules} style={{ ...styles.secondary, alignSelf: "flex-start" }}>{t("保存精确规则")}</button>
              </Field>
            </div>
          )}
          {execPolicy === "allowAll" && (
            <div style={{ ...styles.policyHint, color: "#f07171" }}>
              {t("全部放行后，AI 删除文件不进回收站、可直接格式化磁盘或重启关机。仅建议用于测试或可丢弃的环境。")}
            </div>
          )}
        </section>
        <section style={styles.groupPanel}>
          <label style={styles.settingRow}>
            <span>
              <strong style={styles.sectionTitle}>{t("AI 自动连接")}</strong>
              <small style={styles.settingDetail}>{t("允许 AI 按名称连接已保存的服务器。")}</small>
            </span>
            <input type="checkbox" checked={agentAutoConnect === true} disabled={agentAutoConnect === null || agentSaving} onChange={toggleAgentAutoConnect} style={styles.settingCheck} />
          </label>
          {featureSettings?.features && <label style={styles.settingRow}>
            <span>
              <strong style={styles.sectionTitle}>{t("AI 连上服务器后打开右侧终端")}</strong>
              <small style={styles.settingDetail}>{t("关闭后，右侧不会自动打开。AI 仍可连接，你可以从会话顶部手动打开「SSH 终端」。")}</small>
            </span>
            <input type="checkbox" checked={featureSettings.features.autoRevealSidebar !== false} disabled={featureSaving} onChange={(event) => saveFeature("autoRevealSidebar", event.target.checked)} style={styles.settingCheck} />
          </label>}
        </section>
      </div>}
      {diagnosisProfile && <ConnectionDiagnostics api={api} profile={diagnosisProfile} onClose={() => setDiagnosisProfile(null)} styles={styles} />}
      {setupTab === "groups" && <div style={styles.sectionStack}>
        <section style={styles.groupPanel}>
          <div style={styles.sectionBar}>
            <h3 style={styles.sectionTitle}>{t("已保存的服务器")}</h3>
            <div style={styles.toolbarActions}>
              <button type="button" onClick={() => setBackupMode("choose")} style={styles.secondary}>{t("导入")}</button>
              <button type="button" onClick={() => setBackupMode("export")} style={styles.secondary}>{t("导出")}</button>
              <button type="button" style={styles.primary} onClick={() => setEditor({ mode: "new" })}>{t("新增服务器")}</button>
            </div>
          </div>
          {profiles.length > 0 && <input type="search" value={resourceQuery} onChange={(event) => setResourceQuery(event.target.value)}
            aria-label={t("搜索服务器")} placeholder={t("按名称、地址或分组搜索服务器")} style={styles.input} />}
          <details style={styles.groupManager}>
            <summary style={styles.groupManagerHeading}>{t("管理分组")}</summary>
            <form style={styles.groupCreate} onSubmit={(event) => { event.preventDefault(); if (!creatingGroup) void createGroup(); }}>
              <input value={newGroupName} onChange={(event) => setNewGroupName(event.target.value)} aria-label={t("分组名称")} placeholder={t("例如：生产环境")} style={{ ...styles.input, flex: "1 1 160px", width: "auto", minWidth: 0, maxWidth: 340 }} />
              <button type="submit" disabled={creatingGroup || !newGroupName.trim()} style={styles.secondary}>{creatingGroup ? t("创建中…") : t("创建")}</button>
            </form>
            {groups.length > 0 && <div style={styles.groupChips}>{groups.map((group) => <span key={group.groupId} style={styles.groupChip}>
              {t(`${group.name}（${group.profileCount}）`)}
              <button type="button" onClick={() => deleteGroup(group)} title={t(`删除分组 ${group.name}`)} aria-label={t(`删除分组 ${group.name}`)} style={styles.chipDelete}>×</button>
            </span>)}</div>}
          </details>
          {loading ? <div style={styles.empty}>{t("加载 SSH 资源中…")}</div> : profiles.length === 0 ? <div style={styles.empty}>{t("还没有保存的服务器。新增后可一键连接并打开右侧终端。")}</div> : query && visibleProfiles === 0 ? <div style={styles.empty}>{t("没有匹配的服务器。")}</div> : <div style={styles.groupedList}>{groups.map((group) => {
            const key = `group:${group.groupId}`;
            const collapsed = !query && !expandedGroups.has(key);
            const items = groupedProfiles.get(group.groupId) ?? [];
            if (query && !items.length) return null;
            return <section key={group.groupId} style={styles.groupSection}>
              <button type="button" onClick={() => toggleGroup(key)} aria-expanded={!collapsed} className="dsh-ssh-ops-group-heading" style={styles.groupHeadingButton}>
                <span style={styles.groupHeading}>{collapsed ? "▸" : "▾"} {group.name} <span style={styles.groupCount}>{t(`（${items.length}）`)}</span></span>
              </button>
              {!collapsed && (renderProfiles(items) || <div style={styles.groupEmpty}>{t("这个分组还没有服务器。")}</div>)}
            </section>;
          })}{ungrouped.length > 0 && (() => {
            const key = "ungrouped";
            const collapsed = !query && !expandedGroups.has(key);
            return <section style={styles.groupSection}>
              <button type="button" onClick={() => toggleGroup(key)} aria-expanded={!collapsed} className="dsh-ssh-ops-group-heading" style={styles.groupHeadingButton}>
                <span style={styles.groupHeading}>{t(`${collapsed ? "▸" : "▾"} 未分组`)}<span style={styles.groupCount}>{t(`（${ungrouped.length}）`)}</span></span>
              </button>
              {!collapsed && renderProfiles(ungrouped)}
            </section>;
          })()}</div>}
        </section>
        {unmatchedKnownHosts.length > 0 && (
          <section style={styles.groupPanel}>
            <div style={styles.groupTitle}>{t("已信任主机（未保存为资源）")}</div>
            <div style={styles.list}>{unmatchedKnownHosts.map((h) => {
              const key = `${h.host}:${h.port}`;
              return (
                <div key={key} style={styles.card}>
                  <div style={styles.cardMain}>
                    <div style={styles.cardTitle}>{h.host}:{h.port}</div>
                    <div style={styles.meta}>{t(`${h.algorithm || "ssh-host-key"} · 首次信任 ${new Date(h.firstSeenAt).toLocaleString()}`)}</div>
                  </div>
                  <div style={styles.cardActions}>
                    <button type="button" onClick={() => setHostKeyPopup(h)} title={t("查看/复制/忘记主机指纹")} aria-label={t(`查看 ${h.host}:${h.port} 的主机指纹`)} style={styles.iconButton}><ShieldIcon trusted /></button>
                    <button type="button" disabled={forgetBusy === key} onClick={() => forgetHost(h.host, h.port, t(`删除 ${h.host}:${h.port} 的信任记录？此主机未保存为资源，删除后将从「已信任主机」列表移除；下次连接将重新信任其当前指纹。`))} title={t("删除这条信任记录（仅清理临时使用过的主机）")} aria-label={t(`删除 ${h.host}:${h.port} 的信任记录`)} style={{ ...styles.iconButton, ...styles.iconDanger }}><ActionIcon kind="delete" /></button>
                    <button type="button" onClick={() => setEditor({ mode: "new", profile: { profileId: undefined, name: h.host, host: h.host, port: h.port, username: "root", authKind: "password", hostKeyMode: "accept-new" } })} title={t("把该服务器保存为 SSH 资源（可改用户名与认证方式）")} style={styles.secondary}>{t("保存为资源")}</button>
                  </div>
                </div>
              );
            })}</div>
          </section>
        )}
      </div>}

      {updateOpen && (
        <UpdateGuidance kind={installKind} openManager={openPluginManager} onClose={() => { updateSequence.current++; setUpdateOpen(false); }} />
      )}
      {hostKeyPopup && (
        <HostKeyPopup host={hostKeyPopup.host} port={hostKeyPopup.port} known={hostKeyPopup} copied={copiedHostKey} onCopy={copyHostFingerprint} onForget={forgetHost} forgetBusy={forgetBusy} onClose={() => setHostKeyPopup(null)} />
      )}
      {editor && <ResourceEditor initial={editor.profile} groups={groups} profiles={profiles} sharedCredentials={sharedCredentials} api={api} credentials={credentials} defaultUsername={defaultUsername} onClose={() => setEditor(null)} onSaved={(saved) => { if (saved?.username) setDefaultUsername(saved.username); return refresh(); }} />}
      {credentialEditor && <SharedCredentialEditor initial={credentialEditor.credentialId ? credentialEditor : null} credentials={credentials} api={api} onClose={() => setCredentialEditor(null)} onSaved={refresh} />}
      {backupMode === "choose" && <ImportSourceDialog onSelect={setBackupMode} onClose={() => setBackupMode(null)} />}
      {backupMode === "ssh-config" && <OpenSshImportDialog api={api} groups={groups} profiles={profiles} onClose={() => setBackupMode(null)} onImported={() => refresh({ showLoading: false })} />}
      {(backupMode === "import" || backupMode === "export") && <ResourceBackupDialog mode={backupMode} api={api} onClose={() => setBackupMode(null)} onImported={() => refresh({ showLoading: false })} />}
    </div>
  );
}

function UpdateGuidance({ kind, openManager, onClose }) {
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

const styles = {
  // Settings owns the foreground color in both light and dark appearances.
  // Do not fall back to a hard-coded dark label here: this client bundle is
  // rendered inside that surface and may not receive DSH's alias variables.
  page: { padding: "20px 2px", color: "inherit", maxWidth: 900 },
  pageHeader: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 16 },
  heading: { margin: 0, fontSize: 18 }, description: { margin: "6px 0 0", fontSize: 13, color: "inherit", opacity: 0.76, lineHeight: 1.5 },
  list: { display: "grid", gap: 8 }, card: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "8px 12px", padding: 10, border: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.28))", borderRadius: 8 },
  cardMain: { minWidth: 0, overflowWrap: "anywhere" }, cardTitle: { fontWeight: 650, fontSize: 14, display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }, address: { marginTop: 4, fontSize: 12, fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" }, meta: { marginTop: 5, fontSize: 12, color: "inherit", opacity: 0.76 },
  connected: { fontSize: 11, color: "#32c56c", background: "rgba(50,197,108,.16)", padding: "2px 6px", borderRadius: 99 }, cardActions: { display: "flex", flexWrap: "nowrap", flexShrink: 0, justifyContent: "flex-end", gap: 7 },
  // Keep the label paired with DSH's primary fill.  In the default dark theme
  // the fill is light, so a hard-coded white label becomes invisible.
  primary: { border: 0, borderRadius: 7, padding: "7px 11px", background: "var(--dsw-alias-button-primary-fill, #2d6cdf)", color: "var(--dsw-alias-label-primary-foreground, #fff)", cursor: "pointer", fontSize: 13, whiteSpace: "nowrap" }, secondary: { border: "1px solid rgba(127,127,127,.55)", borderRadius: 7, padding: "6px 10px", background: "transparent", color: "inherit", cursor: "pointer", fontSize: 13, whiteSpace: "nowrap" }, iconButton: { border: "1px solid rgba(127,127,127,.48)", borderRadius: 8, width: 30, height: 30, padding: 0, display: "inline-flex", alignItems: "center", justifyContent: "center", background: "rgba(127,127,127,.05)", color: "inherit", cursor: "pointer", lineHeight: 1 }, iconPrimary: { borderColor: "rgba(55,115,230,.45)", background: "rgba(55,115,230,.12)", color: "#3b75d9" }, iconDanger: { borderColor: "rgba(240,113,113,.38)", background: "rgba(240,113,113,.08)", color: "#e06060" }, actionTextButton: { border: "1px solid rgba(127,127,127,.48)", borderRadius: 7, padding: "5px 8px", background: "rgba(127,127,127,.05)", color: "inherit", cursor: "pointer", fontSize: 12, whiteSpace: "nowrap" }, actionTextPrimary: { borderColor: "rgba(55,115,230,.45)", background: "rgba(55,115,230,.12)", color: "#3b75d9" }, danger: { border: 0, borderRadius: 7, padding: "6px 8px", background: "transparent", color: "#f07171", cursor: "pointer", fontSize: 13 },
  empty: { padding: 16, border: "1px dashed var(--dsw-alias-border-l2, rgba(127,127,127,.35))", borderRadius: 8, fontSize: 13, color: "var(--dsw-alias-label-secondary, inherit)", textAlign: "center" },
  groupPanel: { display: "grid", alignContent: "start", gap: 10, border: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35))", borderRadius: 10, padding: 14, minWidth: 0 },
  sectionStack: { display: "grid", gap: 12 },
  sectionBar: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 },
  sectionTitle: { margin: 0, fontSize: 14, fontWeight: 650, lineHeight: "20px" },
  sectionHint: { margin: 0, fontSize: 12, lineHeight: 1.5, color: "var(--dsw-alias-label-secondary, inherit)" },
  toolbarActions: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 },
  featureGrid: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", alignItems: "stretch", gap: 12 },
  settingRows: { display: "grid", gap: 0 },
  settingRow: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, minHeight: 30, padding: "7px 0", borderTop: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.2))", fontSize: 13, overflowWrap: "anywhere" },
  settingCheck: { accentColor: "var(--dsw-alias-button-primary-fill, #2d6cdf)", width: 15, height: 15, margin: 0, flexShrink: 0, cursor: "pointer" },
  settingDetail: { display: "block", marginTop: 2, fontSize: 12, lineHeight: 1.45, color: "var(--dsw-alias-label-secondary, inherit)" },
  credentialName: { fontWeight: 600, lineHeight: 1.45 },
  segmented: { position: "relative", display: "flex", gap: 3, padding: 3, borderRadius: 8, background: "rgba(127,127,127,.14)", border: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.22))", marginBottom: 14 },
  // The track is neutral translucent grey, not a bg-layer token: this surface
  // resolves --dsw-alias-bg-layer-3 to white, which made the unselected segment
  // indistinguishable from the selected pill (2026-10-07).
  // The pill is one absolutely-positioned thumb that slides between segments so
  // switching animates instead of hopping; its width matches one segment and
  // the label buttons paint above it (zIndex 1), keeping hit-testing on them.
  segmentThumb: { position: "absolute", top: 3, bottom: 3, left: 3, boxSizing: "border-box", width: "calc(25% - 3.75px)", borderRadius: 6, border: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.3))", background: "var(--dsw-alias-button-elevated-fill, #fff)", boxShadow: "0 1px 2px rgba(0,0,0,.18)", transition: "transform .18s cubic-bezier(.4,0,.2,1)", pointerEvents: "none" },
  segment: { position: "relative", zIndex: 1, flex: "1 1 0", minWidth: 0, border: "1px solid transparent", borderRadius: 6, padding: "5px 4px", background: "transparent", color: "var(--dsw-alias-label-secondary, inherit)", cursor: "pointer", fontFamily: "inherit", fontSize: 13, lineHeight: "18px", overflowWrap: "anywhere" },
  segmentActive: { position: "relative", zIndex: 1, flex: "1 1 0", minWidth: 0, border: "1px solid transparent", borderRadius: 6, padding: "5px 4px", background: "transparent", color: "var(--dsw-alias-label-primary, inherit)", cursor: "default", fontFamily: "inherit", fontSize: 13, lineHeight: "18px", fontWeight: 600, overflowWrap: "anywhere" },
  groupTitle: { fontSize: 13, fontWeight: 650 },
  groupManager: { padding: "5px 0", fontSize: 13 },
  groupManagerHeading: { cursor: "pointer", width: "fit-content", fontWeight: 550 },
  groupCreate: { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 8 },
  groupChips: { display: "flex", gap: 7, flexWrap: "wrap", marginTop: 8 },
  groupChip: { display: "inline-flex", alignItems: "center", gap: 5, padding: "4px 7px", borderRadius: 99, background: "rgba(127,127,127,.12)", fontSize: 12 },
  chipDelete: { border: 0, background: "transparent", color: "#e06060", cursor: "pointer", padding: "0 2px", fontSize: 15, lineHeight: 1 },
  credentialActions: { display: "flex", gap: 5, flexShrink: 0 },
  groupedList: { display: "grid", gap: 5 },
  groupSection: { minWidth: 0, borderTop: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.2))" },
  groupHeadingButton: { display: "block", width: "100%", border: 0, borderRadius: 6, padding: "8px 4px", background: "transparent", color: "inherit", cursor: "pointer", textAlign: "left", overflowWrap: "anywhere" },
  groupHeading: { fontSize: 13, fontWeight: 650 },
  groupCount: { fontWeight: 400, opacity: 0.72 },
  groupEmpty: { padding: 8, color: "var(--dsw-alias-label-secondary, inherit)", fontSize: 12 },
  snippetForm: { display: "grid", gridTemplateColumns: "minmax(100px,.8fr) minmax(180px,2fr) minmax(110px,.7fr) auto", gap: 8, marginTop: 10, alignItems: "center" }, snippetList: { display: "grid", gap: 7, marginTop: 10 }, snippetItem: { display: "flex", justifyContent: "space-between", gap: 12, padding: "8px 10px", border: "1px solid rgba(127,127,127,.4)", borderRadius: 7, fontSize: 12 }, snippetScope: { marginLeft: 7, opacity: .7 }, snippetCommand: { marginTop: 4, fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", opacity: .82, overflowWrap: "anywhere" }, fingerprint: { marginTop: 8, maxWidth: 560, overflowWrap: "anywhere", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 12, lineHeight: 1.45, opacity: 0.86 }, backdrop: { position: "fixed", inset: 0, zIndex: 2000, background: "rgba(0,0,0,.42)", display: "flex", alignItems: "center", justifyContent: "center" }, dialog: { width: 440, maxWidth: "calc(100vw - 32px)", maxHeight: "calc(100vh - 32px)", overflow: "auto", background: "var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-overlay, #fff))", color: "var(--dsw-alias-label-primary, inherit)", borderRadius: 12, padding: 18, boxShadow: "0 20px 60px rgba(0,0,0,.28)", display: "flex", flexDirection: "column", gap: 11 }, dialogTitle: { fontSize: 16, fontWeight: 650 },
  field: { display: "flex", flexDirection: "column", gap: 5, fontSize: 13 }, hint: { color: "var(--dsw-alias-label-secondary, inherit)", fontWeight: 400 },
  formGrid: { display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 10 }, advNotice: { padding: "10px 12px", borderRadius: 8, border: "1px dashed rgba(127,127,127,.5)", fontSize: 12, lineHeight: 1.6, color: "var(--dsw-alias-label-secondary, inherit)" },
  formTabs: { display: "flex", gap: 3, padding: 3, borderRadius: 8, background: "rgba(127,127,127,.14)", border: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.22))" },
  formTab: { flex: "1 1 0", minWidth: 0, border: "1px solid transparent", borderRadius: 6, padding: "6px 10px", background: "transparent", color: "var(--dsw-alias-label-secondary, inherit)", cursor: "pointer", font: "inherit", fontSize: 13, lineHeight: "20px" },
  formTabActive: { flex: "1 1 0", minWidth: 0, border: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35))", borderRadius: 6, padding: "6px 10px", background: "rgba(127,127,127,.24)", color: "var(--dsw-alias-label-primary, inherit)", cursor: "default", font: "inherit", fontSize: 13, lineHeight: "20px", fontWeight: 600 },
  titleRow: { display: "flex", alignItems: "center", gap: "8px 12px", minWidth: 0, flexWrap: "wrap" },
  titleLinks: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" },
  updateBody: { margin: 0, fontSize: 13, lineHeight: "20px" },
  updateIntro: { margin: 0, fontSize: 13, lineHeight: "20px", color: "var(--dsw-alias-label-secondary, #8b93a1)" },
  updateMeta: { display: "grid", gridTemplateColumns: "max-content minmax(0,1fr)", gap: "8px 18px", margin: "0 0 16px", fontSize: 12, lineHeight: "18px" },
  updateMetaLabel: { color: "var(--dsw-alias-label-secondary, #8b93a1)" },
  updateMono: { fontFamily: "ui-monospace, SFMono-Regular, Consolas, monospace" },
  updateOk: { color: "#2ea44f" },
  updateBad: { color: "#f07171" },
  updateDivider: { borderTop: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35))", margin: "4px 0 14px" },
  updateHeading: { margin: "0 0 6px", fontSize: 14, lineHeight: "20px", fontWeight: 600 },
  updateCommand: { display: "flex", alignItems: "flex-start", gap: 8, border: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35))", borderRadius: 7, padding: 10, background: "var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-layer-1, #101418))" },
  updateCode: { minWidth: 0, flex: 1, fontFamily: "ui-monospace, SFMono-Regular, Consolas, monospace", fontSize: 12, lineHeight: "18px", whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
  input: { width: "100%", boxSizing: "border-box", border: "1px solid var(--dsw-alias-border-l4, rgba(127,127,127,.55))", borderRadius: 7, padding: "7px 8px", background: "var(--dsw-alias-bg-layer-1, #101418)", color: "var(--dsw-alias-label-primary, inherit)", fontSize: 13 }, credentialColumns: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 10 }, jumpRow: { display: "grid", gridTemplateColumns: "1fr auto", gap: 5, alignItems: "center", marginBottom: 6 }, check: { display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "#f07171" }, actions: { display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }, error: { padding: "8px 10px", borderRadius: 7, background: "rgba(240,113,113,.15)", color: "#ff8a8a", fontSize: 13 },
  policyHint: { fontSize: 12, color: "var(--dsw-alias-label-tertiary, #8b93a1)", flex: "1 1 260px", minWidth: 0 }, policySegments: { display: "inline-flex", justifySelf: "start", flexWrap: "wrap", gap: 3, padding: 3, borderRadius: 8, background: "rgba(127,127,127,.14)", border: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.22))", marginBottom: 8 }, policySegment: { border: 0, borderRadius: 6, padding: "5px 14px", fontSize: 12, cursor: "pointer", background: "transparent", color: "inherit" }, policySegmentActive: { background: "var(--dsw-alias-bg-layer-3, #232a33)", color: "var(--dsw-alias-label-primary, inherit)", fontWeight: 600, boxShadow: "0 0 0 1px var(--dsw-alias-border-l3, rgba(127,127,127,.4))" }, policySegmentAllowAll: { color: "#d64541" }, policySegmentAllowAllActive: { color: "#f07171" }, policyChecklist: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 180px), 1fr))", gap: 6, marginTop: 2 }, policyCheckItem: { display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12, cursor: "pointer", color: "inherit" }, policyCheckBox: { accentColor: "#b7791f", width: 14, height: 14, margin: 0, cursor: "pointer" }
};

function ResourceFormTheme() {
  return <style>{`.dsh-ssh-ops-resource-modal input::placeholder, .dsh-ssh-ops-resource-modal textarea::placeholder { color: var(--dsw-alias-label-tertiary, #8b93a1); opacity: 1; } .dsh-ssh-ops-resource-modal input:focus-visible, .dsh-ssh-ops-resource-modal select:focus-visible, .dsh-ssh-ops-resource-modal textarea:focus-visible { outline: 2px solid var(--dsw-alias-button-primary-fill, #2d6cdf); outline-offset: 1px; border-color: var(--dsw-alias-button-primary-fill, #2d6cdf); } .dsh-ssh-ops-segment { transition: color .18s ease; } .dsh-ssh-ops-segment:hover:not([aria-selected="true"]) { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.12)); } .dsh-ssh-ops-segment:focus-visible { outline: 2px solid var(--dsw-alias-button-primary-fill, #2d6cdf); outline-offset: 1px; } @media (prefers-reduced-motion: reduce) { .dsh-ssh-ops-segmented-thumb, .dsh-ssh-ops-segment { transition: none; } } .dsh-ssh-ops-version { margin-left: 2px; color: var(--dsw-alias-label-tertiary, #a0a0a0); font-family: inherit; font-size: 12px; font-weight: 500; line-height: 18px; letter-spacing: 0; white-space: nowrap; vertical-align: baseline; } .dsh-ssh-ops-ubtn { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; gap: 4px; border: none; border-radius: var(--dsw-radius-sm, 6px); cursor: pointer; font-size: 12px; line-height: 18px; height: 28px; padding: 0 10px; color: var(--dsw-alias-label-primary, inherit); background: transparent; text-decoration: none; font-family: inherit; } .dsh-ssh-ops-ubtn:disabled { cursor: not-allowed; opacity: .4; } .dsh-ssh-ops-ubtn.outline { border: .5px solid var(--dsw-alias-border-l3, rgba(127,127,127,.55)); background: transparent; } .dsh-ssh-ops-ubtn.outline:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); } .dsh-ssh-ops-ubtn.primary { background: var(--dsw-alias-button-primary-fill, #2d6cdf); color: var(--dsw-alias-label-primary-foreground, #fff); } .dsh-ssh-ops-ubtn.primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover, #255cba); } .dsh-ssh-ops-ubtn .dsh-ssh-ops-ubtn-icon { display: inline-flex; width: 16px; height: 16px; align-items: center; justify-content: center; } .dsh-ssh-ops-ubtn .dsh-ssh-ops-ubtn-icon svg { display: block; width: 16px; height: 16px; } .dsh-ssh-ops-group-heading:hover { background: rgba(127,127,127,.10) !important; }`}</style>;
}
