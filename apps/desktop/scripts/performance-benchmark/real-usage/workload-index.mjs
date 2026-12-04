import path from 'node:path';
import {realpath,stat,readdir,writeFile} from 'node:fs/promises';
import {performanceCatalog} from '../../../../../packages/maker-shared/src/performance/generated/catalog.mjs';
import {pointNames} from '../../../../../packages/maker-shared/src/performance/generated/sdk.mjs';
import {validatePerformanceObservation} from '../../../../../packages/maker-shared/src/performance/generated/observation.mjs';
import {isAuxiliaryEntryQuota} from './workload-evidence.mjs';

const pointsByName=new Map(performanceCatalog.flatMap(p=>pointNames(p).map(n=>[n,p.id])));
/** Explicit driver registrations, never profile discovery. Independent native delivery is not a runtime manifest. */
export async function collectStandaloneSdk({out,files,runId,session,existingFiles=[]}){
 const base=await realpath(out),accepted=[],issues=[],seenHashes=new Set(),duplicates=[];
 for(const uri of existingFiles)try{seenHashes.add((await session.load(uri,'jsonl')).sha256);}catch(error){issues.push({file:uri,reason:error.message});}
 for(const entry of files){
  const file=typeof entry==='string'?entry:entry.file;if(!file||!file.match(/\.(jsonl|ndjson)$/))continue;
  try{
   const resolved=await realpath(path.resolve(base,file)),relative=path.relative(base,resolved);
   if(relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))throw Error('driver-original-outside-run');
   if(accepted.some(e=>e.file===relative))continue;
   const raw=await session.load(relative,'jsonl');let count=raw.inventory.collectionRecords;if(raw.inventory.runIds.some(id=>id!==runId))throw Error('driver-sdk-cross-run');
   if(raw.inventory.invalidRecords)throw Error('driver-sdk-invalid-json');
   if(count){if(seenHashes.has(raw.sha256)){duplicates.push({file:relative,sha256:raw.sha256,reason:'same-frozen-original-bytes'});continue;}seenHashes.add(raw.sha256);accepted.push({file:relative,sha256:raw.sha256,inspectedRecords:count,source:'standalone-driver-sdk',runtimeManifest:false});}
  }catch(error){issues.push({file,reason:error.message});}
 }
 const receipt={schemaVersion:'workload-standalone-delivery-v1',runId,files:accepted,duplicates,issues,completenessScope:'registered frozen bytes; product identity and collector lifetime checked separately'};
 await writeFile(path.join(out,'workload-standalone-delivery.json'),JSON.stringify(receipt,null,2),{flag:'wx'});return receipt;
}

/** Exact product identity joins only. Process-window associations must still carry actual bounds. */
export async function buildWorkloadSdkIndex({files,session,runId,maxEntries=50000,expectedPointIds}){
 const requested=expectedPointIds?new Set(expectedPointIds):null;
 const operations=new Map(),processes=new Map(),hashes=new Set(),cost={events:0,retainedEntries:0,notRequested:0,unmapped:0,omitted:0,invalid:0,files:0,duplicates:0};
 for(const uri of [...new Set(files)]){
  let raw;try{raw=await session.load(uri,'jsonl');}catch{cost.invalid++;continue;}cost.files++;
  if(hashes.has(raw.sha256)){cost.duplicates++;continue;}hashes.add(raw.sha256);cost.invalid+=raw.inventory.invalidRecords??0;
  for await(const [line,event]of session.records(uri)){
   if(event?.schemaVersion!=='collection-v1')continue;
   if(event.runId!==runId||validatePerformanceObservation(event).length){cost.invalid++;continue;}
   const pointId=pointsByName.get(event.eventName);if(!pointId){cost.unmapped++;continue;}
   cost.events++;
   // Only the auxiliary join cache is projected. The standard reader and raw evidence
   // still scan/retain all points, including points outside this plan's expectations.
   if(requested&&!requested.has(pointId)){cost.notRequested++;continue;}
   if(cost.retainedEntries>=maxEntries){cost.omitted++;continue;}cost.retainedEntries++;
   const ref={uri,sha256:raw.sha256,locator:{kind:'jsonl',line,pointer:''},runId,operationId:event.operationId??null,attemptId:event.attemptId??null};
   // Keep exact identity/time locators, not a second copy of every raw event body.
   const item={pointId,eventName:event.eventName,ref,clockDomain:event.clockDomain,monotonicMs:event.monotonicMs};
   const processKey=event.processInstanceId,processRows=processes.get(processKey)??[];processRows.push(item);processes.set(processKey,processRows);
   if(event.operationId){const key=JSON.stringify([event.operationId,event.processInstanceId]);const rows=operations.get(key)??[];rows.push(item);operations.set(key,rows);}
  }
 }
 return {cost,async join(action,journey){
  const identity=action.identity??{},observations=(action.observations??[]).map(o=>({...o,evidenceRefs:[...(o.evidenceRefs??[])]}));
  const exact=identity.operationId?(operations.get(JSON.stringify([identity.operationId,identity.processInstanceId]))??[]).filter(r=>!identity.attemptId||r.ref.attemptId===identity.attemptId):[];
  for(const expected of journey.expectedSdk??[]){
   // Dedicated capture proof comes from the driver; generic process/time candidates
   // cannot introduce samples from another capture window into this descriptor.
   if(isAuxiliaryEntryQuota(expected)||['process-capture-window','engine-message-stream'].includes(expected.associationScope)||['desktop-resource.sample','desktop-process.observed'].includes(expected.pointId))continue;
   const old=observations.find(d=>d.pointId===expected.pointId);
   let candidates=exact;
   if(expected.associationScope!=='operation'){
    const proofs=[];
    for(const ref of old?.association?.evidenceRefs??[])try{const v=await session.resolve(ref);if(v.selected?.runId===runId)proofs.push(v.selected);}catch{}
    candidates=[];
    for(const processId of new Set(proofs.map(p=>p.processInstanceId).filter(Boolean)))for(const row of processes.get(processId)??[]){
     const bounds=proofs.filter(p=>p.processInstanceId===processId&&p.clockDomain===row.clockDomain&&Number.isFinite(p.monotonicMs));
     if(expected.associationScope==='run'?bounds.length>0:bounds.length>=2&&row.monotonicMs>=Math.min(...bounds.map(p=>p.monotonicMs))&&row.monotonicMs<=Math.max(...bounds.map(p=>p.monotonicMs)))candidates.push(row);
    }
   }
   const matched=candidates.filter(d=>d.pointId===expected.pointId&&(!expected.eventNames||expected.eventNames.includes(d.eventName)));if(!matched.length)continue;
   // At most 16 witnesses per point/action. Full originals remain in collection.json.
   const refs=matched.slice(0,16).map(d=>d.ref);
   if(old){old.evidenceRefs=[...new Map([...(old.evidenceRefs??[]),...refs].map(r=>[r.sha256+'|'+JSON.stringify(r.locator),r])).values()].slice(0,16);if(old.status!=='partial')old.status='collected';}
   else observations.push({pointId:expected.pointId,status:'collected',evidenceRefs:refs});
  }
  return {...action,observations};
 }};
}

