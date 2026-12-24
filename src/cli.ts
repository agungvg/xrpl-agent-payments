#!/usr/bin/env node
/**
 * xrpl-agent-pay — CLI for AI agents paying on XRPL.
 *
 * Seed comes ONLY from the XRPL_SEED environment variable.
 * Guardrails come from env too, so a supervising process sets the limits
 * and the agent cannot widen them:
 *   XRPL_PER_TX_CAP_XRP   (required for spending commands)
 *   XRPL_DAILY_CAP_XRP    (optional)
 *   XRPL_ALLOWLIST        (comma-separated classic addresses, optional)
 *   XRPL_REQUIRE_MEMO     ("1" to require memos)
 *   XRPL_SERVER           (wss endpoint; default testnet)
 *   XRPL_LEDGER_PATH      (persistent daily-cap ledger; default ./data/ledger.json)
 */
import { agentFromEnv } from "./env";

function arg(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

function need(args: string[], name: string): string {
  const v = arg(args, name);
  if (!v) throw new Error(`--${name} is required`);
  return v;
}

const USAGE = `xrpl-agent-pay <command> [options]

  balance [--address r...]
  history [--limit N]
  pay --to r... --amount XRP [--memo text] [--invoice-id HEX64] [--tag N]
  trustline set --currency USD --issuer r... --limit N
  pay-iou --to r... --amount N --currency USD --issuer r... [--memo text]
  escrow create --to r... --amount XRP [--cancel-after-unix SECONDS] [--memo text]
  escrow finish --owner r... --sequence N --condition HEX --preimage HEX
  escrow cancel --owner r... --sequence N
  channel open --to r... --amount XRP [--settle-delay SECONDS] [--memo text]
  channel fund --channel HEX64 --to r... --amount XRP
  channel claim --channel HEX64 --balance XRP [--signature HEX] [--public-key HEX] [--close]

Env: XRPL_SEED, XRPL_PER_TX_CAP_XRP, XRPL_DAILY_CAP_XRP, XRPL_ALLOWLIST,
     XRPL_REQUIRE_MEMO=1, XRPL_SERVER (default XRPL testnet),
     XRPL_LEDGER_PATH (default ./data/ledger.json)`;

async function main(): Promise<void> {
  const [cmd, sub, ...rest] = process.argv.slice(2);
  const args = sub && !sub.startsWith("--") ? rest : [sub, ...rest].filter(Boolean) as string[];
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(USAGE);
    return;
  }
  const agent = agentFromEnv();
  try {
    let out: unknown;
    if (cmd === "balance") {
      out = { address: arg(args, "address") ?? agent.address, balanceXrp: await agent.balanceXrp(arg(args, "address")) };
    } else if (cmd === "history") {
      out = await agent.history(Number(arg(args, "limit") ?? "10"));
    } else if (cmd === "pay") {
      out = await agent.pay({
        to: need(args, "to"),
        amountXrp: Number(need(args, "amount")),
        memo: arg(args, "memo"),
        invoiceId: arg(args, "invoice-id"),
        destinationTag: arg(args, "tag") ? Number(arg(args, "tag")) : undefined,
      });
    } else if (cmd === "trustline" && sub === "set") {
      out = await agent.trustlineSet({
        currency: need(args, "currency"),
        issuer: need(args, "issuer"),
        limit: Number(need(args, "limit")),
      });
    } else if (cmd === "pay-iou") {
      out = await agent.payIou({
        to: need(args, "to"),
        amount: Number(need(args, "amount")),
        currency: need(args, "currency"),
        issuer: need(args, "issuer"),
        memo: arg(args, "memo"),
        invoiceId: arg(args, "invoice-id"),
        destinationTag: arg(args, "tag") ? Number(arg(args, "tag")) : undefined,
      });
    } else if (cmd === "escrow" && sub === "create") {
      out = await agent.escrowCreate({
        to: need(args, "to"),
        amountXrp: Number(need(args, "amount")),
        cancelAfterUnix: arg(args, "cancel-after-unix") ? Number(arg(args, "cancel-after-unix")) : undefined,
        memo: arg(args, "memo"),
      });
    } else if (cmd === "escrow" && sub === "finish") {
      out = await agent.escrowFinish({
        owner: need(args, "owner"),
        offerSequence: Number(need(args, "sequence")),
        condition: need(args, "condition"),
        preimageHex: need(args, "preimage"),
      });
    } else if (cmd === "escrow" && sub === "cancel") {
      out = await agent.escrowCancel({
        owner: need(args, "owner"),
        offerSequence: Number(need(args, "sequence")),
      });
    } else if (cmd === "channel" && sub === "open") {
      out = await agent.channelOpen({
        to: need(args, "to"),
        amountXrp: Number(need(args, "amount")),
        settleDelaySeconds: arg(args, "settle-delay") ? Number(arg(args, "settle-delay")) : undefined,
        memo: arg(args, "memo"),
      });
    } else if (cmd === "channel" && sub === "fund") {
      out = await agent.channelFund({
        channelId: need(args, "channel"),
        to: need(args, "to"),
        amountXrp: Number(need(args, "amount")),
      });
    } else if (cmd === "channel" && sub === "claim") {
      out = await agent.channelClaim({
        channelId: need(args, "channel"),
        balanceXrp: Number(need(args, "balance")),
        signature: arg(args, "signature"),
        publicKey: arg(args, "public-key"),
        close: args.includes("--close"),
      });
    } else {
      console.error(USAGE);
      process.exitCode = 2;
      return;
    }
    console.log(JSON.stringify(out, null, 2));
  } finally {
    await agent.disconnect();
  }
}

main().catch((err: Error) => {
  console.error(`error: ${err.message}`);
  process.exitCode = 1;
});
