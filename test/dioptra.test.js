// Unit tests: optional Dioptra token check. No network (fetch is stubbed).
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const {
  dioptraTokenCheck,
  dioptraCheckEnabled,
  hexCurrency,
  resetDioptraCache,
} = require("../dist/dioptra.js");

const FCX = "rwSgqza9DUzr8oPDkJz8xUbPbaxAyoeLus";
const RLUSD_ISSUER = "rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De";
const SNAPSHOT = {
  tokens: [
    {
      code: "FCX", currency: "FCX", issuer: FCX, risk_index: 60, band: "high",
      as_of: "2027-01-01T17:04:31Z", url: "https://dioptraxrpl.com/tokens/fcx-" + FCX + "/",
      reading: { reasons: [
        { finding: "At the $1,000 reference size the modelled slippage is 99.2%." },
        { finding: "Second reason." },
        { finding: "Third reason, not shown." },
      ] },
    },
    {
      code: "RLUSD", currency: "524C555344000000000000000000000000000000", issuer: RLUSD_ISSUER,
      risk_index: 6, band: "low", as_of: "2027-01-01T16:25:00Z", reading: { reasons: [] },
    },
  ],
};

let calls = 0;
function stubFetch(body, ok = true) {
  return async () => {
    calls++;
    return { ok, json: async () => body };
  };
}
const failingFetch = async () => {
  calls++;
  throw new Error("offline");
};

beforeEach(() => {
  calls = 0;
  resetDioptraCache();
  delete process.env.DIOPTRA_CHECK;
  delete process.env.DIOPTRA_INDEX_URL;
});

test("disabled by default: returns undefined and does not fetch", async () => {
  assert.equal(dioptraCheckEnabled(), false);
  assert.equal(await dioptraTokenCheck("FCX", FCX, stubFetch(SNAPSHOT)), undefined);
  assert.equal(calls, 0);
});

test("enabled: high-band token returns a review warning with two reasons", async () => {
  process.env.DIOPTRA_CHECK = "1";
  const w = await dioptraTokenCheck("FCX", FCX, stubFetch(SNAPSHOT));
  assert.equal(w.status, "ok");
  assert.equal(w.riskIndex, 60);
  assert.equal(w.band, "high");
  assert.match(w.message, /^Review before sending\. Dioptra risk index 60\/100 \(high\)/);
  assert.deepEqual(w.reasons, [
    "At the $1,000 reference size the modelled slippage is 99.2%.",
    "Second reason.",
  ]);
  assert.match(w.message, /Data by Dioptra/);
});

test("enabled: RLUSD by name matches the hex currency in the snapshot, low band not flagged", async () => {
  process.env.DIOPTRA_CHECK = "true";
  const w = await dioptraTokenCheck("RLUSD", RLUSD_ISSUER, stubFetch(SNAPSHOT));
  assert.equal(w.band, "low");
  assert.doesNotMatch(w.message, /Review before sending/);
});

test("enabled: snapshot is cached between calls", async () => {
  process.env.DIOPTRA_CHECK = "1";
  await dioptraTokenCheck("FCX", FCX, stubFetch(SNAPSHOT));
  await dioptraTokenCheck("RLUSD", RLUSD_ISSUER, stubFetch(SNAPSHOT));
  assert.equal(calls, 1);
});

test("enabled: token not covered is reported as no reading, not clean", async () => {
  process.env.DIOPTRA_CHECK = "1";
  const w = await dioptraTokenCheck("ZZZ", FCX, stubFetch(SNAPSHOT));
  assert.equal(w.status, "not_covered");
  assert.match(w.message, /not a clean result/);
});

test("enabled: same code from another issuer is not matched", async () => {
  process.env.DIOPTRA_CHECK = "1";
  const w = await dioptraTokenCheck("FCX", RLUSD_ISSUER, stubFetch(SNAPSHOT));
  assert.equal(w.status, "not_covered");
});

test("enabled: network error or bad response is unavailable, never throws", async () => {
  process.env.DIOPTRA_CHECK = "1";
  let w = await dioptraTokenCheck("FCX", FCX, failingFetch);
  assert.equal(w.status, "unavailable");
  resetDioptraCache();
  w = await dioptraTokenCheck("FCX", FCX, stubFetch({}, false));
  assert.equal(w.status, "unavailable");
  resetDioptraCache();
  w = await dioptraTokenCheck("FCX", FCX, stubFetch({ nope: 1 }));
  assert.equal(w.status, "unavailable");
});

