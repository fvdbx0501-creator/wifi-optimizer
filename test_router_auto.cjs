"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {chromium}=require("playwright");
const {browserBinary}=require("./router-probe.cjs");
const {configure,localOrigin,guardRoute}=require("./router-target.cjs");
const {controls,stageAndClick,sampleCandidate,activityReasons,canScan,argsFrom,requestApproval}=require("./wifi-router-auto.cjs");
const u="http://192.168.50.1"; // invented private example
configure(u);
const c='<select id="wlChannel" name="wlChannel"><option>Auto</option>'+Array.from({length:13},(_,i)=>'<option '+(i===10?'selected':'')+'>'+(i+1)+'</option>').join("")+'</select>';
const w='<select id="channelWidth" name="channelWidth"><option>Auto 20/40</option><option selected>20 MHz</option><option>40 MHz</option></select>';
const upper='<button type="button" id="btnApplySubmit" name="btnApplySubmit">Apply</button>';
const lower='<button type="button" id="btnApplySubmit2" name="btnApplySubmit2" onclick="document.body.dataset.applied=Number(document.body.dataset.applied||0)+1">Apply</button>';
const trusted=()=>true;
test("canonical local routers only",()=>{
 for(const bad of ["https://example.com","http://127.0.0.1","http://192.168.1.1@evil.test","http://10.2.3.4/?token=x","http://10.2.3.4/x","http://10.2.3.4#x","http://3232235777","https://8.8.8.8","http://[::1]","http://192.168.1.1./","http://10.0.0.999"])assert.throws(()=>localOrigin(bad),bad);
 assert.equal(localOrigin("https://172.31.0.254:8443/"),"https://172.31.0.254:8443");
});
test("request gate never follows redirects; denied routes have no transport",async()=>{
 const make=(method,url,status=200)=>{
   const calls=[];
   return {calls,request:()=>({method:()=>method,url:()=>url}),
    abort:async()=>{calls.push("abort");}, fetch:async(o)=>{assert.equal(o.maxRedirects,0);calls.push("fetch");return {status:()=>status,dispose:async()=>{}};},
    fulfill:async()=>{calls.push("fulfill");}};
 };
 for(const [mode,method,url,status,want] of [
   ["login","POST","https://elsewhere.invalid/x",200,["abort"]],
   ["login","POST",u+"/login",302,["fetch","abort"]],
   ["locked","POST",u+"/apply",200,["abort"]],
   ["locked","GET",u+"/status",200,["fetch","fulfill"]],
   ["staging","GET",u+"/x",200,["abort"]],
   ["applying","POST",u+"/apply",200,["fetch","fulfill"]]]){
   const route=make(method,url,status),gate={mode,blocked:0};
   await guardRoute(route,gate);assert.deepEqual(route.calls,want);
 }
});
test("only exact known Huawei form may apply; changes use lower button once",async()=>{
 const browser=await chromium.launch({executablePath:browserBinary(),headless:true,args:["--disable-background-networking"]});
 try{
   const ctx=await browser.newContext({serviceWorkers:"block"});await ctx.route("**/*",r=>r.abort());
   const page=await ctx.newPage();const html='<form>'+upper+c+w+lower+'</form>';
   await page.setContent(html);
   await assert.rejects(controls(page)); // about:blank not a trusted router
   const g=await controls(page,trusted);assert(g.firmwarePattern);assert.equal(g.button.id,"btnApplySubmit2");
   const binding={url:g.url,button:g.button,firmwarePattern:true};
   await assert.rejects(stageAndClick(page,binding,{channel:1,width:20},{channel:6,width:20},{mode:"locked",blocked:0},trusted));
   assert.equal(await page.locator("body").getAttribute("data-applied"),null);
   await stageAndClick(page,binding,g.old,{channel:6,width:20},{mode:"locked",blocked:0},trusted);
   assert.equal(await page.locator("body").getAttribute("data-applied"),"1");
   assert.deepEqual((await controls(page,trusted)).old,{channel:6,width:20});
   for(const incompatible of [html.replace(lower,""),html.replace('name="btnApplySubmit2"','name="other"'),html.replace(c,c+c),
     '<form>'+lower+c+w+upper+'</form>',html.replace('</form>','<button type="button">Apply</button></form>'),
     html.replace('id="btnApplySubmit2"', 'disabled id="btnApplySubmit2"')]){
     await page.setContent(incompatible);await assert.rejects(controls(page,trusted));assert.equal(await page.locator("body").getAttribute("data-applied"),null);
   }
   await page.setContent(html.replace('<select id="wlChannel"', '<select onchange="document.getElementById(\'other\').checked=true" id="wlChannel"').replace('<form>', '<form><input type="checkbox" id="other">'));
   await assert.rejects(stageAndClick(page,binding,g.old,{channel:6,width:20},{mode:"locked",blocked:0},trusted));
   assert.equal(await page.locator("body").getAttribute("data-applied"),null);
 }finally{await browser.close();}
});
test("accept fresh, same-gateway, justified 20MHz candidate only",()=>{
 const s={recommendation:[6,20],unhealthy:true,channel:11,width:20,gateway:"192.168.50.1",interface:"wifi0",bssid:"02:00:00:00:00:01",cache_age_s:20,observed_at:1000};
 assert.deepEqual(sampleCandidate(s,1001),{channel:6,width:20});
 for(const change of [{unhealthy:false},{cache_age_s:301},{cache_age_s:null},{recommendation:null},{recommendation:[6,40]},
   {recommendation:[11,20]},{gateway:"10.1.2.3"},{observed_at:980},{bssid:":::::::"},{interface:"-bad"}])
   assert.equal(sampleCandidate({...s,...change},1001),null);
 assert.equal(sampleCandidate({...s,interface:"aaaaaaaa-1111-2222-3333-444444444444"},1001).channel,6);
});
test("read-only default, game/call guard, negative/timeout fail closed",async()=>{
 assert.equal(argsFrom([]).auto,false);assert.equal(argsFrom(["--auto","--prompt-all"]).idleAuto,false);
 assert.throws(()=>argsFrom(["--latency","0"]));
 assert(activityReasons(["FortniteClient-Win64"],[],[],[]).length);
 assert(activityReasons([],[],[{source:1}],[]).length);
 assert.deepEqual(activityReasons(["steam","discord","firefox"],[],[],[]),[]);
 assert(activityReasons([],[],[],[{corked:false}]).length);
 assert(!canScan({scan:true},{unhealthy:true,recommendation:null},["busy"]));
 assert(canScan({scan:true},{unhealthy:true,recommendation:null},[]));
 const req=runner=>requestApproval({avg_ms:31,loss_pct:0},{channel:11,width:20},{channel:6,width:20},["fixture"],runner);
 assert(await req(async()=>({stdout:""})));
 for(const code of [1,5,127,"ETIMEDOUT",null])assert(!await req(async()=>{throw Object.assign(Error(),{code});}));
});
