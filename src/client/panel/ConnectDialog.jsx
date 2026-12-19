/** Modal dialog for connecting to a saved SSH server or ad-hoc host. */
import * as React from "react";
import { t } from "../../i18n/core.js";
import { privateKeyProblem } from "../pemkey.js";
import { sshUiSetError } from "../store.js";
import { refreshConnections } from "./connections.js";
import { panelStyles } from "./styles.js";
const { useEffect, useRef, useState } = React;

export function ConnectDialog({ api, credentials, onClose, onConnected }) {
  const [form, setForm] = useState({
    name: "",
    host: "",
    port: "22",
    username: "root",
    authKind: "password",
    credentialId: "",
    password: "",
    privateKey: "",
    passphrase: ""
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [status, setStatus] = useState(null);
  const [keyFileName, setKeyFileName] = useState(null);
  const [profiles, setProfiles] = useState([]);
  const [sharedCredentials, setSharedCredentials] = useState([]);
  const [selectedProfileId, setSelectedProfileId] = useState("");
  const profilePickerRef = useRef(null);
  // Off by default: joining a live connection makes this pane share that
  // connection's single shell, so both panes would mirror each other and the
  // operator could not work in them independently. Opting in is for deliberately
  // watching the agent in the same shell.
  const [reuseExisting, setReuseExisting] = useState(false);
  const keyFileInputRef = useRef(null);
  const [showProxyJump, setShowProxyJump] = useState(false);
  const [proxyJumps, setProxyJumps] = useState([]);

  useEffect(() => {
    let alive = true;
    Promise.all([api.profileList(), api.credentialList?.() ?? { credentials: [] }]).then(([profileResult, credentialResult]) => {
      if (!alive) return;
      setProfiles(profileResult.profiles);
      setSharedCredentials(credentialResult.credentials ?? []);
    }).catch(() => {});
    return () => { alive = false; };
  }, [api]);

  useEffect(() => {
    const dismiss = (event) => {
      if (profilePickerRef.current && !profilePickerRef.current.contains(event.target)) profilePickerRef.current.open = false;
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, []);

  const set = (key) => (event) => setForm((f) => ({ ...f, [key]: event.target.value }));

  const addProxyJump = () => setProxyJumps((hops) => [...hops, { profileId: "" }]);
  const removeProxyJump = (index) => {
    setProxyJumps((hops) => hops.filter((_, i) => i !== index));
  };
  const updateProxyJump = (index, key, value) => {
    setProxyJumps((hops) => hops.map((hop, i) => i === index ? { ...hop, [key]: value } : hop));
  };

  const submit = async () => {
    // Temporary connections carry the key inline: reject a truncated or
    // empty-shell paste up front instead of surfacing it as a bare auth
    // failure 20 seconds later. Saved profiles keep their keys server-side.
    if (proxyJumps.some((hop) => !hop.profileId)) {
      setError(t("请选择每台跳板服务器"));
      return;
    }
    if (!selectedProfileId && !form.credentialId) {
      for (const secret of [form.privateKey]) {
        const problem = privateKeyProblem(secret, form.passphrase);
        if (problem) {
          setError(problem);
          return;
        }
      }
    }
    setBusy(true);
    setError(null);
    sshUiSetError(null);
    setStatus(t("正在连接服务器，最多需要 20 秒…"));
    try {
      const connection = selectedProfileId
        ? await api.profileConnect({ profileId: selectedProfileId, readyTimeout: 15000, retries: 0, reuseExisting: reuseExisting && proxyJumps.length === 0, ...(proxyJumps.length > 0 ? { proxyJumpProfileIds: proxyJumps.map((hop) => hop.profileId) } : {}) })
        : await api.connect({
            host: form.host.trim(),
            port: Number(form.port) || 22,
            username: form.username.trim(),
            ...(form.credentialId
              ? { credentialId: form.credentialId }
              : { auth: form.authKind === "password"
                ? { kind: "password", password: form.password }
                : { kind: "key", privateKey: form.privateKey, ...(form.passphrase ? { passphrase: form.passphrase } : {}) } }),
            name: form.name.trim() || undefined,
            ...(proxyJumps.length > 0 ? { proxyJumpProfileIds: proxyJumps.map((hop) => hop.profileId) } : {})
          });
      // The service returns a live connection, but it is not useful to the
      // panel until it becomes the active record.  Without this, a successful
      // connect looked exactly like "No connections" to the user.
      onConnected?.(connection.connectionId);
      await refreshConnections(api);
      // The panel is a terminal, not merely a connection list: open the PTY
      // immediately so a successful connection is ready to use at once.
      try {
        await api.openSession(connection.connectionId, 100, 30);
        await refreshConnections(api);
      } catch (sessionError) {
        sshUiSetError(t(`已连接，但无法自动打开终端：${sessionError?.message ?? String(sessionError)}`));
      }
      setStatus(null);
      onClose();
    } catch (err) {
      const message = err?.message ?? String(err);
      setError(message);
      sshUiSetError(message);
      setStatus(null);
    } finally {
      setBusy(false);
    }
  };

  /** Save the temporary form as a durable SSH resource, then connect via it. */
  const submitSaveAndConnect = async () => {
    if (!credentials) {
      setError(t("当前 DSH 未提供凭据服务，不能安全保存 SSH 认证信息"));
      return;
    }
    if (!form.name.trim() || !form.host.trim() || !form.username.trim()) {
      setError(t("请填写名称、主机和用户名（名称会用于保存的资源）"));
      return;
    }
    if (form.authKind === "password" && !form.password) {
      setError(t("请输入密码后再保存并连接"));
      return;
    }
    if (proxyJumps.some((hop) => !hop.profileId)) {
      setError(t("请选择每台跳板服务器"));
      return;
    }
    if (form.authKind === "key") {
      const problem = privateKeyProblem(form.privateKey, form.passphrase);
      if (problem) {
        setError(problem);
        return;
      }
    }
    setBusy(true);
    setError(null);
    sshUiSetError(null);
    setStatus(t("正在保存并连接…"));
    try {
      const saved = await api.profileSave({
        name: form.name.trim(),
        host: form.host.trim(),
        port: Number(form.port) || 22,
        username: form.username.trim(),
        authKind: form.authKind,
        hostKeyMode: "accept-new",
        groupId: null,
        proxyJump: proxyJumps.map((hop) => ({ profileId: hop.profileId }))
      });
      const primaryRef = form.authKind === "password" ? saved.credentialRefs.password : saved.credentialRefs.privateKey;
      const secret = form.authKind === "password" ? form.password : form.privateKey;
      if (secret) {
        const response = await credentials.set(primaryRef, secret);
        if (response && !response.ok) throw new Error(response.error?.message ?? t("无法保存凭据"));
      }
      if (form.authKind === "key" && form.passphrase) {
        const response = await credentials.set(saved.credentialRefs.passphrase, form.passphrase);
        if (response && !response.ok) throw new Error(response.error?.message ?? t("无法保存私钥口令"));
      }
      // profileSave returns { profile: { profileId, ... }, credentialRefs }.
      const profileId = saved?.profile?.profileId;
      if (!profileId) throw new Error(t("保存资源后未能取得 profileId"));
      const connection = await api.profileConnect({ profileId, readyTimeout: 15000, retries: 0 });
      onConnected?.(connection.connectionId);
      await refreshConnections(api);
      try {
        await api.openSession(connection.connectionId, 100, 30);
        await refreshConnections(api);
      } catch (sessionError) {
        sshUiSetError(t(`已连接，但无法自动打开终端：${sessionError?.message ?? String(sessionError)}`));
      }
      setStatus(null);
      onClose();
    } catch (cause) {
      const message = cause?.message ?? String(cause);
      setError(message);
      sshUiSetError(message);
      setStatus(null);
    } finally {
      setBusy(false);
    }
  };

  const importPrivateKey = async (event) => {
    const file = event.target.files?.[0];
    // Reset first so importing the same file again still triggers change.
    event.target.value = "";
    if (!file) return;
    if (file.size > 1024 * 1024) {
      setError(t("私钥文件不能超过 1 MB"));
      return;
    }
    try {
      const privateKey = await file.text();
      if (!privateKey.trim()) throw new Error(t("所选私钥文件为空"));
      setForm((current) => ({ ...current, privateKey }));
      setKeyFileName(file.name);
      setError(null);
    } catch (err) {
      setError(err?.message ?? t("无法读取私钥文件"));
    }
  };

  const selectProfile = (id) => {
    setSelectedProfileId(id);
    setError(null);
    if (profilePickerRef.current) profilePickerRef.current.open = false;
  };

  const profileGroups = new Map();
  for (const profile of profiles) {
    const key = profile.groupId ?? "";
    if (!profileGroups.has(key)) profileGroups.set(key, { name: profile.groupName || t("未分组"), profiles: [] });
    profileGroups.get(key).profiles.push(profile);
  }
  const selectedProfile = profiles.find((profile) => profile.profileId === selectedProfileId);

  return (
    <div style={panelStyles.dialogBackdrop} onClick={busy ? undefined : onClose}>
      <div style={panelStyles.dialog} onClick={(e) => e.stopPropagation()}>
        <div style={panelStyles.dialogTitle}>{t("连接服务器")}</div>
        {profiles.length > 0 && (
          <div style={panelStyles.savedProfileRow}>
            <div style={{ ...panelStyles.field, flex: 1, minWidth: 0 }}>
              <span>{t("已保存的服务器（单选连接）")}</span>
              <details ref={profilePickerRef} style={panelStyles.profilePickerWrap} onKeyDown={(event) => {
                if (event.key === "Escape") { event.stopPropagation(); profilePickerRef.current.open = false; profilePickerRef.current.querySelector("summary")?.focus(); }
              }}>
                <summary style={panelStyles.profilePickerTrigger}>
                  {selectedProfile ? `${selectedProfile.name || selectedProfile.host} — ${selectedProfile.username}@${selectedProfile.host}:${selectedProfile.port}` : t("选择一台服务器…")}
                </summary>
                <div style={panelStyles.profilePicker}>
                  <button type="button" onClick={() => selectProfile("")} aria-pressed={!selectedProfileId} style={panelStyles.profileChoice}>{t("临时连接")}</button>
                  {[...profileGroups.entries()].map(([key, group]) => (
                    <details key={key}>
                      <summary style={panelStyles.profileGroup}>{group.name} ({group.profiles.length})</summary>
                      {group.profiles.map((profile) => (
                        <button type="button" key={profile.profileId} onClick={() => selectProfile(profile.profileId)} aria-pressed={selectedProfileId === profile.profileId} style={panelStyles.profileChoice}>
                          {selectedProfileId === profile.profileId ? "✓ " : ""}{profile.name || profile.host} — {profile.username}@{profile.host}:{profile.port}
                        </button>
                      ))}
                    </details>
                  ))}
                </div>
              </details>
            </div>
            {selectedProfileId && (
              <label style={panelStyles.reuseToggle} title={t("默认各自一条独立通道；勾选后本栏将加入已打开的那条连接，与另一栏共用同一个终端")}>
                <input type="checkbox" checked={reuseExisting} onChange={(event) => setReuseExisting(event.target.checked)} />
                <span>{t("复用已打开的连接")}</span>
              </label>
            )}
          </div>
        )}
        {!selectedProfileId && <><div style={panelStyles.temporaryTitle}>{t("临时连接（不会保存）")}</div><div style={panelStyles.formRow}>
          <label style={panelStyles.field}>
            <span>{t("名称（可选）")}</span>
            <input value={form.name} onChange={set("name")} placeholder="my-server" style={panelStyles.input} />
          </label>
          <label style={panelStyles.field}>
            <span>{t("主机")}</span>
            <input value={form.host} onChange={set("host")} placeholder="192.168.1.100" style={panelStyles.input} />
          </label>
        </div><div style={panelStyles.formRow}>
          <label style={panelStyles.field}>
            <span>{t("端口")}</span>
            <input value={form.port} onChange={set("port")} style={panelStyles.input} />
          </label>
          <label style={panelStyles.field}>
            <span>{t("用户名")}</span>
            <input value={form.username} onChange={set("username")} style={panelStyles.input} />
          </label>
        </div><div style={panelStyles.formRow}>
          <label style={panelStyles.field}>
            <span>{t("认证方式")}</span>
            <select value={form.authKind} onChange={(event) => setForm((current) => ({ ...current, authKind: event.target.value, credentialId: "" }))} style={panelStyles.input}>
              <option value="password">{t("密码")}</option>
              <option value="key">{t("私钥")}</option>
            </select>
          </label>
          <label style={panelStyles.field}>
            <span>{t("复用共享凭据（可选）")}</span>
            <select value={form.credentialId} onChange={set("credentialId")} style={panelStyles.input}>
              <option value="">{t(`不复用，临时输入${form.authKind === "password" ? t("密码") : t("私钥")}`)}</option>
              {sharedCredentials.filter((credential) => credential.authKind === form.authKind && credential.credentialConfigured).map((credential) => <option key={credential.credentialId} value={credential.credentialId}>{credential.name}</option>)}
            </select>
          </label>
        </div>
        {!form.credentialId && (form.authKind === "password" ? (
          <label style={panelStyles.field}>
            <span>{t("密码")}</span>
            <input type="password" value={form.password} onChange={set("password")} style={panelStyles.input} />
          </label>
        ) : (
          <>
            <label style={panelStyles.field}>
              <span>{t("私钥文件（PEM / .key，粘贴或导入）")}</span>
              <textarea value={form.privateKey} onChange={set("privateKey")} rows={4} style={{ ...panelStyles.input, fontFamily: "monospace" }} />
            </label>
            <div style={panelStyles.keyImportRow}>
              <input
                ref={keyFileInputRef}
                type="file"
                accept=".pem,.key,.rsa,.ed25519,.txt,application/x-pem-file,application/x-pkcs8,text/plain"
                onChange={importPrivateKey}
                style={panelStyles.hiddenFileInput}
              />
              <button type="button" onClick={() => keyFileInputRef.current?.click()} style={panelStyles.btnSecondary}>{t("导入 PEM / 私钥文件")}</button>
              <span style={panelStyles.keyImportHint}>{keyFileName ? t(`已导入：${keyFileName}`) : t("不会保存到本机")}</span>
            </div>
            <label style={panelStyles.field}>
              <span>{t("私钥口令")}</span>
              <input type="password" value={form.passphrase} onChange={set("passphrase")} style={panelStyles.input} />
            </label>
          </>
        ))}</>}
        {(
          <div style={panelStyles.proxyJumpSection}>
            <button type="button" onClick={() => setShowProxyJump(!showProxyJump)} style={panelStyles.proxyJumpToggle}>{t(`${showProxyJump ? "▼" : "▶"} 跳板机（ProxyJump）${selectedProfileId ? t(" · 留空沿用已保存配置") : ""}`)}</button>
            {showProxyJump && (
              <div style={panelStyles.proxyJumpList}>
                {proxyJumps.map((hop, index) => (
                  <div key={index} style={panelStyles.proxyJumpRow}>
                    <select value={hop.profileId} onChange={(e) => updateProxyJump(index, "profileId", e.target.value)} style={panelStyles.input}>
                      <option value="">{t("选择已保存服务器")}</option>
                      {profiles.map((profile) => <option key={profile.profileId} value={profile.profileId}>{profile.name} · {profile.username}@{profile.host}:{profile.port}</option>)}
                    </select>
                    <button type="button" onClick={() => removeProxyJump(index)} style={panelStyles.btnSmall}>✕</button>
                  </div>
                ))}
                <button type="button" onClick={addProxyJump} style={panelStyles.btnSecondary}>{t("＋ 添加跳板")}</button>
              </div>
            )}
          </div>
        )}
        {status && <div style={panelStyles.dialogStatus} role="status" aria-live="polite">{status}</div>}
        {error && <div style={panelStyles.dialogError} role="alert">{error}</div>}
        <div style={panelStyles.dialogActions}>
          <button onClick={onClose} disabled={busy} style={panelStyles.btnSecondary}>{t("取消")}</button>
          {!selectedProfileId && (
            <button
              onClick={submitSaveAndConnect}
              disabled={busy || !form.host.trim()}
              style={panelStyles.btnSecondary}
              title={t("保存为 SSH 资源并连接（名称、主机、认证信息存入本机 DSH 凭据库）")}
            >
              {busy ? t("保存中…") : t("保存并连接")}
            </button>
          )}
          <button onClick={submit} disabled={busy || (!selectedProfileId && !form.host.trim())} style={panelStyles.btnPrimary}>
            {busy ? t("连接中…") : selectedProfileId ? t("连接并打开") : t("临时连接")}
          </button>
        </div>
      </div>
    </div>
  );
}
