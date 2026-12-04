// Read-only S2 07/08 identity/boundary audit. No native process, Desktop, model or collector is dispatched.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,readdir,lstat,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {inspectDesktopInputSpans,inspectDesktopInputRequests,isRecordedNativeUser} from './cde-desktop-input-boundaries.mjs';
const [outArg]=process.argv.slice(2);assert(outArg,'NEW_OUTPUT');
const root=process.cwd(),rawRoot=path.resolve(root,'../../outputs/cindy-performance-benchmark'),out=path.resolve(outArg);await mkdir(out);
const sha=v=>createHash('sha256').update(v).digest('hex'),artifacts=[],sourceGuards=[];
async function raw(collection,name){const p=path.join(rawRoot,collection,name),bytes=await readFile(p);artifacts.push({scope:'raw',collection,path:name,bytes:bytes.length,sha256:sha(bytes)});return JSON.parse(bytes);}
const sources=[
 ['host-onAccepted','packages/maker-core/src/session.ts',"await observePreparation('input_acceptance'",7],
 ['conversion-observer','packages/maker-core/src/session.ts','const inputConversionStage: SessionPreparationStage',17],
 ['desktop-hook','apps/desktop/src/main/maker-ipc/sessionTurnObserver.ts','session.setTurnLifecycleObserver({',12],
 ['sdk-group','apps/desktop/src/main/performance-trace/task-chain.ts','turn.sdk = child(recording, turn.root',4],
 ['pi-native-prompt','packages/maker-core/src/agents/pi/index.ts','const resp = await proc.request(command,',15],
 ['codex-native-turn','packages/maker-core/src/agents/codex/index.ts','const handleTurnStartResp = (resp: TurnStartResponse',8],
 ['claude-queue','packages/maker-core/src/agents/claude-code/index.ts','const accepted = inputQueue.push(sdkInput)',11],
 ['claude-terminal-only','packages/maker-core/src/agents/claude-code/native-input-observation.ts',"turnId: value.uuid, coveragePhase: 'terminal-only'",4],
];
const report={purpose:'offline-full-Desktop-input-to-request-audit',newDesktopStarts:0,newNativeExecutions:0,newModelRequests:0,newPerformanceSamples:0,
 collections:[],rows:[],artifacts,sourceGuards,supplementalCde:null,
 boundaries:{sdkInputAcceptance:null,conversionToSdkAcceptanceMs:null,conversionToFirstRequestMs:null,clientFetchStart:null,actualResponseModel:null,internalPreparationMs:null,E3ReconstructionMs:null,
  clockReason:'Main OTel and driver performance.now are independent clocks; no calibrated same-clock join exists in these artifacts'},
 futureObservationRequirements:{pi:'native prompt RPC response with exact input identity and recording/instance/generation binding; separate from request send',
  codex:'native turn/start response threadId/turnId with captured Main turn binding; existing native observer not present in these Desktop exports',
  claude:'inputQueue.push proves local queue acceptance only; explicit SDK consumed input set is terminal-only, not an online dequeue/request-start receipt',
  http:'HTTP request identity must be joined by a direct per-input source, not ordinal sequence, configured model or common time window'},sourceExcerpts:[]};
