#!/usr/bin/env node
"use strict";
const {armPrompt,SessionGuard,settingsURL,sameNetwork,loginView,makeRelogin}=require("./router-session.cjs");
// Router-specific integration. Default is read-only. --auto: manually log in
// once in a temporary browser, review Apply, arm and leave process running.
const {chromium}=require("playwright");
const {allowed,browserBinary}=require("./router-probe.cjs");
const {spawn,execFileSync,execFile}=require("node:child_process");
const {promisify}=require("node:util");
const exec=promisify(execFile);
const {createInterface}=require("node:readline/promises");
const path=require("node:path");
const {configure,localOrigin,gateway,python,guardRoute,directProcessEnv}=require("./router-target.cjs");
const [pythonBin,...pythonPrefix]=python();
const advisor=path.join(__dirname,"wifi-advisor.py");
const CHANNEL='select#wlChannel[name="wlChannel"]',WIDTH='select#channelWidth[name="channelWidth"]';
const BUTTONS='button:visible,input[type="button"]:visible,input[type="submit"]:visible,input[type="image"]:visible,a:visible,[role="button"]:visible';
const EXPECT_CHANNEL=["Auto",...Array.from({length:13},(_,i)=>String(i+1))];
const EXPECT_WIDTH=["Auto 20/40","20 MHz","40 MHz"];
// Read-only observation on a Huawei HG8245T firmware: two visible enabled
// Apply buttons in one form, upper Basic and lower Advanced after width.
// This is an exact fingerprint, not a general "choose last Apply" rule.
const VERIFIED_APPLIES=[
 {id:"btnApplySubmit",name:"btnApplySubmit",tag:"button",type:"button",label:"Apply",relation:"same-form",position:"before-channel"},
 {id:"btnApplySubmit2",name:"btnApplySubmit2",tag:"button",type:"button",label:"Apply",relation:"same-form",position:"after-width"}
];
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const fail=m=>{const e=new Error(m);e.safe=true;throw e;};
const exact=(x,y)=>JSON.stringify(x)===JSON.stringify(y);
const integer=(x,a,b)=>Number.isInteger(x)&&x>=a&&x<=b;
const decision=(s)=>typeof s==="string"&&s.trim()==="approve";

