import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { proxyIdentity } from "./profile-connection.js";
import { dirname } from "node:path";

const CHECKPOINT_INTERVAL_MS = 2000;
const CHECKPOINT_BYTES = 4 * 1024 * 1024;
const LOCK_GRACE_MS = 5000;
const activeOwners = new Set();
function processIsAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; }
}
function ownerIsActive(record) {
  if (record.status !== "running" || !Number.isSafeInteger(record.ownerPid) || typeof record.ownerToken !== "string") return false;
  if (record.ownerPid === process.pid) return activeOwners.has(record.ownerToken);
  return processIsAlive(record.ownerPid);
}

async function readLock(path) {
  const raw = await readFile(path, "utf8");
  let value;
  try { value = JSON.parse(raw); } catch { /* A writer may still be filling a new file. */ }
  return { raw, pid: typeof value === "number" ? value : value?.pid, token: value?.token };
}

async function reclaimLock(path) {
  try {
    const original = await lstat(path);
    if (!original.isFile()) return false;
    const { raw, pid } = await readLock(path);
    if (Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff) {
      if (processIsAlive(pid)) return false;
    } else if (Date.now() - original.mtimeMs < LOCK_GRACE_MS) return false;

    // Elect one reaper for this inode. Only remove the file if the path
    // still names the same stale contents after winning the election.
    const claim = `${path}.reap-${original.dev}-${original.ino}`;
    await link(path, claim);
    try {
      const current = await lstat(path);
      if (current.dev !== original.dev || current.ino !== original.ino ||
          current.mtimeMs !== original.mtimeMs || (await readLock(path)).raw !== raw) return false;
      await rm(path);
      return true;
    } finally { await rm(claim, { force: true }); }
  } catch (error) {
    if (error.code === "ENOENT") return true;
    if (error.code === "EEXIST") return false;
    throw error;
  }
}

async function acquireLock(path) {
  const token = randomUUID();
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      await writeFile(path, JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }), { mode: 0o600, flag: "wx" });
      return token;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (!await reclaimLock(path)) await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error(`Transfer journal is locked; check for another DSH process or a stale lock at ${path}`);
}

