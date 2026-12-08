(() => {
  "use strict";
  const SUPABASE_URL = "https://osbzhhryfqxegnnyntfl.supabase.co";
  const SUPABASE_KEY = "sb_publishable_qL7p8hc6fEEfNbCLO2AQ_ygo9juW-";
  const $ = id => document.getElementById(id);
  const tokenKey = "icha_customer_access_token";
  let token = null;
  const status = message => { const el = $("cust-status"); if (el) el.textContent = message; };

  async function authRequest(path, body) {
    const response = await fetch(SUPABASE_URL + "/auth/v1/" + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: SUPABASE_KEY },
      body: JSON.stringify(body),
      cache: "no-store"
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = data.msg || data.message || data.error_description || data.error;
      const detail = data.code ? " (" + data.code + ")" : "";
      throw new Error((message || "Account request failed. Please try again.") + detail);
    }
    return data;
  }

  async function api(path, options = {}) {
    const response = await fetch(path, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token,
        ...(options.headers || {})
      },
      cache: "no-store"
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Request failed. Please try again.");
    return data;
  }

  function showSignedIn(email) {
    $("exchange-vault").hidden = false;
    status("Signed in as " + (email || "customer") + ". Your connections are private to your account.");
    loadConnections();
  }

  async function loadConnections() {
    try {
      const data = await api("/api/customer/exchanges");
      const element = $("cust-connections");
      if (element) element.textContent = data.connections.length
        ? data.connections.map(item => item.exchange_id.toUpperCase() + ": " + item.connection_status + " · credentials encrypted at rest").join(" | ")
        : "No exchanges connected yet.";
    } catch (error) {
      status(error.message);
    }
  }

  function saveSession(data, fallbackEmail) {
    token = data.access_token;
    if (!token) return false;
    localStorage.setItem(tokenKey, token);
    showSignedIn(data.user?.email || fallbackEmail);
    return true;
  }

  async function signIn() {
    const email = $("cust-email").value.trim().toLowerCase();
    const password = $("cust-password").value;
    if (!email || !password) throw new Error("Enter your email address and password.");
    const data = await authRequest("token?grant_type=password", { email, password });
    if (!saveSession(data, email)) {
      throw new Error("Sign-in did not return a session. Check your email for a confirmation link, then try again.");
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    const signupButton = $("cust-signup");
    const loginButton = $("cust-login");
    const resetButton = $("cust-reset");

    signupButton?.addEventListener("click", async () => {
      const email = $("cust-email").value.trim().toLowerCase();
      const password = $("cust-password").value;
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        status("Enter a valid email address.");
        return;
      }
      if (password.length < 8) {
        status("Choose a password with at least 8 characters.");
        return;
      }
      signupButton.disabled = true;
      signupButton.textContent = "Creating account…";
      try {
        const data = await authRequest("signup", { email, password });
        if (saveSession(data, email)) {
          status("Account created successfully. You are now signed in.");
        } else if (data.user?.identities?.length === 0) {
          status("An account may already exist with this email. Please sign in or use password reset.");
        } else {
          status("Registration received. Check " + email + " for the Supabase confirmation email, confirm it, then sign in. Your customer profile is created automatically.");
        }
      } catch (error) {
        status(error.message);
      } finally {
        signupButton.disabled = false;
        signupButton.textContent = "Create account";
      }
    });

    loginButton?.addEventListener("click", async () => {
      loginButton.disabled = true;
      loginButton.textContent = "Signing in…";
      try {
        await signIn();
      } catch (error) {
        status(error.message);
      } finally {
        loginButton.disabled = false;
        loginButton.textContent = "Sign in";
      }
    });

    resetButton?.addEventListener("click", async () => {
      const email = $("cust-email").value.trim().toLowerCase();
      if (!email || !/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email)) {
        status("Enter your registered email address first.");
        return;
      }
      resetButton.disabled = true;
      resetButton.textContent = "Sending reset email…";
      try {
        await authRequest("recover", { email });
        status("If an account exists for " + email + ", Supabase has sent a password reset email. Check your inbox and spam folder.");
      } catch (error) {
        status(error.message);
      } finally {
        resetButton.disabled = false;
        resetButton.textContent = "Forgot password?";
      }
    });

    $("cust-logout")?.addEventListener("click", () => {
      token = null;
      localStorage.removeItem(tokenKey);
      $("exchange-vault").hidden = true;
      status("Signed out.");
    });

    $("cust-save")?.addEventListener("click", async () => {
      const button = $("cust-save");
      button.disabled = true;
      try {
        if (!token) throw new Error("Sign in first.");
        const exchange = $("cust-exchange").value;
        const apiKey = $("cust-api-key").value;
        const secret = $("cust-api-secret").value;
        const passphrase = $("cust-passphrase").value;
        if (!apiKey || !secret) throw new Error("Enter the API key and secret.");
        const data = await api("/api/customer/exchanges/" + exchange, {
          method: "POST",
          body: JSON.stringify({ apiKey, secret, passphrase })
        });
        $("cust-api-key").value = "";
        $("cust-api-secret").value = "";
        $("cust-passphrase").value = "";
        status(data.message + " Account verification is not enabled; no trading is possible.");
        await loadConnections();
      } catch (error) {
        status(error.message);
      } finally {
        button.disabled = false;
      }
    });

    $("cust-exchange")?.addEventListener("change", () => {
      $("cust-passphrase").placeholder = $("cust-exchange").value === "okx"
        ? "OKX passphrase (required)"
        : "Passphrase (only required for OKX)";
    });

    token = localStorage.getItem(tokenKey);
    if (token) {
      api("/api/customer/exchanges")
        .then(() => showSignedIn("your account"))
        .catch(() => {
          token = null;
          localStorage.removeItem(tokenKey);
          status("Session expired. Please sign in again.");
        });
    }
  });
})();