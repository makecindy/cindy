import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {installB3ClickReceipt} from './b3-click-receipt.mjs';
import {resolveBound as resolveDriverBound} from './b3-terminal-bound.mjs';
import {bindB3PersistedClick} from './b3-persisted-click-receipt.mjs';
import {resolveBound as resolveReportBound} from './report-submit-terminal-bound.mjs';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {main as reportMain} from './unified-report.mjs';

function facts(){
 const attempt='12345678-1234-4234-8234-123456789abc',sessionId='owned-session',clientId='actual-user-client';
 const traceId='1'.repeat(32),spanId='2'.repeat(16),rootId='3'.repeat(16);
 const input={name:'task.input.await_acceptance',traceId,spanId,status:{code:1},startTimeUnixNano:'1100000000'};
 const root={name:'task.turn',traceId,spanId:rootId,parentSpanId:spanId,status:{code:2},startTimeUnixNano:'1200000000',endTimeUnixNano:'1500000000',attributes:['task.terminal_event_observed','task.remote','task.cancelled'].map((key,i)=>({key,value:{doubleValue:i===0?1:0}}))};
 const sidecar={schema:'b3-main-handle-v1',reportId:'report',sameGeneration:true,pid:1,origin:1,rendererPid:2,webContentsId:3,windowId:4};
 return {attempt,sessionId,reportId:'report',mainPid:1,mainBefore:{...sidecar,phase:'before',epoch:1000},mainAfter:{...sidecar,phase:'after',epoch:2000},events:[],
  report:{reportId:'report',mode:'task-chain',partial:false,droppedEvents:0,coverage:{otel:{status:'complete'}},otel:{droppedSpans:0,incompleteSpans:0,resourceSpans:[{scopeSpans:[{spans:[input,root]}]}]}},
  anchor:{key:createHash('sha256').update(JSON.stringify([sessionId,clientId])).digest('hex'),traceId,spanId},
  activation:{kind:'driver-click-user-row-v1',attempt,sessionId,clicks:1,clickedAt:10,observedAt:20,routeMatches:true,clientIds:[clientId],candidateCount:1,exactNonceMatched:true,baselineExcluded:true}};
}
for(const [name,resolveBound] of [['driver',resolveDriverBound],['report',resolveReportBound]])test(name+': ordinary build without legacy B3 events requires exact independent click/user anchor proof',()=>{
 const f=facts();assert.equal(resolveBound({...f,activation:undefined}).reason,'activation-or-anchor');
 const result=resolveBound(f);assert.equal(result.outcome,'failed');assert(Array.isArray(result.intervalMs));assert.equal(result.submitToProductTerminalMs,null);
 for(const patch of [{clicks:0},{clicks:2},{routeMatches:false},{clientIds:[]},{clientIds:{0:f.activation.clientIds[0],length:1}},{candidateCount:2,clientIds:['one','two']},{clientIds:['wrong']},{attempt:'foreign'},{sessionId:'foreign'},{exactNonceMatched:false},{baselineExcluded:false},{observedAt:9}])assert.equal(resolveBound({...f,activation:{...f.activation,...patch}}).reason,'activation-or-anchor');
 assert.equal(resolveBound({...f,anchor:{...f.anchor,spanId:'4'.repeat(16)}}).reason,'exclusive-parent');
 assert.equal(resolveBound({...f,mainAfter:{...f.mainAfter,origin:2}}).reason,'main-incarnation');
 assert.equal(resolveBound({...f,report:{...f.report,partial:true}}).reason,'recording');
 assert.equal(resolveBound({...f,mainBefore:{...f.mainBefore,epoch:1300}}).reason,'causal-order');
 const noTerminal=structuredClone(f);
 noTerminal.report.otel.resourceSpans[0].scopeSpans[0].spans[1].attributes[0].value.doubleValue=0;
 assert.equal(resolveBound(noTerminal).reason,'terminal-provenance');
 const legacy={...f,activation:undefined,events:[{attempt:f.attempt,phase:'composer-submit',at:10},{attempt:f.attempt,phase:'input-created',at:20,key:f.anchor.key}]};
 assert.equal(resolveBound(legacy).outcome,'failed');
 assert.equal(resolveBound({...legacy,activation:{...f.activation,clicks:0}}).reason,'activation-or-anchor');
});

test('report keeps recording-scoped main and renderer/window checks for either activation mechanism',()=>{
 const f=facts();
 const legacy={...f,activation:undefined,events:[{attempt:f.attempt,phase:'composer-submit',at:10},{attempt:f.attempt,phase:'input-created',at:20,key:f.anchor.key}]};
 for(const evidence of [f,legacy]){
  assert.equal(resolveReportBound(evidence).outcome,'failed');
  for(const patch of [{schema:'other'},{reportId:'foreign'},{sameGeneration:false},{phase:'before'},{rendererPid:9},{webContentsId:9},{windowId:9}]){
   assert.equal(resolveReportBound({...evidence,mainAfter:{...evidence.mainAfter,...patch}}).reason,'main-incarnation');
  }
 }
 // An invalid explicit bridge cannot fall back to otherwise valid legacy events.
 assert.equal(resolveReportBound({...legacy,activation:{...f.activation,clicks:0}}).reason,'activation-or-anchor');
});

