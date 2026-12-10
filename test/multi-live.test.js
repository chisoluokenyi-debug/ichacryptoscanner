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
