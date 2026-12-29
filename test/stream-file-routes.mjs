import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough, Readable, Writable } from "node:stream";
import SshOpsService from "../src/index.js";
import { noteTerminalInput } from "../src/ssh-upload-scheduling.js";

function response() {
  return {
    destroyed: false,
    headersSent: false,
    writableEnded: false,
    status: null,
    headers: null,
    body: "",
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
      this.headersSent = true;
    },
    end(body = "") {
      this.body += body;
      this.writableEnded = true;
    },
    destroy() {
      this.destroyed = true;
    }
  };
}

// An SFTP path is not proof that the same absolute path in an SSH exec channel
// is safe: chrooted SFTP and shell namespaces may resolve it differently. The
// emergency mitigation must reject archive requests before any exec path runs.
{
  const service = Object.create(SshOpsService.prototype);
  assert.equal(service.streamDownloadArchive, undefined, "dead archive streaming implementation is removed");
  const res = response();
  service.handleStreamRoute(
    { method: "GET", url: "/ssh-ops/stream/archive?connectionId=c1&path=%2Fdata", socket: {} },
    res,
    { requestRejection: () => undefined }
  );

  assert.equal(res.status, 501);
  assert.deepEqual(JSON.parse(res.body), {
    ok: false,
    error: {
      code: "archive-unavailable",
      message: "archive streaming is disabled until SFTP namespace-safe archiving is available"
    }
  });
}

console.log("stream routes: archive namespace guard passed");

// A browser disconnect must stop the upstream SFTP stream, even if the peer
// would otherwise continue producing data indefinitely.
{
  const service = Object.create(SshOpsService.prototype);
  const upstream = new PassThrough();
  service.ctx = { logger: { warn() {} } };
  service.streamPrepareSftp = async () => ({ sftp: {
    stat(_path, cb) { cb(null, { size: 1024, mode: 0o100600 }); },
    createReadStream() { queueMicrotask(() => upstream.emit("open")); return upstream; }
  } });
  const res = new Writable({ write(_chunk, _encoding, cb) { cb(); } });
  res.writeHead = () => {};
  await service.streamDownloadFile({}, res, new URL("http://localhost/?path=%2Flarge"), "c1");
  res.destroy();
  await new Promise((resolve) => res.once("close", resolve));
  assert.equal(upstream.destroyed, true, "closing the HTTP response destroys the SFTP reader");
}

{
  const service = Object.create(SshOpsService.prototype);
  const upstream = new PassThrough();
  service.streamPrepareSftp = async () => ({ sftp: {
    stat(_path, cb) { cb(null, { size: 1024, mode: 0o100600 }); },
    createReadStream() { return upstream; }
  } });
  const res = new Writable({ write(_chunk, _encoding, cb) { cb(); } });
  const id = "3d706ab7-640f-49bf-9a09-6bce2a82110a";
  const pending = service.streamDownloadFile({}, res, new URL(`http://localhost/?path=%2Flarge&verify=sha256&verificationId=${id}`), "c1");
  await new Promise((resolve) => setImmediate(resolve));
  upstream.write(Buffer.alloc(256));
  await new Promise((resolve) => setImmediate(resolve));
  const poll = (connectionId) => {
    const reply = response();
    service.handleStreamRoute({ method: "GET", url: `/ssh-ops/stream/verification?connectionId=${connectionId}&id=${id}` }, reply, { requestRejection: () => undefined });
    return reply;
  };
  assert.deepEqual(JSON.parse(poll("c1").body), { bytes: 256, total: 1024 });
  assert.equal(poll("c2").status, 404);
  res.destroy();
  await pending;
  assert.equal(upstream.destroyed, true, "cancelling during hashing destroys the SFTP reader");
  assert.equal(poll("c1").status, 404, "progress is removed when cancelled");
}

