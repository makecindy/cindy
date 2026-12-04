/** Read-only H1 on an explicitly owned retained CN login window. Never launch, focus, navigate, close or dispatch. */
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readFile,writeFile,appendFile,realpath} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright-core';
import {collectDesktopWhoamiReport} from '../../../../scripts/desktop-whoami.mjs';
import {defaultIsolatedUserDataDir,isOfficialProductionUserDataDir} from '../../../../scripts/restart-desktop-remote.mjs';
import {captureProcessResources} from '../../../../packages/maker-core/scripts/performance/process-resource-observation.mjs';
const exec=promisify(execFile),root=path.resolve(fileURLToPath(new URL('../../../..',import.meta.url)));
const [precheckArg,createdIso,outArg,secondsArg='300']=process.argv.slice(2);assert(precheckArg&&createdIso&&outArg,'Expected PRECHECK_REPORT EXPECTED_MAIN_START_ISO NEW_DIRECTORY [5..300 seconds]');
const expectedCreatedMs=Date.parse(createdIso),durationMs=Number(secondsArg)*1000;assert(Number.isFinite(expectedCreatedMs)&&Number.isInteger(durationMs)&&durationMs>=5000&&durationMs<=300000);
const out=path.resolve(outArg),raw=path.resolve(root,'../../outputs/cindy-performance-benchmark'),rel=path.relative(raw,out);assert(rel&&!rel.startsWith('..')&&!path.isAbsolute(rel));await mkdir(out);
const precheckBytes=await readFile(precheckArg),pre=JSON.parse(precheckBytes),sha=b=>createHash('sha256').update(b).digest('hex');
const report={schema:'cindy-h1-owned-login-idle',scope:'existing authorized CN visible login page only; not logged-in task-page steady idle',status:'preflight',eligible:false,durationPlannedMs:durationMs,samples:[],heartbeats:[],collectorAttempts:1,windowDenominator:{attempted:0,completed:0,rejected:0},modelRequestsIssued:0,uiActionsIssued:0,restartIssued:false,windowRetained:true,precheckSha256:sha(precheckBytes),expectedMainCreatedAt:createdIso,observerCadenceMs:2000,resourceCadenceMs:60000,maximumHeartbeatGapMs:4500};
let browser,page,cdp,collecting=false,connectionLost=false,navigations=0,token='idle_'+randomUUID().replaceAll('-',''),sequence=0,start,previousMainCreation,rendererIdentity;
const record=async(type,data)=>appendFile(path.join(out,'journal.jsonl'),JSON.stringify({sequence:++sequence,atUtc:new Date().toISOString(),type,data})+'\n');
const save=()=>writeFile(path.join(out,'report.json'),JSON.stringify(report,null,2)+'\n');
async function bounded(promise){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('observer-timeout')),5000);})]);}finally{clearTimeout(timer);}}
async function descendants(){
 const script='Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress';
 const {stdout}=await exec('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,timeout:5000,maxBuffer:1024*1024});const all=JSON.parse(stdout);const ids=new Set([pre.pid]);let changed=true;while(changed){changed=false;for(const p of all)if(ids.has(p.ParentProcessId)&&!ids.has(p.ProcessId)){ids.add(p.ProcessId);changed=true;}}
 return all.filter(p=>ids.has(p.ProcessId)).map(p=>({pid:p.ProcessId,parentPid:p.ParentProcessId,name:p.Name}));
}
async function heartbeat(){
 assert(!connectionLost&&navigations===0,'connection-or-navigation-change');
 const state=await bounded(page.evaluate(key=>{const s=window[key];if(!s)return null;return {token:s.token,installedAt:s.installedAt,counts:s.counts,loginLost:s.loginLost,routeChanges:s.routeChanges,ticks:s.ticks,visible:document.visibilityState==='visible',hasFocus:document.hasFocus()};},token));
 assert(state&&state.token===token,'observer-missing');const at=performance.now();const prev=report.heartbeats.at(-1);if(prev)assert(at-prev.atMs<=report.maximumHeartbeatGapMs,'monitor-gap');
 const item={atMs:at,elapsedMs:at-start,...state};report.heartbeats.push(item);await record('heartbeat',item);
 assert(!state.loginLost&&state.visible&&state.routeChanges===0,'login-state-changed');assert(Object.values(state.counts).every(n=>n===0),'trusted-interaction');return item;
}
async function sample(phase,plannedMs){
 const begin=performance.now();const info=(await bounded(cdp.send('SystemInfo.getProcessInfo'))).processInfo;assert.equal(info.find(p=>p.type==='browser')?.id,pre.pid,'browser-pid-changed');
 const renderers=info.filter(p=>p.type==='renderer').map(p=>p.id).sort((a,b)=>a-b);assert(renderers.length,'renderer-missing');const rendererKey=JSON.stringify(renderers);if(rendererIdentity)assert.equal(rendererKey,rendererIdentity,'renderer-set-changed');rendererIdentity=rendererKey;
 const tree=await descendants();const native=tree.filter(p=>/^(codex|claude|pi)\.exe$/i.test(p.name));
 const subjects=[{pid:pre.pid,role:'main'},...renderers.map(pid=>({pid,role:'renderer'})),...native.map(p=>({pid:p.pid,role:'native-agent',name:p.name}))];
 const resource=await captureProcessResources(subjects,phase);const main=resource.processes.find(p=>p.role==='main');assert(main?.receipt==='sampled');assert(Math.abs(Date.parse(main.createdAt)-expectedCreatedMs)<=2,'main-creation-mismatch');if(previousMainCreation)assert.equal(main.createdAt,previousMainCreation,'main-creation-changed');previousMainCreation=main.createdAt;
 const heap=await bounded(page.context().newCDPSession(page).then(async session=>{try{return await session.send('Runtime.getHeapUsage');}finally{await session.detach();}}));
 const point={phase,plannedMs,atMs:(begin+performance.now())/2,resource,rendererHeap:{usedBytes:heap.usedSize,totalBytes:heap.totalSize,physicalPid:renderers.length===1?renderers[0]:null},ownedProcessTree:tree,nativeAgents:{status:native.length?'present':'absent-at-snapshot',pids:native.map(p=>p.pid),scope:'known bundled executable names in owned OS descendant tree'},nodeWorker:{status:'not-observed',cpuSeconds:null,heapBytes:null,workingSetBytes:null,sharedMainPid:pre.pid,reason:'browser CDP targets do not prove Node worker_threads absence'}};
 report.samples.push(point);await record('resource',point);await writeFile(path.join(out,`sample-${report.samples.length}.json`),JSON.stringify(point,null,2)+'\n',{flag:'wx'});await save();
}
try{
 assert(pre.ready&&pre.windowRetained&&pre.region==='cn'&&pre.phase==='login-required');assert.equal(path.resolve(pre.profile).toLowerCase(),defaultIsolatedUserDataDir(pre.sandbox,'cn').toLowerCase());assert(!isOfficialProductionUserDataDir(pre.profile));
 const who=collectDesktopWhoamiReport({rootDir:root,userDataDir:pre.profile,env:{...process.env,CINDY_AUTH_REGION:'cn'}});assert(who.processScan.ok&&who.instances.some(i=>i.pid===pre.pid&&i.ready&&i.commitVerified&&i.commit===pre.revision&&i.isolated&&path.resolve(i.userDataDir).toLowerCase()===path.resolve(pre.profile).toLowerCase()),'ownership-mismatch');
 assert.equal((await realpath(pre.profile)).toLowerCase(),path.resolve(pre.profile).toLowerCase());report.identity={mainPid:pre.pid,profileSha256:sha(Buffer.from(pre.profile.toLowerCase())),sandbox:pre.sandbox,region:'cn',revision:pre.revision};
 const [port,ws]=(await readFile(path.join(pre.profile,'DevToolsActivePort'),'utf8')).trim().split(/\r?\n/);assert(/^\d+$/.test(port)&&+port>1023&&+port<65536&&/^\/devtools\/browser\/[a-f0-9-]+$/i.test(ws));
 browser=await chromium.connectOverCDP('ws://127.0.0.1:'+port+ws,{timeout:8000});browser.on('disconnected',()=>{if(collecting)connectionLost=true;});cdp=await browser.newBrowserCDPSession();assert.equal((await cdp.send('SystemInfo.getProcessInfo')).processInfo.find(p=>p.type==='browser')?.id,pre.pid);
 const candidates=[];for(const candidate of browser.contexts().flatMap(c=>c.pages())){const u=new URL(candidate.url());if(u.protocol!=='http:'||!['localhost','127.0.0.1'].includes(u.hostname)||u.hash.split('?')[0]!=='#/login')continue;const ok=await candidate.evaluate(()=>document.visibilityState==='visible'&&Array.from(document.querySelectorAll('[data-testid="login-panel-identifier"]')).some(e=>e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})&&e.getBoundingClientRect().height>0));if(ok)candidates.push(candidate);}assert.equal(candidates.length,1,'unique-login-view-required');page=candidates[0];
 page.on('framenavigated',frame=>{if(collecting&&frame===page.mainFrame())navigations++;});page.on('close',()=>{if(collecting)connectionLost=true;});page.on('crash',()=>{if(collecting)connectionLost=true;});
 await page.evaluate(key=>{
  const s={token:key,installedAt:performance.now(),counts:{},loginLost:false,routeChanges:0,ticks:0};
  const handlers=[];const add=(target,type,fn)=>{target.addEventListener(type,fn,true);handlers.push([target,type,fn]);};
  for(const type of ['pointerdown','pointermove','wheel','keydown','input','touchstart','focus','blur','focusin','focusout'])add(window,type,e=>{if(e.isTrusted)s.counts[type]=(s.counts[type]??0)+1;});
  const check=()=>{s.ticks++;const visible=document.visibilityState==='visible'&&location.hash.split('?')[0]==='#/login'&&Array.from(document.querySelectorAll('[data-testid="login-panel-identifier"]')).some(e=>e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})&&e.getBoundingClientRect().height>0);if(!visible)s.loginLost=true;};
  add(window,'hashchange',()=>{s.routeChanges++;check();});add(window,'popstate',()=>{s.routeChanges++;check();});add(document,'visibilitychange',check);
  const mutation=new MutationObserver(check);mutation.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['class','style','hidden']});const timer=setInterval(check,500);check();
  s.cleanup=()=>{clearInterval(timer);mutation.disconnect();for(const [target,type,fn]of handlers)target.removeEventListener(type,fn,true);delete window[key];};window[key]=s;
 },token);
 report.status='observing';report.windowDenominator.attempted=1;start=performance.now();report.startedUtc=new Date().toISOString();collecting=true;await record('start',{identity:report.identity,durationMs});await heartbeat();await sample('idle-start',0);let nextSample=start+60000;
 while(performance.now()-start<durationMs){await delay(Math.min(2000,durationMs-(performance.now()-start)));await heartbeat();if(performance.now()>=nextSample&&nextSample<start+durationMs){await sample('idle-minute',nextSample-start);nextSample+=60000;}}
 await sample('idle-end',durationMs);await heartbeat();report.observedMs=performance.now()-start;assert(report.observedMs>=durationMs);report.status='completed';report.eligible=durationMs===300000;report.windowDenominator.completed=1;
}catch(error){report.status='rejected';report.rejection=/interaction|login|monitor-gap|creation|ownership|renderer|connection|navigation|observer/.exec(error.message)?.[0]??'precondition-or-observer-error';report.observedMs=start?performance.now()-start:0;if(report.windowDenominator.attempted)report.windowDenominator.rejected=1;}
finally{
 collecting=false;if(page)await page.evaluate(key=>{window[key]?.cleanup();},token).then(()=>{report.observerRemoved=true;},()=>{report.observerRemoved=false;});if(cdp)await cdp.detach().catch(()=>{});if(browser)await browser.close();report.closedTargetWindow=false;report.endedUtc=new Date().toISOString();report.observationCoverage={trustedEventCounters:'continuous while installed; no input values or content read',loginState:'mutation/event hooks plus 500ms checks',driverHeartbeat:'2 seconds; gaps over 4500ms reject',limitations:['cannot exclude activity before observer installation or after removal','OS/global background is not fully controlled','Node Worker presence is unknown without Main thread registry','native agent absence applies to sampled owned process tree, not all inter-sample instants']};
 if(report.samples.length>1){const first=report.samples[0],last=report.samples.at(-1);report.cpuIntervals=first.resource.processes.map(p=>{const end=last.resource.processes.find(e=>e.pid===p.pid&&e.createdAt===p.createdAt);return {role:p.role,pid:p.pid,cpuDeltaSeconds:end?end.cpuSeconds-p.cpuSeconds:null,wallSeconds:(last.atMs-first.atMs)/1000,oneCorePercent:end?100*(end.cpuSeconds-p.cpuSeconds)/((last.atMs-first.atMs)/1000):null};});}
 await record('end',{status:report.status,eligible:report.eligible,denominator:report.windowDenominator});await save();
}
console.log(JSON.stringify({status:report.status,eligible:report.eligible,observedMs:report.observedMs,denominator:report.windowDenominator,rejection:report.rejection,samples:report.samples.length,heartbeats:report.heartbeats.length,windowRetained:true}));if(report.status==='rejected')process.exitCode=1;
