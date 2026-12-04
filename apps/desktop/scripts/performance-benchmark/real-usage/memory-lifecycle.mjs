import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, rename, lstat, realpath, readFile, writeFile } from 'node:fs/promises';
import { openSync, writeSync, closeSync, createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { run as history } from './navigation.mjs';
import { processSampler, sample } from './resource-window.mjs';
import { dismissWelcome } from '../packaged-ui-driver.mjs';
import { analyzeNativeMemory } from '../native-memory-analysis.mjs';

async function verifyPrivateArtifact(directory, expected, artifact, {maxBytes, shaRequired=true}={}) {
  const file=path.resolve(directory,expected);
  assert(artifact && typeof artifact.file==='string' && path.resolve(directory,artifact.file)===file,'Unexpected private artifact path');
  const relative=path.relative(directory,file);
  assert(relative && !relative.startsWith('..') && !path.isAbsolute(relative),'Private artifact outside owned directory');
  const info=await lstat(file);
  assert(info.isFile()&&!info.isSymbolicLink()&&await realpath(file)===file,'Private artifact is not an owned regular file');
  assert(Number.isSafeInteger(artifact.bytes)&&artifact.bytes>0&&info.size===artifact.bytes&&(!maxBytes||info.size<=maxBytes),'Private artifact size mismatch');
  const hash=createHash('sha256');for await(const chunk of createReadStream(file))hash.update(chunk);
  const sha256=hash.digest('hex');
  assert(!shaRequired||(/^[a-f0-9]{64}$/.test(artifact.sha256??'')&&artifact.sha256===sha256),'Private artifact SHA mismatch');
  return {file,bytes:info.size,sha256};
}

async function readPrivateReceipt(directory,relative) {
  const file=path.join(directory,relative),info=await lstat(file);
  await verifyPrivateArtifact(directory,relative,{file,bytes:info.size},{maxBytes:4*1024*1024,shaRequired:false});
  return JSON.parse(await readFile(file,'utf8'));
}

/** Validate originals before declaring deep collection complete. Only counters,
 * identity and artifact references leave the private directory, never graph maps. */
export async function validatePrivateMemoryStage(receipt,{directory,stage,identity,mainPid,requestId}) {
  const bound=value=>value?.requestId===requestId&&value.stage===stage&&value.pid===mainPid&&
    value.runId===identity.runId&&value.buildId===identity.buildId&&value.windowId===receipt.windowId&&value.scenarioId===receipt.scenarioId;
  assert(receipt?.schema==='cindy-private-main-heap-v2'&&bound(receipt),'Unbound private stage receipt');
  assert(receipt.status==='collected'&&receipt.mainStatus==='collected','Private stage capture incomplete');
  const main=await verifyPrivateArtifact(directory,`main-${stage}.heapsnapshot`,receipt,{maxBytes:512*1024*1024,shaRequired:false});
  const native=receipt.native;
  assert(native?.schema==='cindy-private-native-memory-v1'&&bound(native)&&native.mainPid===mainPid&&native.status==='collected','Unbound or incomplete native stage');
  assert.deepEqual(await readPrivateReceipt(directory,path.join(stage,'receipt.json')),native,'Native receipt differs from original');
  const nativeArtifact=await verifyPrivateArtifact(directory,path.join(stage,'native-memory.json'),native,{maxBytes:128*1024*1024});
  const inventory=analyzeNativeMemory(JSON.parse(await readFile(nativeArtifact.file,'utf8')),{receipt:native});
  assert(inventory.coverage.complete===true&&inventory.coverage.gpuAllocatorDumps===true&&
    inventory.coverage.nativeHeapSampling===true&&inventory.coverage.virtualMemoryComplete===true,'Native/GPU/virtual memory coverage incomplete');
  const db=receipt.workers,release=stage==='archived-idle';
  assert(db?.schema==='cindy-private-db-memory-v1'&&bound(db)&&db.status==='collected'&&
    db.releaseSqliteRequested===release&&Array.isArray(db.workers)&&db.workers.length>0,'Unbound or incomplete DB stage');
  assert.deepEqual(await readPrivateReceipt(directory,path.join(`db-${stage}`,'receipt.json')),db,'DB receipt differs from original');
  const workers=[],seen=new Set();
  for(const worker of db.workers){
    assert(bound(worker)&&worker.status==='collected'&&Number.isSafeInteger(worker.threadId)&&worker.threadId>0&&
      typeof worker.generation==='string'&&worker.generation.length>0&&!seen.has(worker.threadId),'Invalid DB worker identity');
    seen.add(worker.threadId);
    const heap=await verifyPrivateArtifact(directory,path.join(`db-${stage}`,`worker-${worker.threadId}.heapsnapshot`),worker.heap,{maxBytes:256*1024*1024});
    const sqlite=worker.sqlite?.sqlite;
    assert(worker.sqlite?.status==='collected'&&sqlite?.releaseRequested===release&&/^[a-f0-9]{64}$/.test(sqlite.extensionSha256??''),'SQLite diagnostic incomplete');
    const counters=value=>value&&['cacheUsedBytes','schemaUsedBytes','statementUsedBytes','lookasideUsedSlots'].every(key=>Number.isSafeInteger(value[key])&&value[key]>=0);
    assert(counters(sqlite.before),'SQLite before counters missing');
    assert(release?(sqlite.releaseResult===0&&counters(sqlite.after)):(sqlite.releaseResult===null&&sqlite.after===null),'SQLite release result missing or failed');
    workers.push({pid:worker.pid,threadId:worker.threadId,generation:worker.generation,heap,
      sqlite:{before:sqlite.before,after:sqlite.after,releaseRequested:release,releaseResult:sqlite.releaseResult,extensionSha256:sqlite.extensionSha256}});
  }
  return {schema:receipt.schema,runId:receipt.runId,buildId:receipt.buildId,scenarioId:receipt.scenarioId,windowId:receipt.windowId,
    pid:mainPid,requestId,stage,status:'collected',mainStatus:'collected',startedAt:receipt.startedAt,endedAt:receipt.endedAt,
    wallMs:receipt.wallMs,gcPerturbed:true,main,native:{...nativeArtifact,coverage:inventory.coverage,dumpCount:inventory.dumpCount,processDumpCount:inventory.processDumpCount},
    workers,scope:'verified private originals; full native/heap graphs remain outside suite delivery'};
}

/** Capture is deliberately separate from normal SDK logs and suite delivery.
 * A .partial is never accepted as a completed snapshot. No retry after timeout.
 */
export async function capturePrivateHeap(target, file, { deadlineMs=60000, maxBytes=512*1024*1024 }={}) {
  const fd = openSync(file+'.partial','wx',0o600), hash = createHash('sha256');
  let bytes = 0, failure, timer;
  const startedAt = new Date().toISOString(), start = performance.now();
  const chunk = ({chunk}) => {
    if (failure) return;
    try {
      const data = Buffer.from(chunk); bytes += data.length;
      if(bytes>maxBytes) throw Error('snapshot-byte-limit');
      writeSync(fd,data); hash.update(data);
    } catch(error) { failure=error; }
  };
  target.on('HeapProfiler.addHeapSnapshotChunk',chunk);
  try {
    await Promise.race([target.send('HeapProfiler.takeHeapSnapshot',{reportProgress:false}),
      new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('snapshot-deadline')),deadlineMs);})]);
    if(failure) throw failure;
    assert(bytes>0,'empty-snapshot');
  } finally { clearTimeout(timer); target.off('HeapProfiler.addHeapSnapshotChunk',chunk); closeSync(fd); }
  await rename(file+'.partial',file);
  return {file,bytes,sha256:hash.digest('hex'),startedAt,wallMs:performance.now()-start,gcPerturbed:true};
}