// Count SFTP opens across initial verification, resume and fallback.
{
  const payload = Buffer.from("download payload");
  const digest = createHash("sha256").update(payload).digest("hex");
  const profile = { host: "server.test", port: 22, username: "test", downloadRemoteHash: true };
  const service = Object.create(SshOpsService.prototype);
  service.profileTable = new Map([["p1", profile]]);
  service.ctx = { logger: { warn() {} } };
  let mode = "success";
  let execCalls = 0;
  let closes = 0;
  let opens = [];
  const client = {
    exec(command, options, cb) {
      execCalls++;
      assert.equal(command, "sh -s");
      assert.equal(options.pty, false);
      const channel = new PassThrough();
      channel.stderr = new PassThrough();
      channel.close = () => { closes++; channel.destroy(); };
      channel.end = script => {
        assert.match(script, /sha256sum < '\/canonical\/large'/);
        if (mode === "hang") return;
        if (mode === "success") channel.emit("data", Buffer.from(digest + "  -\n"));
        channel.emit("close", mode === "success" ? 0 : 127);
      };
      cb(null, channel);
    }
  };
  const connection = { profileId: "p1", host: profile.host, port: 22, username: profile.username, client };
  const sftp = {
    stat(_path, cb) { cb(null, { size: payload.length, mode: 0o100600 }); },
    realpath(path, cb) { assert.equal(path, "/large"); cb(null, "/canonical/large"); },
    createReadStream(path, { start = 0 }) {
      opens.push([path, start]);
      const reader = Readable.from([payload.subarray(start)]);
      queueMicrotask(() => reader.emit("open"));
      return reader;
    }
  };
  service.streamPrepareSftp = async () => ({ connection, sftp });
  const request = async (extra = "", abort = false) => {
    opens = [];
    const chunks = [];
    const res = new Writable({ write(chunk, _encoding, cb) { chunks.push(chunk); cb(); } });
    res.writeHead = (status, headers) => { res.status = status; res.headers = headers; };
    const closed = new Promise(resolve => res.once("close", resolve));
    const running = service.streamDownloadFile({}, res, new URL("http://localhost/?path=%2Flarge&verify=sha256" + extra), "c1");
    if (abort) {
      await new Promise(resolve => setImmediate(resolve));
      res.destroy();
    }
    await running;
    await closed;
    return { res, bytes: Buffer.concat(chunks) };
  };

  const full = await request();
  assert.equal(execCalls, 1);
  assert.equal(full.res.headers["x-content-sha256"], digest);
  assert.deepEqual(full.bytes, payload);
  assert.deepEqual(opens, [["/large", 0]], "remote SHA-256 avoids the full SFTP verification read");

  const resumed = await request("&offset=4&expectedSha256=" + digest);
  assert.deepEqual(resumed.bytes, payload.subarray(4));
  assert.deepEqual(opens, [["/large", 4]]);
  const changed = await request("&offset=4&expectedSha256=" + "0".repeat(64));
  assert.equal(changed.res.status, 409);
  assert.deepEqual(opens, []);

  mode = "failure";
  const fallback = await request();
  assert.equal(fallback.res.headers["x-content-sha256"], digest);
  assert.deepEqual(fallback.bytes, payload);
  assert.deepEqual(opens, [["/large", 0], ["/large", 0]]);
  assert.equal(execCalls, 4);

  profile.downloadRemoteHash = false;
  assert.deepEqual((await request()).bytes, payload);
  assert.equal(execCalls, 4, "saved resources require explicit opt-in");
  assert.equal(opens.length, 2);

  profile.downloadRemoteHash = true;
  connection.host = "old-server.test";
  assert.deepEqual((await request()).bytes, payload);
  assert.equal(execCalls, 4, "the opt-in does not apply to a stale connection");

  connection.host = profile.host;
  mode = "hang";
  await request("", true);
  assert.equal(execCalls, 5);
  assert.equal(closes, 1, "HTTP cancellation closes remote hashing");
  assert.deepEqual(opens, [], "cancelling remote hashing must not trigger a fallback read");
}

// A browser upload must never truncate or delete an existing destination when
// the request is cancelled. Only a completed temporary file may replace it.
async function uploadFixture({ cancel = false, concurrentTarget = false, terminal } = {}) {
  const files = concurrentTarget ? new Map() : new Map([["/data/config", Buffer.from("original")]]);
  const sftp = {
    createWriteStream(path) {
      const stream = new Writable({
        write(chunk, _encoding, callback) {
          files.set(path, Buffer.concat([files.get(path) ?? Buffer.alloc(0), chunk]));
          callback();
        }
      });
      queueMicrotask(() => stream.emit("open"));
      return stream;
    },
    stat(path, callback) { callback(files.has(path) ? null : new Error("missing"), files.has(path) ? { size: files.get(path).length } : undefined); },
    lstat(path, callback) {
      if (files.has(path)) callback(null, { size: files.get(path).length });
      else callback(Object.assign(new Error("missing"), { code: 2 }));
    },
    unlink(path, callback) { files.delete(path); callback(null); },
    rename(_from, to, callback) {
      assert.equal(concurrentTarget, true);
      // A different client creates the target after our final existence check.
      files.set(to, Buffer.from("other client"));
      callback(new Error("already exists"));
    },
    ext_openssh_rename(from, to, callback) {
      assert.equal(concurrentTarget, false, "no-overwrite transfers must not use the replacing rename extension");
      if (!files.has(from)) return callback(new Error("temporary file missing"));
      files.set(to, files.get(from));
      files.delete(from);
      callback(null);
    }
  };
  const service = Object.create(SshOpsService.prototype);
  const connection = { client: new EventEmitter(), sessions: new Set(terminal ? ["terminal"] : []) };
  service.streamPrepareSftp = async () => ({ connection, sftp });
  const req = new EventEmitter();
  req.socket = { setTimeout() {}, removeListener() {} };
  let paused = false;
  req.pause = () => { paused = true; };
  req.resume = () => {};
  const res = Object.assign(new EventEmitter(), response());
  const finished = new Promise((resolve) => {
    const end = res.end.bind(res);
    res.end = (body) => { end(body); resolve(); };
  });
  const url = new URL("http://localhost/ssh-ops/stream/file?path=%2Fdata%2Fconfig");
  if (concurrentTarget) url.searchParams.set("overwrite", "false");
  await service.streamUploadFile(req, res, url, "c1");
  if (terminal === "typing") noteTerminalInput(connection);
  req.emit("data", Buffer.from("replacement"));
  assert.equal(paused, terminal === "typing", "only recent input should pause a writable upload");
  if (cancel) req.emit("aborted");
  else req.emit("end");
  await finished;
  assert.equal(files.get("/data/config").toString(), cancel ? "original" : concurrentTarget ? "other client" : "replacement");
  assert.equal([...files.keys()].some((path) => path.includes(".dsh-upload-")), false);
  assert.equal(res.status, cancel ? 502 : concurrentTarget ? 409 : 200);
  if (concurrentTarget) assert.equal(JSON.parse(res.body).error.code, "target-exists");
}

await uploadFixture({ cancel: true });
await uploadFixture();
await uploadFixture({ concurrentTarget: true });
await uploadFixture({ terminal: "idle" });
await uploadFixture({ terminal: "typing" });
console.log("stream routes: cancelled upload preserves target; completed upload replaces it");
