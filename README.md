# XRPL Agent Payments

Safe XRPL payments for AI agents: XRP and IOU/stablecoin payments with
audit memos, conditional escrow, and payment channels — as a library, a
CLI, and an **MCP server** an agent can call directly. Every outbound
transaction is checked against **spending guardrails before it is signed**.

An autonomous agent holding a seed can drain its account in one bad
transaction: a prompt injection, a buggy loop, a hallucinated invoice.
This library puts a hard wall between the agent's intent and the signature:

- **Per-transaction cap** — no single payment/escrow/channel funding above X
  (per asset: XRP in XRP, each IOU currency in its own units)
- **Daily cap** — total outflow per UTC day above Y is refused, tracked in a
  **persistent file ledger** so restarts don't reset the budget
- **Allowlist** — optionally, only listed addresses may receive funds
- **Memo required** — optionally force an audit memo on every payment

Guardrails never widen and there is no override flag. A refused spend throws
`GuardrailError` and never produces a signed transaction. Limits are set by
the supervising process (constructor config / environment variables), not by
the agent.

## Install

```bash
npm install
npm run build
```

Requires Node ≥ 20. Built on [xrpl.js](https://js.xrpl.org/) v4.

## Library

```ts
import { AgentPayments } from "xrpl-agent-payments";

const agent = new AgentPayments({
  seed: process.env.XRPL_SEED!,          // env only, never hard-code
  guardrails: {
    perTxCapXrp: 5,
    dailyCapXrp: 20,
    allowlist: ["rWorker..."],           // optional
    requireMemo: true,
  },
  // Persistent daily-cap ledger (survives restarts, shared across processes):
  ledgerPath: "./data/ledger.json",
  // server defaults to XRPL testnet; mainnet must be explicit:
  // server: "wss://xrplcluster.com",
});

await agent.pay({ to: "rWorker...", amountXrp: 1.25, memo: "task #42" });

// Conditional escrow: funds release when the worker reveals the preimage
const escrow = await agent.escrowCreate({
  to: "rWorker...",
  amountXrp: 2,
  memo: "task #43 escrow",
  cancelAfterUnix: Math.floor(Date.now() / 1000) + 3600,
});
// ... hand escrow.preimage to the worker on completion; worker calls:
await worker.escrowFinish({
  owner: agent.address,
  offerSequence: escrow.sequence,
  condition: escrow.condition,
  preimageHex: escrow.preimage,
});

// Payment channel for streaming micropayments
const ch = await agent.channelOpen({ to: "rWorker...", amountXrp: 3 });
const signature = agent.signChannelClaim(ch.channelId, 0.5); // off-ledger
await worker.channelClaim({
  channelId: ch.channelId, balanceXrp: 0.5,
  signature, publicKey: agent.wallet.publicKey, close: true,
});

// IOU / stablecoin payment (receiver needs a trust line first)
await worker.trustlineSet({ currency: "USD", issuer: "rIssuer...", limit: 1000 });
await agent.payIou({
  to: "rWorker...", amount: 1.5, currency: "USD", issuer: "rIssuer...",
  memo: "task #44",
});
await agent.iouBalance("USD", "rIssuer...");

await agent.balanceXrp();
await agent.history(10);
await agent.disconnect();
```

## CLI

Seed and limits come from the environment, so a supervisor sets them and the
agent process cannot widen them:

```bash
export XRPL_SEED="s..."               # testnet seed from the faucet
export XRPL_PER_TX_CAP_XRP=5
export XRPL_DAILY_CAP_XRP=20
export XRPL_REQUIRE_MEMO=1
# export XRPL_ALLOWLIST="rA...,rB..."
# export XRPL_SERVER="wss://xrplcluster.com"   # default: testnet

npx xrpl-agent-pay balance
npx xrpl-agent-pay pay --to rWorker... --amount 1.25 --memo "task #42"
npx xrpl-agent-pay escrow create --to rWorker... --amount 2 --memo "task #43"
npx xrpl-agent-pay escrow finish --owner rBuyer... --sequence 744972 \
  --condition HEX --preimage HEX
npx xrpl-agent-pay escrow cancel --owner rBuyer... --sequence 744972
npx xrpl-agent-pay channel open --to rWorker... --amount 3
npx xrpl-agent-pay channel claim --channel HEX64 --balance 0.5 \
  --signature HEX --public-key HEX --close
npx xrpl-agent-pay trustline set --currency USD --issuer rIssuer... --limit 1000
npx xrpl-agent-pay pay-iou --to rWorker... --amount 1.5 --currency USD \
  --issuer rIssuer... --memo "task #44"
npx xrpl-agent-pay history --limit 10
```

The CLI (and MCP server) keep the daily-cap ledger in
`./data/ledger.json` by default — override with `XRPL_LEDGER_PATH`.

Behind a proxy, set `https_proxy` and the CLI routes the WebSocket through it.

## MCP server

Agents that speak [MCP](https://modelcontextprotocol.io/) get the same
guarded payments as tools — the agent sees tools, never the seed, and
cannot widen its own limits (the supervisor sets them via env):

```bash
XRPL_SEED="s..." XRPL_PER_TX_CAP_XRP=5 XRPL_DAILY_CAP_XRP=20 \
  npx xrpl-agent-pay-mcp
```

Tools: `balance`, `history`, `pay_xrp`, `trustline_set`, `pay_iou`,
`escrow_create`, `escrow_finish`, `escrow_cancel`, `channel_open`,
`channel_claim`, `channel_close`. A guardrail refusal returns as a tool
error; nothing is signed or sent. Live smoke test against testnet:

```bash
npm run build && node examples/mcp-smoke.js
```

## Demo (testnet, no real funds)

```bash
npm run demo
```

Funds two agents from the XRPL testnet faucet, shows a guardrail blocking an
over-cap payment, settles a task through escrow, and sends a memo payment.

## Tests

```bash
npm test                 # unit + MCP (offline): guardrails, persistent
                         # ledger, tx builders, conditions, tool surface
npm run test:integration # XRPL testnet: faucet wallets, payment, escrow
                         # lifecycle, payment channel, IOU trustline+payment
```

## Testnet proof (2026-12-24)

Real transactions on XRPL testnet from the integration run
(buyer `rPrjYGBL9gK9NEwxk1UQYtviUoQJX7Gfw7`, worker
`rEH25HSyn9BCVssrKakCfi7ZNCdKYkmhpa`), all `tesSUCCESS`:

| Step | Tx hash |
| --- | --- |
| Payment 1.25 XRP + memo + InvoiceID | `1A7BC1373DCCCAC87552334AAD9EEDE59A161F6D5796B90B517BE31A249B8400` |
| EscrowCreate 2 XRP (sequence 744972) | `5E593BDEE9AED2324538B23D48B678545A9740DF8E36B2FD7BE155D14AC89378` |
| EscrowFinish (preimage release) | `E15C049679F38A8B87CB7F0DAD2C9625829BB8260F748EF2809DBC696128B21F` |
| PaymentChannelCreate 3 XRP | `1CEE13E76FC0ADC080BC87C7847B5711C5BD7D882669F3E0B24D337BEA223A0E` |
| PaymentChannelClaim 0.5 XRP + close | `38849CD12C76C34B716B6FC7D5023805B5CBE7484E477FC9353A2B1434F492F2` |

IOU/stablecoin proof from a later run the same day (self-issued test IOU
"USD" from faucet issuer `rJo642DUcWena1mJCbyjvbi1tgr9jWqwV9` — **not RLUSD**
or any real stablecoin; it proves the trustline/payment mechanics):

| Step | Tx hash |
| --- | --- |
| Issuer enable DefaultRipple | `2E1095339F2AC0094CA7FF23ED36ACDD6D970D466220D153FE0CFBA2F208D7FE` |
| Trustline USD (payer) | `170433CA61E48D16C5BB699DC66055520755C193E51E85DBFF3353F290A095D8` |
| Trustline USD (payee) | `A707EA70339504BAC8E39EB1D57B8A91234408A3D1A2FA12750B5E3093A9D816` |
| Issuance 4.5 USD issuer → payer | `EBF624A57A5F87C5266E61533F2FC309E9B5A30A19F32A5F5D037A03A47D8535` |
| IOU payment 1.5 USD payer → payee | `A9E5CFC66179FC94B0D1BD836D3498F0356A0AC71800890B478E03196F0C54D6` |

The IOU payment was independently re-verified via public JSON-RPC:
validated, ledger 745127, `tesSUCCESS`, amount 1.5 USD.

Look them up at https://testnet.xrpl.org — testnet ledgers reset
periodically, so hashes may age out; re-run `npm run test:integration` for
fresh proof.

## Optional Dioptra token check

Off by default. Set `DIOPTRA_CHECK=1` and, before an issued-currency payment (`payIou` / `pay-iou` / `pay_iou`) or a trust line (`trustlineSet`) is signed, the token is looked up in Dioptra's free public daily snapshot (<https://dioptraxrpl.com/tokens/index.json>). The reading is returned in `warnings` on the result, so CLI and MCP callers see it. It is advisory: it never refuses a payment, and a network error or a token that is not in the snapshot only adds an "unavailable" or "no reading" note. No key, wallet or payment is needed. The snapshot covers about 200 tokens and is rebuilt daily; it is not a live reading.

If `DIOPTRA_API_KEY` is also set to a prepaid Dioptra key ([dioptraxrpl.com/keys](https://dioptraxrpl.com/keys/)), the token is read live from `/v1/token/report` ($0.02 per call, sent in the `X-API-Key` header) instead, and the warning includes the signed reading id and signature. If the live call fails (401, 402, network), the daily snapshot is used and the warning says so.

## Architecture

```
src/guardrails.ts   caps / allowlist / memo policy, per-asset buckets
src/ledger.ts       persistent JSON daily-cap ledger (atomic writes)
src/txbuilders.ts   pure unsigned-tx builders (inspectable, unit-tested)
src/conditions.ts   PREIMAGE-SHA-256 crypto-conditions for escrow
src/client.ts       AgentPayments: guardrail check -> autofill -> sign -> submit
src/env.ts          env-configured agent factory (shared by CLI + MCP)
src/cli.ts          xrpl-agent-pay CLI
src/mcp.ts          xrpl-agent-pay-mcp MCP server (stdio)
```

The guardrail check runs inside `submit()` before connecting, autofill, or
signing, for every outflow kind (XRP payment, IOU payment, escrow create,
channel open/fund) — a refused spend never touches the network. The daily
ledger records a spend only after `tesSUCCESS`, so a failed submission does
not burn the budget.

## Honest limits

- Guardrails are **client-side**. They stop a misbehaving agent process using
  this library; they do not stop someone who extracts the seed and signs
  elsewhere. Keep seeds in a secret manager / env, and fund agent accounts
  with only what they may spend. For stronger guarantees use XRPL
  [regular keys / signer lists](https://xrpl.org/docs/concepts/accounts/multi-signing)
  and account reserves — not implemented here yet.
- The persistent ledger is a local JSON file with read-modify-write per
  record: two processes recording in the same instant can lose one entry
  (last writer wins). Fine for a client-side guardrail, not an accounting
  system of record. Library default is in-memory unless `ledgerPath` is
  set; CLI/MCP default to `./data/ledger.json`.
- IOU caps use the same numeric limit as XRP, denominated in IOU units —
  there is no FX conversion between assets.
- Escrow preimage handling is the caller's responsibility: whoever holds the
  preimage can release the escrow to its destination.
- Default server is **testnet**. Mainnet requires explicitly passing
  `server: "wss://xrplcluster.com"` (or `XRPL_SERVER`).

## License

MIT
