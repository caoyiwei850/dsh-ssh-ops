// terminalStream host generator: buffered-output handover, live push, idle
// keepalive heartbeat, exit termination, abort cleanup, and per-listener
// isolation. Uses the prototype stub — no ssh2 transport.
import assert from "node:assert/strict";
import SshOpsService from "../src/index.js";
import { STREAM_CHUNK_BYTES } from "../src/terminal-output.js";

function makeService(heartbeatMs = 40) {
  const service = Object.create(SshOpsService.prototype);
  service.config = { streamHeartbeatMs: heartbeatMs };
  service.connections = new Map();
  service.sessions = new Map();
  service.exitedSessions = new Map();
  return service;
}

function attachSession(service, sessionId) {
  const session = {
    id: sessionId,
    connectionId: "c1",
    buffer: "",
    captureBuffer: "",
    waiters: [],
    streamListeners: new Set(),
    exited: null,
    stream: { write() {} }
  };
  const conn = { id: "c1", sessions: new Set([sessionId]) };
  service.sessions.set(sessionId, session);
  service.connections.set("c1", conn);
  return session;
}

function decodeItem(item) {
  assert.equal(item.ok, true, JSON.stringify(item));
  return {
    data: item.value.data ? Buffer.from(item.value.data, "base64").toString("utf8") : "",
    exit: item.value.exit
  };
}

// ── missing session yields one error envelope and ends ──
{
  const service = makeService();
  const gen = service.terminalStream({ sessionId: "ghost" });
  const first = await gen.next();
  assert.equal(first.value.ok, false);
  assert.equal(first.value.error.code, "no-session");
  assert.equal((await gen.next()).done, true);
}

// ── buffered output is handed over on attach, then live push flows ──
{
  const service = makeService();
  const session = attachSession(service, "s1");
  session.buffer = "MOTD\r\n"; // arrived before the client subscribed

  const gen = service.terminalStream({ sessionId: "s1" });
  const first = await gen.next();
  assert.deepEqual(decodeItem(first.value), { data: "MOTD\r\n", exit: null });

  // Live output lands on the next tick.
  const pending = gen.next();
  await new Promise((resolve) => setTimeout(resolve, 5));
  service.appendSessionOutput(session, "hello\r\n");
  const second = await pending;
  assert.deepEqual(decodeItem(second.value), { data: "hello\r\n", exit: null });

  await gen.return();
}

// ── idle terminal emits keepalive heartbeats so the client can tell
//    quiet-but-alive from a dead mux ──
{
  const service = makeService(20);
  attachSession(service, "s1");
  const gen = service.terminalStream({ sessionId: "s1" });
  const first = await gen.next();
  assert.deepEqual(decodeItem(first.value), { data: "", exit: null }, "heartbeat item on an idle terminal");
  await gen.return();
}

// ── session exit terminates the stream with the exit item ──
{
  const service = makeService(20);
  const session = attachSession(service, "s1");
  const gen = service.terminalStream({ sessionId: "s1" });
  await gen.next(); // heartbeat

  const pending = gen.next();
  session.exited = { code: 0 };
  service.notifyStreamListeners(session, "");
  const final = await pending;
  assert.deepEqual(decodeItem(final.value), { data: "", exit: { code: 0 } });
  assert.equal((await gen.next()).done, true);
  assert.equal(session.streamListeners.size, 0, "listener removed after exit");
}

// ── client abort stops the generator and cleans up the listener ──
{
  const service = makeService(20);
  const session = attachSession(service, "s1");
  const controller = new AbortController();
  const gen = service.terminalStream({ sessionId: "s1" }, controller.signal);
  await gen.next();
  controller.abort();
  const stopped = await gen.next();
  assert.equal(stopped.done, true, "abort ends the stream");
  assert.equal(session.streamListeners.size, 0);
}

