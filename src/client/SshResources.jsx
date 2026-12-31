import { ConnectionDiagnostics } from "./ConnectionDiagnostics.jsx";
/**
 * Durable SSH resource management for its first-class Settings section. Server coordinates
 * live in the host storage domain; secrets only cross the web boundary through
 * DSH's credentials.set/unset API and are never put in React state after save.
 */
import * as React from "react";
import { sshUiRequestSurface, sshUiSetConnections, sshUiSetError, sshUiSetFeatures, sshUiSetProjectTarget } from "./store.js";
import { requestPaneOpen } from "./pane-selection.js";
import { t } from "../i18n/core.js";
import { useLanguage } from "./locale.js";
import { TIER_ORDER, execPolicyLabel, execPolicyLooseningDetail } from "./exec-policy-ui.js";
import { inspectInstallation } from "./update-guidance.js";
import { styles } from "./resources/styles.js";
import { migrateLegacyProfiles } from "./resources/helpers.js";
import { ActionIcon, Field, GitHubMarkIcon, RefreshIcon, ShieldIcon } from "./resources/FormControls.jsx";
import { ResourceEditor } from "./resources/ResourceEditor.jsx";
import { ImportSourceDialog, OpenSshImportDialog, ResourceBackupDialog } from "./resources/ImportExportDialogs.jsx";
import { HostKeyPopup, SharedCredentialEditor, UpdateGuidance } from "./resources/ResourceModals.jsx";
const { useEffect, useId, useRef, useState } = React;

const EXPANDED_GROUPS_KEY = "dsh-ssh-ops.expanded-groups";

function loadExpandedGroups() {
  try {
    const saved = globalThis.localStorage?.getItem(EXPANDED_GROUPS_KEY);
    if (!saved) return new Set();
    const parsed = JSON.parse(saved);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item) => typeof item === "string" && (item === "ungrouped" || item.startsWith("group:"))));
  } catch {
    return new Set();
  }
}

/** Injected at build time from package.json (scripts/build-client.mjs). */
// eslint-disable-next-line no-undef
const PLUGIN_VERSION = typeof __DSH_SSH_OPS_VERSION__ === "string" ? __DSH_SSH_OPS_VERSION__ : "dev";
const GITHUB_URL = "https://github.com/caoyiwei850/dsh-ssh-ops";

