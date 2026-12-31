/** Pooled xterm.js terminal view with fit, search, wheel-zoom, and output streaming. */
import * as React from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { OutputHighlightAddon } from "../terminal-display/addon.js";
import { getDisplaySettings } from "../terminal-display/settings.js";
import { terminalTheme } from "../terminal-display/theme.js";
import { isMacPlatform, runFind, searchResultLabel, searchShortcutLabel, searchShortcutMatches } from "../terminal-search.js";
import { createTerminalPool } from "../terminal-pool.js";
import { clampFontSize, createWheelZoom, loadTerminalFontSize, saveTerminalFontSize } from "../terminal-zoom.js";
import { t } from "../../i18n/core.js";
import { ensureStyles, panelStyles } from "./styles.js";
const { useEffect, useRef, useState } = React;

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
      // Keep right-click available for paste on macOS instead of letting
      // xterm create a word selection before our contextmenu listener runs.
      rightClickSelectsWord: false,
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

const MAX_PENDING_TERMINAL_INPUT = 64 * 1024;
const terminalInputQueues = new WeakMap();

/** Input belongs to the host session and must drain even when its view detaches. */
export async function writeTerminalInput(api, sessionId, data) {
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
export function XtermView({ api, sessionId, connectionId }) {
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

    // Right-click paste when nothing is selected: complements native menus
    // on macOS and makes right-click paste work on Windows/Linux webviews.
    const onContextMenu = (event) => {
      if (!alive || terminalPool.get(sessionId)?.closed || term.hasSelection()) return;
      let pending;
      try {
        const clipboard = globalThis.navigator?.clipboard;
        if (typeof clipboard?.readText !== "function") return;
        pending = clipboard.readText();
      } catch {
        return;
      }
      if (!pending || typeof pending.then !== "function") return;
      event.preventDefault();
      pending.then((text) => {
        const current = terminalPool.get(sessionId);
        if (!alive || current?.closed || (entry.pooled && current?.term !== term) || term.hasSelection() || !text) return;
        if (!container.isConnected || !container.getClientRects().length) return;
        term.paste(text);
        container.querySelector("textarea")?.focus?.();
      }).catch(() => {});
    };
    container.addEventListener("contextmenu", onContextMenu);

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
      container.removeEventListener("contextmenu", onContextMenu);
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
