/** Modal editor for creating/editing a saved SSH server resource. */
import { sameProxy } from "../../profile-connection.js";
import * as React from "react";
import { t } from "../../i18n/core.js";
import { privateKeyProblem } from "../pemkey.js";
import { ResourceWorkspaces } from "../ResourceWorkspaces.jsx";
import { credentialUnset, credentialWrite, emptyForm, hostKeyModeLabels, profileToForm } from "./helpers.js";
import { Check, Field } from "./FormControls.jsx";
import { styles } from "./styles.js";
const { useRef, useState } = React;

export function ResourceEditor({ initial, groups, profiles, sharedCredentials = [], credentials, api, defaultUsername = null, onClose, onSaved }) {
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

  const proxy = form.proxyType ? {
    type: form.proxyType, host: form.proxyHost.trim(), port: Number(form.proxyPort),
    ...(form.proxyUsername.trim() ? { username: form.proxyUsername.trim() } : {})
  } : null;
  const hasSavedProxyPassword = initial?.proxyPasswordConfigured && sameProxy(initial.proxy, proxy);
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
        proxy,
        proxyJump: form.proxyJump.map((hop) => ({ profileId: hop.profileId }))
      });
      const primaryRef = form.authKind === "password" ? saved.credentialRefs.password : saved.credentialRefs.privateKey;
      if (form.secret.trim()) await credentialWrite(credentials, primaryRef, form.secret);
      else if (form.clearSecret) await credentialUnset(credentials, primaryRef);
      if (form.authKind === "key") {
        if (form.passphrase) await credentialWrite(credentials, saved.credentialRefs.passphrase, form.passphrase);
        else if (form.clearPassphrase) await credentialUnset(credentials, saved.credentialRefs.passphrase);
      }
      // The host retires the previous slot on endpoint changes. Always apply
      // this submission to the new slot, including the first proxy save.
      if (form.proxyType && form.proxySecret) await credentialWrite(credentials, saved.credentialRefs.proxyPassword, form.proxySecret);
      else if (hasSavedProxyPassword && form.clearProxySecret) await credentialUnset(credentials, saved.credentialRefs.proxyPassword);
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
                    <input type="password" value={form.proxySecret} onChange={set("proxySecret")} placeholder={hasSavedProxyPassword ? t("已保存代理密码；留空保持不变") : t("代理密码（可选）")} style={styles.input} />
                    {hasSavedProxyPassword && <Check label={t("清除已保存的代理密码")} checked={form.clearProxySecret} onChange={set("clearProxySecret")} />}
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

