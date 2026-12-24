// Unit tests: guardrails + tx builders + conditions. No network.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const {
  Guardrails,
  FileSpendLedger,
  buildTrustSet,
  buildIouPayment,
  buildEnableRippling,
  GuardrailError,
  SpendLedger,
  buildPayment,
  buildEscrowCreate,
  buildEscrowFinish,
  buildEscrowCancel,
  buildChannelCreate,
  buildChannelFund,
  buildChannelClaim,
  generateCondition,
  fulfillmentFromPreimage,
  toRippleTime,
} = require("../dist/index.js");

const DEST = "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe";
const OTHER = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh";

// ---------- guardrails ----------

test("per-tx cap: at cap passes, above cap refused", () => {
  const g = new Guardrails({ perTxCapXrp: 5 });
  g.check({ destination: DEST, amountXrp: 5, kind: "payment" });
  assert.throws(
    () => g.check({ destination: DEST, amountXrp: 5.000001, kind: "payment" }),
    (e) => e instanceof GuardrailError && e.rule === "per-tx-cap",
  );
});

test("daily cap: cumulative outflow enforced, check does not record", () => {
  const g = new Guardrails({ perTxCapXrp: 10, dailyCapXrp: 12 });
  const req = { destination: DEST, amountXrp: 6, kind: "payment" };
  g.check(req);
  g.check(req); // check alone must not burn budget
  g.authorize(req);
  g.authorize(req); // total 12 = cap, ok
  assert.throws(
    () => g.check({ destination: DEST, amountXrp: 0.1, kind: "payment" }),
    (e) => e.rule === "daily-cap",
  );
});

test("daily ledger rolls over at UTC day boundary", () => {
  let now = new Date("2026-12-24T23:59:00Z");
  const ledger = new SpendLedger(() => now);
  const g = new Guardrails({ perTxCapXrp: 10, dailyCapXrp: 10 }, ledger);
  g.authorize({ destination: DEST, amountXrp: 10, kind: "payment" });
  assert.throws(() => g.check({ destination: DEST, amountXrp: 1, kind: "payment" }));
  now = new Date("2026-12-25T00:01:00Z");
  g.check({ destination: DEST, amountXrp: 10, kind: "payment" }); // fresh day
});

test("allowlist: listed passes, unlisted refused, empty list allows all", () => {
  const g = new Guardrails({ perTxCapXrp: 5, allowlist: [DEST] });
  g.check({ destination: DEST, amountXrp: 1, kind: "escrow" });
  assert.throws(
    () => g.check({ destination: OTHER, amountXrp: 1, kind: "escrow" }),
    (e) => e.rule === "allowlist",
  );
  const open = new Guardrails({ perTxCapXrp: 5, allowlist: [] });
  open.check({ destination: OTHER, amountXrp: 1, kind: "payment" });
});

test("requireMemo: missing/blank memo refused, memo passes", () => {
  const g = new Guardrails({ perTxCapXrp: 5, requireMemo: true });
  assert.throws(
    () => g.check({ destination: DEST, amountXrp: 1, kind: "payment" }),
    (e) => e.rule === "memo-required",
  );
  assert.throws(
    () => g.check({ destination: DEST, amountXrp: 1, memo: "  ", kind: "payment" }),
    (e) => e.rule === "memo-required",
  );
  g.check({ destination: DEST, amountXrp: 1, memo: "invoice 42", kind: "payment" });
});

test("invalid amounts and config refused", () => {
  const g = new Guardrails({ perTxCapXrp: 5 });
  for (const bad of [0, -1, NaN, Infinity]) {
    assert.throws(() => g.check({ destination: DEST, amountXrp: bad, kind: "payment" }));
  }
  assert.throws(() => new Guardrails({ perTxCapXrp: 0 }));
  assert.throws(() => new Guardrails({ perTxCapXrp: 5, dailyCapXrp: -1 }));
});

test("guardrails apply to escrow and channel kinds too", () => {
  const g = new Guardrails({ perTxCapXrp: 2 });
  for (const kind of ["escrow", "channel-open", "channel-fund"]) {
    assert.throws(
      () => g.check({ destination: DEST, amountXrp: 3, kind }),
      (e) => e.rule === "per-tx-cap",
    );
  }
});

