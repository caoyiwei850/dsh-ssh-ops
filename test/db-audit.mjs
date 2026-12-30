import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseMethods } from "../src/service/database.js";
import { DbOpsManager } from "../src/db-ops.js";
import { DbAudit } from "../src/service/db-audit.js";
import { registerDbTools } from "../src/tools/db.js";
import { dbAuditResultSchema, dbListConnectionsResultSchema } from "../src/schemas.js";

// Node 20 has no built-in SQLite. Keep the driver-independent tests active.
const hasSqlite = await import("node:sqlite").then(() => true, error => {
  if (error.code !== "ERR_UNKNOWN_BUILTIN_MODULE") throw error;
  return false;
});
const sqliteTest = hasSqlite ? test : test.skip;

function fixture(t) {
  const service = new DatabaseMethods();
  service.dbOps = new DbOpsManager(service);
  const tables = {};
  const domain = { table(name) {
    const table = new Map();
    table.put = table.set;
    tables[name] = table;
    return table;
  } };
  service.auditStore = new DbAudit(domain);
  t.after(async () => { service.auditStore.stop(); await service.dbOps.closeAll(); });
  const tools = {};
  registerDbTools({ tools: { register(tool) { tools[tool.name] = tool; } } }, service);
  return { service, tools, tables };
}

sqliteTest("SQLite: agent creates a read-only connection, operator toggles it, logs span two chats", async t => {
  const { service, tools, tables } = fixture(t);
  const exec = { agent: { session: { id: "chat-1" } } };
  const { dbConnectionId } = await tools.db_connect.execute({ type: "sqlite", database: ":memory:", via_ssh: "no", readOnly: false }, exec);
  const input = { db_connection_id: dbConnectionId, sql: "CREATE TABLE demo (value TEXT)" };
  await assert.rejects(tools.db_execute.execute(input, exec), /Read-only/);
  const list = async conversationId => dbListConnectionsResultSchema.parse(await service.dbListConnections({ conversationId })).value.connections[0];
  assert.equal((await list("chat-1")).readOnly, true);
  assert.equal((await list("chat-1")).currentConversation, true);
  assert.equal((await list("chat-2")).currentConversation, false);
  const panel = { dbConnectionId, conversationId: "chat-2" };
  assert.ok((await service.dbSetMode({ ...panel, readOnly: false })).ok);
  await tools.db_execute.execute(input, exec);
  assert.ok((await service.dbExecute({ ...panel, sql: "INSERT INTO demo VALUES ('secret123') /* sensitive */" })).ok);
  assert.ok((await service.dbSetMode({ ...panel, readOnly: true })).ok);
  assert.equal((await service.dbExecute({ ...panel, sql: "DROP TABLE demo" })).error.code, "db-read-only");
  const rows = await service.dbQuery({ ...panel, sql: "SELECT * FROM demo" });
  assert.equal(rows.value.rows.length, 1);
  assert.equal((await list("chat-2")).currentConversation, true);
  const log = dbAuditResultSchema.parse(await service.dbAudit({})).value;
  assert.ok(log.entries.some(e => e.source === "AI" && e.status === "blocked" && e.conversation === "chat-1"));
  assert.ok(log.entries.some(e => e.source === "UI" && e.sql.startsWith("INSERT") && e.rows === 1));
  assert.doesNotMatch(JSON.stringify(log), /secret123|sensitive/);
  tables.events.set("expired", { ...log.entries[0], at: Date.now() - 2 * 86400000 });
  await service.dbAudit({ days: 1 });
  assert.equal(tables.events.has("expired"), false);
  assert.equal(tables.settings.get("retention").days, 1);
});

