import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import timers from "node:timers/promises";
import { uploadPipeline } from "../src/sftp-pipeline.js";
import { noteTerminalInput, scheduleUploadWrite } from "../src/ssh-upload-scheduling.js";

test("an idle terminal lets all four pipeline writes start before the first acknowledgement", async () => {
  const connection = { sessions: new Set(["terminal"]) };
  const dir = await mkdtemp(join(tmpdir(), "sftp-pipeline-"));
  const path = join(dir, "source");
  const pending = [];
  const sftp = {
    open(_path, _flags, cb) { cb(null, 1); },
    write(_handle, _bytes, _start, _length, _offset, cb) {
      pending.push(cb);
      if (pending.length === 4) for (const acknowledge of pending) acknowledge(null);
    },
    close(_handle, cb) { cb(null); }
  };
  try {
    await writeFile(path, Buffer.alloc(4 * 32768));
    await uploadPipeline(sftp, path, "/remote", {
      window: 4, idleMs: 1000,
      scheduleWrite: (write) => scheduleUploadWrite(connection, undefined, write)
    });
    assert.equal(pending.length, 4);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("terminal input delays writes until quiet and then restores concurrency", async (t) => {
  const connection = { sessions: new Set(["terminal"]) };
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(timers, "setTimeout", async (ms) => { now += ms; });
  noteTerminalInput(connection);
  let finish;
  const first = scheduleUploadWrite(connection, undefined, () => new Promise((resolve) => { finish = resolve; }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(now, 75);
  const second = scheduleUploadWrite(connection, undefined, () => "idle");
  assert.equal(await second, "idle");
  finish();
  await first;
});

test("continuous input caps each yield at 250 ms and a failed write releases the queue", async (t) => {
  const connection = { sessions: new Set(["terminal"]) };
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(timers, "setTimeout", async (ms) => {
    now += ms;
    if (now <= 500) noteTerminalInput(connection);
  });
  noteTerminalInput(connection);
  const starts = [];
  const first = scheduleUploadWrite(connection, undefined, () => {
    starts.push(now);
    throw new Error("write failed");
  });
  const second = scheduleUploadWrite(connection, undefined, () => starts.push(now));
  await assert.rejects(first, /write failed/);
  await second;
  assert.deepEqual(starts, [250, 500]);
});

test("aborting during the quiet window skips the write and releases the next upload", async () => {
  const connection = { sessions: new Set(["terminal"]) };
  const controller = new AbortController();
  noteTerminalInput(connection);
  const cancelled = scheduleUploadWrite(connection, controller.signal, () => assert.fail("cancelled write"));
  const next = scheduleUploadWrite(connection, undefined, () => "sent");
  await Promise.resolve();
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.equal(await next, "sent");
  await assert.rejects(scheduleUploadWrite(connection, controller.signal, () => assert.fail("aborted write")), { name: "AbortError" });
});

test("out-of-order writes advance only the contiguous prefix", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sftp-pipeline-"));
  const path = join(dir, "source");
  const source = Buffer.alloc(12288); for (let i = 0; i < source.length; i += 1) source[i] = i % 251;
  const data = Buffer.alloc(source.length);
  const seen = [];
  const sftp = {
    open(_path, _flags, cb) { cb(null, 1); },
    write(_handle, bytes, _start, length, offset, cb) {
      setTimeout(() => { bytes.copy(data, offset); cb(null); }, offset === 0 ? 30 : 0);
    },
    close(_handle, cb) { cb(null); }
  };
  try {
    await writeFile(path, source);
    await uploadPipeline(sftp, path, "/remote", { chunkBytes: 4096, window: 3, onProgress: (n) => seen.push(n) });
    assert.deepEqual(data, source);
    assert.deepEqual(seen, [0, 0, 12288]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("write failure and cancellation close the remote handle", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sftp-pipeline-"));
  const path = join(dir, "source");
  await writeFile(path, Buffer.alloc(100));
  try {
    for (const cancel of [false, true]) {
      let closed = false;
      const controller = new AbortController();
      const sftp = {
        open(_path, _flags, cb) { cb(null, 1); },
        write(_handle, _data, _start, _length, _offset, cb) { if (cancel) controller.abort(new Error("cancelled")); else cb(new Error("write failed")); },
        close(_handle, cb) { closed = true; cb(null); }
      };
      await assert.rejects(uploadPipeline(sftp, path, "/remote", { signal: controller.signal }), cancel ? /cancelled/ : /write failed/);
      assert.equal(closed, true);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
