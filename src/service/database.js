/**
 * Database RPC facade over DbOpsManager plus saved database profiles.
 *
 * Methods of SshOpsService, installed onto its prototype by applyMixins()
 * in src/index.js; `this` is always the live service instance.
 */
import { randomUUID, createHash } from "node:crypto";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { fail, failResult } from "../envelope.js";
import { DbOpsManager } from "../db-ops.js";
import { defaultDbPort } from "../db-drivers.js";
import { dbProfileCredentialRefs } from "./shared.js";

import { monitorDb, expireGrant } from "./db-audit.js";
import { currentToolConversationId, inToolCall } from "../tools/conversation.js";

function scopeKey(conversationId, connectionId, requestId) {
  return JSON.stringify([conversationId ?? null, connectionId, requestId]);
}

function sshStorageId(ssh) {
  if (!ssh?.host) return undefined;
  return createHash("sha256").update(JSON.stringify([
    ssh.host.toLowerCase(), ssh.port, ssh.username, ssh.jumpOverride ?? null
  ])).digest("hex");
}

export class DatabaseMethods {
  async dbTest(request) {
    if (inToolCall()) return failResult("manual-only", "Manual operation required");
    const probe = new DbOpsManager(this);
    try {
      let password = request.password;
      if (!password && request.dbProfileId) {
        const old = this.requireDbProfileTable().get(request.dbProfileId);
        if (!old) return failResult("no-db-profile", "Profile missing");
        const same = old.type === request.type && old.host === (request.host ?? "") &&
          old.port === (request.port ?? defaultDbPort(request.type)) &&
          old.sshProfileId === (request.sshProfileId || null) && old.ssl === request.ssl &&
          old.username === (request.username || null) && old.database === (request.database || null);
        const ref = credentialRef(dbProfileCredentialRefs(request.dbProfileId).password);
        if (!same && (await this.ctx.credentials.describe(ref)).configured) {
          return failResult("db-password", "Target changed. Re-enter the password to test.");
        }
        if (same) password = (await this.ctx.credentials.resolve(ref))?.value;
      }
      let sshConnectionId;
      if (request.sshProfileId && request.type !== "sqlite") {
        sshConnectionId = [...this.connections.values()].find(c => c.profileId === request.sshProfileId)?.id;
        if (!sshConnectionId) {
          const ssh = await this.profileConnect({ profileId: request.sshProfileId });
          if (!ssh.ok) return ssh;
          sshConnectionId = ssh.value.connectionId;
        }
      }
      const result = await probe.connect({ ...request, sshConnectionId, password, probeOnly: true, readOnly: true });
      if (!result.ok) return result;
      const { dbConnectionId } = result.value;
      let check;
      if (request.type === "redis") check = await probe.run({ dbConnectionId, command: "DBSIZE" });
      else if (request.type === "mongodb") {
        const record = probe.getRecord(dbConnectionId);
        await record.client.db(request.database).listCollections({}, { nameOnly: true, timeoutMS: 10000 }).next();
      } else check = await probe.listTables({ dbConnectionId });
      if (check && !check.ok) return check;
      return { ok: true, value: { probe: request.type === "redis" ? "DBSIZE" : "metadata", tunnel: !!sshConnectionId } };
    } catch (error) {
      return failResult("db-test", error.message);
    } finally { await probe.closeAll(); }
  }

  async dbCancel({ requestId, dbConnectionId, conversationId }) {
    const active = this.dbQueries?.get(scopeKey(conversationId, dbConnectionId, requestId));
    if (inToolCall() || !active) {
      return { ok: true, value: { cancelled: false } };
    }
    active.abort();
    return { ok: true, value: { cancelled: true } };
  }

  async dbBind(request) {
    if (inToolCall()) return failResult("manual-only", "Manual operation required");
    const { conversationId, dbConnectionId } = request;
    if (!conversationId) return failResult("no-conversation", "Missing conversation");
    return monitorDb(this, dbConnectionId ? "bind" : "unbind", request, () => {
      this.dbBindings ??= new Map();
      if (dbConnectionId) {
        if (!this.dbOps.dbConnections.has(dbConnectionId)) return failResult("no-db-connection", "Connection closed");
        this.dbBindings.set(conversationId, dbConnectionId);
      } else this.dbBindings.delete(conversationId);
      return { ok: true, value: { boundId: dbConnectionId } };
    });
  }

