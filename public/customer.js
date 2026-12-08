(() => {
  "use strict";
  const SUPABASE_URL = "https://osbzhhryfqxegnnyntfl.supabase.co";
  const SUPABASE_KEY = "sb_publishable_qL0J7p8hc6fEEfNbCLO2AQ_ygo9juW-";
  const $ = id => document.getElementById(id);
  const tokenKey = "icha_customer_access_token";
  const refreshKey = "icha_customer_refresh_token";
  let token = null;
  let refreshToken = null;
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
      const message = data.msg || data.message || data.error_description || data.error || data.error_description;
      const code = data.code || data.error_code;
      const detail = [code, "HTTP " + response.status].filter(Boolean).join(" · ");
      throw new Error((message || "Account request failed. Please try again.") + (detail ? " [" + detail + "]" : ""));
    }
    return data;
  }

  async function refreshSession() {
    if (!refreshToken) return false;
    const data = await authRequest("token?grant_type=refresh_token", { refresh_token: refreshToken });
    if (!data.access_token) return false;
    token = data.access_token;
    refreshToken = data.refresh_token || refreshToken;
    localStorage.setItem(tokenKey, token);
    localStorage.setItem(refreshKey, refreshToken);
    return true;
  }

  async function api(path, options = {}, retried = false) {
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
    if (response.status === 401 && !retried && await refreshSession()) {
      return api(path, options, true);
    }
    if (!response.ok) throw new Error(data.error || "Request failed. Please try again.");
    return data;
  }

  function showSignedIn(email) {
    $("cust-auth-area").hidden = true;
    $("customer-dashboard").hidden = false;
    $("dashboard-greeting").textContent = "Welcome to your dashboard, " + (email || "customer");
    $("exchange-vault").hidden = false;
    document.querySelector(".hero")?.setAttribute("hidden", "");
    showDashboardView("summary");
    status("Signed in as " + (email || "customer") + ". Your connections are private to your account.");
    loadConnections();
  }

  function showDashboardView(view) {
    const views = ["summary", "scanner", "opportunities", "paper-trading", "exchange-vault", "risk-notice"];
    const titles = { summary: "Overview", scanner: "Market Scanner", opportunities: "Opportunities", "paper-trading": "Paper Trading", "exchange-vault": "Exchange Accounts", "risk-notice": "Risk & Safety" };
    if (!views.includes(view)) view = "summary";
    for (const id of views) {
      const section = $(id);
      if (section) section.hidden = id !== view;
    }
    const title = $("dashboard-view-title");
    if (title) title.textContent = titles[view];
    document.querySelectorAll("[data-dashboard-view]").forEach(button => {
      const active = button.dataset.dashboardView === view;
      button.classList.toggle("active", active);
      button.setAttribute("aria-current", active ? "page" : "false");
    });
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
    refreshToken = data.refresh_token || refreshToken;
    localStorage.setItem(tokenKey, token);
    if (refreshToken) localStorage.setItem(refreshKey, refreshToken);
    showSignedIn(data.user?.email || fallbackEmail);
    return true;
  }

  function getIdentifier() {
    const value = $("cust-email").value.trim();
    if (value.includes("@")) {
      const email = value.toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("Enter a valid email address.");
      return { kind: "email", value: email };
    }
    const phone = value.replace(/[\s()-]/g, "");
    if (!/^\+[1-9]\d{7,14}$/.test(phone)) throw new Error("Enter a phone number with country code, e.g. +2348012345678.");
    return { kind: "phone", value: phone };
  }

  async function signIn() {
    const id = getIdentifier();
    const password = $("cust-password").value;
    if (!password) throw new Error("Enter your password.");
    const data = await authRequest("token?grant_type=password", { [id.kind]: id.value, password });
    if (!saveSession(data, id.value)) {
      throw new Error("Sign-in did not return a session. Check your email for a confirmation link, then try again.");
    }
  }

  async function finishGoogleSignIn() {
    const hash = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    const accessToken = hash.get("access_token");
    const callbackRefreshToken = hash.get("refresh_token");
    const errorDescription = hash.get("error_description") || hash.get("error");
    if (errorDescription) {
      status("Google sign-in failed: " + decodeURIComponent(errorDescription.replace(/\+/g, " ")));
      history.replaceState(null, "", window.location.pathname + window.location.search);
      return;
    }
    if (!accessToken) return;
    history.replaceState(null, "", window.location.pathname + window.location.search);
    try {
      const response = await fetch(SUPABASE_URL + "/auth/v1/user", {
        headers: { apikey: SUPABASE_KEY, Authorization: "Bearer " + accessToken },
        cache: "no-store"
      });
      const user = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(user.message || user.msg || "Could not verify the Google account.");
      saveSession({ access_token: accessToken, refresh_token: callbackRefreshToken }, user.email || user.user_metadata?.email || "Google account");
      status("Google account connected. You are signed in.");
    } catch (error) {
      status("Google sign-in failed: " + error.message);
    }
  }

  function startGoogleSignIn() {
    const redirectTo = window.location.origin + window.location.pathname;
    const url = SUPABASE_URL + "/auth/v1/authorize?provider=google&redirect_to=" + encodeURIComponent(redirectTo);
    window.location.assign(url);
  }

  function initCustomerAccounts() {
    const signupButton = $("cust-signup");
    const signupForm = $("cust-register-form");
    const loginButton = $("cust-login");
    const resetButton = $("cust-reset");
    const googleButton = $("cust-google");
    const modeToggle = $("cust-mode-toggle");
    const recoveryHash = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    let recoveryMode = recoveryHash.get("type") === "recovery";
    let accountMode = "signup";
    function setAccountMode(mode) {
      accountMode = mode;
      const signupMode = mode === "signup";
      $("cust-form-title").textContent = signupMode ? "Create your account" : "Welcome back";
      $("cust-full-name").hidden = !signupMode;
      $("cust-name-label").hidden = !signupMode;
      $("cust-full-name").required = signupMode;
      $("cust-form-description").textContent = signupMode
        ? "Register with your email or phone number and create a password."
        : "Enter the email address and password you registered with. Phone-number login is also supported.";
      $("cust-password").setAttribute("autocomplete", signupMode ? "new-password" : "current-password");
      $("cust-password").placeholder = signupMode ? "Create a password (minimum 8 characters)" : "Enter your account password";
      $("cust-email").placeholder = signupMode ? "Email or phone (+234…)" : "Registered email address or phone (+234…)";
      $("cust-email").setAttribute("autocomplete", signupMode ? "username" : "username");
      signupButton.textContent = "Create account";
      signupButton.hidden = !signupMode;
      loginButton.hidden = signupMode;
      resetButton.hidden = signupMode;
      modeToggle.textContent = signupMode ? "Sign in" : "Create an account";
      $("cust-mode-prompt").firstChild.textContent = signupMode ? "Already have an account? " : "New customer? ";
    }
    modeToggle?.addEventListener("click", () => setAccountMode(accountMode === "signup" ? "login" : "signup"));
    setAccountMode("signup");
    if (recoveryMode) {
      $("cust-form-title").textContent = "Set a new password";
      $("cust-form-description").textContent = "Choose a new password for your account.";
      $("cust-full-name").hidden = true;
      $("cust-name-label").hidden = true;
      $("cust-email").hidden = true;
      $("cust-password").placeholder = "New password (minimum 8 characters)";
      signupButton.textContent = "Update password";
      loginButton.hidden = true;
      resetButton.hidden = true;
      googleButton.hidden = true;
      modeToggle.hidden = true;
      $("cust-mode-prompt").hidden = true;
    }
    googleButton?.addEventListener("click", startGoogleSignIn);
    if (recoveryMode) {
      signupButton.disabled = true;
      finishGoogleSignIn().then(() => {
        signupButton.disabled = !token;
        if (!token) status("This password reset link is invalid or expired. Request a new reset email.");
      });
    } else {
      finishGoogleSignIn();
    }

    signupForm?.addEventListener("submit", async event => {
      event.preventDefault();
      // Pressing Enter in the login form must sign in, never run registration.
      if (accountMode === "login" && !recoveryMode) {
        loginButton?.click();
        return;
      }
      if (recoveryMode) {
        const newPassword = $("cust-password").value;
        if (newPassword.length < 8) { status("Choose a password with at least 8 characters."); return; }
        signupButton.disabled = true;
        signupButton.textContent = "Updating password…";
        try {
          const response = await fetch(SUPABASE_URL + "/auth/v1/user", {
            method: "PUT",
            headers: { "Content-Type": "application/json", apikey: SUPABASE_KEY, Authorization: "Bearer " + token },
            body: JSON.stringify({ password: newPassword }),
            cache: "no-store"
          });
          const result = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(result.message || result.msg || "Password update failed.");
          recoveryMode = false;
          token = null; refreshToken = null;
          localStorage.removeItem(tokenKey); localStorage.removeItem(refreshKey);
          $("cust-email").hidden = false;
          googleButton.hidden = false;
          modeToggle.hidden = false;
          $("cust-mode-prompt").hidden = false;
          setAccountMode("login");
          status("Password updated successfully. Sign in with your new password.");
        } catch (error) {
          status("Password update failed: " + error.message);
        } finally {
          signupButton.disabled = false;
          signupButton.textContent = recoveryMode ? "Update password" : "Create account";
        }
        return;
      }
      let id;
      try { id = getIdentifier(); } catch (error) { status(error.message); return; }
      const password = $("cust-password").value;
      if (password.length < 8) {
        status("Choose a password with at least 8 characters.");
        return;
      }
      const fullName = $("cust-full-name").value.trim();
      if (fullName.length < 2) { status("Enter your full name."); return; }
      status("Creating your account without OTP…");
      signupButton.disabled = true;
      signupButton.textContent = "Creating account…";
      let accountCreated = false;
      try {
        const response = await fetch("/api/customer/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ identifier: id.value, password, fullName }),
          cache: "no-store"
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || "Account creation failed. Please try again.");
        accountCreated = true;
        if (result.session && saveSession(result.session, id.value)) {
          status("Account created successfully. You are now signed in.");
        } else {
          setAccountMode("login");
          status("Your account was created. Please sign in with the email/phone and password you just registered.");
        }
      } catch (error) {
        status(accountCreated
          ? "Your account was created, but sign-in did not complete: " + (error?.message || "Please switch to Sign in and try again.")
          : "Registration failed: " + (error?.message || "Please try again."));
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
        loginButton.textContent = "Sign in with email and password";
      }
    });

    resetButton?.addEventListener("click", async () => {
      const email = $("cust-email").value.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        status("Password reset by email requires your registered email address.");
        return;
      }
      resetButton.disabled = true;
      resetButton.textContent = "Sending reset email…";
      try {
        await authRequest("recover?redirect_to=" + encodeURIComponent(window.location.origin + window.location.pathname), { email });
        status("If an account exists for " + email + ", a password reset link has been sent. Check your Gmail inbox and spam folder.");
      } catch (error) {
        status(error.message);
      } finally {
        resetButton.disabled = false;
        resetButton.textContent = "Forgot password?";
      }
    });

    function signOut() {
      token = null; refreshToken = null;
      localStorage.removeItem(tokenKey);
      localStorage.removeItem(refreshKey);
      $("exchange-vault").hidden = true;
      $("customer-dashboard").hidden = true;
      $("cust-auth-area").hidden = false;
      document.querySelector(".hero")?.removeAttribute("hidden");
      for (const id of ["summary", "scanner", "opportunities", "paper-trading", "exchange-vault", "risk-notice"]) {
        const section = $(id);
        if (section) section.hidden = true;
      }
      status("Signed out. You can sign in again.");
    }
    $("cust-logout")?.addEventListener("click", signOut);
    $("dashboard-logout")?.addEventListener("click", signOut);
    document.querySelectorAll("[data-dashboard-view]").forEach(button => button.addEventListener("click", () => showDashboardView(button.dataset.dashboardView)));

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
    refreshToken = localStorage.getItem(refreshKey);
    if (token) {
      api("/api/customer/exchanges")
        .then(() => showSignedIn("your account"))
        .catch(() => {
          token = null; refreshToken = null;
          localStorage.removeItem(tokenKey); localStorage.removeItem(refreshKey);
          status("Session expired. Please sign in again.");
        });
    }
  }

  window.addEventListener("error", event => {
    const message = event?.message || "A page script error occurred.";
    status("Account form error: " + message);
  });
  window.addEventListener("unhandledrejection", event => {
    const reason = event?.reason;
    status("Account request error: " + (reason?.message || String(reason || "Please reload and try again.")));
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initCustomerAccounts, { once: true });
  } else {
    initCustomerAccounts();
  }
})();