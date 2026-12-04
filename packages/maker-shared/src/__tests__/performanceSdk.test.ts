import { describe, expect, it, vi } from 'vitest';
import { collectionMeasurement, createPerformanceSdk, resolveCollectionPolicy, validateLiveObservation, type PerformancePointDefinition } from '../performance/sdk.js';
import type { PerformanceObservation } from '../performanceObservation.js';
import { performanceCatalog } from '../performance/generated/catalog.js';

// Unit: pure SDK public ports, not an inventory guard. Protect internal SDK contract:
// disabled is lazy, terminal policy/owner cannot drift, observer faults cannot escape.
// No prior SDK tests existed. Minimal input is one paired point plus fake host ports.
const point: PerformancePointDefinition = {
  schemaVersion: 1, id: 'test.point', names: ['test.start', 'test.end'], capability: 'D01', module: 'test.module',
  description: 'injected registry only', platforms: ['test'], renderer: false, essential: false,
  measurements: { duration: { type: 'number', unit: 'ms', nullable: true, required: false, missing: 'clock' } },
  attributes: { owner: { type: 'string', nullable: false, required: false, privacy: 'public', missing: 'scope' } },
  producers: [{ file: 'fixture', symbol: 'fixture', mode: 'literal' }], validation: ['fixture'], lifecycle: { introduced: '1' },
};
const event = (eventName = 'test.start'): PerformanceObservation => ({ schemaVersion: 'collection-v1', eventName,
  capability: 'D01', source: 'test', processInstanceId: 'test', processRole: 'test', clockDomain: 'test', monotonicMs: 1,
  wallClockAnchor: { unixMs: 1, monotonicMs: 1, uncertaintyMs: null }, measurements: [], quality: { status: 'collected', tier: 'fixture' } });
const policy = (enabled = true) => resolveCollectionPolicy({ defaultEnabled: enabled, knownModules: ['test.module'] });

