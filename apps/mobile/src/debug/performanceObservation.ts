import { requireOptionalNativeModule } from 'expo-modules-core';
import { AppState, Platform } from 'react-native';
import type { PerformanceObservation, PerformanceObservationSink, PerformanceMeasurement, PerformanceCapabilityId } from '@cindy/maker-shared/performance-observation';
import { collectionEnabled, collectionMeasurement, createPerformanceSdk, resolveCollectionPolicy, type CollectionOverrides, type EffectiveCollectionPolicy } from '@cindy/maker-shared/performance-sdk';
import { performanceCatalog } from '@cindy/maker-shared/performance-catalog';

interface NativeSnapshot { processInstanceId?: string; buildId?: string; residentBytes?: number; pssBytes?: number; nativeHeapBytes?: number; javaHeapBytes?: number;
  threads?: number; frames?: number; maxFrameIntervalMs?: number; refreshHz?: number; memoryWarnings?: number;
  lastExitReason?: number; lastExitUnixMs?: number; }
interface NativeObserver { start(): void; stop(): void; snapshot(): Promise<NativeSnapshot>; frameSnapshot?(): Promise<NativeSnapshot>; }
const native = requireOptionalNativeModule<NativeObserver>('CindyPerformanceObservation');
let page = 'root';
let pageSink: ((phase: string) => void) | undefined;
/** Expo route templates only; never pathname parameters, titles or message content. */
export function notePerformancePage(segments: readonly string[]): void {
  pageSink?.('page-leave');
  page = segments.map(s => /^[\w()[\]-]+$/.test(s) ? s : '[route]').join('/') || 'root';
  pageSink?.('page-enter');
}
export function mobileMeasurements(snapshot: NativeSnapshot | null, intervalMs: number, lagMs: number): PerformanceMeasurement[] {
  const result: PerformanceMeasurement[] = [
    {name:'jsTimerGap',value:Math.max(0,lagMs),unit:'ms',status:'collected',intervalMs},
    {name:'sampleInterval',value:intervalMs,unit:'ms',status:'collected'},
  ];
  for (const [name,unit] of Object.entries({residentBytes:'bytes',pssBytes:'bytes',nativeHeapBytes:'bytes',javaHeapBytes:'bytes',threads:'count',frames:'count',maxFrameIntervalMs:'ms',refreshHz:'hz',memoryWarnings:'count'})) {
    const value=snapshot?.[name as keyof NativeSnapshot];
    result.push(collectionMeasurement(name,typeof value==='number'?value:null,unit as PerformanceMeasurement['unit'],
      {invalidStatus:'unsupported',missingReason:snapshot?'platform-api-unavailable':'native-module-unavailable'}));
  }
  result.push({name:'jsHeapBytes',value:null,unit:'bytes',status:'unsupported',missingReason:'Hermes portable heap API unavailable'});
  return result;
}
/** Called only while existing local diagnostics is enabled. Observer work is bounded and no network is used. */
export function startMobilePerformanceObservation(sink: PerformanceObservationSink, options: {
  host?: CollectionOverrides; environment?: Record<string,string|undefined>; onPolicy?(policy: EffectiveCollectionPolicy): void;
} = {}): () => void {
  // Invocation itself is behind the existing diagnostics opt-in. Defaults remain off
  // outside that explicit host enable; environment0 still wins over the host opt-in.
  const policy=resolveCollectionPolicy({defaultEnabled:false,host:{enabled:true,...options.host},environment:options.environment});
  if(!policy.enabled)return ()=>{};
  try{options.onPolicy?.(policy);}catch{ /* No observer callback changes lifecycle. */ }
  const sdk=createPerformanceSdk({catalog:performanceCatalog,policy,sink});
  const resourceEnabled=collectionEnabled(policy,{capability:'D13',module:'mobile.resources'});
  const instance='mobile-js-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2);
  const anchor={unixMs:Date.now(),monotonicMs:performance.now(),uncertaintyMs:null};
  let last=performance.now(),sequence=0,busy=false,stopped=false;
  const emit=(eventName:string,measurements:PerformanceMeasurement[]=[],attrs:PerformanceObservation['attributes']={},capability:PerformanceCapabilityId='D13')=>{
    sdk.emit(eventName,()=>({schemaVersion:'collection-v1',eventName,capability,source:'mobile',processInstanceId:instance,
      processRole:'mobile-js',clockDomain:instance,sequenceScope:instance,monotonicMs:performance.now(),wallClockAnchor:anchor,sequence:++sequence,
      platform:Platform.OS,route:page,measurements,attributes:{appState:AppState.currentState??null,...attrs},quality:{status:'collected',tier:'real-path'}}));
  };
  try {if(resourceEnabled)native?.start();}catch{}
  pageSink=phase=>emit(phase);emit('observer-start',[],{nativeAvailable:!!native});
  const listener=AppState.addEventListener('change',state=>{emit('app-lifecycle',[],{state});last=performance.now();try{if(resourceEnabled){if(state==='active')native?.start();else native?.stop();}}catch{}});
  const timer=resourceEnabled?setInterval(async()=>{
    const now=performance.now(),interval=now-last;last=now;
    if(AppState.currentState!=='active' || stopped)return;
    if(busy){emit('mobile.sample-skipped',[{name:'dropped',value:1,unit:'count',status:'collected'}],{reason:'native-snapshot-pending'},'D15');return;}
    busy=true;const started=performance.now();
    try {
      let snapshot:NativeSnapshot|null=null;
      try {snapshot=native?await native.snapshot():null;}catch{}
      try {if(native?.frameSnapshot)snapshot={...snapshot,...await native.frameSnapshot()};}catch{}
      if(stopped)return;
      emit('mobile-sample',mobileMeasurements(snapshot,interval,interval-1000),{
        nativeProcessInstanceId:snapshot?.processInstanceId??null,lastExitReason:snapshot?.lastExitReason??null,
        nativeBuildId:snapshot?.buildId??null,nativePackageIncluded:!!snapshot,
        lastExitUnixMs:snapshot?.lastExitUnixMs??null,exitMissingReason:snapshot?.lastExitReason===undefined?'platform-exit-history-unavailable':null,
        observerWallMs:performance.now()-started});
      emit('mobile.observer-cost',[
        {name:'observerWork',value:performance.now()-started,unit:'ms',status:'collected'},
        {name:'observerCpu',value:null,unit:'us',status:'unsupported',missingReason:'per-observer-cpu-api-unavailable'},
      ],{scope:'native-snapshot-and-envelope; excludes disk flush'},'D15');
    }finally{busy=false;}
  },1000):undefined;
  return ()=>{stopped=true;if(timer!==undefined)clearInterval(timer);listener.remove();pageSink=undefined;emit('observer-stop');try{if(resourceEnabled)native?.stop();}catch{}};
}
