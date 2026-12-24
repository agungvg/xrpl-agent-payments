// Demo: two AI agents settle a task payment on XRPL testnet.
// Run: npm run demo   (uses the testnet faucet; no real funds)
const { AgentPayments } = require("../dist/index.js");

function proxyAgent() {
  const url = process.env.https_proxy || process.env.HTTPS_PROXY;
  if (!url) return undefined;
  const { HttpsProxyAgent } = require("https-proxy-agent");
  return new HttpsProxyAgent(url);
}

async function faucetWallet() {
  const resp = await fetch("https://faucet.altnet.rippletest.net/accounts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(30000),
  });
  const data = await resp.json();
  return data.account.seed ?? data.seed;
}

async function waitFunded(agent) {
  for (let i = 0; i < 30; i++) {
    try {
      if ((await agent.balanceXrp()) > 0) return;
    } catch { /* not on ledger yet */ }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error("faucet funding did not land");
}

async function main() {
  const agent = proxyAgent();
  // Supervisor sets the limits; the agent cannot widen them.
  const buyer = new AgentPayments({
    seed: await faucetWallet(),
    agent,
    guardrails: { perTxCapXrp: 5, dailyCapXrp: 20, requireMemo: true },
  });
  const worker = new AgentPayments({
    seed: await faucetWallet(),
    agent,
    guardrails: { perTxCapXrp: 5 },
  });
  console.log("buyer agent :", buyer.address);
  console.log("worker agent:", worker.address);
  await waitFunded(buyer);
  await waitFunded(worker);

  // 1. Guardrail stops an over-cap payment before signing.
  try {
    await buyer.pay({ to: worker.address, amountXrp: 50, memo: "oops" });
  } catch (e) {
    console.log("\nguardrail blocked over-cap payment:", e.message);
  }

  // 2. Escrow: buyer locks 2 XRP; worker releases with the preimage
  //    handed over on task completion.
  const escrow = await buyer.escrowCreate({
    to: worker.address,
    amountXrp: 2,
    memo: "task #42: summarize dataset",
    cancelAfterUnix: Math.floor(Date.now() / 1000) + 3600,
  });
  console.log("\nescrow created:", escrow.hash, escrow.result, "sequence", escrow.sequence);
  const released = await worker.escrowFinish({
    owner: buyer.address,
    offerSequence: escrow.sequence,
    condition: escrow.condition,
    preimageHex: escrow.preimage,
  });
  console.log("escrow released:", released.hash, released.result);

  // 3. Direct payment with audit memo.
  const pay = await buyer.pay({
    to: worker.address,
    amountXrp: 0.5,
    memo: "task #43: bonus",
  });
  console.log("\npayment:", pay.hash, pay.result);
  console.log("worker balance:", await worker.balanceXrp(), "XRP");

  await buyer.disconnect();
  await worker.disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