  async dbSetMode(request) {
    if (inToolCall()) return failResult("manual-only", "Manual operation required");
    return monitorDb(this, "mode", request, () => {
      const record = this.dbOps.dbConnections.get(request.dbConnectionId);
      if (!record) return failResult("no-db-connection", "Connection closed");
      if (record.busyWrites || [...this.dbOps.dbTransactions.values()].some(tx => tx.dbId === record.id)) {
        return failResult("db-busy", "Finish pending writes and transactions first");
      }
      record.grantWatchers?.forEach(wake => wake());
      record.readOnly = request.readOnly;
      record.once = !request.readOnly && request.duration === "once";
      record.expiresAt = !request.readOnly && ["5", "30"].includes(request.duration)
        ? Date.now() + Number(request.duration) * 60000 : undefined;
      return { ok: true, value: { readOnly: record.readOnly } };
    });
  }

  async dbAudit({ days }) {
    if (inToolCall()) return failResult("manual-only", "Manual operation required");
    try {
      return { ok: true, value: await this.auditStore.list(days) };
    } catch {
      return failResult("audit-storage", "Database log unavailable");
    }
  }

  // ── Database ops (proxied to DbOpsManager) ─────────────────────────────────

  async dbConnect(request) {
    if (inToolCall()) request = { ...request, readOnly: true };
    return monitorDb(this, "connect", request, () => this.dbOps.connect(request));
  }

  async dbListConnections(request) {
    const id = currentToolConversationId() ?? request?.conversationId;
    const key = request?.watchId && scopeKey(id, "watch", request.watchId);
    if (key) this.dbWatches?.get(key)?.();
    if (request?.watchOnce?.length && !request.signal?.aborted) {
      const records = request.watchOnce.map(connectionId => this.dbOps.dbConnections.get(connectionId));
      if (records.every(r => r?.once)) {
        await new Promise(resolve => {
          const wake = () => {
            clearTimeout(timer);
            request.signal?.removeEventListener("abort", wake);
            if (key) this.dbWatches.delete(key);
            for (const r of records) r.grantWatchers.delete(wake);
            resolve();
          };
          const timer = setTimeout(wake, 4500);
          if (key) (this.dbWatches ??= new Map()).set(key, wake);
          request.signal?.addEventListener("abort", wake, { once: true });
          for (const r of records) (r.grantWatchers ??= new Set()).add(wake);
        });
      }
    }
    const boundId = this.dbBindings?.get(id);
    const connections = this.dbOps.list().value.connections.map(item => {
      const record = this.dbOps.dbConnections.get(item.dbConnectionId);
      expireGrant(record);
      const transactions = [...this.dbOps.dbTransactions.values()].filter(tx => tx.dbId === record.id).map(tx => tx.txId);
      const ssh = !inToolCall() && this.connections?.get(item.sshConnectionId);
      if (ssh?.host && !ssh.profileId) record.sshStorageId ??= sshStorageId(ssh);
      const last = record.activity?.get(id) ?? record.lastUsedAt;
      return {
        ...item,
        ...(transactions.length ? { transactions } : {}),
        ...(ssh?.profileId ? { sshProfileId: ssh.profileId } : !inToolCall() && record.sshStorageId ? { sshStorageId: record.sshStorageId } : {}),
        environment: record.environment ?? "none",
        bound: boundId === item.dbConnectionId,
        ...(record.once ? { once: true } : {}),
        ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
        readOnly: !!record.readOnly,
        currentConversation: !!id && !!record.activity?.has(id),
        ...(last ? { lastUsedAt: last } : {})
      };
    });
    return { ok: true, value: { connections, ...(boundId ? { boundId } : {}) } };
  }

