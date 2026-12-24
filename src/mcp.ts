#!/usr/bin/env node
/**
 * xrpl-agent-pay-mcp — MCP (stdio) server exposing XRPL agent payments
 * as tools an AI agent can call directly. Every spending tool goes
 * through the same guardrails as the library/CLI, configured from env
 * by the supervising process (see env.ts): the agent sees tools, never
 * the seed, and cannot widen its own limits.
 *
 * Run: XRPL_SEED=s... XRPL_PER_TX_CAP_XRP=5 npx xrpl-agent-pay-mcp
 * Default network is XRPL testnet; set XRPL_SERVER for mainnet.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { AgentPayments } from "./client";
import { agentFromEnv } from "./env";

const json = (v: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(v, null, 2) }],
});

const err = (e: unknown) => ({
  content: [{ type: "text" as const, text: `error: ${e instanceof Error ? e.message : String(e)}` }],
  isError: true,
});

/** Wrap a tool body so guardrail refusals return as tool errors, not crashes. */
function tool<A>(fn: (args: A) => Promise<unknown>) {
  return async (args: A) => {
    try {
      return json(await fn(args));
    } catch (e) {
      return err(e);
    }
  };
}

export function createMcpServer(agent: AgentPayments): McpServer {
  const server = new McpServer({ name: "xrpl-agent-payments", version: "0.2.0" });

  server.tool(
    "balance",
    "XRP balance of the agent account (or a given address).",
    { address: z.string().optional().describe("classic address r...; omit for own account") },
    tool(async ({ address }) => ({
      address: address ?? agent.address,
      balanceXrp: await agent.balanceXrp(address),
    })),
  );

  server.tool(
    "history",
    "Recent transactions of the agent account.",
    { limit: z.number().int().positive().max(100).optional() },
    tool(async ({ limit }) => agent.history(limit ?? 10)),
  );

  server.tool(
    "pay_xrp",
    "Pay XRP to a destination. Guardrails (per-tx cap, daily cap, allowlist, memo policy) are enforced before signing; a refusal returns an error and nothing is sent.",
    {
      to: z.string().describe("destination classic address r..."),
      amountXrp: z.number().positive(),
      memo: z.string().optional(),
      invoiceId: z.string().optional().describe("64 hex chars"),
      destinationTag: z.number().int().nonnegative().optional(),
    },
    tool(async (a) => agent.pay(a)),
  );

  server.tool(
    "trustline_set",
    "Open or adjust a trust line so the agent account can hold an issued currency (IOU/stablecoin).",
    {
      currency: z.string().describe("3-char currency code, e.g. USD"),
      issuer: z.string().describe("issuer classic address r..."),
      limit: z.number().nonnegative().describe("max balance willing to hold"),
    },
    tool(async (a) => agent.trustlineSet(a)),
  );

  server.tool(
    "pay_iou",
    "Pay an issued currency (IOU/stablecoin). Receiver needs a trust line. Guardrail caps apply in IOU units, bucketed separately from XRP.",
    {
      to: z.string(),
      amount: z.number().positive().describe("amount in IOU units"),
      currency: z.string(),
      issuer: z.string(),
      memo: z.string().optional(),
      invoiceId: z.string().optional(),
      destinationTag: z.number().int().nonnegative().optional(),
    },
    tool(async (a) => agent.payIou(a)),
  );

  server.tool(
    "escrow_create",
    "Create a conditional XRP escrow (PREIMAGE-SHA-256). Returns condition, preimage, and sequence — the preimage releases the funds, store it safely.",
    {
      to: z.string(),
      amountXrp: z.number().positive(),
      cancelAfterUnix: z.number().int().positive().optional(),
      memo: z.string().optional(),
    },
    tool(async (a) => agent.escrowCreate(a)),
  );

  server.tool(
    "escrow_finish",
    "Release an escrow by presenting its preimage.",
    {
      owner: z.string().describe("escrow creator address"),
      offerSequence: z.number().int().positive(),
      condition: z.string().describe("condition hex from escrow_create"),
      preimageHex: z.string().describe("preimage hex from escrow_create"),
    },
    tool(async (a) => agent.escrowFinish(a)),
  );

  server.tool(
    "escrow_cancel",
    "Cancel an escrow after its CancelAfter time, returning funds to the creator.",
    {
      owner: z.string(),
      offerSequence: z.number().int().positive(),
    },
    tool(async (a) => agent.escrowCancel(a)),
  );

  server.tool(
    "channel_open",
    "Open a payment channel funded with XRP for streaming micropayments. Returns the channel ID.",
    {
      to: z.string(),
      amountXrp: z.number().positive(),
      settleDelaySeconds: z.number().int().positive().optional(),
      memo: z.string().optional(),
    },
    tool(async (a) => agent.channelOpen(a)),
  );

  server.tool(
    "channel_claim",
    "Claim from a payment channel (destination side), optionally closing it.",
    {
      channelId: z.string().describe("64 hex chars"),
      balanceXrp: z.number().nonnegative().describe("cumulative claimed amount in XRP"),
      signature: z.string().optional().describe("source signature hex"),
      publicKey: z.string().optional(),
      close: z.boolean().optional(),
    },
    tool(async (a) => agent.channelClaim(a)),
  );

  server.tool(
    "channel_close",
    "Close a payment channel with a final claim.",
    {
      channelId: z.string(),
      balanceXrp: z.number().nonnegative(),
      signature: z.string().optional(),
      publicKey: z.string().optional(),
    },
    tool(async (a) => agent.channelClaim({ ...a, close: true })),
  );

  return server;
}

if (require.main === module) {
  createMcpServer(agentFromEnv())
    .connect(new StdioServerTransport())
    .catch((e: Error) => {
      console.error(`error: ${e.message}`);
      process.exitCode = 1;
    });
}
