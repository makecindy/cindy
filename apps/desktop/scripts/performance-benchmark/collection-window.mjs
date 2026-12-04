import path from 'node:path';
import {createHash} from 'node:crypto';
import {verifyPhysicalCollectionReceipt} from './collection-handoff.mjs';
import {validateCollectionRetention} from './real-usage/workload-config.mjs';
import {readFile,mkdir,writeFile,realpath} from 'node:fs/promises';
import {currentDelivery} from './suite-deliveries.mjs';

/** Authorize a host-derived window before calling trusted preload. Never send paths to renderer. */
export async function prepareCollectionWindow({launchFile,sceneId,runId,buildId,uiSurfaceLocations},call=currentDelivery()){
  if(!call)throw Error('Collection window requires a registered suite delivery');
  if(uiSurfaceLocations!==undefined&&(!Array.isArray(uiSurfaceLocations)||uiSurfaceLocations.length!==1||uiSurfaceLocations[0]!=='quota-tray'))throw Error('Invalid read-only surface grant');
  const launch=JSON.parse(await readFile(launchFile,'utf8'));
  if(!launch.collectionDeliveryDirectory)throw Error('Candidate launch has no collection window capability');
  const runtime=path.dirname(launch.collectionDeliveryDirectory),staging=path.join(call.root,'.collection-staging');
  const parent=path.relative(staging,runtime);
  if(!parent||parent.includes(path.sep)||parent==='..'||path.isAbsolute(parent)||await realpath(runtime)!==path.resolve(runtime))throw Error('Runtime outside suite-owned staging');
  const startup=JSON.parse(await readFile(path.join(runtime,'request.json'),'utf8'));
  if(startup.runId!==runId||startup.buildId!==buildId)throw Error('Runtime window run/build mismatch');
  const receipt=path.join(call.root,'delivery-calls',createHash('sha256').update(runId).digest('hex'),parent,'files','collection-request.json');
  const registered=await readFile(receipt,'utf8').then(JSON.parse).catch(error=>{
    if(error.code!=='ENOENT' || startup.effectiveConfig)throw error;
    return null;
  });
  if(startup.effectiveConfig || registered?.effectiveConfig){
    if(sceneId!==call.sceneId || runId!==call.runId || parent!==startup.launchCallId)
      throw Error('Physical capture window belongs to a different delivery');
    if(!startup.deliveryRequestFile || path.resolve(startup.deliveryRequestFile)!==path.resolve(receipt))throw Error('Physical startup receipt outside launch');
    verifyPhysicalCollectionReceipt(startup,sceneId,registered);
  }
  const windowId=call.id,directory=path.join(runtime,'windows',windowId);
  const retention=startup.retentionByScene
    ? validateCollectionRetention(startup.retentionByScene[sceneId]??startup.defaultRetention??undefined,sceneId)
    : startup.retention;
  const request={...(startup.effectiveConfig?{effectiveConfig:startup.effectiveConfig}:{}),...(uiSurfaceLocations?{uiSurfaceLocations}:{}),rendererHeapProbeRequested:startup.rendererHeapProbeRequested===true,runId,scenarioId:sceneId,buildId,windowId,launchCallId:call.id,parentLaunchCallId:startup.launchCallId,required:startup.collectionPolicy?.enabled!==false,collectionPolicy:startup.collectionPolicy,...(retention?{retention}:{}),
    stagingId:path.posix.join(parent,'windows',windowId)};
  const bytes=JSON.stringify(request);
  if(startup.effectiveConfig && Buffer.byteLength(bytes)>4096)throw Error('Physical capture window request exceeds SDK 4096-byte limit');
  await mkdir(directory,{recursive:true});await writeFile(path.join(directory,'request.json'),bytes,{flag:'wx'});
  await writeFile(path.join(call.dir,'collection-window-request.json'),bytes,{flag:'wx'});
  return request;
}
export async function withCollectionWindow({page,launchFile,sceneId,runId,buildId,save=()=>{},uiSurfaceLocations},action){
  const request=await prepareCollectionWindow({launchFile,sceneId,runId,buildId,uiSurfaceLocations});
  if(request.collectionPolicy?.enabled===false){await save('collection-window-disabled',{request,status:'disabled',reason:'effective-collection-policy'});return action({beforeClose:async()=>{}});}
  const supported=await page.evaluate(()=>typeof window.electronAPI?.performanceTrace?.switchCollectionWindow==='function');
  if(!supported)throw Error('Candidate lacks trusted collection window API; rebuild required');
  const switched=await page.evaluate(id=>window.electronAPI.performanceTrace.switchCollectionWindow(id),request.windowId);
  await save('collection-window-start',{request,receipt:switched});
  if(!switched?.switched||switched.windowId!==request.windowId)throw Error('Runtime refused authorized collection window');
  let boundary;
  const markBoundary=(boundaryReason='action-completed')=>boundary??=(async()=>{
    // Keep capture alive during inter-scene gaps. The next trusted switch freezes the old
    // window; only runtime shutdown performs final freeze. A's router buffers switch gaps.
    let receipt,boundaryError;
    try{receipt=await page.evaluate(id=>typeof window.electronAPI.performanceTrace.markCollectionWindowBoundary==='function'
      ?window.electronAPI.performanceTrace.markCollectionWindowBoundary(id):{marked:false,missingReason:'boundary-api-unavailable'},request.windowId);
      if(receipt?.marked!==true||receipt.windowId!==request.windowId)throw Error('Runtime boundary receipt missing or mismatched');}
    catch(error){boundaryError=error;}
    await save('collection-window-end',{windowId:request.windowId,receipt,captureContinues:true,boundaryReason,missingReason:boundaryError?.message??null});
    if(boundaryError)throw boundaryError;
  })();
  let failure;
  try{return await action({beforeClose:()=>markBoundary('before-owned-shutdown')});}catch(error){failure=error;throw error;}
  finally{
    try{await markBoundary();}catch(error){if(!failure)throw error;}
  }
}
