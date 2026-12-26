import ssh2 from "ssh2";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter, getEventListeners } from "node:events";
import { setImmediate as tick } from "node:timers/promises";
import SshOpsService from "../src/index.js";
import { registerSshSessionTools } from "../src/tools/ssh-session.js";
import { registerBatchTools } from "../src/tools/batch.js";

function channel() {
  return Object.assign(new EventEmitter(), {
    stderr: new EventEmitter(), closes: 0, close() { this.closes++; }
  });
}

function setup() {
  const service = Object.create(SshOpsService.prototype);
  const conn = { id: "c", host: "local", loginShell: "sh", sessions: new Set(), reconnectWaiters: [], client: {} };
  service.config = { maxCommandOutputBytes: 4096 };
  service.sessions = new Map();
  service.exitedSessions = new Map();
  service.connections = new Map([[conn.id, conn]]);
  service.resolveConnection = () => ({ ok: true, connection: conn, connectionId: conn.id });
  service.resolveExecPolicy = () => undefined;
  const tools = {};
  const ctx = { tools: { register(tool) { tools[tool.name] = tool; } } };
  registerSshSessionTools(ctx, service);
  registerBatchTools(ctx, service);
  const controller = new AbortController();
  const run = (timeout_ms = 600000) => tools.ssh_exec.execute({ command: "sleep 300", timeout_ms }, { signal: controller.signal });
  return { service, conn, tools, controller, run };
}

test("SSH tools expose host timeouts and reject pre-cancelled calls", async () => {
  const { tools, controller } = setup();
  controller.abort();
  for (const [name, args] of Object.entries({
    ssh_exec: { command: "date" }, ssh_batch: { command: "date" },
    ssh_connect: { host: "local", username: "ops", auth: { kind: "password", password: "test" } },
    ssh_connect_profile: { resource: "local" }, ssh_write: { input: "date" }
  })) {
    assert.ok(tools[name].timeoutMs > 0, name);
    await assert.rejects(tools[name].execute(args, { signal: controller.signal }), /cancel|abort/i);
  }
});

test("stop settles ssh_exec without a remote close and leaves the connection reusable", { timeout: 2500 }, async () => {
  const { conn, controller, run, tools } = setup();
  const stream = channel();
  conn.client.exec = (_cmd, _opts, cb) => cb(null, stream);
  const pending = run();
  await tick();
  assert.equal(stream.listenerCount("data"), 1);
  controller.abort();
  await assert.rejects(pending, /cancelled/);
  assert.equal(stream.closes, 1);
  assert.equal(stream.listenerCount("data"), 0);
  assert.equal(stream.stderr.listenerCount("data"), 0);
  stream.emit("error", new Error("late close"));
  const next = channel();
  conn.client.exec = (_cmd, _opts, cb) => { cb(null, next); next.emit("close", 0); };
  assert.equal((await tools.ssh_exec.execute({ command: "date" })).exitCode, 0);
});

test("exec callback wait is bounded, including late callbacks and batch commands", { timeout: 2500 }, async () => {
  const { conn, controller, service, run } = setup();
  let opened;
  conn.client.exec = (_cmd, _opts, cb) => { opened = cb; };
  const pending = run();
  await tick();
  controller.abort();
  await assert.rejects(pending, /cancelled/);
  const late = channel();
  opened(null, late);
  assert.equal(late.closes, 1);
  await assert.rejects(runWithDeadline(service), /remote process/);
  const result = await service.execRawOnClient(conn.client, "date", 20);
  assert.equal(result.value.timedOut, true);
  const batch = channel();
  opened(null, batch);
  assert.equal(batch.closes, 1);
});

async function runWithDeadline(service) {
  const result = await service.executeCommand({ command: "date", timeoutMs: 30 });
  if (!result.ok) throw new Error(result.error.message);
}

test("stop during shared probe or reconnect releases only this caller and never sends its command", { timeout: 2500 }, async () => {
  for (const dead of [true, false]) {
    const { conn, controller, run, service } = setup();
    conn.dead = dead;
    conn.loginShell = undefined;
    let finish;
    service.resolveLoginShell = () => new Promise((resolve) => { finish = resolve; });
    let sent = false;
    conn.client.exec = () => { sent = true; };
    const pending = run();
    await tick();
    controller.abort();
    await assert.rejects(pending, /cancelled/);
    assert.equal(conn.reconnectWaiters.length, 0);
    finish?.("sh");
    await tick();
    assert.equal(sent, false);
    await assert.rejects(runWithDeadline(service), /timed out/);
    assert.equal(conn.reconnectWaiters.length, 0);
  }
});

