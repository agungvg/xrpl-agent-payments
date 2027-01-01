/**
 * AgentPayments — XRPL payments for AI agents behind spending guardrails.
 *
 * Every outbound transaction is checked against the guardrails BEFORE it is
 * signed. The seed is read from an environment variable by the caller and
 * passed in memory only; this library never logs or persists it.
 */
import { Client, Wallet, authorizeChannel, dropsToXrp, xrpToDrops } from "xrpl";
import type { SubmittableTransaction, TxResponse } from "xrpl";
import { Guardrails, type GuardrailConfig, type SpendRequest } from "./guardrails";
import { dioptraTokenCheck, type DioptraWarning } from "./dioptra";
import { FileSpendLedger } from "./ledger";
import {
  buildChannelClaim,
  buildChannelCreate,
  buildChannelFund,
  buildEnableRippling,
  buildEscrowCancel,
  buildEscrowCreate,
  buildEscrowFinish,
  buildIouPayment,
  buildPayment,
  buildTrustSet,
} from "./txbuilders";
import { generateCondition, fulfillmentFromPreimage } from "./conditions";

export const TESTNET_WSS = "wss://s.altnet.rippletest.net:51233";
export const MAINNET_WSS = "wss://xrplcluster.com";

export interface AgentPaymentsOptions {
  /** XRPL seed (s...). Pass from env var; never hard-code. */
  seed: string;
  guardrails: GuardrailConfig;
  /** WebSocket endpoint. Defaults to testnet — mainnet must be explicit. */
  server?: string;
  /** Optional HTTP agent (e.g. HttpsProxyAgent) for proxied networks. */
  agent?: import("http").Agent;
  /**
   * Path to a JSON file for the persistent daily-cap ledger. When set,
   * daily-cap accounting survives restarts and is shared across processes
   * using the same file. Omit for in-memory accounting.
   */
  ledgerPath?: string;
}

export interface TxResult {
  hash: string;
  result: string;
  ledgerIndex?: number;
  /** Present only when DIOPTRA_CHECK=1 and the transaction moves an issued token. Advisory. */
  warnings?: DioptraWarning[];
}

export class AgentPayments {
  readonly wallet: Wallet;
  readonly guardrails: Guardrails;
  private client: Client;

  constructor(opts: AgentPaymentsOptions) {
    this.wallet = Wallet.fromSeed(opts.seed);
    this.guardrails = new Guardrails(
      opts.guardrails,
      opts.ledgerPath ? new FileSpendLedger(opts.ledgerPath) : undefined,
    );
    this.client = new Client(opts.server ?? TESTNET_WSS, { agent: opts.agent });
  }

  get address(): string {
    return this.wallet.classicAddress;
  }

  async connect(): Promise<void> {
    if (!this.client.isConnected()) await this.client.connect();
  }

  async disconnect(): Promise<void> {
    if (this.client.isConnected()) await this.client.disconnect();
  }

  private async submit(
    tx: SubmittableTransaction,
    spend?: SpendRequest,
    token?: { currency: string; issuer: string },
  ): Promise<TxResult> {
    // Guardrail check first, before connecting or signing — a refused
    // spend never touches the network or produces a signed transaction.
    if (spend) this.guardrails.check(spend);
    // Optional Dioptra token check (DIOPTRA_CHECK=1), also before signing.
    // Advisory only: it adds a warning to the result and never refuses.
    const dioptra = token ? await dioptraTokenCheck(token.currency, token.issuer) : undefined;
    await this.connect();
    const prepared = await this.client.autofill(tx);
    const signed = this.wallet.sign(prepared);
    const response: TxResponse = await this.client.submitAndWait(signed.tx_blob);
    const meta = response.result.meta;
    const result =
      typeof meta === "object" && meta !== null && "TransactionResult" in meta
        ? String((meta as { TransactionResult: unknown }).TransactionResult)
        : "unknown";
    if (spend && result === "tesSUCCESS") this.guardrails.record(spend);
    return {
      hash: response.result.hash,
      result,
      ledgerIndex: response.result.ledger_index,
      ...(dioptra ? { warnings: [dioptra] } : {}),
    };
  }

  async balanceXrp(address: string = this.address): Promise<number> {
    await this.connect();
    const resp = await this.client.request({
      command: "account_info",
      account: address,
      ledger_index: "validated",
    });
    return Number(dropsToXrp(resp.result.account_data.Balance));
  }

  async history(limit = 10): Promise<unknown[]> {
    await this.connect();
    const resp = await this.client.request({
      command: "account_tx",
      account: this.address,
      limit,
    });
    return resp.result.transactions;
  }

  async pay(params: {
    to: string;
    amountXrp: number;
    memo?: string;
    invoiceId?: string;
    destinationTag?: number;
  }): Promise<TxResult> {
    const tx = buildPayment({ from: this.address, ...params });
    return this.submit(tx, {
      destination: params.to,
      amountXrp: params.amountXrp,
      memo: params.memo,
      kind: "payment",
    });
  }