async function releaseLock(path, token) {
  try {
    if ((await readLock(path)).token === token) await rm(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

/** Stable identity only; no credential or SSH secret is persisted. */
export function transferConnectionIdentity(connection) {
  if (typeof connection?.host !== "string" || !connection.host || typeof connection.username !== "string" || !connection.username) return null;
  const hops = connection.proxyJump ?? [];
  if (!Array.isArray(hops) || hops.some((hop) => typeof hop?.host !== "string" || !hop.host || typeof hop.username !== "string" || !hop.username)) return null;
  const route = [connection.host.toLowerCase(), connection.port ?? 22, connection.username, connection.profileId ?? null, hops.map((hop) => [hop.host.toLowerCase(), hop.port ?? 22, hop.username])];
  // Preserve existing direct-route journals.
  if (connection.proxy) route.push(proxyIdentity(connection.proxy));
  return JSON.stringify(route);
}

/** Durable inventory of resumable partials; completed history stays in memory. */
export class TransferTasks {
  entries = new Map();
  checkpointBytes = 0;
  checkpointTimer = null;
  checkpointPending = false;
  constructor({ journalPath = null } = {}) { this.journalPath = journalPath; this.loading = null; this.writeQueue = Promise.resolve(); this.ownedIds = new Set(); this.removedIds = new Set(); this.ownerToken = randomUUID(); this.closing = false; if (journalPath) activeOwners.add(this.ownerToken); }
  close() { this.closing = true; this.releaseIfIdle(); }
  releaseIfIdle() { if (this.closing && ![...this.entries.values()].some((task) => task.status === "running")) activeOwners.delete(this.ownerToken); }
  async load() {
    if (!this.journalPath) return;
    this.loading ??= (async () => {
      let content;
      try { content = await readFile(this.journalPath, "utf8"); }
      catch (error) { if (error.code === "ENOENT") return; throw error; }
      if (Buffer.byteLength(content) > 4 * 1024 * 1024) throw new Error("Transfer journal is too large; inspect it before starting uploads");
      let records;
      try { records = JSON.parse(content); } catch { throw new Error("Transfer journal is invalid; inspect it before starting uploads"); }
      if (!Array.isArray(records) || records.length > 5000) throw new Error("Transfer journal has an invalid format");
      for (const item of records) {
        if (!item || typeof item.id !== "string" || typeof item.identity !== "string" || typeof item.source !== "string" || typeof item.target !== "string" || typeof item.partial !== "string" || !Number.isSafeInteger(item.checkpoint) || item.checkpoint < 0 || !Number.isSafeInteger(item.total) || item.total < item.checkpoint || typeof item.digest !== "string") throw new Error("Transfer journal contains an invalid entry");
        if (this.entries.has(item.id) || (item.ownerToken !== this.ownerToken && ownerIsActive(item))) continue;
        const cancelled = item.status === "cancelled";
        this.entries.set(item.id, { ...item, connectionId: null, status: cancelled ? "cancelled" : "failed", sent: item.checkpoint, error: cancelled ? "Upload cancelled" : "Upload was interrupted; resume or remove its partial file", controller: new AbortController() });
      }
    })();
    return this.loading;
  }
  beginAttempt(task) {
    task.rate = { at: performance.now(), bytes: task.checkpoint, speed: 0 };
  }
  /** Only the contiguous prefix acknowledged by SFTP is safe to resume. */
  progress(task, sent) {
    if (task.status !== "running" || sent <= task.checkpoint) return;
    if (!Number.isSafeInteger(sent) || sent > task.total) throw new Error("Invalid upload checkpoint");
    const advanced = sent - task.checkpoint;
    task.sent = task.checkpoint = sent;
    const rate = task.rate;
    if (rate) {
      const now = performance.now();
      const elapsed = now - rate.at;
      // Group bursts of acknowledgements instead of extrapolating from one block.
      if (elapsed >= 500) {
        const sample = (sent - rate.bytes) * 1000 / elapsed;
        rate.speed = rate.speed && elapsed < 5000 ? rate.speed * 0.7 + sample * 0.3 : sample;
        rate.at = now;
        rate.bytes = sent;
      }
    }
    if (!this.journalPath) return;
    this.checkpointBytes += advanced;
    this.scheduleCheckpoint();
  }
  // All uploads share a journal. Coalesce progress while a write is queued or
  // awaiting the cross-process lock, without holding up the SFTP pipeline.
  scheduleCheckpoint() {
    if (this.checkpointPending || !this.checkpointBytes) return;
    if (this.checkpointBytes >= CHECKPOINT_BYTES) {
      void this.flushCheckpoint();
    } else if (!this.checkpointTimer) {
      this.checkpointTimer = setTimeout(() => this.flushCheckpoint(), CHECKPOINT_INTERVAL_MS);
      this.checkpointTimer.unref();
    }
  }
  async flushCheckpoint() {
    this.checkpointPending = true;
    try { await this.persist(); }
    catch (error) { console.warn("[dsh-ssh-ops] Could not save upload checkpoint:", error.message); }
    finally {
      this.checkpointPending = false;
      this.scheduleCheckpoint();
    }
  }
  async persist() {
    if (!this.journalPath) return;
    // Every explicit save also includes all pending progress.
    clearTimeout(this.checkpointTimer);
    this.checkpointTimer = null;
    this.checkpointBytes = 0;
    this.writeQueue = this.writeQueue.catch(() => {}).then(async () => {
      await mkdir(dirname(this.journalPath), { recursive: true });
      const lock = `${this.journalPath}.lock`;
      const token = await acquireLock(lock);
      try {
        let records = [];
        try { records = JSON.parse(await readFile(this.journalPath, "utf8")); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
        if (!Array.isArray(records)) throw new Error("Transfer journal has an invalid format");
        const merged = new Map(records.map((record) => [record.id, record]));
        for (const id of [...this.removedIds, ...this.ownedIds]) {
          const existing = merged.get(id);
          if (existing?.ownerToken !== this.ownerToken && ownerIsActive(existing ?? {})) throw new Error("Transfer is active in another DSH process");
        }
        const removed = [...this.removedIds];
        const finished = [];
        for (const id of removed) merged.delete(id);
        for (const id of this.ownedIds) {
          const task = this.entries.get(id);
          if (task?.status !== "running") finished.push(id);
          if (!task || task.status === "done") { merged.delete(id); continue; }
          if (task.identity && task.partial) {
            const { identity, source, target, partial, total, digest, checkpoint } = task;
            merged.set(id, { id, identity, source, target, partial, total, digest, checkpoint, status: task.status, ownerPid: process.pid, ownerToken: this.ownerToken });
          }
        }
        if (merged.size > 5000) throw new Error("Too many unfinished transfers; remove old partial files first");
        await this.replaceJournal([...merged.values()]);
        // A task can finish or be discarded during the async rename. Only
        // release changes included in this snapshot, leaving later saves intact.
        for (const id of removed) this.removedIds.delete(id);
        for (const id of finished) {
          if (this.entries.get(id)?.status !== "running") this.ownedIds.delete(id);
        }
      } finally { await releaseLock(lock, token); }
    });
    return this.writeQueue;
  }
  async replaceJournal(records) {
    const temp = `${this.journalPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(records), { mode: 0o600, flag: "wx" });
      await rename(temp, this.journalPath);
    } finally { await rm(temp, { force: true }).catch(() => {}); }
  }
  attach(connectionId, connection) {
    const identity = transferConnectionIdentity(connection);
    if (!identity) return;
    for (const task of this.entries.values()) {
      if (task.status !== "running" && task.identity === identity) task.connectionId = connectionId;
    }
  }
  start(values) {
    const task = { ...values, id: randomUUID(), status: "running", sent: 0, error: "", controller: new AbortController() };
    this.entries.set(task.id, task);
    this.ownedIds.add(task.id);
    this.prune();
    return task;
  }
  prune() {
    const completed = [...this.entries.values()].filter((task) => task.status === "done");
    for (const task of completed.slice(0, Math.max(0, completed.length - 50))) this.entries.delete(task.id);
  }
  list(connectionId) {
    const now = performance.now();
    return [...this.entries.values()].filter((task) => connectionId === undefined || task.connectionId === connectionId).reverse().map(({ id, connectionId, source, target, status, total, sent, error, rate }) => ({
      id, connectionId, source, target, status, total, sent, error,
      speed: status === "running" && rate && now - rate.at < 5000 ? Math.round(rate.speed) : 0
    }));
  }
  cancel(id, connectionId) {
    const task = this.entries.get(id);
    if (!task || task.connectionId !== connectionId || task.status !== "running") return false;
    task.controller.abort(new Error("Upload cancelled"));
    return true;
  }
}

/** Hash a local or SFTP stream with cancellation and an idle deadline. */
export async function hashTransferStream(stream, signal, idleMs = 30000, onProgress) {
  const hash = createHash("sha256");
  let timer;
  const abort = () => stream.destroy(signal?.reason instanceof Error ? signal.reason : new Error("Upload cancelled"));
  const tick = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stream.destroy(new Error("Transfer verification stalled")), idleMs);
    timer.unref?.();
  };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  tick();
  try {
    let bytes = 0;
    for await (const chunk of stream) {
      hash.update(chunk);
      tick();
      bytes += chunk.length;
      onProgress?.(bytes);
    }
    return hash.digest("hex");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    stream.destroy();
  }
}
