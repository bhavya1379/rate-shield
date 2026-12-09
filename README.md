# 🛡️ Rate Shield

A currency and crypto dashboard backed by a custom proxy API. The backend fetches live data from several public APIs in parallel, cleans it into one schema, caches it, and shows exchange rates, crypto prices and arbitrage spreads between sources.

## Features

- **Single endpoint:** `GET /api/rates?base=USD` returns fiat rates and crypto prices in one clean JSON response.
- **Multiple sources fetched in parallel:**
  - Fiat: open.er-api.com, Frankfurter
  - Crypto: CoinGecko, Coinbase, Binance
- **In-memory TTL cache (60s):** protects the public APIs from rate limits. Concurrent requests for the same data share one upstream call.
- **Graceful degradation:** uses `Promise.allSettled` with a 4s timeout per API. If a source fails, the response still returns with `partial: true` and warnings. If a source fails after being cached, stale data is served and marked `stale`. A 502 is returned only if every source fails.
- **Arbitrage view:** shows the price spread between sources and which one is cheapest to buy from and best to sell on.

## Run it

Requires Node.js 18 or newer.

```bash
npm install
npm start
```

Open http://localhost:3000

## API

`GET /api/rates?base=USD`

```json
{
  "base": "USD",
  "partial": false,
  "warnings": [],
  "sources": { "coingecko": { "type": "crypto", "status": "ok", "cached": true, "ageSec": 12 } },
  "fiat": { "EUR": { "prices": { "erapi": 0.92 }, "low": 0.92, "high": 0.92 } },
  "crypto": { "BTC": { "prices": {}, "spreadPct": 0.1, "buyOn": "coinbase", "sellOn": "coingecko" } }
}
```

`GET /api/_cache` shows the current cache keys and their remaining TTL.

## Stack

Node.js, Express 5, vanilla JavaScript frontend.