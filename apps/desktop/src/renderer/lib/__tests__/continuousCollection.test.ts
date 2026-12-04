// @vitest-environment jsdom
import { createCollectionPreloadBridge } from '../../../preload/collectionBridge';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import { createMarkdownCollectionProbe } from '../markdownCollection';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { noteReplyStreamDeltaIngress, noteReplyStreamBatchApplied, reportReplyRowsCommittedInViewport, replyStreamOperation, noteReplyStreamStage } from '../replyReceiptProbe';
import { afterEach, expect, it, vi } from 'vitest';
import { installContinuousCollection, noteDatabaseRendered, databaseRenderedRowRef, bindDatabaseResultRows, inheritDatabaseResultIdentity, noteDatabaseResultAccepted, recordContinuousCollection, continuousCollectionEnabled } from '../continuousCollection';
import type { RendererCollectionEvent } from '../../../shared/performanceTrace';
import { resolveCollectionPolicy } from '@cindy/maker-shared/performance-sdk';

// D03: an empty unsent composer must yield input/RAF evidence without retaining text.
// Existing performanceTraceProbe only runs during manual recording. Minimal input:
// a beforeinput event with private data while no recording exists. Tier: DOM unit.
afterEach(() => vi.useRealTimers());
// D11 commit endpoint: failed parser work cannot become a committed render. Unit,
// real unified parser wrapper; earlier coverage exercised only successful parsing.
it('does not emit a commit after parser failure or replay a consumed parse', () => {
  const rows:RendererCollectionEvent[]=[];
  const stop=installContinuousCollection(batch=>rows.push(...batch));
  try {
    const probe=createMarkdownCollectionProbe('stream:1000000000098:1',0,3,false,true);
    const processor=unified().use(function(){this.parser=()=>{throw Error('parse-failed');};}).use(probe.plugin);
    expect(()=>processor.parse('abc')).toThrow('parse-failed');probe.commit();stop();
    expect(rows.filter(row=>row.name==='stream.parse')).toHaveLength(1);
    expect(rows.some(row=>row.name==='stream.commit')).toBe(false);
  } finally {stop();}
});
it('delivers streaming bursts in bounded IPC batches without treating a one-second interval as capacity', () => {
  vi.useFakeTimers(); const batches:RendererCollectionEvent[][]=[];
  const stop=installContinuousCollection(batch=>batches.push(batch));
  try {
    for(let i=0;i<9000;i++)recordContinuousCollection('stream.store',{operationId:'stream:1000000000000:9001',count:i});
    vi.advanceTimersByTime(1001);
    const rows=batches.flat(),stream=rows.filter(e=>e.name==='stream.store');
    expect(stream).toHaveLength(9000);
    expect(batches.every(batch=>batch.length<=64)).toBe(true);
    expect(rows.every((row,i)=>i===0||row.sequence===rows[i-1].sequence!+1)).toBe(true);
    expect(rows.find(e=>e.name==='renderer.heartbeat')?.count).toBe(0);
  } finally {stop();}
});
it('global off installs no renderer timers, listeners or transport subscriptions', () => {
  vi.useFakeTimers(); const previous=window.electronAPI;
  const subscribe=vi.fn(),listen=vi.spyOn(document,'addEventListener');
  window.electronAPI={performanceTrace:{collectionPolicy:()=>resolveCollectionPolicy({defaultEnabled:false}),onDbDelivery:subscribe,onCollectionFlush:subscribe}} as unknown as Window['electronAPI'];
  try { const stop=installContinuousCollection(vi.fn());
    expect(continuousCollectionEnabled()).toBe(false);expect(vi.getTimerCount()).toBe(0);
    expect(subscribe).not.toHaveBeenCalled();expect(listen).not.toHaveBeenCalled();stop();
  } finally {listen.mockRestore();window.electronAPI=previous;}
});