// ---------- tx builders ----------

test("buildPayment: drops conversion, memo hex, invoice id, tag", () => {
  const tx = buildPayment({
    from: OTHER,
    to: DEST,
    amountXrp: 1.5,
    memo: "hello",
    invoiceId: "ab".repeat(32),
    destinationTag: 7,
  });
  assert.equal(tx.TransactionType, "Payment");
  assert.equal(tx.Amount, "1500000");
  assert.equal(tx.DestinationTag, 7);
  assert.equal(tx.InvoiceID, "AB".repeat(32));
  const memoData = Buffer.from(tx.Memos[0].Memo.MemoData, "hex").toString("utf8");
  assert.equal(memoData, "hello");
  assert.throws(() => buildPayment({ from: OTHER, to: DEST, amountXrp: 1, invoiceId: "xyz" }));
});

test("buildEscrowCreate: condition + ripple-time conversion", () => {
  const { condition } = generateCondition(Buffer.alloc(32, 1));
  const tx = buildEscrowCreate({
    from: OTHER,
    to: DEST,
    amountXrp: 2,
    condition,
    cancelAfterUnix: 1767225600, // 2026-01-01T00:00:00Z
  });
  assert.equal(tx.Amount, "2000000");
  assert.equal(tx.Condition, condition);
  assert.equal(tx.CancelAfter, toRippleTime(1767225600));
  assert.equal(tx.CancelAfter, 820540800);
  assert.throws(() => buildEscrowCreate({ from: OTHER, to: DEST, amountXrp: 1 }));
});

test("buildEscrowFinish/Cancel shapes", () => {
  const pair = generateCondition(Buffer.alloc(32, 2));
  const fin = buildEscrowFinish({
    from: DEST,
    owner: OTHER,
    offerSequence: 42,
    condition: pair.condition,
    fulfillment: pair.fulfillment,
  });
  assert.equal(fin.TransactionType, "EscrowFinish");
  assert.equal(fin.OfferSequence, 42);
  assert.equal(fin.Fulfillment, pair.fulfillment);
  const cancel = buildEscrowCancel({ from: OTHER, owner: OTHER, offerSequence: 42 });
  assert.equal(cancel.TransactionType, "EscrowCancel");
});

test("channel builders: create/fund/claim with tfClose flag", () => {
  const create = buildChannelCreate({
    from: OTHER,
    to: DEST,
    amountXrp: 10,
    settleDelaySeconds: 3600,
    publicKey: "ed".repeat(33),
  });
  assert.equal(create.Amount, "10000000");
  assert.equal(create.SettleDelay, 3600);
  const fund = buildChannelFund({ from: OTHER, channelId: "ab".repeat(32), amountXrp: 1 });
  assert.equal(fund.Channel, "AB".repeat(32));
  const claim = buildChannelClaim({
    from: DEST,
    channelId: "ab".repeat(32),
    balanceXrp: 0.25,
    signature: "cd".repeat(32),
    close: true,
  });
  assert.equal(claim.Balance, "250000");
  assert.equal(claim.Flags, 0x00020000);
});

// ---------- conditions ----------

test("condition/fulfillment pair is deterministic per preimage", () => {
  const a = generateCondition(Buffer.alloc(32, 9));
  const b = generateCondition(Buffer.alloc(32, 9));
  assert.equal(a.condition, b.condition);
  assert.equal(a.fulfillment, b.fulfillment);
  assert.equal(fulfillmentFromPreimage(a.preimage), a.fulfillment);
  // PREIMAGE-SHA-256 condition starts with type prefix A0258020
  assert.ok(a.condition.startsWith("A0258020"));
});

test("generated preimages are random", () => {
  const a = generateCondition();
  const b = generateCondition();
  assert.notEqual(a.preimage, b.preimage);
  assert.equal(a.preimage.length, 64);
});

// ---------- persistent ledger ----------

