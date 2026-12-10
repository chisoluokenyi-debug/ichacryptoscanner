const test = require("node:test");
const assert = require("node:assert/strict");
const bybit = require("../lib/bybit-live");
const credentials = {apiKey:"MAINNET_API_KEY_123",secret:"MAINNET_SECRET_456"};
const originalFetch = global.fetch;
test.afterEach(()=>{global.fetch=originalFetch;});

test("mainnet key verification requires SpotTrade and rejects wallet withdrawal/transfer permissions",async()=>{
  let url="";
  global.fetch=async value=>{url=String(value);return new Response(JSON.stringify({retCode:0,result:{uta:1,readOnly:0,permissions:{Spot:["SpotTrade"],Wallet:[]}}}),{status:200});};
  const result=await bybit.verify(credentials);
  assert.equal(url,"https://api.bybit.com/v5/user/query-api");
  assert.equal(result.spotTradeEnabled,true);
  assert.equal(result.accountType,"UNIFIED");
  global.fetch=async()=>new Response(JSON.stringify({retCode:0,result:{readOnly:0,permissions:{Spot:["SpotTrade"],Wallet:["Withdraw"]}}}),{status:200});
  await assert.rejects(()=>bybit.verify(credentials),/withdrawal or transfer permission/i);
  global.fetch=async()=>new Response(JSON.stringify({retCode:0,result:{readOnly:1,permissions:{Spot:[],Wallet:[]}}}),{status:200});
  await assert.rejects(()=>bybit.verify(credentials),/SpotTrade permission/i);
});

test("live limit order is sent only to Bybit mainnet Spot with leverage disabled",async()=>{
  let captured;
  global.fetch=async(url,options)=>{captured={url:String(url),body:JSON.parse(options.body)};return new Response(JSON.stringify({retCode:0,result:{orderId:"live-123",orderLinkId:"icha123"}}),{status:200});};
  const result=await bybit.placeLimitOrder(credentials,{symbol:"BTCUSDT",side:"Buy",qty:0.0001,price:50000,orderLinkId:"icha123"});
  assert.equal(captured.url,"https://api.bybit.com/v5/order/create");
  assert.equal(captured.body.category,"spot");
  assert.equal(captured.body.orderType,"Limit");
  assert.equal(captured.body.isLeverage,0);
  assert.equal(result.orderId,"live-123");
});

test("live balance limits use Bybit actual non-borrowed Spot quota",async()=>{
  let url="";
  global.fetch=async(value)=>{url=String(value);return new Response(JSON.stringify({retCode:0,result:{symbol:"BTCUSDT",side:"Buy",spotMaxTradeAmount:"125.50",spotMaxTradeQty:"0.0042",maxTradeAmount:"999999",maxTradeQty:"9"}}),{status:200});};
  const buy=await bybit.getSpotAvailable(credentials,"BTCUSDT","Buy");
  assert.match(url,/\/v5\/order\/spot-borrow-check\?/);
  assert.match(url,/category=spot/);
  assert.equal(buy.available,125.5);
  assert.equal(buy.quoteAvailable,125.5);
  const sell=await bybit.getSpotAvailable(credentials,"BTCUSDT","Sell");
  assert.equal(sell.available,0.0042);
  assert.equal(sell.baseAvailable,0.0042);
  await assert.rejects(()=>bybit.getSpotAvailable(credentials,"BTCUSDT","Borrow"),/Invalid Spot side/);
});

test("order lookup falls back to order history for filled or closed orders",async()=>{
  const urls=[];
  global.fetch=async(value)=>{
    urls.push(String(value));
    const isHistory=String(value).includes("/v5/order/history");
    const result=isHistory?{list:[{orderId:"filled-1",orderStatus:"Filled"}]}:{list:[]};
    return new Response(JSON.stringify({retCode:0,result}),{status:200});
  };
  const order=await bybit.getOrderByLinkId(credentials,"BTCUSDT","icha-test");
  assert.equal(order.orderStatus,"Filled");
  assert.equal(urls.length,2);
  assert.match(urls[1],/\/v5\/order\/history\?/);
});

test("instrument step validation and initial live-order cap are enforced",()=>{
  assert.equal(bybit.isStepAligned(0.0001,0.00001),true);
  assert.equal(bybit.isStepAligned(0.000115,0.00001),false);
  assert.equal(bybit.MAX_ORDER_NOTIONAL_USDT,25);
});
