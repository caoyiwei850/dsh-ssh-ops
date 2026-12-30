/**
 * dsh-ssh-ops host half: a Typert Remote service named `sshOps` that manages
 * ssh2 connections and PTY shell sessions, streaming output to the browser
 * through long-poll reads. Also registers agent tools (ssh_connect, ssh_exec,
 * ...) so the main conversation can drive the same sessions the panel shows.
 */
import { STREAM_CHUNK_BYTES } from "./terminal-output.js";
import { noConnectionGuidance } from "./agent-connect.js";
import { Service } from "@deepseek-ai/cordis";
import { TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import { fail } from "./envelope.js";
import { DbOpsManager } from "./db-ops.js";
import { homedir } from "node:os";
import { join as joinPath } from "node:path";
import { TransferTasks } from "./transfer-tasks.js";
import { KnownHosts } from "./hostkey.js";
import { RemoteWorkspaceStore, remoteWorkspaceDomainSpec } from "./remote-workspace.js";
import { currentToolConversationId } from "./tools/conversation.js";
import { registerSshSessionTools } from "./tools/ssh-session.js";
import { registerSftpTools } from "./tools/sftp.js";
import { registerTunnelTools } from "./tools/tunnel.js";
import { registerBatchTools } from "./tools/batch.js";
import { registerDbTools } from "./tools/db.js";
import { registerSessionLogTools } from "./tools/session-log.js";
import { t, setLanguage } from "./i18n/core.js";
import {
  MAX_BUFFER_BYTES,
  STREAM_ATTACH_TAIL_BYTES,
  MAX_COMMAND_OUTPUT_BYTES,
  MAX_CAPTURE_BYTES,
  READ_TIMEOUT_MS,
  STREAM_HEARTBEAT_MS,
  STREAM_ROUTE_PREFIX,
  parseDbRows,
  parseDbToolRegistration
} from "./service/shared.js";
import {
  profileDomainSpec,
  credentialDomainSpec,
  dbAuditDomainSpec,
  dbProfileDomainSpec,
  knownHostDomainSpec,
  settingsDomainSpec,
  SETTINGS_ROW_ID,
  loadSettingsRecord
} from "./service/domains.js";
export { proxyDialTarget } from "./service/shared.js";
import { applyMixins } from "./service/mixin.js";
import { RemoteWorkspaceMethods, remoteWorkspacePromptOrder } from "./service/workspace.js";
import { ConnectionMethods } from "./service/connection.js";
import { ResourceMethods } from "./service/resources.js";
import { SettingsMethods } from "./service/settings.js";
import { TerminalMethods } from "./service/terminal.js";
import { BatchMethods } from "./service/batch.js";
import { DbAudit } from "./service/db-audit.js";
import { DatabaseMethods } from "./service/database.js";
import { ExecMethods } from "./service/exec.js";
import { SftpMethods } from "./service/sftp.js";
import { StreamRouteMethods } from "./service/stream-routes.js";
import { TunnelMethods } from "./service/tunnels.js";
import { SessionLogMethods } from "./service/session-logs.js";

// Public helpers and storage specs keep their historical import path.
export { LEGACY_VRP_ALGORITHMS, isKexMismatchError, normalizeTerminalEol } from "./service/shared.js";
export { profileDomainSpec, credentialDomainSpec, dbProfileDomainSpec, knownHostDomainSpec, settingsDomainSpec, normalizeDefaultUsername, loadSettingsRecord } from "./service/domains.js";

/**
 * SshOpsService: one cordis service (and Typert Remote) that owns all SSH
 * connections and their PTY shell sessions for the web profile.
 */
export class SshOpsService extends TypertRemoteService {
  /** Host-owned profiles and secrets never cross the agent tool boundary. */
  static inject = ["tools", "storageDomain", "credentials"];

  /** connectionId -> live connection record */
  connections = new Map();
  /** @type {Map<string, AbortController>} */
  dbQueries = new Map();
  /** @type {Map<string, string>} */
  dbBindings = new Map();
  /** @type {Map<string, () => void>} */
  dbWatches = new Map();
  /** sessionId -> live PTY shell session record */
  sessions = new Map();
  /** sessionId -> tombstoned exit records for late reads */
  exitedSessions = new Map();
  /**
   * callId -> operator approval voucher for one agent-originated dangerous
   * command. The tools/pre-execute gate asks through the host's approval
   * channel and records the grant here; the tool body consumes it exactly
   * once (and only for the same connection/command) to proceed past the
   * inner safety gate. TTL-bounded so an aborted execution cannot leak a
   * live grant. This replaced the 0.3.x confirmation-card queue: the ask
   * suspends the tool call itself, so nothing waits in a panel-side queue
   * anymore.
   */
  operatorApprovals = new Map();
  /** batchId -> operator-selected batch exec task awaiting selection/execution. */
  batchTasks = new Map();
  transferTasks = new TransferTasks({ journalPath: joinPath(homedir(), ".dsh", "ssh-ops-transfer-journal.json") });

  /** The connection currently represented by the right-side terminal panel. */
  activeConnectionId = null;
  /**
   * Agent auto-connect switch (issue #25): when true the agent may connect
   * saved SSH resources itself (ssh_connect_profile, and ssh_list shows the
   * saved resources). Persisted in ssh_ops_settings; default OFF.
   */
  agentAutoConnect = false;
  /**
   * Global default execution policy ("standard" | "custom" | "allowAll") and
   * the custom tier's released deny-list category keys. Persisted in
   * ssh_ops_settings; the default keeps the historical behavior where every
   * destructive pattern is held for the operator. Resource records may
   * override the tier per server; a session switch (execPolicySet) overrides
   * both in memory for one connection and never persists.
   */
  execPolicy = "standard";
  execPolicyAllow = [];
  execPolicyExact = [];
  /**
   * Last username the operator saved a server with; the panel prefills its
   * new-server form with it (issue #36 feedback — no manual knob). Persisted
   * in ssh_ops_settings on every profileSave; null falls back to "root".
   */
  defaultUsername = null;
  /**
   * Interface language last resolved from DSH's own Settings → Language by
   * the browser half ("zh" | "en"), or null before the first write-back.
   * There is no manual language switch: the plugin always follows the host,
   * and this stored value lets the host half (agent-visible messages) speak
   * the same language from the first message built after boot.
   */
  language = null;
  /**
   * Whether the plugin follows DSH's own Settings → Language ("true", the
   * default) or is pinned to the stored `language` value ("false", operator
   * edit of ssh_ops_settings.json). When false the host language is neither
   * followed nor written back by the browser half.
   */
  autoApplySystemLanguage = true;
  profileTable = null;
  groupTable = null;
  credentialTable = null;
  /** known_hosts table (host:port → fingerprint record); null until [Service.init]. */
  knownHostTable = null;
  /** KnownHosts adapter over `knownHostTable`; null until [Service.init]. */
  knownHosts = null;
  /** Operator settings table; null until [Service.init]. */
  settingsTable = null;
  /** Remote-workspace bindings table and its adapter; null until [Service.init]. */
  remoteWorkspaceTable = null;
  remoteWorkspaces = null;

  /**
   * @param ctx
   * @param {Record<string, unknown> & {sftpOperationTimeoutMs?: number}} [config]
   */
  constructor(ctx, config = {}) {
    super(ctx, "sshOps");
    this.config = {
      defaultReadTimeoutMs: READ_TIMEOUT_MS,
      maxBufferBytes: MAX_BUFFER_BYTES,
      maxCommandOutputBytes: MAX_COMMAND_OUTPUT_BYTES,
      maxCaptureBytes: MAX_CAPTURE_BYTES,
      streamHeartbeatMs: STREAM_HEARTBEAT_MS,
      streamAttachTailBytes: STREAM_ATTACH_TAIL_BYTES,
      streamChunkBytes: STREAM_CHUNK_BYTES,
      registerDbAgentTools: parseDbToolRegistration(),
      dbToolsOnDemand: !/^(0|false)$/i.test(process.env.DSH_SSH_OPS_DB_TOOLS_ON_DEMAND ?? ""),
      maxDbRows: parseDbRows(),
      // Session recording is on by default; the directory defaults to
      // ~/.dsh/ssh-ops-logs and is resolved lazily on first use.
      sessionLogEnabled: true,
      sessionLogDir: undefined,
      ...config
    };
    // Tear down all connections when the plugin fiber unloads.
    ctx.effect(() => () => {
      for (const task of this.transferTasks.entries.values()) task.controller.abort(new Error("Plugin unloaded"));
      this.transferTasks.close();
      for (const conn of this.connections.values()) {
        conn.closing = true;
        if (conn.reconnectTimer !== null) clearTimeout(conn.reconnectTimer);
        // Unload closes tunnel listeners too: a surviving listener's late
        // accept would call forwardOut on an ended client (#32).
        this.closeConnectionTunnels(conn);
        try { conn.client?.end(); } catch {}
        for (const hop of conn.hops ?? []) { try { hop.end(); } catch {} }
      }
      this.connections.clear();
      this.sessions.clear();
      this.exitedSessions.clear();
      for (const voucher of this.operatorApprovals.values()) {
        if (voucher.timer !== undefined) clearTimeout(voucher.timer);
      }
      this.operatorApprovals.clear();
      this.activeConnectionId = null;
      try { this.dbOps?.closeAll().catch(() => {}); } catch {}
    }, "ssh-ops: cleanup");
    this.dbOps = new DbOpsManager(this, this.config.maxDbRows);
    // Streaming file routes (workbench S6 patch): reactive inject — no hard
    // activation dependency, so compositions without a webserver simply never
    // serve the byte plane. Same registration pattern the typert gateway uses
    // for the /api/remote.mux WebSocket. New hosts authenticate via the route
    // and pass the peer. Older hosts use connection.requestRejection.
    ctx.inject(["connection", "webServer"], (hostCtx) => {
      hostCtx.effect(() => hostCtx.webServer.register({
        kind: "prefix",
        path: STREAM_ROUTE_PREFIX,
        auth: "required",
        handler: (req, res, peer) => {
          this.handleStreamRoute(req, res, hostCtx.connection, peer);
        }
      }), "ssh-ops: streaming file routes");

    });
  }

  async [Service.init]() {
    const domain = await this.ctx.storageDomain.open(profileDomainSpec);
    this.profileTable = domain.table("profiles");
    this.groupTable = domain.table("groups");
    this.ctx.effect(() => () => domain.close(), "ssh-ops: profile domain close");
    const credentialDomain = await this.ctx.storageDomain.open(credentialDomainSpec);
    this.credentialTable = credentialDomain.table("credentials");
    this.ctx.effect(() => () => credentialDomain.close(), "ssh-ops: credential domain close");
    const dbDomain = await this.ctx.storageDomain.open(dbProfileDomainSpec);
    this.dbProfileTable = dbDomain.table("profiles");
    this.ctx.effect(() => () => dbDomain.close(), "ssh-ops: db profile domain close");
    const audit = await this.ctx.storageDomain.open(dbAuditDomainSpec);
    this.auditStore = new DbAudit(audit);
    this.ctx.effect(() => () => { this.auditStore.stop(); return audit.close(); }, "ssh-ops: database audit close");
    const knownHostDomain = await this.ctx.storageDomain.open(knownHostDomainSpec);
    this.knownHostTable = knownHostDomain.table("known_hosts");
    this.knownHosts = new KnownHosts(this.knownHostTable);
    this.ctx.effect(() => () => knownHostDomain.close(), "ssh-ops: known-host domain close");
    const settingsDomain = await this.ctx.storageDomain.open(settingsDomainSpec);
    this.settingsTable = settingsDomain.table("settings");
    this.ctx.effect(() => () => settingsDomain.close(), "ssh-ops: settings domain close");
    // Load the persisted operator switch; a missing row (first boot) keeps the
    // safe default off, and a read failure must not block service startup.
    try {
      const settingsRecord = this.settingsTable.get(SETTINGS_ROW_ID) ?? {};
      const loaded = loadSettingsRecord(settingsRecord);
      this.agentAutoConnect = loaded.agentAutoConnect;
      this.featureSettings = settingsRecord.features;
      this.execPolicy = loaded.execPolicy;
      this.execPolicyAllow = loaded.execPolicyAllow;
      this.execPolicyExact = loaded.execPolicyExact;
      this.defaultUsername = loaded.defaultUsername;
      // An explicit choice drives the host half from the first message it
      // builds. With no choice stored, the host keeps its default (zh) and
      // the browser half adopts DSH's language and writes it back.
      this.language = loaded.language;
      // "false" pins the stored language: the browser half must never follow
      // (or write back) the host language. Absent defaults to true so first
      // installs keep the auto-follow behaviour.
      this.autoApplySystemLanguage = loaded.autoApplySystemLanguage;
      // Materialize the default: the flag is an operator-editable field of
      // ssh_ops_settings.json, so a record that predates it must gain the
      // explicit "true" on first load after the upgrade — otherwise the
      // settings file would never show the knob the operator can flip.
      if (settingsRecord.autoApplySystemLanguage === undefined) {
        await this.settingsTable.put(SETTINGS_ROW_ID, {
          ...settingsRecord,
          autoApplySystemLanguage: true,
          updatedAt: new Date().toISOString()
        });
      }
      // The browser half refreshes this from the live host on every load;
      // until then it is the best-known host language.
      if (this.language !== null) setLanguage(this.language);
    } catch {}
    const workspaceDomain = await this.ctx.storageDomain.open(remoteWorkspaceDomainSpec);
    this.remoteWorkspaceTable = workspaceDomain.table("workspaces");
    this.remoteWorkspaces = new RemoteWorkspaceStore(this.remoteWorkspaceTable);
    this.ctx.effect(() => () => workspaceDomain.close(), "ssh-ops: remote workspace domain close");
    this.registerTools(this.ctx);
    // The model must know which of its tools reach which filesystem. Announced
    // only for a bound workspace, so an ordinary local workspace keeps the
    // system prompt it always had (issue #38).
    this.ctx.inject(["systemPrompt"], (promptCtx) => {
      // Newer DSH hosts also support the required and interpolate flags.
      /** @type {import("@deepseek-ai/dsh-system-prompt").PromptContext & {required: boolean, interpolate: boolean}} */
      const contribution = {
        name: "ssh-ops:remote-workspace",
        order: remoteWorkspacePromptOrder(promptCtx.systemPrompt),
        required: false,
        interpolate: false,
        text: (context) => {
          try {
            return this.remoteWorkspacePromptFor(context?.agent?.session);
          } catch {
            return "";
          }
        }
      };
      promptCtx.effect(() => promptCtx.systemPrompt.context(contribution), "ssh-ops: remote workspace prompt");
    });
  }

  // ── Remote methods ─────────────────────────────────────────────────────────

  async list(request = {}) {
    const connections = [];
    for (const [connectionId, c] of this.connections) {
      const connection = {
        connectionId,
        host: c.host,
        port: c.port,
        username: c.username,
        connected: !c.dead && !c.closing,
        sessions: [...c.sessions]
      };
      // Strict Typert results must be JSON-safe: optional fields must be
      // absent, rather than present with an `undefined` value.
      if (c.name !== undefined) connection.name = c.name;
      // The browser reveals agent-opened sessions, and a new request token
      // also reveals reused connections whose existing PTY was human-opened.
      if ([...c.sessions].some((sessionId) => this.sessions?.get(sessionId)?.openedBy === "agent")) connection.agentSession = true;
      if (c.agentRevealId !== undefined) connection.agentRevealId = c.agentRevealId;
      connections.push(connection);
    }
    const pinnedConnectionId = this.pinnedTarget(request.conversationId);
    const value = { connections, activeConnectionId: pinnedConnectionId ?? this.activeConnectionId };
    if (pinnedConnectionId !== undefined) value.pinnedConnectionId = pinnedConnectionId;
    if (request.includeSidebarPreference === true) {
      value.autoRevealSidebar = this.featureSettings?.autoRevealSidebar !== false;
    }
    // Saved resources reach the agent only after the operator opted in
    // (issue #25); with the switch off, ssh_list keeps today's strict
    // live-connections-only stance.
    if (this.agentAutoConnect) {
      try {
        value.resources = this.savedResourceSummaries();
      } catch {}
    }
    return { ok: true, value };
  }

  /**
   * Saved SSH resources as the agent may see them: coordinates only. The
   * caller gates on `agentAutoConnect`; a storage failure must not take
   * `list()` down, so callers wrap this in try/catch.
   */
  savedResourceSummaries() {
    const connectedProfileIds = new Set(
      [...this.connections.values()].map((connection) => connection.profileId).filter(Boolean)
    );
    return [...this.requireProfileTable().entries()]
      .map(([profileId, record]) => ({
        profileId,
        name: record.name,
        host: record.host,
        port: record.port,
        username: record.username,
        connected: connectedProfileIds.has(profileId)
      }))
      .sort((left, right) => left.name.localeCompare(right.name, "zh-Hans-CN"));
  }

  /** Saved resource names for error guidance; failures degrade to an empty list. */
  savedResourceNameList() {
    if (!this.agentAutoConnect) return [];
    try {
      return [...this.requireProfileTable().values()]
        .map((record) => record.name)
        .sort((left, right) => left.localeCompare(right, "zh-Hans-CN"));
    } catch {
      return [];
    }
  }

  /**
   * Point the agent at one connection. Split panes are independent, so the
   * operator's click is what decides which of them an agent tool call targets:
   * tools that omit `connection_id` resolve `activeConnectionId` at call time.
   * A refused switch leaves the previous binding intact — clearing it would
   * strand the agent with no target while the panel still shows one.
   */
  pinnedTarget(conversationId = currentToolConversationId()) {
    if (conversationId === undefined) return undefined;
    const targets = this.settingsTable?.get(SETTINGS_ROW_ID)?.conversationTargets;
    return targets && Object.hasOwn(targets, conversationId) ? targets[conversationId] : undefined;
  }

  async selectConnection(request) {
    if (request.conversationId !== undefined) {
      if (request.connectionId !== null) {
        const connection = this.connections.get(request.connectionId);
        if (connection === undefined || connection.dead || connection.closing) {
          return { ok: false, error: fail("connection-lost", t("此对话固定的 SSH 目标已离线。请在 SSH 终端重新选择。")) };
        }
      }
      try {
        await this.patchSettingsRecord((previous) => {
          const conversationTargets = { ...previous.conversationTargets, [request.conversationId]: request.connectionId };
          if (request.connectionId === null) delete conversationTargets[request.conversationId];
          return { ...previous, conversationTargets };
        });
      } catch {
        return { ok: false, error: fail("conversation-target-save", t("无法保存此对话的 SSH 目标。")) };
      }
      return { ok: true, value: { activeConnectionId: request.connectionId ?? this.activeConnectionId } };
    }
    const connection = this.connections.get(request.connectionId);
    if (connection === void 0) {
      return { ok: false, error: fail("no-connection", noConnectionGuidance(request.connectionId, this.savedResourceNameList(), this.agentAutoConnect)) };
    }
    if (connection.dead || connection.closing) {
      return { ok: false, error: fail("connection-lost", `connection "${request.connectionId}" is not usable`) };
    }
    this.activeConnectionId = request.connectionId;
    return { ok: true, value: { activeConnectionId: this.activeConnectionId } };
  }

  resumingUploads = new Set();

  // ── Agent tools ────────────────────────────────────────────────────────────

  configuredToolGroups() {
    return {
      dbTools: this.config?.registerDbAgentTools !== false && this.featureSettings?.dbTools !== false,
      tunnelTools: this.featureSettings?.tunnelTools !== false,
      logTools: this.featureSettings?.logTools !== false
    };
  }

  registerTools(ctx) {
    // Tool bodies live in src/tools/*; each register function binds this
    // service instance via closure (defineTool invokes execute as a bare
    // function, so the tools reach service methods through this argument).
    registerSshSessionTools(ctx, this);
    registerSftpTools(ctx, this);
    const groups = this.configuredToolGroups();
    if (groups.tunnelTools) registerTunnelTools(ctx, this);
    registerBatchTools(ctx, this);
    if (groups.dbTools) registerDbTools(ctx, this, { onDemand: this.config?.dbToolsOnDemand });
    if (groups.logTools) registerSessionLogTools(ctx, this);
    this.registeredToolGroups = groups;
  }
}

// Method groups live in src/service/*.js; see applyMixins for the contract.
applyMixins(SshOpsService, [
  RemoteWorkspaceMethods,
  ConnectionMethods,
  ResourceMethods,
  SettingsMethods,
  TerminalMethods,
  BatchMethods,
  DatabaseMethods,
  ExecMethods,
  SftpMethods,
  StreamRouteMethods,
  TunnelMethods,
  SessionLogMethods
]);

export default SshOpsService;
