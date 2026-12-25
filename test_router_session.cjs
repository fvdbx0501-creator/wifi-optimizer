"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {chromium}=require("playwright");
const {browserBinary}=require("./router-probe.cjs");
const {guardRoute}=require("./router-target.cjs");
const {settingsURL,sameNetwork,SessionGuard,loginView,exactLogin,makeRelogin}=require("./router-session.cjs");
const origin="https://192.168.50.1"; // invented examples only
const ap={interface:"demo0",gateway:"192.168.50.1",bssid:"02:00:00:00:00:01"};
const binding={url:origin+"/html/wlan/advanced.asp"};
const trust=u=>new URL(u).origin===origin;
test("keepalive only at pinned static WLAN resource",()=>{
 assert(settingsURL(binding.url,trust));
 for(const part of ["/reboot.asp","/wlan/apply.asp","/wlan.asp?token=example","/wlan.asp#x","/wlan-save.asp","/wifi.cgi"])assert(!settingsURL(origin+part,trust));
 assert(!settingsURL("https://elsewhere.invalid/wlan.asp",trust));
 assert(sameNetwork(ap,{...ap}));assert(!sameNetwork(ap,{...ap,interface:"other"}));assert(!sameNetwork(ap,{...ap,bssid:"02:00:00:00:00:02"}));
});
test("refresh idle session, pause on expiry, no retry loop, reset decisions after manual re-login",async()=>{
 let time=0,live=true,refreshes=0,manuals=0,attempts=0,pin=true;
 const keeper=new SessionGuard({now:()=>time,interval:120000,identity:async()=>pin,inspect:async()=>live,
   refresh:async()=>{refreshes++;},relogin:async()=>{attempts++;return false;},manual:async()=>{manuals++;}});
 assert.deepEqual(await keeper.tick(),{ready:true,reset:false});assert.equal(refreshes,0);
 time=120001;assert((await keeper.tick()).ready);assert.equal(refreshes,1);
 live=false;time+=120000;assert.deepEqual(await keeper.tick(),{ready:false,reset:true});
 for(let i=0;i<4;i++){time+=60000;assert(!(await keeper.tick()).ready);}
 assert.equal(attempts,1);assert.equal(manuals,1);
 live=true;time+=60000;assert.deepEqual(await keeper.tick(),{ready:false,reset:true});
 time+=60000;assert.deepEqual(await keeper.tick(),{ready:true,reset:false});
 pin=false;assert(!(await keeper.tick(true)).ready);pin=true;assert((await keeper.tick()).reset);
});
test("no periodic GET if disabled; successful re-login never reuses pending advice",async()=>{
 let now=0,refreshes=0,live=true,attempts=0;
 const keeper=new SessionGuard({now:()=>now,interval:1,identity:async()=>true,inspect:async()=>live,keepalive:false,
   refresh:async()=>{refreshes++;},relogin:async()=>{attempts++;live=true;return true;}});
 now=2;assert((await keeper.tick()).ready);assert.equal(refreshes,0);
 live=false;now=4;assert.deepEqual(await keeper.tick(),{ready:false,reset:true});assert.equal(attempts,1);
 now=6;live=false;assert(!(await keeper.tick()).ready);assert.equal(attempts,1);
});
test("re-auth network window is a single exact HTTPS form POST and requires current pin",async()=>{
 function fake(method,url){
   const log=[];return {log,request:()=>({method:()=>method,url:()=>url}),abort:async()=>log.push("abort"),
     fetch:async()=>{log.push("fetch");return {status:()=>200,dispose:async()=>{}};},fulfill:async()=>log.push("fulfill")};
 }
 const auth=origin+"/login.cgi";
 for(const [method,url,match,ok] of [["GET",auth,true,false],["POST",origin+"/apply.cgi",true,false],["POST",auth,false,false],["POST",auth,true,true]]){
   const route=fake(method,url),gate={mode:"reauth",auth:{url:auth,sent:0},pin:async()=>match};
   await guardRoute(route,gate,trust);assert.equal(route.log.includes("fetch"),ok);
   if(ok){const twice=fake(method,url);await guardRoute(twice,gate,trust);assert.deepEqual(twice.log,["abort"]);}
 }
 const manual=fake("POST",origin+"/wlan/config.cgi");await guardRoute(manual,{mode:"manual-login",pin:async()=>true},trust);assert.deepEqual(manual.log,["abort"]);
});
test("login fingerprint only from single visible POST form with explicit local sign-in",async()=>{
 const b=await chromium.launch({executablePath:browserBinary(),headless:true});
 try{
   const ctx=await b.newContext({serviceWorkers:"block"}),p=await ctx.newPage();
   const form='<form action="/login.cgi" method="POST"><input id="userName"><input type="password" id="userPassword"><button id="submitLogin">Sign In</button></form>';
   await ctx.route("**/*",route=>route.fulfill({contentType:"text/html",body:form}));
   await p.goto(origin+"/login.html");
   const v=await loginView(p,origin);assert(v);assert(exactLogin(v.meta,origin));
   const forbidden=makeRelogin({page:p,origin:origin.replace("https:","http:"),initial:ap,fingerprint:v.meta,binding,allowed:trust,
     gate:{},keyring:{lookup(){throw Error("must never call on HTTP");}},identity:async()=>true,inspect:async()=>false});
   assert.equal(await forbidden(),false);
   for(const html of [form.replace('method="POST"','method="GET"'),form.replace('/login.cgi','https://elsewhere.invalid/login.cgi'),
     form.replace('<button','<input id="accountTwo"><button'),form.replace('>Sign In<','>Apply<')]){
     await p.setContent(html);assert.equal(await loginView(p,origin),null);
   }
 }finally{await b.close();}
});
test("fixture credentials never loaded for changed fingerprint/pin; unsuccessful submit is not retried",async()=>{
 const fingerprint={user:"user",pass:"password",button:"login",url:origin+"/login.html",action:origin+"/login.cgi",method:"post",userType:"text",passType:"password",label:"login"};
 let reads=0,posts=0,pin=true,changed=false;
 const gate={},page={goto:async()=>{},waitForResponse:async()=>({status:()=>403})};
 const f={locator:selector=>({fill:async()=>{},click:async()=>{posts++;gate.auth.sent++;}})};
 const build=()=>makeRelogin({page,origin,initial:ap,fingerprint,binding,allowed:trust,gate,identity:async()=>pin,
   keyring:{lookup:async()=>{reads++;return {username:"fixture",password:"fixture"};}},inspect:async()=>true,
   fetchLogin:async()=>({f,meta:changed?{...fingerprint,button:"other"}:fingerprint})});
 changed=true;assert(!await build()());assert.equal(reads,0);
 changed=false;pin=false;assert(!await build()());assert.equal(reads,0);
 pin=true;const fn=build();assert(!await fn());assert.equal(reads,1);assert.equal(posts,1);
 assert(!await fn());assert.equal(posts,1);assert.equal(gate.mode,"locked");
});
test("a stale network pin blocks even GET; automatic auth cannot use cleartext HTTP",async()=>{
 const route=(method,url)=>({request:()=>({method:()=>method,url:()=>url}),fetch:async()=>{assert.fail("transport must not run");},
   fulfill:async()=>{assert.fail("no response expected");},abort:async()=>true});
 assert(await guardRoute(route("GET",origin+"/assets/ui.js"),{mode:"locked",pin:async()=>false},trust));
 const clear=origin.replace("https:","http:")+"/login.cgi";
 assert(await guardRoute(route("POST",clear),{mode:"reauth",auth:{url:clear,sent:0},pin:async()=>true},()=>true));
});

test("arming accepts only the full exact command, safely retries typo/empty and respects exit",async()=>{
 const {armPrompt}=require("./router-session.cjs");
 const gate={mode:"locked"};let seen=0,notices=0;
 const sequence=["START","-", "", "start-idle","  START-IDLE  "];
 const rl={question:async()=>{assert.equal(gate.prompting,true);return sequence[seen++];}};
 assert(await armPrompt(rl,"START-IDLE",gate,()=>false,()=>notices++));
 assert.equal(seen,5);assert.equal(notices,4);assert(!gate.prompting);
 assert(!await armPrompt({question:async()=>"q"},"START-IDLE",gate));
 assert(!await armPrompt({question:async()=>{throw Error();}},"START",gate));
 assert(!await armPrompt({question:async()=>assert.fail("should not prompt")},"START",gate,()=>true));
});