async function controls(page,trusted=allowed,selectedButton=null){
 const matches=[];
 for(const f of page.frames()){
   if(!trusted(f.url()))continue;
   const c=f.locator(CHANNEL),w=f.locator(WIDTH);
   const nc=await c.count(),nw=await w.count();
   if(nc||nw)matches.push({f,c,w,nc,nw});
 }
 if(matches.length!==1)fail("Два подтверждённых поля не найдены однозначно в одной разрешённой рамке; возможно, сессия истекла.");
 const {f,c,w,nc,nw}=matches[0];
 if(nc!==1||nw!==1||!await c.isVisible()||!await w.isVisible()||!await c.isEnabled()||!await w.isEnabled())
   fail("Поля повторяются, скрыты или недоступны.");
 const data=await f.locator(CHANNEL+","+WIDTH).evaluateAll(nodes=>nodes.map(s=>({id:s.id,
   options:Array.from(s.options,o=>o.text.trim()),selected:s.selectedOptions[0]?.text.trim()||""})));
 const cd=data.find(d=>d.id==="wlChannel"),wd=data.find(d=>d.id==="channelWidth");
 if(!cd||!wd||!exact(cd.options,["Auto",...Array.from({length:13},(_,i)=>String(i+1))])||
    !exact(wd.options,["Auto 20/40","20 MHz","40 MHz"]))fail("Варианты полей изменились; повторная ручная проверка необходима.");
 const old={channel:Number(cd.selected),width:Number(wd.selected.split(" ")[0])};
 // Auto settings are deliberately not accepted for automated writes.
 if(!integer(old.channel,1,13)||![20,40].includes(old.width)||wd.selected!==old.width+" MHz")
   fail("Для своего режима сначала вручную установи фиксированный канал и ширину.");
 const raw=await f.locator(BUTTONS).evaluateAll(nodes=>{
   const c=document.querySelector('select#wlChannel[name="wlChannel"]'),w=document.querySelector('select#channelWidth[name="channelWidth"]');
   if(!c||!w)return [];
   return nodes.map((b,index)=>{
     const labels=[b.tagName==="INPUT"?b.value:b.innerText,b.getAttribute("aria-label"),b.getAttribute("alt"),b.getAttribute("title")]
       .filter(v=>typeof v==="string").map(v=>v.trim());
     const label=labels.find(v=>/^(?:apply|применить)$/i.test(v));
     if(!label)return null;
     const relation=c.form&&c.form===w.form&&b.form===c.form?"same-form":
       !c.form&&!w.form&&!b.form?"no-form":"different-form";
     const after=Boolean(w.compareDocumentPosition(b)&Node.DOCUMENT_POSITION_FOLLOWING);
     const before=Boolean(c.compareDocumentPosition(b)&Node.DOCUMENT_POSITION_PRECEDING);
     return {index,id:b.id||"",name:b.name||"",tag:b.tagName.toLowerCase(),
       type:b.getAttribute("type")||"",label,relation,position:after?"after-width":before?"before-channel":"between",
       y:Math.round(b.getBoundingClientRect().top),disabled:Boolean(b.disabled||b.getAttribute("aria-disabled")==="true")};
   }).filter(Boolean);
 });
 const candidates=[];
 for(const row of raw){
   // Do not output non-identifier metadata, JS handlers, input data or URLs.
   if(!/^[a-zA-Z0-9_.:-]{0,64}$/.test(row.id)||!/^[a-zA-Z0-9_.:-]{0,64}$/.test(row.name)||
      !/^[a-zA-Z0-9_-]{0,32}$/.test(row.type))continue;
   const apply=f.locator(BUTTONS).nth(row.index);
   const meta={id:row.id,name:row.name,tag:row.tag,type:row.type,label:row.label,relation:row.relation,position:row.position};
   candidates.push({apply,meta,y:row.y,disabled:row.disabled||!await apply.isEnabled()});
 }
 function diagnosticError(m){
   const e=new Error(m);
   e.candidates=candidates.map(({meta,y,disabled})=>({meta,y,disabled}));
   throw e;
 }
 const firmwarePattern=raw.length===2&&candidates.length===2&&
   candidates.every((x,i)=>!x.disabled&&exact(x.meta,VERIFIED_APPLIES[i]));
 if(!firmwarePattern)diagnosticError("Неизвестная версия формы: используй ручной режим. Кнопки не нажаты.");
 const chosen=candidates[1];
 if(selectedButton&&!exact(selectedButton,chosen.meta))fail("Apply changed.");
 return {frame:f,url:f.url(),channel:c,width:w,apply:chosen.apply,button:chosen.meta,old,
   needsExplicitVerification:chosen.meta.relation!=="same-form",firmwarePattern};

}

