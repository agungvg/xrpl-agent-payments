/**
 * Build an AgentPayments from environment variables — shared by the CLI
 * and the MCP server so a supervising process sets the seed and limits,
 * and the agent itself cannot widen them:
 *   XRPL_SEED             (required; never pass seeds as arguments)
 *   XRPL_PER_TX_CAP_XRP   (required, per asset)
 *   XRPL_DAILY_CAP_XRP    (optional, per asset)
 *   XRPL_ALLOWLIST        (comma-separated classic addresses, optional)
 *   XRPL_REQUIRE_MEMO     ("1" to require memos)
 *   XRPL_SERVER           (wss endpoint; default XRPL testnet)
 *   XRPL_LEDGER_PATH      (persistent daily-cap ledger file;
 *                          default ./data/ledger.json)
 */
import { AgentPayments } from "./client";

function env(name: string): string | undefined {
  const v = process.env[name];
  return v && v.length > 0 ? v : undefined;
}

export function agentFromEnv(): AgentPayments {
  const seed = env("XRPL_SEED");
  if (!seed) throw new Error("XRPL_SEED env var is required (never pass seeds as arguments)");
  const perTx = Number(env("XRPL_PER_TX_CAP_XRP") ?? "0");
  if (!(perTx > 0)) throw new Error("XRPL_PER_TX_CAP_XRP env var must be set to a positive number");
  const proxyUrl = env("https_proxy") ?? env("HTTPS_PROXY");
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const agent = proxyUrl ? new (require("https-proxy-agent").HttpsProxyAgent)(proxyUrl) : undefined;
  return new AgentPayments({
    seed,
    agent,
    server: env("XRPL_SERVER"),
    ledgerPath: env("XRPL_LEDGER_PATH") ?? "./data/ledger.json",
    guardrails: {
      perTxCapXrp: perTx,
      dailyCapXrp: env("XRPL_DAILY_CAP_XRP") ? Number(env("XRPL_DAILY_CAP_XRP")) : undefined,
      allowlist: env("XRPL_ALLOWLIST")?.split(",").map((s) => s.trim()).filter(Boolean),
      requireMemo: env("XRPL_REQUIRE_MEMO") === "1",
    },
  });
}