test("read-only Redis, MongoDB and transaction guards apply before dispatch", async t => {
  const { service } = fixture(t);
  const ops = service.dbOps;
  const record = { id: "c", type: "redis", readOnly: true, config: {} };
  ops.dbConnections.set("c", record);
  ops.run = async () => ({ ok: true, value: {} });
  const run = args => service.dbRun({ dbConnectionId: "c", ...args });
  assert.ok((await run({ command: "get" })).ok);
  assert.equal((await run({ command: "SET", operation: "find" })).error.code, "db-read-only");
  record.type = "mongodb";
  assert.ok((await run({ operation: "findOne" })).ok);
  assert.equal((await run({ operation: "deleteOne", command: "GET" })).error.code, "db-read-only");
  record.type = "mysql";
  assert.equal((await service.dbTxBegin({ dbConnectionId: "c" })).error.code, "db-read-only");
  ops.dbTransactions.set("tx", { dbId: "c" });
  assert.equal((await service.dbTxExecute({ txId: "tx", sql: "DELETE FROM demo" })).error.code, "db-read-only");
  assert.equal((await service.dbTxCommit({ txId: "tx" })).error.code, "db-read-only");
  assert.equal((await service.dbSetMode({ dbConnectionId: "c", readOnly: false })).error.code, "db-busy");
  ops.dbTransactions.clear();
  ops.dbConnections.clear();
});

sqliteTest("shared one-shot grants are atomic, expire before dispatch and never cover a transaction", async t => {
  const { service, tools } = fixture(t);
  const { dbConnectionId } = (await service.dbConnect({ type: "sqlite", database: ":memory:", environment: "production" })).value;
  const mode = duration => service.dbSetMode({ dbConnectionId, readOnly: false, duration });
  await mode("once");
  assert.equal((await service.dbTxBegin({ dbConnectionId })).error.code, "db-once-tx");
  assert.equal((await service.dbExecute({ dbConnectionId, sql: "CREATE TABLE a(x); CREATE TABLE b(y)" })).error.code, "db-once-batch");
  const sql = "CREATE TABLE sample (id INTEGER)";
  const [ai, manual] = await Promise.all([
    tools.db_execute.execute({ db_connection_id: dbConnectionId, sql }),
    service.dbExecute({ dbConnectionId, sql })
  ]);
  assert.equal(ai.affectedRows, 0);
  assert.equal(manual.error.code, "db-read-only");
  for (const duration of ["5", "30"]) {
    await mode(duration);
    const info = (await service.dbListConnections({})).value.connections[0];
    assert.equal(info.environment, "production");
    assert.ok(Math.abs(info.expiresAt - Date.now() - Number(duration) * 60000) < 2000);
    service.dbOps.dbConnections.get(dbConnectionId).expiresAt = Date.now() - 1;
    assert.equal((await service.dbExecute({ dbConnectionId, sql })).error.code, "db-read-only");
  }
});

sqliteTest("chat binding blocks wrong targets, new connections and transaction dispatch even after disconnect", async t => {
  const { service, tools } = fixture(t);
  const connect = async () => (await service.dbConnect({ type: "sqlite", database: ":memory:" })).value.dbConnectionId;
  const a = await connect(), b = await connect();
  const exec = { agent: { session: { id: "chat" } } };
  await service.dbBind({ conversationId: "chat", dbConnectionId: a });
  const query = { db_connection_id: b, sql: "SELECT 1" };
  await assert.rejects(tools.db_query.execute(query, exec), /bound/);
  await assert.rejects(tools.db_connect.execute({ type: "sqlite", database: ":memory:", via_ssh: "no" }, exec), /bound/);
  service.dbOps.dbTransactions.set("t", { dbId: b });
  await assert.rejects(tools.db_tx_commit.execute({ tx_id: "t" }, exec), /bound/);
  service.dbOps.dbTransactions.clear();
  assert.equal((await tools.db_query.execute(query, { agent: { session: { id: "other" } } })).rowCount, 1);
  assert.equal((await tools.db_list_connections.execute({}, exec)).boundId, a);
  await service.dbDisconnect({ dbConnectionId: a });
  await assert.rejects(tools.db_query.execute(query, exec), /bound/);
  await service.dbBind({ conversationId: "chat", dbConnectionId: null });
  assert.equal((await tools.db_query.execute(query, exec)).rowCount, 1);
});