function sampleCandidate(s,now=Date.now()/1000){
 if(!s||!Array.isArray(s.recommendation)||s.recommendation.length!==2||!s.unhealthy||
    ![1,6,11].includes(s.recommendation[0])||s.recommendation[1]!==20||
    !integer(s.channel,1,13)||![20,40].includes(s.width)||
    (!gateway()||s.gateway!==gateway())||typeof s.interface!=="string"||
    !(/^[a-zA-Z0-9_.][a-zA-Z0-9_.-]{0,14}$/.test(s.interface)||/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(s.interface))||
    !/^(?:[a-fA-F0-9]{2}:){5}[a-fA-F0-9]{2}$/.test(s.bssid||"")||
    !Number.isFinite(s.cache_age_s)||s.cache_age_s<0||s.cache_age_s>300||
    !Number.isFinite(s.observed_at)||now-s.observed_at>15||now<s.observed_at-2)return null;
 if(s.channel===s.recommendation[0]&&s.width===s.recommendation[1])return null;
 return {channel:s.recommendation[0],width:20};
}
function localLink(iface,needPing=false){
 const args=[...pythonPrefix,advisor,needPing?"--reach-json":"--link-json"];
 if(iface)args.push("--interface",iface);
 const out=JSON.parse(execFileSync(pythonBin,args,{encoding:"utf8",timeout:36000,stdio:["ignore","pipe","ignore"]}));
 if(out.gateway!==gateway())throw Error("Wi-Fi gateway does not match --router.");
 return out;
}
function samePhysical(sample,wanted){
 try{const v=localLink(sample.interface);
   return v.bssid.toLowerCase()===sample.bssid.toLowerCase()&&v.channel===wanted.channel&&v.width===wanted.width;
 }catch{return false;}
}
function reachable(iface){try{return localLink(iface,true).alive===true;}catch{return false;}}
function assertBinding(g,binding){
 if(g.url!==binding.url||!exact(g.button,binding.button)||(binding.firmwarePattern&&!g.firmwarePattern))fail("Схема формы или Apply изменилась; остановка.");
}
async function otherControls(frame,sameForm) {
 // Check unrelated visible toggles/selects did not change as a side effect,
 // without reading their labels/values or any text/password/hidden inputs.
 return frame.locator('select:visible,input[type="checkbox"]:visible,input[type="radio"]:visible').evaluateAll((nodes, onlyForm)=>{
    const c=document.querySelector('select#wlChannel[name="wlChannel"]'),w=document.querySelector('select#channelWidth[name="channelWidth"]');
    return nodes.filter(n=>n!==c&&n!==w&&(!onlyForm||n.form===c.form)).map(n=>({
      tag:n.tagName,type:n.type,disabled:n.disabled,selected:n.tagName==="SELECT"?n.selectedIndex:null,
      checked:n.tagName==="INPUT"?n.checked:null
    }));
 },sameForm);
}
async function stageAndClick(page,binding,prev,wanted,gate,trusted=allowed){
 let g=await controls(page,trusted,binding.button);assertBinding(g,binding);
 if(g.needsExplicitVerification&&!binding.crossFormConfirmed)fail("Связь Apply с WLAN явно не подтверждена пользователем.");
 if(!exact(g.old,prev))fail("Настройки с момента проверки уже изменились.");
 const beforeOther=await otherControls(g.frame,g.button.relation==="same-form");
 gate.mode="staging";gate.blocked=0;
 try{
   // Select only two previously confirmed controls. Block all network activity
   // during onchange handlers, so a form cannot send data before guarded Apply.
   await g.channel.selectOption({label:String(wanted.channel)});
   await g.width.selectOption({label:wanted.width+" MHz"});
   g=await controls(page,trusted,binding.button);assertBinding(g,binding);
   if(!exact(g.old,wanted)||gate.blocked||!exact(beforeOther,await otherControls(g.frame,g.button.relation==="same-form")))fail("Изменения формы не подтверждены, изменились посторонние поля или были фоновые запросы до Apply; отменено.");
   gate.mode="applying";
   await g.apply.click({timeout:5000,noWaitAfter:true});
 }finally{if(gate.mode!=="applying")gate.mode="locked";}
}
async function verify(page,binding,s,wanted,gate){
 // Allow the UI's Apply request to finish/wireless to reconnect. No retries.
 await sleep(3000);gate.mode="locked";
 const deadline=Date.now()+45000;
 while(Date.now()<deadline){
   if(samePhysical(s,wanted)&&reachable(s.interface))break;
   await sleep(1500);
 }
 if(!samePhysical(s,wanted)||!reachable(s.interface))fail("После Apply физическая связь/пинг не подтвердились.");
 const frames=page.frames().filter(f=>f.url()===binding.url);
 if(frames.length!==1||!allowed(binding.url))fail("Не удалось однозначно обновить исходную форму после Apply.");
 await frames[0].goto(binding.url,{waitUntil:"domcontentloaded",timeout:15000});
 const fresh=await controls(page,allowed,binding.button);assertBinding(fresh,binding);
 if(!exact(fresh.old,wanted))fail("После нового чтения роутер показывает другие настройки.");
 return fresh.old;
}


