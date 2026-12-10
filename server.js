const express = require("express");
const path = require("path");
const bybitTestnet = require("./lib/bybit-testnet");
const bybitLive = require("./lib/bybit-live");
const multiLive = require("./lib/multi-live");
const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
function requirePaperAdmin(req, res, next) {
  const expected = process.env.ADMIN_API_KEY;
  if (!expected) return res.status(503).json({ error:"Paper controls are locked: ADMIN_API_KEY is not configured." });
  if (req.get("x-admin-key") !== expected) return res.status(401).json({ error:"Enter the owner control key to use paper trading controls." });
  next();
}
app.use(express.static(path.join(__dirname, "public"), { etag: true, maxAge: 0, setHeaders: res => res.setHeader("Cache-Control", "no-cache") }));

const PAIRS = [
  "BTCUSDT","ETHUSDT","BNBUSDT","SOLUSDT","XRPUSDT","DOGEUSDT","ADAUSDT","TRXUSDT","AVAXUSDT","LINKUSDT",
  "DOTUSDT","LTCUSDT","BCHUSDT","TONUSDT","NEARUSDT","APTUSDT","ARBUSDT","OPUSDT","SUIUSDT","ATOMUSDT",
  "ETCUSDT","FILUSDT","ICPUSDT","UNIUSDT","AAVEUSDT","PEPEUSDT","SHIBUSDT","WIFUSDT","FLOKIUSDT","INJUSDT",
  "SEIUSDT","TIAUSDT","JUPUSDT","RENDERUSDT","FETUSDT","GRTUSDT","MKRUSDT","CRVUSDT","ALGOUSDT","VETUSDT",
  "XLMUSDT","EOSUSDT","HBARUSDT","SANDUSDT","MANAUSDT","THETAUSDT","RUNEUSDT","IMXUSDT","STXUSDT","ZECUSDT",
  "DYDXUSDT","ENAUSDT","PENDLEUSDT","ORDIUSDT","JTOUSDT","PYTHUSDT","WLDUSDT","ONDOUSDT","TAOUSDT","KASUSDT"
];
// Binance market data is consumed through WebSocket streams, not REST polling.
const WebSocket = require("ws");
const BINANCE_WS_STALE_MS = 15000;
const binanceBooks = new Map();
let binanceWs = null;
let binanceWsConnected = false;
let binanceWsLastMessageAt = null;
let binanceWsReconnectDelay = 5000;
function wait(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function startBinanceWebSocket() {
  if (binanceWs && (binanceWs.readyState === WebSocket.OPEN || binanceWs.readyState === WebSocket.CONNECTING)) return;
  const streams = PAIRS.map(symbol => symbol.toLowerCase() + "@depth20@100ms").join("/");
  const url = "wss://stream.binance.com:9443/stream?streams=" + streams;
  const socket = new WebSocket(url, { handshakeTimeout: 10000 });
  binanceWs = socket;
  socket.on("open", () => {
    binanceWsConnected = true;
    binanceWsReconnectDelay = 5000;
    console.log("Binance WebSocket depth stream connected for " + PAIRS.length + " pairs");
  });
  socket.on("message", raw => {
    try {
      const envelope = JSON.parse(raw.toString());
      const symbol = String(envelope.stream || "").split("@")[0].toUpperCase();
      const data = envelope.data || {};
      const bids = data.bids || data.b;
      const asks = data.asks || data.a;
      if (!PAIRS.includes(symbol) || !Array.isArray(bids) || !Array.isArray(asks)) return;
      const market = makeMarket("Binance", bids, asks);
      const updatedAt = Date.now();
      binanceBooks.set(symbol, { market, updatedAt });
      binanceWsLastMessageAt = updatedAt;
    } catch (error) {
      console.warn("Ignoring invalid Binance WebSocket depth update:", error.message || error);
    }
  });
  socket.on("close", (code, reason) => {
    if (binanceWs === socket) binanceWs = null;
    binanceWsConnected = false;
    console.warn("Binance WebSocket closed:", code, reason?.toString() || "");
    const delay = binanceWsReconnectDelay;
    binanceWsReconnectDelay = Math.min(60000, binanceWsReconnectDelay * 2);
    const timer = setTimeout(startBinanceWebSocket, delay);
    timer.unref?.();
  });
  socket.on("error", error => {
    binanceWsConnected = false;
    console.warn("Binance WebSocket error:", error.message || error);
  });
}

const exchangeQueues = { Bybit: Promise.resolve(), OKX: Promise.resolve(), MEXC: Promise.resolve(), Bitget: Promise.resolve() };
const exchangeLastRequestAt = { Bybit: 0, OKX: 0, MEXC: 0, Bitget: 0 };
const exchangeBlockedUntil = { Bybit: 0, OKX: 0, MEXC: 0, Bitget: 0 };
async function throttledExchangeFetch(exchange, url, minGapMs = 300) {
  // Serialize request start times, not entire network round trips. The previous
  // implementation held each exchange queue until its HTTP response completed,
  // which made a 60-pair scan wait behind up to 60 slow requests per venue.
  // Keep the same minimum spacing while allowing bounded in-flight requests.
  let release;
  const previousSlot = exchangeQueues[exchange];
  exchangeQueues[exchange] = new Promise(resolve => { release = resolve; });
  await previousSlot;
  const remaining = exchangeBlockedUntil[exchange] - Date.now();
  if (remaining > 0) {
    release();
    throw new Error(exchange + " cooling down after rate limit; retry in about " + Math.ceil(remaining / 1000) + " seconds");
  }
  const gap = minGapMs - (Date.now() - exchangeLastRequestAt[exchange]);
  if (gap > 0) await wait(gap);
  exchangeLastRequestAt[exchange] = Date.now();
  release();
  try {
    return await fetchJson(url);
  } catch (error) {
    const message = String(error.message || error);
    if (/HTTP 429|rate limit|too many requests/i.test(message)) exchangeBlockedUntil[exchange] = Date.now() + 60 * 1000;
    throw error;
  }
}

async function fetchJson(url, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { "Accept": "application/json", "User-Agent": "ICHA-Crypto-Scanner/1.1" }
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
  const bid = bids[0][0], ask = asks[0][0];
  if (!(bid > 0 && ask > bid)) throw new Error(exchange + " returned an invalid/crossed order book");
  return { exchange, bid, ask, bids, asks };
}

// Refresh exchange symbol directories periodically. This prevents requesting
// instruments that an exchange does not list and avoids noisy false errors.
const SYMBOL_CACHE_TTL_MS = 10 * 60 * 1000;
let bybitSpotSymbols = new Set();
let okxSpotSymbols = new Set();
let mexcSpotSymbols = new Set();
let bitgetSpotSymbols = new Set();
let symbolDirectoryUpdatedAt = 0;
let symbolDirectoryPromise = null;
async function refreshSymbolDirectories() {
  if (Date.now() - symbolDirectoryUpdatedAt < SYMBOL_CACHE_TTL_MS && (bybitSpotSymbols.size || okxSpotSymbols.size || mexcSpotSymbols.size || bitgetSpotSymbols.size)) return;
  if (symbolDirectoryPromise) return symbolDirectoryPromise;
  symbolDirectoryPromise = (async () => {
    const [bybitResult, okxResult, mexcResult, bitgetResult] = await Promise.allSettled([
      throttledExchangeFetch("Bybit", "https://api.bybit.com/v5/market/instruments-info?category=spot&limit=1000", 300),
      throttledExchangeFetch("OKX", "https://www.okx.com/api/v5/public/instruments?instType=SPOT", 300),
      throttledExchangeFetch("MEXC", "https://api.mexc.com/api/v3/exchangeInfo", 300),
      throttledExchangeFetch("Bitget", "https://api.bitget.com/api/v2/spot/public/symbols", 300)
    ]);
    if (bybitResult.status === "fulfilled" && bybitResult.value.retCode === 0 && Array.isArray(bybitResult.value.result?.list))
      bybitSpotSymbols = new Set(bybitResult.value.result.list.filter(x => x.status === "Trading" && x.quoteCoin === "USDT").map(x => x.symbol));
    if (okxResult.status === "fulfilled" && okxResult.value.code === "0" && Array.isArray(okxResult.value.data))
      okxSpotSymbols = new Set(okxResult.value.data.filter(x => x.state === "live" && x.quoteCcy === "USDT").map(x => String(x.instId || "").replace(/-/g, "")));
    if (mexcResult.status === "fulfilled" && Array.isArray(mexcResult.value.symbols))
      mexcSpotSymbols = new Set(mexcResult.value.symbols.filter(x => x.quoteAsset === "USDT" && (x.status === "1" || x.status === 1 || x.status === "ENABLED" || x.isSpotTradingAllowed === true)).map(x => String(x.symbol || "").toUpperCase()));
    if (bitgetResult.status === "fulfilled" && bitgetResult.value.code === "00000" && Array.isArray(bitgetResult.value.data))
      bitgetSpotSymbols = new Set(bitgetResult.value.data.filter(x => x.quoteCoin === "USDT" && x.symbol).map(x => String(x.symbol).toUpperCase()));
    symbolDirectoryUpdatedAt = Date.now();
    if (!bybitSpotSymbols.size && !okxSpotSymbols.size && !mexcSpotSymbols.size && !bitgetSpotSymbols.size) throw new Error("Bybit, OKX, MEXC and Bitget spot symbol directories are unavailable.");
  })().finally(() => { symbolDirectoryPromise = null; });
  return symbolDirectoryPromise;
}
async function binance(symbol) {
  const cached = binanceBooks.get(symbol);
  if (!cached || Date.now() - cached.updatedAt > BINANCE_WS_STALE_MS) {
    const error = new Error("Waiting for a fresh Binance WebSocket depth update");
    error.pending = true;
    throw error;
  }
  return cached.market;
}
async function bybit(symbol) {
  await refreshSymbolDirectories();
  if (!bybitSpotSymbols.has(symbol)) {
    const error = new Error("Pair is not listed for Bybit USDT spot");
    error.unsupported = true;
    throw error;
  }
  const book = await throttledExchangeFetch("Bybit", "https://api.bybit.com/v5/market/orderbook?category=spot&symbol=" + encodeURIComponent(symbol) + "&limit=100", 300);
  if (book.retCode !== 0 || !book.result?.b || !book.result?.a) throw new Error(book.retMsg || "Bybit order book unavailable");
  return makeMarket("Bybit", book.result.b, book.result.a);
}
async function okx(symbol) {
  await refreshSymbolDirectories();
  if (!okxSpotSymbols.has(symbol)) { const error = new Error("Pair is not listed for OKX USDT spot"); error.unsupported = true; throw error; }
  const instId = symbol.replace(/USDT$/, "-USDT");
  const book = await throttledExchangeFetch("OKX", "https://www.okx.com/api/v5/market/books?instId=" + encodeURIComponent(instId) + "&sz=100", 300);
  if (book.code !== "0" || !book.data?.[0]) throw new Error(book.msg || "OKX order book unavailable");
  return makeMarket("OKX", book.data[0].bids, book.data[0].asks);
}
async function mexc(symbol) {
  await refreshSymbolDirectories();
  if (!mexcSpotSymbols.has(symbol)) { const error = new Error("Pair is not listed for MEXC USDT spot"); error.unsupported = true; throw error; }
  const book = await throttledExchangeFetch("MEXC", "https://api.mexc.com/api/v3/depth?symbol=" + encodeURIComponent(symbol) + "&limit=100", 300);
  if (!Array.isArray(book.bids) || !Array.isArray(book.asks)) throw new Error(book.msg || "MEXC order book unavailable");
  return makeMarket("MEXC", book.bids, book.asks);
}
async function bitget(symbol) {
  await refreshSymbolDirectories();
  if (!bitgetSpotSymbols.has(symbol)) { const error = new Error("Pair is not listed for Bitget USDT spot"); error.unsupported = true; throw error; }
  const book = await throttledExchangeFetch("Bitget", "https://api.bitget.com/api/v2/spot/market/orderbook?symbol=" + encodeURIComponent(symbol) + "&type=step0&limit=100", 300);
  if (book.code !== "00000" || !Array.isArray(book.data?.bids) || !Array.isArray(book.data?.asks)) throw new Error(book.msg || "Bitget order book unavailable");
  return makeMarket("Bitget", book.data.bids, book.data.asks);
}
const EXCHANGE_NAMES = ["Binance","Bybit","OKX","MEXC","Bitget"];
const EXCHANGES = [binance, bybit, okx, mexc, bitget];
const MIN_NET_PROFIT_USDT = 1; // Public scanner display threshold after both trading fees.
const PAPER_MIN_NET_PROFIT_USDT = 1; // Automatic paper trades must clear at least $1 net after fees and slippage reserve.
const PAPER_MIN_NET_PROFIT_PCT = 0.10; // Manual paper-trade target after fees and the slippage reserve.
const AUTO_PAPER_MIN_NET_PROFIT_USDT = 0.005; // Paper-only: permit a half-cent minimum only when net remains positive after fees and slippage reserve.
const AUTO_PAPER_MIN_NET_PROFIT_PCT = 0.00; // No extra percentage hurdle; net must still exceed the positive USDT floor.
const PAPER_MIN_START_CAPITAL_USDT = 50;
const PAPER_DAILY_LOSS_LIMIT_USDT = 2;
const PAPER_DAILY_TIME_ZONE = "Africa/Lagos";
const PAPER_MAX_SPREAD_PCT = 0.10;
const PAPER_CUSTOMER_MAX_SPREAD_PCT = 0.50;
const PAPER_MAX_PRICE_MOVE_PCT = 0.50;
const PAPER_SLIPPAGE_RESERVE_PCT_PER_SIDE = 0.15;
const PAPER_MAX_AUTO_TRADE_PCT = 30;
const PAPER_MAX_DAILY_AUTO_TRADES = Infinity;
const PAPER_MAX_ACCOUNT_DRAWDOWN_PCT = 5;
const PAPER_MAX_CONSECUTIVE_LOSSES = 2;
const PAPER_BUILD_VERSION = "2026-12-10-paper-cap-30pct-v23";

function paperLocalDayKey(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: PAPER_DAILY_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return values.year + "-" + values.month + "-" + values.day;
}
function marketSpreadPct(market) {
  return ((market.ask - market.bid) / ((market.ask + market.bid) / 2)) * 100;
}

function depthQuote(levels, budget) {
  let remaining = budget, base = 0, quote = 0;
  for (const [price, qty] of levels) {
    const spend = Math.min(remaining, price * qty);
    base += spend / price; quote += spend; remaining -= spend;
    if (remaining <= 1e-10) break;
  }
  return { base, quote, filled: remaining <= 1e-8 };
}
function depthSell(levels, quantity) {
  let remaining = quantity, quote = 0;
  for (const [price, qty] of levels) {
    const sold = Math.min(remaining, qty); quote += sold * price; remaining -= sold;
    if (remaining <= 1e-12) break;
  }
  return { quote, filled: remaining <= Math.max(1e-12, quantity * 1e-8) };
}

async function scanSymbol(symbol, budget, feeRate) {
  const settled = await Promise.allSettled(EXCHANGES.map(fn => fn(symbol)));
  const markets = settled.filter(x => x.status === "fulfilled").map(x => x.value);
  const errors = settled.map((x, i) => x.status === "rejected" && !x.reason?.unsupported && !x.reason?.pending ? ({ exchange: EXCHANGE_NAMES[i], message: x.reason?.message || "Unavailable" }) : null).filter(Boolean);
  const opportunities = [];
  for (const buy of markets) for (const sell of markets) {
    if (buy.exchange === sell.exchange) continue;
    const bought = depthQuote(buy.asks, budget);
    if (!bought.filled || bought.base <= 0) continue;
    const sold = depthSell(sell.bids, bought.base);
    if (!sold.filled) continue;
    const buyFee = bought.quote * feeRate, sellFee = sold.quote * feeRate;
    const net = sold.quote - sellFee - bought.quote - buyFee;
    opportunities.push({
      symbol, buy: buy.exchange, sell: sell.exchange,
      buyPrice: bought.quote / bought.base, sellPrice: sold.quote / bought.base,
      quantity: bought.base, investment: bought.quote,
      gross: sold.quote - bought.quote, fees: buyFee + sellFee,
      net, netPct: net / bought.quote * 100, filled: true,
      profitableAfterTradingFees: net > 0
    });
  }
  opportunities.sort((a,b) => b.net - a.net);
  return { symbol, exchangesOnline: markets.map(m => m.exchange), markets: markets.map(m => ({exchange:m.exchange,bid:m.bid,ask:m.ask})), errors, best: opportunities[0] || null };
}
function validate(req, res) {
  const budget = req.query.budget === undefined ? 100 : Number(req.query.budget);
  const fee = req.query.fee === undefined ? 0.1 : Number(req.query.fee);
  if (!Number.isFinite(budget) || budget < 10 || budget > 100000) { res.status(400).json({error:"Budget must be between 10 and 100000 USDT."}); return null; }
  if (!Number.isFinite(fee) || fee < 0 || fee > 2) { res.status(400).json({error:"Fee must be between 0 and 2 percent per side."}); return null; }
  return {budget, feeRate:fee/100, fee};
}
async function pool(items, limit, fn) {
  const out = new Array(items.length); let next = 0;
  async function worker() { while (true) { const i = next++; if (i >= items.length) return; try { out[i] = await fn(items[i]); } catch(e) { out[i] = {symbol:items[i], errors:[{exchange:"Scanner",message:e.message}], best:null, exchangesOnline:[]}; } } }
  await Promise.all(Array.from({length:Math.min(limit,items.length)}, worker)); return out;
}

// Start one combined Binance depth stream for all configured spot pairs.
startBinanceWebSocket();

app.get("/api/health", (_req,res) => res.set("Cache-Control","no-store, no-cache, must-revalidate").json({ok:true,app:"ICHA Crypto Scanner",mode:"read-only-market-scan",liveOrderEngine:"bybit-manual-spot-limit",liveOrderExecutionEnabled:true,automaticCrossExchangeExecutionEnabled:false,supportedLiveOrderExchanges:["bybit"],maxLiveOrderNotionalUsdt:bybitLive.MAX_ORDER_NOTIONAL_USDT,maxLiveOrderAllocationPct:30,liveOrdersRequireExplicitConfirmation:true,buildVersion:PAPER_BUILD_VERSION,minimumNetProfitUsdt:MIN_NET_PROFIT_USDT,paperMinimumNetProfitUsdt:PAPER_MIN_NET_PROFIT_USDT,paperMinimumNetProfitPct:PAPER_MIN_NET_PROFIT_PCT,automaticPaperMinimumNetProfitUsdt:AUTO_PAPER_MIN_NET_PROFIT_USDT,automaticPaperMinimumNetProfitPct:AUTO_PAPER_MIN_NET_PROFIT_PCT,paperMaxAutoTradePct:PAPER_MAX_AUTO_TRADE_PCT,paperMaxSpreadPct:PAPER_MAX_SPREAD_PCT,paperCustomerMaxSpreadPct:PAPER_CUSTOMER_MAX_SPREAD_PCT,paperMaxPriceMovePct:PAPER_MAX_PRICE_MOVE_PCT,paperSlippageReservePctPerSide:PAPER_SLIPPAGE_RESERVE_PCT_PER_SIDE,paperDailyLossLimitUsdt:PAPER_DAILY_LOSS_LIMIT_USDT,paperLossStopMethod:"mark-to-market virtual equity using fresh bid prices for all held supported pairs after estimated sell fees",pairs:PAIRS.length,binanceWebSocketConnected:binanceWsConnected,binanceWebSocketBooks:binanceBooks.size,binanceWebSocketLastMessageAt:binanceWsLastMessageAt?new Date(binanceWsLastMessageAt).toISOString():null,binanceWebSocketStaleAfterMs:BINANCE_WS_STALE_MS}));
app.get("/api/pairs", (_req,res) => res.json({count:PAIRS.length,pairs:PAIRS}));
app.get("/api/scan", async (req,res) => {
  const cfg=validate(req,res); if(!cfg)return;
  const symbol=String(req.query.symbol||"BTCUSDT").trim().toUpperCase();
  if(!/^[A-Z0-9]{2,15}USDT$/.test(symbol)) return res.status(400).json({error:"Use a USDT spot pair such as BTCUSDT or ETHUSDT."});
  const result=await scanSymbol(symbol,cfg.budget,cfg.feeRate);
  const markets=result.markets;
  const opp=result.best && result.best.net >= MIN_NET_PROFIT_USDT ? [result.best] : [];
  res.set("Cache-Control","no-store");
  res.json({symbol,budget:cfg.budget,feePercentPerSide:cfg.fee,checkedAt:new Date().toISOString(),markets,bestEstimate:result.best,opportunities:opp,errors:result.errors.map(e=>e.exchange+": "+e.message),notice:"Read-only estimate using visible order-book depth. Fees applied on both sides. Assumes funds and inventory already exist on both exchanges. Excludes withdrawal/network fees, taxes, latency, slippage beyond sampled depth and price movement. No trades are placed."});
});
app.get("/api/scan-all", async (req,res) => {
  const cfg=validate(req,res); if(!cfg)return;
  const requested=String(req.query.pairs||"").split(",").map(s=>s.trim().toUpperCase()).filter(Boolean);
  const symbols=requested.length?Array.from(new Set(requested)):PAIRS;
  if(symbols.length>60 || symbols.some(s=>!PAIRS.includes(s))) return res.status(400).json({error:"Choose up to 60 supported pairs from /api/pairs."});
  const results=await pool(symbols,4,s=>scanSymbol(s,cfg.budget,cfg.feeRate));
  const ranked=results.filter(r=>r.best && r.best.net >= MIN_NET_PROFIT_USDT).map(r=>r.best).sort((a,b)=>b.net-a.net);
  const allErrors=results.flatMap(r=>r.errors.map(e=>({symbol:r.symbol,exchange:e.exchange,message:e.message})));
  res.set("Cache-Control","no-store");
  res.json({
    checkedAt:new Date().toISOString(),budget:cfg.budget,feePercentPerSide:cfg.fee,
    scanned:results.length,minimumNetProfitUsdt:MIN_NET_PROFIT_USDT,profitable:ranked.length,
    exchangesOnline:[...new Set(results.flatMap(r=>r.exchangesOnline))],
    opportunities:ranked,results,errors:allErrors,
    binanceWebSocketConnected:binanceWsConnected,
    binanceWebSocketBooks:binanceBooks.size,
    binanceWebSocketLastMessageAt:binanceWsLastMessageAt?new Date(binanceWsLastMessageAt).toISOString():null,
    notice:"Minimum estimated net profit target: $1.00 USDT after both trading fees. Ranked read-only estimates from live WebSocket order-book depth. Binance uses a combined partial-depth stream rather than repeated REST polling to reduce request weight and avoid further REST IP bans. Only pairs with enough depth on both sides appear. Fee is applied on buy and sell. Assumes funds and inventory are already available on both exchanges. Excludes withdrawal/network fees, taxes, latency, fee-tier differences and future price movement. Verify live prices and your actual fees. No trades are placed."
  });
});

let paperAccount = null;
const SUPABASE_URL = String(process.env.SUPABASE_URL || "").replace(new RegExp("/+$"), "");
const SUPABASE_SERVICE_ROLE_KEY = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
let paperLedgerReady = false;
let paperLedgerLastSavedAt = null;
let paperLedgerLastError = null;
let paperLedgerLastRestoreAt = null;
function paperLedgerStatus() {
  return {
    configured:!!(SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY),
    connected:paperLedgerReady,
    table:"public.paper_account_state",
    lastSavedAt:paperLedgerLastSavedAt,
    lastRestoreAt:paperLedgerLastRestoreAt,
    error:paperLedgerLastError
  };
}
function supabaseHeaders(extra={}) {
  // The apikey header supports both legacy service_role JWTs and newer sb_secret_ keys.
  return { apikey:SUPABASE_SERVICE_ROLE_KEY, ...extra };
}
async function persistPaperAccount() {
  if (!paperAccount) return {ok:false,configured:!!(SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY),error:"Paper account is not initialized."};
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    paperLedgerReady = false;
    paperLedgerLastError = "Add SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in Render.";
    return {ok:false,configured:false,error:paperLedgerLastError};
  }
  try {
    const response = await fetch(SUPABASE_URL + "/rest/v1/paper_account_state?on_conflict=id", {
      method:"POST",
      headers:supabaseHeaders({"Content-Type":"application/json",Prefer:"resolution=merge-duplicates,return=minimal"}),
      body:JSON.stringify({id:"primary",state:{account:paperAccount,auto:{enabled:!!paperAuto?.enabled,autoStartBlocked:!!paperAuto?.autoStartBlocked}},updated_at:new Date().toISOString()})
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0,500);
      throw new Error("Supabase save failed (HTTP "+response.status+"): "+detail);
    }
    paperLedgerReady = true;
    paperLedgerLastSavedAt = new Date().toISOString();
    paperLedgerLastError = null;
    return {ok:true,configured:true,savedAt:paperLedgerLastSavedAt};
  } catch (error) {
    paperLedgerReady = false;
    paperLedgerLastError = error.message || "Paper ledger save failed.";
    console.warn(paperLedgerLastError);
    return {ok:false,configured:true,error:paperLedgerLastError};
  }
}
async function restorePaperAccount() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    paperLedgerReady = false;
    paperLedgerLastError = "Add SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in Render.";
    console.warn("Paper ledger not connected: "+paperLedgerLastError);
    return {ok:false,configured:false,restored:false,error:paperLedgerLastError};
  }
  try {
    const response = await fetch(SUPABASE_URL + "/rest/v1/paper_account_state?id=eq.primary&select=state,updated_at", {
      headers:supabaseHeaders({Accept:"application/json"})
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0,500);
      throw new Error("Supabase restore failed (HTTP "+response.status+"): "+detail);
    }
    const rows = await response.json();
    paperLedgerReady = true;
    paperLedgerLastRestoreAt = new Date().toISOString();
    paperLedgerLastError = null;
    const account = rows?.[0]?.state?.account;
    if (account && account.cash && (account.coin || account.holdings) && Array.isArray(account.trades)) {
      paperAccount = account;
      paperLedgerLastSavedAt = rows[0].updated_at || null;
      const savedAuto = rows[0].state?.auto;
      paperAuto.enabled = savedAuto?.enabled === true;
      paperAuto.autoStartBlocked = savedAuto?.autoStartBlocked === true;
      paperAuto.lastBtcMidByExchange = {};
      console.log("Restored paper account and "+account.trades.length+" recorded trade(s) from Supabase."+(paperAuto.enabled?" Automatic paper scanning will resume after fresh market checks.":""));
      if (paperAuto.enabled) setTimeout(() => runAutomaticCycle(), 0);
      return {ok:true,configured:true,restored:true,trades:account.trades.length,autoResumed:paperAuto.enabled};
    }
    console.log("Supabase paper ledger connected; no saved paper account exists yet.");
    return {ok:true,configured:true,restored:false};
  } catch (error) {
    paperLedgerReady = false;
    paperLedgerLastError = error.message || "Paper ledger restore failed.";
    console.error(paperLedgerLastError);
    return {ok:false,configured:true,restored:false,error:paperLedgerLastError};
  }
}
async function getPaperMarkets(symbol) {
  const settled = await Promise.allSettled(EXCHANGES.map(fn => fn(symbol)));
  const markets = settled.filter(x => x.status === "fulfilled").map(x => x.value);
  const errors = settled.filter(x => x.status === "rejected").map(x => x.reason?.message || "Market unavailable");
  return { markets, errors };
}
function paperEquity(markets) {
  if (!paperAccount) throw new Error("Paper account is not initialized.");
  const byExchange = new Map(markets.map(m => [m.exchange, m]));
  const active = paperAccount.activeExchanges || Object.keys(paperAccount.cash);
  const missing = active.filter(name => !byExchange.has(name));
  if (missing.length) throw new Error("Risk check paused: fresh BTC/USDT books unavailable for " + missing.join(", ") + ".");
  const feeRate = Number(paperAccount.feePercentPerSide || 0) / 100;
  return active.reduce((total, name) => total + Number(paperAccount.cash[name] || 0) +
    Number(paperAccount.coin[name] || 0) * byExchange.get(name).bid * (1 - feeRate), 0);
}
function updatePaperRisk(markets) {
  if (!paperAccount) return {ok:false,reason:"Paper account is not initialized."};
  let equity;
  try { equity = paperEquity(markets); } catch(error) { return {ok:false,reason:error.message,stale:true}; }
  const today = paperLocalDayKey();
  if (!paperAccount.dailyRisk || paperAccount.dailyRisk.dateLocal !== today) {
    paperAccount.dailyRisk = {dateLocal:today,startingEquity:equity,lastEquity:equity,updatedAt:new Date().toISOString(),stopped:false,stoppedAt:null};
  } else {
    paperAccount.dailyRisk.lastEquity = equity;
    paperAccount.dailyRisk.updatedAt = new Date().toISOString();
  }
  const daily = paperAccount.dailyRisk;
  const dailyPnl = equity - daily.startingEquity;
  if (dailyPnl <= -PAPER_DAILY_LOSS_LIMIT_USDT && !daily.stopped) {
    daily.stopped = true;
    daily.stoppedAt = new Date().toISOString();
  }
  const initial = Number(paperAccount.initialCapital);
  if (!paperAccount.accountRisk || typeof paperAccount.accountRisk !== "object")
    paperAccount.accountRisk = {peakEquity:initial,stopped:false,stoppedAt:null};
  paperAccount.accountRisk.peakEquity = Math.max(Number(paperAccount.accountRisk.peakEquity)||initial,equity);
  if (Number.isFinite(initial) && initial>0 && equity<=initial*(1-PAPER_MAX_ACCOUNT_DRAWDOWN_PCT/100) && !paperAccount.accountRisk.stopped) {
    paperAccount.accountRisk.stopped=true;
    paperAccount.accountRisk.stoppedAt=new Date().toISOString();
  }
  const stopped=!!daily.stopped||!!paperAccount.accountRisk.stopped;
  return {ok:!stopped,equity,dailyPnl,stopped,
    reason:daily.stopped?"Daily mark-to-market loss limit reached; paused until the next Nigeria day (WAT).":
      (paperAccount.accountRisk.stopped?"Maximum account drawdown reached; automatic trading locked for review.":null)};
}
function paperRiskStatus() {
  const risk = paperAccount?.dailyRisk;
  const dailyPnl = risk ? Number(risk.lastEquity) - Number(risk.startingEquity) : null;
  return {dailyDateLocal:risk?.dateLocal || null,dailyTimeZone:PAPER_DAILY_TIME_ZONE,dailyStartingEquity:risk?.startingEquity ?? null,
    dailyEquity:risk?.lastEquity ?? null,dailyMarkToMarketPnl:Number.isFinite(dailyPnl)?dailyPnl:null,
    dailyRiskUpdatedAt:risk?.updatedAt || null,dailyLossLimitUsdt:PAPER_DAILY_LOSS_LIMIT_USDT,
    dailyLossLimitReached:!!risk?.stopped,dailyLossStopActive:!!risk?.stopped,
    paperExecutionMinNetProfitUsdt:PAPER_MIN_NET_PROFIT_USDT,
    maxPaperSpreadPct:PAPER_MAX_SPREAD_PCT,maxBtcMovePctBetweenScans:PAPER_MAX_PRICE_MOVE_PCT,maxPriceMovePctBetweenScans:PAPER_MAX_PRICE_MOVE_PCT,
    slippageReservePerSidePct:PAPER_SLIPPAGE_RESERVE_PCT_PER_SIDE,maxAutoTradeUsdt:Number.isFinite(Number(paperAccount?.dailyRisk?.lastEquity))?Number((Number(paperAccount.dailyRisk.lastEquity)*(PAPER_MAX_AUTO_TRADE_PCT/100)).toFixed(6)):null,
    maxAutoTradePct:PAPER_MAX_AUTO_TRADE_PCT,
    maxDailyAutoTrades:null,maxAccountDrawdownPct:PAPER_MAX_ACCOUNT_DRAWDOWN_PCT,
    maxConsecutiveLosses:PAPER_MAX_CONSECUTIVE_LOSSES,accountRiskStopped:!!paperAccount?.accountRisk?.stopped,
    riskStopMethod:"$2 daily loss stop, 5% account drawdown lock, maximum automatic trade size of 30% of marked-to-market equity (also limited by available cash, inventory and order-book depth), no daily trade-count cap, pause after two consecutive losses, validated books, 0.10% maximum BTC spread, and persisted ledger confirmation"};
}
function paperSnapshot() {
  if (!paperAccount) return {initialized:false,message:"Choose any starting amount of at least $50 USDT, then start your paper test.",...paperRiskStatus()};
  const trades = Array.isArray(paperAccount.trades) ? paperAccount.trades : [];
  const realizedProfit = trades.reduce((sum,t)=>sum+Math.max(0,Number(t.netPnl)||0),0);
  const realizedLoss = trades.reduce((sum,t)=>sum+Math.max(0,-(Number(t.netPnl)||0)),0);
  const realizedPnl = trades.reduce((sum,t)=>sum+(Number(t.netPnl)||0),0);
  const lastEquity = paperAccount.dailyRisk?.lastEquity;
  const hasEquity = lastEquity !== null && lastEquity !== undefined && Number.isFinite(Number(lastEquity));
  const totalEquity = hasEquity ? Number(lastEquity) : null;
  const initialCapital = Number(paperAccount.initialCapital)||0;
  const totalPnl = totalEquity===null ? null : totalEquity-initialCapital;
  return {...paperRiskStatus(),initialized:true,mode:"PAPER ONLY",symbol:paperAccount.portfolioAllocationVersion>=3?"MULTI-COIN":paperAccount.symbol,
    exchanges:paperAccount.activeExchanges || [],cash:paperAccount.cash,coin:paperAccount.holdings||paperAccount.coin,
    holdings:paperAccount.holdings||null,activeSymbols:paperAccount.activeSymbols||[],
    fundedPairCount:Object.keys(paperAccount.holdings||{}).length,
    initialCapital:paperAccount.initialCapital,realizedPnl,realizedProfit,realizedLoss,
    closedTradesCount:trades.length,totalEquity,totalPnl,
    unrealizedPnl:totalPnl===null?null:totalPnl-realizedPnl,
    trades,startedAt:paperAccount.startedAt,
    persistenceEnabled:paperLedgerReady,
    persistence:paperLedgerStatus(),
    note:paperLedgerReady ? "Virtual balances only. Latest paper account state is saved to Supabase." : "Virtual balances only. Durable ledger is not confirmed; do not rely on this account surviving a service restart."};
}
let paperMarkRefreshAt = 0;
let paperMarkRefreshPromise = null;
async function refreshPaperMarkToMarket() {
  if(!paperAccount)return {ok:false,reason:"Paper account is not initialized."};
  if(paperMarkRefreshPromise)return paperMarkRefreshPromise;
  if(Date.now()-paperMarkRefreshAt<10000)return {ok:true,cached:true};
  paperMarkRefreshPromise=(async()=>{
    let risk,errors=[];
    if(paperAccount.portfolioAllocationVersion>=3&&paperAccount.holdings){
      const symbols=Object.keys(paperAccount.holdings);
      const results=await pool(symbols,4,async symbol=>{
        const quote=await getPaperMarkets(symbol);
        return {symbol,markets:quote.markets,errors:quote.errors};
      });
      errors=results.flatMap(r=>(r.errors||[]).map(message=>r.symbol+": "+message));
      risk=customerPaperRisk(paperAccount,results);
    }else{
      const quote=await getPaperMarkets("BTCUSDT");
      errors=quote.errors;risk=updatePaperRisk(quote.markets);
    }
    paperMarkRefreshAt=Date.now();
    const saved=await persistPaperAccount();
    return {...risk,persistence:saved,errors};
  })().finally(()=>{paperMarkRefreshPromise=null;});
  return paperMarkRefreshPromise;
}
app.get("/api/paper/ledger",requirePaperAdmin,(_req,res)=>res.set("Cache-Control","no-store").json(paperLedgerStatus()));
app.get("/api/paper/state", requirePaperAdmin, async (_req,res) => {
  const refresh = await refreshPaperMarkToMarket().catch(error => ({ ok:false, reason:error.message || "Quote refresh failed." }));
  const snapshot = paperSnapshot();
  snapshot.dailyMarkToMarketStale = !!paperAccount && !refresh.ok;
  snapshot.dailyMarkToMarketQuoteAt = paperAccount?.dailyRisk?.updatedAt || null;
  snapshot.dailyMarkToMarketRefreshError = refresh.ok ? null : (refresh.reason || refresh.errors?.join("; ") || "Fresh quotes unavailable.");
  res.set("Cache-Control","no-store").json(snapshot);
});

