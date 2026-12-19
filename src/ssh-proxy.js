/**
 * Outbound proxy client for the SSH transport: SOCKS5 (RFC 1928) and HTTP
 * CONNECT. Returns a socket that ssh2 accepts as `connect({ sock })`, so the
 * rest of the connection path (banner repair, host-key TOFU, auth, keepalive,
 * reconnect) stays exactly as it is.
 *
 * Why this exists: ssh2 dials TCP itself and ignores HTTP_PROXY/ALL_PROXY, and
 * ProxyJump needs a reachable SSH host as the first hop. On networks where the
 * only way out is a proxy, neither helps.
 *
 * Semantics: the proxy wraps the FIRST TCP dial of a connection — the target
 * when there is no jump chain, otherwise the first jump host. Later hops travel
 * inside that transport and never see the proxy. This mirrors OpenSSH, where
 * ProxyCommand applies to the connection the invoking client itself makes.
 *
 * Security: the password is only ever written into the handshake bytes. It is
 * not logged, not returned, and not embedded in any message (see the error
 * texts below — they name the endpoint, never the credential).
 */
import net from "node:net";
import { isTransientConnectError } from "./net-errors.js";

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_HEADER_BYTES = 16 * 1024;

/**
 * SOCKS5 reply codes that mean "the target cannot be reached right now" rather
 * than "this proxy will not do it". A rebooted host or a momentarily downed
 * network is exactly what the connect retry policy exists for; treating these
 * as permanent made a proxied resource stay dead until the operator intervened,
 * while the same host reached directly retried normally.
 */
const SOCKS5_TRANSIENT_REPLIES = new Set([0x03, 0x04, 0x05, 0x06]);

/** SOCKS5 reply codes (RFC 1928 §6) mapped to operator-readable reasons. */
const SOCKS5_REPLIES = Object.freeze({
  0x01: "general SOCKS server failure",
  0x02: "connection not allowed by ruleset",
  0x03: "network unreachable",
  0x04: "host unreachable",
  0x05: "connection refused by destination",
  0x06: "TTL expired",
  0x07: "command not supported",
  0x08: "address type not supported"
});

/** A proxy failure with a stable code the caller maps to retry/no-retry. */
export class ProxyError extends Error {
  constructor(code, message, endpoint) {
    super(endpoint === undefined ? message : `${endpoint}: ${message}`);
    this.name = "ProxyError";
    this.code = code;
  }
}

/** Authentication failures are permanent: retrying them only risks a lockout. */
export function isProxyAuthError(error) {
  return error?.code === "proxy-auth";
}

/** Whether a proxy failure is worth the normal connect retry/backoff. */
export function isTransientProxyError(error) {
  return error?.code === "proxy-unreachable";
}

