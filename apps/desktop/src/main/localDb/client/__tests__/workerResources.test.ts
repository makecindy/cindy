import { afterEach, expect, it, vi } from 'vitest';
import type { EventEmitter } from 'node:events';
import { WorkerThreadTransport } from '../WorkerThreadTransport';
import { createDbClient } from '../DbClient';
import { unknownWorkerResources, type WorkerResourceObservation } from '../workerResources';
// Unit tier: real transport/client public entry, controlled optional Node Worker APIs.
// Gap: prior RPC tests did not cover diagnostic identity after thread exit/restart, failed capabilities or privacy.
// Minimal race: keep a getter pending, replace/close its Worker, then deliver the old numeric result.
const state = vi.hoisted(() => ({ sentOps: [] as string[], workers: [] as Array<EventEmitter & { threadId: number; cpuUsage?: () => Promise<{user:number;system:number}>; getHeapStatistics?: () => Promise<{used_heap_size:number;total_heap_size:number}> }> }));
vi.mock('node:worker_threads', async () => {
 const {EventEmitter}=await import('node:events');
 return {Worker:class extends EventEmitter {
  threadId=state.workers.length+1;
  cpuUsage=async()=>({user:100,system:50});
  getHeapStatistics=async()=>({used_heap_size:1000,total_heap_size:2000});
  constructor(){super();state.workers.push(this);}
  postMessage(req:{id:number;op:string}){state.sentOps.push(req.op);queueMicrotask(()=>this.emit('message',{id:req.id,ok:true,result:undefined}));}
  async terminate(){this.threadId=-1;this.emit('exit',0);return 0;}
 }};
});
vi.mock('../../index.js',()=>({ensureReady:vi.fn(),getDrizzle:vi.fn(),getRawDb:vi.fn()}));
vi.mock('../../../logger.js',()=>({createLogger:()=>({info(){},warn(){},error(){},debug(){}})}));
afterEach(()=>{state.workers.length=0;state.sentOps.length=0;vi.useRealTimers();});
it('reads actual Worker API-shaped numbers with no owner/database payload',async()=>{
 const t=new WorkerThreadTransport({useInlineWorker:true});
 try{const o=await t.sampleWorkerResources();expect(o.isCurrent()).toBe(true);expect(o.data).toMatchObject({threadId:1,cpuUserMicros:100,cpuSystemMicros:50,heapUsedBytes:1000,workingSetBytes:null,cpuAttribution:'observed-thread-including-sampling'});expect(state.sentOps).toEqual([]);state.workers[0].threadId=99;expect(o.isCurrent()).toBe(false);}
 finally{await t.close();}
});
it('preserves unsupported and failing fields as null without failing DB client',async()=>{
 const t=new WorkerThreadTransport({useInlineWorker:true});
 state.workers[0].cpuUsage=undefined;state.workers[0].getHeapStatistics=async()=>{throw Error('PRIVATE_PATH_SQL');};
 try{const o=await t.sampleWorkerResources();expect(o.data).toMatchObject({status:'unknown',cpuState:'unsupported',heapState:'failed',cpuUserMicros:null,heapUsedBytes:null});expect(JSON.stringify(o.data)).not.toContain('PRIVATE');}
 finally{await t.close();}
});
it('drops pending metrics after a thread exits',async()=>{
 let complete!:(v:{user:number;system:number})=>void;
 const t=new WorkerThreadTransport({useInlineWorker:true});state.workers[0].cpuUsage=()=>new Promise(r=>{complete=r;});
 const reading=t.sampleWorkerResources();await Promise.resolve();await t.close();complete({user:100,system:0});
 const o=await reading;expect(o.isCurrent()).toBe(false);expect(o.data).toMatchObject({reason:'stale',threadId:null,cpuUserMicros:null});
});
it('rejects old transport after DbClient automatically restarts Worker',async()=>{
 let complete!:(v:{user:number;system:number})=>void;const c=await createDbClient({useInlineWorker:true});
 state.workers[0].cpuUsage=()=>new Promise(r=>{complete=r;});const reading=c.sampleWorkerResources!();await Promise.resolve();
 state.workers[0].emit('exit',1);expect(state.workers.length).toBe(2);complete({user:100,system:0});
 const old=await reading;expect(old.isCurrent()).toBe(false);expect(old.data.cpuUserMicros).toBeNull();
 const fresh=await c.sampleWorkerResources!();expect(fresh.isCurrent()).toBe(true);expect(fresh.data.threadId).toBe(2);await c.dispose();
});
it('bounds stalled optional APIs without blocking business RPCs',async()=>{
 vi.useFakeTimers();const t=new WorkerThreadTransport({useInlineWorker:true});state.workers[0].cpuUsage=()=>new Promise(()=>{});
 const reading=t.sampleWorkerResources();await vi.advanceTimersByTimeAsync(201);const o=await reading;
 expect(o.data).toMatchObject({cpuState:'timeout',cpuUserMicros:null,heapState:'available'});await expect(t.send('query',{sql:'not-logged'})).resolves.toBeUndefined();await t.close();
});
it('retains the measured sampler cost when DbClient rejects a replaced transport receipt', async () => {
  let finish!: (value: WorkerResourceObservation) => void;
  const c = await createDbClient({ useInlineWorker: true });
  const spy = vi.spyOn(WorkerThreadTransport.prototype, 'sampleWorkerResources').mockImplementationOnce(() =>
    new Promise<WorkerResourceObservation>(resolve => { finish = resolve; }));
  try {
    const reading = c.sampleWorkerResources!();
    state.workers[0].emit('exit', 1);
    finish({ data: unknownWorkerResources('stale', 37.5), isCurrent: () => false });
    const observation = await reading;
    expect(observation.isCurrent()).toBe(false);
    expect(observation.data).toMatchObject({ reason: 'stale', samplingWallMs: 37.5, threadId: null, cpuUserMicros: null });
  } finally { spy.mockRestore(); await c.dispose(); }
});