let paperExecutionBusy = false;
app.post("/api/paper/reset",requirePaperAdmin,async(req,res)=>{
  try{
    if(paperExecutionBusy)return res.status(409).json({error:"Stop automatic mode and wait for any paper execution to finish before resetting."});
    paperExecutionBusy=true;
    const fee=Number(req.body?.feePercentPerSide??0.1),capital=Number(req.body?.initialCapital??PAPER_MIN_START_CAPITAL_USDT);
    if(!Number.isFinite(capital)||capital<PAPER_MIN_START_CAPITAL_USDT)return res.status(400).json({error:"Starting paper capital must be at least $50 USDT. Enter a valid amount."});
    if(!Number.isFinite(fee)||fee<0||fee>2)return res.status(400).json({error:"Fee must be between 0 and 2 percent per side."});
    const results=await pool(PAIRS,4,s=>scanSymbol(s,5,fee/100));
    if(results.filter(r=>r.markets?.length>=2).length<2)return res.status(503).json({error:"At least two fresh exchange order books across supported coins are required.",details:results.flatMap(r=>(r.errors||[]).map(e=>r.symbol+": "+e.message))});
    paperAccount=initializeCustomerPaperAccount(capital,results);
    paperAccount.feePercentPerSide=fee;paperAccount.executionState={};
    const risk=customerPaperRisk(paperAccount,results);
    if(risk.stopped)return res.status(503).json({error:risk.reason||"Could not initialize a fresh multi-coin risk baseline."});
    paperAuto.enabled=false;paperAuto.autoStartBlocked=false;
    const saved=await persistPaperAccount(),snapshot=paperSnapshot();
    res.set("Cache-Control","no-store");
    if(!saved.ok)return res.status(503).json({error:"Paper account was initialized in memory but Supabase did not confirm saving it.",details:saved.error,account:snapshot});
    res.json({...snapshot,saveConfirmed:true});
  }catch(e){res.status(500).json({error:e.message||"Could not initialize paper account."});}
  finally{paperExecutionBusy=false;}
});
app.post("/api/paper/trade", requirePaperAdmin, async (req,res) => {
  try {
    if(!paperAccount)return res.status(409).json({error:"Start a new paper test first."});
    if(paperAccount.portfolioAllocationVersion>=3)return res.status(409).json({error:"This account now uses multi-coin automatic paper execution. Use the automatic scanner instead of the legacy single-coin manual paper order."});
    if(!paperLedgerReady)return res.status(503).json({error:"Paper trade locked: durable Supabase ledger is not ready.",ledger:paperLedgerStatus()});
    const budget=Number(req.body?.budget),fee=Number(req.body?.feePercentPerSide ?? paperAccount.feePercentPerSide);
    if(!Number.isFinite(budget)||budget<1||budget>25)return res.status(400).json({error:"Paper trade size must be between 1 and 25 USDT."});
    if(!Number.isFinite(fee)||fee<0||fee>2)return res.status(400).json({error:"Fee must be between 0 and 2 percent per side."});
    if(paperExecutionBusy)return res.status(409).json({error:"Another paper execution is in progress. Try again after it finishes."});
    paperExecutionBusy=true;
    const beforeTrade=structuredClone(paperAccount);
    const {markets,errors}=await getPaperMarkets("BTCUSDT");
    if(markets.length<2)return res.status(503).json({error:"Paper trade locked: fewer than two fresh exchange order books are available.",details:errors});
    if(markets.some(m=>!Number.isFinite(m.bid)||!Number.isFinite(m.ask)||m.bid<=0||m.ask<=m.bid||!Array.isArray(m.bids)||!Array.isArray(m.asks)||!m.bids.length||!m.asks.length)){
      return res.status(503).json({error:"Paper trade locked: one or more exchange order books are invalid or incomplete.",details:errors});
    }
    paperAccount.feePercentPerSide=fee;
    const risk=updatePaperRisk(markets);
    if(!risk.ok){paperAccount=beforeTrade;return res.status(409).json({error:risk.reason || "Paper trading paused: fresh market risk check unavailable.",details:errors,risk:paperRiskStatus()});}
    const routes=[];
    for(const buy of markets)for(const sell of markets){
      if(buy.exchange===sell.exchange)continue;
      if(!Number.isFinite(marketSpreadPct(buy))||!Number.isFinite(marketSpreadPct(sell))||marketSpreadPct(buy)>PAPER_MAX_SPREAD_PCT || marketSpreadPct(sell)>PAPER_MAX_SPREAD_PCT)continue;
      const availableCash=paperAccount.cash[buy.exchange]||0,availableCoin=paperAccount.coin[sell.exchange]||0;
      const spend=Math.min(budget,availableCash/(1+fee/100));
      if(spend<=0||availableCoin<=0)continue;
      const bought=depthQuote(buy.asks,spend);
      if(!bought.filled||bought.base<=0||bought.base>availableCoin)continue;
      const sold=depthSell(sell.bids,bought.base);
      if(!sold.filled)continue;
      const buyFee=bought.quote*fee/100,sellFee=sold.quote*fee/100;
      const pnl=sold.quote-sellFee-bought.quote-buyFee;
      const slippageReserve=(bought.quote+sold.quote)*(PAPER_SLIPPAGE_RESERVE_PCT_PER_SIDE/100);
      const netAfterReserve=pnl-slippageReserve;
      routes.push({buy,sell,bought,sold,buyFee,sellFee,pnl,slippageReserve,netAfterReserve});
    }
    routes.sort((a,b)=>b.netAfterReserve-a.netAfterReserve);
    const best=routes[0];
    if(!best||best.netAfterReserve<PAPER_MIN_NET_PROFIT_USDT||best.netAfterReserve/best.bought.quote*100<PAPER_MIN_NET_PROFIT_PCT)return res.status(409).json({error:"No simulated route clears the $"+PAPER_MIN_NET_PROFIT_USDT.toFixed(2)+" net and "+PAPER_MIN_NET_PROFIT_PCT.toFixed(2)+"% net-return thresholds after fees and slippage reserve.",details:errors,minimumNetProfitUsdt:PAPER_MIN_NET_PROFIT_USDT,minimumNetProfitPct:PAPER_MIN_NET_PROFIT_PCT,slippageReservePerSidePct:PAPER_SLIPPAGE_RESERVE_PCT_PER_SIDE});
    const {buy,sell,bought,sold,buyFee,sellFee,pnl}=best,quantity=bought.base;
    paperAccount.cash[buy.exchange]-=bought.quote+buyFee;
    paperAccount.coin[buy.exchange]=(paperAccount.coin[buy.exchange]||0)+quantity;
    paperAccount.coin[sell.exchange]-=quantity;
    // Apply the same conservative slippage reserve to the manual paper ledger
    // that the automatic executor uses, so displayed equity matches recorded net P&L.
    paperAccount.cash[sell.exchange]=(paperAccount.cash[sell.exchange]||0)+sold.quote-sellFee-best.slippageReserve;
    if(paperAccount.cash[buy.exchange]<-1e-8||paperAccount.coin[sell.exchange]<-1e-10){
      paperAccount=beforeTrade;
      return res.status(409).json({error:"Paper trade blocked: it would create a negative virtual cash or coin balance."});
    }
    paperAccount.realizedPnl+=best.netAfterReserve;
    const trade={id:paperAccount.trades.length+1,at:new Date().toISOString(),symbol:"BTCUSDT",buy:buy.exchange,sell:sell.exchange,quantity,buyAverage:bought.quote/quantity,sellAverage:sold.quote/quantity,buyFee,sellFee,netPnl:best.netAfterReserve,grossPnl:sold.quote-bought.quote,slippageReserveUsdt:best.slippageReserve,netAfterReserve:best.netAfterReserve,netPercent:best.netAfterReserve/bought.quote*100,notionalUsdt:bought.quote,automatic:false,mode:"PAPER"};
    paperAccount.trades.unshift(trade);paperAccount.feePercentPerSide=fee;
    const afterRisk=updatePaperRisk(markets);
    if(!afterRisk.ok){paperAuto.enabled=false;paperAuto.autoStartBlocked=true;}
    const saved=await persistPaperAccount();
    if(!saved.ok){paperAccount=beforeTrade;return res.status(503).json({error:"Simulated trade was rolled back because Supabase did not confirm saving it.",details:saved.error});}
    res.set("Cache-Control","no-store").json({trade,account:paperSnapshot(),risk:paperRiskStatus(),ledger:paperLedgerStatus(),warning:"Simulation only. Assumes immediate fills at sampled depth; real orders can slip, partially fill or fail.",routesTested:routes.length});
  }catch(e){res.status(500).json({error:e.message||"Paper trade simulation failed."});}
  finally { paperExecutionBusy=false; }
});


