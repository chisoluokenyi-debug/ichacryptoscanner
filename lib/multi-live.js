"use strict";

const ccxt = require("ccxt");

const EXCHANGES = Object.freeze({
  binance: "binance",
  okx: "okx",
  mexc: "mexc",
  bitget: "bitget"
});

function makeClient(exchangeId, credentials) {
  const id = EXCHANGES[String(exchangeId || "").toLowerCase()];
  if (!id) throw Object.assign(new Error("Unsupported manual Spot exchange."), { status: 400 });
  const apiKey = String(credentials?.apiKey || "").trim();
  const secret = String(credentials?.secret || "").trim();
  const password = String(credentials?.passphrase || "").trim();
  if (!apiKey || !secret) throw Object.assign(new Error("Saved API credentials are incomplete."), { status: 400 });
  if ((id === "okx" || id === "bitget") && !password)
    throw Object.assign(new Error("This exchange requires the API passphrase."), { status: 400 });
  const Exchange = ccxt[id];
  if (typeof Exchange !== "function") throw Object.assign(new Error("The exchange adapter is unavailable in the installed CCXT version."), { status: 503 });
  return new Exchange({
    apiKey,
    secret,
    ...(password ? { password } : {}),
    enableRateLimit: true,
    timeout: 15000,
    options: { defaultType: "spot", adjustForTimeDifference: true }
  });
}

async function verify(exchangeId, credentials) {
  const client = makeClient(exchangeId, credentials);
  try {
    if (!client.has?.fetchBalance || !client.has?.createOrder || !client.has?.cancelOrder || !client.has?.fetchTicker ||
        typeof client.fetchBalance !== "function" || typeof client.createOrder !== "function" ||
        typeof client.cancelOrder !== "function" || typeof client.fetchTicker !== "function" ||
        (!client.has?.fetchOrder && !client.has?.fetchOpenOrders))
      throw Object.assign(new Error("This exchange adapter does not expose the required Spot balance, ticker, order, cancellation and order-status methods."), { status: 503 });
    await client.loadMarkets();
    getSpotMarket(client, "BTC/USDT");
    const balance = await client.fetchBalance();
    return {
      exchange: exchangeId,
      status: "verified",
      apiKeyLast4: String(credentials.apiKey).slice(-4),
      adapterSupportsSpotOrders: true,
      balanceRead: true,
      marketCount: Object.keys(client.markets || {}).length,
      verifiedAt: new Date().toISOString(),
      // Withdrawal/transfer permissions are never used by this adapter. The
      // exchange must still be configured by the customer with those scopes off.
      withdrawalsUsedByIcha: false,
      hasUsdtBalance: Number(balance?.free?.USDT || 0) > 0
    };
  } finally {
    await closeClient(client);
  }
}

async function closeClient(client) {
  if (typeof client.close !== "function") return;
  try { await client.close(); } catch (_) {}
}

async function withClient(exchangeId, credentials, callback) {
  const client = makeClient(exchangeId, credentials);
  try {
    await client.loadMarkets();
    return await callback(client);
  } finally {
    await closeClient(client);
  }
}

function getSpotMarket(client, symbol) {
  const market = client.market(symbol);
  if (!market || market.active === false || market.spot !== true || market.quote !== "USDT")
    throw Object.assign(new Error("Only active USDT-quoted Spot markets are enabled for manual live orders on this exchange."), { status: 400 });
  return market;
}

async function account(exchangeId, credentials, symbol) {
  return withClient(exchangeId, credentials, async client => {
    const market = getSpotMarket(client, symbol);
    const balance = await client.fetchBalance();
    const base = market.base;
    const quote = market.quote;
    const baseFree = Math.max(0, Number(balance?.free?.[base] || 0));
    const quoteFree = Math.max(0, Number(balance?.free?.[quote] || 0));
    const ticker = await client.fetchTicker(market.symbol);
    return {
      exchange: exchangeId,
      environment: "mainnet",
      market: market.symbol,
      baseCoin: base,
      quoteCoin: quote,
      balances: {
        [base]: { available: baseFree, total: Number(balance?.total?.[base] || 0) },
        [quote]: { available: quoteFree, total: Number(balance?.total?.[quote] || 0) }
      },
      lastPrice: Number(ticker?.last || 0),
      limits: {
        minAmount: market.limits?.amount?.min ?? null,
        maxAmount: market.limits?.amount?.max ?? null,
        minCost: market.limits?.cost?.min ?? null,
        amountPrecision: market.precision?.amount ?? null,
        pricePrecision: market.precision?.price ?? null
      },
      maxOrderNotionalUsdt: 25,
      maxAllocationPct: 30,
      note: "Spot account balance only. No order has been placed."
    };
  });
}

function clientOrderParams(exchangeId, clientOrderId) {
  const id = String(clientOrderId || "");
  if (!/^[a-f0-9]{32}$/i.test(id)) throw Object.assign(new Error("A valid unique client order ID is required for safe submission."), { status: 400 });
  if (exchangeId === "binance") return { newClientOrderId: id };
  if (exchangeId === "okx") return { clOrdId: id };
  if (exchangeId === "mexc") return { newClientOrderId: id };
  if (exchangeId === "bitget") return { clientOid: id };
  throw Object.assign(new Error("Unsupported client order ID mapping."), { status: 400 });
}