sqliteTest("bulk mutation checks ignore quoted, commented and nested WHERE; AI cannot confirm", async t => {
  const { service, tools } = fixture(t);
  const { dbConnectionId } = (await service.dbConnect({ type: "sqlite", database: ":memory:", readOnly: false })).value;
  const run = (sql, confirmed = false) => service.dbExecute({ dbConnectionId, sql, confirmed });
  assert.ok((await run("CREATE TABLE items (v TEXT)")).ok);
  assert.ok((await run("INSERT INTO items VALUES ('keep')")).ok);
  for (const sql of ["UPDATE items SET v='WHERE'", "DELETE FROM items /* WHERE */",
    "UPDATE items SET v=(SELECT v FROM items WHERE v='keep')",
    "UPDATE items SET v='x' WHERE v='no'; DELETE FROM items"]) {
    assert.equal((await run(sql)).error.code, "db-confirm");
  }
  const blocked = await tools.db_execute.execute({ db_connection_id: dbConnectionId, sql: "DELETE FROM items", confirmed: true });
  assert.ok(blocked.blocked);
  assert.equal((await run("UPDATE items SET v='changed' WHERE v='keep'")).value.affectedRows, 1);
  assert.equal((await run("DELETE FROM items", true)).value.affectedRows, 1);
});

sqliteTest("isolated SQLite probe inspects metadata without creating files or exposing a live connection", async t => {
  const { service } = fixture(t);
  const input = { name: "test", type: "sqlite", database: ":memory:" };
  const check = await service.dbTest(input);
  assert.equal(check.ok, true, check.error?.message);
  assert.equal(service.dbOps.dbConnections.size, 0);
  const missing = await service.dbTest({ ...input, database: "/tmp/ops-missing-" + crypto.randomUUID() });
  assert.equal(missing.ok, false);
});

test("query abort belongs to one connection, chat and request; cleanup always runs", async t => {
  const { service } = fixture(t);
  service.dbOps.query = ({ signal }) => new Promise(resolve => {
    signal.addEventListener("abort", () => resolve({ ok: false, error: { code: "db-query-failed" } }));
  });
  const input = { conversationId: "a", dbConnectionId: "database", requestId: "select-123", sql: "SELECT 1" };
  const running = service.dbQuery(input);
  assert.equal((await service.dbCancel({ ...input, conversationId: "b" })).value.cancelled, false);
  assert.equal((await service.dbCancel(input)).value.cancelled, true);
  assert.equal((await running).error.code, "db-cancelled");
  assert.equal(service.dbQueries.size, 0);
});

sqliteTest("one-shot change notification and constant or broad predicates", async t => {
  const { service, tools } = fixture(t);
  const { dbConnectionId } = (await service.dbConnect({ type: "sqlite", database: ":memory:" })).value;
  await service.dbSetMode({ dbConnectionId, readOnly: false, duration: "once" });
  const changed = service.dbListConnections({ watchOnce: [dbConnectionId] });
  for (const predicate of ["1=1", "TRUE", "/*all*/ 2>1", "id=id", "id=1 OR 1=1", "id IN (1,2)", "id BETWEEN 0 AND 999", "id != 0", "id > 0", "id IS NOT NULL"]) {
    assert.equal((await service.dbExecute({ dbConnectionId, sql: "DELETE FROM x WHERE " + predicate })).error.code, "db-confirm");
  }
  await tools.db_execute.execute({ db_connection_id: dbConnectionId, sql: "CREATE TABLE x(id INTEGER)" });
  assert.equal((await changed).value.connections[0].readOnly, true);
});

sqliteTest("expired transaction remains visible and can be rolled back but cannot commit", async t => {
  const { service } = fixture(t);
  const { dbConnectionId } = (await service.dbConnect({ type: "sqlite", database: ":memory:" })).value;
  const ops = service.dbOps;
  const calls = [];
  const txId = "tx-expired";
  ops.dbTransactions.set(txId, { dbId: dbConnectionId, txId, handle: { kind: "mysql", conn: {
    async query(sql) { calls.push(sql); }, release() {}
  } } });
  Object.assign(ops.dbConnections.get(dbConnectionId), { readOnly: false, expiresAt: Date.now() - 1 });
  const info = (await service.dbListConnections({})).value.connections[0];
  assert.deepEqual(info.transactions, [txId]);
  assert.ok(info.readOnly);
  assert.equal((await service.dbTxCommit({ txId })).error.code, "db-read-only");
  assert.ok((await service.dbTxRollback({ txId })).ok);
  assert.deepEqual(calls, ["ROLLBACK"]);
});

