const $=id=>document.getElementById(id);
function money(n){return new Intl.NumberFormat("en-US",{style:"currency",currency:"USD",maximumFractionDigits:4}).format(n)}
function price(n){return n>=100?money(n):n.toPrecision(7)}
$("scan").addEventListener("click",scan);
async function scan(){
 const btn=$("scan");btn.disabled=true;btn.textContent="Scanning…";
 $("rows").innerHTML='<tr><td colspan="6" class="empty">Fetching exchange order books…</td></tr>';
 try{
  const params=new URLSearchParams({symbol:$("symbol").value.trim(),budget:$("budget").value,fee:$("fee").value});
  const r=await fetch("/api/scan?"+params);const d=await r.json();if(!r.ok)throw Error(d.error||"Scan failed");
  $("online").textContent=d.markets.length+"/3";$("count").textContent=d.opportunities.length;
  $("last").textContent=new Date(d.checkedAt).toLocaleTimeString();
  $("markets").innerHTML=d.markets.map(m=>`<div class="market"><b>${m.exchange}</b><span>Bid ${price(m.bid)} · Ask ${price(m.ask)}</span></div>`).join("")+(d.errors.length?`<div class="market"><b>Unavailable</b><span>${d.errors.join("; ")}</span></div>`:"");
  $("rows").innerHTML=d.opportunities.length?d.opportunities.map(o=>`<tr><td>${o.buy}</td><td>${o.sell}</td><td>${price(o.buyPrice)}</td><td>${price(o.sellPrice)}</td><td>${money(o.fees)}</td><td class="${o.net>=0?"positive":"negative"}">${money(o.net)} (${o.netPct.toFixed(3)}%)</td></tr>`).join(""):'<tr><td colspan="6" class="empty">No fully fillable cross-exchange opportunities found for this size.</td></tr>';
  $("notice").textContent=d.notice;
 }catch(e){$("rows").innerHTML=`<tr><td colspan="6" class="empty">${e.message}</td></tr>`}
 finally{btn.disabled=false;btn.textContent="Scan markets"}
}