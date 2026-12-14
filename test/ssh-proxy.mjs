// Outbound proxy client (SOCKS5 / HTTP CONNECT): the handshake, the failure
// codes, and the one subtle correctness rule — bytes the proxy already sent
// after its reply (the peer's SSH banner) must survive into the returned
// socket, or the SSH handshake dies for no visible reason.
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { once } from "node:events";
import { connectThroughProxy, isProxyAuthError, isTransientProxyError, ProxyError } from "../src/ssh-proxy.js";
import SshOpsService, { proxyDialTarget } from "../src/index.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Read one chunk from a socket, or fail with a readable message. */
async function readSome(socket, timeoutMs = 2000) {
  const timer = setTimeout(() => socket.destroy(new Error("test timed out waiting for data")), timeoutMs);
  try {
    const [chunk] = await once(socket, "data");
    return chunk;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Start a TCP server, return { port, close }. The accepted sockets are tracked
 * and destroyed on close: a proxy that never answers (the timeout case) leaves
 * a paused server-side socket whose EOF is never observed, and server.close()
 * would wait for it forever.
 */
async function listen(handler) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    handler(socket);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(resolve);
    })
  };
}

/**
 * A SOCKS5 server good enough for the client under test.
 * `replyCode` != 0 answers CONNECT with that failure; `auth` requires the
 * username/password exchange; `banner` is written in the SAME packet as the
 * CONNECT reply to exercise the residual-byte path.
 */
function socks5Server({ auth, replyCode = 0, banner = "", expectUser = "u", expectPass = "p" } = {}) {
  return async (socket) => {
    socket.on("error", () => {});
    let stage = "greeting";
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === "greeting" && buffer.length >= 2) {
        const methods = buffer.subarray(2, 2 + buffer[1]);
        buffer = buffer.subarray(2 + buffer[1]);
        if (auth && methods.includes(0x02)) {
          socket.write(Buffer.from([0x05, 0x02]));
          stage = "auth";
        } else {
          socket.write(Buffer.from([0x05, 0x00]));
          stage = "request";
        }
        return;
      }
      if (stage === "auth" && buffer.length >= 2) {
        const userLength = buffer[1];
        const user = buffer.subarray(2, 2 + userLength).toString();
        const passLength = buffer[2 + userLength];
        const pass = buffer.subarray(3 + userLength, 3 + userLength + passLength).toString();
        buffer = buffer.subarray(3 + userLength + passLength);
        if (user === expectUser && pass === expectPass) {
          socket.write(Buffer.from([0x01, 0x00]));
          stage = "request";
        } else {
          socket.write(Buffer.from([0x01, 0x01]));
        }
        return;
      }
      if (stage === "request" && buffer.length >= 5) {
        // 05 01 00 ATYP ADDR... PORT
        const atyp = buffer[3];
        let offset = 4;
        if (atyp === 0x03) offset = 5 + buffer[4];
        else if (atyp === 0x01) offset = 8;
        else if (atyp === 0x04) offset = 20;
        if (buffer.length < offset + 2) return;
        buffer = buffer.subarray(offset + 2);
        socket.write(Buffer.concat([Buffer.from([0x05, replyCode, 0x00, 0x01, 0, 0, 0, 0, 0, 0]), Buffer.from(banner)]));
        stage = "open";
      }
    });
  };
}

/** A minimal HTTP CONNECT proxy. */
function httpProxy({ status = 200, banner = "" } = {}) {
  return async (socket) => {
    socket.on("error", () => {});
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      if (!buffer.includes("\r\n\r\n")) return;
      buffer = "";
      const reason = status === 200 ? "Connection Established" : status === 407 ? "Proxy Authentication Required" : "Bad Gateway";
      socket.write(`HTTP/1.1 ${status} ${reason}\r\n\r\n${banner}`, "latin1");
    });
  };
}

