"use strict";

/**
 * Optional Linux Secret Service storage. Never call this outside the explicit,
 * verified router-adapter flow. No browsing, network probing or password files.
 *
 * Secret Service attributes are not secrets (origin/BSSID are local metadata).
 * Usernames/passwords are encoded only in the secret value and sent through
 * private child-process pipes. No keyring command is run merely by importing.
 */
const {spawn}=require("node:child_process");
const {accessSync,constants}=require("node:fs");
const {TextDecoder}=require("node:util");
const {localOrigin}=require("./router-target.cjs");
const UTF8=new TextDecoder("utf-8",{fatal:true});
const MAX=16384;
const SEPARATOR="\u001f";
const LABEL="Wi-Fi Optimizer router login";
const APP="wifi-optimizer";
const PURPOSE="router-login-v1";

function genericError(){
  return Error("Router credential operation failed or was cancelled; use manual login.");
}

function normalize(binding){
  if(!binding||typeof binding.origin!=="string"||typeof binding.bssid!=="string")
    throw Error("Router credential binding is missing.");
  // Parse errors may include the input in Node's exceptions; never propagate.
  let origin;
  try{origin=localOrigin(binding.origin);}catch{throw Error("Invalid private router origin.");}
  if(!origin.startsWith("https://"))throw Error("Saved router login requires HTTPS; use manual login for HTTP.");
  const bssid=binding.bssid.toLowerCase();
  if(!/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(bssid)||
     bssid==="00:00:00:00:00:00"||(parseInt(bssid.slice(0,2),16)&1))
    throw Error("Invalid unicast Wi-Fi AP identifier.");
  return {origin,bssid};
}

function attributes(binding){
  return ["application",APP,"purpose",PURPOSE,"origin",binding.origin,"bssid",binding.bssid];
}

