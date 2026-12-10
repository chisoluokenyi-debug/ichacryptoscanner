const crypto = require("crypto");

const MAINNET_BASE = "https://api.bybit.com";
const RECV_WINDOW = "5000";
const MAX_ORDER_NOTIONAL_USDT = 25;

async function request(credentials, method, path, params = {}) {
  const apiKey = String(credentials?.apiKey || "").trim();
  const secret = String(credentials?.secret || "").trim();
  if (!apiKey || !secret) throw new Error("The saved Bybit API credentials are incomplete.");

  const timestamp = String(Date.now());
  const query = method === "GET"
    ? new URLSearchParams(Object.entries(params).sort(([a],[b]) => a.localeCompare(b))).toString()
    : "";
  const body = method === "POST" ? JSON.stringify(params) : "";
  const payload = method === "GET" ? query : body;
  const signature = crypto.createHmac("sha256", secret)
    .update(timestamp + apiKey + RECV_WINDOW + payload).digest("hex");
  const response = await fetch(MAINNET_BASE + path + (query ? "?" + query : ""), {
    method,
    headers: {
      "X-BAPI-API-KEY": apiKey,
      "X-BAPI-SIGN": signature,
      "X-BAPI-SIGN-TYPE": "2",
      "X-BAPI-TIMESTAMP": timestamp,
      "X-BAPI-RECV-WINDOW": RECV_WINDOW,
      "Accept": "application/json",
      ...(method === "POST" ? { "Content-Type": "application/json" } : {})
    },
    ...(method === "POST" ? { body } : {}),
    cache: "no-store",
    signal: AbortSignal.timeout(12000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || Number(data.retCode) !== 0) {
    const error = new Error(data.retMsg || "Bybit mainnet request failed.");
    error.status = response.status >= 400 && response.status < 500 ? 400 : 503;
    error.bybitCode = Number.isFinite(Number(data.retCode)) ? Number(data.retCode) : null;
    throw error;
  }
  return data.result || {};
}

async function verify(credentials) {
  const result = await request(credentials, "GET", "/v5/user/query-api");
  const wallet = Array.isArray(result.permissions?.Wallet) ? result.permissions.Wallet : [];
  const unsafe = wallet.some(p => ["Withdraw", "AccountTransfer", "SubMemberTransfer", "SubMemberTransferList"].includes(p));
  if (unsafe) throw Object.assign(new Error("This API key has withdrawal or transfer permission. Remove it before connecting."), {status:400});
  const spot = Array.isArray(result.permissions?.Spot) ? result.permissions.Spot : [];
  if (Number(result.readOnly) === 1 || !spot.includes("SpotTrade")) {
    throw Object.assign(new Error("This Bybit key must be active and have SpotTrade permission. Keep withdrawals and transfers disabled."), {status:400});
  }
  return {
    accountType: Number(result.uta) === 1 ? "UNIFIED" : "BYBIT",
    readOnly: false,
    spotTradeEnabled: true,
    apiKeyLast4: String(credentials.apiKey).slice(-4),
    verifiedAt: new Date().toISOString()
  };
}

async function getBalance(credentials, coin = "USDT", accountType = "UNIFIED") {
  const result = await request(credentials, "GET", "/v5/account/wallet-balance", {
    accountType,
    coin
  });
  const account = Array.isArray(result.list) ? result.list[0] : null;
  const item = Array.isArray(account?.coin) ? account.coin.find(c => c.coin === coin) : null;
  if (!item) return {coin, walletBalance:0, locked:0, available:0};
  const walletBalance = Number(item.walletBalance || 0);
  const locked = Number(item.locked || 0);
  const reported = Number(item.availableToWithdraw || 0);
  const available = reported > 0 ? Math.min(reported, Math.max(0, walletBalance - locked)) : Math.max(0, walletBalance - locked);
  return {coin, walletBalance, locked, available};
}

async function getInstrument(credentials, symbol) {
  const url = new URL(MAINNET_BASE + "/v5/market/instruments-info");
  url.search = new URLSearchParams({category:"spot",symbol}).toString();
  const response = await fetch(url, {cache:"no-store",signal:AbortSignal.timeout(10000)});
  const data = await response.json().catch(() => ({}));
  if (!response.ok || Number(data.retCode) !== 0) throw Object.assign(new Error(data.retMsg || "Could not load Bybit Spot pair rules."), {status:503});
  const item = Array.isArray(data.result?.list) ? data.result.list[0] : null;
  if (!item || item.status !== "Trading") throw Object.assign(new Error("This Bybit Spot pair is not currently tradable."), {status:400});
  return {
    symbol:item.symbol,
    baseCoin:item.baseCoin,
    quoteCoin:item.quoteCoin,
    tickSize:Number(item.priceFilter?.tickSize),
    qtyStep:Number(item.lotSizeFilter?.qtyStep),
    minOrderQty:Number(item.lotSizeFilter?.minOrderQty),
    maxOrderQty:Number(item.lotSizeFilter?.maxOrderQty),
    minOrderAmt:Number(item.lotSizeFilter?.minOrderAmt || 0)
  };
}

function isStepAligned(value, step) {
  if (!(step > 0)) return false;
  const units = value / step;
  return Math.abs(units - Math.round(units)) < 1e-7;
}

async function placeLimitOrder(credentials, order) {
  return request(credentials, "POST", "/v5/order/create", {
    category: "spot",
    symbol: order.symbol,
    side: order.side,
    orderType: "Limit",
    qty: String(order.qty),
    price: String(order.price),
    timeInForce: "GTC",
    orderLinkId: order.orderLinkId,
    isLeverage: 0,
    orderFilter: "Order"
  });
}

async function getSpotAvailable(credentials, symbol, side) {
  if (!["Buy","Sell"].includes(side)) throw Object.assign(new Error("Invalid Spot side."), {status:400});
  const result = await request(credentials, "GET", "/v5/order/spot-borrow-check", {
    category:"spot", symbol, side
  });
  const available = side === "Buy"
    ? Number(result.spotMaxTradeAmount)
    : Number(result.spotMaxTradeQty);
  if (!Number.isFinite(available) || available < 0) {
    throw Object.assign(new Error("Bybit did not return a valid non-borrowed Spot available balance."), {status:503});
  }
  return {
    symbol, side, available,
    quoteAvailable:Number(result.spotMaxTradeAmount || 0),
    baseAvailable:Number(result.spotMaxTradeQty || 0)
  };
}

async function getOrder(credentials, symbol, orderId) {
  const realtime = await request(credentials, "GET", "/v5/order/realtime", {category:"spot",symbol,orderId});
  const active = Array.isArray(realtime.list) ? realtime.list[0] || null : null;
  if (active) return active;
  const history = await request(credentials, "GET", "/v5/order/history", {category:"spot",symbol,orderId,limit:"1"});
  return Array.isArray(history.list) ? history.list[0] || null : null;
}

async function getOrderByLinkId(credentials, symbol, orderLinkId) {
  const realtime = await request(credentials, "GET", "/v5/order/realtime", {category:"spot",symbol,orderLinkId});
  const active = Array.isArray(realtime.list) ? realtime.list[0] || null : null;
  if (active) return active;
  const history = await request(credentials, "GET", "/v5/order/history", {category:"spot",orderLinkId,symbol,limit:"1"});
  return Array.isArray(history.list) ? history.list[0] || null : null;
}

async function cancelOrder(credentials, symbol, orderId) {
  return request(credentials, "POST", "/v5/order/cancel", {category:"spot",symbol,orderId});
}

module.exports = {
  verify, getBalance, getSpotAvailable, getInstrument, isStepAligned, placeLimitOrder,
  getOrder, getOrderByLinkId, cancelOrder, MAX_ORDER_NOTIONAL_USDT
};
