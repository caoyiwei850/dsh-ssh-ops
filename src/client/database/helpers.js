/** Database driver metadata, read-only SQL heuristics, and export/structure formatters. */
import { t } from "../../i18n/core.js";

export const DB_TYPES = [
  { value: "mysql", label: "MySQL", port: 3306, placeholder: "SELECT * FROM users LIMIT 10" },
  { value: "postgresql", label: "PostgreSQL", port: 5432, placeholder: "SELECT * FROM users LIMIT 10" },
  { value: "opengauss", label: "openGauss", port: 5432, placeholder: "SELECT * FROM users LIMIT 10" },
  { value: "sqlite", label: "SQLite", port: 0, file: true, placeholder: "SELECT * FROM users LIMIT 10" },
  { value: "clickhouse", label: "ClickHouse", port: 8123, placeholder: "SELECT * FROM system.tables LIMIT 10" },
  { value: "redis", label: "Redis", port: 6379, placeholder: "GET mykey" },
  { value: "mongodb", label: "MongoDB", port: 27017, placeholder: "" }
];

/** SQL-family drivers: they share the query/execute/table UI. */
export const SQL_TYPES = new Set(["mysql", "postgresql", "opengauss", "sqlite", "clickhouse"]);

export function isSqlDriver(type) {
  return SQL_TYPES.has(type);
}

export const MONGO_OPS = ["find", "findOne", "insertOne", "updateOne", "deleteOne", "countDocuments"];

export const READ_PREFIXES = /^(SELECT|SHOW|DESCRIBE|DESC|EXPLAIN|WITH)\b/i;

export function isReadSql(sql) {
  return READ_PREFIXES.test(sql.trim());
}

export function typeMeta(type) {
  return DB_TYPES.find((entry) => entry.value === type) ?? DB_TYPES[0];
}

export function typeColor(type) {
  switch (type) {
    case "mysql": return "#4479A1";
    case "postgresql": return "#4169E1";
    case "opengauss": return "#005BAC";
    case "sqlite": return "#003B57";
    case "clickhouse": return "#FFCC01";
    case "redis": return "#DC382D";
    case "mongodb": return "#47A248";
    default: return "#8b93a1";
  }
}

export function typeLabel(type) {
  return typeMeta(type).label;
}

export function csvField(value) {
  const s = value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Client-side JSON download of the current result set. */
export function downloadJson(fileName, columns, rows) {
  const projected = (rows ?? []).map((row) => {
    const item = {};
    for (const column of columns ?? []) item[column] = row?.[column] ?? null;
    return item;
  });
  const blob = new Blob([JSON.stringify(projected, null, 2)], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
}

export function downloadCsv(fileName, columns, rows) {
  if (!columns?.length) return;
  const lines = [columns.map(csvField).join(",")];
  for (const row of rows ?? []) lines.push(columns.map((c) => csvField(row?.[c])).join(","));
  // \uFEFF BOM so Excel opens UTF-8 Chinese content correctly.
  const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
}

export function formatStructure(s, type) {
  const lines = [t(`${s.table} — ${s.columns?.length ?? 0} 列`)];
  for (const c of s.columns ?? []) {
    lines.push(`  ${c.name}  ${c.type}${c.nullable ? "" : " NOT NULL"}${c.default != null ? ` DEFAULT ${c.default}` : ""}${c.key ? " · " + c.key : ""}${c.comment ? " — " + c.comment : ""}`);
  }
  if (s.indexes?.length) {
    lines.push("indexes:");
    for (const i of s.indexes) {
      lines.push(`  ${i.unique ? "UNIQUE " : ""}${i.name}${i.columns?.length ? `(${i.columns.join(", ")})` : ""}${i.definition ? ` — ${i.definition}` : ""}`);
    }
  }
  if (s.foreignKeys?.length) {
    lines.push("foreign keys:");
    for (const f of s.foreignKeys) lines.push(`  ${f.column} → ${f.foreignTable}.${f.foreignColumn} (${f.name})`);
  }
  if (s.stats) {
    const bits = [];
    if (s.stats.estimatedRows != null) bits.push(`~${s.stats.estimatedRows} rows`);
    if (s.stats.dataBytes != null) bits.push(`data ${(s.stats.dataBytes / 1048576).toFixed(2)}MB`);
    if (s.stats.indexBytes != null) bits.push(`index ${(s.stats.indexBytes / 1048576).toFixed(2)}MB`);
    if (bits.length) lines.push(`stats: ${bits.join(", ")}`);
  }
  if (s.ddl) lines.push("", s.ddl);
  else if (["postgresql", "opengauss"].includes(type) && s.columns?.length) {
    const quote = name => '"' + name.replaceAll('"', '""') + '"';
    const columns = s.columns.map(c => "  " + quote(c.name) + " " + c.type +
      (c.default != null ? " DEFAULT " + c.default : "") + (c.nullable ? "" : " NOT NULL"));
    lines.push("", "-- " + t("字段定义草稿，不含完整约束"),
      "CREATE TABLE " + s.table.split(".").map(quote).join(".") + " (\n" + columns.join(",\n") + "\n);");
  }
  return lines.join("\n");
}