it.each([{capabilities:{D03:false,D01:false}},{modules:{'desktop.renderer':false}}])('retains stream queue and send drop integrity under partial disable %j', host => {
  vi.useFakeTimers();const previous=window.electronAPI,events:RendererCollectionEvent[]=[];
  const listen=vi.spyOn(document,'addEventListener');let fail=true;
  window.electronAPI={performanceTrace:{collectionPolicy:()=>resolveCollectionPolicy({defaultEnabled:true,host})}} as unknown as Window['electronAPI'];
  const stop=installContinuousCollection(batch=>{if(fail){fail=false;throw Error('transport');}events.push(...batch);});
  try {
    expect(listen.mock.calls.some(([name])=>name==='beforeinput')).toBe(false);
    for(let i=0;i<80;i++)recordContinuousCollection('stream.store',{operationId:`stream:1000000000000:${1000+i}`});
    vi.advanceTimersByTime(2100);
    expect(events.find(e=>e.name==='renderer.heartbeat')?.count).toBe(64);
    expect(events.filter(e=>e.name==='stream.store')).toHaveLength(16);
    expect(events.some(e=>e.name==='renderer.resource'||e.name==='input.handler')).toBe(false);
  } finally {stop();listen.mockRestore();window.electronAPI=previous;}
});
it('records unsent input, composition, visible proxy and bounded drops without text', () => {
  vi.useFakeTimers(); const events: RendererCollectionEvent[] = [];
  const stop = installContinuousCollection(batch => events.push(...batch));
  document.dispatchEvent(new CompositionEvent('compositionstart'));
  document.dispatchEvent(new InputEvent('beforeinput', { data: 'PRIVATE_TEXT' }));
  vi.advanceTimersByTime(1100);
  expect(events.find(e => e.name === 'input.handler')?.composing).toBe(true);
  expect(events.some(e => e.name === 'input.raf-proxy')).toBe(true);
  for (let i = 0; i < 200; i++) document.dispatchEvent(new InputEvent('beforeinput', { data: 'PRIVATE_TEXT' }));
  vi.advanceTimersByTime(2100); stop();
  expect(events.some(e => e.name === 'renderer.heartbeat' && (e.count ?? 0) > 0)).toBe(true);
  expect(JSON.stringify(events)).not.toContain('PRIVATE_TEXT');
});

it('collects continuous stream parse and DOM receipts with explicit recording off and strips identities', () => {
  vi.useFakeTimers();const events:RendererCollectionEvent[]=[];const previous=window.electronAPI;
  window.electronAPI={performanceTrace:{replyReceiptRecordingId:()=>null}} as unknown as Window['electronAPI'];
  setDataOwnerGeneration('PRIVATE_OWNER',500);
  vi.stubGlobal('CSS',{escape:(s:string)=>s});
  const stop=installContinuousCollection(batch=>events.push(...batch));
  try {
    noteReplyStreamDeltaIngress('PRIVATE_SESSION','PRIVATE_MESSAGE');
    noteReplyStreamStage('PRIVATE_SESSION','PRIVATE_MESSAGE','stream.enqueue');
    noteReplyStreamBatchApplied('PRIVATE_SESSION','PRIVATE_MESSAGE');
    const operationId=replyStreamOperation('PRIVATE_SESSION','PRIVATE_MESSAGE');
    const probe=createMarkdownCollectionProbe(operationId,10,17,true,false);
    const processor=unified().use(remarkParse).use(probe.plugin);
    processor.parse('PRIVATE_MARKDOWN');probe.commit();
    probe.commit(); // StrictMode may replay layout effects; this is not another parsed commit.
    const root=document.createElement('div');const row=document.createElement('div');row.dataset.messageClientId='PRIVATE_MESSAGE';root.append(row);
    const rect=()=>({left:0,top:0,right:100,bottom:100,width:100,height:100} as DOMRect);root.getBoundingClientRect=rect;row.getBoundingClientRect=rect;
    reportReplyRowsCommittedInViewport('PRIVATE_SESSION',root);stop();
    expect(events.map(e=>e.name)).toEqual(['stream.recv','stream.enqueue','stream.flush','stream.parse','stream.commit','stream.dom-proxy']);
    expect(events.find(e=>e.name==='stream.parse')).toMatchObject({operationId,rangeStart:10,rangeEnd:27,animation:true});
    expect(events.every(e=>e.operationId===operationId)).toBe(true);
    expect(JSON.stringify(events.filter(e=>e.name!=='stream.recv'))).not.toContain('PRIVATE');
  } finally {stop();window.electronAPI=previous;setDataOwnerGeneration(null);vi.unstubAllGlobals();}
});

