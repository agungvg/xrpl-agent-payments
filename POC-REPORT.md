# XRPL Agent Payments — PoC Report (2026-12-24)

Built locally for XRPL Glow Wave #5 (retroactive: ship open-source first,
apply before 31 Dec 2026). **Nothing applied, posted, or pushed.**
Testnet only; no real funds touched.

## What was built

`~/workspace/grants/mina-iotex-bifrost-xrpl/xrpl-agent-payments/`
TypeScript library + CLI on xrpl.js v4.6, MIT.

- `src/guardrails.ts` — per-tx cap, daily cap (UTC ledger, records only on
  `tesSUCCESS`), destination allowlist, memo-required policy. Checked
  before signing for every outflow kind; no override.
- `src/txbuilders.ts` — pure unsigned-tx builders: Payment (memo,
  InvoiceID, destination tag), EscrowCreate/Finish/Cancel,
  PaymentChannelCreate/Fund/Claim (tfClose).
- `src/conditions.ts` — PREIMAGE-SHA-256 crypto-conditions
  (five-bells-condition).
- `src/client.ts` — `AgentPayments`: pay, escrowCreate/Finish/Cancel,
  channelOpen/Fund/Claim, signChannelClaim (off-ledger authorization),
  balanceXrp, history. Default server = XRPL testnet; mainnet explicit.
  Optional HTTP `agent` for proxied networks.
- `src/cli.ts` — `xrpl-agent-pay` CLI; seed + limits from env only
  (`XRPL_SEED`, `XRPL_PER_TX_CAP_XRP`, `XRPL_DAILY_CAP_XRP`,
  `XRPL_ALLOWLIST`, `XRPL_REQUIRE_MEMO`, `XRPL_SERVER`). Honors
  `https_proxy`.
- `examples/demo.js` — two faucet-funded agents: guardrail block, escrow
  settlement, memo payment.

## Verification

- `tsc` clean.
- Unit tests **13/13 pass** (guardrail caps/allowlist/memo/day-rollover,
  tx builders, condition determinism). Offline, no network.
- Integration tests **6/6 pass** against XRPL testnet with faucet-funded
  wallets (faucet API `https://faucet.altnet.rippletest.net/accounts`,
  programmatic; seeds in memory only, never printed or stored).
- Demo run end-to-end on testnet: guardrail blocked 50 XRP payment at
  5 XRP cap; escrow create/release `tesSUCCESS`; payment `tesSUCCESS`;
  worker balance 102.499577 XRP.
- CLI smoke: `balance` returned 100 XRP on a fresh faucet account;
  over-cap `pay` refused with exit 1 and guardrail message.
- Secret-grep clean: no seed pattern in src/test/examples/README.
  `.gitignore` covers `node_modules/`, `dist/`, `.env`, `*.seed`.

### Testnet proof (integration run, 2026-12-24)

Buyer `rPrjYGBL9gK9NEwxk1UQYtviUoQJX7Gfw7`, worker
`rEH25HSyn9BCVssrKakCfi7ZNCdKYkmhpa`. All `tesSUCCESS`; escrow-finish
independently re-verified via public JSON-RPC
(`s.altnet.rippletest.net:51234`): validated, ledger 744977.

| Step | Tx hash |
| --- | --- |
| Payment 1.25 XRP + memo + InvoiceID | `1A7BC1373DCCCAC87552334AAD9EEDE59A161F6D5796B90B517BE31A249B8400` |
| EscrowCreate 2 XRP (sequence 744972) | `5E593BDEE9AED2324538B23D48B678545A9740DF8E36B2FD7BE155D14AC89378` |
| EscrowFinish (preimage release) | `E15C049679F38A8B87CB7F0DAD2C9625829BB8260F748EF2809DBC696128B21F` |
| PaymentChannelCreate 3 XRP | `1CEE13E76FC0ADC080BC87C7847B5711C5BD7D882669F3E0B24D337BEA223A0E` |
| PaymentChannelClaim 0.5 XRP + close | `38849CD12C76C34B716B6FC7D5023805B5CBE7484E477FC9353A2B1434F492F2` |

Demo run hashes: escrow create
`3D1D46D02CB1EDBD9D4E633BA1B6D8FE2208CA29CB70F36B960CB2B73F732A28`,
release `B981C7DCF7D6005F24F56D9B106E7B59387CB8A3029DADF080F38FB8D40F9DC9`,
payment `37514AEB61C9AE529B6EDF281E6B099C832042BA93DF67C38084F51D4036DAD4`.
Testnet ledgers reset periodically; hashes may age out — rerun
`npm run test:integration` for fresh proof.

## Obstacles hit and fixed

