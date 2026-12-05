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
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { OutputHighlightAddon } from "./terminal-display/addon.js";
import { TerminalAppearanceButton } from "./terminal-display/TerminalAppearanceButton.jsx";
import { getDisplaySettings, subscribeDisplaySettings } from "./terminal-display/settings.js";
import { terminalTheme, subscribeHostTheme, getHostTheme } from "./terminal-display/theme.js";
import { isMacPlatform, runFind, searchResultLabel, searchShortcutLabel, searchShortcutMatches } from "./terminal-search.js";
import { XTERM_CSS } from "./xterm-css.js";
import { getSshUiSnapshot, useSshUi, sshUiSetActiveConnection, sshUiSetBusy, sshUiSetConnections, sshUiSetError, sshUiSetFeatures } from "./store.js";
import { IconRobot16 } from "./IconRobot16.jsx";
import { SshFiles } from "./SshFiles.jsx";
import { SshTunnels } from "./SshTunnels.jsx";
import { SshDatabase } from "./SshDatabase.jsx";
import { SshLogs } from "./SshLogs.jsx";
import { privateKeyProblem } from "./pemkey.js";
import { availableCommandSnippets, expandSnippet, loadCommandSnippets, matchingCommandSnippets, saveCommandSnippets, searchCommandSnippets, snippetParameters } from "./command-snippets.js";
import { createTerminalPool } from "./terminal-pool.js";
import { createTerminalThemeWatcher } from "./terminal-theme.js";
import { clampFontSize, createWheelZoom, loadTerminalFontSize, saveTerminalFontSize } from "./terminal-zoom.js";
import { TIER_ORDER, execPolicyLabel, execPolicyLooseningDetail } from "./exec-policy-ui.js";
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

let stylesInjected = false;

/**
 * Workspace button visuals that need real pseudo-classes (hover/active on the
 * add-server button) and therefore cannot live in inline style objects. Kept
 * class-scoped and plugin-prefixed; only colors/borders live here — geometry
 * stays with the inline styles so the two cannot drift.
 */
const PANEL_CSS = `
.dsh-ssh-ops-policy-chip {
  transition: opacity .18s ease, background .18s ease, padding .15s ease;
}
.dsh-ssh-ops-policy-chip:hover,
.dsh-ssh-ops-policy-chip:focus-visible {
  opacity: 1 !important;
}
@media (prefers-reduced-motion: reduce) {
  .dsh-ssh-ops-policy-chip { transition: none; }
}
.dsh-ssh-ops-add-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  border: 1px solid rgba(45, 108, 223, 0.55);
  background: rgba(45, 108, 223, 0.14);
  color: #7fb0f5;
  border-radius: 6px;
  cursor: pointer;
  font-weight: 550;
  line-height: 1;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}
.dsh-ssh-ops-add-btn:hover {
  background: #2d6cdf;
  border-color: #2d6cdf;
  color: #fff;
}
.dsh-ssh-ops-add-btn:active {
  background: #255cba;
  border-color: #255cba;
  color: #fff;
}
.dsh-ssh-ops-pin-hint {
  visibility: hidden;
}
.dsh-ssh-ops-server-tabs:has(.dsh-ssh-ops-pin-button:is(:hover, :focus-visible)) > .dsh-ssh-ops-pin-hint {
  visibility: visible;
}
`;

/**
 * Inject the xterm stylesheet and the workspace button styles once. Neither
 * carries outer-geometry rules: outer geometry (placement, width, split)
 * belongs to the Sidebar host.
 */
function ensureStyles() {
  if (stylesInjected) return;
  stylesInjected = true;
  const style = document.createElement("style");
  style.textContent = XTERM_CSS + PANEL_CSS;
  document.head.appendChild(style);
  ensureTerminalThemeWatcher();
}

/**
 * Keep-alive pool for this workspace's terminals, keyed by host SSH session
 * id. The official Sidebar draws only the ACTIVE tab's body, so switching to
 * the Files tab (or closing the SSH tab, or switching chats) unmounts every
 * XtermView; the pool keeps each xterm instance — and with it the scrollback —
 * alive across those unmounts. Host-side, output written while no view is
 * attached accumulates in the session buffer and is replayed on re-attach.
 */
/**
 * One zoom level for the whole workspace: every pooled terminal shares the
 * font size, loaded once and persisted on change. Mounted views register a
 * refit so the PTY columns/rows follow the new glyph size.
 */
let terminalFontSize = loadTerminalFontSize();
const terminalFontSizeListeners = new Set();

function applyTerminalFontSize(size) {
  const next = clampFontSize(size);
  if (next === terminalFontSize) return;
  terminalFontSize = next;
  saveTerminalFontSize(next);
  terminalPool.forEachTerm((term) => { term.options.fontSize = next; });
  for (const listener of terminalFontSizeListeners) listener();
}