// Production receipt -> actual unified parse/commit. A consumed DOM receipt used
// to erase the exact message owner before its final Markdown parse (live null commit).
it('retains ingress ownership for final parsing after DOM receipt consumption without replaying delivery', () => {
  vi.useFakeTimers(); const previous=window.electronAPI, events:RendererCollectionEvent[]=[];
  let capture='parse-original-window';
  window.electronAPI={performanceTrace:{replyReceiptRecordingId:()=>null,collectionWindowId:()=>capture}} as unknown as Window['electronAPI'];
  setDataOwnerGeneration('parse-owner',601); vi.stubGlobal('CSS',{escape:(s:string)=>s});
  const stop=installContinuousCollection(batch=>events.push(...batch));
  try {
    noteReplyStreamDeltaIngress('parse-session','parse-message');
    noteReplyStreamBatchApplied('parse-session','parse-message');
    const operationId=replyStreamOperation('parse-session','parse-message');expect(operationId).toBeTruthy();
    const root=document.createElement('div'),row=document.createElement('div');row.dataset.messageClientId='parse-message';root.append(row);
    const rect=()=>({left:0,top:0,right:100,bottom:100,width:100,height:100} as DOMRect);root.getBoundingClientRect=rect;row.getBoundingClientRect=rect;
    reportReplyRowsCommittedInViewport('parse-session',root);
    capture='parse-next-window';
    const retained=replyStreamOperation('parse-session','parse-message');
    const probe=createMarkdownCollectionProbe(retained,0,5,false,true,true);
    unified().use(remarkParse).use(probe.plugin).parse('final');probe.commit();probe.commit();
    reportReplyRowsCommittedInViewport('parse-session',root);stop();
    expect(retained).toBe(operationId);
    expect(events.filter(e=>e.name==='stream.commit')).toEqual([expect.objectContaining({operationId,collectionWindowId:'parse-original-window'})]);
    expect(events.filter(e=>e.name==='stream.dom-proxy')).toHaveLength(1);
    expect(replyStreamOperation('parse-session','unseen-message')).toBeUndefined();
  } finally {stop();window.electronAPI=previous;setDataOwnerGeneration(null);vi.unstubAllGlobals();}
});

it('never revives parse ownership after owner or recording change, expiry, or collection disable', () => {
  vi.useFakeTimers();const previous=window.electronAPI;let recording='parse-recording-a';
  window.electronAPI={performanceTrace:{replyReceiptRecordingId:()=>recording}} as unknown as Window['electronAPI'];
  setDataOwnerGeneration('parse-boundary-owner',602);const stop=installContinuousCollection(()=>{});
  try {
    noteReplyStreamDeltaIngress('same-session','same-message');
    const first=replyStreamOperation('same-session','same-message');expect(first).toBeTruthy();
    expect(replyStreamOperation('different-session','same-message')).toBeUndefined();
    recording='parse-recording-b';expect(replyStreamOperation('same-session','same-message')).toBeUndefined();
    noteReplyStreamDeltaIngress('same-session','same-message');expect(replyStreamOperation('same-session','same-message')).not.toBe(first);
    setDataOwnerGeneration('parse-boundary-owner',603);expect(replyStreamOperation('same-session','same-message')).toBeUndefined();
    noteReplyStreamDeltaIngress('same-session','same-message');vi.advanceTimersByTime(120_001);
    expect(replyStreamOperation('same-session','same-message')).toBeUndefined();
    noteReplyStreamDeltaIngress('same-session','same-message');stop();
    expect(replyStreamOperation('same-session','same-message')).toBeUndefined();
  } finally {stop();window.electronAPI=previous;setDataOwnerGeneration(null);}
});

it('never attributes a discarded older same-session result to the accepted row version', () => {
  vi.useFakeTimers(); const events:RendererCollectionEvent[]=[];
  const stop=installContinuousCollection(batch=>events.push(...batch));
  const oldRow={clientId:'same-message'},newRow={clientId:'same-message'};
  const root=document.createElement('div'),element=document.createElement('div');element.dataset.messageClientId='same-message';root.dataset.scrollContainer='';root.append(element);
  const rect=()=>({top:0,bottom:100,width:100,height:100} as DOMRect);root.getBoundingClientRect=rect;element.getBoundingClientRect=rect;
  try {
    bindDatabaseResultRows([newRow],'db:1000000000000:2'); // newer request returns and is accepted first
    bindDatabaseResultRows([oldRow],'db:1000000000000:1'); // late stale result is discarded by caller
    databaseRenderedRowRef(newRow)!(element);
    noteDatabaseRendered(root);stop();
    expect(events.filter(e=>e.name==='db.render-proxy').map(e=>e.operationId)).toEqual(['db:1000000000000:2']);
  } finally {stop();}
});

