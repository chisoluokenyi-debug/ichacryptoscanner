const test = require("node:test");
const assert = require("node:assert/strict");
const bybit = require("../lib/bybit-testnet");

const credentials = { apiKey: "TESTNET_API_KEY_123", secret: "TESTNET_SECRET_456" };
const originalFetch = global.fetch;

test.afterEach(() => { global.fetch = originalFetch; });

test("verification uses Bybit Testnet and requires SpotTrade without withdrawal permissions", async () => {
  let requestedUrl = "";
  global.fetch = async (url) => {
    requestedUrl = String(url);
    return new Response(JSON.stringify({ retCode: 0, result: {
      uta: 1, readOnly: 0, permissions: { Spot: ["SpotTrade"], Wallet: [] }
    }}), { status: 200, headers: { "content-type": "application/json" } });
  };
  const result = await bybit.verify(credentials);
  assert.match(requestedUrl, /^https:\/\/api-testnet\.bybit\.com\//);
  assert.equal(result.spotTradeEnabled, true);
  assert.equal(result.readOnly, false);
  assert.equal(result.apiKeyLast4, "E_123");
});

test("verification rejects keys with withdrawal permission", async () => {
  global.fetch = async () => new Response(JSON.stringify({ retCode: 0, result: {
    readOnly: 0, permissions: { Spot: ["SpotTrade"], Wallet: ["Withdraw"] }
  }}), { status: 200, headers: { "content-type": "application/json" } });
  await assert.rejects(() => bybit.verify(credentials), /withdrawal or transfer permissions/i);
});

test("limit orders are sent only to Testnet and are spot-only", async () => {
  let captured;
  global.fetch = async (url, options) => {
    captured = { url: String(url), options, body: JSON.parse(options.body) };
    return new Response(JSON.stringify({ retCode: 0, result: { orderId: "test-order-1", orderLinkId: "icha123" } }), {
      status: 200, headers: { "content-type": "application/json" }
    });
  };
  const result = await bybit.placeLimitOrder(credentials, {
    symbol: "BTCUSDT", side: "Buy", qty: 0.0001, price: 50000, orderLinkId: "icha123"
  });
  assert.match(captured.url, /^https:\/\/api-testnet\.bybit\.com\/v5\/order\/create$/);
  assert.equal(captured.body.category, "spot");
  assert.equal(captured.body.orderType, "Limit");
  assert.equal(captured.body.isLeverage, 0);
  assert.equal(captured.body.orderLinkId, "icha123");
  assert.equal(result.orderId, "test-order-1");
});

test("order lookup uses a Testnet signed request", async () => {
  let capturedUrl = "";
  global.fetch = async (url) => {
    capturedUrl = String(url);
    return new Response(JSON.stringify({ retCode: 0, result: { list: [{ orderId: "abc", orderStatus: "New" }] } }), {
      status: 200, headers: { "content-type": "application/json" }
    });
  };
  const result = await bybit.getOrder(credentials, "BTCUSDT", "abc");
  assert.match(capturedUrl, /^https:\/\/api-testnet\.bybit\.com\/v5\/order\/realtime\?/);
  assert.equal(result.orderStatus, "New");
});