// ── output survives abort in the shared journal; readers never copy it back ──
{
  const service = makeService(20);
  const session = attachSession(service, "s1");
  const controller = new AbortController();
  const gen = service.terminalStream({ sessionId: "s1" }, controller.signal);
  await gen.next(); // heartbeat establishes the listener

  // Output lands while the client is waiting, then the view disappears.
  const pending = gen.next();
  await new Promise((resolve) => setTimeout(resolve, 5));
  service.appendSessionOutput(session, "lost-without-handback\r\n");
  assert.equal(session.buffer, "lost-without-handback\r\n", "legacy poll buffer remains independent");
  controller.abort();
  await pending;

  assert.equal(session.streamListeners.size, 0, "listener removed");
  assert.equal(service.terminalOutput(session).read().data, "lost-without-handback\r\n", "journal retains the event once");

  // The next attach replays exactly that output, once — no duplication.
  const next = service.terminalStream({ sessionId: "s1" });
  const first = await next.next();
  assert.deepEqual(decodeItem(first.value), { data: "lost-without-handback\r\n", exit: null });
  assert.equal(session.buffer, "lost-without-handback\r\n", "stream attach does not consume the legacy poll buffer");
  await next.return();
}

// ── normal delivery never duplicates: yielded data does not return to the buffer ──
{
  const service = makeService(20);
  const session = attachSession(service, "s1");
  const controller = new AbortController();
  const gen = service.terminalStream({ sessionId: "s1" }, controller.signal);
  await gen.next();
  const pending = gen.next();
  await new Promise((resolve) => setTimeout(resolve, 5));
  service.appendSessionOutput(session, "delivered\r\n");
  const item = await pending;
  assert.equal(decodeItem(item.value).data, "delivered\r\n");
  controller.abort();
  await gen.next();
  assert.equal(service.terminalOutput(session).read(item.value.value.offset).data, "", "resume offset skips consumed output");
}

// ── two concurrent consumers each receive the full output ──
{
  const service = makeService(20);
  const session = attachSession(service, "s1");
  const genA = service.terminalStream({ sessionId: "s1" });
  const genB = service.terminalStream({ sessionId: "s1" });
  await genA.next();
  await genB.next();

  const pendingA = genA.next();
  const pendingB = genB.next();
  await new Promise((resolve) => setTimeout(resolve, 5));
  service.appendSessionOutput(session, "broadcast");
  const [a, b] = await Promise.all([pendingA, pendingB]);
  assert.equal(decodeItem(a.value).data, "broadcast");
  assert.equal(decodeItem(b.value).data, "broadcast", "listeners are independent, not competing like waiters");
  await genA.return();
  await genB.return();
}

// ── a cold attach gets a bounded tail, never the whole retained history ──
// A page reload has no offset to resume from. Replaying the full 2 MiB buffer
// for every open server on load is what made a reload look frozen over a
// tunnelled link, so a cold attach is clamped to a fixed byte budget.
{
  const service = makeService(20);
  service.config.streamAttachTailBytes = 64;
  service.config.streamChunkBytes = 1024;
  const session = attachSession(service, "s1");
  const history = "0123456789".repeat(20); // 200 chars, tail 64 keeps the last 64
  session.buffer = history;

  const gen = service.terminalStream({ sessionId: "s1" });
  const first = await gen.next();
  const item = decodeItem(first.value);
  assert.equal(item.data, history.slice(-64), "only the tail of the journal is replayed");
  assert.equal(item.data.length, 64);
  assert.equal(first.value.value.offset, 200, "the item's offset is the journal end");
  await gen.return();
}

// ── every item is wire-sized, and offsets stay contiguous across the chunks ──
{
  const service = makeService(20);
  service.config.streamAttachTailBytes = 4096;
  service.config.streamChunkBytes = 100;
  const session = attachSession(service, "s1");
  session.buffer = "abcdefghij".repeat(20); // 200 chars

  const gen = service.terminalStream({ sessionId: "s1" });
  let text = "";
  let previousOffset = 0;
  for (let index = 0; index < 2; index++) {
    const item = await gen.next();
    const value = item.value.value;
    assert.ok(Buffer.from(value.data, "base64").length <= 100, "one item never exceeds the chunk size");
    assert.equal(value.startOffset, previousOffset, "each item starts exactly where the previous one ended");
    text += decodeItem(item.value).data;
    previousOffset = value.offset;
  }
  assert.equal(previousOffset, 200, "offsets reach the journal end");
  assert.equal(text, session.buffer, "chunks reassemble the replay exactly, without loss");
  await gen.return();
}

