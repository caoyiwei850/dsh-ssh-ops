import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdtemp, writeFile, rm, readFile, stat, utimes } from "node:fs/promises";
import { Readable } from "node:stream";
import { EventEmitter, getEventListeners } from "node:events";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import SshOpsService from "../src/index.js";
import { keyFingerprint, makeKeyBlob } from "../src/hostkey.js";
import { TransferTasks, transferConnectionIdentity } from "../src/transfer-tasks.js";
import { registerSftpTools } from "../src/tools/sftp.js";
import { sftpTransferListResultSchema, sftpTransferCancelResultSchema } from "../src/schemas.js";

function fakeSftp({ fail = true } = {}) {
  const files = new Map([["/dest", Buffer.from("original")]]);
  return {
    files,
    open(path, flags, cb) { if (flags === "w") files.set(path, Buffer.alloc(0)); if (!files.has(path)) return cb(new Error("missing")); cb(null, path); },
    write(path, buf, _off, length, pos, cb) {
      if (fail && pos === 32768) { fail = false; setTimeout(() => cb(new Error("interrupted")), 20); return; }
      const data = files.get(path);
      const out = Buffer.alloc(Math.max(data.length, pos + length)); data.copy(out); buf.copy(out, pos, 0, length); files.set(path, out);
      setTimeout(() => cb(null), pos === 0 ? 1 : 2);
    },
    close(_handle, cb) { cb(null); },
    unlink(path, cb) { if (!files.has(path)) { const error = new Error("missing"); error.code = "ENOENT"; return cb(error); } files.delete(path); cb(null); },
    stat(path, cb) { const data = files.get(path); if (!data) return cb(new Error("missing")); cb(null, { size: data.length }); },
    createReadStream(path, options) { return Readable.from([options ? files.get(path).subarray(options.start, options.end + 1) : files.get(path)]); },
    rename(from, to, cb) { files.set(to, files.get(from)); files.delete(from); cb(null); }
  };
}

function setup(sftp, { journalPath = null, id = "c1", host = "example" } = {}) {
  const service = Object.create(SshOpsService.prototype);
  service.transferTasks = new TransferTasks({ journalPath });
  const connection = { id, host, port: 22, username: "operator", dead: false };
  service.connections = new Map([[id, connection]]);
  service.resolveConnection = () => ({ ok: true, connectionId: id, connection });
  service.requireSftp = async () => ({ ok: true, sftp });
  return service;
}

