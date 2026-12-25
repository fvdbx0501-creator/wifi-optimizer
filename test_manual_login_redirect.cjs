"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const http=require("node:http");
const {chromium}=require("playwright");
const {browserBinary}=require("./router-probe.cjs");
const {guardRoute,manualRedirect,safeNativeRedirect,installNativeManualGuard}=require("./router-target.cjs");
const sample="http://192.168.50.1";
const trusted=u=>new URL(u).origin===sample;
test("redirect target does not replay login POST or go to arbitrary origin/action",()=>{
 for(const status of [301,302,303])assert.equal(manualRedirect(sample+"/login.cgi","/index.asp",status,"POST",trusted),sample+"/index.asp");
 assert(safeNativeRedirect(sample+"/login.cgi","/index.asp?session=fixture",302,"POST",trusted));
 for(const status of [307,308])assert.equal(manualRedirect(sample+"/login.cgi","/index.asp",status,"POST",trusted),null);
 for(const location of ["https://elsewhere.invalid/index.asp","//elsewhere.invalid/index.asp","/index.asp?password=fixture","/index.asp#fragment","/wlan/apply.cgi","/reboot/index.asp","/wlan/save/index.asp","/logout.asp"])
   assert.equal(manualRedirect(sample+"/login.cgi",location,302,"POST",trusted),null);
});
test("Chromium real manual login 302 and Set-Cookie: next request GET, no password/body replay, pin enforced",async()=>{
 let seenPost=0,seenGet=0,pin=true,gotCookie=false,gotPostAtDestination=false,outside=0;
 const server=http.createServer((req,res)=>{
   if(req.url==="/"){
     res.setHeader("Content-Type","text/html");return res.end('<!doctype html><form method="post" action="/login.cgi"><input name="user"><input type=password name="pass"><button>Login</button></form>');
   }
   if(req.url==="/login.cgi"&&req.method==="POST"){
     seenPost++;assert.equal(req.headers.origin,origin,"native browser supplies Origin");assert(/Mozilla/.test(req.headers["user-agent"]),"native browser sends actual browser UA");req.resume();req.on("end",()=>{
       res.writeHead(302,{Location:"/index.asp?session=synthetic","Set-Cookie":"fixture=1; Path=/; HttpOnly","Cache-Control":"no-store"});res.end();
     });return;
   }
   if(req.url==="/index.asp?session=synthetic"){
     seenGet++;gotPostAtDestination=req.method!=="GET";gotCookie=/fixture=1/.test(req.headers.cookie||"");
     res.setHeader("Content-Type","text/html");return res.end("<h1>LOGIN OK</h1>");
   }
   if(req.url==="/unsafe"){res.writeHead(307,{Location:"/outside"});return res.end();}
   if(req.url==="/outside"){outside++;return res.end();}
   res.statusCode=404;res.end();
 });
 await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
 const origin="http://127.0.0.1:"+server.address().port;
 const gate={mode:"login",pin:async()=>pin};
 const browser=await chromium.launch({executablePath:browserBinary(),headless:true,args:["--no-proxy-server","--disable-background-networking"]});
 try{
   const ctx=await browser.newContext({serviceWorkers:"block"}),page=await ctx.newPage();
   await ctx.route("**/*",route=>guardRoute(route,gate,u=>new URL(u).origin===origin));
   await installNativeManualGuard(ctx,page,gate,u=>new URL(u).origin===origin);
   await page.goto(origin+"/");
   await page.locator('[name="user"]').fill("synthetic-user");
   await page.locator('[name="pass"]').fill("synthetic-password");
   await page.locator("button").click();
   await page.waitForURL(origin+"/index.asp?session=synthetic",{timeout:8000});
   assert.equal(await page.locator("h1").textContent(),"LOGIN OK");
   assert.equal(seenPost,1);assert.equal(seenGet,1);assert(!gotPostAtDestination);assert(gotCookie);
   await page.setContent('<form method=post action="/unsafe"><button>Test</button></form>');
   await page.locator("button").click().catch(()=>{});
   await page.waitForTimeout(100);
   assert.equal(outside,0,"POST redirect must not replay");
   pin=false;await assert.rejects(page.goto(origin+"/index.asp?session=synthetic"));assert.equal(seenGet,1);
 }finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
});
test("native guarded browser refuses redirect to a second loopback origin before any request",async()=>{
 let destination=0;
 const remote=http.createServer((req,res)=>{destination++;req.resume();res.end("never");});
 await new Promise(resolve=>remote.listen(0,"127.0.0.1",resolve));
 const other="http://127.0.0.1:"+remote.address().port;
 const server=http.createServer((req,res)=>{
   if(req.method==="POST"){req.resume();res.writeHead(req.url==="/307"?307:302,{Location:other+"/index.asp"});return res.end();}
   res.setHeader("Content-Type","text/html");return res.end('<form method=post action="/307"><input type=password name=pass><button>Send</button></form>');
 });
 await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
 const origin="http://127.0.0.1:"+server.address().port;
 const browser=await chromium.launch({executablePath:browserBinary(),headless:true,args:["--no-proxy-server"]});
 const gate={mode:"login",pin:async()=>true};
 const trust=u=>new URL(u).origin===origin;
 try{
   const ctx=await browser.newContext({serviceWorkers:"block"}),p=await ctx.newPage();
   await ctx.route("**/*",route=>guardRoute(route,gate,trust));
   await installNativeManualGuard(ctx,p,gate,trust);
   for(const action of ["/307","/302"]){
     await p.goto(origin+"/");
     await p.locator("form").evaluate((form,action)=>{form.action=action;},action);
     await p.locator("input").fill("synthetic-secret");
     await p.locator("button").click().catch(()=>{});
     await p.waitForTimeout(100);
     assert.equal(destination,0);
   }
 }finally{await browser.close();await Promise.all([new Promise(resolve=>server.close(resolve)),new Promise(resolve=>remote.close(resolve))]);}
});