// PR #15474 P2: the mounted tail row needs a display receipt beyond a long
// loaded prefix. The previous exact-identity unit only mounted one source row.
it('records a visible database row after 512 earlier loaded rows', async () => {
  vi.useFakeTimers();
  const events: RendererCollectionEvent[] = [];
  const stop = installContinuousCollection(batch => events.push(...batch));
  try {
    const rows = Array.from({ length: 513 }, (_, index) => ({ clientId: `history-${index}` }));
    const tail = rows[512]!;
    const root = document.createElement('div');
    const element = document.createElement('div');
    element.dataset.messageClientId = tail.clientId;
    root.dataset.scrollContainer = '';
    root.append(element);
    const rect = () => ({ top: 0, bottom: 100, width: 100, height: 100 } as DOMRect);
    root.getBoundingClientRect = rect;
    element.getBoundingClientRect = rect;
    bindDatabaseResultRows(rows, 'db:1000000000000:513');
    databaseRenderedRowRef(tail)!(element);
    // The child viewport may commit without a new parent layout effect.
    await Promise.resolve();
    noteDatabaseRendered(root);
    stop();
    expect(events.filter(event => event.name === 'db.render-proxy')).toEqual([
      expect.objectContaining({ operationId: 'db:1000000000000:513', count: 1 }),
    ]);
  } finally {
    stop();
  }
});

// A stopped D05 collector must not replay rows whose callback was committed or
// created in its prior capture. Real refs for two rows from one query share a
// callback, so unmounting one must keep the other's display evidence. DOM unit.
it('ignores stale render receipts after collection restarts and cleans up each row independently', async () => {
  vi.useFakeTimers();
  const events: RendererCollectionEvent[] = [];
  const send = (batch: RendererCollectionEvent[]) => events.push(...batch);
  const stopOld = installContinuousCollection(send);
  const oldRow = { clientId: 'old-row' };
  const root = document.createElement('div');
  root.dataset.scrollContainer = '';
  const rect = () => ({ top: 0, bottom: 100, width: 100, height: 100 } as DOMRect);
  root.getBoundingClientRect = rect;
  const mount = () => {
    const element = document.createElement('div');
    element.getBoundingClientRect = rect;
    root.append(element);
    return element;
  };
  bindDatabaseResultRows([oldRow], 'db:1000000000000:21');
  const oldRef = databaseRenderedRowRef(oldRow)!;
  const removeOld = oldRef(mount());
  stopOld();
  expect(databaseRenderedRowRef(oldRow)).toBeUndefined();
  const stopCurrent = installContinuousCollection(send);
  try {
    const [first, second] = [{ clientId: 'new-row-a' }, { clientId: 'new-row-b' }];
    bindDatabaseResultRows([first, second], 'db:1000000000000:22');
    const firstRef = databaseRenderedRowRef(first)!;
    const secondRef = databaseRenderedRowRef(second)!;
    const firstElement = mount();
    const firstMeasure = vi.spyOn(firstElement, 'getBoundingClientRect');
    const removeFirst = firstRef(firstElement);
    const secondElement = mount();
    const secondMeasure = vi.spyOn(secondElement, 'getBoundingClientRect');
    const removeSecond = secondRef(secondElement);
    if (typeof removeFirst === 'function') removeFirst();
    await Promise.resolve();
    stopCurrent();
    if (typeof removeSecond === 'function') removeSecond();
    expect(firstMeasure).not.toHaveBeenCalled();
    expect(secondMeasure).toHaveBeenCalledTimes(1);
    expect(events.filter(event => event.name === 'db.render-proxy')).toEqual([
      expect.objectContaining({ operationId: 'db:1000000000000:22', count: 1 }),
    ]);
  } finally {
    if (typeof removeOld === 'function') removeOld();
    stopCurrent();
  }
});

it('preserves exact provenance through accepted copied rows and distinguishes an empty result from DOM display', () => {
  vi.useFakeTimers();const events:RendererCollectionEvent[]=[];const stop=installContinuousCollection(batch=>events.push(...batch));
  const source={clientId:'row'},old={clientId:'row'},empty:object[]=[];
  bindDatabaseResultRows([source],'db:1000000000000:51');bindDatabaseResultRows([old],'db:1000000000000:50');bindDatabaseResultRows(empty,'db:1000000000000:52');
  const copy=inheritDatabaseResultIdentity(source,{...source});
  const root=document.createElement('div'),element=document.createElement('div');element.dataset.messageClientId='row';root.dataset.scrollContainer='';root.append(element);
  const rect=()=>({top:0,bottom:50,width:100,height:50} as DOMRect);root.getBoundingClientRect=rect;element.getBoundingClientRect=rect;
  try{databaseRenderedRowRef(copy)!(element);noteDatabaseRendered(root);noteDatabaseResultAccepted(empty);stop();
    expect(events.filter(e=>e.name==='db.render-proxy').map(e=>e.operationId)).toEqual(['db:1000000000000:51']);
    expect(events.find(e=>e.name==='db.result-accepted')).toMatchObject({operationId:'db:1000000000000:52',count:0});
  }finally{stop();}
});

