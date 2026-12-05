// Pane visibility contract for the split Sidebar. The dock kit renders a
// single-pane root as <TabPanel> and a split root as a <div>, so splitting
// remounts the body of the pane that was already there. The pane's servers must
// survive that remount, a genuinely new pane must start empty, and the last
// pane to close a server must be the one that disconnects it.
import assert from "node:assert/strict";
import {
  adoptIntoView,
  anyViewShowsConnections,
  claimPendingOpens,
  closeInView,
  forgetView,
  openInView,
  paneOpenRequestsRevision,
  reconcileViews,
  requestPaneOpen,
  resetPaneSessions,
  resolvePaneActiveConnection,
  selectInView,
  subscribePaneSessions,
  visiblePaneConnections,
  viewSession
} from "../src/client/pane-selection.js";

const connections = [{ connectionId: "a" }, { connectionId: "b" }];

// An unavailable transport is hidden, but reappears if it reconnects.
const transportStates = [{ connectionId: "a", connected: true }, { connectionId: "b", connected: false }];
assert.deepEqual(visiblePaneConnections(transportStates, ["a", "b"]).map((item) => item.connectionId), ["a"]);
transportStates[1].connected = true;
assert.deepEqual(visiblePaneConnections(transportStates, ["a", "b"]).map((item) => item.connectionId), ["a", "b"]);

// ── selection helpers ──
assert.equal(resolvePaneActiveConnection(connections, "a"), "a");
assert.equal(resolvePaneActiveConnection(connections, "b"), "b");
assert.equal(resolvePaneActiveConnection(connections, "gone"), "a");
assert.equal(resolvePaneActiveConnection([], "a"), null);

// ── an unknown view is empty: a freshly split pane shows nothing ──
assert.deepEqual(viewSession("new-pane"), { connectionIds: [], activeConnectionId: null });

// ── opening shows and selects the server in that view only ──
resetPaneSessions();
openInView("tab-left", "a");
assert.deepEqual(viewSession("tab-left"), { connectionIds: ["a"], activeConnectionId: "a" });
assert.deepEqual(viewSession("tab-right"), { connectionIds: [], activeConnectionId: null },
  "a second pane must not inherit the first pane's servers");

// ── requirement 1: a new pane beside a busy pane starts empty ──
adoptIntoView("tab-right", connections);
assert.deepEqual(viewSession("tab-right"), { connectionIds: [], activeConnectionId: null },
  "adoption only ever recovers a cold registry, never a live pane");

// ── the split remount: same view id, state restored, references not doubled ──
// The dock kit unmounts and remounts this body, so the store — not React state —
// is what carries the pane's servers across the split. Re-running the open path
// on remount must stay idempotent instead of adding a second reference.
openInView("tab-left", "a");
assert.deepEqual(viewSession("tab-left").connectionIds, ["a"], "the pane keeps the server it had");
assert.equal(closeInView("tab-left", "a"), true,
  "a remount must not leak a reference that would suppress the final disconnect");

// ── requirement 2: two panes on one server ──
resetPaneSessions();
openInView("tab-left", "a");
openInView("tab-right", "a");
assert.equal(closeInView("tab-left", "a"), false, "the first close keeps the host session alive");
assert.deepEqual(viewSession("tab-left"), { connectionIds: [], activeConnectionId: null });
assert.deepEqual(viewSession("tab-right"), { connectionIds: ["a"], activeConnectionId: "a" },
  "closing a tab in one pane does not disturb the other pane");
assert.equal(closeInView("tab-right", "a"), true, "the last visible pane disconnects the server");

// ── a pane whose host tab record disappears releases its references ──
// Closing the whole SSH tab must not disconnect (documented lifetime), but it
// must not leave a stale reference that blocks a later disconnect either.
resetPaneSessions();
openInView("tab-left", "a");
openInView("tab-right", "a");
forgetView("tab-left");
assert.equal(closeInView("tab-right", "a"), true,
  "a closed view must not keep the connection alive forever");

// ── each pane keeps its own selection over shared servers ──
resetPaneSessions();
openInView("tab-left", "a");
openInView("tab-left", "b");
openInView("tab-right", "b");
selectInView("tab-left", "a");
assert.equal(viewSession("tab-left").activeConnectionId, "a");
assert.equal(viewSession("tab-right").activeConnectionId, "b");

// ── a connection the host dropped leaves every pane ──
reconcileViews([{ connectionId: "b" }]);
assert.deepEqual(viewSession("tab-left").connectionIds, ["b"]);
assert.equal(viewSession("tab-left").activeConnectionId, "b");
assert.deepEqual(viewSession("tab-right").connectionIds, ["b"]);

// ── cold start after a page reload still adopts live connections ──
// Host sessions outlive the browser; without adoption they become zombies no
// pane can disconnect.
resetPaneSessions();
assert.equal(anyViewShowsConnections(), false);
adoptIntoView("tab-left", connections);
assert.deepEqual(viewSession("tab-left"), { connectionIds: ["a", "b"], activeConnectionId: "a" });
assert.equal(anyViewShowsConnections(), true);
adoptIntoView("tab-second", connections);
assert.deepEqual(viewSession("tab-second").connectionIds, [],
  "only a cold registry adopts; a pane opened later starts empty");
adoptIntoView("tab-third", []);
assert.deepEqual(viewSession("tab-third").connectionIds, []);

