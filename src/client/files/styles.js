/** Shared inline styles for the SFTP file manager tab. */
/** @satisfies {Record<string, import("react").CSSProperties>} */
export const filesStyles = {
  diffColumns: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, overflow: "auto", flex: 1, minHeight: 0 },
  diffText: { whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontSize: 12 },
  root: { display: "flex", flexDirection: "column", flex: 1, minHeight: 0, gap: 6 },
  toolbar: { position: "relative", display: "flex", alignItems: "center", flexWrap: "wrap", gap: 6, flex: "none" },
  transferMenu: {
    position: "absolute", right: 0, top: "100%", zIndex: 3, display: "grid", gap: 2,
    minWidth: 110, padding: 4, borderRadius: 6,
    border: "1px solid var(--dsw-alias-border-l4, #3a414b)",
    background: "var(--dsh-ssh-ops-surface, #161b21)", boxShadow: "0 6px 16px rgba(0,0,0,.18)"
  },
  transferMenuItem: {
    border: "none", borderRadius: 4, background: "transparent", color: "var(--dsw-alias-label-primary, #d7dbe2)",
    padding: "6px 8px", fontSize: 12, textAlign: "left", cursor: "pointer", whiteSpace: "nowrap"
  },
  path: { flex: 1, minWidth: 24, fontSize: 12, color: "var(--dsw-alias-label-secondary, #9aa3af)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", direction: "rtl", textAlign: "left" },
  btn: {
    background: "var(--dsw-alias-bg-layer-1, transparent)", border: "1px solid var(--dsw-alias-border-l4, #3a414b)", color: "var(--dsw-alias-label-primary, #d7dbe2)",
    borderRadius: 6, padding: "3px 8px", fontSize: 12, cursor: "pointer", flex: "none"
  },
  btnTiny: {
    background: "var(--dsw-alias-bg-layer-1, transparent)", border: "1px solid var(--dsw-alias-border-l4, #3a414b)", color: "var(--dsw-alias-label-primary, #d7dbe2)",
    borderRadius: 6, padding: "2px 8px", fontSize: 12, cursor: "pointer"
  },
  btnPrimary: {
    background: "var(--dsw-alias-button-primary-fill, #2d6cdf)", color: "var(--dsw-alias-label-primary-foreground, #fff)", border: "none", borderRadius: 6,
    padding: "3px 10px", fontSize: 12, cursor: "pointer"
  },
  btnDanger: {
    background: "transparent", border: "1px solid #f85149", color: "#f85149",
    borderRadius: 6, padding: "2px 8px", fontSize: 12, cursor: "pointer"
  },
  inlineForm: { display: "flex", gap: 6, alignItems: "center", flex: "none" },
  input: {
    flex: 1, background: "var(--dsw-alias-bg-layer-1, #101418)", border: "1px solid var(--dsw-alias-border-l4, #2a303a)", borderRadius: 6,
    color: "var(--dsw-alias-label-primary, #d7dbe2)", padding: "4px 8px", fontSize: 12, outline: "none"
  },
  error: {
    padding: "6px 10px", fontSize: 12, color: "#f85149",
    background: "rgba(248,81,73,.1)", border: "1px solid rgba(248,81,73,.3)", borderRadius: 6, flex: "none"
  },
  compatNotice: {
    padding: "8px 10px", fontSize: 12, color: "#f0c36d",
    background: "rgba(240,195,109,.1)", border: "1px solid rgba(240,195,109,.35)", borderRadius: 6, flex: "none"
  },
  compatDetail: { marginTop: 4, color: "var(--dsw-alias-label-secondary, #9aa3af)", wordBreak: "break-word" },
  scpCard: { display: "flex", flexDirection: "column", gap: 8, padding: 10, background: "var(--dsw-alias-bg-layer-1, transparent)", border: "1px solid var(--dsw-alias-border-l3, #2a303a)", borderRadius: 6, flex: "none" },
  scpTitle: { fontSize: 13, color: "var(--dsw-alias-label-primary, #d7dbe2)", fontWeight: 600 },
  fileInput: { fontSize: 12, color: "var(--dsw-alias-label-primary, #c8ccd1)" },
  rowSize: { flex: "none", fontSize: 11, color: "var(--dsw-alias-label-secondary, #8b93a1)" },
  rowActions: { display: "flex", gap: 4, flex: "none", marginLeft: "auto" },
  list: { flex: 1, minHeight: 0, overflowY: "auto", display: "flex", flexDirection: "column", gap: 1 },
  row: { display: "flex", alignItems: "center", gap: 8, padding: "5px 8px", borderRadius: 6, cursor: "pointer" },
  rowSelected: { background: "rgba(45,108,223,.18)" },
  icon: { flex: "none", fontSize: 13, display: "inline-flex", alignItems: "center" },
  rowName: { flex: 1, fontSize: 13, color: "var(--dsw-alias-label-primary, #d7dbe2)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  empty: { margin: "auto", fontSize: 12, color: "var(--dsw-alias-label-secondary, #8b93a1)" },
  filterInput: {
    width: 110, minWidth: 70, flex: "0 1 auto", background: "var(--dsw-alias-bg-layer-1, #101418)", border: "1px solid var(--dsw-alias-border-l4, #2a303a)",
    borderRadius: 6, color: "var(--dsw-alias-label-primary, #d7dbe2)", padding: "3px 8px", fontSize: 12, outline: "none"
  },
  favorites: { display: "flex", flexWrap: "wrap", gap: 4, flex: "none" },
  favoriteChip: {
    display: "inline-flex", alignItems: "center", gap: 2, border: "1px solid var(--dsw-alias-border-l4, #2a303a)",
    borderRadius: 999, padding: "1px 2px 1px 8px", background: "var(--dsw-alias-bg-layer-1, transparent)"
  },
  favoritePath: {
    background: "transparent", border: "none", color: "var(--dsw-alias-label-primary, #d7dbe2)", cursor: "pointer",
    fontSize: 11, maxWidth: 180, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", padding: 0
  },
  favoriteRemove: { background: "transparent", border: "none", color: "var(--dsw-alias-label-secondary, #8b93a1)", cursor: "pointer", fontSize: 12, padding: "0 4px" },
  listDrop: { outline: "1px dashed var(--dsw-alias-button-primary-fill, #2d6cdf)", outlineOffset: -4, borderRadius: 6 },
  dropHint: { fontSize: 12, color: "var(--dsw-alias-label-secondary, #8b93a1)", padding: "4px 8px" },
  uploadProgress: { display: "grid", gap: 4, fontSize: 12, color: "var(--dsw-alias-label-secondary, #8b93a1)" },
  uploadNotice: { fontSize: 12, color: "var(--dsw-alias-label-positive, #4ea66a)" },
  editorBackdrop: {
    position: "fixed", inset: 0, background: "rgba(0,0,0,.45)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 60
  },
  editorDialog: {
    width: "min(860px, 92vw)", height: "min(640px, 86vh)", display: "flex", flexDirection: "column", gap: 8, padding: 12,
    background: "var(--dsw-alias-bg-layer-2, #171b21)", border: "1px solid var(--dsw-alias-border-l3, #2a303a)", borderRadius: 10
  },
  editorTitle: {
    fontSize: 13, fontWeight: 600, color: "var(--dsw-alias-label-primary, #d7dbe2)",
    overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap"
  },
  editorMeta: { fontSize: 11, color: "var(--dsw-alias-label-secondary, #8b93a1)", flex: "none" },
  editorText: {
    flex: 1, minHeight: 0, resize: "none", background: "var(--dsw-alias-bg-layer-1, #101418)", color: "var(--dsw-alias-label-primary, #d7dbe2)",
    border: "1px solid var(--dsw-alias-border-l4, #2a303a)", borderRadius: 6, padding: 10, fontSize: 12, lineHeight: 1.5,
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", whiteSpace: "pre", overflow: "auto", outline: "none"
  },
  editorActions: { display: "flex", justifyContent: "flex-end", gap: 8, flex: "none" }
};