export function SshResources({ api, credentials, pluginManager, openPluginManager }) {
  // Repaint on language change: every t() call below re-evaluates per render.
  useLanguage();
  const [profiles, setProfiles] = useState([]);
  const [sharedCredentials, setSharedCredentials] = useState([]);
  const [credentialEditor, setCredentialEditor] = useState(null);
  const [backupMode, setBackupMode] = useState(null);
  const [groups, setGroups] = useState([]);
  // Persist group expand/collapse state across visits (display-only).
  const [expandedGroups, setExpandedGroups] = useState(loadExpandedGroups);
  const expandedInitRef = useRef(true);
  const [pendingConfirm, setPendingConfirm] = useState(null);
  const confirmReturnFocusRef = useRef(null);

  useEffect(() => {
    if (expandedInitRef.current) { expandedInitRef.current = false; return; }
    try {
      globalThis.localStorage?.setItem(EXPANDED_GROUPS_KEY, JSON.stringify([...expandedGroups]));
    } catch {}
  }, [expandedGroups]);

  const openConfirm = (config) => {
    confirmReturnFocusRef.current = globalThis.document?.activeElement instanceof HTMLElement
      ? globalThis.document.activeElement
      : null;
    setPendingConfirm(config);
  };

  const closeConfirm = () => {
    setPendingConfirm(null);
    const target = confirmReturnFocusRef.current;
    confirmReturnFocusRef.current = null;
    if (target && target.isConnected) setTimeout(() => target.focus(), 0);
  };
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

  const remove = (profile) => {
    openConfirm({
      title: t("删除服务器"),
      message: t(`删除 SSH 资源“${profile.name}”？这会删除该资源保存的凭据，但不会断开已经建立的连接。`),
      confirmLabel: t("删除"),
      danger: true,
      onConfirm: async () => {
        setError(null);
        try {
          await api.profileDelete(profile.profileId);
          // Also drop the saved host-key trust record so the deleted server does
          // not linger in the "trusted hosts (not saved as resources)" group.
          try { await api.forgetHostKey(profile.host, profile.port); } catch {}
          await refresh();
        } catch (cause) {
          setError(cause?.message ?? String(cause));
        }
      }
    });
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

  const deleteGroup = (group) => {
    openConfirm({
      title: t("删除分组"),
      message: t(`删除分组“${group.name}”？其中 ${group.profileCount} 台服务器会移到“未分组”，不会断开已建立的连接。`),
      confirmLabel: t("删除"),
      danger: true,
      onConfirm: async () => {
        setError(null);
        try {
          await api.groupDelete(group.groupId);
          await refresh();
        } catch (cause) {
          setError(cause?.message ?? String(cause));
        }
      }
    });
  };

  const forgetHost = (host, port, confirmMessage) => {
    openConfirm({
      title: t("忘记主机指纹"),
      message: confirmMessage ?? t(`忘记 ${host}:${port} 的主机指纹？下次连接将重新信任该服务器当前指纹。仅当服务器被合法重装/更换时才应操作。`),
      confirmLabel: t("删除"),
      danger: true,
      onConfirm: async () => {
        setError(null);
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
      }
    });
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

  const removeSharedCredential = (item) => {
    openConfirm({
      title: t("删除共享凭据"),
      message: t(`删除共享凭据“${item.name}”？仍被服务器或跳板机引用时不会删除。`),
      confirmLabel: t("删除"),
      danger: true,
      onConfirm: async () => {
        setError(null);
        try {
          await api.credentialDelete(item.credentialId);
          await refresh({ showLoading: false });
        } catch (cause) {
          setError(cause?.message ?? String(cause));
        }
      }
    });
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
    // During search every matching group is forced open; ignore clicks so
    // temporary search visibility does not overwrite persisted preferences.
    if (query) return;
    setExpandedGroups((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const renderProfiles = (items) => items.length === 0 ? null : <div style={styles.list}>{items.map((profile) => {
    const kh = knownByHost.get(`${profile.host}:${profile.port}`);
    return (
      <div key={profile.profileId} className="dsh-ssh-ops-server-row" style={styles.card}>
        <div style={styles.cardMain}>
          <div style={styles.cardTitle}>
            <span>{profile.name}</span>
            <button type="button" disabled={!kh} onClick={() => kh && setHostKeyPopup(kh)} title={kh ? t(`已信任主机指纹（${kh.algorithm}）· 点击查看/复制/忘记`) : t("尚未信任该主机指纹")} aria-label={kh ? t(`查看 ${profile.host}:${profile.port} 的主机指纹`) : t("尚未信任主机指纹")} className="dsh-ssh-ops-row-btn" style={styles.shieldInline}><ShieldIcon trusted={!!kh} /></button>
            {profile.connected && <span style={styles.connected}><span style={styles.groupOnlineDot} />{t("已连接")}</span>}
          </div>
          <div style={styles.address}>
            <span>{profile.username}@{profile.host}:{profile.port}</span>
            {profile.defaultProjectPath && <span style={styles.meta}>· {t(`项目：${profile.defaultProjectPath}`)}</span>}
          </div>
        </div>
        <div style={styles.cardActions}>
          {typeof api.profileDiagnose === "function" && <button type="button" onClick={() => setDiagnosisProfile(profile)} className="dsh-ssh-ops-row-btn dsh-ssh-ops-row-subtle" style={styles.actionTextButton}>{t("测试连接")}</button>}
          {profile.connected && <button type="button" onClick={() => disconnectProfile(profile)} title={t("断开连接")} aria-label={t(`断开 ${profile.name}`)} className="dsh-ssh-ops-row-btn" style={styles.actionTextButton}>{t("断开")}</button>}
          <button type="button" disabled={connecting === profile.profileId || !profile.credentialConfigured} onClick={() => connect(profile)} title={connecting === profile.profileId ? t("连接中") : profile.defaultProjectPath ? t(`进入项目 ${profile.defaultProjectPath}`) : t("连接并打开终端")} aria-label={profile.defaultProjectPath ? t(`进入 ${profile.name} 的项目目录`) : t(`连接 ${profile.name}`)} className="dsh-ssh-ops-connect-btn" style={{ ...styles.actionTextButton, ...styles.actionTextPrimary }}>{connecting === profile.profileId ? t("连接中") : profile.defaultProjectPath ? t("进入项目") : t("连接")}</button>
          {connecting === profile.profileId && <button type="button" onClick={() => cancelConnect(profile)} title={t("取消连接")} aria-label={t(`取消连接 ${profile.name}`)} className="dsh-ssh-ops-row-btn" style={styles.iconButton}><ActionIcon kind="disconnect" /></button>}
          <button type="button" onClick={() => setEditor({ mode: "edit", profile })} title={t("编辑服务器")} aria-label={t(`编辑 ${profile.name}`)} className="dsh-ssh-ops-row-btn dsh-ssh-ops-row-subtle" style={styles.iconButton}><ActionIcon kind="edit" /></button>
          <button type="button" onClick={() => remove(profile)} title={t("删除服务器")} aria-label={t(`删除 ${profile.name}`)} className="dsh-ssh-ops-row-btn dsh-ssh-ops-row-subtle dsh-ssh-ops-row-danger" style={{ ...styles.iconButton, ...styles.iconDanger }}><ActionIcon kind="delete" /></button>
        </div>
      </div>
    );
  })}</div>;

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
          <div style={styles.groupControlsRow}>
            <details style={{ ...styles.groupManager, flex: "1 1 200px" }}>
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
            {groups.length > 0 && !query && (() => {
              const allKeys = [...groups.map((g) => `group:${g.groupId}`), ...(ungrouped.length > 0 ? ["ungrouped"] : [])];
              const allExpanded = allKeys.length > 0 && allKeys.every((k) => expandedGroups.has(k));
              return (
                <button
                  type="button"
                  className="dsh-ssh-ops-row-btn"
                  style={styles.groupExpandAll}
                  onClick={() => setExpandedGroups(allExpanded ? new Set() : new Set(allKeys))}
                >
                  {allExpanded ? t("全部收起") : t("全部展开")}
                </button>
              );
            })()}
          </div>
          {loading ? <div style={styles.empty}>{t("加载 SSH 资源中…")}</div> : profiles.length === 0 ? <div style={styles.empty}>{t("还没有保存的服务器。新增后可一键连接并打开右侧终端。")}</div> : query && visibleProfiles === 0 ? <div style={styles.empty}>{t("没有匹配的服务器。")}</div> : <div style={styles.groupedList}>{groups.map((group) => {
            const key = `group:${group.groupId}`;
            const collapsed = !query && !expandedGroups.has(key);
            const items = groupedProfiles.get(group.groupId) ?? [];
            if (query && !items.length) return null;
            const onlineCount = items.filter((item) => item.connected).length;
            return <section key={group.groupId} style={styles.groupSection}>
              <button type="button" onClick={() => toggleGroup(key)} aria-expanded={!collapsed} className="dsh-ssh-ops-group-heading" style={styles.groupHeadingButton}>
                <span style={styles.groupHeading}>
                  <GroupChevron expanded={!collapsed} />
                  <span>{group.name}</span>
                  {onlineCount > 0 && <span style={styles.groupOnline}><span style={styles.groupOnlineDot} />{onlineCount}</span>}
                </span>
                <span style={styles.groupCount}>{items.length}</span>
              </button>
              {!collapsed && (renderProfiles(items) || <div style={styles.groupEmpty}>{t("这个分组还没有服务器。")}</div>)}
            </section>;
          })}{ungrouped.length > 0 && (groups.length === 0 ? renderProfiles(ungrouped) : (() => {
            const key = "ungrouped";
            const collapsed = !query && !expandedGroups.has(key);
            const onlineCount = ungrouped.filter((item) => item.connected).length;
            return <section style={styles.groupSection}>
              <button type="button" onClick={() => toggleGroup(key)} aria-expanded={!collapsed} className="dsh-ssh-ops-group-heading" style={styles.groupHeadingButton}>
                <span style={styles.groupHeading}>
                  <GroupChevron expanded={!collapsed} />
                  <span>{t("未分组")}</span>
                  {onlineCount > 0 && <span style={styles.groupOnline}><span style={styles.groupOnlineDot} />{onlineCount}</span>}
                </span>
                <span style={styles.groupCount}>{ungrouped.length}</span>
              </button>
              {!collapsed && renderProfiles(ungrouped)}
            </section>;
          })())}</div>}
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
      {pendingConfirm && (
        <ConfirmActionDialog
          title={pendingConfirm.title}
          message={pendingConfirm.message}
          confirmLabel={pendingConfirm.confirmLabel}
          danger={pendingConfirm.danger}
          onCancel={closeConfirm}
          onConfirm={async () => {
            const action = pendingConfirm.onConfirm;
            closeConfirm();
            await action();
          }}
        />
      )}
    </div>
  );
}

function GroupChevron({ expanded }) {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      style={{
        flexShrink: 0,
        opacity: 0.72,
        transform: expanded ? "rotate(90deg)" : "rotate(0deg)",
        transition: "transform .14s ease, opacity .14s ease"
      }}
    >
      <path d="M6 3.5L10.5 8L6 12.5" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ConfirmActionDialog({ title, message, confirmLabel, danger, onCancel, onConfirm }) {
  const titleId = useId();
  const bodyId = useId();
  const cancelRef = useRef(null);
  const confirmRef = useRef(null);

  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      } else if (event.key === "Tab") {
        const first = cancelRef.current;
        const last = confirmRef.current;
        if (!first || !last) return;
        if (event.shiftKey && globalThis.document?.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && globalThis.document?.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    globalThis.document?.addEventListener("keydown", onKeyDown, true);
    return () => globalThis.document?.removeEventListener("keydown", onKeyDown, true);
  }, [onCancel]);

  return (
    <div style={styles.backdrop} onClick={onCancel}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        className="dsh-ssh-ops-resource-modal"
        onClick={(event) => event.stopPropagation()}
        style={styles.dialog}
      >
        <div id={titleId} style={styles.dialogTitle}>{title}</div>
        <p id={bodyId} style={styles.updateBody}>{message}</p>
        <div style={styles.actions}>
          <button ref={cancelRef} type="button" autoFocus onClick={onCancel} style={styles.secondary}>{t("取消")}</button>
          <button
            ref={confirmRef}
            type="button"
            onClick={() => void onConfirm()}
            style={{ ...styles.primary, ...(danger ? { background: "#d9534f", color: "#fff" } : {}) }}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

function ResourceFormTheme() {
  return <style>{`.dsh-ssh-ops-resource-modal input::placeholder, .dsh-ssh-ops-resource-modal textarea::placeholder { color: var(--dsw-alias-label-tertiary, #8b93a1); opacity: 1; } .dsh-ssh-ops-resource-modal input:focus-visible, .dsh-ssh-ops-resource-modal select:focus-visible, .dsh-ssh-ops-resource-modal textarea:focus-visible { outline: 2px solid var(--dsw-alias-button-primary-fill, #2d6cdf); outline-offset: 1px; border-color: var(--dsw-alias-button-primary-fill, #2d6cdf); } .dsh-ssh-ops-segment { transition: color .18s ease; } .dsh-ssh-ops-segment:hover:not([aria-selected="true"]) { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.12)); } .dsh-ssh-ops-segment:focus-visible { outline: 2px solid var(--dsw-alias-button-primary-fill, #2d6cdf); outline-offset: 1px; } @media (prefers-reduced-motion: reduce) { .dsh-ssh-ops-segmented-thumb, .dsh-ssh-ops-segment { transition: none; } } .dsh-ssh-ops-version { margin-left: 2px; color: var(--dsw-alias-label-tertiary, #a0a0a0); font-family: inherit; font-size: 12px; font-weight: 500; line-height: 18px; letter-spacing: 0; white-space: nowrap; vertical-align: baseline; } .dsh-ssh-ops-ubtn { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; gap: 4px; border: none; border-radius: var(--dsw-radius-sm, 6px); cursor: pointer; font-size: 12px; line-height: 18px; height: 28px; padding: 0 10px; color: var(--dsw-alias-label-primary, inherit); background: transparent; text-decoration: none; font-family: inherit; } .dsh-ssh-ops-ubtn:disabled { cursor: not-allowed; opacity: .4; } .dsh-ssh-ops-ubtn.outline { border: .5px solid var(--dsw-alias-border-l3, rgba(127,127,127,.55)); background: transparent; } .dsh-ssh-ops-ubtn.outline:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); } .dsh-ssh-ops-ubtn.primary { background: var(--dsw-alias-button-primary-fill, #2d6cdf); color: var(--dsw-alias-label-primary-foreground, #fff); } .dsh-ssh-ops-ubtn.primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover, #255cba); } .dsh-ssh-ops-ubtn .dsh-ssh-ops-ubtn-icon { display: inline-flex; width: 16px; height: 16px; align-items: center; justify-content: center; } .dsh-ssh-ops-ubtn .dsh-ssh-ops-ubtn-icon svg { display: block; width: 16px; height: 16px; } .dsh-ssh-ops-group-heading:hover { background: rgba(127,127,127,.055) !important; } .dsh-ssh-ops-server-row:last-child { border-bottom-color: transparent !important; } .dsh-ssh-ops-server-row:hover { background: rgba(127,127,127,.055) !important; } .dsh-ssh-ops-row-subtle { opacity: 0.34; transition: opacity .14s ease, background .14s ease, color .14s ease; } .dsh-ssh-ops-server-row:hover .dsh-ssh-ops-row-subtle, .dsh-ssh-ops-server-row:focus-within .dsh-ssh-ops-row-subtle, .dsh-ssh-ops-row-subtle:focus-visible { opacity: 0.92; } .dsh-ssh-ops-row-btn:hover:not(:disabled) { background: rgba(127,127,127,.11) !important; opacity: 1 !important; } .dsh-ssh-ops-row-danger:hover:not(:disabled) { background: rgba(214,82,82,.12) !important; color: #d64541 !important; opacity: 1 !important; } .dsh-ssh-ops-connect-btn:hover:not(:disabled) { background: var(--dsw-alias-button-primary-fill, #2d6cdf) !important; border-color: var(--dsw-alias-button-primary-fill, #2d6cdf) !important; color: var(--dsw-alias-label-primary-foreground, #fff) !important; }`}</style>;
}