test("large interactive uploads isolate the transport, clean up and fall back only during setup", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-large-upload-"));
  const localPath = join(dir, "source");
  try {
    for (const mode of ["success", "below-threshold", "no-terminal", "missing", "connect-error", "sftp-error", "sftp-timeout", "cancel", "write-error", "cancel-connect"]) {
      await t.test(mode, async () => {
        const bytes = Buffer.alloc(10 * 1024 * 1024 - (mode === "below-threshold" ? 1 : 0), 31);
        await writeFile(localPath, bytes);
        const controller = new AbortController();
        const shared = fakeSftp();
        const isolated = fakeSftp();
        let connected = 0, destroyed = 0, ended = 0, sharedWrites = 0, isolatedWrites = 0;
        for (const server of [shared, isolated]) {
          server.write = (path, buffer, start, length, pos, cb) => {
            if (server === shared) sharedWrites++;
            else isolatedWrites++;
            if (mode === "cancel") controller.abort();
            if (mode === "write-error") return cb(new Error("write failed"));
            if (!server.files.get(path).length) server.files.set(path, Buffer.alloc(bytes.length));
            buffer.copy(server.files.get(path), pos, start, start + length);
            cb(null);
          };
        }
        const service = setup(shared, { journalPath: join(dir, mode + ".json") });
        const parent = service.connections.get("c1");
        parent.sessions = new Set(mode === "no-terminal" ? [] : ["terminal"]);
        parent.client = new EventEmitter();
        parent.verifiedFingerprint = "verified";
        parent.authTracker = { attempts: ["publickey"] };
        parent.connectConfig = { host: parent.host, port: parent.port, username: parent.username };
        if (mode !== "missing") parent.connectConfig.privateKey = Buffer.alloc(1);
        service.knownHosts = {};
        if (mode === "sftp-timeout") service.config = { sftpOperationTimeoutMs: 20 };
        isolated.end = () => { ended++; };
        service.connectClient = async (record) => {
          connected++;
          record.client = {
            destroy() { destroyed++; },
            sftp(cb) {
              if (mode === "sftp-timeout") return;
              if (mode === "sftp-error") cb(new Error("unavailable"));
              else cb(null, isolated);
            }
          };
          if (mode === "connect-error") throw new Error("unavailable");
          if (mode === "cancel-connect") controller.abort();
          return { ok: true };
        };
        try {
          const result = await service.sftpUploadLocalFile({ localPath, remotePath: "/dest", signal: controller.signal });
          const skip = ["below-threshold", "no-terminal", "missing"].includes(mode);
          const fallback = skip || ["connect-error", "sftp-error", "sftp-timeout"].includes(mode);
          const cancelled = mode.startsWith("cancel");
          assert.equal(result.ok, mode === "success" || fallback);
          if (cancelled) assert.equal(result.error.code, "sftp-upload-cancelled");
          if (result.ok) assert.ok((fallback ? shared : isolated).files.get("/dest").equals(bytes));
          assert.equal(connected, skip ? 0 : 1);
          assert.equal(parent.client.listenerCount("close"), 0);
          assert.equal(destroyed, connected);
          assert.equal(ended, fallback || mode === "cancel-connect" ? 0 : 1);
          assert.equal(sharedWrites > 0, fallback);
          assert.equal(isolatedWrites > 0, !fallback && mode !== "cancel-connect");
          const [task] = service.transferTasks.entries.values();
          assert.equal(getEventListeners(task.controller.signal, "abort").length, 0);
          const records = JSON.parse(await readFile(service.transferTasks.journalPath, "utf8"));
          assert.equal(records.length, result.ok ? 0 : 1);
          if (!result.ok) assert.equal(records[0].status, cancelled ? "cancelled" : "failed");
        } finally { service.transferTasks.close(); }
      });
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a dedicated connection also checks the original fingerprint if the saved host key changes", () => {
  const service = setup(fakeSftp());
  const original = makeKeyBlob("ssh-ed25519", 1);
  const replacement = makeKeyBlob("ssh-ed25519", 2);
  const record = { uploadFingerprint: keyFingerprint(original) };
  service.knownHosts = { get: () => ({ fingerprint: keyFingerprint(replacement) }) };
  const verify = service.makeHostVerifier(record, "example", 22, "verify");
  assert.equal(verify(replacement), false);
  assert.equal(verify(original), false);
});

test("interactive authentication and non-direct routes never start a second handshake", async () => {
  const service = setup(fakeSftp());
  let attempts = 0;
  service.connectClient = async () => { attempts++; return { ok: false }; };
  service.knownHosts = {};
  const base = service.connections.get("c1");
  const config = { host: base.host, port: base.port, username: base.username, privateKey: Buffer.alloc(1) };
  for (const override of [
    { authTracker: { attempts: ["publickey"], kbdSeen: true } },
    { proxy: {} }, { proxyJump: [{}] }, { hostKeyMode: "off" }, { verifiedFingerprint: undefined },
    { connectConfig: { ...config, agent: "agent" } },
    { connectConfig: { ...config, password: true } }
  ]) {
    const parent = { ...base, connectConfig: config, verifiedFingerprint: "verified", authTracker: { attempts: ["publickey"] }, ...override };
    assert.equal(await service.openUploadConnection(parent, new AbortController().signal), null);
  }
  assert.equal(attempts, 0);
});

test("failed upload preserves target and verified resume completes it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-transfer-"));
  const source = join(dir, "file");
  const bytes = Buffer.alloc(256 * 1024); for (let i = 0; i < bytes.length; i += 1) bytes[i] = i % 251;
  const sftp = fakeSftp(); const service = setup(sftp);
  try {
    await writeFile(source, bytes);
    const failed = await service.sftpUploadLocalFile({ localPath: source, remotePath: "/dest" });
    assert.equal(failed.ok, false);
    assert.equal(sftp.files.get("/dest").toString(), "original");
    const [task] = (await service.sftpTransferList({ connectionId: "c1" })).value.transfers;
    assert.equal(task.status, "failed"); assert.ok(task.sent > 0);
    const resumed = await service.sftpUploadLocalFile({ localPath: source, remotePath: "/dest", resumeId: task.id });
    assert.equal(resumed.ok, true, resumed.error?.message);
    assert.equal(resumed.value.resumed, true);
    assert.deepEqual(sftp.files.get("/dest"), bytes);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("transfer center lists offline uploads and resumes only on the original connection", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-transfer-center-"));
  const source = join(dir, "source.bin");
  const bytes = Buffer.alloc(256 * 1024, 19);
  const sftp = fakeSftp();
  const service = setup(sftp);
  const original = service.connections.get("c1");
  try {
    await writeFile(source, bytes);
    await service.sftpUploadLocalFile({ localPath: source, remotePath: "/dest" });
    service.connections.clear();
    const offline = await service.sftpTransferList({});
    sftpTransferListResultSchema.parse(offline);
    const [task] = offline.value.transfers;
    assert.equal(task.connectionId, null);
    assert.equal(task.source, "source.bin");
    assert.match(task.server, /operator@example:22/);
    const other = { ...original, id: "other", host: "other" };
    service.connections.set("other", other);
    service.resolveConnection = (id) => ({ ok: true, connectionId: id, connection: service.connections.get(id) });
    assert.equal((await service.sftpTransferResume({ connectionId: "other", id: task.id })).ok, false);
    service.connections.set("c1", original);
    const started = await service.sftpTransferResume({ connectionId: "c1", id: task.id });
    assert.deepEqual(started.value, { taskId: task.id });
    assert.equal((await service.sftpTransferResume({ connectionId: "c1", id: task.id })).ok, false);
    for (let retry = 0; retry < 100 && service.resumingUploads.size; retry++) await sleep(10);
    assert.equal(service.resumingUploads.size, 0);
    assert.deepEqual(sftp.files.get("/dest"), bytes);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resume refuses a modified source or remote prefix", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-transfer-")); const source = join(dir, "file");
  const bytes = Buffer.alloc(256 * 1024, 7); const sftp = fakeSftp(); const service = setup(sftp);
  try {
    await writeFile(source, bytes);
    await service.sftpUploadLocalFile({ localPath: source, remotePath: "/dest" });
    const task = [...service.transferTasks.entries.values()][0];
    await writeFile(source, Buffer.alloc(bytes.length, 8));
    assert.match((await service.sftpUploadLocalFile({ localPath: source, remotePath: "/dest", resumeId: task.id })).error.message, /changed/);
    await writeFile(source, bytes);
    sftp.files.get(task.partial)[0] ^= 1;
    assert.match((await service.sftpUploadLocalFile({ localPath: source, remotePath: "/dest", resumeId: task.id })).error.message, /does not match/);
    assert.equal(sftp.files.get("/dest").toString(), "original");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("task cancellation is scoped to the connection and remains idempotent", () => {
  const tasks = new TransferTasks(); const task = tasks.start({ connectionId: "one", source: "a", target: "b", total: 1 });
  assert.equal(tasks.cancel(task.id, "other"), false);
  assert.equal(task.controller.signal.aborted, false);
  assert.equal(tasks.cancel(task.id, "one"), true);
  assert.equal(task.controller.signal.aborted, true);
});


test("a dropped connection reconnects through the existing connection and verifies the checkpoint", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-transfer-")); const source = join(dir, "file");
  const bytes = Buffer.alloc(256 * 1024, 42); const sftp = fakeSftp(); const service = setup(sftp);
  const conn = service.resolveConnection().connection;
  const write = sftp.write;
  sftp.write = (...args) => {
    const cb = args.pop();
    write(...args, (error) => { if (error) conn.dead = true; cb(error); });
  };
  let reconnects = 0;
  service.ensureAlive = async () => { reconnects += 1; conn.dead = false; return true; };
  try {
    await writeFile(source, bytes);
    const result = await service.sftpUploadLocalFile({ localPath: source, remotePath: "/dest" });
    assert.equal(result.ok, true, result.error?.message);
    assert.equal(result.value.resumed, true);
    assert.equal(reconnects, 1);
    assert.deepEqual(sftp.files.get("/dest"), bytes);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("space check and final digest reject unsafe commits", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-transfer-")); const source = join(dir, "file");
  const bytes = Buffer.alloc(8192, 3); const sftp = fakeSftp(); const service = setup(sftp);
  try {
    await writeFile(source, bytes);
    sftp.ext_openssh_statvfs = (_path, cb) => cb(null, { f_bavail: 1, f_frsize: 1024 });
    const noSpace = await service.sftpUploadLocalFile({ localPath: source, remotePath: "/dest" });
    assert.equal(noSpace.ok, false); assert.match(noSpace.error.message, /available/);
    delete sftp.ext_openssh_statvfs;
    const write = sftp.write;
    sftp.write = (handle, buffer, off, length, pos, cb) => {
      write(handle, buffer, off, length, pos, (error) => { if (!error) sftp.files.get(handle)[0] ^= 1; cb(error); });
    };
    const corrupt = await service.sftpUploadLocalFile({ localPath: source, remotePath: "/dest" });
    assert.equal(corrupt.ok, false); assert.match(corrupt.error.message, /verification failed/);
    assert.equal(sftp.files.get("/dest").toString(), "original");
  } finally { await rm(dir, { recursive: true, force: true }); }
});


test("agent upload uses the remote SHA-256 and falls back only when unavailable", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-transfer-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, "file");
  const bytes = Buffer.from("upload verification");
  const digest = createHash("sha256").update(bytes).digest("hex");
  await writeFile(source, bytes);

  for (const scenario of [
    { name: "match", output: digest, reads: 0, ok: true },
    { name: "mismatch", output: "0".repeat(64), reads: 0, ok: false },
    { name: "malformed output", output: "unsupported", reads: 1, ok: true },
    { name: "exec denied", denied: true, reads: 1, ok: true },
    { name: "timeout waiting for exec", stalled: true, reads: 1, ok: true },
    { name: "cancel while waiting for digest", cancel: true, reads: 0, ok: false }
  ]) {
    await t.test(scenario.name, async () => {
      const sftp = fakeSftp();
      const service = setup(sftp);
      const controller = new AbortController();
      service.config = { sftpOperationTimeoutMs: scenario.stalled ? 10 : 1000 };
      const read = sftp.createReadStream;
      let reads = 0;
      sftp.createReadStream = (...args) => { reads += 1; return read(...args); };
      let channelClosed = false;
      service.resolveConnection().connection.client = {
        exec(_command, _options, callback) {
          if (scenario.denied) return callback(new Error("exec is disabled"));
          if (scenario.stalled) return;
          const channel = new EventEmitter();
          channel.stderr = new EventEmitter();
          channel.close = () => { channelClosed = true; };
          channel.end = () => {
            if (scenario.cancel) {
              controller.abort(new Error("operator cancelled"));
              return;
            }
            channel.emit("data", Buffer.from(scenario.output + "  -\n"));
            channel.emit("close", 0);
          };
          callback(null, channel);
        }
      };

      const result = await service.sftpUploadLocalFile({ localPath: source, remotePath: "/dest", signal: controller.signal });
      assert.equal(result.ok, scenario.ok, result.error?.message ?? scenario.name);
      assert.equal(reads, scenario.reads);
      assert.deepEqual(sftp.files.get("/dest"), scenario.ok ? bytes : Buffer.from("original"));
      if (scenario.name === "mismatch") assert.match(result.error.message, /verification failed/);
      if (scenario.cancel) {
        assert.equal(result.error.code, "sftp-upload-cancelled");
        assert.equal(channelClosed, true);
      }
    });
  }
});

test("operator cancellation keeps the original destination and allows resume", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-transfer-")); const source = join(dir, "file");
  const bytes = Buffer.alloc(256 * 1024, 11); const sftp = fakeSftp(); const service = setup(sftp);
  const controller = new AbortController();
  const write = sftp.write;
  let aborted = false;
  sftp.write = (...args) => { const cb = args.pop(); write(...args, (error) => { cb(error); if (!aborted && !error) { aborted = true; controller.abort(new Error("operator cancelled")); } }); };
  try {
    await writeFile(source, bytes);
    const result = await service.sftpUploadLocalFile({ localPath: source, remotePath: "/dest", signal: controller.signal });
    assert.equal(result.ok, false); assert.equal(result.error.code, "sftp-upload-cancelled");
    assert.equal(sftp.files.get("/dest").toString(), "original");
    sftp.write = write;
    const task = [...service.transferTasks.entries.values()][0];
    // The fake server's one simulated write failure may still be outstanding;
    // a retry can fail once, and a subsequent verified retry must succeed.
    let retry = await service.sftpUploadLocalFile({ localPath: source, remotePath: "/dest", resumeId: task.id });
    if (!retry.ok) retry = await service.sftpUploadLocalFile({ localPath: source, remotePath: "/dest", resumeId: task.id });
    assert.equal(retry.ok, true, retry.error?.message);
    assert.deepEqual(sftp.files.get("/dest"), bytes);
  } finally { await rm(dir, { recursive: true, force: true }); }
});


