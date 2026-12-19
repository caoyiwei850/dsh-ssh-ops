/** Parameter prompt form for parameterized command snippets. */
import * as React from "react";
import { t } from "../../i18n/core.js";
import { expandSnippet } from "../command-snippets.js";
import { panelStyles } from "./styles.js";
const { useState } = React;

export function SnippetParameterForm({ draft, onCancel, onFill }) {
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