test("SOCKS5 tunnel carries data both ways", async () => {
  // After the CONNECT reply the server echoes, so the assertion covers the
  // claim the feature rests on: the socket is a working byte pipe.
  const server = await listen((socket) => {
    let stage = "greeting";
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      if (stage === "echo") {
        socket.write(Buffer.concat([Buffer.from("ack:"), chunk]));
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === "greeting" && buffer.length >= 2) {
        buffer = buffer.subarray(2 + buffer[1]);
        socket.write(Buffer.from([0x05, 0x00]));
        stage = "request";
      }
      if (stage === "request" && buffer.length >= 10) {
        buffer = buffer.subarray(10);
        socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        stage = "echo";
      }
    });
  });
  try {
    const socket = await connectThroughProxy({ type: "socks5", host: "127.0.0.1", port: server.port }, { host: "10.0.0.5", port: 22 }, { timeoutMs: 2000 });
    socket.write("ping");
    assert.equal((await readSome(socket)).toString(), "ack:ping");
    socket.destroy();
  } finally {
    await server.close();
  }
});

test("SOCKS5 username/password is sent and a wrong password is proxy-auth", async () => {
  const server = await listen(socks5Server({ auth: true }));
  try {
    const socket = await connectThroughProxy(
      { type: "socks5", host: "127.0.0.1", port: server.port, username: "u" },
      { host: "10.0.0.5", port: 22 },
      { password: "p", timeoutMs: 2000 }
    );
    assert.equal(typeof socket.write, "function");
    socket.destroy();

    await assert.rejects(
      connectThroughProxy({ type: "socks5", host: "127.0.0.1", port: server.port, username: "u" }, { host: "10.0.0.5", port: 22 }, { password: "wrong", timeoutMs: 2000 }),
      (error) => error instanceof ProxyError && error.code === "proxy-auth" && isProxyAuthError(error) && !isTransientProxyError(error)
    );
  } finally {
    await server.close();
  }
});

test("SOCKS5 target-side failures are transient, policy refusals are not", async () => {
  // "Destination refused/unreachable" is what a rebooted host looks like. The
  // same failure reached directly is retried, so the proxied path must retry
  // too — otherwise a proxied resource stays dead until an operator steps in.
  for (const replyCode of [0x03, 0x04, 0x05, 0x06]) {
    const server = await listen(socks5Server({ replyCode }));
    try {
      await assert.rejects(
        connectThroughProxy({ type: "socks5", host: "127.0.0.1", port: server.port }, { host: "down.example", port: 22 }, { timeoutMs: 2000 }),
        (error) => error.code === "proxy-unreachable" && isTransientProxyError(error),
        `reply 0x${replyCode.toString(16)} must be transient`
      );
    } finally {
      await server.close();
    }
  }
  // The proxy saying "I will not do this" is permanent: retrying cannot help.
  for (const replyCode of [0x02, 0x07, 0x08]) {
    const server = await listen(socks5Server({ replyCode }));
    try {
      await assert.rejects(
        connectThroughProxy({ type: "socks5", host: "127.0.0.1", port: server.port }, { host: "blocked.example", port: 22 }, { timeoutMs: 2000 }),
        (error) => error.code === "proxy-refused" && !isTransientProxyError(error),
        `reply 0x${replyCode.toString(16)} must be permanent`
      );
    } finally {
      await server.close();
    }
  }
});

test("bytes the proxy pipelines after the reply reach the caller (SSH banner)", async () => {
  const server = await listen(socks5Server({ banner: "SSH-2.0-pipelined\r\n" }));
  try {
    const socket = await connectThroughProxy({ type: "socks5", host: "127.0.0.1", port: server.port }, { host: "target.example", port: 22 }, { timeoutMs: 2000 });
    const data = await readSome(socket);
    assert.equal(data.toString(), "SSH-2.0-pipelined\r\n");
    socket.destroy();
  } finally {
    await server.close();
  }
});

