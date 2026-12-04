import { readFile, lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { validatePerformanceObservation, type PerformanceObservation, type PerformanceObservationSink } from '@cindy/maker-shared/performance-observation';
import { captureCollectionScope, setCollectionScope, type CollectionScope } from './collection-context';
export interface CollectionWindow {
  scope: CollectionScope; source: string; destination?: string;
  retention?: CollectionRetention;
  uiSurfaceLocations?: readonly 'quota-tray'[];
}
export interface CollectionRetention { maxBytes: number; slots: number }
export function collectionParticipantCoverage(mainId:number|null,mainEverReady:boolean,windowIds:readonly number[],participantIds:readonly number[]) {
  return {mainRequired:true,mainReady:mainEverReady&&(mainId===null||participantIds.includes(mainId)),
    participantCount:participantIds.length,unregisteredWindows:windowIds.filter(id=>!participantIds.includes(id)).length,
    unregisteredReason:'collection-observer-not-registered' as const};
}
/** Suite-only bounded override; invalid values reject the request, never clamp. */
export function parseCollectionRetention(value: unknown, sceneId?: string): CollectionRetention | undefined {
  if(value===undefined)return;
  if(!value || typeof value!=='object' || Array.isArray(value))throw Error('invalid-collection-retention');
  const input=value as Record<string,unknown>;
  if(Object.keys(input).some(key=>key!=='maxBytes'&&key!=='slots') ||
    !Number.isInteger(input.maxBytes)||!Number.isInteger(input.slots))throw Error('invalid-collection-retention');
  const maxBytes=input.maxBytes as number,slots=input.slots as number;
  const segmentLimit=sceneId==='package-history'?8:4;
  const toolWindow = sceneId === 'tool-result-restore' || sceneId === 'codex-native-stdio';
  const windowLimit=sceneId==='package-history'?96:toolWindow?64:32;
  if(maxBytes<256*1024||maxBytes>segmentLimit*1024*1024||slots<2||slots>16||maxBytes*slots>windowLimit*1024*1024)throw Error('invalid-collection-retention');
  return {maxBytes,slots};
}
/** Startup has no renderer control message; its host-owned request is beside export. */
export async function startupCollectionRetention(destination: string | undefined, baseline: CollectionScope): Promise<CollectionRetention | undefined> {
  if(!destination)return;
  const directory=path.dirname(destination),requestFile=path.join(directory,'request.json');
  try {
    for(const part of [directory,requestFile])if((await lstat(part)).isSymbolicLink())throw Error('invalid-collection-request');
    if(path.resolve(await realpath(directory))!==path.resolve(directory))throw Error('invalid-collection-request');
    const bytes=await readFile(requestFile);if(bytes.length>4096)throw Error('invalid-collection-request');
    const request=JSON.parse(bytes.toString('utf8'));
    if(!baseline.runId||!baseline.buildId||request.runId!==baseline.runId||request.buildId!==baseline.buildId||request.scenarioId!==baseline.scenarioId)throw Error('invalid-collection-request');
    return parseCollectionRetention(request.retention,baseline.scenarioId);
  }catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
}
/** Suite-owned paths only. A renderer supplies an opaque registered window ID. */
export async function authorizeCollectionWindow(root: string | undefined, windowId: unknown, baseline: CollectionScope): Promise<CollectionWindow | undefined> {
  if (!root || typeof windowId!=='string' || !/^[A-Za-z0-9_-]{1,80}$/.test(windowId)) return;
  const base=path.join(root,'windows'), directory=path.join(base,windowId);
  try {
    // Reject junction/symlink redirection as well as traversal. Never resolve a renderer path.
    for(const part of [base,directory,path.join(directory,'request.json')])if((await lstat(part)).isSymbolicLink())return;
    if(path.resolve(await realpath(directory))!==path.resolve(directory))return;
    const bytes=await readFile(path.join(directory,'request.json'));if(bytes.length>4096)return;
    const request=JSON.parse(bytes.toString('utf8'));
    if(!baseline.runId || !baseline.buildId || request.runId!==baseline.runId || request.buildId!==baseline.buildId
      || typeof request.scenarioId!=='string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(request.scenarioId))return;
    if(request.uiSurfaceLocations!==undefined && (!Array.isArray(request.uiSurfaceLocations) || request.uiSurfaceLocations.length!==1 || request.uiSurfaceLocations[0]!=='quota-tray'))return;
    return {scope:{runId:baseline.runId,buildId:baseline.buildId,scenarioId:request.scenarioId,windowId},source:path.join(directory,'source'),destination:path.join(directory,'export'),retention:parseCollectionRetention(request.retention,request.scenarioId),...(request.uiSurfaceLocations?{uiSurfaceLocations:['quota-tray'] as const}:{})};
  }catch{return;}
}
/** Stable sink survives freezes. Late operations keep origin scope, never mutate old files. */
export function createCollectionWindowRouter() {
  let target: PerformanceObservationSink | undefined;
  let captureWindowId='startup'; let bufferedDropped=0;
  // Preserve the old worst-case 256 x 16 KiB payload bound while allowing
  // compact startup/DB bursts during fsync/export/new-writer setup.
  let pendingBytes=0;const maxPendingBytes=4*1024*1024,maxPendingRecords=4096;
  const pending: Array<{event:PerformanceObservation;scope:CollectionScope}>=[];
  const operations=new Map<string, CollectionScope>();
  const knownScopes=new Map<string,CollectionScope>();
  const deliver=(event:PerformanceObservation,scope:CollectionScope)=>{
    const scoped={...event,runId:scope.runId,scenarioId:scope.scenarioId,buildId:scope.buildId,
      attributes:{...event.attributes,operationWindowId:scope.windowId}};
    if(!target){const bytes=Buffer.byteLength(JSON.stringify(scoped));
      if(pending.length<maxPendingRecords&&pendingBytes+bytes<=maxPendingBytes){pending.push({event:scoped,scope});pendingBytes+=bytes;}else bufferedDropped++;return;}
    target({...scoped,attributes:{...scoped.attributes,captureWindowId,lateFromWindow:scope.windowId!==captureWindowId}});
  };
  const route=(event:PerformanceObservation) => {
    if(validatePerformanceObservation(event).length || Buffer.byteLength(JSON.stringify(event))>16_384){bufferedDropped++;return;}
    const requested=event.attributes?.operationWindowId ?? event.attributes?.windowId;
    const explicit=requested==='unattributed'||event.attributes?.windowId===null?{runId:event.runId,scenarioId:event.scenarioId,buildId:event.buildId,windowId:'unattributed'}:typeof requested==='string'?knownScopes.get(requested):undefined;
    let scope=event.operationId?operations.get(event.operationId):undefined;
    scope ??= explicit ?? captureCollectionScope();
    if(event.operationId && !operations.has(event.operationId)){
      operations.set(event.operationId,scope);
      if(operations.size>8192)operations.delete(operations.keys().next().value!);
    }
    deliver(event,scope);
  };
  return {emit:route as PerformanceObservationSink,
    attach(scope:CollectionScope,sink:PerformanceObservationSink){captureWindowId=scope.windowId;knownScopes.set(scope.windowId,scope);setCollectionScope(scope);target=sink;const buffered=pending.splice(0);pendingBytes=0;for(const {event,scope:origin} of buffered)deliver(event,origin);},
    pendingSnapshot(){return pending.map(({event,scope})=>({...event,runId:scope.runId,scenarioId:scope.scenarioId,buildId:scope.buildId,attributes:{...event.attributes,operationWindowId:scope.windowId,captureWindowId:'emergency-tail'}}));},
    detach(){target=undefined;},stats:()=>({buffered:pending.length,bufferedDropped}),
    scope(windowId:unknown){return typeof windowId==='string'?knownScopes.get(windowId):undefined;},
  };
}
