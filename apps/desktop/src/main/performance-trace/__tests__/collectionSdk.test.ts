import {bindRendererTurnObservation,rendererTurnObservationPayload} from '../renderer-turn-binding';
import {redactEventForRenderer} from '../../maker-ipc/rendererEventRedaction';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { configureCollectionPolicy, collectionDiagnostics, collectionCompatibility, collectionEnabled, observeCollection, observeCollectionLazy, setCollectionSink, captureCollectionScope, setCollectionScope, withCollectionScope } from '../collection-context';
import { startContinuousResourceCollection } from '../../process-monitor/continuous-collection';
import { withDbCollection } from '../../localDb/collection';
import { recordRendererCollection } from '../collection-renderer';
import type { PerformanceObservation } from '@cindy/maker-shared/performance-observation';
import { createCollectionWindowRouter } from '../collection-windows';
import { captureStreamOwnerBinding, observeStreamOwnerBinding } from '../stream-owner-binding';
import { bindEngineEventObservationOwner, captureEngineTurnOwner, clearEngineTurnOwner, configureEngineObservation, setEngineTurnOwner } from '@cindy/maker-core/observability';
import type { AgentEvent } from '@cindy/maker-core';
import { EventEmitter } from 'node:events';
import type { ProcessMetric, WebContents } from 'electron';
import { startRendererHeapProbe } from '../collection-renderer-heap';
import { observeInputQueueTiming } from '../collection-input-queue';
const observer=vi.hoisted(()=>({constructed:vi.fn(),observe:vi.fn(),disconnect:vi.fn()}));
// D11 parameter completion: duplicate IPC delivery must not double-count endpoints.
// Unit through real Main ingress + strict SDK; prior tests covered only packet admission.
it('counts text/store/parse commits separately, deduplicates replay, and never invents physical visibility',()=>{
  const rows:PerformanceObservation[]=[];setCollectionSink(e=>rows.push(e));
  const base={at:2,origin:1000000000099,hidden:false,collectionWindowId:'count-old',operationId:'stream:1000000000099:1'};
  const packet=['stream.recv','stream.store','stream.commit','stream.dom-proxy'].map((name,i)=>({...base,name,sequence:i+1,count:999,commitCount:999,flushCount:999,textDeltaCount:999,visibilityDelay:0}));
  const resolve=(id:unknown)=>({runId:'counts',scenarioId:String(id),windowId:String(id)});
  recordRendererCollection(901,42,packet,resolve);recordRendererCollection(901,42,packet,resolve);
  expect(rows).toHaveLength(4);
  for(const [index,name] of ['textDeltaCount','flushCount','commitCount'].entries())expect(rows[index].measurements).toContainEqual(expect.objectContaining({name,value:1,unit:'count'}));
  expect(rows[3].measurements).toContainEqual(expect.objectContaining({name:'visibilityDelay',value:null,missingReason:'no-public-physical-presentation-feedback'}));
  recordRendererCollection(902,43,[packet[0]],resolve); // independent renderer producer
  recordRendererCollection(901,42,[{...packet[0],collectionWindowId:'count-new'}],resolve);
  expect(rows).toHaveLength(6);expect(rows[0].attributes?.operationWindowId).toBe('count-old');
  expect(collectionDiagnostics()['invalid-event']??0).toBe(0);
});
vi.mock('node:perf_hooks',()=>({PerformanceObserver:class{constructor(){observer.constructed();}observe=observer.observe;disconnect=observer.disconnect;}}));
beforeEach(()=>{vi.stubEnv('CINDY_PERFORMANCE_COLLECTION','1');vi.stubEnv('CINDY_PERFORMANCE_CONFIG','');configureCollectionPolicy();vi.useFakeTimers();vi.clearAllMocks();});
afterEach(()=>{setCollectionSink(undefined);vi.unstubAllEnvs();configureCollectionPolicy();vi.useRealTimers();});

