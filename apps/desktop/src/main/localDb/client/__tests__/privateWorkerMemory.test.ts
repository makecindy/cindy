// Unit tier: actual private capture/SQLite adapter; fake Worker and DB ports.
// Gap: aggregate workerResources cannot prove snapshot identity, native memory,
// opt-in, artifact integrity, or reference release. Minimum regressions are a
// replaced thread, corrupt DLL receipt, and disabled diagnostics with a live DB.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { captureDbWorkerMemory, registerPrivateWorkerMemory } from '../privateWorkerMemory';
import { createPrivateWorkerMemoryReader } from '../../worker/privateMemory';
import { sqliteMemoryArtifact } from '../sqliteMemoryArtifact';
const policy=vi.hoisted(()=>({enabled:true}));
vi.mock('../../../performance-trace/collection-context',()=>({collectionEnabled:()=>policy.enabled}));
let dir:string;
const stops:Array<()=>void>=[];
beforeEach(async()=>{dir=await mkdtemp(path.join(os.tmpdir(),'cindy-private-db-'));vi.stubEnv('CINDY_PERFORMANCE_PRIVATE_MEMORY','1');policy.enabled=true;});
afterEach(async()=>{stops.splice(0).forEach(stop=>stop());vi.unstubAllEnvs();vi.useRealTimers();await rm(dir,{recursive:true,force:true});});
const register=(options:Parameters<typeof registerPrivateWorkerMemory>[0])=>stops.push(registerPrivateWorkerMemory(options));
it('keeps disabled captures inert and admits a pre-recorder worker only after policy enables',async()=>{
  const heap=vi.fn(async()=>Readable.from(['{}']));policy.enabled=false;
  register({worker:{threadId:7,getHeapSnapshot:heap},generation:'g1',isCurrent:()=>true,readSqlite:async()=>({status:'collected'})});
  const destination=path.join(dir,'baseline');
  expect(await captureDbWorkerMemory({directory:destination,stage:'baseline'})).toEqual({status:'disabled',workers:[]});
  expect(heap).not.toHaveBeenCalled();policy.enabled=true;
  expect((await captureDbWorkerMemory({directory:destination,stage:'baseline'})).status).toBe('collected');
  vi.stubEnv('CINDY_PERFORMANCE_PRIVATE_MEMORY','0');
  expect((await captureDbWorkerMemory({directory:path.join(dir,'disabled'),stage:'loaded'})).status).toBe('disabled');
});
it('seals real stream bytes, digest and generation, and records native release request',async()=>{
  const native=vi.fn(async()=>({status:'collected',sqlite:{cacheUsedBytes:100}}));
  register({worker:{threadId:8,getHeapSnapshot:async()=>Readable.from(['{"snapshot":','{}}'])},generation:'process:db:2',isCurrent:()=>true,readSqlite:native});
  const destination=path.join(dir,'archived');
  const identity={runId:'run-1',buildId:'build-1',requestId:'request-1',pid:-1};
  const r=await captureDbWorkerMemory({directory:destination,stage:'archived-idle',releaseSqlite:true,identity});
  expect(r.status).toBe('collected');expect(native).toHaveBeenCalledWith(true);
  expect(r).toMatchObject({...identity,pid:process.pid});
  expect(r.workers[0]).toMatchObject({...identity,pid:process.pid});
  expect(r.workers[0]).toMatchObject({threadId:8,generation:'process:db:2',pid:process.pid,heap:{bytes:15,gcPerturbed:true}});
  expect((r.workers[0].heap as {sha256:string}).sha256).toBe(createHash('sha256').update('{"snapshot":{}}').digest('hex'));
  expect(await readFile(path.join(destination,'worker-8.heapsnapshot'),'utf8')).toBe('{"snapshot":{}}');
  await expect(captureDbWorkerMemory({directory:destination,stage:'archived-idle'})).rejects.toMatchObject({code:'EEXIST'});
});
it.each(['replaced','unsupported','failed'] as const)('never reports %s worker capture as complete',async branch=>{
  let current=true;
  const worker={threadId:9,getHeapSnapshot:branch==='unsupported'?undefined:async()=>{throw Error('PRIVATE_OWNER_CONTENT');}};
  register({worker,generation:'g3',isCurrent:()=>current,readSqlite:async()=>{if(branch==='replaced')current=false;return {status:'collected'};}});
  const r=await captureDbWorkerMemory({directory:path.join(dir,'failed'),stage:'loaded'});
  expect(r.status).toBe('incomplete');expect(JSON.stringify(r)).not.toContain('PRIVATE_OWNER_CONTENT');
  expect(r.workers[0].status).toBe(branch==='replaced'?'stale':branch==='unsupported'?'unsupported-worker-heap-api':'capture-failed');
});
async function artifact(){
  const bytes=Buffer.alloc(4096,42),sha256=createHash('sha256').update(bytes).digest('hex');
  await writeFile(path.join(dir,'sqlite-memory.dll'),bytes);
  await writeFile(path.join(dir,'sqlite-memory.json'),JSON.stringify({schema:'cindy-sqlite-memory-extension-v1',file:'sqlite-memory.dll',platform:process.platform,arch:process.arch,sha256}));
}
it('verifies the candidate library and separates native usage from disabled library totals',async()=>{
  await artifact();const values={cacheUsedBytes:1000,schemaUsedBytes:100,statementUsedBytes:50,lookasideUsedSlots:2,libraryMemoryUsedBytes:0,libraryMallocCount:0};
  let released=false;const loadExtension=vi.fn();
  const db={loadExtension,prepare:(sql:string)=>({get:()=>sql.includes('release_memory')?(released=true,{result:0}):{...values,cacheUsedBytes:released?20:1000}})} as unknown as Database.Database;
  const reader=createPrivateWorkerMemoryReader({enabled:true,extensionDirectory:dir});
  const r=reader(db,true);expect(r.status).toBe('collected');expect(loadExtension).toHaveBeenCalledTimes(1);
  expect(r).toMatchObject({sqlite:{before:{cacheUsedBytes:1000,libraryMemoryUsedBytes:null,libraryStatus:'zero-ambiguous-memstatus-may-be-disabled'},after:{cacheUsedBytes:20},releaseResult:0}});
  reader(db);expect(loadExtension).toHaveBeenCalledTimes(1);
  expect(createPrivateWorkerMemoryReader({enabled:false})(db)).toEqual({status:'disabled'});
});
it('fails closed on altered native bytes before loading any extension',async()=>{
  await artifact();await writeFile(path.join(dir,'sqlite-memory.dll'),Buffer.alloc(4096,43));
  expect(()=>sqliteMemoryArtifact(dir)).toThrow('artifact-mismatch');
  const loadExtension=vi.fn();const db={loadExtension} as unknown as Database.Database;
  expect(createPrivateWorkerMemoryReader({enabled:true,extensionDirectory:dir})(db).status).toBe('sqlite-diagnostic-failed');
  expect(loadExtension).not.toHaveBeenCalled();
});