const AUTO_SCAN_INTERVAL_MS = 5 * 60 * 1000;
let paperAuto = { enabled:false, autoStartBlocked:false, running:false, lastScanAt:null, lastTrade:null, lastError:null, scans:0, scannedPairs:0, scanErrors:0, opportunities:[], lastBtcMidByExchange:{} };
async function executeAutoPaperBTC(markets) {
  if(!paperAccount)return {skipped:"Paper account is not initialized."};
  if(!paperLedgerReady)return {skipped:"Safety lock: durable ledger unavailable; no paper trade allowed."};
  if(!Array.isArray(markets)||markets.length<2)return {skipped:"Safety lock: fewer than two fresh exchange books."};
  const risk=updatePaperRisk(markets);
  if(!risk.ok){if(risk.stopped){paperAuto.enabled=false;paperAuto.autoStartBlocked=true;}return {skipped:risk.reason||"Fresh market risk check unavailable."};}
  const active=paperAccount.activeExchanges||[];
  const byName=new Map(markets.map(m=>[m.exchange,m]));
  if(active.some(name=>!byName.has(name)))return {skipped:"Safety lock: required exchange quote missing."};
  for(const m of markets){
    if(!Number.isFinite(m.bid)||!Number.isFinite(m.ask)||m.bid<=0||m.ask<=m.bid||
       !Array.isArray(m.bids)||!Array.isArray(m.asks)||!m.bids.length||!m.asks.length||
       m.bids.some(([p,q])=>!Number.isFinite(p)||!Number.isFinite(q)||p<=0||q<=0)||
       m.asks.some(([p,q])=>!Number.isFinite(p)||!Number.isFinite(q)||p<=0||q<=0))
      return {skipped:"Safety lock: invalid or incomplete order-book data."};
    const spread=marketSpreadPct(m);
    if(!Number.isFinite(spread)||spread>PAPER_MAX_SPREAD_PCT)
      return {skipped:"Safety lock: "+m.exchange+" BTC spread exceeds "+PAPER_MAX_SPREAD_PCT+"%."};
  }
  const today=paperLocalDayKey();
  const trades=Array.isArray(paperAccount.trades)?paperAccount.trades:[];
  const todaysTrades=trades.filter(t=>t.automatic&&t.at&&paperLocalDayKey(new Date(t.at))===today);
  if(Number.isFinite(PAPER_MAX_DAILY_AUTO_TRADES)&&todaysTrades.length>=PAPER_MAX_DAILY_AUTO_TRADES)return {skipped:"Daily automatic trade limit reached ("+PAPER_MAX_DAILY_AUTO_TRADES+")."};
  const recentLosses=trades.filter(t=>t.automatic).slice(0,PAPER_MAX_CONSECUTIVE_LOSSES);
  if(recentLosses.length===PAPER_MAX_CONSECUTIVE_LOSSES&&recentLosses.every(t=>Number(t.netPnl)<0)){
    paperAuto.enabled=false;
    paperAuto.autoStartBlocked=true;
    return {skipped:"Safety lock: two consecutive automatic losses; paused for review."};
  }
  const fee=Number(paperAccount.feePercentPerSide);
  if(!Number.isFinite(fee)||fee<0||fee>0.5)return {skipped:"Safety lock: invalid or excessive fee setting."};
  const equity=Number(risk.equity);
  if(!Number.isFinite(equity)||equity<=0)return {skipped:"Safety lock: invalid account equity."};
  const positionCap=equity*(PAPER_MAX_AUTO_TRADE_PCT/100);
  const routes=[];
  for(const buy of markets)for(const sell of markets){
    if(buy.exchange===sell.exchange)continue;
    const buySpread=marketSpreadPct(buy),sellSpread=marketSpreadPct(sell);
    if(!Number.isFinite(buySpread)||!Number.isFinite(sellSpread)||buySpread>PAPER_MAX_SPREAD_PCT||sellSpread>PAPER_MAX_SPREAD_PCT)continue;
    const cash=Number(paperAccount.cash?.[buy.exchange]||0),availableCoin=Number(paperAccount.coin?.[sell.exchange]||0);
    if(!Number.isFinite(cash)||!Number.isFinite(availableCoin)||cash<=0||availableCoin<=0)continue;
    const spend=Math.min(positionCap,cash/(1+fee/100));
    if(spend<=0)continue;
    const bought=depthQuote(buy.asks,spend);
    if(!bought.filled||!Number.isFinite(bought.base)||!Number.isFinite(bought.quote)||bought.base<=0||bought.base>availableCoin)continue;
    const sold=depthSell(sell.bids,bought.base);
    if(!sold.filled||!Number.isFinite(sold.quote)||sold.quote<=0)continue;
    const buyFee=bought.quote*fee/100,sellFee=sold.quote*fee/100;
    const pnl=sold.quote-sellFee-bought.quote-buyFee;
    const slippageReserve=(bought.quote+sold.quote)*(PAPER_SLIPPAGE_RESERVE_PCT_PER_SIDE/100);
    const netAfterReserve=pnl-slippageReserve;
    if(Number.isFinite(netAfterReserve))routes.push({buy,sell,bought,sold,buyFee,sellFee,pnl,slippageReserve,netAfterReserve});
  }
  routes.sort((a,b)=>b.netAfterReserve-a.netAfterReserve);
  const best=routes[0];
  if(!best||best.netAfterReserve<AUTO_PAPER_MIN_NET_PROFIT_USDT||best.netAfterReserve/best.bought.quote*100<AUTO_PAPER_MIN_NET_PROFIT_PCT)return {skipped:"No fully fillable BTC route has at least $"+AUTO_PAPER_MIN_NET_PROFIT_USDT.toFixed(2)+" positive net after fees and slippage reserve."};
  const beforeTrade=structuredClone(paperAccount);
  const {buy,sell,bought,sold,buyFee,sellFee,pnl}=best,quantity=bought.base;
  paperAccount.cash[buy.exchange]-=bought.quote+buyFee;
  paperAccount.coin[buy.exchange]=(paperAccount.coin[buy.exchange]||0)+quantity;
  paperAccount.coin[sell.exchange]-=quantity;
  paperAccount.cash[sell.exchange]=(paperAccount.cash[sell.exchange]||0)+sold.quote-sellFee-best.slippageReserve;
  if(paperAccount.cash[buy.exchange]<-1e-8||paperAccount.coin[sell.exchange]<-1e-10){
    paperAccount=beforeTrade;
    return {skipped:"Safety lock: trade would create a negative virtual balance."};
  }
  paperAccount.realizedPnl+=best.netAfterReserve;
  const trade={id:paperAccount.trades.length+1,at:new Date().toISOString(),symbol:"BTCUSDT",buy:buy.exchange,sell:sell.exchange,quantity,buyAverage:bought.quote/quantity,sellAverage:sold.quote/quantity,buyFee,sellFee,netPnl:best.netAfterReserve,netAfterReserve:best.netAfterReserve,slippageReserveUsdt:best.slippageReserve,netPercent:best.netAfterReserve/bought.quote*100,notionalUsdt:bought.quote,automatic:true,mode:"PAPER"};
  paperAccount.trades.unshift(trade);paperAuto.lastTrade=trade;
  const afterRisk=updatePaperRisk(markets);
  if(!afterRisk.ok){paperAuto.enabled=false;paperAuto.autoStartBlocked=true;}
  const saved=await persistPaperAccount();
  if(!saved.ok){paperAccount=beforeTrade;paperAuto.lastTrade=null;paperAuto.enabled=false;return {skipped:"Trade rolled back because Supabase did not confirm saving: "+saved.error};}
  return {trade,risk:paperRiskStatus(),ledger:paperLedgerStatus()};
}
async function runAutomaticCycle() {
  if(!paperAuto.enabled||paperAuto.running||paperExecutionBusy)return;
  paperAuto.running=true;paperExecutionBusy=true;
  paperAuto.lastScanAt=new Date().toISOString();paperAuto.scans++;
  let rollbackAccount=null;
  const previousLastTrade=paperAuto.lastTrade;
  try {
    if(!paperAccount){paperAuto.enabled=false;paperAuto.lastError="Paper account is not initialized.";return;}
    const results=await pool(PAIRS,4,s=>scanSymbol(s,5,(paperAccount?.feePercentPerSide??0.1)/100));
    paperAuto.scannedPairs=results.length;
    paperAuto.scanErrors=results.reduce((n,r)=>n+(r.errors||[]).length,0);
    paperAuto.opportunities=results.filter(r=>r.best).map(r=>r.best).sort((a,b)=>b.net-a.net).slice(0,10);
    if(!paperAuto.enabled||paperAuto.autoStartBlocked){paperAuto.lastError="Current scan finished; owner stop is active. No paper trade was executed.";return;}
    // Convert the legacy BTC-only owner ledger once, preserving its history and
    // revaluing its virtual equity before allocating a diversified paper portfolio.
    if(paperAccount.portfolioAllocationVersion<3||!paperAccount.holdings)
      paperAccount=migrateCustomerPaperAccount(paperAccount,results);
    const risk=customerPaperRisk(paperAccount,results);
    if(risk.stopped){
      paperAuto.enabled=false;
      if(paperAccount.dailyRisk?.stopped||paperAccount.accountRisk?.stopped)paperAuto.autoStartBlocked=true;
      paperAuto.lastError=risk.reason||"Portfolio risk check paused paper execution.";
      return;
    }
    if(!paperAuto.enabled||paperAuto.autoStartBlocked){paperAuto.lastError="Owner stop is active. No paper trade was executed.";return;}
    const state=paperAccount.executionState&&typeof paperAccount.executionState==="object"?paperAccount.executionState:{};
    state.maxSpreadPct=PAPER_MAX_SPREAD_PCT;
    const before=structuredClone(paperAccount);
    const outcome=await customerPaperExecute(paperAccount,results,state,()=>!paperAuto.enabled||paperAuto.autoStartBlocked);
    paperAccount.executionState=state;
    if(Array.isArray(outcome.trades)&&outcome.trades.length)rollbackAccount=before;
    if(outcome.trade)paperAuto.lastTrade=outcome.trade;
    paperAuto.lastError=outcome.skipped||null;
    if(outcome.stopped){
      paperAuto.enabled=false;
      if(paperAccount.dailyRisk?.stopped||paperAccount.accountRisk?.stopped||/two consecutive automatic losses|owner review required/i.test(String(outcome.skipped||"")))
        paperAuto.autoStartBlocked=true;
    }
  }catch(e){paperAuto.lastError=e.message||"Automatic scan failed.";}
  finally{
    paperAuto.running=false;paperExecutionBusy=false;
    if(paperAccount){
      const saved=await persistPaperAccount();
      if(!saved.ok){
        if(rollbackAccount){paperAccount=rollbackAccount;paperAuto.lastTrade=previousLastTrade;}
        paperAuto.enabled=false;
        paperAuto.lastError="Automatic mode paused: Supabase save failed. "+saved.error;
      }
    }
  }
}
let autoTimer=setInterval(()=>{if(paperAuto.enabled)runAutomaticCycle();},AUTO_SCAN_INTERVAL_MS);
autoTimer.unref?.();
// Bootstrap a persistent virtual account automatically; no owner key or manual reset is needed.
async function ensureAutomaticPaperAccount() {
  if(!paperLedgerReady||paperAuto.running||paperExecutionBusy||paperAuto.autoStartBlocked)return;
  try{
    const results=await pool(PAIRS,4,s=>scanSymbol(s,5,0.001));
    if(results.filter(r=>r.markets?.length>=2).length<2)throw new Error("Waiting for fresh multi-coin market data on at least two exchanges.");
    if(!paperAccount){
      paperAccount=initializeCustomerPaperAccount(PAPER_MIN_START_CAPITAL_USDT,results);
      const saved=await persistPaperAccount();
      if(!saved.ok)throw new Error(saved.error||"Could not save the initial multi-coin paper account.");
      console.log("Automatically initialized $50 multi-coin virtual paper account.");
    }else if(paperAccount.portfolioAllocationVersion<3||!paperAccount.holdings){
      paperAccount=migrateCustomerPaperAccount(paperAccount,results);
      const saved=await persistPaperAccount();
      if(!saved.ok)throw new Error(saved.error||"Could not save the migrated multi-coin paper account.");
      console.log("Migrated the owner paper account from BTC-only to a funded multi-coin portfolio.");
    }
    if(!paperAuto.enabled&&!paperAuto.autoStartBlocked){
      const risk=customerPaperRisk(paperAccount,results);
      if(risk.stopped)throw new Error(risk.reason||"Portfolio risk checks prevent automatic paper mode.");
      paperAuto.enabled=true;paperAuto.lastError=null;
      const saved=await persistPaperAccount();
      if(!saved.ok){paperAuto.enabled=false;throw new Error(saved.error||"Could not persist automatic mode.");}
      console.log("Automatic multi-coin paper scanner enabled; five-minute cycle.");
      runAutomaticCycle();
    }
  }catch(error){
    paperAuto.lastError=error.message||"Automatic paper setup is waiting for market data.";
    console.warn("Automatic paper bootstrap:",paperAuto.lastError);
  }
}
// Retry initialization when the service starts before exchange books are ready.
const paperBootstrapTimer = setInterval(() => { if (!paperAccount || !paperAuto.enabled) ensureAutomaticPaperAccount(); }, 60000);
paperBootstrapTimer.unref?.();
// Automatic paper mode runs continuously in simulation only. No exchange orders are sent.

app.get("/api/paper/auto/state",requirePaperAdmin,(_req,res)=>res.set("Cache-Control","no-store, no-cache, must-revalidate").json({...paperAuto,...paperRiskStatus(),buildVersion:PAPER_BUILD_VERSION,intervalSeconds:AUTO_SCAN_INTERVAL_MS/1000,mode:"PAPER ONLY",scope:"Every five-minute cycle scans all 60 configured USDT pairs. The owner paper portfolio funds a capped selection of up to 12 eligible coins from the strongest currently available routes; other pairs remain scan-only until portfolio reallocation. Each funded coin is evaluated across Binance, Bybit, OKX and MEXC, with at most one simulated route per funded coin per cycle. Maximum notional is 30% of marked-to-market equity per trade, also limited by available virtual cash, sellable inventory and live order-book depth; $2 daily mark-to-market loss stop, 5% account drawdown lock, pause after two consecutive automatic losses, positive net-profit floor after fees and slippage reserve, and no execution unless fresh order-book and Supabase checks pass. Owner stop is persistent until explicitly started again."}));
app.post("/api/paper/auto/start",requirePaperAdmin,async(req,res)=>{
  const capital=Number(req.body?.initialCapital??PAPER_MIN_START_CAPITAL_USDT);
  if(!Number.isFinite(capital)||capital<PAPER_MIN_START_CAPITAL_USDT)return res.status(400).json({error:"Starting paper capital must be at least $50 USDT. Enter a valid amount."});
  const results=await pool(PAIRS,4,s=>scanSymbol(s,5,0.001));
  if(results.filter(r=>r.markets?.length>=2).length<2)return res.status(503).json({error:"Cannot start: fresh multi-coin order books on at least two exchanges are required.",details:results.flatMap(r=>(r.errors||[]).map(e=>r.symbol+": "+e.message))});
  if(!paperAccount)paperAccount=initializeCustomerPaperAccount(capital,results);
  else if(paperAccount.portfolioAllocationVersion<3||!paperAccount.holdings)paperAccount=migrateCustomerPaperAccount(paperAccount,results);
  const risk=customerPaperRisk(paperAccount,results);
  if(risk.stopped)return res.status(409).json({error:risk.reason||"Cannot start until a fresh portfolio risk check succeeds.",risk:paperRiskStatus()});
  paperAuto.autoStartBlocked=false;paperAuto.enabled=false;
  const saved=await persistPaperAccount();
  if(!saved.ok)return res.status(503).json({error:"Automatic paper mode was not started because Supabase did not confirm saving the paper account.",details:saved.error,ledger:paperLedgerStatus()});
  paperAuto.enabled=true;paperAuto.lastError=null;
  const autoSaved=await persistPaperAccount();
  if(!autoSaved.ok){paperAuto.enabled=false;return res.status(503).json({error:"Automatic mode was not enabled because its restart state could not be saved.",details:autoSaved.error});}
  runAutomaticCycle();
  res.set("Cache-Control","no-store").json({ok:true,...paperAuto,...paperRiskStatus(),ledger:paperLedgerStatus(),buildVersion:PAPER_BUILD_VERSION,intervalSeconds:AUTO_SCAN_INTERVAL_MS/1000});
});
app.post("/api/paper/auto/stop",requirePaperAdmin,async(_req,res)=>{
  paperAuto.enabled=false;
  paperAuto.autoStartBlocked=true;
  const saved=paperAccount?await persistPaperAccount():{ok:true};
  let customersStopped=true,customerStopError=null;
  if(SUPABASE_URL&&SUPABASE_SERVICE_ROLE_KEY){
    try{
      const q=new URLSearchParams({scanner_enabled:"eq.true"});
      const r=await fetch(SUPABASE_URL+"/rest/v1/customer_paper_accounts?"+q,{method:"PATCH",headers:customerPaperHeaders({"Content-Type":"application/json",Prefer:"return=minimal"}),body:JSON.stringify({scanner_enabled:false,scanner_stopped:true,scanner_state:{globalEmergencyStop:true,lastError:"Owner global emergency stop activated.",stoppedAt:new Date().toISOString()},updated_at:new Date().toISOString()})});
      if(!r.ok)throw new Error("Customer scanner stop returned HTTP "+r.status+": "+(await r.text()).slice(0,250));
    }catch(e){customersStopped=false;customerStopError=e.message||"Could not stop all customer scanners.";}
  }else{customersStopped=false;customerStopError="Supabase customer account storage is not configured.";}
  res.set("Cache-Control","no-store").json({ok:saved.ok&&customersStopped,...paperAuto,customersStopped,ledger:paperLedgerStatus(),error:[saved.ok?null:saved.error,customerStopError].filter(Boolean).join(" | ")||null});
});


