"use strict";
const crypto = require("crypto");

function reject(message) { const error=new Error(message); error.status=400; throw error; }
function hmacHex(secret, value) {
  return crypto.createHmac("sha256", secret).update(value).digest("hex");
}
function hmacBase64(secret, value) {
  return crypto.createHmac("sha256", secret).update(value).digest("base64");
}
function signedQuery(params, secret) {
  const query = new URLSearchParams(params).toString();
  return query + "&signature=" + hmacHex(secret, query);
}
function binanceSignedQuery(timestamp, secret) {
  return signedQuery({timestamp:String(timestamp),recvWindow:"5000"}, secret);
}
function mexcSignedQuery(timestamp, secret) {
  return signedQuery({timestamp:String(timestamp),recvWindow:"5000"}, secret);
}
function okxSignature(timestamp, method, requestPath, secret, body = "") {
  return hmacBase64(secret, String(timestamp) + String(method).toUpperCase() + requestPath + body);
}
function validateBinanceApiRestrictions(data) {
  if (!data || data.enableReading !== true) reject("This Binance API key must have Read access enabled.");
  if (data.enableWithdrawals === true || data.enableInternalTransfer === true || data.permitsUniversalTransfer === true)
    reject("This Binance API key allows withdrawals or transfers. Disable those permissions and reconnect.");
  if (data.enableMargin === true || data.enableFutures === true || data.enablePortfolioMarginTrading === true)
    reject("This Binance API key has margin, futures or portfolio-margin access. Disable those permissions and reconnect.");
  if (data.enableSpotAndMarginTrading === true)
    reject("This Binance API key has combined Spot and Margin trading permission. ICHA will not approve it for the safe Spot-only connection.");
  return {readOnly:true,spotTradeEnabled:false,ipRestricted:data.ipRestrict===true};
}
function validateOkxPermissions(permValue) {
  const permissions = String(permValue || "").split(",").map(x=>x.trim().toLowerCase()).filter(Boolean);
  if (!permissions.some(x=>x==="read_only" || x==="read"))
    reject("This OKX API key must have Read permission.");
  if (permissions.includes("withdraw"))
    reject("This OKX API key has Withdraw permission. Remove it and reconnect.");
  if (permissions.includes("trade"))
    reject("OKX Trade permission can also authorize funding transfers. For this safe connection, use a Read-only API key.");
  return {readOnly:true,spotTradeEnabled:false,permissions};
}
function parseMexcAccount(payload) {
  if (!payload || !Array.isArray(payload.permissions) || typeof payload.accountType !== "string")
    reject("MEXC did not return the expected Spot account information. Check the API key and permissions.");
  if (!payload.permissions.includes("SPOT")) reject("This MEXC account does not report Spot permission.");
  return {
    accountType:payload.accountType,
    spotAccountPermission:true,
    accountCanTrade:payload.canTrade === true,
    keyTradePermissionKnown:false
  };
}
module.exports = {binanceSignedQuery,mexcSignedQuery,okxSignature,validateBinanceApiRestrictions,validateOkxPermissions,parseMexcAccount};