async function placeLimit(exchangeId, credentials, order) {
  return withClient(exchangeId, credentials, async client => {
    const market = getSpotMarket(client, order.symbol);
    const balance = await client.fetchBalance();
    const baseFree = Math.max(0, Number(balance?.free?.[market.base] || 0));
    const quoteFree = Math.max(0, Number(balance?.free?.[market.quote] || 0));
    const qtyText = client.amountToPrecision(market.symbol, order.qty);
    const priceText = client.priceToPrecision(market.symbol, order.price);
    const qty = Number(qtyText), price = Number(priceText);
    if (!(qty > 0 && price > 0) || Math.abs(qty - order.qty) > Math.max(1e-12, order.qty * 1e-10) ||
        Math.abs(price - order.price) > Math.max(1e-10, order.price * 1e-10))
      throw Object.assign(new Error("Quantity or price does not match this exchange's required precision. Refresh the pair rules and enter valid increments."), { status: 400 });
    const notional = qty * price;
    if (notional > 25 + 1e-8)
      throw Object.assign(new Error("ICHA manual live-order limit is 25 USDT per order."), { status: 400 });
    if (market.limits?.amount?.min != null && qty < Number(market.limits.amount.min))
      throw Object.assign(new Error("Order quantity is below this market's minimum."), { status: 400 });
    if (market.limits?.amount?.max != null && qty > Number(market.limits.amount.max))
      throw Object.assign(new Error("Order quantity exceeds this market's maximum."), { status: 400 });
    if (market.limits?.cost?.min != null && notional < Number(market.limits.cost.min))
      throw Object.assign(new Error("Order value is below this market's minimum notional."), { status: 400 });
    if (market.limits?.cost?.max != null && notional > Number(market.limits.cost.max))
      throw Object.assign(new Error("Order value exceeds this market's maximum notional."), { status: 400 });
    const available = order.side === "Buy" ? quoteFree : baseFree;
    const required = order.side === "Buy" ? notional : qty;
    if (required > available * 0.30 + 1e-10)
      throw Object.assign(new Error("This order exceeds the 30% allocation limit for your available " + (order.side === "Buy" ? market.quote : market.base) + " balance."), { status: 400 });
    if (required > available + 1e-10)
      throw Object.assign(new Error("Insufficient available Spot balance. ICHA does not borrow or transfer funds."), { status: 400 });
    const result = await client.createOrder(market.symbol, "limit", order.side.toLowerCase(), qty, price, clientOrderParams(exchangeId, order.clientOrderId));
    return {
      id: String(result.id),
      clientOrderId: result.clientOrderId || null,
      symbol: market.symbol,
      side: order.side,
      type: "limit",
      amount: Number(result.amount ?? qty),
      price: Number(result.price ?? price),
      status: String(result.status || "open"),
      timestamp: result.timestamp || Date.now(),
      filled: Number(result.filled || 0),
      remaining: Number(result.remaining ?? Math.max(0, qty - Number(result.filled || 0))),
      cost: Number(result.cost || 0)
    };
  });
}

async function fetchOrder(exchangeId, credentials, orderId, symbol) {
  return withClient(exchangeId, credentials, async client => {
    const market = getSpotMarket(client, symbol);
    if (client.has?.fetchOrder) return client.fetchOrder(String(orderId), market.symbol);
    if (client.has?.fetchOpenOrders) {
      const open = await client.fetchOpenOrders(market.symbol);
      return open.find(item => String(item.id) === String(orderId)) || null;
    }
    throw Object.assign(new Error("This exchange does not expose order-status lookup through the installed adapter. Check the exchange app for final status."), { status: 503 });
  });
}

async function fetchOrderByClientId(exchangeId, credentials, clientOrderId, symbol) {
  return withClient(exchangeId, credentials, async client => {
    const market = getSpotMarket(client, symbol);
    const expected = String(clientOrderId || "");
    if (!/^[a-f0-9]{32}$/i.test(expected))
      throw Object.assign(new Error("The pending order has an invalid client order ID."), { status: 400 });
    const methods = ["fetchOpenOrders", "fetchClosedOrders", "fetchOrders"];
    const seen = new Set();
    for (const method of methods) {
      if (typeof client[method] !== "function" || client.has?.[method] === false) continue;
      try {
        const rows = await client[method](market.symbol, undefined, 100);
        for (const row of Array.isArray(rows) ? rows : []) {
          const info = row?.info || {};
          const ids = [
            row?.clientOrderId, info.clientOrderId, info.origClientOrderId,
            info.clOrdId, info.cl_ord_id, info.clientOid, info.client_oid
          ].filter(Boolean).map(String);
          if (ids.includes(expected) && row.id) {
            if (seen.has(String(row.id))) continue;
            seen.add(String(row.id));
            return row;
          }
        }
      } catch (_) {
        // One endpoint may be unsupported by a particular exchange; continue
        // trying the other unified order-history endpoints.
      }
    }
    return null;
  });
}

async function cancelOrder(exchangeId, credentials, orderId, symbol) {
  return withClient(exchangeId, credentials, async client => {
    const market = getSpotMarket(client, symbol);
    if (!client.has?.cancelOrder) throw Object.assign(new Error("Order cancellation is not supported by this exchange adapter."), { status: 503 });
    return client.cancelOrder(String(orderId), market.symbol);
  });
}

module.exports = { EXCHANGES, makeClient, verify, account, placeLimit, fetchOrder, fetchOrderByClientId, cancelOrder, clientOrderParams };
