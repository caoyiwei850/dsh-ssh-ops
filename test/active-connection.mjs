// Which connection the agent operates on. The agent omits connection_id and the
// host resolves it to the ACTIVE connection, so the panel's "click a pane to
// hand the agent that pane" gesture has to be able to move that binding — and a
// failed move must never silently leave the agent pointing at nothing.
import assert from "node:assert/strict";
import SshOpsService, { settingsDomainSpec } from "../src/index.js";
import { defineConversationTool } from "../src/tools/conversation.js";

function connection(id, overrides = {}) {
  return { id, host: "10.0.0.5", port: 22, username: "root", dead: false, closing: false, connecting: false, sessions: new Set(), ...overrides };
}

function makeService(records) {
  const service = Object.create(SshOpsService.prototype);
  service.connections = new Map(records);
  service.activeConnectionId = null;
  return service;
}

// ── a click binds the agent to that pane's connection ──
{
  const service = makeService([["a", connection("a")], ["b", connection("b")]]);
  service.activeConnectionId = "a";
  const result = await service.selectConnection({ connectionId: "b" });
  assert.equal(result.ok, true);
  assert.equal(result.value.activeConnectionId, "b");
  assert.equal(service.activeConnectionId, "b", "the agent's next tool call targets the clicked pane");
}

// ── re-binding to the pane already bound is a harmless no-op ──
{
  const service = makeService([["a", connection("a")]]);
  service.activeConnectionId = "a";
  const result = await service.selectConnection({ connectionId: "a" });
  assert.equal(result.ok, true);
  assert.equal(service.activeConnectionId, "a");
}

// ── an unknown connection is refused, and the old binding survives ──
// Clearing it on a typo would leave the agent with no target at all while the
// operator believes it is still on the server shown in the pane.
{
  const service = makeService([["a", connection("a")]]);
  service.activeConnectionId = "a";
  const result = await service.selectConnection({ connectionId: "gone" });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "no-connection");
  assert.equal(service.activeConnectionId, "a", "a failed switch must not clear the binding");
}

// ── a dead or closing connection can never become the agent's target ──
{
  const dead = makeService([["d", connection("d", { dead: true })]]);
  dead.activeConnectionId = "a";
  const deadResult = await dead.selectConnection({ connectionId: "d" });
  assert.equal(deadResult.ok, false);
  assert.equal(deadResult.error.code, "connection-lost");
  assert.equal(dead.activeConnectionId, "a", "an unreachable pane must not steal the binding");

  const closing = makeService([["c", connection("c", { closing: true })]]);
  const closingResult = await closing.selectConnection({ connectionId: "c" });
  assert.equal(closingResult.ok, false);
  assert.equal(closingResult.error.code, "connection-lost");
}

// ── selecting does not disturb the connection itself ──
{
  const record = connection("a");
  const service = makeService([["a", record]]);
  await service.selectConnection({ connectionId: "a" });
  assert.equal(record.dead, false);
  assert.equal(record.closing, false);
  assert.equal(service.connections.size, 1, "selection never creates or drops a transport");
}

{
  const links = [["test", connection("test")], ["prod", connection("prod")], ["elsewhere", connection("elsewhere")]];
  const service = makeService(links);
  let saved = {};
  const table = {
    get: () => saved,
    update: async (_id, write) => {
      saved = settingsDomainSpec.tables.settings.valueSchema.parse(write(saved));
      return saved;
    }
  };
  service.settingsTable = table;
  assert.equal((await service.selectConnection({ conversationId: "a", connectionId: "test" })).ok, true);
  assert.equal((await service.selectConnection({ conversationId: "b", connectionId: "prod" })).ok, true);
  await service.selectConnection({ connectionId: "elsewhere" });
  const tool = defineConversationTool({
    name: "test_pinned_target",
    description: "Test conversation-bound routing",
    parameters: {},
    output: { schema: { type: "string" }, render: () => [] },
    async execute() {
      await Promise.resolve();
      const selected = service.resolveConnection(undefined);
      return selected.ok ? selected.connectionId : selected.error.code;
    }
  });
  const execution = (id) => ({ agent: { session: { id } } });
  assert.deepEqual(await Promise.all([tool.execute({}, execution("a")), tool.execute({}, execution("b")), tool.execute({}, execution("c"))]), ["test", "prod", "elsewhere"]);
  assert.equal(service.resolveConnection("prod", "a").error.code, "conversation-target-mismatch");
  assert.equal((await service.list({ conversationId: "b" })).value.pinnedConnectionId, "prod");
  service.connections.delete("test");
  assert.equal(await tool.execute({}, execution("a")), "conversation-target-offline");
  const restarted = makeService(links.filter(([id]) => id !== "test"));
  restarted.settingsTable = table;
  assert.equal(restarted.resolveConnection(undefined, "a").error.code, "conversation-target-offline",
    "a restart does not replace a stale pin with some other connection");
  assert.equal((await service.selectConnection({ conversationId: "a", connectionId: null })).ok, true);
  assert.equal(await tool.execute({}, execution("a")), "elsewhere");
  assert.equal(await tool.execute({}, execution("b")), "prod");
}

console.log("active connection: click-to-bind semantics passed");
