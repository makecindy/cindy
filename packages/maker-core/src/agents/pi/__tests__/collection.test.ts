import { describe, expect, it, vi } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac } from 'node:crypto';
import { PI_REQUEST_COLLECTION_SOURCE, installPiRequestCollection } from '../collection-source.js';
import { collectPiRequestReceipt } from '../collection-receipt.js';
import { serializedImageMeasurements } from '../../../serialized-image-observation.js';
import { configureEngineObservation, engineObservationDiagnostics, observationError } from '../../../observability.js';
import { bindPiObservationOwner, observePiEvent, observePiToolResult } from '../event-observation.js';
import { validatePerformanceObservation, type PerformanceObservation } from '@cindy/maker-shared/performance-observation';
import { collectionEnabled, resolveCollectionPolicy } from '@cindy/maker-shared/performance-sdk';

// M07/M08 fixture: generated production extension hook, concurrent request scopes and fail-soft privacy.
// Existing translator tests cannot see final fetch args, retry ancestry, provider stream or runtime salt.
describe('Pi native request collection', () => {
  it('captures complete native tool request before execution without reading payloads, and obeys off',()=>{
    const rows:PerformanceObservation[]=[];
    const stop=configureEngineObservation({sink:e=>rows.push(e),processInstanceId:'native-request-test',policy:resolveCollectionPolicy({defaultEnabled:true,environment:{}})});
    const owner={};bindPiObservationOwner(owner,{operationId:'operation',attemptId:'attempt'},'runtime');
    try{
      const call={id:'native-call',get arguments(){throw Error('private args must not be read');}};
      observePiEvent(owner,{type:'message_update',assistantMessageEvent:{type:'toolcall_end',toolCall:call}},'operation');
      const request=rows.find(r=>r.eventName==='tool.request');
      expect(request?.attributes).toMatchObject({callId:'native-call',boundary:'native-tool-request-to-host-result'});
      expect(request?.operationId).toBe('operation');expect(JSON.stringify(rows)).not.toContain('private args');
    }finally{stop();}
    const off=configureEngineObservation({sink:e=>rows.push(e),processInstanceId:'native-request-test',policy:resolveCollectionPolicy({defaultEnabled:false,environment:{}})});
    try{const before=rows.length;observePiEvent(owner,{type:'message_update',get assistantMessageEvent(){throw Error('disabled delta accessed');}},'operation');expect(rows).toHaveLength(before);}finally{off();}
  });
  it.each(['return','throw','clock'] as const)('settles incomplete thinking without changing iterator outcome: %s', async mode => {
    const frames: Record<string, unknown>[]=[];
    let now=20;const clock=vi.spyOn(performance,'now').mockImplementation(()=>now);
    const failure=new Error('private native error');
    const provider={async *stream(){yield {type:'thinking_start',contentIndex:0};
      if(mode==='throw')throw failure;
      now=10;yield {type:'thinking_end',contentIndex:0};}};
    const ctx={modelRegistry:{runtime:{prepareRequest:async()=>({provider})}},ui:{notify:(raw:string)=>frames.push(JSON.parse(raw.slice(2)))}};
    try {
      installPiRequestCollection({on(){}},{AsyncLocalStorage,createHmac,images:serializedImageMeasurements,
        environment:{CINDY_COLLECTION_KEY:'aa'.repeat(32),CINDY_COLLECTION_DOMAIN:'test'},surface:{fetch:()=>{}},prefix:'x:'})!.install(ctx);
      const p=await ctx.modelRegistry.runtime.prepareRequest(),it=p.provider.stream()[Symbol.asyncIterator]();
      await it.next();
      if(mode==='return')await it.return(undefined);
      else if(mode==='throw')await expect(it.next()).rejects.toBe(failure);
      else await it.next();
      const timing=frames.filter(f=>f.phase==='reasoning-timing');
      expect(timing).toHaveLength(1);expect(timing[0].pairStatus).toBe(mode==='clock'?'clock-invalid':'missing-end');
      expect(timing[0].observedReasoningStreamDuration).toBeNull();
      expect(JSON.stringify(frames)).not.toContain('private native error');
    } finally {clock.mockRestore();}
  });
  // Unit through actual runtime provider iterator: timing is observed stream
  // delivery, never vendor-internal reasoning or first text latency. Missing
  // block endpoints and provider token fields must stay missing.
  it('pairs thinking receipt timing and preserves request-total cache provenance', async () => {
    const frames: Record<string, unknown>[] = [], rows: PerformanceObservation[] = [];
    let now = 10; const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const surface = {fetch:async () => ({status:200})};
    const raw = [{type:'thinking_start',contentIndex:0}, {type:'thinking_end',contentIndex:0},
      {type:'thinking_end',contentIndex:1}, {type:'thinking_start',contentIndex:2},
      {type:'done',message:{usage:{input:4,output:3,reasoning:2,cacheRead:20,cacheWrite:5}}}];
    const provider = {async *stream() {
      await surface.fetch();
      for (const event of raw) { now += 5; yield event; }
    }};
    const ctx = {modelRegistry:{runtime:{prepareRequest:async()=>({provider})}},ui:{notify:(text:string)=>frames.push(JSON.parse(text.slice(2)))}};
    const stop=configureEngineObservation({sink:e=>rows.push(e),processInstanceId:'thinking',tier:'fixture'});
    try {
      installPiRequestCollection({on(){}},{AsyncLocalStorage,createHmac,images:serializedImageMeasurements,
        environment:{CINDY_COLLECTION_KEY:'ab'.repeat(32),CINDY_COLLECTION_DOMAIN:'test'},surface,prefix:'x:'})!.install(ctx);
      const prepared=await ctx.modelRegistry.runtime.prepareRequest();
      const received=[];for await(const event of prepared.provider.stream())received.push(event);
      expect(received).toEqual(raw); received.forEach((event,i)=>expect(event).toBe(raw[i]));
      for(const frame of frames)collectPiRequestReceipt(frame,'runtime',{operationId:'op',attemptId:'send'});
      const timing=rows.filter(e=>e.eventName==='pi.request.reasoning-timing');
      expect(timing.map(e=>e.attributes?.pairStatus)).toEqual(['paired','missing-start','missing-end']);
      expect(timing[0].measurements).toEqual(expect.arrayContaining([expect.objectContaining({name:'observedReasoningStreamDuration',value:5}),expect.objectContaining({name:'reasoningDuration',value:null})]));
      expect(timing.slice(1).every(e=>e.measurements.every(m=>m.value===null))).toBe(true);
      expect(rows.find(e=>e.eventName==='pi.request.cache-usage')?.measurements).toEqual(expect.arrayContaining([expect.objectContaining({name:'cachedTokens',value:20})]));
      expect(rows.find(e=>e.eventName==='pi.request.usage')?.measurements).toEqual(expect.arrayContaining([expect.objectContaining({name:'reasoningTokens',value:2})]));
      expect(engineObservationDiagnostics().reasons['invalid-event']??0).toBe(0);
    } finally {stop();clock.mockRestore();}
  });
  // six01 actual tool attempts were orphaned from host send. Unit producer boundary:
  // first/subsequent message and tool result must retain real ancestry; no unbound host IDs.
  it('preserves bound host ancestry through translator messages and tool results', () => {
    const events: PerformanceObservation[] = [];
    const stop = configureEngineObservation({ sink: e => events.push(e), processInstanceId: 'lineage', tier: 'fixture' });
    const owner = {};
    try {
      bindPiObservationOwner(owner, { operationId: 'turn', attemptId: 'send', parentSpanId: 'prepare' }, 'runtime');
      observePiToolResult(owner, 'before-message', 'private result', false);
      expect(events.at(-1)).toMatchObject({ attemptId: 'send', parentSpanId: 'prepare' });
      for (const callId of ['first', 'second']) {
        observePiEvent(owner, { type: 'message_start', message: { role: 'assistant' } }, 'turn');
        observePiEvent(owner, { type: 'tool_execution_start', toolCallId: callId, toolName: 'read', args: {} }, 'turn');
        observePiToolResult(owner, callId, 'private result', false);
      }
      const responses = events.filter(e => e.eventName === 'pi.response.start');
      expect(responses).toHaveLength(2);
      expect(responses[0].parentSpanId).toBe('send');
      expect(responses[1].parentSpanId).toBe(responses[0].attemptId);
      for (const [index, callId] of ['first', 'second'].entries()) {
        const pair = events.filter(e => e.attributes?.callId === callId);
        expect(pair).toHaveLength(2);
        for (const row of pair) expect(row).toMatchObject({ operationId: 'turn', attemptId: responses[index].attemptId, parentSpanId: responses[index].parentSpanId });
      }
      const unbound = {};
      observePiToolResult(unbound, 'unbound-result', 'private result', false);
      expect(events.at(-1)?.attemptId ?? null).toBeNull();
      expect(events.at(-1)?.parentSpanId ?? null).toBeNull();
      observePiEvent(unbound, { type: 'message_start', message: { role: 'assistant' } }, 'unbound-turn');
      expect(events.at(-1)?.parentSpanId ?? null).toBeNull();
      expect(engineObservationDiagnostics().reasons).toEqual({});
      expect(events.flatMap(validatePerformanceObservation)).toEqual([]);
      expect(JSON.stringify(events)).not.toContain('private result');
    } finally { stop(); }
  });
  // SDK unit regression: generated native source must honor serialized policy before image/hash work,
  // preserve exact fetch arguments, and keep requested/wire/usage D10 independent of D09.
  it.each(['off', 'D06', 'D10'] as const)('gates native work by captured policy: %s', async mode => {
    const frames: Record<string, unknown>[] = [];
    const policy = resolveCollectionPolicy({ defaultEnabled: mode !== 'off', environment: {}, host: {
      capabilities: Object.fromEntries(['D06','D07','D08','D09','D10','D12','D15'].map(key => [key, key === mode])),
    } });
    const body = JSON.stringify({model:'private-model',reasoning_effort:'low',system:'private-system'});
    const init = {body, method:'POST'};
    const response = {status:200};
    let sends = 0, images = 0, hashes = 0;
    const originalFetch = async (_url: string, actual: unknown) => { expect(actual).toBe(init); sends++; return response; };
    const surface = {fetch: originalFetch};
    const provider = {async *stream(_model?: unknown, _messages?: unknown, _options?: unknown) {
      expect([_model, _messages, _options]).toEqual([undefined, undefined, {reasoning:'high'}]);
      expect(await surface.fetch('http://fixture/v1/messages', init)).toBe(response);
      yield {type:'done',message:{usage:{input:7,output:3}}};
    }};
    const prepareRequest = async () => ({provider});
    const ctx = {modelRegistry:{runtime:{prepareRequest}},ui:{notify:(raw:string)=>frames.push(JSON.parse(raw.slice(2)))}};
    const generated = new Function('Buffer', PI_REQUEST_COLLECTION_SOURCE + ';return installPiRequestCollection;')(Buffer) as typeof installPiRequestCollection;
    const environment = {CINDY_COLLECTION_KEY:'12'.repeat(32),CINDY_COLLECTION_DOMAIN:'run:policy',CINDY_COLLECTION_POLICY:JSON.stringify(policy)};
    const helper = generated({on(){}}, {AsyncLocalStorage,createHmac:(...args:Parameters<typeof createHmac>)=>{hashes++;return createHmac(...args);},
      images:()=>{images++;throw new Error('disabled image scan');},isEnabled:collectionEnabled,environment,surface,prefix:'x:'});
    helper?.install(ctx);
    expect(environment.CINDY_COLLECTION_POLICY).toBeUndefined();
    if(mode==='off'){expect(surface.fetch).toBe(originalFetch);expect(ctx.modelRegistry.runtime.prepareRequest).toBe(prepareRequest);}
    const prepared=await ctx.modelRegistry.runtime.prepareRequest();
    for await(const event of prepared.provider.stream(undefined,undefined,{reasoning:'high'})) expect(event.type).toBe('done');
    expect(sends).toBe(1);expect(images).toBe(0);expect(hashes).toBe(mode==='D10'?1:0);
    expect(frames.some(e=>['structure','segment','cache-marker'].includes(String(e.phase)))).toBe(false);
    if(mode==='off') expect(frames).toEqual([]);
    if(mode==='D10') {
      expect(frames.find(e=>e.phase==='reasoning')).toMatchObject({requestedReasoning:'high',wireReasoning:'low'});
      expect(frames.find(e=>e.phase==='usage')).toMatchObject({input:7,output:3});
    }
    expect(JSON.stringify(frames)).not.toMatch(/private-model|private-system/);
  });
  it.each(['failed','cancelled'])('pairs preparation %s without claiming a provider request or altering the error', async outcome => {
    const frames: Record<string,unknown>[]=[];
    const error=outcome==='cancelled'?new DOMException('private prepare content','AbortError'):new Error('private prepare content');
    const ctx={modelRegistry:{runtime:{prepareRequest:async()=>{throw error;}}},ui:{notify:(raw:string)=>frames.push(JSON.parse(raw.slice(2)))}};
    let sends=0;
    const helper=installPiRequestCollection({on(){}},{AsyncLocalStorage,createHmac,images:serializedImageMeasurements,
      environment:{CINDY_COLLECTION_KEY:'23'.repeat(32),CINDY_COLLECTION_DOMAIN:'run:prepare'},surface:{fetch:()=>{sends++;}},prefix:'x:'});
    helper!.install(ctx);
    await expect(ctx.modelRegistry.runtime.prepareRequest()).rejects.toBe(error);
    expect(frames.map(e=>e.phase)).toEqual(['preparation-start','preparation-end']);
    expect(frames[1].errorClass).toBe(outcome==='cancelled'?'cancelled':'preparation-error');
    expect(sends).toBe(0);
    const events:PerformanceObservation[]=[];
    const stop=configureEngineObservation({sink:e=>events.push(e),processInstanceId:'prepare',tier:'fixture'});
    try {for(const frame of frames)collectPiRequestReceipt(frame,'runtime',{operationId:'turn',scenarioId:'A',windowId:'A'});}finally{stop();}
    expect(events.map(e=>e.eventName)).toEqual(['pi.preparation-start','pi.preparation-end']);
    expect(events.every(e=>e.attributes?.providerDispatched===false)).toBe(true);
    expect(events.flatMap(validatePerformanceObservation)).toEqual([]);
    expect(JSON.stringify(events)).not.toContain('private prepare content');
  });
  it('preserves serialized fetch arguments and stream identity while separating SDK calls from physical IO', async () => {
    const frames: Record<string, unknown>[] = [];
    const events: PerformanceObservation[] = [];
    const key = '12'.repeat(32);
    const environment = { CINDY_COLLECTION_KEY: key, CINDY_COLLECTION_DOMAIN: 'run:fixture' };
    const inputs: unknown[][] = [];
    const response = { status: 200 };
    const surface = { fetch: (...args: unknown[]) => { inputs.push(args); return Promise.resolve(response); } };
    const handlers: Record<string, (event: unknown, ctx: unknown) => void> = {};
    const body = JSON.stringify({model:'private-model',system:[{text:'secret skill',cache_control:{type:'ephemeral',ttl:'1h'}}],
      tools:[{name:'secret-tool',input_schema:{type:'object'}}], reasoning_effort:'low'});
    const init = {body,method:'POST',headers:{Authorization:'secret-credential'},proxy:'http://fixture-proxy'};
    const message = { type:'done', message:{usage:{input:12,output:3,cacheRead:8}} };
    const original = { async *stream() {
      expect(await surface.fetch('http://fixture/v1/messages', init)).toBe(response);
      expect(await surface.fetch('http://fixture/v1/messages', init)).toBe(response);
      yield message;
    } };
    const ctx = {modelRegistry:{runtime:{prepareRequest:async()=>({provider:original})}},
      ui:{notify:(raw:string)=>frames.push(JSON.parse(raw.slice(2)))}};
    // Evaluate the exact emitted source, so a bundler helper leaking into .toString fails here.
    const generated = new Function('Buffer', PI_REQUEST_COLLECTION_SOURCE + ';return installPiRequestCollection;')(Buffer) as typeof installPiRequestCollection;
    generated({on:(name:string,handler:(event:unknown,ctx:unknown)=>void)=>{handlers[name]=handler;}},
      {AsyncLocalStorage,createHmac,images:serializedImageMeasurements,environment,surface,prefix:'x:'});
    expect(environment.CINDY_COLLECTION_KEY).toBeUndefined();
    handlers.session_start({},ctx);
    const prepared = await ctx.modelRegistry.runtime.prepareRequest();
    for await (const event of prepared.provider.stream()) expect(event).toBe(message);
    expect(inputs).toHaveLength(2);
    expect(inputs.every(args=>args[1]===init)).toBe(true);
    expect(frames.filter(frame=>frame.phase==='dispatch').map(f=>f.transportAttempt)).toEqual([1,2]);
    expect(JSON.stringify(frames)).not.toMatch(/secret|private-model|Authorization/);
    const stop=configureEngineObservation({sink:e=>events.push(e),processInstanceId:'test',tier:'fixture'});
    try { for (const frame of frames) collectPiRequestReceipt(frame,'runtime-A',{operationId:'product-turn',attemptId:'host-attempt'}); }
    finally {stop();}
    expect(events.flatMap(validatePerformanceObservation)).toEqual([]);
    expect(events.filter(e=>e.eventName==='pi.request.payload')).toHaveLength(2);
    expect(events.find(e=>e.eventName==='pi.request.payload')?.attributes?.route).toBe('explicit-proxy');
    expect(events.filter(e=>e.eventName==='pi.request.reasoning')).toHaveLength(2);
    expect(events.find(e=>e.eventName==='pi.request.usage')?.operationId).toBe('product-turn');
    expect(events.find(e=>e.eventName==='pi.request.usage')?.attemptId).toBe('runtime-A:1:2');
    expect(events.find(e=>e.eventName==='pi.request.payload')?.measurements.find(m=>m.name==='physicalRequestCount')?.value).toBeNull();
  });
  it('classifies bounded body-exceeds reasons without retaining echoed text', () => {
    expect(observationError({status:400,message:'400 request body exceeds max size secret'}).errorReason).toBe('body-exceeds');
    expect(observationError({status:400,message:'unknown parameter secret'}).errorReason).toBe('bad-request-unspecified');
    expect(observationError({status:413}).errorReason).toBe('payload-too-large');
    expect(JSON.stringify(observationError(new Error('outer', {cause:{status:400,message:'body exceeds secret'}})))).not.toContain('secret');
  });
  it('isolates concurrent provider scopes and compares A-B-A only within an explicit fingerprint domain', async () => {
    const capture = async () => {
      const frames: Record<string, unknown>[] = [];
      const surface = {fetch:async (url:string,init:{body:string})=>{expect(url).toContain('/messages');expect(init.body).toBeTruthy();return {status:200};}};
      const provider = {async *stream(model:string) {
        await Promise.resolve();
        await surface.fetch('http://fixture/v1/messages',{body:JSON.stringify({model,tools:[{name:'private-tool',cache_control:{type:'ephemeral'}}],
          messages:[{role:'user',content:[{type:'image',source:{type:'base64',data:'YWJj'},cache_control:{type:'ephemeral',ttl:'1h'}}]}]})});
        yield {type:'done',message:{usage:{input:model==='A'?11:22,output:1}}};
      }};
      const ctx = {modelRegistry:{runtime:{prepareRequest:async()=>({provider})}},ui:{notify:(raw:string)=>frames.push(JSON.parse(raw.slice(2)))}};
      const helper = installPiRequestCollection({on(){}},{AsyncLocalStorage,createHmac,images:serializedImageMeasurements,
        environment:{CINDY_COLLECTION_KEY:'23'.repeat(32),CINDY_COLLECTION_DOMAIN:'run:shared'},surface,prefix:'x:'});
      helper!.install(ctx);
      const consume = async(model:string)=>{const p=await ctx.modelRegistry.runtime.prepareRequest();for await(const event of p.provider.stream(model)) { expect(event.type).toBe('done'); }};
      for(const model of ['A','B','A']) await consume(model);
      await Promise.all([consume('A'),consume('B')]);
      return frames;
    };
    const one = await capture();
    const two = await capture();
    const structures = one.filter(e=>e.phase==='structure');
    expect(structures[2].modelTransition).toBe('A-B-A');
    expect(structures.map(e=>e.toolsetFingerprint)).toEqual(two.filter(e=>e.phase==='structure').map(e=>e.toolsetFingerprint));
    expect(one.filter(e=>e.phase==='usage').map(e=>[e.requestSequence,e.input])).toEqual([[1,11],[2,22],[3,11],[4,11],[5,22]]);
    expect(one.filter(e=>e.phase==='cache-marker').some(e=>e.source==='tool')).toBe(true);
    expect(one.filter(e=>e.phase==='cache-marker').some(e=>e.source==='image')).toBe(true);
    expect(one.every(e=>e.fingerprintDomain==='run:shared')).toBe(true);
    expect(JSON.stringify(one)).not.toMatch(/private-tool|YWJj/);
    const events:PerformanceObservation[]=[];
    const stop=configureEngineObservation({sink:e=>events.push(e),processInstanceId:'finite-dynamics',tier:'fixture'});
    try {
      for(const frame of one)collectPiRequestReceipt(frame,'runtime',{operationId:'A-B-A'});
      const owner={};
      for(const type of ['thinking_delta','toolcall_delta','future-vendor-delta'])observePiEvent(owner,{type:'message_update',assistantMessageEvent:{type}},'turn');
      observePiEvent(owner,{type:'agent_settled'},'turn');
      expect(engineObservationDiagnostics().reasons).toEqual({});
    } finally {stop();}
    expect(events.some(e=>e.attributes?.modelTransition==='A-B-A')).toBe(true);
    expect(events.filter(e=>e.eventName==='pi.message-update.batch').map(e=>e.attributes?.nativeEventType)).toEqual(['thinking_delta','toolcall_delta','unknown']);
  });
});
