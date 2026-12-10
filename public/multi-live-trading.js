(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const token = () => localStorage.getItem("icha_customer_access_token") || "";
  const exchanges = ["binance","okx","mexc","bitget"];
  let savedPending = null;
  try { savedPending = JSON.parse(localStorage.getItem("icha_multi_live_pending_order") || "null"); } catch (_) {}
  const state = { account:null, pending:savedPending && /^[a-f0-9]{32}$/i.test(savedPending.requestId || "") ? savedPending : null, busy:false };
  async function request(path,method="GET",body) {
    if(!token()) throw new Error("Sign in before using manual live trading.");
    const response=await fetch(path,{method,headers:{Authorization:"Bearer "+token(),Accept:"application/json","Content-Type":"application/json"},body:body===undefined?undefined:JSON.stringify(body),cache:"no-store"});
    const data=await response.json().catch(()=>({}));
    if(!response.ok&&response.status!==202){const error=new Error(data.error||"Exchange request failed.");error.status=response.status;throw error;}
    return data;
  }
  function current(){return $("multi-live-exchange")?.value||"binance";}
  function say(message,good=false){const el=$("multi-live-status");if(el){el.textContent=message;el.className=good?"notice positive":"notice";}}
  function fmt(n){return Number(n||0).toLocaleString(undefined,{maximumFractionDigits:8});}
  function makePanel(){
    const root=$("other-exchange-connections");
    if(!root||$("multi-live-panel"))return;
    const panel=document.createElement("section");
    panel.id="multi-live-panel";panel.className="panel";panel.style.marginTop="18px";
    panel.innerHTML = `
      <div class="section-head"><div><p class="eyebrow">MANUAL REAL-MONEY EXECUTION</p><h3>Binance · OKX · MEXC · Bitget Spot</h3></div><span class="muted">Mainnet · manual orders only</span></div>
      <p class="warning"><b>Real funds:</b> Orders below are sent to your selected exchange. ICHA does not move funds between exchanges, borrow, use leverage, trade Futures, or withdraw funds. Use API keys with Spot trading permission only; disable withdrawals and all transfers in the exchange. This connection check confirms API/balance access; it cannot independently prove the exchange key's withdrawal scopes are disabled.</p>
      <div class="field"><label for="multi-live-exchange">EXCHANGE</label><select id="multi-live-exchange"><option value="binance">Binance</option><option value="okx">OKX</option><option value="mexc">MEXC</option><option value="bitget">Bitget</option></select></div>
      <div class="field"><label for="multi-live-symbol">USDT SPOT PAIR</label><input id="multi-live-symbol" value="BTCUSDT" maxlength="20" autocapitalize="characters"></div>
      <button id="multi-live-refresh-account" type="button" class="secondary">Check available Spot balance</button>
      <p id="multi-live-account" class="notice">Sign in and connect an exchange to check your balance.</p>
      <h4>Place a manual Spot limit order</h4>
      <p class="sub">Limit: $25 USDT per order and no more than 30% of the available balance for the side you choose. Pair minimums and precision are checked by the exchange adapter. A limit order may remain open or may not fill.</p>
      <form id="multi-live-order-form" class="customer-auth" autocomplete="off">
        <label for="multi-live-side">Side</label><select id="multi-live-side"><option value="Buy">Buy</option><option value="Sell">Sell</option></select>
        <label for="multi-live-qty">Quantity (coin)</label><input id="multi-live-qty" type="number" min="0.00000001" step="any" required>
        <label for="multi-live-price">Limit price (USDT)</label><input id="multi-live-price" type="number" min="0.00000001" step="any" required>
        <label style="display:flex;align-items:flex-start;gap:10px"><input id="multi-live-confirm" type="checkbox" required style="width:auto;margin-top:3px"> I understand this sends a real Spot limit order on the selected exchange and authorise this specific order.</label>
        <button id="multi-live-submit" type="submit">Place real Spot limit order</button>
      </form>
      <p id="multi-live-status" class="notice" aria-live="polite">No real order will be sent until you confirm it above and approve the browser confirmation.</p>
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap"><h4>Order history</h4><button id="multi-live-refresh-orders" type="button" class="secondary">Refresh order history</button></div>
      <div id="multi-live-orders" class="paper-history"><p class="muted">Connect an exchange to view orders placed through ICHA.</p></div>`;
    root.appendChild(panel);
    for(const exchange of exchanges){
      if(exchange==="bitget"||$(exchange+"-verify-saved"))continue;
      const card=$(exchange+"-connect-form")?.parentElement;
      if(!card)continue;
      const button=document.createElement("button");button.type="button";button.className="secondary";button.id=exchange+"-verify-saved";button.textContent="Verify saved connection";
      button.addEventListener("click",()=>verifySaved(exchange,button));
      card.appendChild(button);
    }
    $("multi-live-exchange").addEventListener("change",()=>{state.pending=null;$("multi-live-account").textContent="Refresh to load the selected exchange balance.";loadOrders().catch(e=>say(e.message));});
    $("multi-live-refresh-account").addEventListener("click",()=>loadAccount().catch(e=>say(e.message)));
    $("multi-live-refresh-orders").addEventListener("click",()=>loadOrders().catch(e=>say(e.message)));
    $("multi-live-symbol").addEventListener("change",()=>loadAccount().catch(e=>say(e.message)));
    $("multi-live-order-form").addEventListener("submit",submitOrder);
    $("multi-live-orders").addEventListener("click",event=>{const b=event.target.closest("button[data-action]");if(b)orderAction(b).catch(e=>say(e.message));});
  }
  async function verifySaved(exchange,button){
    if(!token()){say("Sign in first.");return;}
    button.disabled=true;
    try{const data=await request("/api/customer/exchanges/"+exchange+"/verify","POST",{});say(data.message||exchange.toUpperCase()+" account verified.",true);}
    catch(error){say(error.message);}
    finally{button.disabled=false;}
  }
  async function loadAccount(){
    const exchange=current(),symbol=$("multi-live-symbol").value.trim().toUpperCase();
    $("multi-live-account").textContent="Checking "+exchange.toUpperCase()+" Spot balance and market rules…";
    const data=await request("/api/customer/live/"+exchange+"/account?symbol="+encodeURIComponent(symbol));
    state.account=data;
    const b=data.balances||{};
    $("multi-live-account").textContent="LIVE MAINNET · "+exchange.toUpperCase()+" · "+data.market+" · "+data.quoteCoin+" available: "+fmt(b[data.quoteCoin]?.available)+" · "+data.baseCoin+" available: "+fmt(b[data.baseCoin]?.available)+" · Last price: "+fmt(data.lastPrice)+" · ICHA order cap: 25 USDT / 30% available balance.";
    say("Balance access succeeded. No order has been placed.",true);
  }
  function renderOrders(orders){
    const root=$("multi-live-orders");root.replaceChildren();
    if(!orders.length){const p=document.createElement("p");p.className="muted";p.textContent="No manual live orders recorded for this exchange.";root.appendChild(p);return;}
    const wrap=document.createElement("div");wrap.className="table-wrap";
    const table=document.createElement("table"),thead=document.createElement("thead"),hr=document.createElement("tr");
    ["Pair","Side","Quantity","Price","Status","Actions"].forEach(x=>{const th=document.createElement("th");th.textContent=x;hr.appendChild(th);});thead.appendChild(hr);table.appendChild(thead);
    const tbody=document.createElement("tbody");
    for(const order of orders){
      const tr=document.createElement("tr");
      for(const value of [order.symbol,order.side,order.qty,order.price,order.status]){const td=document.createElement("td");td.textContent=String(value??"—");tr.appendChild(td);}
      const td=document.createElement("td");
      if(String(order.order_id||"").startsWith("pending_")||["Submitting","Unknown","PendingReconciliation"].includes(order.status)){const p=document.createElement("span");p.textContent="Submission uncertain · ";td.appendChild(p);const b=document.createElement("button");b.type="button";b.className="secondary";b.textContent="Reconcile";b.dataset.action="refresh";b.dataset.linkId=order.order_link_id;td.appendChild(b);}
      else if(!["closed","filled","canceled","cancelled","rejected","Cancelled","Filled","Rejected"].includes(String(order.status))){for(const [action,label] of [["refresh","Refresh"],["cancel","Cancel"]]){const b=document.createElement("button");b.type="button";b.className="secondary";b.textContent=label;b.dataset.action=action;b.dataset.linkId=order.order_link_id;b.style.marginRight="5px";td.appendChild(b);}}
      else td.textContent="—";
      tr.appendChild(td);tbody.appendChild(tr);
    }
    table.appendChild(tbody);wrap.appendChild(table);root.appendChild(wrap);
  }
  async function loadOrders(){const data=await request("/api/customer/live/"+current()+"/orders");const rows=data.orders||[];if(state.pending&&state.pending.exchange===current()&&rows.some(row=>row.order_link_id==="icha_"+state.pending.requestId&&(row.status==="Rejected"||!String(row.order_id||"").startsWith("pending_")) )){state.pending=null;localStorage.removeItem("icha_multi_live_pending_order");}renderOrders(rows);}
  function requestId(){
    if(state.pending)return state.pending.requestId;
    const bytes=new Uint8Array(16);crypto.getRandomValues(bytes);
    const id=Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("");
    state.pending={requestId:id,exchange:current(),symbol:$("multi-live-symbol").value.trim().toUpperCase(),side:$("multi-live-side").value,qty:Number($("multi-live-qty").value),price:Number($("multi-live-price").value)};
    localStorage.setItem("icha_multi_live_pending_order",JSON.stringify(state.pending));
    return id;
  }
  async function submitOrder(event){
    event.preventDefault();
    if(state.busy)return;
    if(!$("multi-live-confirm").checked){say("Tick the real-money authorisation checkbox before submitting.");return;}
    const order={symbol:$("multi-live-symbol").value.trim().toUpperCase(),side:$("multi-live-side").value,qty:Number($("multi-live-qty").value),price:Number($("multi-live-price").value)};
    if(!order.symbol||!Number.isFinite(order.qty)||order.qty<=0||!Number.isFinite(order.price)||order.price<=0){say("Enter a valid pair, quantity and price.");return;}
    if(state.pending&&(state.pending.exchange!==current()||state.pending.symbol!==order.symbol||state.pending.side!==order.side||state.pending.qty!==order.qty||state.pending.price!==order.price)){say("A previous submission is still unresolved. Refresh order history and check the exchange app before starting another order.");return;}
    const notional=order.qty*order.price;
    if(notional>25+1e-8){say("The maximum ICHA manual live order is 25 USDT.");return;}
    if(!window.confirm("REAL MONEY WARNING\n\nSubmit a "+order.side+" "+order.symbol+" Spot LIMIT order on "+current().toUpperCase()+"? It may execute using real funds. No exchange-to-exchange transfer will occur. Continue?"))return;
    state.busy=true;const button=$("multi-live-submit");button.disabled=true;button.textContent="Submitting securely…";
    try{
      const id=requestId();
      const data=await request("/api/customer/live/"+current()+"/orders","POST",{...order,requestId:id,confirmRealMoney:true});
      if(data.pendingReconciliation){say(data.message);return;}
      state.pending=null;localStorage.removeItem("icha_multi_live_pending_order");$("multi-live-confirm").checked=false;
      say(data.message||"Order request processed.",true);
      await loadOrders();await loadAccount();
    }catch(error){if(error.status===400){state.pending=null;localStorage.removeItem("icha_multi_live_pending_order");}say(error.message+" If the exchange timed out, do not submit a new order; check the exchange app and refresh history.");}
    finally{state.busy=false;button.disabled=false;button.textContent="Place real Spot limit order";}
  }
  async function orderAction(button){
    const action=button.dataset.action,linkId=button.dataset.linkId;
    button.disabled=true;
    try{
      const data=await request("/api/customer/live/"+current()+"/orders/"+encodeURIComponent(linkId)+"/"+action,"POST",{});
      say(data.message||"Order updated.",true);await loadOrders();
    }finally{button.disabled=false;}
  }
  function load(){
    if(!token())return;
    loadAccount().catch(e=>say(e.message));
    loadOrders().catch(e=>say(e.message));
  }
  document.addEventListener("DOMContentLoaded",()=>{try{state.pending=JSON.parse(localStorage.getItem("icha_multi_live_pending_order")||"null");}catch(_){state.pending=null;}makePanel();if(state.pending)say("An earlier order request is unresolved. Check that exchange account before attempting another order.");if(token())load();});
  window.addEventListener("icha:session-ready",()=>{if(!$("multi-live-panel"))makePanel();load();});
})();