/** Directory metadata audit is bounded; never follows links or reads profile contents. */
export async function auditWorkloadOutput(out,{maxOutputBytes,maxOutputFiles,maxWorkspaceBytes=0,maxTotalBytes=0}){
 const base=await realpath(out),queue=[base],categories={workspace:{bytes:0,files:0},staging:{bytes:0,files:0},evidence:{bytes:0,files:0}},issues=[],links=[];let bytes=0,files=0,directories=0,linkCount=0,inventoryComplete=true;
 while(queue.length){const dir=queue.pop();for(const entry of await readdir(dir,{withFileTypes:true})){
  const file=path.join(dir,entry.name);
  if(entry.isSymbolicLink()){
   linkCount++;
   try{const target=await realpath(file),relative=path.relative(base,target);if(relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))throw Error('external-link');
    if(links.length<64)links.push({file:path.relative(base,file),target:relative,accounting:'internal-alias; target counted at canonical path'});
   }catch{inventoryComplete=false;if(issues.length<16)issues.push('external-or-unresolved-link-not-inventoried');}
   continue;
  }
  if(entry.isDirectory()){if(++directories>maxOutputFiles){inventoryComplete=false;if(issues.length<16)issues.push('directory-inventory-budget');continue;}queue.push(file);}
  else if(entry.isFile()){const size=(await stat(file)).size,relative=path.relative(out,file).split(path.sep),category=relative[0]==='work'?'workspace':relative[0]==='.collection-staging'?'staging':'evidence';files++;bytes+=size;categories[category].bytes+=size;categories[category].files++;
   if(files>Math.max(maxOutputFiles,100000)){inventoryComplete=false;issues.push('file-inventory-budget');queue.length=0;break;}
  }
 }}
 const split=maxWorkspaceBytes>0,chargedOutputBytes=split?categories.evidence.bytes+categories.staging.bytes:bytes,totalLimit=maxTotalBytes||maxOutputBytes;
 const exceededBudgets=[...(!inventoryComplete?['inventory-incomplete']:[]),...(files>maxOutputFiles?['file-budget']:[]),...(chargedOutputBytes>maxOutputBytes?['byte-budget']:[]),...(split&&categories.workspace.bytes>maxWorkspaceBytes?['workspace-byte-budget']:[]),...(bytes>totalLimit?['total-byte-budget']:[])];
 return {bytes,files,directories,categories,links,linkCount,linkExamplesOmitted:Math.max(0,linkCount-links.length),inventoryComplete,issues,chargedOutputBytes,budgetMode:split?'explicit-workspace-split':'legacy-all-output',limits:{outputBytes:maxOutputBytes,workspaceBytes:split?maxWorkspaceBytes:null,totalBytes:totalLimit,files:maxOutputFiles},exceededBudgets,exceeded:exceededBudgets[0]??null};
}