function validCredential(value){
  return typeof value==="string"&&value.length>0&&Buffer.byteLength(value,"utf8")<=1024&&
      !/[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(value);
}
function validated(credentials){
  if(!credentials||!validCredential(credentials.username)||!validCredential(credentials.password))
    throw Error("Username or password is empty, unsupported, or too long.");
  return {username:credentials.username,password:credentials.password};
}
function fixedBinary(name){
  for(const path of ["/usr/bin/"+name,"/bin/"+name]){
    try{accessSync(path,constants.X_OK);return path;}catch{}
  }
  return null;
}

/**
 * Capture bounded bytes from local CLI. stderr is never retained. Child stdout
 * is not a terminal and is never echoed. The returned buffer belongs to the
 * caller and must be cleared in a finally block. Timeout kills the process.
 */
function runPrivate(binary,args,{input=null,timeout=15000,maxOutput=MAX}={}){
  return new Promise((resolve,reject)=>{
    let child, timer, settled=false, code=null, used=0;
    const chunks=[];
    const forget=()=>{for(const chunk of chunks)chunk.fill(0);chunks.length=0;};
    const fail=()=>{
      if(settled)return;
      settled=true;
      clearTimeout(timer);
      forget();
      try{child?.kill("SIGKILL");}catch{}
      reject(genericError());
    };
    try{
      child=spawn(binary,args,{stdio:["pipe","pipe","ignore"],shell:false,windowsHide:true});
      child.on("error",fail);
      child.stdin.on("error",fail);
      child.stdout.on("error",fail);
      child.stdout.on("data",chunk=>{
        if(settled){chunk.fill(0);return;}
        if(used+chunk.length>maxOutput){chunk.fill(0);fail();return;}
        chunks.push(chunk);used+=chunk.length;
      });
      child.on("close",exitCode=>{
        if(settled)return;
        code=exitCode;
        if(!Number.isInteger(code)){fail();return;}
        settled=true;clearTimeout(timer);
        const output=Buffer.concat(chunks,used);forget();
        resolve({code,output});
      });
      timer=setTimeout(fail,timeout);
      child.stdin.end(input===null?undefined:input);
    }catch{fail();}
  });
}

function createRouterKeyring({runner=runPrivate,platform=process.platform,
                              secretTool,dialogTool}={}){
  // Absolute known binaries, not PATH lookup or arbitrary shell commands.
  const keyring=platform==="linux"?(secretTool??fixedBinary("secret-tool")):null;
  const dialog=platform==="linux"?(dialogTool??fixedBinary("zenity")):null;
  const available=()=>Boolean(keyring);
  async function invoke(binary,args,options){
    try{
      const result=await runner(binary,args,options);
      if(!result||!Number.isInteger(result.code)||!Buffer.isBuffer(result.output))
        throw genericError();
      if(result.output.length>(options?.maxOutput??MAX)){
        result.output.fill(0);throw genericError();
      }
      return result;
    }catch{throw genericError();}
  }
  async function store(binding,credentials){
    if(!available())throw genericError();
    const id=normalize(binding), values=validated(credentials);
    const input=Buffer.from(JSON.stringify({version:1,...id,...values}),"utf8");
    let output;
    try{
      const r=await invoke(keyring,["store","--label="+LABEL,...attributes(id)],{input,maxOutput:256});
      output=r.output;
      if(r.code!==0)throw genericError();
      return true;
    }finally{
      input.fill(0);
      output?.fill(0);
    }
  }
  async function lookup(binding){
    if(!available())return null;
    const id=normalize(binding);
    let output;
    try{
      const r=await invoke(keyring,["lookup",...attributes(id)],{maxOutput:MAX});
      output=r.output;
      if(r.code!==0||!output.length)return null;
      let payload;
      try{payload=JSON.parse(UTF8.decode(output));}catch{throw genericError();}
      // Defense in depth: verify the same binding inside the protected value.
      if(!payload||payload.version!==1||payload.origin!==id.origin||payload.bssid!==id.bssid)
        throw genericError();
      return validated(payload);
    }finally{output?.fill(0);}
  }
  async function clear(binding){
    if(!available())throw genericError();
    const id=normalize(binding);
    let output;
    try{
      const r=await invoke(keyring,["clear",...attributes(id)],{maxOutput:256});
      output=r.output;
      if(r.code!==0)throw genericError();
      return true;
    }finally{output?.fill(0);}
  }
  async function enroll(binding,{stillBound}={}){
    if(!available()||!dialog)return false;
    if(typeof stillBound!=="function")throw Error("Router identity must be rechecked before enrollment.");
    const id=normalize(binding);
    let output,values;
    try{
      // Both fields are masked. The Save button, displayed scope and local
      // cancel path are the enrollment confirmation. No ordinary browser
      // field values are read. Only an explicit call opens this dialog.
      const r=await invoke(dialog,["--forms","--modal","--timeout=120",
        "--title=Wi-Fi Optimizer: protect router login",
        "--text=Save a login for "+id.origin+" (Wi-Fi AP "+id.bssid+") in your local Secret Service? Enter credentials only for this router.",
        "--add-password=Router username","--add-password=Router password",
        "--separator="+SEPARATOR,"--ok-label=Save in keyring","--cancel-label=Cancel"],
        {timeout:125000,maxOutput:4096});
      output=r.output;
      if(r.code!==0)return false;
      let entries;
      try{entries=UTF8.decode(output).replace(/\r?\n$/,"").split(SEPARATOR);}catch{throw genericError();}
      if(entries.length!==2)throw genericError();
      values=validated({username:entries[0],password:entries[1]});
      entries[0]=entries[1]="";
    }finally{output?.fill(0);}
    // The adapter can recheck the selected AP/router after the prompt.
    try{
      if(await stillBound(id)!==true)return false;
      return await store(id,values);
    }finally{
      // JavaScript strings cannot be guaranteed to be erased; drop references.
      values.username="";values.password="";values=null;
    }
  }
  return Object.freeze({available,store,lookup,clear,enroll});
}

module.exports={createRouterKeyring,runPrivate};