it('production preload flush barrier keeps the actual observer alive across the scene gap', () => {
  vi.useFakeTimers();const prior=window.electronAPI;const handlers=new Map<string,(event:unknown,...args:unknown[])=>void>();const sent:Array<{channel:string;args:unknown[]}>=[];
  const bridge=createCollectionPreloadBridge({on:(name,fn)=>handlers.set(name,fn),send:(channel,...args)=>sent.push({channel,args}),invoke:async()=>({})});
  window.electronAPI={performanceTrace:bridge.api} as Window['electronAPI'];let stop:(()=>void)|undefined;
  const off=bridge.api.onCollectionState!(enabled=>{if(enabled&&!stop)stop=installContinuousCollection(bridge.api.collection!);if(!enabled){stop?.();stop=undefined;}});
  const state=(enabled:boolean,token?:string,id?:string,mode?:string)=>handlers.get('performance-trace:collection')!(null,enabled,token,id,mode);
  try{
    state(true,undefined,'a');expect(sent.at(-1)?.args[0]).toEqual({type:'collection-ready'});sent.length=0;recordContinuousCollection('stream.recv',{operationId:'stream:1000000000000:321'});
    state(false,'barrier',undefined,'flush');expect(continuousCollectionEnabled()).toBe(true);expect(bridge.enabled()).toBe(true);
    recordContinuousCollection('stream.store',{operationId:'stream:1000000000000:321'}); // while Main is between writers
    state(true,undefined,'b');recordContinuousCollection('stream.commit',{operationId:'stream:1000000000000:321'});
    recordContinuousCollection('stream.recv',{operationId:'stream:1000000000000:322'});state(false,'final',undefined,'stop');
    const rows=sent.filter(s=>s.channel==='performance-trace:collection').flatMap(s=>s.args[0] as RendererCollectionEvent[]);
    expect(rows.map(r=>r.collectionWindowId)).toEqual(['a','a','a','b']);expect(continuousCollectionEnabled()).toBe(false);
    expect(sent[0].channel).toBe('performance-trace:collection');expect(sent[1].args[0]).toBe('barrier');
  }finally{stop?.();off();window.electronAPI=prior;}
});
it('does not acknowledge a flush callback failure as a complete renderer drain',()=>{
  const handlers=new Map<string,(event:unknown,...args:unknown[])=>void>(),send=vi.fn();
  const bridge=createCollectionPreloadBridge({on:(name,fn)=>handlers.set(name,fn),send,invoke:async()=>({})});
  const off=bridge.api.onCollectionFlush!(()=>{throw Error('private failure');});
  expect(()=>handlers.get('performance-trace:collection')!(null,false,'barrier',undefined,'flush')).not.toThrow();
  expect(send).not.toHaveBeenCalled();
  off();handlers.get('performance-trace:collection')!(null,false,'next',undefined,'flush');
  expect(send).toHaveBeenCalledWith('performance-trace:collection-control','next');
});

// Actual collector catches ordinary transport errors; its final barrier must still
// withhold ACK. A synthetic throwing listener alone did not cover this path.
it.each(['flush','stop'])('rejects the actual collector final send failure during %s without leaking into business callbacks',mode=>{
  vi.useFakeTimers();const prior=window.electronAPI;
  const handlers=new Map<string,(event:unknown,...args:unknown[])=>void>(),sent:unknown[]=[];
  const bridge=createCollectionPreloadBridge({on:(name,fn)=>handlers.set(name,fn),send:(channel,...args)=>{
    if(channel==='performance-trace:collection')throw Error('private transport failure');
    sent.push(args[0]);
  },invoke:async()=>({})});
  window.electronAPI={performanceTrace:bridge.api} as Window['electronAPI'];let stop:(()=>void)|undefined;
  const off=bridge.api.onCollectionState!(enabled=>{if(enabled&&!stop)stop=installContinuousCollection(bridge.api.collection!);if(!enabled){stop?.();stop=undefined;}});
  try{
    handlers.get('performance-trace:collection')!(null,true,undefined,'owned-window');sent.length=0;
    expect(()=>recordContinuousCollection('stream.recv',{operationId:'stream:1000000000000:9901'})).not.toThrow();
    expect(()=>handlers.get('performance-trace:collection')!(null,false,'must-not-ack',undefined,mode)).not.toThrow();
    expect(sent).not.toContain('must-not-ack');
    if(mode==='stop'){expect(continuousCollectionEnabled()).toBe(false);expect(vi.getTimerCount()).toBe(0);}
  }finally{stop?.();off();window.electronAPI=prior;}
});