  async dbQuery(request) {
    if (!request.requestId) return monitorDb(this, "query", request, () => this.dbOps.query(request));
    this.dbQueries ??= new Map();
    const key = scopeKey(request.conversationId, request.dbConnectionId, request.requestId);
    if (this.dbQueries.has(key)) return failResult("db-busy", "Duplicate request");
    const controller = new AbortController();
    this.dbQueries.set(key, controller);
    try {
      return await monitorDb(this, "query", request, async () => {
        const result = await this.dbOps.query({ ...request, signal: controller.signal });
        return controller.signal.aborted && !result.ok ? failResult("db-cancelled", "Query cancelled") : result;
      });
    } finally { this.dbQueries.delete(key); }
  }

  async dbExecute(request) {
    return monitorDb(this, "execute", request, () => this.dbOps.execute(request));
  }

  async dbExport(request) {
    return monitorDb(this, "exportRows", request, () => this.dbOps.exportRows(request));
  }

  async dbListTables(request) {
    return monitorDb(this, "listTables", request, () => this.dbOps.listTables(request));
  }

  async dbDescribeTable(request) {
    return monitorDb(this, "describeTable", request, () => this.dbOps.describeTable(request));
  }

  async dbRun(request) {
    return monitorDb(this, "run", request, () => this.dbOps.run(request));
  }

  async dbDisconnect(request) {
    return monitorDb(this, "disconnect", request, () => this.dbOps.disconnect(request));
  }

  async dbPreview(request) {
    return monitorDb(this, "preview", request, () => this.dbOps.preview(request));
  }

  async dbExplain(request) {
    return monitorDb(this, "explain", request, () => this.dbOps.explain(request));
  }

  async dbTxBegin(request) {
    return monitorDb(this, "dbTxBegin", request, () => this.dbOps.dbTxBegin(request));
  }

  async dbTxExecute(request) {
    return monitorDb(this, "dbTxExecute", request, () => this.dbOps.dbTxExecute(request));
  }

  async dbTxCommit(request) {
    return monitorDb(this, "dbTxCommit", request, () => this.dbOps.dbTxCommit(request));
  }

  async dbTxRollback(request) {
    return monitorDb(this, "dbTxRollback", request, () => this.dbOps.dbTxRollback(request));
  }

  // ── Database profile CRUD (durable connections) ────────────────────────────

  requireDbProfileTable() {
    if (this.dbProfileTable === null) throw new Error("DB profile storage is not ready");
    return this.dbProfileTable;
  }

  async dbProfilePublic(dbProfileId, record) {
    const refs = dbProfileCredentialRefs(dbProfileId);
    const cred = await this.ctx.credentials.describe(credentialRef(refs.password));
    const connected = [...this.dbOps.dbConnections.values()].some((c) => c.config.name === record.name);
    return {
      dbProfileId,
      environment: record.environment ?? "none",
      readOnly: record.readOnly ?? false,
      name: record.name,
      type: record.type,
      host: record.host,
      port: record.port,
      database: record.database,
      username: record.username,
      ssl: record.ssl,
      sshProfileId: record.sshProfileId,
      queryTimeoutMs: record.queryTimeoutMs ?? null,
      credentialConfigured: cred.configured,
      connected
    };
  }

  async dbProfileList() {
    try {
      const profiles = await Promise.all(
        [...this.requireDbProfileTable().entries()].map(async ([id, rec]) => await this.dbProfilePublic(id, rec))
      );
      profiles.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
      return { ok: true, value: { profiles } };
    } catch (error) {
      return { ok: false, error: fail("db-profile-list-failed", error.message) };
    }
  }

