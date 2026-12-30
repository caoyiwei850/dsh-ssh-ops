import { randomUUID } from "node:crypto";
import { auditSql, isSingleStatement, needsWriteConfirmation } from "../db-safety.js";
import { failResult } from "../envelope.js";
import { currentToolConversationId, inToolCall } from "../tools/conversation.js";

const redisReads = new Set("GET MGET EXISTS TYPE TTL PTTL STRLEN GETRANGE HGET HMGET HGETALL HEXISTS HKEYS HLEN HVALS LLEN LRANGE LINDEX SCARD SMEMBERS SISMEMBER ZCARD ZRANGE ZSCORE SCAN HSCAN SSCAN ZSCAN DBSIZE PING INFO".split(" "));
const mongoReads = new Set(["find", "findOne", "countDocuments"]);
const mongoActions = new Set([...mongoReads, "insertOne", "updateOne", "deleteOne"]);
const redisActions = new Set([...redisReads, ..."SET MSET DEL HSET HDEL EXPIRE INCR DECR LPUSH RPUSH SADD ZADD FLUSHALL FLUSHDB".split(" ")]);
function commandLabel(record, request) {
  if (record?.type === "redis") {
    const verb = request.command?.toUpperCase();
    return redisActions.has(verb) ? verb : "Redis";
  }
  return mongoActions.has(request.operation) ? request.operation : "MongoDB";
}

const writes = new Set(["execute", "dbTxBegin", "dbTxExecute", "dbTxCommit"]);

function isWrite(action, record, request) {
  if (action !== "run") return writes.has(action);
  if (record?.type === "redis") return !redisReads.has(request.command?.toUpperCase());
  return !mongoReads.has(request.operation);
}

export function expireGrant(record) {
  if (record?.expiresAt && record.expiresAt <= Date.now()) {
    record.readOnly = true;
    record.expiresAt = undefined;
  }
}

function authorize(action, record, request, writing, boundId, source) {
  if (source === "AI" && boundId && record?.id !== boundId && action !== "dbTxRollback") {
    return failResult("db-bound", "This chat is bound to " + boundId + ". Ask the operator to change the binding if disconnected.");
  }
  if (!writing) return;
  expireGrant(record);
  if (record.readOnly) return failResult("db-read-only", "Read-only connection. Only the operator can enable writes in the database panel.");
  if (record.once && action === "execute" && !isSingleStatement(request.sql)) {
    return failResult("db-once-batch", "One write requires a single SQL statement.");
  }
  if (record.once && action.startsWith("dbTx")) {
    return failResult("db-once-tx", "One write does not cover a transaction. Select a timed grant.");
  }
  if ((action === "execute" || action === "dbTxExecute") && needsWriteConfirmation(request.sql)
    && !(source === "UI" && action === "execute" && request.confirmed === true)) {
    return failResult("db-confirm", "Potential bulk write. Operator confirmation in the SQL editor required. Do not retry.");
  }
  // Reserve the grant synchronously, before the driver can yield to another call.
  if (record.once) {
    record.once = false;
    record.grantWatchers?.forEach(wake => wake());
    record.readOnly = true;
  }
}

export async function monitorDb(service, action, request, invoke) {
  const ops = service.dbOps;
  const conversation = currentToolConversationId() ?? request.conversationId ?? "";
  const boundId = service.dbBindings?.get(conversation);
  const id = action === "unbind" ? boundId : action.startsWith("dbTx") && action !== "dbTxBegin"
    ? ops.dbTransactions?.get(request.txId)?.dbId : request.dbConnectionId;
  let record = ops.dbConnections?.get(id);
  const source = inToolCall() ? "AI" : "UI";
  const at = Date.now();
  const writing = record && isWrite(action, record, request);
  if (writing) record.busyWrites = (record.busyWrites ?? 0) + 1;
  let result;
  try {
    result = authorize(action, record, request, writing, boundId, source) ?? await invoke();
    if (action === "connect" && result.ok) record = ops.dbConnections?.get(result.value.dbConnectionId);
    return result;
  } finally {
    if (writing) record.busyWrites--;
    const now = Date.now();
    if (record && result?.error?.code !== "db-bound") {
      record.lastUsedAt = new Date(now).toISOString();
      if (conversation) (record.activity ??= new Map()).set(conversation, record.lastUsedAt);
    }
    if (service.auditStore) {
      const config = record?.config ?? request;
      const error = result?.ok ? "" : result?.error?.code ?? "db-error";
      const value = result?.value;
      try {
        await service.auditStore.add({
          environment: record?.environment ?? request.environment ?? "none",
          transaction: request.txId ?? value?.txId ?? "",
          at, duration: now - at, source, conversation,
          connection: record?.id ?? id ?? "",
          target: [record?.type ?? request.type, config.host, config.port, config.database, config.username, config.sshConnectionId].filter(Boolean).join(" · ").slice(0, 512),
          action: action === "mode" ? (request.readOnly ? "readOnly" : "readWrite/" + (request.duration ?? "session")) : action,
          sql: action === "run" ? commandLabel(record, request) : auditSql(request.sql),
          status: value?.quarantined ? "quarantined" : !error ? "ok" :
            ["db-bound", "db-once-batch", "db-confirm", "db-once-tx", "db-read-only", "unsafe-sql", "readonly-sql"].includes(error) ? "blocked" : "failed",
          rows: value?.affectedRows ?? value?.rowCount ?? (typeof value?.rows === "number" ? value.rows : null), error
        });
      } catch {
        // Never turn an already committed change into a retryable failure.
        console.warn("[ssh-ops] Database audit event could not be stored");
      }
    }
  }
}

export class DbAudit {
  constructor(domain) {
    this.events = domain.table("events");
    this.settings = domain.table("settings");
    this.days = this.settings.get("retention")?.days ?? 30;
    this.pending = Promise.resolve();
    const sweep = () => this.list().catch(() => console.warn("[ssh-ops] Database audit cleanup failed"));
    sweep();
    this.timer = setInterval(sweep, 3600000);
    this.timer.unref?.();
  }

  stop() { clearInterval(this.timer); }

  enqueue(task) {
    const result = this.pending.then(task);
    this.pending = result.catch(() => {});
    return result;
  }

  async trim() {
    const cutoff = Date.now() - this.days * 86400000;
    const entries = [...this.events.entries()].sort((a, b) => b[1].at - a[1].at);
    while (entries.length > 1000 || entries.at(-1)?.[1].at < cutoff) {
      await this.events.delete(entries.pop()[0]);
    }
    return entries.map(([eventId, event]) => ({ ...event, eventId }));
  }

  add(event) {
    return this.enqueue(async () => {
      await this.events.put(randomUUID(), event);
      await this.trim();
    });
  }

  list(days) {
    return this.enqueue(async () => {
      if (days !== undefined) {
        await this.settings.put("retention", { days });
        this.days = days;
      }
      return { days: this.days, entries: await this.trim() };
    });
  }
}
