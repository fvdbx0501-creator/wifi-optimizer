"use strict";
const {isIPv4}=require("node:net");
let origin=null;
function localOrigin(raw){
  const u=new URL(raw);
  if(!["https:","http:"].includes(u.protocol)||!isIPv4(u.hostname)||u.username||u.password||u.pathname!=="/"||u.search||u.hash)
    throw Error("Use an http(s) origin at the private IPv4 Wi-Fi gateway (no path/credentials).");
  const parts=u.hostname.split(".").map(Number);
  if(!(parts[0]===10||(parts[0]===172&&parts[1]>=16&&parts[1]<=31)||(parts[0]===192&&parts[1]===168)))
    throw Error("Router must be an RFC1918 IPv4 address.");
  if(raw!==u.origin&&raw!==u.origin+"/")throw Error("Use a canonical IPv4 origin.");
  return u.origin;
}
function configure(raw){origin=localOrigin(raw);return origin;}
function gateway(){return origin?new URL(origin).hostname:null;}
function allowed(raw){try{const u=new URL(raw);return origin!==null&&u.origin===origin&&!u.username&&!u.password;}catch{return false;}}
function python(){return process.platform==="win32"?["py","-3","-X","utf8"]:["python3","-X","utf8"];}
function directProcessEnv(){
  // Only this CLI process and its own children: HTTP clients used by
  // Playwright's APIRequestContext must not forward a router login to a proxy.
  for(const key of Object.keys(process.env)){
    if(/^(?:(?:npm_config_)?(?:http_proxy|https_proxy|all_proxy|proxy|no_proxy)|debug|pwdebug|node_use_env_proxy)$/i.test(key))
      delete process.env[key];
  }
  process.env.NO_PROXY="*";
  return {...process.env};
}
// Some router forms use POST login followed by 302/303 to their local home.
 // Chromium's direct redirect can skip interception on the next hop; instead
 // provide a tiny uncached navigation document. The next GET is intercepted
 // and freshly pinned, and the POST body is never forwarded.
