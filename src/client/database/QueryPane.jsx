/** Query/command editor, table preview pager, and result renderer. */
import * as React from "react";
import { SqlEditor } from "./SqlEditor.jsx";
import { t } from "../../i18n/core.js";
import {
  MONGO_OPS,
  downloadCsv,
  downloadJson,
  formatStructure,
  isReadSql,
  isSqlDriver,
  typeColor,
  typeLabel,
  typeMeta
} from "./helpers.js";
import { dbStyles } from "./styles.js";
const { useCallback, useEffect, useRef, useState } = React;


const PREVIEW_PAGE_SIZE = 50;

export function QueryPane({ api, connection, onError, previewTable, onClearPreview, history, pushHistory, favorites, save, tables, refresh }) {
  const isSql = isSqlDriver(connection.type);
  const isRedis = connection.type === "redis";
  const isMongo = connection.type === "mongodb";

  const [sql, setSql] = useState(typeMeta(connection.type).placeholder);
  const [exportBusy, setExportBusy] = useState(false);
  const [redisCmd, setRedisCmd] = useState("GET mykey");
  const [mongoCollection, setMongoCollection] = useState("");
  const [mongoOp, setMongoOp] = useState("find");
  const [mongoFilter, setMongoFilter] = useState("{}");
  const [result, setResult] = useState(null);
  const [resultType, setResultType] = useState(null); // "table" | "json" | "text"
  const [busy, setBusy] = useState(false);
  const [info, setInfo] = useState(null);
  const editorRef = useRef(null);

  // Table preview mode (entered by clicking a table in the sidebar tree).
  const [previewData, setPreviewData] = useState(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [structure, setStructure] = useState(null);
  const [showStructure, setShowStructure] = useState(false);

  const [queryId, setQueryId] = useState(null);
  const [selection, setSelection] = useState(false);
  const cancel = async () => {
    try { await api.dbCancel(connection.dbConnectionId, queryId); }
    catch (err) { onError(err.message); }
  };

  const loadPreview = useCallback(async (table, offset) => {
    setPreviewBusy(true);
    try {
      const value = await api.dbPreview(connection.dbConnectionId, table, PREVIEW_PAGE_SIZE, offset);
      setPreviewData(value);
    } catch (err) {
      onError(err?.message ?? String(err));
    } finally {
      setPreviewBusy(false);
    }
  }, [api, connection.dbConnectionId, onError]);

  useEffect(() => {
    if (previewTable) {
      setStructure(null);
      setShowStructure(false);
      loadPreview(previewTable, 0);
    } else {
      setPreviewData(null);
    }
  }, [previewTable, loadPreview]);

  const toggleStructure = async () => {
    if (structure) { setShowStructure(!showStructure); return; }
    try {
      const value = await api.dbDescribeTable(connection.dbConnectionId, previewTable);
      setStructure(value);
      setShowStructure(true);
    } catch (err) {
      onError(err?.message ?? String(err));
    }
  };

  const run = useCallback(async () => {
    if (busy || previewTable) return;
    const editor = editorRef.current;
    const chosen = editor && editor.selectionEnd > editor.selectionStart
      ? sql.slice(editor.selectionStart, editor.selectionEnd) : sql;
    if (isSql && !chosen.trim()) return;
    onError(null);
    setBusy(true);
    setResult(null);
    setResultType(null);
    setInfo(null);
    const startedAt = Date.now();
    const displayText = isSql ? chosen.trim() : isRedis ? redisCmd.trim() : `mongo ${mongoOp} ${mongoCollection.trim()}`;
    let ok = false;
    let attempted = false;
    try {
      let value;
      if (isSql) {
        const trimmed = chosen.trim();
        if (!trimmed) return;
        if (isReadSql(trimmed)) {
          const id = connection.type === "sqlite" ? undefined : globalThis.crypto.randomUUID?.() ?? globalThis.crypto.getRandomValues(new Uint32Array(4)).join("-");
          setQueryId(id);
          attempted = true;
          value = await api.dbQuery(connection.dbConnectionId, trimmed, undefined, id);
          setResult({ columns: value.columns, rows: value.rows });
          setResultType("table");
          setInfo(t(`${value.rowCount} 行${value.truncated ? t("（已截断 200 行）") : ""} · ${Date.now() - startedAt}ms`));
        } else {
          attempted = true;
          try {
            value = await api.dbExecute(connection.dbConnectionId, trimmed);
          } catch (error) {
            if (error.code !== "db-confirm") throw error;
            const target = [connection.environment, connection.host, connection.database, connection.username].filter(Boolean).join(" · ");
            if (!window.confirm([t("可能修改或删除整表数据。确认执行以下 SQL？"), target, trimmed].join("\n\n"))) { attempted = false; return; }
            value = await api.dbExecute(connection.dbConnectionId, trimmed, undefined, true);
          }
          setResult({ affectedRows: value.affectedRows, insertId: value.insertId });
          setResultType("text");
          setInfo(t(`影响 ${value.affectedRows} 行${value.insertId !== undefined ? ` · insertId=${value.insertId}` : ""} · ${Date.now() - startedAt}ms`));
        }
      } else if (isRedis) {
        const trimmed = redisCmd.trim();
        if (!trimmed) return;
        const parts = trimmed.split(/\s+/);
        attempted = true;
        value = await api.dbRun(connection.dbConnectionId, { command: parts[0], args: parts.slice(1) });
        setResult(value.result);
        setResultType(typeof value.result === "string" ? "text" : "json");
        setInfo(`${Date.now() - startedAt}ms`);
      } else if (isMongo) {
        if (!mongoCollection.trim()) { onError(t("请填写 collection")); return; }
        let filter;
        try { filter = JSON.parse(mongoFilter || "{}"); }
        catch { onError(t("filter 不是合法 JSON")); return; }
        attempted = true;
        value = await api.dbRun(connection.dbConnectionId, {
          collection: mongoCollection.trim(),
          operation: mongoOp,
          filter
        });
        setResult(value.result);
        setResultType("json");
        setInfo(`${Date.now() - startedAt}ms`);
      }
      ok = true;
    } catch (err) {
      onError(err?.message ?? String(err));
    } finally {
      if (attempted && displayText) pushHistory({ sql: displayText, at: startedAt, ok });
      setQueryId(null);
      setBusy(false);
      if (attempted && (connection.once || connection.expiresAt)) refresh(true);
    }
  }, [api, connection, busy, previewTable, refresh, isSql, isRedis, isMongo, sql, redisCmd, mongoCollection, mongoOp, mongoFilter, onError, pushHistory]);

  const clear = () => {
    setResult(null);
    setResultType(null);
    setInfo(null);
  };

  const previewOffset = previewData?.offset ?? 0;
  const previewCanPrev = previewData && previewOffset > 0 && !previewBusy;
  const previewCanNext = previewData && previewData.rowCount >= PREVIEW_PAGE_SIZE && !previewBusy;

  /** Host-side export: the file lands on the SSH server that tunnels this DB. */
  const exportToServer = async () => {
    const target = globalThis.prompt?.(t("导出到服务器上的哪个路径？（留空使用默认的 /tmp/dsh-export-*.csv）"), "");
    if (target === null || target === undefined) return;
    setExportBusy(true);
    try {
      const value = await api.dbExport(connection.dbConnectionId, sql.trim(), {
        format: "csv",
        ...(target.trim() === "" ? {} : { path: target.trim() })
      });
      onError?.(null);
      window.alert(t(`已导出 ${value.rows} 行到服务器文件：\n${value.path}\n\n可在右侧 SSH 面板的 SFTP 中下载。`));
    } catch (err) {
      onError?.(err?.message ?? String(err));
    } finally {
      setExportBusy(false);
    }
  };

  return (
    <div style={{ ...dbStyles.queryPane, minWidth: 0, overflowY: "auto" }}
      onSelect={() => { const el = editorRef.current; setSelection(!!el && el.selectionEnd > el.selectionStart); }}
      onKeyDown={e => {
        if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !previewTable) {
          e.preventDefault(); e.stopPropagation(); run();
        }
      }}>
      <div style={dbStyles.queryHeader}>
        <span style={{ ...dbStyles.typeDot, background: typeColor(connection.type) }} />
        <span style={dbStyles.queryConnName}>{connection.name}</span>
        <span style={dbStyles.queryConnMeta}>{typeLabel(connection.type)} · {connection.type === "sqlite" ? (connection.database ?? "") : `${connection.host}:${connection.port}`}</span>
      </div>

      {/* Table preview mode: pagination bar instead of the SQL editor. */}
      {previewTable ? (
        <div style={dbStyles.previewBar}>
          <button onClick={onClearPreview} style={dbStyles.btnSecondary} title={t("返回 SQL 编辑")}>← SQL</button>
          <span style={dbStyles.previewTable}>{previewTable}</span>
          {previewData?.estimatedTotal != null && <span style={dbStyles.previewEst}>{t(`约 ${previewData.estimatedTotal} 行`)}</span>}
          <button onClick={toggleStructure} style={dbStyles.btnSecondary} disabled={previewBusy}>
            {showStructure ? t("隐藏结构") : t("结构")}
          </button>
          <div style={{ flex: 1 }} />
          <button disabled={!previewCanPrev} onClick={() => loadPreview(previewTable, Math.max(0, previewOffset - PREVIEW_PAGE_SIZE))} style={dbStyles.btnSecondary}>{t("上一页")}</button>
          <span style={dbStyles.previewPage}>{previewBusy ? t("加载中…") : previewData ? t(`第 ${Math.floor(previewOffset / PREVIEW_PAGE_SIZE) + 1} 页 · ${previewData.rowCount} 行`) : "…"}</span>
          <button disabled={!previewCanNext} onClick={() => loadPreview(previewTable, previewOffset + PREVIEW_PAGE_SIZE)} style={dbStyles.btnSecondary}>{t("下一页")}</button>
          <button
            disabled={previewBusy || !(previewData?.rows?.length > 0)}
            onClick={() => downloadCsv(`${previewTable}-${new Date().toISOString().slice(0, 10)}.csv`, previewData.columns, previewData.rows)}
            style={dbStyles.btnSecondary}
            title={t("导出当前页为 CSV")}
          >CSV</button>
        </div>
      ) : (
        <>
          {/* Editor area — type-specific */}
          {isSql && (
            <SqlEditor editorRef={editorRef} value={sql} set={setSql} tables={tables} favorites={favorites} save={save} />
          )}

          {isRedis && (
            <input
              value={redisCmd}
              onChange={(e) => setRedisCmd(e.target.value)}
              placeholder="GET mykey  ·  KEYS *  ·  HGETALL hash"
              style={dbStyles.cmdInput}
              spellCheck={false}
            />
          )}

          {isMongo && (
            <div style={dbStyles.mongoForm}>
              <div style={dbStyles.mongoRow}>
                <input value={mongoCollection} onChange={(e) => setMongoCollection(e.target.value)} placeholder={t("collection 名")} style={{ ...dbStyles.input, flex: 1 }} spellCheck={false} />
                <select value={mongoOp} onChange={(e) => setMongoOp(e.target.value)} style={{ ...dbStyles.input, flex: "none", width: 130 }}>
                  {MONGO_OPS.map((op) => <option key={op} value={op}>{op}</option>)}
                </select>
              </div>
              <textarea
                value={mongoFilter}
                onChange={(e) => setMongoFilter(e.target.value)}
                placeholder='{"status": "active"}'
                style={{ ...dbStyles.sqlEditor, minHeight: 48, fontFamily: "ui-monospace, monospace" }}
                spellCheck={false}
              />
            </div>
          )}

          <div style={dbStyles.queryActions}>
            <button onClick={run} disabled={busy} style={dbStyles.btnPrimary}>
              {busy ? t("执行中…") : selection && isSql ? t("执行选中") : t("执行")}
              <span style={dbStyles.shortcutHint}>⌘↵</span>
            </button>
            {queryId && <button style={dbStyles.btnSecondary} onClick={cancel}>{t("停止查询")}</button>}
            {isSql && connection.type === "sqlite" && <small>{t("SQLite 同步查询不可中断")}</small>}
            <button onClick={clear} style={dbStyles.btnSecondary}>{t("清除")}</button>
            {resultType === "table" && result?.rows?.length > 0 && (
              <>
                <button onClick={() => downloadCsv(`query-${new Date().toISOString().slice(0, 10)}.csv`, result.columns, result.rows)} style={dbStyles.btnSecondary} title={t("导出结果为 CSV")}>{t("导出 CSV")}</button>
                <button onClick={() => downloadJson(`query-${new Date().toISOString().slice(0, 10)}.json`, result.columns, result.rows)} style={dbStyles.btnSecondary} title={t("导出结果为 JSON")}>{t("导出 JSON")}</button>
              </>
            )}
            {isSql && connection.sshConnectionId && (
              <button
                onClick={exportToServer}
                disabled={exportBusy || !sql.trim()}
                style={dbStyles.btnSecondary}
                title={t("把当前 SQL 的结果写成服务器上的文件（可用右侧 SSH 面板的 SFTP 下载）")}
              >{exportBusy ? t("导出中…") : t("导出到服务器")}</button>
            )}
            {history.length > 0 && (
              <select
                style={dbStyles.historySelect}
                value=""
                title={t("查询历史（本连接最近 50 条）")}
                onChange={(e) => {
                  const entry = history[Number(e.target.value)];
                  if (!entry || entry.masked) return;
                  if (isSql) setSql(entry.sql);
                  else if (isRedis) setRedisCmd(entry.sql);
                }}
              >
                <option value="">{t(`历史 (${history.length})`)}</option>
                {history.map((h, i) => (
                  <option key={i} value={i} disabled={h.masked}>{h.ok ? "✓" : "✗"} {h.sql.length > 60 ? `${h.sql.slice(0, 60)}…` : h.sql}</option>
                ))}
              </select>
            )}
            {info && <span style={dbStyles.infoText}>{info}</span>}
          </div>
        </>
      )}

      {/* Result area */}
      <div style={dbStyles.resultArea}>
        {previewTable && showStructure && structure ? (
          <pre style={dbStyles.jsonResult}>{formatStructure(structure, connection.type)}</pre>
        ) : previewTable && previewData ? (
          <ResultTable columns={previewData.columns ?? []} rows={previewData.rows ?? []} />
        ) : !previewTable && resultType === "table" && result.columns ? (
          <ResultTable columns={result.columns} rows={result.rows} />
        ) : !previewTable && resultType === "json" ? (
          <pre style={dbStyles.jsonResult}>{JSON.stringify(result, null, 2)}</pre>
        ) : !previewTable && resultType === "text" ? (
          <pre style={dbStyles.textResult}>{typeof result === "string" ? result : JSON.stringify(result, null, 2)}</pre>
        ) : !previewTable && !resultType && !busy ? (
          <div style={dbStyles.resultEmpty}>{t("按「执行」或 ⌘↵ 运行；点左侧表名可预览数据")}</div>
        ) : null}
      </div>
    </div>
  );
}

