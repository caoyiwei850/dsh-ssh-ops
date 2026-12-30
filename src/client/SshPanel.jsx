/**
 * The SSH workspace: connection toolbar, inner tabs (terminal / files /
 * tunnels / snippets / database) and the dialogs. It is the shared INNER
 * content rendered by one host:
 *
 * - `SshSidebarBody.jsx` — a body of the official right-Sidebar tab
 *   (`sidebar.right.pane.tab`), which owns width, split and fullscreen.
 *
 * The workspace itself owns no outer geometry. Terminals are keep-alive:
 * unmounting a view (tab switch, sidebar collapse, chat switch) never
 * disposes the xterm instance, so remounting restores the full scrollback
 * while the host replays output buffered in the meantime.
 */
import * as React from "react";
import { TerminalAppearanceButton } from "./terminal-display/TerminalAppearanceButton.jsx";
import { getDisplaySettings, subscribeDisplaySettings } from "./terminal-display/settings.js";
import { getHostTheme, subscribeHostTheme, terminalTheme } from "./terminal-display/theme.js";
import { getSshUiSnapshot, useSshUi, sshUiSetBusy, sshUiSetError, sshUiSetFeatures } from "./store.js";
import { IconRobot16 } from "./IconRobot16.jsx";
import { SshFiles } from "./SshFiles.jsx";
import { SshTunnels } from "./SshTunnels.jsx";
import { SshDatabase } from "./SshDatabase.jsx";
import { SshLogs } from "./SshLogs.jsx";
import { availableCommandSnippets, loadCommandSnippets, matchingCommandSnippets, saveCommandSnippets, searchCommandSnippets, snippetParameters } from "./command-snippets.js";
import {
  DEFAULT_VIEW_ID,
  adoptIntoView,
  claimPendingOpens,
  closeInView,
  forgetView,
  openInView,
  paneOpenRequestsRevision,
  reconcileViews,
  resolvePaneActiveConnection,
  selectInView,
  subscribePaneSessions,
  visiblePaneConnections,
  viewSession
} from "./pane-selection.js";
import { t } from "../i18n/core.js";
import { useLanguage } from "./locale.js";
import { ensureStyles, panelStyles } from "./panel/styles.js";
import { refreshConnections } from "./panel/connections.js";
import { XtermView } from "./panel/XtermView.jsx";
import { ConnectDialog } from "./panel/ConnectDialog.jsx";
import { BatchDialog } from "./panel/BatchDialog.jsx";
import { SnippetParameterForm } from "./panel/SnippetParameterForm.jsx";
import { ExecPolicyPill } from "./panel/ExecPolicyPill.jsx";

const { useEffect, useRef, useState, useSyncExternalStore, Component } = React;

/** Error boundary so a crash in one tab (Files/Tunnels) never closes the panel. */
class TabErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error };
  }
  componentDidCatch(error) {
    console.error("[dsh-ssh-ops] tab crashed:", error);
  }
  render() {
    if (this.state.error) {
      return React.createElement("div", {
        style: { margin: "auto", padding: 16, fontSize: 12, color: "#f85149", textAlign: "center" }
      }, t(`此页签出错：${this.state.error?.message ?? String(this.state.error)}`));
    }
    return this.props.children;
  }
}