/** Bytes may arrive while we parse the handshake; keep them ordered. */
class HandshakeReader {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.failure = null;
    this.waiting = null;
    this.onData = (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.wake();
    };
    this.onEnd = () => {
      // FIN and RST both mean "the proxy went away mid-handshake" — a restart
      // or a load-balancer drain does either. Classifying FIN as a permanent
      // refusal made one of the two indistinguishable cases give up at once.
      this.failure ??= new ProxyError("proxy-unreachable", "proxy closed the connection before completing the handshake");
      this.wake();
    };
    this.onError = (error) => {
      this.failure ??= error;
      this.wake();
    };
    this.onClose = () => {
      // destroy() emits "close" but NOT "end"/"error" on this platform, so a
      // cancelled connect would otherwise only wake up when the deadline fires.
      this.failure ??= new ProxyError("proxy-unreachable", "proxy connection closed before completing the handshake");
      this.wake();
    };
    socket.on("data", this.onData);
    socket.once("end", this.onEnd);
    socket.once("error", this.onError);
    socket.once("close", this.onClose);
  }

  wake() {
    const resolver = this.waiting;
    this.waiting = null;
    resolver?.();
  }

  wait() {
    return new Promise((resolve) => {
      this.waiting = resolve;
    });
  }

  /** Read exactly `count` bytes, or throw whatever ended the stream. */
  async take(count) {
    while (this.buffer.length < count) {
      if (this.failure !== null) throw this.failure;
      await this.wait();
    }
    return this.split(count);
  }

  /** Read up to and including `delimiter`. */
  async takeUntil(delimiter) {
    for (;;) {
      const at = this.buffer.indexOf(delimiter);
      if (at >= 0) return this.split(at + delimiter.length);
      if (this.buffer.length > MAX_HEADER_BYTES) throw new ProxyError("proxy-refused", "proxy response header is too large");
      if (this.failure !== null) throw this.failure;
      await this.wait();
    }
  }

  split(count) {
    const head = this.buffer.subarray(0, count);
    this.buffer = this.buffer.subarray(count);
    return head;
  }

  /**
   * Detach from the socket and return the unconsumed bytes. A proxy may send
   * the peer's first bytes (the SSH banner) in the same packet as its reply;
   * those bytes must be pushed back or the handshake fails for no visible
   * reason.
   */
  release() {
    this.socket.off("data", this.onData);
    this.socket.off("end", this.onEnd);
    this.socket.off("error", this.onError);
    this.socket.off("close", this.onClose);
    const rest = this.buffer;
    this.buffer = Buffer.alloc(0);
    return rest;
  }
}

/** Open the raw TCP connection to the proxy itself. */
async function dialProxy(socket, endpoint, timeoutMs) {
  // Standing listener: an 'error' emission with no listener crashes the host.
  socket.on("error", () => {});
  socket.setNoDelay?.(true);
  await new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      socket.destroy();
      done(new ProxyError("proxy-unreachable", `proxy did not accept the connection within ${timeoutMs}ms`, endpoint));
    }, timeoutMs);
    const done = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("connect", onConnect);
      socket.off("error", onError);
      socket.off("close", onClose);
      if (error) reject(error);
      else resolve();
    };
    const onConnect = () => done(null);
    const onError = (error) => done(new ProxyError("proxy-unreachable", error.message, endpoint));
    // A cancelled connect destroys this socket while the dial is still in
    // flight; without this the promise would only settle when the timer fires.
    const onClose = () => done(new ProxyError("proxy-unreachable", "proxy connection closed while dialing", endpoint));
    socket.once("connect", onConnect);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
  return socket;
}

function socks5Error(code, endpoint) {
  if (code === 0x00) return null;
  // 0x02 (ruleset) and 0x07/0x08 (unsupported command/address) stay permanent:
  // the proxy is telling us it will never do this, not that the target is down.
  const transient = SOCKS5_TRANSIENT_REPLIES.has(code);
  return new ProxyError(
    transient ? "proxy-unreachable" : "proxy-refused",
    `SOCKS5 proxy refused the connection: ${SOCKS5_REPLIES[code] ?? `reply code ${code}`}`,
    endpoint
  );
}