test("hexCurrency handles names and hex codes", () => {
  assert.equal(hexCurrency("USD"), "5553440000000000000000000000000000000000");
  assert.equal(hexCurrency("RLUSD"), "524C555344000000000000000000000000000000");
  assert.equal(hexCurrency("524c555344000000000000000000000000000000"), "524C555344000000000000000000000000000000");
});

// ---- live mode (DIOPTRA_API_KEY) ----
const LIVE = {
  reading: { risk_index: 60, band: "high" },
  drivers: [{ finding: "Live reason one." }, { finding: "Live reason two." }, { finding: "Live reason three, not shown." }],
  proof: { reading_id: "abc-123", signature: "S".repeat(40), ledger_index: 109390627, as_of: "2027-01-01T18:51:40Z" },
};

function recordingFetch(handler) {
  const seen = [];
  const f = async (url, init) => {
    calls++;
    seen.push({ url: String(url), headers: (init && init.headers) || {} });
    return handler(String(url));
  };
  f.seen = seen;
  return f;
}
const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const status = (code) => ({ ok: false, status: code, json: async () => ({}) });

test("live: without a key the snapshot is used and the live API is not called", async () => {
  process.env.DIOPTRA_CHECK = "1";
  delete process.env.DIOPTRA_API_KEY;
  const f = recordingFetch(() => ok(SNAPSHOT));
  const w = await dioptraTokenCheck("FCX", FCX, f);
  assert.equal(w.mode, "snapshot");
  assert.ok(f.seen.every((s) => !s.url.includes("/v1/token/report")));
});

test("live: key set reads /v1/token/report with X-API-Key and returns live fields", async () => {
  process.env.DIOPTRA_CHECK = "1";
  process.env.DIOPTRA_API_KEY = "test-key";
  const f = recordingFetch(() => ok(LIVE));
  const w = await dioptraTokenCheck("FCX", FCX, f);
  assert.equal(f.seen.length, 1);
  assert.match(f.seen[0].url, /^https:\/\/api\.dioptraxrpl\.com\/v1\/token\/report\?/);
  assert.match(f.seen[0].url, /currency=FCX/);
  assert.equal(f.seen[0].headers["X-API-Key"], "test-key");
  assert.equal(w.mode, "live");
  assert.equal(w.riskIndex, 60);
  assert.equal(w.band, "high");
  assert.deepEqual(w.reasons, ["Live reason one.", "Live reason two."]);
  assert.equal(w.readingId, "abc-123");
  assert.equal(w.signature, "S".repeat(40));
  assert.equal(w.ledgerIndex, 109390627);
  assert.match(w.message, /live reading at ledger 109390627/);
  assert.ok(!JSON.stringify(w).includes("test-key"));
  await dioptraTokenCheck("FCX", FCX, f);
  assert.equal(f.seen.length, 1, "live reading cached");
  delete process.env.DIOPTRA_API_KEY;
});

for (const code of [401, 402]) {
  test(`live: HTTP ${code} falls back to the snapshot with a note`, async () => {
    process.env.DIOPTRA_CHECK = "1";
    process.env.DIOPTRA_API_KEY = "test-key";
    const f = recordingFetch((url) => (url.includes("/v1/token/report") ? status(code) : ok(SNAPSHOT)));
    const w = await dioptraTokenCheck("FCX", FCX, f);
    assert.equal(w.mode, "snapshot");
    assert.equal(w.liveError, `HTTP ${code}`);
    assert.match(w.message, new RegExp(`Live Dioptra reading unavailable \\(HTTP ${code}\\)`));
    assert.equal(w.riskIndex, 60);
    delete process.env.DIOPTRA_API_KEY;
  });
}

test("live: network error falls back to the snapshot; never throws", async () => {
  process.env.DIOPTRA_CHECK = "1";
  process.env.DIOPTRA_API_KEY = "test-key";
  const f = recordingFetch((url) => {
    if (url.includes("/v1/token/report")) throw new Error("offline");
    return ok(SNAPSHOT);
  });
  const w = await dioptraTokenCheck("FCX", FCX, f);
  assert.equal(w.mode, "snapshot");
  assert.equal(w.liveError, "network error");
  delete process.env.DIOPTRA_API_KEY;
});

test("live: key alone does nothing when DIOPTRA_CHECK is off", async () => {
  delete process.env.DIOPTRA_CHECK;
  process.env.DIOPTRA_API_KEY = "test-key";
  const f = recordingFetch(() => ok(LIVE));
  assert.equal(await dioptraTokenCheck("FCX", FCX, f), undefined);
  assert.equal(f.seen.length, 0);
  delete process.env.DIOPTRA_API_KEY;
});
