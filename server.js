import express from "express";
import cors from "cors";

const app = express();
app.use(cors());
app.use(express.static("public"));

const TTL_MS = 60_000;      // cache lifetime
const TIMEOUT_MS = 4_000;   // per-API timeout
const FIAT_TARGETS = ["EUR", "GBP", "INR", "JPY", "AUD", "CAD", "CHF"];
const COINS = { BTC: "bitcoin", ETH: "ethereum", SOL: "solana" };

/* ---------- In-memory TTL cache (+ in-flight dedupe + stale-if-error) ---------- */
const cache = new Map(); // key -> { value, expires, storedAt }
const inflight = new Map(); // key -> Promise

async function cached(key, fn) {
  const hit = cache.get(key);
  const now = Date.now();
  if (hit && hit.expires > now) {
    return { value: hit.value, status: "ok", cached: true, ageSec: Math.round((now - hit.storedAt) / 1000) };
  }
  if (inflight.has(key)) return inflight.get(key); // 5 users at once => 1 upstream call

  const p = (async () => {
    try {
      const value = await fn();
      cache.set(key, { value, expires: Date.now() + TTL_MS, storedAt: Date.now() });
      return { value, status: "ok", cached: false, ageSec: 0 };
    } catch (err) {
      if (hit) {
        // upstream failed: serve old data instead of nothing
        return { value: hit.value, status: "stale", cached: true, ageSec: Math.round((Date.now() - hit.storedAt) / 1000), error: err.message };
      }
      throw err;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, p);
  return p;
}

async function getJSON(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/* ---------- Source adapters: each returns a clean, uniform shape ---------- */
// Fiat: { EUR: 0.92, ... } (units of currency per 1 base)
const fiatSources = {
  erapi: async (base) => {
    const d = await getJSON(`https://open.er-api.com/v6/latest/${base}`);
    if (d.result !== "success") throw new Error("bad response");
    return d.rates;
  },
  frankfurter: async (base) => {
    const d = await getJSON(`https://api.frankfurter.app/latest?from=${base}`);
    return { ...d.rates, [base]: 1 };
  },
};

// Crypto: { BTC: priceInUSD, ... }
const cryptoSources = {
  coingecko: async () => {
    const ids = Object.values(COINS).join(",");
    const d = await getJSON(`https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd`);
    const out = {};
    for (const [sym, id] of Object.entries(COINS)) if (d[id]?.usd) out[sym] = d[id].usd;
    return out;
  },
  coinbase: async () => {
    const out = {};
    await Promise.all(
      Object.keys(COINS).map(async (sym) => {
        const d = await getJSON(`https://api.coinbase.com/v2/prices/${sym}-USD/spot`);
        out[sym] = Number(d.data.amount);
      })
    );
    return out;
  },
  binance: async () => {
    const symbols = encodeURIComponent(JSON.stringify(Object.keys(COINS).map((s) => `${s}USDT`)));
    const d = await getJSON(`https://api.binance.com/api/v3/ticker/price?symbols=${symbols}`);
    const out = {};
    for (const row of d) out[row.symbol.replace("USDT", "")] = Number(row.price);
    return out;
  },
};

/* ---------- Helpers ---------- */
const spread = (values) => {
  const nums = Object.values(values).filter((v) => typeof v === "number" && isFinite(v));
  if (nums.length < 2) return null;
  const lo = Math.min(...nums), hi = Math.max(...nums);
  return { low: lo, high: hi, spreadPct: +(((hi - lo) / lo) * 100).toFixed(4) };
};

const pickBest = (obj, fn) => {
  const entries = Object.entries(obj);
  return entries.length ? entries.reduce((a, b) => (fn(a[1], b[1]) ? a : b))[0] : null;
};

/* ---------- Route ---------- */
app.get("/api/rates", async (req, res) => {
  const base = String(req.query.base || "USD").toUpperCase();
  if (!/^[A-Z]{3}$/.test(base)) {
    return res.status(400).json({ error: "base must be a 3-letter currency code, e.g. USD" });
  }

  // Build every upstream call; allSettled => one failure never kills the response
  const jobs = [
    ...Object.entries(fiatSources).map(([name, fn]) => ({ name, type: "fiat", p: cached(`fiat:${name}:${base}`, () => fn(base)) })),
    ...Object.entries(cryptoSources).map(([name, fn]) => ({ name, type: "crypto", p: cached(`crypto:${name}`, fn) })),
  ];
  const results = await Promise.allSettled(jobs.map((j) => j.p));

  const sources = {};
  const warnings = [];
  const fiatData = {};   // source -> rates
  const cryptoData = {}; // source -> usd prices

  results.forEach((r, i) => {
    const { name, type } = jobs[i];
    if (r.status === "fulfilled") {
      const { value, status, cached: c, ageSec, error } = r.value;
      sources[name] = { type, status, cached: c, ageSec };
      if (status === "stale") warnings.push(`${name}: upstream failed (${error}), serving data that is ${ageSec}s old`);
      (type === "fiat" ? fiatData : cryptoData)[name] = value;
    } else {
      sources[name] = { type, status: "failed", error: r.reason?.message || "unknown error" };
      warnings.push(`${name}: unavailable (${r.reason?.message || "unknown error"})`);
    }
  });

  // Fiat schema: per currency -> price per source + spread
  const fiat = {};
  for (const cur of FIAT_TARGETS) {
    if (cur === base) continue;
    const prices = {};
    for (const [src, rates] of Object.entries(fiatData)) if (rates[cur]) prices[src] = rates[cur];
    if (Object.keys(prices).length) fiat[cur] = { prices, ...spread(prices) };
  }

  // Crypto schema: converted into the requested base using fiat rates
  const baseRatePerUSD = (() => {
    // how many `base` units equal 1 USD
    if (base === "USD") return 1;
    for (const rates of Object.values(fiatData)) if (rates.USD) return 1 / rates.USD;
    return null;
  })();

  const crypto = {};
  if (baseRatePerUSD === null) {
    warnings.push(`Could not convert crypto prices to ${base} (no fiat rates available); showing USD`);
  }
  const mult = baseRatePerUSD ?? 1;
  for (const sym of Object.keys(COINS)) {
    const prices = {};
    for (const [src, data] of Object.entries(cryptoData)) if (data[sym]) prices[src] = +(data[sym] * mult).toFixed(2);
    if (Object.keys(prices).length) {
      const s = spread(prices);
      crypto[sym] = {
        prices,
        ...s,
        buyOn: pickBest(prices, (a, b) => a < b),
        sellOn: pickBest(prices, (a, b) => a > b),
      };
    }
  }

  const okCount = Object.values(sources).filter((s) => s.status !== "failed").length;
  if (okCount === 0) {
    return res.status(502).json({ error: "All upstream sources failed", sources, warnings });
  }

  res.json({
    base,
    cryptoQuotedIn: baseRatePerUSD === null ? "USD" : base,
    fetchedAt: new Date().toISOString(),
    partial: warnings.length > 0,
    warnings,
    sources,
    fiat,
    crypto,
  });
});

// Optional: peek at the cache while testing
app.get("/api/_cache", (_req, res) =>
  res.json([...cache.entries()].map(([k, v]) => ({ key: k, expiresInSec: Math.round((v.expires - Date.now()) / 1000) })))
);

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Rate Shield running at http://localhost:${PORT}`));