for(const collection of ['s2-mock-local-stable-07','s2-mock-local-claude-08']){
 const matrix=await raw(collection,'matrix.json'),http=await raw(collection,'server-receipts.json'),before=await raw(collection,'source-before.json'),after=await raw(collection,'source-after.json');
 assert.equal(before.digest,after.digest);assert.deepEqual(before.entries,after.entries);
 const guardIndex=new Map(before.entries.map(e=>[e.path,e]));
 for(const [id,file,anchor,count] of sources){
  const bytes=await readFile(file),currentSha=sha(bytes),sampled=guardIndex.get(file)?.digest??null;
  sourceGuards.push({collection,file,currentSha256:currentSha,sampledSha256:sampled,matches:currentSha===sampled});assert.equal(currentSha,sampled,'Source interpretation differs from sampled version: '+file);
  if(collection==='s2-mock-local-stable-07'){
   const lines=bytes.toString().split(/\r?\n/),at=lines.findIndex(l=>l.includes(anchor));assert(at>=0,id);
   report.sourceExcerpts.push({id,file,startLine:at+1,endLine:Math.min(lines.length,at+count),sha256:currentSha,source:lines.slice(at,at+count).join('\n')});
  }
 }
 const isolatedHome=path.resolve(matrix.cliHome);assert(path.basename(isolatedHome).startsWith('cindy-s2-sdk-'),'Only the source-declared isolated fixture home may be scanned');
 const native=[];
 async function scan(dir){for(const ent of await readdir(dir,{withFileTypes:true})){if(ent.isSymbolicLink())continue;const f=path.join(dir,ent.name);if(ent.isDirectory())await scan(f);else if(ent.isFile()&&ent.name.endsWith('.jsonl')){
  const relative=path.relative(isolatedHome,f);assert(!relative.startsWith('..'));const bytes=await readFile(f);native.push({relative:relative.replaceAll('\\','/'),sha256:sha(bytes),bytes,records:bytes.toString().split('\n').filter(Boolean).map(JSON.parse)});
 }}}await scan(isolatedHome);
 for(const [index,n] of native.entries()){
  const snapshot=`sdk-${collection}-${index}.jsonl`;await writeFile(path.join(out,snapshot),n.bytes,{flag:'wx'});
  artifacts.push({scope:'isolated-sdk-jsonl',collection,path:n.relative,sha256:n.sha256,snapshot});
 }
 report.collections.push({collection,sourceDigest:before.digest,plannedSlots:matrix.rows.length,dispatched:matrix.rows.filter(r=>r.dispatch==='acknowledged').length,
  driverClock:http.clock,driverTimeOriginMs:http.timeOriginMs,clockConvertedForJoin:false,httpReceiptCount:http.requests.length,nativeJsonlCount:native.length});
 for(const [index,row] of matrix.rows.entries()){
  if(row.dispatch!=='acknowledged'){report.rows.push({collection,engine:row.engine,intended:row.intended,dispatch:row.dispatch,reason:row.reason??null,localInputConversion:null,sdkInputAcceptance:null,firstObservedPrimary:null});continue;}
  const base=`${index+1}-${row.engine}-${row.intended}`,slot=await raw(collection,base+'.json'),envelope=await raw(collection,base+'-report.json'),exported=await raw(collection,base+'-otel.json');
  assert.equal(slot.attemptId,row.attemptId);assert.equal(slot.sessionId,row.sessionId);assert.equal(envelope.reportId,row.reportId);
  const reportArtifact=artifacts.findLast(a=>a.collection===collection&&a.path===base+'-report.json');const otelArtifact=artifacts.findLast(a=>a.collection===collection&&a.path===base+'-otel.json');
  assert.equal(reportArtifact.sha256,row.reportSha);assert.equal(otelArtifact.sha256,row.otelSha);
  assert.deepEqual(envelope.otel.resourceSpans,exported.resourceSpans);assert.equal(envelope.partial,false);assert.equal(envelope.droppedEvents,0);
  assert.equal(envelope.otel.droppedSpans,0);assert.equal(envelope.otel.incompleteSpans,0);
  const spans=exported.resourceSpans.flatMap(r=>r.scopeSpans.flatMap(s=>s.spans)),chain=inspectDesktopInputSpans(spans,row.engine),requests=inspectDesktopInputRequests(http.requests,row);
  assert(chain.root&&chain.localInputConversion&&chain.hostOnAccepted&&chain.sdkGrouping);assert(chain.hostAcceptanceEndsBeforeConversion&&chain.sdkGroupingStartsBeforeConversion);assert.equal(chain.nativeAcceptanceReceiptSpanCount,0);
  const currentTrace=chain.root.traceId,currentRoot=chain.root.spanId,byId=new Map(spans.filter(s=>s.traceId===currentTrace).map(s=>[s.spanId,s]));
  const descendant=s=>{const seen=new Set();while(s?.parentSpanId&&!seen.has(s.spanId)){if(s.parentSpanId===currentRoot)return true;seen.add(s.spanId);s=byId.get(s.parentSpanId);}return false;};
  const responseReceipts=spans.filter(s=>s.traceId===currentTrace&&descendant(s)&&['gen_ai.assistant_message.pi','gen_ai.response_stream.claude'].includes(s.name)).map(s=>({name:s.name,spanId:s.spanId,
   attributes:s.attributes,requestStartObserved:s.attributes.find(a=>a.key==='gen_ai.request_start_observed')?.value?.doubleValue??null,scope:'response receipt only; local sequence is not an HTTP request identity'}));
  assert(responseReceipts.every(r=>r.requestStartObserved===0));
  const nativeFiles=native.filter(n=>row.engine==='claude-code'?n.relative.startsWith('.claude/'):n.relative.includes(row.engine==='pi'?'pi-agent-home/':'codex-home/'));
  const inputs=[];
  for(const n of nativeFiles)for(const entry of n.records){const message=row.engine==='codex'?entry.payload:entry.message;
   if(!isRecordedNativeUser(entry,row.engine,row.attemptId))continue;
   inputs.push({source:n,entry,userId:entry.uuid??entry.id??message.id??null});
  }
  assert.equal(inputs.length,1,'Source input identity missing or ambiguous');const input=inputs[0];
  const retrospective=[];
  if(row.engine==='claude-code'){
   const byUuid=new Map(input.source.records.filter(e=>e.uuid).map(e=>[e.uuid,e]));
   for(const req of http.requests.filter(r=>r.engine===row.engine&&r.windowAttemptId===row.attemptId)){
    const answers=input.source.records.filter(e=>e.type==='assistant'&&e.message?.id==='msg_'+req.requestId);
    for(const answer of answers){let e=answer,hops=0;const visited=new Set();while(e&&!visited.has(e.uuid)){
     if(e.uuid===input.userId){retrospective.push({requestId:req.requestId,responseId:answer.message.id,ancestorHops:hops,originalOnlineScope:req.scope,kind:'post-response ancestry, not first-request identity'});break;}
     visited.add(e.uuid);e=byUuid.get(e.parentUuid);hops++;
    }}
   }
  }
  report.rows.push({collection,engine:row.engine,intended:row.intended,dispatch:row.dispatch,productTerminal:row.terminal,
   attemptId:row.attemptId,hostSessionId:row.sessionId,reportId:row.reportId,root:chain.root,localInputConversion:chain.localInputConversion,
   hostOnAccepted:chain.hostOnAccepted,hostAcceptanceEndsBeforeConversion:chain.hostAcceptanceEndsBeforeConversion,sdkGrouping:chain.sdkGrouping,sdkGroupingStartsBeforeConversion:chain.sdkGroupingStartsBeforeConversion,
   sdkInputAcceptance:null,sessionInstanceId:null,sessionTurnGeneration:null,nativeAcceptanceReceiptSpanCount:0,responseReceipts,
   onlineRequestAudit:requests,retrospectiveResponseJoins:retrospective,
   inputRecordedInNativeTranscript:{file:input.source.relative,sha256:input.source.sha256,userId:input.userId,purpose:'exact attempt UUID in user content; recording existence is not an SDK dequeue/acceptance timestamp'},
   conversionToSdkAcceptedMs:null,conversionToFirstRequestMs:null,actualResponseModel:null,wholeChainComplete:false});
 }
}
const cde=await raw('cde-d5-cold-review-01','review.json');assert.equal(cde.status,'verified-process-cold-resume-with-limited-boundaries');
report.supplementalCde={source:'cde-d5-cold-review-01/review.json',profiles:cde.profiles.length,directInputCallbacks:cde.profiles.map(p=>({engine:p.engine,resultBytes:p.fixtureBytes,stages:p.directInputCallbacks.map(s=>({phase:s.phase,stage:s.stage,generation:s.generation,durationMs:s.durationMs}))})),
 fullDesktop:false,sdkInputAcceptance:null,reason:'native Agent fixture with paired local callbacks and HTTP body identity; cannot fill missing full-Desktop SDK acceptance or clocks'};
