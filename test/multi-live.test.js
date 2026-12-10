"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const adapter = require("../lib/multi-live");

test("only the four intended customer Spot exchanges are exposed", () => {
  assert.deepEqual(Object.keys(adapter.EXCHANGES).sort(), ["binance","bitget","mexc","okx"]);
});

test("unsupported exchanges are rejected before any network request", async () => {
  await assert.rejects(adapter.verify("unknown", {}), /Unsupported manual Spot exchange/);
});

test("missing API credentials are rejected before any network request", async () => {
  await assert.rejects(adapter.verify("binance", {}), /credentials are incomplete/);
});

test("OKX requires its API passphrase", async () => {
  await assert.rejects(adapter.verify("okx", {apiKey:"test-api-key",secret:"test-api-secret"}), /API passphrase/);
});

test("Bitget requires its API passphrase", async () => {
  await assert.rejects(adapter.verify("bitget", {apiKey:"test-api-key",secret:"test-api-secret"}), /API passphrase/);
});

test("all four exchange adapters expose required Spot methods and default to Spot", () => {
  for (const [id, exchangeId] of Object.entries(adapter.EXCHANGES)) {
    const client = adapter.makeClient(id, {
      apiKey: "test-api-key",
      secret: "test-api-secret",
      passphrase: "test-passphrase"
    });
    assert.equal(client.options.defaultType, "spot", id + " must default to Spot");
    assert.equal(typeof client.fetchBalance, "function", id + " must expose balance lookup");
    assert.equal(typeof client.createOrder, "function", id + " must expose order placement");
    assert.equal(typeof client.cancelOrder, "function", id + " must expose cancellation");
    assert.equal(typeof client.fetchTicker, "function", id + " must expose ticker lookup");
    assert.ok(client.has.fetchOrder || client.has.fetchOpenOrders, id + " must expose order status lookup");
    assert.ok(client.has.fetchBalance && client.has.createOrder && client.has.cancelOrder, id + " must advertise required capabilities");
    assert.equal(client.apiKey, "test-api-key");
    assert.equal(client.secret, "test-api-secret");
    assert.equal(exchangeId, id);
  }
});

test("native client order IDs are mapped for each supported exchange", () => {
  const id = "0123456789abcdef0123456789abcdef";
  assert.deepEqual(adapter.clientOrderParams("binance", id), {newClientOrderId:id});
  assert.deepEqual(adapter.clientOrderParams("okx", id), {clOrdId:id});
  assert.deepEqual(adapter.clientOrderParams("mexc", id), {newClientOrderId:id});
  assert.deepEqual(adapter.clientOrderParams("bitget", id), {clientOid:id});
});

test("invalid client order IDs are rejected before exchange submission", () => {
  assert.throws(() => adapter.clientOrderParams("binance", "bad-id"), /unique client order ID/);
  assert.throws(() => adapter.clientOrderParams("unknown", "0123456789abcdef0123456789abcdef"), /Unsupported client order ID mapping/);
});