for(const makeFacts of [facts,persistedFacts])test(makeFacts.name+': public offline report includes the exact bridge in details and wait bounds, and rejects forged ownership',async(t)=>{
 const dir=await mkdtemp(join(tmpdir(),'cindy-b3-report-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const f=makeFacts(),{report,...evidence}=f;
 const bytes=JSON.stringify(report);
 await writeFile(join(dir,'trace.json'),bytes);
 const receipt={kind:'cindy-b3-submit-terminal-evidence',version:1,reportFile:'trace.json',evidence:{...evidence,reportSha256:createHash('sha256').update(bytes).digest('hex')}};
 async function run(name,value){
  const file=join(dir,name+'.json');await writeFile(file,JSON.stringify(value));
  return reportMain(['--baseline',file,'--out',join(dir,name)]);
 }
 const accepted=await run('valid',receipt);
 assert.equal(accepted.observationDetails.find(x=>x.id==='B3.terminal')?.state,'bounded');
 assert.equal(accepted.waitBounds.length,1);
 assert.equal(accepted.waitBounds[0].outcome,'failed');
 assert.equal(accepted.waitBounds[0].exactMs,null);
 assert.equal(accepted.waitBounds[0].reportSha256,receipt.evidence.reportSha256);
 for(const [name,patch,reason] of [
  ['wrong-window',{mainAfter:{...f.mainAfter,windowId:8}},'main-incarnation'],
  ['wrong-client',{activation:{...f.activation,clientIds:['foreign']}},'activation-or-anchor'],
  ['missing-activation',{activation:null},'activation-or-anchor'],
  ['wrong-sha',{reportSha256:'a'.repeat(64)},'report-hash'],
 ]){
  const rejected=await run(name,{...receipt,evidence:{...receipt.evidence,...patch}});
  assert.equal(rejected.waitBounds.length,0,name);
  assert.equal(rejected.observationDetails.find(x=>x.id==='B3.terminal')?.reason,reason,name);
 }
});
test('real button callback ignores synthetic clicks and old/foreign/duplicate user rows without storing prompt',()=>{
 const previous={window:globalThis.window,document:globalThis.document,location:globalThis.location};let listener,removed=false;
 const prompt='B3 probe 12345678-1234-4234-8234-123456789abc';
 const row=(id,text,hidden=false)=>({dataset:{userMsgId:id},closest:()=>hidden?{}:null,querySelectorAll:()=>[{textContent:text}]});
 let rows=[row('old',prompt)];globalThis.window={};globalThis.document={querySelectorAll:()=>rows};globalThis.location={hash:'#/cc-agent/owned'};
 try{
  const button={addEventListener:(name,fn)=>{assert.equal(name,'click');listener=fn;},removeEventListener:(name,fn)=>{removed=fn===listener;}};
  installB3ClickReceipt(button,{attempt:'attempt',sessionId:'owned',prompt});listener({isTrusted:false});listener({isTrusted:true});
  rows.push(row('new',prompt),row('not-exact',prompt+' other'),row('hidden',prompt,true));
  const receipt=window.__b3ClickReceipt.finish();assert.deepEqual(receipt.clientIds,['new']);assert.equal(receipt.clicks,1);assert.equal(receipt.routeMatches,true);assert(removed);assert(!JSON.stringify(receipt).includes(prompt));
 }finally{Object.assign(globalThis,previous);}
});

function persistedFacts(){
 const f=facts(),a=f.activation;
 const snapshot={source:'electronAPI.localDb.messages.list',attempt:f.attempt,sessionId:f.sessionId,limit:16,
  returned:true,complete:true,ownerMatches:true,routeBefore:true,routeAfter:true};
 const before={...snapshot,phase:'before',startedAt:1,endedAt:2,rowCount:0,clientIds:[],candidateCount:0,exactNonceMatched:false};
 const after={...snapshot,phase:'after',startedAt:21,endedAt:22,rowCount:2,clientIds:a.clientIds,candidateCount:1,exactNonceMatched:true};
 return {...f,activation:bindB3PersistedClick({...a,clientIds:[],candidateCount:0,exactNonceMatched:false},before,after)};
}
for(const [name,resolve] of [['driver',resolveDriverBound],['report',resolveReportBound]])test(name+': persisted user proof accepts empty DOM only with complete exact owned before/after reads',()=>{
 const f=persistedFacts();assert.equal(resolve(f).outcome,'failed');
 for(const patch of [{returned:false},{complete:false},{ownerMatches:false},{rowCount:16},{routeAfter:false},{clientIds:['foreign']},{candidateCount:2},{sessionId:'foreign'},{attempt:'foreign'},{source:'other'},{startedAt:0}]){
  const bad=structuredClone(f);Object.assign(bad.activation.persistence.after,patch);
  assert.equal(resolve(bad).reason,'activation-or-anchor');
 }
 for(const patch of [{rowCount:1},{endedAt:11},{complete:false},{clientIds:['old']}]){
  const bad=structuredClone(f);Object.assign(bad.activation.persistence.before,patch);
  assert.equal(resolve(bad).reason,'activation-or-anchor');
 }
 const wrong=structuredClone(f);wrong.mainAfter.windowId=99;
 if(name==='report')assert.equal(resolve(wrong).reason,'main-incarnation');
 const missing=structuredClone(f);delete missing.activation.persistence;
 assert.equal(resolve(missing).reason,'activation-or-anchor');
});