const dispatched=report.rows.filter(r=>r.dispatch==='acknowledged');
report.denominators={plannedSlots:report.rows.length,dispatchedSlots:dispatched.length,notDispatchedSlots:report.rows.length-dispatched.length,sameRootConversionReceipts:dispatched.filter(r=>r.localInputConversion).length,
 hostAcceptanceReceipts:dispatched.filter(r=>r.hostOnAccepted).length,directScopedSdkAcceptanceReceipts:0,slotsWithOnlinePrimary:dispatched.filter(r=>r.onlineRequestAudit.onlinePrimaryCount).length,
 onlinePrimaryRequestReceipts:dispatched.reduce((n,r)=>n+r.onlineRequestAudit.onlinePrimaryCount,0),onlineOtherRequestReceipts:dispatched.reduce((n,r)=>n+r.onlineRequestAudit.onlineOtherCount,0),
 retrospectivelyLinkedClaudeResponses:dispatched.reduce((n,r)=>n+r.retrospectiveResponseJoins.length,0),completeInputToFirstRequestChains:0,newMeasurements:0};
assert.equal(dispatched.length,8);assert.equal(report.denominators.onlinePrimaryRequestReceipts,7);assert.equal(report.denominators.retrospectivelyLinkedClaudeResponses,2);
report.status='audited-partial-chain-with-explicit-null-boundaries';report.auditorSha256=sha(await readFile(fileURLToPath(import.meta.url)));
report.boundaryModuleSha256=sha(await readFile(fileURLToPath(new URL('./cde-desktop-input-boundaries.mjs',import.meta.url))));
await writeFile(path.join(out,'audit.json'),JSON.stringify(report,null,2),{flag:'wx'});
console.log(JSON.stringify({status:report.status,artifacts:artifacts.length,denominators:report.denominators,auditSha256:sha(await readFile(path.join(out,'audit.json')))}));
