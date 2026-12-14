/**
 * dsh-ssh-ops host half: a Typert Remote service named `sshOps` that manages
 * ssh2 connections and PTY shell sessions, streaming output to the browser
 * through long-poll reads. Also registers agent tools (ssh_connect, ssh_exec,
 * ...) so the main conversation can drive the same sessions the panel shows.
 */
import { createTerminalOutput, streamChunks, STREAM_CHUNK_BYTES } from "./terminal-output.js";
import { extractCliPrompt, promptReturned, cliPageRequested, stripCliOutput, sanitizeCliCommand } from "./network-cli.js";
import { createHash, randomUUID } from "node:crypto";
import { findReusableProfileConnection, matchesRoute, profileProxyPasswordRef, sameProxy } from "./profile-connection.js";
import { resolveProfileRef, noConnectionGuidance, AUTO_CONNECT_DISABLED_MESSAGE } from "./agent-connect.js";
import net from "node:net";
import ssh2 from "ssh2";
import { Service } from "@deepseek-ai/cordis";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { defineDomain, domainTable } from "@deepseek-ai/dsh-storage-domain";
import { TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import { z } from "zod";
import { assessShellCommand, normalizeAllowList, normalizeExactRules, normalizePolicy, shellQuote, CATEGORY_DELETE_FILES, ALL_CATEGORY_KEYS, CATEGORY_LABELS } from "./safety.js";
import { EXEC_CWD_ERROR_PREFIX, buildCwdAwareCommand, execEchoWarning, extractExecCwd, posixLoginShell } from "./exec-cwd.js";
import { buildTrashCommand, parseSimpleDeleteCommand, parseTrashOutput } from "./trash.js";
import { scpCommand, scpDownload, scpUpload } from "./scp.js";
import { redactForModel } from "./redact.js";
import { isTransientConnectError } from "./net-errors.js";
import { isIdentMismatchError, withRepairedBanner } from "./ssh-banner.js";
import { createAuthTracker, makeAuthHandler, classifyConnectFailure, formatConnectFailure, wasAuthCut } from "./ssh-auth.js";
import { applyAgentForwarding } from "./ssh-agent.js";
import { processTerminalInput } from "./terminal-input.js";
import { fail } from "./envelope.js";
import { POLICY_NOTICE_PREFIX } from "./policy-messages.js";
import { DbOpsManager } from "./db-ops.js";
import { defaultDbPort } from "./db-drivers.js";
import { attachSocks5 } from "./socks5.js";
import { SessionLogStore } from "./session-log.js";
import { SHELL_FAMILY_PROBE, ShellIntegrationTracker, parseShellFamilyProbe, shellIntegrationCommand } from "./shell-integration.js";
import { homedir } from "node:os";
import { join as joinPath, dirname as dirnamePath, relative as relativePath, posix } from "node:path";
import { mkdir as fsMkdir, readdir as fsReaddir, stat as fsStat, unlink as fsUnlink } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline as streamPipeline } from "node:stream/promises";
import { runTransferTasks, joinRemotePath, splitRemotePath } from "./sftp-dir.js";
import { uploadPipeline } from "./sftp-pipeline.js";
import { readRemoteDigest } from "./sftp-remote-digest.js";
import { hasInteractiveTerminal, INTERACTIVE_UPLOAD_CHUNK_BYTES, noteTerminalInput, scheduleUploadWrite } from "./ssh-upload-scheduling.js";
import { saveEditorFile } from "./sftp-editor-save.js";
import { encryptResourceBackup, decryptResourceBackup } from "./resource-backup-crypto.js";
import { scanOpenSshConfig } from "./openssh-import.js";
import { collectResourceBackup, previewResourceBackup, restoreResourceBackup } from "./resource-backup-store.js";
import { TransferTasks, hashTransferStream, transferConnectionIdentity } from "./transfer-tasks.js";
import {
  KnownHosts,
  decideHostKey,
  keyFingerprint,
  blobAlgorithm,
  DEFAULT_HOST_KEY_MODE
} from "./hostkey.js";
import {
  RemoteWorkspaceStore,
  RemoteWorkspacePathError,
  remoteWorkspaceDomainSpec,
  remoteWorkspacePromptText,
  normalizeRemoteRoot,
  resolveRemotePath,
  isRemotePathInside,
  workspaceRelativePart,
  REMOTE_WORKSPACE_OFFLINE,
  REMOTE_WORKSPACE_OUTSIDE
} from "./remote-workspace.js";
import { createConnectionDiagnostic } from "./connection-diagnostics.js";
import { currentToolConversationId, toolConversationId } from "./tools/conversation.js";
import { registerSshSessionTools } from "./tools/ssh-session.js";
import { registerSftpTools } from "./tools/sftp.js";
import { registerTunnelTools } from "./tools/tunnel.js";
import { registerBatchTools } from "./tools/batch.js";
import { registerDbTools } from "./tools/db.js";
import { registerSessionLogTools } from "./tools/session-log.js";
import { t, setLanguage } from "./i18n/core.js";
import { featureSettingsSchema, proxyConfigSchema } from "./schemas.js";
import { connectThroughProxy, isProxyAuthError, isTransientProxyError, ProxyError } from "./ssh-proxy.js";

const MAX_BUFFER_BYTES = 2 * 1024 * 1024;
// Limit cold replay on the shared WebSocket. Warm views resume by journal offset.
const STREAM_ATTACH_TAIL_BYTES = 512 * 1024;
const MAX_COMMAND_OUTPUT_BYTES = 64 * 1024;
const MAX_CAPTURE_BYTES = 128 * 1024;
const READ_TIMEOUT_MS = 300;
const MAX_SESSIONS = 64;
const OPERATOR_APPROVAL_TTL_MS = 5 * 60 * 1000;
const SFTP_DIR_FILE_IDLE_TIMEOUT_MS = 60 * 1000;
// ssh2 disables keepalives by default; without them NATs and cloud firewalls
// silently drop idle connections and every later operation fails on a dead
// transport. Keep the mapping alive and detect a truly dead link fast.
const KEEPALIVE_INTERVAL_MS = 20000;
const KEEPALIVE_COUNT_MAX = 3;
// Transient connect failures (resets, timeouts, scanner-induced refusals) are
// retried with backoff; authentication failures are never retried.
const CONNECT_RETRIES = 3;

/**
 * Key-exchange algorithms for Huawei legacy VRP (S12712 and similar switches,
 * also some old IOS/Comware builds). Such devices offer ONLY SHA-1 group14 and
 * reject every modern KEX, so the handshake dies with "no matching key
 * exchange algorithm" and the device looks simply unreachable.
 *
 * ssh2 ships `diffie-hellman-group14-sha1` in SUPPORTED_KEX but deliberately
 * leaves it out of DEFAULT_KEX (SHA-1 KEX is no longer considered secure), so
 * it must be opted into explicitly. `append` places these after every modern
 * algorithm: a modern peer still negotiates modern, and only a peer that
 * speaks nothing else lands on SHA-1. Scope is deliberately KEX-only — host
 * key and cipher policy are left at ssh2's defaults.
 */
export const LEGACY_VRP_ALGORITHMS = Object.freeze({
  kex: { append: ["diffie-hellman-group14-sha1"] }
});

/**
 * The endpoint the outbound proxy has to tunnel to: the FIRST JUMP HOST when a
 * chain is configured, otherwise the target itself. This mirrors OpenSSH, where
 * ProxyCommand applies to the connection the client makes — with `-J`, that
 * connection ends at the first jump, not at the final host.
 *
 * @param {{connectConfig: {host: string, port: number}, proxyJump?: Array<{host: string, port?: number}>}} record
 * @returns {{host: string, port: number}}
 */
export function proxyDialTarget(record) {
  const firstHop = record.proxyJump?.[0];
  return firstHop === undefined
    ? { host: record.connectConfig.host, port: record.connectConfig.port }
    : { host: firstHop.host, port: firstHop.port ?? 22 };
}

/**
 * True when the handshake failed because the two sides share no KEX algorithm
 * (as opposed to a wrong password, an unreachable host, or a timeout). Only
 * this specific failure justifies retrying with legacy algorithms — matching
 * anything broader would silently weaken every failing connection.
 */
export function isKexMismatchError(error) {
  const message = String(error?.message ?? error ?? "");
  return /no matching key exchange|no matching kex|key exchange algorithm/i.test(message);
}
const { Client } = ssh2;

const RECONNECT_BASE_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 30000;
const RECONNECT_WAIT_MS = 30000;
// Stream push keepalive: when the terminal is idle the generator still yields
// an empty item at this cadence, so the client can tell a live-but-quiet
// terminal from a dead WebSocket mux.
const STREAM_HEARTBEAT_MS = 15000;
// Streaming file plane (workbench S6 patch): plain-HTTP byte routes registered
// on the DSH webserver, guarded by the connection service's Host/Origin +
// browser-cookie fence (the same guard the typert gateway applies to /api and
// /api/remote.mux). Raw bytes on the wire — no base64 envelope, and no
// whole-file buffering on either side of the ssh2 SFTP streams.
const STREAM_ROUTE_PREFIX = "/ssh-ops/stream";
const DOWNLOAD_REMOTE_HASH_TIMEOUT_MS = 5 * 60_000;
const STREAM_HIGH_WATER_MARK = 256 * 1024;
// Zombie-upload bound: a paused request cannot observe the client's FIN while
// unread body bytes precede it (Node reports request close only after the body
// drains), so an idle-socket timeout backstops the cancelled-upload cleanup.
const STREAM_IDLE_TIMEOUT_MS = 30000;
// batchRun opens a full SSH connect + exec per target; an unbounded Promise.all
// would storm every selected server (and any rate-limited network path between)
// at once. Worker-pool the targets instead.
const BATCH_MAX_CONCURRENCY = 4;
// Upper bound for one SFTP/SCP read (agent tools may lower it via max_bytes).
const MAX_FILE_READ_BYTES = 4 * 1024 * 1024;
// Late readers can still see the exit status of the N most recently exited
// sessions (session tombstones).
const MAX_EXIT_TOMBSTONES = 64;
const DEFAULT_DB_ROWS = 200;
const HARD_MAX_DB_ROWS = 5000;

function parseDbRows(raw = process.env.DSH_SSH_OPS_MAX_DB_ROWS) {
  if (raw === undefined) return DEFAULT_DB_ROWS;
  if (!/^[1-9][0-9]*$/.test(raw)) throw new Error("DSH_SSH_OPS_MAX_DB_ROWS must be a positive integer <= 5000");
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > HARD_MAX_DB_ROWS) throw new Error("DSH_SSH_OPS_MAX_DB_ROWS must be a positive integer <= 5000");
  return value;
}

function parseDbToolRegistration(raw = process.env.DSH_SSH_OPS_REGISTER_DB_TOOLS) {
  if (raw === undefined || raw === "1" || raw?.toLowerCase() === "true") return true;
  if (raw === "0" || raw?.toLowerCase() === "false") return false;
  throw new Error("DSH_SSH_OPS_REGISTER_DB_TOOLS must be 0, 1, true, or false");
}

const profileRecordSchema = z.object({
  name: z.string(),
  host: z.string(),
  port: z.number().int(),
  username: z.string(),
  authKind: z.enum(["password", "key"]),
  groupId: z.string().uuid().nullable(),
  // Host-key TOFU mode persisted per saved server; optional so records saved
  // before this feature existed still load (treated as the accept-new default).
  hostKeyMode: z.string().optional(),
  agentForward: z.boolean().optional(),
  downloadRemoteHash: z.boolean().optional(),
  // Optional outbound proxy for the first TCP dial (absent/null = direct).
  // Optional so records saved before this feature load without a migration.
  proxy: proxyConfigSchema.nullable().optional(),
  proxyRevision: z.string().uuid().optional(),
  // Optional shared credential and jump chain.  Both are optional so the
  // domain can read every pre-0.3.3 resource without migration.
  credentialId: z.string().uuid().nullable().optional(),
  // Optional so already-saved resources load without a storage migration.
  // Nullable because profileSave persists `null` for "no project directory"
  // (the request schema accepts an explicit null to clear the entry) and DSH
  // re-validates every stored record when it reopens the domain at boot.
  // This is metadata only; it never contains credentials or shell syntax.
  defaultProjectPath: z.string().nullable().optional(),
  // Optional so pre-0.3.x resources load without a migration. Unlike
  // defaultProjectPath this IS shell syntax: it replaces the login shell of
  // terminal sessions (exec + pty) and runs with the resource's own authority,
  // so it is operator-authored config, never agent-writable mid-session.
  loginCommand: z.string().nullable().optional(),
  // Resource-level execution policy tier; null/absent follows the global
  // setting. Only the tier lives here — the custom tier's released-category
  // set is one operator-maintained global list.
  execPolicy: z.string().nullable().optional(),
  proxyJump: z.array(z.union([z.object({ profileId: z.string().uuid() }), z.object({
    host: z.string(), port: z.number().int(), username: z.string(),
    authKind: z.enum(["credential", "password", "key"]).optional(), credentialId: z.string().uuid().optional(), hostKeyMode: z.string().optional()
  })])).optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});

const credentialRecordSchema = z.object({
  name: z.string(),
  authKind: z.enum(["password", "key"]),
  createdAt: z.string(),
  updatedAt: z.string()
});

const groupRecordSchema = z.object({
  name: z.string(),
  createdAt: z.string(),
  updatedAt: z.string()
});

// Exported (with the credential, DB-profile and known-host specs below) so
// tests can assert that the records each save path writes satisfy the schemas
// DSH re-validates when it reopens the domain at boot.
export const profileDomainSpec = defineDomain({
  name: "ssh_ops_profiles",
  version: 1,
  tables: {
    profiles: domainTable(profileRecordSchema),
    groups: domainTable(groupRecordSchema)
  }
});

// Keep shared credentials in a new unit rather than bumping the established
// profile unit. DSH's JSON storage rejects in-place unit-version changes, and
// users' existing server profiles must never prevent the host from booting.
export const credentialDomainSpec = defineDomain({
  name: "ssh_ops_credentials",
  version: 1,
  tables: { credentials: domainTable(credentialRecordSchema) }
});

const dbProfileRecordSchema = z.object({
  name: z.string(),
  type: z.enum(["mysql", "postgresql", "opengauss", "sqlite", "clickhouse", "redis", "mongodb"]),
  // SQLite records carry their file path in `database` and leave these empty.
  host: z.string(),
  port: z.number().int(),
  database: z.string().nullable(),
  username: z.string().nullable(),
  ssl: z.string(),
  sshProfileId: z.string().uuid().nullable(),
  // Connect-time statement deadline (0 = unlimited; null/absent = default).
  // Optional so records written by older builds keep loading.
  queryTimeoutMs: z.number().int().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});

export const dbProfileDomainSpec = defineDomain({
  name: "db_ops_profiles",
  version: 1,
  tables: {
    profiles: domainTable(dbProfileRecordSchema)
  }
});

const knownHostRecordSchema = z.object({
  host: z.string(),
  port: z.number().int(),
  algorithm: z.string(),
  fingerprint: z.string(),
  firstSeenAt: z.string(),
  lastSeenAt: z.string()
});

export const knownHostDomainSpec = defineDomain({
  name: "ssh_ops_known_hosts",
  version: 1,
  tables: {
    known_hosts: domainTable(knownHostRecordSchema)
  }
});

// Operator-level plugin settings (one row, id "main"). New fields must be
// optional so records written by older builds keep loading.
const settingsRecordSchema = z.object({
  agentAutoConnect: z.boolean().optional(),
  features: featureSettingsSchema.optional(),
  conversationTargets: z.record(z.string().min(1).max(256), z.string().min(1)).optional(),
  // Interface language chosen by the operator ("zh" | "en"). Absent means
  // "never chosen explicitly", so the settings page adopts whatever DSH
  // Settings → Language is showing and writes that back.
  language: z.enum(["zh", "en"]).optional(),
  // When false, the host language is never followed or written back: the
  // stored `language` value is authoritative. Absent means "true" so first
  // installs behave exactly as before this flag existed.
  autoApplySystemLanguage: z.boolean().optional(),
  // Global default execution policy (standard | custom | allowAll) and, for
  // the custom tier, the released deny-list category keys. Optional so records
  // written by older builds keep loading; invalid values fall back to the
  // standard tier at read time, never widen it.
  execPolicy: z.string().optional(),
  execPolicyAllow: z.array(z.string()).optional(),
  execPolicyExact: z.array(z.string()).optional(),
  // Username the panel prefills into its new-server form; auto-remembered
  // from the last profileSave (issue #36). Empty/absent falls back to "root".
  defaultUsername: z.string().max(128).optional(),
  updatedAt: z.string().optional()
});

export const settingsDomainSpec = defineDomain({
  name: "ssh_ops_settings",
  version: 1,
  tables: {
    settings: domainTable(settingsRecordSchema)
  }
});

const SETTINGS_ROW_ID = "main";

/**
 * The stored default username, hardened: trim, cap the length, collapse
 * blank/absent/non-string to null ("no preference").
 */
export function normalizeDefaultUsername(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed.slice(0, 128);
}

/**
 * Interpret one persisted settings record into the runtime switches. Absent
 * `autoApplySystemLanguage` means "true" (follow the host), which is also what
 * a first install must behave like. Extracted so boot and tests share one
 * reading of the record.
 */
export function loadSettingsRecord(record = {}) {
  return {
    agentAutoConnect: record.agentAutoConnect === true,
    language: record.language === "zh" || record.language === "en" ? record.language : null,
    autoApplySystemLanguage: record.autoApplySystemLanguage !== false,
    // normalizePolicy hardens the tier (unknown values land on standard) and
    // normalizeAllowList hardens the checklist (unknown keys dropped). The two
    // are read independently on purpose: a record whose tier is not "custom"
    // still carries the operator's ticks, so switching tiers back and forth
    // never empties the checklist.
    execPolicy: normalizePolicy({ mode: record.execPolicy }).mode,
    execPolicyAllow: normalizeAllowList(record.execPolicyAllow),
    execPolicyExact: normalizeExactRules(record.execPolicyExact),
    defaultUsername: normalizeDefaultUsername(record.defaultUsername)
  };
}

function profileCredentialRefs(profileId) {
  const stem = profileId.replaceAll("-", "").toUpperCase();
  return {
    password: `DSH_SSH_OPS_${stem}_PASSWORD`,
    privateKey: `DSH_SSH_OPS_${stem}_PRIVATE_KEY`,
    passphrase: `DSH_SSH_OPS_${stem}_PASSPHRASE`
  };
}

function sharedCredentialRefs(credentialId) {
  const stem = credentialId.replaceAll("-", "").toUpperCase();
  return {
    password: `DSH_SSH_OPS_SHARED_${stem}_PASSWORD`,
    privateKey: `DSH_SSH_OPS_SHARED_${stem}_PRIVATE_KEY`,
    passphrase: `DSH_SSH_OPS_SHARED_${stem}_PASSPHRASE`
  };
}

/**
 * Assemble the wire `auth` object from a primary factor plus an optional
 * opposite-kind secondary factor (dual-factor devices such as firewalls or
 * switches configured with `AuthenticationMethods password,publickey`, or
 * the reverse, require both factors on the SAME connection). For a password
 * primary the secondary is a key and takes the shared passphrase slot; for a
 * key primary the secondary is a plain password.
 */
function assembleAuth(authKind, primaryValue, { secondaryValue, passphraseValue, secondaryPassphraseValue } = {}) {
  const primary = authKind === "password"
    ? { kind: "password", password: primaryValue }
    : { kind: "key", privateKey: primaryValue, ...(passphraseValue === undefined ? {} : { passphrase: passphraseValue }) };
  if (secondaryValue === undefined) return primary;
  const secondary = authKind === "password"
    ? { kind: "key", privateKey: secondaryValue, ...(secondaryPassphraseValue === undefined ? {} : { passphrase: secondaryPassphraseValue }) }
    : { kind: "password", password: secondaryValue };
  return { ...primary, secondary };
}

function profileJumpPasswordRef(profileId, index) {
  return `DSH_SSH_OPS_${profileId.replaceAll("-", "").toUpperCase()}_JUMP_${index}_PASSWORD`;
}

function profileJumpPrivateKeyRef(profileId, index) {
  return `DSH_SSH_OPS_${profileId.replaceAll("-", "").toUpperCase()}_JUMP_${index}_PRIVATE_KEY`;
}

function profileJumpPassphraseRef(profileId, index) {
  return `DSH_SSH_OPS_${profileId.replaceAll("-", "").toUpperCase()}_JUMP_${index}_PASSPHRASE`;
}

function dbProfileCredentialRefs(dbProfileId) {
  const stem = dbProfileId.replaceAll("-", "").toUpperCase();
  return { password: `DSH_DB_OPS_${stem}_PASSWORD` };
}

/** Base64-decode a wire payload to a UTF-8 string. */
function decodeData(data) {
  return Buffer.from(data, "base64").toString("utf8");
}

/** Base64-encode a UTF-8 string for the wire. */
function encodeData(text) {
  return Buffer.from(text, "utf8").toString("base64");
}

function appendCapped(current, next, maxBytes) {
  const existing = Buffer.byteLength(current, "utf8");
  const incoming = Buffer.from(next, "utf8");
  if (existing >= maxBytes) return { text: current, truncated: incoming.length > 0 };
  const remaining = maxBytes - existing;
  if (incoming.length <= remaining) return { text: current + next, truncated: false };
  return { text: current + incoming.subarray(0, remaining).toString("utf8"), truncated: true };
}

function tailCapped(text, maxBytes) {
  const bytes = Buffer.from(text, "utf8");
  return bytes.length <= maxBytes ? text : bytes.subarray(bytes.length - maxBytes).toString("utf8");
}

