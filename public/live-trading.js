(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  // Support Android WebViews without Element.replaceChildren().
  const clearNode = node => { while(node && node.firstChild) node.removeChild(node.firstChild); };
  const token = () => localStorage.getItem("icha_customer_access_token") || "";
  async function request(path, method="GET", body) {
    if (!token()) throw new Error("Sign in to use real-money trading.");
    const response = await fetch(path, {
      method,
      headers:{Authorization:"Bearer "+token(),Accept:"application/json","Content-Type":"application/json"},
      body:body===undefined?undefined:JSON.stringify(body),
      cache:"no-store"
    });
    const data=await response.json().catch(()=>({}));
    if(!response.ok && response.status!==202) throw new Error(data.error||"Live trading request failed.");
    return data;
  }
  function status(message,good=false) {
    const el=$("bybit-live-status");if(!el)return;
    el.textContent=message;el.className=good?"notice positive":"notice";
  }
  function fmt(value){return Number(value||0).toLocaleString(undefined,{maximumFractionDigits:8});}
  function addCell(row,value){const td=document.createElement("td");td.textContent=String(value??"—");row.appendChild(td);return td;}
  async function loadAccount(){
    const symbol=$("bybit-live-symbol").value.trim().toUpperCase();
    status("Checking Bybit mainnet permissions, balances and pair rules…");
    try{
      const data=await request("/api/customer/live/bybit/account?symbol="+encodeURIComponent(symbol));
      const usdt=data.balances.USDT,base=data.balances[data.baseCoin];
      $("bybit-live-account").textContent="LIVE MAINNET · "+data.accountType+" · USDT available: "+fmt(usdt.available)+" · "+data.baseCoin+" available: "+fmt(base.available);
      $("bybit-live-rules").textContent="Pair rules: min qty "+data.instrument.minOrderQty+" · qty step "+data.instrument.qtyStep+" · tick size "+data.instrument.tickSize+" · min order value "+(data.instrument.minOrderAmt||"not specified")+" USDT. Maximum ICHA order value: "+data.maxOrderNotionalUsdt+" USDT and 30% of available asset balance.";
      status("Bybit Spot trading permission verified. This page uses your real Bybit account; no order has been placed.",true);
    }catch(error){
      $("bybit-live-account").textContent="Live balance unavailable.";
      status(error.message);
    }
  }
  function renderOrders(orders){
    const root=$("bybit-live-orders");clearNode(root);
    if(!Array.isArray(orders)||!orders.length){const p=document.createElement("p");p.className="muted";p.textContent="No live orders recorded.";root.appendChild(p);return;}
    const wrap=document.createElement("div");wrap.className="table-wrap";
    const table=document.createElement("table"),head=document.createElement("thead"),hr=document.createElement("tr");
    ["Pair","Side","Qty","Limit price","Status","Action"].forEach(x=>{const th=document.createElement("th");th.textContent=x;hr.appendChild(th);});
    head.appendChild(hr);table.appendChild(head);
    const body=document.createElement("tbody");
    for(const order of orders){
      const tr=document.createElement("tr");
      addCell(tr,order.symbol);addCell(tr,order.side);addCell(tr,order.qty);addCell(tr,order.price);addCell(tr,order.status);
      const action=addCell(tr,"");
      if(String(order.order_id||"").startsWith("pending_")||["Submitting","Unknown","PendingReconciliation"].includes(order.status)){
        const b=document.createElement("button");b.type="button";b.className="secondary";b.textContent="Reconcile";b.dataset.action="refresh";b.dataset.linkId=order.order_link_id;action.appendChild(b);
      }else if(!["Filled","Cancelled","Rejected","Deactivated","PartiallyFilledCanceled"].includes(order.status)){
        const check=document.createElement("button");check.type="button";check.className="secondary";check.textContent="Check";check.dataset.action="refresh";check.dataset.linkId=order.order_link_id;action.appendChild(check);
        const cancel=document.createElement("button");cancel.type="button";cancel.className="secondary";cancel.textContent="Cancel";cancel.style.marginLeft="6px";cancel.dataset.action="cancel";cancel.dataset.linkId=order.order_link_id;action.appendChild(cancel);
      }else action.textContent="—";
      body.appendChild(tr);
    }
    table.appendChild(body);wrap.appendChild(table);root.appendChild(wrap);
  }
  async function loadOrders(){
    const data=await request("/api/customer/live/bybit/orders");
    renderOrders(data.orders||[]);
  }
  function requestIdFor(order){
    const key="icha_live_pending_order";
    try{
      const saved=JSON.parse(localStorage.getItem(key)||"null");
      if(saved&&saved.symbol===order.symbol&&saved.side===order.side&&Number(saved.qty)===order.qty&&Number(saved.price)===order.price&&/^[a-f0-9]{32}$/.test(saved.requestId))return saved.requestId;
    }catch(_){}
    const bytes=new Uint8Array(16);crypto.getRandomValues(bytes);
    const requestId=Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("");
    localStorage.setItem(key,JSON.stringify({...order,requestId}));
    return requestId;
  }
  async function submitOrder(event){
    event.preventDefault();
    const button=$("bybit-live-submit");
    if(!$("bybit-live-confirm").checked){status("Tick the real-money authorization checkbox before submitting.");return;}
    const symbol=$("bybit-live-symbol").value.trim().toUpperCase();
    const side=$("bybit-live-side").value;
    const qty=Number($("bybit-live-qty").value),price=Number($("bybit-live-price").value);
    if(!Number.isFinite(qty)||qty<=0||!Number.isFinite(price)||price<=0){status("Enter a valid positive quantity and limit price.");return;}
    if(!window.confirm("REAL MONEY WARNING\\n\\nYou are about to submit a "+side+" "+symbol+" Spot LIMIT order on your real Bybit account. This may execute and lose money. ICHA will not move funds between exchanges. Continue?"))return;
    button.disabled=true;button.textContent="Submitting to Bybit…";
    const order={symbol,side,qty,price};
    try{
      const requestId=requestIdFor(order);
      const data=await request("/api/customer/live/bybit/orders","POST",{...order,requestId,confirmRealMoney:true});
      status(data.message||"Live order request processed.",!data.pendingReconciliation);
      if(!data.pendingReconciliation)localStorage.removeItem("icha_live_pending_order");
      $("bybit-live-confirm").checked=false;
      await loadOrders();await loadAccount();
    }catch(error){status(error.message+" If the request timed out, do not retry with different order details; reconcile the pending order first.");}
    finally{button.disabled=false;button.textContent="Place real Bybit Spot limit order";}
  }
  async function orderAction(button){
    const linkId=button.dataset.linkId,action=button.dataset.action;
    button.disabled=true;
    try{
      const data=await request("/api/customer/live/bybit/orders/"+encodeURIComponent(linkId)+"/"+action,"POST",{});
      status(data.message||"Order updated.",true);await loadOrders();
    }catch(error){status(error.message);}
    finally{button.disabled=false;}
  }
  function loadLivePanel(){
    if(!token())return;
    loadAccount().catch(e=>status(e.message));
    loadOrders().catch(e=>status(e.message));
  }
  document.addEventListener("DOMContentLoaded",()=>{
    $("bybit-live-refresh")?.addEventListener("click",()=>loadAccount().catch(e=>status(e.message)));
    $("bybit-live-orders-refresh")?.addEventListener("click",()=>loadOrders().catch(e=>status(e.message)));
    $("bybit-live-symbol")?.addEventListener("change",()=>loadAccount().catch(e=>status(e.message)));
    $("bybit-live-order-form")?.addEventListener("submit",submitOrder);
    $("bybit-live-orders")?.addEventListener("click",event=>{
      const button=event.target.closest("button[data-action]");if(button)orderAction(button);
    });
    if(token())loadLivePanel();
  });
  window.addEventListener("icha:session-ready",loadLivePanel);
})();