/* Customer accounts and encrypted exchange-key vault. No trading endpoints. */
const crypto = require("crypto");
const CUSTOMER_EXCHANGES = new Set(["binance","bybit","okx","mexc","bitget"]);
function vaultConfig() {
  const key = process.env.EXCHANGE_ENCRYPTION_KEY || "";
  if (!/^[a-f0-9]{64}$/i.test(key)) return null;
  return Buffer.from(key, "hex");
}
function encryptSecret(value) {
  const key = vaultConfig();
  if (!key) throw new Error("Exchange vault encryption is not configured.");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return {v:1,iv:iv.toString("base64"),tag:cipher.getAuthTag().toString("base64"),data:data.toString("base64")};
}

function decryptSecret(envelope) {
  const key = vaultConfig();
  if (!key) throw new Error("Exchange vault encryption is not configured.");
  if (!envelope || envelope.v !== 1 || !envelope.iv || !envelope.tag || !envelope.data)
    throw new Error("Saved exchange credentials have an unsupported format.");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.iv, "base64"));
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
  const clear = Buffer.concat([decipher.update(Buffer.from(envelope.data, "base64")), decipher.final()]).toString("utf8");
  return JSON.parse(clear);
}


/* Email-only customer registration. Accounts are confirmed server-side; no OTP is sent. */
const registrationAttempts = new Map();
app.set("trust proxy", 1);
app.post("/api/customer/register", async (req,res) => {
  const now=Date.now(), ip=req.ip||"unknown";
  const recent=(registrationAttempts.get(ip)||[]).filter(t=>now-t<15*60*1000);
  if(recent.length>=5) return res.status(429).json({error:"Too many attempts. Wait 15 minutes and try again."});
  recent.push(now); registrationAttempts.set(ip,recent);
  const email=typeof req.body?.email==="string"?req.body.email.trim().toLowerCase():"";
  const password=typeof req.body?.password==="string"?req.body.password:"";
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({error:"Enter a valid email address."});
  if(password.length<8||password.length>128) return res.status(400).json({error:"Password must be 8 to 128 characters."});
  const base=(process.env.SUPABASE_URL||"").replace(/\/+$/,"");
  const service=String(process.env.SUPABASE_SERVICE_ROLE_KEY||"").trim();
  const publishable=String(process.env.SUPABASE_PUBLISHABLE_KEY||"").trim();
  if(!base||!service||!publishable) return res.status(503).json({error:"Registration service is not fully configured. Please try again later."});
  try {
    const created=await fetch(base+"/auth/v1/admin/users",{
      method:"POST",
      headers:{apikey:service,Authorization:"Bearer "+service,"Content-Type":"application/json"},
      body:JSON.stringify({email,password,email_confirm:true})
    });
    const user=await created.json().catch(()=>({}));
    if(!created.ok) {
      const detail=String(user.msg||user.message||user.error_description||user.error||"");
      if(created.status===422||/already|exists|registered|duplicate/i.test(detail))
        return res.status(409).json({error:"This email is already registered. Use the existing account."});
      console.warn("Customer registration rejected:",created.status,detail);
      return res.status(400).json({error:"Account could not be created. Check the email and try again."});
    }
    const signed=await fetch(base+"/auth/v1/token?grant_type=password",{
      method:"POST",
      headers:{apikey:publishable,"Content-Type":"application/json"},
      body:JSON.stringify({email,password})
    });
    const session=await signed.json().catch(()=>({}));
    if(!signed.ok||!session.access_token) {
      console.warn("Customer created; automatic sign-in pending:",signed.status);
      return res.status(201).json({ok:true,accountCreated:true,session:null,message:"Account created. Sign-in will be added next."});
    }
    res.status(201).set("Cache-Control","no-store").json({
      ok:true,accountCreated:true,
      session:{access_token:session.access_token,refresh_token:session.refresh_token,expires_at:session.expires_at,expires_in:session.expires_in,token_type:session.token_type,user:session.user},
      message:"Your account was created successfully."
    });
  } catch(error) {
    console.error("Customer registration service error:",error.message||error);
    res.status(503).json({error:"Registration service is temporarily unavailable. Try again."});
  }
});

/* Email/password customer login. No OTP is used. */
const loginAttempts = new Map();
/* Refresh expired customer access tokens without asking customers to log in again. */
app.post("/api/customer/refresh", async (req,res) => {
  const refreshToken=typeof req.body?.refresh_token==="string"?req.body.refresh_token.trim():"";
  if(!refreshToken||refreshToken.length<20||refreshToken.length>4096)return res.status(400).json({error:"A valid refresh token is required."});
  const base=(process.env.SUPABASE_URL||"").replace(/\/+$/, "");
  const publishable=String(process.env.SUPABASE_PUBLISHABLE_KEY||"").trim();
  if(!base||!publishable)return res.status(503).json({error:"Login service is not configured."});
  try{
    const response=await fetch(base+"/auth/v1/token?grant_type=refresh_token",{
      method:"POST",headers:{apikey:publishable,"Content-Type":"application/json"},
      body:JSON.stringify({refresh_token:refreshToken})
    });
    const session=await response.json().catch(()=>({}));
    if(!response.ok||!session.access_token)return res.status(401).json({error:"Your saved session expired. Please sign in again."});
    res.set("Cache-Control","no-store").json({ok:true,session:{
      access_token:session.access_token,refresh_token:session.refresh_token,
      expires_at:session.expires_at,expires_in:session.expires_in,
      token_type:session.token_type,user:session.user
    }});
  }catch(error){res.status(503).json({error:"Could not refresh your session right now."});}
});

app.post("/api/customer/login", async (req,res) => {
  const now=Date.now(), ip=req.ip||"unknown";
  const recent=(loginAttempts.get(ip)||[]).filter(t=>now-t<15*60*1000);
  if(recent.length>=10) return res.status(429).json({error:"Too many login attempts. Wait 15 minutes and try again."});
  recent.push(now); loginAttempts.set(ip,recent);
  const email=typeof req.body?.email==="string"?req.body.email.trim().toLowerCase():"";
  const password=typeof req.body?.password==="string"?req.body.password:"";
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||!password||password.length>128)
    return res.status(400).json({error:"Enter your registered email and password."});
  const base=(process.env.SUPABASE_URL||"").replace(/\/+$/,"");
  const publishable=String(process.env.SUPABASE_PUBLISHABLE_KEY||"").trim();
  if(!base||!publishable) return res.status(503).json({error:"Login service is not configured. Please try again later."});
  try {
    const response=await fetch(base+"/auth/v1/token?grant_type=password",{
      method:"POST",
      headers:{apikey:publishable,"Content-Type":"application/json"},
      body:JSON.stringify({email,password})
    });
    const session=await response.json().catch(()=>({}));
    if(!response.ok||!session.access_token) {
      if(response.status===400||response.status===401)
        return res.status(401).json({error:"Email or password is incorrect. Check your details and try again."});
      console.warn("Customer login rejected:",response.status,session.msg||session.message||session.error||"");
      return res.status(response.status===429?429:503).json({error:response.status===429?"Too many attempts. Wait and try again.":"Login is temporarily unavailable. Please try again."});
    }
    res.set("Cache-Control","no-store").json({
      ok:true,
      session:{access_token:session.access_token,refresh_token:session.refresh_token,expires_at:session.expires_at,expires_in:session.expires_in,token_type:session.token_type,user:session.user},
      message:"You are now signed in."
    });
  } catch(error) {
    console.error("Customer login service error:",error.message||error);
    res.status(503).json({error:"Login service is temporarily unavailable. Try again."});
  }
});

async function customerAuth(req,res,next) {
  try {
    const token=(req.get("authorization")||"").replace(/^Bearer\s+/i,"").trim();
    if(!token) return res.status(401).json({error:"Sign in to continue."});
    const base=(process.env.SUPABASE_URL||"").replace(/\/$/,"");
    const publishable=String(process.env.SUPABASE_PUBLISHABLE_KEY||"").trim();
    if(!base||!publishable) return res.status(503).json({error:"Customer account service is not configured."});
    const response=await fetch(base+"/auth/v1/user",{headers:{apikey:publishable,Authorization:"Bearer "+token}});
    if(!response.ok) return res.status(401).json({error:"Your session is invalid or expired. Please sign in again."});
    const user=await response.json();
    if(!user.id) return res.status(401).json({error:"Unable to verify customer account."});
    req.customer={id:user.id,email:user.email}; next();
  } catch(error) { res.status(503).json({error:"Customer authentication temporarily unavailable."}); }
}
app.get("/api/customer/me", customerAuth, (req,res) => {
  res.set("Cache-Control","no-store").json({ok:true,user:{id:req.customer.id,email:req.customer.email}});
});

