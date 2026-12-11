(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  // Support Android WebViews without Element.replaceChildren().
  const clearNode = node => { while(node && node.firstChild) node.removeChild(node.firstChild); };
  const token = () => localStorage.getItem("icha_customer_access_token") || "";
  async function request(path, method="GET", body) {
    const accessToken=token();
    if(!accessToken) throw new Error("Sign in before using Bybit Testnet.");
    const response=await fetch(path,{
      method,
      headers:{Authorization:"Bearer "+accessToken,Accept:"application/json","Content-Type":"application/json"},
      body:body===undefined?undefined:JSON.stringify(body),
      cache:"no-store"
    });
    const data=await response.json().catch(()=>({}));
    if(!response.ok) throw new Error(data.error||"Testnet request failed.");
    return data;
  }
  function status(id,message,good=false) {
    const el=$(id);if(!el)return;
    el.textContent=message;el.className=good?"notice positive":"notice";
  }
  function addCell(row,value) {
    const cell=document.createElement("td");cell.textContent=String(value??"—");row.appendChild(cell);return cell;
  }
  function renderOrders(orders) {
    const root=$("bybit-testnet-orders");if(!root)return;
    clearNode(root);
    if(!Array.isArray(orders)||!orders.length){const p=document.createElement("p");p.className="muted";p.textContent="No Testnet orders have been recorded yet.";root.appendChild(p);return;}
    const wrap=document.createElement("div");wrap.className="table-wrap";
    const table=document.createElement("table");
    const head=document.createElement("thead"),hr=document.createElement("tr");
    ["Pair","Side","Quantity","Limit price","Status","Action"].forEach(x=>{const th=document.createElement("th");th.textContent=x;hr.appendChild(th);});
    head.appendChild(hr);table.appendChild(head);
    const body=document.createElement("tbody");
    for(const order of orders){
      const tr=document.createElement("tr");
      addCell(tr,order.symbol);addCell(tr,order.side);addCell(tr,order.qty);addCell(tr,order.price);addCell(tr,order.status);
      const action=addCell(tr,"");
      if(order.order_id&&String(order.order_id).startsWith("pending_")){
        const reconcile=document.createElement("button");reconcile.type="button";reconcile.className="secondary";reconcile.textContent="Reconcile";
        reconcile.dataset.action="refresh";reconcile.dataset.linkId=order.order_link_id;action.appendChild(reconcile);
      }else if(order.order_id&&!["Filled","Cancelled","Rejected","Deactivated","PartiallyFilledCanceled"].includes(order.status)){
        const refresh=document.createElement("button");refresh.type="button";refresh.className="secondary";refresh.textContent="Check";
        refresh.dataset.action="refresh";refresh.dataset.linkId=order.order_link_id;action.appendChild(refresh);
        const cancel=document.createElement("button");cancel.type="button";cancel.className="secondary";cancel.textContent="Cancel";cancel.style.marginLeft="6px";
        cancel.dataset.action="cancel";cancel.dataset.linkId=order.order_link_id;action.appendChild(cancel);
      }else action.textContent="—";
      body.appendChild(tr);
    }
    table.appendChild(body);wrap.appendChild(table);root.appendChild(wrap);
  }
  async function refreshConnection() {
    const data=await request("/api/customer/exchanges");
    const item=(data.connections||[]).find(x=>x.exchange_id==="bybit_testnet");
    if(!item){status("bybit-testnet-connection-status","No Bybit Testnet key connected.");return;}
    const when=item.last_verified_at?new Date(item.last_verified_at).toLocaleString():"not verified";
    status("bybit-testnet-connection-status","Bybit Testnet: "+item.connection_status+" · Last verified: "+when,item.connection_status==="verified");
  }
  async function disconnect() {
    const button=$("bybit-testnet-disconnect");
    if(!window.confirm("Disconnect your saved Bybit Testnet API key from ICHA Crypto Scanner?"))return;
    button.disabled=true;
    try{
      await request("/api/customer/exchanges/bybit-testnet","DELETE");
      status("bybit-testnet-connection-status","Bybit Testnet API key disconnected.");
    }catch(error){status("bybit-testnet-connection-status",error.message);}
    finally{button.disabled=false;}
  }
  async function refreshOrders() {
    const data=await request("/api/customer/testnet/bybit/orders");
    renderOrders(data.orders||[]);
  }
  async function connect(event) {
    event.preventDefault();
    const button=$("bybit-testnet-connect-submit");
    const apiKey=$("bybit-testnet-api-key")?.value.trim()||"";
    const secret=$("bybit-testnet-api-secret")?.value.trim()||"";
    if(!apiKey||!secret){status("bybit-testnet-connection-status","Enter both Testnet API credentials.");return;}
    if(!$("bybit-testnet-no-withdrawals")?.checked){status("bybit-testnet-connection-status","Confirm that this is a Testnet key and withdrawals/transfers are disabled.");return;}
    button.disabled=true;button.textContent="Verifying Testnet key…";
    try{
      const data=await request("/api/customer/exchanges/bybit-testnet/connect","POST",{apiKey,secret});
      $("bybit-testnet-connect-form").reset();
      status("bybit-testnet-connection-status",data.message+" Key ending …"+data.apiKeyLast4+".",true);
      await refreshOrders();
    }catch(error){status("bybit-testnet-connection-status",error.message);}
    finally{button.disabled=false;button.textContent="Verify and save Testnet key";}
  }
  async function verifySaved() {
    const button=$("bybit-testnet-verify-saved");button.disabled=true;
    try{
      const data=await request("/api/customer/exchanges/bybit-testnet/verify","POST",{});
      status("bybit-testnet-connection-status",data.message+" Key ending …"+data.apiKeyLast4+".",true);
    }catch(error){status("bybit-testnet-connection-status",error.message);}
    finally{button.disabled=false;}
  }
  async function placeOrder(event) {
    event.preventDefault();
    const button=$("bybit-testnet-order-submit");
    const symbol=$("bybit-testnet-symbol").value.trim().toUpperCase();
    const side=$("bybit-testnet-side").value;
    const qty=Number($("bybit-testnet-qty").value);
    const price=Number($("bybit-testnet-price").value);
    if(!Number.isFinite(qty)||!Number.isFinite(price)||qty<=0||price<=0){status("bybit-testnet-order-status","Enter a valid quantity and limit price.");return;}
    if(qty*price>25){status("bybit-testnet-order-status","Testnet safety cap is 25 USDT per order.");return;}
    button.disabled=true;button.textContent="Submitting to Testnet…";
    try{
      const requestId=crypto.randomUUID().replace(/-/g,"");
      const data=await request("/api/customer/testnet/bybit/order","POST",{symbol,side,qty,price,requestId});
      status("bybit-testnet-order-status",data.message||"Testnet order submitted.",true);
      await refreshOrders();
    }catch(error){status("bybit-testnet-order-status",error.message);}
    finally{button.disabled=false;button.textContent="Place Testnet limit order";}
  }
  async function handleOrderAction(event) {
    const button=event.target.closest("button[data-action]");
    if(!button)return;
    const action=button.dataset.action,linkId=button.dataset.linkId;
    button.disabled=true;
    try{
      const data=await request("/api/customer/testnet/bybit/orders/"+encodeURIComponent(linkId)+"/"+action,"POST",{});
      status("bybit-testnet-order-status",action==="cancel"?(data.message||"Cancel requested."):"Order status refreshed.",true);
      await refreshOrders();
    }catch(error){status("bybit-testnet-order-status",error.message);}
    finally{button.disabled=false;}
  }
  function init() {
    $("bybit-testnet-connect-form")?.addEventListener("submit",connect);
    $("bybit-testnet-verify-saved")?.addEventListener("click",verifySaved);
    $("bybit-testnet-disconnect")?.addEventListener("click",disconnect);
    $("bybit-testnet-order-form")?.addEventListener("submit",placeOrder);
    $("bybit-testnet-orders-refresh")?.addEventListener("click",()=>refreshOrders().catch(e=>status("bybit-testnet-order-status",e.message)));
    $("bybit-testnet-orders")?.addEventListener("click",handleOrderAction);
    window.addEventListener("icha:session-ready",()=>{refreshConnection().catch(()=>{});refreshOrders().catch(()=>{});});
    if(token()){refreshConnection().catch(()=>{});refreshOrders().catch(()=>{});}
  }
  if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",init,{once:true});else init();
})();
