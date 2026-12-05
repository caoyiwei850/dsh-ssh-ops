import assert from "node:assert/strict";
import { startAgentConnectionPoll } from "../src/client/agent-connection-poll.js";

let tick;
let delay;
let cleared = false;
let autoRevealSidebar = true;
let unavailable = true;
let connections = [{ connectionId: "agent-1", agentRevealId: "request-1" }];
const announced = [];
const stop = startAgentConnectionPoll(
  { async list(request) {
    assert.deepEqual(request, { includeSidebarPreference: true });
    if (unavailable) throw new Error("host starting");
    return { connections, autoRevealSidebar };
  } },
  (listed, reveal) => announced.push({ listed, reveal }),
  {
    setInterval: (callback, ms) => { tick = callback; delay = ms; return 7; },
    clearInterval: (id) => { assert.equal(id, 7); cleared = true; }
  }
);
assert.equal(delay, 2500);
await Promise.resolve();
unavailable = false;
await tick();
assert.deepEqual(announced, [{ listed: connections, reveal: false }],
  "the first successful snapshot after reload restores existing connections without revealing them");
connections = [{ connectionId: "agent-1", agentRevealId: "request-2" }];
await tick();
assert.deepEqual(announced.at(-1), { listed: connections, reveal: true },
  "a later Agent request can reveal a reused connection");
autoRevealSidebar = false;
await tick();
assert.deepEqual(announced.at(-1), { listed: connections, reveal: false },
  "the host preference applies without reconnecting or reloading");
stop();
assert.equal(cleared, true, "unload clears the active timer");
await tick();
assert.equal(announced.length, 3, "a queued tick after unload does nothing");

console.log("agent connection poll: restores quietly, honors sidebar preference, and stops cleanly");