test("HTTP CONNECT success, 407 auth failure and 502 refusal", async () => {
  const ok = await listen(httpProxy({ banner: "SSH-2.0-http\r\n" }));
  try {
    const socket = await connectThroughProxy({ type: "http", host: "127.0.0.1", port: ok.port }, { host: "target.example", port: 22 }, { timeoutMs: 2000 });
    assert.equal((await readSome(socket)).toString(), "SSH-2.0-http\r\n");
    socket.destroy();
  } finally {
    await ok.close();
  }

  const unauthorized = await listen(httpProxy({ status: 407 }));
  try {
    await assert.rejects(
      connectThroughProxy({ type: "http", host: "127.0.0.1", port: unauthorized.port, username: "u" }, { host: "target.example", port: 22 }, { password: "p", timeoutMs: 2000 }),
      (error) => error.code === "proxy-auth"
    );
  } finally {
    await unauthorized.close();
  }

  // Gateway errors mean "the proxy could not reach the target": transient.
  for (const status of [502, 503, 504]) {
    const gateway = await listen(httpProxy({ status }));
    try {
      await assert.rejects(
        connectThroughProxy({ type: "http", host: "127.0.0.1", port: gateway.port }, { host: "target.example", port: 22 }, { timeoutMs: 2000 }),
        (error) => error.code === "proxy-unreachable" && isTransientProxyError(error),
        `status ${status} must be transient`
      );
    } finally {
      await gateway.close();
    }
  }

  // The proxy rejecting the request itself stays permanent.
  for (const status of [403, 501, 505]) {
    const rejected = await listen(httpProxy({ status }));
    try {
      await assert.rejects(
        connectThroughProxy({ type: "http", host: "127.0.0.1", port: rejected.port }, { host: "target.example", port: 22 }, { timeoutMs: 2000 }),
        (error) => error.code === "proxy-refused" && /status/.test(error.message),
        `status ${status} must be permanent`
      );
    } finally {
      await rejected.close();
    }
  }
});

test("HTTP CONNECT sends Proxy-Authorization only when a username is configured", async () => {
  let seen = "";
  const server = await listen(async (socket) => {
    socket.on("data", (chunk) => {
      seen += chunk.toString("latin1");
      if (seen.includes("\r\n\r\n")) socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    });
  });
  try {
    const socket = await connectThroughProxy({ type: "http", host: "127.0.0.1", port: server.port, username: "alice" }, { host: "target.example", port: 22 }, { password: "s3cret", timeoutMs: 2000 });
    assert.match(seen, /Proxy-Authorization: Basic /);
    assert.ok(seen.includes(Buffer.from("alice:s3cret").toString("base64")));
    socket.destroy();
  } finally {
    await server.close();
  }
});

test("a proxy that resets mid-handshake is transient, not a permanent refusal", async () => {
  // A proxy restart or load-balancer move surfaces as ECONNRESET. Treating it
  // as `proxy-refused` made the caller give up after one attempt.
  let accepts = 0;
  const server = await listen((socket) => { accepts += 1; socket.destroy(); });
  try {
    await assert.rejects(
      connectThroughProxy({ type: "socks5", host: "127.0.0.1", port: server.port }, { host: "10.0.0.5", port: 22 }, { timeoutMs: 2000 }),
      (error) => error.code === "proxy-unreachable" && isTransientProxyError(error)
    );
    assert.equal(accepts, 1, "connectThroughProxy itself makes one attempt; the retry policy lives in the caller");
  } finally {
    await server.close();
  }
});

test("an unresponsive proxy fails as proxy-unreachable within the deadline", async () => {
  const server = await listen((socket) => socket.on("error", () => {}));
  try {
    const started = Date.now();
    await assert.rejects(
      connectThroughProxy({ type: "socks5", host: "127.0.0.1", port: server.port }, { host: "target.example", port: 22 }, { timeoutMs: 250 }),
      (error) => error.code === "proxy-unreachable"
    );
    assert.ok(Date.now() - started < 2000, "deadline must be honoured");
  } finally {
    await server.close();
  }
});

test("a closed port is proxy-unreachable and marked transient", async () => {
  const server = await listen(() => {});
  const port = server.port;
  await server.close();
  await assert.rejects(
    connectThroughProxy({ type: "socks5", host: "127.0.0.1", port }, { host: "target.example", port: 22 }, { timeoutMs: 2000 }),
    (error) => error.code === "proxy-unreachable" && isTransientProxyError(error)
  );
});



