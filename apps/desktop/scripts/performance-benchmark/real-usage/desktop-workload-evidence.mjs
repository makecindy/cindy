import {createReadStream} from 'node:fs';
import {readFile,realpath,stat} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {runDesktopFinalStep} from './desktop-workload-lifetime.mjs';
import {collectionLines} from '../collection-lines.mjs';
import {performanceCatalog} from '../../../../../packages/maker-shared/src/performance/generated/catalog.mjs';
import {pointNames} from '../../../../../packages/maker-shared/src/performance/generated/sdk.mjs';
import {validatePerformanceObservation} from '../../../../../packages/maker-shared/src/performance/generated/observation.mjs';
const catalog=new Map(performanceCatalog.flatMap(p=>pointNames(p).map(n=>[n+'|'+p.capability,p])));
const sha=async (file,signal)=>{signal?.throwIfAborted();const h=createHash('sha256');for await(const b of createReadStream(file,{signal})){signal?.throwIfAborted();h.update(b);}signal?.throwIfAborted();return h.digest('hex');};
export async function evidenceRef(root,file,{kind='json',line,pointer='',runId,operationId=null,attemptId=null,signal}={}){
 const io=work=>runDesktopFinalStep(signal,work);
 const base=await io(()=>realpath(root)),resolved=await io(()=>realpath(file)),uri=path.relative(base,resolved).replaceAll('\\','/');
 if(uri.startsWith('../')||path.isAbsolute(uri)||uri==='..')throw Error('evidence-outside-run');
 return {uri,sha256:await sha(resolved,signal),locator:{kind,...(kind==='jsonl'?{line}:{}),pointer},runId,operationId,attemptId};
}
/** Read immutable host exports only. No profile walk or live JSONL snapshot. Final suite handoff still registers all tails. */
export async function indexDesktopExports({root,exports,handoff,runId,buildId,scenarioIds,proofCaptureWindowId=null,signal}){
 signal?.throwIfAborted();const io=work=>runDesktopFinalStep(signal,work);
 const rows=[],manifests=[],issues=[],files=[],rawMembers=[];
 if(handoff?.schemaVersion!=='collection-handoff-v1'||handoff.runId!==runId)throw Error('canonical-handoff-required');
 const base=await io(()=>realpath(root)),indexed=new Set();
 for(const directory of [...new Set(exports)]){
  const real=await io(()=>realpath(directory)),relative=path.relative(base,real);if(relative.startsWith('..')||path.isAbsolute(relative))throw Error('export-outside-owned-run');
  // Only the exact staging export registered by the existing host handoff may
  // resolve to canonical bytes. An identical arbitrary sibling is not authority.
  const stage=handoff.staged?.find(s=>['registered','already-registered'].includes(s.status)&&/^[a-f0-9-]{36}(\/windows\/(?:tail_)?[a-f0-9-]{36})?$/.test(s.id)&&path.resolve(base,'.collection-staging',s.id,'export')===real);
  if(!stage)throw Error('export-without-frozen-registration');
  const registration=JSON.parse(await io(()=>readFile(path.join(real,'..','registered.json'),{encoding:'utf8',signal})));
  const window=handoff.windows?.find(w=>w.callId===stage.registrationCallId);
  if(registration.registrationCallId!==stage.registrationCallId||!window||!['frozen','partial','duplicate-suppressed'].includes(window.status))throw Error('canonical-window-not-accepted');
  const file=path.join(real,'export-manifest.json'),manifest=JSON.parse(await io(()=>readFile(file,{encoding:'utf8',signal})));
  if(manifest.runId!==runId||manifest.buildId!==buildId||manifest.frozen!==true)throw Error('export-not-frozen-or-wrong-owner');
  if(!Array.isArray(manifest.files)||manifest.files.length>64)throw Error('export-file-budget');
  if(!/^[a-f0-9-]{36}$/.test(window.callId))throw Error('canonical-call-invalid');
  const expected=path.posix.join('delivery-calls',createHash('sha256').update(runId).digest('hex'),window.callId,'files','collection','export-manifest.json');
  if(window.manifest!==expected)throw Error('canonical-path-mismatch');
  const canonical=path.join(base,expected);
  if(await io(()=>realpath(canonical))!==canonical)throw Error('canonical-linked-path');
  if(await sha(file,signal)!==registration.manifestHash||await sha(canonical,signal)!==registration.manifestHash)throw Error('canonical-manifest-hash-mismatch');
  if(window.identity?.runId!==runId||window.identity?.buildId!==buildId||window.identity?.scenarioId!==manifest.scenarioId||window.sceneId!==manifest.scenarioId||window.captureWindowId!==manifest.captureWindowId)throw Error('canonical-window-identity-mismatch');
  if(indexed.has(canonical))continue;indexed.add(canonical);
  const ref=await evidenceRef(root,canonical,{runId,signal});manifests.push({manifest,ref});
  if(window.status==='partial'||manifest.partial||manifest.dropped||manifest.transitionDropped||manifest.rendererDrained===false)issues.push({manifest:ref,reason:'export-partial-drops-or-undrained',missingReasons:window.missingReasons??[]});
  for(const entry of manifest.files){
   if(path.basename(entry.file)!==entry.file||/[\\/]/.test(entry.file))throw Error('unsafe-export-member');const source=path.join(path.dirname(canonical),entry.file);
   if(await io(()=>realpath(source))!==source)throw Error('canonical-linked-member');
   if(await sha(source,signal)!==entry.sha256||(await io(()=>stat(source))).size!==entry.bytes)throw Error('export-member-hash-mismatch');
   if(!entry.file.endsWith('.jsonl'))continue;
   rawMembers.push(path.relative(base,source).replaceAll('\\','/'));
   let seen=0;for await(const line of collectionLines(createReadStream(source,{signal}))){
    signal?.throwIfAborted();if(line.oversize)throw Error('sdk-line-memory-budget');if(!line.text.trim())continue;if(++seen>25000||rows.length>=50000)throw Error('sdk-index-record-budget');
    const event=JSON.parse(line.text);if(validatePerformanceObservation(event).length){issues.push({reason:'invalid-sdk-record',line:line.line});continue;}
    if(event.runId!==runId||!scenarioIds.includes(event.scenarioId))continue;
    if(proofCaptureWindowId&&event.attributes?.captureWindowId!==proofCaptureWindowId&&event.eventName!=='process.observed')continue;
    if(event.eventName==='renderer.heartbeat'&&event.measurements.some(m=>m.name==='count'&&m.value>0)&&!issues.some(i=>i.reason==='renderer-reported-drops'))issues.push({reason:'renderer-reported-drops'});
    const point=catalog.get(event.eventName+'|'+event.capability);if(!point){issues.push({reason:'catalog-unmapped-record',line:line.line});continue;}
    const rawRef={uri:path.relative(base,source).replaceAll('\\','/'),sha256:entry.sha256,locator:{kind:'jsonl',line:line.line,pointer:''},runId,operationId:event.operationId??null,attemptId:event.attemptId??null};
    rows.push({event,pointId:point.id,ref:rawRef});
   }
  }
 }
 // Canonical files are already registered. Returning them for scene publication
 // would copy the full history again; only the caller's new JSON receipts publish.
 signal?.throwIfAborted();return {rows,manifests,issues,files,rawMembers};
}
/** Keep only immutable generation witnesses for active owned runtimes. These are
 * not resource samples or temporal bounds for a later capture window. */