function ResultTable({ columns, rows }) {
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState(null);
  const [notice, setNotice] = useState("");
  const text = v => v == null ? "NULL" : typeof v === "object" ? JSON.stringify(v) : String(v);
  const visible = rows.filter(row => !search || columns.some(c => text(row[c]).toLowerCase().includes(search.toLowerCase())));
  if (sort) visible.sort((a,b) => {
    const x = a[sort.key], y = b[sort.key];
    return sort.dir * (typeof x === "number" && typeof y === "number" ? x - y : text(x).localeCompare(text(y), undefined, { numeric: true }));
  });
  const copy = async value => {
    try { await navigator.clipboard.writeText(value); setNotice(t("已复制")); }
    catch { setNotice(t("复制失败")); }
  };
  if (!columns.length) return <div style={dbStyles.resultEmpty}>{t("(无列信息)")}</div>;
  return <div style={{ height: "100%", display: "flex", flexDirection: "column" }}>
    <div style={{ display: "flex", alignItems: "center", gap: 6, padding: 4, fontSize: 11 }}>
      <input style={{ minWidth: 0, flex: 1 }} placeholder={t("搜索当前结果")} value={search} onChange={e => setSearch(e.target.value)} />
      {visible.length}/{rows.length}
      <button style={dbStyles.btnSecondary} onClick={() => copy([columns, ...visible.map(r => columns.map(c => text(r[c])))].map(r => r.join("\t")).join("\n"))}>{t("复制结果")}</button>
      {notice}
    </div>
    <div style={dbStyles.tableWrap}>
      <table style={dbStyles.table}>
        <thead><tr>{columns.map((c,i) => <th key={i} style={dbStyles.th}>
          <button style={{ background: "none", color: "inherit", border: 0, cursor: "pointer" }} onClick={() => setSort({ key: c, dir: sort?.key === c ? -sort.dir : 1 })}>
            {c} {sort?.key === c ? sort.dir > 0 ? "↑" : "↓" : "↕"}
          </button>
        </th>)}</tr></thead>
        <tbody>{!visible.length ? <tr><td colSpan={columns.length} style={dbStyles.emptyCell}>{t("(空结果集)")}</td></tr> :
          visible.map((row,i) => <tr key={i}>{columns.map((c,j) =>
            <td key={j} style={dbStyles.td} title={t("双击复制")} onDoubleClick={() => copy(text(row[c]))}>{text(row[c])}</td>)}</tr>)}
        </tbody>
      </table>
    </div>
  </div>;
}
