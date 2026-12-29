/**
 * SFTP/SCP file operations, transfer tasks and directory upload/download.
 *
 * Methods of SshOpsService, installed onto its prototype by applyMixins()
 * in src/index.js; `this` is always the live service instance.
 */
import { randomUUID } from "node:crypto";
import { scpCommand, scpDownload, scpUpload } from "../scp.js";
import { fail } from "../envelope.js";
import { join as joinPath, dirname as dirnamePath, relative as relativePath, posix } from "node:path";
import { mkdir as fsMkdir, readdir as fsReaddir, stat as fsStat, unlink as fsUnlink } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline as streamPipeline } from "node:stream/promises";
import { runTransferTasks, joinRemotePath, splitRemotePath } from "../sftp-dir.js";
import { uploadPipeline } from "../sftp-pipeline.js";
import { waitForSsh } from "../ssh-cancellation.js";
import { readRemoteDigest } from "../sftp-remote-digest.js";
import { hasInteractiveTerminal, scheduleUploadWrite } from "../ssh-upload-scheduling.js";
import { saveEditorFile } from "../sftp-editor-save.js";
import { hashTransferStream, transferConnectionIdentity } from "../transfer-tasks.js";
import { MAX_COMMAND_OUTPUT_BYTES, SFTP_DIR_FILE_IDLE_TIMEOUT_MS, MAX_FILE_READ_BYTES, tailCapped } from "./shared.js";

const DEDICATED_UPLOAD_BYTES = 10 * 1024 * 1024;

export class SftpMethods {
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
  async sftpDeadline(operation, signal = undefined) {
    const timeoutMs = Math.max(1, this.config?.sftpOperationTimeoutMs ?? 30000);
    let timer;
    try {
      return await waitForSsh(Promise.race([
        operation,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`SFTP operation timed out after ${timeoutMs} ms`)), timeoutMs); })
      ]), signal);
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

  /** Agent upload: a unique remote partial and a resumable acknowledged prefix. */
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
    if (previous) { task.status = "running"; task.error = ""; task.controller = new AbortController(); }
    const signal = task.controller.signal;
    const relay = () => task.controller.abort(request.signal?.reason);
    if (request.signal?.aborted) relay();
    else request.signal?.addEventListener("abort", relay, { once: true });
    const initialCheckpoint = task.checkpoint;
    let dedicated;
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
      // A failed resume claim must not let later checkpoints overwrite a
      // different runtime's copy of the task.
      if (previous) tasks.ownedIds.add(task.id);
      try { await tasks.persist(); }
      catch (error) {
        if (previous) tasks.ownedIds.delete(task.id);
        throw error;
      }
      if (task.total >= DEDICATED_UPLOAD_BYTES && hasInteractiveTerminal(conn)) {
        dedicated = await this.openUploadConnection(conn, signal);
      }
      const transport = dedicated?.connection ?? conn;
      if (request.remoteWorkspaceRoot !== undefined) {
        await this.sftpDeadline(this.assertRemoteWorkspaceTarget(transport, request.remoteWorkspaceRoot, task.target), signal);
        await this.sftpDeadline(this.assertRemoteWorkspaceTarget(transport, request.remoteWorkspaceRoot, task.partial), signal);
      }
      let attempts = 0;
      for (;;) {
        if (signal.aborted) throw signal.reason ?? new Error("Upload cancelled");
        const prepared = dedicated ? { ok: true, sftp: transport.sftp } : await this.requireSftp(conn);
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
          const remoteStat = await this.sftpDeadline(this.sftpCall(prepared, (cb) => sftp.stat(task.partial, cb)), signal);
          if (remoteStat.size < task.checkpoint) throw new Error("Remote partial is shorter than the checkpoint; resume refused");
          const localPrefix = await hashTransferStream(createReadStream(task.source, { start: 0, end: task.checkpoint - 1 }), signal);
          const remotePrefix = await hashTransferStream(sftp.createReadStream(task.partial, { start: 0, end: task.checkpoint - 1 }), signal);
          if (localPrefix !== remotePrefix) throw new Error("Remote partial does not match the source; resume refused");
        }
        try {
          tasks.beginAttempt(task);
          await uploadPipeline(sftp, task.source, task.partial, {
            signal,
            start: task.checkpoint,
            ...(hasInteractiveTerminal(transport) ? { window: 4 } : {}),
            onProgress: (sent) => tasks.progress(task, sent),
            scheduleWrite: (write) => scheduleUploadWrite(transport, signal, () => this.sftpDeadline(write()))
          });
          if (await hashTransferStream(createReadStream(task.source), signal) !== task.digest) throw new Error("Source file changed during upload; commit refused");
          const remoteDigest = await readRemoteDigest(transport.client, sftp, task.partial, {
            signal,
            timeoutMs: Math.max(1, this.config?.sftpOperationTimeoutMs ?? 30000)
          });
          const verifiedDigest = remoteDigest ?? await hashTransferStream(sftp.createReadStream(task.partial), signal);
          if (verifiedDigest !== task.digest) throw new Error("Remote file verification failed; commit refused");
          if (signal.aborted) throw signal.reason ?? new Error("Upload cancelled");
          if (typeof sftp.ext_openssh_rename === "function") {
            try { await this.sftpDeadline(this.sftpCall(prepared, (cb) => sftp.ext_openssh_rename(task.partial, task.target, cb))); }
            catch (error) {
              if (error.message !== "Server does not support this extended request") throw error;
              await this.sftpDeadline(this.sftpCall(prepared, (cb) => sftp.rename(task.partial, task.target, cb)));
            }
          } else await this.sftpDeadline(this.sftpCall(prepared, (cb) => sftp.rename(task.partial, task.target, cb)));
          task.status = "done";
          task.sent = task.total;
          return { ok: true, value: { taskId: task.id, source: task.source, target: task.target, bytes: task.total, resumed: initialCheckpoint > 0 || attempts > 0, startOffset: initialCheckpoint } };
        } catch (error) {
          if (dedicated || signal.aborted || !conn.dead || attempts >= 3) throw error;
          attempts += 1;
          if (!(await this.ensureAlive(conn))) throw error;
        }
      }
    } catch (error) {
      task.status = signal.aborted ? "cancelled" : "failed";
      task.error = error.message;
      return { ok: false, error: fail(signal.aborted ? "sftp-upload-cancelled" : "sftp-upload-failed", `${error.message} (task ${task.id})`) };
    } finally {
      dedicated?.close();
      delete task.rate;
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
          const full = joinPath(dir, entry.name);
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
}
