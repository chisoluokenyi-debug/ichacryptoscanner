(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const token = () => localStorage.getItem("icha_customer_access_token") || "";
  function set(id, value) { const el=$(id); if(el) el.textContent=String(value ?? "—"); }
  function setStatus(value, good=false) {
    const el=$("auto-engine-status"); if(!el)return;
    el.textContent=value;
    el.className=good?"positive":value==="STOPPED"?"negative":"";
  }
  async function refresh() {
    if(!token()) {
      setStatus("SIGN IN REQUIRED");
      set("auto-engine-detail","Sign in to view your own private paper engine. No account data is shown to other customers.");
      return;
    }
    const button=$("auto-engine-refresh");
    if(button){button.disabled=true;button.textContent="Refreshing…";}
    try {
      const response=await fetch("/api/customer/paper-summary",{
        headers:{Authorization:"Bearer "+token(),Accept:"application/json"},
        cache:"no-store"
      });
      const data=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(data.error||"Could not load paper engine status.");
      if(!data.initialized) {
        setStatus("NOT STARTED");
        set("auto-engine-cycles",0);set("auto-engine-pairs","—");
        set("auto-engine-cycle-trades",0);set("auto-engine-total-trades",0);
        set("auto-engine-detail",data.message||"Open Paper scanner controls and create your private virtual account to begin.");
        return;
      }
      const state=data.scannerState||{};
      const trades=Array.isArray(data.trades)?data.trades:[];
      setStatus(data.scannerEnabled?"RUNNING · PAPER ONLY":"STOPPED",!!data.scannerEnabled);
      set("auto-engine-cycles",Number(state.scans)||0);
      set("auto-engine-pairs",Number(state.scannedPairs)||0);
      set("auto-engine-cycle-trades",Number(state.tradesExecutedLastCycle)||0);
      set("auto-engine-total-trades",trades.length);
      const diagnostics=state.executionDiagnostics||{};
      const parts=[
        "Five-minute scheduler",
        Number(data.fundedPairCount)||0,
        "funded coin(s) currently eligible",
        Number(diagnostics.liveVenuePairs)||0,
        "funded coin(s) with fresh multi-exchange books",
        Number(diagnostics.positiveNetRoutes)||0,
        "positive-net route(s)",
        Number(diagnostics.tradesExecuted)||0,
        "simulated trade(s) this cycle"
      ];
      let detail=parts.slice(0,1).join(" ")+" · "+parts.slice(1).join(" ");
      if(state.lastScanAt)detail+=" · Last completed scan: "+new Date(state.lastScanAt).toLocaleString();
      if(state.lastError)detail+=" · Engine note: "+state.lastError;
      else detail+=" · No current safety warning reported.";
      detail+=" Real exchange orders: disabled.";
      set("auto-engine-detail",detail);
    } catch(error) {
      setStatus("STATUS UNAVAILABLE");
      set("auto-engine-detail",error.message||"Paper engine status could not be loaded.");
    } finally {
      if(button){button.disabled=false;button.textContent="Refresh engine status";}
    }
  }
  function init() {
    $("auto-engine-refresh")?.addEventListener("click",refresh);
    window.addEventListener("icha:session-ready",refresh);
    refresh();
  }
  if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",init,{once:true});else init();
})();
