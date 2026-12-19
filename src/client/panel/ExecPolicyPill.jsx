/** Session-scoped execution-policy corner pill and confirmation modal. */
import * as React from "react";
import { t } from "../../i18n/core.js";
import { TIER_ORDER, execPolicyLabel, execPolicyLooseningDetail } from "../exec-policy-ui.js";
import { sshUiSetError } from "../store.js";
import { panelStyles } from "./styles.js";
const { useEffect, useRef, useState } = React;

/**
 * Execution-policy pill (operator-only): shows the tier in force for the
 * active connection and switches it for this session. Loosening asks for a
 * confirmation; tightening is instant. The switch lives in memory on the
 * connection record and never persists — a reconnect falls back to the
 * resource/global policy, so a forgotten session release cannot outlive its
 * terminal.
 */
export function ExecPolicyPill({ api, connectionId }) {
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
