/**
 * Pure transaction builders. No network, no signing — these return unsigned
 * XRPL transaction objects so they can be unit-tested and inspected (by a
 * human or a supervising agent) before anything is signed.
 */
import { xrpToDrops } from "xrpl";
import type {
  AccountSet,
  EscrowCancel,
  EscrowCreate,
  EscrowFinish,
  Memo,
  Payment,
  PaymentChannelClaim,
  PaymentChannelCreate,
  PaymentChannelFund,
  TrustSet,
} from "xrpl";

export function toHexMemo(text: string): Memo {
  return {
    Memo: {
      MemoType: Buffer.from("agent-payment", "utf8").toString("hex").toUpperCase(),
      MemoData: Buffer.from(text, "utf8").toString("hex").toUpperCase(),
    },
  };
}

export interface PayParams {
  from: string;
  to: string;
  amountXrp: number;
  memo?: string;
  /** InvoiceID: 64 hex chars (32 bytes). */
  invoiceId?: string;
  destinationTag?: number;
}

export function buildPayment(p: PayParams): Payment {
  const tx: Payment = {
    TransactionType: "Payment",
    Account: p.from,
    Destination: p.to,
    Amount: xrpToDrops(p.amountXrp),
  };
  if (p.memo) tx.Memos = [toHexMemo(p.memo)];
  if (p.invoiceId) {
    if (!/^[0-9A-Fa-f]{64}$/.test(p.invoiceId)) {
      throw new Error("invoiceId must be 64 hex characters (32 bytes)");
    }
    tx.InvoiceID = p.invoiceId.toUpperCase();
  }
  if (p.destinationTag !== undefined) tx.DestinationTag = p.destinationTag;
  return tx;
}

/** XRPL escrow times are seconds since the Ripple epoch (2000-01-01 UTC). */
export const RIPPLE_EPOCH_OFFSET = 946684800;

export function toRippleTime(unixSeconds: number): number {
  return unixSeconds - RIPPLE_EPOCH_OFFSET;
}

export interface EscrowCreateParams {
  from: string;
  to: string;
  amountXrp: number;
  /** PREIMAGE-SHA-256 crypto-condition, hex. Required unless finishAfter set. */
  condition?: string;
  /** Unix seconds after which anyone may finish (time-based escrow). */
  finishAfterUnix?: number;
  /** Unix seconds after which the creator may cancel. */
  cancelAfterUnix?: number;
  memo?: string;
}

export function buildEscrowCreate(p: EscrowCreateParams): EscrowCreate {
  if (!p.condition && p.finishAfterUnix === undefined) {
    throw new Error("escrow needs a condition and/or finishAfterUnix");
  }
  const tx: EscrowCreate = {
    TransactionType: "EscrowCreate",
    Account: p.from,
    Destination: p.to,
    Amount: xrpToDrops(p.amountXrp),
  };
  if (p.condition) tx.Condition = p.condition.toUpperCase();
  if (p.finishAfterUnix !== undefined) tx.FinishAfter = toRippleTime(p.finishAfterUnix);
  if (p.cancelAfterUnix !== undefined) tx.CancelAfter = toRippleTime(p.cancelAfterUnix);
  if (p.memo) tx.Memos = [toHexMemo(p.memo)];
  return tx;
}

export interface EscrowFinishParams {
  /** Account submitting the finish (anyone may finish a satisfied escrow). */
  from: string;
  /** Escrow creator account. */
  owner: string;
  /** Sequence number of the EscrowCreate transaction. */
  offerSequence: number;
  condition?: string;
  fulfillment?: string;
}

export function buildEscrowFinish(p: EscrowFinishParams): EscrowFinish {
  const tx: EscrowFinish = {
    TransactionType: "EscrowFinish",
    Account: p.from,
    Owner: p.owner,
    OfferSequence: p.offerSequence,
  };
  if (p.condition) tx.Condition = p.condition.toUpperCase();
  if (p.fulfillment) tx.Fulfillment = p.fulfillment.toUpperCase();
  return tx;
}

export function buildEscrowCancel(p: {
  from: string;
  owner: string;
  offerSequence: number;
}): EscrowCancel {
  return {
    TransactionType: "EscrowCancel",
    Account: p.from,
    Owner: p.owner,
    OfferSequence: p.offerSequence,
  };
}

export interface ChannelOpenParams {
  from: string;
  to: string;
  amountXrp: number;
  /** Seconds the source must wait to close an unclaimed channel. */
  settleDelaySeconds: number;
  /** Public key (hex) authorized to sign channel claims. */
  publicKey: string;
  memo?: string;
}