/** Host-owned file capability from the launch receipt, never a renderer-selected
 * path. Await a phase-bound main/worker/native receipt rather than a wall timer. */
export async function requestPrivateMemoryStage({directory,stage,identity,mainPid,deadlineMs=180000}) {
  assert(['baseline','loaded','left-idle','archived-idle'].includes(stage),'Unknown memory stage');
  assert(path.isAbsolute(directory),'Absolute owned diagnostic directory required');
  const requestId=randomUUID(), request={schema:'cindy-private-memory-request-v1',requestId,stage,runId:identity.runId,buildId:identity.buildId};
  const file=path.join(directory,`request-${stage}.json`);
  await writeFile(file+'.partial',JSON.stringify(request),{flag:'wx',mode:0o600});
  await rename(file+'.partial',file);
  const deadline=performance.now()+deadlineMs;
  while(performance.now()<deadline){
    const text=await readFile(path.join(directory,`main-${stage}.json`),'utf8').catch(error=>{if(error.code==='ENOENT')return null;throw error;});
    if(text!==null){
      return validatePrivateMemoryStage(JSON.parse(text),{directory,stage,identity,mainPid,requestId});
    }
    // real-wait: packaged host may pause its isolate while writing a snapshot.
    await delay(250);
  }
  throw Error('Private memory stage deadline: '+stage);
}

