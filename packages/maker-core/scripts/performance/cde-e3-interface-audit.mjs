// Read-only interface audit plus synthetic translator contracts. No native/model request is dispatched.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer} from 'vite';
const [outArg]=process.argv.slice(2);assert(outArg,'NEW_OUTPUT');
const root=process.cwd(),out=path.resolve(outArg);await mkdir(out);
const digest=v=>createHash('sha256').update(v).digest('hex');
const evidenceSpecs=[
 ['pi-rebuild-description','apps/pi-bin/win32-x64/docs/compaction.md','5. **Rebuilds context**',3],
 ['pi-readonly-manager','apps/pi-bin/win32-x64/docs/extensions.md','### ctx.sessionManager',13],
 ['pi-context-receipt','apps/pi-bin/win32-x64/docs/extensions.md','#### context_with_system',16],
 ['pi-payload-hook','apps/pi-bin/win32-x64/docs/extensions.md','#### before_provider_request',20],
 ['pi-rpc-frame','packages/maker-core/src/agents/pi/rpc-client.ts','export interface PiRpcEvent',5],
 ['pi-hook-timing','packages/maker-core/src/agents/pi/cindy-bridge-source.ts',"pi.on('before_provider_request'",33],
 ['pi-retry','packages/maker-core/src/agents/pi/translator.ts',"case 'auto_retry_start':",23],
 ['pi-response-model','packages/maker-core/src/agents/pi/translator.ts',"case 'message_end':",12],
 ['codex-compact','packages/maker-core/src/agents/codex/translator.ts','function handleContextCompaction(',40],
 ['codex-retry-protocol','packages/maker-core/src/agents/codex/app-server/protocol.ts','export interface ErrorNotification',24],
 ['codex-model-setting','packages/maker-core/src/agents/codex/app-server/protocol.ts','export interface ThreadSettings {',6],
 ['codex-attempt-identity','packages/maker-core/src/agents/codex/translator.ts','function failSamplingSegment(',10],
 ['claude-postcompact','node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts','export declare type PostCompactHookInput',9],
 ['claude-compact-interface','node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts','export declare type SDKCompactBoundaryMessage',27],
 ['claude-retry-interface','node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts','export declare type SDKAPIRetryMessage',20],
 ['claude-retry-normalized','packages/maker-core/src/agents/claude-code/translator.ts',"if (msg.subtype === 'api_retry')",13],
 ['claude-model-authority','packages/maker-core/src/agents/claude-code/translator.ts',"if (diagnosticPhase) observeResponseBoundary",8],
 ['claude-model-authority-injection','packages/maker-core/src/agents/claude-code/index.ts','isResponseModelAuthoritative: () => nativeCliAuth',5],
 ['sdk-085-explicit-rebuild','packages/maker-core/scripts/performance/cde-context.mjs','const rebuilt=timed(()=>session.buildSessionContext().messages);',8],
];
const self=fileURLToPath(import.meta.url),files=[...new Set([self,...evidenceSpecs.map(s=>s[1]),'packages/maker-core/src/agents/shared/response-observation.ts','packages/maker-core/src/agents/shared/usage-tracker.ts'])];
async function fingerprints(){const r={};for(const f of files)r[path.relative(root,f).replaceAll('\\','/')]=digest(await readFile(f));return r;}
const report={purpose:'E3-interface-audit-and-response-retry-contract',actualAgentExecution:false,nativeProcessesStarted:0,modelRequestsDispatched:0,formalSamples:0,
  interfaceVersions:{piBundle:JSON.parse(await readFile('apps/pi-bin/win32-x64/package.json','utf8')).version,claudeSdk:JSON.parse(await readFile('node_modules/@anthropic-ai/claude-agent-sdk/package.json','utf8')).version,codex:'current repository app-server protocol subset; native binary not executed'},
  providerUsage:null,hashBefore:await fingerprints(),evidence:[],contracts:[],
  e3:[{engine:'bundled-pi',reconstructionMs:null,reason:'Documented internal rebuild, but read-only manager access and context/payload hooks do not expose a passive pair surrounding internal invocation. Timing an extra buildContextEntries call measures a diagnostic re-projection only.'},
    {engine:'codex',reconstructionMs:null,reason:'contextCompaction item start/completed is compaction receipt scope, no separate internal history-rebuild pair in the audited adapter protocol.'},
    {engine:'claude',reconstructionMs:null,reason:'PostCompact exposes summary; compact_metadata.duration_ms describes compaction, not a separate rebuild. No internal rebuild pair in the audited SDK public hooks/messages.'}],
  limitations:{sdk085:'existing explicit buildSessionContext timing is a separate SDK version/path, not bundled native Pi internal rebuild',
    absoluteUnobservability:'This is the audited public interface surface, not proof no future upstream instrumentation exists',
    responseModel:'A reported response model is source provenance, not attestation of provider hardware/backend; unknown or alias-only routes remain unknown',
    retryRequestIdentity:null,retryHttpStartEnd:null,reconstructionCpuMs:null}};
