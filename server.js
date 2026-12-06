const express = require("express");
const path = require("path");
const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, "public"), { etag: true, maxAge: "1m" }));

async function fetchJson(url, timeoutMs = 9000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { "Accept": "application/json", "User-Agent": "ICHA-Crypto-Scanner/1.0" }
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = body.msg || body.retMsg || body.message || response.statusText;
      throw new Error("HTTP " + response.status + ": " + detail);
    }
    return body;
  } finally {
    clearTimeout(timer);
  }
}

function normalizeLevels(levels, side) {
  if (!Array.isArray(levels)) throw new Error("Invalid order book");
  const clean = levels.map(level => [Number(level[0]), Number(level[1])])
    .filter(([p, q]) => Number.isFinite(p) && Number.isFinite(q) && p > 0 && q > 0);
  clean.sort((a, b) => side === "asks" ? a[0] - b[0] : b[0] - a[0]);
  if (!clean.length) throw new Error("Empty order book");
  return clean;
}

function makeMarket(exchange, rawBids, rawAsks) {
  const bids = normalizeLevels(rawBids, "bids");
  const asks = normalizeLevels(rawAsks, "asks");
  const bid = bids[0][0];
  const ask = asks[0][0];
  if (!(bid > 0 && ask > 0 && bid < ask)) {
    throw new Error(exchange + " returned an invalid or crossed order book");
  }
  return { exchange, bid, ask, bids, asks };
}

async function binance(symbol) {
  const hosts = ["https://api.binance.com", "https://api1.binance.com", "https://api2.binance.com", "https://api3.binance.com"];
  let lastError;
  for (const host of hosts) {
    try {
      const book = await fetchJson(host + "/api/v3/depth?symbol=" + encodeURIComponent(symbol) + "&limit=100");
      if (book.code || !book.bids || !book.asks) throw new Error(book.msg || "Binance order book unavailable");
      return makeMarket("Binance", book.bids, book.asks);
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error("Binance unavailable on public endpoints: " + (lastError?.message || "request failed"));
}

async function bybit(symbol) {
  const book = await fetchJson("https://api.bybit.com/v5/market/orderbook?category=spot&symbol=" + encodeURIComponent(symbol) + "&limit=100");
  if (book.retCode !== 0 || !book.result?.b || !book.result?.a) {
    throw new Error("Bybit: " + (book.retMsg || "order book unavailable"));
  }
  return makeMarket("Bybit", book.result.b, book.result.a);
}

async function okx(symbol) {
  const instId = symbol.replace(/USDT$/, "-USDT");
  const book = await fetchJson("https://www.okx.com/api/v5/market/books?instId=" + encodeURIComponent(instId) + "&sz=100");
  if (book.code !== "0" || !book.data?.[0]) {
    throw new Error("OKX: " + (book.msg || "order book unavailable"));
  }
  return makeMarket("OKX", book.data[0].bids, book.data[0].asks);
}

const EXCHANGES = [binance, bybit, okx];

function depthQuote(levels, quoteBudget) {
  let remaining = quoteBudget;
  let base = 0;
  let quote = 0;
  for (const [price, quantity] of levels) {
    const availableQuote = price * quantity;
    const spend = Math.min(remaining, availableQuote);
    base += spend / price;
    quote += spend;
    remaining -= spend;
    if (remaining <= 1e-10) break;
  }
  return { base, quote, filled: remaining <= 1e-8, remaining };
}

function depthSell(levels, baseQuantity) {
  let remaining = baseQuantity;
  let quote = 0;
  for (const [price, quantity] of levels) {
    const sold = Math.min(remaining, quantity);
    quote += sold * price;
    remaining -= sold;
    if (remaining <= 1e-12) break;
  }
  return { quote, filled: remaining <= Math.max(1e-12, baseQuantity * 1e-8), remaining };
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, app: "ICHA Crypto Scanner", mode: "read-only" });
});

app.get("/api/scan", async (req, res) => {
  const symbol = String(req.query.symbol || "BTCUSDT").trim().toUpperCase();
  const rawBudget = req.query.budget === undefined ? 100 : Number(req.query.budget);
  const rawFee = req.query.fee === undefined || req.query.fee === "" ? 0.1 : Number(req.query.fee);

  if (!/^[A-Z0-9]{2,15}USDT$/.test(symbol)) {
    return res.status(400).json({ error: "Use a USDT spot pair, e.g. BTCUSDT or ETHUSDT." });
  }
  if (!Number.isFinite(rawBudget) || rawBudget < 10 || rawBudget > 100000) {
    return res.status(400).json({ error: "Budget must be between 10 and 100000 USDT." });
  }
  if (!Number.isFinite(rawFee) || rawFee < 0 || rawFee > 2) {
    return res.status(400).json({ error: "Fee must be between 0 and 2 percent per side." });
  }

  const results = await Promise.allSettled(EXCHANGES.map(fn => fn(symbol)));
  const markets = results.filter(x => x.status === "fulfilled").map(x => x.value);
  const errors = results.filter(x => x.status === "rejected").map(x => x.reason?.message || "Exchange unavailable");
  const feeRate = rawFee / 100;
  const opportunities = [];

  for (const buy of markets) {
    for (const sell of markets) {
      if (buy.exchange === sell.exchange) continue;
      const buyFill = depthQuote(buy.asks, rawBudget);
      if (!buyFill.filled || buyFill.base <= 0) continue;

      const sellFill = depthSell(sell.bids, buyFill.base);
      if (!sellFill.filled) continue;

      const buyCost = buyFill.quote;
      const sellProceeds = sellFill.quote;
      const buyFee = buyCost * feeRate;
      const sellFee = sellProceeds * feeRate;
      const totalFees = buyFee + sellFee;
      const net = sellProceeds - sellFee - buyCost - buyFee;

      opportunities.push({
        buy: buy.exchange,
        sell: sell.exchange,
        buyPrice: buyCost / buyFill.base,
        sellPrice: sellProceeds / buyFill.base,
        quantity: buyFill.base,
        investment: buyCost,
        gross: sellProceeds - buyCost,
        fees: totalFees,
        net,
        netPct: buyCost > 0 ? (net / buyCost) * 100 : 0,
        filled: true,
        profitableAfterTradingFees: net > 0
      });
    }
  }

  opportunities.sort((a, b) => b.net - a.net);
  res.set("Cache-Control", "no-store");
  res.json({
    symbol,
    budget: rawBudget,
    feePercentPerSide: rawFee,
    checkedAt: new Date().toISOString(),
    markets: markets.map(m => ({
      exchange: m.exchange,
      bid: m.bid,
      ask: m.ask,
      spread: m.ask - m.bid
    })),
    opportunities: opportunities.slice(0, 10),
    errors,
    notice: "Read-only estimate using sorted live order-book depth. Fee is applied on both buy and sell. Excludes withdrawal/network costs, taxes, transfer time, latency, exchange fee-tier differences and future price movement. It assumes funds and inventory are already available on both exchanges. Verify the live order books and your actual fees before trading. No trades are placed."
  });
});

app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.listen(PORT, () => console.log("ICHA Crypto Scanner listening on " + PORT));