export function buildChannelCreate(p: ChannelOpenParams): PaymentChannelCreate {
  const tx: PaymentChannelCreate = {
    TransactionType: "PaymentChannelCreate",
    Account: p.from,
    Destination: p.to,
    Amount: xrpToDrops(p.amountXrp),
    SettleDelay: p.settleDelaySeconds,
    PublicKey: p.publicKey.toUpperCase(),
  };
  if (p.memo) tx.Memos = [toHexMemo(p.memo)];
  return tx;
}

export function buildChannelFund(p: {
  from: string;
  channelId: string;
  amountXrp: number;
}): PaymentChannelFund {
  return {
    TransactionType: "PaymentChannelFund",
    Account: p.from,
    Channel: p.channelId.toUpperCase(),
    Amount: xrpToDrops(p.amountXrp),
  };
}

export interface ChannelClaimParams {
  from: string;
  channelId: string;
  /** Cumulative amount claimed so far, in XRP. */
  balanceXrp: number;
  /** Source's signature over the claim, hex. */
  signature?: string;
  publicKey?: string;
  /** Set true to close the channel with this claim. */
  close?: boolean;
}

export function buildChannelClaim(p: ChannelClaimParams): PaymentChannelClaim {
  const tx: PaymentChannelClaim = {
    TransactionType: "PaymentChannelClaim",
    Account: p.from,
    Channel: p.channelId.toUpperCase(),
    Balance: xrpToDrops(p.balanceXrp),
  };
  if (p.signature) tx.Signature = p.signature.toUpperCase();
  if (p.publicKey) tx.PublicKey = p.publicKey.toUpperCase();
  if (p.close) tx.Flags = 0x00020000; // tfClose
  return tx;
}

// ---------- IOU / stablecoin payments ----------

/** XRPL currency codes: 3-char standard codes or 40-char hex. */
export function assertCurrencyCode(currency: string): string {
  if (/^[A-Za-z0-9]{3}$/.test(currency)) return currency.toUpperCase();
  if (/^[0-9A-Fa-f]{40}$/.test(currency)) return currency.toUpperCase();
  throw new Error(`invalid currency code: ${currency} (want 3-char code or 40-char hex)`);
}

export interface TrustSetParams {
  from: string;
  currency: string;
  issuer: string;
  /** Max IOU balance the account is willing to hold. */
  limit: number;
}

/** Open/adjust a trust line so the account can hold an issued currency. */
export function buildTrustSet(p: TrustSetParams): TrustSet {
  if (!(p.limit >= 0)) throw new Error("trustline limit must be >= 0");
  return {
    TransactionType: "TrustSet",
    Account: p.from,
    LimitAmount: {
      currency: assertCurrencyCode(p.currency),
      issuer: p.issuer,
      value: String(p.limit),
    },
  };
}

export interface IouPayParams {
  from: string;
  to: string;
  /** Amount in IOU units (e.g. 10 = 10 USD). */
  amount: number;
  currency: string;
  issuer: string;
  memo?: string;
  invoiceId?: string;
  destinationTag?: number;
}

/** Payment of an issued currency (IOU/stablecoin). Receiver needs a trust line. */
export function buildIouPayment(p: IouPayParams): Payment {
  if (!(p.amount > 0)) throw new Error("IOU amount must be > 0");
  const tx: Payment = {
    TransactionType: "Payment",
    Account: p.from,
    Destination: p.to,
    Amount: {
      currency: assertCurrencyCode(p.currency),
      issuer: p.issuer,
      value: String(p.amount),
    },
  };
  if (p.memo) tx.Memos = [toHexMemo(p.memo)];
  if (p.invoiceId) {
    if (!/^[0-9A-Fa-f]{64}$/.test(p.invoiceId)) {
      throw new Error("invoiceId must be 64 hex characters (32 bytes)");
    }
    tx.InvoiceID = p.invoiceId.toUpperCase();
  }
  if (p.destinationTag !== undefined) tx.DestinationTag = p.destinationTag;
  return tx;
}

/**
 * AccountSet enabling DefaultRipple (asfDefaultRipple = 8). An IOU issuer
 * needs this so holders can pay each other through the issuer's lines
 * instead of only back to the issuer.
 */
export function buildEnableRippling(from: string): AccountSet {
  return { TransactionType: "AccountSet", Account: from, SetFlag: 8 };
}