test("an IPv6 target is encoded as a full 16-byte address (incl. IPv4-mapped)", async () => {
  let requested = null;
  const server = await listen((socket) => {
    let stage = "greeting";
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === "greeting" && buffer.length >= 2) {
        buffer = buffer.subarray(2 + buffer[1]);
        socket.write(Buffer.from([0x05, 0x00]));
        stage = "request";
      }
      if (stage !== "request" || buffer.length < 4) return;
      const atyp = buffer[3];
      const length = atyp === 0x04 ? 22 : atyp === 0x01 ? 10 : 4 + 1 + buffer[4] + 2;
      if (buffer.length < length) return;
      requested = Buffer.from(buffer.subarray(0, length));
      socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      stage = "done";
    });
  });
  try {
    const socket = await connectThroughProxy({ type: "socks5", host: "127.0.0.1", port: server.port }, { host: "::1", port: 22 }, { timeoutMs: 2000 });
    assert.equal(requested[3], 0x04, "IPv6 targets use ATYP 0x04");
    assert.equal(requested.subarray(4, 20).toString("hex"), "00000000000000000000000000000001", "the 16 address bytes encode ::1");
    socket.destroy();

    const mapped = await connectThroughProxy({ type: "socks5", host: "127.0.0.1", port: server.port }, { host: "::ffff:192.0.2.1", port: 22 }, { timeoutMs: 2000 });
    assert.equal(requested.subarray(4, 20).toString("hex"), "00000000000000000000ffffc0000201", "an embedded IPv4 tail decodes as two decimal-derived groups");
    mapped.destroy();
  } finally {
    await server.close();
  }
});

// ── wiring into the connection path ─────────────────────────────────────────
// The module-level tests above pass even when connectClient is wired wrong, so
// these drive the real service method against a recording proxy.

/** Service shell carrying only what connectClient touches. */
function makeService() {
  const service = Object.create(SshOpsService.prototype);
  service.config = { maxBufferBytes: 65536, maxCaptureBytes: 65536 };
  service.connections = new Map();
  service.ctx = {
    credentials: {
      async resolve() { return undefined; },
      async describe() { return { configured: false }; },
      async set() {},
      async unset() {}
    }
  };
  service.attachHostVerifier = () => {};
  service.persistFirstSeenHostKey = async () => {};
  service.log = () => {};
  service.sleep = async () => {};
  return service;
}

function makeRecord(proxyPort, overrides = {}) {
  return {
    id: "conn-1",
    client: null,
    hops: [],
    host: "target.example",
    port: 22,
    username: "root",
    profileId: undefined,
    hostKeyMode: "accept-new",
    connectConfig: { host: "target.example", port: 22, username: "root", readyTimeout: 2000 },
    proxy: { type: "socks5", host: "127.0.0.1", port: proxyPort },
    proxyPassword: undefined,
    pendingSocket: undefined,
    proxyJump: [],
    closing: false,
    dead: false,
    connecting: true,
    legacyAlgorithms: false,
    allowLegacyDowngrade: false,
    bannerRepair: false,
    kbdFallbackTried: false,
    hostKeyMismatch: null,
    authTracker: { kbdSeen: false, attempted: [] },
    ...overrides
  };
}

/** SOCKS5 proxy that records CONNECT destinations and then closes the tunnel. */
async function recordingProxy({ replyCode = 0 } = {}) {
  const destinations = [];
  const server = await listen((socket) => {
    let stage = "greeting";
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === "greeting" && buffer.length >= 2) {
        buffer = buffer.subarray(2 + buffer[1]);
        socket.write(Buffer.from([0x05, 0x00]));
        stage = "request";
      }
      if (stage !== "request" || buffer.length < 4) return;
      const atyp = buffer[3];
      const length = atyp === 0x04 ? 22 : atyp === 0x01 ? 10 : 4 + 1 + buffer[4] + 2;
      if (buffer.length < length) return;
      let host;
      if (atyp === 0x01) host = [...buffer.subarray(4, 8)].join(".");
      else if (atyp === 0x03) host = buffer.subarray(5, 5 + buffer[4]).toString();
      else host = "ipv6";
      destinations.push(`${host}:${buffer.readUInt16BE(length - 2)}`);
      socket.write(Buffer.from([0x05, replyCode, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      stage = "done";
      // No SSH server behind the tunnel: closing makes the chain fail fast.
      socket.end();
    });
  });
  return { destinations, port: server.port, close: server.close };
}

