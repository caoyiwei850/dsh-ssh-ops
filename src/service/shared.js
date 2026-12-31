/**
 * Shared constants and small pure helpers of the SshOpsService host half.
 * Split out of src/index.js so every method module can import them.
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/**
 * Load ssh2 through CommonJS instead of a static ESM import.
 *
 * DSH hot-reloads plugins by evicting their ESM/CJS cache entries and
 * re-importing them. On Node 24, the ESM->CJS translator statically preparses
 * ssh2's index.js and leaves an unloaded placeholder for lib/client.js in
 * require.cache; the eviction cannot clear the CJS loader's private resolve
 * cache, so `require('./client.js')` returns an empty circular-require proxy
 * instead of the real module and `new Client()` throws "Client is not a
 * constructor". A direct CJS require avoids that ESM preparse path; if an
 * earlier ESM import already poisoned the cache, drop ssh2's entries and
 * require it once more.
 */
function loadSsh2() {
  const pick = (mod) => (mod && typeof mod.Client === "function"
    ? mod
    : mod && mod.default && typeof mod.default.Client === "function"
      ? mod.default
      : null);
  let mod = pick(require("ssh2"));
  if (mod === null) {
    for (const key of Object.keys(require.cache)) {
      if (key.replace(/\\/g, "/").includes("/node_modules/ssh2/")) delete require.cache[key];
    }
    mod = pick(require("ssh2"));
  }
  if (mod === null) {
    throw new Error("dsh-ssh-ops: unable to load the ssh2 Client constructor");
  }
  return mod;
}

const ssh2 = loadSsh2();

