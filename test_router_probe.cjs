"use strict";
const assert=require("node:assert/strict");
const {chromium}=require("playwright");
const {allowed,classify,probe,summary,browserBinary}=require("./router-probe.cjs");
(async()=>{
  require("./router-target.cjs").configure("http://192.168.50.1");
  assert(allowed("http://192.168.50.1/index.asp"));
  for(const u of ["http://192.168.50.1.evil.test/","http://192.168.50.1:81/","http://foo@192.168.50.1/","https://192.168.50.1/","http://example.org/"])
    assert(!allowed(u),u);
  assert.equal(classify({id:"SSID",name:"s",label:"SSID",rowLabel:"",options:["x","y"]}),null);
  const b=await chromium.launch({executablePath:browserBinary(),headless:true,args:["--no-proxy-server","--disable-background-networking"]});
  try {
    const ctx=await b.newContext({serviceWorkers:"block",acceptDownloads:false});
    await ctx.route("**/*",r=>r.abort());
    const p=await ctx.newPage();
    await p.setContent(`<table><tr><td>Channel</td><td><select id="channel" name="channel"><option>Auto</option><option>1</option><option selected>11</option></select></td></tr>
    <tr><td>Channel Width</td><td><select id="ChannelWidth"><option selected>20MHz</option><option>40MHz</option><option>Auto 20/40 MHz</option></select></td></tr></table>
    <input type="password" value="SENSITIVE_FIXTURE"><input type="hidden" value="SECRET_FIXTURE">
    <select id="SSID"><option>PRIVATE_FIXTURE</option><option>PRIVATE2_FIXTURE</option></select>
    <select id="channelOther" hidden><option>1</option><option>11</option></select>`);
    assert.equal((await probe(p)).length,0,"untrusted URL must be skipped");
    const result=summary(await probe(p,_=>true));
    assert.equal(result.confirmed,true);
    assert.equal(result.channel.selected,"11");
    assert.equal(result.width.selected,"20MHz");
    assert(!JSON.stringify(result).match(/FIXTURE/i));
    assert.equal(summary([...await probe(p,_=>true),result.channel]).confirmed,false);
    console.log("OK: host allowlist, offline Chromium launch, visible channel/width parsing, excludes credentials/hidden/other controls, duplicate rejection.");
  } finally {await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1;});