async function socks5Handshake(socket, reader, proxy, password, target, endpoint) {
  const wantsAuth = typeof proxy.username === "string" && proxy.username !== "";
  socket.write(Buffer.from(wantsAuth ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00]));
  const [version, method] = await reader.take(2);
  if (version !== 0x05) throw new ProxyError("proxy-refused", "proxy did not answer with SOCKS5", endpoint);
  if (method === 0x02 && wantsAuth) {
    const user = Buffer.from(proxy.username ?? "", "utf8");
    const secret = Buffer.from(password ?? "", "utf8");
    if (user.length > 255 || secret.length > 255) throw new ProxyError("proxy-auth", "proxy username or password is too long", endpoint);
    socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([secret.length]), secret]));
    const [, status] = await reader.take(2);
    if (status !== 0x00) throw new ProxyError("proxy-auth", "SOCKS5 proxy rejected the username or password", endpoint);
  } else if (method !== 0x00) {
    throw new ProxyError("proxy-auth", "SOCKS5 proxy offered no acceptable authentication method", endpoint);
  }

  const host = target.host;
  const family = net.isIP(host);
  let address;
  if (family === 4) {
    address = Buffer.concat([Buffer.from([0x01]), Buffer.from(host.split(".").map(Number))]);
  } else if (family === 6) {
    const groups = expandIpv6(host);
    if (groups === null) throw new ProxyError("proxy-refused", "target is not a valid IPv6 literal", endpoint);
    address = Buffer.from([0x04]);
    for (const part of groups) address = Buffer.concat([address, Buffer.from([(part >> 8) & 0xff, part & 0xff])]);
  } else {
    const name = Buffer.from(host, "utf8");
    if (name.length === 0 || name.length > 255) throw new ProxyError("proxy-refused", "target host name is not valid for SOCKS5", endpoint);
    address = Buffer.concat([Buffer.from([0x03, name.length]), name]);
  }
  const port = Buffer.from([(target.port >> 8) & 0xff, target.port & 0xff]);
  socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), address, port]));

  const [, reply, , atyp] = await reader.take(4);
  const failure = socks5Error(reply, endpoint);
  if (failure !== null) throw failure;
  // Consume the bound address so no reply bytes leak into the SSH handshake.
  if (atyp === 0x01) await reader.take(4);
  else if (atyp === 0x04) await reader.take(16);
  else if (atyp === 0x03) { const length = (await reader.take(1))[0]; await reader.take(length); }
  else throw new ProxyError("proxy-refused", `SOCKS5 proxy answered with unsupported address type ${atyp}`, endpoint);
  await reader.take(2);
}

/**
 * Expand an IPv6 literal (including `::`) into eight 16-bit groups. A trailing
 * embedded IPv4 (`::ffff:192.0.2.1`) is two groups and decodes as decimal — a
 * plain parseInt(..., 16) would read "192.0.2.1" as one bogus group and send
 * the packet to the wrong address.
 */
function expandIpv6(text) {
  const halves = text.split("::");
  const head = halves[0] === "" ? [] : halves[0].split(":");
  const tail = halves.length > 1 ? (halves[1] === "" ? [] : halves[1].split(":")) : [];
  const weight = (group) => (group.includes(".") ? 2 : 1);
  const used = [...head, ...tail].reduce((total, group) => total + weight(group), 0);
  const fill = halves.length > 1 ? 8 - used : 0;
  const tokens = [...head, ...Array.from({ length: Math.max(0, fill) }, () => "0"), ...tail];
  const groups = [];
  for (const token of tokens) {
    if (token.includes(".")) {
      const octets = token.split(".").map(Number);
      if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return null;
      groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      continue;
    }
    const value = Number.parseInt(token === "" ? "0" : token, 16);
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) return null;
    groups.push(value);
  }
  return groups.length === 8 ? groups : null;
}

async function httpHandshake(socket, reader, proxy, password, target, endpoint) {
  // The target host lands verbatim in the request line, so control characters
  // and whitespace would inject extra headers into the CONNECT request.
  if (/[\x00-\x1f\x7f\s]/.test(target.host)) {
    throw new ProxyError("proxy-refused", "target host contains characters that are invalid in an HTTP CONNECT request", endpoint);
  }
  const authority = target.host.includes(":") ? `[${target.host}]:${target.port}` : `${target.host}:${target.port}`;
  const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
  if (typeof proxy.username === "string" && proxy.username !== "") {
    const token = Buffer.from(`${proxy.username}:${password ?? ""}`, "utf8").toString("base64");
    lines.push(`Proxy-Authorization: Basic ${token}`);
  }
  socket.write(`${lines.join("\r\n")}\r\n\r\n`);
  // A proxy may answer with interim 1xx responses before the final status
  // (RFC 9110 §15.2), and the reason phrase/casing is not ours to depend on.
  for (;;) {
    const header = (await reader.takeUntil(Buffer.from("\r\n\r\n"))).toString("latin1");
    const statusLine = header.split("\r\n", 1)[0] ?? "";
    const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/i.exec(statusLine.trim());
    if (match === null) throw new ProxyError("proxy-refused", "proxy answered with an invalid HTTP response", endpoint);
    const status = Number(match[1]);
    if (status === 407) throw new ProxyError("proxy-auth", "HTTP proxy rejected the username or password", endpoint);
    if (status >= 100 && status < 200) continue; // interim: read the real answer
    // 502/503/504 come from the proxy/gateway failing to reach the target, which
    // is transient for the same reason SOCKS5 0x03-0x06 is. 4xx and 501/505 are
    // the proxy rejecting the request itself: retrying cannot help.
    if (status === 502 || status === 503 || status === 504) {
      throw new ProxyError("proxy-unreachable", `HTTP proxy could not reach the target (status ${status})`, endpoint);
    }
    if (status < 200 || status > 299) throw new ProxyError("proxy-refused", `HTTP proxy refused the tunnel (status ${status})`, endpoint);
    return;
  }
}