test("proxyDialTarget: the proxy wraps the FIRST JUMP when a chain exists", () => {
  const record = {
    connectConfig: { host: "target.example", port: 22 },
    proxyJump: [{ host: "jump.example", port: 2222 }]
  };
  assert.deepEqual(proxyDialTarget(record), { host: "jump.example", port: 2222 });
  assert.deepEqual(proxyDialTarget({ connectConfig: { host: "target.example", port: 22 }, proxyJump: [] }), { host: "target.example", port: 22 });
  assert.deepEqual(proxyDialTarget({ connectConfig: { host: "t", port: 22 }, proxyJump: [{ host: "j" }] }), { host: "j", port: 22 });
});

test("connectClient dials the jump host, not the target, when both a proxy and a chain are configured", async () => {
  const proxy = await recordingProxy();
  try {
    const service = makeService();
    const record = makeRecord(proxy.port, { proxyJump: [{ host: "jump.example", port: 2222, username: "ops", auth: { kind: "password", password: "x" } }] });
    await service.connectClient(record, 0);
    assert.deepEqual(proxy.destinations, ["jump.example:2222"], "the proxy must tunnel to the first jump host");
  } finally {
    await proxy.close();
  }
});

test("exhausted retries at the proxy stage keep the proxy code, not connect-failed", async () => {
  // Flattening this to connect-failed made the diagnostic report say
  // "network failed" for a proxy problem, which points the operator at the
  // wrong system.
  const server = await listen(() => {}); // accepts, never answers
  try {
    const service = makeService();
    const record = {
      id: "c-proxy-code", client: null, hops: [], host: "t.example", port: 22, username: "root",
      profileId: undefined, hostKeyMode: "accept-new",
      connectConfig: { host: "t.example", port: 22, username: "root", readyTimeout: 400 },
      proxy: { type: "socks5", host: "127.0.0.1", port: server.port },
      proxyPassword: undefined, pendingSocket: undefined, proxyJump: [], closing: false, dead: false,
      connecting: true, legacyAlgorithms: false, allowLegacyDowngrade: false, bannerRepair: false,
      kbdFallbackTried: false, hostKeyMismatch: null, authTracker: { kbdSeen: false, attempted: [] }
    };
    const result = await SshOpsService.prototype.connectClient.call(service, record, 0);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "proxy-unreachable");
  } finally {
    await server.close();
  }
});

test("a refused tunnel is not retried and keeps its own error code", async () => {
  const proxy = await recordingProxy({ replyCode: 0x02 });
  try {
    const service = makeService();
    const record = makeRecord(proxy.port);
    const result = await service.connectClient(record, 3);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "proxy-refused", "the code must not be flattened to connect-failed");
    assert.equal(proxy.destinations.length, 1, "a permanent refusal must not spend the retry budget");
  } finally {
    await proxy.close();
  }
});

test("destroying the socket wakes the handshake immediately instead of waiting for the deadline", async () => {
  const server = await listen(() => {}); // accepts, never answers
  try {
    const started = Date.now();
    let dialed = null;
    const attempt = connectThroughProxy({ type: "socks5", host: "127.0.0.1", port: server.port }, { host: "10.0.0.5", port: 22 }, { timeoutMs: 5000, onSocket: (socket) => { dialed = socket; } });
    // Wait until the dial completed and the handshake is pending, then cancel
    // the way cancelProfileConnect does: destroy the published socket.
    while ((dialed === null || dialed.connecting) && Date.now() - started < 2000) await sleep(10);
    assert.ok(dialed !== null, "onSocket must fire before the handshake finishes");
    assert.equal(dialed.connecting, false, "the dial completed; this covers the handshake phase");
    dialed.destroy();
    // "The proxy went away mid-handshake" is transient: a restart or a
    // load-balancer drain looks exactly like this.
    await assert.rejects(attempt, (error) => error.code === "proxy-unreachable");
    assert.ok(Date.now() - started < 2000, `destroy must wake the handshake promptly, took ${Date.now() - started}ms`);
  } finally {
    await server.close();
  }
});

