(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  // Support older Android browsers/WebViews that do not implement Element.replaceChildren().
  const clearNode = node => { while(node && node.firstChild) node.removeChild(node.firstChild); };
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
    const totalLabels=["ALL-TIME REALIZED PROFIT","ALL-TIME REALIZED LOSS","ALL-TIME NET REALIZED P&L","CURRENT VIRTUAL EQUITY","TOTAL P&L VS STARTING BALANCE","UNREALIZED P&L"];
    const dailyValues=mode==="locked"?Array(6).fill("Locked"):["—","—","—","Not started","—","—"];
    const totalValues=mode==="locked"?Array(6).fill("Locked"):["—","—","—","Not started","Not started","Not started"];
    for(const [grid,labels,values] of [[daily,dailyLabels,dailyValues],[totals,totalLabels,totalValues]]) {
      if(!grid)continue;
      grid.innerHTML=values.map(()=>'<div class="daily-card"><small></small><strong></strong></div>').join("");
      [...grid.children].forEach((card,i)=>{card.querySelector("small").textContent=labels[i];card.querySelector("strong").textContent=values[i];});
    }
    if(status)status.textContent=message||"";
  }

  function customerToken(){return localStorage.getItem("icha_customer_access_token")||"";}
  async function customerRequest(path,method="GET",body){
    const token=customerToken();if(!token)throw new Error("Sign in to manage your personal paper account.");
    const r=await fetch(path,{method,headers:{Authorization:"Bearer "+token,Accept:"application/json","Content-Type":"application/json"},body:body?JSON.stringify(body):undefined,cache:"no-store"});
    const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||"Customer paper account request failed.");return d;
  }
  function ensureCustomerPaperControls(){
    const panel=$("paper-trading");if(!panel||$("customer-paper-controls"))return;
    const wrap=document.createElement("div");wrap.id="customer-paper-controls";wrap.style.cssText="display:grid;gap:12px;margin:14px 0";
    wrap.innerHTML='<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:end"><label style="flex:1;min-width:150px">VIRTUAL STARTING BALANCE (USDT)<input id="customer-paper-capital" type="number" min="50" step="1" value="50" style="display:block;width:100%;padding:12px;margin-top:6px"></label><button id="customer-paper-start" type="button">Start paper scanner</button><button id="customer-paper-stop" type="button" class="secondary">Stop</button><button id="customer-paper-reset" type="button" class="secondary">Reset account</button></div><p id="customer-paper-state" class="notice" aria-live="polite">Sign in to create your separate virtual paper account. Minimum starting balance: $50 USDT.</p><div class="summary"><div class="panel"><small>SCANNER STATUS</small><strong id="customer-paper-running">OFF</strong></div><div class="panel"><small>SCAN CYCLES COMPLETED</small><strong id="customer-paper-scan-count">0</strong></div><div class="panel"><small>COINS SCANNED LAST CYCLE</small><strong id="customer-paper-scanned">—</strong></div><div class="panel"><small>LAST SCAN TIME</small><strong id="customer-paper-last-scan">—</strong></div></div><div id="customer-paper-history" class="paper-history"><h4>Your trade history</h4><p class="notice">No personal paper trades yet.</p></div>';
    const before=panel.querySelector(".sub");panel.insertBefore(wrap,before||panel.lastChild);
    $("customer-paper-start").addEventListener("click",()=>customerPaperAction("start"));
    $("customer-paper-stop").addEventListener("click",()=>customerPaperAction("stop"));
    $("customer-paper-reset").addEventListener("click",()=>customerPaperAction("reset"));
  }
  async function customerPaperAction(action){
    const state=$("customer-paper-state"),button=$(action==="start"?"customer-paper-start":action==="stop"?"customer-paper-stop":"customer-paper-reset");
    if(!button||button.dataset.busy==="1")return;
    button.dataset.busy="1";button.disabled=true;
    const original=button.textContent;button.textContent=action==="start"?"Starting…":action==="stop"?"Stopping…":"Resetting…";
    try{
      const body=action==="stop"?{}:{initialCapital:Number($("customer-paper-capital")?.value||50)};
      const d=await customerRequest("/api/customer/paper/"+action,"POST",body);
      if(state)state.textContent=action==="start"?"Scanner started. The first scan is being queued.":action==="stop"?(d.stopping?"Stop requested. The current scan will safely finish stopping.":"Your personal scanner has stopped."):"Your virtual account has been reset and is stopped.";
      // Do not hold the controls hostage while the separate P&L/history refresh runs.
      Promise.resolve().then(()=>customerPnlState()).catch(()=>{});
    }catch(e){if(state)state.textContent=e.message||"Action failed.";}
    finally{button.dataset.busy="0";button.disabled=false;button.textContent=original;}
  }
  function renderCustomerTrades(trades){
    const targets=[$("customer-paper-history"),$("paper-history")].filter(Boolean);
    if(!targets.length)return;
    const rows=(Array.isArray(trades)?trades:[]).slice().sort((x,y)=>Date.parse(y.at||0)-Date.parse(x.at||0));
    targets.forEach(box=>{
      clearNode(box);
      const heading=document.createElement("h4");heading.textContent="Your completed paper trades";box.appendChild(heading);
      const intro=document.createElement("p");intro.className="sub";
      intro.textContent=rows.length+" completed simulated trade(s). Each row shows net result after trading fees and the slippage reserve. These are virtual trades, not exchange orders.";
      box.appendChild(intro);
      if(!rows.length){const p=document.createElement("p");p.className="notice";p.textContent="No completed personal paper trades yet. Scan cycles and estimated opportunities are not completed trades.";box.appendChild(p);return;}
      const wrap=document.createElement("div");wrap.className="table-wrap";
      const table=document.createElement("table"),thead=document.createElement("thead"),hr=document.createElement("tr");
      ["DATE / TIME (WAT)","PAIR","BUY EXCHANGE","SELL EXCHANGE","QUANTITY","BUY AVG","SELL AVG","FEES","SLIPPAGE RESERVE","NET P&L"].forEach(v=>{const th=document.createElement("th");th.textContent=v;hr.appendChild(th);});
      thead.appendChild(hr);table.appendChild(thead);
      const tbody=document.createElement("tbody");
      rows.slice(0,200).forEach(tr=>{
        const fee=(Number(tr.buyFee)||0)+(Number(tr.sellFee)||0);
        const qty=Number(tr.quantity)||0;
        const cells=[
          tr.at?new Date(tr.at).toLocaleString("en-NG",{timeZone:"Africa/Lagos"}):"—",
          String(tr.symbol||"—"),String(tr.buy||"—"),String(tr.sell||"—"),
          qty?qty.toLocaleString("en-US",{maximumFractionDigits:8}):"—",
          Number(tr.buyAverage)>0?price(tr.buyAverage):"—",
          Number(tr.sellAverage)>0?price(tr.sellAverage):"—",
          money(fee),money(tr.slippageReserveUsdt),money(tr.netPnl)
        ];
        const row=document.createElement("tr");
        cells.forEach((value,index)=>{const td=document.createElement("td");td.textContent=value;if(index===9)td.className=Number(tr.netPnl)>0?"positive":Number(tr.netPnl)<0?"negative":"";row.appendChild(td);});
        tbody.appendChild(row);
      });
      table.appendChild(tbody);wrap.appendChild(table);box.appendChild(wrap);
    });
  }
  function renderDailyEarnings(trades){
    const box=$("daily-earnings-history");if(!box)return;
    clearNode(box);
    const heading=document.createElement("h4");heading.textContent="Daily earnings history (Nigeria time)";box.appendChild(heading);
    const days=new Map();
    for(const trade of (Array.isArray(trades)?trades:[])){
      if(!trade.at)continue;
      const key=localDayKey(new Date(trade.at));
      if(!days.has(key))days.set(key,{date:key,profit:0,loss:0,net:0,fees:0,trades:0,wins:0,losses:0});
      const day=days.get(key),pnl=Number(trade.netPnl)||0;
      day.trades++;day.net+=pnl;day.profit+=Math.max(0,pnl);day.loss+=Math.max(0,-pnl);
      day.fees+=Number(trade.buyFee||0)+Number(trade.sellFee||0);
      if(pnl>0)day.wins++;else if(pnl<0)day.losses++;
    }
    if(!days.size){const p=document.createElement("p");p.className="notice";p.textContent="No completed paper trades recorded yet. Daily realized earnings will appear here after trades close.";box.appendChild(p);return;}
    const wrap=document.createElement("div");wrap.className="table-wrap";const table=document.createElement("table");
    const head=document.createElement("thead"),hr=document.createElement("tr");
    ["DATE (WAT)","TRADES","WINS / LOSSES","PROFIT","LOSS","NET EARNINGS","FEES"].forEach(v=>{const th=document.createElement("th");th.textContent=v;hr.appendChild(th);});head.appendChild(hr);table.appendChild(head);
    const body=document.createElement("tbody");
    [...days.values()].sort((a,b)=>b.date.localeCompare(a.date)).forEach(day=>{
      const row=document.createElement("tr");
      [day.date,String(day.trades),day.wins+" / "+day.losses,money(day.profit),money(day.loss),money(day.net),money(day.fees)].forEach((v,i)=>{
        const td=document.createElement("td");td.textContent=v;
        if(i===5)td.className=day.net>0?"positive":day.net<0?"negative":"";
        row.appendChild(td);
      });
      body.appendChild(row);
    });
    table.appendChild(body);wrap.appendChild(table);box.appendChild(wrap);
  }
  async function customerPnlState(){
    ensureCustomerPaperControls();
    const token=customerToken();if(!token)return;
    try{
      const d=await customerRequest("/api/customer/paper-summary");
      if(!d.initialized){
        renderPnlPlaceholder("not-started",d.message||"Create your personal paper account to begin.");
        const state=$("customer-paper-state");if(state)state.textContent=d.message||"Choose a starting balance of at least $50.";
        return;
      }
      const trades=Array.isArray(d.trades)?d.trades:[];
      const today=localDayKey(new Date());
      const todays=trades.filter(t=>t.at&&localDayKey(new Date(t.at))===today);
      const dailyProfit=todays.reduce((n,t)=>n+Math.max(0,Number(t.netPnl)||0),0);
      const dailyLoss=todays.reduce((n,t)=>n+Math.max(0,-(Number(t.netPnl)||0)),0);
      const dailyFees=todays.reduce((n,t)=>n+Number(t.buyFee||0)+Number(t.sellFee||0),0);
      const dailyPnl=d.dailyMarkToMarketPnl!==null&&d.dailyMarkToMarketPnl!==undefined&&Number.isFinite(Number(d.dailyMarkToMarketPnl))?Number(d.dailyMarkToMarketPnl):null;
      const dailyVals=[money(dailyProfit),money(dailyLoss),money(dailyProfit-dailyLoss),dailyPnl===null?"Waiting for fresh quotes":money(dailyPnl),String(todays.length),money(dailyFees)];
      const dailyLabels=["REALIZED PROFIT TODAY","REALIZED LOSS TODAY","NET REALIZED P&L TODAY","LIVE DAILY MARK-TO-MARKET","CLOSED TRADES TODAY","TRADING FEES TODAY"];
      const totalsVals=[money(d.realizedProfit),money(d.realizedLoss),money(d.realizedPnl),d.totalEquity==null?"Waiting for fresh quotes":money(d.totalEquity),d.totalPnl==null?"Waiting for fresh quotes":money(d.totalPnl),d.unrealizedPnl==null?"Waiting for fresh quotes":money(d.unrealizedPnl)];
      const totalLabels=["ALL-TIME REALIZED PROFIT","ALL-TIME REALIZED LOSS","ALL-TIME NET REALIZED P&L","CURRENT VIRTUAL EQUITY","TOTAL P&L VS STARTING BALANCE","UNREALIZED P&L"];
      for(const [id,labels,values] of [["paper-daily-summary",dailyLabels,dailyVals],["paper-total-summary",totalLabels,totalsVals]]){
        const grid=$(id);if(!grid)continue;grid.innerHTML=values.map(()=>'<div class="daily-card"><small></small><strong></strong></div>').join("");
        [...grid.children].forEach((el,i)=>{el.querySelector("small").textContent=labels[i];el.querySelector("strong").textContent=values[i];const v=Number(String(values[i]).replace(/[^0-9.-]/g,""));if([2,3,4].includes(i)&&Number.isFinite(v))el.querySelector("strong").className=v>0?"positive":v<0?"negative":"";});
      }
      const status=$("paper-pnl-status");if(status)status.textContent="Your private paper account · "+trades.length+" completed trade(s) · "+(Number(d.scannerState?.scans)||0)+" scan cycle(s) completed · "+(Number(d.scannerState?.scannedPairs)||0)+" pairs in last cycle · "+(Number(d.scannerState?.tradesExecutedLastCycle)||0)+" trade(s) in last cycle · "+(d.markToMarketFresh?"Live valuation updated "+(d.markToMarketUpdatedAt?new Date(d.markToMarketUpdatedAt).toLocaleTimeString():"just now"):"Showing last saved valuation")+(d.markToMarketStatus?" · "+d.markToMarketStatus:"")+". Realized P&L changes only when a simulated trade completes.";
      const state=$("customer-paper-state");
      if(state){
        const diag=d.scannerState?.executionDiagnostics;
        const funded=Number.isFinite(Number(d.fundedPairCount))?" · "+d.fundedPairCount+" funded coin(s) eligible for execution":"";
        const checks=diag
          ? funded+" · Execution checks: "+diag.pairsConsidered+" funded coins, "+diag.liveVenuePairs+" live, "+(diag.positiveNetRoutes||0)+" positive-net routes, "+(diag.tradesExecuted||0)+" trade(s) executed this cycle"
          : funded;
        state.textContent=(d.scannerEnabled?"RUNNING":"STOPPED")+" · Virtual equity "+(d.totalEquity==null?"awaiting fresh quotes":money(d.totalEquity))+" · "+(Number(d.scannerState?.scans)||0)+" completed scan cycle(s), "+(Number(d.scannerState?.scannedPairs)||0)+" pairs last cycle, "+(Number(d.scannerState?.tradesExecutedLastCycle)||0)+" trade(s) last cycle"+checks+" · "+(d.scannerState?.lastError||"No current safety warnings.");
      }
      const running=$("customer-paper-running");if(running){running.textContent=d.scannerEnabled?"ON":"OFF";running.className=d.scannerEnabled?"positive":"negative";}
      const cycles=$("customer-paper-scan-count");if(cycles)cycles.textContent=String(Number(d.scannerState?.scans)||0);
      const scanned=$("customer-paper-scanned");if(scanned)scanned.textContent=d.scannerState?.scannedPairs??"—";
      const last=$("customer-paper-last-scan");if(last)last.textContent=d.scannerState?.lastScanAt?new Date(d.scannerState.lastScanAt).toLocaleTimeString():"Waiting";
      if($("customer-paper-capital")&&d.initialCapital)$("customer-paper-capital").value=d.initialCapital;
      renderCustomerTrades(trades);
      renderDailyEarnings(trades);
    }catch(error){const status=$("paper-pnl-status");if(status)status.textContent=error.message||"Personal paper P&L temporarily unavailable.";}
  }
  function readManualScanHistory(){try{return JSON.parse(localStorage.getItem("icha_manual_scan_history")||"[]").slice(0,20);}catch(_){return [];}}
  function renderManualScanHistory(){
    const box=$("manual-scan-history-list");if(!box)return;
    const history=readManualScanHistory();clearNode(box);
    if(!history.length){const p=document.createElement("p");p.className="notice";p.textContent="No manual scans recorded yet. Run a scan above to start your history.";box.appendChild(p);return;}
    const table=document.createElement("table"),head=document.createElement("thead"),hr=document.createElement("tr");
    ["DATE / TIME","SCAN TYPE","PAIRS CHECKED","EXCHANGES ONLINE","$1+ ESTIMATES","BEST EST. NET","RESULT"].forEach(v=>{const th=document.createElement("th");th.textContent=v;hr.appendChild(th);});
    head.appendChild(hr);table.appendChild(head);const body=document.createElement("tbody");
    history.forEach(item=>{const row=document.createElement("tr");const vals=[new Date(item.at).toLocaleString(),item.mode==="single"?"Single coin":"All configured pairs",String(item.pairs),String(item.online)+"/5",String(item.qualifying),money(item.bestNet),item.result];vals.forEach((v,i)=>{const td=document.createElement("td");td.textContent=v;if(i===5)td.className=Number(item.bestNet)>0?"positive":"negative";row.appendChild(td);});body.appendChild(row);});
    table.appendChild(body);box.appendChild(table);
  }
  function saveManualScanHistory(mode,data,qualified,visible){
    const bestNet=(visible||[]).reduce((best,item)=>Math.max(best,Number(item.net)||0),-Infinity);
    const entry={at:data.checkedAt||new Date().toISOString(),mode,pairs:mode==="single"?1:Number(data.scanned)||60,online:Number((data.exchangesOnline||data.markets||[]).length)||0,qualifying:(qualified||[]).length,bestNet:Number.isFinite(bestNet)?bestNet:0,result:(qualified||[]).length?((qualified||[]).length+" meet the $1 target"):"No $1+ estimate"};
    try{const history=readManualScanHistory();history.unshift(entry);localStorage.setItem("icha_manual_scan_history",JSON.stringify(history.slice(0,20)));renderManualScanHistory();}catch(_){setStatus("Scan completed, but this browser could not save its history.");}
  }
  function setStatus(message) { const el=$("notice"); if(el) el.textContent=message; }
  function showError(message) {
    const rows=$("rows"); if(rows) rows.innerHTML='<tr><td colspan="7" class="empty"></td></tr>';
    const cell=rows&&rows.querySelector("td"); if(cell) cell.textContent=message;
    setStatus("Scan failed. Check your connection and try again.");
  }
  function renderRows(items, belowTarget=false) {
    const rows=$("rows"); if(!rows)return;
    if(!items.length){rows.innerHTML='<tr><td colspan="7" class="empty">No fully fillable opportunities found. Try a smaller trade size or scan again later.</td></tr>';return;}
    rows.innerHTML=items.map(()=>'<tr><td></td><td></td><td></td><td></td><td></td><td></td><td></td></tr>').join("");
    [...rows.querySelectorAll("tr")].forEach((tr,i)=>{
      const o=items[i], vals=[o.symbol.replace("USDT","/USDT"),o.buy,o.sell,price(o.buyPrice),price(o.sellPrice),money(o.fees),money(o.net)+" ("+Number(o.netPct).toFixed(3)+"%)"+(belowTarget?" · BELOW $1 TARGET":"")];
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
      $("online").textContent=(data.exchangesOnline||[]).length+"/5";
      const qualified=(data.opportunities||[]).filter(o=>qualifies(o,budget));
      const visible=qualified.length?qualified:(data.results||[]).map(r=>r.best).filter(Boolean).sort((a,b)=>Number(b.net)-Number(a.net)).slice(0,10);
      $("count").textContent=qualified.length?qualified.length+" meet $1 target":visible.length+" estimates below $1 target";
      $("last").textContent=new Date(data.checkedAt||Date.now()).toLocaleTimeString();
      renderRows(visible,qualified.length===0);
      saveManualScanHistory("all",data,qualified,visible);
      const marketCounts={Binance:0,Bybit:0,OKX:0,MEXC:0,Bitget:0};
      (data.results||[]).forEach(r=>(r.exchangesOnline||[]).forEach(x=>marketCounts[x]++));
      $("markets").innerHTML=Object.entries(marketCounts).map(([name,count])=>'<div class="market"><b></b><span></span></div>').join("");
      [...$("markets").querySelectorAll(".market")].forEach((el,i)=>{const e=Object.entries(marketCounts)[i];el.querySelector("b").textContent=e[0];el.querySelector("span").textContent=e[1]+" / "+data.scanned+" pairs available";});
      let note=(data.notice||"Read-only estimates only.")+(qualified.length?" Showing only opportunities with at least $1.00 estimated net profit after both trading fees. "+qualified.length+" pairs meet the target.":" No pair currently meets the $1.00 net-profit target. The table shows best estimates for diagnosis only; they are NOT trade signals.");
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
    $("online").textContent=(data.markets||[]).length+"/5";$("count").textContent=(data.opportunities||[]).length;$("last").textContent=new Date(data.checkedAt).toLocaleTimeString();
    const qualified=(data.opportunities||[]).filter(o=>qualifies(o,budget));
    const visible=qualified.length?qualified:(data.bestEstimate?[{...data.bestEstimate,symbol}]:[]);
    renderRows(visible,qualified.length===0);
    saveManualScanHistory("single",{...data,scanned:1},qualified,visible);
    $("markets").innerHTML=(data.markets||[]).map(()=>'<div class="market"><b></b><span></span></div>').join("");
    [...$("markets").querySelectorAll(".market")].forEach((el,i)=>{const m=data.markets[i];el.querySelector("b").textContent=m.exchange;el.querySelector("span").textContent="Bid "+price(m.bid)+" · Ask "+price(m.ask);});
    setStatus(data.notice+ (qualified.length?" "+qualified.length+" opportunity/opportunities meet the $1 target.":" No opportunity meets the $1 target. Showing the best estimate for diagnosis only; it is NOT a trade signal.")+" "+(data.errors||[]).join("; "));
  }
  window.addEventListener("icha:session-ready",()=>{customerPnlState();});
  function initDashboardViews(){
    const dashboard=$("customer-dashboard");
    const menu=dashboard?.querySelector(".customer-dashboard-menu nav");
    const pages=[...document.querySelectorAll("main>[data-dashboard-page]")];
    if(!menu||!pages.length)return;
    const links=[...menu.querySelectorAll('a[href^="#"]')];
    function selectView(hash,scroll){
      let id=(hash||"").replace(/^#/,"");
      if(!id||id==="scanner-workspace")id="manual-scan-workspace";
      const target=$(id)||$("manual-scan-workspace");
      const page=target?.closest("[data-dashboard-page]")||$("scanner-workspace");
      if(!page)return;
      pages.forEach(item=>{item.hidden=item!==page;});
      if(target===page)page.querySelectorAll("[hidden]").forEach(item=>{item.hidden=false;});
      [...page.children].forEach(child=>{
        if(target===page){child.hidden=false;return;}
        let selected=target;
        while(selected&&selected.parentElement!==page)selected=selected.parentElement;
        child.hidden=child!==selected;
      });
      links.forEach(link=>{
        const active=link.hash==="#"+id || (id==="manual-scan-workspace"&&link.hash==="#scanner-workspace");
        if(active)link.setAttribute("aria-current","page");
        else link.removeAttribute("aria-current");
      });
      if(scroll&&target)target.scrollIntoView({behavior:"smooth",block:"start"});
    }
    links.forEach(link=>link.addEventListener("click",event=>{
      const id=link.hash.slice(1),target=$(id);
      if(!target)return;
      event.preventDefault();
      history.replaceState(null,"","#"+id);
      selectView("#"+id,true);
      dashboard.querySelector("details")?.removeAttribute("open");
    }));
    window.addEventListener("hashchange",()=>selectView(location.hash,false));
    selectView(location.hash||"#scanner-workspace",false);
  }
  function init(){
    const btn=$("scan");if(btn)btn.addEventListener("click",e=>{e.preventDefault();scanAll();});
    const single=$("scan-one");if(single)single.addEventListener("click",e=>{e.preventDefault();scanSingle().catch(err=>showError(err.message));});
    const form=$("symbol");if(form)form.addEventListener("keydown",e=>{if(e.key==="Enter"){e.preventDefault();scanSingle().catch(err=>showError(err.message));}});
    initDashboardViews();
    renderManualScanHistory();
    const clearHistory=$("clear-manual-scan-history");if(clearHistory)clearHistory.addEventListener("click",()=>{localStorage.removeItem("icha_manual_scan_history");renderManualScanHistory();});
    customerPnlState();
    setInterval(()=>{if(customerToken())customerPnlState();},15000);
    setStatus("Scanner ready. Market estimates are read-only; customer paper accounts run separately in simulation only.");
  }
  if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",init,{once:true});else init();
  window.addEventListener("error",()=>showError("Page script error. Reload and try again."));
})();