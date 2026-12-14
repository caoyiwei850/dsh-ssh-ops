import assert from "node:assert/strict";
import { findReusableProfileConnection } from "../src/profile-connection.js";

const healthy = { id: "connection-a", profileId: "profile-a", host: "10.0.0.1", port: 22, username: "root", dead: false, closing: false, connecting: false };
const connections = [healthy, { ...healthy, id: "closing", closing: true }, { ...healthy, id: "dead", dead: true }];

assert.equal(findReusableProfileConnection(connections, "profile-a", { reuseExisting: true }), healthy);
assert.equal(findReusableProfileConnection(connections, "profile-a", { reuseExisting: false }), null);
assert.equal(findReusableProfileConnection(connections, "profile-a", { reuseExisting: true, hasProxyJumpOverride: true }), null);
assert.equal(findReusableProfileConnection(connections, "profile-b", { reuseExisting: true }), null);

console.log("profile connection reuse: healthy saved-route transport selected");

// ── the outbound proxy is part of the saved route ──────────────────────────
// Reusing a live transport after the operator edits the proxy would silently
// keep the old route (and the old proxy password).
{
  const socksA = { type: "socks5", host: "old-proxy", port: 1080 };
  const viaA = { ...healthy, id: "via-a", proxy: socksA };
  const recordA = { host: healthy.host, port: healthy.port, username: healthy.username, proxy: socksA };
  const recordB = { ...recordA, proxy: { type: "socks5", host: "new-proxy", port: 1080 } };
  const noProxy = { ...recordA, proxy: null };

  assert.equal(findReusableProfileConnection([viaA], "profile-a", { reuseExisting: true, target: recordA }), viaA, "same proxy reuses");
  assert.equal(findReusableProfileConnection([viaA], "profile-a", { reuseExisting: true, target: recordB }), null, "a different proxy must not reuse");
  assert.equal(findReusableProfileConnection([viaA], "profile-a", { reuseExisting: true, target: noProxy }), null, "removing the proxy must not reuse");
  const viaNone = { ...healthy, proxy: null };
  assert.equal(findReusableProfileConnection([viaNone], "profile-a", { reuseExisting: true, target: noProxy }), viaNone, "no-proxy matches no-proxy");
  // Username is part of the proxy identity too.
  const recordBUser = { ...recordA, proxy: { ...socksA, username: "svc" } };
  assert.equal(findReusableProfileConnection([viaA], "profile-a", { reuseExisting: true, target: recordBUser }), null, "a changed proxy username must not reuse");
  // A connection saved before the proxy field existed (undefined) matches a null proxy.
  const legacy = { ...healthy };
  assert.equal(findReusableProfileConnection([legacy], "profile-a", { reuseExisting: true, target: noProxy }), legacy, "absent proxy equals null proxy");
}

console.log("profile connection reuse: proxy is part of the saved route");

// ── call sites that pass `target` must not reuse across a proxy change ──────
{
  const socksA = { type: "socks5", host: "old-proxy", port: 1080 };
  const live = { ...healthy, proxy: socksA };
  // Mirrors the remote-workspace path: `target` is the saved profile record.
  const savedA = { host: healthy.host, port: healthy.port, username: healthy.username, proxy: socksA };
  const savedB = { ...savedA, proxy: { type: "socks5", host: "new-proxy", port: 1080 } };
  assert.equal(findReusableProfileConnection([live], "profile-a", { reuseExisting: true, target: savedA }), live);
  assert.equal(findReusableProfileConnection([live], "profile-a", { reuseExisting: true, target: savedB }), null,
    "a remote workspace bound to a re-proxied resource must not join the old transport");
}

// ── host comparison is case-insensitive, the rest is not ────────────────────
{
  const a = { type: "socks5", host: "Proxy.Corp", port: 1080, username: "Svc" };
  const sameHost = { ...a, host: "proxy.corp" };
  const otherUser = { ...a, username: "svc" };
  const viaA = { ...healthy, proxy: a };
  assert.equal(findReusableProfileConnection([viaA], "profile-a", { reuseExisting: true, target: { ...healthy, proxy: sameHost } }), viaA, "DNS host comparison ignores case");
  assert.equal(findReusableProfileConnection([viaA], "profile-a", { reuseExisting: true, target: { ...healthy, proxy: otherUser } }), null, "the proxy username stays case-sensitive");
}

{
  const hop = { host: "jump", port: 22, username: "ops", profileId: "j" };
  const via = { ...healthy, proxyJump: [hop] };
  const target = { ...healthy, proxyJump: [{ profileId: "j" }] };
  const reuse = (saved) => findReusableProfileConnection([via], healthy.profileId, {
    reuseExisting: true, target, lookup: () => saved
  });
  assert.equal(reuse(hop), via);
  assert.equal(reuse({ ...hop, host: "other" }), null);
  assert.equal(reuse(undefined), null);
  target.proxyJump = [];
  assert.equal(reuse(hop), null);
}
