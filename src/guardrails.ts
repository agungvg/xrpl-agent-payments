/**
 * Spending guardrails for AI agents paying on XRPL.
 *
 * An autonomous agent holding a seed can drain its account in one bad
 * transaction. Guardrails are enforced client-side, before signing, so a
 * compromised prompt or a buggy agent loop hits a hard wall instead of an
 * empty wallet:
 *
 *  - per-transaction cap: no single payment/escrow/channel funding above X
 *  - daily cap: total outflow per UTC day above Y is refused
 *  - allowlist: if configured, only listed destination addresses may receive
 *  - memo required: optionally force every payment to carry an audit memo
 *
 * Caps are denominated per asset: the same numeric cap applies to XRP
 * outflows (in XRP) and to each IOU currency (in that currency's units),
 * tracked in separate ledger buckets so IOU spend never eats the XRP
 * budget or vice versa.
 *
 * Guardrails never widen: a check either passes exactly as configured or
 * throws GuardrailError. There is no override flag.
 */

export interface GuardrailConfig {
  /** Max amount in a single outbound transaction, per asset. Required, > 0. */
  perTxCapXrp: number;
  /** Max total sent per UTC day, per asset. Optional; omit for no daily cap. */
  dailyCapXrp?: number;
  /** If non-empty, only these classic addresses may receive funds. */
  allowlist?: string[];
  /** If true, payments must carry a non-empty memo. */
  requireMemo?: boolean;
}

export interface SpendRequest {
  /** Destination classic address (r...). */
  destination: string;
  /** Amount in asset units (XRP for XRP payments, IOU units for IOUs). */
  amountXrp: number;
  /** Asset bucket: "XRP" (default) or an IOU currency code, e.g. "USD". */
  asset?: string;
  /** Memo text, if any. */
  memo?: string;
  /** What kind of outflow this is, for error messages. */
  kind: "payment" | "iou-payment" | "escrow" | "channel-open" | "channel-fund";
}

export class GuardrailError extends Error {
  constructor(
    message: string,
    public readonly rule: string,
  ) {
    super(message);
    this.name = "GuardrailError";
  }
}

/** Daily outflow accounting, one bucket per asset. */
export interface SpendLedgerLike {
  spentToday(asset?: string): number;
  record(amount: number, asset?: string): void;
}

/** In-memory ledger: a restarted agent starts a fresh day bucket.
 *  Use FileSpendLedger (ledger.ts) for restart-proof accounting. */
export class SpendLedger implements SpendLedgerLike {
  private day = "";
  private totals: Record<string, number> = {};

  constructor(private readonly now: () => Date = () => new Date()) {}

  private rollDay(): void {
    const today = this.now().toISOString().slice(0, 10);
    if (today !== this.day) {
      this.day = today;
      this.totals = {};
    }
  }

  spentToday(asset = "XRP"): number {
    this.rollDay();
    return this.totals[asset] ?? 0;
  }

  spentTodayXrp(): number {
    return this.spentToday("XRP");
  }

  record(amount: number, asset = "XRP"): void {
    this.rollDay();
    this.totals[asset] = (this.totals[asset] ?? 0) + amount;
  }
}

export class Guardrails {
  readonly ledger: SpendLedgerLike;

  constructor(
    private readonly config: GuardrailConfig,
    ledger?: SpendLedgerLike,
  ) {
    if (!(config.perTxCapXrp > 0)) {
      throw new GuardrailError("perTxCapXrp must be > 0", "config");
    }
    if (config.dailyCapXrp !== undefined && !(config.dailyCapXrp > 0)) {
      throw new GuardrailError("dailyCapXrp must be > 0", "config");
    }
    this.ledger = ledger ?? new SpendLedger();
  }

  /**
   * Validate an outbound spend. Throws GuardrailError on any violation.
   * Does NOT record the spend — call record() after the tx is submitted,
   * so a failed submission does not burn the daily budget.
   */
  check(req: SpendRequest): void {
    const asset = req.asset ?? "XRP";
    if (!Number.isFinite(req.amountXrp) || req.amountXrp <= 0) {
      throw new GuardrailError(
        `amount must be a positive number, got ${req.amountXrp}`,
        "amount",
      );
    }
    if (req.amountXrp > this.config.perTxCapXrp) {
      throw new GuardrailError(
        `${req.kind} of ${req.amountXrp} ${asset} exceeds per-tx cap of ${this.config.perTxCapXrp} ${asset}`,
        "per-tx-cap",
      );
    }
    const allowlist = this.config.allowlist ?? [];
    if (allowlist.length > 0 && !allowlist.includes(req.destination)) {
      throw new GuardrailError(
        `destination ${req.destination} is not on the allowlist`,
        "allowlist",
      );
    }
    if (this.config.requireMemo && !(req.memo && req.memo.trim().length > 0)) {
      throw new GuardrailError(
        `${req.kind} requires a memo (audit trail) but none was provided`,
        "memo-required",
      );
    }
    if (this.config.dailyCapXrp !== undefined) {
      const projected = this.ledger.spentToday(asset) + req.amountXrp;
      if (projected > this.config.dailyCapXrp) {
        throw new GuardrailError(
          `${req.kind} of ${req.amountXrp} ${asset} would bring today's total to ${projected} ${asset}, above daily cap of ${this.config.dailyCapXrp} ${asset}`,
          "daily-cap",
        );
      }
    }
  }

  /** Record a submitted spend against the daily cap. */
  record(req: SpendRequest): void {
    this.ledger.record(req.amountXrp, req.asset ?? "XRP");
  }

  /** check + record in one step, for callers that submit immediately. */
  authorize(req: SpendRequest): void {
    this.check(req);
    this.record(req);
  }
}
