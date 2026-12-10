(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const token = () => localStorage.getItem("icha_customer_access_token") || "";
  async function request(path, method="GET", body) {
    const accessToken=token();
    if(!accessToken) throw new Error("Sign in before connecting an exchange.");
    const response=await fetch(path,{
      method,
      headers:{Authorization:"Bearer "+accessToken,Accept:"application/json","Content-Type":"application/json"},
      body:body?JSON.stringify(body):undefined,
      cache:"no-store"
    });
    const data=await response.json().catch(()=>({}));
    if(!response.ok) throw new Error(data.error||"Exchange connection request failed.");
    return data;
  }
  function status(exchange,message,good=false) {
    const el=$(exchange+"-connection-status");
    if(el){el.textContent=message;el.className=good?"notice positive":"notice";}
  }
  async function refresh() {
    if(!token()) return;
    try {
      const data=await request("/api/customer/exchanges");
      for(const exchange of ["bybit","binance","okx","mexc","bitget"]) {
        const item=(data.connections||[]).find(x=>x.exchange_id===exchange);
        if(!item){status(exchange,"No "+exchange.toUpperCase()+" account connected yet.");continue;}
        const when=item.last_verified_at?new Date(item.last_verified_at).toLocaleString():"not verified";
        const verified=item.connection_status==="verified";
        status(exchange,exchange.toUpperCase()+" connection: "+item.connection_status+" · Last verified: "+when,verified);
      }
    } catch(error) {
      for(const exchange of ["bybit","binance","okx","mexc","bitget"]) status(exchange,error.message);
    }
  }
  async function connectBybit(event) {
    event.preventDefault();
    const button=$("bybit-connect-submit");
    const apiKey=$("bybit-api-key")?.value.trim()||"";
    const secret=$("bybit-api-secret")?.value.trim()||"";
    if(!apiKey||!secret){status("bybit","Enter both your Bybit API key and secret.");return;}
    if(!$("bybit-no-withdrawals")?.checked){status("bybit","Confirm that withdrawals and transfers are disabled.");return;}
    button.disabled=true;button.textContent="Verifying securely…";
    status("bybit","Checking your Bybit account. No orders will be placed.");
    try {
      const data=await request("/api/customer/exchanges/bybit/connect","POST",{apiKey,secret});
      $("bybit-connect-form").reset();
      status("bybit",data.message+" Key mode: "+(data.readOnly?"read-only":data.spotTradeEnabled?"spot trading permission enabled":"no spot-trading permission")+".",true);
    } catch(error){status("bybit",error.message||"Could not connect Bybit.");}
    finally{button.disabled=false;button.textContent="Connect and verify Bybit";}
  }
  async function verifyBybit() {
    const button=$("bybit-verify-saved");button.disabled=true;
    try {
      const data=await request("/api/customer/exchanges/bybit/verify","POST",{});
      status("bybit",data.message+" Key: …"+data.apiKeyLast4+" · "+(data.readOnly?"read-only":data.spotTradeEnabled?"SpotTrade enabled":"SpotTrade not enabled")+".",true);
    } catch(error){status("bybit",error.message||"Could not verify saved Bybit connection.");}
    finally{button.disabled=false;}
  }
  async function connectBitget(event) {
    event.preventDefault();
    const button=$("bitget-connect-submit");
    const apiKey=$("bitget-api-key")?.value.trim()||"";
    const secret=$("bitget-api-secret")?.value.trim()||"";
    const passphrase=$("bitget-passphrase")?.value||"";
    if(!apiKey||!secret||!passphrase){status("bitget","Enter the Bitget API key, secret and passphrase.");return;}
    if(!$("bitget-no-withdrawals")?.checked){status("bitget","Confirm that withdrawals and transfers are disabled.");return;}
    button.disabled=true;button.textContent="Verifying securely…";
    status("bitget","Verifying Bitget permissions. No orders will be placed.");
    try {
      const data=await request("/api/customer/exchanges/bitget/connect","POST",{apiKey,secret,passphrase});
      $("bitget-connect-form").reset();
      status("bitget",data.message+" Key: …"+data.apiKeyLast4+".",true);
    } catch(error){status("bitget",error.message||"Could not verify Bitget.");}
    finally{button.disabled=false;button.textContent="Connect and verify Bitget";}
  }
  async function verifyBitget() {
    const button=$("bitget-verify-saved");button.disabled=true;
    try {
      const data=await request("/api/customer/exchanges/bitget/verify","POST",{});
      status("bitget",data.message+" Key: …"+data.apiKeyLast4+".",true);
    } catch(error){status("bitget",error.message||"Could not verify saved Bitget connection.");}
    finally{button.disabled=false;}
  }
  async function disconnect(exchange) {
    const button=$(exchange+"-disconnect");
    if(!window.confirm("Disconnect your saved "+exchange.toUpperCase()+" API key from ICHA Crypto Scanner?"))return;
    button.disabled=true;
    try {
      await request("/api/customer/exchanges/"+exchange,"DELETE");
      status(exchange,"Your "+exchange.toUpperCase()+" API connection has been disconnected.");
    } catch(error){status(exchange,error.message||"Could not disconnect "+exchange.toUpperCase()+".");}
    finally{button.disabled=false;}
  }
  async function connectOther(exchange,event) {
    event.preventDefault();
    const button=$(exchange+"-connect-submit");
    const apiKey=$(exchange+"-api-key")?.value.trim()||"";
    const secret=$(exchange+"-api-secret")?.value.trim()||"";
    const passphrase=exchange==="okx"?$("okx-passphrase")?.value||"":null;
    if(!apiKey||!secret||(exchange==="okx"&&!passphrase)){status(exchange,"Enter all required "+exchange.toUpperCase()+" API credentials.");return;}
    if(!$(exchange+"-no-withdrawals")?.checked){status(exchange,"Confirm the exchange permission warning before connecting.");return;}
    button.disabled=true;button.textContent="Verifying securely…";
    status(exchange,"Checking the exchange API permissions. No orders, transfers or withdrawals will be made.");
    try {
      const data=await request("/api/customer/exchanges/"+exchange+"/connect","POST",{apiKey,secret,passphrase});
      $(exchange+"-connect-form").reset();
      status(exchange,data.message+" Key: …"+data.apiKeyLast4+".",true);
    } catch(error){status(exchange,error.message||"Could not verify "+exchange.toUpperCase()+" connection.");}
    finally{button.disabled=false;button.textContent="Connect and verify "+exchange.toUpperCase();}
  }
  async function verifyOther(exchange) {
    const button=$(exchange+"-verify-saved");button.disabled=true;
    try {
      const data=await request("/api/customer/exchanges/"+exchange+"/verify","POST",{});
      status(exchange,data.message+" Key: …"+data.apiKeyLast4+".",true);
    } catch(error){status(exchange,error.message||"Could not verify saved "+exchange.toUpperCase()+" connection.");}
    finally{button.disabled=false;}
  }
  function init() {
    $("bybit-connect-form")?.addEventListener("submit",connectBybit);
    $("bybit-verify-saved")?.addEventListener("click",verifyBybit);
    $("bitget-connect-form")?.addEventListener("submit",connectBitget);
    $("bitget-verify-saved")?.addEventListener("click",verifyBitget);
    $("bitget-disconnect")?.addEventListener("click",()=>disconnect("bitget"));
    for(const exchange of ["binance","okx","mexc"]) {
      $(exchange+"-connect-form")?.addEventListener("submit",event=>connectOther(exchange,event));
      $(exchange+"-verify-saved")?.addEventListener("click",()=>verifyOther(exchange));
      $(exchange+"-disconnect")?.addEventListener("click",()=>disconnect(exchange));
    }
    $("bybit-disconnect")?.addEventListener("click",()=>disconnect("bybit"));
    window.addEventListener("icha:session-ready",refresh);
    if(token())refresh();
  }
  if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",init,{once:true});else init();
})();