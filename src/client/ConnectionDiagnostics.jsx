import React, { useEffect, useState } from "react";
import { t } from "../i18n/core.js";

const labels = {
  configuration: () => t("配置与凭据"),
  proxy: () => t("网络代理"),
  jump: () => t("跳板链"),
  network: () => t("网络连接"),
  fingerprint: () => t("主机指纹"),
  handshake: () => t("SSH 握手"),
  authentication: () => t("身份认证"),
  terminal: () => t("终端通道"),
  sftp: () => t("SFTP 通道")
};

const statuses = {
  ok: () => t("通过"),
  failed: () => t("失败"),
  "not-run": () => t("未执行"),
  unrecorded: () => t("首次见到，未保存指纹")
};

export function ConnectionDiagnostics({ api, profile, onClose, styles }) {
  const [result, setResult] = useState(null);
  const [error, setError] = useState(false);
  const [copyStatus, setCopyStatus] = useState(null);

  useEffect(() => {
    let current = true;
    api.profileDiagnose(profile.profileId).then(
      (value) => { if (current) setResult(value); },
      () => { if (current) setError(true); }
    );
    return () => { current = false; };
  }, [api, profile.profileId]);

  const lines = result?.stages.map(({ stage, status, elapsedMs, code }) =>
    `${labels[stage]()} · ${statuses[status]()}${status === "not-run" ? "" : ` · +${elapsedMs} ms`}${code ? ` · ${code}` : ""}`
  );
  const report = lines && [t("SSH 连接诊断"), ...lines].join("\n");

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(report);
      setCopyStatus(t("已复制诊断结果"));
    } catch {
      setCopyStatus(t("无法访问剪贴板，可选择下方文本复制。"));
    }
  };

  return <div style={styles.backdrop} onClick={onClose}>
    <div className="dsh-ssh-ops-resource-modal" style={styles.dialog} role="dialog" aria-modal="true" aria-label={t("SSH 连接诊断")} onClick={(event) => event.stopPropagation()}>
      <div style={styles.dialogTitle}>{t("SSH 连接诊断")} · {profile.name}</div>
      {error && <div role="alert">{t("无法运行连接诊断，请确认宿主已加载新版插件。")}</div>}
      {!error && !result && <div role="status">{t("正在测试 SSH 连接…")}</div>}
      {lines && <textarea aria-label={t("诊断结果")} readOnly rows={9} style={styles.input} value={report} />}
      {copyStatus && <div role="status">{copyStatus}</div>}
      <div style={styles.actions}>
        {report && <button type="button" style={styles.primary} onClick={copy}>{t("复制诊断结果")}</button>}
        <button type="button" autoFocus style={styles.secondary} onClick={onClose}>{t("关闭")}</button>
      </div>
    </div>
  </div>;
}