// Customer-owned paper accounts. The server derives user_id only from the verified
// Supabase session; customer-supplied IDs are never accepted.
const CUSTOMER_PAPER_TABLE = "customer_paper_accounts";
const customerPaperLocks = new Set();
const customerPaperStopRequests = new Set();
let customerPaperCycleBusy = false;
let customerPaperLastCycleAt = null;
let customerPaperLastCycleError = null;
function customerPaperHeaders(extra={}) {
  return {apikey:SUPABASE_SERVICE_ROLE_KEY,Authorization:"Bearer "+SUPABASE_SERVICE_ROLE_KEY,...extra};
}
async function customerPaperGet(userId) {
  const q=new URLSearchParams({select:"user_id,account,scanner_enabled,scanner_stopped,scanner_state,updated_at",user_id:"eq."+userId,limit:"1"});
  const r=await fetch(SUPABASE_URL+"/rest/v1/"+CUSTOMER_PAPER_TABLE+"?"+q,{headers:customerPaperHeaders({Accept:"application/json"})});
  if(!r.ok) throw new Error("Could not load your personal paper account (HTTP "+r.status+").");
  const rows=await r.json();
  return rows[0]||null;
}
async function customerPaperSave(userId,row) {
  const payload={user_id:userId,account:row.account||{},scanner_enabled:!!row.scanner_enabled,scanner_stopped:row.scanner_stopped!==false,scanner_state:row.scanner_state||{},updated_at:new Date().toISOString()};
  const r=await fetch(SUPABASE_URL+"/rest/v1/"+CUSTOMER_PAPER_TABLE+"?on_conflict=user_id",{
    method:"POST",headers:customerPaperHeaders({"Content-Type":"application/json",Prefer:"resolution=merge-duplicates,return=representation"}),
    body:JSON.stringify(payload)
  });
  if(!r.ok) throw new Error("Could not save your personal paper account (HTTP "+r.status+"): "+(await r.text()).slice(0,300));
  const rows=await r.json().catch(()=>[]);
  return rows[0]||payload;
}
function customerPaperMarketMap(results) {
  return new Map((Array.isArray(results)?results:[]).map(r=>[r.symbol,r]));
}
function customerPaperEquity(account,results) {
  const bySymbol=customerPaperMarketMap(results),fee=Number(account.feePercentPerSide||0)/100,now=Date.now();
  let equity=Object.values(account.cash||{}).reduce((n,v)=>n+Number(v||0),0);
  const holdings=account.holdings||{};account.lastMarks=account.lastMarks||{};
  for(const [symbol,positions] of Object.entries(holdings)){
    const result=bySymbol.get(symbol),quotes=new Map((result?.markets||[]).map(m=>[m.exchange,m]));
    account.lastMarks[symbol]=account.lastMarks[symbol]||{};
    for(const [exchange,quantity] of Object.entries(positions||{})){
      if(!(Number(quantity)>0))continue;
      const quote=quotes.get(exchange);
      let bid=Number(quote?.bid);
      if(bid>0)account.lastMarks[symbol][exchange]={bid,updatedAt:new Date(now).toISOString(),source:"exchange"};
      else {
        // A temporarily missing venue book must not freeze the whole portfolio. Use the lowest fresh bid from another venue as a conservative proxy, then a short-lived cached mark only if no venue has a quote.
        const proxyBids=(result?.markets||[]).map(m=>Number(m.bid)).filter(v=>Number.isFinite(v)&&v>0);
        const proxyBid=proxyBids.length?Math.min(...proxyBids):0;
        const cached=account.lastMarks[symbol][exchange],age=cached?.updatedAt?now-Date.parse(cached.updatedAt):Infinity;
        if(proxyBid>0){bid=proxyBid;account.lastMarks[symbol][exchange]={bid,updatedAt:new Date(now).toISOString(),source:"conservative_cross_exchange_proxy"};}
        else if(Number(cached?.bid)>0&&age<=15*60*1000)bid=Number(cached.bid);
        else throw new Error("Waiting for a fresh or recent mark price for "+symbol+" on "+exchange+".");
      }
      equity+=Number(quantity)*bid*(1-fee);
    }
  }
  if(!Number.isFinite(equity))throw new Error("Portfolio equity could not be calculated from fresh market prices.");
  return equity;
}
function customerPaperRisk(account,results) {
  const equity=customerPaperEquity(account,results),today=paperLocalDayKey();
  if(!account.dailyRisk||account.dailyRisk.dateLocal!==today)
    account.dailyRisk={dateLocal:today,startingEquity:equity,lastEquity:equity,updatedAt:new Date().toISOString(),stopped:false,stoppedAt:null};
  else {account.dailyRisk.lastEquity=equity;account.dailyRisk.updatedAt=new Date().toISOString();}
  const dailyPnl=equity-Number(account.dailyRisk.startingEquity);
  if(dailyPnl<=-PAPER_DAILY_LOSS_LIMIT_USDT&&!account.dailyRisk.stopped){account.dailyRisk.stopped=true;account.dailyRisk.stoppedAt=new Date().toISOString();}
  const initial=Number(account.initialCapital);
  account.accountRisk=account.accountRisk||{peakEquity:initial,stopped:false,stoppedAt:null};
  account.accountRisk.peakEquity=Math.max(Number(account.accountRisk.peakEquity)||initial,equity);
  if(initial>0&&equity<=initial*(1-PAPER_MAX_ACCOUNT_DRAWDOWN_PCT/100)&&!account.accountRisk.stopped){account.accountRisk.stopped=true;account.accountRisk.stoppedAt=new Date().toISOString();}
  return {equity,dailyPnl,stopped:!!account.dailyRisk.stopped||!!account.accountRisk.stopped,
    reason:account.dailyRisk.stopped?"Daily $2 mark-to-market loss limit reached; paused until the next Nigeria day.":account.accountRisk.stopped?"5% account drawdown safety lock reached; owner review required.":null};
}
function customerPaperSnapshot(row) {
  const a=row?.account||{},trades=Array.isArray(a.trades)?a.trades:[];
  const realizedProfit=trades.reduce((n,t)=>n+Math.max(0,Number(t.netPnl)||0),0);
  const realizedLoss=trades.reduce((n,t)=>n+Math.max(0,-(Number(t.netPnl)||0)),0);
  const hasEquity=a.dailyRisk?.lastEquity!==null&&a.dailyRisk?.lastEquity!==undefined&&Number.isFinite(Number(a.dailyRisk.lastEquity));
  const equity=hasEquity?Number(a.dailyRisk.lastEquity):null;
  const netRealizedPnl=trades.reduce((n,t)=>n+(Number(t.netPnl)||0),0);
  const initialCapital=Number(a.initialCapital)||0;
  const totalPnl=equity===null?null:equity-initialCapital;
  const dailyStart=a.dailyRisk?.startingEquity;
  const dailyMarkToMarketPnl=dailyStart===null||dailyStart===undefined||equity===null?null:equity-Number(dailyStart);
  return {initialized:!!(a.initialCapital&&a.cash&&(a.holdings||a.coin)),mode:"CUSTOMER PAPER ONLY",
    scannerEnabled:!!row?.scanner_enabled,scannerStopped:row?.scanner_stopped!==false,
    initialCapital:a.initialCapital??null,cash:a.cash||{},holdings:a.holdings||{},coin:a.holdings||a.coin||{},realizedPnl:netRealizedPnl,
    realizedProfit,realizedLoss,closedTradesCount:trades.length,totalEquity:equity,totalPnl,
    unrealizedPnl:totalPnl===null?null:totalPnl-netRealizedPnl,dailyMarkToMarketPnl,
    trades,startedAt:a.startedAt||null,dailyRisk:a.dailyRisk||null,accountRisk:a.accountRisk||null,
    executionDiagnostics:row?.scanner_state?.executionDiagnostics||null,
    scannerState:row?.scanner_state||{},minimumStartingCapitalUsdt:PAPER_MIN_START_CAPITAL_USDT,
    intervalSeconds:AUTO_SCAN_INTERVAL_MS/1000,executionSymbol:"FUNDED_PAIRS_ONLY",fundedPairCount:Object.keys(a.holdings||{}).length,scannedPairCount:PAIRS.length,executionPairs:Object.keys(a.holdings||{}),
    safety:{dailyLossLimitUsdt:PAPER_DAILY_LOSS_LIMIT_USDT,maxDrawdownPct:PAPER_MAX_ACCOUNT_DRAWDOWN_PCT,
      maxConsecutiveLosses:PAPER_MAX_CONSECUTIVE_LOSSES,maxTradeUsdt:Number(((Number(equity??initialCapital)||0)*(PAPER_MAX_AUTO_TRADE_PCT/100)).toFixed(2)),maxTradePct:PAPER_MAX_AUTO_TRADE_PCT,
      minimumNetProfitUsdt:PAPER_MIN_NET_PROFIT_USDT,minimumNetProfitPct:PAPER_MIN_NET_PROFIT_PCT,automaticExecutionMinimumNetProfitUsdt:AUTO_PAPER_MIN_NET_PROFIT_USDT,automaticExecutionMinimumNetProfitPct:AUTO_PAPER_MIN_NET_PROFIT_PCT,maximumSpreadPct:PAPER_CUSTOMER_MAX_SPREAD_PCT,
      slippageReservePerSidePct:PAPER_SLIPPAGE_RESERVE_PCT_PER_SIDE,dailyTradeCountCap:null},
    note:"Virtual simulation only. All 60 supported pairs are scanned every cycle. Virtual inventory is concentrated in the strongest currently observed pairs so small starting balances can support realistic paper order sizes; unfunded pairs remain scan-only until reallocated. Virtual cash can be redistributed between simulated exchange wallets when fresh books are available; this is not a real transfer of exchange funds. No customer deposits or real exchange orders are used."};
}
function initializeCustomerPaperAccount(capital,results) {
  if(!Number.isFinite(capital)||capital<PAPER_MIN_START_CAPITAL_USDT)
    throw new Error("Starting paper balance must be at least $50 USDT.");
  const usable=(Array.isArray(results)?results:[]).filter(r=>Array.isArray(r.markets)&&r.markets.length>=2&&r.markets.every(m=>Number(m.bid)>0&&Number(m.ask)>0));
  if(usable.length<2)throw new Error("Fresh order books for at least two supported coins are required to initialize the multi-coin paper portfolio.");
  const exchanges=[...new Set(usable.flatMap(r=>r.markets.map(m=>m.exchange)))];
  if(exchanges.length<2)throw new Error("At least two exchanges must have fresh market data.");
  const cash={},holdings={},lastMarks={};
  // Keep all supported pairs in the scan, but do not dilute a small virtual
  // balance across 60 assets. Fund a capped set of the strongest observed routes.
  const cashBudget=capital*0.25,inventoryBudget=capital-cashBudget,markedAt=new Date().toISOString();
  for(const exchange of exchanges)cash[exchange]=cashBudget/exchanges.length;
  const maxActiveSymbols=Math.max(1,Math.min(12,usable.length,Math.floor(inventoryBudget/(exchanges.length*0.5))));
  const funded=usable.slice().sort((a,b)=>{
    const ap=Number(a.best?.netPct),bp=Number(b.best?.netPct);
    return (Number.isFinite(bp)?bp:-Infinity)-(Number.isFinite(ap)?ap:-Infinity);
  }).slice(0,maxActiveSymbols);
  const perSymbol=inventoryBudget/funded.length;
  for(const result of funded){
    holdings[result.symbol]={};lastMarks[result.symbol]={};
    const perExchange=perSymbol/result.markets.length;
    for(const market of result.markets){
      const mid=(Number(market.bid)+Number(market.ask))/2,bid=Number(market.bid);
      if(mid>0)holdings[result.symbol][market.exchange]=perExchange/mid;
      if(bid>0)lastMarks[result.symbol][market.exchange]={bid,updatedAt:markedAt};
    }
  }
  const a={cash,holdings,lastMarks,initialCapital:capital,realizedPnl:0,trades:[],startedAt:new Date().toISOString(),
    feePercentPerSide:0.1,activeExchanges:exchanges,activeSymbols:funded.map(r=>r.symbol),
    portfolioAllocationVersion:3,dailyRisk:null,
    accountRisk:{peakEquity:capital,stopped:false,stoppedAt:null}};
  const risk=customerPaperRisk(a,results);
  if(risk.stopped)throw new Error(risk.reason||"Initial portfolio risk baseline failed.");
  return a;
}
function rebalanceCustomerPaperCash(account,results) {
  const availableExchanges=new Set((results||[]).flatMap(r=>(r.markets||[]).map(m=>m.exchange)).filter(name=>EXCHANGE_NAMES.includes(name)));
  const active=(Array.isArray(account.activeExchanges)?account.activeExchanges:EXCHANGE_NAMES).filter((name,index,array)=>availableExchanges.has(name)&&array.indexOf(name)===index);
  if(active.length<2)return {rebalanced:false,reason:"Fewer than two exchanges have fresh market data."};
  const cash=account.cash||{};
  const allNames=Array.isArray(account.activeExchanges)?account.activeExchanges:EXCHANGE_NAMES;
  const total=allNames.reduce((sum,name)=>sum+Math.max(0,Number(cash[name])||0),0);
  if(!Number.isFinite(total)||total<=0)return {rebalanced:false,reason:"No virtual cash is available to redistribute."};
  let allocated=0;
  active.forEach((name,index)=>{
    const amount=index===active.length-1?Math.max(0,total-allocated):Number((total/active.length).toFixed(12));
    cash[name]=amount;
    allocated+=amount;
  });
  // Keep cash off venues that are currently unavailable; the value remains in
  // the same paper account and is redistributed only among venues with fresh books.
  allNames.filter(name=>!active.includes(name)).forEach(name=>{cash[name]=0;});
  account.cash=cash;
  return {rebalanced:true,totalCashUsdt:total,exchanges:active};
}
function migrateCustomerPaperAccount(account,results) {
  if(account?.portfolioAllocationVersion>=3&&account?.holdings&&Object.keys(account.holdings).length)return account;
  const fee=Number(account?.feePercentPerSide||0.1)/100;
  let equity=0;
  if(account?.holdings&&Object.keys(account.holdings).length){
    // Revalue the old diluted portfolio conservatively before reallocating it.
    equity=customerPaperEquity(account,results);
  } else {
    const btc=customerPaperMarketMap(results).get("BTCUSDT");
    const byExchange=new Map((btc?.markets||[]).map(m=>[m.exchange,m]));
    equity=Object.values(account?.cash||{}).reduce((n,v)=>n+Number(v||0),0);
    for(const [exchange,quantity] of Object.entries(account?.coin||{})){
      const market=byExchange.get(exchange);
      if(!market)throw new Error("Cannot safely migrate the existing BTC paper balance until "+exchange+" BTC prices are fresh.");
      equity+=Number(quantity||0)*Number(market.bid)*(1-fee);
    }
  }
  if(!Number.isFinite(equity)||equity<PAPER_MIN_START_CAPITAL_USDT)throw new Error("Existing paper balance is below the $50 minimum and cannot be migrated safely.");
  const migrated=initializeCustomerPaperAccount(equity,results);
  migrated.trades=Array.isArray(account.trades)?account.trades:[];
  migrated.realizedPnl=Number(account.realizedPnl)||0;
  migrated.initialCapital=Number(account.initialCapital)||equity;
   migrated.startedAt=account.startedAt||migrated.startedAt;
  migrated.feePercentPerSide=Number(account.feePercentPerSide)||0.1;
  migrated.accountRisk=account.accountRisk||migrated.accountRisk;
  migrated.dailyRisk=account.dailyRisk?.stopped?account.dailyRisk:null;
  return migrated;
}
async function customerPaperExecute(account,results,state,stopRequested=()=>false) {
  if(stopRequested())return {stopped:true,skipped:"Stopped by account owner; no further paper executions will be made."};
  const risk=customerPaperRisk(account,results);
  if(risk.stopped)return {stopped:true,skipped:risk.reason};
  if(paperAuto.autoStartBlocked)return {stopped:true,skipped:"Global emergency stop is active; customer paper execution is locked."};
  const cashRebalance=rebalanceCustomerPaperCash(account,results);
  if(cashRebalance.rebalanced){
    state.virtualCashRebalancedAt=new Date().toISOString();
    state.virtualCashRebalancedUsdt=Number(cashRebalance.totalCashUsdt.toFixed(6));
    state.virtualCashRebalancedAcross=cashRebalance.exchanges;
  }
  const trades=account.trades||[];
  const recent=trades.filter(t=>t.automatic).slice(0,PAPER_MAX_CONSECUTIVE_LOSSES);
  if(recent.length===PAPER_MAX_CONSECUTIVE_LOSSES&&recent.every(t=>Number(t.netPnl)<0))
    return {stopped:true,skipped:"Paused after two consecutive automatic losses; owner review required."};
  const previous=state.lastMidBySymbol||{},nextBaseline={};
  for(const result of results||[]){
    nextBaseline[result.symbol]=Object.fromEntries((result.markets||[]).map(m=>[m.exchange,(Number(m.bid)+Number(m.ask))/2]));
  }
  state.lastMidBySymbol=nextBaseline;
  if(!Object.keys(previous).length)return {skipped:"Collecting first price baseline for all supported coins; no trade this cycle."};
  const fee=Number(account.feePercentPerSide);
  if(!Number.isFinite(fee)||fee<0||fee>0.5)return {skipped:"Invalid paper fee setting."};
  const equity=Number(risk.equity),cap=equity*(PAPER_MAX_AUTO_TRADE_PCT/100);
  // Do not pre-filter by the fixed $5 scanner estimate. A coin can have insufficient
  // depth for a full $5 scan while still supporting a smaller, fully fillable paper order.
  // Recheck every pair with at least two live venues using fresh order-book depth.
  // Execute only symbols that actually have virtual inventory. All configured pairs
  // are still scanned above; unfunded symbols remain visible as scan-only opportunities.
  const fundedSymbols=new Set(Array.isArray(account.activeSymbols)&&account.activeSymbols.length
    ? account.activeSymbols : Object.keys(account.holdings||{}));
  const candidates=(results||[]).filter(r=>r&&fundedSymbols.has(r.symbol)&&Array.isArray(r.markets)&&r.markets.length>=2);
  const diagnostics={pairsConsidered:candidates.length,liveVenuePairs:0,noFreshVenuePairs:0,spreadRejected:0,priceMoveRejected:0,
    unfundedRoutes:0,depthRejected:0,fillableRoutes:0,positiveNetRoutes:0,belowProfitThreshold:0,selectedSymbols:[...fundedSymbols],bySymbol:{}};
  const executedTrades=[];
  const symbolStats=symbol=>diagnostics.bySymbol[symbol]||(diagnostics.bySymbol[symbol]={liveExchanges:[],noFreshVenuePairs:false,spreadRejected:0,priceMoveRejected:0,unfundedRoutes:0,depthRejected:0,fillableRoutes:0,positiveNetRoutes:0,belowProfitThreshold:0,lastCheckedAt:new Date().toISOString(),routeNotes:[]});
  let lastReason="No fully fillable multi-coin route cleared fees and the slippage reserve.";
  const maxSpreadPct=Number(state.maxSpreadPct)>0?Math.min(PAPER_CUSTOMER_MAX_SPREAD_PCT,Number(state.maxSpreadPct)):PAPER_CUSTOMER_MAX_SPREAD_PCT;
  for(const candidate of candidates){
    if(stopRequested())return {stopped:true,trades:executedTrades,skipped:"Stopped by account owner; no further paper executions will be made."};
    if(paperAuto.autoStartBlocked)return {stopped:true,skipped:"Global emergency stop activated during scanning; no customer paper execution is allowed."};
    const symbol=candidate.symbol,marketResult=await getPaperMarkets(symbol),markets=marketResult.markets;
    if(stopRequested())return {stopped:true,trades:executedTrades,skipped:"Stopped by account owner; no further paper executions will be made."};
    if(paperAuto.autoStartBlocked)return {stopped:true,skipped:"Global emergency stop activated during market refresh; no customer paper execution is allowed."};
    if(markets.length<2) {diagnostics.noFreshVenuePairs++;const stats=symbolStats(symbol);stats.noFreshVenuePairs=true;stats.liveExchanges=markets.map(m=>m.exchange);lastReason="Waiting for at least two fresh exchanges for "+symbol+".";continue;}
    diagnostics.liveVenuePairs++;
    const stats=symbolStats(symbol);stats.liveExchanges=markets.map(m=>m.exchange);
    const prior=previous[symbol]||{};
    const routes=[];
    for(const buy of markets)for(const sell of markets){
      if(buy.exchange===sell.exchange)continue;
      const buySpread=marketSpreadPct(buy),sellSpread=marketSpreadPct(sell);
      if(buySpread>maxSpreadPct||sellSpread>maxSpreadPct){diagnostics.spreadRejected++;stats.spreadRejected++;stats.routeNotes.push({buy:buy.exchange,sell:sell.exchange,reason:"spread",buySpreadPct:Number(buySpread.toFixed(4)),sellSpreadPct:Number(sellSpread.toFixed(4)),limitPct:maxSpreadPct});continue;}
      const oldBuy=Number(prior[buy.exchange]),oldSell=Number(prior[sell.exchange]);
      const buyMove=oldBuy>0?Math.abs(((buy.bid+buy.ask)/2-oldBuy)/oldBuy)*100:0;
      const sellMove=oldSell>0?Math.abs(((sell.bid+sell.ask)/2-oldSell)/oldSell)*100:0;
      if(buyMove>PAPER_MAX_PRICE_MOVE_PCT||sellMove>PAPER_MAX_PRICE_MOVE_PCT){diagnostics.priceMoveRejected++;stats.priceMoveRejected++;stats.routeNotes.push({buy:buy.exchange,sell:sell.exchange,reason:"price_move",buyMovePct:Number(buyMove.toFixed(4)),sellMovePct:Number(sellMove.toFixed(4)),limitPct:PAPER_MAX_PRICE_MOVE_PCT});continue;}
      const cash=Number(account.cash[buy.exchange]||0);
      const available=Number(account.holdings?.[symbol]?.[sell.exchange]||0);
      if(cash<=0||available<=0){diagnostics.unfundedRoutes++;stats.unfundedRoutes++;stats.routeNotes.push({buy:buy.exchange,sell:sell.exchange,reason:"no_cash_or_inventory",buyCashUsdt:Number(cash.toFixed(6)),sellInventory:Number(available.toFixed(10))});continue;}
      // Fit the order to both books and the virtual inventory. This lets a smaller
      // order execute when the books cannot fill the full $5 cap, without assuming
      // liquidity that is not present in the current depth snapshot.
      const buyDepthQuote=(buy.asks||[]).reduce((n,l)=>n+Number(l[0])*Number(l[1]),0);
      const sellDepthBase=(sell.bids||[]).reduce((n,l)=>n+Number(l[1]),0);
      const spend=Math.min(cap,cash/(1+fee/100),available*buy.ask,buyDepthQuote,sellDepthBase*buy.ask);
      if(!Number.isFinite(spend)||spend<=0)continue;
      const bought=depthQuote(buy.asks,spend);
      if(!bought.filled||bought.base<=0||bought.base>available){diagnostics.depthRejected++;stats.depthRejected++;stats.routeNotes.push({buy:buy.exchange,sell:sell.exchange,reason:"buy_depth"});continue;}
      const sold=depthSell(sell.bids,bought.base);
      if(!sold.filled){diagnostics.depthRejected++;stats.depthRejected++;stats.routeNotes.push({buy:buy.exchange,sell:sell.exchange,reason:"sell_depth"});continue;}
      const buyFee=bought.quote*fee/100,sellFee=sold.quote*fee/100;
      const pnl=sold.quote-sellFee-bought.quote-buyFee;
      const reserve=(bought.quote+sold.quote)*(PAPER_SLIPPAGE_RESERVE_PCT_PER_SIDE/100);
      routes.push({symbol,buy,sell,bought,sold,buyFee,sellFee,pnl,reserve,net:pnl-reserve});
    }
    routes.sort((a,b)=>b.net-a.net);
    const best=routes[0];
    if(!best)continue;
    diagnostics.fillableRoutes++;stats.fillableRoutes++;
    stats.bestRoute={buy:best.buy.exchange,sell:best.sell.exchange,estimatedNetUsdt:Number(best.net.toFixed(6)),notionalUsdt:Number(best.bought.quote.toFixed(6))};
    if(best.net>0){diagnostics.positiveNetRoutes++;stats.positiveNetRoutes++;}
    const minNet=Math.max(AUTO_PAPER_MIN_NET_PROFIT_USDT,best.bought.quote*(AUTO_PAPER_MIN_NET_PROFIT_PCT/100));
    if(best.net<minNet){diagnostics.belowProfitThreshold++;stats.belowProfitThreshold++;stats.routeNotes.push({buy:best.buy.exchange,sell:best.sell.exchange,reason:"below_net_profit_floor",estimatedNetUsdt:Number(best.net.toFixed(6)),requiredNetUsdt:Number(minNet.toFixed(6))});continue;}
    const {buy,sell,bought,sold,buyFee,sellFee,pnl,reserve}=best,q=bought.base;
    // Final emergency-stop check after all asynchronous market requests and
    // immediately before changing this customer's virtual balances.
    if(stopRequested())return {stopped:true,trades:executedTrades,skipped:"Stopped by account owner; no further paper executions will be made."};
    if(paperAuto.autoStartBlocked)return {stopped:true,skipped:"Global emergency stop activated before simulated execution; no trade was recorded."};
    if(Number(account.cash[buy.exchange]||0)+1e-9<bought.quote+buyFee||
       Number(account.holdings?.[symbol]?.[sell.exchange]||0)+1e-12<q)continue;
    account.cash[buy.exchange]=Math.max(0,Number((Number(account.cash[buy.exchange]||0)-bought.quote-buyFee).toFixed(12)));
    // Treat the slippage reserve as a conservative simulated execution cost so
    // cash, realized P&L, trade history and the displayed equity use the same net.
    account.cash[sell.exchange]=(Number(account.cash[sell.exchange])||0)+sold.quote-sellFee-reserve;
    account.holdings[symbol][buy.exchange]=(Number(account.holdings[symbol][buy.exchange])||0)+q;
    account.holdings[symbol][sell.exchange]-=q;
    const netAfterReserve=pnl-reserve;
    account.realizedPnl=(Number(account.realizedPnl)||0)+netAfterReserve;
    const trade={id:crypto.randomUUID(),at:new Date().toISOString(),symbol,buy:buy.exchange,sell:sell.exchange,
      quantity:q,buyAverage:bought.quote/q,sellAverage:sold.quote/q,buyFee,sellFee,netPnl:netAfterReserve,
      grossPnl:sold.quote-bought.quote,slippageReserveUsdt:reserve,netAfterReserve,
      netPercent:netAfterReserve/bought.quote*100,notionalUsdt:bought.quote,automatic:true,mode:"PAPER"};
    account.trades.unshift(trade);
    executedTrades.push(trade);
    state.lastTrade=trade;
    const after=customerPaperRisk(account,results);
    if(after.stopped){
      state.executionDiagnostics={...diagnostics,executed:true,tradesExecuted:executedTrades.length,updatedAt:new Date().toISOString()};
      return {trade,trades:executedTrades,stopped:true,skipped:after.reason};
    }
    // Continue through the other funded symbols. Each symbol can execute at most
    // one route in this cycle; cash, inventory, the 30% per-trade cap and risk
    // checks are recalculated/checked against the updated virtual account.
  }
  state.executionDiagnostics={...diagnostics,executed:executedTrades.length>0,tradesExecuted:executedTrades.length,updatedAt:new Date().toISOString()};
  if(executedTrades.length)return {trade:executedTrades[executedTrades.length-1],trades:executedTrades,diagnostics};
  const blockers=[];
  if(diagnostics.priceMoveRejected)blockers.push(diagnostics.priceMoveRejected+" route checks rejected by the "+PAPER_MAX_PRICE_MOVE_PCT+"% price-movement safety filter");
  if(diagnostics.spreadRejected)blockers.push(diagnostics.spreadRejected+" route checks rejected by the spread limit");
  if(diagnostics.unfundedRoutes)blockers.push(diagnostics.unfundedRoutes+" routes lacked cash or sellable inventory on the required exchange");
  if(diagnostics.depthRejected)blockers.push(diagnostics.depthRejected+" routes failed the live order-book depth check");
  if(diagnostics.belowProfitThreshold)blockers.push(diagnostics.belowProfitThreshold+" routes failed the minimum net-profit threshold after fees and slippage reserve");
  if(diagnostics.noFreshVenuePairs)blockers.push(diagnostics.noFreshVenuePairs+" funded coins had fewer than two fresh exchange books");
  return {skipped:blockers.length?"No paper trade this cycle: "+blockers.join("; ")+".":lastReason,diagnostics};
}

