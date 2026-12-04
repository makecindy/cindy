import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { verifyMainGeneration } from './s2-main-generation.mjs';
import { defaultIsolatedUserDataDir } from '../../../../scripts/restart-desktop-remote.mjs';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { deriveModelList } from '../../../../packages/model-providers/src/modelList.ts';
import { collectDesktopWhoamiReport } from '../../../../scripts/desktop-whoami.mjs';
import { installForegroundTurnReply } from './foreground-turn-reply.mjs';
import { bindIsolatedRecording, readTurn } from './turn-reply-receipts.mjs';

import { s2ProductTerminal } from './s2-turn-audit.mjs';
import { installS2Signals, stopAfterS2Text } from './s2-runtime-signals.mjs';
import { ownedIdle } from './s2-owned-idle.mjs';
const [mode,launchDirectory,name,...extras]=process.argv.slice(2);
assert(mode==='--live' && /^s2-login-[a-z0-9-]{1,48}$/.test(launchDirectory),'expected --live <launch-directory> <new-output>');
assert((extras.length===0 || (extras.length===2 && ['audit','resume','claude-only'].includes(extras[0]) && /^s2-live-[a-z0-9-]{1,40}$/.test(extras[1]))) && /^s2-live-[a-z0-9-]{1,40}$/.test(name));
const root=fileURLToPath(new URL('../../../../',import.meta.url));
const evidence=path.resolve(root,'../../outputs/cindy-performance-benchmark');
assert.equal((await realpath(evidence)).toLowerCase(),evidence.toLowerCase());
const out=path.join(evidence,name);
await mkdir(out);
const sha=b=>createHash('sha256').update(b).digest('hex');
const save=(n,data)=>writeFile(path.join(out,n+'.json'),JSON.stringify(data,null,2)+'\n',{flag:'wx'});
const receiptPath=path.join(evidence,launchDirectory,'report.json');
assert.equal((await realpath(receiptPath)).toLowerCase(),receiptPath.toLowerCase());
const launch=await readFile(receiptPath);
const r=JSON.parse(launch);
assert(r.ready===true && r.windowRetained===true && !r.failure && r.region==='cn' && /^s2login_[0-9a-f]{14}$/.test(r.sandbox),'invalid-launch-receipt');
assert.equal(path.resolve(r.profile).toLowerCase(),defaultIsolatedUserDataDir(r.sandbox,r.region).toLowerCase());
const created=verifyMainGeneration(r);
const who=collectDesktopWhoamiReport({rootDir:root,userDataDir:r.profile});
assert(who.processScan.ok && who.instances.some(i=>i.pid===r.pid&&i.isolated&&i.commitVerified&&i.commit===r.revision&&i.ready&&path.resolve(i.userDataDir)===r.profile));
const [port,ws]=(await readFile(path.join(r.profile,'DevToolsActivePort'),'utf8')).trim().split(/\r?\n/);
assert(+port===r.port&&/^\/devtools\/browser\/[a-f0-9-]+$/i.test(ws));
const engines=['pi','codex','claude-code'];
const rows=engines.flatMap(engine=>['success','cancel','failure'].map(intended=>({engine,intended,dispatch:'not-started',terminal:null,actualModel:null,costUsd:null,requestCount:null,cleanup:'not-needed'})));
const batch={rows,terminalEvidenceVersion:1,launchDirectory,launchSha256:sha(launch),profile:r.sandbox,pid:r.pid,created,port:+port,source:sha(await readFile(fileURLToPath(import.meta.url)))};
await save('plan',batch);
const b=await chromium.connectOverCDP('ws://127.0.0.1:'+port+ws,{timeout:6000});
let page,originalRoute;
try{
 const c=await b.newBrowserCDPSession();assert((await c.send('SystemInfo.getProcessInfo')).processInfo.some(p=>p.type==='browser'&&p.id===r.pid));await c.detach();
 verifyMainGeneration(r);
 const candidates=[];
 for(const p of b.contexts().flatMap(ctx=>ctx.pages())){
   const u=new URL(p.url());if(u.protocol==='http:'&&['127.0.0.1','localhost'].includes(u.hostname)&&!u.search&&await p.evaluate(()=>document.visibilityState==='visible'&&typeof window.electronAPI?.maker?.listProviders==='function'))candidates.push(p);
 }
 assert.equal(candidates.length,1);[page]=candidates;originalRoute=new URL(page.url()).hash;
 async function catalog(){
   return page.evaluate(async()=>{
     const a=window.electronAPI,auth=await a.authInitialize();
     if(auth.mode!=='cloud'||!auth.isAuthenticated||!auth.canEnterApp) return null;
     const s=await a.maker.listProviders();
     if(!s.dataOwnerId||s.dataOwnerId!==auth.dataOwnerId)return null;
     return {owner:s.dataOwnerId,generation:s.ownerGeneration,providers:s.providers.map(p=>({
       id:p.id,source:p.source,connected:p.connected,suspended:p.suspended,subscriptionPoolAlias:p.subscriptionPoolAlias,agents:p.agents,
       routing:Object.fromEntries(Object.entries(p.routing??{}).map(([k,v])=>[k,{disabled:v?.disabled}])),
       models:Object.fromEntries(Object.entries(p.models??{}).map(([k,ms])=>[k,ms.map(m=>({id:m.id,mode:m.mode,group:m.group,availability:m.availability,disabled:m.disabled}))]))
     }))};
   });
 }
 const baseline=await catalog();assert(baseline,'authenticated-owner-required');
 const routes=Object.fromEntries(engines.map(agent=>[agent,deriveModelList({providers:baseline.providers,agent,providerScope:'connected-for-agent'})]));
 await save('routes',Object.fromEntries(engines.map(e=>[e,{selectable:routes[e].length,candidate:routes[e][0]?.id??null,provider:routes[e][0]?.sourceProviderId??null}])));
 let previous;
 if(extras.length){
   previous=JSON.parse(await readFile(path.join(evidence,extras[1],'index.json')));
   assert.equal(previous.pid,r.pid);assert.equal(previous.created,created);
   if(extras[0]==='resume')assert(!previous.rows.some(x=>x.reason==='excluded-prior-or-audit'),'resume-requires-first-index');
   const touched=previous.rows.filter(x=>x.dispatch!=='not-started');
   assert(touched.length);
   for(const x of touched){
     assert(x.sessionId);const idle=await ownedIdle(page,x.sessionId);
          if(extras[0]==='audit'){
       const history=await page.evaluate(async id=>{
         const messages=await window.electronAPI.localDb.messages.list(id,{limit:100});
         if(!Array.isArray(messages)||messages.some(m=>m.sessionId!==id))return null;
         const assistants=messages.filter(m=>m.role==='assistant');
         const mismatch=assistants.map(m=>m.agentMeta?.modelMismatch?.actual).filter(m=>typeof m==='string'&&/^[a-z0-9./:_-]{1,100}$/i.test(m));
         return {messageCount:messages.length,assistantCount:assistants.length,reportedMismatchModels:[...new Set(mismatch)]};
       },x.sessionId);
       idle.history=history;
     }
     await save('preflight-'+x.engine+'-'+x.intended,idle);
     assert(idle.settled,'prior-session-not-settled');
   }
 }
 const command=op=>page.evaluate(op=>window.electronAPI.performanceTrace.command(op),op);
 const workspace=path.join(out,'empty-workspace');await mkdir(workspace);
 for(const [i,row] of rows.entries()){
   const label=String(i+1)+'-'+row.engine+'-'+row.intended;
   if(extras[0]==='audit'||(extras[0]==='claude-only'&&row.engine!=='claude-code')||previous?.rows.some(x=>x.engine===row.engine&&x.intended===row.intended&&x.dispatch!=='not-started')){row.reason='excluded-prior-or-audit';continue;}
   let rec,sid,armed=false,mayRun=false;
   try{
     if(row.intended==='failure'){row.reason='no-session-scoped-controlled-provider-failure-endpoint';continue;}
     const current=await catalog();assert(current&&current.owner===baseline.owner&&current.generation===baseline.generation,'owner-changed');
     const chosen=routes[row.engine][0];
     if(!chosen){row.reason='no-selectable-connected-model';continue;}
     const valid=deriveModelList({providers:current.providers,agent:row.engine,providerScope:'connected-for-agent'}).some(m=>m.id===chosen.id&&m.sourceProviderId===chosen.sourceProviderId);
     if(!valid){row.reason='route-changed';continue;}
     row.configuredModel=chosen.id;row.configuredProvider=chosen.sourceProviderId;
     row.preflightStage='recording-state';row.beforePhase=(await command('state')).phase;assert(['idle','ready'].includes(row.beforePhase),'recording-busy');row.preflightStage='create-session';
     sid=await page.evaluate(async({label,workingDir,engine,model,providerId})=>{
       const storedEngine=engine==='claude-code'?'cc':engine;
       const s=await window.electronAPI.localDb.sessions.create({title:'S2 '+label,workingDir,agentKind:storedEngine,model,providerId,permissionMode:'default'});
       if(s.agentKind!==storedEngine || s.model!==model)throw Error('session-route-not-confirmed');
       location.hash='/cc-agent/'+encodeURIComponent(s.id);return s.id;
     },{label,workingDir:workspace,engine:row.engine,model:chosen.id,providerId:chosen.sourceProviderId});
     row.sessionId=sid;
     await page.waitForFunction(id=>location.hash==='#/cc-agent/'+encodeURIComponent(id)&&document.querySelector('[data-scroll-container]'),sid,{timeout:10000});
     const marker=randomBytes(16).toString('hex');const attempt=i+1;
     const start=await command('start-task-chain');assert.equal(start.phase,'recording');rec=start.reportId;row.reportId=rec;
     await page.evaluate(installForegroundTurnReply,{sessionId:sid,engine:row.engine,marker,attempt});
     armed=true;
     await page.evaluate(installS2Signals,{sid,engine:row.engine});
     const clientId=randomUUID();
     const text=row.intended==='cancel'?'Without tools, write a numbered list of 50 short words.':'Reply with exactly '+marker+'. Do not use tools.';
     row.dispatch='unknown';mayRun=true;
     await page.evaluate(async({sid,workingDir,model,providerId,agentKind,clientId,text})=>{
       await window.electronAPI.maker.input.enqueue(sid,{clientId,text,persistedContent:text,model,permissionMode:'default',workingDir,
         chatMessage:{clientId,role:'user',content:text},createOpts:{agentKind,model,workingDir,providerId,permissionMode:'default'}});
     },{sid,workingDir:workspace,model:chosen.id,providerId:chosen.sourceProviderId,agentKind:row.engine,clientId,text});
     row.dispatch='acknowledged';
     if(row.intended==='cancel'){
       await page.waitForFunction(()=>window.__s2Live.firstTextAt!==null || window.__s2Live.signals.length>0,undefined,{timeout:20000});
       row.stopInvocation='pending'; // A disconnected IPC may already have delivered the request.
       row.stopProjection=await page.evaluate(stopAfterS2Text,sid);
       row.stopRequested=row.stopProjection.issued;
       row.stopInvocation=row.stopRequested?'returned':'skipped-terminal-before-stop';
       if(row.stopRequested)row.stopReturnedAt=new Date().toISOString();
     }
     await page.waitForFunction(()=>window.__s2Live.signals.length>0,undefined,{timeout:45000});
     mayRun=false;
     await page.waitForTimeout(800);
   } catch(e){row.reason=e.name==='TimeoutError'?'timeout':String(e.message).includes('session-route-not-confirmed')?'session-route-not-confirmed':'preflight-or-runtime-failure';}
   finally{
     if(mayRun && sid && !row.stopInvocation){try{await page.evaluate(id=>window.electronAPI.maker.input.stop(id,{keepQueue:false}),sid);row.cleanup='owned-stop-sent';}catch{row.cleanup='owned-stop-unconfirmed';}}
     if(armed){
       const result=await page.evaluate(()=>{
         const s=window.__s2Live;s?.off?.();delete window.__s2Live;
         return {signals:s?.signals??[],ui:window.__foregroundTurnReply?.finish()??null};
       }).catch(()=>null);
       row.signals=result?.signals??null;row.ui=result?.ui??null;if(!mayRun)row.cleanup='observer-removed';
     }
     if(rec){
       try{
         const current=await command('state');assert.equal(current.reportId,rec);const stop=current.phase==='recording'?await command('stop'):current;assert.equal(stop.phase,'ready');assert.equal(stop.reportId,rec);
         assert(/^CN-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(rec)||/^GLOBAL-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(rec));
         const {readdir}=await import('node:fs/promises');const owners=path.join(r.profile,'owners');const matches=[];
         for(const e of await readdir(owners,{withFileTypes:true})){if(!e.isDirectory())continue;const p=path.join(owners,e.name,'diagnostics','performance-traces',rec);try{const raw=await readFile(path.join(p,'report.json'));matches.push([raw,await readFile(path.join(p,'otel-traces.json'))]);}catch(ex){if(ex.code!=='ENOENT')throw ex;}}
         assert.equal(matches.length,1);const [raw,otel]=matches[0];const report=JSON.parse(raw);assert.equal(report.reportId,rec);assert.deepEqual(report.otel.resourceSpans,JSON.parse(otel).resourceSpans);
         await writeFile(path.join(out,label+'-report.json'),raw,{flag:'wx'});await writeFile(path.join(out,label+'-otel.json'),otel,{flag:'wx'});row.reportSha=sha(raw);row.otelSha=sha(otel);
         const bound=bindIsolatedRecording({attempt:i+1,engine:row.engine,stoppedReportId:rec},report,null);
         row.turn=readTurn(bound,report);
         const spans=report.otel.resourceSpans.flatMap(r=>r.scopeSpans.flatMap(s=>s.spans)).filter(s=>s.traceId===bound.traceId);
         row.terminal=spans.filter(s=>s.name==='agent.sdk_turn.'+row.engine && s.parentSpanId===bound.turnSpanId).length===1
           ? s2ProductTerminal(row.turn,spans.find(s=>s.spanId===bound.turnSpanId),row.signals):null;
         if(!row.terminal){
           row.turn={...row.turn,terminal:'unknown',turnToTerminalMs:null,finalReactLayout:null,
             reason:row.turn.reason??'no-matching-product-terminal-event'};
         }
         const byId=new Map(spans.map(s=>[s.spanId,s]));const within=s=>{const seen=new Set();while(s){if(s.spanId===bound.turnSpanId)return true;if(seen.has(s.spanId))return false;seen.add(s.spanId);s=byId.get(s.parentSpanId);}return false;};
         const attributes=spans.filter(within).flatMap(s=>s.attributes??[]);const reported=[...new Set(attributes.filter(a=>a.key==='gen_ai.response.model').map(a=>a.value.stringValue).filter(Boolean))];
         row.actualModel=reported.length===1?reported[0]:null;row.reportedModels=reported;
         row.reportedCosts=attributes.filter(a=>a.key==='gen_ai.usage.reported_cost_usd').map(a=>a.value.doubleValue??a.value.intValue);
       }catch{row.exportError='missing-or-unbound-export';}
     }
     if(sid){row.endState=await ownedIdle(page,sid).catch(()=>null);}
     await save(label,row);
   }
   if(row.exportError|| (mayRun&&!row.terminal&&!row.endState?.settled)){batch.halted='stop-or-terminal-unconfirmed';break;}
 }
}finally{
 if(page&&originalRoute){await page.evaluate(({original,ids})=>{if(ids.some(id=>location.hash==='#/cc-agent/'+id))location.hash=original;},{original:originalRoute,ids:rows.map(x=>x.sessionId).filter(Boolean)}).catch(()=>{});}
 await b.close();await save('index',batch);
}
