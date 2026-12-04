import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectNativeTurn } from './turn-observation.js';
import { NativeInputObservations } from './agents/claude-code/native-input-observation.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { observeRuntimeProcess } from './runtime-observation.js';
import { channel } from 'node:diagnostics_channel';
import { configureEngineObservation, observeEngineSpan, observeEngineEvent, observationError,
  setEngineTurnOwner, clearEngineTurnOwner, captureEngineTurnOwner, updateEngineCollectionContext,
  captureEngineCollectionContext, withEngineObservationContext, engineObservationDiagnostics,
  engineObservationEnabled, engineObservationChildEnvironment } from './observability.js';
import { observeFetch, observeRequestStructure } from './request-observation.js';
import { validatePerformanceObservation, type PerformanceObservation } from '@cindy/maker-shared/performance-observation';
import { serializedImageMeasurements } from './serialized-image-observation.js';

// M07/M08 unit: production fetch/span hooks must preserve bytes, return/error identity and privacy.
// Existing response-boundary tests cannot detect duplicate physical counts or serialization changes.
// Minimum failures: wrapped 413, throwing sink, missing cache fields, one redirect transport event.
const records: PerformanceObservation[] = [];
afterEach(() => { configureEngineObservation(undefined); records.length = 0; });
const enable = () => configureEngineObservation({ sink: event => records.push(event), processInstanceId: 'fixture-process', tier: 'fixture', allowUnregisteredFixture: true });