async function customerPaperRunCycle() {
  if(customerPaperCycleBusy||paperAuto.autoStartBlocked||!SUPABASE_URL||!SUPABASE_SERVICE_ROLE_KEY)return;
  customerPaperCycleBusy=true;customerPaperLastCycleAt=new Date().toISOString();
  try {
    const q=new URLSearchParams({select:"user_id,account,scanner_enabled,scanner_stopped,scanner_state",scanner_enabled:"eq.true",scanner_stopped:"eq.false"});
    const list=await fetch(SUPABASE_URL+"/rest/v1/"+CUSTOMER_PAPER_TABLE+"?"+q,{headers:customerPaperHeaders({Accept:"application/json"})});
    if(!list.ok)throw new Error("Could not load enabled customer paper accounts (HTTP "+list.status+").");
    const rows=await list.json();
    if(!rows.length)return;
    // Scan every configured pair once; each customer's multi-coin virtual ledger stays isolated.
    const results=await pool(PAIRS,4,s=>scanSymbol(s,5,0.001));
    for(const row of rows){
      const uid=row.user_id;if(customerPaperLocks.has(uid))continue;
      customerPaperLocks.add(uid);
      try {
        if(paperAuto.autoStartBlocked)break;
        const state=row.scanner_state||{};let account=row.account||{};
        if(customerPaperStopRequests.has(uid)){
          customerPaperStopRequests.delete(uid);
          row.scanner_enabled=false;row.scanner_stopped=true;
          state.lastError="Stopped by account owner.";state.stoppedAt=new Date().toISOString();
          row.scanner_state=state;
          await customerPaperSave(uid,row);
          continue;
        }
        if(!account.initialCapital){row.scanner_enabled=false;row.scanner_stopped=true;state.lastError="Paper account requires initialization.";await customerPaperSave(uid,{...row,scanner_state:state});continue;}
        state.scans=(Number(state.scans)||0)+1;state.lastScanAt=new Date().toISOString();
        state.scannedPairs=results.length;state.scanErrors=results.reduce((n,r)=>n+(r.errors||[]).length,0);
        state.tradesExecutedLastCycle=0;
        state.opportunities=results.filter(r=>r.best).map(r=>r.best).sort((a,b)=>b.net-a.net).slice(0,10);
        try {
          account=migrateCustomerPaperAccount(account,results);
          // Reconcile the lifetime execution counter against the durable trade ledger.
          // This repairs older rows where completed trades were saved but the counter lagged.
          state.tradesExecutedTotal=Math.max(Number(state.tradesExecutedTotal)||0,Array.isArray(account.trades)?account.trades.length:0);
          const risk=customerPaperRisk(account,results);
          if(risk.stopped){row.scanner_enabled=false;row.scanner_stopped=true;state.lastError=risk.reason;}
          else {
            const outcome=await customerPaperExecute(account,results,state,()=>customerPaperStopRequests.has(uid));
            state.lastError=outcome.skipped||null;
            state.tradesExecutedLastCycle=Array.isArray(outcome.trades)?outcome.trades.length:(outcome.trade?1:0);
            state.tradesExecutedTotal=(Number(state.tradesExecutedTotal)||0)+state.tradesExecutedLastCycle;
            if(outcome.trade)state.lastTrade=outcome.trade;
            if(outcome.stopped){row.scanner_enabled=false;row.scanner_stopped=true;}
          }
        } catch(e){state.lastError=e.message||"Fresh market data or paper risk check unavailable; cycle skipped.";}
        // Honor an account stop requested while this scan held the account lock.
        if(customerPaperStopRequests.has(uid)){
          customerPaperStopRequests.delete(uid);
          row.scanner_enabled=false;row.scanner_stopped=true;
          state.lastError="Stopped by account owner.";state.stoppedAt=new Date().toISOString();
        }
        // Re-check the global emergency stop immediately before persisting. The
        // owner stop can arrive while market scans or Supabase requests are awaiting.
        if(paperAuto.autoStartBlocked){
          row.scanner_enabled=false;row.scanner_stopped=true;
          state.globalEmergencyStop=true;
          state.lastError="Owner global emergency stop activated; customer scanner disabled.";
          state.stoppedAt=state.stoppedAt||new Date().toISOString();
        }
        row.account=account;row.scanner_state=state;
        const savedRow=await customerPaperSave(uid,row);
        // If the emergency stop raced with the upsert, force a final stopped state.
        if(paperAuto.autoStartBlocked && (savedRow.scanner_enabled || savedRow.scanner_stopped!==true)){
          await customerPaperSave(uid,{
            ...savedRow,scanner_enabled:false,scanner_stopped:true,
            scanner_state:{...(savedRow.scanner_state||{}),globalEmergencyStop:true,
              lastError:"Owner global emergency stop activated; customer scanner disabled.",
              stoppedAt:new Date().toISOString()}
          });
        }
      } catch(e){console.warn("Customer paper cycle failed for one account:",e.message||e);}
      finally{customerPaperLocks.delete(uid);}
    }
  } catch(e){customerPaperLastCycleError=e.message||"Customer paper scheduler failed.";console.error(customerPaperLastCycleError);}
  finally{customerPaperCycleBusy=false;}
}
// Schedule the next customer cycle after the previous one finishes. A fixed
// setInterval silently drops cycles whenever a full 60-pair scan takes longer
// than five minutes; this keeps a predictable five-minute delay between cycles.
let customerPaperTimer=null;
function scheduleCustomerPaperCycle(){
  if(customerPaperTimer)clearTimeout(customerPaperTimer);
  customerPaperTimer=setTimeout(()=>{
    customerPaperRunCycle().finally(scheduleCustomerPaperCycle);
  },AUTO_SCAN_INTERVAL_MS);
  customerPaperTimer.unref?.();
}
// Run once after startup/wake, then wait five minutes after each completed cycle.
const customerPaperStartupTimer=setTimeout(()=>{
  customerPaperRunCycle().finally(scheduleCustomerPaperCycle);
},15000);
customerPaperStartupTimer.unref?.();
app.get("/api/customer/paper-summary",customerAuth,async(req,res)=>{
  try{
    const row=await customerPaperGet(req.customer.id);
    res.set("Cache-Control","no-store").json(row?customerPaperSnapshot(row):{
      initialized:false,mode:"CUSTOMER PAPER ONLY",personalAccountReady:false,scannerEnabled:false,scannerStopped:true,
      message:"Choose a virtual starting balance of at least $50 USDT to create your private paper account.",
      minimumStartingCapitalUsdt:PAPER_MIN_START_CAPITAL_USDT,note:"No deposits or real exchange orders."});
  }catch(e){res.status(503).json({error:e.message||"Could not load your paper account."});}
});
app.post("/api/customer/paper/start",customerAuth,async(req,res)=>{
  const uid=req.customer.id;if(customerPaperLocks.has(uid))return res.status(409).json({error:"Your paper account is busy. Try again shortly."});
  customerPaperLocks.add(uid);
  try{
    if(paperAuto.autoStartBlocked)return res.status(503).json({error:"The owner has activated the global emergency stop. Customer scanners are locked."});
    const capital=Number(req.body?.initialCapital??PAPER_MIN_START_CAPITAL_USDT);
    if(!Number.isFinite(capital)||capital<PAPER_MIN_START_CAPITAL_USDT)return res.status(400).json({error:"Enter a virtual starting balance of at least $50 USDT."});
    const results=await pool(PAIRS,4,s=>scanSymbol(s,5,0.001));
    const usable=results.filter(r=>r.markets?.length>=2);
    if(usable.length<2)return res.status(503).json({error:"Fresh market data for at least two supported coins is required to start paper trading."});
    const old=await customerPaperGet(uid);
    let account=old?.account;
    if(!account?.initialCapital)account=await initializeCustomerPaperAccount(capital,results);
    else account=migrateCustomerPaperAccount(account,results);
    const risk=customerPaperRisk(account,results);
    if(risk.stopped)return res.status(409).json({error:risk.reason||"Risk checks prevent starting."});
    const row=await customerPaperSave(uid,{user_id:uid,account,scanner_enabled:true,scanner_stopped:false,scanner_state:{...(old?.scanner_state||{}),lastError:null,lastMidBySymbol:{},startedAt:new Date().toISOString()}});
    res.set("Cache-Control","no-store").json({ok:true,...customerPaperSnapshot(row)});
    // Run the first cycle only after finally releases this account lock.
    // Calling customerPaperRunCycle() inline here caused it to skip this user.
    setTimeout(()=>customerPaperRunCycle(),0);
  }catch(e){res.status(503).json({error:e.message||"Could not start your paper scanner."});}
  finally{customerPaperLocks.delete(uid);}
});
app.post("/api/customer/paper/stop",customerAuth,async(req,res)=>{
  const uid=req.customer.id;
  if(customerPaperLocks.has(uid)){
    customerPaperStopRequests.add(uid);
    res.set("Cache-Control","no-store").json({ok:true,stopping:true,message:"Stop requested. The current scan will cancel remaining executions and save the stopped state."});
    return;
  }
  customerPaperLocks.add(uid);
  try{
    const old=await customerPaperGet(uid);if(!old)return res.status(404).json({error:"Create your paper account first."});
    const row=await customerPaperSave(uid,{...old,scanner_enabled:false,scanner_stopped:true,scanner_state:{...(old.scanner_state||{}),lastError:"Stopped by account owner.",stoppedAt:new Date().toISOString()}});
    res.set("Cache-Control","no-store").json({ok:true,...customerPaperSnapshot(row)});
  }catch(e){res.status(503).json({error:e.message||"Could not stop your paper scanner."});}
  finally{customerPaperLocks.delete(uid);}
});
app.post("/api/customer/paper/reset",customerAuth,async(req,res)=>{
  const uid=req.customer.id;if(customerPaperLocks.has(uid))return res.status(409).json({error:"Your paper account is busy. Try again shortly."});
  customerPaperLocks.add(uid);
  try{
    const capital=Number(req.body?.initialCapital??PAPER_MIN_START_CAPITAL_USDT);
    const results=await pool(PAIRS,4,s=>scanSymbol(s,5,0.001));
    if(results.filter(r=>r.markets?.length>=2).length<2)return res.status(503).json({error:"Fresh market data for at least two supported coins is required."});
    const account=await initializeCustomerPaperAccount(capital,results);
    const row=await customerPaperSave(uid,{user_id:uid,account,scanner_enabled:false,scanner_stopped:true,scanner_state:{lastError:"Account reset by customer.",lastMidBySymbol:{}}});
    res.set("Cache-Control","no-store").json({ok:true,...customerPaperSnapshot(row)});
  }catch(e){res.status(400).json({error:e.message||"Could not reset your paper account."});}
  finally{customerPaperLocks.delete(uid);}
});

async function vaultRequest(method,userId,exchangeId,encrypted,status="saved",verifiedAt=null) {
  const base=(process.env.SUPABASE_URL||"").replace(/\/$/, "");
  const key=process.env.SUPABASE_SERVICE_ROLE_KEY;
  const url=base+"/rest/v1/exchange_connections";
  const headers={apikey:key,Authorization:"Bearer "+key,"Content-Type":"application/json",Prefer:"return=minimal"};
  if(method==="DELETE") {
    const q=new URLSearchParams({user_id:"eq."+userId,exchange_id:"eq."+exchangeId});
    return fetch(url+"?"+q,{method,headers});
  }
  const body={user_id:userId,exchange_id:exchangeId,encrypted_credentials:encrypted,connection_status:status,last_verified_at:verifiedAt,updated_at:new Date().toISOString()};
  return fetch(url+"?on_conflict=user_id,exchange_id",{method:"POST",headers:{...headers,Prefer:"resolution=merge-duplicates,return=minimal"},body:JSON.stringify(body)});
}

async function loadVaultCredentials(userId,exchangeId,requireVerified=false) {
  const base=(process.env.SUPABASE_URL||"").replace(/\/$/, "");
  const key=process.env.SUPABASE_SERVICE_ROLE_KEY;
  if(!base||!key) throw new Error("Secure customer exchange storage is not configured.");
  const q=new URLSearchParams({select:"encrypted_credentials,connection_status",user_id:"eq."+userId,exchange_id:"eq."+exchangeId,limit:"1"});
  const response=await fetch(base+"/rest/v1/exchange_connections?"+q,{headers:{apikey:key,Authorization:"Bearer "+key,Accept:"application/json"},signal:AbortSignal.timeout(10000)});
  if(!response.ok) throw new Error("Could not retrieve the saved exchange connection.");
  const rows=await response.json();
  if(!Array.isArray(rows)||!rows[0]?.encrypted_credentials) throw new Error("No saved "+String(exchangeId).toUpperCase()+" API connection was found.");
  if(requireVerified && rows[0].connection_status!=="verified") throw new Error("Verify your "+String(exchangeId).toUpperCase()+" API connection before using live trading.");
  return decryptSecret(rows[0].encrypted_credentials);
}

async function verifyBybitCredentials(credentials) {
  const apiKey=String(credentials?.apiKey||"").trim();
  const secret=String(credentials?.secret||"").trim();
  if(!apiKey||!secret) throw new Error("The saved Bybit credentials are incomplete.");
  const timestamp=String(Date.now()),recvWindow="5000",queryString="";
  const signature=crypto.createHmac("sha256",secret).update(timestamp+apiKey+recvWindow+queryString).digest("hex");
  const response=await fetch("https://api.bybit.com/v5/user/query-api",{
    method:"GET",
    headers:{
      "X-BAPI-API-KEY":apiKey,
      "X-BAPI-SIGN":signature,
      "X-BAPI-SIGN-TYPE":"2",
      "X-BAPI-TIMESTAMP":timestamp,
      "X-BAPI-RECV-WINDOW":recvWindow,
      "Accept":"application/json"
    },
    cache:"no-store",
    signal:AbortSignal.timeout(10000)
  });
  const payload=await response.json().catch(()=>({}));
  if(!response.ok||Number(payload.retCode)!==0||!payload.result) {
    const error=new Error("Bybit rejected the API key. Check that it is active and that you used a system-generated HMAC key.");
    error.status=400;
    throw error;
  }
  const walletPermissions=Array.isArray(payload.result.permissions?.Wallet)?payload.result.permissions.Wallet:[];
  const dangerous=walletPermissions.some(permission=>["Withdraw","AccountTransfer","SubMemberTransfer","SubMemberTransferList"].includes(permission));
  if(dangerous) {
    const error=new Error("This API key includes withdrawal or transfer permission. Remove those permissions in Bybit and connect again.");
    error.status=400;
    throw error;
  }
  const spotPermissions=Array.isArray(payload.result.permissions?.Spot)?payload.result.permissions.Spot:[];
  const readOnly=Number(payload.result.readOnly)===1;
  const spotTradeEnabled=spotPermissions.includes("SpotTrade");
  if(readOnly||!spotTradeEnabled) {
    const error=new Error("This Bybit API key must be active and have SpotTrade permission. Keep withdrawals and transfers disabled.");
    error.status=400;
    throw error;
  }
  return {
    accountType:Number(payload.result.uta)===1?"UNIFIED":"BYBIT",
    readOnly,
    spotTradeEnabled,
    apiKeyLast4:apiKey.slice(-4),
    verifiedAt:new Date().toISOString()
  };
}

async function verifyBitgetCredentials(credentials) {
  const apiKey=String(credentials?.apiKey||"").trim();
  const secret=String(credentials?.secret||"").trim();
  const passphrase=String(credentials?.passphrase||"").trim();
  if(!apiKey||!secret||!passphrase) { const error=new Error("Bitget API key, secret and passphrase are all required."); error.status=400; throw error; }
  const timestamp=String(Date.now());
  const requestPath="/api/v3/account/info";
  const signature=crypto.createHmac("sha256",secret).update(timestamp+"GET"+requestPath).digest("base64");
  const response=await fetch("https://api.bitget.com"+requestPath,{
    method:"GET",
    headers:{"ACCESS-KEY":apiKey,"ACCESS-SIGN":signature,"ACCESS-TIMESTAMP":timestamp,"ACCESS-PASSPHRASE":passphrase,"Content-Type":"application/json","locale":"en-US"},
    cache:"no-store",signal:AbortSignal.timeout(10000)
  });
  const payload=await response.json().catch(()=>({}));
  if(!response.ok||payload.code!=="00000"||!payload.data) { const error=new Error("Bitget rejected the API credentials. Check the key, secret, passphrase and API-key IP restrictions."); error.status=400; throw error; }
  const permissions=Array.isArray(payload.data.permissions)?payload.data.permissions.map(x=>String(x).toLowerCase()):[];
  const permType=String(payload.data.permType||"").toLowerCase().replace(/_/g,"-");
  if(permissions.some(x=>["withdraw","transfer","wallet_transfer","wallet-transfer"].includes(x))) { const error=new Error("This Bitget API key has withdrawal or transfer permission. Remove those permissions and reconnect."); error.status=400; throw error; }
  if(!["read-and-write","read_write"].includes(permType)||!permissions.includes("uta_trade")) { const error=new Error("This Bitget key must have read-and-write UTA trading permission, with withdrawals and transfers disabled."); error.status=400; throw error; }
  return {accountType:"UTA",spotTradeEnabled:true,apiKeyLast4:apiKey.slice(-4),permissions,verifiedAt:new Date().toISOString()};
}
app.get("/api/customer/exchanges",customerAuth,async(req,res)=>{
  try {
    const base=process.env.SUPABASE_URL.replace(/\/$/,""),key=process.env.SUPABASE_SERVICE_ROLE_KEY;
    const q=new URLSearchParams({select:"exchange_id,connection_status,last_verified_at,updated_at",user_id:"eq."+req.customer.id});
    const r=await fetch(base+"/rest/v1/exchange_connections?"+q,{headers:{apikey:key,Authorization:"Bearer "+key}});
    if(!r.ok) throw new Error("Could not load saved exchange connections.");
    res.set("Cache-Control","no-store").json({connections:await r.json()});
  } catch(e){res.status(503).json({error:e.message});}
});
const bybitVerificationAttempts = new Map();
function allowBybitVerification(userId) {
  const now=Date.now(),recent=(bybitVerificationAttempts.get(userId)||[]).filter(time=>now-time<15*60*1000);
  if(recent.length>=10) return false;
  recent.push(now);
  bybitVerificationAttempts.set(userId,recent);
  return true;
}

const bitgetVerificationAttempts = new Map();
function allowBitgetVerification(userId) {
  const now=Date.now(),recent=(bitgetVerificationAttempts.get(userId)||[]).filter(time=>now-time<15*60*1000);
  if(recent.length>=10) return false;
  recent.push(now); bitgetVerificationAttempts.set(userId,recent); return true;
}
app.post("/api/customer/exchanges/bitget/connect",customerAuth,async(req,res)=>{
  if(!allowBitgetVerification(req.customer.id)) return res.status(429).json({error:"Too many Bitget verification attempts. Wait 15 minutes and try again."});
  try {
    if(!vaultConfig()) return res.status(503).json({error:"Secure encryption is not configured. The connection was not saved."});
    const credentials={apiKey:typeof req.body?.apiKey==="string"?req.body.apiKey.trim():"",secret:typeof req.body?.secret==="string"?req.body.secret.trim():"",passphrase:typeof req.body?.passphrase==="string"?req.body.passphrase.trim():""};
    if(credentials.apiKey.length<8||credentials.secret.length<8||!credentials.passphrase||credentials.apiKey.length>512||credentials.secret.length>512||credentials.passphrase.length>256) return res.status(400).json({error:"Enter a valid Bitget API key, secret and passphrase."});
    const verification=await verifyBitgetCredentials(credentials);
    const adapterVerification=await multiLive.verify("bitget",credentials);
    const saved=await vaultRequest("POST",req.customer.id,"bitget",encryptSecret(credentials),"verified",verification.verifiedAt);
    if(!saved.ok) return res.status(503).json({error:"Bitget verified the key, but ICHA could not safely save the encrypted connection. Please try again."});
    res.set("Cache-Control","no-store").json({ok:true,exchange:"bitget",status:"verified",...verification,...adapterVerification,message:"Your Bitget trading permission, Spot market support and balance access are verified; the encrypted key is saved. No order was placed."});
  } catch(error) { res.status(error.status||503).json({error:error.status===400?error.message:"Bitget verification is temporarily unavailable. Check the credentials and try again."}); }
});
app.post("/api/customer/exchanges/bitget/verify",customerAuth,async(req,res)=>{
  if(!allowBitgetVerification(req.customer.id)) return res.status(429).json({error:"Too many Bitget verification attempts. Wait 15 minutes and try again."});
  try {
    const credentials=await loadVaultCredentials(req.customer.id,"bitget");
    const verification=await verifyBitgetCredentials(credentials);
    const adapterVerification=await multiLive.verify("bitget",credentials);
    const saved=await vaultRequest("POST",req.customer.id,"bitget",encryptSecret(credentials),"verified",verification.verifiedAt);
    if(!saved.ok) throw new Error("Could not update the verified Bitget connection status.");
    res.set("Cache-Control","no-store").json({ok:true,exchange:"bitget",status:"verified",...verification,...adapterVerification,message:"Your saved Bitget trading permission, Spot market support and balance access are verified. No order was placed."});
  } catch(error) { const status=error.status||(/No saved Bitget/.test(error.message)?404:503); res.status(status).json({error:error.status===400?error.message:error.message||"Could not verify the saved Bitget connection."}); }
});
app.post("/api/customer/exchanges/bybit/connect",customerAuth,async(req,res)=>{
  if(!allowBybitVerification(req.customer.id)) return res.status(429).json({error:"Too many Bybit verification attempts. Wait 15 minutes and try again."});
  try {
    if(!vaultConfig()) return res.status(503).json({error:"Secure encryption is not configured. The connection was not saved."});
    const apiKey=typeof req.body?.apiKey==="string"?req.body.apiKey.trim():"";
    const secret=typeof req.body?.secret==="string"?req.body.secret.trim():"";
    if(apiKey.length<8||secret.length<8||apiKey.length>512||secret.length>512)
      return res.status(400).json({error:"Enter a valid Bybit API key and secret."});
    const verification=await verifyBybitCredentials({apiKey,secret});
    const encrypted=encryptSecret({apiKey,secret,passphrase:null});
    const saved=await vaultRequest("POST",req.customer.id,"bybit",encrypted,"verified",verification.verifiedAt);
    if(!saved.ok) return res.status(503).json({error:"Bybit verified the key, but ICHA could not safely save the encrypted connection. Please try again."});
    res.set("Cache-Control","no-store").json({ok:true,exchange:"bybit",status:"verified",accountType:verification.accountType,readOnly:verification.readOnly,spotTradeEnabled:verification.spotTradeEnabled,apiKeyLast4:verification.apiKeyLast4,verifiedAt:verification.verifiedAt,message:"Your Bybit API key is verified and saved securely. No orders were placed."});
  } catch(error) {
    const status=error.status||503;
    res.status(status).json({error:error.status===400?error.message:"Bybit verification is temporarily unavailable. Check the API key and try again."});
  }
});

app.post("/api/customer/exchanges/bybit/verify",customerAuth,async(req,res)=>{
  if(!allowBybitVerification(req.customer.id)) return res.status(429).json({error:"Too many Bybit verification attempts. Wait 15 minutes and try again."});
  try {
    const credentials=await loadVaultCredentials(req.customer.id,"bybit");
    const verification=await verifyBybitCredentials(credentials);
    const encrypted=encryptSecret(credentials);
    const saved=await vaultRequest("POST",req.customer.id,"bybit",encrypted,"verified",verification.verifiedAt);
    if(!saved.ok) throw new Error("Could not update the verified connection status.");
    res.set("Cache-Control","no-store").json({ok:true,exchange:"bybit",status:"verified",accountType:verification.accountType,readOnly:verification.readOnly,spotTradeEnabled:verification.spotTradeEnabled,apiKeyLast4:verification.apiKeyLast4,verifiedAt:verification.verifiedAt,message:"Your saved Bybit API key is verified. No orders were placed."});
  } catch(error) {
    const status=error.status||(/No saved Bybit/.test(error.message)?404:503);
    res.status(status).json({error:error.status===400?error.message:error.message||"Could not verify the saved Bybit connection."});
  }
});




