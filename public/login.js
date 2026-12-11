(() => {
  "use strict";
  const $=id=>document.getElementById(id);
  const form=$("email-login-form"),status=$("email-login-status"),button=$("email-login-submit");
  const dashboard=$("customer-dashboard"),emailLabel=$("customer-dashboard-email");
  const register=$("email-register-panel"),login=$("email-login-panel");
  function showSignedIn(email){
    document.body.classList.add("customer-signed-in");
    document.querySelectorAll("[data-dashboard-page]").forEach(page=>{page.hidden=page.id!=="scanner-workspace";});
    const menu=document.querySelector(".customer-dashboard-menu");if(menu)menu.open=false;
    if(emailLabel)emailLabel.textContent=email||"Signed in";
    if(register)register.hidden=true;
    if(login)login.hidden=true;
    if(dashboard)dashboard.hidden=false;
    const state=$("customer-dashboard-status");
    if(state)state.textContent="Signed in. Your scanner, scan history, paper scanner and paper results are together below. Use the menu for exchange account settings.";
  }
  function showSignedOut(message){
    document.body.classList.remove("customer-signed-in");
    document.querySelectorAll("[data-dashboard-page]").forEach(page=>{page.hidden=false;});
    localStorage.removeItem("icha_customer_access_token");
    localStorage.removeItem("icha_customer_refresh_token");
    if(dashboard)dashboard.hidden=true;
    if(register)register.hidden=false;
    if(login)login.hidden=false;
    if(status&&message)status.textContent=message;
  }
  async function verifySavedSession(){
    let token=localStorage.getItem("icha_customer_access_token");
    if(!token)return;
    try{
      let r=await fetch("/api/customer/me",{headers:{Authorization:"Bearer "+token,Accept:"application/json"},cache:"no-store"});
      let d=await r.json().catch(()=>({}));
      if(!r.ok||!d.user?.email){
        const refresh=localStorage.getItem("icha_customer_refresh_token");
        if(!refresh){showSignedOut("Your saved session expired. Please sign in again.");return;}
        const renewed=await fetch("/api/customer/refresh",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({refresh_token:refresh}),cache:"no-store"});
        const next=await renewed.json().catch(()=>({}));
        if(!renewed.ok||!next.session?.access_token){showSignedOut("Your saved session expired. Please sign in again.");return;}
        token=next.session.access_token;
        localStorage.setItem("icha_customer_access_token",token);
        if(next.session.refresh_token)localStorage.setItem("icha_customer_refresh_token",next.session.refresh_token);
        r=await fetch("/api/customer/me",{headers:{Authorization:"Bearer "+token,Accept:"application/json"},cache:"no-store"});
        d=await r.json().catch(()=>({}));
      }
      if(!r.ok||!d.user?.email){showSignedOut("Your saved session expired. Please sign in again.");return;}
      showSignedIn(d.user.email);
      window.dispatchEvent(new CustomEvent("icha:session-ready",{detail:{email:d.user.email}}));
    }catch(_){if(status)status.textContent="Could not verify your saved login. Check your connection.";}
  }
  if(form&&status&&button)form.addEventListener("submit",async event=>{
    event.preventDefault();
    const email=$("login-email").value.trim().toLowerCase(),password=$("login-password").value;
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)){status.textContent="Enter a valid email address.";return;}
    if(!password){status.textContent="Enter your password.";return;}
    button.disabled=true;button.textContent="Signing in…";status.textContent="Checking your account…";
    try{
      const response=await fetch("/api/customer/login",{method:"POST",headers:{"Content-Type":"application/json","Accept":"application/json"},body:JSON.stringify({email,password}),cache:"no-store"});
      const result=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(result.error||"Login failed. Please try again.");
      if(!result.session?.access_token)throw new Error("Login succeeded but no session was returned. Please try again.");
      localStorage.setItem("icha_customer_access_token",result.session.access_token);
      if(result.session.refresh_token)localStorage.setItem("icha_customer_refresh_token",result.session.refresh_token);
      form.reset();showSignedIn(result.session.user?.email||email);
      window.dispatchEvent(new CustomEvent("icha:session-ready",{detail:{email:result.session.user?.email||email}}));
      dashboard?.scrollIntoView({behavior:"smooth",block:"center"});
    }catch(error){status.textContent=error.message||"Login failed. Please try again.";}
    finally{button.disabled=false;button.textContent="Login";}
  });
  $("customer-logout")?.addEventListener("click",()=>showSignedOut("You have been logged out."));
  document.querySelectorAll(".customer-dashboard-menu nav a[href^=\"#\"]").forEach(link=>link.addEventListener("click",()=>{
    const id=link.getAttribute("href").slice(1);
    const target=document.getElementById(id);
    const page=target?.closest("[data-dashboard-page]");
    if(page){document.querySelectorAll("[data-dashboard-page]").forEach(item=>{item.hidden=item!==page;});}
    const menu=document.querySelector(".customer-dashboard-menu");if(menu)menu.open=false;
    if(target)setTimeout(()=>target.scrollIntoView({behavior:"smooth",block:"start"}),0);
  }));
  window.addEventListener("icha:session-ready",event=>{const email=event.detail?.email;if(email)showSignedIn(email);else verifySavedSession();});
  verifySavedSession();
})();