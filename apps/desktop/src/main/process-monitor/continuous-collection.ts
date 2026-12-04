import { PerformanceObserver } from 'node:perf_hooks';
import { getHeapStatistics } from 'node:v8';
import { metric, observeCollection, collectionIdentity, collectionEnabled, captureCollectionScope } from '../performance-trace/collection-context';

export interface ResourceMetric {
  pid: number; type: string; creationTime?: number;
  cpu?: { cumulativeCPUUsage?: number; percentCPUUsage?: number };
  memory: { workingSetSize?: number; privateBytes?: number };
}
/** Cumulative CPU is seconds in Electron; report a single-core ratio using measured wall time. */
export function createContinuousResourceCollector(getMetrics: () => ResourceMetric[]) {
  const previous = new Map<number, { start: number | undefined; cpu: number | undefined; at: number }>();
  let lastMainAt: number | undefined;
  let lastScope: ReturnType<typeof captureCollectionScope> | undefined;
  return () => {
    if (!collectionEnabled('D01','desktop.resources')) return;
    const scope = captureCollectionScope();
    const sameWindow = lastScope !== undefined && scope.runId === lastScope.runId
      && scope.buildId === lastScope.buildId && scope.scenarioId === lastScope.scenarioId
      && scope.windowId === lastScope.windowId;
    const start = performance.now();
    const alive = new Set<number>();
    for (const row of getMetrics()) {
      alive.add(row.pid);
      const old = previous.get(row.pid);
      const same = old && row.creationTime !== undefined && old.start === row.creationTime;
      const cumulative = row.cpu?.cumulativeCPUUsage;
      const delta = sameWindow && same && cumulative !== undefined && old.cpu !== undefined ? (cumulative - old.cpu) * 1000 : undefined;
      const interval = sameWindow && same ? start - old.at : undefined;
      const processInstanceId = row.creationTime === undefined ? `${collectionIdentity()}:pid:${row.pid}:unknown` : `${row.pid}:${row.creationTime}`;
      if (!same) observeCollection('process.observed', 'D02', [], { pid: row.pid, startTimeUnixMs: row.creationTime ?? null,
        identityStatus: row.creationTime === undefined ? 'unavailable' : 'collected', pidReused: !!old }, { processInstanceId, processRole: row.type });
      observeCollection('resource.sample', 'D01', [
        metric('workingSet', row.memory.workingSetSize === undefined ? null : row.memory.workingSetSize * 1024, 'bytes'),
        metric('privateCommit', row.memory.privateBytes === undefined ? null : row.memory.privateBytes * 1024, 'bytes'),
        metric('cpuCumulative', cumulative === undefined ? null : cumulative * 1000, 'ms'),
        metric('cpuDelta', delta, 'ms', delta !== undefined && delta < 0 ? 'negative-cpu-delta' : 'first-sample-or-process-generation'),
        metric('cpuWallInterval', interval, 'ms', 'first-sample'),
        metric('cpuPercentOneCore', delta !== undefined && interval && delta >= 0 ? delta / interval * 100 : null, 'percent-one-core', 'delta-unavailable'),
        metric('oilpan', null, 'bytes', 'no-public-electron-oilpan-api'),
      ], { pid: row.pid, startTimeUnixMs: row.creationTime ?? null }, { processInstanceId, processRole: row.type });
      previous.set(row.pid, { start: row.creationTime, cpu: cumulative, at: start });
    }
    for (const [pid, old] of previous) if (!alive.has(pid)) {
      observeCollection('process.no-longer-observed', 'D02', [], { pid, reason: 'absent-from-app-metrics', exitCode: null },
        { processInstanceId: `${pid}:${old.start ?? 'unknown'}` }); previous.delete(pid);
    }
    const mem = process.memoryUsage(); const heap = getHeapStatistics();
    observeCollection('resource.main-js', 'D01', [metric('rss', mem.rss, 'bytes'), metric('jsUsed', mem.heapUsed, 'bytes'),
      metric('jsTotal', mem.heapTotal, 'bytes'), metric('jsAvailable', heap.total_available_size, 'bytes'),
      metric('nativeContexts', heap.number_of_native_contexts, 'count'), metric('detachedContexts', heap.number_of_detached_contexts, 'count'),
      metric('jsLimit', heap.heap_size_limit, 'bytes'), metric('external', mem.external, 'bytes'), metric('arrayBuffer', mem.arrayBuffers, 'bytes'),
      metric('nativeMalloc', heap.malloced_memory, 'bytes'), metric('systemCommit', null, 'bytes', 'no-portable-node-commit-api'),
      metric('actualInterval', sameWindow && lastMainAt !== undefined ? start - lastMainAt : null, 'ms', 'first-sample'),
      metric('collectorSampleCost', performance.now() - start, 'ms')], { pid: process.pid });
    lastMainAt = start;
    lastScope = scope;
  };
}
export type ContinuousResourceCollection = (() => void) & { sample: () => void };
export function startContinuousResourceCollection(getMetrics: () => ResourceMetric[], intervalMs = 30_000): ContinuousResourceCollection {
  if (!collectionEnabled()) return Object.assign(() => {}, { sample: () => {} });
  const stops:Array<()=>void>=[];
  let stopped=false;
  let sampleResources=()=>{};
  if (collectionEnabled('D01','desktop.resources')) {
    const sample=createContinuousResourceCollector(getMetrics);
    const safeSample=()=>{if(stopped)return;try{sample();}catch{observeCollection('resource.sample-failed','D01',[metric('sample',null,'count','api-failed')]);}};
    sampleResources=safeSample;
    safeSample();const timer=setInterval(safeSample,intervalMs);timer.unref();
    stops.push(()=>clearInterval(timer));
  }
  if (collectionEnabled('D03','desktop.main-loop')) {
    let due=performance.now()+1000;
    const heartbeat=setInterval(()=>{const now=performance.now();observeCollection('main.event-loop','D03',[metric('delay',Math.max(0,now-due),'ms')]);due=now+1000;},1000);heartbeat.unref();
    const gc=new PerformanceObserver(list=>{for(const entry of list.getEntries()){
      const detail=(entry as PerformanceEntry & {detail?:{kind?:number;flags?:number}}).detail;
      observeCollection('main.gc','D03',[metric('pause',entry.duration,'ms')],{phase:detail?.kind??null,flags:detail?.flags??null,injected:false},{monotonicMs:entry.startTime});
    }});gc.observe({entryTypes:['gc']});
    stops.push(()=>{clearInterval(heartbeat);gc.disconnect();});
  }
  // The host samples before sealing the active writer. Disposal only stops
  // producers: it must not create a second terminal sample or a detached tail.
  return Object.assign(()=>{if(stopped)return;stopped=true;for(const stop of stops)stop();},{sample:()=>sampleResources()});
}
