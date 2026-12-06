(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const money = n => new Intl.NumberFormat("en-US",{style:"currency",currency:"USD",maximumFractionDigits:4}).format(Number(n)||0);
  const price = n => Number(n)>=100 ? money(n) : Number(n).toPrecision(7);
  const minimumNet = budget => Number(budget) * 0.02;
  const qualifies = (o, budget) => Number(o.net) >= minimumNet(budget);
  let busy = false;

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
    const btn=$("scan"); if(btn){btn.disabled=true;btn.textContent="Scanning 60 coins…";}
    renderRows([]);
    const timeout=setTimeout(()=>{},120000);
    try {
      const budget=$("budget")?.value||"100", fee=$("fee")?.value||"0.10";
      const target=minimumNet(budget);
      const response=await fetch("/api/scan-all?"+new URLSearchParams({budget,fee}),{cache:"no-store",headers:{Accept:"application/json"}});
      const data=await response.json(); if(!response.ok)throw new Error(data.error||"Scan failed.");
      $("online").textContent=(data.exchangesOnline||[]).length+"/3";
      const qualified=(data.opportunities||[]).filter(o=>qualifies(o,budget));
      $("count").textContent=qualified.length+" meet target";
      $("last").textContent=new Date(data.checkedAt||Date.now()).toLocaleTimeString();
      renderRows(qualified);
      const marketCounts={Binance:0,Bybit:0,OKX:0};
      (data.results||[]).forEach(r=>(r.exchangesOnline||[]).forEach(x=>marketCounts[x]++));
      $("markets").innerHTML=Object.entries(marketCounts).map(([name,count])=>'<div class="market"><b></b><span></span></div>').join("");
      [...$("markets").querySelectorAll(".market")].forEach((el,i)=>{const e=Object.entries(marketCounts)[i];el.querySelector("b").textContent=e[0];el.querySelector("span").textContent=e[1]+" / "+data.scanned+" pairs available";});
      let note=(data.notice||"Read-only estimates only.")+" Minimum target: "+money(target)+" estimated net ("+Number(target/Number(budget)*100).toFixed(2)+"% of budget). "+qualified.length+" pairs meet target; "+((data.opportunities||[]).length-qualified.length)+" are below target.";
      if(data.binanceCooldownSeconds>0)note+=" Binance is cooling down for about "+Math.ceil(data.binanceCooldownSeconds/60)+" minute(s) after a rate limit; Bybit and OKX continue scanning.";
      if(data.errors?.length)note+=" Exchange errors: "+data.errors.slice(0,5).map(e=>e.symbol+" "+e.exchange+": "+e.message).join(" | ");
      setStatus(note);
    } catch(e){showError(e.message||"Unable to scan markets.");}
    finally {clearTimeout(timeout);busy=false;if(btn){btn.disabled=false;btn.textContent="Scan all 60 coins";}}
  }
  async function scanSingle() {
    const symbol=$("symbol")?.value.trim().toUpperCase()||"BTCUSDT";
    const budget=$("budget")?.value||"100",fee=$("fee")?.value||"0.10",target=minimumNet(budget);
    const response=await fetch("/api/scan?"+new URLSearchParams({symbol,budget,fee}),{cache:"no-store"});
    const data=await response.json();if(!response.ok)throw new Error(data.error||"Scan failed.");
    $("online").textContent=(data.markets||[]).length+"/3";$("count").textContent=(data.opportunities||[]).length;$("last").textContent=new Date(data.checkedAt).toLocaleTimeString();
    const qualified=(data.opportunities||[]).filter(o=>qualifies(o,budget));
    renderRows(qualified.map(o=>({...o,symbol})));
    $("markets").innerHTML=(data.markets||[]).map(()=>'<div class="market"><b></b><span></span></div>').join("");
    [...$("markets").querySelectorAll(".market")].forEach((el,i)=>{const m=data.markets[i];el.querySelector("b").textContent=m.exchange;el.querySelector("span").textContent="Bid "+price(m.bid)+" · Ask "+price(m.ask);});
    setStatus(data.notice+" Minimum target: "+money(target)+" estimated net. "+qualified.length+" opportunity/opportunities meet target; "+((data.opportunities||[]).length-qualified.length)+" below target. "+(data.errors||[]).join("; "));
  }
  function init(){
    const btn=$("scan");if(btn)btn.addEventListener("click",e=>{e.preventDefault();scanAll();});
    const single=$("scan-one");if(single)single.addEventListener("click",e=>{e.preventDefault();scanSingle().catch(err=>showError(err.message));});
    const form=$("symbol");if(form)form.addEventListener("keydown",e=>{if(e.key==="Enter"){e.preventDefault();scanSingle().catch(err=>showError(err.message));}});
    setStatus("Scanner ready. Minimum target is 2% estimated net profit of your trade size (for example, $2 on $100). Only opportunities meeting the target are shown.");
  }
  if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",init,{once:true});else init();
  window.addEventListener("error",()=>showError("Page script error. Reload and try again."));
})();