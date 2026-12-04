import { mkdir, rename, writeFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { collectionEnabled } from '../../performance-trace/collection-context';

interface PrivateWorker {
  readonly threadId: number;
  getHeapSnapshot?: () => Promise<Readable>;
}
interface Registration {
  worker: PrivateWorker;
  generation: string;
  isCurrent(): boolean;
  readSqlite(release: boolean): Promise<unknown>;
}
export interface PrivateWorkerMemoryIdentity {
  runId?:string; buildId?:string; scenarioId?:string; windowId?:string; requestId?:string; pid?:number;
}
const workers = new Map<symbol, Registration & { busy: boolean }>();
const enabled = () => process.env.CINDY_PERFORMANCE_PRIVATE_MEMORY === '1' && collectionEnabled('D01','desktop.database');

/** Internal Main registry. It holds no owner/session identifiers and has no IPC. */
export function registerPrivateWorkerMemory(registration: Registration): () => void {
  // DB startup can precede the recorder sink. Registration is inert; policy is
  // checked again before any capture, and explicit local opt-in is always needed.
  if (process.env.CINDY_PERFORMANCE_PRIVATE_MEMORY !== '1' || workers.size >= 32) return () => {};
  const key=Symbol();workers.set(key,{...registration,busy:false});
  return () => { workers.delete(key); };
}

export async function captureDbWorkerMemory({directory,stage,releaseSqlite=false,identity:requestIdentity={}}: {
  directory:string; stage:string; releaseSqlite?:boolean; identity?:PrivateWorkerMemoryIdentity;
}) {
  if (!enabled()) return {status:'disabled',workers:[]};
  if (!path.isAbsolute(directory) || !['baseline','loaded','left-idle','archived-idle'].includes(stage))
    throw Error('Invalid private worker memory request');
  await mkdir(directory,{recursive:false,mode:0o700});
  const receipts:Array<Record<string,unknown>>=[];
  for (const entry of workers.values()) {
    if (!entry.isCurrent()) continue;
    const threadId=entry.worker.threadId;
    const identity={...requestIdentity,pid:process.pid,threadId,generation:entry.generation,stage,
      processStartedAt:Date.now()-process.uptime()*1000,identitySource:'main-process-plus-worker-thread-generation; use launch OS birth receipt',
      startedAt:new Date().toISOString()};
    if(entry.busy){receipts.push({...identity,status:'busy'});continue;}
    const file=path.join(directory,`worker-${threadId}.heapsnapshot`),partial=file+'.partial';
    const hash=createHash('sha256');let bytes=0;
    const abort=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
    entry.busy=true;
    const operation=(async()=>{
      try {
        const sqlite=await entry.readSqlite(releaseSqlite);
        if(abort.signal.aborted) throw Error('timeout');
        if(!entry.isCurrent() || entry.worker.threadId!==threadId) return {...identity,status:'stale',sqlite};
        if(typeof entry.worker.getHeapSnapshot!=='function') return {...identity,status:'unsupported-worker-heap-api',sqlite};
        const stream=await entry.worker.getHeapSnapshot();
        if(abort.signal.aborted){stream.destroy();throw Error('timeout');}
        await pipeline(stream,new Transform({transform(chunk,_encoding,done){
          bytes+=chunk.length;if(bytes>256*1024*1024){done(Error('snapshot-byte-limit'));return;}
          hash.update(chunk);done(null,chunk);
        }}),createWriteStream(partial,{flags:'wx',mode:0o600}),{signal:abort.signal});
        if(bytes<=0 || !entry.isCurrent() || entry.worker.threadId!==threadId) return {...identity,status:'stale-or-empty',sqlite};
        await rename(partial,file);
        return {...identity,status:'collected',sqlite,heap:{file,bytes,sha256:hash.digest('hex'),gcPerturbed:true,scope:'only-this-worker-v8-isolate'}};
      } finally {entry.busy=false;}
    })();
    let result:Record<string,unknown>;
    try {
      result=await Promise.race([operation,new Promise<Record<string,unknown>>(resolve=>{
        timer=setTimeout(()=>{abort.abort();resolve({...identity,status:'timeout'});},60_000);timer.unref();
      })]);
    } catch { result={...identity,status:'capture-failed'}; }
    finally {clearTimeout(timer);}
    receipts.push({...result,endedAt:new Date().toISOString()});
  }
  const status=receipts.length===0?'no-workers':receipts.every(r=>r.status==='collected' &&
    (r.sqlite as {status?:string}|undefined)?.status==='collected')?'collected':'incomplete';
  const result={schema:'cindy-private-db-memory-v1',...requestIdentity,pid:process.pid,status,stage,workers:receipts,
    scope:'worker isolates and current SQLite connections; process RSS is shared, library malloc totals may overlap',
    releaseSqliteRequested:releaseSqlite};
  await writeFile(path.join(directory,'receipt.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
  return result;
}