// ── subscribers are notified so sibling panes re-render ──
// The render snapshot is the view object itself, so its identity must stay put
// for an unchanged view (otherwise useSyncExternalStore would loop) and change
// on every real change.
resetPaneSessions();
let notifications = 0;
const unsubscribe = subscribePaneSessions(() => { notifications += 1; });
const emptySnapshot = viewSession("tab-left");
assert.equal(viewSession("tab-left"), emptySnapshot, "an untouched view keeps its snapshot identity");
openInView("tab-left", "a");
assert.equal(notifications, 1);
const openedSnapshot = viewSession("tab-left");
assert.notEqual(openedSnapshot, emptySnapshot, "a real change replaces the snapshot");
selectInView("tab-left", "a");
assert.equal(notifications, 1, "a no-op selection does not notify");
assert.equal(viewSession("tab-left"), openedSnapshot, "a no-op selection keeps the snapshot");
closeInView("tab-left", "a");
assert.equal(notifications, 2);
assert.notEqual(viewSession("tab-left"), openedSnapshot, "closing replaces the snapshot");
unsubscribe();
openInView("tab-left", "a");
assert.equal(notifications, 2, "an unsubscribed pane stops receiving changes");
resetPaneSessions();

// ── a surface with no pane of its own hands its connect to exactly one pane ──
// The resources page connects servers but owns no pane, so it queues them. If
// every pane claimed the queue the server would appear mirrored everywhere; if
// none did it would never appear at all — which is the bug this replaced.
resetPaneSessions();
const revisionBefore = paneOpenRequestsRevision();
const idleSnapshot = viewSession("tab-left");
requestPaneOpen("x");
assert.notEqual(paneOpenRequestsRevision(), revisionBefore, "queuing advances the revision panes subscribe to");
assert.equal(viewSession("tab-left"), idleSnapshot, "queuing alone does not touch a view snapshot");
assert.deepEqual(claimPendingOpens(), [{ connectionId: "x", select: true }], "the first pane to render claims the connection");
assert.deepEqual(claimPendingOpens(), [], "the queue is drained, so a second pane gets nothing");

// Two queued connects both land, and the queue is per-request, not per-pane.
requestPaneOpen("x");
requestPaneOpen("y");
assert.deepEqual(claimPendingOpens(), [{ connectionId: "x", select: true }, { connectionId: "y", select: true }]);
assert.deepEqual(claimPendingOpens(), []);

// Teardown must not leave a stale request that the next pane would adopt.
requestPaneOpen("z");
resetPaneSessions();
assert.deepEqual(claimPendingOpens(), []);
assert.deepEqual(viewSession("tab-left").connectionIds, []);

console.log("pane selection: split-pane visibility survives remount, new panes start empty, last close disconnects, queued connects land in one pane: passed");

// ── agent-connected servers announce themselves (issue #25) ──────────────────
// ssh_connect_profile opens transport + session host-side; the browser learns
// through list() metadata (agentSession) and must queue the connection for a
// pane and reveal the SSH surface. Announcing is idempotent per connection id
// for the page lifetime — the poll runs every couple of seconds.
{
  const { sshUiAnnounceAgentConnections, sshUiSetSurfaceOpener } = await import("../src/client/store.js");
  resetPaneSessions();
  const listed = [
    { connectionId: "agent-1", agentSession: true },
    { connectionId: "human-1" },
    { connectionId: "agent-2", agentSession: true }
  ];
  assert.equal(sshUiAnnounceAgentConnections(listed, true), true, "fresh agent connections announce");
  assert.deepEqual(claimPendingOpens(), [{ connectionId: "agent-1", select: true }, { connectionId: "agent-2", select: true }], "only agent-opened connections are queued, humans never");
  assert.equal(sshUiAnnounceAgentConnections(listed, true), false, "re-announcing the same connections is a no-op");
  assert.deepEqual(claimPendingOpens(), [], "the dedupe did not re-queue anything");
  assert.equal(sshUiAnnounceAgentConnections([{ connectionId: "agent-1", agentSession: true }], true), false, "per-connection memory survives later polls");
  assert.equal(sshUiAnnounceAgentConnections([{ connectionId: "agent-1", agentRevealId: "request-1" }], true), true, "a saved-resource request reopens an existing human session");
  assert.deepEqual(claimPendingOpens(), [{ connectionId: "agent-1", select: true }]);
  assert.equal(sshUiAnnounceAgentConnections([{ connectionId: "agent-1", agentRevealId: "request-1" }], true), false, "the same request is not replayed each poll");
  assert.equal(sshUiAnnounceAgentConnections([{ connectionId: "agent-1", agentRevealId: "request-2" }], true), true, "a later request can reopen a closed pane");
  assert.deepEqual(claimPendingOpens(), [{ connectionId: "agent-1", select: true }]);
  let reveals = 0;
  sshUiSetSurfaceOpener(() => { reveals++; });
  const silent = [{ connectionId: "agent-3", agentRevealId: "request-3" }];
  assert.equal(sshUiAnnounceAgentConnections(silent, false), true);
  assert.equal(reveals, 0, "silent requests do not open or focus the sidebar");
  openInView("visible", "human-1");
  for (const { connectionId, select } of claimPendingOpens()) openInView("visible", connectionId, select);
  assert.deepEqual(viewSession("visible"), {
    connectionIds: ["human-1", "agent-3"],
    activeConnectionId: "human-1"
  }, "a silently added connection can be selected without interrupting the current terminal");
  selectInView("visible", "agent-3");
  assert.equal(viewSession("visible").activeConnectionId, "agent-3");
  assert.equal(sshUiAnnounceAgentConnections(silent, true), false, "turning on auto-reveal does not replay requests");
  sshUiSetSurfaceOpener(null);
  resetPaneSessions();
}