export const MAX_BUFFER_BYTES = 2 * 1024 * 1024;
// Limit cold replay on the shared WebSocket. Warm views resume by journal offset.
export const STREAM_ATTACH_TAIL_BYTES = 512 * 1024;
export const MAX_COMMAND_OUTPUT_BYTES = 64 * 1024;
export const MAX_CAPTURE_BYTES = 128 * 1024;
export const READ_TIMEOUT_MS = 300;
export const MAX_SESSIONS = 64;
export const OPERATOR_APPROVAL_TTL_MS = 5 * 60 * 1000;
export const SFTP_DIR_FILE_IDLE_TIMEOUT_MS = 60 * 1000;
// ssh2 disables keepalives by default; without them NATs and cloud firewalls
// silently drop idle connections and every later operation fails on a dead
// transport. Keep the mapping alive and detect a truly dead link fast.
export const KEEPALIVE_INTERVAL_MS = 20000;
export const KEEPALIVE_COUNT_MAX = 3;
// Transient connect failures (resets, timeouts, scanner-induced refusals) are
// retried with backoff; authentication failures are never retried.
export const CONNECT_RETRIES = 3;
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
export const { Client } = ssh2;
export const RECONNECT_BASE_DELAY_MS = 1000;
export const RECONNECT_MAX_DELAY_MS = 30000;
export const RECONNECT_WAIT_MS = 30000;
// Stream push keepalive: when the terminal is idle the generator still yields
// an empty item at this cadence, so the client can tell a live-but-quiet
// terminal from a dead WebSocket mux.
export const STREAM_HEARTBEAT_MS = 15000;
// Streaming file plane (workbench S6 patch): plain-HTTP byte routes registered
// on the DSH webserver, guarded by the connection service's Host/Origin +
// browser-cookie fence (the same guard the typert gateway applies to /api and
// /api/remote.mux). Raw bytes on the wire — no base64 envelope, and no
// whole-file buffering on either side of the ssh2 SFTP streams.
export const STREAM_ROUTE_PREFIX = "/ssh-ops/stream";
export const DOWNLOAD_REMOTE_HASH_TIMEOUT_MS = 5 * 60_000;
export const STREAM_HIGH_WATER_MARK = 256 * 1024;
// Zombie-upload bound: a paused request cannot observe the client's FIN while
// unread body bytes precede it (Node reports request close only after the body
// drains), so an idle-socket timeout backstops the cancelled-upload cleanup.
export const STREAM_IDLE_TIMEOUT_MS = 30000;
// batchRun opens a full SSH connect + exec per target; an unbounded Promise.all
// would storm every selected server (and any rate-limited network path between)
// at once. Worker-pool the targets instead.
export const BATCH_MAX_CONCURRENCY = 4;
// Upper bound for one SFTP/SCP read (agent tools may lower it via max_bytes).
export const MAX_FILE_READ_BYTES = 4 * 1024 * 1024;
// Late readers can still see the exit status of the N most recently exited
// sessions (session tombstones).
export const MAX_EXIT_TOMBSTONES = 64;
export const DEFAULT_DB_ROWS = 200;
export const HARD_MAX_DB_ROWS = 5000;
export function parseDbRows(raw = process.env.DSH_SSH_OPS_MAX_DB_ROWS) {
  if (raw === undefined) return DEFAULT_DB_ROWS;
  if (!/^[1-9][0-9]*$/.test(raw)) throw new Error("DSH_SSH_OPS_MAX_DB_ROWS must be a positive integer <= 5000");
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > HARD_MAX_DB_ROWS) throw new Error("DSH_SSH_OPS_MAX_DB_ROWS must be a positive integer <= 5000");
  return value;
}
export function parseDbToolRegistration(raw = process.env.DSH_SSH_OPS_REGISTER_DB_TOOLS) {
  if (raw === undefined || raw === "1" || raw?.toLowerCase() === "true") return true;
  if (raw === "0" || raw?.toLowerCase() === "false") return false;
  throw new Error("DSH_SSH_OPS_REGISTER_DB_TOOLS must be 0, 1, true, or false");
}
export function profileCredentialRefs(profileId) {
  const stem = profileId.replaceAll("-", "").toUpperCase();
  return {
    password: `DSH_SSH_OPS_${stem}_PASSWORD`,
    privateKey: `DSH_SSH_OPS_${stem}_PRIVATE_KEY`,
    passphrase: `DSH_SSH_OPS_${stem}_PASSPHRASE`
  };
}
export function sharedCredentialRefs(credentialId) {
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
 * @param {string} authKind
 * @param {string} primaryValue
 * @param {{secondaryValue?: string, passphraseValue?: string, secondaryPassphraseValue?: string}} [options]
 */
export function assembleAuth(authKind, primaryValue, { secondaryValue, passphraseValue, secondaryPassphraseValue } = {}) {
  const primary = authKind === "password"
    ? { kind: "password", password: primaryValue }
    : { kind: "key", privateKey: primaryValue, ...(passphraseValue === undefined ? {} : { passphrase: passphraseValue }) };
  if (secondaryValue === undefined) return primary;
  const secondary = authKind === "password"
    ? { kind: "key", privateKey: secondaryValue, ...(secondaryPassphraseValue === undefined ? {} : { passphrase: secondaryPassphraseValue }) }
    : { kind: "password", password: secondaryValue };
  return { ...primary, secondary };
}
export function profileJumpPasswordRef(profileId, index) {
  return `DSH_SSH_OPS_${profileId.replaceAll("-", "").toUpperCase()}_JUMP_${index}_PASSWORD`;
}
export function profileJumpPrivateKeyRef(profileId, index) {
  return `DSH_SSH_OPS_${profileId.replaceAll("-", "").toUpperCase()}_JUMP_${index}_PRIVATE_KEY`;
}
export function profileJumpPassphraseRef(profileId, index) {
  return `DSH_SSH_OPS_${profileId.replaceAll("-", "").toUpperCase()}_JUMP_${index}_PASSPHRASE`;
}
export function dbProfileCredentialRefs(dbProfileId) {
  const stem = dbProfileId.replaceAll("-", "").toUpperCase();
  return { password: `DSH_DB_OPS_${stem}_PASSWORD` };
}
/** Base64-decode a wire payload to a UTF-8 string. */
export function decodeData(data) {
  return Buffer.from(data, "base64").toString("utf8");
}
/** Base64-encode a UTF-8 string for the wire. */
export function encodeData(text) {
  return Buffer.from(text, "utf8").toString("base64");
}
export function appendCapped(current, next, maxBytes) {
  const existing = Buffer.byteLength(current, "utf8");
  const incoming = Buffer.from(next, "utf8");
  if (existing >= maxBytes) return { text: current, truncated: incoming.length > 0 };
  const remaining = maxBytes - existing;
  if (incoming.length <= remaining) return { text: current + next, truncated: false };
  return { text: current + incoming.subarray(0, remaining).toString("utf8"), truncated: true };
}
export function tailCapped(text, maxBytes) {
  const bytes = Buffer.from(text, "utf8");
  return bytes.length <= maxBytes ? text : bytes.subarray(bytes.length - maxBytes).toString("utf8");
}
export function promptFromTerminalData(text) {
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
