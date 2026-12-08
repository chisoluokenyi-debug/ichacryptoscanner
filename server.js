const express = require("express");
const path = require("path");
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

const exchangeQueues = { Bybit: Promise.resolve(), OKX: Promise.resolve(), MEXC: Promise.resolve() };
const exchangeLastRequestAt = { Bybit: 0, OKX: 0, MEXC: 0 };
const exchangeBlockedUntil = { Bybit: 0, OKX: 0, MEXC: 0 };
async function throttledExchangeFetch(exchange, url, minGapMs = 300) {
  const task = exchangeQueues[exchange].then(async () => {
    const remaining = exchangeBlockedUntil[exchange] - Date.now();
    if (remaining > 0) throw new Error(exchange + " cooling down after rate limit; retry in about " + Math.ceil(remaining / 1000) + " seconds");
    const gap = minGapMs - (Date.now() - exchangeLastRequestAt[exchange]);
    if (gap > 0) await wait(gap);
    exchangeLastRequestAt[exchange] = Date.now();
    try {
      return await fetchJson(url);
    } catch (error) {
      const message = String(error.message || error);
      if (/HTTP 429|rate limit|too many requests/i.test(message)) exchangeBlockedUntil[exchange] = Date.now() + 60 * 1000;
      throw error;
    }
  });
  exchangeQueues[exchange] = task.catch(() => {});
  return task;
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
let symbolDirectoryUpdatedAt = 0;
let symbolDirectoryPromise = null;
async function refreshSymbolDirectories() {
  if (Date.now() - symbolDirectoryUpdatedAt < SYMBOL_CACHE_TTL_MS && (bybitSpotSymbols.size || okxSpotSymbols.size || mexcSpotSymbols.size)) return;
  if (symbolDirectoryPromise) return symbolDirectoryPromise;
  symbolDirectoryPromise = (async () => {
    const [bybitResult, okxResult, mexcResult] = await Promise.allSettled([
      throttledExchangeFetch("Bybit", "https://api.bybit.com/v5/market/instruments-info?category=spot&limit=1000", 300),
      throttledExchangeFetch("OKX", "https://www.okx.com/api/v5/public/instruments?instType=SPOT", 300),
      throttledExchangeFetch("MEXC", "https://api.mexc.com/api/v3/exchangeInfo", 300)
    ]);
    if (bybitResult.status === "fulfilled" && bybitResult.value.retCode === 0 && Array.isArray(bybitResult.value.result?.list))
      bybitSpotSymbols = new Set(bybitResult.value.result.list.filter(x => x.status === "Trading" && x.quoteCoin === "USDT").map(x => x.symbol));
    if (okxResult.status === "fulfilled" && okxResult.value.code === "0" && Array.isArray(okxResult.value.data))
      okxSpotSymbols = new Set(okxResult.value.data.filter(x => x.state === "live" && x.quoteCcy === "USDT").map(x => String(x.instId || "").replace(/-/g, "")));
    if (mexcResult.status === "fulfilled" && Array.isArray(mexcResult.value.symbols))
      mexcSpotSymbols = new Set(mexcResult.value.symbols.filter(x => x.quoteAsset === "USDT" && (x.status === "1" || x.status === 1 || x.status === "ENABLED" || x.isSpotTradingAllowed === true)).map(x => String(x.symbol || "").toUpperCase()));
    symbolDirectoryUpdatedAt = Date.now();
    if (!bybitSpotSymbols.size && !okxSpotSymbols.size && !mexcSpotSymbols.size) throw new Error("Bybit, OKX and MEXC spot symbol directories are unavailable.");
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
const EXCHANGE_NAMES = ["Binance","Bybit","OKX","MEXC"];
const EXCHANGES = [binance, bybit, okx, mexc];
const MIN_NET_PROFIT_USDT = 1; // Public scanner display threshold after both trading fees.
const PAPER_MIN_NET_PROFIT_USDT = 1.25; // Paper-only estimated net threshold; never a guarantee.
const PAPER_MIN_START_CAPITAL_USDT = 50;
const PAPER_MAX_START_CAPITAL_USDT = 1000000000; // Numeric safety bound; no practical customer-facing cap.
const PAPER_DAILY_LOSS_LIMIT_USDT = 2; // Virtual account mark-to-market daily stop.
const PAPER_DAILY_TIME_ZONE = "Africa/Lagos";
const PAPER_MAX_SPREAD_PCT = 0.20;
const PAPER_MAX_BTC_MOVE_PCT = 0.50;
const PAPER_SLIPPAGE_RESERVE_PCT_PER_SIDE = 0.10;
const PAPER_BUILD_VERSION = "2026-12-07-mexc-paper-v1";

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

app.get("/api/health", (_req,res) => res.set("Cache-Control","no-store, no-cache, must-revalidate").json({ok:true,app:"ICHA Crypto Scanner",mode:"read-only",buildVersion:PAPER_BUILD_VERSION,minimumNetProfitUsdt:MIN_NET_PROFIT_USDT,paperMinimumNetProfitUsdt:PAPER_MIN_NET_PROFIT_USDT,paperDailyLossLimitUsdt:PAPER_DAILY_LOSS_LIMIT_USDT,paperLossStopMethod:"mark-to-market virtual equity using fresh BTCUSDT bids after estimated sell fees",pairs:PAIRS.length,binanceWebSocketConnected:binanceWsConnected,binanceWebSocketBooks:binanceBooks.size,binanceWebSocketLastMessageAt:binanceWsLastMessageAt?new Date(binanceWsLastMessageAt).toISOString():null,binanceWebSocketStaleAfterMs:BINANCE_WS_STALE_MS}));
app.get("/api/pairs", (_req,res) => res.json({count:PAIRS.length,pairs:PAIRS}));
app.get("/api/scan", async (req,res) => {
  const cfg=validate(req,res); if(!cfg)return;
  const symbol=String(req.query.symbol||"BTCUSDT").trim().toUpperCase();
  if(!/^[A-Z0-9]{2,15}USDT$/.test(symbol)) return res.status(400).json({error:"Use a USDT spot pair such as BTCUSDT or ETHUSDT."});
  const result=await scanSymbol(symbol,cfg.budget,cfg.feeRate);
  const markets=result.markets;
  const opp=result.best && result.best.net >= MIN_NET_PROFIT_USDT ? [result.best] : [];
  res.set("Cache-Control","no-store");
  res.json({symbol,budget:cfg.budget,feePercentPerSide:cfg.fee,checkedAt:new Date().toISOString(),markets,opportunities:opp,errors:result.errors.map(e=>e.exchange+": "+e.message),notice:"Read-only estimate using visible order-book depth. Fees applied on both sides. Assumes funds and inventory already exist on both exchanges. Excludes withdrawal/network fees, taxes, latency, slippage beyond sampled depth and price movement. No trades are placed."});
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
      body:JSON.stringify({id:"primary",state:{account:paperAccount},updated_at:new Date().toISOString()})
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
    if (account && account.cash && account.coin && Array.isArray(account.trades)) {
      paperAccount = account;
      paperLedgerLastSavedAt = rows[0].updated_at || null;
      console.log("Restored paper account and "+account.trades.length+" recorded trade(s) from Supabase.");
      return {ok:true,configured:true,restored:true,trades:account.trades.length};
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
  const risk = paperAccount.dailyRisk;
  const dailyPnl = equity - risk.startingEquity;
  if (dailyPnl <= -PAPER_DAILY_LOSS_LIMIT_USDT && !risk.stopped) {
    risk.stopped = true;
    risk.stoppedAt = new Date().toISOString();
  }
  return {ok:!risk.stopped,equity,dailyPnl,stopped:risk.stopped,
    reason:risk.stopped ? "The $2 daily mark-to-market loss stop is active until the next Nigeria day (WAT)." : null};
}
function paperRiskStatus() {
  const risk = paperAccount?.dailyRisk;
  const dailyPnl = risk ? Number(risk.lastEquity) - Number(risk.startingEquity) : null;
  return {dailyDateLocal:risk?.dateLocal || null,dailyTimeZone:PAPER_DAILY_TIME_ZONE,dailyStartingEquity:risk?.startingEquity ?? null,
    dailyEquity:risk?.lastEquity ?? null,dailyMarkToMarketPnl:Number.isFinite(dailyPnl)?dailyPnl:null,
    dailyRiskUpdatedAt:risk?.updatedAt || null,dailyLossLimitUsdt:PAPER_DAILY_LOSS_LIMIT_USDT,
    dailyLossLimitReached:!!risk?.stopped,dailyLossStopActive:!!risk?.stopped,
    paperExecutionMinNetProfitUsdt:PAPER_MIN_NET_PROFIT_USDT,
    maxPaperSpreadPct:PAPER_MAX_SPREAD_PCT,maxBtcMovePctBetweenScans:PAPER_MAX_BTC_MOVE_PCT,
    slippageReservePerSidePct:PAPER_SLIPPAGE_RESERVE_PCT_PER_SIDE,
    riskStopMethod:"mark-to-market virtual equity using fresh BTCUSDT bids after estimated sell fees"};
}
function paperSnapshot() {
  if (!paperAccount) return {initialized:false,message:"Choose any starting amount of at least $50 USDT, then start your paper test.",...paperRiskStatus()};
  return {...paperRiskStatus(),initialized:true,mode:"PAPER ONLY",symbol:paperAccount.symbol,
    exchanges:paperAccount.activeExchanges || [],cash:paperAccount.cash,coin:paperAccount.coin,
    initialCapital:paperAccount.initialCapital,realizedPnl:paperAccount.realizedPnl,
    trades:paperAccount.trades,startedAt:paperAccount.startedAt,
    persistenceEnabled:paperLedgerReady,
    persistence:paperLedgerStatus(),
    note:paperLedgerReady ? "Virtual balances only. Latest paper account state is saved to Supabase." : "Virtual balances only. Durable ledger is not confirmed; do not rely on this account surviving a service restart."};
}
let paperMarkRefreshAt = 0;
let paperMarkRefreshPromise = null;
async function refreshPaperMarkToMarket() {
  if (!paperAccount) return { ok: false, reason: "Paper account is not initialized." };
  if (paperMarkRefreshPromise) return paperMarkRefreshPromise;
  if (Date.now() - paperMarkRefreshAt < 10000) return { ok: true, cached: true };
  paperMarkRefreshPromise = (async () => {
    const { markets, errors } = await getPaperMarkets("BTCUSDT");
    const risk = updatePaperRisk(markets);
    paperMarkRefreshAt = Date.now();
    const saved=await persistPaperAccount();
    return { ...risk, persistence:saved, errors };
  })().finally(() => { paperMarkRefreshPromise = null; });
  return paperMarkRefreshPromise;
}
app.get("/api/paper/ledger",(_req,res)=>res.set("Cache-Control","no-store").json(paperLedgerStatus()));
app.get("/api/paper/state", requirePaperAdmin, async (_req,res) => {
  const refresh = await refreshPaperMarkToMarket().catch(error => ({ ok:false, reason:error.message || "Quote refresh failed." }));
  const snapshot = paperSnapshot();
  snapshot.dailyMarkToMarketStale = !!paperAccount && !refresh.ok;
  snapshot.dailyMarkToMarketQuoteAt = paperAccount?.dailyRisk?.updatedAt || null;
  snapshot.dailyMarkToMarketRefreshError = refresh.ok ? null : (refresh.reason || refresh.errors?.join("; ") || "Fresh quotes unavailable.");
  res.set("Cache-Control","no-store").json(snapshot);
});

let paperExecutionBusy = false;
app.post("/api/paper/reset", requirePaperAdmin, async (req,res) => {
  try {
    if(paperExecutionBusy)return res.status(409).json({error:"Stop automatic mode and wait for any paper execution to finish before resetting."});
    paperExecutionBusy=true;
    const fee=Number(req.body?.feePercentPerSide ?? 0.1);
    const capital=Number(req.body?.initialCapital ?? PAPER_MIN_START_CAPITAL_USDT);
    if(!Number.isFinite(capital)||capital<PAPER_MIN_START_CAPITAL_USDT||capital>PAPER_MAX_START_CAPITAL_USDT)return res.status(400).json({error:"Starting paper capital must be at least $50 USDT. Enter a valid amount."});
    if(!Number.isFinite(fee)||fee<0||fee>2)return res.status(400).json({error:"Fee must be between 0 and 2 percent per side."});
    const {markets,errors}=await getPaperMarkets("BTCUSDT");
    if(markets.length<2)return res.status(503).json({error:"At least two fresh exchange order books are required to start.",details:errors});
    const perSide=capital/(markets.length*2),cash={},coin={};
    for(const m of markets){cash[m.exchange]=perSide;coin[m.exchange]=perSide/((m.bid+m.ask)/2);}
    paperAccount={symbol:"BTCUSDT",cash,coin,initialCapital:capital,realizedPnl:0,trades:[],startedAt:new Date().toISOString(),feePercentPerSide:fee,activeExchanges:markets.map(m=>m.exchange),dailyRisk:null};
    const risk=updatePaperRisk(markets);
    if(!risk.ok)return res.status(503).json({error:risk.reason || "Could not initialize a fresh risk baseline.",details:errors});
    paperAuto.enabled=false;
    const saved=await persistPaperAccount();
    const snapshot=paperSnapshot();
    res.set("Cache-Control","no-store");
    if(!saved.ok) return res.status(503).json({error:"Paper account was initialized in memory but Supabase did not confirm saving it. Check ledger settings before relying on persistence.",details:saved.error,account:snapshot});
    res.json({...snapshot,saveConfirmed:true});
  } catch(e){res.status(500).json({error:e.message||"Could not initialize paper account."});}
  finally { paperExecutionBusy=false; }
});
app.post("/api/paper/trade", requirePaperAdmin, async (req,res) => {
  try {
    if(!paperAccount)return res.status(409).json({error:"Start a new paper test first."});
    const budget=Number(req.body?.budget),fee=Number(req.body?.feePercentPerSide ?? paperAccount.feePercentPerSide);
    if(!Number.isFinite(budget)||budget<1||budget>25)return res.status(400).json({error:"Paper trade size must be between 1 and 25 USDT."});
    if(!Number.isFinite(fee)||fee<0||fee>2)return res.status(400).json({error:"Fee must be between 0 and 2 percent per side."});
    if(paperExecutionBusy)return res.status(409).json({error:"Another paper execution is in progress. Try again after it finishes."});
    paperExecutionBusy=true;
    const beforeTrade=structuredClone(paperAccount);
    const {markets,errors}=await getPaperMarkets("BTCUSDT");
    paperAccount.feePercentPerSide=fee;
    const risk=updatePaperRisk(markets);
    if(!risk.ok)return res.status(409).json({error:risk.reason || "Paper trading paused: fresh market risk check unavailable.",details:errors,risk:paperRiskStatus()});
    const routes=[];
    for(const buy of markets)for(const sell of markets){
      if(buy.exchange===sell.exchange)continue;
      if(marketSpreadPct(buy)>PAPER_MAX_SPREAD_PCT || marketSpreadPct(sell)>PAPER_MAX_SPREAD_PCT)continue;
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
    if(!best||best.netAfterReserve<PAPER_MIN_NET_PROFIT_USDT)return res.status(409).json({error:"No simulated route clears the $1.25 paper net threshold after fees and the slippage reserve.",details:errors,minimumNetProfitUsdt:PAPER_MIN_NET_PROFIT_USDT,slippageReservePerSidePct:PAPER_SLIPPAGE_RESERVE_PCT_PER_SIDE});
    const {buy,sell,bought,sold,buyFee,sellFee,pnl}=best,quantity=bought.base;
    paperAccount.cash[buy.exchange]-=bought.quote+buyFee;
    paperAccount.coin[buy.exchange]=(paperAccount.coin[buy.exchange]||0)+quantity;
    paperAccount.coin[sell.exchange]-=quantity;
    paperAccount.cash[sell.exchange]=(paperAccount.cash[sell.exchange]||0)+sold.quote-sellFee;
    paperAccount.realizedPnl+=pnl;
    const trade={id:paperAccount.trades.length+1,at:new Date().toISOString(),symbol:"BTCUSDT",buy:buy.exchange,sell:sell.exchange,quantity,buyAverage:bought.quote/quantity,sellAverage:sold.quote/quantity,buyFee,sellFee,netPnl:pnl,netPercent:pnl/bought.quote*100};
    paperAccount.trades.unshift(trade);paperAccount.feePercentPerSide=fee;
    const afterRisk=updatePaperRisk(markets);
    if(!afterRisk.ok)paperAuto.enabled=false;
    const saved=await persistPaperAccount();
    if(!saved.ok){paperAccount=beforeTrade;return res.status(503).json({error:"Simulated trade was rolled back because Supabase did not confirm saving it.",details:saved.error});}
    res.set("Cache-Control","no-store").json({trade,account:paperSnapshot(),risk:paperRiskStatus(),ledger:paperLedgerStatus(),warning:"Simulation only. Assumes immediate fills at sampled depth; real orders can slip, partially fill or fail.",routesTested:routes.length});
  }catch(e){res.status(500).json({error:e.message||"Paper trade simulation failed."});}
  finally { paperExecutionBusy=false; }
});


const AUTO_SCAN_INTERVAL_MS = 5 * 60 * 1000;
let paperAuto = { enabled:false, running:false, lastScanAt:null, lastTrade:null, lastError:null, scans:0, opportunities:[], lastBtcMidByExchange:{} };
async function executeAutoPaperBTC(markets) {
  if(!paperAccount)return {skipped:"Paper account is not initialized."};
  const risk=updatePaperRisk(markets);
  if(!risk.ok){if(risk.stopped)paperAuto.enabled=false;return {skipped:risk.reason||"Fresh market risk check unavailable."};}
  const routes=[],fee=paperAccount.feePercentPerSide;
  for(const buy of markets)for(const sell of markets){
    if(buy.exchange===sell.exchange)continue;
    if(marketSpreadPct(buy)>PAPER_MAX_SPREAD_PCT || marketSpreadPct(sell)>PAPER_MAX_SPREAD_PCT)continue;
    const spend=Math.min(5,(paperAccount.cash[buy.exchange]||0)/(1+fee/100));
    const availableCoin=paperAccount.coin[sell.exchange]||0;
    if(spend<=0||availableCoin<=0)continue;
    const bought=depthQuote(buy.asks,spend);
    if(!bought.filled||bought.base<=0||bought.base>availableCoin)continue;
    const sold=depthSell(sell.bids,bought.base);
    if(!sold.filled)continue;
    const buyFee=bought.quote*fee/100,sellFee=sold.quote*fee/100,pnl=sold.quote-sellFee-bought.quote-buyFee;
    const slippageReserve=(bought.quote+sold.quote)*(PAPER_SLIPPAGE_RESERVE_PCT_PER_SIDE/100);
    const netAfterReserve=pnl-slippageReserve;
    routes.push({buy,sell,bought,sold,buyFee,sellFee,pnl,slippageReserve,netAfterReserve});
  }
  routes.sort((a,b)=>b.netAfterReserve-a.netAfterReserve);
  const best=routes[0];
  if(!best||best.netAfterReserve<PAPER_MIN_NET_PROFIT_USDT)return {skipped:"No fully fillable BTC route clears the $1.25 paper net threshold after fees and slippage reserve.",minimumNetProfitUsdt:PAPER_MIN_NET_PROFIT_USDT,slippageReservePerSidePct:PAPER_SLIPPAGE_RESERVE_PCT_PER_SIDE};
  const beforeTrade=structuredClone(paperAccount);
  const {buy,sell,bought,sold,buyFee,sellFee,pnl}=best,quantity=bought.base;
  paperAccount.cash[buy.exchange]-=bought.quote+buyFee;
  paperAccount.coin[buy.exchange]=(paperAccount.coin[buy.exchange]||0)+quantity;
  paperAccount.coin[sell.exchange]-=quantity;
  paperAccount.cash[sell.exchange]=(paperAccount.cash[sell.exchange]||0)+sold.quote-sellFee;
  paperAccount.realizedPnl+=pnl;
  const trade={id:paperAccount.trades.length+1,at:new Date().toISOString(),symbol:"BTCUSDT",buy:buy.exchange,sell:sell.exchange,quantity,buyAverage:bought.quote/quantity,sellAverage:sold.quote/quantity,buyFee,sellFee,netPnl:pnl,netPercent:pnl/bought.quote*100,automatic:true};
  paperAccount.trades.unshift(trade);paperAuto.lastTrade=trade;
  const afterRisk=updatePaperRisk(markets);
  if(!afterRisk.ok)paperAuto.enabled=false;
  const saved=await persistPaperAccount();
  if(!saved.ok){paperAccount=beforeTrade;paperAuto.lastTrade=null;paperAuto.enabled=false;return {skipped:"Automatic paper trade was rolled back because Supabase did not confirm saving it: "+saved.error};}
  return {trade,risk:paperRiskStatus(),ledger:paperLedgerStatus()};
}
async function runAutomaticCycle() {
  if(!paperAuto.enabled||paperAuto.running||paperExecutionBusy)return;
  paperAuto.running=true;
  paperExecutionBusy=true;
  paperAuto.lastScanAt=new Date().toISOString();paperAuto.scans++;
  try {
    if(!paperAccount){paperAuto.enabled=false;paperAuto.lastError="Paper account is not initialized.";return;}
    const {markets,errors}=await getPaperMarkets("BTCUSDT");
    const risk=updatePaperRisk(markets);
    if(!risk.ok){if(risk.stopped)paperAuto.enabled=false;paperAuto.lastError=risk.reason||"Fresh market risk check unavailable; no paper trade made.";return;}
    const spreads=markets.map(m=>({exchange:m.exchange,spread:marketSpreadPct(m),mid:(m.bid+m.ask)/2}));
    const wide=spreads.find(x=>!Number.isFinite(x.spread)||x.spread>PAPER_MAX_SPREAD_PCT);
    if(wide){paperAuto.lastError="Safety pause: "+wide.exchange+" BTC spread exceeds "+PAPER_MAX_SPREAD_PCT+"%.";return;}
    const previous=paperAuto.lastBtcMidByExchange||{};
    const volatile=spreads.find(x=>previous[x.exchange] && Math.abs((x.mid-previous[x.exchange])/previous[x.exchange])*100>PAPER_MAX_BTC_MOVE_PCT);
    paperAuto.lastBtcMidByExchange=Object.fromEntries(spreads.map(x=>[x.exchange,x.mid]));
    if(!Object.keys(previous).length){paperAuto.lastError="Safety check: collecting first BTC price baseline; no trade this cycle.";return;}
    if(volatile){paperAuto.lastError="Safety pause: "+volatile.exchange+" BTC moved more than "+PAPER_MAX_BTC_MOVE_PCT+"% since the previous scan.";return;}
    const results=await pool(PAIRS,4,s=>scanSymbol(s,5,(paperAccount?.feePercentPerSide??0.1)/100));
    paperAuto.opportunities=results.filter(r=>r.best).map(r=>r.best).sort((a,b)=>b.net-a.net).slice(0,10);
    const btc=results.find(r=>r.symbol==="BTCUSDT");
    if(btc?.best?.net>=MIN_NET_PROFIT_USDT){
      const outcome=await executeAutoPaperBTC(markets);
      paperAuto.lastError=outcome.skipped||null;
    }else paperAuto.lastError=null;
    if(!paperAuto.enabled&&paperAccount.dailyRisk?.stopped)paperAuto.lastError="Daily $2 mark-to-market paper loss stop reached; paused until next UTC day.";
    if(errors.length)console.warn("Paper risk quotes:",errors.join(" | "));
  }catch(e){paperAuto.lastError=e.message||"Automatic scan failed.";}
  finally{
    paperAuto.running=false;paperExecutionBusy=false;
    if(paperAccount){const saved=await persistPaperAccount();if(!saved.ok){paperAuto.enabled=false;paperAuto.lastError="Automatic mode paused: Supabase save failed. "+saved.error;}}
  }
}
let autoTimer=setInterval(()=>{if(paperAuto.enabled)runAutomaticCycle();},AUTO_SCAN_INTERVAL_MS);
autoTimer.unref?.();
// Automatic paper scanning is opt-in. Do not consume exchange API limits on every service restart.

app.get("/api/paper/auto/state",requirePaperAdmin,(_req,res)=>res.set("Cache-Control","no-store, no-cache, must-revalidate").json({...paperAuto,...paperRiskStatus(),buildVersion:PAPER_BUILD_VERSION,intervalSeconds:AUTO_SCAN_INTERVAL_MS/1000,mode:"PAPER ONLY",scope:"Scans all 60 supported USDT pairs across Binance, Bybit, OKX and MEXC; automatic paper execution is BTCUSDT only; requires at least $1.25 estimated net after fees and slippage reserve; rejects BTC books wider than 0.20%; pauses if BTC moves more than 0.50% between scans; $2 daily mark-to-market stop uses fresh sell bids after estimated fees; missing/stale risk quotes pause execution."}));
app.post("/api/paper/auto/start",requirePaperAdmin,async(req,res)=>{
  const capital=Number(req.body?.initialCapital ?? PAPER_MIN_START_CAPITAL_USDT);
  if(!Number.isFinite(capital)||capital<PAPER_MIN_START_CAPITAL_USDT||capital>PAPER_MAX_START_CAPITAL_USDT)return res.status(400).json({error:"Starting paper capital must be at least $50 USDT. Enter a valid amount."});
  const {markets,errors}=await getPaperMarkets("BTCUSDT");
  if(markets.length<2)return res.status(503).json({error:"Cannot start: fewer than two fresh exchange books are available.",details:errors});
  if(!paperAccount){
    const perSide=capital/(markets.length*2),cash={},coin={};
    for(const m of markets){cash[m.exchange]=perSide;coin[m.exchange]=perSide/((m.bid+m.ask)/2);}
    paperAccount={symbol:"BTCUSDT",cash,coin,initialCapital:capital,realizedPnl:0,trades:[],startedAt:new Date().toISOString(),feePercentPerSide:0.1,activeExchanges:markets.map(m=>m.exchange),dailyRisk:null};
  }
  const risk=updatePaperRisk(markets);
  if(!risk.ok)return res.status(409).json({error:risk.reason||"Cannot start until a fresh risk check succeeds.",details:errors,risk:paperRiskStatus()});
  const saved=await persistPaperAccount();
  if(!saved.ok) return res.status(503).json({error:"Automatic paper mode was not started because Supabase did not confirm saving the paper account.",details:saved.error,ledger:paperLedgerStatus()});
  paperAuto.enabled=true;paperAuto.lastError=null;
  runAutomaticCycle();
  res.set("Cache-Control","no-store").json({ok:true,...paperAuto,...paperRiskStatus(),ledger:paperLedgerStatus(),buildVersion:PAPER_BUILD_VERSION,intervalSeconds:AUTO_SCAN_INTERVAL_MS/1000});
});
app.post("/api/paper/auto/stop",requirePaperAdmin,(_req,res)=>{paperAuto.enabled=false;res.set("Cache-Control","no-store").json({ok:true,...paperAuto});});


/* Customer accounts and encrypted exchange-key vault. No trading endpoints. */
const crypto = require("crypto");
const CUSTOMER_EXCHANGES = new Set(["binance","bybit","okx","mexc"]);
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

// Create email/phone accounts as confirmed users so registration does not send OTP.
const registrationAttempts = new Map();
app.set("trust proxy", 1);
app.post("/api/customer/register", async (req, res) => {
  const now = Date.now();
  const ip = req.ip || "unknown";
  const previous = registrationAttempts.get(ip) || [];
  const recent = previous.filter(time => now - time < 15 * 60 * 1000);
  if (recent.length >= 5) return res.status(429).json({ error: "Too many registration attempts. Please wait 15 minutes and try again." });
  recent.push(now);
  registrationAttempts.set(ip, recent);
  if (registrationAttempts.size > 10000) {
    for (const [key, times] of registrationAttempts) {
      if (!times.some(time => now - time < 15 * 60 * 1000)) registrationAttempts.delete(key);
    }
  }
  const body = req.body || {};
  const identifier = typeof body.identifier === "string" ? body.identifier.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";
  const fullName = typeof body.fullName === "string" ? body.fullName.trim() : "";
  const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(identifier);
  const isPhone = /^\+[1-9]\d{7,14}$/.test(identifier);
  if ((!isEmail && !isPhone) || password.length < 8 || password.length > 128 || fullName.length < 2 || fullName.length > 120) {
    return res.status(400).json({ error: "Enter a valid email or international phone number, full name, and a password of 8–128 characters." });
  }
  const base = String(process.env.SUPABASE_URL || "").replace(/\/+$/, "");
  const serviceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!base || !serviceKey) return res.status(503).json({ error: "Account service is not configured. Please try again later." });
  try {
    const publishableKey = String(process.env.SUPABASE_PUBLISHABLE_KEY || "").trim();
    if (!publishableKey) return res.status(503).json({ error: "Account sign-in is not configured yet. Please contact support." });
    const user = isEmail ? { email: identifier.toLowerCase(), email_confirm: true } : { phone: identifier, phone_confirm: true };
    const response = await fetch(base + "/auth/v1/admin/users", {
      method: "POST",
      headers: { apikey: serviceKey, Authorization: "Bearer " + serviceKey, "Content-Type": "application/json" },
      body: JSON.stringify({ ...user, password, user_metadata: { full_name: fullName, name: fullName } })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = result.msg || result.message || result.error_description || result.error || result.code;
      if (/already|exists|registered|duplicate|user_already_exists/i.test(String(detail || ""))) {
        return res.status(409).json({ error: "An account already exists with this email or phone number. Choose Sign in and use your password." });
      }
      console.error("Customer registration failed:", response.status, detail || "Supabase Auth error");
      return res.status(response.status >= 500 ? 503 : 400).json({ error: "Could not create your account: " + String(detail || "check the email/phone and password settings").slice(0, 180) });
    }
    const loginResponse = await fetch(base + "/auth/v1/token?grant_type=password", {
      method: "POST",
      headers: { apikey: publishableKey, "Content-Type": "application/json" },
      body: JSON.stringify({ ...(isEmail ? { email: identifier.toLowerCase() } : { phone: identifier }), password })
    });
    const session = await loginResponse.json().catch(() => ({}));
    res.set("Cache-Control", "no-store");
    if (!loginResponse.ok || !session.access_token) {
      const loginDetail = session.msg || session.message || session.error_description || session.error || "sign-in needs to be completed";
      console.warn("Customer account created; automatic sign-in did not complete:", loginResponse.status, loginDetail);
      return res.status(201).json({ ok: true, accountCreated: true, session: null, message: "Account created. Please sign in." });
    }
    return res.status(201).json({ ok: true, accountCreated: true, session, message: "Account created and signed in." });
  } catch (error) {
    console.error("Customer registration error:", error.message || error);
    res.status(503).json({ error: "Account service is temporarily unavailable. Please try again." });
  }
});

async function customerAuth(req,res,next) {
  try {
    const token=(req.get("authorization")||"").replace(/^Bearer\s+/i,"").trim();
    if(!token) return res.status(401).json({error:"Sign in to continue."});
    const base=(process.env.SUPABASE_URL||"").replace(/\/$/,"");
    const service=process.env.SUPABASE_SERVICE_ROLE_KEY;
    if(!base||!service) return res.status(503).json({error:"Customer account service is not configured."});
    const response=await fetch(base+"/auth/v1/user",{headers:{apikey:service,Authorization:"Bearer "+token}});
    if(!response.ok) return res.status(401).json({error:"Your session is invalid or expired. Please sign in again."});
    const user=await response.json();
    if(!user.id) return res.status(401).json({error:"Unable to verify customer account."});
    req.customer={id:user.id,email:user.email};
    next();
  } catch(e) { res.status(503).json({error:"Customer authentication temporarily unavailable."}); }
}
async function vaultRequest(method, userId, exchangeId, encrypted) {
  const base=(process.env.SUPABASE_URL||"").replace(/\/$/,"");
  const key=process.env.SUPABASE_SERVICE_ROLE_KEY;
  const url=base+"/rest/v1/exchange_connections";
  const headers={apikey:key,Authorization:"Bearer "+key,"Content-Type":"application/json",Prefer:"return=minimal"};
  if(method==="DELETE") {
    const q=new URLSearchParams({user_id:"eq."+userId,exchange_id:"eq."+exchangeId});
    return fetch(url+"?"+q,{method,headers});
  }
  const body={user_id:userId,exchange_id:exchangeId,encrypted_credentials:encrypted,connection_status:"saved",updated_at:new Date().toISOString()};
  return fetch(url+"?on_conflict=user_id,exchange_id",{method:"POST",headers:{...headers,Prefer:"resolution=merge-duplicates,return=minimal"},body:JSON.stringify(body)});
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
restorePaperAccount().finally(()=>app.listen(PORT,()=>console.log("ICHA Crypto Scanner listening on "+PORT)));
