import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, readFile, realpath, writeFile, readdir } from 'node:fs/promises';
import { createReadStream, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { currentDelivery, readDeliveries, withDelivery, publishFile } from './suite-deliveries.mjs';
import { collectionLines } from './collection-lines.mjs';
import { validateCollectionRetention } from './real-usage/workload-config.mjs';
import { physicalCollectionConfig, policySwitches, resolveLaunchPolicy } from './physical-collection-config.mjs';
import { scenes } from './suite-scenes.mjs';

const configuration = new AsyncLocalStorage();
/** Suite-owned defaults survive nested UI deliveries; never mutate process environment. */
export function withCollectionConfiguration({out,runId,collectionConfig,collectionConfigByScene,collectionRetention,collectionRetentionByScene,collectionEnabled},callback) {
  const root=path.resolve(out), prior=configuration.getStore();
  if(prior?.defaults.effectiveConfig && prior.root===root && prior.runId===runId){
    checkPhysicalSettings(prior.defaults.effectiveConfig,{collectionConfig,collectionConfigByScene,collectionEnabled,collectionRetention,collectionRetentionByScene});
    return callback();
  }
  const defaults=structuredClone({collectionConfig,collectionRetention:validateCollectionRetention(collectionRetention),collectionEnabled});
  for(const map of [collectionRetentionByScene,collectionConfigByScene])
    for(const id of Object.keys(map??{}))if(!scenes.some(s=>s.id===id))throw Error('Unknown physical collection scene '+id);
  if(collectionConfigByScene)defaults.collectionConfigByScene=structuredClone(collectionConfigByScene);
  if(collectionRetentionByScene){
    defaults.collectionRetentionByScene=Object.fromEntries(Object.entries(collectionRetentionByScene).map(([scene,value])=>{
      return [scene,validateCollectionRetention(value,scene)];
    }));
  }
  return configuration.run({root,runId,defaults},callback);
}

export function collectionConfigurationForRun(out,runId) {
  const active=configuration.getStore();
  if(!active || !out || !runId || active.root!==path.resolve(out) || active.runId!==runId)return {};
  return structuredClone(active.defaults);
}

function checkPhysicalSettings(config,subject) {
  const retention=validateCollectionRetention(config.retention,config.sceneId);
  for(const value of [subject.collectionRetention,subject.collectionRetentionByScene?.[config.sceneId]])
    if(value!==undefined && !isDeepStrictEqual(validateCollectionRetention(value,config.sceneId),retention))
      throw Error('Retention conflicts with frozen physical scene '+config.sceneId);
  for(const value of [subject.collectionConfig,subject.collectionConfigByScene?.[config.sceneId]]){
    const policy=resolveLaunchPolicy({collectionConfig:value??policySwitches(config.collectionPolicy),
      collectionEnabled:subject.collectionEnabled??!config.collectionPolicy.absoluteOff});
    if(!isDeepStrictEqual(policy,config.collectionPolicy))throw Error('Collection policy conflicts with frozen physical scene '+config.sceneId);
  }
  if(subject.effectiveConfig && !isDeepStrictEqual(config,subject.effectiveConfig))
    throw Error('Collection settings conflict with frozen physical scene '+config.sceneId);
}

export function withPhysicalCollectionConfiguration(ctx,callback) {
  const config=ctx.effectiveConfig;
  const root=path.resolve(ctx.out);
  const prior=configuration.getStore();
  const defaults=prior?.runId===ctx.runId && prior.root===root ? prior.defaults : {};
  // Explicit outer overrides for this owner must match its frozen contract.
  // The preflight has already resolved inherited programmatic overrides.
  if(defaults.effectiveConfig)checkPhysicalSettings(config,defaults);
  else{
    const baseline=physicalCollectionConfig(config.sceneId,{},defaults);
    if((defaults.collectionRetentionByScene?.[config.sceneId] && !isDeepStrictEqual(config.retention,baseline.retention)) ||
        (defaults.collectionConfigByScene?.[config.sceneId] && !isDeepStrictEqual(config.collectionPolicy,baseline.collectionPolicy)))
      throw Error('Wrapper conflicts with frozen physical scene '+config.sceneId);
  }
  checkPhysicalSettings(config,ctx);
  return configuration.run({root,runId:ctx.runId,defaults:{...defaults,
    collectionConfig:policySwitches(config.collectionPolicy),collectionConfigByScene:undefined,
    collectionEnabled:!config.collectionPolicy.absoluteOff,
    collectionRetention:config.retention,collectionRetentionByScene:undefined,
    effectiveConfig:config}},callback);
}

export function verifyPhysicalCollectionReceipt(request,sceneId,registered) {
  if(!request.effectiveConfig && !registered?.effectiveConfig)return;
  const config=request.effectiveConfig;
  if(!config || !registered || config.sceneId!==sceneId || request.scenarioId!==sceneId ||
      !isDeepStrictEqual(registered,request) || !isDeepStrictEqual(request.collectionPolicy,config.collectionPolicy) ||
      !isDeepStrictEqual(request.retention,validateCollectionRetention(config.retention,sceneId)))
    throw Error('Physical collection receipt does not match its authorized scene/configuration');
}

// Only suite-owned delivery directories cross into the candidate environment.
export function collectionEnvironment(ctx, sceneId, call=currentDelivery()) {
  const scoped=configuration.getStore();
  if(call&&scoped?.runId===call.runId&&scoped.root===path.resolve(call.root)){
    if(scoped.defaults.effectiveConfig){
      if((sceneId??call.sceneId)!==scoped.defaults.effectiveConfig.sceneId || call.sceneId!==scoped.defaults.effectiveConfig.sceneId)
        throw Error('Nested physical collection scene mismatch');
      if(ctx.runId!==undefined && ctx.runId!==call.runId)throw Error('Nested physical collection run mismatch');
      checkPhysicalSettings(scoped.defaults.effectiveConfig,ctx);
      ctx={...ctx,...scoped.defaults};
    }
    ctx={...scoped.defaults,...Object.fromEntries(Object.entries(ctx).filter(([,value])=>value!==undefined))};
  }
  // An independent helper may create its own local delivery ALS before opening the
  // candidate. That local receipt must not replace the inherited suite launch identity.
  const inheritedDirectory=process.env.CINDY_PERFORMANCE_DELIVERY_DIR;
  if(call&&inheritedDirectory&&!ctx.runId){
    const inheritedRoot=path.dirname(path.dirname(path.dirname(inheritedDirectory)));
    if(call.runId!==process.env.CINDY_PERFORMANCE_RUN_ID||path.resolve(call.root)!==path.resolve(inheritedRoot))return collectionEnvironment(ctx,sceneId,null);
  }
  if(!call){
    // ALS does not cross child-process boundaries. Only forward a matching suite-owned request.
    const dir=process.env.CINDY_PERFORMANCE_DELIVERY_DIR;
    if(!dir)return {};
    const requestFile=path.join(path.dirname(dir),'request.json');
    const request=JSON.parse(readFileSync(requestFile,'utf8'));
    if(ctx.candidateBuild?.asarSha256&&ctx.candidateBuild.asarSha256!==request.buildId)throw Error('Inherited candidate build mismatch');
    for(const [field,key] of [['runId','RUN_ID'],['scenarioId','SCENARIO_ID'],['buildId','BUILD_ID']])
      if(request[field]!==process.env['CINDY_PERFORMANCE_'+key])throw Error('Inherited collection identity mismatch');
    const suiteRoot=path.dirname(path.dirname(path.dirname(dir)));
    const expectedReceipt=path.join(suiteRoot,'delivery-calls',createHash('sha256').update(request.runId).digest('hex'),path.basename(path.dirname(dir)),'files','collection-request.json');
    if(request.deliveryRequestFile&&path.resolve(request.deliveryRequestFile)!==expectedReceipt)throw Error('Inherited collection receipt outside launch');
    let registered;
    try{registered=JSON.parse(readFileSync(expectedReceipt,'utf8'));}
    catch(error){if(error.code!=='ENOENT'||request.effectiveConfig||request.deliveryRequestFile)throw error;}
    verifyPhysicalCollectionReceipt(request,sceneId??request.scenarioId,registered);
    if(request.effectiveConfig){
      if(path.basename(path.dirname(dir))!==request.launchCallId || (ctx.runId && ctx.runId!==request.runId) ||
          (ctx.buildId && ctx.buildId!==request.buildId))throw Error('Inherited physical collection identity mismatch');
      checkPhysicalSettings(request.effectiveConfig,ctx);
      if(!isDeepStrictEqual(resolveLaunchPolicy(),request.collectionPolicy))throw Error('Inherited physical collection policy mismatch');
    }
    const heapEnabled=request.rendererHeapProbeRequested===true&&request.collectionPolicy?.enabled!==false&&process.env.CINDY_PERFORMANCE_COLLECTION!=='0';
    if((process.env.CINDY_PERFORMANCE_RENDERER_HEAP_PROBE==='1')!==heapEnabled)throw Error('Inherited heap probe request mismatch');
    if(ctx.collectionRequired&&request.collectionPolicy?.enabled!==false){const bytes=JSON.stringify({...request,required:true});writeFileSync(requestFile,bytes);if(request.deliveryRequestFile)writeFileSync(request.deliveryRequestFile,bytes);}
    const forwarded=Object.fromEntries(['RUN_ID','SCENARIO_ID','BUILD_ID','DELIVERY_DIR','COLLECTION'].map(key=>['CINDY_PERFORMANCE_'+key,process.env['CINDY_PERFORMANCE_'+key]??'1']));
    if(process.env.CINDY_PERFORMANCE_CONFIG)forwarded.CINDY_PERFORMANCE_CONFIG=process.env.CINDY_PERFORMANCE_CONFIG;
    forwarded.CINDY_PERFORMANCE_RENDERER_HEAP_PROBE=heapEnabled?'1':'0';
    if (heapEnabled && request.rendererHeapProbeBeforeDriver === true && request.collectionPolicy?.capabilities?.D01 !== false &&
        request.collectionPolicy?.modules?.['desktop.renderer'] !== false) forwarded.CINDY_PERFORMANCE_RENDERER_HEAP_BEFORE_DRIVER='1';
    forwarded.CINDY_PERFORMANCE_SOURCE_DIR=path.join(path.dirname(dir),'source');return forwarded;
  }
  const directory=path.join(call.root,'.collection-staging',call.id);
  mkdirSync(directory,{recursive:true});
  const legacy=ctx.collectionEnabled===false?'0':process.env.CINDY_PERFORMANCE_COLLECTION??'1';
  const policy=resolveLaunchPolicy(ctx);
  const beforeDriver=ctx.idleLoginHeapOnce===true && process.platform==='win32' &&
    (sceneId??call.sceneId)==='idle-login' &&
    process.env.CINDY_PERFORMANCE_RENDERER_HEAP_PROBE===undefined;
  const rendererHeapProbeRequested=beforeDriver || process.env.CINDY_PERFORMANCE_RENDERER_HEAP_PROBE==='1';
  const scene=sceneId??call.sceneId;
  const retention=ctx.collectionRetentionByScene?.[scene]??ctx.collectionRetention;
  const identity={...(ctx.effectiveConfig?{effectiveConfig:ctx.effectiveConfig}:{}),rendererHeapProbeRequested,...(beforeDriver?{rendererHeapProbeBeforeDriver:true}:{}),runId:ctx.runId??call.runId,scenarioId:sceneId??call.sceneId,buildId:ctx.candidateBuild?.asarSha256??ctx.buildId??'source-development',launchCallId:call.id,required:ctx.collectionRequired===true&&policy.enabled,collectionPolicy:policy,...(retention?{retention:validateCollectionRetention(retention,scene)}:{}),...(ctx.collectionRetentionByScene?{retentionByScene:ctx.collectionRetentionByScene,defaultRetention:ctx.collectionRetention??null}:{}),deliveryRequestFile:path.join(call.dir,'collection-request.json')};
  const bytes=JSON.stringify(identity);
  if(ctx.effectiveConfig && Buffer.byteLength(bytes)>4096)throw Error('Physical startup request exceeds SDK 4096-byte limit');
  writeFileSync(path.join(directory,'request.json'),bytes);
  writeFileSync(identity.deliveryRequestFile,bytes);
  return {CINDY_PERFORMANCE_RUN_ID:identity.runId,
    CINDY_PERFORMANCE_SCENARIO_ID:sceneId??call.sceneId,
    CINDY_PERFORMANCE_BUILD_ID:ctx.candidateBuild?.asarSha256??ctx.buildId??'source-development',
    CINDY_PERFORMANCE_DELIVERY_DIR:path.join(directory,'export'),
    CINDY_PERFORMANCE_SOURCE_DIR:path.join(directory,'source'),
    CINDY_PERFORMANCE_COLLECTION:legacy,
    CINDY_PERFORMANCE_RENDERER_HEAP_PROBE:rendererHeapProbeRequested&&policy.enabled?'1':'0',
    ...(beforeDriver && policy.enabled && policy.capabilities.D01!==false && policy.modules['desktop.renderer']!==false
      ? {CINDY_PERFORMANCE_RENDERER_HEAP_BEFORE_DRIVER:'1'} : {}),
    CINDY_PERFORMANCE_CONFIG:JSON.stringify({enabled:policy.enabled,capabilities:policy.capabilities,modules:policy.modules})};
}
const sha=async (file,signal)=>{signal?.throwIfAborted();const h=createHash('sha256');try{for await(const chunk of createReadStream(file,{signal})){signal?.throwIfAborted();h.update(chunk);}}catch(error){signal?.throwIfAborted();throw error;}signal?.throwIfAborted();return h.digest('hex');};
async function stagingRequests(staging,signal){
  signal?.throwIfAborted();
  const entries=[];
  const dirs=async p=>(await readdir(p,{withFileTypes:true}).catch(e=>{if(e.code==='ENOENT')return [];throw e;})).filter(e=>e.isDirectory()&&!e.isSymbolicLink());
  for(const entry of await dirs(staging)){
    signal?.throwIfAborted();
    entries.push({id:entry.name,directory:path.join(staging,entry.name)});
    for(const window of await dirs(path.join(staging,entry.name,'windows')))entries.push({id:path.posix.join(entry.name,'windows',window.name),directory:path.join(staging,entry.name,'windows',window.name)});
  }
  signal?.throwIfAborted();return entries;
}
async function readStagingRequest(entry,signal){
  signal?.throwIfAborted();const request=JSON.parse(await readFile(path.join(entry.directory,'request.json'),{encoding:'utf8',signal}));signal?.throwIfAborted();
  if(!request.hostGenerated)return request;
  const registration=JSON.parse(await readFile(path.join(entry.directory,'host-request-registration.json'),{encoding:'utf8',signal}));signal?.throwIfAborted();
  if(registration.sourceSha256!==await sha(path.join(entry.directory,'request.json'),signal))throw Error('host-tail-request-changed');
  return registration.request;
}
async function registerHostRecovery(args,staging){
  const delivery=await readDeliveries(args.raw,args.runId,args.raw);
  for(const entry of await stagingRequests(staging)){
    const request=await readFile(path.join(entry.directory,'request.json'),'utf8').then(JSON.parse).catch(()=>null);if(!request)continue;
    if(request.hostGenerated){
      const parts=entry.id.split('/'),parent=path.join(staging,parts[0]);
      const parentRequest=JSON.parse(await readFile(path.join(parent,'request.json'),'utf8'));
      const parentCall=delivery.calls.find(c=>c.callId===parentRequest.launchCallId);
      const parentArtifact=parentCall?.artifacts.find(a=>a.name==='collection-request.json'&&a.status==='registered');
      if(parts.length!==3||parts[1]!=='windows'||!/^tail_[a-f0-9-]{36}$/.test(parts[2])||request.windowId!==parts[2]||request.runId!==args.runId||request.runId!==parentRequest.runId||request.buildId!==parentRequest.buildId||!parentArtifact||parentArtifact.sha256!==await sha(path.join(parent,'request.json')))throw Error('unauthorized-host-tail');
      if(await realpath(entry.directory)!==path.resolve(entry.directory))throw Error('linked-host-tail');
      const marker=path.join(entry.directory,'host-request-registration.json');
      if(await readFile(marker).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e;}))continue;
      let normalized;
      await withDelivery({root:args.raw,runId:args.runId,sceneId:request.scenarioId,kind:'runtime-tail-authorization',explicitScene:true},async call=>{
        normalized={...request,required:true,launchCallId:call.id,parentLaunchCallId:parentRequest.launchCallId,stagingId:entry.id};
        await writeFile(path.join(call.dir,'collection-window-request.json'),JSON.stringify(normalized));
      });
      await writeFile(marker,JSON.stringify({sourceSha256:await sha(path.join(entry.directory,'request.json')),request:normalized}),{flag:'wx'});
    }
    if(!entry.id.includes('/')){
      const stateFile=path.join(entry.directory,'collection-transition-state.json');
      const state=await readFile(stateFile,'utf8').then(JSON.parse).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
      if(!state)continue;if(state.runId!==args.runId||state.buildId!==request.buildId)throw Error('transition-state-identity-mismatch');
      const marker=path.join(entry.directory,'transition-registered.json'),digest=await sha(stateFile);
      const prior=await readFile(marker,'utf8').then(JSON.parse).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
      if(prior){if(prior.sha256!==digest)throw Error('transition-state-changed');continue;}
      await withDelivery({root:args.raw,runId:args.runId,sceneId:request.scenarioId,kind:'runtime-transition',explicitScene:true},async call=>{
        await publishFile(call,entry.directory,stateFile);
        try{await publishFile(call,entry.directory,path.join(entry.directory,'transition-pending.jsonl'));}catch(e){if(e.code!=='ENOENT')throw e;}
        call.issues.push({status:'transition-incomplete',reason:state.failures,bufferedDropped:state.bufferedDropped});
      });
      await writeFile(marker,JSON.stringify({sha256:digest}),{flag:'wx'});
    }
  }
}

