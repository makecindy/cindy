import { describe, expect, it } from 'vitest';
import { HistoryViewDeltaCache, HISTORY_VIEW_DELTA_VERSION } from '../historyViewDelta.js';
import { MESSAGE_BODY_FORMAT, SessionMessageReuse } from '../sessionMessageReuse.js';
import { resolveRemoteInvokeTimeoutMs } from '../invokePolicy.js';

describe('history delta & message reuse retention across background fence', () => {
  it('fences in-flight historyViewDelta decodes while retaining existing bases until clear()', () => {
    const cache = new HistoryViewDeltaCache();
    const request = { channel: 'local-db:messages:view', args: ['s1', { lazyDetails: true }] };

    // Populate initial base token.
    const first = cache.prepare('desktop', request);
    first.decode({
      version: 1,
      items: [{ type: 'messages', key: 'm1', messages: [{ id: 'm1', content: 'hello' }] }],
      hasMore: false,
      nextCursor: null,
      historyDelta: { version: HISTORY_VIEW_DELTA_VERSION, token: 'tok-1' },
    });

    // Start an in-flight read before backgrounding, then fence on temporary stop.
    const inFlight = cache.prepare('desktop', request);
    expect((inFlight.payload.args?.[1] as { historyDelta?: { base?: string } }).historyDelta?.base).toBe('tok-1');
    cache.fence();

    // Late decode from pre-fence read returns complete data but cannot overwrite the cache.
    inFlight.decode({
      version: 1,
      items: [{ type: 'messages', key: 'm2', messages: [{ id: 'm2', content: 'stale-in-flight' }] }],
      hasMore: false,
      nextCursor: null,
      historyDelta: { version: HISTORY_VIEW_DELTA_VERSION, token: 'tok-stale' },
    });

    // After waking up, the preserved base 'tok-1' is still advertised (not 'tok-stale' and not empty).
    const afterWake = cache.prepare('desktop', request);
    expect((afterWake.payload.args?.[1] as { historyDelta?: { base?: string } }).historyDelta?.base).toBe('tok-1');

    // Full clear (sign-out / account switch) removes all retained bases.
    cache.clear();
    const afterClear = cache.prepare('desktop', request);
    expect((afterClear.payload.args?.[1] as { historyDelta?: { base?: string } }).historyDelta?.base).toBeUndefined();
  });

  it('fences in-flight SessionMessageReuse decodes while retaining known bodies until clear()', () => {
    const reuse = new SessionMessageReuse();
    const versionA = 'a'.repeat(64);
    const versionB = 'b'.repeat(64);
    const request = { channel: 'local-db:messages:list', args: ['s1', {}] };

    const first = reuse.prepare('desktop', request);
    first.decode({
      format: MESSAGE_BODY_FORMAT,
      value: [{ id: 'm1', role: 'assistant', content: 'cached body', remoteBodyVersion: versionA }],
    });

    const inFlight = reuse.prepare('desktop', request);
    reuse.fence();
    inFlight.decode({
      format: MESSAGE_BODY_FORMAT,
      value: [{ id: 'm2', role: 'assistant', content: 'stale body', remoteBodyVersion: versionB }],
    });

    // Body m1 survives fence(); pre-fence in-flight body m2 was not remembered.
    const afterWake = reuse.prepare('desktop', request);
    const known = (afterWake.payload.args?.[1] as { messageBodies?: { known?: [string, string][] } }).messageBodies?.known;
    expect(known).toEqual([['m1', versionA]]);

    reuse.clear();
    const afterClear = reuse.prepare('desktop', request);
    const knownAfterClear = (afterClear.payload.args?.[1] as { messageBodies?: { known?: [string, string][] } }).messageBodies?.known;
    expect(knownAfterClear).toEqual([]);
  });

  it('gives mobile history view and work-details reads the 30s timeout budget matching messages:list', () => {
    expect(resolveRemoteInvokeTimeoutMs('local-db:messages:list', ['s1'], 'mobile')).toBe(30_000);
    expect(resolveRemoteInvokeTimeoutMs('local-db:messages:view', ['s1'], 'mobile')).toBe(30_000);
    expect(resolveRemoteInvokeTimeoutMs('local-db:messages:work-details', ['s1'], 'mobile')).toBe(30_000);
    expect(resolveRemoteInvokeTimeoutMs('local-db:messages:view', ['s1'], 'desktop')).toBeUndefined();
    expect(resolveRemoteInvokeTimeoutMs('local-db:messages:work-details', ['s1'], 'desktop')).toBeUndefined();
  });
});
