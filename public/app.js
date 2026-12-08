(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  let ownerControlKey = "";
  const adminHeaders = () => ({ "Content-Type":"application/json", "X-Admin-Key": $("paper-admin-key")?.value.trim() || ownerControlKey });
  const requestOwnerKey = () => {
    if (ownerControlKey) return true;
    const entered = window.prompt("Enter the owner control key to control automatic paper mode.");
    if (!entered) return false;
    ownerControlKey = entered.trim();
    return !!ownerControlKey;
  };
  const money = n => new Intl.NumberFormat("en-US",{style:"currency",currency:"USD",maximumFractionDigits:4}).format(Number(n)||0);
  const price = n => Number(n)>=100 ? money(n) : Number(n).toPrecision(7);
  const localDayKey = date => {
    const parts = new Intl.DateTimeFormat("en-CA",{timeZone:"Africa/Lagos",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(date);
    const values = Object.fromEntries(parts.map(part=>[part.type,part.value]));
    return values.year+"-"+values.month+"-"+values.day;
  };
  const minimumNet = () => 1;
  const qualifies = o => Number(o.net) >= minimumNet();
  let busy = false;
  function renderPnlPlaceholder(mode,message) {
    const daily=$("paper-daily-summary"), totals=$("paper-total-summary"), status=$("paper-pnl-status");
    const dailyLabels=["REALIZED PROFIT TODAY","REALIZED LOSS TODAY","NET REALIZED P&L TODAY","LIVE DAILY MARK-TO-MARKET","CLOSED TRADES TODAY","TRADING FEES TODAY"];
    const totalLabels=["ALL-TIME REALIZED PROFIT","ALL-TIME REALIZED LOSS","ALL-TIME NET REALIZED P&L","CURRENT VIRTUAL EQUITY","TOTAL P&L VS STARTING BALANCE"];
    const dailyValues=mode==="locked"?Array(6).fill("Locked"):["$0.0000","$0.0000","$0.0000","Not started","0","$0.0000"];
    const totalValues=mode==="locked"?Array(5).fill("Locked"):["$0.0000","$0.0000","$0.0000","Not started","Not started"];
    for(const [grid,labels,values] of [[daily,dailyLabels,dailyValues],[totals,totalLabels,totalValues]]) {
      if(!grid)continue;
      grid.innerHTML=values.map(()=>'<div class="daily-card"><small></small><strong></strong></div>').join("");
      [...grid.children].forEach((card,i)=>{card.querySelector("small").textContent=labels[i];card.querySelector("strong").textContent=values[i];});
    }
    if(status)status.textContent=message||"";
  }

  async function customerPnlState(){
    const token=localStorage.getItem("icha_customer_access_token");
    if(!token)return;
    try{
      const r=await fetch("/api/customer/paper-summary",{headers:{Authorization:"Bearer "+token,Accept:"application/json"},cache:"no-store"});
      const d=await r.json().catch(()=>({}));
      if(!r.ok)throw new Error(d.error||"Could not load read-only P&L.");
      if(!d.initialized){renderPnlPlaceholder("not-started",d.message+" Personal paper trading and P&L will appear here after customer-specific accounts are implemented.");return;}
      const dailyVals=[money(d.dailyRealizedProfit),money(d.dailyRealizedLoss),money(d.dailyNetRealizedPnl),d.dailyMarkToMarketPnl==null?"Waiting for fresh quotes":(d.dailyMarkToMarketStale?"STALE · ":"")+money(d.dailyMarkToMarketPnl),String(d.tradesToday),money(d.feesToday)];
      const dailyLabels=["REALIZED PROFIT TODAY","REALIZED LOSS TODAY","NET REALIZED P&L TODAY","LIVE DAILY MARK-TO-MARKET","CLOSED TRADES TODAY","TRADING FEES TODAY"];
      const totalsVals=[money(d.realizedProfit),money(d.realizedLoss),money(d.realizedPnl),d.totalEquity==null?"Waiting for fresh quotes":money(d.totalEquity),d.totalPnl==null?"Waiting for fresh quotes":money(d.totalPnl)];
      const totalLabels=["ALL-TIME REALIZED PROFIT","ALL-TIME REALIZED LOSS","ALL-TIME NET REALIZED P&L","CURRENT VIRTUAL EQUITY","TOTAL P&L VS STARTING BALANCE"];
      for(const [id,labels,values] of [["paper-daily-summary",dailyLabels,dailyVals],["paper-total-summary",totalLabels,totalsVals]]){
        const grid=$(id);if(!grid)continue;
        grid.innerHTML=values.map(()=>'<div class="daily-card"><small></small><strong></strong></div>').join("");
        [...grid.children].forEach((el,i)=>{el.querySelector("small").textContent=labels[i];el.querySelector("strong").textContent=values[i];const v=Number(values[i].replace(/[^0-9.-]/g,""));if([2,3,4].includes(i)&&Number.isFinite(v))el.querySelector("strong").className=v>0?"positive":v<0?"negative":"";});
      }
      const status=$("paper-pnl-status");
      if(status)status.textContent="Read-only shared platform paper simulation · Updated "+new Date().toLocaleTimeString()+" · Not personal customer earnings.";
    }catch(error){const status=$("paper-pnl-status");if(status)status.textContent=error.message||"P&L temporarily unavailable.";}
  }
  function setStatus(message) { const el=$("notice"); if(el) el.textContent=message; }
  function showError(message) {
    const rows=$("rows"); if(rows) rows.innerHTML='<tr><td colspan="7" class="empty"></td></tr>';
    const cell=rows&&rows.querySelector("td"); if(cell) cell.textContent=message;
    setStatus("Scan failed. Check your connection and try again.");
  }
  function renderRows(items) {
    const rows=$("rows"); if(!rows)return;
    if(!items.length){rows.innerHTML='<tr><td colspan="7" class="empty">No fully fillable opportunities found. Try a smaller trade size or scan again later.</td></tr>';return;}
    rows.innerHTML=items.map(()=>'<tr><td></td><td></td><td></td><td></td><td></td><td></td><td></td></tr>').join("");
    [...rows.querySelectorAll("tr")].forEach((tr,i)=>{
      const o=items[i], vals=[o.symbol.replace("USDT","/USDT"),o.buy,o.sell,price(o.buyPrice),price(o.sellPrice),money(o.fees),money(o.net)+" ("+Number(o.netPct).toFixed(3)+"%)"];
      tr.querySelectorAll("td").forEach((td,j)=>{td.textContent=vals[j];if(j===6)td.className=Number(o.net)>0?"positive":"negative";});
    });
  }
  async function scanAll() {
    if(busy)return; busy=true;
    const btn=$("scan"); if(btn){btn.disabled=true;btn.textContent="Scanning configured pairs…";}
    renderRows([]);
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),120000);
    try {
      const budget=$("budget")?.value||"100", fee=$("fee")?.value||"0.10";
      const target=minimumNet(budget);
      const response=await fetch("/api/scan-all?"+new URLSearchParams({budget,fee}),{cache:"no-store",headers:{Accept:"application/json"},signal:controller.signal});
      const data=await response.json(); if(!response.ok)throw new Error(data.error||"Scan failed.");
      $("online").textContent=(data.exchangesOnline||[]).length+"/4";
      const qualified=(data.opportunities||[]).filter(o=>qualifies(o,budget));
      $("count").textContent=qualified.length+" meet $1 target";
      $("last").textContent=new Date(data.checkedAt||Date.now()).toLocaleTimeString();
      renderRows(qualified);
      const marketCounts={Binance:0,Bybit:0,OKX:0,MEXC:0};
      (data.results||[]).forEach(r=>(r.exchangesOnline||[]).forEach(x=>marketCounts[x]++));
      $("markets").innerHTML=Object.entries(marketCounts).map(([name,count])=>'<div class="market"><b></b><span></span></div>').join("");
      [...$("markets").querySelectorAll(".market")].forEach((el,i)=>{const e=Object.entries(marketCounts)[i];el.querySelector("b").textContent=e[0];el.querySelector("span").textContent=e[1]+" / "+data.scanned+" pairs available";});
      let note=(data.notice||"Read-only estimates only.")+" Showing only opportunities with at least $1.00 estimated net profit after both trading fees. "+qualified.length+" pairs meet the target.";
      if(data.binanceWebSocketConnected)note+=" Binance WebSocket stream connected; "+(data.binanceWebSocketBooks||0)+" pair order books cached.";
      else note+=" Binance WebSocket stream is connecting or reconnecting; Binance pairs without fresh stream data are excluded.";
      if(data.errors?.length)note+=" Exchange errors: "+data.errors.slice(0,5).map(e=>e.symbol+" "+e.exchange+": "+e.message).join(" | ");
      setStatus(note);
    } catch(e){showError(e.message||"Unable to scan markets.");}
    finally {clearTimeout(timeout);busy=false;if(btn){btn.disabled=false;btn.textContent="Scan 60 configured pairs";}}
  }
  async function scanSingle() {
    const symbol=$("symbol")?.value.trim().toUpperCase()||"BTCUSDT";
    const budget=$("budget")?.value||"100",fee=$("fee")?.value||"0.10",target=minimumNet(budget);
    const response=await fetch("/api/scan?"+new URLSearchParams({symbol,budget,fee}),{cache:"no-store"});
    const data=await response.json();if(!response.ok)throw new Error(data.error||"Scan failed.");
    $("online").textContent=(data.markets||[]).length+"/4";$("count").textContent=(data.opportunities||[]).length;$("last").textContent=new Date(data.checkedAt).toLocaleTimeString();
    const qualified=(data.opportunities||[]).filter(o=>qualifies(o,budget));
    renderRows(qualified.map(o=>({...o,symbol})));
    $("markets").innerHTML=(data.markets||[]).map(()=>'<div class="market"><b></b><span></span></div>').join("");
    [...$("markets").querySelectorAll(".market")].forEach((el,i)=>{const m=data.markets[i];el.querySelector("b").textContent=m.exchange;el.querySelector("span").textContent="Bid "+price(m.bid)+" · Ask "+price(m.ask);});
    setStatus(data.notice+ " Showing only opportunities with at least $1.00 estimated net profit after both trading fees. "+qualified.length+" opportunity/opportunities meet the target. "+(data.errors||[]).join("; "));
  }
  window.addEventListener("icha:session-ready",()=>{customerPnlState();});
  function init(){
    const btn=$("scan");if(btn)btn.addEventListener("click",e=>{e.preventDefault();scanAll();});
    const single=$("scan-one");if(single)single.addEventListener("click",e=>{e.preventDefault();scanSingle().catch(err=>showError(err.message));});
    const form=$("symbol");if(form)form.addEventListener("keydown",e=>{if(e.key==="Enter"){e.preventDefault();scanSingle().catch(err=>showError(err.message));}});
    customerPnlState();
    setStatus("Scanner ready. Minimum target: $1.00 estimated net profit after both trading fees. Results are estimates, not guaranteed profits. Customer paper accounts are not enabled yet.");
  }
  if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",init,{once:true});else init();
  window.addEventListener("error",()=>showError("Page script error. Reload and try again."));
})();