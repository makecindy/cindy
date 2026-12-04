import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {appendFile,mkdtemp} from 'node:fs/promises';
import path from 'node:path';
import {collectionLines} from './collection-lines.mjs';

const points=new Map([['stream.recv','textDeltaCount'],['stream.store','flushCount'],['stream.commit','commitCount'],['proxy.request.end','chunkCount']]);
const names=['runId','buildId','producerId','processInstanceId','clockDomain','operationWindowId','scenarioId','eventName','field','source','tier','route'];
/** Dedup identity is exact, not a probabilistic filter. Hash only chooses a disk bucket.
 * Counts describe retained records, never absent/evicted events or physical presentation. */
export function incrementCounts(out,maxSeries=4096,maxBytes=64*1024*1024){
 if(!Number.isSafeInteger(maxSeries)||maxSeries<1||maxSeries>4096||!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>64*1024*1024)throw Error('invalid-increment-budget');
 const buffers=new Map(),written=new Map(),inline=[],groups=new Map();let bufferBytes=0,directory;
 const cost={records:0,checkedRecords:0,duplicates:0,conflicts:0,omittedRecords:0,missingIdentity:0,complete:true,
  maxSeries,maxDiskBytes:out?maxBytes:0,maxReadBytes:out?maxBytes:0,bytesWritten:0,bytesRead:0,bytesQueued:0,peakSeries:0,partitions:[]};
 const flush=async()=>{
  if(!buffers.size)return;directory??=await mkdtemp(path.join(out,'collection-increment-counts-'));
  for(const [bucket,text]of buffers){const file=path.join(directory,String(bucket)+'.jsonl');await appendFile(file,text);written.set(bucket,file);cost.bytesWritten+=Buffer.byteLength(text);}
  buffers.clear();bufferBytes=0;
 };
 return {async add(event,file,line){
  const field=points.get(event.eventName),m=event.measurements.find(m=>m.name===field&&m.unit==='count'&&m.status==='collected');
  if(!m)return;cost.records++;
  const producer=event.attributes?.producerId??event.sequenceScope,window=event.attributes?.operationWindowId;
  if(!producer||!window||window==='unattributed'||!event.buildId||!Number.isSafeInteger(event.sequence)||event.sequence<1||!Number.isSafeInteger(m.value)||m.value<0){cost.missingIdentity++;cost.complete=false;return;}
  const scope=[event.runId,event.buildId,producer,event.processInstanceId,event.clockDomain,window,event.scenarioId??null,event.eventName,field,event.source,event.quality.tier,event.route??null];
  // eventName is part of payload, not event identity: a producer reusing a sequence is a conflict.
  const key=JSON.stringify(scope.slice(0,6).concat(event.sequence));
  const signature=JSON.stringify([scope,event.monotonicMs,event.operationId??null,event.attemptId??null,m.value]);
  const row=[key,signature,scope,m.value,{file,line,pointer:'/measurements/'+event.measurements.indexOf(m),captureWindowId:event.attributes?.captureWindowId??null}];
  if(!out){if(inline.length>=maxSeries){cost.omittedRecords++;cost.complete=false;}else inline.push(row);return;}
  const text=JSON.stringify(row)+'\n',bytes=Buffer.byteLength(text);
  if(bytes>65536||cost.bytesQueued+bytes>maxBytes){cost.omittedRecords++;cost.complete=false;return;}
  if(bufferBytes+bytes>65536)await flush();
  const bucket=createHash('sha256').update(key).digest()[0];buffers.set(bucket,(buffers.get(bucket)??'')+text);bufferBytes+=bytes;cost.bytesQueued+=bytes;
 },async finish(){
  const processRows=async(rows)=>{
   const seen=new Map();
   for await(const row of rows){
    const [key,signature,scope,value,ref]=row,groupKey=JSON.stringify(scope),prior=seen.get(key);
    if(prior){cost.checkedRecords++;if(prior.signature===signature)cost.duplicates++;
     else{cost.conflicts++;cost.complete=false;const g=groups.get(prior.groupKey);if(g){g.conflict=true;g.total=null;}const other=groups.get(groupKey);if(other){other.conflict=true;other.total=null;}}continue;}
    if(seen.size>=maxSeries||!groups.has(groupKey)&&groups.size>=maxSeries){cost.omittedRecords++;cost.complete=false;continue;}
    seen.set(key,{signature,groupKey});cost.checkedRecords++;cost.peakSeries=Math.max(cost.peakSeries,seen.size);
    let g=groups.get(groupKey);if(!g){g={...Object.fromEntries(names.map((n,i)=>[n,scope[i]])),unit:'count',uniqueRecords:0,total:0,conflict:false,first:ref,last:ref};groups.set(groupKey,g);}
    g.uniqueRecords++;g.last=ref;if(!g.conflict){if(!Number.isSafeInteger(g.total+value)){g.conflict=true;g.total=null;cost.complete=false;}else g.total+=value;}
   }
  };
  try{
   if(!out)await processRows(inline);
   else{await flush();for(const file of written.values()){
    let bytes=0,records=0;const hash=createHash('sha256');
    async function* rows(){for await(const r of collectionLines(createReadStream(file))){if(r.oversize)throw Error('increment-record-budget');const text=r.text+'\n',size=Buffer.byteLength(text);cost.bytesRead+=size;bytes+=size;hash.update(text);if(cost.bytesRead>maxBytes)throw Error('increment-read-budget');records++;yield JSON.parse(r.text);}}
    await processRows(rows());cost.partitions.push({file:path.relative(out,file).replaceAll('\\','/'),bytes,records,sha256:hash.digest('hex')});
   }}
  }catch(error){cost.complete=false;cost.failure=error.code??'increment-processing-failed';}
  cost.omittedRecords=Math.max(cost.omittedRecords,cost.records-cost.checkedRecords-cost.missingIdentity);
  return {...cost,groups:[...groups.values()].map(g=>({...g,complete:cost.complete&&!g.conflict})),scope:'retained-unique-producer/window/sequence-increments-only; no absent-record inference; no cross-window total'};
 }};
}
