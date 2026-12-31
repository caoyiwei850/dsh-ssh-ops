/** CSS injection, theme synchronization, and inline styles for SshPanel. */
import { XTERM_CSS } from "../xterm-css.js";
import { createTerminalThemeWatcher } from "../terminal-theme.js";

let stylesInjected = false;

/**
 * Workspace button visuals that need real pseudo-classes (hover/active on the
 * add-server button) and therefore cannot live in inline style objects. Kept
 * class-scoped and plugin-prefixed; only colors/borders live here — geometry
 * stays with the inline styles so the two cannot drift.
 */
export const PANEL_CSS = `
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
export function ensureStyles() {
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
let stopTerminalThemeWatcher = null;

export function ensureTerminalThemeWatcher() {
  if (stopTerminalThemeWatcher !== null || typeof document === "undefined") return;
  stopTerminalThemeWatcher = createTerminalThemeWatcher({
    // Host changes only affect the surrounding UI. Each terminal follows
    // the explicit display preference through its addon subscription.
    apply: applyWorkspaceTheme
  });
}

export function applyWorkspaceTheme(theme) {
  const light = theme.background === "#f7f8fa";
  const colors = light
    ? { bg: "#f7f8fa", surface: "#ffffff", input: "#ffffff", border: "#d9dee7", text: "#1d2128", muted: "#667085", tab: "#eef1f5" }
    : { bg: "#101418", surface: "#161b21", input: "#101418", border: "#3a414b", text: "#d7dbe2", muted: "#8b93a1", tab: "#1a1f26" };
  for (const [name, value] of Object.entries(colors)) document.documentElement.style.setProperty(`--dsh-ssh-ops-${name}`, value);
}

/** @satisfies {Record<string, import("react").CSSProperties>} */
export const panelStyles = {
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
    width: 470,
    maxWidth: "92vw",
    maxHeight: "min(640px, 86vh)",
    overflowY: "auto",
    background: "var(--dsh-ssh-ops-surface, #181c22)",
    border: "1px solid var(--dsh-ssh-ops-border, #2a303a)",
    borderRadius: 12,
    padding: "18px 20px 14px",
    display: "flex",
    flexDirection: "column",
    gap: 12,
    boxShadow: "0 16px 48px rgba(0,0,0,.34)"
  },
  dialogTitle: { fontSize: 15, fontWeight: 600, letterSpacing: "-0.01em" },
  dialogModeTabs: { display: "flex", gap: 18, borderBottom: "1px solid var(--dsh-ssh-ops-border, rgba(127,127,127,.18))", marginBottom: 2 },
  dialogModeTab: { border: 0, borderBottom: "2px solid transparent", marginBottom: -1, padding: "6px 2px 8px", background: "transparent", color: "var(--dsh-ssh-ops-muted, #8b93a1)", cursor: "pointer", font: "inherit", fontSize: 12.5, fontWeight: 500, transition: "color .12s ease" },
  dialogModeTabActive: { border: 0, borderBottom: "2px solid var(--dsw-alias-button-primary-fill, #2d6cdf)", marginBottom: -1, padding: "6px 2px 8px", background: "transparent", color: "var(--dsh-ssh-ops-text, inherit)", cursor: "default", font: "inherit", fontSize: 12.5, fontWeight: 600 },
  savedListWrap: { display: "flex", flexDirection: "column", gap: 4, maxHeight: "min(300px, 42vh)", overflowY: "auto", paddingRight: 2, marginTop: 2 },
  savedGroupBox: { background: "transparent", padding: "2px 0" },
  savedGroupBtn: { display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", border: 0, borderRadius: 6, padding: "6px 6px", background: "transparent", color: "inherit", cursor: "pointer", font: "inherit", fontSize: 12, fontWeight: 600, opacity: 0.85 },
  savedGroupCount: { fontSize: 11, opacity: 0.45, fontWeight: 500, fontVariantNumeric: "tabular-nums" },
  savedServerRow: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "8px 8px", borderRadius: 7, cursor: "pointer", border: "1px solid transparent", borderBottom: "1px solid rgba(127,127,127,.1)", transition: "background .12s ease" },
  savedServerRowSelected: { background: "rgba(45,108,223,.09)", borderColor: "rgba(45,108,223,.28)" },
  savedServerInfo: { minWidth: 0, flex: 1 },
  savedServerName: { fontSize: 13, fontWeight: 550, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  savedServerAddr: { fontSize: 11.5, opacity: 0.54, fontFamily: 'Menlo, Monaco, "Courier New", monospace', overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", marginTop: 2 },
  savedQuickBtn: { border: "1px solid var(--dsh-ssh-ops-border, rgba(127,127,127,.32))", borderRadius: 6, padding: "4px 10px", background: "transparent", color: "inherit", fontSize: 12, fontWeight: 500, cursor: "pointer", flexShrink: 0, whiteSpace: "nowrap", transition: "background .12s ease, border-color .12s ease, color .12s ease" },
  advancedPanel: { display: "flex", flexDirection: "column", gap: 8, padding: "10px 12px", borderRadius: 8, background: "rgba(127,127,127,.06)" },
  dialogFooter: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, paddingTop: 12, marginTop: 2, borderTop: "1px solid var(--dsh-ssh-ops-border, rgba(127,127,127,.18))" },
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
