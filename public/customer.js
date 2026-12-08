(() => {
  "use strict";
  const SUPABASE_URL = "https://osbzhhryfqxegnnyntfl.supabase.co";
  const SUPABASE_KEY = "sb_publishable_qL7p8hc6fEEfNbCLO2AQ_ygo9juW-";
  const $ = id => document.getElementById(id);
  const tokenKey = "icha_customer_access_token";
  let token = null;
  const status = message => { const el=$("cust-status"); if(el) el.textContent=message; };
  async function authRequest(path,body) {
    const r=await fetch(SUPABASE_URL+"/auth/v1/"+path,{method:"POST",headers:{"Content-Type":"application/json",apikey:SUPABASE_KEY},body:JSON.stringify(body)});
    const d=await r.json(); if(!r.ok) throw new Error(d.msg||d.message||d.error_description||d.error||"Account request failed."); return d;
  }
  async function api(path,options={}) {
    const r=await fetch(path,{...options,headers:{"Content-Type":"application/json",Authorization:"Bearer "+token,...(options.headers||{})},cache:"no-store"});
    const d=await r.json(); if(!r.ok) throw new Error(d.error||"Request failed."); return d;
  }
  function showSignedIn(email) {
    $("exchange-vault").hidden=false;
    status("Signed in as "+(email||"customer")+". Your connections are private to your account.");
    loadConnections();
  }
  async function loadConnections() {
    try {
      const d=await api("/api/customer/exchanges");
      const el=$("cust-connections");
      el.textContent=d.connections.length?d.connections.map(x=>x.exchange_id.toUpperCase()+": "+x.connection_status+" · credentials encrypted at rest").join(" | "):"No exchanges connected yet.";
    } catch(e){status(e.message);}
  }
  async function signIn() {
    const email=$("cust-email").value.trim(),password=$("cust-password").value;
    if(!email||password.length<8) throw new Error("Enter your email and a password of at least 8 characters.");
    const d=await authRequest("token?grant_type=password",{email,password});
    token=d.access_token; if(!token) throw new Error("Sign-in did not return a session. Verify your email if prompted.");
    localStorage.setItem(tokenKey,token); showSignedIn(d.user?.email||email);
  }
  document.addEventListener("DOMContentLoaded",()=>{
    $("cust-signup")?.addEventListener("click",async()=>{try{const email=$("cust-email").value.trim(),password=$("cust-password").value;if(!email||password.length<8)throw new Error("Enter an email and password of at least 8 characters.");const d=await authRequest("signup",{email,password});if(d.access_token){token=d.access_token;localStorage.setItem(tokenKey,token);showSignedIn(d.user?.email||email);}else status("Account created. Check your email to confirm it, then sign in.");}catch(e){status(e.message);}});
    $("cust-login")?.addEventListener("click",async()=>{try{await signIn();}catch(e){status(e.message);}});
    $("cust-logout")?.addEventListener("click",()=>{token=null;localStorage.removeItem(tokenKey);$("exchange-vault").hidden=true;status("Signed out.");});
    $("cust-save")?.addEventListener("click",async()=>{
      const b=$("cust-save");b.disabled=true;
      try{
        if(!token)throw new Error("Sign in first.");
        const exchange=$("cust-exchange").value,apiKey=$("cust-api-key").value,secret=$("cust-api-secret").value,passphrase=$("cust-passphrase").value;
        if(!apiKey||!secret)throw new Error("Enter the API key and secret.");
        const d=await api("/api/customer/exchanges/"+exchange,{method:"POST",body:JSON.stringify({apiKey,secret,passphrase})});
        $("cust-api-key").value="";$("cust-api-secret").value="";$("cust-passphrase").value="";
        status(d.message+" Account verification is not yet enabled; no trading is possible.");
        await loadConnections();
      }catch(e){status(e.message);}finally{b.disabled=false;}
    });
    $("cust-exchange")?.addEventListener("change",()=>{$("cust-passphrase").placeholder=$("cust-exchange").value==="okx"?"OKX passphrase (required)":"Passphrase (only required for OKX)";});
    token=localStorage.getItem(tokenKey);
    if(token){api("/api/customer/exchanges").then(()=>showSignedIn("your account")).catch(()=>{token=null;localStorage.removeItem(tokenKey);status("Session expired. Please sign in again.");});}
  });
})();