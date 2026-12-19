/**
 * Database tab: connect to MySQL/PostgreSQL/Redis/MongoDB, run SQL or commands,
 * view results. Independent of the SSH terminal — SSH tunneling is optional.
 *
 * Layout: left connection list (always visible) + right editor/result area.
 * Shortcuts: Ctrl/Cmd+Enter executes; Esc closes the connect form.
 */
import * as React from "react";
import { t } from "../i18n/core.js";
const { useEffect, useState, useRef, useCallback } = React;
import { isSqlDriver, typeColor, typeLabel, typeMeta } from "./database/helpers.js";
import { dbStyles } from "./database/styles.js";
import { ConnectForm } from "./database/ConnectForm.jsx";
import { QueryPane } from "./database/QueryPane.jsx";

export function SshDatabase({ api }) {
  const [connections, setConnections] = useState([]);
  const [profiles, setProfiles] = useState([]);
  const [sshProfiles, setSshProfiles] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [showForm, setShowForm] = useState(false);
  const [editingProfile, setEditingProfile] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [sidebarWidth, setSidebarWidth] = useState(180);
  const draggingRef = useRef(null);
  const dragListenersRef = useRef(null);
  const [previewTarget, setPreviewTarget] = useState(null); // { dbConnectionId, table }
  const [tableTree, setTableTree] = useState({}); // dbConnectionId -> { tables, loading, error }
  const [treeOpen, setTreeOpen] = useState({}); // dbConnectionId -> bool

  const loadTables = useCallback(async (dbConnectionId) => {
    setTableTree((t) => ({ ...t, [dbConnectionId]: { tables: t[dbConnectionId]?.tables ?? [], loading: true } }));
    try {
      const { tables } = await api.dbListTables(dbConnectionId);
      setTableTree((t) => ({ ...t, [dbConnectionId]: { tables: tables ?? [], loading: false } }));
    } catch (err) {
      setTableTree((t) => ({ ...t, [dbConnectionId]: { tables: [], loading: false, error: err?.message ?? String(err) } }));
    }
  }, [api]);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [dbList, dbProfiles, sshProfs] = await Promise.all([
        api.dbListConnections(),
        api.dbProfileList().catch(() => ({ profiles: [] })),
        api.profileList().catch(() => ({ profiles: [] }))
      ]);
      setConnections(dbList.connections ?? []);
      setProfiles(dbProfiles.profiles ?? []);
      setSshProfiles(sshProfs.profiles ?? []);
      setError(null);
    } catch (err) {
      setError(err?.message ?? String(err));
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Resizable sidebar splitter. Listeners are removed on unmount too: unplug
  // the tab mid-drag must not leak the window handlers (and the col-resize
  // cursor) until the next mouseup anywhere.
  const startDrag = (e) => {
    e.preventDefault();
    // A second mousedown can arrive before the browser delivers mouseup.
    // Never leave the first pair of global listeners behind.
    const previous = dragListenersRef.current;
    if (previous) {
      window.removeEventListener("mousemove", previous.onMove);
      window.removeEventListener("mouseup", previous.onUp);
    }
    draggingRef.current = { startX: e.clientX, startW: sidebarWidth };
    const onMove = (ev) => {
      const d = draggingRef.current;
      if (!d) return;
      const next = Math.min(420, Math.max(120, d.startW + (ev.clientX - d.startX)));
      setSidebarWidth(next);
    };
    const onUp = () => {
      draggingRef.current = null;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      dragListenersRef.current = null;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    dragListenersRef.current = { onMove, onUp };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  };

  useEffect(() => () => {
    const listeners = dragListenersRef.current;
    if (listeners) {
      window.removeEventListener("mousemove", listeners.onMove);
      window.removeEventListener("mouseup", listeners.onUp);
      dragListenersRef.current = null;
    }
    draggingRef.current = null;
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  }, []);

  const selected = connections.find((c) => c.dbConnectionId === selectedId) ?? null;

  // Auto-load the table tree when a MySQL/PostgreSQL connection is selected.
  useEffect(() => {
    const c = connections.find((x) => x.dbConnectionId === selectedId);
    if (c && isSqlDriver(c.type) && !tableTree[selectedId]) {
      setTreeOpen((o) => ({ ...o, [selectedId]: true }));
      loadTables(selectedId);
    }
  }, [selectedId, connections, tableTree, loadTables]);

  const openPreview = (c, name) => {
    setSelectedId(c.dbConnectionId);
    setPreviewTarget({ dbConnectionId: c.dbConnectionId, table: name });
  };

  const handleConnect = async (form) => {
    setError(null);
    try {
      // UI speaks seconds (0 = unlimited per statement); the wire speaks ms.
      let queryTimeoutMs;
      const seconds = form.queryTimeout?.trim?.();
      if (seconds) {
        const parsed = Number(seconds);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 1800) {
          throw new Error(t("查询超时需为 0–1800 的整数秒（0 不限制，留空默认 35 秒）"));
        }
        queryTimeoutMs = parsed === 0 ? 0 : parsed * 1000;
      }
      if (form.saveProfile) {
        // Save as durable profile with credential, then connect via profile.
        const isFile = form.type === "sqlite";
        const saved = await api.dbProfileSave({
          ...(editingProfile ? { dbProfileId: editingProfile.dbProfileId } : {}),
          name: form.name?.trim() || (isFile ? `sqlite:${form.database.trim()}` : `${form.type}:${form.host.trim()}`),
          type: form.type,
          host: isFile ? undefined : form.host.trim(),
          port: isFile ? undefined : (Number(form.port) || typeMeta(form.type).port),
          database: form.database?.trim() || undefined,
          username: form.username?.trim() || undefined,
          password: form.password || undefined,
          ssl: form.ssl || "disabled",
          sshProfileId: form.sshProfileId || null,
          queryTimeoutMs: queryTimeoutMs ?? null
        });
        setShowForm(false);
        if (editingProfile) {
          setEditingProfile(null);
          await refresh();
          return;
        }
        await handleProfileConnect(saved.profile.dbProfileId);
        return;
      }
      // Non-profile path: connect directly. If an SSH profile was selected,
      // ensure that SSH profile is connected first to get a runtime connectionId.
      let sshConnectionId = undefined;
      if (form.sshProfileId) {
        const sshResult = await api.profileConnect(form.sshProfileId).catch((e) => { throw new Error(t(`SSH 连接失败: ${e.message}`)); });
        sshConnectionId = sshResult.connectionId;
      }
      const result = await api.dbConnect({
        type: form.type,
        host: form.type === "sqlite" ? undefined : form.host.trim(),
        port: form.type === "sqlite" ? undefined : (Number(form.port) || typeMeta(form.type).port),
        database: form.database?.trim() || undefined,
        username: form.username?.trim() || undefined,
        password: form.password || undefined,
        ssl: form.ssl || "disabled",
        sshConnectionId,
        name: form.name?.trim() || undefined,
        ...(queryTimeoutMs !== undefined ? { queryTimeoutMs } : {})
      });
      setShowForm(false);
      await refresh();
      setSelectedId(result.dbConnectionId);
    } catch (err) {
      setError(err?.message ?? String(err));
    }
  };

  const handleDisconnect = async (dbConnectionId) => {
    setError(null);
    try {
      await api.dbDisconnect(dbConnectionId);
      if (selectedId === dbConnectionId) setSelectedId(null);
      await refresh();
    } catch (err) {
      setError(err?.message ?? String(err));
    }
  };

  const handleProfileConnect = async (dbProfileId) => {
    setError(null);
    try {
      const result = await api.dbProfileConnect(dbProfileId);
      await refresh();
      setSelectedId(result.dbConnectionId);
    } catch (err) {
      setError(err?.message ?? String(err));
    }
  };

  const handleProfileDelete = async (profile) => {
    if (!window.confirm(t(`删除数据库资源「${profile.name}」？`))) return;
    setError(null);
    try {
      await api.dbProfileDelete(profile.dbProfileId);
      await refresh();
    } catch (err) {
      setError(err?.message ?? String(err));
    }
  };

  const [savedCollapsed, setSavedCollapsed] = useState(false);

  return (
    <div style={dbStyles.root}>
      {/* Connection list (always visible, left pane) */}
      <div style={{ ...dbStyles.sidebar, width: sidebarWidth }}>
        <div style={dbStyles.sidebarHeader}>
          <span style={dbStyles.sidebarTitle}>{t("数据库连接")}</span>
          <button onClick={() => { setEditingProfile(null); setShowForm(true); }} style={dbStyles.iconBtn} title={t("新建连接")}>{t("＋")}</button>
          <button onClick={refresh} disabled={loading} style={dbStyles.iconBtn} title={t("刷新")}>↻</button>
        </div>
        <div style={dbStyles.connList}>
          {/* Saved profiles — click to connect */}
          {profiles.length > 0 && (
            <>
              <div style={dbStyles.sectionLabel} onClick={() => setSavedCollapsed(!savedCollapsed)} title={savedCollapsed ? t("展开") : t("折叠")}>
                <span style={dbStyles.collapseIcon}>{savedCollapsed ? "▸" : "▾"}</span>
                <span>{t("已保存")}</span>
                <span style={dbStyles.countBadge}>{profiles.length}</span>
              </div>
              {!savedCollapsed && profiles.map((p) => (
                <div key={p.dbProfileId} style={dbStyles.connItem}>
                  <span style={{ ...dbStyles.typeDot, background: typeColor(p.type) }} />
                  <div style={dbStyles.connInfo} onClick={() => !p.connected && handleProfileConnect(p.dbProfileId)}>
                    <div style={dbStyles.connName}>{p.name}</div>
                    <div style={dbStyles.connMeta}>{typeLabel(p.type)} · {p.type === "sqlite" ? (p.database ?? "") : `${p.host}:${p.port}`}{p.sshProfileId ? " · SSH" : ""}</div>
                  </div>
                  {p.connected
                    ? <span style={dbStyles.badgeConnected}>{t("已连接")}</span>
                    : <button onClick={(e) => { e.stopPropagation(); handleProfileConnect(p.dbProfileId); }} style={dbStyles.connAction} title={t("连接")}>↵</button>
                  }
                  <button onClick={(e) => { e.stopPropagation(); setError(null); setEditingProfile(p); setShowForm(true); }} style={dbStyles.connAction} title={t("编辑连接")} aria-label={t(`编辑连接 ${p.name}`)}>✎</button>
                  <button onClick={(e) => { e.stopPropagation(); handleProfileDelete(p); }} style={dbStyles.connClose} title={t("删除")}>×</button>
                </div>
              ))}
            </>
          )}
          {/* Live connections — click to select for querying */}
          {connections.length > 0 && (
            <>
              <div style={dbStyles.sectionLabel}>{t("当前连接")}</div>
              {connections.map((c) => {
                const tree = tableTree[c.dbConnectionId];
                const isSqlType = isSqlDriver(c.type);
                return (
                  <React.Fragment key={c.dbConnectionId}>
                    <div
                      onClick={() => { setSelectedId(c.dbConnectionId); setPreviewTarget(null); }}
                      style={{
                        ...dbStyles.connItem,
                        ...(selectedId === c.dbConnectionId ? dbStyles.connItemActive : {})
                      }}
                    >
                      <span style={{ ...dbStyles.typeDot, background: typeColor(c.type) }} />
                      <div style={dbStyles.connInfo}>
                        <div style={dbStyles.connName}>{c.name}</div>
                        <div style={dbStyles.connMeta}>{typeLabel(c.type)} · {c.type === "sqlite" ? (c.database ?? "") : `${c.host}:${c.port}`}{c.sshConnectionId ? " · SSH" : ""}</div>
                      </div>
                      <button
                        onClick={(e) => { e.stopPropagation(); handleDisconnect(c.dbConnectionId); }}
                        style={dbStyles.connClose}
                        title={t("断开")}
                      >×</button>
                    </div>
                    {isSqlType && selectedId === c.dbConnectionId && (
                      <div style={dbStyles.treeWrap}>
                        <div style={dbStyles.treeHead} onClick={() => { setTreeOpen((o) => ({ ...o, [c.dbConnectionId]: !o[c.dbConnectionId] })); if (!tree) loadTables(c.dbConnectionId); }}>
                          <span style={dbStyles.collapseIcon}>{treeOpen[c.dbConnectionId] ? "▾" : "▸"}</span>
                          <span>{t(`表${tree?.tables?.length ? ` (${tree.tables.length})` : ""}`)}</span>
                          <span
                            style={dbStyles.treeRefresh}
                            onClick={(e) => { e.stopPropagation(); loadTables(c.dbConnectionId); }}
                            title={t("刷新表列表")}
                          >↻</span>
                        </div>
                        {treeOpen[c.dbConnectionId] && (
                          <>
                            {tree?.loading && !(tree?.tables?.length > 0) && <div style={dbStyles.treeEmpty}>{t("加载中…")}</div>}
                            {tree?.error && <div style={dbStyles.treeEmpty}>{tree.error}</div>}
                            {treeOpen[c.dbConnectionId] && (tree?.tables ?? []).map((name) => (
                              <div
                                key={name}
                                style={{
                                  ...dbStyles.treeItem,
                                  ...(previewTarget?.dbConnectionId === c.dbConnectionId && previewTarget?.table === name ? dbStyles.treeItemActive : {})
                                }}
                                onClick={() => openPreview(c, name)}
                                title={t(`预览 ${name}`)}
                              >
                                <span style={dbStyles.treeIcon}>▦</span>
                                <span style={dbStyles.treeName}>{name}</span>
                              </div>
                            ))}
                          </>
                        )}
                      </div>
                    )}
                  </React.Fragment>
                );
              })}
            </>
          )}
          {profiles.length === 0 && connections.length === 0 && (
            <div style={dbStyles.sidebarEmpty}>{t("没有连接")}<button onClick={() => { setEditingProfile(null); setShowForm(true); }} style={dbStyles.emptyLink}>{t("新建连接")}</button>
            </div>
          )}
        </div>
      </div>

      {/* Drag handle between sidebar and main */}
      <div onMouseDown={startDrag} style={dbStyles.splitter} title={t("拖动调整宽度")} />

      {/* Editor + result (right pane) */}
      <div style={dbStyles.main}>
        {error && <div style={dbStyles.errorBar}>{error}</div>}
        {showForm ? (
          <ConnectForm
            key={editingProfile?.dbProfileId ?? "new"}
            initialProfile={editingProfile}
            sshProfiles={sshProfiles}
            onSubmit={handleConnect}
            onCancel={() => { setShowForm(false); setEditingProfile(null); setError(null); }}
          />
        ) : selected ? (
          <QueryPane
            key={selected.dbConnectionId}
            api={api}
            connection={selected}
            onError={setError}
            previewTable={previewTarget && previewTarget.dbConnectionId === selected.dbConnectionId ? previewTarget.table : null}
            onClearPreview={() => setPreviewTarget(null)}
          />
        ) : (
          <div style={dbStyles.mainEmpty}>{t("选择左侧连接，或点「＋」新建")}</div>
        )}
      </div>
    </div>
  );
}