test("agent upload preserves workspace binding and cancellation signal", async () => {
  const tools = []; let received;
  const service = {
    resolveRemoteToolPath: async () => ({ connectionId: "bound", path: "/srv/work/file", bound: true, workspaceRoot: "/srv/work" }),
    sftpUploadLocalFile: async (request) => { received = request; return { ok: true, value: { taskId: "t", source: request.localPath, target: request.remotePath, bytes: 5, resumed: false, startOffset: 0 } }; }
  };
  registerSftpTools({ tools: { register: (tool) => tools.push(tool) } }, service);
  const upload = tools.find((tool) => tool.name === "sftp_upload_file");
  assert.ok(upload);
  const signal = new AbortController().signal;
  const value = await upload.execute({ local_path: "/tmp/file", remote_path: "file", resume_id: "t" }, { signal });
  assert.equal(value.taskId, "t"); assert.equal(received.remoteWorkspaceRoot, "/srv/work");
  assert.equal(received.connectionId, "bound"); assert.equal(received.signal, signal); assert.equal(received.resumeId, "t");
  assert.equal(upload.output.render({}, value)[0].type, "text");
});

test("task RPC envelopes satisfy the host wire schemas", () => {
  const tasks = new TransferTasks(); tasks.start({ connectionId: "c1", source: "a", target: "b", total: 1 });
  assert.equal(sftpTransferListResultSchema.safeParse({ ok: true, value: { transfers: tasks.list("c1") } }).success, true);
  assert.equal(sftpTransferCancelResultSchema.safeParse({ ok: true, value: { cancelled: false } }).success, true);
});

