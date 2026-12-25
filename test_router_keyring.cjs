"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {createRouterKeyring,runPrivate}=require("./router-keyring.cjs");
const ID={origin:"https://192.168.56.1",bssid:"02:11:22:33:44:55"};
const OTHER={...ID,bssid:"02:11:22:33:44:66"};
const CREDENTIALS={username:"fixtureUser",password:"fixture secret | ß 😺"};
const VALUE={version:1,...ID,...CREDENTIALS};
const ARGS=["application","wifi-optimizer","purpose","router-login-v1","origin",ID.origin,"bssid",ID.bssid];
function make(runner,platform="linux"){
  return createRouterKeyring({runner,platform,secretTool:"/mock/secret-tool",dialogTool:"/mock/zenity"});
}
const empty=(code=0)=>({code,output:Buffer.alloc(0)});

test("store uses exactly scoped attributes and private stdin, zeroes buffer",async()=>{
  let remembered;
  const kr=make(async (bin,args,opts)=>{
    assert.equal(bin,"/mock/secret-tool");
    assert.deepEqual(args,["store","--label=Wi-Fi Optimizer router login",...ARGS]);
    assert.deepEqual(JSON.parse(opts.input.toString("utf8")),VALUE);
    assert.ok(!JSON.stringify(args).includes(CREDENTIALS.username));
    assert.ok(!JSON.stringify(args).includes(CREDENTIALS.password));
    remembered=opts.input;
    return empty();
  });
  assert.equal(kr.available(),true);
  assert.equal(await kr.store({...ID,bssid:ID.bssid.toUpperCase()},CREDENTIALS),true);
  assert.ok(remembered.length>0&&remembered.every(x=>x===0));
});

test("lookup requires same app/router/BSSID and validates protected payload scope",async()=>{
  let out=Buffer.from(JSON.stringify(VALUE));
  const kr=make(async (bin,args,opts)=>{
    assert.equal(bin,"/mock/secret-tool");
    assert.deepEqual(args,["lookup",...ARGS]);assert.equal(opts.input,undefined);
    return {code:0,output:out};
  });
  assert.deepEqual(await kr.lookup(ID),CREDENTIALS);
  assert.ok(out.every(x=>x===0));
  out=Buffer.from(JSON.stringify({...VALUE,...OTHER}));
  await assert.rejects(kr.lookup(ID),/credential operation failed/);
  assert.ok(out.every(x=>x===0));
});

test("invalid binding can't reach a subprocess or reflect private input",async()=>{
  const kr=make(async()=>assert.fail("no subprocess allowed"));
  for(const origin of ["https://public.example","https://user:fixtureSecret@192.168.1.1",
    "http://192.168.1.1","https://192.168.1.1/other","https://192.168.1.1?x=fixtureSecret","https://0xc0a80101"]){
    await assert.rejects(kr.lookup({...ID,origin}),e=>!e.message.includes("fixtureSecret"));
  }
  for(const bssid of ["ff:ff:ff:ff:ff:ff","01:00:00:00:00:01","00:00:00:00:00:00","x;fixtureSecret"]){
    await assert.rejects(kr.store({...ID,bssid},CREDENTIALS),e=>!e.message.includes("fixtureSecret"));
  }
});

test("malformed, locked or missing lookup never succeeds; raw errors sanitized",async()=>{
  const broken=make(async()=>{throw Error("PRIVATE_DIAGNOSTIC");});
  await assert.rejects(broken.lookup(ID),e=>!e.message.includes("PRIVATE_DIAGNOSTIC"));
  const absent=make(async()=>empty(1));
  assert.equal(await absent.lookup(ID),null);
  const garbage=Buffer.from("not JSON PRIVATE_DIAGNOSTIC");
  await assert.rejects(make(async()=>({code:0,output:garbage})).lookup(ID),e=>!e.message.includes("PRIVATE_DIAGNOSTIC"));
  assert.ok(garbage.every(x=>x===0));
});

