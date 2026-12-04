import { resolveCollectionPolicy, collectionEnabled as policyEnabled, type EffectiveCollectionPolicy } from '@cindy/maker-shared/performance-sdk';
import { PERFORMANCE_COLLECTION_CHANNEL, PERFORMANCE_COLLECTION_CONTROL_CHANNEL, type PerformanceTraceAPI } from '../shared/performanceTrace';
type BridgeAPI=Pick<PerformanceTraceAPI,'collectionPolicy'|'collection'|'onCollectionState'|'onCollectionFlush'|'collectionWindowId'|'switchCollectionWindow'|'markCollectionWindowBoundary'|'freezeCollection'|'quotaTraySurface'>;
interface CollectionIpc { on(channel:string,listener:(event:unknown,...args:unknown[])=>void):unknown; send(channel:string,...args:unknown[]):void; invoke(channel:string,...args:unknown[]):Promise<unknown> }
/** Production preload bridge: a switch barrier flushes without disabling the observer. */
export function createCollectionPreloadBridge(ipc:CollectionIpc):{enabled:(capability?:import('@cindy/maker-shared/performance-observation').PerformanceCapabilityId,module?:string)=>boolean;api:BridgeAPI}{
  let enabled=false,windowId:string|undefined;
  let policy=resolveCollectionPolicy({defaultEnabled:true});
  const states=new Set<(enabled:boolean)=>void>(),flushes=new Set<()=>void>();
  const ready=()=>{if(enabled&&states.size)ipc.send(PERFORMANCE_COLLECTION_CONTROL_CHANNEL,{type:'collection-ready'});};
  ipc.on(PERFORMANCE_COLLECTION_CHANNEL,(_event,state,token,id,mode,nextPolicy)=>{
    if(typeof state!=='boolean')return;
    let drained=true;
    if(nextPolicy && typeof nextPolicy==='object')policy=nextPolicy as EffectiveCollectionPolicy;
    // Drain before stop listeners dispose the observer and remove its callback.
    if(mode==='flush'||!state){
      for(const flush of flushes){try{flush();}catch{drained=false;/* Observation must not change business flow. */}}
    }
    if(mode!=='flush'){
      if(state&&typeof id==='string')windowId=id;
      enabled=state;for(const listener of states){try{listener(state);}catch{drained=false;/* Continue other registered listeners. */}}
      if(drained)ready();
    }
    if(drained&&!state&&typeof token==='string')ipc.send(PERFORMANCE_COLLECTION_CONTROL_CHANNEL,token);
  });
  return {enabled:(capability,module='desktop.database')=>enabled&&(capability?policyEnabled(policy,{capability,module}):policy.enabled),api:{
    collectionPolicy:()=>policy,
    onCollectionState:listener=>{states.add(listener);listener(enabled);ready();return()=>{states.delete(listener);};},
    onCollectionFlush:listener=>{flushes.add(listener);return()=>{flushes.delete(listener);};},
    collection:events=>ipc.send(PERFORMANCE_COLLECTION_CHANNEL,events),collectionWindowId:()=>windowId,
    quotaTraySurface:windowId=>ipc.invoke(PERFORMANCE_COLLECTION_CONTROL_CHANNEL,{command:'quota-tray-surface',windowId}) as ReturnType<NonNullable<PerformanceTraceAPI['quotaTraySurface']>>,
    switchCollectionWindow:windowId=>ipc.invoke(PERFORMANCE_COLLECTION_CONTROL_CHANNEL,{command:'switch',windowId}) as ReturnType<NonNullable<PerformanceTraceAPI['switchCollectionWindow']>>,
    markCollectionWindowBoundary:windowId=>ipc.invoke(PERFORMANCE_COLLECTION_CONTROL_CHANNEL,{command:'boundary',windowId}) as ReturnType<NonNullable<PerformanceTraceAPI['markCollectionWindowBoundary']>>,
    freezeCollection:()=>ipc.invoke(PERFORMANCE_COLLECTION_CONTROL_CHANNEL,{command:'freeze'}) as ReturnType<NonNullable<PerformanceTraceAPI['freezeCollection']>>,
  }};
}