test("upload speed measures only this attempt and resets on retry, stall and completion", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const tasks = new TransferTasks();
  const task = tasks.start({ total: 1000000, checkpoint: 900000 });
  const speed = () => tasks.list()[0].speed;
  tasks.beginAttempt(task);
  now += 1000;
  tasks.progress(task, 901024);
  assert.equal(speed(), 1024);
  now += 1000;
  tasks.progress(task, 903072);
  assert.ok(speed() > 1024 && speed() < 2048);
  tasks.beginAttempt(task);
  assert.equal(speed(), 0);
  now += 1000;
  tasks.progress(task, 903584);
  assert.equal(speed(), 512);
  now += 6000;
  assert.equal(speed(), 0);
  for (const status of ["done", "failed", "cancelled"]) {
    task.status = "running";
    tasks.beginAttempt(task);
    now += 1000;
    tasks.progress(task, task.checkpoint + 512);
    task.status = status;
    assert.equal(speed(), 0);
  }
});

test("journal writers recover dead JSON and legacy PID locks and aged incomplete locks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-lock-"));
  const journalPath = join(dir, "tasks.json");
  const lock = journalPath + ".lock";
  const dead = Number(execFileSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }));
  const writers = [new TransferTasks({ journalPath }), new TransferTasks({ journalPath })];
  try {
    for (const [i, tasks] of writers.entries()) {
      tasks.start({ identity: "server", source: "file", target: "/out" + i, partial: "/partial" + i, total: 1, digest: "x", checkpoint: 0 });
    }
    for (const content of [JSON.stringify({ pid: dead, token: "dead", createdAt: Date.now() }), String(dead), "", "{"]) {
      await writeFile(lock, content, { flag: "wx" });
      if (content.length < 2) await utimes(lock, 1, 1);
      await Promise.all(writers.map((tasks) => tasks.persist()));
      assert.equal(JSON.parse(await readFile(journalPath, "utf8")).length, 2);
      await assert.rejects(stat(lock), { code: "ENOENT" });
    }
  } finally {
    for (const tasks of writers) { tasks.entries.clear(); tasks.close(); }
    await rm(dir, { recursive: true, force: true });
  }
});

