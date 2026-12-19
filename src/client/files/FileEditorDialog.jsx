/** Text editor + side-by-side diff preview dialog for remote files. */
import * as React from "react";
import { t } from "../../i18n/core.js";
import { formatSize } from "./helpers.js";
import { filesStyles } from "./styles.js";

export function FileEditorDialog({
  editing,
  setEditing,
  previewChanges,
  setPreviewChanges,
  changes,
  editorBusy,
  onSave
}) {
  return (
    <div style={filesStyles.editorBackdrop}>
      <div style={filesStyles.editorDialog}>
        <div style={filesStyles.editorTitle} title={editing.path}>{t(`编辑：${editing.path}`)}</div>
        <div style={filesStyles.editorMeta}>
          {formatSize(editing.bytes)} · UTF-8
          {editing.replaced ? t(" · 含无法按 UTF-8 解码的字节（保存会按 UTF-8 重写）") : ""}
          {editing.text !== editing.original ? t(" · 已修改") : ""}
        </div>
        {previewChanges ? <div style={filesStyles.diffColumns}>
          {[changes.left, changes.right].map((part, index) => <div key={index}>
            <strong>{index === 0 ? t("修改前") : t("修改后")}</strong>
            <pre style={filesStyles.diffText}>{part.before}{part.before && "\n"}<span style={{ background: index === 0 ? "rgba(248,81,73,.2)" : "rgba(46,160,67,.2)" }}>{part.changed}</span>{part.after && "\n"}{part.after}</pre>
          </div>)}
        </div> : <textarea
          autoFocus
          value={editing.text}
          onChange={(event) => setEditing({ ...editing, text: event.target.value })}
          spellCheck={false}
          style={filesStyles.editorText}
        />}
        <div style={filesStyles.editorActions}>
          <button type="button" onClick={() => setEditing(null)} style={filesStyles.btn}>{t("关闭")}</button>
          <button type="button" onClick={() => setPreviewChanges(!previewChanges)} style={filesStyles.btn}>{previewChanges ? t("返回编辑") : t("预览修改")}</button>
          <button
            type="button"
            onClick={onSave}
            disabled={editorBusy || editing.text === editing.original}
            style={filesStyles.btnPrimary}
          >{editorBusy ? t("保存中…") : t("保存")}</button>
        </div>
      </div>
    </div>
  );
}
