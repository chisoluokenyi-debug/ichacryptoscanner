"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const v = require("../lib/customer-exchange-verification");

test("Binance and MEXC signatures are deterministic HMAC-SHA256 query signatures", () => {
  const secret="test-secret";
  const b=v.binanceSignedQuery(123456,secret);
  const m=v.mexcSignedQuery(123456,secret);
  const expected=crypto.createHmac("sha256",secret).update("timestamp=123456&recvWindow=5000").digest("hex");
  assert.equal(b,"timestamp=123456&recvWindow=5000&signature="+expected);
  assert.equal(m,b);
});
test("OKX signature follows timestamp + method + request path + body", () => {
  const secret="test-secret",timestamp="2026-12-10T10:00:00.000Z",path="/api/v5/account/config";
  const expected=crypto.createHmac("sha256",secret).update(timestamp+"GET"+path).digest("base64");
  assert.equal(v.okxSignature(timestamp,"GET",path,secret),expected);
});
test("Binance restrictions reject withdrawals, transfers, margin and futures", () => {
  assert.deepEqual(v.validateBinanceApiRestrictions({enableReading:true,enableWithdrawals:false,enableInternalTransfer:false,permitsUniversalTransfer:false,enableMargin:false,enableFutures:false,enablePortfolioMarginTrading:false,enableSpotAndMarginTrading:false,ipRestrict:true}),{readOnly:true,spotTradeEnabled:false,ipRestricted:true});
  for (const field of ["enableWithdrawals","enableInternalTransfer","permitsUniversalTransfer","enableMargin","enableFutures","enablePortfolioMarginTrading","enableSpotAndMarginTrading"]) {
    assert.throws(()=>v.validateBinanceApiRestrictions({enableReading:true,[field]:true}),/Binance API key/);
  }
});
test("OKX allows read-only keys and rejects withdraw or trade transfer permission", () => {
  assert.deepEqual(v.validateOkxPermissions("read_only"),{readOnly:true,spotTradeEnabled:false,permissions:["read_only"]});
  assert.throws(()=>v.validateOkxPermissions("read_only,withdraw"),/Withdraw permission/);
  assert.throws(()=>v.validateOkxPermissions("read_only,trade"),/funding transfers/);
});
test("MEXC verification explicitly does not infer API-key trade scope", () => {
  assert.deepEqual(v.parseMexcAccount({accountType:"SPOT",permissions:["SPOT"],canTrade:true}),{accountType:"SPOT",spotAccountPermission:true,accountCanTrade:true,keyTradePermissionKnown:false});
});
