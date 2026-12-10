const crypto = require("crypto");

const TESTNET_BASE = "https://api-testnet.bybit.com";
const RECV_WINDOW = "5000";

async function request(credentials, method, path, params = {}) {
  const apiKey = String(credentials?.apiKey || "").trim();
  const secret = String(credentials?.secret || "").trim();
  if (!apiKey || !secret) throw new Error("The saved Bybit Testnet credentials are incomplete.");

  const timestamp = String(Date.now());
  const query = method === "GET" ? new URLSearchParams(Object.entries(params).sort(([a],[b]) => a.localeCompare(b))).toString() : "";
  const body = method === "POST" ? JSON.stringify(params) : "";
  const payload = method === "GET" ? query : body;
  const signature = crypto.createHmac("sha256", secret)
    .update(timestamp + apiKey + RECV_WINDOW + payload).digest("hex");
  const url = TESTNET_BASE + path + (query ? "?" + query : "");
  const response = await fetch(url, {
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
    const error = new Error(data.retMsg || "Bybit Testnet request failed.");
    error.status = response.status >= 400 && response.status < 500 ? 400 : 503;
    error.bybitCode = Number(data.retCode);
    throw error;
  }
  return data.result || {};
}

async function verify(credentials) {
  const result = await request(credentials, "GET", "/v5/user/query-api");
  const wallet = Array.isArray(result.permissions?.Wallet) ? result.permissions.Wallet : [];
  const unsafe = wallet.some(p => ["Withdraw", "AccountTransfer", "SubMemberTransfer", "SubMemberTransferList"].includes(p));
  if (unsafe) {
    const error = new Error("This Testnet API key has withdrawal or transfer permissions. Remove them and create a safer key.");
    error.status = 400;
    throw error;
  }
  const spot = Array.isArray(result.permissions?.Spot) ? result.permissions.Spot : [];
  const spotTradeEnabled = spot.includes("SpotTrade");
  if (Number(result.readOnly) === 1 || !spotTradeEnabled) {
    const error = new Error("This Testnet API key must be active and have SpotTrade permission. Withdrawals and transfers must remain disabled.");
    error.status = 400;
    throw error;
  }
  return {
    accountType: Number(result.uta) === 1 ? "UNIFIED" : "BYBIT",
    readOnly: false,
    spotTradeEnabled,
    apiKeyLast4: String(credentials.apiKey).slice(-4),
    verifiedAt: new Date().toISOString()
  };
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

async function getOrder(credentials, symbol, orderId) {
  const result = await request(credentials, "GET", "/v5/order/realtime", {
    category: "spot",
    symbol,
    orderId
  });
  return Array.isArray(result.list) ? result.list[0] || null : null;
}

async function getOrderByLinkId(credentials, symbol, orderLinkId) {
  const result = await request(credentials, "GET", "/v5/order/realtime", {
    category: "spot",
    orderLinkId,
    symbol
  });
  return Array.isArray(result.list) ? result.list[0] || null : null;
}

async function cancelOrder(credentials, symbol, orderId) {
  return request(credentials, "POST", "/v5/order/cancel", {
    category: "spot",
    symbol,
    orderId
  });
}

module.exports = { verify, placeLimitOrder, getOrder, getOrderByLinkId, cancelOrder, TESTNET_BASE };