async function liveOrderRow(userId,orderLinkId){
  const q=new URLSearchParams({select:"*",user_id:"eq."+userId,order_link_id:"eq."+orderLinkId,limit:"1"});
  const r=await fetch(SUPABASE_URL+"/rest/v1/customer_live_orders?"+q,{headers:{apikey:SUPABASE_SERVICE_ROLE_KEY,Authorization:"Bearer "+SUPABASE_SERVICE_ROLE_KEY,Accept:"application/json"},signal:AbortSignal.timeout(10000)});
  if(!r.ok) throw new Error("Could not retrieve your live order record.");
  const rows=await r.json();return rows[0]||null;
}
async function updateLiveOrder(userId,orderLinkId,patch){
  const q=new URLSearchParams({user_id:"eq."+userId,order_link_id:"eq."+orderLinkId});
  const r=await fetch(SUPABASE_URL+"/rest/v1/customer_live_orders?"+q,{method:"PATCH",headers:{apikey:SUPABASE_SERVICE_ROLE_KEY,Authorization:"Bearer "+SUPABASE_SERVICE_ROLE_KEY,"Content-Type":"application/json",Prefer:"return=minimal"},body:JSON.stringify({...patch,updated_at:new Date().toISOString()}),signal:AbortSignal.timeout(10000)});
  if(!r.ok) throw new Error("Could not update your live order record.");
}
async function liveOrderHistory(userId,exchange=null){
  const filters={select:"id,exchange,order_id,order_link_id,symbol,side,order_type,qty,price,status,response,created_at,updated_at",user_id:"eq."+userId,order:"created_at.desc",limit:"50"};
  if(exchange) filters.exchange="eq."+exchange;
  const q=new URLSearchParams(filters);
  const r=await fetch(SUPABASE_URL+"/rest/v1/customer_live_orders?"+q,{headers:{apikey:SUPABASE_SERVICE_ROLE_KEY,Authorization:"Bearer "+SUPABASE_SERVICE_ROLE_KEY,Accept:"application/json"},signal:AbortSignal.timeout(10000)});
  if(!r.ok) throw new Error("Could not load your live order history.");
  return r.json();
}
async function saveLiveOrderIntent(uid,order){
  const r=await fetch(SUPABASE_URL+"/rest/v1/customer_live_orders",{method:"POST",headers:{apikey:SUPABASE_SERVICE_ROLE_KEY,Authorization:"Bearer "+SUPABASE_SERVICE_ROLE_KEY,"Content-Type":"application/json",Prefer:"return=minimal"},body:JSON.stringify(order),signal:AbortSignal.timeout(10000)});
  if(!r.ok) throw new Error("Could not safely record this order before submission. No order was sent.");
}
app.get("/api/customer/live/bybit/account",customerAuth,async(req,res)=>{
  try{
    if(!SUPABASE_URL||!SUPABASE_SERVICE_ROLE_KEY) return res.status(503).json({error:"Live order history storage is not configured."});
    const credentials=await loadVaultCredentials(req.customer.id,"bybit",true);
    const verification=await bybitLive.verify(credentials);
    const symbol=String(req.query?.symbol||"BTCUSDT").toUpperCase();
    if(!PAIRS.includes(symbol)) return res.status(400).json({error:"Choose one of the 60 configured USDT spot pairs."});
    const instrument=await bybitLive.getInstrument(credentials,symbol);
    const [buyQuota,sellQuota]=await Promise.all([
      bybitLive.getSpotAvailable(credentials,symbol,"Buy"),
      bybitLive.getSpotAvailable(credentials,symbol,"Sell")
    ]);
    const usdt={coin:"USDT",available:buyQuota.quoteAvailable};
    const base={coin:instrument.baseCoin,available:sellQuota.baseAvailable};
    res.set("Cache-Control","no-store").json({ok:true,exchange:"bybit",environment:"mainnet",spotTradingReady:true,accountType:verification.accountType,symbol,baseCoin:instrument.baseCoin,balances:{USDT:usdt,[instrument.baseCoin]:base},instrument,maxOrderNotionalUsdt:bybitLive.MAX_ORDER_NOTIONAL_USDT,maxAllocationPct:30,note:"Available balances are Bybit's actual non-borrowed Spot trading quota for this pair. No order has been placed."});
  }catch(error){res.status(error.status||503).json({error:error.message||"Could not read the Bybit live account."});}
});
app.post("/api/customer/live/bybit/orders",customerAuth,async(req,res)=>{
  const uid=req.customer.id;
  try{
    if(req.body?.confirmRealMoney!==true) return res.status(400).json({error:"Explicit real-money order confirmation is required."});
    if(!SUPABASE_URL||!SUPABASE_SERVICE_ROLE_KEY) return res.status(503).json({error:"Live order history storage is not configured."});
    const symbol=String(req.body?.symbol||"").toUpperCase();
    const side=String(req.body?.side||"");
    const qty=Number(req.body?.qty),price=Number(req.body?.price);
    const requestId=String(req.body?.requestId||"").replace(/[^a-f0-9]/gi,"").slice(0,32).toLowerCase();
    if(!PAIRS.includes(symbol)) return res.status(400).json({error:"Choose one of the 60 configured USDT spot pairs."});
    if(!["Buy","Sell"].includes(side)) return res.status(400).json({error:"Choose Buy or Sell."});
    if(!Number.isFinite(qty)||qty<=0||qty>100000000||!Number.isFinite(price)||price<=0||price>1000000000) return res.status(400).json({error:"Enter a valid positive quantity and limit price."});
    if(!requestId||requestId.length!==32) return res.status(400).json({error:"A unique order request ID is required."});
    const orderLinkId="icha"+requestId;
    const previous=await liveOrderRow(uid,orderLinkId);
    if(previous){
      if(["Submitting","Unknown","PendingReconciliation"].includes(previous.status)){
        const saved=await loadVaultCredentials(uid,"bybit",true);
        const remote=await bybitLive.getOrderByLinkId(saved,previous.symbol,previous.order_link_id);
        if(remote){
          await updateLiveOrder(uid,orderLinkId,{order_id:remote.orderId,status:String(remote.orderStatus||"Submitted"),response:{environment:"mainnet",orderId:remote.orderId,orderStatus:remote.orderStatus,avgPrice:remote.avgPrice,cumExecQty:remote.cumExecQty,cumExecFee:remote.cumExecFee}});
          return res.set("Cache-Control","no-store").json({ok:true,duplicate:true,reconciled:true,order:await liveOrderRow(uid,orderLinkId),message:"The previous real order was found and reconciled. No duplicate order was sent."});
        }
      }
      const pendingReconciliation=["Submitting","Unknown","PendingReconciliation"].includes(previous.status);
      return res.status(pendingReconciliation?202:200).set("Cache-Control","no-store").json({ok:true,duplicate:true,pendingReconciliation,order:previous,message:pendingReconciliation?"The earlier request may have reached Bybit, but its status is not confirmed yet. Do not submit another order; use Reconcile in the order history.":"This order request was already recorded. No duplicate real-money order was sent."});
    }
    const credentials=await loadVaultCredentials(uid,"bybit",true);
    const verification=await bybitLive.verify(credentials);
    const accountType=verification.accountType==="UNIFIED"?"UNIFIED":"SPOT";
    const instrument=await bybitLive.getInstrument(credentials,symbol);
    if(instrument.quoteCoin!=="USDT") return res.status(400).json({error:"Only USDT-quoted Spot pairs are enabled for live orders."});
    if(!bybitLive.isStepAligned(qty,instrument.qtyStep)||!bybitLive.isStepAligned(price,instrument.tickSize)) return res.status(400).json({error:"Quantity or price does not match Bybit's required step size. Check the pair rules and adjust the values."});
    if(qty<instrument.minOrderQty||qty>instrument.maxOrderQty) return res.status(400).json({error:"Quantity is outside Bybit's minimum or maximum for this pair."});
    const notional=qty*price;
    if(notional>bybitLive.MAX_ORDER_NOTIONAL_USDT) return res.status(400).json({error:"Initial live-order safety limit is 25 USDT per order."});
    if(instrument.minOrderAmt>0&&notional<instrument.minOrderAmt) return res.status(400).json({error:"Order value is below Bybit's minimum order amount for this pair."});
    const asset=side==="Buy"?"USDT":instrument.baseCoin;
    const spotQuota=await bybitLive.getSpotAvailable(credentials,symbol,side);
    const available=spotQuota.available;
    const required=side==="Buy"?notional:qty;
    const allocationCap=available*0.30;
    if(required>available+1e-10) return res.status(400).json({error:"Insufficient non-borrowed Spot "+asset+" balance on Bybit. ICHA does not borrow or move funds between exchanges."});
    if(required>allocationCap+1e-10) return res.status(400).json({error:"This order exceeds the 30% maximum allocation of your actual available Spot "+asset+" balance."});
    const placeholder="pending_"+orderLinkId;
    await saveLiveOrderIntent(uid,{user_id:uid,exchange:"bybit",order_id:placeholder,order_link_id:orderLinkId,symbol,side,order_type:"Limit",qty:String(qty),price:String(price),status:"Submitting",response:{environment:"mainnet",notionalUsdt:notional,allocationCap,availableBalance:available}});
    let result;
    try{
      result=await bybitLive.placeLimitOrder(credentials,{symbol,side,qty,price,orderLinkId});
    }catch(error){
      const knownRejected=Number.isFinite(error.bybitCode);
      await updateLiveOrder(uid,orderLinkId,{status:knownRejected?"Rejected":"Unknown",response:{environment:"mainnet",error:String(error.message||"Order outcome unknown").slice(0,300),bybitCode:knownRejected?error.bybitCode:null,reconciliationRequired:!knownRejected}});
      if(!knownRejected) return res.status(202).set("Cache-Control","no-store").json({ok:true,pendingReconciliation:true,orderLinkId,message:"Bybit's response timed out. The real order may or may not have been accepted. Do not submit again; use Reconcile in order history."});
      throw error;
    }
    try{
      await updateLiveOrder(uid,orderLinkId,{order_id:result.orderId,status:"Submitted",response:{environment:"mainnet",orderId:result.orderId,orderLinkId:result.orderLinkId,notionalUsdt:notional,allocationCap}});
    }catch(saveError){
      console.error("Bybit accepted live order; local history reconciliation pending:",saveError.message||saveError);
      return res.status(202).set("Cache-Control","no-store").json({ok:true,pendingReconciliation:true,orderLinkId,message:"Bybit accepted the real order but the local history update is pending. Do not submit again; reconcile the order."});
    }
    const order=await liveOrderRow(uid,orderLinkId);
    res.set("Cache-Control","no-store").json({ok:true,order,message:"Bybit accepted the real Spot limit order. Acceptance is not a fill; check its status."});
  }catch(error){res.status(error.status||503).json({error:error.message||"Could not submit the real Bybit Spot order."});}
});
app.get("/api/customer/live/bybit/orders",customerAuth,async(req,res)=>{
  try{res.set("Cache-Control","no-store").json({orders:await liveOrderHistory(req.customer.id)});}
  catch(error){res.status(503).json({error:error.message||"Could not load live order history."});}
});
app.post("/api/customer/live/bybit/orders/:orderLinkId/refresh",customerAuth,async(req,res)=>{
  try{
    const row=await liveOrderRow(req.customer.id,req.params.orderLinkId);
    if(!row)return res.status(404).json({error:"Live order not found."});
    const credentials=await loadVaultCredentials(req.customer.id,"bybit",true);
    const remote=String(row.order_id).startsWith("pending_")
      ?await bybitLive.getOrderByLinkId(credentials,row.symbol,row.order_link_id)
      :await bybitLive.getOrder(credentials,row.symbol,row.order_id);
    if(remote)await updateLiveOrder(req.customer.id,row.order_link_id,{order_id:remote.orderId,status:String(remote.orderStatus||row.status),response:{environment:"mainnet",orderId:remote.orderId,orderStatus:remote.orderStatus,avgPrice:remote.avgPrice,cumExecQty:remote.cumExecQty,cumExecFee:remote.cumExecFee,updatedTime:remote.updatedTime}});
    res.set("Cache-Control","no-store").json({ok:true,order:await liveOrderRow(req.customer.id,row.order_link_id),remote,message:remote?"Order status reconciled from Bybit mainnet.":"Bybit has not returned the order yet; try again shortly."});
  }catch(error){res.status(error.status||503).json({error:error.message||"Could not refresh the live order."});}
});
app.post("/api/customer/live/bybit/orders/:orderLinkId/cancel",customerAuth,async(req,res)=>{
  try{
    const row=await liveOrderRow(req.customer.id,req.params.orderLinkId);
    if(!row)return res.status(404).json({error:"Live order not found."});
    if(String(row.order_id).startsWith("pending_"))return res.status(409).json({error:"Reconcile the order submission before requesting cancellation."});
    const credentials=await loadVaultCredentials(req.customer.id,"bybit",true);
    const result=await bybitLive.cancelOrder(credentials,row.symbol,row.order_id);
    await updateLiveOrder(req.customer.id,row.order_link_id,{status:"CancelRequested",response:{environment:"mainnet",orderId:row.order_id,cancelRequested:true}});
    res.set("Cache-Control","no-store").json({ok:true,result,message:"Cancellation request sent to Bybit. Refresh to confirm the final status."});
  }catch(error){res.status(error.status||503).json({error:error.message||"Could not cancel the live order."});}
});

// Isolated Bybit Testnet path. These endpoints can only reach api-testnet.bybit.com.
app.post("/api/customer/exchanges/bybit-testnet/connect",customerAuth,async(req,res)=>{
  if(!allowBybitVerification(req.customer.id)) return res.status(429).json({error:"Too many verification attempts. Wait 15 minutes and try again."});
  try{
    if(!vaultConfig()) return res.status(503).json({error:"Secure encryption is not configured. Nothing was saved."});
    const apiKey=typeof req.body?.apiKey==="string"?req.body.apiKey.trim():"";
    const secret=typeof req.body?.secret==="string"?req.body.secret.trim():"";
    if(apiKey.length<8||secret.length<8||apiKey.length>512||secret.length>512) return res.status(400).json({error:"Enter a valid Bybit Testnet API key and secret."});
    const verification=await bybitTestnet.verify({apiKey,secret});
    const saved=await vaultRequest("POST",req.customer.id,"bybit_testnet",encryptSecret({apiKey,secret,passphrase:null}),"verified",verification.verifiedAt);
    if(!saved.ok) return res.status(503).json({error:"Testnet key verified, but secure storage failed. Please retry."});
    res.set("Cache-Control","no-store").json({ok:true,exchange:"bybit_testnet",status:"verified",...verification,message:"Bybit Testnet API key verified and saved. Only simulated Testnet orders can be sent."});
  }catch(error){res.status(error.status||503).json({error:error.status===400?error.message:"Bybit Testnet verification is unavailable. Check the key and try again."});}
});

app.post("/api/customer/exchanges/bybit-testnet/verify",customerAuth,async(req,res)=>{
  if(!allowBybitVerification(req.customer.id)) return res.status(429).json({error:"Too many verification attempts. Wait 15 minutes and try again."});
  try{
    const credentials=await loadVaultCredentials(req.customer.id,"bybit_testnet");
    const verification=await bybitTestnet.verify(credentials);
    const saved=await vaultRequest("POST",req.customer.id,"bybit_testnet",encryptSecret(credentials),"verified",verification.verifiedAt);
    if(!saved.ok) throw new Error("Could not update the verified Testnet connection.");
    res.set("Cache-Control","no-store").json({ok:true,exchange:"bybit_testnet",status:"verified",...verification,message:"Saved Bybit Testnet key verified."});
  }catch(error){res.status(error.status||(/No saved/.test(error.message)?404:503)).json({error:error.status===400?error.message:error.message||"Could not verify Testnet key."});}
});

async function testnetOrderRow(userId,orderLinkId){
  const q=new URLSearchParams({select:"*",user_id:"eq."+userId,order_link_id:"eq."+orderLinkId,limit:"1"});
  const r=await fetch(SUPABASE_URL+"/rest/v1/customer_testnet_orders?"+q,{headers:{apikey:SUPABASE_SERVICE_ROLE_KEY,Authorization:"Bearer "+SUPABASE_SERVICE_ROLE_KEY,Accept:"application/json"},signal:AbortSignal.timeout(10000)});
  if(!r.ok) throw new Error("Could not retrieve Testnet order record.");
  const rows=await r.json();return rows[0]||null;
}
async function updateTestnetOrder(userId,orderLinkId,patch){
  const q=new URLSearchParams({user_id:"eq."+userId,order_link_id:"eq."+orderLinkId});
  const r=await fetch(SUPABASE_URL+"/rest/v1/customer_testnet_orders?"+q,{method:"PATCH",headers:{apikey:SUPABASE_SERVICE_ROLE_KEY,Authorization:"Bearer "+SUPABASE_SERVICE_ROLE_KEY,"Content-Type":"application/json",Prefer:"return=minimal"},body:JSON.stringify({...patch,updated_at:new Date().toISOString()}),signal:AbortSignal.timeout(10000)});
  if(!r.ok) throw new Error("Could not update Testnet order record.");
}
app.delete("/api/customer/exchanges/bybit-testnet",customerAuth,async(req,res)=>{
  try{
    const r=await vaultRequest("DELETE",req.customer.id,"bybit_testnet");
    if(!r.ok) throw new Error("Could not disconnect the Bybit Testnet key.");
    res.set("Cache-Control","no-store").json({ok:true,exchange:"bybit_testnet"});
  }catch(error){res.status(503).json({error:error.message||"Could not disconnect Testnet key."});}
});

app.post("/api/customer/testnet/bybit/order",customerAuth,async(req,res)=>{
  const uid=req.customer.id;
  try{
    if(!SUPABASE_URL||!SUPABASE_SERVICE_ROLE_KEY) return res.status(503).json({error:"Order history storage is not configured."});
    const symbol=String(req.body?.symbol||"").toUpperCase();
    const side=String(req.body?.side||"");
    const qty=Number(req.body?.qty),price=Number(req.body?.price);
    const requestId=String(req.body?.requestId||"").replace(/[^a-f0-9]/gi,"").slice(0,32).toLowerCase();
    if(!PAIRS.includes(symbol)) return res.status(400).json({error:"Choose one of the 60 configured USDT spot pairs."});
    if(!["Buy","Sell"].includes(side)) return res.status(400).json({error:"Choose Buy or Sell."});
    if(!Number.isFinite(qty)||qty<=0||qty>100000000||!Number.isFinite(price)||price<=0||price>1000000000) return res.status(400).json({error:"Enter a valid positive quantity and limit price."});
    if(qty*price>25) return res.status(400).json({error:"Testnet safety cap is 25 USDT notional per order."});
    if(!requestId||requestId.length<16) return res.status(400).json({error:"A valid order request ID is required."});
    const orderLinkId="icha"+requestId;
    const previous=await testnetOrderRow(uid,orderLinkId);
    if(previous){
      if(String(previous.order_id).startsWith("pending_")){
        const savedCredentials=await loadVaultCredentials(uid,"bybit_testnet",true);
        const remote=await bybitTestnet.getOrderByLinkId(savedCredentials,previous.symbol,previous.order_link_id);
        if(remote){
          await updateTestnetOrder(uid,orderLinkId,{order_id:remote.orderId,status:String(remote.orderStatus||"Submitted"),response:{environment:"testnet",orderId:remote.orderId,orderStatus:remote.orderStatus,avgPrice:remote.avgPrice,cumExecQty:remote.cumExecQty}});
          return res.set("Cache-Control","no-store").json({ok:true,duplicate:true,reconciled:true,order:await testnetOrderRow(uid,orderLinkId),message:"The previous Testnet submission was found and reconciled. No duplicate order was sent."});
        }
      }
      return res.set("Cache-Control","no-store").json({ok:true,duplicate:true,order:previous,message:"This request was already recorded; no duplicate order was sent. If it is still pending, refresh it shortly."});
    }
    const credentials=await loadVaultCredentials(uid,"bybit_testnet",true);
    await bybitTestnet.verify(credentials);
    const placeholder="pending_"+orderLinkId;
    const insert=await fetch(SUPABASE_URL+"/rest/v1/customer_testnet_orders",{
      method:"POST",headers:{apikey:SUPABASE_SERVICE_ROLE_KEY,Authorization:"Bearer "+SUPABASE_SERVICE_ROLE_KEY,"Content-Type":"application/json",Prefer:"return=representation"},
      body:JSON.stringify({user_id:uid,exchange:"bybit_testnet",order_id:placeholder,order_link_id:orderLinkId,symbol,side,order_type:"Limit",qty:String(qty),price:String(price),status:"Submitting",response:{environment:"testnet"}}),
      signal:AbortSignal.timeout(10000)
    });
    if(!insert.ok) throw new Error("Could not create the safe order record. No order was sent.");
    let result;
    try{
      result=await bybitTestnet.placeLimitOrder(credentials,{symbol,side,qty,price,orderLinkId});
    }catch(error){
      const knownRejected=Number.isFinite(error.bybitCode);
      await updateTestnetOrder(uid,orderLinkId,{status:knownRejected?"Rejected":"Unknown",response:{environment:"testnet",error:String(error.message||"Testnet order outcome is not yet known.").slice(0,300),bybitCode:knownRejected?error.bybitCode:null,reconciliationRequired:!knownRejected}});
      if(!knownRejected) return res.status(202).set("Cache-Control","no-store").json({ok:true,pendingReconciliation:true,orderLinkId,message:"The Testnet request timed out before its result was confirmed. Do not submit it again; use Refresh history to check whether Bybit accepted it."});
      throw error;
    }
    try{
      await updateTestnetOrder(uid,orderLinkId,{order_id:result.orderId,status:"Submitted",response:{environment:"testnet",orderId:result.orderId,orderLinkId:result.orderLinkId}});
    }catch(saveError){
      console.error("Testnet order accepted but local reconciliation is pending:",saveError.message||saveError);
      return res.status(202).set("Cache-Control","no-store").json({ok:true,pendingReconciliation:true,orderLinkId,message:"Bybit Testnet accepted the order, but the local history update is pending. Do not submit it again; refresh order history to reconcile."});
    }
    const order=await testnetOrderRow(uid,orderLinkId);
    res.set("Cache-Control","no-store").json({ok:true,order,message:"Order accepted by Bybit Testnet. Acceptance does not mean it has filled; refresh its status."});
  }catch(error){res.status(error.status||503).json({error:error.message||"Could not submit Testnet order."});}
});

