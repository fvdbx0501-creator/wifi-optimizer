#!/usr/bin/env node
"use strict";
// A user-operated, isolated read-only probe for the published WLAN web form.
// Never reads login inputs, current browser profiles, cookies, or hidden fields.
// A separate Chromium context exists only for this process; no storageState().
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline/promises");
const { chromium } = require("playwright");
const {allowed,configure,python,guardRoute,directProcessEnv}=require("./router-target.cjs");
function browserBinary() {
  const own=chromium.executablePath();
  if (!fs.existsSync(own)) throw new Error("Install the pinned Chromium with npx playwright install chromium");
  return own;
}
function channelLabel(text) {
 return /^(?:auto(?:matic)?|(?:channel\s+)?(?:[1-9]|1[0-4])(?:\s*\(\s*24\d{2}\s*mhz\s*\))?)$/i.test(text.trim());
}
function widthLabel(text) {
 return /^(?:auto(?:matic)?\s*)?(?:20\s*(?:mhz)?|40\s*(?:mhz)?|20\s*\/\s*40\s*(?:mhz)?)$/i.test(text.trim());
}
function classify(row) {
  const cue = [row.id,row.name,row.label,row.rowLabel].join(" ").replace(/[_-]/g," ").toLowerCase();
  const opts = row.options;
  if (opts.length < 2 || opts.length > 16) return null;
  if (/channel\s*(?:width|bandwidth)|bandwidth|band\s*width/.test(cue) &&
      opts.every(widthLabel) && opts.some(t=>/20/.test(t)) && opts.some(t=>/40/.test(t))) return "width";
  if (/channel/.test(cue) && !/width|bandwidth/.test(cue) &&
      opts.every(channelLabel) && opts.some(t=>/^1$|^channel 1$|^1\s*\(/i.test(t.trim())) &&
      opts.some(t=>/^11$|^channel 11$|^11\s*\(/i.test(t.trim()))) return "channel";
  return null;
}
function cleanIdentifier(v){ return /^[a-zA-Z0-9_.:-]{1,64}$/.test(v)?v:"(без безопасного ID)"; }
async function probe(page, trusted=allowed) {
  let result=[];
  for(const frame of page.frames()){
    if(!trusted(frame.url()))continue;
    const matches=await frame.locator("select:visible").evaluateAll((nodes)=>nodes.map(s=>{
      const labels=Array.from(s.labels||[], l=>l.innerText.trim());
      const td=s.closest("td"), neighbor=td?.previousElementSibling;
      const row={id:s.id||"",name:s.name||"",label:labels.join(" "),rowLabel:neighbor?.innerText.trim()||""};
      if (!/channel|bandwidth|band\s*width/i.test([row.id,row.name,row.label,row.rowLabel].join(" ").replace(/[_-]/g," "))) return null;
      return {...row,options:Array.from(s.options,o=>o.text.trim()),selected:s.selectedOptions[0]?.text.trim()||""};
    }).filter(Boolean));
    for(const row of matches){
      const kind=classify(row);
      if(kind)result.push({kind,id:cleanIdentifier(row.id),name:cleanIdentifier(row.name),options:row.options,
         selected:row.options.includes(row.selected)?row.selected:"(не выбран)"});
    }
  }
  return result;
}
function summary(rows) {
  let ch=rows.filter(r=>r.kind==="channel"),wd=rows.filter(r=>r.kind==="width");
  if(ch.length!==1||wd.length!==1)return {confirmed:false, reason:"Однозначная пара Channel/Channel Width не найдена (возможны несколько форм).", channelMatches:ch.length,widthMatches:wd.length};
  return {confirmed:true,channel:ch[0],width:wd[0]};
}
async function main() {
  if(process.argv.includes("--help")){console.log("node router-probe.cjs --router http[s]://<Wi-Fi-gateway>");return;}
  if(process.argv.length!==4||process.argv[2]!=="--router")throw Error("Pass --router explicitly");
  const ORIGIN=configure(process.argv[3]);
  const [bin,...pre]=python();
  const link=JSON.parse(require("node:child_process").execFileSync(bin,[...pre,path.join(__dirname,"wifi-advisor.py"),"--link-json"],{encoding:"utf8",timeout:35000}));
  if(link.gateway!==new URL(ORIGIN).hostname)throw Error("Not the active Wi-Fi gateway");
  if(!process.stdin.isTTY)throw new Error("Запусти вручную в терминале: для входа нужна твоя интерактивная сессия.");
  // Chromium browser defaults + network proxy explicitly disabled only for this process.
  const asyncExec=require("node:util").promisify(require("node:child_process").execFile);
  const sameNetwork=require("./router-session.cjs").sameNetwork;
  let checking=null;
  const pin=()=>{
    if(!checking)checking=asyncExec(bin,[...pre,path.join(__dirname,"wifi-advisor.py"),"--link-json","--interface",link.interface],{timeout:36000,maxBuffer:16384,encoding:"utf8"})
      .then(r=>sameNetwork(link,JSON.parse(r.stdout)),()=>false).catch(()=>false).finally(()=>{checking=null;});
    return checking;
  };
  const env=directProcessEnv();
  const browser=await chromium.launch({executablePath:browserBinary(),headless:false,
    env,args:["--no-proxy-server","--disable-background-networking","--disable-sync","--no-first-run"]});
  const rl=readline.createInterface({input:process.stdin,output:process.stdout});
  let cancelling=false;
  const cancel=()=>{if(cancelling)return;cancelling=true;rl.close();browser.close().catch(()=>{});};
  process.once("SIGINT",cancel);process.once("SIGTERM",cancel);rl.once("SIGINT",cancel);
  try{
    const context=await browser.newContext({serviceWorkers:"block",acceptDownloads:false});
    const gate={mode:"login",pin,note:m=>console.log(m)};
    await context.route("**/*",route=>guardRoute(route,gate));
    await context.routeWebSocket(/.*/,ws=>{
      // This router uses ordinary HTTP. Do not permit websocket connections.
      ws.close();
    });
    const page=await context.newPage();
    await require("./router-target.cjs").installNativeManualGuard(context,page,gate,allowed);
    if(new URL(ORIGIN).protocol==="http:")console.log("HTTP: пароль и cookies при ручном входе идут по локальной сети без TLS.");
    await page.goto(ORIGIN, {waitUntil:"domcontentloaded", timeout:15000});
    console.log("Открыт временный браузер только для роутера. Войди сам, не вводи пароль в терминал. Открой WLAN → Advanced/Configuration. Не нажимай Apply.");
    await rl.question("Когда на экране будут поля Channel и Channel Width, нажми Enter здесь. Ctrl+C отменяет. ");
    if(!cancelling){
      console.log(JSON.stringify(summary(await probe(page)),null,2));
      console.log("Настройки не изменены. Временный браузер закрывается; пароль и сессия программой не сохранены.");
    }
  }finally{
    process.removeListener("SIGINT",cancel);process.removeListener("SIGTERM",cancel);
    rl.close();
    await browser.close();
  }
}
module.exports={allowed,channelLabel,widthLabel,classify,probe,summary,browserBinary};
if(require.main===module) main().catch(()=>{console.error("Не удалось прочитать разрешённую форму либо браузер недоступен. Настройки не менялись.");process.exitCode=1;});
