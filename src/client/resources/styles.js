/** Shared inline styles for SSH Resources settings page and dialogs. */
/** @satisfies {Record<string, import("react").CSSProperties>} */
export const styles = {
  // Settings owns the foreground color in both light and dark appearances.
  // Do not fall back to a hard-coded dark label here: this client bundle is
  // rendered inside that surface and may not receive DSH's alias variables.
  page: { padding: "22px 4px", color: "inherit", maxWidth: 920 },
  pageHeader: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 14, marginBottom: 18 },
  heading: { margin: 0, fontSize: 18, fontWeight: 650, letterSpacing: "-0.015em" }, description: { margin: "6px 0 0", fontSize: 13, color: "inherit", opacity: 0.62, lineHeight: 1.55 },
  list: { display: "grid", gap: 2, padding: "2px 0 6px" }, card: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "6px 14px", padding: "9px 10px", border: "1px solid transparent", borderBottom: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.1))", borderRadius: 7, background: "transparent", transition: "background .14s ease" },
  cardMain: { minWidth: 0, flex: "1 1 220px", overflowWrap: "anywhere" }, cardTitle: { fontWeight: 550, fontSize: 13.5, display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center", lineHeight: 1.4 }, address: { marginTop: 2, fontSize: 11.5, fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", opacity: 0.54, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }, meta: { fontSize: 11.5, color: "inherit", opacity: 0.78 },
  shieldInline: { border: 0, borderRadius: 5, width: 20, height: 20, padding: 0, display: "inline-flex", alignItems: "center", justifyContent: "center", background: "transparent", color: "inherit", cursor: "pointer", opacity: 0.78, flexShrink: 0, transition: "background .14s ease, opacity .14s ease" },
  connected: { fontSize: 11, fontWeight: 500, color: "#1f9d55", background: "rgba(34,197,94,.12)", padding: "1px 6px", borderRadius: 99, display: "inline-flex", alignItems: "center", gap: 4 }, cardActions: { display: "flex", flexWrap: "nowrap", flexShrink: 0, justifyContent: "flex-end", alignItems: "center", gap: 4 },
  // Keep the label paired with DSH's primary fill.  In the default dark theme
  // the fill is light, so a hard-coded white label becomes invisible.
  primary: { border: 0, borderRadius: 7, padding: "6px 12px", background: "var(--dsw-alias-button-primary-fill, #2d6cdf)", color: "var(--dsw-alias-label-primary-foreground, #fff)", cursor: "pointer", fontSize: 12.5, fontWeight: 550, whiteSpace: "nowrap" }, secondary: { border: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.26))", borderRadius: 7, padding: "5px 10px", background: "transparent", color: "inherit", cursor: "pointer", fontSize: 12.5, whiteSpace: "nowrap" }, iconButton: { border: "1px solid transparent", borderRadius: 6, width: 26, height: 26, padding: 0, display: "inline-flex", alignItems: "center", justifyContent: "center", background: "transparent", color: "inherit", cursor: "pointer", lineHeight: 1, transition: "background .14s ease, opacity .14s ease, color .14s ease" }, iconPrimary: { borderColor: "rgba(55,115,230,.35)", background: "rgba(55,115,230,.1)", color: "#3b75d9" }, iconDanger: { borderColor: "transparent", background: "transparent", color: "#d65252" }, actionTextButton: { border: "1px solid transparent", borderRadius: 6, padding: "4px 8px", background: "transparent", color: "inherit", cursor: "pointer", fontSize: 12, whiteSpace: "nowrap", transition: "background .14s ease, opacity .14s ease, border-color .14s ease, color .14s ease" }, actionTextPrimary: { border: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.3))", background: "transparent", color: "inherit", fontWeight: 500, padding: "4px 10px" }, danger: { border: 0, borderRadius: 7, padding: "6px 8px", background: "transparent", color: "#f07171", cursor: "pointer", fontSize: 13 },
  empty: { padding: "28px 16px", border: "1px dashed var(--dsw-alias-border-l2, rgba(127,127,127,.24))", borderRadius: 8, fontSize: 13, color: "var(--dsw-alias-label-secondary, inherit)", opacity: 0.72, textAlign: "center" },
  groupPanel: { display: "grid", alignContent: "start", gap: 14, border: "none", borderRadius: 0, padding: "2px 0", minWidth: 0 },
  sectionStack: { display: "grid", gap: 20 },
  sectionBar: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10 },
  sectionTitle: { margin: 0, fontSize: 14, fontWeight: 600, lineHeight: "20px", letterSpacing: "-0.01em" },
  sectionHint: { margin: 0, fontSize: 12, lineHeight: 1.55, color: "var(--dsw-alias-label-secondary, inherit)", opacity: 0.7 },
  toolbarActions: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 },
  featureGrid: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", alignItems: "stretch", gap: 12 },
  settingRows: { display: "grid", gap: 0 },
  settingRow: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, minHeight: 30, padding: "7px 0", borderTop: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.2))", fontSize: 13, overflowWrap: "anywhere" },
  settingCheck: { accentColor: "var(--dsw-alias-button-primary-fill, #2d6cdf)", width: 15, height: 15, margin: 0, flexShrink: 0, cursor: "pointer" },
  settingDetail: { display: "block", marginTop: 2, fontSize: 12, lineHeight: 1.45, color: "var(--dsw-alias-label-secondary, inherit)" },
  credentialName: { fontWeight: 600, lineHeight: 1.45 },
  segmented: { position: "relative", display: "flex", gap: 2, padding: 2, borderRadius: 8, background: "rgba(127,127,127,.07)", border: "none", marginBottom: 20 },
  // The track is neutral translucent grey, not a bg-layer token: this surface
  // resolves --dsw-alias-bg-layer-3 to white, which made the unselected segment
  // indistinguishable from the selected pill (2026-10-07).
  // The pill is one absolutely-positioned thumb that slides between segments so
  // switching animates instead of hopping; its width matches one segment and
  // the label buttons paint above it (zIndex 1), keeping hit-testing on them.
  segmentThumb: { position: "absolute", top: 2, bottom: 2, left: 2, boxSizing: "border-box", width: "calc(25% - 2.5px)", borderRadius: 6, border: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.16))", background: "var(--dsw-alias-button-elevated-fill, #fff)", boxShadow: "0 1px 2px rgba(0,0,0,.08)", transition: "transform .18s cubic-bezier(.4,0,.2,1)", pointerEvents: "none" },
  segment: { position: "relative", zIndex: 1, flex: "1 1 0", minWidth: 0, border: "1px solid transparent", borderRadius: 6, padding: "4px 6px", background: "transparent", color: "var(--dsw-alias-label-secondary, inherit)", opacity: 0.76, cursor: "pointer", fontFamily: "inherit", fontSize: 12.5, lineHeight: "18px", overflowWrap: "anywhere" },
  segmentActive: { position: "relative", zIndex: 1, flex: "1 1 0", minWidth: 0, border: "1px solid transparent", borderRadius: 6, padding: "4px 6px", background: "transparent", color: "var(--dsw-alias-label-primary, inherit)", cursor: "default", fontFamily: "inherit", fontSize: 12.5, lineHeight: "18px", fontWeight: 550, overflowWrap: "anywhere" },
  groupTitle: { fontSize: 13, fontWeight: 600 },
  groupManager: { padding: "2px 0", fontSize: 12.5, opacity: 0.78 },
  groupManagerHeading: { cursor: "pointer", width: "fit-content", fontWeight: 500 },
  groupCreate: { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 8 },
  groupChips: { display: "flex", gap: 6, flexWrap: "wrap", marginTop: 8 },
  groupChip: { display: "inline-flex", alignItems: "center", gap: 5, padding: "3px 8px", borderRadius: 99, background: "rgba(127,127,127,.09)", fontSize: 12 },
  chipDelete: { border: 0, background: "transparent", color: "#e06060", cursor: "pointer", padding: "0 2px", fontSize: 15, lineHeight: 1 },
  credentialActions: { display: "flex", gap: 5, flexShrink: 0 },
  groupedList: { display: "grid", gap: 2, marginTop: 4 },
  groupSection: { minWidth: 0, borderRadius: 8, background: "transparent" },
  groupHeadingButton: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, width: "100%", border: 0, borderRadius: 7, padding: "8px 8px", background: "transparent", color: "inherit", cursor: "pointer", textAlign: "left", overflowWrap: "anywhere", transition: "background .12s ease" },
  groupHeading: { display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12.5, fontWeight: 600, letterSpacing: "0.01em" },
  groupCount: { fontSize: 11.5, fontWeight: 500, opacity: 0.45, fontVariantNumeric: "tabular-nums" },
  groupOnline: { display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11, fontWeight: 500, color: "#1f9d55", marginLeft: 2 },
  groupOnlineDot: { width: 5, height: 5, borderRadius: "50%", background: "#22c55e" },
  groupControlsRow: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10, marginTop: 2, marginBottom: 2 },
  groupExpandAll: { border: 0, borderRadius: 6, padding: "3px 8px", background: "transparent", color: "inherit", opacity: 0.56, cursor: "pointer", fontSize: 12, whiteSpace: "nowrap" },
  groupEmpty: { padding: "6px 12px 12px", color: "var(--dsw-alias-label-secondary, inherit)", opacity: 0.58, fontSize: 12 },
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