sqliteTest("watch cleanup on cancellation, replacement, disconnect and transport loss", async t => {
  const { service } = fixture(t);
  for (const cause of ["abort", "empty", "disconnect", "loss"]) {
    const { dbConnectionId } = (await service.dbConnect({ type: "sqlite", database: ":memory:" })).value;
    await service.dbSetMode({ dbConnectionId, readOnly: false, duration: "once" });
    const record = service.dbOps.getRecord(dbConnectionId);
    const controller = new AbortController();
    const pending = service.dbListConnections({ watchId: cause, watchOnce: [dbConnectionId], signal: controller.signal });
    assert.equal(record.grantWatchers.size, 1);
    if (cause === "abort") controller.abort();
    if (cause === "empty") await service.dbListConnections({ watchId: cause, watchOnce: [] });
    if (cause === "disconnect") await service.dbDisconnect({ dbConnectionId });
    if (cause === "loss") {
      service.dbOps.handleDbTransportLoss(dbConnectionId, record.client, new Error("test"));
      record.client.close();
    }
    assert.equal(record.grantWatchers.size, 0);
    assert.equal(service.dbWatches.size, 0);
    await pending;
  }
});

sqliteTest("SQLite enforces query_only between writes and restores it after errors", async t => {
  const { service } = fixture(t);
  const { dbConnectionId } = (await service.dbConnect({ type: "sqlite", database: ":memory:" })).value;
  const db = service.dbOps.getRecord(dbConnectionId).client;
  const direct = () => db.exec("CREATE TABLE unexpected (x)");
  assert.throws(direct, /readonly/);
  for (const sql of ["CREATE TABLE sample (n)", "INSERT INTO missing VALUES (1)"]) {
    await service.dbSetMode({ dbConnectionId, readOnly: false, duration: "once" });
    const result = await service.dbExecute({ dbConnectionId, sql });
    assert.equal(result.ok, sql.startsWith("CREATE"));
    assert.throws(direct, /readonly/);
    assert.equal((await service.dbListConnections({})).value.connections[0].readOnly, true);
  }
});

sqliteTest("temporary SSH history identity survives reconnect; concurrent chats can reuse a query ID", async t => {
  const { service } = fixture(t);
  const { dbConnectionId } = (await service.dbConnect({ type: "sqlite", database: ":memory:" })).value;
  service.connections = new Map();
  const identity = async (id, host) => {
    service.connections.set(id, { host, port: 22, username: "reader" });
    const { dbConnectionId: temporary } = (await service.dbConnect({ type: "sqlite", database: ":memory:", sshConnectionId: id })).value;
    const item = (await service.dbListConnections({})).value.connections.find(c => c.dbConnectionId === temporary);
    await service.dbDisconnect({ dbConnectionId: temporary });
    return item.sshStorageId;
  };
  const key = await identity("one", "host-a");
  assert.ok(key);
  assert.equal(key, await identity("two", "host-a"));
  assert.notEqual(key, await identity("three", "host-b"));
  service.dbOps.query = ({ signal }) => new Promise(resolve => signal.addEventListener("abort", () => resolve({ ok: false })));
  const input = { dbConnectionId, requestId: "same", sql: "SELECT 1" };
  const a = service.dbQuery(input);
  const b = service.dbQuery({ ...input, conversationId: "other" });
  assert.equal(service.dbQueries.size, 2);
  await service.dbCancel(input);
  assert.equal((await a).error.code, "db-cancelled");
  assert.equal(service.dbQueries.size, 1);
  await service.dbCancel({ ...input, conversationId: "other" });
  assert.equal((await b).error.code, "db-cancelled");
});