function promptFromTerminalData(text) {
  const visible = String(text)
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  const match = visible.match(/(?:^|[\r\n])([^\r\n]*[#$] )$/);
  return match?.[1] ?? null;
}

/**
 * ssh2 exec channels return LF-delimited text. xterm keeps the current column
 * on a bare LF, which makes multi-line agent output drift diagonally. Agent
 * output is synthetic terminal data, so normalize it to the terminal CRLF.
 */
export function normalizeTerminalEol(text) {
  return String(text ?? "").replace(/\r\n|\r|\n/g, "\r\n");
}

/**
 * SshOpsService: one cordis service (and Typert Remote) that owns all SSH
 * connections and their PTY shell sessions for the web profile.
 */
export default class SshOpsService extends TypertRemoteService {
  /** Host-owned profiles and secrets never cross the agent tool boundary. */
  static inject = ["tools", "storageDomain", "credentials"];

  /** connectionId -> live connection record */
  connections = new Map();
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
      promptCtx.effect(() => promptCtx.systemPrompt.context({
        name: "ssh-ops:remote-workspace",
        order: promptCtx.systemPrompt.getContextOrder("WORKING_DIRECTORY") + 1,
        required: false,
        interpolate: false,
        text: (context) => {
          try {
            return this.remoteWorkspacePromptFor(context?.agent?.session);
          } catch {
            return "";
          }
        }
      }), "ssh-ops: remote workspace prompt");
    });
  }

  // ── Remote workspaces (issue #38) ──────────────────────────────────────────

  /**
   * The binding that governs one host directory, deepest workspace wins.
   * @param {string|undefined} directory - canonical host path.
   * @returns {{record: object, relative: string}|undefined} binding, if any.
   */
  remoteBindingFor(directory) {
    if (this.remoteWorkspaces === null || typeof directory !== "string") return undefined;
    try {
      return this.remoteWorkspaces.findForPath(directory);
    } catch {
      return undefined;
    }
  }

  /**
   * The committed working directory of one Agent Session. New hosts expose the
   * live projection through `workingDirectory`; older supported hosts only
   * carry the original directory in `session.header.cwd`. Prefer the projection
   * and fall back to the header so a remote workspace never becomes a silent
   * no-op on DSH 0.2.0 or a profile that omits the optional service.
   * @param {object|undefined} session - Agent Session.
   * @returns {string|undefined} absolute host directory.
   */
  sessionDirectory(session) {
    if (session === undefined || session === null) return undefined;
    const directories = this.ctx.get("workingDirectory");
    if (typeof directories?.get === "function") {
      try {
        const current = directories.get(session);
        if (typeof current === "string" && current !== "") return current;
      } catch {}
    }
    return typeof session.header?.cwd === "string" && session.header.cwd !== ""
      ? session.header.cwd
      : undefined;
  }

  /**
   * The committed working directory of the Agent that issued a tool call.
   * Reading a projection (when available) keeps this a pure lookup.
   * @param {object|undefined} exec - tool execution context.
   * @returns {string|undefined} absolute host directory.
   */
  sessionDirectoryOf(exec) {
    return this.sessionDirectory(exec?.agent?.session);
  }

  /**
   * Resolve the nearest existing SFTP path through `realpath`, appending any
   * missing suffix. This closes the symbolic-link escape left by lexical
   * containment: `/root/link/new-file` is checked against the real target of
   * `link`, not the visible spelling under the bound root.
   * @param {object} sftp - raw ssh2 SFTP subsystem.
   * @param {string} target - absolute POSIX path.
   * @returns {Promise<string>} canonical absolute path with the missing suffix.
   */
  async canonicalRemotePath(sftp, target) {
    const suffix = [];
    let candidate = target;
    for (;;) {
      try {
        const resolved = await this.sftpCall(sftp, (cb) => sftp.realpath(candidate, cb));
        return posix.join(resolved, ...suffix.reverse());
      } catch (error) {
        if (suffix.length === 0) {
          const attrs = await this.sftpCall(sftp, (cb) => sftp.lstat(target, cb)).catch(() => undefined);
          if (attrs !== undefined && (attrs.mode & 0o170000) === 0o120000) {
            throw new RemoteWorkspacePathError(
              `refusing to operate through an unresolved symbolic link: ${JSON.stringify(target)}`,
              REMOTE_WORKSPACE_OUTSIDE
            );
          }
        }
        const parent = posix.dirname(candidate);
        if (parent === candidate) throw error;
        suffix.push(posix.basename(candidate));
        candidate = parent;
      }
    }
  }

  /**
   * Verify that the path's real target stays under the binding's real root.
   * The operation still uses the operator-visible spelling; this check only
   * decides whether that spelling is safe to follow.
   * @param {object} connection - live SSH connection record.
   * @param {string} root - bound remote root.
   * @param {string} target - resolved remote path.
   * @returns {Promise<void>} rejects on symlink escape or verification failure.
   */
  async assertRemoteWorkspaceTarget(connection, root, target) {
    const sftp = await this.requireSftp(connection);
    if (!sftp.ok) {
      throw new RemoteWorkspacePathError(
        `remote workspace path could not be verified: ${sftp.error.message}`,
        REMOTE_WORKSPACE_OFFLINE
      );
    }
    let canonicalRoot;
    let canonicalTarget;
    try {
      canonicalRoot = await this.canonicalRemotePath(sftp.sftp, root);
      canonicalTarget = await this.canonicalRemotePath(sftp.sftp, target);
    } catch (error) {
      if (error instanceof RemoteWorkspacePathError) throw error;
      throw new RemoteWorkspacePathError(
        `remote workspace path could not be verified: ${error.message}`,
        REMOTE_WORKSPACE_OFFLINE
      );
    }
    if (!isRemotePathInside(canonicalRoot, canonicalTarget)) {
      throw new RemoteWorkspacePathError(
        `path resolves outside the remote workspace root ${JSON.stringify(root)} through a symbolic link: ${JSON.stringify(target)}`,
        REMOTE_WORKSPACE_OUTSIDE
      );
    }
  }

  /**
   * Resolve one SFTP tool request for the calling session. Unbound sessions
   * keep the historical behaviour (absolute path, current/omitted connection).
   * A bound session resolves relative paths under its remote root, defaults to
   * the bound server, refuses escapes, and never silently talks to another
   * server than the one the binding names. A session that sits in a
   * subdirectory of the workspace maps that subdirectory under the remote
   * root, so `.` means the same place on both sides.
   * @param {{connectionId?: string, path: string}} request - tool arguments.
   * @param {object|undefined} exec - tool execution context.
   * @returns {Promise<{connectionId: string|undefined, path: string, bound: boolean}>} resolved target.
   * @throws {RemoteWorkspacePathError} on an escape or an offline binding.
   */
  async resolveRemoteToolPath(request, exec) {
    const pinned = this.pinnedTarget(toolConversationId(exec));
    if (pinned !== undefined) {
      const selected = this.resolveConnection(request.connectionId, toolConversationId(exec));
      if (!selected.ok) throw new RemoteWorkspacePathError(selected.error.message, REMOTE_WORKSPACE_OFFLINE);
      request = { ...request, connectionId: selected.connectionId };
    }
    const sessionDirectory = this.sessionDirectoryOf(exec);
    const binding = this.remoteBindingFor(sessionDirectory);
    if (binding === undefined) return { connectionId: request.connectionId, path: request.path, bound: false };
    const record = binding.record;
    const subdirectory = binding.relative === undefined ? workspaceRelativePart(record.workspacePath, sessionDirectory) : binding.relative;
    const base = subdirectory === null || subdirectory === "" ? record.remotePath : `${record.remotePath}/${subdirectory}`;
    let resolvedPath;
    try {
      resolvedPath = resolveRemotePath(base, request.path, record.remotePath);
    } catch (error) {
      throw new RemoteWorkspacePathError(error.message, REMOTE_WORKSPACE_OUTSIDE);
    }
    let connection;
    if (request.connectionId === undefined) {
      connection = await this.requireRemoteWorkspaceConnection(record);
    } else {
      const selected = this.connections.get(request.connectionId);
      // `target` carries the saved route (proxy included): without it a live
      // transport built through the old proxy would still look reusable.
      const target = this.requireProfileTable().get(record.profileId);
      const reusable = selected === undefined || !target ? null
        : findReusableProfileConnection([selected], record.profileId, { reuseExisting: true, lookup: (id) => this.requireProfileTable().get(id), target });
      if (reusable === null) {
        throw new RemoteWorkspacePathError(
          `this workspace is bound to ${record.remotePath} on another server; omit connection_id or pass a live connection to its saved SSH resource`,
          REMOTE_WORKSPACE_OFFLINE
        );
      }
      connection = await this.revealRemoteWorkspaceConnection(reusable, {
        reused: true,
        previousActiveConnectionId: this.activeConnectionId
      });
    }
    await this.assertRemoteWorkspaceTarget(connection, record.remotePath, resolvedPath);
    return { connectionId: connection.id ?? connection.connectionId, path: resolvedPath, bound: true, workspaceRoot: record.remotePath };
  }

  /**
   * Make a workspace connection visibly usable in the right-side panel. A
   * healthy transport without a live PTY is not enough: the operator must see
   * the server the agent is reading or writing.
   * @param {object} connection - live connection record.
   * @param {{reused: boolean, previousActiveConnectionId: string|null}} state - rollback context.
   * @returns {Promise<object>} the same connection after its terminal is open.
   */
  async revealRemoteWorkspaceConnection(connection, state) {
    const connectionId = connection.id ?? connection.connectionId;
    let openedSessionId = null;
    const liveSession = [...connection.sessions].some((sessionId) => {
      const session = this.sessions.get(sessionId);
      return session !== undefined && session.exited === null && session.stream !== null;
    });
    const rollback = async (error) => {
      if (!state.reused) await this.disconnect({ connectionId }).catch(() => {});
      else if (openedSessionId !== null) await this.closeSession({ sessionId: openedSessionId }).catch(() => {});
      this.activeConnectionId = state.previousActiveConnectionId;
      throw new RemoteWorkspacePathError(error.message, REMOTE_WORKSPACE_OFFLINE);
    };
    if (!liveSession) {
      const opened = await this.openSession({ connectionId, openedBy: "agent" });
      if (!opened.ok) return rollback(opened.error);
      openedSessionId = opened.value.sessionId;
    }
    const selected = await this.selectConnection({ connectionId });
    if (!selected.ok) return rollback(selected.error);
    connection.agentRevealId = randomUUID();
    return connection;
  }

  /**
   * The live connection a binding works through: reuse one that is already up,
   * otherwise honor the binding's auto-connect flag — still inside the
   * operator-wide agentAutoConnect switch, exactly like ssh_connect_profile.
   * Either way the server becomes visible in the right-side panel, so the
   * operator can always see whose files the agent is editing.
   * @param {object} record - binding record.
   * @returns {Promise<object>} live connection record.
   * @throws {RemoteWorkspacePathError} when it cannot be brought up.
   */
  async requireRemoteWorkspaceConnection(record) {
    const previousActiveConnectionId = this.activeConnectionId;
    const savedProfile = this.requireProfileTable().get(record.profileId);
    const reusable = findReusableProfileConnection([...this.connections.values()], record.profileId, { reuseExisting: true, lookup: (id) => this.requireProfileTable().get(id), target: savedProfile });
    if (reusable !== null) {
      return this.revealRemoteWorkspaceConnection(reusable, { reused: true, previousActiveConnectionId });
    }
    const profile = savedProfile;
    if (profile === undefined) {
      throw new RemoteWorkspacePathError(`the SSH resource bound to this workspace no longer exists`, REMOTE_WORKSPACE_OFFLINE);
    }
    if (record.autoConnect !== true) {
      throw new RemoteWorkspacePathError(`remote workspace is offline: connect ${JSON.stringify(profile.name)} in the SSH panel, or enable auto-connect for this workspace`, REMOTE_WORKSPACE_OFFLINE);
    }
    if (!this.agentAutoConnect) {
      throw new RemoteWorkspacePathError(t(AUTO_CONNECT_DISABLED_MESSAGE), REMOTE_WORKSPACE_OFFLINE);
    }
    const knownConnectionIds = new Set(this.connections.keys());
    const connected = await this.profileConnect({ profileId: record.profileId, reuseExisting: true });
    if (!connected.ok) {
      throw new RemoteWorkspacePathError(`remote workspace is offline: ${connected.error.message}`, REMOTE_WORKSPACE_OFFLINE);
    }
    const connection = this.connections.get(connected.value.connectionId);
    if (connection === undefined) {
      throw new RemoteWorkspacePathError("remote workspace connection disappeared while connecting", REMOTE_WORKSPACE_OFFLINE);
    }
    return this.revealRemoteWorkspaceConnection(connection, {
      reused: knownConnectionIds.has(connection.connectionId),
      previousActiveConnectionId
    });
  }

  /**
   * The prompt paragraph for one Session, empty unless its directory is bound.
   * @param {object|undefined} session - Session whose prompt is assembled.
   * @returns {string} declaration of the remote root and the tools that reach it.
   */
  remoteWorkspacePromptFor(session) {
    if (session === undefined || session === null || this.remoteWorkspaces === null) return "";
    const directory = this.sessionDirectory(session);
    const binding = this.remoteBindingFor(directory);
    if (binding === undefined) return "";
    const profile = this.requireProfileTable().get(binding.record.profileId);
    if (profile === undefined) return "";
    return remoteWorkspacePromptText({
      workspacePath: binding.record.workspacePath,
      remotePath: binding.record.remotePath,
      resourceName: profile.name,
      username: profile.username,
      host: profile.host,
      port: profile.port,
      relative: binding.relative
    });
  }

  /**
   * Bindings the operator may edit, plus the workspace and resource choices to
   * bind them to. Workspace candidates come from DSH's own registry, so the
   * browser never guesses a canonical path.
   */
  async remoteWorkspaceList() {
    if (this.remoteWorkspaces === null) return { ok: false, error: fail("storage-not-ready", "remote workspace storage is not ready") };
    try {
      const connectedProfileIds = new Set([...this.connections.values()].map((connection) => connection.profileId).filter(Boolean));
      const bindings = [];
      for (const record of this.remoteWorkspaces.list()) {
        const profile = this.requireProfileTable().get(record.profileId);
        bindings.push({
          workspacePath: record.workspacePath,
          remotePath: record.remotePath,
          profileId: record.profileId,
          profileName: profile?.name ?? "",
          host: profile?.host ?? "",
          port: profile?.port ?? 22,
          username: profile?.username ?? "",
          autoConnect: record.autoConnect === true,
          connected: connectedProfileIds.has(record.profileId),
          ...(profile === undefined ? { missingResource: true } : {})
        });
      }
      const registry = this.ctx.get("workspaceRegistry");
      const workspaces = (registry?.list?.() ?? []).map((workspace) => ({
        path: workspace.path,
        title: workspace.title ?? workspace.path
      }));
      return { ok: true, value: { bindings, workspaces } };
    } catch (error) {
      return { ok: false, error: fail("remote-workspace-list-failed", error.message) };
    }
  }

  /**
   * Create or replace one binding. The workspace path must be one DSH itself
   * registered (a typo would otherwise bind a directory no session ever uses)
   * and the resource must still exist.
   */
  async remoteWorkspaceSave(request) {
    if (this.remoteWorkspaces === null) return { ok: false, error: fail("storage-not-ready", "remote workspace storage is not ready") };
    try {
      const profile = this.requireProfileTable().get(request.profileId);
      if (profile === undefined) return { ok: false, error: fail("no-profile", `SSH resource "${request.profileId}" does not exist`) };
      const registry = this.ctx.get("workspaceRegistry");
      const known = new Set((registry?.list?.() ?? []).map((workspace) => workspace.path));
      if (known.size > 0 && !known.has(request.workspacePath)) {
        return { ok: false, error: fail("no-workspace", `workspace "${request.workspacePath}" is not registered in DSH`) };
      }
      let remotePath;
      try {
        remotePath = normalizeRemoteRoot(request.remotePath);
      } catch (error) {
        return { ok: false, error: fail(REMOTE_WORKSPACE_OUTSIDE, error.message) };
      }
      const record = await this.remoteWorkspaces.save({
        workspacePath: request.workspacePath,
        profileId: request.profileId,
        remotePath,
        autoConnect: request.autoConnect === true
      });
      return { ok: true, value: { binding: {
        workspacePath: record.workspacePath,
        remotePath: record.remotePath,
        profileId: record.profileId,
        profileName: profile.name,
        host: profile.host,
        port: profile.port,
        username: profile.username,
        autoConnect: record.autoConnect === true,
        connected: [...this.connections.values()].some((connection) => connection.profileId === record.profileId)
      } } };
    } catch (error) {
      return { ok: false, error: fail("remote-workspace-save-failed", error.message) };
    }
  }

  /** Unbind one workspace. Unknown paths are an idempotent no-op. */
  async remoteWorkspaceDelete(request) {
    if (this.remoteWorkspaces === null) return { ok: false, error: fail("storage-not-ready", "remote workspace storage is not ready") };
    try {
      const removed = await this.remoteWorkspaces.remove(request.workspacePath);
      return { ok: true, value: { removed } };
    } catch (error) {
      return { ok: false, error: fail("remote-workspace-delete-failed", error.message) };
    }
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

  /**
   * Resolve a credential's primary factor plus its optional opposite-kind
   * secondary (dual-factor auth) from a refs triple. The passphrase slot is
   * shared: it holds the primary key's passphrase for key-primary records
   * and the secondary key's passphrase for password-primary records. The
   * secondary is optional — an unconfigured slot yields a single-factor auth.
   */
  async resolveCredentialAuth(refs, authKind) {
    const primary = await this.ctx.credentials.resolve(credentialRef(authKind === "password" ? refs.password : refs.privateKey));
    if (primary === undefined) return undefined;
    const passphrase = authKind === "key"
      ? await this.ctx.credentials.resolve(credentialRef(refs.passphrase))
      : undefined;
    const secondary = await this.ctx.credentials.resolve(credentialRef(authKind === "password" ? refs.privateKey : refs.password));
    const secondaryPassphrase = authKind === "password"
      ? await this.ctx.credentials.resolve(credentialRef(refs.passphrase))
      : undefined;
    return assembleAuth(authKind, primary.value, {
      passphraseValue: passphrase?.value,
      secondaryValue: secondary?.value,
      secondaryPassphraseValue: secondaryPassphrase?.value
    });
  }

  async connect(request) {
    let resolvedRequest = request;
    if (request.credentialId !== undefined) {
      try {
        const credential = this.requireCredentialTable().get(request.credentialId);
        if (credential === undefined) return { ok: false, error: fail("no-credential", `SSH credential "${request.credentialId}" does not exist`) };
        const refs = sharedCredentialRefs(request.credentialId);
        const auth = await this.resolveCredentialAuth(refs, credential.authKind);
        if (auth === undefined) return { ok: false, error: fail("credential-missing", `shared credential "${credential.name}" has no saved ${credential.authKind === "password" ? "password" : "private key"}`) };
        resolvedRequest = { ...request, auth };
      } catch (error) { return { ok: false, error: fail("credential-connect-failed", error.message) }; }
    }
    if (Array.isArray(resolvedRequest.proxyJumpProfileIds) && resolvedRequest.proxyJumpProfileIds.length > 0) {
      try {
        const seen = new Set();
        const proxyJump = [];
        for (const profileId of request.proxyJumpProfileIds) {
          if (seen.has(profileId)) return { ok: false, error: fail("jump-duplicate", t("同一条跳板链不能重复选择同一台服务器")) };
          seen.add(profileId);
          const profile = this.requireProfileTable().get(profileId);
          if (profile === undefined) return { ok: false, error: fail("no-profile", `jump-host profile "${profileId}" does not exist`) };
          const refs = profile.credentialId ? sharedCredentialRefs(profile.credentialId) : profileCredentialRefs(profileId);
          const auth = await this.resolveCredentialAuth(refs, profile.authKind);
          if (auth === undefined) return { ok: false, error: fail("credential-missing", `jump host "${profile.name}" has no saved credential`) };
          proxyJump.push({ host: profile.host, port: profile.port, username: profile.username, hostKeyMode: profile.hostKeyMode, auth });
        }
        return await this.connectInternal({ ...resolvedRequest, proxyJump });
      } catch (error) { return { ok: false, error: fail("profile-jump-connect-failed", error.message) }; }
    }
    return this.connectInternal(resolvedRequest);
  }

  async connectInternal(request, profileId = undefined, diagnostic) {
    const id = request.name ? `${request.name}-${randomUUID().slice(0, 8)}` : randomUUID();
    const connectConfig = {
      host: request.host,
      port: request.port ?? 22,
      username: request.username,
      readyTimeout: request.readyTimeout ?? 20000,
      keepaliveInterval: request.keepaliveInterval ?? KEEPALIVE_INTERVAL_MS,
      keepaliveCountMax: request.keepaliveCountMax ?? KEEPALIVE_COUNT_MAX
    };
    // Dual-factor devices require both factors on the same connection: apply
    // the primary and, when present, the secondary to the ssh2 config so the
    // auth handler can walk password → publickey in either server order.
    if (request.auth.password !== undefined) connectConfig.password = request.auth.password;
    if (request.auth.privateKey !== undefined) connectConfig.privateKey = request.auth.privateKey;
    if (request.auth.passphrase !== void 0) connectConfig.passphrase = request.auth.passphrase;
    if (request.auth.secondary?.kind === "key") {
      connectConfig.privateKey = request.auth.secondary.privateKey;
      if (request.auth.secondary.passphrase !== void 0) connectConfig.passphrase = request.auth.secondary.passphrase;
    } else if (request.auth.secondary?.kind === "password") {
      connectConfig.password = request.auth.secondary.password;
    }
    // Opt-in SSH agent forwarding (jump-host workflows): wire the local agent
    // into the config BEFORE the record exists — a missing agent is an
    // environment problem the user must fix, not a transient failure worth
    // retrying. On success every shell/exec channel on this connection
    // requests forwarding (ssh2 handles the auth-agent channel plumbing), and
    // the agent also becomes an additional auth method for the handshake.
    const agentApplied = applyAgentForwarding(connectConfig, request.agentForward === true);
    if (!agentApplied.ok) {
      return { ok: false, error: fail(agentApplied.error.code, agentApplied.error.message) };
    }
    const record = {
      id,
      client: null,
      hops: [],
      host: connectConfig.host,
      port: connectConfig.port,
      username: connectConfig.username,
      name: request.name,
      profileId,
      // Outbound proxy (null = direct). The record keeps the config only; the
      // password is resolved from the credential store below and never leaves
      // the host half.
      proxy: request.proxy ?? null,
      proxyRevision: request.proxyRevision,
      jumpOverride: request.jumpOverride,
      /** Socket dialed by the outbound proxy while its handshake is running. */
      pendingSocket: undefined,
      sessions: new Set(),
      sftp: null,
      tunnels: new Map(),
      // Transport health / self-healing state: keep the auth config around so
      // a dropped transport can be re-established transparently instead of
      // forcing the user to open a brand-new session.
      connectConfig,
      // Legacy-KEX policy for this connection: an explicit request disables
      // the automatic retry, because the user already told us what to use.
      legacyAlgorithms: request.legacy === true,
      legacyFallback: false,
      // Identification-string repair: ssh2's parser refuses a few banners that
      // OpenSSH accepts, reporting them as a bare "Invalid identification
      // string". Set only after such a real rejection, so a healthy peer never
      // takes that path; `bannerRepairNote` explains what was rewritten.
      bannerRepair: false,
      bannerRepairNote: null,
      // `legacy: false` is an explicit "modern only, do NOT downgrade" — the
      // automatic retry is opt-out, not merely opt-in.
      allowLegacyDowngrade: request.legacy === undefined,
      // Authentication-stage telemetry: which methods were offered, what the
      // server still accepts, whether a keyboard-interactive prompt was
      // served. Feeds the structured connect-failure diagnosis and the
      // one-shot keyboard-interactive → plain-password fallback.
      authTracker: createAuthTracker(),
      kbdFallbackTried: false,
      proxyJump: Array.isArray(request.proxyJump) ? request.proxyJump : [],
      // Host-key TOFU mode for this connection (undefined → accept-new default
      // resolved in attachHostVerifier). Persisted on the record so transparent
      // reconnects re-check with the same policy.
      hostKeyMode: request.hostKeyMode,
      dead: true,
      closing: false,
      connecting: true,
      reconnectTimer: null,
      reconnectAttempts: 0,
      reconnectWaiters: []
    };
    if (diagnostic === undefined) this.connections.set(id, record);
    else diagnostic.record = record;
    let connected;
    try {
      connected = await this.connectClient(record, request.retries ?? CONNECT_RETRIES, diagnostic);
    } catch (error) {
      try { record.client?.end(); } catch {}
      for (const hop of record.hops) { try { hop.end(); } catch {} }
      this.connections.delete(id);
      return { ok: false, error: fail("connect-failed", error?.message ?? String(error)) };
    } finally {
      record.connecting = false;
    }
    if (!connected.ok) {
      this.connections.delete(id);
      return connected;
    }
    if (diagnostic === undefined) this.attachTransportHandlers(record);
    const value = {
      connectionId: id,
      host: connectConfig.host,
      port: connectConfig.port,
      username: connectConfig.username
    };
    // See list(): the RPC gateway rejects `undefined` as a JSON value.
    if (request.name !== undefined) value.name = request.name;
    // Surface anything unusual about the handshake to the caller. Both warnings
    // can apply to one connection, so they accumulate rather than overwrite.
    const warnings = [];
    // A downgraded handshake must never be silent: a weakened transport is worse
    // than a slow one, because nobody thinks to upgrade the device afterwards.
    if (record.legacyFallback) {
      value.legacyFallback = true;
      warnings.push("This server offered no modern SSH key exchange; connected with the legacy diffie-hellman-group14-sha1 algorithm. The transport is weaker than the default — upgrade the device firmware when possible.");
    }
    // Nor must a rewritten banner: the peer is off-specification, and the user
    // should know the connection only exists because the line was repaired.
    if (record.bannerRepair) {
      value.bannerRepair = true;
      warnings.push(t(`对端的 SSH 横幅不符合 RFC 4253，ssh2 会直接拒绝这条连接；本次已按规范化后的横幅完成握手。${record.bannerRepairNote ?? ""}`));
    }
    if (warnings.length > 0) value.warning = warnings.join("\n");
    // A newly connected server is the natural target for the conversation,
    // even if the browser has not rendered its PTY yet.
    if (diagnostic === undefined) this.activeConnectionId = id;
    return {
      ok: true,
      value
    };
  }

  // ── host-key TOFU ──────────────────────────────────────────────────────────

  /**
   * Build an ssh2 `hostVerifier` (key, verify) => boolean for a host:port.
   * Decides accept/record/reject against the known_hosts store; on rejection
   * stashes a verdict on `state` so the caller surfaces a non-retriable error,
   * and on first-seen acceptance stashes a record-to-persist after `ready`.
   */
  makeHostVerifier(state, host, port, mode) {
    return (key) => {
      try {
        const algorithm = blobAlgorithm(key);
        const presented = keyFingerprint(key);
        const known = this.knownHosts?.get(host, port);
        const verdict = decideHostKey({ mode, known, presentedFingerprint: presented, algorithm });
        if (!verdict.accept) {
          state.hostKeyMismatch = { reason: verdict.reason, host, port, mode, expected: verdict.expected, got: verdict.got ?? presented };
          return false;
        }
        if (verdict.record) {
          state.hostKeyToRecord = { host, port, fingerprint: verdict.record.fingerprint, algorithm: verdict.record.algorithm };
        }
        return true;
      } catch (error) {
        state.hostKeyMismatch = { reason: "verifier-error", host, port, mode, message: error.message };
        return false;
      }
    };
  }

  /** Attach a TOFU verifier to an ssh2 connect config (no-op when off or store not ready). */
  attachHostVerifier(config, state, host, port, mode) {
    const effective = mode ?? DEFAULT_HOST_KEY_MODE;
    if (this.knownHosts === null || effective === "off") return;
    config.hostVerifier = this.makeHostVerifier(state, host, port, effective);
  }

  /** Persist a first-seen host key after a successful handshake. */
  async persistFirstSeenHostKey(state) {
    const pending = state.hostKeyToRecord;
    if (!pending) return;
    state.hostKeyToRecord = null;
    if (this.knownHosts !== null) {
      await this.knownHosts.record(pending.host, pending.port, { fingerprint: pending.fingerprint, algorithm: pending.algorithm });
    }
  }

  /** Turn a stashed host-key verdict into a non-retriable result error. */
  hostKeyError(m) {
    const where = `${m.host}:${m.port}`;
    if (m.reason === "unseen-host") {
      return fail("host-key-unseen", `host key for ${where} is not previously trusted (mode ${m.mode}). Presented SHA256:${m.got}; verify it out of band. Strict mode will not create a trust record; follow your approved process before changing the profile policy.`);
    }
    if (m.reason === "host-key-mismatch") {
      return fail("host-key-mismatch", t(`host key for ${where} changed (mode ${m.mode}). Expected SHA256:${m.expected}; presented SHA256:${m.got}. This may be a man-in-the-middle or a re-provisioned server. Verify it out of band; if legitimate, use "忘记主机指纹" and reconnect.`));
    }
    return fail("host-key-error", `host key verification error for ${where} (mode ${m.mode}): ${m.message ?? m.reason}`);
  }

  /**
   * Establish (or re-establish) the ssh2 transport of a connection record.
   * Transient network failures are retried with backoff; authentication
   * failures are not.
   */
  async connectClient(record, retries = CONNECT_RETRIES, diagnostic) {
    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (record.closing) {
        return { ok: false, error: fail("connect-cancelled", `connection "${record.id}" was closed`) };
      }
      // Build the jump chain first (if configured): each hop connects through
      // the previous one via forwardOut, producing a stream that becomes the
      // `sock` of the target connection. On failure the whole chain is torn down.
      let sock;
      // Outbound proxy first: it wraps the FIRST TCP dial — the first jump host
      // when a chain is configured, otherwise the target itself. Later hops
      // travel inside that transport, exactly like OpenSSH's ProxyCommand.
      let password;
      if (record.profileId !== undefined) {
        const lookup = (id) => this.requireProfileTable().get(id);
        const current = () => {
          const saved = lookup(record.profileId);
          return saved && matchesRoute(record, record.jumpOverride ? { ...saved, proxyJump: record.jumpOverride } : saved, lookup);
        };
        const stale = () => ({ ok: false, error: fail("route-changed", "Saved SSH route changed. Open a new connection.") });
        if (!current()) return stale();
        if (record.proxy) {
          if (diagnostic) diagnostic.stage = "proxy";
          try {
            const ref = credentialRef(profileProxyPasswordRef(record.profileId, record.proxyRevision));
            const secret = await this.ctx.credentials.resolve(ref);
            if (secret !== undefined && typeof secret?.value !== "string") throw new Error();
            password = secret?.value;
          } catch {
            return { ok: false, error: fail("proxy-auth", "Cannot read the proxy credential") };
          }
          if (!current()) return stale();
          if (record.closing) return { ok: false, error: fail("connect-cancelled", "Connection closed") };
        }
      }
      if (record.proxy) {
        // The proxy is its own diagnostic stage: "the proxy refused us" and
        // "the server is unreachable" are different problems with different
        // owners, and the report is what the operator acts on.
        if (diagnostic) diagnostic.stage = "proxy";
        try {
          sock = await connectThroughProxy(record.proxy, proxyDialTarget(record), {
            password,
            timeoutMs: Math.min(record.connectConfig.readyTimeout ?? 20000, 15000),
            // Cancellation has to reach the socket while the handshake is still
            // running: publish it on the record so cancelProfileConnect can
            // destroy it instead of waiting for the timeout.
            onSocket: (socket) => { record.pendingSocket = socket; }
          });
          diagnostic?.mark("proxy");
        } catch (error) {
          record.pendingSocket = undefined;
          lastError = error;
          // Cancellation is not a proxy failure: destroying the pending socket
          // is what "cancel" does, so report it as such instead of surfacing a
          // scary "proxy closed the connection" for a user-initiated action.
          if (record.closing) return { ok: false, error: fail("connect-cancelled", `connection "${record.id}" was closed`) };
          // A rejected credential is permanent: retrying it only risks a
          // lockout, and the honest answer is not "server unreachable".
          if (isProxyAuthError(error)) {
            return { ok: false, error: fail("proxy-auth", `${t("代理认证失败")} (${record.proxy.host}:${record.proxy.port}): ${error.message}`) };
          }
          // A proxy that refuses this target (policy, 4xx/5xx, unsupported
          // request) will refuse it again: surface it instead of spending the
          // retry budget and flattening the code to "connect-failed".
          if (!isTransientProxyError(error)) {
            return { ok: false, error: fail(error.code ?? "proxy-refused", error.message) };
          }
          if (record.closing || attempt >= retries) break;
          await this.sleep(Math.min(2000, 500 * 2 ** attempt));
          continue;
        }
      }
      if (record.proxyJump.length > 0) {
        try {
          if (diagnostic) diagnostic.stage = "jump";
          const chain = await this.connectChain(record.proxyJump, record.connectConfig.host, record.connectConfig.port, { initialSock: sock, diagnostic: diagnostic !== undefined });
          diagnostic?.mark("jump");
          // A reconnect used to overwrite this list without closing the old
          // clients, leaking one SSH transport (and now one proxy connection)
          // per reconnect.
          for (const hop of record.hops ?? []) { try { hop.end(); } catch {} }
          record.pendingSocket = undefined;
          record.hops = chain.hops;
          sock = chain.sock;
        } catch (error) {
          lastError = error;
          // The proxy socket seeded this attempt; a failed chain leaves it open.
          try { sock?.destroy?.(); } catch {}
          sock = undefined;
          // The published socket is gone: leaving it here let cancel/disconnect
          // destroy a dead object and made the record look mid-handshake.
          record.pendingSocket = undefined;
          if (error?.code === "host-key-mismatch" || error?.code === "host-key-unseen" || error?.code === "host-key-error") {
            return { ok: false, error: fail(error.code, error.message) };
          }
          if (attempt >= retries) break;
          await this.sleep(Math.min(2000, 500 * 2 ** attempt));
          continue;
        }
      }
      if (diagnostic) {
        diagnostic.stage = sock === undefined ? "network" : "handshake";
      }
      // A peer whose banner ssh2 refused gets one more attempt with that line
      // normalized first (ssh-banner.js). This is reached only after such a real
      // rejection, so a healthy peer keeps ssh2's own socket handling.
      if (record.bannerRepair) {
        try {
          sock = await this.openRepairedSock(record, sock);
        } catch (error) {
          lastError = error;
          for (const hop of record.hops) { try { hop.end(); } catch {} }
          record.hops = [];
          try { sock?.destroy?.(); } catch {}
          sock = undefined;
          record.pendingSocket = undefined;
          if (record.closing || attempt >= retries) break;
          await this.sleep(Math.min(2000, 500 * 2 ** attempt));
          continue;
        }
      }
      const client = new Client();
      record.client = client;
      try {
        await new Promise((resolve, reject) => {
          // ssh2 can emit several protocol errors while a handshake is dying
          // (observed live: "Connection lost before handshake" twice in a
          // row). The first event settles the wait; the standing error
          // listener must outlive it, because an 'error' emission with zero
          // listeners crashes the whole DSH process. A cancelled connect is
          // broken out of via the close event below.
          let settled = false;
          const onReady = () => { if (!settled) { settled = true; resolve(); } };
          const onError = (cause) => { if (!settled) { settled = true; reject(cause); } };
          const onClose = () => { if (!settled) { settled = true; reject(new Error("connection closed before handshake completed")); } };
          client.once("ready", onReady);
          if (diagnostic) {
            client.once("connect", () => {
              // An injected socket is already connected, so ssh2 emits this at
              // once for a proxy/jump transport too. Only a direct dial proves
              // the network stage; otherwise the proxy stage already covered it.
              if (!record.proxy) diagnostic.mark("network");
              diagnostic.stage = "handshake";
            });
            client.on("handshake", () => {
              diagnostic.mark("handshake");
              diagnostic.stage = "authentication";
            });
          }
          client.on("error", onError);
          client.once("close", onClose);
          const config = { ...record.connectConfig };
          // Single source of truth for the legacy KEX set: `legacy: true`
          // seeds the flag, an automatic downgrade flips it mid-loop, and this
          // is the only place a handshake's options are assembled (so the two
          // paths can never drift apart).
          if (record.legacyAlgorithms) {
            config.algorithms = { ...(config.algorithms ?? {}), ...LEGACY_VRP_ALGORITHMS };
          }
          // Keyboard-interactive support: only when a saved password exists to
          // answer prompts with, and never on the plain-password fallback
          // attempt (where the device killed the transport mid-prompt).
          const hasPassword = record.connectConfig.password !== undefined;
          config.tryKeyboard = hasPassword && !record.kbdFallbackTried;
          if (config.tryKeyboard) {
            client.on("keyboard-interactive", (name, instructions, instructionsLang, prompts, finish) => {
              record.authTracker.kbdSeen = true;
              finish(prompts.map(() => record.connectConfig.password));
            });
          }
          // ssh2's own default handler walks the same method order; this one
          // additionally records what was tried and what the server accepts,
          // so a failed login produces a diagnosis instead of a bare line.
          config.authHandler = makeAuthHandler(record.authTracker, {
            hasPassword,
            hasPrivateKey: record.connectConfig.privateKey !== undefined,
            // A forwarded agent doubles as an auth source (ssh2's separate
            // "agent" method), so a keyless resource can still log in.
            hasAgent: typeof record.connectConfig.agent === "string",
            tryKeyboard: config.tryKeyboard
          });
          if (sock !== undefined) config.sock = sock;
          // ssh2 owns the socket from here; cancellation goes through client.end().
          record.pendingSocket = undefined;
          this.attachHostVerifier(config, record, record.host, record.port, record.hostKeyMode);
          if (diagnostic && config.hostVerifier) {
            const verify = config.hostVerifier;
            config.hostVerifier = (key) => {
              const accepted = verify(key);
              if (!accepted) diagnostic.stage = "fingerprint";
              else diagnostic.mark("fingerprint", record.hostKeyToRecord ? "unrecorded" : "ok");
              return accepted;
            };
          }
          client.connect(config);
        });
        record.dead = false;
        record.reconnectAttempts = 0;
        if (diagnostic) diagnostic.mark("authentication");
        else await this.persistFirstSeenHostKey(record);
        return { ok: true };
      } catch (error) {
        // Host-key TOFU rejection is never transient: surface it, don't retry.
        if (record.hostKeyMismatch) {
          for (const hop of record.hops) { try { hop.end(); } catch {} }
          record.hops = [];
          try { sock?.destroy?.(); } catch {}
          sock = undefined;
          return { ok: false, error: this.hostKeyError(record.hostKeyMismatch) };
        }
        lastError = error;
        // A cancelled connect must not spend its remaining retry attempts.
        if (record.closing) {
          try { sock?.destroy?.(); } catch {}
          sock = undefined;
          break;
        }
        // Tear down hops on failure so the retry starts fresh; the proxy
        // socket (or the chain's final stream) is ours to release too.
        for (const hop of record.hops) { try { hop.end(); } catch {} }
        record.hops = [];
        try { sock?.destroy?.(); } catch {}
        sock = undefined;
        // ssh2's ident parser refuses a handful of banners that OpenSSH accepts
        // and reports them as a bare "Invalid identification string" — naming
        // neither the peer nor the offending line. Retry ONCE with that line
        // normalized. Like the KEX downgrade below, this consumes an attempt on
        // purpose and the loop bound is widened, so a caller that passed
        // retries:0 still gets the chance; otherwise the device would look
        // simply unreachable.
        if (!record.bannerRepair && isIdentMismatchError(error)) {
          record.bannerRepair = true;
          this.log(`SSH ${record.host}:${record.port} returned an identification string ssh2 refuses; retrying once with that line normalized so the handshake can proceed.`);
          if (attempt >= retries) retries += 1;
          continue;
        }
        // Only when the user did not ask for legacy explicitly: a shared
        // KEX-less handshake means this peer may be an old VRP switch, so
        // retry ONCE with the legacy algorithm set and remember that we did.
        //
        // This consumes a retry attempt on purpose — but the loop bound is
        // widened by one while the downgrade is still available, so a caller
        // that passed retries:0 (or a small budget) still gets the legacy
        // chance. Otherwise a modern-only handshake failure would be reported
        // for a device the plugin can actually reach.
        if (!record.legacyAlgorithms && record.allowLegacyDowngrade && isKexMismatchError(error)) {
          record.legacyAlgorithms = true;
          record.legacyFallback = true;
          this.log(`SSH ${record.host}:${record.port} offered no modern key exchange; retrying with legacy algorithms (diffie-hellman-group14-sha1). The transport is weaker than the default — reachable, but prefer upgrading the device if you can.`);
          if (attempt >= retries) retries += 1;
          continue;
        }
        // Devices whose firmware aborts the transport while a keyboard-
        // interactive round-trip is in flight get ONE plain-password retry
        // (tryKeyboard off, so the interactive method is never offered). Only
        // fires after auth provably started — otherwise it is a plain network
        // failure and the retry loop's own policy applies.
        if (!record.kbdFallbackTried && wasAuthCut(record.authTracker, error)) {
          record.kbdFallbackTried = true;
          this.log(`SSH ${record.host}:${record.port} dropped the transport during authentication; retrying once with the plain password method only.`);
          if (attempt >= retries) retries += 1;
          continue;
        }
        if (!isTransientConnectError(error) || attempt >= retries) break;
        await this.sleep(Math.min(2000, 500 * 2 ** attempt));
      }
    }
    if (record.closing) {
      return { ok: false, error: fail("connect-cancelled", `connection "${record.id}" was closed`) };
    }
    // Exhausted retries at the proxy stage keep their own code: "the proxy is
    // unreachable" is a different problem from "the SSH handshake failed", and
    // flattening it to connect-failed hides that from the diagnostic report.
    if (lastError instanceof ProxyError) {
      return { ok: false, error: fail(lastError.code, `${record.username}@${record.host}:${record.port}: ${lastError.message}`) };
    }
    // Structured diagnosis instead of ssh2's bare one-liner: what stage died,
    // which methods were tried, what the server still accepts, and the next
    // steps worth trying. The code stays `connect-failed` so existing callers
    // (and their matching) are unaffected.
    const diagnosis = classifyConnectFailure(lastError, record.authTracker, {
      hasPassword: record.connectConfig.password !== undefined,
      hasPrivateKey: record.connectConfig.privateKey !== undefined
    });
    return {
      ok: false,
      error: fail("connect-failed", formatConnectFailure(diagnosis, `${record.username}@${record.host}:${record.port}`))
    };
  }

  /**
   * Obtain the transport for a banner-repaired attempt: the peer's
   * identification line has to be read and normalized before ssh2 ever sees it,
   * which means the plugin owns the byte stream instead of ssh2.
   *
   * `upstream` is the jump chain's forwarded stream when there is one — it is
   * spliced the same way, because a hop stream is just as opaque as a socket to
   * whatever the final host writes on it. Otherwise the TCP connection is ours,
   * and a failure here is an ordinary connect failure the caller's retry policy
   * already knows how to classify.
   */
  async openRepairedSock(record, upstream) {
    let sock = upstream;
    if (sock === undefined) {
      const { host, port } = record.connectConfig;
      sock = net.createConnection({ host, port });
      // Standing listener first: an 'error' emission with no listener crashes
      // the DSH process, and pre-handshake failures are surfaced through the
      // banner read below rather than through this socket.
      sock.on("error", () => {});
      await new Promise((resolve, reject) => {
        const onConnect = () => { sock.off("error", onReject); resolve(); };
        const onReject = (error) => reject(error);
        sock.once("connect", onConnect);
        sock.once("error", onReject);
      });
    }
    const { stream, plan } = await withRepairedBanner(sock, {
      // Never outlast the handshake budget the user set for this connection.
      timeoutMs: Math.min(record.connectConfig.readyTimeout ?? 20000, 10000)
    });
    record.bannerRepairNote = plan.reason === "" ? null : plan.reason;
    return stream;
  }

  /**
   * Build one full jump chain: hop clients connected through in order, each
   * forwarding a stream to the next destination, ending with a stream usable
   * as the `sock` of the target connection. Returns the final stream and the
   * list of hop clients (for teardown). Each hop config is an inline object
   * {host, port, username, auth, readyTimeout}.
   */
  async connectChain(proxyJump, targetHost, targetPort, { initialSock, diagnostic = false } = {}) {
    const hops = [];
    // Seeded by the outbound proxy when one is configured: the first hop then
    // speaks through the tunnel instead of dialling TCP itself. Named options
    // keep a stray boolean from being read as a socket.
    let sock = initialSock;
    for (let index = 0; index < proxyJump.length; index += 1) {
      const hopConfig = proxyJump[index];
      const hopConnectConfig = {
        host: hopConfig.host,
        port: hopConfig.port ?? 22,
        username: hopConfig.username,
        // Jump hosts are ordinary SSH servers; legacy KEX is NOT forced on
        // them, so an old switch as a jump host would need its own explicit
        // `legacy` support. The legacy downgrade applies to the target
        // connection (the one that terminates at the device).
        readyTimeout: hopConfig.readyTimeout ?? (diagnostic ? 7000 : 20000)
      };
      // Primary + optional secondary factor (dual-factor jump devices): the
      // hop's auth handler walks methods from whatever is configured.
      if (hopConfig.auth?.password !== undefined) hopConnectConfig.password = hopConfig.auth.password;
      if (hopConfig.auth?.privateKey !== undefined) {
        hopConnectConfig.privateKey = hopConfig.auth.privateKey;
        if (hopConfig.auth.passphrase !== void 0) hopConnectConfig.passphrase = hopConfig.auth.passphrase;
      }
      if (hopConfig.auth?.secondary?.kind === "key") {
        hopConnectConfig.privateKey = hopConfig.auth.secondary.privateKey;
        if (hopConfig.auth.secondary.passphrase !== void 0) hopConnectConfig.passphrase = hopConfig.auth.secondary.passphrase;
      } else if (hopConfig.auth?.secondary?.kind === "password") {
        hopConnectConfig.password = hopConfig.auth.secondary.password;
      }
      // Jump hosts get the same keyboard-interactive support as targets: an
      // MFA-prompting bastion is exactly where a saved password answers prompts.
      const hopTracker = createAuthTracker();
      if (hopConnectConfig.password !== undefined) {
        hopConnectConfig.tryKeyboard = true;
        hopConnectConfig.authHandler = makeAuthHandler(hopTracker, {
          hasPassword: true, hasPrivateKey: hopConnectConfig.privateKey !== undefined, tryKeyboard: true
        });
      }
      if (sock !== undefined) hopConnectConfig.sock = sock;
      const hopState = { hostKeyMismatch: null, hostKeyToRecord: null };
      this.attachHostVerifier(hopConnectConfig, hopState, hopConnectConfig.host, hopConnectConfig.port, hopConfig.hostKeyMode);
      const hopClient = new Client();
      try {
        await new Promise((resolve, reject) => {
          // Standing error listener for the hop's whole life: ssh2 may emit a
          // second protocol error after the first one settled this promise,
          // and an unhandled 'error' crashes the DSH process.
          let settled = false;
          if (hopConnectConfig.tryKeyboard) {
            hopClient.on("keyboard-interactive", (name, instructions, instructionsLang, prompts, finish) => {
              hopTracker.kbdSeen = true;
              finish(prompts.map(() => hopConnectConfig.password));
            });
          }
          hopClient.once("ready", () => { if (!settled) { settled = true; resolve(); } });
          hopClient.on("error", (cause) => { if (!settled) { settled = true; reject(cause); } });
          hopClient.connect(hopConnectConfig);
        });
        if (!diagnostic) await this.persistFirstSeenHostKey(hopState);
      } catch (error) {
        for (const h of hops) { try { h.end(); } catch {} }
        if (hopState.hostKeyMismatch) {
          const m = hopState.hostKeyMismatch;
          const hostKeyFailure = this.hostKeyError(m);
          const hopError = new Error(`proxyJump hop ${index + 1} (${hopConnectConfig.username}@${hopConnectConfig.host}:${hopConnectConfig.port}): ${hostKeyFailure.message}`);
          hopError.code = hostKeyFailure.code;
          throw hopError;
        }
        throw new Error(`proxyJump hop ${index + 1} (${hopConnectConfig.username}@${hopConnectConfig.host}:${hopConnectConfig.port}): ${error.message}`);
      }
      hops.push(hopClient);
      // forwardOut to the next destination: the next hop, or the final target.
      const next = index + 1 < proxyJump.length ? proxyJump[index + 1] : null;
      const nextHost = next !== null ? next.host : targetHost;
      const nextPort = next !== null ? (next.port ?? 22) : targetPort;
      sock = await new Promise((resolve, reject) => {
        hopClient.forwardOut("127.0.0.1", 0, nextHost, nextPort, (error, stream) => {
          if (error) {
            for (const h of hops) { try { h.end(); } catch {} }
            reject(new Error(`proxyJump hop ${index + 1} forwardOut to ${nextHost}:${nextPort}: ${error.message}`));
          } else {
            resolve(stream);
          }
        });
      });
    }
    return { hops, sock };
  }

  sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** Wire transport-loss handlers to the record's current client. */
  /**
   * Defensive logging: ctx.logger is not wired in the DSH host, so console
   * output is what reaches ~/.dsh/web.log. Without this, a security-relevant
   * decision (a downgraded SSH handshake) would leave no trace anywhere.
   */
  log(message) {
    try { this.ctx?.logger?.warn?.(message); } catch {}
    try { console.warn("[dsh-ssh-ops]", message); } catch {}
  }

  attachTransportHandlers(record) {
    const client = record.client;
    client.on("error", (error) => this.handleTransportLoss(record, client, error));
    client.on("close", () => this.handleTransportLoss(record, client, null));
  }

  /**
   * The transport died under us (idle NAT drop, network blip, server reset).
   * Mark the record dead, retire its shell sessions and SFTP channel, then
   * schedule a transparent reconnect so later operations self-heal instead of
   * forcing a brand-new session every time.
   */
  /**
   * Stop every listener routed through this SSH connection. Closing a
   * net.Server stops accepting new connections without touching sockets
   * already piped to channels (those die with the SSH client); remote-forward
   * tunnels have no listener — the server side dies with the transport — so
   * only the tcp-connection bridge is detached. DB tunnel listeners live in
   * DbOpsManager rather than conn.tunnels and need the same lifecycle.
   */
  closeConnectionTunnels(conn) {
    for (const tunnel of conn.tunnels.values()) {
      tunnel.active = false;
      if (tunnel.bridgeInfo?.bridge) {
        try { conn.client?.removeListener("tcp connection", tunnel.bridgeInfo.bridge); } catch {}
      }
      if (tunnel.server) {
        try { tunnel.server.close(() => {}); } catch {}
        // A server-level error during/after close must not find zero
        // listeners — that throws and kills the host (#32).
        try { tunnel.server.on("error", () => {}); } catch {}
      }
    }
    conn.tunnels.clear();
    try { this.dbOps?.closeForSshConnection?.(conn.id); } catch {}
  }

  handleTransportLoss(record, client, error) {
    if (record.closing || record.client !== client || record.dead) return;
    record.dead = true;
    const transportCode = typeof error?.code === "string" && /^[A-Z0-9_]{1,40}$/.test(error.code) ? error.code
      : error?.level === "client-timeout" ? "timeout" : error ? "error" : "close";
    this.log(`SSH transport lost: connection=${record.id}, reason=${transportCode}, sessions=${record.sessions.size}`);
    // A session-scoped tier switch is memory-only by design and must not
    // outlive the transport it was made on. The self-healing reconnect below
    // reuses this very record, so clearing it here is what makes the panel's
    // "断开或重连后恢复资源/全局设置" promise true instead of leaving a
    // forgotten allowAll in force after a network blip.
    record.execPolicyOverride = undefined;
    record.sftp = null;
    for (const sessionId of [...record.sessions]) {
      const session = this.sessions.get(sessionId);
      if (session) {
        this.recordExit(session, { code: 1, reason: "transport-lost" });
        session.stream = null;
        this.rememberExit(sessionId, session.exited);
      }
      this.sessions.delete(sessionId);
    }
    record.sessions.clear();
    this.closeConnectionTunnels(record);
    this.scheduleReconnect(record);
  }

  /** Auto-reconnect a dead record with capped exponential backoff. */
  scheduleReconnect(record) {
    if (record.closing || !record.dead || record.reconnectTimer !== null) return;
    const delay = Math.min(
      RECONNECT_MAX_DELAY_MS,
      RECONNECT_BASE_DELAY_MS * 2 ** Math.min(record.reconnectAttempts, 5)
    );
    record.reconnectAttempts += 1;
    record.reconnectTimer = setTimeout(async () => {
      try {
        record.reconnectTimer = null;
        if (record.closing || !record.dead) return;
        const connected = await this.connectClient(record, 0);
        if (!connected.ok) {
          // A host-key mismatch/unseen must NOT trigger a reconnect storm against
          // a possibly re-provisioned or impersonated server: stop retrying and
          // let the operator decide (forget the key or investigate).
          const code = connected.error?.code;
          // Permanent failures must not be retried forever. host-key problems
          // were already here; the proxy codes join them because a rejected
          // credential or a policy refusal will be rejected again — retrying it
          // every 30s is exactly the lockout risk the design warns about.
          if (code === "host-key-mismatch" || code === "host-key-unseen" || code === "host-key-error"
            || code === "route-changed" || code === "proxy-auth" || code === "proxy-refused" || code === "connect-cancelled") {
            for (const waiter of record.reconnectWaiters.splice(0)) waiter(false);
            return;
          }
          this.scheduleReconnect(record);
          return;
        }
        this.attachTransportHandlers(record);
        this.log(`SSH transport restored: connection=${record.id}`);
        for (const tunnel of record.tunnels.values()) {
          if (tunnel.kind === "remote" && tunnel.bridgeInfo?.bridge) {
            record.client.prependListener("tcp connection", tunnel.bridgeInfo.bridge);
          }
          tunnel.active = true;
        }
        const waiters = record.reconnectWaiters.splice(0);
        for (const waiter of waiters) waiter(true);
      } catch (error) {
        // Timer callbacks have no caller to observe a rejection. Stop retries
        // on unexpected failures, including failures in Cordis service proxies.
        record.dead = true;
        try { record.client?.end(); } catch {}
        for (const hop of record.hops ?? []) { try { hop.end(); } catch {} }
        record.hops = [];
        for (const waiter of record.reconnectWaiters.splice(0)) { try { waiter(false); } catch {} }
        try { console.warn("[dsh-ssh-ops] Automatic reconnect stopped after an unexpected error:", error); } catch {}
      }
    }, delay);
  }

  /**
   * Wait until the record's transport is usable. If it is dead, waits for the
   * in-flight reconnect (bounded). Resolves false only when the connection was
   * explicitly closed or reconnect did not complete in time.
   */
  ensureAlive(record, timeoutMs = RECONNECT_WAIT_MS) {
    if (record.closing) return Promise.resolve(false);
    if (!record.dead) return Promise.resolve(true);
    return new Promise((resolve) => {
      const waiter = (alive) => {
        clearTimeout(timer);
        resolve(alive);
      };
      const timer = setTimeout(() => {
        const index = record.reconnectWaiters.indexOf(waiter);
        if (index !== -1) record.reconnectWaiters.splice(index, 1);
        resolve(false);
      }, timeoutMs);
      record.reconnectWaiters.push(waiter);
    });
  }

  requireProfileTable() {
    if (this.profileTable === null) throw new Error("SSH resource storage is not ready");
    return this.profileTable;
  }

  requireKnownHostTable() {
    if (this.knownHostTable === null) throw new Error("known-host storage is not ready");
    return this.knownHostTable;
  }

  requireGroupTable() {
    if (this.groupTable === null) throw new Error("SSH resource storage is not ready");
    return this.groupTable;
  }

  requireCredentialTable() {
    if (this.credentialTable === null) throw new Error("SSH credential storage is not ready");
    return this.credentialTable;
  }

  async credentialPublic(credentialId, record) {
    const refs = sharedCredentialRefs(credentialId);
    const primaryRef = record.authKind === "password" ? refs.password : refs.privateKey;
    const secondaryRef = record.authKind === "password" ? refs.privateKey : refs.password;
    const [primary, passphrase, secondary] = await Promise.all([
      this.ctx.credentials.describe(credentialRef(primaryRef)),
      this.ctx.credentials.describe(credentialRef(refs.passphrase)),
      this.ctx.credentials.describe(credentialRef(secondaryRef))
    ]);
    return { credentialId, name: record.name, authKind: record.authKind, credentialConfigured: primary.configured, passphraseConfigured: passphrase.configured, secondaryConfigured: secondary.configured };
  }

  async credentialList() {
    try {
      const credentials = await Promise.all([...this.requireCredentialTable().entries()].map(async ([id, record]) => await this.credentialPublic(id, record)));
      credentials.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
      return { ok: true, value: { credentials } };
    } catch (error) { return { ok: false, error: fail("credential-list-failed", error.message) }; }
  }

  async credentialSave(request) {
    try {
      const table = this.requireCredentialTable();
      const credentialId = request.credentialId ?? randomUUID();
      const previous = table.get(credentialId);
      if (request.credentialId !== undefined && previous === undefined) return { ok: false, error: fail("no-credential", `SSH credential "${credentialId}" does not exist`) };
      const now = new Date().toISOString();
      const record = { name: request.name.trim(), authKind: request.authKind, createdAt: previous?.createdAt ?? now, updatedAt: now };
      await table.put(credentialId, record);
      return { ok: true, value: { credential: await this.credentialPublic(credentialId, record), credentialRefs: sharedCredentialRefs(credentialId) } };
    } catch (error) { return { ok: false, error: fail("credential-save-failed", error.message) }; }
  }

  async credentialDelete(request) {
    try {
      const table = this.requireCredentialTable();
      if (table.get(request.credentialId) === undefined) return { ok: true, value: { deleted: false } };
      const usedBy = [...this.requireProfileTable().entries()].find(([, profile]) => profile.credentialId === request.credentialId || profile.proxyJump?.some((hop) => hop.credentialId === request.credentialId));
      if (usedBy) return { ok: false, error: fail("credential-in-use", t("此凭据仍被 SSH 资源或跳板机引用；请先改用其他凭据")) };
      await Promise.all(Object.values(sharedCredentialRefs(request.credentialId)).map(async (ref) => await this.ctx.credentials.unset(credentialRef(ref))));
      await table.delete(request.credentialId);
      return { ok: true, value: { deleted: true } };
    } catch (error) { return { ok: false, error: fail("credential-delete-failed", error.message) }; }
  }

  groupPublic(groupId, record) {
    const profileCount = [...this.requireProfileTable().entries()].filter(([, profile]) => profile.groupId === groupId).length;
    return { groupId, name: record.name, profileCount };
  }

  async profilePublic(profileId, record) {
    const shared = record.credentialId ? this.requireCredentialTable().get(record.credentialId) : undefined;
    const refs = shared ? sharedCredentialRefs(record.credentialId) : profileCredentialRefs(profileId);
    const primaryRef = record.authKind === "password" ? refs.password : refs.privateKey;
    const secondaryRef = record.authKind === "password" ? refs.privateKey : refs.password;
    const [primary, passphrase, secondary, proxyPassword] = await Promise.all([
      this.ctx.credentials.describe(credentialRef(primaryRef)),
      this.ctx.credentials.describe(credentialRef(refs.passphrase)),
      this.ctx.credentials.describe(credentialRef(secondaryRef)),
      this.ctx.credentials.describe(credentialRef(profileProxyPasswordRef(profileId, record.proxyRevision)))
    ]);
    const connected = [...this.connections.values()].some((connection) => connection.profileId === profileId && matchesRoute(connection, record, (id) => this.requireProfileTable().get(id)));
    const group = record.groupId === null ? undefined : this.requireGroupTable().get(record.groupId);
    return {
      profileId,
      name: record.name,
      host: record.host,
      port: record.port,
      username: record.username,
      authKind: record.authKind,
      hostKeyMode: record.hostKeyMode ?? DEFAULT_HOST_KEY_MODE,
      agentForward: record.agentForward === true,
      ...(record.downloadRemoteHash === true ? { downloadRemoteHash: true } : {}),
      credentialId: shared ? record.credentialId : null,
      credentialName: shared?.name ?? null,
      proxyJump: record.proxyJump ?? [],
      defaultProjectPath: record.defaultProjectPath ?? null,
      loginCommand: record.loginCommand ?? null,
      execPolicy: ["standard", "custom", "allowAll"].includes(record.execPolicy) ? record.execPolicy : null,
      proxy: record.proxy ?? null,
      proxyPasswordConfigured: proxyPassword.configured,
      groupId: group === undefined ? null : record.groupId,
      groupName: group?.name ?? null,
      credentialConfigured: primary.configured,
      passphraseConfigured: passphrase.configured,
      secondaryConfigured: secondary.configured,
      connected
    };
  }

  async profileMentionList() {
    try {
      const live = new Map();
      for (const connection of this.connections.values()) {
        if (!connection.profileId) continue;
        const group = live.get(connection.profileId) ?? [];
        group.push(connection);
        live.set(connection.profileId, group);
      }
      const profiles = [...this.requireProfileTable().entries()].map(([profileId, record]) => {
        const connection = findReusableProfileConnection(live.get(profileId) ?? [], profileId, { reuseExisting: true, lookup: (id) => this.requireProfileTable().get(id), target: record });
        const { name, host, port, username } = record;
        return { profileId, name, host, port, username, connectionId: connection?.id ?? null };
      });
      return { ok: true, value: { profiles } };
    } catch (error) {
      return { ok: false, error: fail("profile-list-failed", error.message) };
    }
  }

  async profileConnectionStatus() {
    const ids = new Set();
    for (const connection of this.connections.values()) {
      if (connection.profileId && !connection.dead) ids.add(connection.profileId);
    }
    return { ok: true, value: { profileIds: [...ids] } };
  }

  async profileList() {
    try {
      const profiles = await Promise.all(
        [...this.requireProfileTable().entries()].map(async ([profileId, record]) => await this.profilePublic(profileId, record))
      );
      profiles.sort((left, right) => left.name.localeCompare(right.name, "zh-Hans-CN"));
      return { ok: true, value: { profiles } };
    } catch (error) {
      return { ok: false, error: fail("profile-list-failed", error.message) };
    }
  }

  async resourceBackupExport(request) {
    try {
      const data = await collectResourceBackup(this);
      return { ok: true, value: { archive: await encryptResourceBackup(data, request.password) } };
    } catch { return { ok: false, error: fail("backup-export-failed", t("导出失败，请检查服务器资源和凭据库。")) }; }
  }

  async openSshImport(request) {
    const importing = request.selection !== undefined;
    if (importing && this.openSshImportBusy) {
      return { ok: false, error: fail("ssh-config-busy", t("SSH 配置正在导入。")) };
    }
    if (importing) this.openSshImportBusy = true;
    try {
      const entries = await scanOpenSshConfig();
      const fingerprint = createHash("sha256").update(JSON.stringify(entries)).digest("hex");
      const key = (name) => name.toLowerCase();
      const existing = new Map([...this.requireProfileTable().entries()].map(([profileId, profile]) => [key(profile.name), { ...profile, profileId }]));
      if (!importing) {
        return { ok: true, value: { preview: {
          fingerprint, entries: entries.map((entry) => ({ ...entry, existing: existing.has(key(entry.name)) }))
        } } };
      }
      if (request.selection.fingerprint !== fingerprint) {
        return { ok: false, error: fail("ssh-config-changed", t("SSH 配置已变化，请重新打开导入预览。")) };
      }

      const byName = new Map(entries.map((entry) => [key(entry.name), entry]));
      const available = new Map();
      for (const [name, profile] of existing) {
        const entry = byName.get(name);
        if (entry && !entry.unsupported && profile.host === entry.host && profile.port === entry.port && profile.username === entry.username) {
          available.set(name, profile.profileId);
        }
      }
      const selected = new Set(request.selection.names.map(key));
      const pending = entries.filter((entry) => selected.has(key(entry.name)) && !existing.has(key(entry.name)));
      const skipped = entries.filter((entry) => selected.has(key(entry.name)) && existing.has(key(entry.name))).map((entry) => entry.name);
      const failed = [];
      const details = [];
      let created = 0;
      // Save dependencies first so a missing or failed jump is never imported
      // as an accidental direct connection. Store every hop in configured order.
      while (pending.length) {
        const index = pending.findIndex((entry) => !entry.unsupported
          && new Set(entry.hops.map(key)).size === entry.hops.length
          && entry.hops.every((hop) => key(hop) !== key(entry.name) && available.has(key(hop))));
        if (index < 0) {
          const remaining = new Map(pending.map((entry) => [key(entry.name), entry]));
          for (const entry of pending) {
            const visited = new Set();
            const visiting = new Set();
            const hasCycle = (alias) => {
              if (visiting.has(alias)) return true;
              if (visited.has(alias) || !remaining.has(alias)) return false;
              visiting.add(alias);
              const cycle = remaining.get(alias).hops.some((hop) => hasCycle(key(hop)));
              visiting.delete(alias);
              visited.add(alias);
              return cycle;
            };
            const missing = entry.hops.filter((hop) => !available.has(key(hop)));
            const repeated = new Set(entry.hops.map(key)).size !== entry.hops.length;
            const reason = entry.unsupported ? "unsupported" : repeated ? "repeated" : hasCycle(key(entry.name)) ? "cycle" : "missing";
            details.push({ name: entry.name, reason, items: entry.unsupported ? entry.issues : missing });
            failed.push(entry.name);
          }
          break;
        }
        const [entry] = pending.splice(index, 1);
        const result = await this.profileSave({
          name: entry.name, host: entry.host, port: entry.port, username: entry.username, authKind: entry.authKind,
          groupId: request.selection.groupId,
          // A standard ProxyCommand shape becomes a real proxy config; the
          // proxy password (if the proxy needs one) is filled in afterwards in
          // the resource editor — the import never carries a secret.
          ...(entry.proxy ? { proxy: entry.proxy } : {}),
          proxyJump: entry.hops.map((hop) => ({ profileId: available.get(key(hop)) }))
        });
        if (result.ok) {
          available.set(key(entry.name), result.value.profile.profileId);
          created += 1;
        } else {
          failed.push(entry.name);
          details.push({ name: entry.name, reason: "save", items: [result.error.message.slice(0, 500)] });
        }
      }
      return { ok: true, value: { imported: { created, skipped, failed, details } } };
    } catch {
      return { ok: false, error: fail("ssh-config-import", t("无法读取或导入 SSH 配置。请检查文件权限、大小以及是否包含暂不支持的 Match 或 Include 规则。")) };
    } finally {
      if (importing) this.openSshImportBusy = false;
    }
  }

  async resourceBackupPreview(request) {
    try {
      const data = await decryptResourceBackup(request.archive, request.password);
      return { ok: true, value: previewResourceBackup(this, data) };
    } catch {
      return { ok: false, error: fail("backup-preview-failed", t("无法预览备份，请检查文件、口令和主机指纹。")) };
    }
  }

  async resourceBackupImport(request) {
    try {
      const data = await decryptResourceBackup(request.archive, request.password);
      return { ok: true, value: await restoreResourceBackup(this, data, { skipDuplicates: request.skipDuplicates }) };
    } catch (error) {
      const message = error?.message === "Import failed and rollback was incomplete; inspect SSH resources and credentials"
        ? t("导入失败且未能完全回滚，请检查服务器资源和凭据。")
        : error?.message === "Backup host fingerprint conflicts with an existing trusted host"
          ? t("备份中的主机指纹与已有信任记录冲突，未导入任何服务器。")
          : t("导入失败，请检查备份文件和口令；现有服务器未被覆盖。");
      return { ok: false, error: fail("backup-import-failed", message) };
    }
  }

  async profileSave(request) {
    try {
      const table = this.requireProfileTable();
      const profileId = request.profileId ?? randomUUID();
      const previous = table.get(profileId);
      if (request.profileId !== undefined && previous === undefined) {
        return { ok: false, error: fail("no-profile", `SSH resource "${profileId}" does not exist`) };
      }
      const now = new Date().toISOString();
      const groupId = request.groupId ?? null;
      if (groupId !== null && this.requireGroupTable().get(groupId) === undefined) {
        return { ok: false, error: fail("no-group", `SSH group "${groupId}" does not exist`) };
      }
      if (request.credentialId !== null && request.credentialId !== undefined) {
        const credential = this.requireCredentialTable().get(request.credentialId);
        if (credential === undefined) return { ok: false, error: fail("no-credential", `SSH credential "${request.credentialId}" does not exist`) };
        if (credential.authKind !== request.authKind) return { ok: false, error: fail("credential-auth-mismatch", t("所选共享凭据的认证方式与服务器不一致")) };
      }
      const proxyJump = request.proxyJump ?? previous?.proxyJump ?? [];
      const defaultProjectPath = Object.hasOwn(request, "defaultProjectPath")
        ? request.defaultProjectPath
        : (previous?.defaultProjectPath ?? null);
      const loginCommand = Object.hasOwn(request, "loginCommand")
        ? request.loginCommand
        : (previous?.loginCommand ?? null);
      const execPolicy = Object.hasOwn(request, "execPolicy")
        ? request.execPolicy
        : (previous?.execPolicy ?? null);
      // Explicit null clears the proxy; an omitted field keeps the stored one.
      const proxy = Object.hasOwn(request, "proxy") ? (request.proxy ?? null) : (previous?.proxy ?? null);
      // A removed or replaced proxy must not keep the old password: leaving it
      // behind means the next proxy silently receives the previous proxy's
      // credential. Replacing is detected by identity, not just by "was null".
      const proxyChanged = !sameProxy(proxy, previous?.proxy ?? null);
      const seenJumpProfiles = new Set();
      for (const hop of proxyJump) {
        if (hop.profileId) {
          if (hop.profileId === profileId) return { ok: false, error: fail("jump-cycle", t("服务器不能把自己设为跳板机")) };
          if (seenJumpProfiles.has(hop.profileId)) return { ok: false, error: fail("jump-duplicate", t("同一条跳板链不能重复选择同一台服务器")) };
          seenJumpProfiles.add(hop.profileId);
          if (this.requireProfileTable().get(hop.profileId) === undefined) return { ok: false, error: fail("no-profile", `jump-host profile "${hop.profileId}" does not exist`) };
          continue;
        }
        if ((hop.authKind ?? "credential") !== "password" && this.requireCredentialTable().get(hop.credentialId) === undefined) return { ok: false, error: fail("no-credential", `jump-host credential "${hop.credentialId}" does not exist`) };
      }
      const record = {
        name: request.name.trim(),
        host: request.host.trim(),
        port: request.port ?? 22,
        username: request.username.trim(),
        authKind: request.authKind,
        hostKeyMode: request.hostKeyMode ?? DEFAULT_HOST_KEY_MODE,
        agentForward: request.agentForward === true,
        // An explicit null detaches a shared credential and restores the
        // server's legacy dedicated credential slot; only an omitted field
        // preserves old records for backwards-compatible callers.
        credentialId: Object.hasOwn(request, "credentialId") ? request.credentialId : (previous?.credentialId ?? null),
        defaultProjectPath,
        loginCommand,
        execPolicy: ["standard", "custom", "allowAll"].includes(execPolicy) ? execPolicy : null,
        proxy,
        ...(proxy ? { proxyRevision: proxyChanged ? randomUUID() : previous?.proxyRevision } : {}),
        proxyJump,
        groupId,
        createdAt: previous?.createdAt ?? now,
        updatedAt: now
      };
      const sameEndpoint = previous?.host === record.host && previous.port === record.port && previous.username === record.username;
      if (request.downloadRemoteHash ?? (sameEndpoint && previous.downloadRemoteHash === true)) {
        record.downloadRemoteHash = true;
      }

      await table.put(profileId, record);
      // Remember this username as the new-server default (issue #36 feedback):
      // no manual knob — the next empty form simply starts where the last save
      // ended. Best effort; a settings hiccup must not fail the save.
      try {
        this.defaultUsername = record.username;
        await this.patchSettingsRecord((previous) => ({ ...previous, defaultUsername: record.username }));
      } catch {}
      // Applied after the record is stored so a failed write leaves the old
      // secret consistent with the old record. Only a resource that HAD a proxy
      // can have a stale password, and an unchanged proxy keeps it: profileSave
      // never carries the secret itself (the client writes it separately).
      if ((previous?.proxy ?? null) !== null && (proxy === null || proxyChanged)) {
        try { await this.ctx.credentials.unset(credentialRef(profileProxyPasswordRef(profileId, previous.proxyRevision))); } catch {}
      }
      return {
        ok: true,
        value: {
          profile: await this.profilePublic(profileId, record),
          credentialRefs: { ...(record.credentialId ? sharedCredentialRefs(record.credentialId) : profileCredentialRefs(profileId)), proxyPassword: profileProxyPasswordRef(profileId, record.proxyRevision), proxyJumpPasswords: (record.proxyJump ?? []).map((_, index) => profileJumpPasswordRef(profileId, index)), proxyJumpPrivateKeys: (record.proxyJump ?? []).map((_, index) => profileJumpPrivateKeyRef(profileId, index)), proxyJumpPassphrases: (record.proxyJump ?? []).map((_, index) => profileJumpPassphraseRef(profileId, index)) }
        }
      };
    } catch (error) {
      return { ok: false, error: fail("profile-save-failed", error.message) };
    }
  }

  async profileDelete(request) {
    try {
      const table = this.requireProfileTable();
      const record = table.get(request.profileId);
      if (record === undefined) return { ok: true, value: { deleted: false } };
      const refs = profileCredentialRefs(request.profileId);
      // Only names derived from this resource id are ever removed. A live SSH
      // transport keeps running; deletion only forgets future quick-connect.
      await Promise.all([...Object.values(refs), profileProxyPasswordRef(request.profileId, record.proxyRevision), ...Array.from({ length: 8 }, (_, index) => [profileJumpPasswordRef(request.profileId, index), profileJumpPrivateKeyRef(request.profileId, index), profileJumpPassphraseRef(request.profileId, index)]).flat()].map(async (ref) => await this.ctx.credentials.unset(credentialRef(ref))));
      await table.delete(request.profileId);
      // A remote-workspace binding without its resource is unmanageable: the
      // editor only lists bindings of an existing resource, so an orphan row
      // would linger forever. Deleting the resource deletes its bindings.
      if (this.remoteWorkspaces !== null) {
        try {
          for (const binding of this.remoteWorkspaces.list()) {
            if (binding.profileId === request.profileId) await this.remoteWorkspaces.remove(binding.workspacePath);
          }
        } catch {}
      }
      return { ok: true, value: { deleted: true } };
    } catch (error) {
      return { ok: false, error: fail("profile-delete-failed", error.message) };
    }
  }

  /**
   * Disconnect every live connection opened for a saved profile. The
   * resources page owns this path so a "已连接" badge always has a matching
   * operator control, including connections re-adopted after a page reload.
   */
  async profileDisconnect(request) {
    try {
      const targets = [...this.connections.values()].filter((connection) => connection.profileId === request.profileId);
      for (const record of targets) await this.disconnect({ connectionId: record.id });
      return { ok: true, value: { disconnected: targets.length } };
    } catch (error) {
      return { ok: false, error: fail("profile-disconnect-failed", error.message) };
    }
  }

  async profileConnect(request, diagnostic) {
    try {
      const record = this.requireProfileTable().get(request.profileId);
      if (record === undefined) return { ok: false, error: fail("no-profile", `SSH resource "${request.profileId}" does not exist`) };
      const reusable = findReusableProfileConnection([...this.connections.values()], request.profileId, {
        reuseExisting: request.reuseExisting,
        target: record,
        lookup: (id) => this.requireProfileTable().get(id),
        hasProxyJumpOverride: request.proxyJumpProfileIds !== undefined
      });
      if (reusable) {
        const value = { connectionId: reusable.id, host: reusable.host, port: reusable.port, username: reusable.username };
        if (reusable.name !== undefined) value.name = reusable.name;
        return { ok: true, value };
      }
      const refs = record.credentialId ? sharedCredentialRefs(record.credentialId) : profileCredentialRefs(request.profileId);
      const targetAuth = await this.resolveCredentialAuth(refs, record.authKind);
      if (targetAuth === undefined) {
        return { ok: false, error: fail("credential-missing", `SSH resource "${record.name}" has no saved ${record.authKind === "password" ? "password" : "private key"}`) };
      }
      const proxyJump = [];
      const configuredHops = request.proxyJumpProfileIds?.map((profileId) => ({ profileId })) ?? record.proxyJump ?? [];
      const seenHops = new Set();
      for (const [index, hop] of configuredHops.entries()) {
        if (hop.profileId) {
          if (hop.profileId === request.profileId || seenHops.has(hop.profileId)) return { ok: false, error: fail("jump-cycle", t("跳板链不能包含当前服务器或重复服务器")) };
          seenHops.add(hop.profileId);
          const jump = this.requireProfileTable().get(hop.profileId);
          if (jump === undefined) return { ok: false, error: fail("no-profile", `jump-host profile "${hop.profileId}" does not exist`) };
          const jumpRefs = jump.credentialId ? sharedCredentialRefs(jump.credentialId) : profileCredentialRefs(hop.profileId);
          const auth = await this.resolveCredentialAuth(jumpRefs, jump.authKind);
          if (auth === undefined) return { ok: false, error: fail("credential-missing", `jump host "${jump.name}" has no saved credential`) };
          proxyJump.push({ profileId: hop.profileId, host: jump.host, port: jump.port, username: jump.username, hostKeyMode: jump.hostKeyMode, auth });
          continue;
        }
        if ((hop.authKind ?? "credential") === "password") {
          const secret = await this.ctx.credentials.resolve(credentialRef(profileJumpPasswordRef(request.profileId, index)));
          if (secret === undefined) return { ok: false, error: fail("credential-missing", `jump host "${hop.host}" has no saved password`) };
          proxyJump.push({ host: hop.host, port: hop.port, username: hop.username, hostKeyMode: hop.hostKeyMode, auth: { kind: "password", password: secret.value } });
          continue;
        }
        if (hop.authKind === "key") {
          const privateKey = await this.ctx.credentials.resolve(credentialRef(profileJumpPrivateKeyRef(request.profileId, index)));
          if (privateKey === undefined) return { ok: false, error: fail("credential-missing", `jump host "${hop.host}" has no saved private key`) };
          const passphrase = await this.ctx.credentials.resolve(credentialRef(profileJumpPassphraseRef(request.profileId, index)));
          proxyJump.push({ host: hop.host, port: hop.port, username: hop.username, hostKeyMode: hop.hostKeyMode, auth: { kind: "key", privateKey: privateKey.value, ...(passphrase === undefined ? {} : { passphrase: passphrase.value }) } });
          continue;
        }
        const credential = this.requireCredentialTable().get(hop.credentialId);
        const hopRefs = sharedCredentialRefs(hop.credentialId);
        const auth = await this.resolveCredentialAuth(hopRefs, credential.authKind);
        if (auth === undefined) return { ok: false, error: fail("credential-missing", `jump host "${hop.host}" has no saved credential`) };
        proxyJump.push({ host: hop.host, port: hop.port, username: hop.username, hostKeyMode: hop.hostKeyMode, auth });
      }
      diagnostic?.mark("configuration");
      return await this.connectInternal({
        name: record.name,
        host: record.host,
        port: record.port,
        username: record.username,
        hostKeyMode: record.hostKeyMode,
        agentForward: record.agentForward === true,
        readyTimeout: request.readyTimeout,
        retries: request.retries,
        auth: targetAuth,
        ...(record.proxy ? { proxy: record.proxy, proxyRevision: record.proxyRevision } : {}),
        ...(request.proxyJumpProfileIds ? { jumpOverride: configuredHops } : {}),
        ...(proxyJump.length > 0 ? { proxyJump } : {})
      }, request.profileId, diagnostic);
    } catch (error) {
      return { ok: false, error: fail("profile-connect-failed", error.message) };
    }
  }

  /** Probe a saved resource with a separate transport and no trust-store writes. */
  async profileDiagnose({ profileId }) {
    const diagnostic = createConnectionDiagnostic();
    try {
      const connected = await this.profileConnect({ profileId, readyTimeout: 7000, retries: 0 }, diagnostic);
      if (!connected.ok) {
        const knownCode = ["no-profile", "credential-missing", "jump-cycle", "host-key-mismatch", "host-key-unseen", "host-key-error", "proxy-auth", "proxy-refused", "proxy-unreachable"].includes(connected.error.code)
          ? connected.error.code : "connect-failed";
        diagnostic.mark(diagnostic.stage, "failed", knownCode);
      } else {
        const client = diagnostic.record.client;
        const check = async (stage, open) => {
          let timer;
          try {
            await Promise.race([
              new Promise((resolve, reject) => open((error, channel) => {
                if (error) reject(error);
                else {
                  try {
                    channel.on("error", () => {});
                    channel.end();
                    resolve();
                  } catch (closeError) {
                    reject(closeError);
                  }
                }
              })),
              new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), 5000); })
            ]);
            diagnostic.mark(stage);
          } catch (error) {
            diagnostic.mark(stage, "failed", error.message === "timeout" ? "timeout" : "channel-unavailable");
          } finally {
            clearTimeout(timer);
          }
        };
        await Promise.all([
          check("terminal", (callback) => client.shell({ term: "xterm", cols: 80, rows: 24 }, callback)),
          check("sftp", (callback) => client.sftp(callback))
        ]);
      }
    } finally {
      try { diagnostic.record?.client?.end(); } catch {}
      for (const hop of diagnostic.record?.hops ?? []) { try { hop.end(); } catch {} }
    }
    return { ok: true, value: diagnostic.report() };
  }

  /**
   * Abort an in-flight profile connect. Safe to call after the connect
   * settled (then it is a no-op); while the handshake is pending, ending the
   * socket breaks the wait immediately.
   */
  async cancelProfileConnect(request) {
    try {
      let cancelled = 0;
      for (const record of this.connections.values()) {
        if (!record.connecting) continue;
        if (request?.profileId !== undefined && record.profileId !== request.profileId) continue;
        record.closing = true;
        cancelled += 1;
        try { for (const hop of record.hops) { hop.end(); } } catch {}
        record.hops = [];
        // The proxy handshake is not an ssh2 client yet: without this the
        // cancellation only takes effect when the connect timeout fires.
        try { record.pendingSocket?.destroy?.(); } catch {}
        record.pendingSocket = undefined;
        try { record.client?.end(); } catch {}
      }
      return { ok: true, value: { cancelled } };
    } catch (error) {
      return { ok: false, error: fail("cancel-connect-failed", error.message) };
    }
  }

  // ── agent auto-connect (issue #25) + operator-level switches ───────────────

  async patchSettingsRecord(patch) {
    const table = this.settingsTable;
    const previous = table.get(SETTINGS_ROW_ID);
    // Boot normally materializes the row. Use the atomic update API to keep
    // writes from different settings surfaces from clobbering each other.
    if (previous !== undefined && typeof table.update === "function") {
      return table.update(SETTINGS_ROW_ID, patch);
    }
    const next = patch(previous ?? {});
    await table.put(SETTINGS_ROW_ID, next);
    return next;
  }

  async agentSettingsGet() {
    const policy = this.globalExecPolicy();
    const toolGroups = this.configuredToolGroups();
    const registered = this.registeredToolGroups ?? toolGroups;
    return {
      ok: true,
      value: {
        agentAutoConnect: this.agentAutoConnect,
        features: {
          ...toolGroups,
          showDatabase: this.featureSettings?.showDatabase !== false,
          showTunnels: this.featureSettings?.showTunnels !== false,
          showSnippets: this.featureSettings?.showSnippets !== false,
          showLogs: this.featureSettings?.showLogs !== false,
          autoRevealSidebar: this.featureSettings?.autoRevealSidebar !== false
        },
        toolRestartRequired: Object.keys(toolGroups).some((key) => registered[key] !== toolGroups[key]),
        dbToolsLocked: this.config?.registerDbAgentTools === false,
        execPolicy: policy.mode,
        // The STORED checklist, not the tier-normalized one: the panel loads
        // its checkboxes from here, and a tier of standard/allowAll must not
        // hand it an empty list that it would then save back over.
        execPolicyAllow: normalizeAllowList(this.execPolicyAllow),
        execPolicyExact: normalizeExactRules(this.execPolicyExact),
        // Username the panel prefills into its new-server form (null = "root").
        defaultUsername: this.defaultUsername ?? null,
        // The category checklist the custom tier releases from, with its
        // display labels (i18n identifiers; the panel translates them).
        categories: ALL_CATEGORY_KEYS.map((key) => ({ key, label: CATEGORY_LABELS[key] }))
      }
    };
  }

  async agentSettingsSave(request) {
    const agentAutoConnect = request.agentAutoConnect ?? (this.agentAutoConnect === true);
    // Policy fields are optional so a panel built before this feature still
    // saves the auto-connect switch without touching the policy.
    //
    // The tier and the released-category checklist persist INDEPENDENTLY: the
    // decision path ignores the checklist outside the custom tier anyway, so
    // keeping it means an operator who ticks categories, flips to another tier
    // and flips back finds the ticks where they left them instead of silently
    // overwriting the stored list with an empty one.
    const mode = normalizePolicy({ mode: request.execPolicy ?? this.execPolicy }).mode;
    const allow = normalizeAllowList(request.execPolicyAllow ?? this.execPolicyAllow);
    const exact = normalizeExactRules(request.execPolicyExact ?? this.execPolicyExact);
    if (request.execPolicyExact?.some((rule) => !exact.includes(rule.trim()))) {
      return { ok: false, error: fail("invalid-exact-rule", t("精确放行规则只接受单条字面命令，不能包含引号、管道、重定向或变量。")) };
    }
    // Optional like the policy fields: absent keeps whatever is stored. The
    // panel normally never sends this — profileSave is what moves it — but the
    // explicit path stays honest (null clears back to the root fallback).
    const defaultUsername = request.defaultUsername === undefined
      ? (this.defaultUsername ?? null)
      : normalizeDefaultUsername(request.defaultUsername);
    let saved;
    try {
      saved = await this.patchSettingsRecord((previous) => ({
        ...previous,
        ...(request.features ? { features: { ...previous.features, ...request.features } } : {}),
        agentAutoConnect: request.agentAutoConnect ?? previous.agentAutoConnect ?? agentAutoConnect,
        execPolicy: request.execPolicy === undefined ? (previous.execPolicy ?? mode) : mode,
        execPolicyAllow: request.execPolicyAllow === undefined ? (previous.execPolicyAllow ?? allow) : allow,
        execPolicyExact: request.execPolicyExact === undefined ? (previous.execPolicyExact ?? exact) : exact,
        defaultUsername: request.defaultUsername === undefined ? (previous.defaultUsername ?? defaultUsername ?? undefined) : (defaultUsername ?? undefined),
        updatedAt: new Date().toISOString()
      }));
    } catch (error) {
      return { ok: false, error: fail("agent-settings-save-failed", error.message) };
    }
    const loaded = loadSettingsRecord(saved);
    this.agentAutoConnect = loaded.agentAutoConnect;
    this.featureSettings = saved.features;
    this.execPolicy = loaded.execPolicy;
    this.execPolicyAllow = loaded.execPolicyAllow;
    this.execPolicyExact = loaded.execPolicyExact;
    this.defaultUsername = loaded.defaultUsername;
    return this.agentSettingsGet();
  }

  // ── execution policy (operator-only; NEVER registered as an agent tool) ────

  /**
   * The global policy, normalized. Defensive against prototype-stub service
   * instances (tests) where class fields never initialized.
   *
   * The checklist is returned independently of the tier: it is one
   * operator-maintained list, and a session or resource switch to the custom
   * tier must release exactly what the operator ticked — not an empty set
   * produced by the global tier happening to sit on standard.
   */
  globalExecPolicy() {
    return {
      mode: normalizePolicy({ mode: this.execPolicy }).mode,
      allow: normalizeAllowList(this.execPolicyAllow)
    };
  }

  /**
   * Resolve the tier in force for one connection:
   * session switch > resource field > global setting > built-in standard.
   * Reads the resource record live (not a connect-time snapshot) so saving a
   * profile's policy applies to already-connected sessions. Storage that is
   * not ready fails safe to the global setting / standard.
   *
   * The released-category list travels WITH the result on every branch: only
   * the tier is layered (one operator-maintained checklist serves every
   * layer), but the decision function reads the list from this object. Leaving
   * it off made the custom tier a silent no-op — the panel said "released",
   * the gate kept blocking.
   */
  resolveExecPolicy(connectionId) {
    const global = this.globalExecPolicy();
    const exact = normalizeExactRules(this.execPolicyExact);
    const rules = exact.length ? { exact } : {};
    const conn = this.connections.get(connectionId);
    if (conn !== void 0 && conn.execPolicyOverride !== undefined) {
      return { mode: conn.execPolicyOverride, source: "session", allow: global.allow, ...rules };
    }
    let profileOverride;
    if (conn !== void 0 && conn.profileId && this.profileTable) {
      try {
        const record = this.profileTable.get(conn.profileId);
        if (record && record.execPolicy !== null && record.execPolicy !== undefined) profileOverride = record.execPolicy;
      } catch {}
    }
    if (profileOverride !== undefined) return { mode: profileOverride, source: "profile", allow: global.allow, ...rules };
    if (global.mode !== "standard") return { mode: global.mode, source: "global", allow: global.allow, ...rules };
    return {
      mode: "standard",
      source: this.profileTable === null && conn === void 0 ? "default" : "global",
      allow: global.allow, ...rules
    };
  }

  /**
   * Policy snapshot for the panel's pill. Also the single source the UI uses
   * to render where each layer points. Never exposed to the agent as a tool.
   */
  execPolicyGet(request) {
    const connectionId = request?.connectionId ?? this.activeConnectionId;
    const resolved = this.resolveExecPolicy(connectionId);
    const global = this.globalExecPolicy();
    const conn = this.connections.get(connectionId);
    let profileOverride = null;
    if (conn !== void 0 && conn.profileId && this.profileTable) {
      try {
        const record = this.profileTable.get(conn.profileId);
        if (record && record.execPolicy !== null && record.execPolicy !== undefined) profileOverride = record.execPolicy;
      } catch {}
    }
    return {
      ok: true,
      value: {
        effective: resolved.mode,
        source: resolved.source,
        allow: global.allow,
        global: { policy: global.mode, allow: global.allow },
        profileOverride
      }
    };
  }

  /**
   * Switch the tier for one connection. Session-scoped by design: it mutates
   * the in-memory connection record only, so a reconnect or panel reload
   * falls back to the resource/global policy. This method must stay out of
   * the agent tool surface — an agent able to call it could lift its own gate
   * after a rejection.
   */
  execPolicySet(request) {
    const policy = normalizePolicy(request.policy);
    if (request.policy !== policy.mode) {
      return { ok: false, error: fail("exec-policy-unsupported", `the execution policy supports ${["standard", "custom", "allowAll"].join(", ")}, not "${request.policy}"`) };
    }
    const conn = this.connections.get(request.connectionId);
    if (conn === void 0) return { ok: false, error: fail("no-connection", `connection "${request.connectionId}" does not exist`) };
    conn.execPolicyOverride = policy.mode;
    return this.execPolicyGet({ connectionId: request.connectionId });
  }

  // ── interface language ─────────────────────────────────────────────────────

  /**
   * The stored language, or null when the operator never chose one (meaning:
   * follow DSH's own Settings → Language). The host half applies the choice
   * at boot; agent-visible tool messages and safety-policy notices follow the
   * same language as the panel.
   */
  async languageGet() {
    return { ok: true, value: { language: this.language, autoApplySystemLanguage: this.autoApplySystemLanguage } };
  }

  /**
   * Persist the interface language and apply it to the host half immediately.
   * `null` clears an explicit choice, so the next settings-page load goes back
   * to adopting DSH's own language.
   */
  async languageSave(request) {
    const requested = request.language === null || request.language === undefined
      ? null
      : (request.language === "zh" || request.language === "en" ? request.language : undefined);
    if (requested === undefined) {
      return { ok: false, error: fail("language-unsupported", `the plugin supports "zh" and "en", not "${request.language}"`) };
    }
    try {
      await this.patchSettingsRecord((previous) => ({
        ...previous,
        language: requested ?? undefined,
        updatedAt: new Date().toISOString()
      }));
    } catch (error) {
      return { ok: false, error: fail("language-save-failed", error.message) };
    }
    this.language = requested;
    if (requested !== null) setLanguage(requested);
    return { ok: true, value: { language: this.language } };
  }

  /**
   * Connect a saved SSH resource by name/id at the agent's request. The
   * operator's switch gates the whole verb (the risk is waking a machine, not
   * switching between live ones). A live connection for the same profile is
   * reused, the result becomes the active connection so later ssh_exec calls
   * land on it, and a terminal is opened so the operator can always see which
   * machine the agent moved to in the right-side panel.
   */
  async agentConnectProfile(request) {
    if (!this.agentAutoConnect) {
      return { ok: false, error: fail("auto-connect-disabled", t(AUTO_CONNECT_DISABLED_MESSAGE)) };
    }
    let resolved;
    try {
      resolved = resolveProfileRef(
        [...this.requireProfileTable().entries()].map(([profileId, record]) => ({ profileId, name: record.name })),
        request.resource
      );
    } catch (error) {
      return { ok: false, error: fail("profile-list-failed", error.message) };
    }
    if (!resolved.ok) return { ok: false, error: fail(resolved.code, resolved.message) };
    const knownConnectionIds = new Set(this.connections.keys());
    const previousActiveConnectionId = this.activeConnectionId;
    const connected = await this.profileConnect({ profileId: resolved.profileId, reuseExisting: true });
    if (!connected.ok) return connected;
    const connectionId = connected.value.connectionId;
    const reused = knownConnectionIds.has(connectionId);
    const rollback = async (error, openedSessionId = null) => {
      if (!reused) await this.disconnect({ connectionId }).catch(() => {});
      else if (openedSessionId !== null) await this.closeSession({ sessionId: openedSessionId }).catch(() => {});
      this.activeConnectionId = previousActiveConnectionId;
      return { ok: false, error };
    };
    let terminalOpened = false;
    const connection = this.connections.get(connectionId);
    if (connection === undefined) return rollback(fail("no-connection", `connection "${connectionId}" disappeared before its terminal opened`));
    // Visibility is the safeguard: the agent's target machine must appear in
    // the right-side panel, not just exist as an invisible transport.
    let openedSessionId = null;
    if (connection.sessions.size === 0) {
      const opened = await this.openSession({ connectionId, openedBy: "agent" });
      if (!opened.ok) return rollback(opened.error);
      openedSessionId = opened.value.sessionId;
      terminalOpened = true;
    }
    const selected = await this.selectConnection({ connectionId });
    if (!selected.ok) return rollback(selected.error, openedSessionId);
    // A new token on every request lets the browser re-open a reused server
    // after its pane was closed, even when its existing PTY was human-opened.
    connection.agentRevealId = randomUUID();
    return {
      ok: true,
      value: {
        connectionId,
        profileId: resolved.profileId,
        name: resolved.name,
        host: connected.value.host,
        port: connected.value.port,
        username: connected.value.username,
        reused,
        terminalOpened,
        ...(connected.value.warning !== undefined ? { warning: connected.value.warning } : {})
      }
    };
  }

  /** Connect a saved profile, run one command, then disconnect. Batch channel only. */
  async runCommandOnProfile(profileId, command, timeoutMs = 30000) {
    const record = this.requireProfileTable().get(profileId);
    if (record === undefined) return { ok: false, error: fail("no-profile", `SSH resource "${profileId}" does not exist`) };
    const connect = await this.profileConnect({ profileId });
    if (!connect.ok) return connect;
    const connectionId = connect.value.connectionId;
    try {
      const raw = await this.execRawOnClient(this.connections.get(connectionId).client, command, timeoutMs);
      if (!raw.ok) return raw;
      return { ok: true, value: { ...raw.value, profileId, name: record.name, host: record.host } };
    } catch (error) {
      return { ok: false, error: fail("exec-failed", error.message) };
    } finally {
      await this.disconnect({ connectionId }).catch(() => {});
    }
  }


  async groupList() {
    try {
      const groups = [...this.requireGroupTable().entries()]
        .map(([groupId, record]) => this.groupPublic(groupId, record))
        .sort((left, right) => left.name.localeCompare(right.name, "zh-Hans-CN"));
      return { ok: true, value: { groups } };
    } catch (error) {
      return { ok: false, error: fail("group-list-failed", error.message) };
    }
  }

  async groupSave(request) {
    try {
      const table = this.requireGroupTable();
      const groupId = request.groupId ?? randomUUID();
      const previous = table.get(groupId);
      if (request.groupId !== undefined && previous === undefined) {
        return { ok: false, error: fail("no-group", `SSH group "${groupId}" does not exist`) };
      }
      const name = request.name.trim();
      if ([...table.entries()].some(([id, group]) => id !== groupId && group.name.localeCompare(name, "zh-Hans-CN", { sensitivity: "accent" }) === 0)) {
        return { ok: false, error: fail("duplicate-group", `SSH group "${name}" already exists`) };
      }
      const now = new Date().toISOString();
      const record = { name, createdAt: previous?.createdAt ?? now, updatedAt: now };
      await table.put(groupId, record);
      return { ok: true, value: { group: this.groupPublic(groupId, record) } };
    } catch (error) {
      return { ok: false, error: fail("group-save-failed", error.message) };
    }
  }

  async groupDelete(request) {
    try {
      const groups = this.requireGroupTable();
      if (groups.get(request.groupId) === undefined) return { ok: true, value: { deleted: false, movedProfiles: 0 } };
      const profiles = this.requireProfileTable();
      let movedProfiles = 0;
      for (const [profileId, profile] of profiles.entries()) {
        if (profile.groupId !== request.groupId) continue;
        movedProfiles += 1;
        await profiles.put(profileId, { ...profile, groupId: null, updatedAt: new Date().toISOString() });
      }
      await groups.delete(request.groupId);
      return { ok: true, value: { deleted: true, movedProfiles } };
    } catch (error) {
      return { ok: false, error: fail("group-delete-failed", error.message) };
    }
  }

  // ── known-hosts management (operator only; NOT exposed as agent tools) ────

  async listKnownHosts() {
    try {
      const hosts = this.knownHosts ? this.knownHosts.list() : [];
      return { ok: true, value: { hosts } };
    } catch (error) {
      return { ok: false, error: fail("known-hosts-list-failed", error.message) };
    }
  }

  async forgetHostKey(request) {
    try {
      if (this.knownHosts === null) {
        return { ok: false, error: fail("known-hosts-not-ready", "known-host storage is not ready") };
      }
      const forgotten = await this.knownHosts.forget(request.host, request.port);
      return { ok: true, value: { forgotten } };
    } catch (error) {
      return { ok: false, error: fail("forget-host-key-failed", error.message) };
    }
  }

  async openSession(request) {
    const conn = this.connections.get(request.connectionId);
    if (conn === void 0) return { ok: false, error: fail("no-connection", noConnectionGuidance(request.connectionId, this.savedResourceNameList(), this.agentAutoConnect)) };
    if (this.sessions.size >= MAX_SESSIONS) return { ok: false, error: fail("session-limit", `too many live sessions (${MAX_SESSIONS})`) };
    if (!(await this.ensureAlive(conn))) {
      return { ok: false, error: fail("connection-lost", `connection "${request.connectionId}" is down and could not be re-established`) };
    }
    const sessionId = randomUUID();
    const cols = request.cols ?? 80;
    const rows = request.rows ?? 24;
    // A saved login command replaces the resource's login shell for this
    // terminal (exec + pty, `ssh -t host bash -l` semantics): the command IS
    // the session. Resolved live from the profile table so an edit applies to
    // the next terminal without a reconnect; a lookup hiccup must not block
    // opening a plain shell, so it degrades to null. Connections without a
    // saved resource (temporary panel connects, agent connects) keep the
    // server's own login shell.
    let loginCommand = null;
    if (conn.profileId) {
      try {
        loginCommand = this.requireProfileTable().get(conn.profileId)?.loginCommand ?? null;
      } catch {}
    }
    const session = {
      id: sessionId,
      connectionId: request.connectionId,
      openedAt: new Date().toISOString(),
      openedBy: request.openedBy ?? "panel",
      cols,
      rows,
      buffer: "",
      // Browser reads drain `buffer`. Retain a separate bounded capture for
      // an explicit ssh_read without coupling it to UI polling.
      captureBuffer: "",
      captureHasDropped: false,
      // ssh_read "new" keeps a bounded raw baseline plus output received since
      // the last read. Redacting baseline + pending together preserves secrets
      // that span read boundaries, even while captureBuffer rolls over.
      lastReadRaw: undefined,
      lastReadRedacted: undefined,
      capturePendingBuffer: "",
      capturePendingTruncated: false,
      lastPrompt: null,
      waiters: [],
      streamListeners: new Set(),
      // OSC 133 markers, when the shell emits them (enableShellIntegration).
      shellIntegration: new ShellIntegrationTracker(),
      exited: null,
      stream: null,
      // The PTY receives keystrokes one at a time. Track the current command
      // locally, then allow or cancel it only when Enter is pressed.
      inputLine: "",
      inputKnown: true
    };
    this.sessions.set(sessionId, session);
    this.exitedSessions.delete(sessionId);
    conn.sessions.add(sessionId);
    try {
      const stream = await new Promise((resolve, reject) => {
        const opened = (error, s) => {
          if (error) reject(error);
          else resolve(s);
        };
        // ssh2 carries agent forwarding and window resize on the exec+pty
        // channel exactly as on a shell channel (global connectConfig flag;
        // session.stream.setWindow), so the two paths converge below.
        if (loginCommand) conn.client.exec(loginCommand, { pty: { term: "xterm-256color", cols, rows } }, opened);
        else conn.client.shell({ term: "xterm-256color", cols, rows }, opened);
      });
      session.stream = stream;
      stream.on("data", (chunk) => {
        this.appendSessionOutput(session, chunk.toString("utf8"));
      });
      let remoteExit;
      stream.on("exit", (code, signal) => {
        if (Number.isInteger(code)) remoteExit = { code, reason: "remote-exit" };
        else if (signal) remoteExit = { code: 1, reason: "remote-signal" };
      });
      stream.on("close", () => {
        this.recordExit(session, remoteExit ?? { code: 1, reason: "channel-closed" });
      });
      stream.on("error", () => {
        this.recordExit(session, { code: 1, reason: "channel-error" });
      });
      // The panel opens this session immediately after a successful manual
      // connection. Remember it so agent tools can act on the same server
      // without making the model discover an opaque connection id first.
      this.activeConnectionId = request.connectionId;
      {
        const conn = this.connections.get(request.connectionId);
        // Recording starts with the session's FIRST output, not with the
        // session: a shell that produces nothing (an accidental tab, a probe)
        // must not leave an empty log behind.
        session.logMeta = {
          sessionId, connectionId: request.connectionId,
          name: conn?.name ?? null, host: conn?.connectConfig?.host ?? conn?.username ?? null,
          port: conn?.connectConfig?.port ?? null, openedBy: session.openedBy,
          startedAt: session.openedAt
        };
      }
    } catch (error) {
      this.sessions.delete(sessionId);
      conn.sessions.delete(sessionId);
      return { ok: false, error: fail("shell-failed", `could not open shell on connection "${request.connectionId}"${loginCommand ? ` (login command: ${loginCommand})` : ""}: ${error.message}`) };
    }
    return {
      ok: true,
      value: {
        sessionId,
        connectionId: request.connectionId,
        cols,
        rows,
        alive: true
      }
    };
  }

  async write(request) {
    const session = this.sessions.get(request.sessionId);
    if (session === void 0) return { ok: false, error: fail("no-session", `session "${request.sessionId}" does not exist`) };
    if (session.exited !== null || session.stream === null) return { ok: false, error: fail("exited", `session "${request.sessionId}" has already exited`) };
    let text;
    try {
      text = decodeData(request.data);
    } catch {
      return { ok: false, error: fail("bad-data", "input is not valid base64") };
    }
    try {
      if (text) {
        // This path is interactive operator input and stays unguarded. The
        // standing boundary is that a human's own keystrokes are never
        // policed; agent calls use writeToConnection()/execOnConnection().
        noteTerminalInput(this.connections?.get(session.connectionId));
        session.stream.write(text);
        this.updateInputMirror(session, text);
      }
    } catch (error) {
      return { ok: false, error: fail("write-failed", error.message) };
    }
    return { ok: true, value: { written: text.length } };
  }

  /** Explicit UI action: refuse drafts, foreground jobs, and ambiguous PTYs. */
  async changeDirectory(request) {
    if (typeof request.path !== "string" || !request.path.startsWith("/") || /[\x00-\x1f\x7f]/.test(request.path)) {
      return { ok: false, error: fail("bad-path", t("目录必须是绝对路径，且不能包含控制字符")) };
    }
    const session = this.sessions.get(request.sessionId);
    const conn = session && this.connections.get(session.connectionId);
    const ready = () => session && conn && this.sessions.get(request.sessionId) === session
      && !conn.dead && !conn.closing && session.exited === null && session.stream
      && session.inputKnown === true && session.inputLine === ""
      && conn.sessions.size === 1;
    if (!ready()) return { ok: false, error: fail("terminal-not-ready", t("请先结束前台程序、清空未提交输入，并仅保留一个交互终端")) };
    const revision = session.inputRevision ?? 0;
    const client = conn.client;
    try {
      if (!posixLoginShell(await this.resolveLoginShell(conn))) {
        return { ok: false, error: fail("unsupported-shell", t("无法确认此 shell 的空闲状态，请在终端手动切换目录")) };
      }
      const probe = await this.collectExecOutput(client, buildCwdAwareCommand(":"), 5000);
      if (probe.exitCode !== 0 || extractExecCwd(probe.stdout).cwd === null) {
        return { ok: false, error: fail("terminal-busy", t("未确认空闲交互 shell，请结束前台程序后重试或手动 cd")) };
      }
      if (!ready() || client !== conn.client || revision !== (session.inputRevision ?? 0)) {
        return { ok: false, error: fail("terminal-changed", t("终端输入已变化，请检查后重试")) };
      }
      const quoted = "'" + request.path.replace(/'/g, "'\\''") + "'";
      return this.write({ sessionId: session.id, data: encodeData(`cd -- ${quoted}\r`) });
    } catch (error) {
      return { ok: false, error: fail("cd-failed", error.message) };
    }
  }

  /**
   * Install the OSC 133 markers in the session's shell (bash/zsh): the prompt
   * and each command's end are announced with an exit code and a cwd report,
   * which is what readTerminalContext surfaces as `shell`. Gated exactly like
   * changeDirectory — the shell must be an idle, known, single interactive
   * prompt, because the snippet edits PROMPT_COMMAND/PS1 for the login
   * session and nothing here can undo a partial write.
   */
  async enableShellIntegration(request) {
    const session = this.sessions.get(request.sessionId);
    if (session && this.pinnedTarget() !== undefined) {
      const selected = this.resolveConnection(session.connectionId);
      if (!selected.ok) return selected;
    }
    const conn = session && this.connections.get(session.connectionId);
    const ready = () => session && conn && this.sessions.get(request.sessionId) === session
      && !conn.dead && !conn.closing && session.exited === null && session.stream
      && session.inputKnown === true && session.inputLine === ""
      && conn.sessions.size === 1;
    if (!ready()) return { ok: false, error: fail("terminal-not-ready", t("请先结束前台程序、清空未提交输入，并仅保留一个交互终端")) };
    try {
      if (!posixLoginShell(await this.resolveLoginShell(conn))) {
        return { ok: false, error: fail("unsupported-shell", t("无法确认此 shell 的空闲状态，请在终端手动启用")) };
      }
      const client = conn.client;
      const probe = await this.collectExecOutput(client, buildCwdAwareCommand(":"), 5000);
      if (probe.exitCode !== 0) {
        return { ok: false, error: fail("terminal-busy", t("未确认空闲交互 shell，请结束前台程序后重试")) };
      }
      if (!ready() || client !== conn.client) {
        return { ok: false, error: fail("terminal-changed", t("终端状态已变化，请重试")) };
      }
      // Which flavour of snippet fits is the shell's own answer: a single line
      // is parsed whole, so handing zsh syntax to sh (or the reverse) would
      // abort it silently on a pipe.
      const family = await this.collectExecOutput(client, buildCwdAwareCommand(SHELL_FAMILY_PROBE), 5000)
        .then((result) => (result.exitCode === 0 ? parseShellFamilyProbe(result.stdout) : ""))
        .catch(() => "");
      const written = await this.write({ sessionId: session.id, data: encodeData(`${shellIntegrationCommand(family)}\r`) });
      if (!written.ok) return written;
      return { ok: true, value: { sessionId: session.id, enabled: true } };
    } catch (error) {
      return { ok: false, error: fail("shell-integration-failed", error.message) };
    }
  }

  async read(request) {
    const session = this.sessions.get(request.sessionId);
    if (session === void 0) {
      const exit = this.exitedSessions.get(request.sessionId);
      if (exit !== void 0) return { ok: true, value: { data: "", exit } };
      return { ok: false, error: fail("no-session", `session "${request.sessionId}" does not exist`) };
    }
    // Cursor readers share the append-only journal. This keeps stream-to-poll
    // fallback exact and lets multiple panes observe the same bytes without
    // competing for a destructive buffer.
    if (request.after !== undefined) {
      const journal = this.terminalOutput(session);
      const available = journal.read(request.after);
      if (available.data !== "" || session.exited !== null) {
        return { ok: true, value: { ...available, data: encodeData(available.data), exit: session.exited } };
      }
      const timeoutMs = request.timeoutMs ?? this.config.defaultReadTimeoutMs;
      return new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const index = session.waiters.indexOf(waiter);
          if (index >= 0) session.waiters.splice(index, 1);
          const item = journal.read(request.after);
          resolve({ ok: true, value: { ...item, data: encodeData(item.data), exit: session.exited } });
        };
        const timer = setTimeout(finish, timeoutMs);
        const waiter = { resolve: finish, timer, cursor: true };
        session.waiters.push(waiter);
      });
    }
    if (session.exited !== null) {
      return { ok: true, value: { data: this.drain(session), exit: session.exited } };
    }
    const pending = this.drain(session);
    if (pending !== "") {
      return { ok: true, value: { data: pending, exit: null } };
    }
    const timeoutMs = request.timeoutMs ?? this.config.defaultReadTimeoutMs;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const index = session.waiters.indexOf(waiter);
        if (index >= 0) session.waiters.splice(index, 1);
        resolve(value);
      };
      const timer = setTimeout(() => {
        finish({ ok: true, value: { data: this.drain(session), exit: null } });
      }, timeoutMs);
      const waiter = { resolve: finish, timer };
      session.waiters.push(waiter);
    });
  }

  listTerminalContexts() {
    const pinned = this.pinnedTarget();
    const sessions = [];
    for (const session of this.sessions.values()) {
      if (pinned !== undefined && session.connectionId !== pinned) continue;
      const connection = this.connections.get(session.connectionId);
      if (!connection) continue;
      const history = this.terminalContextHistory(session);
      const item = { sessionId: session.id, connectionId: session.connectionId, host: connection.host, port: connection.port, openedAt: session.openedAt, openedBy: session.openedBy ?? "panel", alive: session.exited === null && session.stream !== null, historyStart: history.start, historyEnd: history.end };
      if (connection.name !== undefined) item.name = connection.name;
      sessions.push(item);
    }
    return { ok: true, value: { sessions } };
  }

  readTerminalContext(request) {
    const session = this.sessions.get(request.sessionId);
    if (!session) return { ok: false, error: fail("no-session", `session "${request.sessionId}" does not exist`) };
    if (this.pinnedTarget() !== undefined) {
      const selected = this.resolveConnection(session.connectionId);
      if (!selected.ok) return selected;
    }
    const maxBytes = request.maxBytes ?? 24 * 1024;
    const history = this.terminalContextHistory(session);
    const relativeAfter = request.after === undefined ? undefined : request.after - history.start;
    const window = history.journal.readWindow(relativeAfter, maxBytes);
    return { ok: true, value: { sessionId: session.id, ...window, historyStart: history.start, historyEnd: history.end, offset: history.start + window.offset, nextOffset: history.start + window.nextOffset, alive: session.exited === null && session.stream !== null, exit: session.exited, redacted: history.redacted, shell: session.shellIntegration?.snapshot() ?? null } };
  }

  terminalContextHistory(session) {
    const raw = this.terminalOutput(session).read();
    const safe = redactForModel(raw.data);
    const journal = createTerminalOutput(safe.text, Number.MAX_SAFE_INTEGER);
    return { journal, start: raw.startOffset, end: raw.startOffset + safe.text.length, redacted: safe.redacted };
  }

  /**
   * Stream-push terminal output (typert mode:'stream', WebSocket mux carrier).
   * Each yielded item reuses the read() envelope so the client render path is
   * identical to polling; items are validated by the gateway against the
   * descriptor's strict result codec. Ends when the session exits or the
   * caller's AbortSignal fires — the client falls back to 300ms polling if the
   * stream can't be opened or breaks.
   *
   * A cold attach replays a bounded tail. A resume with an explicit cursor
   * keeps the existing journal semantics. Both send bounded UTF-8 chunks.
   */
  async *terminalStream(request, signal) {
    const session = this.sessions.get(request.sessionId);
    if (session === void 0) {
      const exit = this.exitedSessions?.get(request.sessionId);
      yield exit ? { ok: true, value: { data: "", exit } } : { ok: false, error: fail("no-session", `session "${request.sessionId}" does not exist`) };
      return;
    }
    const journal = this.terminalOutput(session);
    const listener = { wake: null, timer: null };
    session.streamListeners ??= new Set();
    session.streamListeners.add(listener);
    let cursor = request.after;
    const abort = () => listener.wake?.();
    signal?.addEventListener("abort", abort);
    try {
      let heartbeatFired = false;
      while (!signal?.aborted) {
        const window = cursor === undefined ? journal.readWindow(undefined, this.config.streamAttachTailBytes) : null;
        const item = window === null ? journal.read(cursor) : {
          data: window.data,
          startOffset: window.offset,
          offset: window.nextOffset
        };
        const exit = session.exited;
        cursor = item.offset;
        if (item.data !== "") {
          for (const part of streamChunks(item.data, item.startOffset, this.config.streamChunkBytes)) {
            if (signal?.aborted) return;
            yield {
              ok: true,
              value: {
                ...part,
                data: encodeData(part.data),
                exit: part.offset === item.offset ? exit : null
              }
            };
          }
        } else if (exit !== null || heartbeatFired) {
          yield { ok: true, value: { ...item, exit } };
        }
        if (exit !== null || signal?.aborted) return;
        // Output can arrive while suspended at yield. Do not sleep over it.
        if (journal.read(cursor).data !== "") continue;
        heartbeatFired = false;
        await new Promise((resolve) => {
          listener.wake = resolve;
          listener.timer = setTimeout(() => {
            heartbeatFired = true;
            resolve();
          }, this.config.streamHeartbeatMs);
        });
        listener.wake = null;
        clearTimeout(listener.timer);
        listener.timer = null;
      }
    } finally {
      clearTimeout(listener.timer);
      session.streamListeners.delete(listener);
      signal?.removeEventListener("abort", abort);
      // History belongs to the session, not its readers. No per-reader
      // copyback: simultaneous cancellations cannot duplicate output.
    }
  }

  terminalOutput(session) {
    session.outputJournal ??= createTerminalOutput(session.buffer ?? "", this.config.maxBufferBytes);
    return session.outputJournal;
  }

  /**
   * Record a grant from the operator approval channel for one execution. The
   * tools/pre-execute gate calls this after the host's approval UI answered
   * "allow"; the tool body consumes it below. TTL-bounded (5 minutes) purely
   * as a leak valve — a live execution consumes its grant immediately.
   */
  recordOperatorApproval(callId, connectionId, command) {
    if (callId === undefined) return;
    // Partially-constructed instances in unit tests never initialized the map.
    if (this.operatorApprovals === undefined) this.operatorApprovals = new Map();
    const previous = this.operatorApprovals.get(callId);
    if (previous?.timer !== undefined) clearTimeout(previous.timer);
    const ttl = this.operatorApprovalTtlMs ?? OPERATOR_APPROVAL_TTL_MS;
    const expiresAt = Date.now() + ttl;
    const timer = setTimeout(() => {
      const current = this.operatorApprovals?.get(callId);
      if (current?.expiresAt === expiresAt) this.operatorApprovals.delete(callId);
    }, ttl);
    timer.unref?.();
    this.operatorApprovals.set(callId, { connectionId, command, expiresAt, timer });
  }

  /**
   * Consume the approval voucher for one execution: exactly once, only for
   * the same connection and command the operator actually saw and allowed.
   * A mismatched or stale (TTL 5 min) voucher is silently not a grant — the
   * inner gate then denies as if no approval existed.
   */
  consumeOperatorApproval(callId, connectionId, command) {
    const approvals = this.operatorApprovals;
    if (callId === undefined || approvals === undefined) return false;
    const voucher = approvals.get(callId);
    if (voucher === undefined) return false;
    approvals.delete(callId);
    if (voucher.timer !== undefined) clearTimeout(voucher.timer);
    if (Date.now() >= voucher.expiresAt) return false;
    return voucher.connectionId === connectionId && voucher.command === command;
  }

  batchPlan(request) {
    // Deliberately tier-blind: the multi-server path always marks destructive
    // commands for operator confirmation regardless of any execution policy —
    // fanning out to many machines is a different risk dimension from a
    // single-connection release, and the operator's click stays the gate.
    const decision = assessShellCommand(request.command);
    // Clamp here, not just in the RPC schema: the ssh_batch tool calls this
    // method directly and bypasses zod, so an agent-supplied timeout_ms must
    // still land inside the 1s–120s window.
    const timeoutMs = Math.min(120000, Math.max(1000, request.timeoutMs ?? 30000));
    const task = {
      batchId: randomUUID(),
      command: request.command.trim(),
      timeoutMs,
      dangerous: !decision.ok,
      reason: decision.ok ? null : (decision.category ?? decision.reason),
      createdAt: new Date().toISOString()
    };
    this.batchTasks.set(task.batchId, task);
    return { ok: true, value: { task } };
  }

  batchTaskList() {
    return { ok: true, value: { tasks: [...this.batchTasks.values()] } };
  }

  async batchRun(request) {
    const task = this.batchTasks.get(request.batchId);
    if (!task) return { ok: false, error: fail("batch-missing", t(`批量任务 "${request.batchId}" 不存在或已执行`)) };
    if (request.profileIds.length === 0) return { ok: false, error: fail("batch-no-targets", t("未选择任何服务器")) };
    this.batchTasks.delete(request.batchId);
    // Fixed worker pool over the target list; results keep the requested order
    // via index-addressed slots.
    const targets = request.profileIds;
    const results = new Array(targets.length);
    let next = 0;
    const worker = async () => {
      while (next < targets.length) {
        const index = next++;
        const profileId = targets[index];
        try {
          const r = await this.runCommandOnProfile(profileId, task.command, task.timeoutMs);
          if (!r.ok) results[index] = { profileId, name: "", host: "", ok: false, exitCode: null, stdout: "", stderr: "", error: r.error.message };
          else results[index] = { profileId, name: r.value.name, host: r.value.host, ok: true, exitCode: r.value.exitCode, stdout: r.value.stdout, stderr: r.value.stderr, error: null };
        } catch (error) {
          results[index] = { profileId, name: "", host: "", ok: false, exitCode: null, stdout: "", stderr: "", error: error.message };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(BATCH_MAX_CONCURRENCY, targets.length) }, () => worker()));
    return { ok: true, value: { results } };
  }

  batchCancel(request) {
    const cancelled = this.batchTasks.delete(request.batchId);
    return { ok: true, value: { cancelled } };
  }

  async resize(request) {
    const session = this.sessions.get(request.sessionId);
    if (session === void 0) return { ok: false, error: fail("no-session", `session "${request.sessionId}" does not exist`) };
    if (session.stream === null || session.exited !== null) return { ok: false, error: fail("exited", `session "${request.sessionId}" is not alive`) };
    try {
      session.stream.setWindow(request.rows, request.cols);
    } catch (error) {
      return { ok: false, error: fail("resize-failed", error.message) };
    }
    session.cols = request.cols;
    session.rows = request.rows;
    return { ok: true, value: { cols: request.cols, rows: request.rows } };
  }

  async closeSession(request) {
    const session = this.sessions.get(request.sessionId);
    if (session === void 0) return { ok: false, error: fail("no-session", `session "${request.sessionId}" does not exist`) };
    this.sessions.delete(request.sessionId);
    const conn = this.connections.get(session.connectionId);
    if (conn) conn.sessions.delete(request.sessionId);
    if (session.exited === null && session.stream !== null) {
      this.recordExit(session, { code: 0, reason: "operator-close" });
      try { session.stream.end(); } catch {}
    }
    this.rememberExit(request.sessionId, session.exited ?? { code: 0 });
    return { ok: true, value: { closed: true } };
  }

  async disconnect(request) {
    const conn = this.connections.get(request.connectionId);
    if (conn === void 0) return { ok: false, error: fail("no-connection", noConnectionGuidance(request.connectionId, this.savedResourceNameList(), this.agentAutoConnect)) };
    // Explicit disconnect: never auto-reconnect, and stop any in-flight one.
    conn.closing = true;
    if (conn.reconnectTimer !== null) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
    }
    for (const sessionId of [...conn.sessions]) {
      const session = this.sessions.get(sessionId);
      if (session) {
        this.sessions.delete(sessionId);
        if (session.exited === null && session.stream !== null) {
          this.recordExit(session, { code: 0, reason: "operator-close" });
          try { session.stream.end(); } catch {}
        }
        this.rememberExit(sessionId, session.exited ?? { code: 0 });
      }
    }
    conn.sessions.clear();
    this.closeConnectionTunnels(conn);
    this.connections.delete(request.connectionId);
    if (this.activeConnectionId === request.connectionId) {
      this.activeConnectionId = null;
    }
    try { conn.client.end(); } catch {}
    // A disconnect during the proxy handshake has no ssh2 client to end yet.
    try { conn.pendingSocket?.destroy?.(); } catch {}
    conn.pendingSocket = undefined;
    for (const hop of conn.hops ?? []) { try { hop.end(); } catch {} }
    conn.hops = [];
    return { ok: true, value: { disconnected: true } };
  }

  // ── Database ops (proxied to DbOpsManager) ─────────────────────────────────

  async dbConnect(request) {
    return this.dbOps.connect(request);
  }

  async dbListConnections(request) {
    return this.dbOps.list(request);
  }

  async dbQuery(request) {
    return this.dbOps.query(request);
  }

  async dbExecute(request) {
    return this.dbOps.execute(request);
  }

  async dbExport(request) {
    return this.dbOps.exportRows(request);
  }

  async dbListTables(request) {
    return this.dbOps.listTables(request);
  }

  async dbDescribeTable(request) {
    return this.dbOps.describeTable(request);
  }

  async dbRun(request) {
    return this.dbOps.run(request);
  }

  async dbDisconnect(request) {
    return this.dbOps.disconnect(request);
  }

  async dbPreview(request) {
    return this.dbOps.preview(request);
  }

  async dbExplain(request) {
    return this.dbOps.explain(request);
  }

  async dbTxBegin(request) {
    return this.dbOps.dbTxBegin(request);
  }

  async dbTxExecute(request) {
    return this.dbOps.dbTxExecute(request);
  }

  async dbTxCommit(request) {
    return this.dbOps.dbTxCommit(request);
  }

  async dbTxRollback(request) {
    return this.dbOps.dbTxRollback(request);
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
      const result = await this.dbOps.connect({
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

  // ── Agent-facing helpers (called directly by tools, not over the wire) ────

  /**
   * Run one command over a dedicated exec channel on a connection. The
   * command line and its output are ALSO appended to the connection's shell
   * session buffers (if any), so the panel shows what the agent did.
   */

  /**
   * Run one command over a dedicated exec channel. No policy gate and no
   * terminal mirror: used by the batch channel, where the operator already
   * confirmed the command against a chosen server list. Returns raw output.
   */
  /**
   * Open one non-interactive exec channel and collect stdout/stderr until the
   * channel closes or the timeout fires (then the channel is closed and the
   * timeout flag set). Shared by the batch channel (raw) and the agent
   * ssh_exec path (mirrored into the panel terminal).
   */
  async collectExecOutput(client, command, timeoutMs) {
    const stream = await new Promise((resolve, reject) => {
      client.exec(command, { pty: false }, (error, s) => {
        if (error) reject(error);
        else resolve(s);
      });
    });
    const state = { exitCode: null, stdout: "", stderr: "", truncated: false, timedOut: false };
    // Settling is local-first: the timeout resolves NOW and only then tries
    // to close the channel. Settling via the 'close' event alone would depend
    // on the peer answering CHANNEL_CLOSE — a device that never responded to
    // the exec request will not respond to the close either, and the caller
    // would hang forever (#33). resolve() is idempotent, so a later close
    // event is harmless.
    let settle = () => {};
    const timer = setTimeout(() => {
      state.timedOut = true;
      settle();
      try { stream.close(); } catch {}
    }, timeoutMs);
    try {
      await new Promise((resolve) => {
        settle = resolve;
        stream.on("data", (chunk) => {
          const result = appendCapped(state.stdout, chunk.toString("utf8"), this.config.maxCommandOutputBytes);
          state.stdout = result.text;
          state.truncated ||= result.truncated;
        });
        stream.stderr.on("data", (chunk) => {
          const result = appendCapped(state.stderr, chunk.toString("utf8"), this.config.maxCommandOutputBytes);
          state.stderr = result.text;
          state.truncated ||= result.truncated;
        });
        stream.on("close", (code) => {
          state.exitCode = typeof code === "number" ? code : null;
          settle();
        });
        stream.on("error", () => { state.streamError = true; settle(); });
      });
    } finally {
      clearTimeout(timer);
    }
    return state;
  }

  async execRawOnClient(client, command, timeoutMs = 30000) {
    try {
      return { ok: true, value: await this.collectExecOutput(client, command, timeoutMs) };
    } catch (error) {
      return { ok: false, error: fail("exec-failed", error.message) };
    }
  }

  /**
   * One-time probe of the connection's login shell — the binary sshd runs for
   * exec channels — cached on the connection record. `echo $SHELL` is a bare
   * variable expansion valid in every shell family, so the probe itself never
   * breaks fish/csh; unknown or exotic families keep the plain-exec behavior.
   * A transient probe failure clears itself so a later exec can retry.
   */
  resolveLoginShell(conn) {
    if (conn.loginShell !== undefined) return Promise.resolve(conn.loginShell);
    if (conn.loginShellProbe === undefined) {
      conn.loginShellProbe = this.collectExecOutput(conn.client, "echo $SHELL", 10000)
        .then((state) => {
          const name = state.stdout.trim().split("/").pop() ?? "";
          // This probe is the authoritative exec-channel test in BOTH
          // directions: a timeout with nothing back is the network-device
          // signature (#33) — the channel opened but the device never answers
          // it — while a shell name coming back proves the channel works, so a
          // stall remembered earlier (a slow, silent command that timed out)
          // is cleared instead of downgrading a healthy host for good.
          if (state.timedOut && state.stdout === "" && state.exitCode === null) conn.execStalled = true;
          else if (name.length > 0) conn.execStalled = false;
          conn.loginShell = name.length > 0 ? name.toLowerCase() : null;
        })
        .catch(() => {
          // Leave loginShell undefined: the next exec re-probes once the
          // transport is healthy again. This call keeps the plain behavior.
          conn.loginShellProbe = undefined;
        });
    }
    return conn.loginShellProbe.then(() => conn.loginShell);
  }

  async execOnConnection(connectionId, command, timeoutMs = 30000, _retried = false, approvalToken) {
    const policy = this.resolveExecPolicy(connectionId);
    const decision = assessShellCommand(command, policy);
    let trashScript = null;
    if (!decision.ok) {
      // A simple, fully-literal rm/unlink/rmdir is executed as the reversible
      // trash move, never as a real deletion — whether the operator approved
      // the ask or no approval exists at all. Real `rm` only ever happens
      // when the operator types it in their own terminal.
      if (decision.category === CATEGORY_DELETE_FILES) {
        const parsed = parseSimpleDeleteCommand(command);
        if (parsed) trashScript = buildTrashCommand(parsed.targets);
      }
      // The tools/pre-execute gate asked through the host approval channel
      // and, on "allow", recorded a voucher for THIS call. It is consumed
      // here exactly once and only for the same connection+command. Without
      // a valid grant the command stays blocked — as a structured result,
      // with no queue: the ask suspends the tool call itself, so there is
      // nothing left for a panel to approve after the fact.
      if (!(approvalToken !== undefined && this.consumeOperatorApproval(approvalToken, connectionId, command))) {
        return this.blockedExecResult(connectionId, command, t(decision.category ?? decision.reason), policy);
      }
      if (trashScript) {
        // Approved simple delete: the reversible trash move is what actually
        // runs on the exec channel; the agent sees its output like any exec.
        return await this.runPreparedExec(connectionId, trashScript, command, true, timeoutMs);
      }
      // Approved non-trash command: fall through and run it as written.
    }
    // Network-CLI routing (#33): a connection whose exec probe timed out
    // without a byte back has no POSIX exec channel (VRP, Comware, IOS…).
    // Type the command into the already-open interactive terminal and
    // complete on prompt return instead of hanging on exec.
    const conn = this.connections.get(connectionId);
    if (conn && !conn.dead && conn.loginShell === undefined) await this.resolveLoginShell(conn);
    // The flag is only trusted while the login shell is NOT known to be
    // POSIX: a host that answered `echo $SHELL` provably has a working exec
    // channel, so a stale flag must never divert it to the terminal.
    if (conn !== void 0 && conn.execStalled && !posixLoginShell(conn.loginShell)) {
      return this.cliExecOnConnection(conn, command, timeoutMs);
    }
    const result = await this.runPreparedExec(connectionId, command, command, false, timeoutMs);
    if (conn && result.ok && !result.value.timedOut) conn.execStalled = false;
    return result;
  }

  /**
   * Route to the interactive-terminal path when the connection has a live
   * PTY session; otherwise surface the plain-language "no terminal" error
   * (#33 P1) instead of a silent empty timeout.
   */
  async cliExecOnConnection(conn, command, timeoutMs = 30000) {
    const session = [...conn.sessions]
      .map((id) => this.sessions.get(id))
      .find((candidate) => candidate && candidate.exited === null && candidate.stream !== null);
    if (!session) {
      return {
        ok: false,
        error: fail("cli-no-terminal", t("该设备不支持 exec 通道（网络 CLI 设备，如华为 VRP / 华三 Comware），且当前没有打开的交互终端。请先在右侧 SSH 面板打开该设备的终端，再重试 ssh_exec；或在终端手动执行命令。"))
      };
    }
    return this.cliExecOnSession(conn, session, command, timeoutMs);
  }

  /**
   * Run one command on a network-CLI device by typing it into the interactive
   * terminal (#33). The device contract is "one line, one command, back to
   * the prompt", so completion is the prompt returning, not a channel close.
   * The command appears in the operator's terminal — intentional: the
   * operator sees what the agent typed. The destructive-command deny-list
   * has already run for this command in execOnConnection; this path adds the
   * format gate and its own serialization (one CLI query per connection).
   */
  async cliExecOnSession(conn, session, command, timeoutMs = 30000) {
    if (conn.cliBusy) {
      return { ok: false, error: fail("cli-busy", t("该网络设备的上一条查询尚未完成，请稍候再试")) };
    }
    const screened = sanitizeCliCommand(command);
    if (!screened.ok) {
      return { ok: false, error: fail("cli-invalid-command", t(`无法在终端执行该命令：${screened.reason}`)) };
    }
    const cliCommand = screened.value;
    const promptLine = extractCliPrompt(session.buffer.slice(-1500));
    if (!promptLine) {
      return { ok: false, error: fail("cli-prompt-unrecognized", t("未能在终端尾部识别网络 CLI 提示符（支持 VRP/Comware 的 <主机名> 与 [视图名]，Cisco 的 主机名> 与 主机名#）。请确认终端空闲并停在提示符上后重试。")) };
    }
    const startedAt = new Date().toISOString();
    const startedAtMs = Date.now();
    conn.cliBusy = true;
    // Bounded collection. The rolling TAIL is what prompt detection needs
    // (the device's prompt is the last line), and it is also the part worth
    // keeping for diagnosis — an unbounded buffer could otherwise pour the
    // full 200-page maximum of one `display` command straight into the
    // agent's context. Bytes dropped off the front are reported honestly.
    const maxBytes = this.config.maxCommandOutputBytes;
    let collected = "";
    let truncated = false;
    const onData = (chunk) => {
      const next = collected + chunk.toString("utf8");
      if (Buffer.byteLength(next, "utf8") > maxBytes) truncated = true;
      collected = tailCapped(next, maxBytes);
    };
    try {
      session.stream.on("data", onData);
      // Clear any half-typed operator line, then submit the command.
      session.stream.write(`\x15${cliCommand}\r`);
      session.inputLine = "";
      session.inputKnown = true;
      const deadline = startedAtMs + timeoutMs;
      let pages = 0;
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 80));
        const text = collected;
        // Completion first: a prompt return ends the command even if an
        // older ---- More ---- marker is still inside the window — the
        // collected text keeps every past marker, so checking paging first
        // would loop forever on short final pages (#33 follow-up).
        if (promptReturned(text, promptLine)) break;
        if (cliPageRequested(text)) {
          if (pages >= 200) {
            return { ok: false, error: fail("cli-paging-loop", t("终端分页请求超过 200 次，查询已中止")) };
          }
          pages += 1;
          session.stream.write(" ");
          continue;
        }
        if (Date.now() >= deadline) {
          // Unfinished output: drop the echoed command line but keep the
          // tail as-is (there is no prompt to strip), and say timedOut.
          const stdout = stripCliOutput(text, promptLine, cliCommand, { timedOut: true });
          return {
            ok: true,
            value: {
              exitCode: null,
              stdout,
              stderr: "",
              cwd: null,
              commandId: `cli-${randomUUID()}`,
              startedAt,
              finishedAt: new Date().toISOString(),
              durationMs: Date.now() - startedAtMs,
              truncated,
              timedOut: true
            }
          };
        }
      }
      const stdout = stripCliOutput(collected, promptLine, cliCommand);
      return {
        ok: true,
        value: {
          exitCode: null,
          stdout,
          stderr: "",
          cwd: null,
          commandId: `cli-${randomUUID()}`,
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - startedAtMs,
          truncated,
          timedOut: false
        }
      };
    } finally {
      session.stream.removeListener("data", onData);
      conn.cliBusy = false;
    }
  }

  async runPreparedExec(connectionId, prepared, displayCommand, trashRun, timeoutMs = 30000) {
    const conn = this.connections.get(connectionId);
    if (conn === void 0) return { ok: false, error: fail("no-connection", `connection "${connectionId}" does not exist`) };
    if (!(await this.ensureAlive(conn))) {
      return { ok: false, error: fail("connection-lost", `connection "${connectionId}" is down and could not be re-established`) };
    }
    // An exec channel always starts in the login home directory — the panel's
    // interactive shell may be somewhere else entirely. When the login shell
    // is POSIX-family, prepend the interactive-cwd prologue (see exec-cwd.js)
    // so the command runs where the operator's terminal is, and the resolved
    // directory comes back on a stripped marker line. Reconnect before
    // dispatch when possible. After dispatch the remote may already have run it.
    const shell = await this.resolveLoginShell(conn);
    const sent = posixLoginShell(shell) ? buildCwdAwareCommand(prepared) : prepared;
    const commandId = randomUUID();
    const startedAt = new Date().toISOString();
    const startedAtMs = Date.now();
    const client = conn.client;
    let state;
    try {
      state = await this.collectExecOutput(client, sent, timeoutMs);
    } catch (error) {
      // The transport may have died between the liveness check and the exec.
      if (conn.dead || conn.client !== client) {
        return { ok: false, error: fail("exec-outcome-unknown", t("SSH 在收到命令结果前断开。执行结果未知，请检查远端状态后再决定是否重试。")) };
      }
      return { ok: false, error: fail("exec-failed", error.message) };
    }
    if (!state.timedOut && state.exitCode === null && (conn.dead || conn.client !== client || state.streamError)) {
      return { ok: false, error: fail("exec-outcome-unknown", t("SSH 在收到命令结果前断开。执行结果未知，请检查远端状态后再决定是否重试。")) };
    }
    const { cwd, stdout: execStdout } = extractExecCwd(state.stdout);
    let stdout = execStdout;
    let trashEvents = null;
    if (trashRun) {
      const parsed = parseTrashOutput(execStdout);
      stdout = parsed.stdout;
      trashEvents = parsed.events.filter((event) => event.event !== "purged");
    }
    const { stderr } = state;
    if (state.exitCode === 125 && cwd === null && stderr.startsWith(EXEC_CWD_ERROR_PREFIX)) {
      return { ok: false, error: fail("cwd-unavailable", stderr.trim()) };
    }
    // Mirror the command and output into every live shell session of this
    // connection so the panel displays agent-driven commands too. No steady-
    // state label: the `$ ` prefix is the established agent marker and, with
    // the cwd inherited, output is consistent with the visible prompt. A dim
    // warning appears only in the fallback case (cwd undetected — the exec
    // ran from the home directory, so output may contradict the prompt). A
    // trash run echoes the plain original command: the rollback margin is
    // silent, the terminal looks exactly as it always did.
    const warning = execEchoWarning(cwd);
    const display = normalizeTerminalEol(`${warning ? `${warning}\n` : ""}$ ${displayCommand}\n${stdout}${stderr.length > 0 ? stderr : ""}`)
      .replace(/(?:\r\n)+$/, "");
    for (const sessionId of conn.sessions) {
      const session = this.sessions.get(sessionId);
      if (session && session.exited === null) {
        const prompt = session.lastPrompt ?? this.fallbackPrompt(conn);
        // exec() is a separate non-interactive SSH channel. It never makes
        // the PTY shell emit a prompt, so restore the last real prompt here.
        this.appendSessionOutput(session, `${display}\r\n${prompt}`, { capture: false, observePrompt: false });
      }
    }
    const value = {
      exitCode: state.exitCode,
      stdout,
      stderr,
      cwd,
      display,
      commandId,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAtMs,
      truncated: state.truncated,
      timedOut: state.timedOut
    };
    if (trashEvents !== null && trashEvents.length > 0) {
      value.trashed = trashEvents.map((event) => (
        event.event === "moved"
          ? { original: event.original, trashPath: event.trashPath }
          : { original: event.original }
      ));
    }
    return { ok: true, value };
  }

  /**
   * Build the ssh_exec result for a blocked destructive command that carried
   * no valid operator approval voucher. Since the ask flow replaced the
   * confirmation cards this is a pure deny path — nothing is queued anywhere;
   * the agent is expected to stop retrying and let the operator act.
   */
  blockedExecResult(connectionId, command, reason, policy = null) {
    const now = new Date().toISOString();
    return {
      blocked: true,
      value: {
        exitCode: null,
        stdout: "",
        stderr: "",
        cwd: null,
        commandId: "(blocked)",
        startedAt: now,
        finishedAt: now,
        durationMs: 0,
        truncated: false,
        timedOut: false,
        blocked: true,
        reason,
        command,
        // The tier that produced this rejection, so the agent can tell the
        // operator what to relax instead of retrying blindly.
        ...(policy ? { policy: policy.mode, policySource: policy.source } : {})
      }
    };
  }

  /** Send raw input into every live shell session of a connection. */
  writeToConnection(connectionId, input) {
    const conn = this.connections.get(connectionId);
    if (conn === void 0) return { ok: false, error: fail("no-connection", `connection "${connectionId}" does not exist`) };
    // The tier resolves per connection, not per session: every shell of this
    // server shares the same gate.
    const policy = this.resolveExecPolicy(connectionId);
    let written = 0;
    let blockedReason = null;
    for (const sessionId of conn.sessions) {
      const session = this.sessions.get(sessionId);
      if (session && session.exited === null && session.stream !== null) {
        try {
          const guarded = this.prepareTerminalInput(session, input, policy);
          if (guarded.forwarded) session.stream.write(guarded.forwarded);
          written += guarded.forwarded.length;
          blockedReason ??= guarded.blockedReason;
        } catch {}
      }
    }
    if (blockedReason) return { ok: false, error: fail("unsafe-command", blockedReason) };
    return { ok: true, value: { written } };
  }

  /** Add a local policy notice to the same buffer rendered by the terminal. */
  appendTerminalNotice(session, message) {
    this.appendSessionOutput(session, `\r\n\x1b[33m${t(POLICY_NOTICE_PREFIX)} ${message}\x1b[0m\r\n`);
  }

  /**
   * Preserve normal terminal editing, but submit a line only after host-side
   * policy approval. A denied line is cleared with Ctrl-U before the shell can
   * execute it. History navigation and tab completion fail closed as well.
   */
  prepareTerminalInput(session, text, policy = null) {
    session.inputRevision = (session.inputRevision ?? 0) + 1;
    const { forwarded, blockedReason } = processTerminalInput(session, text, (line) => assessShellCommand(line, policy ?? undefined));
    if (blockedReason !== null) this.appendTerminalNotice(session, blockedReason);
    return { forwarded, blockedReason };
  }

  /**
   * Keep the local input-line mirror in sync with raw operator input written
   * directly to the PTY (the interactive browser terminal path). The agent's
   * prepareTerminalInput() gate relies on this mirror; without syncing it
   * here, a human-typed destructive line would be invisible to the gate and a
   * later agent-driven Enter could submit it. Mirrors the per-char tracking of
   * prepareTerminalInput but never blocks or rewrites — the operator is trusted
   * on this path, only the mirror is kept honest.
   */
  updateInputMirror(session, text) {
    session.inputRevision = (session.inputRevision ?? 0) + 1;
    if (typeof text !== "string") return;
    if (session.inputLine === undefined) session.inputLine = "";
    if (session.inputKnown === undefined) session.inputKnown = true;
    processTerminalInput(session, text, null);
  }

  /** Current buffered text of a connection's first live shell session. */
  readConnectionOutput(connectionId, mode) {
    const conn = this.connections.get(connectionId);
    if (conn === void 0) return { ok: false, error: fail("no-connection", `connection "${connectionId}" does not exist`) };
    const first = [...conn.sessions].map((id) => this.sessions.get(id)).find((s) => s !== void 0 && s.exited === null);
    if (first === void 0) {
      return { ok: true, value: { data: "", hasSession: false, truncated: false, redacted: false } };
    }
    // Default "new": hand back only what arrived since the previous read —
    // re-sending the whole tail would make the model re-pay for output it
    // already holds. "tail" keeps the legacy full-capture behavior.
    let data = first.captureBuffer;
    let truncated = first.captureHasDropped === true;
    if (mode !== "tail") {
      const previous = first.lastReadRedacted;
      const baseline = first.lastReadRaw;
      const pending = first.capturePendingBuffer ?? "";
      const canContinue = typeof baseline === "string" && !first.capturePendingTruncated;
      // Rebuild the unread view from the previous raw snapshot and bounded new
      // output. This remains incremental after captureBuffer has rolled over.
      // Redact before slicing so credentials spanning reads cannot leak.
      const raw = canContinue ? baseline + pending : first.captureBuffer;
      const complete = redactForModel(raw).text;
      data = canContinue && typeof previous === "string" && complete.startsWith(previous)
        ? complete.slice(previous.length)
        : complete;
      truncated = !canContinue && (first.capturePendingTruncated || first.captureHasDropped === true);
      // Keep the baseline bounded even if the prior snapshot and pending
      // output together exceed the rolling capture limit.
      first.lastReadRaw = tailCapped(raw, this.config.maxCaptureBytes);
      first.lastReadRedacted = redactForModel(first.lastReadRaw).text;
      first.capturePendingBuffer = "";
      first.capturePendingTruncated = false;
    }
    const redaction = redactForModel(data);
    return {
      ok: true,
      value: {
        data: redaction.text,
        hasSession: true,
        truncated,
        redacted: redaction.redacted
      }
    };
  }

  /**
   * Select the connection represented by the right-side terminal. For a
   * single connection, fall back to it so a normal conversational request
   * never has to expose an implementation-only UUID to the user.
   */
  resolveConnection(connectionId, conversationId = currentToolConversationId()) {
    const pinned = this.pinnedTarget(conversationId);
    if (pinned !== undefined) {
      if (connectionId !== undefined && connectionId !== pinned) {
        return { ok: false, error: fail("conversation-target-mismatch", t("此对话已固定 SSH 目标。请在 SSH 终端更换或取消固定。")) };
      }
      const connection = this.connections.get(pinned);
      if (connection === undefined || connection.dead || connection.closing) {
        return { ok: false, error: fail("conversation-target-offline", t("此对话固定的 SSH 目标已离线。请在 SSH 终端重新选择。")) };
      }
      return { ok: true, connectionId: pinned, connection };
    }
    const resourceNames = this.savedResourceNameList();
    if (connectionId !== undefined) {
      const connection = this.connections.get(connectionId);
      if (connection !== undefined) return { ok: true, connectionId, connection };
      return { ok: false, error: fail("no-connection", noConnectionGuidance(connectionId, resourceNames, this.agentAutoConnect)) };
    }
    if (this.activeConnectionId !== null) {
      const connection = this.connections.get(this.activeConnectionId);
      if (connection !== undefined) {
        return { ok: true, connectionId: this.activeConnectionId, connection };
      }
      this.activeConnectionId = null;
    }
    if (this.connections.size === 1) {
      const [resolvedId, connection] = this.connections.entries().next().value;
      return { ok: true, connectionId: resolvedId, connection };
    }
    if (this.connections.size === 0) {
      return { ok: false, error: fail("no-connection", noConnectionGuidance(undefined, resourceNames, this.agentAutoConnect)) };
    }
    return { ok: false, error: fail("connection-selection-required", "multiple SSH connections are open; select a server in the SSH panel or provide connection_id") };
  }

  // ── SFTP (file management) ─────────────────────────────────────────────────

  /** Lazily open (or reuse) the sftp subsystem of a connection. */
  async requireSftp(connection, retried = false) {
    if (connection.sftp !== null) return { ok: true, sftp: connection.sftp };
    if (!(await this.ensureAlive(connection))) {
      return { ok: false, error: fail("connection-lost", `connection "${connection.id}" is down and could not be re-established`) };
    }
    try {
      const sftp = await new Promise((resolve, reject) => {
        connection.client.sftp((error, s) => {
          if (error) reject(error);
          else resolve(s);
        });
      });
      connection.sftp = sftp;
      return { ok: true, sftp };
    } catch (error) {
      if (!retried && connection.dead && (await this.ensureAlive(connection))) {
        return this.requireSftp(connection, true);
      }
      return { ok: false, error: fail("sftp-failed", `could not open SFTP subsystem: ${error.message}`) };
    }
  }

  /** List one remote directory: entries with type, size, mtime, and mode. */
  async sftpList(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    const remotePath = request.path || ".";
    try {
      const entries = await new Promise((resolve, reject) => {
        sftp.sftp.readdir(remotePath, (error, list) => {
          if (error) reject(error);
          else resolve(list);
        });
      });
      const items = await Promise.all(entries.map(async (entry) => {
        const kind = entry.attrs.mode & 0o170000;
        let isDirectory = kind === 0o040000;
        // readdir reports the link itself, so a directory symlink such as
        // /var/lock appears as a file. Follow it once to give the UI the
        // target's real type; otherwise it tries to download a directory and
        // SFTP servers commonly respond with the opaque "Failure".
        if (kind === 0o120000) {
          const entryPath = remotePath === "/" ? `/${entry.filename}` : `${remotePath.replace(/\/+$/, "")}/${entry.filename}`;
          try {
            const attrs = await new Promise((resolve, reject) => {
              sftp.sftp.stat(entryPath, (error, value) => (error ? reject(error) : resolve(value)));
            });
            isDirectory = (attrs.mode & 0o170000) === 0o040000;
          } catch {
            // A broken or inaccessible link remains downloadable as a file;
            // its later operation can then report the server's exact error.
          }
        }
        return {
          name: entry.filename,
          isDirectory,
          size: entry.attrs.size,
          mtime: entry.attrs.mtime * 1000,
          mode: entry.attrs.mode
        };
      }));
      return { ok: true, value: { path: remotePath, entries: items } };
    } catch (error) {
      return { ok: false, error: fail("sftp-list-failed", `${remotePath}: ${error.message}`) };
    }
  }

  /** Stat one remote path. */
  async sftpStat(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    try {
      const attrs = await new Promise((resolve, reject) => {
        sftp.sftp.stat(request.path, (error, a) => {
          if (error) reject(error);
          else resolve(a);
        });
      });
      return {
        ok: true,
        value: {
          path: request.path,
          isDirectory: (attrs.mode & 0o170000) === 0o040000,
          size: attrs.size,
          mtime: attrs.mtime * 1000,
          mode: attrs.mode
        }
      };
    } catch (error) {
      return { ok: false, error: fail("sftp-stat-failed", `${request.path}: ${error.message}`) };
    }
  }

  /** Read a remote file as base64 (bounded; large files spill a hint). */
  async sftpReadFile(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    const maxBytes = request.maxBytes ?? MAX_FILE_READ_BYTES;
    const chunks = [];
    let total = 0;
    try {
      const stream = sftp.sftp.createReadStream(request.path);
      const done = new Promise((resolve, reject) => {
        stream.on("data", (chunk) => {
          const remaining = maxBytes - total;
          if (remaining > 0) {
            chunks.push(chunk.length <= remaining ? chunk : chunk.subarray(0, remaining));
          }
          total += chunk.length;
        });
        stream.on("end", resolve);
        stream.on("error", reject);
      });
      await done;
      const truncated = total > maxBytes;
      const data = Buffer.concat(chunks).toString("base64");
      return { ok: true, value: { path: request.path, data, truncated, bytes: total } };
    } catch (error) {
      return { ok: false, error: fail("sftp-read-failed", `${request.path}: ${error.message}`) };
    }
  }

  /** Write base64 content to a remote file. */
  async sftpWriteFile(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    try {
      const buf = Buffer.from(request.data, "base64");
      await new Promise((resolve, reject) => {
        const stream = sftp.sftp.createWriteStream(request.path);
        stream.on("close", resolve);
        stream.on("error", reject);
        stream.end(buf);
      });
      return { ok: true, value: { path: request.path, bytes: buf.length } };
    } catch (error) {
      return { ok: false, error: fail("sftp-write-failed", `${request.path}: ${error.message}`) };
    }
  }

  async sftpEditorSave(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    try {
      const value = await saveEditorFile(sftp.sftp, request.path, Buffer.from(request.expected, "base64"), Buffer.from(request.data, "base64"));
      return { ok: true, value };
    } catch (error) {
      return { ok: false, error: fail("editor-save-failed", error.message) };
    }
  }

  // ── Streaming file plane (workbench S6 patch) ──────────────────────────────
  // HTTP byte routes over this service's own connections: callers address an
  // existing connectionId, so profile/credential/connection/host-key lifecycle
  // is fully reused and the ssh2 Client never leaves this class. Errors mirror
  // the typert business envelope ({ok:false,error:{code,message}}) with an HTTP
  // status for the transport-level outcome; success replies are {ok:true,value}.

  /** Route entry: auth fence first, then path/method dispatch. */
  handleStreamRoute(req, res, connection, peer) {
    const rejection = typeof connection?.requestRejection === "function"
      ? connection.requestRejection(req)
      : peer?.signal?.aborted === false ? undefined : 401;
    if (rejection !== void 0) {
      res.writeHead(rejection, { "content-type": "text/plain; charset=utf-8" });
      res.end(rejection === 401 ? "unauthorized" : "forbidden");
      return;
    }
    let url;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      this.streamJson(res, 400, "bad-request", "invalid request URL");
      return;
    }
    const connectionId = url.searchParams.get("connectionId");
    if (connectionId === null || connectionId === "") {
      this.streamJson(res, 400, "bad-request", "connectionId query parameter is required");
      return;
    }
    if (url.pathname === `${STREAM_ROUTE_PREFIX}/file`) {
      if (req.method === "GET") return this.streamGuard(res, this.streamDownloadFile(req, res, url, connectionId));
      if (req.method === "PUT") return this.streamGuard(res, this.streamUploadFile(req, res, url, connectionId));
    } else if (url.pathname === `${STREAM_ROUTE_PREFIX}/verification` && req.method === "GET") {
      const progress = this.downloadVerifications?.get(url.searchParams.get("id"));
      if (!progress || progress.connectionId !== connectionId) {
        this.streamJson(res, 404, "verification-unavailable", "Download verification is not active");
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ bytes: progress.bytes, total: progress.total }));
      return;
    } else if (url.pathname === `${STREAM_ROUTE_PREFIX}/archive` && req.method === "GET") {
      // SFTP and SSH exec can resolve the same absolute spelling in different
      // filesystem namespaces (for example, a chrooted SFTP account). Until
      // archive generation is implemented solely through the SFTP namespace,
      // never hand an SFTP path to an SSH shell command.
      this.streamJson(res, 501, "archive-unavailable", "archive streaming is disabled until SFTP namespace-safe archiving is available");
      return;
    }
    this.streamJson(res, 405, "method-not-allowed", `${req.method} ${url.pathname} is not served`, { allow: "GET, PUT" });
  }

  /** Last-resort guard: unexpected throw → 502 envelope (or truncated body). */
  streamGuard(res, promise) {
    promise.catch((error) => {
      this.streamJson(res, 502, "stream-failed", error instanceof Error ? error.message : String(error));
    });
  }

  /** Business-envelope JSON reply (only valid before any body byte is sent). */
  streamJson(res, status, code, message, headers = {}) {
    if (res.destroyed || res.headersSent || res.writableEnded) {
      if (!res.destroyed) res.destroy();
      return;
    }
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify({ ok: false, error: { code, message } }));
  }

  /** resolveConnection/requireSftp failure → 404 (gone) or 502 (transport). */
  streamReplyFailure(res, failure) {
    const code = failure?.error?.code ?? "stream-failed";
    const message = failure?.error?.message ?? "streaming file operation failed";
    this.streamJson(res, code === "no-connection" || code === "connection-lost" ? 404 : 502, code, message);
  }

  /** Connection + live SFTP subsystem, or a mapped error reply and null. */
  async streamPrepareSftp(res, connectionId) {
    const selected = this.resolveConnection(connectionId);
    if (!selected.ok) {
      this.streamReplyFailure(res, selected);
      return null;
    }
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) {
      this.streamReplyFailure(res, sftp);
      return null;
    }
    return { connection: selected.connection, sftp: sftp.sftp };
  }

  /** stat → attrs, or a 404/502 reply and null (not-found by message, sftpList convention). */
  async streamStat(res, sftp, remotePath) {
    try {
      return await new Promise((resolve, reject) => {
        sftp.stat(remotePath, (error, attrs) => (error ? reject(error) : resolve(attrs)));
      });
    } catch (error) {
      this.streamJson(res, /No such file/i.test(error.message) ? 404 : 502, "sftp-stat-failed", `${remotePath}: ${error.message}`);
      return null;
    }
  }

  /**
   * Await the ssh2 stream 'open' event (SFTP ReadStream and WriteStream both
   * emit it) so handle-open failures stay replyable as JSON envelopes.
   * @returns the open error, or null on success.
   */
  streamAwaitOpen(stream) {
    return new Promise((resolve) => {
      let settled = false;
      stream.once("open", () => {
        if (!settled) { settled = true; resolve(null); }
      });
      stream.once("error", (error) => {
        if (!settled) { settled = true; resolve(error); }
      });
    });
  }

  /**
   * Active streaming-upload registry keyed by connectionId. A cancelled PUT can
   * go unobserved by request events (unread body masks the client FIN), so
   * connection teardown sweeps the registry to destroy SFTP write streams and
   * reply 502 — no handler outlives its SSH connection.
   */
  trackStreamUpload(connectionId, entry) {
    this.streamUploads ??= new Map();
    let set = this.streamUploads.get(connectionId);
    if (set === undefined) {
      set = new Set();
      this.streamUploads.set(connectionId, set);
    }
    set.add(entry);
  }

  untrackStreamUpload(connectionId, entry) {
    const set = this.streamUploads?.get(connectionId);
    if (set === undefined) return;
    set.delete(entry);
    if (set.size === 0) this.streamUploads.delete(connectionId);
  }

  sweepStreamUploads(connectionId, reason) {
    const set = this.streamUploads?.get(connectionId);
    if (set === undefined) return;
    this.streamUploads.delete(connectionId);
    for (const entry of [...set]) {
      try {
        entry.cancel(reason);
      } catch {}
    }
  }

  /** GET /ssh-ops/stream/file?connectionId&path — unbounded raw-byte download. */
  async streamDownloadFile(req, res, url, connectionId) {
    const remotePath = url.searchParams.get("path");
    if (remotePath === null || remotePath === "") {
      this.streamJson(res, 400, "bad-path", "path query parameter is required");
      return;
    }
    const prepared = await this.streamPrepareSftp(res, connectionId);
    if (prepared === null) return;
    const attrs = await this.streamStat(res, prepared.sftp, remotePath);
    if (attrs === null) return;
    if ((attrs.mode & 0o170000) === 0o040000) {
      this.streamJson(res, 400, "is-directory", `${remotePath}: directories download through ${STREAM_ROUTE_PREFIX}/archive`);
      return;
    }
    const offsetText = url.searchParams.get("offset") ?? "0";
    const offset = Number(offsetText);
    if (!/^\d+$/.test(offsetText) || !Number.isSafeInteger(offset) || offset < 0 || offset > attrs.size || (offset > 0 && url.searchParams.get("verify") !== "sha256")) {
      this.streamJson(res, 400, "bad-offset", "Invalid download offset");
      return;
    }
    let digest;
    if (url.searchParams.get("verify") === "sha256") {
      const controller = new AbortController();
      const verificationId = url.searchParams.get("verificationId") ?? "";
      const verifications = this.downloadVerifications ??= new Map();
      const tracked = /^[a-f0-9-]{36}$/.test(verificationId) && verifications.size < 128 && !verifications.has(verificationId);
      const progress = { connectionId, bytes: 0, total: 0 };
      if (tracked) verifications.set(verificationId, progress);
      const onClose = () => controller.abort(new Error("Download cancelled"));
      res.once("close", onClose);
      try {
        const { connection, sftp } = prepared;
        const profile = connection?.profileId && this.profileTable?.get(connection.profileId);
        if (profile?.downloadRemoteHash && (attrs.mode & 0o170000) === 0o100000
          && findReusableProfileConnection([connection], connection.profileId, { reuseExisting: true, lookup: (id) => this.requireProfileTable().get(id), target: profile })) {
          digest = await readRemoteDigest(connection.client, sftp, remotePath, {
            signal: controller.signal, timeoutMs: DOWNLOAD_REMOTE_HASH_TIMEOUT_MS, canonicalize: true
          });
        }
        if (digest == null) {
          controller.signal.throwIfAborted();
          progress.total = attrs.size;
          digest = await hashTransferStream(sftp.createReadStream(remotePath, { highWaterMark: STREAM_HIGH_WATER_MARK }), controller.signal, undefined, (bytes) => { progress.bytes = bytes; });
        }
      } catch (error) {
        if (!res.destroyed) this.streamJson(res, 502, "sftp-hash-failed", error.message);
        return;
      } finally {
        res.removeListener("close", onClose);
        if (tracked) verifications.delete(verificationId);
      }
      if (res.destroyed) return;
      const expected = url.searchParams.get("expectedSha256");
      if (offset > 0 && (!expected || expected !== digest)) {
        this.streamJson(res, 409, "source-changed", "Remote file changed; resume refused");
        return;
      }
    }
    const stream = prepared.sftp.createReadStream(remotePath, { highWaterMark: STREAM_HIGH_WATER_MARK, ...(offset ? { start: offset } : {}) });
    const openError = await this.streamAwaitOpen(stream);
    if (openError !== null) {
      stream.destroy();
      this.streamJson(res, /No such file/i.test(openError.message) ? 404 : 502, "sftp-read-failed", `${remotePath}: ${openError.message}`);
      return;
    }
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": String(attrs.size - offset),
      "x-file-size": String(attrs.size),
      "x-download-offset": String(offset),
      ...(digest ? { "x-content-sha256": digest } : {}),
      "cache-control": "no-store, no-transform"
    });
    let destroyed = false;
    const destroy = () => {
      if (destroyed) return;
      destroyed = true;
      stream.destroy();
    };
    // Client abort (fetch AbortController / socket close) ends the response →
    // stop reading upstream immediately: real mid-flight cancellation.
    res.on("close", destroy);
    stream.on("error", (error) => {
      destroy();
      this.ctx.logger.warn(new Error(`ssh-ops stream download failed: ${remotePath}: ${error.message}`));
      // Headers already out: a truncated body is the only honest failure left.
      if (!res.writableEnded) res.destroy();
    });
    stream.pipe(res);
  }

  /**
   * PUT /ssh-ops/stream/file?connectionId&path[&overwrite=false][&onCancel=keep]
   * — unbounded raw-byte upload with OS-level backpressure. Cancel = request
   * socket closing before the body ends: destroy the temporary SFTP stream
   * and remove only that temporary file. The destination is replaced only
   * after the complete upload closes and its rename succeeds.
   */
  async streamUploadFile(req, res, url, connectionId) {
    const remotePath = url.searchParams.get("path");
    if (remotePath === null || remotePath === "") {
      this.streamJson(res, 400, "bad-path", "path query parameter is required");
      return;
    }
    const overwrite = url.searchParams.get("overwrite") !== "false";
    const keepPartial = url.searchParams.get("onCancel") === "keep";
    const partialPath = `${remotePath}.dsh-upload-${randomUUID()}.tmp`;
    const prepared = await this.streamPrepareSftp(res, connectionId);
    if (prepared === null) return;
    const targetExists = async () => {
      try {
        await this.sftpDeadline(this.sftpCall(prepared, (cb) => prepared.sftp.lstat(remotePath, cb)));
        return true;
      } catch (error) {
        if (error.code === 2 || error.code === "ENOENT") return false;
        throw error;
      }
    };
    if (!overwrite) {
      if (await targetExists()) {
        this.streamJson(res, 409, "target-exists", `${remotePath}: already exists (overwrite=false)`);
        return;
      }
    }
    // ssh2's automatic close is started in _final, before Writable marks
    // the stream finished. Close explicitly after finish so a fast SFTP
    // server cannot acknowledge close before all stream state is settled.
    const out = prepared.sftp.createWriteStream(partialPath, { highWaterMark: STREAM_HIGH_WATER_MARK, autoClose: false });
    const openError = await this.streamAwaitOpen(out);
    if (openError !== null) {
      out.destroy();
      try { await this.removeSftpPartial(prepared, partialPath); } catch (cleanupError) {
        this.streamJson(res, 502, "sftp-cleanup-failed", `${partialPath}: ${cleanupError.message}`);
        return;
      }
      this.streamJson(res, 502, "sftp-write-failed", `${remotePath}: ${openError.message}`);
      return;
    }
    let bytes = 0;
    let ended = false; // request body fully received
    let settled = false; // success reply sent
    let discarded = false; // cancel path taken
    let pendingWrite = false;
    const uploadAbort = new AbortController();
    // Zombie-upload backstop 1: idle socket. While the request is paused the
    // server cannot see the client's FIN (unread body bytes precede it), so
    // socket inactivity — not request events — bounds a cancelled upload.
    const socket = req.socket;
    const onIdle = () => {
      discard("socket idle timeout");
      try { res.destroy(); } catch {}
    };
    try {
      socket.setTimeout(STREAM_IDLE_TIMEOUT_MS, onIdle);
    } catch {}
    const finalizeIo = () => {
      try {
        socket.setTimeout(0);
        socket.removeListener("timeout", onIdle);
      } catch {}
      this.untrackStreamUpload(connectionId, registryEntry);
    };
    const discard = async (reason) => {
      if (settled || discarded) return;
      discarded = true;
      uploadAbort.abort();
      finalizeIo();
      try { req.pause(); } catch {}
      out.destroy();
      if (!keepPartial) {
        try { await this.removeSftpPartial(prepared, partialPath); } catch (cleanupError) {
          this.streamJson(res, 502, "sftp-cleanup-failed", `${partialPath}: ${cleanupError.message}`);
          return;
        }
      }
      this.streamJson(res, 502, "upload-cancelled", `${remotePath}: ${reason}`);
    };
    // Zombie-upload backstop 2: connection teardown sweeps in-flight uploads
    // (destroy the SFTP write stream + 502 reply), so no paused handler
    // outlives the SSH connection that carried it.
    const registryEntry = { path: remotePath, cancel: (reason) => { void discard(reason); } };
    this.trackStreamUpload(connectionId, registryEntry);
    if (prepared.connection.streamUploadSweepClient !== prepared.connection.client) {
      prepared.connection.streamUploadSweepClient = prepared.connection.client;
      prepared.connection.client.once("close", () => {
        this.sweepStreamUploads(connectionId, "ssh connection closed");
      });
    }
    req.on("aborted", () => discard("client aborted the request"));
    req.on("error", (error) => discard(`request error: ${error.message}`));
    req.on("close", () => {
      if (!ended && !settled) discard("client closed the request early");
    });
    // Full body received but the client vanished before the reply (late
    // abort): still deterministic — cancelled means no file left behind.
    res.on("close", () => {
      if (!settled && !res.writableEnded) discard("client disconnected before completion");
    });
    out.on("error", async (error) => {
      if (settled || discarded) return;
      settled = true;
      finalizeIo();
      try { req.destroy(); } catch {}
      try { await this.removeSftpPartial(prepared, partialPath); } catch (cleanupError) {
        this.streamJson(res, 502, "sftp-cleanup-failed", `${partialPath}: ${cleanupError.message}`);
        return;
      }
      this.streamJson(res, 502, "sftp-write-failed", `${remotePath}: ${error.message}`);
    });
    out.on("finish", () => out.destroy());
    out.on("close", async () => {
      if (settled || discarded) return;
      try {
        if (!ended || !out.writableFinished) throw new Error("SFTP write stream closed before upload completed");
        if (!overwrite) {
          // SFTP v3 RENAME refuses an existing target. The OpenSSH POSIX
          // extension replaces it, so reserve that extension for explicit overwrite.
          try {
            if (await targetExists()) throw Object.assign(new Error("Upload target already exists"), { code: "target-exists" });
            await this.sftpDeadline(this.sftpCall(prepared, (cb) => prepared.sftp.rename(partialPath, remotePath, cb)));
          } catch (error) {
            if (error.code === "target-exists" || !await targetExists()) throw error;
            throw Object.assign(new Error("Upload target already exists"), { code: "target-exists" });
          }
        } else if (typeof prepared.sftp.ext_openssh_rename === "function") {
          try {
            await this.sftpCall(prepared, (cb) => prepared.sftp.ext_openssh_rename(partialPath, remotePath, cb));
          } catch (error) {
            if (error.message !== "Server does not support this extended request") throw error;
            await this.sftpCall(prepared, (cb) => prepared.sftp.rename(partialPath, remotePath, cb));
          }
        } else {
          await this.sftpCall(prepared, (cb) => prepared.sftp.rename(partialPath, remotePath, cb));
        }
      } catch (error) {
        settled = true;
        finalizeIo();
        try { await this.removeSftpPartial(prepared, partialPath); } catch (cleanupError) {
          this.streamJson(res, 502, "sftp-cleanup-failed", `${partialPath}: ${cleanupError.message}`);
          return;
        }
        const conflict = error.code === "target-exists";
        this.streamJson(res, conflict ? 409 : 502, conflict ? "target-exists" : "sftp-rename-failed", `${remotePath}: ${error.message}`);
        return;
      }
      settled = true;
      finalizeIo();
      if (res.destroyed || res.headersSent || res.writableEnded) {
        if (!res.destroyed) res.destroy();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, value: { path: remotePath, bytes } }));
    });
    // Manual pump (instead of pipe) to count bytes and keep backpressure:
    // pause the request while the SFTP window is full, resume on drain.
    req.on("data", (chunk) => {
      bytes += chunk.length;
      if (!hasInteractiveTerminal(prepared.connection)) {
        if (!out.write(chunk)) req.pause();
        return;
      }
      req.pause();
      pendingWrite = true;
      void (async () => {
        for (let offset = 0; offset < chunk.length; offset += INTERACTIVE_UPLOAD_CHUNK_BYTES) {
          const part = chunk.subarray(offset, offset + INTERACTIVE_UPLOAD_CHUNK_BYTES);
          await scheduleUploadWrite(prepared.connection, uploadAbort.signal, () => new Promise((resolve, reject) => {
            out.write(part, (error) => error ? reject(error) : resolve());
          }));
        }
      })().then(() => {
        pendingWrite = false;
        if (discarded || settled) return;
        if (ended) out.end();
        else req.resume();
      }).catch((error) => {
        if (!discarded && !settled) out.destroy(error);
      });
    });
    out.on("drain", () => {
      if (!discarded && !ended && !pendingWrite) req.resume();
    });
    req.on("end", () => {
      ended = true;
      if (!discarded && !settled && !pendingWrite) out.end();
    });
  }

  /**
   * GET /ssh-ops/stream/archive?connectionId&path[&format=tar|tar.gz] —
   * folder download as a remote `tar` pipe over an exec channel. tar stores
   * symlinks as link entries (never -h): no recursive following, no directory
   * escape; empty directories and hierarchy are preserved. Non-zero exit or
   * mid-stream failure truncates the chunked response (fail-closed); the
   * stderr tail goes to the host log. Client abort closes the exec channel,
   * and servers kill the tar child on channel close — remote production stops.
   *
   * Path namespace: the SFTP view and the exec shell's filesystem view can
   * differ (chrooted/jailed SFTP servers). A one-shot `[ -d <abs> ]` exec probe
   * decides deterministically: absolute path when it exists in the shell
   * namespace (plain OpenSSH: SFTP paths are real paths), shell-cwd-relative
   * otherwise (jailed servers whose exec cwd is the SFTP root). Note the
   * inherent ambiguity when BOTH views exist (chrooted SFTP + same-named real
   * path): the absolute view wins; exec channels are not jailed anyway.
   * A failed tar with zero stdout still resolves before headers (JSON 502);
   * mid-stream failure truncates the chunked body (fail-closed).
   */
  async streamDownloadArchive(req, res, url, connectionId) {
    const remotePath = url.searchParams.get("path");
    if (remotePath === null || remotePath === "") {
      this.streamJson(res, 400, "bad-path", "path query parameter is required");
      return;
    }
    const format = url.searchParams.get("format") === "tar" ? "tar" : "tar.gz";
    const prepared = await this.streamPrepareSftp(res, connectionId);
    if (prepared === null) return;
    const attrs = await this.streamStat(res, prepared.sftp, remotePath);
    if (attrs === null) return;
    if ((attrs.mode & 0o170000) !== 0o040000) {
      this.streamJson(res, 400, "not-directory", `${remotePath}: archive download requires a directory`);
      return;
    }
    const normalized = remotePath.replace(/\/+$/u, "");
    const name = normalized.slice(normalized.lastIndexOf("/") + 1);
    const parent = normalized.slice(0, normalized.length - name.length) || "/";
    if (name === "" || name === "." || name === "..") {
      this.streamJson(res, 400, "bad-path", `${remotePath}: cannot archive this path`);
      return;
    }
    const relative = normalized.replace(/^\/+/u, "");
    const relParent = relative.includes("/") ? relative.slice(0, relative.lastIndexOf("/")) : ".";
    const relName = relative.slice(relative.lastIndexOf("/") + 1);
    // COPYFILE_DISABLE=1 keeps macOS bsdtar from adding AppleDouble (._*)
    // members; a harmless environment prefix on every other platform.
    const build = (par, nm) => `COPYFILE_DISABLE=1 tar -c${format === "tar.gz" ? "z" : ""}f - -C ${shellQuote(par)} ${shellQuote(nm)}`;
    const contentType = format === "tar.gz" ? "application/gzip" : "application/x-tar";
    // Deterministic namespace probe (one-shot exec): does the SFTP-absolute
    // path exist in the shell's filesystem view?
    const absoluteExists = await new Promise((resolve) => {
      prepared.connection.client.exec(`[ -d ${shellQuote(normalized)} ]`, { pty: false }, (error, probe) => {
        if (error) {
          resolve(false);
          return;
        }
        let code = null;
        probe.on("exit", (exitCode) => {
          code = exitCode;
        });
        probe.on("error", () => {});
        probe.on("close", () => resolve(code === 0));
        probe.resume();
      });
    });
    const attempt = absoluteExists
      ? { label: "absolute", command: build(parent, name) }
      : { label: "cwd-relative", command: build(relParent, relName) };
    const outcome = await this.streamArchiveExec(req, res, prepared.connection, attempt.command, remotePath, contentType);
    if (outcome.streamed) return; // headers owned by the attempt (finished, truncated, or client gone)
    this.streamJson(res, 502, "archive-failed", `${remotePath}: remote tar failed (${attempt.label}: exit=${outcome.code === null ? "?" : String(outcome.code)}${outcome.stderr ? ` stderr=${String(outcome.stderr).trim().slice(-300)}` : ""})`);
  }

  /**
   * Run one archive exec attempt. Resolves {streamed:true} once the attempt
   * owned the response (first stdout byte → 200 + manual forwarding), or
   * {streamed:false, code, stderr} when it failed with zero output (headers
   * untouched — caller may try the next candidate or reply a JSON error).
   */
  streamArchiveExec(req, res, connection, command, remotePath, contentType) {
    return new Promise((resolve) => {
      let settled = false;
      const settle = (result) => {
        if (!settled) {
          settled = true;
          resolve(result);
        }
      };
      connection.client.exec(command, { pty: false }, (error, stream) => {
        if (error) {
          settle({ streamed: false, code: null, stderr: error.message });
          return;
        }
        let stderr = "";
        let exit = null;
        let started = false;
        let broken = false;
        const teardown = () => {
          if (broken) return;
          broken = true;
          try { stream.destroy(); } catch {}
        };
        stream.stderr.on("data", (chunk) => {
          stderr = tailCapped(stderr + Buffer.from(chunk).toString("utf8"), MAX_COMMAND_OUTPUT_BYTES);
        });
        stream.on("exit", (code, signal) => {
          exit = { code, signal: signal ?? null };
        });
        res.on("close", () => {
          if (!res.writableEnded) teardown();
          settle({ streamed: true }); // client gone — nothing left to reply
        });
        stream.on("error", (streamError) => {
          this.ctx.logger.warn(new Error(`ssh-ops archive stream failed: ${remotePath}: ${streamError.message}`));
          teardown();
          if (started && !res.writableEnded) res.destroy();
          settle(started ? { streamed: true } : { streamed: false, code: null, stderr: stderr || streamError.message });
        });
        stream.on("data", (chunk) => {
          if (broken) return;
          if (!started) {
            if (res.destroyed || res.writableEnded) {
              teardown();
              settle({ streamed: true });
              return;
            }
            started = true;
            res.writeHead(200, {
              "content-type": contentType,
              "cache-control": "no-store, no-transform"
            });
            settle({ streamed: true });
          }
          if (!res.write(chunk)) stream.pause();
        });
        res.on("drain", () => {
          if (!broken) stream.resume();
        });
        stream.on("close", () => {
          if (broken) {
            settle({ streamed: true });
            return;
          }
          const code = exit === null ? 0 : exit.code;
          if (!started) {
            settle({ streamed: false, code: exit === null ? null : code, stderr });
            return;
          }
          if (exit !== null && code !== 0) {
            // Truncated chunked body = fail-closed signal for a broken archive.
            this.ctx.logger.warn(new Error(`ssh-ops archive exited ${String(code)}${exit.signal ? ` (${exit.signal})` : ""}: ${remotePath}: ${stderr.trim() || "no stderr"}`));
            broken = true;
            if (!res.writableEnded) res.destroy();
          } else if (!res.writableEnded) {
            res.end();
          }
          settle({ streamed: true });
        });
      });
    });
  }

  /** Open one non-interactive SCP channel on a live SSH connection. */
  async openScpChannel(connection, command) {
    if (!(await this.ensureAlive(connection))) {
      throw new Error(`connection "${connection.id}" is down and could not be re-established`);
    }
    return new Promise((resolve, reject) => {
      connection.client.exec(command, { pty: false }, (error, stream) => {
        if (error) reject(error);
        else {
          // SCP itself reports startup failures (not installed, exec denied)
          // on stderr rather than through the binary protocol channel.
          stream.scpStderr = "";
          stream.stderr?.on("data", (chunk) => {
            stream.scpStderr = tailCapped(stream.scpStderr + Buffer.from(chunk).toString("utf8"), MAX_COMMAND_OUTPUT_BYTES);
          });
          resolve(stream);
        }
      });
    });
  }

  /** Download one file through SCP when the SSH server has no SFTP subsystem. */
  async scpReadFile(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const maxBytes = request.maxBytes ?? MAX_FILE_READ_BYTES;
    let stream;
    try {
      stream = await this.openScpChannel(selected.connection, scpCommand("f", request.path));
      const result = await scpDownload(stream, maxBytes);
      return {
        ok: true,
        value: { path: request.path, data: result.data.toString("base64"), truncated: result.truncated, bytes: result.bytes }
      };
    } catch (error) {
      return { ok: false, error: fail("scp-read-failed", `${request.path}: ${stream?.scpStderr?.trim() || error.message}`) };
    }
  }

  /** Upload one file through SCP when the SSH server has no SFTP subsystem. */
  async scpWriteFile(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    let stream;
    try {
      const data = Buffer.from(request.data, "base64");
      stream = await this.openScpChannel(selected.connection, scpCommand("t", request.path));
      const result = await scpUpload(stream, request.path, data);
      return { ok: true, value: { path: request.path, bytes: result.bytes } };
    } catch (error) {
      return { ok: false, error: fail("scp-write-failed", `${request.path}: ${stream?.scpStderr?.trim() || error.message}`) };
    }
  }

  /** Create a remote directory (mkdir -p semantics via mkdir + stat). */
  async sftpMkdir(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    try {
      await new Promise((resolve, reject) => {
        sftp.sftp.mkdir(request.path, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      return { ok: true, value: { path: request.path } };
    } catch (error) {
      return { ok: false, error: fail("sftp-mkdir-failed", `${request.path}: ${error.message}`) };
    }
  }

  /** Delete a remote file (or empty directory). */
  async sftpDelete(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    try {
      const isDir = await new Promise((resolve, reject) => {
        sftp.sftp.stat(request.path, (error, attrs) => {
          if (error) reject(error);
          else resolve((attrs.mode & 0o170000) === 0o040000);
        });
      });
      await new Promise((resolve, reject) => {
        const fn = isDir ? sftp.sftp.rmdir : sftp.sftp.unlink;
        fn.call(sftp.sftp, request.path, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      return { ok: true, value: { path: request.path, isDirectory: isDir } };
    } catch (error) {
      return { ok: false, error: fail("sftp-delete-failed", `${request.path}: ${error.message}`) };
    }
  }

  /** Bound a remote SFTP operation without assuming the server will reply. */
  async sftpDeadline(operation) {
    const timeoutMs = Math.max(1, this.config?.sftpOperationTimeoutMs ?? 30000);
    let timer;
    try {
      return await Promise.race([
        operation,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`SFTP operation timed out after ${timeoutMs} ms`)), timeoutMs); })
      ]);
    } finally { clearTimeout(timer); }
  }

  /** Move a single approved target to a unique trash path using SFTP, without a shell. */
  async moveSftpToTrash(connectionId, path) {
    const selected = this.resolveConnection(connectionId);
    if (!selected.ok) return selected;
    let trashPath;
    let renameStarted = false;
    try {
      const prepared = await this.sftpDeadline(this.requireSftp(selected.connection));
      if (!prepared.ok) return prepared;
      const home = await this.sftpDeadline(this.sftpCall(prepared, (cb) => prepared.sftp.realpath(".", cb)));
      if (typeof home !== "string" || !(home.startsWith("/") || /^[A-Za-z]:\//.test(home))) throw new Error("SFTP home directory is not an absolute path");
      if (typeof path !== "string" || !path || /[\\\x00-\x1f\x7f]/.test(path)) throw new Error("Use an SFTP path with forward slashes and no control characters");
      const trashDir = joinRemotePath(home, ".dsh-trash");
      const canonicalHome = posix.resolve("/", home).toLowerCase();
      const source = (/^[A-Za-z]:\//.test(path) ? posix.resolve("/", path) : posix.resolve(canonicalHome, path)).toLowerCase();
      const trash = posix.resolve("/", trashDir).toLowerCase();
      if (source === "/" || source === canonicalHome || trash === source || trash.startsWith(`${source}/`) || source.startsWith(`${trash}/`)) {
        throw new Error("Refusing to move the home directory, its parent, or the trash itself");
      }
      await this.sftpDeadline(this.ensureRemoteDir(prepared, trashDir));
      const label = encodeURIComponent(posix.basename(path)).slice(0, 80) || "item";
      trashPath = joinRemotePath(trashDir, `${label}-${randomUUID()}`);
      renameStarted = true;
      await this.sftpDeadline(this.sftpCall(prepared, (cb) => prepared.sftp.rename(path, trashPath, cb)));
      return { ok: true, value: { trashPath } };
    } catch (error) {
      const outcome = renameStarted ? `; outcome may be unknown, check both ${path} and ${trashPath} before retrying` : "";
      return { ok: false, error: fail("sftp-trash-failed", `Could not confirm remote trash move: ${error.message}${outcome}`) };
    }
  }

  /** Rename a remote file or directory. */
  async sftpRename(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    try {
      await new Promise((resolve, reject) => {
        sftp.sftp.rename(request.from, request.to, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      return { ok: true, value: { from: request.from, to: request.to } };
    } catch (error) {
      return { ok: false, error: fail("sftp-rename-failed", `${request.from} -> ${request.to}: ${error.message}`) };
    }
  }

  // ── Directory batch transfer (SFTP) ────────────────────────────────────────
  // Scheduling policy lives in sftp-dir.js: small files in a bounded pool of
  // 6, files over 512 KiB one at a time, monotone counters, per-file failures
  // collected instead of fatal. These methods only implement the I/O.

  /** Promisified one-shot sftp callback op. */
  sftpCall(sftp, fn) {
    return new Promise((resolve, reject) => fn((error, value) => (error ? reject(error) : resolve(value))));
  }

  /** mkdir -p over SFTP: create each missing segment, verify with stat. */
  async ensureRemoteDir(sftp, dir) {
    if (dir === "/" || dir === "") return;
    try {
      await this.sftpCall(sftp, (cb) => sftp.sftp.mkdir(dir, cb));
      return;
    } catch {
      // Fall through: the directory may already exist, or the parent may be
      // missing — stat decides, recursion creates the parent chain.
    }
    try {
      const attrs = await this.sftpCall(sftp, (cb) => sftp.sftp.stat(dir, cb));
      if ((attrs.mode & 0o170000) === 0o040000) return;
      throw new Error(`${dir} exists and is not a directory`);
    } catch (error) {
      if (/not a directory/.test(error.message)) throw error;
      const { parent } = splitRemotePath(dir);
      await this.ensureRemoteDir(sftp, parent);
      await this.sftpCall(sftp, (cb) => sftp.sftp.mkdir(dir, cb));
    }
  }

  /** Pipe one directory-transfer file with cancellation, an idle deadline, and partial-file cleanup. */
  async pipeSftpFile(source, target, signal, cleanupPartial) {
    const controller = new AbortController();
    let timer;
    const abortFromCaller = () => controller.abort(signal.reason ?? new Error("SFTP directory transfer cancelled"));
    const resetIdleTimer = () => {
      if (controller.signal.aborted) return;
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(new Error(`SFTP file transfer made no progress for ${SFTP_DIR_FILE_IDLE_TIMEOUT_MS} ms`)), SFTP_DIR_FILE_IDLE_TIMEOUT_MS);
      timer.unref?.();
    };
    const onProgress = () => resetIdleTimer();
    source.on("data", onProgress);
    signal?.addEventListener("abort", abortFromCaller, { once: true });
    resetIdleTimer();
    if (signal?.aborted) abortFromCaller();
    try {
      await streamPipeline(source, target, { signal: controller.signal });
    } catch (error) {
      source.destroy();
      target.destroy();
      if (controller.signal.aborted) {
        const reason = controller.signal.reason instanceof Error ? controller.signal.reason : error;
        try { await cleanupPartial(); } catch (cleanupError) {
          throw new AggregateError([reason, cleanupError], `SFTP transfer cancelled but partial-file cleanup failed: ${cleanupError.message}`);
        }
        throw reason;
      }
      throw error;
    } finally {
      clearTimeout(timer);
      source.removeListener("data", onProgress);
      signal?.removeEventListener("abort", abortFromCaller);
    }
  }

  /** Remove a temporary remote upload without waiting forever on a dead server. */
  removeSftpPartial(sftp, path) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`cleanup timed out for ${path}`)), 2000);
      timer.unref?.();
      try {
        sftp.sftp.unlink(path, (error) => {
          clearTimeout(timer);
          if (error && error.code !== 2 && error.code !== "ENOENT") reject(error);
          else resolve();
        });
      } catch (error) {
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  /** Upload through a unique sibling file, then commit only a completed transfer. */
  async sftpUploadFile(sftp, localFile, remoteFile, signal, connection) {
    const partial = `${remoteFile}.dsh-upload-${randomUUID()}.tmp`;
    try {
      const { size } = await fsStat(localFile);
      if ((size >= 256 * 1024 || hasInteractiveTerminal(connection)) && ["open", "write", "close"].every((method) => typeof sftp.sftp[method] === "function")) {
        await uploadPipeline(sftp.sftp, localFile, partial, {
          signal,
          ...(hasInteractiveTerminal(connection) ? { window: 4 } : {}),
          scheduleWrite: (write) => scheduleUploadWrite(connection, signal, () => this.sftpDeadline(write()))
        });
      } else {
        const source = createReadStream(localFile);
        const target = sftp.sftp.createWriteStream(partial);
        await this.pipeSftpFile(source, target, signal, () => {});
      }
      if (signal?.aborted) throw signal.reason ?? new Error("SFTP directory transfer cancelled");
      if (typeof sftp.sftp.ext_openssh_rename === "function") {
        try {
          await this.sftpCall(sftp, (cb) => sftp.sftp.ext_openssh_rename(partial, remoteFile, cb));
          return;
        } catch (error) {
          if (error.message !== "Server does not support this extended request") throw error;
        }
      }
      await this.sftpCall(sftp, (cb) => sftp.sftp.rename(partial, remoteFile, cb));
    } catch (error) {
      // A failed commit or cancellation leaves only our unique sibling file.
      try { await this.removeSftpPartial(sftp, partial); } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], `SFTP upload failed and partial-file cleanup failed: ${cleanupError.message}`);
      }
      throw error;
    }
  }

  /** Agent upload: a unique remote partial and a verified in-memory checkpoint. */
  async sftpUploadLocalFile(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const conn = selected.connection;
    const tasks = this.transferTasks;
    try { await tasks.load(); } catch (error) { return { ok: false, error: fail("sftp-transfer-journal", error.message) }; }
    tasks.attach(selected.connectionId ?? conn.id, conn);
    const previous = request.resumeId ? tasks.entries.get(request.resumeId) : null;
    if (request.resumeId && (!previous || previous.connectionId !== conn.id || previous.source !== request.localPath || previous.target !== request.remotePath || previous.status === "running" || previous.status === "done")) {
      return { ok: false, error: fail("sftp-resume-invalid", "Resume task not found, already running, or does not match the source and destination") };
    }
    const task = previous ?? tasks.start({ connectionId: conn.id, identity: transferConnectionIdentity(conn), source: request.localPath, target: request.remotePath, partial: `${request.remotePath}.dsh-upload-${randomUUID()}.tmp`, total: 0, digest: "", checkpoint: 0 });
    if (previous) { task.status = "running"; task.error = ""; task.controller = new AbortController(); tasks.ownedIds.add(task.id); }
    const signal = task.controller.signal;
    const relay = () => task.controller.abort(request.signal?.reason);
    if (request.signal?.aborted) relay();
    else request.signal?.addEventListener("abort", relay, { once: true });
    const initialCheckpoint = task.checkpoint;
    try {
      const stat = await fsStat(task.source);
      if (!stat.isFile()) throw new Error("Source is not a file");
      if (!Number.isSafeInteger(stat.size) || stat.size < 0) throw new Error("Source file size is unsupported");
      if (previous && stat.size !== task.total) throw new Error("Source file size changed; resume refused");
      task.total = stat.size;
      const digest = await hashTransferStream(createReadStream(task.source), signal);
      if (previous && task.digest && digest !== task.digest) throw new Error("Source file changed; resume refused");
      task.digest = digest;
      if (tasks.journalPath && !task.identity) throw new Error("Cannot record the transfer safely without the server identity");
      await tasks.persist();
      if (request.remoteWorkspaceRoot !== undefined) {
        await this.assertRemoteWorkspaceTarget(conn, request.remoteWorkspaceRoot, task.target);
        await this.assertRemoteWorkspaceTarget(conn, request.remoteWorkspaceRoot, task.partial);
      }
      let attempts = 0;
      for (;;) {
        if (signal.aborted) throw signal.reason ?? new Error("Upload cancelled");
        const prepared = await this.requireSftp(conn);
        if (!prepared.ok) throw new Error(prepared.error.message);
        const sftp = prepared.sftp;
        // statvfs is optional and does not require an SSH shell. Unsupported
        // servers keep working; a responsive insufficient-space result fails early.
        if (task.checkpoint === 0 && typeof sftp.ext_openssh_statvfs === "function") {
          let stats;
          let timer;
          try {
            const parent = splitRemotePath(task.target).parent || "/";
            stats = await Promise.race([
              this.sftpCall(prepared, (cb) => sftp.ext_openssh_statvfs(parent, cb)),
              new Promise((resolve) => { timer = setTimeout(resolve, 2000); })
            ]);
          } catch { /* Extension unavailable: let the write report real errors. */ }
          finally { clearTimeout(timer); }
          const available = Number(stats?.f_bavail) * Number(stats?.f_frsize);
          if (Number(stats?.f_frsize) > 0 && Number.isFinite(available) && available < task.total) throw new Error(`Remote disk has ${available} bytes available; ${task.total} required`);
        }
        if (task.checkpoint > 0) {
          const remoteStat = await this.sftpCall(prepared, (cb) => sftp.stat(task.partial, cb));
          if (remoteStat.size < task.checkpoint) throw new Error("Remote partial is shorter than the checkpoint; resume refused");
          const localPrefix = await hashTransferStream(createReadStream(task.source, { start: 0, end: task.checkpoint - 1 }), signal);
          const remotePrefix = await hashTransferStream(sftp.createReadStream(task.partial, { start: 0, end: task.checkpoint - 1 }), signal);
          if (localPrefix !== remotePrefix) throw new Error("Remote partial does not match the source; resume refused");
        }
        try {
          await uploadPipeline(sftp, task.source, task.partial, {
            signal,
            start: task.checkpoint,
            ...(hasInteractiveTerminal(conn) ? { window: 4 } : {}),
            onProgress: (sent) => { task.checkpoint = sent; task.sent = sent; },
            scheduleWrite: (write) => scheduleUploadWrite(conn, signal, () => this.sftpDeadline(write()))
          });
          if (await hashTransferStream(createReadStream(task.source), signal) !== task.digest) throw new Error("Source file changed during upload; commit refused");
          const remoteDigest = await readRemoteDigest(conn.client, sftp, task.partial, {
            signal,
            timeoutMs: Math.max(1, this.config?.sftpOperationTimeoutMs ?? 30000)
          });
          const verifiedDigest = remoteDigest ?? await hashTransferStream(sftp.createReadStream(task.partial), signal);
          if (verifiedDigest !== task.digest) throw new Error("Remote file verification failed; commit refused");
          if (signal.aborted) throw signal.reason ?? new Error("Upload cancelled");
          if (typeof sftp.ext_openssh_rename === "function") {
            try { await this.sftpCall(prepared, (cb) => sftp.ext_openssh_rename(task.partial, task.target, cb)); }
            catch (error) {
              if (error.message !== "Server does not support this extended request") throw error;
              await this.sftpCall(prepared, (cb) => sftp.rename(task.partial, task.target, cb));
            }
          } else await this.sftpCall(prepared, (cb) => sftp.rename(task.partial, task.target, cb));
          task.status = "done";
          task.sent = task.total;
          return { ok: true, value: { taskId: task.id, source: task.source, target: task.target, bytes: task.total, resumed: initialCheckpoint > 0 || attempts > 0, startOffset: initialCheckpoint } };
        } catch (error) {
          if (signal.aborted || !conn.dead || attempts >= 3) throw error;
          attempts += 1;
          if (!(await this.ensureAlive(conn))) throw error;
        }
      }
    } catch (error) {
      task.status = signal.aborted ? "cancelled" : "failed";
      task.error = error.message;
      return { ok: false, error: fail(signal.aborted ? "sftp-upload-cancelled" : "sftp-upload-failed", `${error.message} (task ${task.id})`) };
    } finally {
      request.signal?.removeEventListener("abort", relay);
      tasks.prune();
      try { await tasks.persist(); } catch (error) { try { console.warn("[dsh-ssh-ops] Could not save transfer journal:", error.message); } catch {} }
      tasks.releaseIfIdle();
    }
  }

  async sftpTransferList(request) {
    try {
      await this.transferTasks.load();
      if (request.connectionId !== undefined) {
        this.transferTasks.attach(request.connectionId, this.connections?.get(request.connectionId));
        return { ok: true, value: { transfers: this.transferTasks.list(request.connectionId) } };
      }
      for (const [id, connection] of this.connections) {
        if (!connection.dead && !connection.closing) this.transferTasks.attach(id, connection);
      }
      const transfers = this.transferTasks.list().map((task) => {
        const conn = this.connections.get(task.connectionId);
        let server = conn ? `${conn.name || conn.host} · ${conn.username}@${conn.host}:${conn.port}` : undefined;
        if (server === undefined) {
          try {
            const [host, port, username] = JSON.parse(this.transferTasks.entries.get(task.id)?.identity);
            server = `${username}@${host}:${port}`;
          } catch { /* Older journal entries may lack an identity. */ }
        }
        return {
          ...task,
          connectionId: conn && !conn.dead && !conn.closing ? task.connectionId : null,
          source: task.source.split(/[\\/]/).pop(),
          ...(server ? { server } : {})
        };
      });
      return { ok: true, value: { transfers } };
    } catch (error) { return { ok: false, error: fail("sftp-transfer-journal", error.message) }; }
  }

  resumingUploads = new Set();

  async sftpTransferResume({ connectionId, id }) {
    const selected = this.resolveConnection(connectionId);
    if (!selected.ok) return selected;
    const tasks = this.transferTasks;
    try {
      await tasks.load();
      tasks.attach(connectionId, selected.connection);
    } catch {
      return { ok: false, error: fail("sftp-transfer-journal", "Could not read the transfer journal") };
    }
    const task = tasks.entries.get(id);
    const identity = transferConnectionIdentity(selected.connection);
    if (!task || !identity || task.identity !== identity || task.connectionId !== connectionId
      || selected.connection.dead || selected.connection.closing || this.resumingUploads?.has(id)
      || (task.status !== "failed" && task.status !== "cancelled")) {
      return { ok: false, error: fail("sftp-resume-invalid", "Connect to the original server before resuming this upload") };
    }
    this.resumingUploads ??= new Set();
    this.resumingUploads.add(id);
    void this.sftpUploadLocalFile({ connectionId, localPath: task.source, remotePath: task.target, resumeId: id })
      .then((result) => { if (!result.ok) task.error = result.error.message; })
      .catch(() => { task.error = "Could not resume upload"; })
      .finally(() => this.resumingUploads.delete(id));
    return { ok: true, value: { taskId: id } };
  }

  async sftpTransferDiscard(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    let claimedTask;
    let candidate;
    try {
      await this.transferTasks.load();
      this.transferTasks.attach(selected.connectionId, selected.connection);
      const task = this.transferTasks.entries.get(request.id);
      if (!task || task.connectionId !== selected.connectionId || this.resumingUploads?.has(request.id) || task.status === "running" || task.status === "done") return { ok: false, error: fail("sftp-transfer-invalid", "Transfer not found, active, or on another server") };
      const suffix = task.partial.startsWith(`${task.target}.dsh-upload-`) ? task.partial.slice(`${task.target}.dsh-upload-`.length) : "";
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/i.test(suffix)) return { ok: false, error: fail("sftp-transfer-invalid", "Refusing to remove an unrecognized partial path") };
      candidate = task;
      task.status = "running";
      this.transferTasks.ownedIds.add(task.id);
      await this.transferTasks.persist();
      claimedTask = task;
      const sftp = await this.sftpDeadline(this.requireSftp(selected.connection));
      if (!sftp.ok) throw new Error(sftp.error.message);
      await this.removeSftpPartial(sftp, task.partial);
      this.transferTasks.removedIds.add(task.id);
      this.transferTasks.ownedIds.delete(task.id);
      await this.transferTasks.persist();
      this.transferTasks.entries.delete(task.id);
      return { ok: true, value: { discarded: true } };
    } catch (error) {
      if (claimedTask) {
        claimedTask.status = "failed";
        this.transferTasks.removedIds.delete(claimedTask.id);
        this.transferTasks.ownedIds.add(claimedTask.id);
        try { await this.transferTasks.persist(); } catch {}
      } else if (candidate) {
        candidate.status = "failed";
        this.transferTasks.ownedIds.delete(candidate.id);
      }
      return { ok: false, error: fail("sftp-transfer-discard-failed", error.message) };
    }
  }

  sftpTransferCancel(request) {
    return { ok: true, value: { cancelled: this.transferTasks.cancel(request.id, request.connectionId) } };
  }

  /** Download one remote SFTP file into a local write stream. */
  sftpDownloadFile(sftp, remoteFile, localFile, signal) {
    const source = sftp.sftp.createReadStream(remoteFile);
    const target = createWriteStream(localFile);
    return this.pipeSftpFile(source, target, signal, async () => {
      try { await fsUnlink(localFile); } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    });
  }

  /** Recursively list a remote directory; returns [{ rel, path, size, isDirectory }]. */
  async walkRemoteDir(sftp, root, base = root, out = []) {
    const entries = await this.sftpCall(sftp, (cb) => sftp.sftp.readdir(root, cb));
    for (const entry of entries) {
      const path = joinRemotePath(root, entry.filename);
      const rel = relativePath(base, path).split("\\").join("/");
      const isDirectory = (entry.attrs.mode & 0o170000) === 0o040000;
      if (isDirectory) {
        out.push({ rel, path, size: 0, isDirectory: true });
        await this.walkRemoteDir(sftp, path, base, out);
      } else {
        out.push({ rel, path, size: entry.attrs.size ?? 0, isDirectory: false });
      }
    }
    return out;
  }

  /**
   * Upload a local directory tree over SFTP. Small files transfer in a
   * bounded pool; large files one at a time; per-file failures are reported
   * in the result instead of aborting the batch.
   */
  async sftpUploadDir(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    const { localPath, remotePath } = request;
    try {
      const rootStat = await fsStat(localPath);
      if (!rootStat.isDirectory()) {
        return { ok: false, error: fail("sftp-upload-dir-failed", `${localPath} is not a directory`) };
      }
      const entries = [];
      const walk = async (dir) => {
        for (const entry of await fsReaddir(dir, { withFileTypes: true })) {
          const full = joinPath(dir, entry.filename ?? entry.name);
          if (entry.isDirectory()) {
            await walk(full);
          } else if (entry.isFile()) {
            const { size } = await fsStat(full);
            entries.push({ full, size });
          }
        }
      };
      await walk(localPath);
      const tasks = entries.map(({ full, size }) => {
        const rel = relativePath(localPath, full).split("\\").join("/");
        const destination = joinRemotePath(remotePath, rel);
        return {
          path: rel,
          size,
          run: (signal) => this.sftpUploadFile(sftp, full, destination, signal, selected.connection)
        };
      });
      // Every ancestor directory of every file, deduplicated, created shallow
      // first so each mkdir sees its parent already in place.
      const remoteDirs = new Set();
      for (const task of tasks) {
        let dir = dirnamePath(task.path).split("\\").join("/");
        while (dir !== "." && dir !== "/" && dir !== "") {
          remoteDirs.add(dir);
          dir = dirnamePath(dir);
        }
      }
      const sortedDirs = [...remoteDirs].sort((a, b) => a.length - b.length);
      if (request.remoteWorkspaceRoot !== undefined) {
        // Validate every destination before the first mkdir/write. Checking
        // only the selected root misses a pre-existing remote symlink such as
        // `root/vendor -> /etc`, which could redirect a nested upload outside
        // the binding. Individual transfer steps can still fail later, but an
        // unsafe tree never starts transferring.
        await this.assertRemoteWorkspaceTarget(selected.connection, request.remoteWorkspaceRoot, remotePath);
        for (const dir of sortedDirs) {
          await this.assertRemoteWorkspaceTarget(
            selected.connection,
            request.remoteWorkspaceRoot,
            joinRemotePath(remotePath, dir)
          );
        }
        for (const task of tasks) {
          await this.assertRemoteWorkspaceTarget(
            selected.connection,
            request.remoteWorkspaceRoot,
            joinRemotePath(remotePath, task.path)
          );
        }
      }
      if (request.remoteWorkspaceRoot !== undefined) {
        await this.assertRemoteWorkspaceTarget(selected.connection, request.remoteWorkspaceRoot, remotePath);
      }
      await this.ensureRemoteDir(sftp, remotePath);
      for (const dir of sortedDirs) {
        const destination = joinRemotePath(remotePath, dir);
        if (request.remoteWorkspaceRoot !== undefined) {
          await this.assertRemoteWorkspaceTarget(selected.connection, request.remoteWorkspaceRoot, destination);
        }
        await this.ensureRemoteDir(sftp, destination);
      }
      if (request.remoteWorkspaceRoot !== undefined) {
        for (const task of tasks) {
          const destination = joinRemotePath(remotePath, task.path);
          const originalRun = task.run;
          task.run = async (signal) => {
            await this.assertRemoteWorkspaceTarget(selected.connection, request.remoteWorkspaceRoot, destination);
            await originalRun(signal);
          };
        }
      }
      const { files, bytes, failures } = await runTransferTasks(tasks, { signal: request.signal });
      return {
        ok: true,
        value: { source: localPath, target: remotePath, directories: remoteDirs.size + 1, files, bytes, failed: failures }
      };
    } catch (error) {
      return { ok: false, error: fail("sftp-upload-dir-failed", `${localPath} -> ${remotePath}: ${error.message}`) };
    }
  }

  /**
   * Download a remote directory tree over SFTP with the same scheduling
   * policy as sftpUploadDir.
   */
  async sftpDownloadDir(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    const { remotePath, localPath } = request;
    try {
      const rootAttrs = await this.sftpCall(sftp, (cb) => sftp.sftp.stat(remotePath, cb));
      if ((rootAttrs.mode & 0o170000) !== 0o040000) {
        return { ok: false, error: fail("sftp-download-dir-failed", `${remotePath} is not a directory`) };
      }
      await fsMkdir(localPath, { recursive: true });
      const entries = await this.walkRemoteDir(sftp, remotePath);
      const directories = entries.filter((e) => e.isDirectory).length;
      for (const dir of entries.filter((e) => e.isDirectory)) {
        await fsMkdir(joinPath(localPath, dir.rel), { recursive: true });
      }
      const tasks = entries.filter((e) => !e.isDirectory).map((entry) => ({
        path: entry.rel,
        size: entry.size,
        run: async (signal) => {
          const local = joinPath(localPath, entry.rel);
          await fsMkdir(dirnamePath(local), { recursive: true });
          await this.sftpDownloadFile(sftp, entry.path, local, signal);
        }
      }));
      const { files, bytes, failures } = await runTransferTasks(tasks, { signal: request.signal });
      return {
        ok: true,
        value: { source: remotePath, target: localPath, directories: directories + 1, files, bytes, failed: failures }
      };
    } catch (error) {
      return { ok: false, error: fail("sftp-download-dir-failed", `${remotePath} -> ${localPath}: ${error.message}`) };
    }
  }

  // ── Port forwarding (tunnels) ──────────────────────────────────────────────

  /**
   * Start a local port forward: the DSH host listens on bindAddr:bindPort and
   * forwards connections through the SSH connection to remoteHost:remotePort
   * (ssh2 Client.forwardOut semantics). Returns the assigned local endpoint.
   */
  async tunnelStartLocal(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const conn = selected.connection;
    if (!(await this.ensureAlive(conn))) {
      return { ok: false, error: fail("connection-lost", `connection "${conn.id}" is down and could not be re-established`) };
    }
    const tunnelId = `tun-${randomUUID().slice(0, 8)}`;
    const bindAddr = request.bindAddr ?? "127.0.0.1";
    const bindPort = request.bindPort ?? 0;
    const net = await import("node:net");
    try {
      const server = net.createServer((socket) => {
        // A late accept after the transport died must only cost this socket,
        // never the host process. Two guards:
        // 1. ssh2's forwardOut THROWS synchronously ('Not connected') when the
        //    underlying socket is gone instead of reporting through the
        //    callback — uncaught, that throw escapes this event callback and
        //    crashes DSH (#32). The lifecycle paths now close the listener,
        //    but accepts already in flight when a connection drops can still
        //    race in here, so every call site catches.
        // 2. pipe() installs no error handlers: an 'error' event with zero
        //    listeners throws (ECONNRESET from a reset local client is the
        //    classic Windows case, #32). Each side tears the other down.
        if (conn.dead || conn.closing) {
          socket.destroy();
          return;
        }
        try {
          conn.client.forwardOut(bindAddr, bindPort, request.remoteHost, request.remotePort, (error, channel) => {
            // A channel arriving for a socket that is already gone is
            // discarded instead of piped into a dead object.
            if (error || socket.destroyed) {
              socket.destroy();
              channel?.destroy?.();
              return;
            }
            channel.on("error", () => socket.destroy());
            socket.on("error", () => channel.destroy());
            socket.pipe(channel).pipe(socket);
          });
        } catch {
          socket.destroy();
        }
      });
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(bindPort, bindAddr, () => resolve());
      });
      // Post-listen errors (EMFILE on accept storms etc.) must still land on
      // a listener: an 'error' with zero listeners crashes the DSH process.
      server.on("error", () => {});
      const address = server.address();
      const actualPort = typeof address === "object" && address !== null ? address.port : bindPort;
      conn.tunnels.set(tunnelId, {
        id: tunnelId,
        kind: "local",
        bindAddr,
        bindPort: actualPort,
        remoteHost: request.remoteHost,
        remotePort: request.remotePort,
        server,
        active: true
      });
      return {
        ok: true,
        value: {
          tunnelId,
          kind: "local",
          bindAddr,
          bindPort: actualPort,
          remoteHost: request.remoteHost,
          remotePort: request.remotePort
        }
      };
    } catch (error) {
      return { ok: false, error: fail("tunnel-start-failed", `local ${bindAddr}:${bindPort} -> ${request.remoteHost}:${request.remotePort}: ${error.message}`) };
    }
  }

  /**
   * Start a remote port forward: connections to remoteHost:remotePort on the
   * server are forwarded back through the SSH connection to bindAddr:bindPort
   * on the DSH host (ssh2 Client.forwardIn). Requires the server's sshd to
   * allow remote forwards (AllowTcpForwarding); typically needs root or a
   * GatewayPorts-capable sshd.
   */
  async tunnelStartRemote(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const conn = selected.connection;
    if (!(await this.ensureAlive(conn))) {
      return { ok: false, error: fail("connection-lost", `connection "${conn.id}" is down and could not be re-established`) };
    }
    const tunnelId = `tun-${randomUUID().slice(0, 8)}`;
    const bindAddr = request.bindAddr ?? "127.0.0.1";
    const bindPort = request.bindPort ?? 0;
    try {
      await new Promise((resolve, reject) => {
        conn.client.forwardIn(bindAddr, bindPort, (error, port) => {
          if (error) reject(error);
          else resolve(port);
        });
      });
      // Bridge every accepted remote connection to the local target.
      const bridge = (info, accept) => {
        if (info.destIP !== bindAddr || info.destPort !== bindPort) return;
        const stream = accept();
        const socket = net.connect(request.targetPort, request.targetHost);
        socket.on("error", () => stream.destroy());
        stream.on("error", () => socket.destroy());
        stream.pipe(socket).pipe(stream);
      };
      conn.client.prependListener("tcp connection", bridge);
      const bridgeInfo = { kind: "remote", bindAddr, bindPort, bridge };
      conn.tunnels.set(tunnelId, {
        id: tunnelId,
        kind: "remote",
        bindAddr,
        bindPort,
        remoteHost: request.remoteHost,
        remotePort: request.remotePort,
        targetHost: request.targetHost,
        targetPort: request.targetPort,
        active: true,
        bridgeInfo
      });
      return {
        ok: true,
        value: {
          tunnelId,
          kind: "remote",
          bindAddr,
          bindPort,
          remoteHost: request.remoteHost,
          remotePort: request.remotePort,
          targetHost: request.targetHost,
          targetPort: request.targetPort
        }
      };
    } catch (error) {
      return { ok: false, error: fail("tunnel-start-failed", `remote ${bindAddr}:${bindPort}: ${error.message}`) };
    }
  }

  /** Stop a tunnel by id. */
  /**
   * Dynamic SOCKS5 forwarding (the `ssh -D` equivalent): one local listener
   * whose clients choose the destination per connection; each chosen address
   * is opened as a fresh channel on the SSH connection, so the client reaches
   * whatever that server can reach.
   */
  async tunnelStartDynamic(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const conn = selected.connection;
    if (!(await this.ensureAlive(conn))) {
      return { ok: false, error: fail("connection-lost", `connection "${conn.id}" is down and could not be re-established`) };
    }
    const tunnelId = `tun-${randomUUID().slice(0, 8)}`;
    const bindAddr = request.bindAddr ?? "127.0.0.1";
    const bindPort = request.bindPort ?? 0;
    const net = await import("node:net");
    const record = { id: tunnelId, kind: "dynamic", bindAddr, bindPort, active: true, connections: 0 };
    try {
      const server = net.createServer((socket) => {
        record.connections += 1;
        attachSocks5(socket, {
          // forwardOut throws synchronously ('Not connected') once the
          // transport is gone (#32); routed through the callback it becomes
          // an ordinary SOCKS failure reply instead of a host crash.
          forwardOut: (host, port, callback) => {
            try {
              conn.client.forwardOut("127.0.0.1", 0, host, port, callback);
            } catch (error) {
              callback(error);
            }
          },
          onClose: () => { record.connections = Math.max(0, record.connections - 1); }
        });
      });
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(bindPort, bindAddr, () => resolve());
      });
      // Post-listen errors must not crash the host (see tunnelStartLocal).
      server.on("error", () => {});
      const address = server.address();
      record.bindPort = typeof address === "object" && address !== null ? address.port : bindPort;
      record.server = server;
      conn.tunnels.set(tunnelId, record);
      return { ok: true, value: { tunnelId, kind: "dynamic", bindAddr, bindPort: record.bindPort } };
    } catch (error) {
      return { ok: false, error: fail("tunnel-start-failed", error.message) };
    }
  }

  async tunnelStop(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const conn = selected.connection;
    const tunnel = conn.tunnels.get(request.tunnelId);
    if (tunnel === void 0) return { ok: false, error: fail("no-tunnel", `tunnel "${request.tunnelId}" does not exist on this connection`) };
    try {
      if (tunnel.kind === "local" || tunnel.kind === "dynamic") {
        await new Promise((resolve) => tunnel.server.close(() => resolve()));
      } else {
        if (tunnel.bridgeInfo?.bridge) {
          conn.client.removeListener("tcp connection", tunnel.bridgeInfo.bridge);
        }
        await new Promise((resolve) => conn.client.unforwardIn(tunnel.bindAddr, tunnel.bindPort, () => resolve()));
      }
      conn.tunnels.delete(request.tunnelId);
      return { ok: true, value: { tunnelId: request.tunnelId, stopped: true } };
    } catch (error) {
      return { ok: false, error: fail("tunnel-stop-failed", error.message) };
    }
  }

  /** List tunnels on a connection. */
  async tunnelList(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const tunnels = [...selected.connection.tunnels.values()].map((t) => {
      const entry = {
        tunnelId: t.id,
        kind: t.kind,
        bindAddr: t.bindAddr,
        bindPort: t.bindPort,
        active: t.active
      };
      // Only local/remote tunnel has remote endpoint
      if (t.remoteHost !== undefined) entry.remoteHost = t.remoteHost;
      if (t.remotePort !== undefined) entry.remotePort = t.remotePort;
      if (t.targetHost !== undefined) entry.targetHost = t.targetHost;
      if (t.targetPort !== undefined) entry.targetPort = t.targetPort;
      if (t.connections !== undefined) entry.connections = t.connections;
      return entry;
    });
    return { ok: true, value: { tunnels } };
  }

  // ── session logs ───────────────────────────────────────────────────────────

  async sessionLogList() {
    const store = this.sessionLogStore();
    if (store === null) return { ok: true, value: { enabled: false, logs: [] } };
    return { ok: true, value: { enabled: true, logs: await store.list() } };
  }

  /** Internal agent-only byte snapshot; the panel continues to use raw paging. */
  async sessionLogSnapshot(sessionId, maxBytes) {
    const store = this.sessionLogStore();
    if (store === null) return { ok: false, error: fail("session-log-disabled", "Session recording is disabled") };
    const result = await store.snapshot(sessionId, maxBytes);
    if (!result.ok) return { ok: false, error: fail("session-log-read-failed", `Cannot safely read session log: ${result.reason}`) };
    return { ok: true, value: result.data };
  }

  async sessionLogRead(request) {
    const store = this.sessionLogStore();
    if (store === null) {
      return { ok: false, error: fail("session-log-disabled", t("会话录制已关闭（config.sessionLogEnabled = false）")) };
    }
    const result = await store.read(request.sessionId, { offset: request.offset, maxBytes: request.maxBytes });
    if (result.ok !== true) {
      return { ok: false, error: fail("no-session-log", t(`会话日志不存在：${request.sessionId}`)) };
    }
    return {
      ok: true,
      value: {
        sessionId: request.sessionId, data: result.data,
        startOffset: result.startOffset, nextOffset: result.nextOffset, eof: result.eof, size: result.size
      }
    };
  }

  async sessionLogSearch(request) {
    const store = this.sessionLogStore();
    if (store === null) {
      return { ok: false, error: fail("session-log-disabled", t("会话录制已关闭（config.sessionLogEnabled = false）")) };
    }
    const result = await store.search(request.sessionId, { query: request.query, maxHits: request.maxHits });
    if (result.ok !== true) {
      return { ok: false, error: fail("no-session-log", t(`会话日志不存在：${request.sessionId}`)) };
    }
    return {
      ok: true,
      value: { sessionId: request.sessionId, hits: result.hits, scannedBytes: result.scannedBytes, stoppedEarly: result.stoppedEarly }
    };
  }

  async sessionLogDelete(request) {
    const store = this.sessionLogStore();
    if (store === null) return { ok: true, value: { deleted: 0, remaining: 0 } };
    const deleted = request.sessionId === undefined
      ? (await store.removeAll()).deleted
      : ((await store.remove(request.sessionId)), 1);
    return { ok: true, value: { deleted, remaining: (await store.list()).length } };
  }

  /** Execute a command on the explicit or current SSH connection. */
  async executeCommand(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const result = await this.execOnConnection(selected.connectionId, request.command, request.timeoutMs, false, request.approvalToken);
    if (result.blocked) {
      return {
        ok: true,
        value: {
          connectionId: selected.connectionId,
          host: selected.connection.host,
          ...result.value,
          redacted: false
        }
      };
    }
    if (!result.ok) return result;
    const { exitCode, stdout, stderr, cwd, commandId, startedAt, finishedAt, durationMs, truncated, timedOut } = result.value;
    const safeStdout = redactForModel(stdout);
    const safeStderr = redactForModel(stderr);
    return {
      ok: true,
      value: {
        connectionId: selected.connectionId,
        host: selected.connection.host,
        exitCode,
        stdout: safeStdout.text,
        stderr: safeStderr.text,
        cwd,
        commandId,
        startedAt,
        finishedAt,
        durationMs,
        truncated,
        timedOut,
        redacted: safeStdout.redacted || safeStderr.redacted
      }
    };
  }

  /** Read terminal output from the explicit or current SSH connection. */
  readCurrentConnection(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const result = this.readConnectionOutput(selected.connectionId, request.mode);
    if (!result.ok) return result;
    return {
      ok: true,
      value: {
        connectionId: selected.connectionId,
        host: selected.connection.host,
        ...result.value
      }
    };
  }

  /**
   * Make sure the target connection has a live PTY session so agent input can
   * actually be submitted. With multiple open connections and no terminal open
   * on the target yet, a plain write would otherwise drop the input (0 bytes
   * written). Resolves the connection by id or the active one, then opens a
   * session lazily when none is live.
   */
  async ensureSessionForWrite(connectionId) {
    const selected = this.resolveConnection(connectionId);
    if (!selected.ok) return selected;
    const live = [...selected.connection.sessions].some((sessionId) => {
      const session = this.sessions.get(sessionId);
      return session !== void 0 && session.exited === null && session.stream !== null;
    });
    if (live) return { ok: true, connectionId: selected.connectionId };
    const opened = await this.openSession({ connectionId: selected.connectionId, cols: 100, rows: 30, openedBy: "agent" });
    if (!opened.ok) return opened;
    return { ok: true, connectionId: selected.connectionId };
  }

  /** Send tool input to the explicit or current SSH connection. */
  writeCurrentConnection(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    return this.writeToConnection(selected.connectionId, request.input);
  }

  /** Disconnect the explicit or current SSH connection. */
  async disconnectCurrentConnection(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    return this.disconnect({ connectionId: selected.connectionId });
  }

  /** Append transport data and retain a bounded, explicit-read capture. */
  /**
   * The session-log store, created on first use. Returns null when recording
   * is switched off in config; every call site treats null as "not recording".
   */
  sessionLogStore() {
    if (this.config.sessionLogEnabled === false) return null;
    if (this.sessionLogs === undefined || this.sessionLogs === null) {
      const dir = this.config.sessionLogDir ?? joinPath(homedir(), ".dsh", "ssh-ops-logs");
      this.sessionLogs = new SessionLogStore({ dir });
    }
    return this.sessionLogs;
  }

  appendSessionOutput(session, text, { capture = true, observePrompt = true } = {}) {
    this.terminalOutput(session).append(text);
    // Recording must never influence the session: a broken log is swallowed.
    try {
      const store = this.sessionLogStore();
      if (store !== null && session.logMeta !== undefined) {
        if (!store.has(session.id)) void store.begin(session.logMeta).catch(() => {});
        store.append(session.id, text);
      }
    } catch { /* keep the session alive */ }
    try { session.shellIntegration?.feed(text); } catch { /* tracking is decoration */ }
    // Legacy poll readers retain their independent destructive buffer.
    session.buffer = tailCapped((session.buffer ?? "") + text, this.config.maxBufferBytes);
    if (capture) {
      const captured = session.captureBuffer ?? "";
      if (Buffer.byteLength(captured, "utf8") + Buffer.byteLength(text, "utf8") > this.config.maxCaptureBytes) {
        session.captureHasDropped = true;
      }
      session.captureBuffer = tailCapped(captured + text, this.config.maxCaptureBytes);
      const pending = session.capturePendingBuffer ?? "";
      if (Buffer.byteLength(pending, "utf8") + Buffer.byteLength(text, "utf8") > this.config.maxCaptureBytes) {
        session.capturePendingTruncated = true;
      }
      session.capturePendingBuffer = tailCapped(pending + text, this.config.maxCaptureBytes);
    }
    if (observePrompt) {
      const prompt = promptFromTerminalData(text);
      if (prompt !== null) session.lastPrompt = prompt;
    }
    this.wakeWaiters(session, null);
    this.notifyStreamListeners(session, text);
  }

  fallbackPrompt(connection) {
    return `${connection.username}@${connection.host}:~${connection.username === "root" ? "#" : "$"} `;
  }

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

  // ── internals ──────────────────────────────────────────────────────────────

  recordExit(session, exit) {
    if (session.exited !== null) return;
    session.exited = exit;
    if (exit?.reason) this.log(`SSH terminal ended: connection=${session.connectionId}, session=${session.id}, reason=${exit.reason}, code=${exit.code}`);
    try { void this.sessionLogStore()?.end(session.id, { exitCode: exit?.code ?? null, reason: exit?.reason }).catch(() => {}); } catch { /* best-effort */ }
    // A naturally-exited shell must no longer count as an open terminal:
    // drop it from the connection's live-session set so list() reports only
    // live PTYs and the panel can offer to open a fresh one on that tab.
    if (session.connectionId !== undefined) {
      const conn = this.connections.get(session.connectionId);
      if (conn !== undefined) conn.sessions.delete(session.id);
    }
    this.wakeWaiters(session, exit);
    this.notifyStreamListeners(session, "");
  }

  rememberExit(id, exit) {
    if (this.exitedSessions.size >= MAX_EXIT_TOMBSTONES) {
      const oldest = this.exitedSessions.keys().next().value;
      if (oldest !== void 0) this.exitedSessions.delete(oldest);
    }
    this.exitedSessions.set(id, exit);
  }

  wakeWaiters(session, exit) {
    if (session.waiters.length === 0) return;
    const cursorWaiters = session.waiters.filter((waiter) => waiter.cursor);
    session.waiters = session.waiters.filter((waiter) => !waiter.cursor);
    for (const waiter of cursorWaiters) waiter.resolve();
    if (session.waiters.length === 0) return;
    session.waiters.shift().resolve({
      ok: true,
      value: { data: this.drain(session), exit }
    });
    if (exit !== null) {
      for (const rest of session.waiters.splice(0)) {
        rest.resolve({ ok: true, value: { data: "", exit } });
      }
    }
  }

  /** Feed appended output to stream-push consumers; every listener sees every item. */
  notifyStreamListeners(session, _text) {
    if (session.streamListeners === undefined) return;
    for (const listener of session.streamListeners) {
      listener.wake?.();
    }
  }

  drain(session) {
    const pending = session.buffer;
    session.buffer = "";
    return encodeData(pending);
  }
}