const terminalPool = createTerminalPool({
  create: () => {
    const term = new Terminal({
      cursorBlink: true,
      fontSize: terminalFontSize,
      fontFamily: 'Menlo, Monaco, "Courier New", monospace',
      scrollback: 5000,
      // The search addon's match HIGHLIGHTS are gated behind this flag; the
      // search itself still works, but without it every find throws
      // "proposed API" and the reader sees no matches at all.
      allowProposedApi: true,
      // Some remote commands produce LF-only text. Treat it as a normal
      // terminal newline so rows do not continue at the previous column.
      convertEol: true,
      theme: terminalTheme(getDisplaySettings().theme, getDisplaySettings().backgrounds)
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    // One SearchAddon per terminal: it searches the live scrollback (the
    // session's own history), so a view can be attached and detached freely.
    const search = new SearchAddon();
    term.loadAddon(search);
    term.loadAddon(new OutputHighlightAddon());
    return { term, fit, search };
  },
  max: 8
});

let stopTerminalThemeWatcher = null;

function ensureTerminalThemeWatcher() {
  if (stopTerminalThemeWatcher !== null || typeof document === "undefined") return;
  stopTerminalThemeWatcher = createTerminalThemeWatcher({
    // Host changes only affect the surrounding UI. Each terminal follows
    // the explicit display preference through its addon subscription.
    apply: applyWorkspaceTheme
  });
}

function applyWorkspaceTheme(theme) {
  const light = theme.background === "#f7f8fa";
  const colors = light
    ? { bg: "#f7f8fa", surface: "#ffffff", input: "#ffffff", border: "#d9dee7", text: "#1d2128", muted: "#667085", tab: "#eef1f5" }
    : { bg: "#101418", surface: "#161b21", input: "#101418", border: "#3a414b", text: "#d7dbe2", muted: "#8b93a1", tab: "#1a1f26" };
  for (const [name, value] of Object.entries(colors)) document.documentElement.style.setProperty(`--dsh-ssh-ops-${name}`, value);
}

const MAX_PENDING_TERMINAL_INPUT = 64 * 1024;
const terminalInputQueues = new WeakMap();

/** Input belongs to the host session and must drain even when its view detaches. */
async function writeTerminalInput(api, sessionId, data) {
  let queues = terminalInputQueues.get(api);
  if (queues === undefined) {
    queues = new Map();
    terminalInputQueues.set(api, queues);
  }
  const current = queues.get(sessionId);
  if (current !== undefined) {
    if (current.pending.length + data.length <= MAX_PENDING_TERMINAL_INPUT) current.pending += data;
    return;
  }
  if (!data || data.length > MAX_PENDING_TERMINAL_INPUT) return;
  const queue = { pending: data };
  queues.set(sessionId, queue);
  try {
    while (queues.get(sessionId) === queue && queue.pending) {
      const pending = queue.pending;
      queue.pending = "";
      await api.write(sessionId, pending);
    }
  } catch {
    // A failed write may have delivered only part of the input. Drop the rest.
  } finally {
    if (queues.get(sessionId) === queue) queues.delete(sessionId);
  }
}

/** One xterm view bound to one host session via long-poll reads / stream push. */
function XtermView({ api, sessionId, connectionId }) {
  const containerRef = useRef(null);
  const searchInputRef = useRef(null);
  /** The pooled entry (terminal + addons) this mount attached to. */
  const entryRef = useRef(null);
  const [closed, setClosed] = useState(() => terminalPool.get(sessionId)?.closed ?? false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState(null);
  // True while the viewport sits above the latest output — the only moment a
  // "jump to bottom" affordance is worth showing.
  const [showJump, setShowJump] = useState(false);

  useEffect(() => {
    ensureStyles();
    const container = containerRef.current;
    if (!container) return undefined;
    const owner = { sessionId };
    const entry = terminalPool.acquire(sessionId, owner);
    entryRef.current = entry;
    const term = entry.term;
    const fit = entry.fit;

    // (Re)attach: a pooled terminal keeps its DOM element — move it into this
    // mount's container instead of opening it a second time. xterm's open()
    // early-returns once opened, so the re-parent plus a full refresh is what
    // actually redraws it at the new size.
    if (entry.reused && term.element) {
      if (term.element.parentElement !== container) container.appendChild(term.element);
      try { term.refresh(0, Math.max(0, term.rows - 1)); } catch {}
    } else {
      term.open(container);
    }

    // Scroll watcher for the jump-to-bottom button: visible only while the
    // viewport is scrolled above the latest output (autoscroll on new data
    // and manual scrolling both land here via onScroll / the scroll event).
    const viewport = container.querySelector(".xterm-viewport");
    const updateJump = () => {
      if (!viewport) { setShowJump(false); return; }
      const distFromBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
      setShowJump(distFromBottom > 8);
    };
    viewport?.addEventListener("scroll", updateJump, { passive: true });
    const scrollSubscription = term.onScroll(updateJump);
    updateJump();

    let alive = true;
    const inputSubscription = term.onData((data) => {
      if (alive && !terminalPool.get(sessionId)?.closed) void writeTerminalInput(api, sessionId, data);
    });

    // Search runs over this terminal's live scrollback via the addon; the
    // pane only adds the bar, the count and the keyboard path. Ctrl/Cmd+F is
    // caught before xterm sees it (and before the browser's own find opens).
    const search = entry.search;
    const resultsSubscription = search?.onDidChangeResults?.((value) => {
      if (alive) setSearchResults(value);
    });
    const isMac = isMacPlatform(globalThis.navigator?.platform ?? globalThis.navigator?.userAgent);
    const onKeyDown = (event) => {
      if (!searchShortcutMatches(event, isMac)) return;
      event.preventDefault();
      event.stopPropagation();
      setSearchOpen(true);
      setTimeout(() => searchInputRef.current?.focus(), 0);
    };
    container.addEventListener("keydown", onKeyDown, true);

    // Ctrl+wheel / trackpad pinch zooms the font. Caught on the container in
    // the capture phase so xterm's viewport never scrolls on it, and with
    // preventDefault so the browser's page zoom stays out of it.
    const wheelZoom = createWheelZoom();
    const onWheel = (event) => {
      const step = wheelZoom(event);
      if (step === null) return;
      event.preventDefault();
      event.stopPropagation();
      if (step !== 0) applyTerminalFontSize(terminalFontSize + step);
    };
    container.addEventListener("wheel", onWheel, { capture: true, passive: false });

    // Copy-on-select, terminal-emulator style. Selection changes fire
    // continuously during a drag, so settle briefly before copying; a cleared
    // selection never copies, so unrelated clicks cannot overwrite the
    // clipboard. Silent when the clipboard is unavailable — the selection is
    // still on screen to copy by hand.
    let copyTimer = null;
    const selectionSubscription = term.onSelectionChange(() => {
      if (copyTimer !== null) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copyTimer = null;
        if (!alive || !term.hasSelection()) return;
        const text = term.getSelection();
        if (text) { try { globalThis.navigator?.clipboard?.writeText?.(text)?.catch?.(() => {}); } catch {} }
      }, 180);
    });

    const controller = new AbortController();
    const NO_SESSION_NOTICE = t(`\r\n\x1b[31m[终端会话已失效：DSH 服务已重启或该连接已关闭。请到 设置 → SSH 资源 重新连接]\x1b[0m\r\n`);
    const exitNotice = (exit) => {
      const message = exit.reason === "transport-lost" ? t("SSH 连接中断，原终端已结束。请打开新终端。")
        : exit.reason === "channel-closed" || exit.reason === "channel-error" ? t("终端通道关闭，远端未返回退出状态。")
        : exit.reason === "operator-close" ? t("终端已关闭。")
        : exit.reason === "remote-signal" ? t("远端终端被信号终止。")
        : t(`远端终端已退出（退出码 ${exit.code}）。`);
      return `\r\n\x1b[90m[${message}]\x1b[0m\r\n`;
    };
    const markClosed = () => {
      // The closed flag belongs to the session, not this mount: a remount
      // (tab switch back, sidebar reopen) must not reset it.
      terminalPool.setClosed(sessionId, true);
      terminalInputQueues.get(api)?.delete(sessionId);
      setClosed(true);
    };
    const showItem = ({ data, exit, startOffset, offset }) => {
      const fresh = entry.consume(data ?? "", startOffset, offset);
      if (fresh) term.write(fresh);
      if (exit !== null) {
        markClosed();
        term.write(exitNotice(exit));
        return true;
      }
      return false;
    };

    const backoff = async (steps) => {
      await new Promise((resolve) => setTimeout(resolve, Math.min(4000, 500 * 2 ** steps)));
    };

    // Preferred path: host push over the Gateway WebSocket mux (typert
    // mode:'stream'). The keepalive heartbeat resets the error backoff, so a
    // quiet-but-alive terminal never degrades into retries.
    const streamLoop = async () => {
      let errorBackoff = 0;
      while (alive) {
        const stream = await api.streamTerminal(sessionId, controller.signal, entry.offset);
        if (!stream) return false;
        try {
          for await (const item of stream) {
            if (!alive) return true;
            errorBackoff = 0;
            if (showItem(item)) return true;
          }
          // Generator ended without an exit item: the mux dropped the stream
          // (host reload, network blip). Back off, then resubscribe — output
          // written meanwhile is buffered host-side and delivered on attach.
        } catch (error) {
          if (!alive) return true;
          if (error?.code === "no-session") {
            // The host restarted or the connection was closed server-side.
            // Without this notice the pane freezes on stale output and it
            // looks like agent commands stopped being echoed.
            markClosed();
            term.write(NO_SESSION_NOTICE);
            return true;
          }
        }
        if (!alive) return true;
        await backoff(errorBackoff++);
      }
      return true;
    };

    // Fallback path: the original 300ms long-poll, kept for hosts/carriers
    // without the stream mux.
    const pollLoop = async () => {
      let errorBackoff = 0;
      while (alive) {
        try {
          const { data, exit, startOffset, offset } = await api.read(sessionId, 300, entry.offset);
          if (!alive) return;
          errorBackoff = 0;
          if (showItem({ data, exit, startOffset, offset })) return;
        } catch (error) {
          if (!alive) return;
          if (error?.code === "no-session") {
            markClosed();
            term.write(NO_SESSION_NOTICE);
            return;
          }
          // Back off so a dead transport cannot become a tight retry loop.
          await backoff(errorBackoff++);
        }
      }
    };

    const loop = async () => {
      const handled = await streamLoop();
      if (handled || !alive) return;
      await pollLoop();
    };
    loop();

    // Refit whenever the container gets a new box: sidebar drag-resize,
    // fullscreen switch, tab re-activation, server-tab switch — and the first
    // observe after a remount, which is what restores correct dimensions when
    // the terminal returns while the sidebar changed size while hidden.
    let lastCols = 0;
    let lastRows = 0;
    const fitNow = () => {
      if (!alive) return;
      try {
        fit.fit();
        if (term.cols > 0 && term.rows > 0 && (term.cols !== lastCols || term.rows !== lastRows)) {
          lastCols = term.cols;
          lastRows = term.rows;
          api.resize(sessionId, term.cols, term.rows).catch(() => {});
        }
      } catch {}
    };
    const raf = requestAnimationFrame(fitNow);
    const resizeObserver = new ResizeObserver(fitNow);
    resizeObserver.observe(container);
    // A font-size change leaves the container box as it was, so the
    // ResizeObserver stays silent — refit explicitly to resync the PTY grid.
    terminalFontSizeListeners.add(fitNow);

    return () => {
      alive = false;
      controller.abort();
      cancelAnimationFrame(raf);
      container.removeEventListener("keydown", onKeyDown, true);
      container.removeEventListener("wheel", onWheel, true);
      terminalFontSizeListeners.delete(fitNow);
      if (copyTimer !== null) clearTimeout(copyTimer);
      selectionSubscription.dispose();
      resultsSubscription?.dispose?.();
      search?.clearDecorations?.();
      entryRef.current = null;
      setSearchOpen(false);
      resizeObserver.disconnect();
      viewport?.removeEventListener("scroll", updateJump);
      scrollSubscription?.dispose?.();
      inputSubscription.dispose();
      // Detach only — the pooled terminal (and its scrollback) survives this
      // unmount. Connections are host-side and are not touched here either.
      terminalPool.release(sessionId, owner);
    };
  }, [sessionId, connectionId, api]);

  const runSearch = (backwards) => {
    const search = entryRef.current?.search;
    if (search === undefined || query.trim() === "") return;
    runFind(search, query, { backwards, warn: console.warn });
  };
  const closeSearch = () => {
    setSearchOpen(false);
    setSearchResults(null);
    entryRef.current?.search?.clearDecorations?.();
    containerRef.current?.parentElement?.querySelector("textarea")?.focus?.();
  };

  return (
    <div style={panelStyles.xtermHost}>
      <div style={panelStyles.xtermWrap} ref={containerRef} data-closed={closed || undefined} />
      {/* The shortcut alone is not discoverable: this button is the visible
          entry point, and its tooltip teaches the keyboard path. */}
      {/* Jump-to-bottom, DSH-session-style floating chevron: only appears
          while the view is scrolled above the latest output. */}
      {showJump && (
        <button
          type="button"
          onClick={() => {
            entryRef.current?.term?.scrollToBottom();
            setShowJump(false);
          }}
          style={panelStyles.jumpFab}
          title={t("滚动到底部（最新输出）")}
          aria-label={t("滚动到底部（最新输出）")}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M4 6l4 4 4-4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      )}
      {!searchOpen && (
        <button
          type="button"
          onClick={() => {
            setSearchOpen(true);
            setTimeout(() => searchInputRef.current?.focus(), 0);
          }}
          style={panelStyles.searchOpenBtn}
          title={t(`在终端里查找（${searchShortcutLabel(isMacPlatform(globalThis.navigator?.platform ?? globalThis.navigator?.userAgent))}）`)}
          aria-label={t("在终端里查找")}
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="6.5" cy="6.5" r="4.5" stroke="currentColor" strokeWidth="1.5" />
            <path d="M10 10L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </button>
      )}
      {searchOpen && (
        <div style={panelStyles.searchBar}>
          <input
            ref={searchInputRef}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              const text = event.target.value.trim();
              const search = entryRef.current?.search;
              if (text !== "" && search !== undefined) runFind(search, text, { warn: console.warn });
              else {
                setSearchResults(null);
                entryRef.current?.search?.clearDecorations?.();
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") { event.preventDefault(); runSearch(event.shiftKey); }
              else if (event.key === "Escape") { event.preventDefault(); closeSearch(); }
            }}
            placeholder={t("在终端里查找…")}
            aria-label={t("在终端里查找")}
            style={panelStyles.searchInput}
          />
          <span style={panelStyles.searchCount} aria-live="polite">{searchResultLabel(searchResults, query)}</span>
          <button type="button" onClick={() => runSearch(true)} style={panelStyles.searchBtn} title={t("上一个匹配 (Shift+Enter)")}>↑</button>
          <button type="button" onClick={() => runSearch(false)} style={panelStyles.searchBtn} title={t("下一个匹配 (Enter)")}>↓</button>
          <button type="button" onClick={closeSearch} style={panelStyles.searchBtn} title={t("关闭 (Esc)")}>×</button>
        </div>
      )}
    </div>
  );
}

