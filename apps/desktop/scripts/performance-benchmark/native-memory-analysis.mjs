import assert from 'node:assert/strict';
import {readFile,writeFile,stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

// memory-infra serializes scalar values as hexadecimal strings, even without 0x.
export function dumpScalar(value, units='bytes') {
  if (!value || value.type!=='scalar' || value.units!==units || typeof value.value!=='string' || !/^(?:0x)?[0-9a-f]+$/i.test(value.value)) return null;
  const n=Number.parseInt(value.value.replace(/^0x/i,''),16);
  return Number.isSafeInteger(n)&&n>=0?n:null;
}
const hex=value=>dumpScalar({type:'scalar',units:'bytes',value});

/** Offline only: allocator names/edges can contain addresses and private paths.
 * Do not upload this inventory as a normal SDK event or treat root sizes as
 * disjoint. Chromium ownership edges and reported effective_size stay intact.
 */
export function analyzeNativeMemory(trace,{receipt}={}) {
  assert(Array.isArray(trace.traceEvents),'Missing traceEvents');
  const names=new Map(),dumps=new Map(),nativeProfiles=[];
  for(const event of trace.traceEvents){
    if(event.ph==='M' && event.name==='process_name' && typeof event.args?.name==='string')names.set(event.pid,event.args.name);
    const data=event.args?.dumps;
    if(event.ph!=='v'||!data||!Number.isSafeInteger(event.pid))continue;
    const guid=String(event.id??event.id2?.local??event.id2?.global??'unidentified');
    // Heap-profiler packets use a different ID space than allocator graphs and
    // can reuse the same id at a different timestamp. Never merge by id alone.
    if(data.heaps_v2){
      nativeProfiles.push({pid:event.pid,guid,timestamp:event.ts,
        allocators:Object.entries(data.heaps_v2.allocators??{}).map(([allocator,entry])=>({allocator,
          sampledAllocationCount:Array.isArray(entry.sizes)?entry.sizes.length:null,
          sampledSizeSum:Array.isArray(entry.sizes)&&entry.sizes.every(Number.isFinite)?entry.sizes.reduce((a,b)=>a+b,0):null,
          stackNodeIds:entry.nodes??[],sampledSizes:entry.sizes??[],sampledCounts:entry.counts??[],typeIds:entry.types??[]})),
        maps:data.heaps_v2.maps??null,moduleMap:data.process_mmaps??null});
      continue;
    }
    const key=guid+':'+event.pid;
    let row=dumps.get(key);
    if(!row){row={guid,pid:event.pid,timestamps:[],levels:new Set(),allocators:new Map(),edges:[],totals:{}};dumps.set(key,row);}
    row.timestamps.push(event.ts);row.levels.add(data.level_of_detail??'unknown');
    Object.assign(row.totals,data.process_totals??{});
    for(const [name,node]of Object.entries(data.allocators??{})){
      const existing=row.allocators.get(name);
      if(existing && existing.guid!==node.guid)throw Error('Conflicting allocator identity within dump');
      row.allocators.set(name,{...existing,...node,attrs:{...existing?.attrs,...node.attrs}});
    }
    for(const edge of data.allocators_graph??[])if(edge.type==='ownership')row.edges.push({source:String(edge.source),target:String(edge.target),importance:edge.importance??null});
  }
  const groups=new Map();
  for(const row of dumps.values()){let group=groups.get(row.guid);if(!group){group={guid:row.guid,processes:[]};groups.set(row.guid,group);}
    const allocators=[...row.allocators].map(([name,node])=>({name,guid:String(node.guid),
      sizeBytes:dumpScalar(node.attrs?.size),effectiveBytes:dumpScalar(node.attrs?.effective_size),
      residentBytes:dumpScalar(node.attrs?.resident_size),virtualBytes:dumpScalar(node.attrs?.virtual_size),
      objectCount:dumpScalar(node.attrs?.object_count,'objects')}));
    const roots=allocators.filter(n=>!n.name.includes('/'));
    const privateFootprintBytes=hex(row.totals.private_footprint_bytes);
    const effectiveRoots=roots.filter(n=>n.name!=='global' && n.effectiveBytes!==null);
    const sum=effectiveRoots.reduce((n,r)=>n+r.effectiveBytes,0);
    const stable=receipt?.stableProcessIdentities?.filter(p=>p.pid===row.pid)??[];
    const identity=stable.length===1?stable[0]:null;
    group.processes.push({pid:row.pid,processName:names.get(row.pid)??null,identity,
      identityStatus:identity?'bound-to-before-and-after-generation':receipt?'unbound-or-new-process':'no-receipt',
      timestamps:row.timestamps,levels:[...row.levels],privateFootprintBytes,
      peakResidentBytes:hex(row.totals.peak_resident_set_size),allocatorCount:allocators.length,
      roots,largestAllocators:allocators.filter(n=>n.sizeBytes!==null).sort((a,b)=>b.sizeBytes-a.sizeBytes).slice(0,40),
      allocators,ownershipEdges:row.edges,
      unreconciled:{privateMinusReportedRootEffectiveBytes:privateFootprintBytes!==null&&effectiveRoots.length?privateFootprintBytes-sum:null,
        reportedRootEffectiveBytes:effectiveRoots.length?sum:null,
        missingEffectiveRoots:roots.filter(n=>n.name!=='global'&&n.effectiveBytes===null).map(n=>n.name),
        meaning:'accounting difference only; not an exact untracked-native allocation or free-memory total'},});
  }
  const snapshots=[...groups.values()].sort((a,b)=>Math.max(...a.processes.flatMap(p=>p.timestamps))-Math.max(...b.processes.flatMap(p=>p.timestamps)));
  for(const group of snapshots){
    const byGuid=new Map();for(const p of group.processes)for(const a of p.allocators){const prior=byGuid.get(a.guid)??[];prior.push({pid:p.pid,name:a.name});byGuid.set(a.guid,prior);}
    group.ownershipEdges=group.processes.flatMap(p=>p.ownershipEdges.map(e=>({...e,reporterPid:p.pid,sourceOwners:byGuid.get(e.source)??[],targetOwners:byGuid.get(e.target)??[]})));
    group.unresolvedEdgeCount=group.ownershipEdges.filter(e=>!e.sourceOwners.length||!e.targetOwners.length).length;
  }
  const expected=receipt?.stableProcessIdentities??[];
  for(const profile of nativeProfiles){
    profile.identity=expected.find(p=>p.pid===profile.pid)??null;
    profile.processName=names.get(profile.pid)??null;
  }
  const missingPids=expected.filter(p=>!snapshots.some(d=>d.processes.some(q=>q.pid===p.pid&&q.allocators.length))).map(p=>p.pid);
  const missingNativeProfilePids=expected.filter(p=>!nativeProfiles.some(q=>q.pid===p.pid)).map(p=>p.pid);
  const missingGpuAllocatorPids=expected.filter(p=>p.role==='GPU'&&!snapshots.some(d=>d.processes.some(q=>q.pid===p.pid&&q.roots.some(r=>r.name==='gpu')))).map(p=>p.pid);
  const unboundTracePids=[...new Set(snapshots.flatMap(d=>d.processes.filter(p=>!p.identity).map(p=>p.pid)))];
  const virtualRows=receipt?.virtualMemory?.processes;
  const virtualComplete=receipt?.virtualMemory?.status==='collected'&&Array.isArray(virtualRows)&&expected.length>0&&expected.every(p=>virtualRows.some(r=>r.pid===p.pid&&r.status==='collected'));
  const samplesPresent=nativeProfiles.some(p=>p.allocators.some(a=>a.sampledAllocationCount>0));
  return {schema:'cindy-native-memory-inventory-v1',stage:receipt?.stage??null,
    dumpCount:snapshots.length,processDumpCount:dumps.size,snapshots,nativeProfiles,
    virtualMemory:receipt?.virtualMemory??null,
    coverage:{allocatorDumps:dumps.size>0&&[...dumps.values()].some(d=>d.allocators.size>0),
      gpuAllocatorDumps:snapshots.some(d=>d.processes.some(p=>p.roots.some(r=>r.name==='gpu'))),
      nativeHeapSampling:samplesPresent,virtualMemoryComplete:virtualComplete,missingStablePids:missingPids,
      missingNativeProfilePids,missingGpuAllocatorPids,unboundTracePids,scope:'stable processes exposed by Electron app.getAppMetrics; unbound trace processes are listed separately',
      complete:!!receipt && receipt.bufferFull===false && expected.length>0 && missingPids.length===0 && missingNativeProfilePids.length===0 && missingGpuAllocatorPids.length===0 && virtualComplete && samplesPresent},
    limitations:['per-stage detailed allocator inventory; multiple dumps are repeated samples, never added',
      'allocator parents contain descendants; raw sizes and cross-process shared ownership overlap',
      'effective_size follows Chromium graph accounting, not OS exclusive resident pages',
      'private footprint minus available effective roots is an accounting difference, not exact native residual',
      'VirtualQueryEx classes describe committed virtual address space, not resident allocator occupancy',
      'native heap samples are statistical and unsymbolicated unless matching Electron symbols are applied',
      'the Chromium sqlite allocator is Chromium-owned SQLite, not automatically Cindy better-sqlite3 DB Worker'],};
}

export function compareNativeMemory(before,after){
  const latest=x=>x.snapshots.at(-1)?.processes??[];
  return latest(after).map(p=>{
    const old=latest(before).find(q=>q.pid===p.pid && q.identity?.creationTime!=null && q.identity.creationTime===p.identity?.creationTime);
    return {pid:p.pid,identity:p.identity,status:old?'same-generation':'unmatched-generation',
      privateFootprintDelta:old&&p.privateFootprintBytes!==null&&old.privateFootprintBytes!==null?p.privateFootprintBytes-old.privateFootprintBytes:null,
      categories:p.roots.map(r=>{const prior=old?.roots.find(n=>n.name===r.name);return {name:r.name,
        sizeDelta:prior&&r.sizeBytes!==null&&prior.sizeBytes!==null?r.sizeBytes-prior.sizeBytes:null,
        effectiveDelta:prior&&r.effectiveBytes!==null&&prior.effectiveBytes!==null?r.effectiveBytes-prior.effectiveBytes:null};})};
  });
}

if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const [file,out,receiptFile]=process.argv.slice(2);assert(file&&out,'Usage: native-memory-analysis.mjs PRIVATE_TRACE NEW_PRIVATE_SUMMARY [RECEIPT]');
  assert((await stat(file)).size<=128*1024*1024,'Trace exceeds bounded offline size');
  const bytes=await readFile(file),receipt=receiptFile?JSON.parse(await readFile(receiptFile)):undefined;
  if(receipt){assert.equal(createHash('sha256').update(bytes).digest('hex'),receipt.sha256);assert.equal(bytes.length,receipt.bytes);}
  const result={source:{file:path.resolve(file),bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')},...analyzeNativeMemory(JSON.parse(bytes),{receipt})};
  await writeFile(out,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log(JSON.stringify({summary:path.resolve(out),dumpCount:result.dumpCount,processDumpCount:result.processDumpCount,coverage:result.coverage}));
}