  /**
   * Create a conditional escrow. If no preimage is supplied one is
   * generated and returned — store it; whoever holds it can release.
   */
  async escrowCreate(params: {
    to: string;
    amountXrp: number;
    preimageHex?: string;
    cancelAfterUnix?: number;
    memo?: string;
  }): Promise<TxResult & { condition: string; preimage: string; sequence?: number }> {
    const pair = generateCondition(
      params.preimageHex ? Buffer.from(params.preimageHex, "hex") : undefined,
    );
    const tx = buildEscrowCreate({
      from: this.address,
      to: params.to,
      amountXrp: params.amountXrp,
      condition: pair.condition,
      cancelAfterUnix: params.cancelAfterUnix,
      memo: params.memo,
    });
    const res = await this.submit(tx, {
      destination: params.to,
      amountXrp: params.amountXrp,
      memo: params.memo,
      kind: "escrow",
    });
    // The EscrowCreate sequence is needed to finish/cancel. Fetch it back.
    let sequence: number | undefined;
    if (res.result === "tesSUCCESS") {
      const lookup = await this.client.request({ command: "tx", transaction: res.hash });
      const r = lookup.result as unknown as {
        Sequence?: number;
        tx_json?: { Sequence?: number };
      };
      sequence = r.Sequence ?? r.tx_json?.Sequence;
    }
    return { ...res, condition: pair.condition, preimage: pair.preimage, sequence };
  }

  async escrowFinish(params: {
    owner: string;
    offerSequence: number;
    condition: string;
    preimageHex: string;
  }): Promise<TxResult> {
    const tx = buildEscrowFinish({
      from: this.address,
      owner: params.owner,
      offerSequence: params.offerSequence,
      condition: params.condition,
      fulfillment: fulfillmentFromPreimage(params.preimageHex),
    });
    return this.submit(tx);
  }

  async escrowCancel(params: {
    owner: string;
    offerSequence: number;
  }): Promise<TxResult> {
    const tx = buildEscrowCancel({ from: this.address, ...params });
    return this.submit(tx);
  }

  async channelOpen(params: {
    to: string;
    amountXrp: number;
    settleDelaySeconds?: number;
    memo?: string;
  }): Promise<TxResult & { channelId?: string }> {
    const tx = buildChannelCreate({
      from: this.address,
      to: params.to,
      amountXrp: params.amountXrp,
      settleDelaySeconds: params.settleDelaySeconds ?? 86400,
      publicKey: this.wallet.publicKey,
      memo: params.memo,
    });
    const res = await this.submit(tx, {
      destination: params.to,
      amountXrp: params.amountXrp,
      memo: params.memo,
      kind: "channel-open",
    });
    let channelId: string | undefined;
    if (res.result === "tesSUCCESS") {
      const lookup = await this.client.request({ command: "tx", transaction: res.hash });
      const meta = lookup.result.meta;
      if (typeof meta === "object" && meta !== null && "AffectedNodes" in meta) {
        for (const node of (meta as { AffectedNodes: unknown[] }).AffectedNodes) {
          const created = (node as { CreatedNode?: { LedgerEntryType?: string; LedgerIndex?: string } })
            .CreatedNode;
          if (created?.LedgerEntryType === "PayChannel") channelId = created.LedgerIndex;
        }
      }
    }
    return { ...res, channelId };
  }

  async channelFund(params: { channelId: string; amountXrp: number; to: string }): Promise<TxResult> {
    const tx = buildChannelFund({
      from: this.address,
      channelId: params.channelId,
      amountXrp: params.amountXrp,
    });
    return this.submit(tx, {
      destination: params.to,
      amountXrp: params.amountXrp,
      kind: "channel-fund",
    });
  }

  /**
   * Sign an off-ledger channel claim authorization (source side).
   * Returns hex signature the destination can submit with channelClaim.
   */
  signChannelClaim(channelId: string, cumulativeAmountXrp: number): string {
return authorizeChannel(this.wallet, channelId, xrpToDrops(cumulativeAmountXrp)).toUpperCase();
  }

  async channelClaim(params: {
    channelId: string;
    balanceXrp: number;
    signature?: string;
    publicKey?: string;
    close?: boolean;
  }): Promise<TxResult> {
    const tx = buildChannelClaim({ from: this.address, ...params });
    return this.submit(tx);
  }

  // ---------- IOU / stablecoin payments ----------

  /** Open/adjust a trust line so this account can hold an issued currency. */
  async trustlineSet(params: {
    currency: string;
    issuer: string;
    limit: number;
  }): Promise<TxResult> {
    const tx = buildTrustSet({ from: this.address, ...params });
    return this.submit(tx, undefined, { currency: params.currency, issuer: params.issuer });
  }

  /**
   * Pay an issued currency (IOU/stablecoin). Guardrails apply with the
   * cap denominated in IOU units, bucketed separately from XRP.
   * The receiver must already have a trust line for currency/issuer.
   */
  async payIou(params: {
    to: string;
    amount: number;
    currency: string;
    issuer: string;
    memo?: string;
    invoiceId?: string;
    destinationTag?: number;
  }): Promise<TxResult> {
    const tx = buildIouPayment({ from: this.address, ...params });
    return this.submit(
      tx,
      {
        destination: params.to,
        amountXrp: params.amount,
        asset: params.currency.toUpperCase(),
        memo: params.memo,
        kind: "iou-payment",
      },
      { currency: params.currency, issuer: params.issuer },
    );
  }

  /** IOU balance for one currency/issuer (0 if no trust line). */
  async iouBalance(currency: string, issuer: string, address: string = this.address): Promise<number> {
    await this.connect();
    const resp = await this.client.request({
      command: "account_lines",
      account: address,
      peer: issuer,
      ledger_index: "validated",
    });
    const line = resp.result.lines.find(
      (l) => l.currency.toUpperCase() === currency.toUpperCase(),
    );
    return line ? Number(line.balance) : 0;
  }

  /** Issuer helper: enable DefaultRipple so holders can pay each other. */
  async enableRippling(): Promise<TxResult> {
    return this.submit(buildEnableRippling(this.address));
  }
}