test("onSocket publishes the socket before the dial completes, so cancel can interrupt it", async (t) => {
  // Check synchronously, before yielding to the event loop. A remote TEST-NET
  // address may be rejected immediately or intercepted by a local VPN.
  const server = await listen(() => {});
  t.after(() => server.close());
  let published = null;
  const started = Date.now();
  const attempt = connectThroughProxy(
    { type: "socks5", host: "127.0.0.1", port: server.port },
    { host: "10.0.0.5", port: 22 },
    { timeoutMs: 5000, onSocket: (socket) => { published = socket; } }
  );
  assert.ok(published !== null, "the socket must be published while the dial is still in flight");
  assert.equal(published.connecting, true, "the dial has not completed yet");
  published.destroy();
  await assert.rejects(attempt, (error) => error.code === "proxy-unreachable");
  assert.ok(Date.now() - started < 2000, `destroy must interrupt the dial promptly, took ${Date.now() - started}ms`);
});

test("cancelProfileConnect destroys the socket a proxy handshake is using", async () => {
  const server = await listen(() => {}); // accepts, never answers
  try {
    const socket = net.createConnection({ host: "127.0.0.1", port: server.port });
    await once(socket, "connect");
    const service = makeService();
    service.connections.set("conn-1", { connecting: true, profileId: "profile-1", closing: false, hops: [], client: null, pendingSocket: socket });
    const cancelled = await service.cancelProfileConnect({ profileId: "profile-1" });
    assert.equal(cancelled.value.cancelled, 1);
    assert.equal(socket.destroyed, true, "the in-flight proxy socket must be destroyed, not waited on");
  } finally {
    await server.close();
  }
});

test("HTTP CONNECT refuses a target host that would inject headers", async () => {
  const server = await listen(async (socket) => socket.on("data", () => {}));
  try {
    await assert.rejects(
      connectThroughProxy({ type: "http", host: "127.0.0.1", port: server.port }, { host: "evil.example\r\nX-Injected: 1", port: 22 }, { timeoutMs: 2000 }),
      (error) => error.code === "proxy-refused" && /invalid in an HTTP CONNECT/.test(error.message)
    );
  } finally {
    await server.close();
  }
});

test("switching proxies sends the new password only to the new HTTP endpoint", async (t) => {
  const seen = [];
  const endpoint = (name) => listen((socket) => socket.once("data", (data) => {
    seen.push([name, data.toString().match(/Proxy-Authorization: Basic (\S+)/i)?.[1]]);
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  }));
  const a = await endpoint("a"), b = await endpoint("b");
  t.after(() => Promise.all([a.close(), b.close()]));
  const service = makeService();
  const profiles = new Map(), vault = new Map();
  service.requireProfileTable = () => ({ get: (id) => profiles.get(id), put: (id, value) => profiles.set(id, value) });
  service.ctx.credentials.resolve = async (key) => vault.get(key);
  service.ctx.credentials.unset = async (key) => vault.delete(key);
  const save = async (port, password, profileId) => {
    const result = await service.profileSave({
      profileId, name: "target", host: "target.example", username: "root", authKind: "password",
      proxy: { type: "http", host: "127.0.0.1", port, username: "svc" }
    });
    assert.equal(result.ok, true);
    vault.set(result.value.credentialRefs.proxyPassword, { value: password });
    const id = result.value.profile.profileId;
    return makeRecord(port, { ...profiles.get(id), profileId: id });
  };
  const old = await save(a.port, "old");
  await service.connectClient(old, 0);
  const current = await save(b.port, "new", old.profileId);
  assert.equal((await service.connectClient(old, 0)).error.code, "route-changed");
  await service.connectClient(current, 0);
  assert.deepEqual(seen, [["a", Buffer.from("svc:old").toString("base64")], ["b", Buffer.from("svc:new").toString("base64")]]);
});