// ── a surrogate pair is never split across two items ──
{
  const service = makeService(20);
  service.config.streamAttachTailBytes = 4096;
  service.config.streamChunkBytes = 1; // still fits a complete code point
  const session = attachSession(service, "s1");
  session.buffer = "ab😀cd";

  const gen = service.terminalStream({ sessionId: "s1" });
  let text = "";
  for (let index = 0; index < 3; index++) {
    const item = await gen.next();
    if (item.done) break;
    text += decodeItem(item.value).data;
  }
  assert.equal(text, "ab😀cd", "no lone surrogates reach the terminal");
  await gen.return();
}

// ── Unicode replay obeys the default Base64 payload budget ──
{
  const service = makeService();
  service.config.streamAttachTailBytes = 512 * 1024;
  const session = attachSession(service, "s1");
  session.buffer = "汉😀".repeat(STREAM_CHUNK_BYTES);
  session.exited = { code: 0 };
  const gen = service.terminalStream({ sessionId: "s1" });
  let offset = 0;
  let text = "";
  let chunks = 0;
  for await (const item of gen) {
    const value = item.value;
    assert.equal(value.startOffset, offset);
    assert.ok(value.data.length <= 64 * 1024, "Base64 data fits even for multibyte output");
    offset = value.offset;
    text += decodeItem(item).data;
    chunks++;
  }
  assert.ok(chunks > 1);
  assert.equal(offset, session.buffer.length);
  assert.equal(text, session.buffer);
}

// ── cancelling a multi-chunk replay stops both cold and resumed streams ──
for (const after of [undefined, 0]) {
  const service = makeService();
  service.config.streamChunkBytes = 4;
  const session = attachSession(service, "s1");
  session.buffer = "abcdefghij";
  const controller = new AbortController();
  const gen = service.terminalStream({ sessionId: "s1", after }, controller.signal);
  assert.equal(decodeItem((await gen.next()).value).data, "abcd");
  controller.abort();
  assert.equal((await gen.next()).done, true);
  assert.equal(session.streamListeners.size, 0);
}

// ── an explicit offset stays strictly incremental: the tail clamp is cold-only ──
{
  const service = makeService(20);
  service.config.streamAttachTailBytes = 64;
  service.config.streamChunkBytes = 1024;
  const session = attachSession(service, "s1");
  session.buffer = "y".repeat(200);

  const gen = service.terminalStream({ sessionId: "s1", after: 150 });
  const first = await gen.next();
  assert.equal(decodeItem(first.value).data, "y".repeat(50), "resume replays every byte after the offset");
  await gen.return();
}

// ── exit rides on the last chunk so the client writes output before the notice ──
{
  const service = makeService(20);
  service.config.streamAttachTailBytes = 4096;
  service.config.streamChunkBytes = 4;
  const session = attachSession(service, "s1");
  session.buffer = "0123456789";
  session.exited = { code: 7 };

  const gen = service.terminalStream({ sessionId: "s1", after: 0 });
  let text = "";
  let exit = null;
  let items = 0;
  for (;;) {
    const next = await gen.next();
    if (next.done) break;
    items++;
    text += decodeItem(next.value).data;
    exit = next.value.value.exit;
    if (exit !== null) break;
  }
  assert.equal(text, "0123456789");
  assert.ok(items >= 3, "a 10-byte replay at 4 bytes per item arrives in several frames");
  assert.deepEqual(exit, { code: 7 }, "the exit item closes the stream after the output");
  await gen.return();
  assert.equal(session.streamListeners.size, 0);
}

console.log("terminal stream: handover, push, heartbeat, exit, abort, multi-listener, bounded attach: all cases passed");