/** Actual anonymous candidate UI/DB, synthetic content, no provider request.
 * Normal pass measures natural recovery. Deep pass changes GC and timing; use
 * its graph to explain ownership, never to grade production latency/RSS.
 */
export async function runMemoryLifecycle({page,browser,profile,base,id,save,config,privateDirectory,mainPid}) {
  const deep=config.privateMemoryDiagnostics===true;
  const recoveryMs=config.memoryRecoveryMs??35000;
  assert(Number.isInteger(recoveryMs)&&recoveryMs>=30000&&recoveryMs<=120000,'memoryRecoveryMs must be 30000..120000');
  assert(!deep || (privateDirectory && path.isAbsolute(privateDirectory)), 'Explicit private diagnostic directory required');
  if(deep) await mkdir(privateDirectory,{recursive:false,mode:0o700});
  const mainDirectory=path.join(path.dirname(profile),'private-main-memory');
  let diagnosticIdentity;
  if(deep){
    const launch=JSON.parse(await readFile(path.join(base,id+'-launch.json'),'utf8'));
    diagnosticIdentity=JSON.parse(await readFile(path.join(path.dirname(launch.collectionDeliveryDirectory),'request.json'),'utf8'));
  }
  const cdp=await browser.newBrowserCDPSession(), target=await page.context().newCDPSession(page), sampler=processSampler();
  const checkpoints=[]; let seed;
  const checkpoint=async(stage,snapshot=deep)=>{
    const {targetInfo}=await target.send('Target.getTargetInfo');
    const values=await sample(cdp,target,sampler);
    const heap=await target.send('Runtime.getHeapUsage');
    const dom=await target.send('Memory.getDOMCounters');
    const view=await page.evaluate(()=>({timeOrigin:performance.timeOrigin,route:location.hash,
      mountedRows:document.querySelectorAll('[data-scroll-container] [data-message-client-id]').length}));
    const item={stage,atUtc:new Date().toISOString(),targetId:targetInfo.targetId,view,resources:values,heap,dom,
      scope:'main-window isolate counters; Chromium-owned OS PIDs with birth ticks; privateBytes and RSS overlap'};
    checkpoints.push(item);
    if(snapshot){
      item.privateStage=await requestPrivateMemoryStage({directory:mainDirectory,stage,identity:diagnosticIdentity,mainPid});
      item.snapshot=await capturePrivateHeap(target,path.join(privateDirectory,stage+'.heapsnapshot'));
    }
    await save('memory-'+stage,item);
  };
  try {
    await save('memory-welcome',await dismissWelcome(page));
    await target.send('Performance.enable');
    await checkpoint('baseline');
    await history({mode:'history',page,profile,base,id,historyRows:config.messageRows??1800,
      recordPerformanceTrace:false,
      historyPayloadCharacters:config.memoryPayloadCharacters??4096,
      save:(name,data)=>{if(name.startsWith('seed-'))seed=data;return save(name,data);}});
    assert(seed?.sid,'No seeded session receipt');
    await save('memory-post-load-welcome',await dismissWelcome(page));
    const dialogs=await page.locator('[role="dialog"]:visible,[role="alertdialog"]:visible').allTextContents();
    await save('memory-post-load-dialogs',{dialogs,scope:'synthetic anonymous profile only'});
    assert(dialogs.length===0,'Unexpected modal after loading synthetic history; inspect memory-post-load-dialogs');
    await checkpoint('loaded');
    const newTasks=page.locator('button[title="新任务"]:visible,button[aria-label="新任务"]:visible');
    const hitIndex=await newTasks.evaluateAll(buttons=>buttons.findIndex(button=>{
      const r=button.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
      return r.width>0&&r.height>0&&hit && (hit===button || button.contains(hit));
    }));
    // Collapsed sidebar sections can contain CSS-visible but clipped controls.
    // Use a physically exposed task button, or the existing Cindy navigation entry.
    if(hitIndex>=0)await newTasks.nth(hitIndex).click();
    else await page.getByText('Cindy',{exact:true}).filter({visible:true}).last().click();
    await save('memory-leave-action',{entry:hitIndex>=0?'hit-tested-new-task-button':'Cindy-navigation',hitIndex});
    await page.waitForFunction(sid=>!location.hash.includes(sid),seed.sid,{timeout:15000});
    await checkpoint('left-immediate',false);
    await delay(recoveryMs);
    await checkpoint('left-idle');
    // Archive only this run's synthetic session through the actual UI. Leaving a
    // view does not promise cache release; archive invokes the production purge.
    const link=page.getByText(seed.title,{exact:true}).filter({visible:true}).first();
    await link.click({button:'right'});
    const archive=page.getByRole('menuitem',{name:/归档|Archive/}).first();
    await archive.waitFor({state:'visible',timeout:10000}); await archive.click();
    await link.waitFor({state:'hidden',timeout:15000});
    const archived=await page.evaluate(async sid=>{
      const row=await window.electronAPI.localDb.sessions.get(sid);return {id:row?.id,status:row?.status};
    },seed.sid);
    assert(archived.id===seed.sid && archived.status==='archived','Archive did not persist for the seeded session');
    await save('memory-archive-receipt',archived);
    await checkpoint('archived-immediate',false);
    await delay(recoveryMs);
    await checkpoint('archived-idle');
    const afterDiagnostic=await page.evaluate(async sid=>{
      const row=await window.electronAPI.localDb.sessions.get(sid);return {id:row?.id,status:row?.status};
    },seed.sid);
    assert(afterDiagnostic.id===seed.sid&&afterDiagnostic.status==='archived','Archived session unreadable after memory diagnostics');
    await save('memory-post-diagnostic-db-readback',afterDiagnostic);
    if(deep){
      const primaryUrl=new URL(page.url()),auxiliary=[];
      const pages=browser.contexts().flatMap(context=>context.pages()).filter(other=>{
        if(other===page)return false;const url=new URL(other.url());
        return url.protocol==='file:' && url.pathname===primaryUrl.pathname;
      });
      assert(pages.length<=8,'Too many auxiliary app targets for bounded diagnostic');
      for(const [index,other] of pages.entries()){
        const session=await other.context().newCDPSession(other);
        try{
          const {targetInfo}=await session.send('Target.getTargetInfo');
          const heap=await session.send('Runtime.getHeapUsage');
          const url=new URL(other.url());
          const snapshot=await capturePrivateHeap(session,path.join(privateDirectory,`auxiliary-${index}.heapsnapshot`));
          auxiliary.push({targetId:targetInfo.targetId,queryKeys:[...url.searchParams.keys()],heap,snapshot,
            scope:'owned packaged auxiliary page; no guessed target-to-OS-PID mapping'});
        }finally{await session.detach().catch(()=>{});}
      }
      await save('memory-auxiliary-heaps',{auxiliary});
      const receipts=checkpoints.filter(c=>c.privateStage).map(c=>c.privateStage);
      assert(receipts.length===4 && receipts.at(-1).stage==='archived-idle','Missing lifecycle-bound main diagnostics');
      await save('memory-private-main-receipts',{receipts,scope:'explicit phase request/ack; main, DB worker and native diagnostics share request identity'});
    }
    return {completed:true,syntheticData:true,providerRequest:false,deep,gcPerturbed:deep,seed,
      stages:checkpoints.map(c=>c.stage),recoveryMs,scope:'real package session open/leave/archive; archive is not merely route exit'};
  } finally {
    await save('memory-lifecycle',{deep,gcPerturbed:deep,seed,checkpoints,
      limitations:['heap size counters overlap','normal pass does not force GC','deep pass snapshots perturb GC and timing','main/worker/native memory is not represented by renderer heap']});
    await sampler.close(); await target.detach().catch(()=>{}); await cdp.detach().catch(()=>{});
  }
}