test("live owners, EPERM and a fresh empty lock block competing writes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-lock-live-"));
  const journalPath = join(dir, "tasks.json");
  const lock = journalPath + ".lock";
  const tasks = new TransferTasks({ journalPath });
  const kill = process.kill;
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid === 2147483647) throw Object.assign(new Error(), { code: "EPERM" });
    return kill(pid, signal);
  });
  try {
    for (const content of ["", String(process.pid), JSON.stringify({ pid: process.pid, token: "active" }), "2147483647"]) {
      await writeFile(lock, content, { flag: "wx" });
      if (content) await utimes(lock, 1, 1);
      const pending = tasks.persist();
      await sleep(100);
      try { assert.equal(await readFile(lock, "utf8"), content); }
      finally { await rm(lock, { force: true }); await pending; }
    }
  } finally { tasks.close(); await rm(dir, { recursive: true, force: true }); }
});

test("journal release leaves a replacement owner's token alone", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-lock-replaced-"));
  const journalPath = join(dir, "tasks.json");
  const lock = journalPath + ".lock";
  const tasks = new TransferTasks({ journalPath });
  tasks.replaceJournal = async () => {
    const current = JSON.parse(await readFile(lock, "utf8"));
    assert.equal(current.pid, process.pid);
    assert.ok(current.token && Number.isFinite(current.createdAt));
    await writeFile(lock, JSON.stringify({ ...current, token: "replacement" }));
  };
  try {
    await tasks.persist();
    assert.equal(JSON.parse(await readFile(lock, "utf8")).token, "replacement");
  } finally { tasks.close(); await rm(dir, { recursive: true, force: true }); }
});