export function retainDesktopGenerationProofs(index,previous,{runId,buildId,processInstanceIds,maxEntries=4096}){
 const owners=new Set(processInstanceIds),kept=new Map();
 for(const row of [...(previous??[]),...index.rows]){
  const e=row.event,a=e.attributes??{},producer=a.producerId;
  if(e.eventName!=='process.observed'||e.runId!==runId||e.buildId!==buildId||e.source!=='desktop'||a.identityStatus!=='collected'||!owners.has(producer?.slice('desktop-main:'.length))||!producer?.startsWith('desktop-main:')||e.clockDomain!=='monotonic:'+producer.slice('desktop-main:'.length)||e.processInstanceId!==a.pid+':'+a.startTimeUnixMs)continue;
  if(!/^[a-f0-9]{64}$/.test(row.ref.sha256??'')||row.ref.runId!==runId)throw Error('resource-generation-reference-unverified');
  const key=JSON.stringify([producer,e.processInstanceId]);
  if(!kept.has(key)||e.monotonicMs<kept.get(key).event.monotonicMs)kept.set(key,row);
  if(kept.size>maxEntries)throw Error('resource-generation-proof-budget');
 }
 return {...index,processProofRows:[...kept.values()]};
}
export function mapDesktopObservations(index,expectations,{operationId=null,captureWindowId=null,mainProcessInstanceId=null,resourceScope=null}={}){
 return expectations.map(expected=>{
  const resource=['desktop-resource.sample','desktop-process.observed'].includes(expected.pointId),instance=resource&&resourceScope?resourceScope.processInstanceId:mainProcessInstanceId;
  const window=expected.pointId==='desktop-resource.sample'&&resourceScope?resourceScope.captureWindowId:captureWindowId;
  const scopeKnown=!resource||!resourceScope||typeof instance==='string'&&instance.length>0&&(expected.pointId!=='desktop-resource.sample'||typeof window==='string'&&window.length>0);
  const candidates=index.rows.filter(r=>scopeKnown&&(!window||r.event.attributes?.captureWindowId===window)&&(!instance||r.event.processInstanceId===instance||r.event.attributes?.producerId==='desktop-main:'+instance)&&r.pointId===expected.pointId&&(expected.associationScope!=='operation'||(operationId&&r.event.operationId===operationId)));
  const complete=row=>(expected.fields??[]).every(field=>row.event.measurements.some(m=>m.name===field&&m.value!==null&&['collected','estimated'].includes(m.status))||row.event.attributes?.[field]!=null);
  // Keep the sample bounded without selecting only cold-start null readings.
  // All observations remain in immutable JSONL and in the index for inspection.
  const selected=[...candidates.filter(complete),...candidates.filter(r=>!complete(r))].slice(0,16),proof=[];
  const addProof=p=>{if(p&&!proof.some(ref=>ref.uri===p.ref.uri&&ref.locator.line===p.ref.locator.line))proof.push(p.ref);};
  for(const row of selected){
   const e=row.event,a=e.attributes??{},producer=a.producerId;
   const peers=index.rows.filter(r=>r.event.runId===e.runId&&r.event.buildId===e.buildId&&r.event.clockDomain===e.clockDomain
    &&(producer?r.event.attributes?.producerId===producer:r.event.processInstanceId===e.processInstanceId)
    &&r.event.attributes?.operationWindowId===a.operationWindowId&&r.event.attributes?.captureWindowId===a.captureWindowId).sort((x,y)=>x.event.monotonicMs-y.event.monotonicMs);
   addProof(peers[0]);addProof(peers.at(-1));
   // The subject generation may first be discovered in startup. Keep that exact
   // generation proof separately from each capture window's temporal bounds.
   if(['resource.sample','process.observed'].includes(e.eventName))addProof([...index.rows,...(index.processProofRows??[])].find(r=>r.event.eventName==='process.observed'&&r.event.runId===e.runId&&r.event.buildId===e.buildId&&r.event.clockDomain===e.clockDomain&&r.event.attributes?.producerId===producer&&r.event.processInstanceId===e.processInstanceId&&r.event.attributes?.pid===a.pid&&r.event.attributes?.startTimeUnixMs===a.startTimeUnixMs&&r.event.monotonicMs<=e.monotonicMs));
  }
  return {pointId:expected.pointId,status:selected.length?(index.issues.length?'partial':'collected'):'missing',reason:selected.length?(index.issues.length?'frozen-export-integrity-partial':null):expected.associationScope==='operation'&&!operationId?'UI action has no actual query-result operation identity; separate exact DB operation receipt supplied':'point-not-observed-in-frozen-window',evidenceRefs:selected.map(r=>r.ref),association:{evidenceRefs:proof}};
 });
}

