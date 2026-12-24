// MCP server tests: offline, in-memory transport, stubbed network methods.
// Proves tool registration, schema validation, and that guardrail refusals
// surface as tool errors. Live testnet smoke is examples/mcp-smoke.js.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Wallet } = require("xrpl");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
const { AgentPayments, createMcpServer } = require("../dist/index.js");

const DEST = "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe";

async function connectedClient(agent) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(agent);
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.1" });
  await client.connect(clientTransport);
  return client;
}

function stubAgent() {
  const agent = new AgentPayments({
    seed: Wallet.generate().seed, // throwaway, never funded, never printed
    guardrails: { perTxCapXrp: 5, dailyCapXrp: 20 },
  });
  agent.balanceXrp = async () => 42.5;
  agent.history = async () => [];
  return agent;
}

test("mcp: tools/list exposes payment, escrow, channel, IOU tools", async () => {
  const client = await connectedClient(stubAgent());
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "balance",
    "channel_claim",
    "channel_close",
    "channel_open",
    "escrow_cancel",
    "escrow_create",
    "escrow_finish",
    "history",
    "pay_iou",
    "pay_xrp",
    "trustline_set",
  ]);
  await client.close();
});

test("mcp: balance tool call returns JSON", async () => {
  const client = await connectedClient(stubAgent());
  const res = await client.callTool({ name: "balance", arguments: {} });
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.balanceXrp, 42.5);
  assert.ok(body.address.startsWith("r"));
  await client.close();
});

test("mcp: over-cap pay_xrp refused by guardrails as tool error", async () => {
  const client = await connectedClient(stubAgent());
  const res = await client.callTool({
    name: "pay_xrp",
    arguments: { to: DEST, amountXrp: 50, memo: "too much" },
  });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /per-tx cap/);
  await client.close();
});
