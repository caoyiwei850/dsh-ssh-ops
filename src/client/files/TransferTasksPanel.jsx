/** Transfer task list (browser uploads/downloads, checkpoints, and AI upload tasks). */
import * as React from "react";
import { t } from "../../i18n/core.js";
import { deleteDownloadCheckpoint, withDownloadLock } from "../download-checkpoints.js";
import { formatSize } from "./helpers.js";
import { filesStyles } from "./styles.js";

function transferRate({ status, sent, total, speed }) {
  if (status !== "running" || !Number.isFinite(speed) || speed <= 0) return "";
  const eta = total > sent ? ` · ${t("剩余约")} ${Math.ceil((total - sent) / speed)}s` : "";
  return ` · ${formatSize(Math.round(speed))}/s${eta}`;
}

export function TransferTasksPanel({
  api,
  direction,
  setDirection,
  tasks,
  checkpoints,
  agentTasks,
  agentActionId,
  favoritesStorageKey,
  persistDownloads,
  setPersistDownloads,
  onClearFinished,
  onResumeCheckpoint,
  onRefreshCheckpoints,
  onAgentTaskAction,
  onError
}) {
  return (
    <section aria-label={t("传输任务")} style={{ ...filesStyles.scpCard, maxHeight: 260, overflowY: "auto" }}>
      <div style={filesStyles.inlineForm}>
        <strong>{t("传输任务")}</strong>
        <select aria-label={t("传输方向")} value={direction} onChange={(event) => setDirection(event.target.value)} style={filesStyles.input}>
          <option value="all">{t("全部")}</option>
          <option value="upload">{t("上传")}</option>
          <option value="download">{t("下载")}</option>
        </select>
        {tasks.some((task) => task.status !== "running") && <button style={filesStyles.btnTiny} onClick={onClearFinished}>{t("清除浏览器已结束任务")}</button>}
      </div>
      {typeof globalThis.showSaveFilePicker === "function" && <div style={filesStyles.compatNotice}>
        <label><input type="checkbox" checked={persistDownloads} onChange={(event) => setPersistDownloads(event.target.checked)} /> {t("允许下载跨重启续传")}</label>
        {(persistDownloads || checkpoints.length > 0) && <div>{t("未完成的文件会以明文保存在此浏览器的本地存储中，占用磁盘空间；请在完成后或不再需要时清理。")}</div>}
        {direction !== "upload" && checkpoints.filter((checkpoint) => !tasks.some((task) => task.checkpointId === checkpoint.id && task.status === "running")).map((checkpoint) => <div key={checkpoint.id} style={filesStyles.inlineForm}>
          <span title={checkpoint.path}>{t("下载续传")} · {checkpoint.identity.replace("dsh-ssh-ops:sftp-favorites:", "")} · {checkpoint.path} · {formatSize(checkpoint.offset)} / {formatSize(checkpoint.total)}</span>
          <button type="button" style={filesStyles.btnTiny} disabled={checkpoint.identity !== favoritesStorageKey} onClick={() => { void onResumeCheckpoint(checkpoint); }}>{t("续传")}</button>
          {checkpoint.identity !== favoritesStorageKey && <span>{t("切换到原服务器后可续传")}</span>}
          <button type="button" style={filesStyles.btnTiny} onClick={() => {
            if (!globalThis.confirm?.(t("删除本地未完成的下载？"))) return;
            void withDownloadLock(checkpoint.id, () => deleteDownloadCheckpoint(checkpoint.id)).then(() => onRefreshCheckpoints()).catch((err) => onError(err.message));
          }}>{t("清理")}</button>
        </div>)}
      </div>}
      {direction !== "download" && agentTasks.map((task) => {
        const canRetry = task.status === "failed" || task.status === "cancelled";
        return <div key={task.id} style={filesStyles.uploadProgress} role="status">
          <span title={task.id}>{t("AI 上传任务")} · {task.source.split(/[\\/]/).pop()} → {task.target} · {task.server && `${task.server} · `}{task.status === "running" ? t("进行中") : task.status === "done" ? t("已完成") : task.status === "cancelled" ? t("已取消") : t("失败")} {task.error}</span>
          {task.total > 0 && task.status !== "done" && <span>{formatSize(task.sent)} / {formatSize(task.total)} · {Math.floor(task.sent / task.total * 100)}%{transferRate(task)}</span>}
          {task.status === "running" && <progress aria-label={t("AI 上传任务")} value={task.sent > 0 && task.sent < task.total ? task.sent : undefined} max={Math.max(task.total, 1)} />}
          {task.status === "running" && task.connectionId && typeof api.sftpTransferCancel === "function" && <button style={filesStyles.btnTiny} onClick={() => onAgentTaskAction(task, api.sftpTransferCancel)}>{t("取消")}</button>}
          {canRetry && !task.connectionId && <span>{t("连接原服务器后可继续此上传")}</span>}
          {canRetry && task.connectionId && typeof api.sftpTransferResume === "function" && <button style={filesStyles.btnTiny} disabled={agentActionId === task.id} onClick={() => onAgentTaskAction(task, api.sftpTransferResume)}>{t("续传")}</button>}
          {canRetry && task.connectionId && typeof api.sftpTransferDiscard === "function" && <button style={filesStyles.btnTiny} disabled={agentActionId === task.id} onClick={() => {
            if (globalThis.confirm?.(t("删除此上传的远端残留文件？"))) void onAgentTaskAction(task, api.sftpTransferDiscard);
          }}>{t("清理残留")}</button>}
        </div>;
      })}
      {tasks.filter((task) => direction === "all" || task.kind === direction).map((task) => <div key={task.id} style={filesStyles.uploadProgress} role="status">
        <span>{task.kind === "upload" ? t("上传") : t("下载")} · {task.name} · {task.server && `${task.server} · `}{task.status === "running" ? (task.resuming ? t("正在验证并续传…") : task.verifying ? t("正在计算远端校验值…") : task.writing ? t("远端写入中") : t("进行中")) : task.status === "done" ? t("已完成") : task.status === "cancelled" ? t("已取消") : t("失败")} {task.skipped > 0 && t(`已跳过 ${task.skipped} 个文件`)} {task.error || ""}</span>
        {task.status === "running" && !task.verifying && !task.resuming && task.speed > 0 && <span>{formatSize(task.sent)}{task.total != null ? ` / ${formatSize(task.total)}` : ""}{transferRate(task)}</span>}
        {task.status === "running" && (task.verifying || task.resuming
          ? <><progress aria-label={t("正在计算远端校验值…")} value={task.verification?.total > 0 ? Math.min(task.verification.bytes, task.verification.total) : undefined} max={task.verification?.total || 1} />
            {task.verification?.total > 0 && <span>{formatSize(task.verification.bytes)} / {formatSize(task.verification.total)}</span>}</>
          : task.total != null && <progress value={task.sent} max={Math.max(task.total, 1)} />)}
        {task.status === "running" && task.cancellable && <button style={filesStyles.btnTiny} onClick={task.cancel}>{t("取消")}</button>}
      </div>)}
      {!tasks.some((task) => direction === "all" || task.kind === direction) && (direction === "download" || agentTasks.length === 0) && (direction === "upload" || checkpoints.length === 0) && <div>{t("暂无传输任务")}</div>}
    </section>
  );
}