  async dbProfileSave(request) {
    try {
      const table = this.requireDbProfileTable();
      const dbProfileId = request.dbProfileId ?? randomUUID();
      const previous = table.get(dbProfileId);
      if (request.dbProfileId !== undefined && previous === undefined) {
        return { ok: false, error: fail("no-db-profile", `DB profile "${dbProfileId}" does not exist`) };
      }
      const now = new Date().toISOString();
      const record = {
        environment: request.environment ?? previous?.environment ?? "none",
        readOnly: request.readOnly ?? (previous ? previous.readOnly ?? false : true),
        name: request.name.trim(),
        type: request.type,
        // SQLite stores the file path in `database`; host/port stay empty so
        // the record shape (and every boot-time schema check) is unchanged.
        host: (request.host ?? "").trim(),
        port: request.port ?? defaultDbPort(request.type),
        database: request.database?.trim() || null,
        username: request.username?.trim() || null,
        ssl: request.ssl ?? "disabled",
        sshProfileId: request.sshProfileId || null,
        // Connect-time statement deadline (0 = unlimited, null = default);
        // omitted preserves the stored value for backwards-compatible callers.
        queryTimeoutMs: Object.hasOwn(request, "queryTimeoutMs") ? request.queryTimeoutMs : (previous?.queryTimeoutMs ?? null),
        createdAt: previous?.createdAt ?? now,
        updatedAt: now
      };
      await table.put(dbProfileId, record);
      // If a password was provided, store it as an encrypted credential.
      if (request.password !== undefined && request.password.length > 0) {
        const refs = dbProfileCredentialRefs(dbProfileId);
        await this.ctx.credentials.set(credentialRef(refs.password), request.password);
      }
      return {
        ok: true,
        value: {
          profile: await this.dbProfilePublic(dbProfileId, record),
          credentialRefs: dbProfileCredentialRefs(dbProfileId)
        }
      };
    } catch (error) {
      return { ok: false, error: fail("db-profile-save-failed", error.message) };
    }
  }

  async dbProfileDelete(request) {
    try {
      const table = this.requireDbProfileTable();
      const record = table.get(request.dbProfileId);
      if (record === undefined) return { ok: true, value: { deleted: false } };
      const refs = dbProfileCredentialRefs(request.dbProfileId);
      await Promise.all(Object.values(refs).map(async (ref) => await this.ctx.credentials.unset(credentialRef(ref))));
      await table.delete(request.dbProfileId);
      return { ok: true, value: { deleted: true } };
    } catch (error) {
      return { ok: false, error: fail("db-profile-delete-failed", error.message) };
    }
  }

  async dbProfileConnect(request) {
    try {
      const record = this.requireDbProfileTable().get(request.dbProfileId);
      if (record === undefined) return { ok: false, error: fail("no-db-profile", `DB profile "${request.dbProfileId}" does not exist`) };
      const refs = dbProfileCredentialRefs(request.dbProfileId);
      const cred = await this.ctx.credentials.resolve(credentialRef(refs.password));
      // Resolve SSH tunnel: if sshProfileId is set, find a live SSH connection
      // for that profile, or connect it first.
      let sshConnectionId = undefined;
      if (record.sshProfileId) {
        const sshConn = [...this.connections.values()].find((c) => c.profileId === record.sshProfileId);
        if (sshConn) {
          sshConnectionId = sshConn.id;
        } else {
          // Auto-connect the SSH profile to establish the tunnel.
          const sshResult = await this.profileConnect({ profileId: record.sshProfileId });
          if (!sshResult.ok) return sshResult;
          sshConnectionId = sshResult.value.connectionId;
        }
      }
      const result = await this.dbConnect({
        conversationId: request.conversationId,
        environment: record.environment ?? "none",
        readOnly: record.readOnly ?? false,
        type: record.type,
        host: record.host,
        port: record.port,
        database: record.database ?? undefined,
        username: record.username ?? undefined,
        password: cred?.value,
        ssl: record.ssl,
        sshConnectionId,
        name: record.name,
        ...(record.queryTimeoutMs !== null && record.queryTimeoutMs !== undefined ? { queryTimeoutMs: record.queryTimeoutMs } : {})
      });
      if (!result.ok) return result;
      // Tag the db connection with the profile name for connected-status lookup.
      const dbRecord = this.dbOps.dbConnections.get(result.value.dbConnectionId);
      if (dbRecord) dbRecord.config.name = record.name;
      return result;
    } catch (error) {
      return { ok: false, error: fail("db-profile-connect-failed", error.message) };
    }
  }
}