test("idle terminal keeps four writes in flight while progress is saved and cancellation is resumable", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-upload-progress-"));
  const journalPath = join(dir, "journal.json");
  const source = join(dir, "file");
  const bytes = Buffer.alloc(12 * 32768, 23);
  const prefix = 8 * 32768;
  const sftp = fakeSftp({ fail: false });
  const service = setup(sftp, { journalPath });
  service.connections.get("c1").sessions = new Set(["idle"]);
  const saves = t.mock.method(service.transferTasks, "persist");
  const held = [];
  const write = sftp.write;
  sftp.write = (...args) => {
    if (args[4] >= prefix) held.push(args[5]);
    else write(...args);
  };
  const controller = new AbortController();
  await writeFile(source, bytes);
  const upload = service.sftpUploadLocalFile({ localPath: source, remotePath: "/dest", signal: controller.signal });
  try {
    for (let i = 0; i < 200 && held.length < 4; i++) await sleep(10);
    assert.equal(held.length, 4);
    const [live] = (await service.sftpTransferList({})).value.transfers;
    assert.equal(live.status, "running");
    assert.equal(live.sent, prefix);
    assert.equal(live.total, bytes.length);
    assert.equal(saves.mock.callCount(), 1, "only the initial save for eight quick acknowledgements");
    for (let i = 0; i < 200 && saves.mock.callCount() < 2; i++) await sleep(25);
    await service.transferTasks.writeQueue;
    const [running] = JSON.parse(await readFile(journalPath, "utf8"));
    assert.equal(running.status, "running");
    assert.equal(running.checkpoint, prefix, "flush even when acknowledgements have paused");
    controller.abort();
    assert.equal((await upload).error.code, "sftp-upload-cancelled");
    const [cancelled] = JSON.parse(await readFile(journalPath, "utf8"));
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.checkpoint, prefix);
    assert.equal(saves.mock.callCount(), 3);
    sftp.write = write;
    const restarted = setup(sftp, { journalPath });
    const [task] = (await restarted.sftpTransferList({})).value.transfers;
    assert.equal(task.status, "cancelled");
    assert.equal(task.sent, prefix);
    const result = await restarted.sftpUploadLocalFile({ localPath: source, remotePath: "/dest", resumeId: task.id });
    assert.equal(result.value.startOffset, prefix);
    assert.deepEqual(sftp.files.get("/dest"), bytes);
    assert.deepEqual(JSON.parse(await readFile(journalPath, "utf8")), []);
    restarted.transferTasks.close();
  } finally {
    controller.abort();
    for (const cb of held) cb(null);
    await upload;
    service.transferTasks.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("byte threshold coalesces progress behind the journal lock and preserves the final state", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-upload-lock-"));
  const journalPath = join(dir, "journal.json");
  const tasks = new TransferTasks({ journalPath });
  const saves = t.mock.method(tasks, "persist");
  const block = 4 * 1024 * 1024;
  const task = tasks.start({ identity: "server", source: "file", target: "/out", partial: "/partial", total: 4 * block, digest: "x", checkpoint: 0 });
  try {
    await tasks.persist();
    await writeFile(journalPath + ".lock", String(process.pid), { flag: "wx" });
    for (let sent = 32768; sent <= 3 * block; sent += 32768) tasks.progress(task, sent);
    assert.equal(saves.mock.callCount(), 2, "only one background save may be pending");
    assert.equal(task.sent, 3 * block);
    await sleep(60);
    assert.equal(JSON.parse(await readFile(journalPath, "utf8"))[0].checkpoint, 0);
    // Fail after the running snapshot was taken but before its rename finishes.
    const replace = tasks.replaceJournal.bind(tasks);
    let final;
    t.mock.method(tasks, "replaceJournal", (records) => {
      assert.equal(records[0].status, "running");
      task.status = "failed";
      final = tasks.persist();
      return replace(records);
    }, { times: 1 });
    await rm(journalPath + ".lock");
    await tasks.writeQueue;
    await final;
    const [record] = JSON.parse(await readFile(journalPath, "utf8"));
    assert.equal(record.status, "failed");
    assert.equal(record.checkpoint, 3 * block);
    assert.equal(saves.mock.callCount(), 3);
  } finally { tasks.close(); await rm(dir, { recursive: true, force: true }); }
});