/**
 * Establish the tunnel and hand back a connected socket with every byte the
 * proxy already sent pushed back onto the stream.
 *
 * @param {{type: "socks5"|"http", host: string, port: number, username?: string}} proxy
 * @param {{host: string, port: number}} target
 * @param {{password?: string, timeoutMs?: number, onSocket?: (socket: import("node:net").Socket) => void}} [options]
 * @returns {Promise<import("node:net").Socket>}
 */
export async function connectThroughProxy(proxy, target, { password, timeoutMs = DEFAULT_TIMEOUT_MS, onSocket } = {}) {
  const endpoint = `${proxy.host}:${proxy.port}`;
  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, DEFAULT_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
  // ONE deadline covers dial + handshake. Two independent timers would let a
  // single attempt take twice the budget the caller asked for, and a caller
  // that retries multiplies that.
  const deadline = Date.now() + budget;
  const remaining = () => Math.max(1, deadline - Date.now());
  // Publish the socket BEFORE dialing: cancellation has to reach a connection
  // that is still in SYN_SENT, not only one that already reached the proxy.
  const socket = net.createConnection({ host: proxy.host, port: proxy.port });
  if (typeof onSocket === "function") {
    try { onSocket(socket); } catch {}
  }
  try {
    await dialProxy(socket, endpoint, remaining());
  } catch (error) {
    socket.destroy();
    throw error;
  }
  const reader = new HandshakeReader(socket);
  let timer;
  try {
    const handshake = proxy.type === "http"
      ? httpHandshake(socket, reader, proxy, password, target, endpoint)
      : socks5Handshake(socket, reader, proxy, password, target, endpoint);
    // The losing side of the race must not surface as an unhandled rejection.
    handshake.catch(() => {});
    await Promise.race([
      handshake,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new ProxyError("proxy-unreachable", `proxy handshake did not finish within ${budget}ms`, endpoint)), remaining());
      })
    ]);
    // The caller (connectClient) attaches its listener in the same microtask
    // this promise resolves in, so the bytes below reach it. Pausing here would
    // hand ssh2 a paused socket; resuming immediately would be a no-op — either
    // way the honest contract is "do not await anything between this return and
    // attaching the listener".
    const rest = reader.release();
    if (rest.length > 0) socket.unshift(rest);
    return socket;
  } catch (error) {
    reader.release();
    socket.destroy();
    if (error instanceof ProxyError) throw error;
    // A socket-level failure during the handshake (the proxy restarted, a load
    // balancer moved us, a TLS tunnel dropped) is transient: the next attempt
    // can succeed. Reporting it as `proxy-refused` told the caller to give up
    // immediately, so a flapping proxy looked permanently broken.
    throw new ProxyError(
      isTransientConnectError(error) ? "proxy-unreachable" : "proxy-refused",
      error?.message ?? "proxy handshake failed",
      endpoint
    );
  } finally {
    clearTimeout(timer);
  }
}
