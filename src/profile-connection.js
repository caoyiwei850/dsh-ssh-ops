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

export function findReusableProfileConnection(connections, profileId, { reuseExisting = false, hasProxyJumpOverride = false, target } = {}) {
  if (!reuseExisting || hasProxyJumpOverride) return null;
  return connections.find((connection) => (
    connection.profileId === profileId &&
    (target === undefined || (connection.host === target.host && connection.port === target.port && connection.username === target.username)) &&
    (target === undefined || sameProxy(connection.proxy, target.proxy)) &&
    !connection.closing &&
    !connection.connecting &&
    !connection.dead
  )) ?? null;
}
