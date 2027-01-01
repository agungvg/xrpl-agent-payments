/**
 * Optional Dioptra token check before issued-currency payments and trust lines.
 *
 * OFF by default. Set DIOPTRA_CHECK=1 to look the token up in Dioptra's free,
 * public daily snapshot (https://dioptraxrpl.com/tokens/index.json) BEFORE the
 * transaction is signed, and attach the reading to the result as a warning.
 * The check is advisory: it never refuses a payment, and a network error or a
 * token missing from the snapshot only adds an "unavailable" note.
 *
 * No key, no wallet and no payment are needed for the snapshot. It is a daily
 * snapshot, not a live reading.
 *
 * Optional live mode: if DIOPTRA_API_KEY holds a prepaid key
 * (https://dioptraxrpl.com/keys/), the token is read live from
 * GET https://api.dioptraxrpl.com/v1/token/report ($0.02 per call), with the
 * key in the X-API-Key header. On any error (401, 402, network) the check
 * falls back to the daily snapshot and says so. The key is never logged.
 *
 * Uses the global fetch built into Node 20+. No new dependency.
 */

export const DIOPTRA_INDEX_URL = "https://dioptraxrpl.com/tokens/index.json";
export const DIOPTRA_ATTRIBUTION = "Data by Dioptra (https://dioptraxrpl.com/tokens/)";
export const DIOPTRA_API_URL = "https://api.dioptraxrpl.com";
const TIMEOUT_MS = 8000;
const CACHE_MS = 10 * 60 * 1000;
const WARN_BANDS = new Set(["elevated", "high", "severe"]);

export interface DioptraWarning {
  source: "dioptra";
  mode: "snapshot" | "live";
  currency: string;
  issuer: string;
  status: "ok" | "not_covered" | "unavailable";
  riskIndex?: number;
  band?: string;
  asOf?: string;
  reasons?: string[];
  url?: string;
  /** Live mode only: verdict if the API returns one (decision or verdict). */
  verdict?: string;
  /** Live mode only: ledger the reading was taken at. */
  ledgerIndex?: number;
  /** Live mode only: id of the signed reading. */
  readingId?: string;
  /** Live mode only: Ed25519 signature of the reading. */
  signature?: string;
  /** Set when live mode failed and the daily snapshot was used instead. */
  liveError?: string;
  message: string;
}

interface SnapshotToken {
  code?: string;
  currency?: string;
  issuer?: string;
  risk_index?: number;
  band?: string;
  as_of?: string;
  url?: string;
  reading?: { reasons?: { finding?: string }[] };
}

let cache: { at: number; url: string; tokens: SnapshotToken[] } | undefined;
const liveCache = new Map<string, { at: number; warning: DioptraWarning }>(); // live reads cost credit

export function dioptraCheckEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.DIOPTRA_CHECK ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

/** XRPL currency as a 40-character uppercase hex code, or undefined. */
export function hexCurrency(code: string): string | undefined {
  if (!code) return undefined;
  if (code.length === 40 && /^[0-9a-fA-F]{40}$/.test(code)) return code.toUpperCase();
  const raw = Buffer.from(code, "ascii");
  if (raw.length === 0 || raw.length > 20) return undefined;
  return raw.toString("hex").toUpperCase().padEnd(40, "0");
}