describe('collection SDK', () => {
  it('validates the persisted-message owner bridge without admitting raw session or message content', () => {
    const definition = performanceCatalog.find(p => p.id === 'desktop-stream.owner-binding')!;
    expect(definition).toBeDefined();
    const base = { ...event('stream.owner-binding'), capability: 'D11' as const,
      attributes: { sessionFingerprint: 'a'.repeat(64), messageFingerprint: 'b'.repeat(64),
        bindingStatus: 'bound', sessionInstanceId: 'actual-instance', turnGeneration: 1, turnAttemptToken: 1 } };
    expect(validateLiveObservation(base, definition)).toEqual([]);
    for (const attributes of [
      { ...base.attributes, sessionFingerprint: 'raw-session' },
      { ...base.attributes, messageFingerprint: 'c'.repeat(65) },
      { ...base.attributes, turnAttemptToken: 'not-an-auth-token' },
      { ...base.attributes, rawSessionId: 'private-session' },
      { ...base.attributes, messageText: 'private-content' },
    ]) expect(validateLiveObservation({ ...base, attributes }, definition)).not.toEqual([]);
    expect(validateLiveObservation({ ...base, attributes: { bindingStatus: 'unknown',
      sessionInstanceId: null, turnGeneration: null, missingReason: 'no-exact-turn-owner' } }, definition)).toEqual([]);
  });
  it('accepts bounded task owner bridges while old turn events remain valid', () => {
    for (const name of ['turn.prepare', 'turn.product-terminal']) {
      const definition = performanceCatalog.find(p => p.names?.includes(name))!;
      const base = { ...event(name), capability: definition.capability };
      expect(validateLiveObservation(base, definition)).toEqual([]);
      expect(validateLiveObservation({ ...base, attributes: { ownerSessionId: 'owned-task-id' } }, definition)).toEqual([]);
      expect(validateLiveObservation({ ...base, attributes: { ownerSessionId: null } }, definition)).toEqual([]);
      expect(validateLiveObservation({ ...base, attributes: { ownerSessionId: 'x'.repeat(257) } }, definition)).not.toEqual([]);
      expect(validateLiveObservation({ ...base, attributes: { ownerSessionId: 42 } }, definition)).not.toEqual([]);
    }
  });
  // Startup invalid counters previously lost event/reason, making actual rejected
  // producers unidentifiable. This exercises rejection, privacy and bounded state.
  it('identifies registered rejections without retaining private keys or values', () => {
    const sink = vi.fn();
    const catalog = Array.from({length:70}, (_, i) => ({...point, names:[`test.${i}`]}));
    const sdk = createPerformanceSdk({catalog, policy:policy(), sink});
    for(let i=0;i<70;i++) sdk.emit(`test.${i}`, () => ({...event(`test.${i}`), attributes:{'PRIVATE-key': {} as never}}));
    sdk.emit('PRIVATE-event', () => event('PRIVATE-event'));
    const report = sdk.rejectionDiagnostics();
    expect(report.entries).toHaveLength(64);
    expect(report.overflow).toBeGreaterThan(0);
    expect(report.entries[0]).toMatchObject({eventName:'test.0',reason:'field-validation',count:1});
    expect(JSON.stringify(report)).not.toContain('PRIVATE');
    report.entries[0].count=999;
    expect(sdk.rejectionDiagnostics().entries[0].count).toBe(1);
    expect(sink).not.toHaveBeenCalled();
  });
  it('honors override precedence, absolute off and detects unknown configuration', () => {
    expect(resolveCollectionPolicy({ defaultEnabled: false, host: { enabled: false }, environment: { CINDY_PERFORMANCE_COLLECTION: '1' } }).enabled).toBe(false);
    expect(resolveCollectionPolicy({ defaultEnabled: false, host: { enabled: true }, environment: { CINDY_PERFORMANCE_COLLECTION: '1', CINDY_PERFORMANCE_CONFIG: '{"enabled":false}' } }).enabled).toBe(false);
    expect(resolveCollectionPolicy({ defaultEnabled: true, environment: { CINDY_PERFORMANCE_COLLECTION: '0', CINDY_PERFORMANCE_CONFIG: '{"enabled":true}' } }).enabled).toBe(false);
    const invalid = resolveCollectionPolicy({ defaultEnabled: false, knownModules: ['test.module'], environment: { CINDY_PERFORMANCE_CONFIG: '{"enabled":true,"typo":true,"modules":{"test.modul":false},"capabilities":{"D99":false}}' } });
    expect(invalid).toMatchObject({ enabled: true, invalidOverrides: 3, modules: {} });
  });
  it.each(['off', 'policy-error', 'factory-error', 'sink-error'] as const)('isolates %s without materializing disabled work', mode => {
    const factory = vi.fn(() => { if (mode === 'factory-error') throw Error('private data'); return event(); });
    const sdk = createPerformanceSdk({ catalog: [point], policy: () => { if (mode === 'policy-error') throw Error('private config'); return policy(mode !== 'off'); }, sink: () => { if (mode === 'sink-error') throw Error('private sink'); } });
    expect(() => sdk.emit('test.start', factory)).not.toThrow();
    expect(factory).toHaveBeenCalledTimes(mode === 'off' || mode === 'policy-error' ? 0 : 1);
    expect(sdk.diagnostics()[mode === 'off' ? 'disabled' : mode]).toBe(1);
    expect(JSON.stringify(sdk.diagnostics())).not.toContain('private');
  });
  it.each(['success', 'error', 'cancel'] as const)('pins policy and owner; %s terminal occurs once', terminal => {
    let enabled = true, owner = 'scene-a', time = 10;
    const records: PerformanceObservation[] = [];
    const sdk = createPerformanceSdk({ catalog: [point], policy: () => policy(enabled), sink: e => records.push(e) });
    const span = sdk.span({ startName: 'test.start', endName: 'test.end', now: () => time, context: () => owner,
      start: captured => ({ ...event(), attributes: { owner: captured } }),
      end: (captured, outcome, duration) => { expect(outcome).toBe(terminal); return { ...event('test.end'), attributes: { owner: captured }, measurements: [collectionMeasurement('duration', duration, 'ms')] }; } });
    enabled = false; owner = 'scene-b'; time = 12;
    expect(span.finish(terminal)).toBe(true); expect(span.finish(terminal)).toBe(false);
    expect(records.map(e => e.attributes?.owner)).toEqual(['scene-a', 'scene-a']);
    expect(records[1].measurements[0].value).toBe(2);
  });
  it.each(['backwards', 'throw', 'nan'] as const)('keeps terminal with missing duration on %s clock', failure => {
    let finishing = false;
    const records: PerformanceObservation[] = [];
    const sdk = createPerformanceSdk({ catalog: [point], policy: policy(), sink: e => records.push(e) });
    const span = sdk.span({ startName: 'test.start', endName: 'test.end', context: () => 'owner', now: () => {
      if (!finishing) return 10;
      if (failure === 'throw') throw Error('clock');
      return failure === 'backwards' ? 2 : NaN;
    }, start: () => event(), end: (_owner, _terminal, duration, missingReason) => ({ ...event('test.end'),
      measurements: [collectionMeasurement('duration', duration, 'ms', { missingStatus: 'unavailable', missingReason })] }) });
    finishing = true; expect(span.finish('cancel')).toBe(true);
    expect(records[1].measurements[0]).toMatchObject({ value: null, status: 'unavailable', missingReason: 'clock-error' });
    expect(sdk.diagnostics()['clock-error']).toBe(1);
  });
  it('validates privacy and measurement metadata without changing historical structural semantics', () => {
    const definition = { ...point, attributes: {
      hash: { type: 'string' as const, nullable: true, required: false, privacy: 'hashed' as const, missing: 'hash' },
      choice: { type: 'string' as const, nullable: false, required: false, privacy: 'enum' as const, values: ['yes'], missing: 'choice' },
      count: { type: 'number' as const, nullable: false, required: false, privacy: 'count' as const, missing: 'count' },
    } };
    expect(validateLiveObservation({ ...event(), attributes: { hash: 'raw secret', choice: 'no', count: -1 } }, definition)).toEqual(expect.arrayContaining(['attribute:hash', 'attribute:enum', 'attribute:count']));
    expect(validateLiveObservation({ ...event(), attributes: { hash: 'a'.repeat(64), choice: 'yes', count: 0 } }, definition)).toEqual([]);
    expect(collectionMeasurement('x', NaN, 'bytes')).toMatchObject({ value: null, status: 'invalid' });
    expect(collectionMeasurement('x', null, 'bytes', { missingStatus: 'unavailable' })).toMatchObject({ value: null, status: 'unavailable' });
  });
});