/** Consume only frozen, run-scoped registered deliveries. Never walk a live profile. */
export async function collectRuntimeDeliveries({raw,runId,buildId,signal}) {
  signal?.throwIfAborted();const delivery=await readDeliveries(raw,runId,raw,{signal}),windows=[],files=[],partialFiles=[],acceptedCompleteFiles=[],seen=new Set();
  const authorizedScopes=[],canonicalExports=new Map(),duplicateExports=[];
  for(const call of delivery.calls)for(const artifact of call.artifacts.filter(a=>['collection-request.json','collection-window-request.json'].includes(a.name)&&a.status==='registered')){
    signal?.throwIfAborted();
    const r=JSON.parse(await readFile(path.join(raw,artifact.file),'utf8'));
    if(r.runId===runId&&(!buildId||r.buildId===buildId))authorizedScopes.push({runId:r.runId,scenarioId:r.scenarioId,buildId:r.buildId,operationWindowId:r.windowId??'startup'});
  }
  // A driver may retain a byte-identical copy as action evidence. The authorized
  // runtime-freeze call owns its scene; the enclosing driver call does not relabel it.
  const calls=[...delivery.calls].sort((a,b)=>Number(b.kind==='runtime-freeze')-Number(a.kind==='runtime-freeze'));
  for(const call of calls){
    signal?.throwIfAborted();
    if(call.kind==='runtime-transition')for(const artifact of call.artifacts.filter(a=>a.name==='transition-pending.jsonl'&&a.status==='registered')){files.push(artifact.file);partialFiles.push(artifact.file);}
    const exports=call.artifacts.filter(a=>a.name.endsWith('/export-manifest.json'));
    for(const artifact of exports){
      signal?.throwIfAborted();
      const canonical=canonicalExports.get(artifact.sha256);
      if(canonical&&call.kind!=='runtime-freeze'&&artifact.status==='registered'){
        const manifest=JSON.parse(await readFile(path.join(raw,artifact.file),'utf8'));
        const members=manifest.files?.every(item=>call.artifacts.some(a=>a.name===path.posix.join(path.posix.dirname(artifact.name),item.file)&&a.status==='registered'&&a.sha256===item.sha256));
        if(members){duplicateExports.push({file:artifact.file,canonical:canonical.manifest,sha256:artifact.sha256,status:canonical.status,reason:'verified-identical-runtime-export'});continue;}
      }
      const window={callId:call.callId,sceneId:call.sceneId,manifest:artifact.file,status:'missing',missingReason:null,files:[]};windows.push(window);
      try {
        if(artifact.status!=='registered')throw Error('manifest-not-registered');
        const manifest=JSON.parse(await readFile(path.join(raw,artifact.file),'utf8'));
        if(manifest.runId!==runId)throw Error('cross-run-export');
        if(manifest.scenarioId!==call.sceneId)throw Error('cross-scenario-export');
        if(buildId && manifest.buildId!==buildId)throw Error('cross-build-export');
        const partialReasons=[];
        if(manifest.frozen!==true)partialReasons.push('recorder-not-frozen');
        if(manifest.partial===true)partialReasons.push('partial-export');
        if(manifest.rendererDrained===false)partialReasons.push('renderer-not-drained');
        const scopeMatches=s=>authorizedScopes.some(a=>a.runId===manifest.runId&&a.buildId===manifest.buildId&&a.scenarioId===s.scenarioId&&a.operationWindowId===s.operationWindowId&&(!s.runId||s.runId===a.runId)&&(!s.buildId||s.buildId===a.buildId));
        if(manifest.captureWindowId){
          if(!scopeMatches({scenarioId:manifest.scenarioId,operationWindowId:manifest.captureWindowId}))partialReasons.push('unauthorized-capture-window');
          if(!Array.isArray(manifest.eventScopes))partialReasons.push('event-scopes-missing');
          for(const scope of manifest.eventScopes??[])if(!scopeMatches(scope))partialReasons.push('unauthorized-event-scope');
          window.captureWindowId=manifest.captureWindowId;window.eventScopes=manifest.eventScopes??[];
          window.mixedScopes=window.eventScopes.some(s=>s.scenarioId!==manifest.scenarioId||s.operationWindowId!==manifest.captureWindowId);
          window.singleSceneComplete=!window.mixedScopes;
        }
        if(!Array.isArray(manifest.files)||!manifest.files.length)throw Error('empty-export');
        const candidates=[],windowScopeCounts=new Map();
        for(const item of manifest.files){
          signal?.throwIfAborted();
          if(typeof item.file!=='string'||path.basename(item.file)!==item.file)throw Error('unsafe-export-file');
          const name=path.posix.join(path.posix.dirname(artifact.name),item.file);
          const registered=call.artifacts.find(a=>a.name===name);
          if(!registered||registered.status!=='registered'||registered.sha256!==item.sha256){partialReasons.push('export-file-missing-or-hash-mismatch:'+item.file);continue;}
          if(item.partial)partialReasons.push('partial-export-file:'+item.file);
          const file=registered.file,resolved=await realpath(path.join(raw,file));
          if(path.relative(await realpath(raw),resolved).split(path.sep).includes('..'))throw Error('export-outside-run');
          if(await sha(resolved,signal)!==item.sha256){partialReasons.push('export-changed:'+item.file);continue;}
          if(manifest.captureWindowId&&/\.(jsonl|ndjson)$/.test(item.file)){
            const observedScopes=new Map();let violations=0;
            for await(const row of collectionLines(createReadStream(resolved,{signal}))){
              signal?.throwIfAborted();
              if(row.oversize){violations++;continue;}if(!row.text.trim())continue;
              let e;try{e=JSON.parse(row.text)}catch{violations++;continue;}
              if(e.schemaVersion!=='collection-v1')continue;
              const scope={scenarioId:e.scenarioId,operationWindowId:e.attributes?.operationWindowId};
              if(e.runId!==manifest.runId||e.buildId!==manifest.buildId||!scopeMatches(scope)||e.attributes?.captureWindowId!==manifest.captureWindowId)violations++;
              const key=JSON.stringify(scope);if(observedScopes.has(key)||observedScopes.size<4096)observedScopes.set(key,(observedScopes.get(key)??0)+1);else violations++;
            }
            for(const [key,count] of observedScopes){const scope=JSON.parse(key);if(!manifest.eventScopes?.some(s=>s.scenarioId===scope.scenarioId&&s.operationWindowId===scope.operationWindowId))violations++;
              if(windowScopeCounts.has(key)||windowScopeCounts.size<4096)windowScopeCounts.set(key,(windowScopeCounts.get(key)??0)+count);else violations++;}
            if(violations)partialReasons.push('event-scope-validation-failed:'+violations);
          }
          candidates.push({file,key:item.sha256+':'+item.file});
        }
        if(manifest.captureWindowId)for(const scope of manifest.eventScopes??[]){const key=JSON.stringify({scenarioId:scope.scenarioId,operationWindowId:scope.operationWindowId});if(windowScopeCounts.get(key)!==scope.count)partialReasons.push('event-scope-count-mismatch');}
        for(const c of candidates){if(seen.has(c.key))continue;seen.add(c.key);window.files.push(c.file);if(/\.(jsonl|ndjson)$/.test(c.file)){files.push(c.file);(partialReasons.length?partialFiles:acceptedCompleteFiles).push(c.file);}}
        window.status=partialReasons.length?'partial':window.files.length?'frozen':'duplicate-suppressed';window.missingReasons=partialReasons;
        window.rendererDrained=manifest.rendererDrained??null;window.rendererCoverage=manifest.rendererCoverage??null;window.identity={runId:manifest.runId,scenarioId:manifest.scenarioId,buildId:manifest.buildId};
        if(call.kind==='runtime-freeze')canonicalExports.set(artifact.sha256,window);
      }catch(error){signal?.throwIfAborted();window.status='rejected';window.missingReason=error.message;}
    }
  }
  signal?.throwIfAborted();const issues=[...delivery.issues,...delivery.calls.filter(c=>c.registration!=='closed'||c.issues.length).map(c=>({callId:c.callId,status:'delivery-registration-incomplete',issues:c.issues}))];
  return {schemaVersion:'collection-handoff-v1',completenessScope:'retained-byte-windows; not whole operation lifetime or single-scene completeness',runId,windows,files,partialFiles,acceptedCompleteFiles,issues,authorizedScopes,duplicateExports,
    singleSceneComplete:windows.length>0&&windows.every(w=>w.singleSceneComplete!==false),
    collected:files.length>0,complete:issues.length===0&&windows.length>0&&windows.every(w=>['frozen','duplicate-suppressed'].includes(w.status))};
}
export async function importFrozenRuntimeWindows(args){
  args.signal?.throwIfAborted();
  if(path.resolve(args.raw)!==path.resolve(args.out))throw Error('incremental-import-requires-live-suite-root');
  return recordRuntimeHandoff({...args,incremental:true});
}
export async function recordRuntimeHandoff(args){
  const {signal}=args;signal?.throwIfAborted();
  const registryReadCost={priorSnapshots:0,priorStages:0,newRegistrations:0,finalScans:0};
  // Per invocation only. Final readback independently rehashes disk, including new calls.
  let priorRegistry;
  const verifiedPriorRegistry=async()=>{if(!priorRegistry){registryReadCost.priorSnapshots++;priorRegistry=await readDeliveries(args.raw,args.runId,args.raw,{signal});}signal?.throwIfAborted();return priorRegistry;};
  const staging=path.join(args.raw,'.collection-staging'),staged=[];
  let recoveryError;
  if(!args.incremental&&path.resolve(args.raw)===path.resolve(args.out))try{await registerHostRecovery(args,staging);}catch(error){recoveryError={status:'host-recovery-registration-failed',reason:error.message};}
  const requirementFile=path.join(args.raw,'collection-required.json');
  let requirements;
  if(path.resolve(args.raw)===path.resolve(args.out)){
    const entries=await stagingRequests(staging,signal);
    requirements=[];
    for(const entry of entries){
      try{requirements.push({id:entry.id,...await readStagingRequest(entry,signal)});}
      catch{signal?.throwIfAborted();requirements.push({id:entry.id,required:true,missingReason:'launch-request-unreadable'});}
    }
    if(!args.incremental)try{await writeFile(requirementFile,JSON.stringify({runId:args.runId,requirements},null,2),{flag:'wx'});}
    catch(error){if(error.code!=='EEXIST')throw error;const previous=JSON.parse(await readFile(requirementFile,'utf8'));if(JSON.stringify(previous.requirements)!==JSON.stringify(requirements))throw Error('required-launch-list-changed');}
  }else{
    const source=await readFile(requirementFile,'utf8').then(JSON.parse).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
    if(source&&source.runId!==args.runId)throw Error('required-launch-run-mismatch');
    requirements=source?.requirements??[];
    const prior=await readFile(path.join(args.raw,'collection-handoff.json'),'utf8').then(JSON.parse).catch(()=>null);
    for(const request of requirements){
      const receipt=prior?.staged?.find(s=>s.id===request.id);
      staged.push(receipt??{id:request.id,launchCallId:request.launchCallId,status:request.required?'missing-or-rejected':'not-required',missingReason:request.required?'required-export-receipt-unavailable':null});
    }
    if(!source)staged.push({status:'missing-or-rejected',missingReason:'required-launch-list-unavailable'});
  }
  // Replay never re-registers original artifacts.
  if(path.resolve(args.raw)===path.resolve(args.out))for(const entry of await stagingRequests(staging,signal)){
    signal?.throwIfAborted();
    const directory=entry.directory;let source=path.join(directory,'export');
    try {
      const request=await readStagingRequest(entry,signal);
      if(request.runId!==args.runId)throw Error('staging-cross-run');
      if(!request.required){staged.push({id:entry.id,status:'not-required',launchCallId:request.launchCallId});continue;}
      let manifest;
      try{manifest=JSON.parse(await readFile(path.join(source,'export-manifest.json'),{encoding:'utf8',signal}));signal?.throwIfAborted();}
      catch(error){
        signal?.throwIfAborted();
        if(error.code!=='ENOENT')throw error;
        if(args.incremental){staged.push({id:entry.id,status:'active-not-imported'});continue;}
        const retained=path.join(directory,'source');
        if(await realpath(retained)!==path.resolve(retained))throw Error('linked-retained-source');
        const collector=JSON.parse(await readFile(path.join(retained,'collector-manifest.json'),'utf8'));
        if(collector.runId!==request.runId||collector.scenarioId!==request.scenarioId||collector.buildId!==request.buildId)throw Error('retained-source-identity-mismatch');
        const {exportCollectionWindow}=await import('../../src/main/performance-trace/collection-export.ts');
        source=path.join(directory,'recovered-export');
        manifest=await readFile(path.join(source,'export-manifest.json'),'utf8').then(JSON.parse).catch(async error=>{
          if(error.code!=='ENOENT')throw error;
          return exportCollectionWindow(retained,source,{runId:request.runId,scenarioId:request.scenarioId,buildId:request.buildId,captureWindowId:request.windowId??'startup',frozen:false,rendererDrained:false});
        });
      }
      if(args.incremental&&manifest.frozen!==true){staged.push({id:entry.id,status:'active-not-imported'});continue;}
      if(manifest.runId!==request.runId||manifest.scenarioId!==request.scenarioId||manifest.buildId!==request.buildId)throw Error('staging-identity-mismatch');
      if(!Array.isArray(manifest.files)||manifest.files.length>64)throw Error('invalid-export-files');
      signal?.throwIfAborted();const manifestHash=await sha(path.join(source,'export-manifest.json'),signal);
      const prior=await readFile(path.join(directory,'registered.json'),{encoding:'utf8',signal}).then(JSON.parse).catch(e=>{signal?.throwIfAborted();if(e.code==='ENOENT')return null;throw e;});signal?.throwIfAborted();
      if(prior){
        if(prior.manifestHash!==manifestHash)throw Error('staging-changed-after-registration');
        registryReadCost.priorStages++;const registry=await verifiedPriorRegistry();
        const call=registry.calls.find(c=>c.callId===prior.registrationCallId);
        if(!call||call.artifacts.some(a=>a.status!=='registered'))throw Error('registered-window-missing-or-changed');
        staged.push({...prior,id:entry.id,status:'already-registered'});continue;
      }
      let registeredCallId;
      signal?.throwIfAborted();
      await withDelivery({root:args.raw,runId:args.runId,sceneId:request.scenarioId,kind:'runtime-freeze',explicitScene:true},async call=>{
        signal?.throwIfAborted();
        registeredCallId=call.id;
        const folder=path.join(call.dir,'collection');await mkdir(folder);
        // publishFile preserves named originals; nested collection path keeps receipt discoverable.
        for(const name of ['export-manifest.json',...manifest.files.map(f=>f.file)]){
          if(typeof name!=='string'||path.basename(name)!==name)throw Error('unsafe-export-file');
          try{await publishFile({...call,dir:folder},source,path.join(source,name),{signal});}
          catch(error){signal?.throwIfAborted();if(error.code!=='ENOENT'||name==='export-manifest.json')throw error;call.issues.push({file:name,status:'missing-export-file'});}
        }
        signal?.throwIfAborted();
        await writeFile(path.join(call.dir,'collection-origin.json'),JSON.stringify({launchCallId:request.launchCallId,registrationCallId:call.id,runId:request.runId,scenarioId:request.scenarioId}),{signal});signal?.throwIfAborted();
      });
      signal?.throwIfAborted();registryReadCost.newRegistrations++;
      staged.push({id:entry.id,status:'registered',launchCallId:request.launchCallId,registrationCallId:registeredCallId});
      await writeFile(path.join(directory,'registered.json'),JSON.stringify({manifestHash,launchCallId:request.launchCallId,registrationCallId:registeredCallId}),{flag:'wx',signal});signal?.throwIfAborted();
    }catch(error){signal?.throwIfAborted();staged.push({id:entry.id,status:'missing-or-rejected',missingReason:error.code??error.message});}
  }
  signal?.throwIfAborted();registryReadCost.finalScans++;const result=await collectRuntimeDeliveries(args);signal?.throwIfAborted();result.staged=staged;result.requirements= requirements;result.registryReadCost=registryReadCost;
  if(args.incremental)return {...result,complete:false,incremental:true,completenessScope:'frozen members only; final required launch inventory not sealed'};
  if(recoveryError){result.issues.push(recoveryError);result.complete=false;}
  const registered=await readDeliveries(args.raw,args.runId,args.raw);
  result.requirementIssues=[];
  for(const call of registered.calls)for(const artifact of call.artifacts.filter(a=>['collection-request.json','collection-window-request.json'].includes(a.name))){
    if(artifact.status!=='registered'){result.requirementIssues.push({callId:call.callId,reason:'launch-request-hash-mismatch'});continue;}
    const request=JSON.parse(await readFile(path.join(args.raw,artifact.file),'utf8'));
    const listed=requirements.find(r=>r.launchCallId===call.callId);
    if(!listed||listed.required!==request.required||listed.runId!==request.runId||listed.scenarioId!==request.scenarioId||listed.buildId!==request.buildId)
      result.requirementIssues.push({callId:call.callId,reason:'required-launch-list-mismatch'});
    else if(listed.effectiveConfig || request.effectiveConfig){
      const {id,...stagedRequest}=listed;
      try{verifyPhysicalCollectionReceipt(stagedRequest,call.sceneId,request);}
      catch{result.requirementIssues.push({callId:call.callId,reason:'physical-collection-settings-mismatch'});}
    }
  }
  if(result.requirementIssues.length)result.complete=false;
  for(const item of staged.filter(s=>['registered','already-registered'].includes(s.status)))if(!result.windows.some(w=>w.callId===item.registrationCallId)){
    item.status='missing-or-rejected';item.missingReason='registered-export-unavailable';
  }
  if(staged.some(s=>!['registered','already-registered','not-required'].includes(s.status)))result.complete=false;
  await mkdir(args.out,{recursive:true});await writeFile(path.join(args.out,'collection-handoff.json'),JSON.stringify(result,null,2));return result;
}