// Actual coordinator SDK port: unlike queue.batch these two rows bind one input.
// The ordinary collector must work without OTel and disabled collection emits nothing.
it('retains exact input queue mutation identities without content or OTel',()=>{
  const rows:PerformanceObservation[]=[];setCollectionSink(e=>rows.push(e));
  setCollectionScope({runId:'queue-run',windowId:'queue-window'});
  observeInputQueueTiming('owner','input-1','enqueued');observeInputQueueTiming('owner','input-1','dequeued');
  expect(rows.map(r=>r.attributes?.phase)).toEqual(['enqueued','dequeued']);
  expect(rows.every(r=>r.attributes?.ownerSessionId==='owner'&&r.attributes?.clientId==='input-1')).toBe(true);
  expect(rows[0].clockDomain).toBe(rows[1].clockDomain);expect(rows[0].runId).toBe('queue-run');
  configureCollectionPolicy({enabled:false});observeInputQueueTiming('owner','input-2','enqueued');
  expect(rows).toHaveLength(2);expect(collectionDiagnostics()['invalid-event']??0).toBe(0);
});

// Fixed-command production probe, fake Electron transport. The SDK remains strict:
// disabled must do no work; deadline/target changes must not admit stale heap data.
function heapProbeTarget() {
  let attached=false,pid=57,birth=1000;
  const debug=Object.assign(new EventEmitter(),{
    isAttached:()=>attached,
    attach:vi.fn(()=>{attached=true;}),
    detach:vi.fn(()=>{attached=false;debug.emit('detach',{},'target_closed');}),
    sendCommand:vi.fn(async(_name:string):Promise<unknown>=>({embedderHeapUsedSize:4096})),
  });
  const target=Object.assign(new EventEmitter(),{id:17,isDestroyed:()=>false,getOSProcessId:()=>pid,debugger:debug});
  const metrics=vi.fn(()=>[{pid,creationTime:birth} as ProcessMetric]);
  return {target,debug,metrics,webContents:target as unknown as WebContents,
    changeProcess(){pid++;birth++;},foreignAttach(){attached=true;},foreignDetach(){attached=false;debug.emit('detach',{},'replaced');}};
}
it.each(['collected','zero-ambiguous','unsupported-field','debugger-busy'] as const)('takes one pre-driver sample and hands off the actual %s outcome',async(status)=>{
  const rows:PerformanceObservation[]=[];setCollectionSink(e=>rows.push(e));
  const t=heapProbeTarget();let ready=false;
  if(status==='debugger-busy')t.foreignAttach();
  if(status==='zero-ambiguous')t.debug.sendCommand.mockResolvedValue({embedderHeapUsedSize:0});
  if(status==='unsupported-field')t.debug.sendCommand.mockResolvedValue({});
  const handoff=vi.fn((r:{status:string;probeWallMs:number;ownDebuggerReleased:boolean})=>{
    expect(r.ownDebuggerReleased).toBe(true);expect(r.status).toBe(status);expect(r.probeWallMs).toBeGreaterThanOrEqual(0);
    expect(t.debug.isAttached()).toBe(status==='debugger-busy');
  });
  const probe=startRendererHeapProbe(()=>ready?t.webContents:null,t.metrics,{enabled:true,beforeDriver:handoff});
  try {
    expect(vi.getTimerCount()).toBe(0);await probe.sample();expect(handoff).not.toHaveBeenCalled();
    ready=true;await Promise.all([probe.sample(),probe.sample()]);await probe.sample();
    await vi.advanceTimersByTimeAsync(60000);
    expect(handoff).toHaveBeenCalledTimes(1);expect(rows).toHaveLength(1);
    expect(rows[0].measurements.find(m=>m.name==='embedderHeapUsedSize')?.value).toBe(status==='collected'?4096:null);
    expect(rows[0].measurements.find(m=>m.name==='probeWall')?.value).toEqual(expect.any(Number));
    expect(t.debug.detach).toHaveBeenCalledTimes(status==='debugger-busy'?0:1);
  } finally {probe.close();}
});

it('blocks the driver handoff when the probe cannot confirm debugger release',async()=>{
  setCollectionSink(()=>{});const t=heapProbeTarget(),handoff=vi.fn();
  t.debug.detach.mockImplementation(()=>{throw Error('still attached');});
  const probe=startRendererHeapProbe(()=>t.webContents,t.metrics,{enabled:true,beforeDriver:handoff});
  try {
    await probe.sample();expect(t.debug.isAttached()).toBe(true);
    expect(handoff).toHaveBeenCalledWith(expect.objectContaining({status:'collected',ownDebuggerReleased:false}));
  } finally {probe.close();}
});

