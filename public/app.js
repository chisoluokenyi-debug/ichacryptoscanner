(() => {
  "use strict";
  const byId = (id) => document.getElementById(id);
  const money = (n) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 }).format(Number(n) || 0);
  const price = (n) => Number(n) >= 100 ? money(n) : Number(n).toPrecision(7);

  function showError(message) {
    const rows = byId("rows");
    if (rows) rows.innerHTML = '<tr><td colspan="6" class="empty"></td></tr>';
    const cell = rows && rows.querySelector("td");
    if (cell) cell.textContent = message;
    const notice = byId("notice");
    if (notice) notice.textContent = "Scan failed. Check your connection and try again.";
  }

  async function scan() {
    const btn = byId("scan");
    if (!btn) return;
    btn.disabled = true;
    btn.textContent = "Scanning…";
    const rows = byId("rows");
    if (rows) rows.innerHTML = '<tr><td colspan="6" class="empty">Connecting to exchange order books…</td></tr>';

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25000);
    try {
      const symbol = byId("symbol")?.value.trim().toUpperCase() || "BTCUSDT";
      const budget = byId("budget")?.value || "100";
      const fee = byId("fee")?.value || "0.10";
      const params = new URLSearchParams({ symbol, budget, fee });
      const response = await fetch("/api/scan?" + params.toString(), {
        signal: controller.signal,
        cache: "no-store",
        headers: { "Accept": "application/json" }
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "The server could not complete the scan.");
      byId("online").textContent = (data.markets?.length || 0) + "/3";
      byId("count").textContent = data.opportunities?.length || 0;
      byId("last").textContent = new Date(data.checkedAt || Date.now()).toLocaleTimeString();
      byId("markets").innerHTML = (data.markets || []).map((m) =>
        '<div class="market"><b></b><span></span></div>'
      ).join("") || '<p class="muted">No exchange data returned.</p>';
      [...byId("markets").querySelectorAll(".market")].forEach((el, i) => {
        el.querySelector("b").textContent = data.markets[i].exchange;
        el.querySelector("span").textContent = "Bid " + price(data.markets[i].bid) + " · Ask " + price(data.markets[i].ask);
      });
      const opportunities = data.opportunities || [];
      if (rows) {
        rows.innerHTML = opportunities.length ? opportunities.map(() =>
          '<tr><td></td><td></td><td></td><td></td><td></td><td></td></tr>'
        ).join("") : '<tr><td colspan="6" class="empty">No fully fillable cross-exchange opportunities found for this size.</td></tr>';
        [...rows.querySelectorAll("tr")].forEach((tr, i) => {
          const o = opportunities[i];
          if (!o) return;
          const values = [o.buy, o.sell, price(o.buyPrice), price(o.sellPrice), money(o.fees), money(o.net) + " (" + Number(o.netPct).toFixed(3) + "%)"];
          tr.querySelectorAll("td").forEach((td, j) => {
            td.textContent = values[j];
            if (j === 5) td.className = Number(o.net) >= 0 ? "positive" : "negative";
          });
        });
      }
      byId("notice").textContent = data.notice || "Read-only estimates only. Verify prices and fees before trading.";
      if (data.errors?.length) byId("notice").textContent += " Exchange errors: " + data.errors.join("; ");
    } catch (error) {
      showError(error.name === "AbortError" ? "Scan timed out after 25 seconds. Try again." : (error.message || "Unable to scan. Please try again."));
    } finally {
      clearTimeout(timeout);
      btn.disabled = false;
      btn.textContent = "Scan markets";
    }
  }

  window.ichaScan = scan;

  function init() {
    const btn = byId("scan");
    if (!btn) return;
    btn.addEventListener("click", (event) => {
      event.preventDefault();
      scan();
    });
    btn.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        scan();
      }
    });
    const notice = byId("notice");
    if (notice) notice.textContent = "Scanner ready. Tap Scan markets to fetch live public order books.";
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
  window.addEventListener("error", () => showError("The page script encountered an error. Reload this page and try again."));
})();