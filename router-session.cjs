"use strict";
// Session maintenance is independent of Apply. Only the authenticated,
// fingerprinted settings URL observed during this process is ever refreshed.
function settingsURL(url, allowed){
 try{
   const u=new URL(url);
   return allowed(u.href)&&!u.search&&!u.hash&&/^[a-z0-9_./-]+$/i.test(u.pathname)&&
     /(?:wlan|wireless|wifi)/i.test(u.pathname)&&/\.(?:html?|asp|aspx)$/i.test(u.pathname)&&
     !/apply|save|reset|reboot|commit|logout|remove|delete/i.test(u.pathname);
 }catch{return false;}
}
function sameNetwork(a,b){
 return !!a&&!!b&&typeof a.bssid==="string"&&typeof b.bssid==="string"&&
   a.interface===b.interface&&a.gateway===b.gateway&&a.bssid.toLowerCase()===b.bssid.toLowerCase();
}
// If an auth challenge appears the monitor keeps collecting, but the
// controller cannot use *any* old decision, even if login is restored.
class SessionGuard {
 constructor({now=Date.now,interval=120000,keepalive=true,identity,inspect,refresh,relogin,manual,notice=()=>{}}){
   Object.assign(this,{now,interval,keepalive,identity,inspect,refresh,relogin,manual,notice});
   this.due=now()+interval;this.paused=false;this.tried=false;
 }
 async tick(force=false){
   if(!this.paused&&!force&&this.now()<this.due)return {ready:true,reset:false};
   this.due=this.now()+this.interval;
   if(!await this.identity())return this.suspend(true);
   try{
     if(!await this.inspect())throw Error();
     if(this.keepalive||force||this.paused)await this.refresh();
     if(!await this.identity()||!await this.inspect())throw Error();
     if(this.paused){this.paused=false;this.manualReady=false;this.notice("Вход в WLAN восстановлен. Начинаем замеры для рекомендаций заново.");return {ready:false,reset:true};}
     return {ready:true,reset:false};
   }catch{
     const first=!this.paused;
     this.suspend(false);
     if(!this.tried&&this.relogin){
       // At most one keyring attempt in this entire process. No retries on
       // account lockout, wrong password, CAPTCHA or firmware mismatch.
       this.tried=true;
       try{
         if(await this.identity()&&await this.relogin()&&await this.inspect()&&await this.identity()){
           this.paused=false;this.manualReady=false;this.notice("Вход восстановлен. Старая рекомендация отменена.");return {ready:false,reset:true};
         }
       }catch{/* never log auth or browser errors */}
     }
     if(!this.manualReady&&this.manual&&await this.identity()){await this.manual();this.manualReady=true;}
     return {ready:false,reset:first};
   }
 }
 suspend(identityLost){
   const first=!this.paused;this.paused=true;
   if(first)this.notice(identityLost?"Сеть сменилась: управление приостановлено, замеры продолжаются.":"Вход не подтверждён: смена канала остановлена. В том же окне войди и снова открой WLAN Advanced. Замеры продолжаются.");
   return {ready:false,reset:first};
 }
}
const safeID=v=>typeof v==="string"&&/^[a-zA-Z][a-zA-Z0-9_-]{0,62}$/.test(v);
function exactLogin(meta,origin){
 if(!meta||!safeID(meta.user)||!safeID(meta.pass)||!safeID(meta.button)||new Set([meta.user,meta.pass,meta.button]).size!==3||
   !/user|account|login|name/i.test(meta.user)||!/pwd|pass/i.test(meta.pass)||
   !["text","email"].includes(meta.userType)||meta.passType!=="password"||meta.method!=="post"||
   !["login","log in","sign in","войти","登录"].includes(meta.label))return false;
 try{
  const page=new URL(meta.url),action=new URL(meta.action);
  return [page,action].every(x=>x.origin===origin&&!x.username&&!x.password&&!x.search&&!x.hash&&/^[a-z0-9_./-]+$/i.test(x.pathname))&&
   /\/(?:login|logon|signin|authenticate)(?:\.(?:cgi|asp|aspx|html?|php))?$/i.test(action.pathname);
 }catch{return false;}
}
async function loginView(page,origin){
 const matches=[];
 for(const f of page.frames()){
   let u;try{u=new URL(f.url());}catch{continue;}
   if(u.origin!==origin)continue;
   // Inspect attribute/schema only; never read values of any login fields.
   const pass=f.locator('input[type="password"]:visible');
   if(await pass.count()!==1)continue;
   const raw=await pass.evaluate(p=>{
     const form=p.form;if(!form||p.disabled||p.readOnly)return null;
     const visible=e=>!e.disabled&&e.getClientRects().length>0;
     const all=Array.from(form.elements).filter(visible);
     const users=all.filter(e=>e.tagName==="INPUT"&&["text","email"].includes(e.type)&&!e.readOnly);
     const buttons=all.filter(e=>e.tagName==="BUTTON"||e.tagName==="INPUT"&&["submit","button"].includes(e.type))
       .map(b=>({b,label:(b.tagName==="INPUT"?b.getAttribute("value"):b.textContent)?.trim().toLowerCase()}))
       .filter(x=>["login","log in","sign in","войти","登录"].includes(x.label));
     if(users.length!==1||buttons.length!==1||all.some(e=>e!==p&&e.type==="password"))return null;
     return {user:users[0].id,userType:users[0].type,pass:p.id,passType:p.type,button:buttons[0].b.id,
       label:buttons[0].label,method:form.method.toLowerCase(),action:form.action,url:location.href};
   });
   if(exactLogin(raw,origin))matches.push({f,meta:raw});
 }
 return matches.length===1?matches[0]:null;
}
function makeRelogin({page,origin,initial,fingerprint,binding,allowed,gate,keyring,identity,inspect,fetchLogin=loginView}){
 let attempted=false;
 return async()=>{
   if(attempted||!fingerprint||new URL(origin).protocol!=="https:"||!settingsURL(binding.url,allowed)||!await identity())return false;
   attempted=true;
   // Never navigate to an unknown login link advertised by a timeout page.
   gate.mode="locked";
   await page.goto(fingerprint.url,{waitUntil:"domcontentloaded",timeout:10000});
   let view=await fetchLogin(page,origin);
   const matches=v=>!!v&&JSON.stringify(v.meta)===JSON.stringify(fingerprint);
   if(!matches(view)||!await identity())return false;
   let secret=null,submit=null,recv=null;
   try{
     secret=await keyring.lookup({origin,bssid:initial.bssid});
     if(!secret||typeof secret.username!=="string"||!secret.username||typeof secret.password!=="string"||!secret.password)return false;
     view=await fetchLogin(page,origin);
     if(!matches(view)||!await identity())return false;
     gate.mode="staging";gate.blocked=0;
     const user=view.f.locator("#"+fingerprint.user),pass=view.f.locator("#"+fingerprint.pass);
     await user.fill(secret.username,{timeout:3000});await pass.fill(secret.password,{timeout:3000});
     secret=null;
     const latest=await fetchLogin(page,origin);
     if(!matches(latest)||gate.blocked||!await identity())return false;
     submit={url:fingerprint.action,sent:0};gate.auth=submit;gate.mode="reauth";
     recv=page.waitForResponse(r=>r.url()===submit.url&&r.request().method()==="POST",{timeout:8000}).catch(()=>null);
     await latest.f.locator("#"+fingerprint.button).click({timeout:4000,noWaitAfter:true});
     const res=await recv;
     if(!res||submit.sent!==1||res.status()<200||res.status()>=300)return false;
     gate.mode="locked";
     if(!await identity())return false;
     await page.goto(binding.url,{waitUntil:"domcontentloaded",timeout:10000});
     return await inspect();
   }catch{return false;}
   finally{
     secret=null;gate.auth=null;gate.mode="locked";
     // If the login page is still present, clear only the password box we
     // just used. This never reads it; do not allow onchange network traffic.
     gate.mode="staging";
     try{const v=await fetchLogin(page,origin);if(matches(v)){await v.f.locator("#"+fingerprint.pass).fill("",{timeout:500});await v.f.locator("#"+fingerprint.user).fill("",{timeout:500});}}catch{}
     finally{gate.mode="locked";}
   }
 };
}
async function armPrompt(rl,arm,gate,cancelled=()=>false,notice=()=>{}){
 if(!["START","START-IDLE"].includes(arm))throw Error("Invalid arming command");
 gate.prompting=true;
 try{
   while(!cancelled()){
     let entry;
     try{entry=await rl.question("Для запуска введи "+arm+" целиком; q — выйти: ");}catch{return false;}
     if(cancelled())return false;
     const text=entry.trim();
     if(text===arm)return true;
     if(text.toLowerCase()==="q")return false;
     notice("Не запущено: введи "+arm+" одной строкой. Настройки не изменены.");
   }
   return false;
 }finally{gate.prompting=false;}
}
module.exports={armPrompt,settingsURL,sameNetwork,SessionGuard,loginView,exactLogin,makeRelogin};
