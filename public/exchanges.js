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
  function status(message,good=false) {
    const el=$("bybit-connection-status");
    if(el){el.textContent=message;el.className=good?"notice positive":"notice";}
  }
  async function refresh() {
    if(!token()) return;
    try {
      const data=await request("/api/customer/exchanges");
      const bybit=(data.connections||[]).find(item=>item.exchange_id==="bybit");
      if(!bybit){status("No Bybit account is connected yet.");return;}
      const when=bybit.last_verified_at?new Date(bybit.last_verified_at).toLocaleString():"not yet verified";
      status("Bybit connection: "+bybit.connection_status+" · Last verified: "+when,bybit.connection_status==="verified");
    } catch(error){status(error.message);}
  }
  async function connect(event) {
    event.preventDefault();
    const button=$("bybit-connect-submit");
    const apiKey=$("bybit-api-key")?.value.trim()||"";
    const secret=$("bybit-api-secret")?.value.trim()||"";
    if(!apiKey||!secret){status("Enter both your Bybit API key and secret.");return;}
    if(!$("bybit-no-withdrawals")?.checked){status("Confirm that withdrawals are disabled on this API key.");return;}
    button.disabled=true;button.textContent="Verifying securely…";
    status("Checking your Bybit account. No orders will be placed.");
    try {
      const data=await request("/api/customer/exchanges/bybit/connect","POST",{apiKey,secret});
      $("bybit-connect-form").reset();
      status(data.message+" Key mode: "+(data.readOnly?"read-only":data.spotTradeEnabled?"spot trading permission enabled":"no spot-trading permission")+".",true);
    } catch(error){status(error.message||"Could not connect Bybit.");}
    finally{button.disabled=false;button.textContent="Connect and verify Bybit";}
  }
  async function verify() {
    const button=$("bybit-verify-saved");
    button.disabled=true;
    try {
      const data=await request("/api/customer/exchanges/bybit/verify","POST",{});
      status(data.message+" Key: …"+data.apiKeyLast4+" · "+(data.readOnly?"read-only":data.spotTradeEnabled?"SpotTrade enabled":"SpotTrade not enabled")+".",true);
    } catch(error){status(error.message||"Could not verify saved Bybit connection.");}
    finally{button.disabled=false;}
  }
  async function disconnect() {
    const button=$("bybit-disconnect");
    if(!window.confirm("Disconnect your saved Bybit API key from ICHA Crypto Scanner?")) return;
    button.disabled=true;
    try {
      await request("/api/customer/exchanges/bybit","DELETE");
      status("Your Bybit API connection has been disconnected.");
    } catch(error){status(error.message||"Could not disconnect Bybit.");}
    finally{button.disabled=false;}
  }
  function init() {
    $("bybit-connect-form")?.addEventListener("submit",connect);
    $("bybit-verify-saved")?.addEventListener("click",verify);
    $("bybit-disconnect")?.addEventListener("click",disconnect);
    window.addEventListener("icha:session-ready",refresh);
    if(token()) refresh();
  }
  if(document.readyState==="loading") document.addEventListener("DOMContentLoaded",init,{once:true}); else init();
})();