/** Single directory/file row in the SFTP file list. */
import * as React from "react";
import { t } from "../../i18n/core.js";
import { formatSize, joinPath } from "./helpers.js";
import { filesStyles } from "./styles.js";

export function FileRow({
  entry,
  cwd,
  busy,
  selected,
  onSelect,
  onOpen,
  onDownload,
  onCd,
  onEdit,
  onRestoreBackup,
  onStartRename,
  onDelete
}) {
  return (
    <div
      style={{
        ...filesStyles.row,
        ...(selected ? filesStyles.rowSelected : {})
      }}
      onClick={onSelect}
      onDoubleClick={() => {
        if (entry.isDirectory) onOpen();
        else onDownload();
      }}
      title={entry.isDirectory ? t(`${entry.name}（双击打开）`) : t(`${entry.name}  (${entry.size} bytes，双击下载)`)}
    >
      <span style={filesStyles.icon}>
        {entry.isDirectory
          ? React.createElement("svg", { width: 16, height: 14, viewBox: "0 0 16 14", fill: "none" },
              React.createElement("path", { d: "M1 3C1 2.4 1.4 2 2 2H6L7.5 4H14C14.6 4 15 4.4 15 5V12C15 12.6 14.6 13 14 13H2C1.4 13 1 12.6 1 12V3Z", fill: "#e8c547" }))
          : React.createElement("svg", { width: 14, height: 16, viewBox: "0 0 14 16", fill: "none" },
              React.createElement("path", { d: "M2 1H9L13 5V14C13 14.6 12.6 15 12 15H2C1.4 15 1 14.6 1 14V2C1 1.4 1.4 1 2 1Z", fill: "#c8ccd1" }),
              React.createElement("path", { d: "M9 1L13 5H10C9.4 5 9 4.6 9 4V1Z", fill: "#8b93a1" }))}
      </span>
      <span style={filesStyles.rowName}>{entry.name}</span>
      {!entry.isDirectory && (
        <span style={filesStyles.rowSize}>{formatSize(entry.size)}</span>
      )}
      {selected && (
        <span style={filesStyles.rowActions} onClick={(e) => e.stopPropagation()}>
          {entry.isDirectory && onCd && (
            <button
              onClick={() => onCd(joinPath(cwd, entry.name))}
              disabled={busy}
              style={filesStyles.btnTiny}
              title={t("在右侧终端 cd 到此目录")}
              aria-label={t(`在终端 cd 到 ${joinPath(cwd, entry.name)}`)}
            >cd</button>
          )}
          {!entry.isDirectory && (
            <button onClick={onEdit} disabled={busy} style={filesStyles.btnTiny} title={t("在文本编辑器中打开（上限 10 MB）")}>{t("编辑")}</button>
          )}
          {!entry.isDirectory && /\.dsh-backup-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(entry.name) && (
            <button onClick={onRestoreBackup} disabled={busy} style={filesStyles.btnTiny}>{t("恢复备份")}</button>
          )}
          <button onClick={onDownload} disabled={busy} style={filesStyles.btnTiny}>{t("下载")}</button>
          <button onClick={onStartRename} style={filesStyles.btnTiny}>{t("改名")}</button>
          <button onClick={onDelete} disabled={busy} style={filesStyles.btnDanger}>{t("删除")}</button>
        </span>
      )}
    </div>
  );
}
