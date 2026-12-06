const express = require("express");
const path = require("path");
const app = express();
const PORT = process.env.PORT || 3000;
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const EXCHANGES = {
  Binance: async (symbol) => {
    const [ticker, book] = await Promise.all([
      fetch(`https://api.binance.com/api/v3/ticker/bookTicker?symbol=${symbol}`).then(r => { if(!r.ok) throw Error("Binance ticker unavailable"); return r.json(); }),
      fetch(`https://api.binance.com/api/v3/depth?symbol=${symbol}&limit=20`).then(r => { if(!r.ok) throw Error("Binance order book unavailable"); return r.json(); })
    ]);
    return { exchange:"Binance", bid:+ticker.bidPrice, ask:+ticker.askPrice, bids:book.bids.map(x=>[+x[0],+x[1]]), asks:book.asks.map(x=>[+x[0],+x[1]]) };
  },
  Bybit: async (symbol) => {
    const [t,b] = await Promise.all([
      fetch(`https://api.bybit.com/v5/market/tickers?category=spot&symbol=${symbol}`).then(r=>r.json()),
      fetch(`https://api.bybit.com/v5/market/orderbook?category=spot&symbol=${symbol}&limit=20`).then(r=>r.json())
    ]);
    if(t.retCode!==0 || b.retCode!==0 || !t.result?.list?.[0]) throw Error("Bybit market data unavailable");
    return { exchange:"Bybit", bid:+t.result.list[0].bid1Price, ask:+t.result.list[0].ask1Price, bids:b.result.b.map(x=>[+x[0],+x[1]]), asks:b.result.a.map(x=>[+x[0],+x[1]]) };
  },
  OKX: async (symbol) => {
    const [t,b] = await Promise.all([
      fetch(`https://www.okx.com/api/v5/market/ticker?instId=${symbol.replace("USDT","-USDT")}`).then(r=>r.json()),
      fetch(`https://www.okx.com/api/v5/market/books?instId=${symbol.replace("USDT","-USDT")}&sz=20`).then(r=>r.json())
    ]);
    if(t.code!=="0" || b.code!=="0" || !t.data?.[0]) throw Error("OKX market data unavailable");
    return { exchange:"OKX", bid:+t.data[0].bidPx, ask:+t.data[0].askPx, bids:b.data[0].bids.map(x=>[+x[0],+x[1]]), asks:b.data[0].asks.map(x=>[+x[0],+x[1]]) };
  }
};

function depthQuote(levels, quoteBudget) {
  let remaining=quoteBudget, base=0, quote=0;
  for (const [price, qty] of levels) {
    const available=price*qty, take=Math.min(remaining,available);
    base += take/price; quote += take; remaining -= take;
    if(remaining<=0) break;
  }
  return {base, quote, filled:remaining<=0, remaining};
}

app.get("/api/health", (_req,res)=>res.json({ok:true, app:"ICHA Crypto Scanner"}));
app.get("/api/scan", async (req,res) => {
  const symbol=String(req.query.symbol || "BTCUSDT").toUpperCase();
  const budget=Math.max(10,Math.min(100000,+req.query.budget || 100));
  const fee=Math.max(0,Math.min(2,+req.query.fee || 0.1))/100;
  if(!/^[A-Z0-9]{5,15}USDT$/.test(symbol)) return res.status(400).json({error:"Use a USDT spot pair, e.g. BTCUSDT or ETHUSDT."});
  const results=await Promise.allSettled(Object.values(EXCHANGES).map(fn=>fn(symbol)));
  const markets=results.filter(x=>x.status==="fulfilled").map(x=>x.value);
  const errors=results.filter(x=>x.status==="rejected").map(x=>String(x.reason?.message || "Exchange unavailable"));
  const opportunities=[];
  for(const buy of markets) for(const sell of markets) {
    if(buy.exchange===sell.exchange) continue;
    const buyFill=depthQuote(buy.asks,budget);
    if(!buyFill.filled || buyFill.base<=0) continue;
    const sellQty=buyFill.base;
    let left=sellQty, gross=0;
    for(const [p,q] of sell.bids) { const take=Math.min(left,q); gross+=take*p; left-=take; if(left<=0) break; }
    if(left>0) continue;
    const buyCost=buyFill.quote;
    const buyFee=buyCost*fee, sellFee=gross*fee;
    const net=gross-sellFee-buyCost-buyFee;
    opportunities.push({buy:buy.exchange,sell:sell.exchange,buyPrice:buyCost/sellQty,sellPrice:gross/sellQty,quantity:sellQty,investment:buyCost,gross:gross-buyCost,fees:buyFee+sellFee,net,netPct:net/buyCost*100,filled:true});
  }
  opportunities.sort((a,b)=>b.net-a.net);
  res.json({symbol,budget,feePercent:fee*100,checkedAt:new Date().toISOString(),markets:markets.map(m=>({exchange:m.exchange,bid:m.bid,ask:m.ask})),opportunities:opportunities.slice(0,10),errors,notice:"Estimates use visible order-book depth and your entered fee assumption. They exclude withdrawal/network costs, taxes, latency and price movement. No trades are placed."});
});

app.get("*", (_req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));
app.listen(PORT,()=>console.log(`ICHA Crypto Scanner listening on ${PORT}`));