app.get("/api/customer/testnet/bybit/orders",customerAuth,async(req,res)=>{
  try{
    const q=new URLSearchParams({select:"id,order_id,order_link_id,symbol,side,order_type,qty,price,status,response,created_at,updated_at",user_id:"eq."+req.customer.id,order:"created_at.desc",limit:"50"});
    const r=await fetch(SUPABASE_URL+"/rest/v1/customer_testnet_orders?"+q,{headers:{apikey:SUPABASE_SERVICE_ROLE_KEY,Authorization:"Bearer "+SUPABASE_SERVICE_ROLE_KEY,Accept:"application/json"},signal:AbortSignal.timeout(10000)});
    if(!r.ok) throw new Error("Could not load Testnet order history.");
    res.set("Cache-Control","no-store").json({orders:await r.json()});
  }catch(error){res.status(503).json({error:error.message||"Could not load Testnet order history."});}
});

app.post("/api/customer/testnet/bybit/orders/:orderLinkId/refresh",customerAuth,async(req,res)=>{
  try{
    const row=await testnetOrderRow(req.customer.id,req.params.orderLinkId);
    if(!row) return res.status(404).json({error:"Testnet order not found."});
    const credentials=await loadVaultCredentials(req.customer.id,"bybit_testnet",true);
    const remote=String(row.order_id).startsWith("pending_")
      ? await bybitTestnet.getOrderByLinkId(credentials,row.symbol,row.order_link_id)
      : await bybitTestnet.getOrder(credentials,row.symbol,row.order_id);
    if(remote) await updateTestnetOrder(req.customer.id,row.order_link_id,{order_id:remote.orderId,status:String(remote.orderStatus||row.status),response:{environment:"testnet",orderId:remote.orderId,orderStatus:remote.orderStatus,avgPrice:remote.avgPrice,cumExecQty:remote.cumExecQty,cumExecFee:remote.cumExecFee,updatedTime:remote.updatedTime}});
    res.set("Cache-Control","no-store").json({ok:true,order:await testnetOrderRow(req.customer.id,row.order_link_id),remote,message:remote?"Order status reconciled from Bybit Testnet.":"Bybit Testnet has not returned this order yet; try again shortly."});
  }catch(error){res.status(error.status||503).json({error:error.message||"Could not refresh Testnet order."});}
});

app.post("/api/customer/testnet/bybit/orders/:orderLinkId/cancel",customerAuth,async(req,res)=>{
  try{
    const row=await testnetOrderRow(req.customer.id,req.params.orderLinkId);
    if(!row) return res.status(404).json({error:"Testnet order not found."});
    if(String(row.order_id).startsWith("pending_")) return res.status(409).json({error:"Wait for order submission to finish before cancelling."});
    const credentials=await loadVaultCredentials(req.customer.id,"bybit_testnet",true);
    const result=await bybitTestnet.cancelOrder(credentials,row.symbol,row.order_id);
    await updateTestnetOrder(req.customer.id,row.order_link_id,{status:"CancelRequested",response:{environment:"testnet",orderId:row.order_id,cancelRequested:true}});
    res.set("Cache-Control","no-store").json({ok:true,result,message:"Cancel request sent to Bybit Testnet. Refresh the order to confirm its final status."});
  }catch(error){res.status(error.status||503).json({error:error.message||"Could not cancel Testnet order."});}
});


const multiLiveVerifyAttempts = new Map();
const multiLiveOrderLocks = new Set();
function allowMultiLiveVerify(userId) {
  const now=Date.now(),recent=(multiLiveVerifyAttempts.get(userId)||[]).filter(time=>now-time<15*60*1000);
  if(recent.length>=10) return false;
  recent.push(now); multiLiveVerifyAttempts.set(userId,recent); return true;
}
const MULTI_LIVE_EXCHANGES = new Set(["binance","okx","mexc","bitget"]);
function multiLiveSymbol(input) {
  const raw=String(input||"").trim().toUpperCase().replace(/\s/g,"");
  if(raw.includes("/")) return raw;
  if(raw.endsWith("USDT") && raw.length>4) return raw.slice(0,-4)+"/USDT";
  return raw;
}
function publicLiveOrder(order) {
  return {
    id:String(order.id||""),
    status:String(order.status||"unknown"),
    filled:Number(order.filled||0),
    remaining:Number(order.remaining||0),
    average:Number(order.average||0),
    cost:Number(order.cost||0),
    timestamp:order.timestamp||null
  };
}
app.post("/api/customer/exchanges/:exchange/connect",customerAuth,async(req,res)=>{
  const exchange=String(req.params.exchange||"").toLowerCase();
  if(!MULTI_LIVE_EXCHANGES.has(exchange)) return res.status(400).json({error:"Unsupported manual Spot exchange."});
  if(!allowMultiLiveVerify(req.customer.id)) return res.status(429).json({error:"Too many exchange verification attempts. Wait 15 minutes and try again."});
  try{
    if(!vaultConfig()) return res.status(503).json({error:"Secure encryption is not configured. The connection was not saved."});
    const credentials={
      apiKey:typeof req.body?.apiKey==="string"?req.body.apiKey.trim():"",
      secret:typeof req.body?.secret==="string"?req.body.secret.trim():"",
      passphrase:typeof req.body?.passphrase==="string"?req.body.passphrase.trim():""
    };
    if(credentials.apiKey.length<8||credentials.secret.length<8||credentials.apiKey.length>512||credentials.secret.length>512||
      ((exchange==="okx"||exchange==="bitget")&&(!credentials.passphrase||credentials.passphrase.length>256)))
      return res.status(400).json({error:(exchange==="okx"||exchange==="bitget")?"Enter a valid API key, secret and passphrase.":"Enter a valid API key and secret."});
    const verification=await multiLive.verify(exchange,credentials);
    const saved=await vaultRequest("POST",req.customer.id,exchange,encryptSecret(credentials),"verified",verification.verifiedAt);
    if(!saved.ok) return res.status(503).json({error:"The exchange account was reached, but ICHA could not safely save the encrypted credentials."});
    res.set("Cache-Control","no-store").json({ok:true,exchange,status:"verified",...verification,message:"API credentials and balance-read access verified. No test order was sent; Spot trading permission is not confirmed until the exchange accepts a real order."});
  }catch(error){res.status(error.status||503).json({error:error.message||"Could not verify this exchange connection."});}
});
app.post("/api/customer/exchanges/:exchange/verify",customerAuth,async(req,res)=>{
  const exchange=String(req.params.exchange||"").toLowerCase();
  if(!MULTI_LIVE_EXCHANGES.has(exchange)) return res.status(400).json({error:"Unsupported manual Spot exchange."});
  if(!allowMultiLiveVerify(req.customer.id)) return res.status(429).json({error:"Too many exchange verification attempts. Wait 15 minutes and try again."});
  try{
    const credentials=await loadVaultCredentials(req.customer.id,exchange);
    const verification=await multiLive.verify(exchange,credentials);
    const saved=await vaultRequest("POST",req.customer.id,exchange,encryptSecret(credentials),"verified",verification.verifiedAt);
    if(!saved.ok) throw new Error("Could not update the verified connection status.");
    res.set("Cache-Control","no-store").json({ok:true,exchange,status:"verified",...verification,message:"Saved credentials and account balance access verified again. No order was placed."});
  }catch(error){res.status(error.status||(/No saved/.test(error.message)?404:503)).json({error:error.message||"Could not verify saved exchange credentials."});}
});
app.get("/api/customer/live/:exchange/account",customerAuth,async(req,res)=>{
  const exchange=String(req.params.exchange||"").toLowerCase();
  if(!MULTI_LIVE_EXCHANGES.has(exchange)) return res.status(400).json({error:"Unsupported manual Spot exchange."});
  try{
    const credentials=await loadVaultCredentials(req.customer.id,exchange,true);
    const symbol=multiLiveSymbol(req.query.symbol||"BTCUSDT");
    const account=await multiLive.account(exchange,credentials,symbol);
    res.set("Cache-Control","no-store").json({ok:true,...account});
  }catch(error){res.status(error.status||503).json({error:error.message||"Could not load the live Spot account."});}
});
app.post("/api/customer/live/:exchange/orders",customerAuth,async(req,res)=>{
  const exchange=String(req.params.exchange||"").toLowerCase(),uid=req.customer.id;
  if(!MULTI_LIVE_EXCHANGES.has(exchange)) return res.status(400).json({error:"Unsupported manual Spot exchange."});
  const symbol=multiLiveSymbol(req.body?.symbol),side=String(req.body?.side||"");
  const qty=Number(req.body?.qty),price=Number(req.body?.price),requestId=String(req.body?.requestId||"");
  if(req.body?.confirmRealMoney!==true) return res.status(400).json({error:"Explicit real-money confirmation is required."});
  if(!/^[a-f0-9]{32}$/.test(requestId)) return res.status(400).json({error:"A valid unique order request ID is required."});
  if(!symbol||!["Buy","Sell"].includes(side)||!Number.isFinite(qty)||qty<=0||!Number.isFinite(price)||price<=0)
    return res.status(400).json({error:"Enter a valid Spot pair, side, quantity and limit price."});
  const notional=qty*price;
  if(!Number.isFinite(notional)||notional>25+1e-8) return res.status(400).json({error:"ICHA manual live-order limit is 25 USDT per order."});
  const orderLinkId="icha_"+requestId,lock=uid+":"+orderLinkId;
  if(multiLiveOrderLocks.has(lock)) return res.status(409).json({error:"This order request is already being processed. Refresh order history; do not submit it again."});
  multiLiveOrderLocks.add(lock);
  try{
    if(!SUPABASE_URL||!SUPABASE_SERVICE_ROLE_KEY) return res.status(503).json({error:"Live order history storage is not configured."});
    const previous=await liveOrderRow(uid,orderLinkId);
    if(previous) return res.set("Cache-Control","no-store").json({ok:true,duplicate:true,order:previous,message:"This request was already recorded. No duplicate order was sent."});
    const pendingQuery=new URLSearchParams({select:"order_id,order_link_id,status",user_id:"eq."+uid,exchange:"eq."+exchange,status:"in.(Submitting,Unknown,PendingReconciliation)",limit:"1"});
    const pendingResponse=await fetch(SUPABASE_URL+"/rest/v1/customer_live_orders?"+pendingQuery,{headers:{apikey:SUPABASE_SERVICE_ROLE_KEY,Authorization:"Bearer "+SUPABASE_SERVICE_ROLE_KEY,Accept:"application/json"},signal:AbortSignal.timeout(10000)});
    if(!pendingResponse.ok) throw new Error("Could not check for unresolved live orders. No new order was sent.");
    const unresolved=await pendingResponse.json();
    if(Array.isArray(unresolved)&&unresolved.length) return res.status(409).json({error:"An earlier order on this exchange has an unresolved submission. Check the exchange app and contact support to reconcile it before placing another order."});
    const credentials=await loadVaultCredentials(uid,exchange,true);
    const placeholder="pending_"+orderLinkId;
    await saveLiveOrderIntent(uid,{user_id:uid,exchange,order_id:placeholder,order_link_id:orderLinkId,symbol,side,order_type:"Limit",qty:String(qty),price:String(price),status:"Submitting",response:{environment:"mainnet",notionalUsdt:notional,maxOrderNotionalUsdt:25,maxAllocationPct:30}});
    let placed;
    try{
      placed=await multiLive.placeLimit(exchange,credentials,{symbol,side,qty,price,clientOrderId:requestId});
    }catch(error){
      const knownRejected=/AuthenticationError|PermissionDenied|InsufficientFunds|InvalidOrder|BadRequest|ArgumentsRequired|NotSupported/.test(String(error.name||""));
      await updateLiveOrder(uid,orderLinkId,{status:knownRejected?"Rejected":"Unknown",response:{environment:"mainnet",error:String(error.message||"Order outcome unknown").slice(0,300),reconciliationRequired:!knownRejected}});
      if(!knownRejected) return res.status(202).set("Cache-Control","no-store").json({ok:true,pendingReconciliation:true,orderLinkId,message:"The exchange response was not conclusive. Do not submit again. Check the exchange app and contact support before retrying."});
      throw Object.assign(error,{status:error.status||400});
    }
    try{
      await updateLiveOrder(uid,orderLinkId,{order_id:placed.id,status:placed.status||"open",response:{environment:"mainnet",orderId:placed.id,filled:placed.filled,remaining:placed.remaining,average:placed.average||null}});
    }catch(saveError){
      console.error("Manual exchange order accepted; local history update pending:",saveError.message||saveError);
      return res.status(202).set("Cache-Control","no-store").json({ok:true,pendingReconciliation:true,orderLinkId,message:"The exchange accepted the order but ICHA could not update its local history. Do not submit again; check the exchange app."});
    }
    res.set("Cache-Control","no-store").json({ok:true,order:await liveOrderRow(uid,orderLinkId),message:"The exchange accepted the manual Spot limit order. Acceptance is not a fill; check its status."});
  }catch(error){res.status(error.status||503).json({error:error.message||"Could not submit the manual Spot order."});}
  finally{multiLiveOrderLocks.delete(lock);}
});
app.get("/api/customer/live/:exchange/orders",customerAuth,async(req,res)=>{
  const exchange=String(req.params.exchange||"").toLowerCase();
  if(!MULTI_LIVE_EXCHANGES.has(exchange)) return res.status(400).json({error:"Unsupported manual Spot exchange."});
  try{
    const rows=await liveOrderHistory(req.customer.id,exchange);
    res.set("Cache-Control","no-store").json({orders:rows||[]});
  }catch(error){res.status(503).json({error:error.message||"Could not load exchange order history."});}
});
app.post("/api/customer/live/:exchange/orders/:orderLinkId/refresh",customerAuth,async(req,res)=>{
  const exchange=String(req.params.exchange||"").toLowerCase();
  if(!MULTI_LIVE_EXCHANGES.has(exchange)) return res.status(400).json({error:"Unsupported manual Spot exchange."});
  try{
    const row=await liveOrderRow(req.customer.id,req.params.orderLinkId);
    if(!row||row.exchange!==exchange) return res.status(404).json({error:"Live exchange order not found."});
    const credentials=await loadVaultCredentials(req.customer.id,exchange,true);
    const pending=String(row.order_id||"").startsWith("pending_");
    const remote=pending
      ?await multiLive.fetchOrderByClientId(exchange,credentials,String(row.order_link_id).replace(/^icha_/,""),row.symbol)
      :await multiLive.fetchOrder(exchange,credentials,row.order_id,row.symbol);
    if(remote) await updateLiveOrder(req.customer.id,row.order_link_id,{order_id:String(remote.id||row.order_id),status:String(remote.status||"open"),response:{environment:"mainnet",orderId:String(remote.id||row.order_id),clientOrderId:remote.clientOrderId||String(row.order_link_id).replace(/^icha_/,""),filled:Number(remote.filled||0),remaining:Number(remote.remaining||0),average:Number(remote.average||0),cost:Number(remote.cost||0),lastCheckedAt:new Date().toISOString()}});
    res.set("Cache-Control","no-store").json({ok:true,order:await liveOrderRow(req.customer.id,row.order_link_id),remote:remote?publicLiveOrder(remote):null,message:remote?(pending?"The previously uncertain order was found and reconciled.":"Order status refreshed from the exchange."):"No matching order was found yet. The request remains blocked to prevent a duplicate; check exchange order history and try Reconcile again."});
  }catch(error){res.status(error.status||503).json({error:error.message||"Could not refresh live exchange order."});}
});
app.post("/api/customer/live/:exchange/orders/:orderLinkId/cancel",customerAuth,async(req,res)=>{
  const exchange=String(req.params.exchange||"").toLowerCase();
  if(!MULTI_LIVE_EXCHANGES.has(exchange)) return res.status(400).json({error:"Unsupported manual Spot exchange."});
  try{
    const row=await liveOrderRow(req.customer.id,req.params.orderLinkId);
    if(!row||row.exchange!==exchange) return res.status(404).json({error:"Live exchange order not found."});
    const credentials=await loadVaultCredentials(req.customer.id,exchange,true);
    if(String(row.order_id||"").startsWith("pending_")){
      const remote=await multiLive.fetchOrderByClientId(exchange,credentials,String(row.order_link_id).replace(/^icha_/,""),row.symbol);
      if(!remote?.id) return res.status(409).json({error:"The order is still not confirmed by the exchange. It remains blocked; check exchange order history before retrying."});
      await updateLiveOrder(req.customer.id,row.order_link_id,{order_id:String(remote.id),status:String(remote.status||"open"),response:{environment:"mainnet",orderId:String(remote.id),clientOrderId:remote.clientOrderId||String(row.order_link_id).replace(/^icha_/,"")}});
      row.order_id=String(remote.id);
    }
    const result=await multiLive.cancelOrder(exchange,credentials,row.order_id,row.symbol);
    await updateLiveOrder(req.customer.id,row.order_link_id,{status:"CancelRequested",response:{environment:"mainnet",orderId:row.order_id,cancelRequestedAt:new Date().toISOString()}});
    res.set("Cache-Control","no-store").json({ok:true,result:publicLiveOrder(result||{}),message:"Cancellation request sent. Refresh the order to confirm its final status."});
  }catch(error){res.status(error.status||503).json({error:error.message||"Could not cancel the live exchange order."});}
});

app.post("/api/customer/exchanges/:exchange",customerAuth,async(req,res)=>{
  try {
    const exchange=req.params.exchange.toLowerCase();
    if(!CUSTOMER_EXCHANGES.has(exchange)) return res.status(400).json({error:"Unsupported exchange."});
    if(!vaultConfig()) return res.status(503).json({error:"Secure encryption vault is not configured yet."});
    const {apiKey,secret,passphrase}=req.body||{};
    if(typeof apiKey!=="string"||typeof secret!=="string"||apiKey.length<8||secret.length<8||apiKey.length>512||secret.length>512||((exchange==="okx")&&(!passphrase||typeof passphrase!=="string"||passphrase.length>256))) return res.status(400).json({error:exchange==="okx"?"Enter API key, secret and OKX passphrase.":"Enter a valid API key and secret."});
    const encrypted=encryptSecret({apiKey,secret,passphrase:passphrase||null});
    const r=await vaultRequest("POST",req.customer.id,exchange,encrypted);
    if(!r.ok) throw new Error("Supabase did not save the encrypted connection.");
    res.set("Cache-Control","no-store").json({ok:true,exchange,status:"saved",message:"Encrypted API credentials saved. Account verification is not yet enabled."});
  } catch(e){res.status(503).json({error:e.message||"Could not save exchange connection."});}
});
app.delete("/api/customer/exchanges/:exchange",customerAuth,async(req,res)=>{
  try {
    const exchange=req.params.exchange.toLowerCase();
    if(!CUSTOMER_EXCHANGES.has(exchange)) return res.status(400).json({error:"Unsupported exchange."});
    const r=await vaultRequest("DELETE",req.customer.id,exchange);
    if(!r.ok) throw new Error("Could not remove exchange connection.");
    res.set("Cache-Control","no-store").json({ok:true,exchange});
  } catch(e){res.status(503).json({error:e.message});}
});

app.get("*",(_req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));
restorePaperAccount().finally(()=>{app.listen(PORT,()=>console.log("ICHA Crypto Scanner listening on "+PORT));setTimeout(()=>ensureAutomaticPaperAccount(),1500);});
