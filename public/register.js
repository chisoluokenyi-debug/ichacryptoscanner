(() => {
  "use strict";
  const form=document.getElementById("email-register-form");
  const status=document.getElementById("email-register-status");
  const button=document.getElementById("email-register-submit");
  if(!form||!status||!button)return;
  form.addEventListener("submit",async event=>{
    event.preventDefault();
    const email=document.getElementById("register-email").value.trim().toLowerCase();
    const password=document.getElementById("register-password").value;
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)){status.textContent="Enter a valid email address.";return;}
    if(password.length<8){status.textContent="Password must contain at least 8 characters.";return;}
    button.disabled=true;button.textContent="Creating account…";status.textContent="Creating your account securely…";
    try{
      const response=await fetch("/api/customer/register",{
        method:"POST",headers:{"Content-Type":"application/json","Accept":"application/json"},
        body:JSON.stringify({email,password}),cache:"no-store"
      });
      const result=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(result.error||"Registration failed. Please try again.");
      if(result.session?.access_token){
        localStorage.setItem("icha_customer_access_token",result.session.access_token);
        if(result.session.refresh_token)localStorage.setItem("icha_customer_refresh_token",result.session.refresh_token);
        status.textContent="Account created successfully. You are signed in.";
        window.dispatchEvent(new CustomEvent("icha:session-ready",{detail:{email:result.session.user?.email||email}}));
      }else{
        status.textContent="Account created. Please sign in using your email and password.";
      }
      form.reset();
    }catch(error){status.textContent=error.message||"Registration failed. Please try again.";}
    finally{button.disabled=false;button.textContent="Create account";}
  });
})();