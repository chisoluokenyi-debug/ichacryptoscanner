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
      if(!d.initialized){renderPnlPlaceholder("not-started",d.message+" P&L will appear here after the paper account is started.");return;}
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
  function init(){
    const btn=$("scan");if(btn)btn.addEventListener("click",e=>{e.preventDefault();scanAll();});
    const single=$("scan-one");if(single)single.addEventListener("click",e=>{e.preventDefault();scanSingle().catch(err=>showError(err.message));});
    const form=$("symbol");if(form)form.addEventListener("keydown",e=>{if(e.key==="Enter"){e.preventDefault();scanSingle().catch(err=>showError(err.message));}});
    
    const paperAutoState=async()=>{try{const r=await fetch("/api/paper/auto/state",{cache:"no-store",headers:adminHeaders()});const d=await r.json();const el=$("paper-auto-status");if(!r.ok)throw new Error(d.error||"Enter the owner control key to view private paper status.");if(el)el.textContent=(d.enabled?"AUTO PAPER ON":"AUTO PAPER OFF")+" · "+(d.scans||0)+" scan cycles · Interval "+(d.intervalSeconds/60||5)+" min · Last scan "+(d.lastScanAt?new Date(d.lastScanAt).toLocaleString():"not yet")+". "+d.scope+(d.dailyMarkToMarketPnl===null?" · Risk P&L pending":" · Daily MTM "+money(d.dailyMarkToMarketPnl))+" · Lagos day (WAT) · max spread "+(d.maxPaperSpreadPct??0.20)+"% · move guard "+(d.maxBtcMovePctBetweenScans??0.50)+"% · slippage reserve "+(d.slippageReservePerSidePct??0.10)+"%/side"+(d.lastError?" · "+d.lastError:"");}catch(e){const el=$("paper-auto-status");if(el)el.textContent=e.message||"Enter the owner control key to view private paper status."}};
    const paperState=async()=>{
      const box=$("paper-state"),history=$("paper-history"),daily=$("paper-daily-summary");
      const r=await fetch("/api/paper/state",{cache:"no-store",headers:adminHeaders()});const d=await r.json();
      if(!r.ok){box.textContent=d.error||"Enter the owner control key to view private paper status.";return;}
      const today=localDayKey(new Date());
      const todays=(d.trades||[]).filter(t=>t.at && localDayKey(new Date(t.at))===today);
      const wins=todays.reduce((s,t)=>s+Math.max(0,Number(t.netPnl)||0),0);
      const losses=todays.reduce((s,t)=>s+Math.min(0,Number(t.netPnl)||0),0);
      const net=wins+losses;
      const fees=todays.reduce((s,t)=>s+(Number(t.buyFee)||0)+(Number(t.sellFee)||0),0);
      const totals=$("paper-total-summary");
      if(totals && d.initialized){
        const vals=[money(d.realizedProfit||0),money(d.realizedLoss||0),money(d.realizedPnl||0),d.totalEquity==null?"Waiting for fresh quotes":money(d.totalEquity),d.totalPnl==null?"Waiting for fresh quotes":money(d.totalPnl)];
        const labels=["ALL-TIME REALIZED PROFIT","ALL-TIME REALIZED LOSS","ALL-TIME NET REALIZED P&L","CURRENT VIRTUAL EQUITY","TOTAL P&L VS STARTING BALANCE"];
        totals.innerHTML=vals.map(()=>'<div class="daily-card"><small></small><strong></strong></div>').join("");
        [...totals.children].forEach((el,i)=>{el.querySelector("small").textContent=labels[i];el.querySelector("strong").textContent=vals[i];if(i===2||i===4){const value=i===2?Number(d.realizedPnl||0):Number(d.totalPnl||0);el.querySelector("strong").className=value>0?"positive":value<0?"negative":"";}});
      }
      if(daily){
        const hasClosedTrades=todays.length>0;
        const vals=[hasClosedTrades?money(wins):"No closed trades",hasClosedTrades?money(Math.abs(losses)):"No closed trades",hasClosedTrades?money(net):"Pending first close",d.dailyMarkToMarketPnl===null?"Waiting for fresh quotes":(d.dailyMarkToMarketStale?"STALE · "+money(d.dailyMarkToMarketPnl):money(d.dailyMarkToMarketPnl)),String(todays.length),hasClosedTrades?money(fees):"—"];
        daily.innerHTML=vals.map(()=>'<div class="daily-card"><small></small><strong></strong></div>').join("");
        const labels=["REALIZED PROFIT TODAY","REALIZED LOSS TODAY","NET REALIZED P&L TODAY","LIVE DAILY MARK-TO-MARKET","CLOSED TRADES TODAY","TRADING FEES TODAY"];
        [...daily.children].forEach((el,i)=>{el.querySelector("small").textContent=labels[i];el.querySelector("strong").textContent=vals[i];if(i===2&&hasClosedTrades)el.querySelector("strong").className=net>0?"positive":net<0?"negative":"";if(i===3&&d.dailyMarkToMarketPnl!==null)el.querySelector("strong").className=Number(d.dailyMarkToMarketPnl)>0?"positive":Number(d.dailyMarkToMarketPnl)<0?"negative":"";});
      }
      if(!d.initialized){const p=d.persistence||{};box.textContent=d.message+" · Supabase ledger: "+(p.connected?"connected":p.configured?"configured but not verified":"not configured")+(p.error?" · "+p.error:"");history.textContent="";return;}
      const ledger=d.persistence||{};
      box.textContent="Virtual balances — "+Object.keys(d.cash).map(k=>k+": "+money(d.cash[k])+" USDT / "+Number(d.coin[k]||0).toFixed(8)+" BTC").join(" · ")+" · All-time realized P&L: "+money(d.realizedPnl)+" · Daily mark-to-market: "+(d.dailyMarkToMarketPnl===null?"waiting for fresh quotes":(d.dailyMarkToMarketStale?"STALE "+money(d.dailyMarkToMarketPnl):money(d.dailyMarkToMarketPnl)))+" · $2 daily stop: "+(d.dailyLossStopActive?"ACTIVE":d.dailyRiskUpdatedAt?"not triggered":"not initialized")+". "+d.note+" · Supabase: "+(ledger.connected?"saved":"NOT CONFIRMED")+(ledger.lastSavedAt?" · Last save "+new Date(ledger.lastSavedAt).toLocaleString():"")+(ledger.error?" · "+ledger.error:"");
      const pnlStatus=$("paper-pnl-status");if(pnlStatus)pnlStatus.textContent="Updated "+new Date().toLocaleTimeString()+" · Refreshes every 15 seconds · Paper simulation only.";
      history.innerHTML=(d.trades||[]).slice(0,8).map(()=>'<div class="paper-trade"><span></span><b></b><strong></strong></div>').join("");
      [...history.children].forEach((el,i)=>{const t=d.trades[i];el.children[0].textContent=new Date(t.at).toLocaleString();el.children[1].textContent=Number(t.quantity).toFixed(8)+" BTC · "+t.buy+" → "+t.sell+(t.automatic?" · AUTO":"");el.children[2].textContent=money(t.netPnl);el.children[2].className=t.netPnl>=0?"positive":"negative";});
    };
    $("paper-reset")?.addEventListener("click",async()=>{const b=$("paper-reset");b.disabled=true;b.textContent="Initializing…";try{const r=await fetch("/api/paper/reset",{method:"POST",headers:adminHeaders(),body:JSON.stringify({initialCapital:$("paper-capital")?.value||"50",feePercentPerSide:$("fee")?.value||"0.10"})});const d=await r.json();if(!r.ok)throw new Error(d.error);await paperState();}catch(e){$("paper-state").textContent=e.message;await paperState().catch(()=>{});}finally{b.disabled=false;b.textContent="Start / reset paper test";}});
    $("paper-trade")?.addEventListener("click",async()=>{const b=$("paper-trade");b.disabled=true;b.textContent="Simulating…";try{const r=await fetch("/api/paper/trade",{method:"POST",headers:adminHeaders(),body:JSON.stringify({budget:$("paper-size")?.value||5,feePercentPerSide:$("fee")?.value||"0.10"})});const d=await r.json();if(!r.ok)throw new Error(d.error);$("paper-state").textContent="Simulated trade P&L: "+money(d.trade.netPnl)+" · Route "+d.trade.buy+" → "+d.trade.sell+" · Buy avg "+price(d.trade.buyAverage)+" · Sell avg "+price(d.trade.sellAverage)+". "+d.warning;await paperState();}catch(e){$("paper-state").textContent=e.message;}finally{b.disabled=false;b.textContent="Simulate trade";}});

    $("paper-auto-start")?.addEventListener("click",async()=>{if(!requestOwnerKey())return;const b=$("paper-auto-start");b.disabled=true;b.textContent="Starting…";try{const r=await fetch("/api/paper/auto/start",{method:"POST",headers:adminHeaders(),body:JSON.stringify({initialCapital:$("paper-capital")?.value||"50"})});const d=await r.json();if(!r.ok)throw new Error(d.error||"Could not start automatic mode.");await paperState();await paperAutoState();}catch(e){$("paper-auto-status").textContent=e.message;}finally{b.disabled=false;b.textContent="Start 24-hour auto paper mode";}});
    $("paper-auto-stop")?.addEventListener("click",async()=>{if(!requestOwnerKey())return;if(!window.confirm("Stop automatic paper scanning and trading? It will stay stopped until you start it again."))return;const b=$("paper-auto-stop");if(b){b.disabled=true;b.textContent="Stopping…";}try{const r=await fetch("/api/paper/auto/stop",{method:"POST",headers:adminHeaders()});const d=await r.json();if(!r.ok||!d.ok)throw new Error(d.error||d.ledger?.error||"Could not stop automatic mode.");await paperAutoState();}catch(e){$("paper-auto-status").textContent=e.message;ownerControlKey="";}finally{if(b){b.disabled=false;b.textContent="STOP AUTOMATIC MODE";}}});
    $("paper-admin-key")?.addEventListener("change",()=>{paperState().catch(()=>{});paperAutoState();});
    paperState().catch(()=>{});paperAutoState();customerPnlState();setInterval(()=>{paperState().catch(()=>{});paperAutoState();customerPnlState();},15000);

    setStatus("Scanner ready. Minimum target: $1.00 estimated net profit after both trading fees. Results are estimates, not guaranteed profits.");
  }
  if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",init,{once:true});else init();
  window.addEventListener("error",()=>showError("Page script error. Reload and try again."));
})();