export function SshPanel({ api, credentials, viewId = DEFAULT_VIEW_ID, viewSignal = undefined, conversationId }) {
  // Repaint on language change; child tabs re-render with this root.
  useLanguage();
  const ui = useSshUi();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [tab, setTab] = useState("terminal");
  const showDatabase = ui.features?.showDatabase !== false;
  const showTunnels = ui.features?.showTunnels !== false;
  const showSnippets = ui.features?.showSnippets !== false;
  const showLogs = ui.features?.showLogs !== false;
  useEffect(() => {
    let alive = true;
    const before = getSshUiSnapshot().features;
    api.agentSettingsGet().then(({ features }) => {
      if (alive && features && getSshUiSnapshot().features === before) sshUiSetFeatures(features);
    }).catch(() => {});
    return () => { alive = false; };
  }, [api]);
  useEffect(() => {
    const visibleTabs = { database: showDatabase, tunnels: showTunnels, snippets: showSnippets, logs: showLogs };
    if (visibleTabs[tab] === false) {
      setTab("terminal");
    }
  }, [tab, showDatabase, showTunnels, showSnippets, showLogs]);
  const terminalDisplay = useSyncExternalStore(subscribeDisplaySettings, getDisplaySettings);
  useSyncExternalStore(subscribeHostTheme, getHostTheme);
  const terminalColors = terminalTheme(terminalDisplay.theme, terminalDisplay.backgrounds);
  const [batchTask, setBatchTask] = useState(null);
  const [pendingBatchCount, setPendingBatchCount] = useState(0);
  // Batch ids already surfaced this panel session. Dismissing the dialog (e.g.
  // clicking the backdrop) must not re-pop it on the next poll tick; only a
  // brand-new task auto-opens. Handled tasks are gone from the server, and the
  // leftover count stays visible in the inline notice for manual re-open.
  const seenBatchIdsRef = useRef(new Set());
  const [commandSnippets, setCommandSnippets] = useState(loadCommandSnippets);
  const [profiles, setProfiles] = useState([]);
  const [groups, setGroups] = useState([]);
  const [snippetQuery, setSnippetQuery] = useState("");
  const [snippetDraft, setSnippetDraft] = useState(null);
  const [snippetEditorOpen, setSnippetEditorOpen] = useState(false);
  const [snippetForm, setSnippetForm] = useState({ name: "", command: "", scope: "global", scopeId: "" });
  /** Whether this mount already offered to adopt the live host connections. */
  const adoptedRef = useRef(false);
  const snippetSearchRef = useRef(null);

  // The workspace runs its data loops for exactly as long as it is mounted:
  // the host (the SSH tab being the Sidebar's active tab in an expanded
  // panel) decides visibility, and unmounting never touches the
  // host-side connections. Style injection rides the first effect too, so the
  // empty-state add button is styled before any terminal exists.
  useEffect(() => {
    ensureStyles();
    refreshConnections(api);
    const timer = setInterval(() => refreshConnections(api), 5000);
    return () => clearInterval(timer);
  }, [api]);

  useEffect(() => {
    const sync = () => setCommandSnippets(loadCommandSnippets());
    window.addEventListener("dsh-ssh-ops-command-snippets", sync);
    return () => window.removeEventListener("dsh-ssh-ops-command-snippets", sync);
  }, []);

  useEffect(() => {
    Promise.all([api.profileList(), api.groupList()]).then(([profileValue, groupValue]) => {
      setProfiles(profileValue.profiles ?? []);
      setGroups(groupValue.groups ?? []);
    }).catch(() => {});
  }, [api]);

  const refreshBatchTasks = async () => {
    try {
      const { tasks } = await api.batchTaskList();
      setPendingBatchCount(tasks.length);
      if (tasks.length > 0) {
        const unseen = tasks.find((task) => !seenBatchIdsRef.current.has(task.batchId));
        if (unseen) {
          seenBatchIdsRef.current.add(unseen.batchId);
          setBatchTask((current) => current ?? unseen);
        }
      }
    } catch {}
  };

  const openBatchTask = async () => {
    try {
      const { tasks } = await api.batchTaskList();
      if (tasks.length > 0) {
        seenBatchIdsRef.current.add(tasks[0].batchId);
        setBatchTask(tasks[0]);
      }
    } catch {}
  };

  useEffect(() => {
    refreshBatchTasks();
    const timer = setInterval(refreshBatchTasks, 1000);
    return () => clearInterval(timer);
  }, [api]);

  // Split panes are sibling trees over one connection list, and the dock kit
  // remounts this body when the layout root turns into a split. Which servers
  // this pane shows therefore lives in the shared pane store, keyed by the
  // host's tab id, so a split carries the pane's servers across the remount.
  const view = useSyncExternalStore(subscribePaneSessions, () => viewSession(viewId));
  const paneConnections = visiblePaneConnections(ui.connections, view.connectionIds);
  const resolvedActiveConnectionId = resolvePaneActiveConnection(paneConnections, view.activeConnectionId);
  const active = paneConnections.find((c) => c.connectionId === resolvedActiveConnectionId);
  const [conversationTarget, setConversationTarget] = useState(null);
  const [pinBusy, setPinBusy] = useState(false);
  const [pinMenuOpen, setPinMenuOpen] = useState(false);
  const pinButton = useRef(null);
  const pinHintId = React.useId();
  const pinRevision = useRef(0);
  const displayedConversation = useRef(conversationId);
  displayedConversation.current = conversationId;
  const pinnedId = conversationTarget?.conversationId === conversationId ? conversationTarget?.connectionId : undefined;
  const agentTargetId = pinnedId ?? ui.activeConnectionId;
  const pinnedConnection = ui.connections.find((conn) => conn.connectionId === pinnedId && conn.connected !== false);
  const isActivePinned = pinnedId !== undefined && pinnedId === active?.connectionId;
  const canChangePin = pinnedId !== undefined && active && !isActivePinned;
  const pinAction = canChangePin ? t("管理对话固定目标")
    : pinnedId === undefined ? t("将当前服务器固定到对话") : t("取消固定目标");
  const pinStatus = pinnedId === undefined ? ""
    : pinnedConnection ? t(`此对话的 Agent 目标：${pinnedConnection.name || pinnedConnection.host}`)
      : t("此对话固定的 SSH 目标已离线。请在 SSH 终端重新选择。");
  const pinHint = pinnedId !== undefined ? pinStatus
    : active ? t("固定后，本对话中的 Agent 会继续使用这台服务器，即使你切换终端标签。")
      : t("连接服务器后即可固定。");

  useEffect(() => {
    if (typeof conversationId !== "string" || !conversationId) return;
    let stopped = false;
    let pending = false;
    const refreshTarget = async () => {
      if (pending) return;
      pending = true;
      const revision = pinRevision.current;
      try {
        const result = await api.list({ conversationId });
        if (!stopped && pinRevision.current === revision) {
          setConversationTarget({ conversationId, connectionId: result.pinnedConnectionId });
        }
      } catch { /* Keep the last binding visible during a transient outage. */ }
      finally { pending = false; }
    };
    void refreshTarget();
    const timer = setInterval(refreshTarget, 2500);
    return () => { stopped = true; clearInterval(timer); };
  }, [api, conversationId]);

  const setPinnedTarget = async (connectionId) => {
    setPinMenuOpen(false);
    pinRevision.current++;
    setPinBusy(true);
    try {
      await api.selectConnection({ connectionId, conversationId });
      if (displayedConversation.current === conversationId) {
        setConversationTarget({ conversationId, connectionId: connectionId ?? undefined });
        sshUiSetError(null);
      }
    } catch (error) {
      if (displayedConversation.current === conversationId) sshUiSetError(error?.message ?? String(error));
    } finally {
      pinRevision.current++;
      setPinBusy(false);
    }
  };


  useEffect(() => {
    reconcileViews(ui.connections);
  }, [ui.connections]);

  // Host-side sessions outlive a page reload; without adopting them into the
  // first pane to mount they would be invisible zombies no pane can disconnect.
  // One attempt per mount only: re-adopting on every poll would hand back a
  // server the operator just closed, which is the one thing a close must not do.
  useEffect(() => {
    if (adoptedRef.current || ui.connections.length === 0) return;
    adoptedRef.current = true;
    adoptIntoView(viewId, ui.connections);
  }, [ui.connections, viewId]);

  // A surface that owns no pane (the resources page) queues what it connected.
  // The first pane to render claims it, so an operator-initiated connect lands
  // in exactly one pane — not none, and not mirrored into every pane. This
  // subscribes to the queue's revision rather than the view snapshot, which is
  // identity-stable and would not re-render for a queue-only change.
  const paneOpenRequests = useSyncExternalStore(subscribePaneSessions, paneOpenRequestsRevision);
  useEffect(() => {
    for (const { connectionId, select } of claimPendingOpens()) openInView(viewId, connectionId, select);
  }, [paneOpenRequests, viewId]);

  // The host aborts this signal when the tab record disappears (or the plugin
  // unloads). Release the view's references so another pane's later close is
  // still recognized as the last one — closing a view never disconnects.
  useEffect(() => {
    if (viewSignal === undefined) return;
    const onAbort = () => forgetView(viewId);
    viewSignal.addEventListener("abort", onAbort);
    return () => viewSignal.removeEventListener("abort", onAbort);
  }, [viewSignal, viewId]);

  const openConnectionInPane = (connectionId) => {
    openInView(viewId, connectionId);
  };

  /**
   * Hand the agent this pane's connection. Panes are independent, so the agent
   * needs one answer to "which server am I working on"; the operator's click is
   * that answer. Clicking the already-bound pane is a no-op rather than a fresh
   * round trip.
   *
   * The report comes back from the host, not from a local guess: writing the
   * badge optimistically made a failed switch look applied for one poll tick and
   * then flip back, which reads as the agent wandering off on its own.
   */
  const bindAgent = (connectionId) => {
    if (connectionId === null || connectionId === ui.activeConnectionId) return;
    if (ui.connections.find((connection) => connection.connectionId === connectionId)?.connected === false) return;
    api.selectConnection(connectionId)
      .then(() => refreshConnections(api))
      .catch((error) => {
        const message = error?.message ?? String(error);
        // A missing route means the running host half predates this build:
        // client code reloads with the page, host code only with a restart.
        // Say so instead of leaving a bare transport error to decode.
        sshUiSetError(/404|not mounted|not-mounted/i.test(message)
          ? t("切换 Agent 目标失败：宿主端仍是旧版本（没有 selectConnection 接口），重启 dsh web / DSH.app 后即可生效")
          : t(`切换 Agent 目标失败：${message}`));
      });
  };
  const visibleCommandSnippets = searchCommandSnippets(
    matchingCommandSnippets(availableCommandSnippets(commandSnippets), active, profiles),
    snippetQuery
  );

  useEffect(() => {
    if (tab !== "snippets") return;
    const frame = requestAnimationFrame(() => snippetSearchRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [tab]);

  const openSession = async () => {
    if (!active) return;
    sshUiSetBusy(true);
    sshUiSetError(null);
    try {
      await api.openSession(active.connectionId, 100, 30);
      await refreshConnections(api);
    } catch (err) {
      sshUiSetError(err?.message ?? String(err));
    } finally {
      sshUiSetBusy(false);
    }
  };

  const fillSnippet = async (command, expectedSessionId) => {
    const sessionId = active?.sessions?.[0];
    if (!command || !sessionId) return sshUiSetError(t("请先打开当前服务器的终端，再填入快捷命令"));
    if (expectedSessionId !== undefined && sessionId !== expectedSessionId) return;
    try {
      await api.write(sessionId, command);
      setSnippetDraft(null);
      setSnippetQuery("");
      setTab("terminal");
    } catch (error) {
      sshUiSetError(t(`填入快捷命令失败：${error?.message ?? String(error)}`));
    }
  };

  const chooseSnippet = (item) => {
    const sessionId = active?.sessions?.[0];
    if (!sessionId) return sshUiSetError(t("请先打开当前服务器的终端，再填入快捷命令"));
    const parameters = snippetParameters(item.command);
    if (parameters.length > 0) {
      setSnippetDraft({ item, parameters, sessionId });
    } else {
      void fillSnippet(item.command);
    }
  };

  useEffect(() => {
    if (tab !== "snippets" || snippetDraft?.sessionId !== active?.sessions?.[0]) setSnippetDraft(null);
  }, [tab, active?.sessions?.[0], snippetDraft?.sessionId]);

  // The host verifies a single idle POSIX shell and an empty input line.
  // Never append a command to an operator draft or a foreground program.
  const cdFromFiles = async (dir) => {
    const sessionId = active?.sessions?.[0];
    if (!sessionId || !dir) return sshUiSetError(t("请先打开当前服务器的终端，再使用 cd"));
    try {
      await api.changeDirectory(sessionId, dir);
      setTab("terminal");
    } catch (error) {
      sshUiSetError(t(`cd 失败：${error?.message ?? String(error)}`));
    }
  };

  const saveSnippet = () => {
    const name = snippetForm.name.trim();
    const command = snippetForm.command.trim();
    if (!name || !command) return sshUiSetError(t("请填写快捷命令的名称和命令内容"));
    if (snippetForm.scope !== "global" && !snippetForm.scopeId) return sshUiSetError(t("请选择命令适用的分组或服务器"));
    const next = [...commandSnippets, {
      id: crypto.randomUUID(), name, command, scope: snippetForm.scope,
      scopeId: snippetForm.scope === "global" ? null : snippetForm.scopeId
    }];
    saveCommandSnippets(next);
    setCommandSnippets(next);
    setSnippetForm({ name: "", command: "", scope: "global", scopeId: "" });
    setSnippetEditorOpen(false);
    sshUiSetError(null);
  };

  const removeSnippet = (item) => {
    if (!window.confirm(t(`删除自定义快捷命令“${item.name}”？`))) return;
    const next = commandSnippets.filter((entry) => entry.id !== item.id);
    saveCommandSnippets(next);
    setCommandSnippets(next);
  };

  /**
   * Hide one server tab from this pane. The host session is disconnected only
   * when no pane shows it any more, so a server open in both panes survives
   * closing it in one of them.
   */
  const closePaneTab = async (connectionId) => {
    if (!closeInView(viewId, connectionId)) return;
    try {
      await api.disconnect(connectionId);
      await refreshConnections(api);
    } catch (error) {
      // The server-side session remains alive when disconnect fails, so put the
      // local tab back rather than pretending it was released.
      openInView(viewId, connectionId);
      sshUiSetError(t(`断开服务器失败：${error?.message ?? String(error)}`));
    }
  };

  return (
    <div style={panelStyles.workspace}>
      <div className="dsh-ssh-ops-server-tabs" style={panelStyles.serverTabsWrap}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setPinMenuOpen(false);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && pinMenuOpen) {
            event.stopPropagation();
            setPinMenuOpen(false);
            pinButton.current?.focus();
          }
        }}
      >
        <div style={panelStyles.serverTabs}>
          {paneConnections.map((conn) => {
            const isActive = conn.connectionId === resolvedActiveConnectionId;
            const isAgentTarget = conn.connectionId === agentTargetId;
            return (
              <div key={conn.connectionId} style={{ ...panelStyles.serverTab, ...(isActive ? panelStyles.serverTabActive : {}), ...(isAgentTarget ? panelStyles.serverTabAgent : {}) }}>
                <button
                  type="button"
                  style={panelStyles.serverTabLabel}
                  onClick={() => {
                    selectInView(viewId, conn.connectionId);
                    bindAgent(conn.connectionId);
                  }}
                  title={`${conn.username}@${conn.host}:${conn.port}${isAgentTarget ? t("（Agent 正在使用此连接）") : ""}`}
                >
                  {conn.name || `${conn.username}@${conn.host}`}
                </button>
                {isAgentTarget && (
                  <span
                    style={panelStyles.agentBadge}
                    data-dsh-ssh-ops-agent-target="true"
                    role="img"
                    title={pinStatus || t("Agent 的 ssh_exec / sftp_* / tunnel_* 默认作用于此连接；点击其他栏可切换")}
                    aria-label={t("Agent 正在使用此连接")}
                  >
                    <IconRobot16 size={15} />
                  </span>
                )}
                <button
                  type="button"
                  style={panelStyles.serverTabClose}
                  onClick={() => closePaneTab(conn.connectionId)}
                  title={t("关闭此栏标签（两栏都关闭后断开服务器）")}
                  aria-label={t(`关闭此栏的 ${conn.name || conn.host} 标签`)}
                >
                  ×
                </button>
              </div>
            );
          })}
          {paneConnections.length === 0 && <span style={panelStyles.connEmpty}>{t("还没有连接。")}</span>}
          <button
            type="button"
            className="dsh-ssh-ops-add-btn"
            style={paneConnections.length === 0 ? panelStyles.serverTabAddLabeled : panelStyles.serverTabAdd}
            onClick={() => setDialogOpen(true)}
            title={t("连接服务器")}
            aria-label={t("连接新服务器")}
          >
            {paneConnections.length === 0 ? t("＋ 连接服务器") : t("＋")}
          </button>
          <div style={panelStyles.serverTabActions}>
            {typeof conversationId === "string" && conversationId && (
              <button ref={pinButton} type="button" className="dsh-ssh-ops-pin-button" style={{
                ...panelStyles.serverTabIcon,
                ...(isActivePinned && { color: "var(--dsw-alias-brand, #2d6cdf)" })
              }}
                aria-label={pinAction}
                aria-describedby={pinMenuOpen ? undefined : pinHintId}
                aria-pressed={isActivePinned}
                aria-expanded={canChangePin ? pinMenuOpen : undefined}
                disabled={pinBusy || (!active && pinnedId === undefined)}
                onClick={() => {
                  if (canChangePin) setPinMenuOpen(!pinMenuOpen);
                  else void setPinnedTarget(pinnedId === undefined ? active.connectionId : null);
                }}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill={isActivePinned ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="m16 3 5 5-2 1-4 4v4l-1 1-3.5-3.5L4 21l6.5-6.5L7 11l1-1h4l4-4z" />
                </svg>
              </button>
            )}
            <TerminalAppearanceButton style={panelStyles.serverTabIcon} />
          </div>
          <span role="status" style={panelStyles.visuallyHidden}>{pinStatus}</span>
        </div>
        {typeof conversationId === "string" && conversationId && !pinMenuOpen && (
          <div className="dsh-ssh-ops-pin-hint" style={panelStyles.pinHint}>
            <strong aria-hidden="true">{pinAction}</strong>
            <div id={pinHintId} style={panelStyles.pinHintDetail}>{pinHint}</div>
          </div>
        )}
        {canChangePin && pinMenuOpen && <div style={panelStyles.pinMenu}>
          <button type="button" style={panelStyles.pinMenuItem} onClick={() => {
            pinButton.current?.focus();
            void setPinnedTarget(active.connectionId);
          }}>{t("将当前服务器固定到对话")}</button>
          <button type="button" style={panelStyles.pinMenuItem} onClick={() => {
            pinButton.current?.focus();
            void setPinnedTarget(null);
          }}>{t("取消固定目标")}</button>
        </div>}
      </div>

      {ui.error && <div style={panelStyles.error}>{ui.error}</div>}

      <div style={panelStyles.tabs}>
        {[
          ["terminal", t("终端")],
          ["files", t("文件")],
          ["tunnels", t("转发")],
          ["snippets", t("快捷命令")]
        ].filter(([key]) => (key !== "tunnels" || showTunnels) && (key !== "snippets" || showSnippets)).map(([key, label]) => (
          <button
            key={key}
            onClick={() => {
              if (key === "snippets" && tab === "snippets") {
                setSnippetQuery("");
                setTab("terminal");
              } else setTab(key);
            }}
            disabled={!active && key === "tunnels"}
            style={{
              ...panelStyles.tab,
              ...(tab === key ? panelStyles.tabActive : {})
            }}
          >
            {label}
          </button>
        ))}
        {showDatabase && <button
          onClick={() => setTab("database")}
          style={{
            ...panelStyles.tab,
            ...(tab === "database" ? panelStyles.tabActive : {})
          }}
          title={t("数据库连接与查询")}
        >
          {t("数据库")}
        </button>}
        {showLogs && <button
          onClick={() => setTab("logs")}
          style={{
            ...panelStyles.tab,
            ...(tab === "logs" ? panelStyles.tabActive : {})
          }}
          title={t("已录制的会话日志（可搜索、下载）")}
        >{t("日志")}</button>}
      </div>

      {!batchTask && pendingBatchCount > 0 && (
        <div style={panelStyles.batchNotice} onClick={openBatchTask}>{t(`⚡ ${pendingBatchCount} 个批量任务待处理，点击打开`)}</div>
      )}

      <div style={{ ...panelStyles.body, ...(tab === "terminal" ? { background: terminalColors.background, color: terminalColors.foreground } : {}) }}>
        <TabErrorBoundary key="terminal">
          <div style={{ ...panelStyles.tabPane, display: tab === "terminal" ? "flex" : "none", position: "relative" }}>
            {active && <ExecPolicyPill api={api} connectionId={active.connectionId} />}
            {paneConnections.length > 0 ? (
              paneConnections.map((conn) => {
                const sessionId = conn.sessions?.[0] ?? null;
                const isActive = conn.connectionId === resolvedActiveConnectionId;
                return (
                  <div
                    key={conn.connectionId}
                    style={{ ...panelStyles.terminalPaneWrap, display: isActive ? "flex" : "none" }}
                    // Clicking into a pane is the operator saying "work here":
                    // a text-selection click hits this too, which is why
                    // bindAgent is idempotent for the already-bound pane.
                    onMouseDown={() => bindAgent(conn.connectionId)}
                  >
                    {sessionId && isActive ? (
                      // Only the pane on screen owns a terminal. A hidden pane
                      // used to keep its own XtermView mounted, so a cold start
                      // with N open servers built N xterm instances and pulled
                      // N buffered histories at once — over a tunnelled link
                      // that is megabytes queued ahead of every other UI
                      // message, and the page stops answering until it drains.
                      // Unmounting is exactly what a tab switch already does:
                      // the pool keeps the scrollback, the host keeps the
                      // session, and the stream replays the gap on re-attach.
                      <XtermView api={api} sessionId={sessionId} connectionId={conn.connectionId} />
                    ) : sessionId ? null : (
                      <div style={panelStyles.emptyState}>
                        {t("会话已关闭")}
                        {isActive && (
                          <button onClick={openSession} disabled={ui.busy} style={{ ...panelStyles.btnTiny, marginTop: 8 }}>
                            {ui.busy ? t("忙…") : t("打开终端")}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            ) : (
              <div style={panelStyles.emptyState}>{t("未连接")}</div>
            )}
          </div>
        </TabErrorBoundary>
        <TabErrorBoundary key="files">
          <div style={{ ...panelStyles.tabPane, display: tab === "files" ? "flex" : "none" }}>
            <SshFiles
              api={api}
              connectionId={active?.connectionId}
              serverLabel={active?.name || active?.host}
              onCd={cdFromFiles}
              initialPath={active && ui.projectTarget?.connectionId === active.connectionId ? ui.projectTarget.path : "/"}
            />
          </div>
        </TabErrorBoundary>
        {active && showTunnels && <TabErrorBoundary key="tunnels">
          <div style={{ ...panelStyles.tabPane, display: tab === "tunnels" ? "flex" : "none" }}>
            <SshTunnels api={api} connectionId={active.connectionId} />
          </div>
        </TabErrorBoundary>}
        {showDatabase && <TabErrorBoundary key="database">
          <div style={{ ...panelStyles.tabPane, display: tab === "database" ? "flex" : "none" }}>
            <SshDatabase api={api} conversationId={conversationId} />
          </div>
        </TabErrorBoundary>}
        {showLogs && <TabErrorBoundary key="logs">
          <div style={{ ...panelStyles.tabPane, display: tab === "logs" ? "flex" : "none" }}>
            <SshLogs api={api} />
          </div>
        </TabErrorBoundary>}
        {showSnippets && <TabErrorBoundary key="snippets">
          <div style={{ ...panelStyles.tabPane, display: tab === "snippets" ? "flex" : "none" }}>
            <div style={panelStyles.snippetPage}>
              <div style={panelStyles.snippetPageHeading}>{t("快捷命令")}</div>
              <div style={panelStyles.snippetToolbar}>
                <div style={panelStyles.snippetHint}>{t("点击仅填入终端输入行，按 Enter 后才执行。")}</div>
                <button type="button" onClick={() => setSnippetEditorOpen((open) => !open)} style={panelStyles.snippetAdd}>{snippetEditorOpen ? t("收起") : t("＋ 自定义")}</button>
              </div>
              {snippetEditorOpen && <div style={panelStyles.snippetEditor}>
                <input value={snippetForm.name} onChange={(event) => setSnippetForm({ ...snippetForm, name: event.target.value })} placeholder={t("名称")} style={panelStyles.snippetEditorName} />
                <input value={snippetForm.command} onChange={(event) => setSnippetForm({ ...snippetForm, command: event.target.value })} placeholder={t("命令，例如：systemctl status {{service}}")} style={panelStyles.snippetEditorCommand} />
                <select value={snippetForm.scope} onChange={(event) => setSnippetForm({ ...snippetForm, scope: event.target.value, scopeId: "" })} style={panelStyles.snippetEditorScope}>
                  <option value="global">{t("所有服务器")}</option><option value="group">{t("指定分组")}</option><option value="profile">{t("指定服务器")}</option>
                </select>
                {snippetForm.scope === "group" && <select value={snippetForm.scopeId} onChange={(event) => setSnippetForm({ ...snippetForm, scopeId: event.target.value })} style={panelStyles.snippetEditorScope}><option value="">{t("选择分组")}</option>{groups.map((group) => <option key={group.groupId} value={group.groupId}>{group.name}</option>)}</select>}
                {snippetForm.scope === "profile" && <select value={snippetForm.scopeId} onChange={(event) => setSnippetForm({ ...snippetForm, scopeId: event.target.value })} style={panelStyles.snippetEditorScope}><option value="">{t("选择服务器")}</option>{profiles.map((profile) => <option key={profile.profileId} value={profile.profileId}>{profile.name || profile.host}</option>)}</select>}
                <button type="button" onClick={saveSnippet} style={panelStyles.snippetSave}>{t("保存")}</button>
              </div>}
              <input
                ref={snippetSearchRef}
                value={snippetQuery}
                onChange={(event) => setSnippetQuery(event.target.value)}
                placeholder={t("搜索名称或命令，例如：nginx、日志、docker…")}
                style={panelStyles.snippetSearch}
              />
              {!active && <div style={panelStyles.snippetEmpty}>{t("请先连接服务器；你仍可浏览和搜索内置命令。")}</div>}
              <div style={panelStyles.snippetList}>
                {snippetDraft && <SnippetParameterForm
                  key={snippetDraft.item.id}
                  draft={snippetDraft}
                  onCancel={() => setSnippetDraft(null)}
                  onFill={(command) => fillSnippet(command, snippetDraft.sessionId)}
                />}
                {visibleCommandSnippets.map((item) => (
                  <div key={item.id} style={panelStyles.snippetCard}>
                    <button type="button" onClick={() => chooseSnippet(item)} disabled={!active} style={panelStyles.snippetCardMain}>
                      <strong>{item.name}{!item.builtIn && <small style={panelStyles.snippetCustomBadge}>{t("自定义")}</small>}</strong><code>{item.command}</code>
                    </button>
                    {!item.builtIn && <button type="button" onClick={() => removeSnippet(item)} title={t(`删除 ${item.name}`)} aria-label={t(`删除 ${item.name}`)} style={panelStyles.snippetDelete}>×</button>}
                  </div>
                ))}
                {visibleCommandSnippets.length === 0 && (
                  <div style={panelStyles.snippetEmpty}>{t("没有匹配的快捷命令。点击右上角“＋ 自定义”即可添加。")}</div>
                )}
              </div>
            </div>
          </div>
        </TabErrorBoundary>}
      </div>

      {dialogOpen && <ConnectDialog api={api} credentials={credentials} onConnected={openConnectionInPane} onClose={() => setDialogOpen(false)} />}

      {batchTask && <BatchDialog api={api} task={batchTask} onDone={() => setBatchTask(null)} />}
    </div>
  );
}