async function loadSnapshot(fetchImpl: typeof fetch): Promise<SnapshotToken[] | undefined> {
  const url = process.env.DIOPTRA_INDEX_URL || DIOPTRA_INDEX_URL;
  if (cache && cache.url === url && Date.now() - cache.at < CACHE_MS) return cache.tokens;
  try {
    const res = await fetchImpl(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { tokens?: unknown };
    if (!Array.isArray(body.tokens)) return undefined;
    cache = { at: Date.now(), url, tokens: body.tokens as SnapshotToken[] };
    return cache.tokens;
  } catch {
    return undefined;
  }
}

function findToken(tokens: SnapshotToken[], currency: string, issuer: string): SnapshotToken | undefined {
  const want = hexCurrency(currency);
  return tokens.find((t) => {
    if (t.issuer !== issuer) return false;
    if (currency === t.code || currency === t.currency) return true;
    return want !== undefined && t.currency !== undefined && hexCurrency(t.currency) === want;
  });
}

async function snapshotCheck(
  currency: string,
  issuer: string,
  fetchImpl: typeof fetch,
): Promise<DioptraWarning> {
  const tokens = await loadSnapshot(fetchImpl);
  if (!tokens) {
    return {
      source: "dioptra",
      mode: "snapshot",
      currency,
      issuer,
      status: "unavailable",
      message: `Dioptra snapshot unavailable (network error); treat as unknown, not clean. ${DIOPTRA_ATTRIBUTION}`,
    };
  }
  const t = findToken(tokens, currency, issuer);
  if (!t) {
    return {
      source: "dioptra",
      mode: "snapshot",
      currency,
      issuer,
      status: "not_covered",
      message: `Token not in Dioptra's daily snapshot (about 200 tokens); no reading, not a clean result. ${DIOPTRA_ATTRIBUTION}`,
    };
  }
  const band = t.band ?? "unknown";
  const reasons = (t.reading?.reasons ?? [])
    .map((r) => r.finding)
    .filter((f): f is string => typeof f === "string")
    .slice(0, 2);
  const flag = WARN_BANDS.has(band) ? "Review before sending. " : "";
  const day = (t.as_of ?? "").slice(0, 10);
  return {
    source: "dioptra",
    mode: "snapshot",
    currency,
    issuer,
    status: "ok",
    riskIndex: t.risk_index,
    band,
    asOf: t.as_of,
    reasons,
    url: t.url,
    message:
      `${flag}Dioptra risk index ${t.risk_index}/100 (${band}), daily snapshot` +
      `${day ? " of " + day : ""}. ${DIOPTRA_ATTRIBUTION}`,
  };
}

interface LiveReport {
  reading?: { risk_index?: number; band?: string; decision?: string; verdict?: string };
  drivers?: { finding?: string }[];
  decision?: string;
  proof?: { reading_id?: string; signature?: string; ledger_index?: number; as_of?: string };
}

/** Live report with the prepaid key. Returns the warning, or an error reason. */
async function liveCheck(
  currency: string,
  issuer: string,
  key: string,
  fetchImpl: typeof fetch,
): Promise<{ warning?: DioptraWarning; error?: string }> {
  const cacheKey = `${currency}|${issuer}`;
  const hit = liveCache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_MS) return { warning: hit.warning };
  const base = process.env.DIOPTRA_API_URL || DIOPTRA_API_URL;
  const url = `${base.replace(/\/+$/, "")}/v1/token/report?${new URLSearchParams({ currency, issuer })}`;
  let res: Response;
  try {
    res = await fetchImpl(url, {
      headers: { accept: "application/json", "X-API-Key": key },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return { error: "network error" };
  }
  if (!res.ok) return { error: `HTTP ${res.status}` };
  let body: LiveReport;
  try {
    body = (await res.json()) as LiveReport;
  } catch {
    return { error: "unexpected response" };
  }
  if (!body || typeof body !== "object" || !body.reading) return { error: "unexpected response" };
  const band = body.reading.band ?? "unknown";
  const reasons = (body.drivers ?? [])
    .map((d) => d.finding)
    .filter((f): f is string => typeof f === "string")
    .slice(0, 2);
  const verdict = body.reading.decision ?? body.reading.verdict ?? body.decision;
  const flag = WARN_BANDS.has(band) ? "Review before sending. " : "";
  const warning: DioptraWarning = {
    source: "dioptra",
    mode: "live",
    currency,
    issuer,
    status: "ok",
    riskIndex: body.reading.risk_index,
    band,
    asOf: body.proof?.as_of,
    reasons,
    verdict,
    ledgerIndex: body.proof?.ledger_index,
    readingId: body.proof?.reading_id,
    signature: body.proof?.signature,
    message:
      `${flag}Dioptra risk index ${body.reading.risk_index}/100 (${band}), live reading` +
      `${body.proof?.ledger_index ? " at ledger " + body.proof.ledger_index : ""}. ${DIOPTRA_ATTRIBUTION}`,
  };
  liveCache.set(cacheKey, { at: Date.now(), warning });
  return { warning };
}

/**
 * Look up one issued token. Never throws. Returns undefined when the check
 * is disabled, so callers can leave their result unchanged.
 * Uses the live report when DIOPTRA_API_KEY is set, else the daily snapshot.
 */
export async function dioptraTokenCheck(
  currency: string,
  issuer: string,
  fetchImpl: typeof fetch = fetch,
): Promise<DioptraWarning | undefined> {
  if (!dioptraCheckEnabled()) return undefined;
  const key = (process.env.DIOPTRA_API_KEY ?? "").trim();
  if (!key) return snapshotCheck(currency, issuer, fetchImpl);
  const live = await liveCheck(currency, issuer, key, fetchImpl);
  if (live.warning) return live.warning;
  const fallback = await snapshotCheck(currency, issuer, fetchImpl);
  return {
    ...fallback,
    liveError: live.error,
    message: `Live Dioptra reading unavailable (${live.error}); showing the daily snapshot instead. ${fallback.message}`,
  };
}

/** Test helper: drop the in-memory snapshot cache. */
export function resetDioptraCache(): void {
  cache = undefined;
  liveCache.clear();
}
