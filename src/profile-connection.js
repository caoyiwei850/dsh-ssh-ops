/**
 * A saved-server selection may join an already-live transport.  This is only
 * safe for the profile's saved route: a one-off ProxyJump override is a
 * distinct requested route and must receive its own connection.
 *
 * The saved route is not just host/port/username — the outbound proxy decides
 * where the transport actually goes. Reusing a connection after the operator
 * edits the proxy would silently keep the old route (and the old password),
 * so the proxy must match too.
 */

/**
 * Compare two proxy configs (absent === null). This is the single definition of
 * "same proxy endpoint": the connection reuse check, the save path's password
 * cleanup and the backup dedup key all have to agree, or one of them will keep a
 * route the others consider changed.
 *
 * Host is compared case-insensitively because DNS names are; the port and the
 * username are not (they are case-sensitive).
 */
export function sameProxy(a, b) {
  const left = a ?? null;
  const right = b ?? null;
  if (left === null || right === null) return left === right;
  return left.type === right.type
    && left.host.toLowerCase() === right.host.toLowerCase()
    && left.port === right.port
    && (left.username ?? "") === (right.username ?? "");
}

/**
 * @template {{id?: string, profileId?: string, closing?: boolean, connecting?: boolean, dead?: boolean}} T
 * @param {T[]} connections
 * @param {string} profileId
 * @param {{ reuseExisting?: boolean, hasProxyJumpOverride?: boolean, target?: object, lookup?: (id: string) => object }} [options]
 */
export function findReusableProfileConnection(connections, profileId, { reuseExisting = false, hasProxyJumpOverride = false, target, lookup } = {}) {
  if (!reuseExisting || hasProxyJumpOverride) return null;
  return connections.find((connection) => (
    connection.profileId === profileId &&
    (target === undefined || matchesRoute(connection, target, lookup)) &&
    !connection.closing &&
    !connection.connecting &&
    !connection.dead
  )) ?? null;
}

export function proxyIdentity(proxy) {
  return proxy == null ? null : [proxy.type, proxy.host.toLowerCase(), proxy.port, proxy.username ?? ""];
}

// Each replacement gets a fresh namespace, even for A -> B -> A. A delayed
// credentials.set from an older form can only write to its original slot.
export function profileProxyPasswordRef(id, revision) {
  const stem = (revision ? `${id}_${revision}` : id).replaceAll("-", "").toUpperCase();
  return `DSH_SSH_OPS_${stem}_PROXY_PASSWORD`;
}

export function matchesRoute(connection, target, lookup) {
  if (!target || connection.host !== target.host || connection.port !== target.port ||
      connection.username !== target.username || !sameProxy(connection.proxy, target.proxy) ||
      connection.proxyRevision !== target.proxyRevision) return false;
  const actual = connection.proxyJump ?? [];
  const expected = target.proxyJump ?? [];
  return actual.length === expected.length && expected.every((hop, index) => {
    const saved = hop.profileId ? lookup?.(hop.profileId) : hop;
    const live = actual[index];
    return saved && live.profileId === hop.profileId && live.host === saved.host &&
      (live.port ?? 22) === (saved.port ?? 22) && live.username === saved.username;
  });
}