test("a process exiting without a final save leaves a verified resumable prefix", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-interrupted-upload-"));
  const journalPath = join(dir, "journal.json");
  const source = join(dir, "file");
  const prefix = 4 * 1024 * 1024;
  const bytes = Buffer.alloc(prefix + 32768, 17);
  const sftp = fakeSftp({ fail: false });
  const service = setup(sftp, { journalPath });
  try {
    await writeFile(source, bytes);
    const values = {
      identity: transferConnectionIdentity(service.connections.get("c1")), source, target: "/dest",
      partial: "/partial", total: bytes.length, digest: createHash("sha256").update(bytes).digest("hex"), checkpoint: 0
    };
    // Exit with a running record and one more acknowledged, unsaved block.
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { TransferTasks } from ${JSON.stringify(new URL("../src/transfer-tasks.js", import.meta.url).href)};
      const tasks = new TransferTasks({ journalPath: process.argv[1] });
      const task = tasks.start(JSON.parse(process.argv[2]));
      await tasks.persist();
      tasks.progress(task, ${prefix});
      await tasks.writeQueue;
      tasks.progress(task, task.total);
      process.exit(0);
    `, journalPath, JSON.stringify(values)]);
    const [record] = JSON.parse(await readFile(journalPath, "utf8"));
    assert.equal(record.status, "running");
    assert.equal(record.checkpoint, prefix);
    const [task] = (await service.sftpTransferList({})).value.transfers;
    assert.equal(task.status, "failed");
    assert.equal(task.sent, prefix);
    sftp.files.set(values.partial, Buffer.from(bytes));
    const result = await service.sftpUploadLocalFile({ localPath: source, remotePath: "/dest", resumeId: task.id });
    assert.equal(result.value.startOffset, prefix);
    assert.deepEqual(sftp.files.get("/dest"), bytes);
    assert.deepEqual(JSON.parse(await readFile(journalPath, "utf8")), []);
  } finally { service.transferTasks.close(); await rm(dir, { recursive: true, force: true }); }
});

test("unfinished upload survives process restart and resumes on the same server", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-transfer-journal-"));
  const source = join(dir, "file"); const journalPath = join(dir, "journal.json");
  const bytes = Buffer.alloc(256 * 1024, 19); const sftp = fakeSftp();
  try {
    await writeFile(source, bytes);
    const first = setup(sftp, { journalPath });
    assert.equal((await first.sftpUploadLocalFile({ localPath: source, remotePath: "/dest" })).ok, false);
    const old = [...first.transferTasks.entries.values()][0];
    assert.ok(old.checkpoint > 0); assert.ok(sftp.files.has(old.partial));
    const journal = await readFile(journalPath, "utf8");
    assert.equal(JSON.parse(journal)[0].status, "failed");
    assert.equal(JSON.parse(journal)[0].checkpoint, old.checkpoint);
    assert.ok(journal.includes(old.id)); assert.doesNotMatch(journal, /password|privateKey/i);
    if (process.platform !== "win32") assert.equal((await stat(journalPath)).mode & 0o077, 0);
    const second = setup(sftp, { journalPath, id: "new-connection" });
    const listed = await second.sftpTransferList({ connectionId: "new-connection" });
    assert.equal(listed.value.transfers[0].id, old.id);
    const result = await second.sftpUploadLocalFile({ localPath: source, remotePath: "/dest", resumeId: old.id });
    assert.equal(result.ok, true, result.error?.message); assert.equal(result.value.resumed, true);
    assert.deepEqual(sftp.files.get("/dest"), bytes);
    assert.deepEqual(JSON.parse(await readFile(journalPath, "utf8")), []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("discard removes only the recorded partial on the matching server", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-transfer-discard-"));
  const source = join(dir, "file"); const journalPath = join(dir, "journal.json");
  const sftp = fakeSftp();
  try {
    await writeFile(source, Buffer.alloc(256 * 1024, 9));
    const first = setup(sftp, { journalPath });
    await first.sftpUploadLocalFile({ localPath: source, remotePath: "/dest" });
    const original = [...first.transferTasks.entries.values()][0];
    const other = setup(sftp, { journalPath, id: "other", host: "other-server" });
    const refused = await other.sftpTransferDiscard({ connectionId: "other", id: original.id });
    assert.equal(refused.ok, false); assert.ok(sftp.files.has(original.partial));
    const restarted = setup(sftp, { journalPath, id: "new-connection" });
    const discarded = await restarted.sftpTransferDiscard({ connectionId: "new-connection", id: original.id });
    assert.equal(discarded.ok, true, discarded.error?.message);
    assert.equal(sftp.files.has(original.partial), false);
    assert.equal(sftp.files.get("/dest").toString(), "original");
    assert.deepEqual(JSON.parse(await readFile(journalPath, "utf8")), []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});


test("durable task identity distinguishes jump chains and saved profiles without storing credentials", () => {
  const base = { host: "target", port: 22, username: "u", profileId: "profile-a", proxyJump: [{ host: "jump-a", username: "j", auth: { password: "do-not-store" } }] };
  const identity = transferConnectionIdentity(base);
  assert.ok(identity); assert.doesNotMatch(identity, /do-not-store|password/);
  assert.notEqual(identity, transferConnectionIdentity({ ...base, profileId: "profile-b" }));
  assert.notEqual(identity, transferConnectionIdentity({ ...base, proxyJump: [{ host: "jump-b", username: "j" }] }));
});


test("concurrent journals merge independent records without exposing active work", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-transfer-concurrent-"));
  const journalPath = join(dir, "journal.json");
  const first = new TransferTasks({ journalPath }); const second = new TransferTasks({ journalPath });
  try {
    await Promise.all([first.load(), second.load()]);
    const props = { identity: "server", connectionId: "c", source: "a", target: "/a", partial: "/a.partial", total: 3, digest: "x", checkpoint: 0 };
    const a = first.start(props); const b = second.start({ ...props, target: "/b", partial: "/b.partial" });
    await Promise.all([first.persist(), second.persist()]);
    const records = JSON.parse(await readFile(journalPath, "utf8"));
    assert.deepEqual(new Set(records.map((record) => record.id)), new Set([a.id, b.id]));
    const third = new TransferTasks({ journalPath });
    await third.load();
    assert.equal(third.entries.size, 0, "active transfers owned by other runtimes are not exposed for discard");
    a.status = "failed"; await first.persist();
    const fourth = new TransferTasks({ journalPath }); await fourth.load();
    assert.equal(fourth.entries.has(a.id), true); assert.equal(fourth.entries.has(b.id), false);
    third.close(); fourth.close();
  } finally { first.close(); second.close(); await rm(dir, { recursive: true, force: true }); }
});

test("rejected cleanup and resume cannot poison later checkpoints or overwrite another owner", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-transfer-race-"));
  const journalPath = join(dir, "journal.json"); const source = join(dir, "file"); const sftp = fakeSftp();
  try {
    await writeFile(source, Buffer.alloc(256 * 1024, 1));
    const first = setup(sftp, { journalPath });
    await first.sftpUploadLocalFile({ localPath: source, remotePath: "/dest" });
    const task = [...first.transferTasks.entries.values()][0];
    const second = setup(sftp, { journalPath, id: "second" });
    await second.transferTasks.load();
    task.status = "running"; first.transferTasks.ownedIds.add(task.id); await first.transferTasks.persist();
    const result = await second.sftpTransferDiscard({ connectionId: "second", id: task.id });
    assert.equal(result.ok, false);
    assert.match(result.error.message, /active in another DSH process/);
    const conflict = await second.sftpUploadLocalFile({ localPath: source, remotePath: "/dest", resumeId: task.id });
    assert.match(conflict.error.message, /active in another DSH process/);
    const independent = second.transferTasks.start({ identity: "server", source, target: "/other", partial: "/other.tmp", total: 4194304, digest: "x", checkpoint: 0 });
    second.transferTasks.progress(independent, independent.total);
    await second.transferTasks.writeQueue;
    const records = JSON.parse(await readFile(journalPath, "utf8"));
    assert.equal(records.find((item) => item.id === task.id).ownerToken, first.transferTasks.ownerToken);
    assert.equal(records.find((item) => item.id === independent.id).checkpoint, independent.total);
    independent.status = "done";
    await second.transferTasks.persist();
    assert.equal(sftp.files.has(task.partial), true);
    task.status = "failed"; await first.transferTasks.persist();
    first.transferTasks.close(); second.transferTasks.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("failed task records are not evicted at the completed-history limit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-transfer-retain-"));
  const tasks = new TransferTasks({ journalPath: join(dir, "journal.json") });
  try {
    await tasks.load();
    for (let i = 0; i < 60; i += 1) {
      const task = tasks.start({ identity: "server", connectionId: "c", source: "local", target: `/t${i}`, partial: `/p${i}`, total: 1, checkpoint: 0, digest: "" });
      task.status = "failed"; tasks.prune();
    }
    await tasks.persist();
    assert.equal(tasks.entries.size, 60);
    assert.equal(JSON.parse(await readFile(tasks.journalPath, "utf8")).length, 60);
  } finally { tasks.close(); await rm(dir, { recursive: true, force: true }); }
});


test("persisting unrelated work does not overwrite a task resumed by another runtime", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-transfer-owner-")); const journalPath = join(dir, "journal.json");
  const first = new TransferTasks({ journalPath }); const second = new TransferTasks({ journalPath });
  try {
    await first.load();
    const props = { identity: "server", connectionId: "c", source: "a", target: "/a", partial: "/a.partial", total: 3, digest: "x", checkpoint: 0 };
    const task = first.start(props); task.status = "failed"; await first.persist();
    await second.load(); const resumed = second.entries.get(task.id); resumed.status = "running"; second.ownedIds.add(task.id); await second.persist();
    const next = first.start({ ...props, target: "/b", partial: "/b.partial" }); await first.persist();
    const records = JSON.parse(await readFile(journalPath, "utf8"));
    assert.equal(records.find((entry) => entry.id === task.id).ownerToken, second.ownerToken);
    assert.ok(records.some((entry) => entry.id === next.id));
  } finally { first.close(); second.close(); await rm(dir, { recursive: true, force: true }); }
});

test("resume identity includes the proxy endpoint but never the password", () => {
  const direct = { host: "target", username: "ops" };
  const proxy = { type: "http", host: "proxy", port: 8080, username: "svc" };
  const via = transferConnectionIdentity({ ...direct, proxy, proxyPassword: "secret" });
  assert.ok(!via.includes("secret"));
  assert.notEqual(via, transferConnectionIdentity(direct));
  for (const change of [{ type: "socks5" }, { host: "other" }, { port: 443 }, { username: "other" }]) {
    assert.notEqual(via, transferConnectionIdentity({ ...direct, proxy: { ...proxy, ...change } }));
  }
});