it('does no heap probe work without explicit opt-in or when D01 is disabled',async()=>{
  setCollectionSink(()=>{});const getTarget=vi.fn(),metrics=vi.fn();
  const off=startRendererHeapProbe(getTarget,metrics);await off.sample();off.close();
  configureCollectionPolicy({capabilities:{D01:false}});
  const disabled=startRendererHeapProbe(getTarget,metrics,{enabled:true});await disabled.sample();disabled.close();
  expect(getTarget).not.toHaveBeenCalled();expect(metrics).not.toHaveBeenCalled();expect(vi.getTimerCount()).toBe(0);
});
// D01 memory attribution gap: partial CDP support must retain valid categories,
// while private data and stale results stay excluded. Tier: unit, fake transport.
it('collects independent isolate categories with original scope and never evaluates renderer content',async()=>{
  const rows:PerformanceObservation[]=[];setCollectionSink(e=>rows.push(e));
  const t=heapProbeTarget();let complete!:(value:unknown)=>void;
  t.debug.sendCommand.mockImplementation(()=>new Promise(resolve=>{complete=resolve;}));
  setCollectionScope({runId:'heap-probe',windowId:'heap-old',scenarioId:'old'});
  const probe=startRendererHeapProbe(()=>t.webContents,t.metrics,{enabled:true});
  try {
    const result=probe.sample();setCollectionScope({runId:'heap-probe',windowId:'heap-new',scenarioId:'new'});
    complete({embedderHeapUsedSize:4096,usedSize:999,totalSize:2048,backingStorageSize:0,privateText:'MUST_NOT_RECORD'});await result;
    expect(t.debug.sendCommand.mock.calls).toEqual([['Runtime.getHeapUsage']]);
    expect(t.debug.detach).toHaveBeenCalledTimes(1);expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({scenarioId:'old',attributes:{operationWindowId:'heap-old',webContentsId:17,pid:57,processCreatedAt:1000,status:'collected'}});
    expect(rows[0].measurements).toContainEqual(expect.objectContaining({name:'embedderHeapUsedSize',value:4096,unit:'bytes'}));
    for (const [name,value] of Object.entries({usedSize:999,totalSize:2048,backingStorageSize:0}))
      expect(rows[0].measurements).toContainEqual(expect.objectContaining({name,value,unit:'bytes'}));
    expect(JSON.stringify(rows)).not.toContain('MUST_NOT_RECORD');expect(collectionDiagnostics()['invalid-event']??0).toBe(0);
  } finally {probe.close();}
});
it.each([{raw:{embedderHeapUsedSize:0},status:'zero-ambiguous'},{raw:{usedSize:900},status:'unsupported-field'},
  {raw:{embedderHeapUsedSize:-1},status:'invalid-value'}])('keeps unsupported or ambiguous CppHeap values null: $status',async({raw,status})=>{
  const rows:PerformanceObservation[]=[];setCollectionSink(e=>rows.push(e));const t=heapProbeTarget();t.debug.sendCommand.mockResolvedValue(raw);
  const probe=startRendererHeapProbe(()=>t.webContents,t.metrics,{enabled:true});try {
    await probe.sample();expect(rows[0].attributes?.status).toBe(status);
    expect(rows[0].measurements).toContainEqual(expect.objectContaining({name:'embedderHeapUsedSize',value:null,missingReason:status}));
    expect(rows[0].measurements).toContainEqual(expect.objectContaining({name:'usedSize',value:'usedSize' in raw?900:null}));
  }finally{probe.close();}
});
it('does not steal a debugger or sample a process without an observed creation identity',async()=>{
  const rows:PerformanceObservation[]=[];setCollectionSink(e=>rows.push(e));const t=heapProbeTarget();t.foreignAttach();
  const probe=startRendererHeapProbe(()=>t.webContents,t.metrics,{enabled:true});try{
    await probe.sample();expect(rows[0].attributes?.status).toBe('debugger-busy');
    t.metrics.mockReturnValue([]);await probe.sample();expect(rows[1].attributes?.status).toBe('process-identity-unavailable');
    expect(t.debug.attach).not.toHaveBeenCalled();expect(t.debug.detach).not.toHaveBeenCalled();expect(t.debug.sendCommand).not.toHaveBeenCalled();
  }finally{probe.close();}
});
it.each(['attach-failed','command-failed'] as const)('turns a %s exception into a null receipt without exposing error text',async(status)=>{
  const rows:PerformanceObservation[]=[];setCollectionSink(e=>rows.push(e));const t=heapProbeTarget();
  if(status==='attach-failed')t.debug.attach.mockImplementation(()=>{throw Error('PRIVATE_NATIVE_ERROR');});
  else t.debug.sendCommand.mockRejectedValue(Error('PRIVATE_NATIVE_ERROR'));
  const probe=startRendererHeapProbe(()=>t.webContents,t.metrics,{enabled:true});try{
    await probe.sample();expect(rows[0].attributes?.status).toBe(status);
    expect(rows[0].measurements).toContainEqual(expect.objectContaining({name:'embedderHeapUsedSize',value:null}));
    expect(JSON.stringify(rows)).not.toContain('PRIVATE_NATIVE_ERROR');
    if(status==='attach-failed')expect(t.debug.detach).not.toHaveBeenCalled();
  }finally{probe.close();}
});
it('times out once, admits no parallel native probes, and reports late completion without bytes',async()=>{
  const rows:PerformanceObservation[]=[];setCollectionSink(e=>rows.push(e));const t=heapProbeTarget();let complete!:(value:unknown)=>void;
  t.debug.sendCommand.mockImplementation(()=>new Promise(resolve=>{complete=resolve;}));
  const probe=startRendererHeapProbe(()=>t.webContents,t.metrics,{enabled:true});try{
    const receipt=probe.sample();await vi.advanceTimersByTimeAsync(1001);await receipt;
    await probe.sample();expect(t.debug.sendCommand).toHaveBeenCalledTimes(1);
    complete({embedderHeapUsedSize:8192});await vi.advanceTimersByTimeAsync(0);
    expect(rows.map(row=>row.attributes?.status)).toEqual(['deadline','late-completion']);
    expect(rows.every(row=>row.measurements.find(m=>m.name==='embedderHeapUsedSize')?.value===null)).toBe(true);
    expect(t.debug.detach).toHaveBeenCalledTimes(1);
  }finally{probe.close();}
});
it.each(['navigate','process','close','debugger-replaced'] as const)('rejects in-flight heap data across %s and preserves another debugger session',async(change)=>{
  const rows:PerformanceObservation[]=[];setCollectionSink(e=>rows.push(e));const t=heapProbeTarget();let complete!:(value:unknown)=>void;
  t.debug.sendCommand.mockImplementation(()=>new Promise(resolve=>{complete=resolve;}));
  const probe=startRendererHeapProbe(()=>t.webContents,t.metrics,{enabled:true});try{
    const receipt=probe.sample();
    if(change==='navigate')t.target.emit('did-start-navigation',{},'unused',false,true);
    if(change==='process')t.changeProcess();
    if(change==='close')probe.close();
    if(change==='debugger-replaced'){t.foreignDetach();t.foreignAttach();}
    complete({embedderHeapUsedSize:8192});await receipt;await vi.advanceTimersByTimeAsync(0);
    expect(rows[0].attributes?.status).toBe(change==='close'?'closed':change==='debugger-replaced'?'command-failed':'target-changed');
    expect(rows.every(row=>row.measurements.find(m=>m.name==='embedderHeapUsedSize')?.value===null)).toBe(true);
    if(change==='close')expect(rows).toHaveLength(1);
    if(change==='debugger-replaced')expect(t.debug.detach).not.toHaveBeenCalled();
  }finally{probe.close();expect(t.target.listenerCount('destroyed')).toBe(0);}
});
// New SDK risks: admission must precede work, policy-off must not construct observers,
// and operation terminals must retain the captured policy/scope across host changes.
it('short-circuits global off before observer, timer, metric API or lazy builder work',()=>{
  const rows:PerformanceObservation[]=[];setCollectionSink(e=>rows.push(e));configureCollectionPolicy({enabled:false});
  const metrics=vi.fn(()=>[]),build=vi.fn(()=>({}));const stop=startContinuousResourceCollection(metrics);
  observeCollectionLazy('quota.refresh-request','D04',build);stop();
  expect(collectionEnabled()).toBe(false);expect(metrics).not.toHaveBeenCalled();expect(build).not.toHaveBeenCalled();
  expect(observer.constructed).not.toHaveBeenCalled();expect(vi.getTimerCount()).toBe(0);expect(rows).toEqual([]);
});
it('keeps essential lifecycle while disabled resource/main-loop modules allocate no observers',()=>{
  const rows:PerformanceObservation[]=[];setCollectionSink(e=>rows.push(e));configureCollectionPolicy({modules:{'desktop.resources':false,'desktop.main-loop':false},capabilities:{D02:false}});
  const metrics=vi.fn(()=>[]);const stop=startContinuousResourceCollection(metrics);observeCollection('main.shutdown.begin','D02',[],{reason:'before-quit'});stop();
  expect(metrics).not.toHaveBeenCalled();expect(observer.constructed).not.toHaveBeenCalled();expect(vi.getTimerCount()).toBe(0);
  expect(rows.map(e=>e.eventName)).toEqual(['main.shutdown.begin']);
});
it('rejects unknown and invalid live points, keeping explicit fixture extension separate',()=>{
  const rows:PerformanceObservation[]=[];setCollectionSink(e=>rows.push(e));
  observeCollection('fixture.custom','D01');observeCollection('quota.refresh-request','D04',[],{unexpected:'PRIVATE'});
  expect(rows).toEqual([]);expect(collectionDiagnostics()).toMatchObject({'unknown-point':1,'invalid-event':1});expect(collectionCompatibility()).toBe('strict');
  setCollectionSink(e=>rows.push(e),{allowCustomPoints:true});observeCollection('fixture.custom','D01');
  expect(rows).toHaveLength(1);expect(collectionCompatibility()).toBe('fixture-custom');expect(JSON.stringify(collectionDiagnostics())).not.toContain('PRIVATE');
});
it('admits real transition buffer statistics on the periodic queue event',()=>{
  const rows:PerformanceObservation[]=[];setCollectionSink(e=>rows.push(e));
  const router=createCollectionWindowRouter();
  observeCollection('collector.queue','D15',[],{...router.stats(),failed:false});
  expect(rows.map(row=>row.eventName)).toEqual(['collector.queue']);
  expect(collectionDiagnostics()['invalid-event']??0).toBe(0);
});
it('gates renderer ingress before payload work while preserving essential transport drops',()=>{
  const rows:PerformanceObservation[]=[];setCollectionSink(e=>rows.push(e));
  configureCollectionPolicy({modules:{'desktop.stream':false,'desktop.renderer':false}});
  const read=vi.fn(()=>false);
  recordRendererCollection(1,1,[{name:'stream.recv',get hidden(){return read();}}]);
  expect(read).not.toHaveBeenCalled();
  recordRendererCollection(1,1,[{name:'renderer.heartbeat',hidden:true,origin:1000000000000,at:10,count:7,sequence:1}]);
  expect(rows).toHaveLength(1);expect(rows[0].measurements).toEqual(expect.arrayContaining([expect.objectContaining({name:'count',value:7,unit:'count'})]));
  configureCollectionPolicy({enabled:false});
  recordRendererCollection(1,1,[{name:'renderer.heartbeat',get hidden(){return read();}}]);expect(read).not.toHaveBeenCalled();
});
it('pins a real DB logical start/terminal policy and old window while defaults change',async()=>{
  const rows:PerformanceObservation[]=[];setCollectionSink(e=>rows.push(e));setCollectionScope({runId:'sdk',scenarioId:'before',windowId:'old'});
  const original=captureCollectionScope();
  await withDbCollection('messages.list',{},'db:1000000000000:1',async()=>{configureCollectionPolicy({capabilities:{D05:false}});setCollectionScope({runId:'sdk',scenarioId:'after',windowId:'new'});await Promise.resolve();});
  expect(rows.map(e=>e.eventName)).toEqual(['db.logical.start','db.logical.complete']);expect(rows.every(e=>e.scenarioId==='before')).toBe(true);
  await withDbCollection('messages.list',{},'db:1000000000000:2',async()=>{});expect(rows).toHaveLength(2);
  withCollectionScope(original,()=>observeCollection('db.logical.complete','D05'));expect(rows).toHaveLength(3);
});