test("cancelled ssh_write discards a late PTY without writing or selecting it", { timeout: 2500 }, async () => {
  const { conn, tools, service, controller } = setup();
  let opened;
  conn.client.shell = (_opts, cb) => { opened = cb; };
  const pending = tools.ssh_write.execute({ input: "date" }, { signal: controller.signal });
  await tick();
  controller.abort();
  await assert.rejects(pending, /abort/i);
  const late = channel();
  opened(null, late);
  await tick();
  assert.equal(late.closes, 1);
  assert.equal(service.sessions.size, 0);
  assert.equal(conn.sessions.size, 0);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("abort only tears down the pending ssh_connect", { timeout: 2500 }, async () => {
  const { tools, service, controller } = setup();
  let destroyed = false;
  service.connectClient = (record) => {
    record.pendingSocket = { destroy() { destroyed = true; } };
    return new Promise(() => {});
  };
  const pending = tools.ssh_connect.execute({ host: "local", username: "ops", auth: { kind: "password", password: "test" } }, { signal: controller.signal });
  await tick();
  controller.abort();
  await assert.rejects(pending, /cancelled/);
  assert.equal(destroyed, true);
  assert.deepEqual([...service.connections.keys()], ["c"]);
});

test("loopback SSH: stop an open channel, then execute again on the same transport", { timeout: 10000 }, async (t) => {
  const { conn, controller, run, tools } = setup();
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const server = new ssh2.Server({ hostKeys: [privateKey.export({ type: "pkcs1", format: "pem" })] });
  let started;
  const running = new Promise((resolve) => { started = resolve; });
  server.on("connection", (peer) => {
    peer.on("error", () => {});
    peer.on("authentication", (auth) => auth.accept());
    peer.on("ready", () => peer.on("session", (accept) => {
      accept().on("exec", (open, _reject, info) => {
        const stream = open();
        stream.resume();
        if (info.command.includes("sleep 300")) {
          stream.write("running");
          started({ closed: once(stream, "close") });
          return;
        }
        stream.write("second command");
        stream.exit(0);
        stream.end();
      });
    }));
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  conn.client = new ssh2.Client();
  t.after(() => conn.client.end());
  conn.client.connect({ host: "127.0.0.1", port: server.address().port, username: "ops", password: "fixture" });
  await once(conn.client, "ready");
  const pending = run(5000);
  const { closed } = await Promise.race([running, pending.then(() => assert.fail("command finished before cancellation"))]);
  controller.abort();
  await assert.rejects(pending, /cancelled/);
  await closed;
  const next = await tools.ssh_exec.execute({ command: "date", timeout_ms: 2000 });
  assert.equal(next.stdout, "second command");
});

test("stop waiting for a saved credential without initiating a delayed connection", async () => {
  const { controller, service, tools } = setup();
  const id = "11111111-1111-4111-8111-111111111111";
  service.agentAutoConnect = true;
  service.requireProfileTable = () => new Map([[id, { name: "lab", authKind: "password" }]]);
  let finish;
  service.resolveCredentialAuth = () => new Promise((resolve) => { finish = resolve; });
  let connected = false;
  service.connectInternal = () => { connected = true; };
  const pending = tools.ssh_connect_profile.execute({ resource: "lab" }, { signal: controller.signal });
  await tick();
  controller.abort();
  await assert.rejects(pending, /abort/i);
  finish({ kind: "password", password: "fixture" });
  await tick();
  assert.equal(connected, false);
});

test("cancelling network CLI polling leaves the operator's PTY open", async () => {
  const { conn, controller, service } = setup();
  const stream = channel();
  stream.write = () => {};
  const session = { stream, buffer: "<Switch>" };
  const pending = service.cliExecOnSession(conn, session, "display log", 60000, controller.signal);
  assert.equal(conn.cliBusy, true);
  controller.abort();
  await assert.rejects(pending, /abort/i);
  assert.equal(conn.cliBusy, false);
  assert.equal(stream.closes, 0);
  assert.equal(stream.listenerCount("data"), 0);
});