test("clear is app-scoped; no collection-wide or search operation",async()=>{
  const kr=make(async(bin,args)=>{assert.deepEqual(args,["clear",...ARGS]);return empty();});
  assert.equal(await kr.clear(ID),true);
});

test("Windows always falls back to manual entry and never invokes service",async()=>{
  const kr=make(async()=>assert.fail("no keyring on Windows"),"win32");
  assert.equal(kr.available(),false);
  assert.equal(await kr.lookup(ID),null);
  assert.equal(await kr.enroll(ID),false);
  await assert.rejects(kr.store(ID,CREDENTIALS));
  await assert.rejects(kr.clear(ID));
});

test("masked explicit enrollment -- cancel doesn't write; changed binding doesn't write",async()=>{
  let dialogs=0;
  let output;
  const kr=make(async(bin,args)=>{
    assert.equal(bin,"/mock/zenity");
    assert.ok(args.includes("--add-password=Router username"));
    assert.ok(args.includes("--add-password=Router password"));
    assert.ok(args.includes("--ok-label=Save in keyring"));
    assert.ok(args.some(a=>a.includes(ID.origin)&&a.includes(ID.bssid)));
    ++dialogs;
    output=Buffer.from(CREDENTIALS.username+"\x1f"+CREDENTIALS.password+"\n");
    return {code:dialogs===1?1:0,output};
  });
  assert.equal(await kr.enroll(ID,{stillBound:async()=>true}),false);assert.ok(output.every(x=>x===0));
  assert.equal(await kr.enroll(ID,{stillBound: async()=>false}),false);assert.ok(output.every(x=>x===0));
  assert.equal(dialogs,2);
});

test("enrollment requires identity recheck callback and HTTPS before prompt",async()=>{
  const kr=make(async()=>assert.fail("no dialog or service allowed"));
  await assert.rejects(kr.enroll(ID),/identity/);
  await assert.rejects(kr.enroll({...ID,origin:"http://192.168.56.1"},{stillBound:async()=>true}),/HTTPS/);
});

test("explicit enrollment stores only same binding after new verification",async()=>{
  let calls=0,confirmed=false;
  const kr=make(async(bin,args,opts)=>{
    if(++calls===1)
      return {code:0,output:Buffer.from(CREDENTIALS.username+"\x1f"+CREDENTIALS.password+"\n")};
    assert.equal(bin,"/mock/secret-tool");assert.equal(confirmed,true);
    assert.deepEqual(JSON.parse(opts.input.toString("utf8")),VALUE);
    return empty();
  });
  assert.equal(await kr.enroll(ID,{stillBound:async id=>{assert.deepEqual(id,ID);confirmed=true;return true;}}),true);
  assert.equal(calls,2);
});

test("oversized or invalid private output and credentials fail without leaks",async()=>{
  const output=Buffer.alloc(16385,1);
  await assert.rejects(make(async()=>({code:0,output})).lookup(ID));
  assert.ok(output.every(x=>x===0));
  const kr=make(async()=>assert.fail("invalid secret must not escape process"));
  await assert.rejects(kr.store(ID,{username:"fixture",password:"line\nsecond"}));
  await assert.rejects(kr.store(ID,{username:"",password:"nonempty"}));
  await assert.rejects(kr.store(ID,{username:"x",password:"z".repeat(1025)}));
});

test("private child runner uses bounded pipes and does not leak stderr",async()=>{
  const child=await runPrivate(process.execPath,["-e","process.stdin.pipe(process.stdout);process.stderr.write('fixture stderr')"],{input:Buffer.from("fixture input")});
  assert.equal(child.code,0);assert.equal(child.output.toString("utf8"),"fixture input");
  child.output.fill(0);
  await assert.rejects(runPrivate(process.execPath,["-e","process.stdout.write('x'.repeat(4096))"],{maxOutput:1}));
  await assert.rejects(runPrivate(process.execPath,["-e","setTimeout(()=>{},30000)"],{timeout:100}));
});