// Unit: bridge admission must precede payload/hash work. Unknown event/attempt/
// scope cannot borrow a later scene; real registry and strict SDK validate emitted
// rows. Pipeline test separately covers actual send/persistence/broadcast order.
it('stream owner binding off returns before reading event identity',()=>{
  const rows:PerformanceObservation[]=[];setCollectionSink(e=>rows.push(e));configureCollectionPolicy({enabled:false});
  const read=vi.fn(()=>{throw Error('must not read');});
  expect(captureStreamOwnerBinding({id:'private-owner',instanceId:'private-instance',remoteHostId:null,agentDeviceId:null}, {get type(){return read();},data:{}} as AgentEvent)).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
  configureCollectionPolicy({enabled:true,modules:{'desktop.stream':false}});
  expect(captureStreamOwnerBinding({id:'private-owner',instanceId:'private-instance',remoteHostId:null,agentDeviceId:null}, {get type(){return read();},data:{}} as AgentEvent)).toBeUndefined();
  expect(read).not.toHaveBeenCalled();expect(rows).toEqual([]);
});
it.each(['missing-event-owner','no-exact-turn-owner','attempt-mismatch','unknown-owner-scope'] as const)('stream owner binding keeps %s explicitly unknown',reason=>{
  const rows:PerformanceObservation[]=[];setCollectionSink(e=>rows.push(e));
  setCollectionScope({runId:'current-run',scenarioId:'current-scene',windowId:'current-window'});
  const session={id:'private-owner',instanceId:'exact-instance',remoteHostId:null,agentDeviceId:null};
  const restore=configureEngineObservation({sink:()=>{},processInstanceId:'bridge-main',runId:'old-run',scenarioId:'old-scene',windowId:'old-window'});
  try {
    if(reason!=='no-exact-turn-owner')setEngineTurnOwner(session.id,{operationId:'exact-instance:4',attemptId:'exact-instance:4:7',
      ...(reason==='unknown-owner-scope'?{runId:null,scenarioId:null,windowId:null}:{runId:'old-run',scenarioId:'old-scene',windowId:'old-window'})});
    const event:AgentEvent={type:'text',source:'pi',data:{text:'PRIVATE'},sessionInstanceId:reason==='missing-event-owner'?'foreign-instance':session.instanceId,sessionTurnGeneration:4,turnAttemptToken:reason==='attempt-mismatch'?8:7};
    const snapshot=captureStreamOwnerBinding(session,event);
    observeStreamOwnerBinding(session,snapshot,'private-row');
    expect(rows).toHaveLength(1);expect(rows[0].attributes).toMatchObject({bindingStatus:'unknown',missingReason:reason});
    expect(rows[0].scenarioId).not.toBe('current-scene');
    if(reason==='unknown-owner-scope')expect(rows[0]).toMatchObject({operationId:'exact-instance:4',attemptId:'exact-instance:4:7',attributes:{operationWindowId:'unattributed'}});
    else expect(rows[0].operationId).toBeUndefined();
    expect(JSON.stringify(rows)).not.toMatch(/PRIVATE|private-owner|private-row/);
    expect(collectionDiagnostics()['invalid-event']??0).toBe(0);
  } finally {restore();}
});
it('stream owner binding deduplicates bursts with bounded per-session keys without relabelling evicted messages',()=>{
  const rows:PerformanceObservation[]=[];setCollectionSink(e=>rows.push(e));
  const session={id:'private-owner',instanceId:'exact-instance',remoteHostId:null,agentDeviceId:null};
  const event:AgentEvent={type:'text',source:'pi',data:{text:'PRIVATE'},sessionInstanceId:session.instanceId,sessionTurnGeneration:4};
  const restore=configureEngineObservation({sink:()=>{},processInstanceId:'bridge-main',runId:'run',scenarioId:'scene',windowId:'window'});
  try {
    setEngineTurnOwner(session.id,{operationId:'exact-instance:4',attemptId:'exact-instance:4:send'});
    const snapshot=captureStreamOwnerBinding(session,event);
    for(let i=0;i<9000;i++)observeStreamOwnerBinding(session,snapshot,'same-row');
    expect(rows).toHaveLength(1);
    for(let i=0;i<512;i++)observeStreamOwnerBinding(session,snapshot,`row-${i}`);
    observeStreamOwnerBinding(session,snapshot,'same-row');
    expect(rows).toHaveLength(514); // eviction only permits repeating the exact relation
    expect(rows.at(-1)).toMatchObject({operationId:rows[0].operationId,attemptId:rows[0].attemptId,attributes:{messageFingerprint:rows[0].attributes?.messageFingerprint,bindingStatus:'bound'}});
    setEngineTurnOwner(session.id,{operationId:'exact-instance:5',attemptId:'exact-instance:5:send'});
    observeStreamOwnerBinding(session,captureStreamOwnerBinding(session,{...event,sessionTurnGeneration:5}),'same-row');
    expect(rows).toHaveLength(515);
    expect(rows.at(-1)).toMatchObject({operationId:'exact-instance:5',attemptId:'exact-instance:5:send',attributes:{messageFingerprint:rows[0].attributes?.messageFingerprint,turnGeneration:5}});
    expect(collectionDiagnostics()['invalid-event']??0).toBe(0);
  } finally {restore();}
});