test("file ledger: daily cap enforced across two instances (restart)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xrpl-ledger-"));
  const file = path.join(dir, "ledger.json");
  const g1 = new Guardrails({ perTxCapXrp: 10, dailyCapXrp: 12 }, new FileSpendLedger(file));
  g1.authorize({ destination: DEST, amountXrp: 7, kind: "payment" });
  // Simulate a restart: brand-new ledger + guardrails over the same file.
  const g2 = new Guardrails({ perTxCapXrp: 10, dailyCapXrp: 12 }, new FileSpendLedger(file));
  assert.equal(g2.ledger.spentToday("XRP"), 7);
  g2.authorize({ destination: DEST, amountXrp: 5, kind: "payment" }); // total 12 = cap
  assert.throws(
    () => g2.check({ destination: DEST, amountXrp: 0.1, kind: "payment" }),
    (e) => e.rule === "daily-cap",
  );
  const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(onDisk.totals.XRP, 12);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("file ledger: spend recorded by another process is seen", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xrpl-ledger-"));
  const file = path.join(dir, "nested", "ledger.json");
  const script = `
    const { FileSpendLedger } = require(${JSON.stringify(path.join(__dirname, "..", "dist", "ledger.js"))});
    new FileSpendLedger(${JSON.stringify(file)}).record(9, "XRP");
  `;
  execFileSync(process.execPath, ["-e", script]);
  const g = new Guardrails({ perTxCapXrp: 10, dailyCapXrp: 10 }, new FileSpendLedger(file));
  assert.equal(g.ledger.spentToday("XRP"), 9);
  assert.throws(
    () => g.check({ destination: DEST, amountXrp: 2, kind: "payment" }),
    (e) => e.rule === "daily-cap",
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("file ledger: stale day and corrupt file start a fresh bucket", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xrpl-ledger-"));
  const file = path.join(dir, "ledger.json");
  fs.writeFileSync(file, JSON.stringify({ day: "2020-01-01", totals: { XRP: 999 } }));
  assert.equal(new FileSpendLedger(file).spentToday("XRP"), 0);
  fs.writeFileSync(file, "not json{{{");
  const ledger = new FileSpendLedger(file);
  assert.equal(ledger.spentToday("XRP"), 0);
  ledger.record(1.5, "XRP");
  assert.equal(new FileSpendLedger(file).spentToday("XRP"), 1.5);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- IOU payments ----------

test("buildTrustSet / buildIouPayment / buildEnableRippling shapes", () => {
  const trust = buildTrustSet({ from: DEST, currency: "usd", issuer: OTHER, limit: 1000 });
  assert.equal(trust.TransactionType, "TrustSet");
  assert.deepEqual(trust.LimitAmount, { currency: "USD", issuer: OTHER, value: "1000" });
  const pay = buildIouPayment({ from: DEST, to: OTHER, amount: 10.5, currency: "USD", issuer: OTHER, memo: "rent" });
  assert.deepEqual(pay.Amount, { currency: "USD", issuer: OTHER, value: "10.5" });
  assert.ok(pay.Memos[0].Memo.MemoData);
  assert.throws(() => buildIouPayment({ from: DEST, to: OTHER, amount: 0, currency: "USD", issuer: OTHER }));
  assert.throws(() => buildTrustSet({ from: DEST, currency: "US", issuer: OTHER, limit: 1 }));
  const rip = buildEnableRippling(OTHER);
  assert.equal(rip.TransactionType, "AccountSet");
  assert.equal(rip.SetFlag, 8);
});

test("guardrails: IOU cap in IOU units, bucket separate from XRP", () => {
  const g = new Guardrails({ perTxCapXrp: 10, dailyCapXrp: 8 });
  assert.throws(
    () => g.check({ destination: DEST, amountXrp: 11, asset: "USD", kind: "iou-payment" }),
    (e) => e.rule === "per-tx-cap" && /USD/.test(e.message),
  );
  g.authorize({ destination: DEST, amountXrp: 8, asset: "USD", kind: "iou-payment" });
  // USD daily bucket full, XRP bucket untouched.
  assert.throws(
    () => g.check({ destination: DEST, amountXrp: 0.1, asset: "USD", kind: "iou-payment" }),
    (e) => e.rule === "daily-cap",
  );
  g.check({ destination: DEST, amountXrp: 8, kind: "payment" });
});