// Detection is deliberately only a heuristic. No audio samples, window content,
// command-line arguments or network payload inspection. Live read failures => ask.
function activityReasons(processes,sources,records,playbacks) {
 const reasons=[];
 if(!Array.isArray(processes)||!Array.isArray(sources)||!Array.isArray(records)||!Array.isArray(playbacks))return ["состояние приложений не определено"];
 const protectedGame=/^(?:FortniteClient[-_]?|fortniteclient|cs2(?:\.exe)?$|dota2(?:\.exe)?$|deadlock(?:\.exe)?$|tf_linux64$|RustClient|RocketLeague|Overwatch|Warframe|r5apex)/i;
 if(processes.some(p=>protectedGame.test(p.trim())))reasons.push("обнаружена игра (Fortnite/известная сетевая игра)");
 const monitor=src=>src&&(String(src.name||"").endsWith(".monitor")||src.properties?.["device.class"]==="monitor"||
                         src.properties?.["media.class"]==="Audio/Sink");
 const byIndex=new Map(sources.map(src=>[Number(src.index),src]));
 for(const r of records){
   if(r.corked===true)continue;
   const src=byIndex.get(Number(r.source));
   if(!src){reasons.push("не удалось определить источник активной записи");break;}
   if(!monitor(src)){reasons.push("активная запись с микрофона/не-мониторного входа");break;}
 }
 for(const p of playbacks){
   if(p.corked===true)continue;
   // An active output may be a listen-only/receive-only call even when mic is disabled.
   reasons.push("активный звук: нельзя исключить звонок/игру");break;
 }
 return [...new Set(reasons)];
}
function canScan(opts,s,reasons){return Boolean(opts.scan&&s&&!s.skipped&&s.unhealthy&&!s.recommendation&&Array.isArray(reasons)&&!reasons.length);}
function detectActivity(){
 if(process.platform!=="linux")return ["состояние звонков/игр неизвестно"];
 try{
   const cmd={encoding:"utf8",timeout:3500,maxBuffer:1024*1024,stdio:["ignore","pipe","ignore"]};
   const proc=execFileSync("ps",["-e","-o","comm="],cmd).trim().split("\n");
   const read=(k)=>JSON.parse(execFileSync("pactl",["-f","json","list",k],cmd));
   return activityReasons(proc,read("sources"),read("source-outputs"),read("sink-inputs"));
 }catch{return ["не удалось проверить приложения/аудиопотоки"];}
}
async function requestApproval(s,prev,wanted,reasons,runner=exec){
 console.log("Перед изменением требуется разрешение: отдельное окно Да/Нет на 30 секунд.");
 const title="Переключить Wi-Fi? (возможен обрыв)";
 const body=prev.channel+"/"+prev.width+" МГц → "+wanted.channel+"/"+wanted.width+
   " МГц. Пинг "+(s.avg_ms===null?"нет ответа":Math.round(s.avg_ms)+" мс")+
   ", потери "+Math.round(s.loss_pct)+"%. "+reasons.join("; ")+". Подтверди, если сейчас можно прервать связь.";
 if(process.platform==="win32"){
   try{await runner(pythonBin,[...pythonPrefix,path.join(__dirname,"permissions_gui.py"),body],{timeout:33000,maxBuffer:4096});return true;}catch{return false;}
 }
 try{
   // Zenity supports explicit default-No unlike kdialog --yesno here.
   // It is an ordinary modal window, not a fullscreen input injection.
   await runner("zenity",["--question","--modal","--default-cancel","--timeout=30",
     "--no-markup","--width=420","--ok-label=Да, переключить","--cancel-label=Нет",
     "--title="+title,"--text="+body],{timeout:33000,maxBuffer:4096});
   return true; // Zenity exits 0 only for explicit OK
 }catch(e){
   // No, close, timeout, SIGTERM and malformed exit are final refusals.
   // Only unavailable executable falls back to the previously supported notification.
   if(e?.code!=="ENOENT")return false;
   try{
     const result=await runner("notify-send",["--app-name=Wi-Fi Advisor","--expire-time=30000",
       "--action=approve=Да, переключить","--action=reject=Нет",title,body],
       {timeout:35000,maxBuffer:4096});
     return decision(result.stdout);
   }catch{return false;}
 }
}
async function remeasure(opts){
 try{
   const r=await exec(pythonBin,[...pythonPrefix,advisor,"--controller-json","--latency",String(opts.latency),"--loss",String(opts.loss)],{timeout:42000,maxBuffer:65536});
   return JSON.parse(r.stdout);
 }catch{return null;}
}
function argsFrom(argv){
 let options={auto:false,scan:false,idleAuto:false,latency:30,loss:10};
 for(let i=0;i<argv.length;i++){
   const a=argv[i];
   if(a==="--auto")options.auto=true;
   else if(a==="--router")options.origin=localOrigin(argv[++i]);
   else if(a==="--dry-run")options.auto=false;
   else if(a==="--no-keepalive")options.noKeep=true;
   else if(a==="--remember-login")options.remember=true;
   else if(a==="--scan-when-bad")options.scan=true;
   else if(a==="--idle-auto")options.idleAuto=true;
   else if(a==="--prompt-all")options.idleAuto=false;
   else if(a==="--latency"||a==="--loss"){
      const key=a.slice(2),val=Number(argv[++i]);if(!Number.isFinite(val)||val<0||(key==="latency"&&(val<=0||val>=60000))||(key==="loss"&&val>100))fail("Неверный порог.");
      options[key]=val;
   }else if(a==="--help")return null;
   else fail("Неизвестный аргумент: "+a);
 }
 return options;
}
async function main(){
 const opts=argsFrom(process.argv.slice(2));
 if(!opts){console.log("wifi-router-auto.cjs --router http[s]://<private-gateway> --dry-run | --auto [--idle-auto | --prompt-all] [--no-keepalive] [--remember-login] [--scan-when-bad] [--latency 30] [--loss 10]");return;}
 if(!opts.origin)fail("Specify --router http[s]://<private-Wi-Fi-gateway>.");
 const ORIGIN=configure(opts.origin);
 if(process.platform!=="linux"&&(opts.idleAuto||opts.scan))fail("Windows supports --prompt-all, without active scans.");
 if(!process.stdin.isTTY)fail("Нужен интерактивный терминал для ручного логина и явного запуска.");
 const initial=localLink(); // Pin the original adapter/AP for this manual-login session.
 const env=directProcessEnv();
 const browser=await chromium.launch({executablePath:browserBinary(),headless:false,env,args:[
    "--no-proxy-server","--disable-background-networking","--disable-sync","--no-first-run"]});
 const rl=createInterface({input:process.stdin,output:process.stdout});
 let child=null,cancelled=false,lastApplied=-Infinity,lastAsked=-Infinity,possibleApply=null;
 const abort=new AbortController();
 let pinCheck=null;
 const identity=()=>{
   if(cancelled)return Promise.resolve(false);
   if(!pinCheck)pinCheck=exec(pythonBin,[...pythonPrefix,advisor,"--link-json","--interface",initial.interface],{timeout:36000,maxBuffer:16384})
     .then(r=>!cancelled&&sameNetwork(initial,JSON.parse(r.stdout)),()=>false)
     .catch(()=>false).finally(()=>{pinCheck=null;});
   return pinCheck;
 };
 const gate={mode:"login",blocked:0,pin:identity};
 const stop=()=>{if(cancelled)return;cancelled=true;abort.abort();gate.mode="locked";if(possibleApply)console.error("При необходимости восстанови прежнее состояние вручную:",possibleApply);if(child)child.kill("SIGTERM");rl.close();browser.close().catch(()=>{});};
 process.once("SIGINT",stop);process.once("SIGTERM",stop);rl.once("SIGINT",stop);browser.once("disconnected",stop);
 try{
   const context=await browser.newContext({serviceWorkers:"block",acceptDownloads:false});
   await context.route("**/*",route=>guardRoute(route,gate));
   await context.routeWebSocket(/.*/,ws=>ws.close());
   const page=await context.newPage();
   gate.note=m=>console.log(m);
   await require("./router-target.cjs").installNativeManualGuard(context,page,gate,allowed);
   if(new URL(ORIGIN).protocol==="http:")console.log("HTTP: пароль и cookies при ручном входе передаются по локальной сети без TLS. Автоввод из хранилища недоступен.");
   await page.goto(ORIGIN,{waitUntil:"domcontentloaded",timeout:20000});
   let fingerprint=null,keyring=null;
   if(opts.auto&&opts.remember){
     if(new URL(ORIGIN).protocol!=="https:"||process.platform!=="linux"){
       console.log("Хранение/автоввод только для HTTPS и Linux Secret Service. Включено ручное восстановление без сохранения пароля.");
     }else{
       try{
         const k=require("./router-keyring.cjs").createRouterKeyring();
         if(await k.available()){
           const v=await loginView(page,ORIGIN);
           if(v){
             console.log("На HTTPS-странице найдена уникальная форма входа. Убедись, что это форма твоего роутера, а не другая страница.");
             if(await rl.question("Доверять только этой форме в этой сессии? Введи TRUST-LOGIN, иначе Enter: ")==="TRUST-LOGIN"){
               fingerprint=v.meta;keyring=k;
             }
           }
         }
       }catch{/* no keyring or exact form -> manual only */}
       if(!keyring)console.log("Хранилище или точная форма входа не подтверждены. Пароль не запрашиваем; вход вручную.");
     }
   }
   console.log("Войди сам в временном окне браузера и открой WLAN с двумя полями. Не нажимай Apply.");
   await rl.question("Когда оба поля на экране, Enter в терминале (Ctrl+C отменяет): ");
   if(cancelled)return;
   const pinned=localLink(initial.interface);
   if(pinned.bssid!==initial.bssid)fail("Wi-Fi изменилась во время входа. Нужно заново открыть панель.");
   const g=await controls(page,allowed);
   const binding={url:g.url,button:g.button,crossFormConfirmed:false,firmwarePattern:g.firmwarePattern}; // in memory only
   gate.mode="locked";
   console.log("Проверка формы:", JSON.stringify({channel:g.old.channel,width:g.old.width,apply:g.button}));
   if(g.firmwarePattern)console.log("Совпала проверенная форма Huawei: верхняя Apply #btnApplySubmit перед Channel; выбран нижний #btnApplySubmit2 после Channel Width. Визуально проверь, что нижняя кнопка применяет WLAN Advanced.");
   console.log("Ничего не изменено.");
   if(!opts.auto)return;
   console.log("Авто может кратко прервать весь Wi-Fi. Подтверди, что найденная Apply относится к WLAN.");

   if(opts.idleAuto)console.log("Режим idle-auto: Fortnite/известные сетевые игры, активная не-мониторная запись, активный звук или недоступная диагностика требуют разрешения. Просто открытые приложения не блокируют. Эвристика не исключает бесшумный/полностью отключённый звонок или неизвестную игру. Для такой сессии используй --prompt-all или останови монитор.");
   else console.log("Режим prompt-all: перед каждой сменой потребуется явное Да в отдельном окне, так как точно исключить звонок/игру нельзя.");
   if(opts.scan)console.log("Разрешены редкие активные сканы только при плохом пинге и когда не видно защищаемой активности; они могут вызывать лаги.");
   const inspect=async()=>{
     try{const actual=await controls(page,allowed,binding.button);assertBinding(actual,binding);return true;}catch{return false;}
   };
   const safeRefresh=settingsURL(binding.url,allowed);
   const refresh=async()=>{
     if(!safeRefresh)return;
     if(!await identity())throw Error();
     const g=await controls(page,allowed,binding.button);assertBinding(g,binding);
     gate.mode="locked";
     await g.frame.goto(binding.url,{waitUntil:"domcontentloaded",timeout:10000});
   };
   if(!opts.noKeep){
     console.log(safeRefresh?"Раз в ~2 минуты: обновление только страницы WLAN без Apply. При истёкшем входе замеры продолжаются.":"URL формы не подходит для безопасного обновления. Проверяем состояние без keepalive; при выходе войди вручную в том же окне.");
   }
   if(keyring&&fingerprint){
     if(await rl.question("SAVE — ввести данные в локальном окне хранилища; Enter — использовать ранее сохранённую запись: ")==="SAVE"){
       let saved=false;
       try{if(await identity())saved=await keyring.enroll({origin:ORIGIN,bssid:initial.bssid},{stillBound:identity});}catch{}
       if(!saved){keyring=null;console.log("Данные не сохранены. Только ручной вход.");}
     }
   }
   const manual=async()=>{
     if(!await identity())return;
     gate.mode="manual-login"; // No router configuration POST allowed.
     console.log("Для возврата: войди в этой же вкладке и открой исходный WLAN Advanced. Окно не нужно закрывать. Если страница пуста, открой в ней начальный адрес роутера.");
   };
   const keeper=new SessionGuard({keepalive:!opts.noKeep,identity,inspect,refresh,manual,notice:m=>console.log(m),relogin:keyring&&fingerprint?makeRelogin({page,origin:ORIGIN,initial,fingerprint,binding,allowed,gate,keyring,identity,inspect}):null});
   gate.pin=identity;
   const arm=opts.idleAuto?"START-IDLE":"START";
   if(!await armPrompt(rl,arm,gate,()=>cancelled,m=>console.log(m))||cancelled){console.log("Авто не запущено.");return;}
   const args=[...pythonPrefix,advisor,"--watch","--controller-json","--interactive-json","--latency",String(opts.latency),"--loss",String(opts.loss)];
   if(opts.scan)args.push("--scan-when-bad");
   child=spawn(pythonBin,args,{stdio:["pipe","pipe","inherit"]});
   child.stdin.on("error",()=>{});
   let childFailed;
   child.on("error",()=>{childFailed=true;stop();});
   const stream=createInterface({input:child.stdout});
   console.log("Монитор запущен. Ctrl+C завершает; при потере входа: замеры продолжаются, смена канала на паузе.");
   try{
     const iter=stream[Symbol.asyncIterator]();
     while(!cancelled){
       child.stdin.write("sample\n");
       const part=await iter.next();
       if(cancelled)break; if(part.done)fail("Измеритель завершился.");
       let s;try{s=JSON.parse(part.value);}catch{s={skipped:true};}
       const maintenance=await keeper.tick(Boolean(s?.recommendation));
       if(maintenance.reset){
         child.stdin.write("reset\n");
         const clear=await iter.next();
         if(clear.done||!JSON.parse(clear.value).reset)fail("Не удалось сбросить старые замеры.");
       }
       if(maintenance.ready&&gate.mode==="manual-login")gate.mode="locked";
       if(!s.skipped){
         if(s.interface!==initial.interface||s.gateway!==initial.gateway||s.bssid?.toLowerCase()!==initial.bssid.toLowerCase())fail("Сеть Wi-Fi сменилась. Автоматический режим остановлен.");
         console.log("Замер:", s.avg_ms===null?"без ответа":Math.round(s.avg_ms)+" мс",Math.round(s.loss_pct)+"% потерь;",s.verdict);
         let wanted=maintenance.ready?sampleCandidate(s):null;
         try{if(wanted&&Date.now()-lastApplied>=1800000&&Date.now()-lastAsked>=1800000){
           const prev={channel:s.channel,width:s.width};
           if(samePhysical(s,prev)){
             let reasons=detectActivity(),approvedByUser=false;
             if(!opts.idleAuto||reasons.length){
               lastAsked=Date.now();
               approvedByUser=await requestApproval(s,prev,wanted,reasons.length?reasons:["точный статус звонков/игр не гарантирован"]);
             }
             if((opts.idleAuto&&!reasons.length||approvedByUser)&&!cancelled){
               // The user may take 30 s to answer, during which conditions can improve.
               // Re-measure and validate the previously justified decision before touching the UI.
               const freshSample=await remeasure(opts);
               const renewed=freshSample&&sampleCandidate({...freshSample,recommendation:freshSample.candidate});
               if(renewed&&exact(renewed,wanted)&&freshSample.bssid===s.bssid&&
                  freshSample.interface===s.interface&&freshSample.channel===prev.channel&&freshSample.width===prev.width&&!cancelled){
                 const cur=await controls(page,allowed,binding.button);assertBinding(cur,binding);
                 await cur.frame.goto(binding.url,{waitUntil:"domcontentloaded",timeout:15000});
                 const fresh=await controls(page,allowed,binding.button);assertBinding(fresh,binding);
                 // Re-detect right before Apply. If the idle gate became busy while
                 // the fresh sample was collected, cancel, never treat idle as consent.
                 const immediatelyBusy=detectActivity();
                 if(exact(fresh.old,prev)&&samePhysical(freshSample,prev)&&!cancelled&&sampleCandidate({...freshSample,recommendation:freshSample.candidate})&&(approvedByUser||opts.idleAuto&&!immediatelyBusy.length)){
                   possibleApply=prev;
                   console.log("Одна подтверждённая попытка Apply:",prev,"→",wanted);
                   await stageAndClick(page,binding,prev,wanted,gate);
                   const done=await verify(page,binding,freshSample,wanted,gate);
                   possibleApply=null;lastApplied=Date.now();
                   console.log("Форма перечитана, сеть и ширина подтверждены:",done,". Следующая смена не ранее чем через 30 минут.");
                 }else console.log("Сеть/сессия изменились или замер устарел, отменено.");
               }else console.log("Условия изменились после запроса разрешения, отменено.");
             }else console.log("Разрешение не получено, канал не меняем.");
           }
         }
         }catch(e){
           if(possibleApply)throw e; // possible side effect must never be retried
           keeper.suspend(false);
           if(!cancelled&&await identity())await manual();
         }
       }
       if(!cancelled&&maintenance.ready&&opts.scan&&!s.skipped&&s.unhealthy&&!s.recommendation){
         // The sampler never starts a scan itself. Check current activity at
         // this separate dispatch boundary. Busy/unknown => cache only.
         const activity=detectActivity();
         if(canScan(opts,s,activity)){
           child.stdin.write("scan\n");
           const scanPart=await iter.next();
           if(cancelled)break; if(scanPart.done)fail("Измеритель завершился.");
           try{if(JSON.parse(scanPart.value).scan_requested)console.log("Запрошен редкий скан при плохом пинге, активность не обнаружена.");}catch{}
         }else if(s.cache_age_s===null||s.cache_age_s>300)console.log("Свежий активный скан отложен: возможна игра/звонок. При старом кэше смены нет.");
       }
       try{await require("node:timers/promises").setTimeout(60000,null,{signal:abort.signal});}catch{break;}
     }
     if(childFailed)fail("Не запустился измеритель.");
   } finally{stream.close();}
 }catch(e){
   if(cancelled) return;
   console.error("Автоматика остановлена:", e.safe ? e.message : "Не удалось подтвердить состояние браузера или Wi-Fi.");
   if(possibleApply)console.error("Если канал уже изменился, при необходимости восстанови прежнее состояние вручную:",possibleApply,"через обычный доступ к роутеру (желательно по кабелю). Повторный Apply не отправлялся.");
   process.exitCode=1;
 }finally{
   gate.mode="locked";
   if(child)child.kill("SIGTERM");
   process.removeListener("SIGINT",stop);process.removeListener("SIGTERM",stop);
   rl.close();await browser.close();
 }
}
module.exports={controls,sampleCandidate,stageAndClick,assertBinding,argsFrom,decision,activityReasons,detectActivity,requestApproval,canScan};
if(require.main===module)main().catch(()=>{console.error("Работа остановлена. Проверь --help, шлюз Wi-Fi, Python и Chromium. Если Apply уже нажималась, проверь состояние вручную.");process.exitCode=1;});