1. Direct WSS to testnet failed from this VM (`SSL wrong version number` —
   outbound proxy interception; node fetch worked via `NODE_USE_ENV_PROXY`,
   `ws` does not read proxy env). Fix: library accepts an HTTP `agent`
   option; CLI/test/demo build an `HttpsProxyAgent` from `https_proxy`
   when set. This is also a real feature for proxied deployments.
2. Escrow sequence lookup returned undefined: XRPL API v2 nests tx fields
   under `tx_json`. Client now reads both shapes.
3. `authorizeChannel` is a standalone xrpl.js export, not a Wallet method.
4. One early faucet probe printed a throwaway testnet seed into tool
   output; that wallet was discarded unused and never referenced again.
   All subsequent seeds stayed in memory/env only.

## Improvement round (2026-12-24, same day)

Three gaps closed after review:

1. **MCP server** (`src/mcp.ts`, bin `xrpl-agent-pay-mcp`, stdio,
   @modelcontextprotocol/sdk): tools `balance`, `history`, `pay_xrp`,
   `trustline_set`, `pay_iou`, `escrow_create/finish/cancel`,
   `channel_open/claim/close` — all through the same guardrails, seed and
   limits from env (`src/env.ts`, shared with CLI). Guardrail refusals
   return as tool errors. Offline MCP tests 3/3 (in-memory transport:
   tool list, balance call, over-cap refusal). Live smoke
   (`examples/mcp-smoke.js`) against testnet with a faucet wallet
   (`r9XsFNXzhxN5ZCfXxgEgkK88tKkY3FrgGD`): initialize OK, 11 tools listed,
   balance call returned 100 XRP, over-cap `pay_xrp` (50 > cap 5) refused
   with guardrail error.
2. **IOU/stablecoin payments**: `trustlineSet`, `payIou`, `iouBalance`,
   `enableRippling` in library + `trustline set` / `pay-iou` CLI commands.
   Guardrail caps apply in IOU units, ledger bucketed per asset.
   Proven on testnet with a **self-issued test IOU** ("USD" from faucet
   issuer `rJo642DUcWena1mJCbyjvbi1tgr9jWqwV9` — not RLUSD/real
   stablecoin): DefaultRipple `2E1095339F2AC0094CA7FF23ED36ACDD6D970D466220D153FE0CFBA2F208D7FE`,
   trustlines `170433CA61E48D16C5BB699DC66055520755C193E51E85DBFF3353F290A095D8`
   + `A707EA70339504BAC8E39EB1D57B8A91234408A3D1A2FA12750B5E3093A9D816`,
   issuance 4.5 USD `EBF624A57A5F87C5266E61533F2FC309E9B5A30A19F32A5F5D037A03A47D8535`,
   holder-to-holder payment 1.5 USD
   `A9E5CFC66179FC94B0D1BD836D3498F0356A0AC71800890B478E03196F0C54D6`
   (independently re-verified via public JSON-RPC: validated, ledger
   745127, tesSUCCESS). Over-cap IOU payment (6 > cap 5) refused pre-signing.
3. **Persistent daily-cap ledger** (`src/ledger.ts`, `FileSpendLedger`):
   JSON file, path via `ledgerPath` option / `XRPL_LEDGER_PATH` env
   (CLI+MCP default `./data/ledger.json`, gitignored), atomic tmp+rename
   writes, re-read on every check/record. Unit tests prove cap enforced
   across two instances (restart) and across processes, plus stale-day
   rollover and corrupt-file recovery. Also moved the guardrail check
   before `connect()` so a refused spend never touches the network.

Verification after improvements: `tsc` clean; unit+MCP tests **21/21 pass**
(13 original + 5 new unit + 3 MCP); integration **7/7 pass** on testnet
(6 original + IOU flow), fresh hashes in the run output; MCP live smoke OK.
Version bumped to 0.2.0.

## Honest limits

- Guardrails are client-side: they stop a misbehaving agent using this
  library, not seed extraction. Fund agent accounts with spendable amounts
  only; signer lists/regular keys not implemented.
- Persistent ledger is local JSON with read-modify-write; simultaneous
  records from two processes can lose an entry (last writer wins).
  Library default remains in-memory unless `ledgerPath` is set.
- IOU caps share the XRP numeric limit, denominated in IOU units; no FX
  conversion. Test IOU was self-issued, not RLUSD.
- Escrow preimage custody is the caller's responsibility.

## Next steps (need Lyso's tap)

1. Publish repo to GitHub (agungvg) — required for Glow retroactive proof.
2. Apply XRPL Glow Wave #5 at glow.xrpl-commons.org before 31 Dec 2026;
   KYC at payout.