for(const [id,file,needle,count] of evidenceSpecs){const lines=(await readFile(file,'utf8')).split(/\r?\n/),index=lines.findIndex(l=>l.includes(needle));assert(index>=0,id+' anchor missing');
 report.evidence.push({id,file,startLine:index+1,endLine:Math.min(index+count,lines.length),source:lines.slice(index,index+count).join('\n'),sha256:report.hashBefore[file]});}
const log={info(){},warn(){},debug(){},trace(){},error(){},fatal(){},child(){return log;}};
const vite=await createServer({root,configFile:false,cacheDir:path.join(out,'vite-cache'),optimizeDeps:{noDiscovery:true,include:[]},server:{middlewareMode:true,hmr:false,ws:false},appType:'custom',ssr:{noExternal:[/^@cindy\//]}});
try{
 const pi=await vite.ssrLoadModule('/packages/maker-core/src/agents/pi/translator.ts');
 const cc=await vite.ssrLoadModule('/packages/maker-core/src/agents/claude-code/translator.ts');
 const cx=await vite.ssrLoadModule('/packages/maker-core/src/agents/codex/translator.ts');
 const {UsageTracker}=await vite.ssrLoadModule('/packages/maker-core/src/agents/shared/usage-tracker.ts');
 const add=(id,input,events,checks)=>{checks();report.contracts.push({id,source:'synthetic events through current production translator',input,events,status:'passed',reconstructionMs:null,upstreamHttpRequestId:null});};
 for(const responseModel of ['reported-model',undefined]){
  const ctx=pi.createPiTranslateContext(log),events=[],queue={push:e=>events.push(e)};
  const input=[{type:'message_start',message:{role:'assistant'}},{type:'message_end',message:{role:'assistant',content:[],model:'configured-alias',...(responseModel?{responseModel}:{}),stopReason:'stop'}}];
  for(const v of input)pi.translatePiEvent(v,queue,ctx);
  add('pi-response-model-'+(responseModel?'present':'missing'),input,events,()=>{
   const end=events.map(e=>e.data?.responseObservation).find(e=>e?.phase==='end');assert(end);assert.equal(end.model,responseModel);assert.equal(end.sequence,1);
  });pi.disposePiTranslateContext(ctx);
 }
 {
  const ctx=pi.createPiTranslateContext(log),events=[],q={push:e=>events.push(e)},input={type:'auto_retry_start',attempt:2,maxAttempts:3,delayMs:17,errorMessage:'HTTP status 529: overloaded'};
  pi.translatePiEvent(input,q,ctx);add('pi-native-retry-counter',input,events,()=>{const r=events.find(e=>e.data?.retryObservation)?.data.retryObservation;assert.equal(r.attempt,2);assert.equal(r.plannedDelayMs,17);assert.equal(r.requestId,undefined);});pi.disposePiTranslateContext(ctx);
 }
 for(const authoritative of [true,false]){
  const rt=cc.newRuntimeState(),events=[],queue={push:e=>events.push(e)},ctx={rt,turn:{text:'',toolUses:0,apiCalls:0,sawCompactBoundary:false,hasEmittedText:false,uiEmittedText:'',pendingApiError:null,interruptRequested:false,generation:1,interruptGeneration:0,lastAssistantMsgHadSubstance:true},log,
   getModel:()=> 'configured-alias',getEffort:()=> 'medium',getPermissionMode:()=> 'auto',onSessionId(){},getSdkSessionId:()=>undefined,getLogTitle:()=>undefined,tracker:new UsageTracker(),isResponseModelAuthoritative:()=>authoritative};
  const input={type:'stream_event',event:{type:'message_start',message:{id:'synthetic-response-id',model:'reported-model',usage:{input_tokens:1}}}};
  cc.translateSdkMessage(input,queue,ctx);
  add('claude-response-authority-'+authoritative,input,events,()=>{const r=events.find(e=>e.data?.responseObservation)?.data.responseObservation;assert(r);assert.equal(r.model,authoritative?'reported-model':undefined);assert.equal(r.sequence,1);});
  const retry={type:'system',subtype:'api_retry',attempt:2,max_retries:3,retry_delay_ms:17,error_status:529,error:'server_error',uuid:'synthetic-retry-event',session_id:'synthetic-session'};
  const offset=events.length;cc.translateSdkMessage(retry,queue,ctx);
  add('claude-retry-counter-'+authoritative,retry,events.slice(offset),()=>{const r=events.slice(offset).find(e=>e.data?.retryObservation)?.data.retryObservation;assert.equal(r.attempt,2);assert.equal(r.plannedDelayMs,17);assert.equal(r.requestId,undefined);});
 }
 for(const paired of [true,false]){
  const events=[],q={push:e=>events.push(e)},ctx={rt:cx.newCodexRuntimeState(),log},input={threadId:'synthetic-thread',turnId:'synthetic-turn',item:{type:'contextCompaction',id:'synthetic-compact'}};
  if(paired)cx.translateItemNotification('started',input,q,ctx);cx.translateItemNotification('completed',input,q,ctx);
  add('codex-compaction-'+(paired?'paired':'completion-only'),input,events,()=>{const r=events.find(e=>e.type==='compact_boundary');assert(r);assert.equal(r.data.boundaryId,'synthetic-compact');if(paired)assert(r.data.durationMs>=0);else assert.equal(r.data.durationMs,undefined);assert.equal(r.data.reconstructionMs,undefined);});
 }
 {
  const events=[],q={push:e=>events.push(e)},ctx={rt:cx.newCodexRuntimeState(),log};
  const message={threadId:'synthetic-thread',turnId:'synthetic-turn',item:{type:'agentMessage',id:'synthetic-assistant-item',text:'synthetic text',phase:'commentary'}};
  cx.translateItemNotification('started',message,q,ctx);
  const retry={threadId:'synthetic-thread',turnId:'synthetic-turn',willRetry:true,error:{message:'stream disconnected before completion',codexErrorInfo:'responseStreamDisconnected'}};
  cx.translateErrorNotification(retry,q,ctx);
  add('codex-retry-item-identity',{message,retry},events,()=>{const failure=events.map(e=>e.data?.assistantAttemptFailure).find(Boolean);assert(failure);assert.equal(failure.threadId,retry.threadId);assert.equal(failure.turnId,retry.turnId);assert.deepEqual(failure.agentMessageIds,['synthetic-assistant-item']);assert.equal(failure.attempt,1);assert.equal(failure.requestId,undefined);});
 }
 report.status='passed';
}catch(e){report.status='failed';report.error={name:e.name,message:e.message};process.exitCode=1;}
finally{await vite.close();report.hashAfter=await fingerprints();report.sourceUnchanged=JSON.stringify(report.hashBefore)===JSON.stringify(report.hashAfter);if(!report.sourceUnchanged)process.exitCode=1;
 await writeFile(path.join(out,'report.json'),JSON.stringify(report,null,2),{flag:'wx'});}
console.log(JSON.stringify({status:report.status,contracts:report.contracts.length,evidence:report.evidence.length,sourceUnchanged:report.sourceUnchanged,error:report.error,reportSha256:digest(await readFile(path.join(out,'report.json')))}));