function manualRedirect(current,location,status,method,trust){
 if(typeof location!=="string"||!location||location.length>256||/[\r\n\t]/.test(location)||
   ![301,302,303,307,308].includes(status)||
   !["GET","HEAD","POST"].includes(method)||method==="POST"&&[307,308].includes(status))return null;
 try{
   const from=new URL(current),to=new URL(location,from);
   if(to.origin!==from.origin||!trust(to.href)||to.username||to.password||to.search||to.hash)return null;
   // Restrict implicit navigation to obvious login/home documents only;
   // not CGI state changes or arbitrary settings paths.
   if(to.pathname!=="/"&&!/^\/(?:[A-Za-z0-9_-]+\/)*(?:index|main|home|default|welcome|login|logon|signin)(?:\.(?:asp|aspx|html?|php))?$/i.test(to.pathname))return null;
   if(/[a-z]/i.test(to.pathname)&&/reboot|commit|apply|reset|delete|save|logout/i.test(to.pathname))return null;
   return to.href;
 }catch{return null;}
}
function manualMode(gate){return ["login","manual-login"].includes(gate.mode);}
function coarseKind(url){
 try{const p=new URL(url).pathname.toLowerCase();return /(?:^|\/)(?:login|logon|signin|authenticate)(?:\.|$)/.test(p)?"login":/(?:^|\/)(?:index|main|home|default)(?:\.|$)/.test(p)||p==="/"?"home":"other";}catch{return "other";}
}
function note(gate,kind,reason,status=null){
 // Expected background polling is refused while locked; no need to
 // flood the terminal or interleave messages with the activation prompt.
 if(!manualMode(gate)||gate.prompting||typeof gate.note!=="function"||(gate.notes||0)>=12)return;
 if(kind==="other"&&reason==="ответ браузеру"&&Number.isInteger(status)&&status<400)return;
 gate.notes=(gate.notes||0)+1;
 gate.note("Ручной вход: "+kind+" — "+reason+(Number.isInteger(status)&&status>=100&&status<=599?" ("+status+")":"")+".");
}
function safeNativeRedirect(current,relative,status,method,trust){
 if(typeof relative!=="string"||!relative||relative.length>2048||/[\r\n\t]/.test(relative)||![301,302,303,307,308].includes(status)||
    !["GET","HEAD","POST"].includes(method)||method==="POST"&&[307,308].includes(status))return false;
 try{
   const from=new URL(current),to=new URL(relative,from);
   // Normal user-driven login may carry an opaque same-origin session query;
   // do not inspect/log its values. Never let a POST body cross origins or replay.
   return to.origin===from.origin&&!to.username&&!to.password&&trust(to.href)&&
     !/apply|commit|reboot|reset|delete|logout|remove|save/i.test(to.pathname);
 }catch{return false;}
}
async function installNativeManualGuard(context,page,gate,trust=allowed){
 // Chromium-level interception observes redirected hops even when Playwright
 // only sees the initial request. No extraction of form values or headers
 // other than Location; native browser retains its actual login transport.
 if(typeof gate.pin!=="function")throw Error("Missing network identity pin");
 const cdp=await context.newCDPSession(page);
 const deny=async(e,kind,reason)=>{
   note(gate,kind,reason);await cdp.send("Fetch.failRequest",{requestId:e.requestId,errorReason:"BlockedByClient"});
 };
 cdp.on("Fetch.requestPaused",async e=>{
   const kind=coarseKind(e.request.url),method=e.request.method.toUpperCase(),mode=gate.mode;
   const response=e.responseStatusCode!==undefined||e.responseErrorReason!==undefined;
   try{
     if(!trust(e.request.url)||mode==="offline")return await deny(e,kind,"другой адрес или сеть");
     if(mode==="staging"){gate.blocked++;return await deny(e,kind,"настройки ещё не разрешены");}
     if(mode==="locked"&&!["GET","HEAD"].includes(method))return await deny(e,kind,"защищённый режим");
     if(mode==="manual-login"&&!["GET","HEAD"].includes(method)&&
        (method!=="POST"||kind!=="login"))return await deny(e,kind,"разрешён только вход");
     if(!await gate.pin()||gate.mode!==mode)return await deny(e,kind,"не подтверждён исходный Wi-Fi");
     if(response&&e.responseStatusCode>=300&&e.responseStatusCode<400&&e.responseStatusCode!==304){
       const location=e.responseHeaders?.find(h=>h.name.toLowerCase()==="location")?.value;
       if(!manualMode(gate)||!safeNativeRedirect(e.request.url,location,e.responseStatusCode,method,trust))
         return await deny(e,kind,"запрещённый переход");
     }
     if(response&&manualMode(gate)&&(method==="POST"||e.responseStatusCode>=400))
       note(gate,kind,"ответ браузеру",e.responseStatusCode);
     await cdp.send(response?"Fetch.continueResponse":"Fetch.continueRequest",{requestId:e.requestId});
   }catch{
     try{await cdp.send("Fetch.failRequest",{requestId:e.requestId,errorReason:"Failed"});}catch{}
     note(gate,kind,"не удалось подтвердить запрос");
   }
 });
 try{
   await cdp.send("Fetch.enable",{patterns:[{urlPattern:"*",requestStage:"Request"},{urlPattern:"*",requestStage:"Response"}]});
   gate.nativePage=page;
 }catch{await cdp.detach().catch(()=>{});throw Error("Unable to install native-login network guard");}
 return cdp;
}
async function guardRoute(route, gate, trust=allowed){
  const r=route.request(),method=r.method().toUpperCase();
  const mutating=!["GET","HEAD"].includes(method), mode=gate.mode;
  // Do not inspect sensitive header values; cookies can accompany any GET.
  if(!trust(r.url())||mode==="offline"||mode==="staging"||mode==="locked"&&mutating){
    if(mode==="staging")gate.blocked++;return route.abort();
  }
  if(mode==="manual-login"&&mutating){
    let target;try{target=new URL(r.url());}catch{return route.abort();}
    if(method!=="POST"||target.search||!/\/(?:login|logon|signin|authenticate)(?:\.(?:cgi|asp|aspx|html?|php))?$/i.test(target.pathname))return route.abort();
  }
  if(mode==="reauth"){
    const lease=gate.auth;
    if(!lease||!lease.url.startsWith("https://")||method!=="POST"||r.url()!==lease.url||lease.sent!==0||typeof gate.pin!=="function")return route.abort();
    lease.sent=1;
    if(!await gate.pin()||gate.mode!=="reauth"||gate.auth!==lease)return route.abort();
  } else if(typeof gate.pin==="function"){
    if(!await gate.pin()||gate.mode!==mode)return route.abort();
  }
  // Initial/manual recovery is operated by the person in the guarded
  // Chromium window. Prefer native form submission, never the API transport.
  if(manualMode(gate)&&gate.nativePage){
    let belongs=false;
    try{belongs=r.frame().page()===gate.nativePage;}catch{}
    if(belongs)return route.continue();
  }
  // Never follow an HTTP redirect with browser's implicit redirect transport.
  // Manual initial/login recovery may navigate to one conservative GET.
  // No redirect acceptance during locked, staging, reauth or applying.
  let response;
  try{
    response=await route.fetch({maxRedirects:0,timeout:10000});
    if(response.status()>=300&&response.status()<400){
      const target=["login","manual-login"].includes(mode)&&r.isNavigationRequest?.()&&manualRedirect(r.url(),response.headers().location,response.status(),method,trust);
      if(!target||!gate.pin||gate.redirects>=6||!await gate.pin()||gate.mode!==mode)return await route.abort();
      gate.redirects=(gate.redirects||0)+1;
      const href=target.replace(/&/g,"&amp;").replace(/"/g,"&quot;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
      return await route.fulfill({status:200,headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","referrer-policy":"no-referrer"},
        body:'<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url='+href+'"><title>Continuing login</title>'});
    }
    if(["login","manual-login"].includes(mode)&&r.isNavigationRequest?.()&&response.status()<300)
      gate.redirects=0;
    await route.fulfill({response});
  }catch{await route.abort().catch(()=>{});}
  finally{if(response)await response.dispose().catch(()=>{});}
}
module.exports={configure,localOrigin,gateway,allowed,python,guardRoute,directProcessEnv,manualRedirect,safeNativeRedirect,installNativeManualGuard};