describe('engine collection at production boundaries', () => {
  // Unit: actual child spawn/exit hook; delayed OS sampler must retain the
  // original scope and reject stale caches, reused/wrong PID and exited child.
  it.each(['valid','wrong-pid','old-cache','future-birth','exited','rejected'])('binds OS birth only to its live spawn: %s', async mode => {
    let finish!: (value: {pid:number;processCreationUnixMs:number;observedAtUnixMs:number}|null) => void;
    let fail!: (error: Error) => void;
    const pending = new Promise<{pid:number;processCreationUnixMs:number;observedAtUnixMs:number}|null>((resolve,reject)=>{finish=resolve;fail=reject;});
    const resolveProcessBirth = vi.fn(() => pending);
    configureEngineObservation({sink:e=>records.push(e),processInstanceId:'birth',scenarioId:'original',tier:'fixture',resolveProcessBirth});
    const wall = vi.spyOn(Date,'now').mockReturnValue(1000);
    const child = Object.assign(new EventEmitter(),{pid:77}) as unknown as ChildProcess;
    try {
      withEngineObservationContext({operationId:'spawn-op',attemptId:'spawn-attempt'},()=>observeRuntimeProcess(child,'pi'));
      child.emit('spawn');
      updateEngineCollectionContext({scenarioId:'new',windowId:'new',runId:'new'});
      await Promise.resolve();
      if(mode==='exited')child.emit('exit',0,null);
      if(mode==='rejected')fail(Error('secret error/profile path'));
      else finish({pid:mode==='wrong-pid'?88:77,processCreationUnixMs:mode==='future-birth'?1001:999,observedAtUnixMs:mode==='old-cache'?999:1002});
      await new Promise<void>(resolve=>setImmediate(resolve));
      expect(resolveProcessBirth).toHaveBeenCalledExactlyOnceWith(77);
      const create=records.find(e=>e.eventName==='runtime.create')!;
      expect(create.measurements.find(m=>m.name==='osStartTime')?.value).toBeNull();
      const birth=records.find(e=>e.eventName==='runtime.birth-confirmed');
      if(mode==='valid')expect(birth).toMatchObject({scenarioId:'original',operationId:'spawn-op',attributes:{pid:77,processCreationUnixMs:999,observedAtUnixMs:1002}});
      else {expect(birth).toBeUndefined();expect(records.some(e=>e.eventName==='runtime.birth-unavailable')).toBe(true);}
      expect(JSON.stringify(records)).not.toMatch(/secret error|profile path/);
    } finally {wall.mockRestore();}
  });
  // Unit: real Claude SDK input/result matching invokes terminal-only producer;
  // previously its legal enum was rejected. Full native coverage must dedup IDs,
  // never count status snapshots as tool invocations, and keep partial data null.
  it('accepts exact native coverage and measures only observed receipt lifetime/tools', () => {
    configureEngineObservation({sink:e=>records.push(e),processInstanceId:'native',tier:'fixture'});
    const now = vi.spyOn(performance, 'now'); let time = 10; now.mockImplementation(() => time);
    try {
      const input = new NativeInputObservations();
      input.accepted('input', collectNativeTurn(undefined,{operationId:'op',attemptId:'send'}));
      const terminal = input.terminal({type:'result',uuid:'result',session_id:'session',user_message_uuid:'input',user_message_uuids:['input']})!;
      time = 15; terminal.onClosed(); terminal.onClosed();
      expect(records.filter(e=>e.eventName==='turn.native-accepted')).toHaveLength(1);
      const end = records.find(e=>e.eventName==='turn.native-closed')!;
      expect(end.attributes?.coveragePhase).toBe('terminal-only');
      expect(end.measurements).toEqual(expect.arrayContaining([
        expect.objectContaining({name:'duration',value:5,unit:'ms'}),
        expect.objectContaining({name:'toolCount',value:null,missingReason:'terminal-only-coverage'}),
      ]));
      const full = collectNativeTurn(undefined,{operationId:'full'})!.onAccepted({engine:'codex',threadId:'t',turnId:'r'})!;
      for (const runtimeActivity of [undefined,undefined,'snapshot']) full.onEvent({type:'tool_use',source:'codex',data:{toolUseId:'tool',runtimeActivity}});
      time = 24; full.onClosed();
      expect(records.at(-1)?.measurements).toEqual(expect.arrayContaining([expect.objectContaining({name:'toolCount',value:1})]));
      const partial = collectNativeTurn(undefined,{operationId:'partial'})!.onAccepted({engine:'codex',threadId:'t',turnId:'partial'})!;
      partial.onEvent({type:'tool_use',source:'codex',data:{}});
      time=1;partial.onClosed();
      expect(records.at(-1)?.attributes?.toolCountCoverage).toBe('identity-unavailable');
      expect(records.at(-1)?.measurements.every(m=>m.value===null)).toBe(true);
      expect(records.at(-1)?.measurements.find(m=>m.name==='duration')?.missingReason).toBe('clock-invalid');
      expect(engineObservationDiagnostics().reasons['invalid-event'] ?? 0).toBe(0);
      expect(JSON.stringify(records)).not.toContain('"session"');
    } finally { now.mockRestore(); }
  });
  // SDK migration: actual wrapper must distinguish disabled/invalid from missing data and preserve terminal policy.
  it('rejects unregistered production events and sensitive unknown fields even for known points', () => {
    configureEngineObservation({sink:e=>records.push(e),processInstanceId:'strict',tier:'real-path'});
    observeEngineEvent('unregistered-production-point','D06','test',{privateText:'never retained'});
    observeEngineEvent('request.payload','D08','test',{privateText:'never retained'});
    expect(records).toEqual([]);
    expect(engineObservationDiagnostics().reasons).toMatchObject({'unknown-point':1,'invalid-event':1});
  });
  // SDK contract: fixture tier alone must not open the writer; both explicit switches are required.
  // Unit through production wrappers: custom span plus a malformed known fingerprint is the minimal privacy regression.
  it.each([
    { tier: 'fixture' as const, allowUnregisteredFixture: false, accepted: false },
    { tier: 'real-path' as const, allowUnregisteredFixture: true, accepted: false },
    { tier: 'fixture' as const, allowUnregisteredFixture: true, accepted: true },
  ])('requires explicit fixture opt-in for custom spans: $tier/$allowUnregisteredFixture', config => {
    configureEngineObservation({ sink: e => records.push(e), processInstanceId: 'extension', ...config });
    expect(observeEngineSpan('fixture.custom', 'D12', 'test', () => 29, { customFixtureField: 'synthetic' })).toBe(29);
    expect(records.map(e => e.eventName)).toEqual(config.accepted ? ['fixture.custom.start', 'fixture.custom.end'] : []);
    expect(engineObservationDiagnostics().reasons['unknown-point']).toBe(config.accepted ? 2 : 1);
    observeEngineEvent('request.payload', 'D08', 'test', { fingerprint: 'secret-unhashed' });
    observeEngineEvent('request.payload', 'D08', 'test', { unexpected: 'secret-field' });
    expect(engineObservationDiagnostics().reasons['invalid-event']).toBe(2);
    expect(JSON.stringify([records, engineObservationDiagnostics()])).not.toMatch(/secret-unhashed|secret-field/);
  });
  it('honors explicit config false over legacy1 and absolute legacy0 without installing observers', () => {
    const subscribed=channel('undici:request:create').hasSubscribers;
    for(const environment of [{CINDY_PERFORMANCE_COLLECTION:'1',CINDY_PERFORMANCE_CONFIG:'{"enabled":false}'},{CINDY_PERFORMANCE_COLLECTION:'0'}]) {
      configureEngineObservation({sink:e=>records.push(e),processInstanceId:'off',collection:{enabled:true},environment});
      expect(engineObservationEnabled()).toBe(false);
      expect(channel('undici:request:create').hasSubscribers).toBe(subscribed);
      expect(engineObservationChildEnvironment()).toEqual({});
      expect(observeEngineSpan('filesystem.read','D12','test',()=>17)).toBe(17);
      observeEngineEvent('request.payload','D08','test');
      expect(records).toHaveLength(0);
    }
    expect(engineObservationDiagnostics().totals.disabled).toBeGreaterThan(0);
  });
  // SDK lifecycle regression: enabled->off retains only an already-started request, then detaches.
  it('releases diagnostics after an in-flight terminal and does not create new off owners', async () => {
    configureEngineObservation({sink:e=>records.push(e),processInstanceId:'lifetime',environment:{}});
    let complete!: () => void;
    const request = {};
    const pending = observeFetch({source:'test',operationId:'retained'}, '{}', () => {
      channel('undici:request:create').publish({request});
      return new Promise<{status:number}>(resolve => { complete=()=>resolve({status:200}); });
    });
    configureEngineObservation({sink:e=>records.push(e),processInstanceId:'off',collection:{enabled:false},environment:{}});
    expect(channel('undici:request:create').hasSubscribers).toBe(true);
    setEngineTurnOwner('off-session',{operationId:'off-operation'});
    expect(captureEngineTurnOwner('off-session')).toBeUndefined();
    withEngineObservationContext({operationId:'off',attemptId:'off'},()=>channel('undici:request:create').publish({request:{}}));
    complete();await pending;
    expect(channel('undici:request:create').hasSubscribers).toBe(true);
    channel('undici:request:trailers').publish({request});
    expect(channel('undici:request:create').hasSubscribers).toBe(false);
    expect(records.filter(e=>e.eventName==='http.physical.start')).toHaveLength(1);
    expect(records.find(e=>e.eventName==='http.physical.end')?.operationId).toBe('retained');
    const restore=configureEngineObservation({sink:e=>records.push(e),processInstanceId:'temporary',environment:{}});
    expect(channel('undici:request:create').hasSubscribers).toBe(true);
    restore();
    expect(channel('undici:request:create').hasSubscribers).toBe(false);
  });
  it('captures paired filesystem policy before runtime reconfiguration and preserves cancellation', async () => {
    configureEngineObservation({sink:e=>records.push(e),processInstanceId:'pair',scenarioId:'A',tier:'fixture'});
    let done!:()=>void;
    const pending=observeEngineSpan('filesystem.read','D12','skill.verify',()=>new Promise<void>(resolve=>{done=resolve;}));
    configureEngineObservation({sink:e=>records.push(e),processInstanceId:'pair',scenarioId:'B',tier:'fixture',collection:{modules:{'engine.work':false}}});
    expect(observeEngineSpan('filesystem.read','D12','skill.verify',()=>11)).toBe(11);
    done();await pending;
    expect(records.map(e=>[e.eventName,e.scenarioId])).toEqual([['filesystem.read.start','A'],['filesystem.read.end','A']]);
    configureEngineObservation({sink:e=>records.push(e),processInstanceId:'cancel',tier:'fixture'});
    const error=new DOMException('secret cancellation','AbortError');
    await expect(observeEngineSpan('filesystem.read','D12','skill.verify',()=>Promise.reject(error))).rejects.toBe(error);
    expect(records.at(-1)?.attributes?.outcome).toBe('cancelled');
    expect(JSON.stringify(records)).not.toContain('secret cancellation');
  });
  // F01: reusing one runtime across scenes must not rewrite delayed HTTP/span callbacks.
  it('pins scene/window and explicit unknowns at operation creation across later trusted switches', async () => {
    enable();
    const beforeScene = captureEngineCollectionContext();
    expect(updateEngineCollectionContext({runId:'run',scenarioId:'A',windowId:'window-A'})).toBe(true);
    let finish!: (value:{status:number})=>void;
    const pending = observeFetch({source:'test',operationId:'A-request'}, '{}', () => new Promise<{status:number}>(resolve=>{finish=resolve;}));
    let endSpan!:()=>void;
    const span = observeEngineSpan('work','D12','test',()=>new Promise<void>(resolve=>{endSpan=resolve;}));
    setEngineTurnOwner('session',{operationId:'A-turn'});
    updateEngineCollectionContext({runId:'run',scenarioId:'B',windowId:'window-B'});
    observeEngineEvent('B-created','D06','test');
    finish({status:200});endSpan();await Promise.all([pending,span]);
    withEngineObservationContext(beforeScene,()=>observeEngineEvent('created-before-scene','D06','test'));
    expect(records.find(e=>e.eventName==='request.headers')).toMatchObject({scenarioId:'A',attributes:{windowId:'window-A'}});
    expect(records.find(e=>e.eventName==='work.end')).toMatchObject({scenarioId:'A',attributes:{windowId:'window-A'}});
    expect(captureEngineTurnOwner('session','A-turn')).toMatchObject({scenarioId:'A',windowId:'window-A'});
    expect(records.find(e=>e.eventName==='B-created')).toMatchObject({scenarioId:'B',attributes:{windowId:'window-B'}});
    expect(records.find(e=>e.eventName==='created-before-scene')?.scenarioId).toBeUndefined();
    expect(updateEngineCollectionContext({scenarioId:'private bad value'})).toBe(false);
    expect(captureEngineCollectionContext().scenarioId).toBe('B');
    expect(records.flatMap(validatePerformanceObservation)).toEqual([]);
  });
  it('does not invent a unique owner after its bounded association registry saturates', () => {
    enable();
    for (let i=0;i<17;i++) setEngineTurnOwner('same-session',{operationId:`instance:${i}`});
    for (let i=0;i<15;i++) clearEngineTurnOwner('same-session',`instance:${i}`);
    expect(captureEngineTurnOwner('same-session')).toBeUndefined();
  });
  // R02: independent producers share a process/clock; sink failures must remain visible as gaps.
  it('keeps its producer sequence across sink failure and reconfiguration', () => {
    enable();
    observeEngineEvent('before', 'D06', 'test');
    const before = records.at(-1)!;
    const restore = configureEngineObservation({ sink: () => { throw new Error('disk'); }, processInstanceId: 'fixture-process', tier:'fixture', allowUnregisteredFixture:true });
    observeEngineEvent('lost', 'D06', 'test');
    restore();
    observeEngineEvent('after', 'D06', 'test');
    const after = records.at(-1)!;
    expect(after.sequence).toBe(before.sequence! + 2);
    expect(after.sequenceScope).toBe('engine:fixture-process');
    expect(after.attributes?.producerId).toBe(after.sequenceScope);
    expect(after.clockDomain).toBe(before.clockDomain);
  });
  it('preserves request/result identity and records UTF8 bytes without contents', async () => {
    enable();
    const body = JSON.stringify({ model: 'model', messages: [{ role: 'system', content: '私密 prompt' }], reasoning_effort: 'low' });
    const response = { status: 200 };
    expect(await observeFetch({ source: 'test', operationId: 'op', route: 'direct' }, body, async () => response)).toBe(response);
    expect(records.find(e => e.eventName === 'request.payload')?.measurements[0].value).toBe(Buffer.byteLength(body));
    expect(JSON.stringify(records)).not.toContain('私密');
    expect(records.flatMap(validatePerformanceObservation)).toEqual([]);
    expect(records.filter(e => e.eventName === 'http.physical.start')).toHaveLength(0);
  });
  it.each([400, 413, 409, 429, 503])('preserves wrapped %s and reports only transport diagnostic requests', async status => {
    enable();
    const error = new Error('outer private', { cause: { status, message: 'secret request echoed' } });
    await expect(observeFetch({ source: 'test', operationId: 'op', attemptId: 'attempt' }, '{}', async () => {
      const request = { contentLength: 2 };
      channel('undici:request:create').publish({ request });
      channel('undici:request:bodySent').publish({ request });
      channel('undici:request:headers').publish({ request, response: { statusCode: status } });
      channel('undici:request:error').publish({ request, error });
      throw error;
    })).rejects.toBe(error);
    expect(records.filter(e => e.eventName === 'http.physical.start')).toHaveLength(1);
    expect(records.filter(e => e.eventName === 'http.physical.sent')).toHaveLength(1);
    expect(records.find(e => e.eventName === 'http.physical.start')?.source).toBe('undici:request:create');
    expect(records.find(e => e.eventName === 'request.failed')?.attributes?.httpStatus).toBe(status);
    expect(JSON.stringify(records)).not.toMatch(/private|secret request/);
    expect(observationError(error).httpStatus).toBe(status);
    expect(observationError({ httpStatus: status })).toEqual(observationError(error));
  });
  it('cannot let a failing sink change sync results, async results or cancellation', async () => {
    configureEngineObservation({ sink: () => { throw new Error('disk'); }, processInstanceId: 'fixture', tier: 'fixture' });
    expect(observeEngineSpan('compile', 'D03', 'test', () => 23)).toBe(23);
    expect(await observeFetch({ source: 'test' }, '{}', async () => ({ status: 200 }))).toEqual({ status: 200 });
    const cancelled = new DOMException('private', 'AbortError');
    await expect(observeFetch({ source: 'test' }, '{}', async () => { throw cancelled; })).rejects.toBe(cancelled);
  });
  it('counts optional wire tools without turning an unknown or legacy declaration into zero', () => {
    enable();
    const chat = { model:'fixture', messages:[{role:'user',content:'redacted'}] };
    const cases: [Record<string,unknown>, string | undefined, number | null][] = [
      [chat,'chat-completions',0], [{...chat,tools:[]},'chat-completions',0],
      [{...chat,tools:[{},{}]},'chat-completions',2], [{...chat,tools:null},'chat-completions',null],
      [{...chat,functions:[{}]},'chat-completions',null], [chat,undefined,null], [chat,'responses',null],
      [{model:'fixture'},'chat-completions',null], [chat,'anthropic-messages',0],
      [{model:'fixture',input:'hi'},'responses',0],
    ];
    for(const [body,wire,expected] of cases){
      observeRequestStructure(body,{source:'final-object',wire});
      const event=records.filter(e=>e.eventName==='request.cache-conditions').at(-1)!;
      expect(event.measurements.find(m=>m.name==='toolCount')).toMatchObject({
        value:expected,status:expected===null?'unavailable':'collected',
      });
    }
    expect(records.flatMap(validatePerformanceObservation)).toEqual([]);
  });
  it('separates encoded images from decoded bytes and never infers system cache hits', () => {
    enable();
    observeRequestStructure({ system: 'private-system', tools: [], messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJjZA==' } },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,YWJj' } },
    ] }] }, { source: 'final-object' });
    const images = records.find(e => e.eventName === 'request.images')!;
    expect(Object.fromEntries(images.measurements.map(m => [m.name, m.value]))).toMatchObject({ embeddedImageCount: 2, imageBase64Bytes: 12, imageDecodedBytes: 7 });
    expect(records.find(e => e.eventName === 'request.prompt-segment')?.attributes?.systemCacheHit).toBe('unknown');
    expect(JSON.stringify(records)).not.toMatch(/private-system|YWJj/);
  });
  it('scans serialized images without counting ordinary URLs or escaped tool data as images', () => {
    const body = JSON.stringify({ tools: [{ data: 'private\ntext', url: 'https://not-an-image.test' }], messages: [{ content: [
      { type: 'image', source: { data: 'YWJjZA==', media_type: 'image/png', type: 'base64' } },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,YWJj' } },
      { type: 'image_url', image_url: 'https://image.test' },
    ] }] });
    for (const value of [body, Buffer.from(body)]) expect(serializedImageMeasurements(value)).toEqual({
      embeddedImageCount: 2, externalImageCount: 1, imageBase64Bytes: 12, imageDecodedBytes: 7, complete: true,
    });
  });
  it('marks bounded traversal counts unavailable instead of reporting incomplete zeroes', () => {
    enable();
    let nested: unknown = { type: 'image', source: { type: 'base64', data: 'YWJj' } };
    for (let depth = 0; depth < 40; depth++) nested = { nested };
    observeRequestStructure({ nested }, { source: 'final-object' });
    const images = records.find(e => e.eventName === 'request.images')!;
    expect(images.attributes?.traversalComplete).toBe(false);
    expect(images.measurements.every(m => m.value === null && m.status === 'unavailable')).toBe(true);
    expect(records.flatMap(validatePerformanceObservation)).toEqual([]);
  });
  it('retains per-text cache markers and TTL without inventing provider hits', () => {
    enable();
    observeRequestStructure({ system: [{ text: 'private-cache-prefix', cache_control: { type: 'ephemeral', ttl: '1h' } }] }, { source: 'final-object' });
    expect(records.find(e => e.eventName === 'request.prompt-segment')?.attributes).toMatchObject({
      cacheMarker: 'ephemeral', cacheTtl: '1h', systemCacheHit: 'unknown', attribution: 'wire-field',
    });
    expect(JSON.stringify(records)).not.toContain('private-cache-prefix');
    expect(records.flatMap(validatePerformanceObservation)).toEqual([]);
  });
});