/** Read-only runtime applicability, not a quota refresh or business action. The
 * window manifest is written by the production host on each authorized open. */
export async function collectQuotaApplicability({page,save,identityFile,runId,scenarioId,buildId,processInstanceId,captureWindowId}) {
 const identityBytes=await readFile(identityFile),identity=JSON.parse(identityBytes.toString('utf8'));
 const identityRef=await save('quota-window-identity',identityBytes);
 let receipt;
 try{receipt=await page.evaluate(async()=>{
  const api=window.electronAPI;
  if(typeof api?.windowBehavior?.getMenubarState!=='function'||typeof api.performanceTrace?.collectionWindowId!=='function')return {readStatus:'api-unavailable',observed:null,windowBefore:null,windowAfter:null};
  const windowBefore=(await api.performanceTrace.collectionWindowId())??null;
  const result=await api.windowBehavior.getMenubarState();
  const windowAfter=(await api.performanceTrace.collectionWindowId())??null;
  const valid=typeof result?.available==='boolean'&&typeof result?.enabled==='boolean';
  return {readStatus:valid?'returned':'malformed',observed:valid?{available:result.available,enabled:result.enabled}:null,windowBefore,windowAfter};
 });}catch{receipt={readStatus:'ipc-failed',observed:null,windowBefore:null,windowAfter:null};}
 const sameWindow=typeof captureWindowId==='string'&&captureWindowId.length>0&&receipt.windowBefore===captureWindowId&&receipt.windowAfter===captureWindowId;
 const sameIdentity=identity.collectorId==='desktop-continuous'&&identity.runId===runId&&identity.scenarioId===scenarioId&&identity.buildId===buildId&&identity.processInstanceId===processInstanceId&&identity.captureWindowId===captureWindowId;
 const confirmed=receipt.readStatus==='returned'&&sameWindow&&sameIdentity;
 const unsupported=confirmed&&receipt.observed.available===false;
 const status=unsupported?'unsupported':confirmed?'available':'missing';
 const reason=unsupported?'menubar-api-unavailable-on-this-runtime':confirmed?null:!sameIdentity||!sameWindow?'current-window-identity-unproven':receipt.readStatus;
 const raw={schemaVersion:'cindy-sdk-applicability-v1',kind:'sdk-applicability',confirmed,runId,scenarioId,buildId,processInstanceId,captureWindowId,pointId:'desktop-quota.refresh-request',surface:'desktop-ui',api:'electronAPI.windowBehavior.getMenubarState',...receipt,platform:process.platform,monotonicMs:performance.now(),clockDomain:'driver:'+process.pid,status,reason};
 const ref=await save('quota-applicability',raw);
 return {pointId:raw.pointId,scope:'windows-desktop-ui',required:true,status,reason,evidenceRefs:[{...ref,confirmation:{kind:'sdk-applicability',confirmedPointer:'/confirmed'}}],identityEvidence:[identityRef]};
}
