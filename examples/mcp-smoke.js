// Live MCP smoke test: spawn dist/mcp.js as a real stdio MCP server with a
// faucet-funded testnet wallet (seed via env, in memory only, never
// printed), then initialize -> tools/list -> tools/call balance ->
// tools/call pay_xrp over cap (must be refused by guardrails).
// Run: npm run build && node examples/mcp-smoke.js
const { spawn } = require("node:child_process");
const path = require("node:path");

async function faucetWallet() {
  const resp = await fetch("https://faucet.altnet.rippletest.net/accounts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(30000),
  });
  if (!resp.ok) throw new Error(`faucet HTTP ${resp.status}`);
  const data = await resp.json();
  return { seed: data.account.seed ?? data.seed, address: data.account.classicAddress };
}

async function main() {
  const wallet = await faucetWallet();
  console.log("faucet account:", wallet.address);
  // Give the funding tx a few ledgers to validate.
  await new Promise((r) => setTimeout(r, 8000));

  const child = spawn(process.execPath, [path.join(__dirname, "..", "dist", "mcp.js")], {
    env: {
      ...process.env,
      XRPL_SEED: wallet.seed,
      XRPL_PER_TX_CAP_XRP: "5",
      XRPL_DAILY_CAP_XRP: "20",
      XRPL_LEDGER_PATH: path.join(__dirname, "..", "data", "mcp-smoke-ledger.json"),
    },
    stdio: ["pipe", "pipe", "inherit"],
  });

  let buffer = "";
  const pending = new Map();
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  let nextId = 1;
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const notify = (method, params) =>
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");

  try {
    const init = await rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "mcp-smoke", version: "0.1.0" },
    });
    console.log("initialize:", JSON.stringify(init.result.serverInfo));
    notify("notifications/initialized", {});

    const list = await rpc("tools/list", {});
    console.log("tools:", list.result.tools.map((t) => t.name).join(", "));

    const bal = await rpc("tools/call", { name: "balance", arguments: {} });
    console.log("balance:", bal.result.content[0].text.replace(/\s+/g, " "));

    const refused = await rpc("tools/call", {
      name: "pay_xrp",
      arguments: { to: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe", amountXrp: 50, memo: "too much" },
    });
    console.log("over-cap pay_xrp isError:", refused.result.isError, "-", refused.result.content[0].text);
    if (!refused.result.isError) throw new Error("guardrail did not refuse over-cap MCP payment");
    console.log("MCP SMOKE OK");
  } finally {
    child.kill();
  }
}

main().catch((e) => {
  console.error("MCP SMOKE FAILED:", e.message);
  process.exitCode = 1;
});