// Real delivery projection helpers: preserves the existing redaction contract,
// unchanged remote payload, and off/no-owner paths; no browser/agent fixture.
it('adds only opaque native turn identity to local IPC while terminal SDK binds its exact owner',()=>{
  const rows:PerformanceObservation[]=[];setCollectionSink(e=>rows.push(e));
  const session={id:'owned-session',instanceId:'private-instance',remoteHostId:null,agentDeviceId:null};
  const restore=configureEngineObservation({sink:()=>{},processInstanceId:'bridge-main',runId:'run',scenarioId:'scene',windowId:'window'});
  try{
    setEngineTurnOwner(session.id,{operationId:'private-instance:4',attemptId:'private-instance:4:send'});
    const event:AgentEvent={type:'text',source:'pi',data:{text:'visible body'},sessionInstanceId:session.instanceId,sessionTurnGeneration:4};
    const payload={sessionId:session.id,event:redactEventForRenderer(event)};
    bindRendererTurnObservation(payload,session,event);
    const local=rendererTurnObservationPayload(payload) as typeof payload&{performanceOwner:{turnToken:string;boundary:string}};
    expect(local.performanceOwner.turnToken).toMatch(/^[a-f0-9]{64}$/);
    expect(local.event).not.toHaveProperty('sessionInstanceId');expect(local.event).not.toHaveProperty('sessionTurnGeneration');
    expect(payload).not.toHaveProperty('performanceOwner');expect(JSON.stringify(payload)).not.toContain('turnToken');
    const done:AgentEvent={...event,type:'done',data:{}};
    bindEngineEventObservationOwner(done,captureEngineTurnOwner(session.id));
    clearEngineTurnOwner(session.id,'private-instance:4');
    const terminal={sessionId:session.id,event:redactEventForRenderer(done)};
    bindRendererTurnObservation(terminal,session,done);
    expect(rendererTurnObservationPayload(terminal)).toMatchObject({performanceOwner:local.performanceOwner});
    expect(rows).toHaveLength(1);expect(rows[0]).toMatchObject({eventName:'turn.renderer-terminal',operationId:'private-instance:4',attemptId:'private-instance:4:send',attributes:{turnToken:local.performanceOwner.turnToken,eventType:'done'}});
    for(const bad of [{...done,sessionTurnGeneration:3},{...done,sessionInstanceId:'foreign'}, {...done,runtimeRecovery:true as const},{...done,turnAttemptToken:8}]){
      const p={event:redactEventForRenderer(bad)};bindRendererTurnObservation(p,session,bad);expect(rendererTurnObservationPayload(p)).toBe(p);
    }
    configureCollectionPolicy({enabled:false});
    const off={event:{}};bindRendererTurnObservation(off,session,{get type():AgentEvent['type']{throw Error('off accessed event');},data:{}});
    expect(rendererTurnObservationPayload(off)).toBe(off);expect(rendererTurnObservationPayload(payload)).toBe(payload);
    expect(rows).toHaveLength(1);expect(collectionDiagnostics()['invalid-event']??0).toBe(0);
  }finally{restore();}
});