function ConnectDialog({ api, credentials, onClose, onConnected }) {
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

/**
 * Mirror the host's connection list and its current binding. The active
 * connection is host state, not a client guess: it is what the agent's
 * connection-less tool calls target, and a page reload must not invent a value
 * for it. The badge reads this field, so it always reports the host's truth.
 */
async function refreshConnections(api) {
  try {
    const { connections, activeConnectionId } = await api.list();
    sshUiSetConnections(connections);
    sshUiSetActiveConnection(activeConnectionId ?? null);
  } catch (error) {
    sshUiSetError(t(`无法刷新 SSH 连接列表：${error?.message ?? String(error)}`));
  }
}

function BatchDialog({ api, task, onDone }) {
  const [profiles, setProfiles] = useState([]);
  const [selected, setSelected] = useState({});
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    api.profileList().then((v) => setProfiles(v.profiles || [])).catch(() => {});
  }, [api]);

  const run = async () => {
    const ids = Object.keys(selected).filter((id) => selected[id]);
    if (ids.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.batchRun(task.batchId, ids);
      setResults(r.results);
    } catch (err) {
      setError(err?.message ?? String(err));
    } finally {
      setBusy(false);
    }
  };

  // Escape defers the dialog like the policy confirmation dialog does — but
  // never while a run is in flight, which would drop the results.
  useEffect(() => {
    if (busy) return;
    const onKey = (event) => {
      if (event.key === "Escape") onDone();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onDone]);

  return (
    <div style={panelStyles.dialogBackdrop} onClick={busy ? undefined : onDone}>
      <div style={{ ...panelStyles.dialog, width: 480 }} onClick={(e) => e.stopPropagation()}>
        <div style={panelStyles.dialogTitle}>{t("批量执行")}</div>
        {task.dangerous && (
          <div style={{ fontSize: 12, color: "#ffb86b", background: "rgba(255,184,107,.12)", border: "1px solid #4a3520", borderRadius: 6, padding: "7px 8px" }}>{t(`⚠️ 危险命令：${task.reason}。确认将对勾选的全部服务器执行。`)}</div>
        )}
        <pre style={panelStyles.pendingCommand}>{task.command}</pre>
        <div style={panelStyles.batchTitle}>{t("目标服务器（每次手动勾选）")}</div>
        <div style={panelStyles.batchList}>
          {profiles.map((p) => (
            <label key={p.profileId} style={panelStyles.batchItem}>
              <input type="checkbox" checked={!!selected[p.profileId]}
                onChange={() => setSelected((s) => ({ ...s, [p.profileId]: !s[p.profileId] }))} />
              <span>{p.name || p.host} — {p.username}@{p.host}:{p.port}</span>
            </label>
          ))}
        </div>
        {error && <div style={panelStyles.dialogError}>{error}</div>}
        {results && (
          <div style={{ maxHeight: 300, overflowY: "auto", display: "flex", flexDirection: "column", gap: 6 }}>
            {results.map((r, i) => (
              <div key={i} style={{ padding: "6px 8px", background: "#101418", borderRadius: 6, border: `1px solid ${r.ok ? "#3fb950" : "#f85149"}` }}>
                <div style={{ fontSize: 12, fontWeight: 600, color: r.ok ? "#3fb950" : "#f85149" }}>{r.name || r.host}</div>
                <pre style={{ fontSize: 11, color: "#d7dbe2", margin: "4px 0 0", whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{r.error || r.stdout || t("(无输出)")}</pre>
              </div>
            ))}
          </div>
        )}
        <div style={panelStyles.dialogActions}>
          <button type="button" style={panelStyles.btnSecondary} disabled={busy} onClick={() => { api.batchCancel(task.batchId).catch(() => {}); onDone(); }}>{t("取消")}</button>
          <button
            type="button"
            style={panelStyles.btnPrimary}
            // The task is consumed by the first run; results === null guards
            // against a second click that could only ever error out.
            disabled={busy || results !== null || !Object.values(selected).some(Boolean)}
            onClick={run}
          >
            {busy ? t("执行中…") : t(`执行（${Object.values(selected).filter(Boolean).length} 台）`)}
          </button>
        </div>
      </div>
    </div>
  );
}

export function SshPanel({ api, credentials, viewId = DEFAULT_VIEW_ID, viewSignal, conversationId }) {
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
            <SshDatabase api={api} />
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

function SnippetParameterForm({ draft, onCancel, onFill }) {
  const [values, setValues] = useState({});
  const [busy, setBusy] = useState(false);
  const preview = expandSnippet(draft.item.command, values);
  const complete = draft.parameters.every((name) => Object.hasOwn(values, name) && values[name].trim());
  const submit = async (event) => {
    event.preventDefault();
    if (preview === null || busy) return;
    setBusy(true);
    try { await onFill(preview); } finally { setBusy(false); }
  };
  return <form onSubmit={submit} style={panelStyles.snippetParameters} onKeyDown={(event) => {
    if (event.key === "Escape") { event.stopPropagation(); onCancel(); }
  }}>
    <strong>{draft.item.name}</strong>
    {draft.parameters.map((name, index) => <label key={name} style={panelStyles.field}>
      <span>{name}</span>
      <input value={Object.hasOwn(values, name) ? values[name] : ""} onChange={(event) => setValues({ ...values, [name]: event.target.value })} style={panelStyles.input} autoFocus={index === 0} required />
    </label>)}
    {preview === null && complete && <span role="alert">{t("参数占位符必须放在引号外，命令和参数不能包含控制字符。")}</span>}
    {preview !== null && <label style={panelStyles.field}>
      <span>{t("命令预览")}</span>
      <output style={{ ...panelStyles.input, fontFamily: "monospace", overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>{preview}</output>
    </label>}
    <div style={{ display: "flex", gap: 6 }}>
      <button type="submit" disabled={preview === null || busy} style={panelStyles.snippetSave}>{t("填入终端")}</button>
      <button type="button" onClick={onCancel} style={panelStyles.snippetAdd}>{t("取消")}</button>
    </div>
  </form>;
}

/**
 * Execution-policy pill (operator-only): shows the tier in force for the
 * active connection and switches it for this session. Loosening asks for a
 * confirmation; tightening is instant. The switch lives in memory on the
 * connection record and never persists — a reconnect falls back to the
 * resource/global policy, so a forgotten session release cannot outlive its
 * terminal.
 */
function ExecPolicyPill({ api, connectionId }) {
  const [info, setInfo] = useState(null);
  const [open, setOpen] = useState(false);
  const [confirmTier, setConfirmTier] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setInfo(null);
    let alive = true;
    api.execPolicyGet(connectionId).then((value) => { if (alive) setInfo(value); }).catch(() => {});
    return () => { alive = false; };
  }, [api, connectionId]);

  const applyTier = async (tier) => {
    setBusy(true);
    try {
      const value = await api.execPolicySet(connectionId, tier);
      setInfo(value);
    } catch (error) {
      sshUiSetError(t(`无法切换执行策略：${error?.message ?? String(error)}`));
    } finally {
      setBusy(false);
    }
  };

  const choose = (tier) => {
    setOpen(false);
    if (!info || busy || tier === info.effective) return;
    // Loosening is the direction that can destroy data: confirm it. Tightening
    // (or the same tier) applies at once.
    if (TIER_ORDER[tier] > TIER_ORDER[info.effective]) setConfirmTier(tier);
    else applyTier(tier);
  };

  const menuRef = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const onDoc = (event) => {
      if (menuRef.current && !menuRef.current.contains(event.target)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  const tier = info?.effective ?? "standard";
  const sessionScoped = info?.source === "session";
  const [hover, setHover] = useState(false);
  const expanded = hover || open;
  // Collapsed corner chip: by default ONLY a tier-colored dot hugging the
  // bottom-left edge — a translucent 15px circle that practically never covers
  // terminal output. Hovering (or an open menu) expands it to the full tier
  // name and restores opacity; moving away collapses it again. allowAll stays
  // a red dot even collapsed, so a released gate never fully disappears.

  return (
    <div
      ref={menuRef}
      style={{ position: "absolute", left: 14, bottom: 14, zIndex: 6 }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <button
        type="button"
        onClick={() => setOpen((was) => !was)}
        title={t("AI 命令执行策略（仅操作者可切换，本次会话内生效）")}
        className="dsh-ssh-ops-policy-chip"
        style={{
          ...panelStyles.policyChip,
          ...(expanded ? panelStyles.policyChipExpanded : {}),
          ...(tier === "custom" ? panelStyles.policyChipCustom : {}),
          ...(tier === "allowAll" ? panelStyles.policyChipAllowAll : {})
        }}
      >
        <span style={{ ...panelStyles.policyDot, ...(tier === "custom" ? panelStyles.policyDotCustom : {}), ...(tier === "allowAll" ? panelStyles.policyDotAllowAll : {}) }} aria-hidden="true" />
        {expanded && (
          <span>{execPolicyLabel(tier)}{sessionScoped ? t("（会话）") : ""}</span>
        )}
      </button>
      {open && (
        <div style={panelStyles.policyMenu} role="menu">
          {["standard", "custom", "allowAll"].map((candidate) => (
            <button
              key={candidate}
              type="button"
              role="menuitem"
              disabled={busy}
              onClick={() => choose(candidate)}
              style={{ ...panelStyles.policyMenuItem, ...(candidate === tier ? panelStyles.policyMenuItemActive : {}) }}
            >
              <div style={{ ...panelStyles.policyMenuItemTitle, ...(candidate === "allowAll" ? panelStyles.policyMenuItemAllowAll : {}) }}>{execPolicyLabel(candidate)}{candidate === tier ? t("（当前）") : ""}</div>
              <div style={panelStyles.policyMenuItemDesc}>
                {candidate === "standard" && t("破坏性命令一律拦截，由操作者在会话内审批后才执行")}
                {candidate === "custom" && t("放行勾选的类别及精确匹配的命令")}
                {candidate === "allowAll" && t("AI 可直接执行任何命令，含不可逆删除（不进回收站）")}
              </div>
            </button>
          ))}
          <div style={panelStyles.policyMenuHint}>{t("切换仅对本次会话生效；断开或重连后恢复资源/全局设置。")}</div>
        </div>
      )}
      {confirmTier !== null && (
        <div
          style={panelStyles.pendingModalBackdrop}
          role="dialog"
          aria-modal="true"
          aria-label={t("放宽执行策略")}
          onClick={() => setConfirmTier(null)}
        >
          <div style={panelStyles.policyModal} onClick={(e) => e.stopPropagation()}>
            <div style={panelStyles.policyModalTitle}>{t(`确认放宽为「${execPolicyLabel(confirmTier)}」？`)}</div>
            {confirmTier !== null && (
              <div style={panelStyles.policyModalHint}>
                {execPolicyLooseningDetail(confirmTier, info?.allow?.length ?? 0)}
              </div>
            )}
            <div style={panelStyles.dialogActions}>
              <button type="button" style={panelStyles.btnSecondary} onClick={() => setConfirmTier(null)}>{t("取消")}</button>
              <button type="button" style={panelStyles.btnPrimary} disabled={busy} onClick={() => { const tier2 = confirmTier; setConfirmTier(null); applyTier(tier2); }}>{busy ? t("忙…") : t("确认放宽")}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

const panelStyles = {
  /** The workspace fill: fits the official Sidebar's tab body (block parent
   * with a definite height). */
  workspace: {
    boxSizing: "border-box",
    flex: "1 1 auto",
    height: "100%",
    minHeight: 0,
    display: "flex",
    flexDirection: "column",
    overflow: "hidden",
    background: "var(--dsh-ssh-ops-bg, #101418)",
    fontFamily: "var(--dsw-font-family, system-ui, sans-serif)",
    color: "var(--dsh-ssh-ops-text, #d7dbe2)"
  },
  btnSmall: {
    background: "transparent",
    border: "1px solid var(--dsh-ssh-ops-border, #3a414b)",
    color: "var(--dsh-ssh-ops-text, #d7dbe2)",
    borderRadius: 6,
    width: 26,
    height: 26,
    cursor: "pointer",
    fontSize: 14,
    lineHeight: 1
  },
  btnTiny: {
    background: "transparent",
    border: "1px solid #3a414b",
    color: "#d7dbe2",
    borderRadius: 6,
    padding: "2px 8px",
    fontSize: 12,
    cursor: "pointer"
  },
  serverTabsWrap: { position: "relative", flex: "none" },
  pinHint: {
    position: "absolute", right: 8, top: "calc(100% + 4px)", zIndex: 4, pointerEvents: "none",
    maxWidth: "min(240px, calc(100% - 16px))", boxSizing: "border-box",
    padding: "6px 8px", fontSize: 12, lineHeight: 1.4, overflowWrap: "anywhere",
    border: "1px solid var(--dsh-ssh-ops-border, #3a414b)", borderRadius: 6,
    color: "var(--dsh-ssh-ops-text, #d7dbe2)", background: "var(--dsh-ssh-ops-surface, #161b21)",
    boxShadow: "0 6px 16px rgba(0,0,0,.18)"
  },
  pinHintDetail: { marginTop: 2 },
  pinMenu: {
    position: "absolute", right: 38, top: "100%", zIndex: 4, display: "grid", padding: 4,
    border: "1px solid var(--dsh-ssh-ops-border, #3a414b)", borderRadius: 6,
    background: "var(--dsh-ssh-ops-surface, #161b21)", boxShadow: "0 6px 16px rgba(0,0,0,.18)"
  },
  pinMenuItem: {
    border: "none", borderRadius: 4, background: "transparent", cursor: "pointer",
    padding: "6px 8px", fontSize: 12, textAlign: "left", color: "var(--dsh-ssh-ops-text, #d7dbe2)"
  },
  serverTabs: {
    display: "flex",
    gap: 2,
    padding: "6px 8px 0",
    borderBottom: "1px solid var(--dsh-ssh-ops-border, #1f242c)",
    flex: "none",
    alignItems: "center",
    flexWrap: "wrap",
    maxHeight: 120,
    overflowY: "auto"
  },
  serverTabActions: {
    display: "flex", alignItems: "center", gap: 4, marginLeft: "auto", marginBottom: 4, flex: "none"
  },
  serverTabIcon: {
    display: "inline-flex", alignItems: "center", justifyContent: "center",
    padding: 0, width: 26, height: 26, flex: "none", borderRadius: 6, cursor: "pointer",
    border: "1px solid var(--dsh-ssh-ops-border, #3a414b)", background: "transparent",
    color: "var(--dsh-ssh-ops-muted, #8b93a1)"
  },
  visuallyHidden: { position: "absolute", width: 1, height: 1, padding: 0, overflow: "hidden", clipPath: "inset(50%)", whiteSpace: "nowrap" },
  serverTab: {
    display: "flex",
    alignItems: "center",
    gap: 2,
    borderStyle: "solid",
    borderWidth: "1px 1px 0",
    borderColor: "var(--dsh-ssh-ops-border, #3a414b)",
    borderRadius: "6px 6px 0 0",
    background: "var(--dsh-ssh-ops-tab, #1a1f26)",
    color: "var(--dsh-ssh-ops-muted, #8b93a1)",
    overflow: "hidden",
    flex: "none",
    maxWidth: 190
  },
  serverTabActive: {
    background: "var(--dsh-ssh-ops-bg, #101418)",
    color: "var(--dsh-ssh-ops-text, #d7dbe2)",
    borderWidth: "1px 1px 2px",
    borderColor: "var(--dsh-ssh-ops-border, #3a414b) var(--dsh-ssh-ops-border, #3a414b) #2d6cdf"
  },
  /**
   * The connection the agent's connection-less tool calls resolve to.
   *
   * RoyalBlue3, picked by the operator. It sits close to the active-tab
   * underline (#2d6cdf), so the tab outline is only half the signal — the solid
   * chip with the robot glyph is what actually separates "the agent is here"
   * from "this tab is selected".
   *
   * Solid fill with white ink: royal blue is dark enough for a white glyph
   * (~5.8:1), and a chip that carries its own fill reads the same on both
   * Sidebar themes.
   */
  serverTabAgent: {
    borderColor: "#3a5fcd",
    boxShadow: "inset 0 0 0 1px rgba(58, 95, 205, .9)"
  },
  agentBadge: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flex: "none",
    marginRight: 2,
    padding: "2px 4px",
    borderRadius: 999,
    background: "#3a5fcd",
    border: "1px solid #3a5fcd",
    color: "#ffffff",
    cursor: "default"
  },
  serverTabLabel: {
    background: "transparent",
    border: "none",
    color: "inherit",
    fontSize: 12,
    padding: "6px 8px",
    cursor: "pointer",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    flex: 1,
    minWidth: 0,
    textAlign: "left"
  },
  serverTabClose: {
    background: "transparent",
    border: "none",
    color: "inherit",
    fontSize: 14,
    lineHeight: 1,
    padding: "0 7px 0 2px",
    cursor: "pointer",
    opacity: 0.8
  },
  // Add-server button. Colors/border/hover live in the injected
  // .dsh-ssh-ops-add-btn class; these inline styles carry only geometry.
  serverTabAdd: {
    width: 24,
    height: 24,
    fontSize: 14,
    flex: "none"
  },
  serverTabAddLabeled: {
    height: 24,
    padding: "0 10px",
    fontSize: 12,
    flex: "none"
  },
  snippetPage: { display: "flex", flex: 1, minHeight: 0, flexDirection: "column", gap: 10, padding: 8, overflow: "hidden" },
  snippetPageHeading: { fontSize: 14, fontWeight: 650 },
  snippetToolbar: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 },
  snippetHint: { fontSize: 12, color: "#8b93a1" },
  snippetAdd: { padding: "4px 7px", background: "transparent", color: "#b9c7e8", border: "1px solid #3a414b", borderRadius: 5, fontSize: 12, cursor: "pointer", flex: "none" },
  snippetEditor: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, padding: 7, background: "#161b21", border: "1px solid #2d3540", borderRadius: 7 },
  snippetEditorName: { width: 100, minWidth: 0, padding: "6px 7px", background: "#101418", color: "#d7dbe2", border: "1px solid #3a414b", borderRadius: 5, fontSize: 12 },
  snippetEditorCommand: { flex: "1 1 180px", minWidth: 0, padding: "6px 7px", background: "#101418", color: "#d7dbe2", border: "1px solid #3a414b", borderRadius: 5, fontSize: 12 },
  snippetEditorScope: { maxWidth: 130, minWidth: 0, padding: "6px", background: "#101418", color: "#d7dbe2", border: "1px solid #3a414b", borderRadius: 5, fontSize: 12 },
  snippetSave: { padding: "6px 8px", background: "#2d6cdf", color: "#fff", border: 0, borderRadius: 5, fontSize: 12, cursor: "pointer" },
  snippetSearch: { width: "100%", boxSizing: "border-box", padding: "8px 9px", background: "#101418", color: "#d7dbe2", border: "1px solid #3a414b", borderRadius: 6, fontSize: 13 },
  snippetList: { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))", gap: 8, overflowY: "auto", paddingRight: 2 },
  snippetParameters: { display: "grid", gridColumn: "1 / -1", gap: 8, padding: 10, border: "1px solid var(--dsh-ssh-ops-border, #2d3540)", borderRadius: 7, minWidth: 0 },
  snippetCard: { display: "flex", minWidth: 0, background: "#161b21", color: "#d7dbe2", border: "1px solid #2d3540", borderRadius: 7, fontSize: 12 },
  snippetCardMain: { display: "flex", flex: 1, minWidth: 0, flexDirection: "column", gap: 5, padding: "9px 10px", background: "transparent", color: "#d7dbe2", border: 0, textAlign: "left", cursor: "pointer", fontSize: 12 },
  snippetCustomBadge: { marginLeft: 6, color: "#8b93a1", fontWeight: 400 },
  snippetDelete: { alignSelf: "flex-start", padding: "6px 8px", background: "transparent", color: "#8b93a1", border: 0, fontSize: 16, cursor: "pointer" },
  snippetEmpty: { padding: 12, color: "#8b93a1", fontSize: 12, textAlign: "center" },
  connEmpty: { fontSize: 12, color: "#8b93a1", flex: "none", alignSelf: "center" },
  error: {
    padding: "6px 12px",
    fontSize: 12,
    color: "#f85149",
    background: "rgba(248,81,73,.1)",
    borderBottom: "1px solid rgba(248,81,73,.3)",
    flex: "none"
  },
  body: { flex: 1, minHeight: 0, padding: 8, display: "flex", flexDirection: "column" },
  tabPane: { flex: 1, minHeight: 0, display: "flex", flexDirection: "column" },
  terminalPaneWrap: { flex: 1, minHeight: 0, display: "flex", flexDirection: "column" },
  tabs: {
    display: "flex", gap: 4, padding: "0 8px", borderBottom: "1px solid var(--dsh-ssh-ops-border, #1f242c)",
    flex: "none", alignItems: "center"
  },
  tab: {
    background: "transparent", border: "none", color: "var(--dsh-ssh-ops-muted, #8b93a1)",
    padding: "6px 12px", fontSize: 12, cursor: "pointer",
    borderBottomWidth: 2, borderBottomStyle: "solid", borderBottomColor: "transparent"
  },
  tabActive: { color: "var(--dsh-ssh-ops-text, #d7dbe2)", borderBottomColor: "#2d6cdf" },
  emptyState: { margin: "auto", fontSize: 12, color: "var(--dsh-ssh-ops-muted, #8b93a1)", textAlign: "center" },
  xtermWrap: { flex: 1, minWidth: 0, overflow: "hidden" },
  xtermHost: { position: "relative", display: "flex", flex: 1, minWidth: 0, minHeight: 0 },
  searchOpenBtn: {
    position: "absolute", top: 6, right: 10, zIndex: 5, display: "inline-flex", alignItems: "center", justifyContent: "center",
    width: 22, height: 22, padding: 0, borderRadius: 4, cursor: "pointer",
    background: "var(--dsh-ssh-ops-surface, #161b21)", border: "1px solid var(--dsh-ssh-ops-border, #3a414b)",
    color: "var(--dsh-ssh-ops-muted, #8b93a1)"
  },
  jumpFab: {
    position: "absolute", bottom: 14, right: 14, zIndex: 5, display: "inline-flex", alignItems: "center", justifyContent: "center",
    width: 34, height: 34, padding: 0, borderRadius: "50%", cursor: "pointer",
    background: "var(--dsh-ssh-ops-surface, #2f353d)", border: "1px solid var(--dsh-ssh-ops-border, #3a414b)",
    color: "var(--dsh-ssh-ops-text, #d7dbe2)", boxShadow: "0 2px 8px rgba(0,0,0,.35)"
  },
  searchBar: {
    position: "absolute", top: 6, right: 10, zIndex: 5, display: "flex", alignItems: "center", gap: 4,
    padding: "3px 6px", borderRadius: 6,
    background: "var(--dsh-ssh-ops-surface, #161b21)", border: "1px solid var(--dsh-ssh-ops-border, #3a414b)"
  },
  searchInput: {
    width: 150, background: "var(--dsh-ssh-ops-input, #101418)", border: "1px solid var(--dsh-ssh-ops-border, #3a414b)",
    borderRadius: 4, color: "var(--dsh-ssh-ops-text, #d7dbe2)", padding: "2px 6px", fontSize: 12, outline: "none"
  },
  searchCount: { fontSize: 11, color: "var(--dsh-ssh-ops-muted, #8b93a1)", minWidth: 34, textAlign: "center" },
  searchBtn: {
    background: "transparent", border: "none", color: "var(--dsh-ssh-ops-muted, #8b93a1)",
    cursor: "pointer", fontSize: 13, padding: "0 3px", lineHeight: 1.2
  },
  dialogBackdrop: {
    position: "fixed",
    inset: 0,
    background: "rgba(0,0,0,.5)",
    zIndex: 1000,
    display: "flex",
    alignItems: "center",
    justifyContent: "center"
  },
  dialog: {
    width: 360,
    maxWidth: "90vw",
    background: "var(--dsh-ssh-ops-surface, #181c22)",
    border: "1px solid var(--dsh-ssh-ops-border, #2a303a)",
    borderRadius: 12,
    padding: 16,
    display: "flex",
    flexDirection: "column",
    gap: 10,
    boxShadow: "0 12px 40px rgba(0,0,0,.5)"
  },
  dialogTitle: { fontSize: 14, fontWeight: 600, marginBottom: 2 },
  temporaryTitle: { fontSize: 12, color: "var(--dsh-ssh-ops-muted, #9aa3af)", marginTop: 2 },
  field: { display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: "var(--dsh-ssh-ops-muted, #9aa3af)", minWidth: 0 },
  formRow: { display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 8 },
  savedProfileRow: { display: "flex", alignItems: "flex-end", flexWrap: "wrap", gap: 8 },
  profilePickerWrap: { position: "relative" },
  profilePickerTrigger: { padding: "8px 10px", background: "var(--dsh-ssh-ops-input, #101418)", border: "1px solid var(--dsh-ssh-ops-border, #3a4352)", borderRadius: 6, cursor: "pointer", overflowWrap: "anywhere" },
  profilePicker: { position: "absolute", zIndex: 2, top: "calc(100% + 4px)", left: 0, right: 0, maxHeight: "min(300px, 45vh)", overflowY: "auto", background: "var(--dsh-ssh-ops-surface, #181c22)", border: "1px solid var(--dsh-ssh-ops-border, #3a4352)", borderRadius: 6, boxShadow: "0 8px 24px rgba(0,0,0,.4)" },
  profileGroup: { cursor: "pointer", padding: "7px 10px", fontWeight: 600 },
  profileChoice: { display: "block", width: "100%", padding: "7px 10px", border: 0, background: "transparent", color: "inherit", textAlign: "left", cursor: "pointer", overflowWrap: "anywhere" },
  reuseToggle: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    paddingBottom: 7,
    fontSize: 12,
    color: "var(--dsh-ssh-ops-muted, #9aa3af)",
    cursor: "pointer",
    whiteSpace: "nowrap"
  },
  input: {
    background: "var(--dsh-ssh-ops-input, #101418)",
    border: "1px solid var(--dsh-ssh-ops-border, #2a303a)",
    borderRadius: 6,
    color: "var(--dsh-ssh-ops-text, #d7dbe2)",
    padding: "6px 8px",
    fontSize: 13,
    outline: "none"
  },
  dialogError: { fontSize: 12, color: "#f85149" },
  dialogStatus: {
    fontSize: 12,
    color: "#9cc8ff",
    background: "rgba(45,108,223,.12)",
    border: "1px solid rgba(45,108,223,.3)",
    borderRadius: 6,
    padding: "7px 8px"
  },
  keyImportRow: { display: "flex", alignItems: "center", gap: 8, minWidth: 0 },
  proxyJumpSection: { display: "flex", flexDirection: "column", gap: 6 },
  proxyJumpToggle: { background: "transparent", border: "none", color: "var(--dsh-ssh-ops-muted, #9aa3af)", fontSize: 12, cursor: "pointer", textAlign: "left", padding: 0 },
  proxyJumpList: { display: "flex", flexDirection: "column", gap: 4, padding: "6px 0" },
  proxyJumpRow: { display: "flex", gap: 4 },
  batchSection: { display: "flex", flexDirection: "column", gap: 6, padding: "8px 0", borderTop: "1px solid #262b33" },
  batchTitle: { fontSize: 12, color: "#9aa3af" },
  batchNotice: { padding: "6px 10px", fontSize: 12, color: "#ffb86b", background: "rgba(255,184,107,.1)", borderBottom: "1px solid #3a3420", cursor: "pointer", userSelect: "none" },
  batchList: { display: "flex", flexDirection: "column", gap: 4, maxHeight: 120, overflowY: "auto" },
  batchItem: { display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "#d7dbe2", cursor: "pointer" },
  pendingModalBackdrop: {
    position: "fixed",
    inset: 0,
    background: "rgba(0,0,0,.6)",
    zIndex: 1100,
    display: "flex",
    alignItems: "center",
    justifyContent: "center"
  },
  pendingCommand: { margin: 0, padding: 8, borderRadius: 6, background: "#101418", color: "#f4f6f8", border: "1px solid #262b33", fontSize: 12, whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontFamily: 'Menlo, Monaco, "Courier New", monospace' },
  // Execution-policy chip: by default a translucent tier dot hugging the
  // bottom-left edge (practically zero occlusion of terminal output); hover or
  // an open menu expands it to the tier name. Colors ride the host's dsw
  // tokens so the chip and its menu stay readable on both Sidebar themes —
  // the earlier hardcoded near-black fill was illegible on the light theme.
  policyChip: {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    background: "var(--dsw-alias-bg-layer-3, rgba(127,127,127,.18))",
    border: "1px solid var(--dsw-alias-border-l3, rgba(127,127,127,.4))",
    color: "var(--dsw-alias-label-secondary, #8b93a1)",
    borderRadius: 999,
    padding: 4,
    fontSize: 11,
    cursor: "pointer",
    whiteSpace: "nowrap",
    opacity: 0.45
  },
  policyChipExpanded: {
    padding: "3px 10px",
    opacity: 0.92
  },
  policyChipCustom: {
    borderColor: "rgba(183,121,31,.55)"
  },
  policyChipAllowAll: {
    borderColor: "rgba(208,80,72,.6)"
  },
  policyDot: {
    width: 7,
    height: 7,
    borderRadius: "50%",
    flex: "none",
    background: "var(--dsw-alias-label-secondary, #8b93a1)"
  },
  policyDotCustom: { background: "#b7791f" },
  policyDotAllowAll: { background: "#d64541" },
  policyMenu: {
    position: "absolute",
    bottom: "calc(100% + 6px)",
    left: 0,
    zIndex: 900,
    width: 300,
    background: "var(--dsw-alias-bg-layer-3, #181c22)",
    border: "1px solid var(--dsw-alias-border-l3, rgba(127,127,127,.35))",
    borderRadius: 8,
    boxShadow: "0 12px 32px rgba(0,0,0,.28)",
    padding: 6,
    display: "flex",
    flexDirection: "column",
    gap: 2,
    opacity: 1
  },
  policyMenuItem: {
    background: "transparent",
    border: "none",
    borderRadius: 6,
    padding: "6px 8px",
    cursor: "pointer",
    textAlign: "left",
    color: "inherit"
  },
  policyMenuItemActive: {
    background: "var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.14))"
  },
  policyMenuItemTitle: { fontSize: 12, fontWeight: 600, color: "var(--dsw-alias-label-primary, #d7dbe2)" },
  policyMenuItemAllowAll: { color: "#d64541" },
  policyMenuItemDesc: { fontSize: 11, color: "var(--dsw-alias-label-secondary, #8b93a1)", marginTop: 2 },
  policyMenuHint: { fontSize: 10, color: "var(--dsw-alias-label-tertiary, #8b93a1)", padding: "6px 8px 2px", borderTop: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.22))", marginTop: 4 },
  // The policy confirm dialog follows the host theme via dsw tokens (unlike
  // the dark dialog it borrows the backdrop from), so its
  // text stays readable on a light Sidebar theme.
  policyModal: {
    width: 480,
    maxWidth: "92vw",
    background: "var(--dsw-alias-bg-layer-3, #181c22)",
    border: "1px solid var(--dsw-alias-border-l3, rgba(127,127,127,.35))",
    borderRadius: 12,
    boxShadow: "0 16px 48px rgba(0,0,0,.3)",
    padding: 16,
    display: "flex",
    flexDirection: "column",
    gap: 10
  },
  policyModalTitle: { fontSize: 15, fontWeight: 700, color: "var(--dsw-alias-label-primary, #d7dbe2)" },
  policyModalHint: { fontSize: 12, color: "var(--dsw-alias-label-secondary, #9aa3af)" },
  btnDanger: { background: "#c9372c", color: "#fff", border: "1px solid #e14b40", borderRadius: 6, padding: "6px 14px", fontSize: 13, cursor: "pointer" },
  hiddenFileInput: { display: "none" },
  keyImportHint: { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 11, color: "var(--dsh-ssh-ops-muted, #8b93a1)" },
  dialogActions: { display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 },
  btnPrimary: {
    background: "var(--dsw-alias-button-primary-fill, #2d6cdf)",
    color: "var(--dsw-alias-label-primary-foreground, #fff)",
    border: "none",
    borderRadius: 6,
    padding: "6px 14px",
    fontSize: 13,
    cursor: "pointer"
  },
  btnSecondary: {
    background: "var(--dsw-alias-bg-layer-1, transparent)",
    color: "var(--dsh-ssh-ops-text, #d7dbe2)",
    border: "1px solid var(--dsh-ssh-ops-border, #3a414b)",
    borderRadius: 6,
    padding: "6px 14px",
    fontSize: 13,
    cursor: "pointer"
  }
};
