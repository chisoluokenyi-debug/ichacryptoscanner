(() => {
  "use strict";
  const form=document.getElementById("email-login-form");
  const status=document.getElementById("email-login-status");
  const button=document.getElementById("email-login-submit");
  if(!form||!status||!button)return;
  form.addEventListener("submit",async event=>{
    event.preventDefault();
    const email=document.getElementById("login-email").value.trim().toLowerCase();
    const password=document.getElementById("login-password").value;
    if(!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email)){status.textContent="Enter a valid email address.";return;}
    if(!password){status.textContent="Enter your password.";return;}
    button.disabled=true;button.textContent="Signing in…";status.textContent="Checking your account…";
    try{
      const response=await fetch("/api/customer/login",{
        method:"POST",headers:{"Content-Type":"application/json","Accept":"application/json"},
        body:JSON.stringify({email,password}),cache:"no-store"
      });
      const result=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(result.error||"Login failed. Please try again.");
      if(!result.session?.access_token)throw new Error("Login succeeded but no session was returned. Please try again.");
      localStorage.setItem("icha_customer_access_token",result.session.access_token);
      if(result.session.refresh_token)localStorage.setItem("icha_customer_refresh_token",result.session.refresh_token);
      status.textContent="Login successful. You are signed in.";
      form.reset();
    }catch(error){status.textContent=error.message||"Login failed. Please try again.";}
    finally{button.disabled=false;button.textContent="Login";}
  });
})();