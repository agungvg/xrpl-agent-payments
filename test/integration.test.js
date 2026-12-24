// Integration test against XRPL testnet with faucet-funded wallets.
// Seeds live in memory only and are never printed.
// Run: npm run test:integration
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { AgentPayments, GuardrailError } = require("../dist/index.js");

// Some networks require a proxy for outbound WSS; honor the standard env var.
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
  if (!resp.ok) throw new Error(`faucet HTTP ${resp.status}`);
  const data = await resp.json();
  return { seed: data.account.seed ?? data.seed, address: data.account.classicAddress };
}

let alice; // payer agent
let bob; // payee agent
const evidence = {};

before(async () => {
  const a = await faucetWallet();
  const b = await faucetWallet();
  alice = new AgentPayments({
    seed: a.seed,
    guardrails: { perTxCapXrp: 5, dailyCapXrp: 20, requireMemo: true },
    agent: proxyAgent(),
  });
  bob = new AgentPayments({
    seed: b.seed,
    guardrails: { perTxCapXrp: 5 },
    agent: proxyAgent(),
  });
  evidence.alice = alice.address;
  evidence.bob = bob.address;
  // Faucet funding tx may need a ledger or two to validate.
  for (let i = 0; i < 30; i++) {
    try {
      if ((await alice.balanceXrp()) > 0 && (await bob.balanceXrp()) > 0) break;
    } catch { /* account not on ledger yet */ }
    await new Promise((r) => setTimeout(r, 2000));
  }
});

after(async () => {
  await alice?.disconnect();
  await bob?.disconnect();
  console.log("EVIDENCE " + JSON.stringify(evidence, null, 2));
});

test("faucet wallets funded", async () => {
  assert.ok((await alice.balanceXrp()) > 10);
  assert.ok((await bob.balanceXrp()) > 10);
});

test("guardrail refuses over-cap payment before signing", async () => {
  await assert.rejects(
    () => alice.pay({ to: bob.address, amountXrp: 6, memo: "too big" }),
    (e) => e instanceof GuardrailError && e.rule === "per-tx-cap",
  );
  await assert.rejects(
    () => alice.pay({ to: bob.address, amountXrp: 1 }),
    (e) => e instanceof GuardrailError && e.rule === "memo-required",
  );
});

test("payment with memo + invoice id lands on testnet", async () => {
  const beforeBal = await bob.balanceXrp();
  const res = await alice.pay({
    to: bob.address,
    amountXrp: 1.25,
    memo: "agent task payment #1",
    invoiceId: "11".repeat(32),
  });
  evidence.paymentTx = res.hash;
  assert.equal(res.result, "tesSUCCESS");
  const afterBal = await bob.balanceXrp();
  assert.ok(Math.abs(afterBal - beforeBal - 1.25) < 0.001, `${beforeBal} -> ${afterBal}`);
});

test("escrow lifecycle: create -> finish with preimage releases funds", async () => {
  const created = await alice.escrowCreate({
    to: bob.address,
    amountXrp: 2,
    memo: "escrow for task #2",
    cancelAfterUnix: Math.floor(Date.now() / 1000) + 3600,
  });
  evidence.escrowCreateTx = created.hash;
  evidence.escrowSequence = created.sequence;
  assert.equal(created.result, "tesSUCCESS");
  assert.ok(created.sequence > 0);

  const bobBefore = await bob.balanceXrp();
  const finished = await bob.escrowFinish({
    owner: alice.address,
    offerSequence: created.sequence,
    condition: created.condition,
    preimageHex: created.preimage,
  });
  evidence.escrowFinishTx = finished.hash;
  assert.equal(finished.result, "tesSUCCESS");
  const bobAfter = await bob.balanceXrp();
  assert.ok(bobAfter - bobBefore > 1.99, `${bobBefore} -> ${bobAfter}`);
});

test("payment channel: open -> authorize -> claim+close", async () => {
  const opened = await alice.channelOpen({
    to: bob.address,
    amountXrp: 3,
    settleDelaySeconds: 3600,
    memo: "streaming channel",
  });
  evidence.channelOpenTx = opened.hash;
  evidence.channelId = opened.channelId;
  assert.equal(opened.result, "tesSUCCESS");
  assert.ok(opened.channelId, "channel id extracted from metadata");

  const signature = alice.signChannelClaim(opened.channelId, 0.5);
  const bobBefore = await bob.balanceXrp();
  const claimed = await bob.channelClaim({
    channelId: opened.channelId,
    balanceXrp: 0.5,
    signature,
    publicKey: alice.wallet.publicKey,
    close: true,
  });
  evidence.channelClaimTx = claimed.hash;
  assert.equal(claimed.result, "tesSUCCESS");
  const bobAfter = await bob.balanceXrp();
  assert.ok(bobAfter - bobBefore > 0.49, `${bobBefore} -> ${bobAfter}`);
});

test("history returns transactions", async () => {
  const hist = await alice.history(5);
  assert.ok(Array.isArray(hist) && hist.length > 0);
});

test("IOU/stablecoin: trustlines + issuance + guarded IOU payment", async () => {
  // Self-issued test IOU ("USD" from a faucet wallet) — NOT RLUSD or any
  // real stablecoin; it proves the trustline/payment mechanics only.
  const iss = await faucetWallet();
  const issuer = new AgentPayments({
    seed: iss.seed,
    guardrails: { perTxCapXrp: 100 },
    agent: proxyAgent(),
  });
  evidence.iouIssuer = issuer.address;
  try {
    for (let i = 0; i < 30; i++) {
      try {
        if ((await issuer.balanceXrp()) > 0) break;
      } catch { /* not on ledger yet */ }
      await new Promise((r) => setTimeout(r, 2000));
    }
    const ripple = await issuer.enableRippling();
    evidence.iouEnableRipplingTx = ripple.hash;
    assert.equal(ripple.result, "tesSUCCESS");

    const trustA = await alice.trustlineSet({ currency: "USD", issuer: issuer.address, limit: 1000 });
    evidence.iouTrustlineAliceTx = trustA.hash;
    assert.equal(trustA.result, "tesSUCCESS");
    const trustB = await bob.trustlineSet({ currency: "USD", issuer: issuer.address, limit: 1000 });
    evidence.iouTrustlineBobTx = trustB.hash;
    assert.equal(trustB.result, "tesSUCCESS");

    // Issuance: issuer pays alice 4.5 USD of its own IOU.
    const issued = await issuer.payIou({
      to: alice.address, amount: 4.5, currency: "USD", issuer: issuer.address,
      memo: "test IOU issuance",
    });
    evidence.iouIssueTx = issued.hash;
    assert.equal(issued.result, "tesSUCCESS");
    assert.equal(await alice.iouBalance("USD", issuer.address), 4.5);

    // Guardrail: alice's per-tx cap is 5 (IOU units) — 6 USD refused pre-signing.
    await assert.rejects(
      () => alice.payIou({ to: bob.address, amount: 6, currency: "USD", issuer: issuer.address, memo: "too big" }),
      (e) => e instanceof GuardrailError && e.rule === "per-tx-cap",
    );

    // Holder-to-holder IOU payment through the issuer's lines.
    const paid = await alice.payIou({
      to: bob.address, amount: 1.5, currency: "USD", issuer: issuer.address,
      memo: "agent stablecoin payment",
    });
    evidence.iouPaymentTx = paid.hash;
    assert.equal(paid.result, "tesSUCCESS");
    assert.equal(await bob.iouBalance("USD", issuer.address), 1.5);
    assert.equal(await alice.iouBalance("USD", issuer.address), 3);
  } finally {
    await issuer.disconnect();
  }
});
