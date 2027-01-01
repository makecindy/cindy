import { afterEach, describe, expect, it, vi } from 'vitest';
import { ServerApiError } from '../../serverApiClient.js';
import {
  createByokSync,
  PENDING_RETRY_DELAY_MS,
  PENDING_RETRY_LIMIT,
  type ByokConnection,
} from '../byokSync.js';

function provider(id = 'byok-a', connectionRevision = 1) {
  return {
    id,
    name: id,
    connectionRevision,
    models: [
      {
        id: 'byok/a/chat',
        name: 'Chat',
        mode: 'chat',
        agents: ['pi'],
        currency: 'CNY',
        contextWindow: 128000,
        perAgent: { pi: { wireProtocol: 'openai-completions' } },
      },
    ],
  };
}
function directory(providers = [provider()], revision = '1') {
  return { schemaVersion: 1, organizationId: 'org-a', revision, providers };
}
function credentials(ids = ['byok-a'], connectionRevision = 1) {
  return {
    schemaVersion: 1,
    organizationId: 'org-a',
    credentials: ids.map((providerId) => ({
      providerId,
      connectionRevision,
      status: 'ready',
      apiKey: 'invalid-test-key-' + providerId,
      endpoint: 'https://gateway.example.invalid/v1',
    })),
  };
}
function setup() {
  let active: readonly ByokConnection[] = [];
  const fetch = vi.fn();
  const replace = vi.fn((_owner, connections) => {
    active = connections;
  });
  const sync = createByokSync({ fetch, replace });
  sync.setOwner({ scope: 'membership-a:cn:1', organizationId: 'org-a' });
  return { sync, fetch, replace, active: () => active };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('enterprise BYOK sync', () => {
  it('steps down v3 → v2 → v1 on HTTP 400, drops v3-only fields and keeps the accepted version', async () => {
    const h = setup();
    const icon = '<svg/>';
    const upstreamAccess = { state: 'requires_application', reason: 'revoked', applyUrl: 'https://apply.example.test/22' };
    const v3 = { ...directory([], '3'), schemaVersion: 3, providers: [{ ...provider(), icon, upstreamAccess }] };
    h.fetch.mockResolvedValueOnce(v3).mockResolvedValueOnce(credentials());
    await h.sync.sync();
    expect(h.fetch.mock.calls[0]?.[0]).toBe('/api/model-access/byok/providers?schemaVersion=3');
    expect(h.active()[0]?.provider).toMatchObject({ icon, upstreamAccess });
    const oldSchema = () => new ServerApiError('INVALID_PARAMS', 400, 'unknown schema');
    h.fetch.mockClear().mockRejectedValueOnce(oldSchema()).mockRejectedValueOnce(oldSchema())
      .mockResolvedValueOnce(directory()).mockResolvedValueOnce(credentials());
    await h.sync.sync();
    expect(h.fetch.mock.calls.map(([path]) => path)).toEqual([
      '/api/model-access/byok/providers?schemaVersion=3',
      '/api/model-access/byok/providers?schemaVersion=2',
      '/api/model-access/byok/providers?schemaVersion=1',
      '/api/model-access/byok/credentials?schemaVersion=1',
    ]);
    expect(h.active()[0]?.provider).toMatchObject({ id: 'byok-a' });
    expect(h.active()[0]?.provider).not.toHaveProperty('icon');
    expect(h.active()[0]?.provider).not.toHaveProperty('upstreamAccess');
    h.fetch.mockClear().mockResolvedValueOnce(directory()).mockResolvedValueOnce(credentials());
    await h.sync.sync();
    expect(h.fetch.mock.calls.map(([path]) => path)).toEqual([
      '/api/model-access/byok/providers?schemaVersion=1',
      '/api/model-access/byok/credentials?schemaVersion=1',
    ]);
    h.sync.setOwner({ scope: 'membership-b:cn:2', organizationId: 'org-a' });
    h.fetch.mockClear().mockResolvedValueOnce(directory([], '2'));
    await h.sync.sync();
    expect(h.fetch.mock.calls.map(([path]) => path)).toEqual([
      '/api/model-access/byok/providers?schemaVersion=3',
    ]);
  });

  it('accepts guide-only echo without granting plugin authority and rejects copy changes at the same revision', async () => {
    const h = setup();
    const response = (hint: string) => ({ ...directory(), schemaVersion: 3, capabilities: ['byok_upstream_guide_copy'],
      providers: [{ ...provider(), upstreamAccess: { state: 'requires_application', reason: 'not_listed' }, upstreamGuide: { hint } }],
    });
    h.fetch.mockResolvedValueOnce(response('Initial guide')).mockResolvedValueOnce(credentials());
    await expect(h.sync.sync()).resolves.toBe(false);
    expect(h.sync.getStatus().state).toBe('ready');
    expect(h.active()[0]?.provider.upstreamGuide).toEqual({ hint: 'Initial guide' });
    expect(h.replace.mock.lastCall?.slice(3)).toEqual([false, false, new Set(['byok-a'])]);
    h.fetch.mockResolvedValueOnce(response('Unexpected change'));
    await expect(h.sync.sync()).resolves.toBe(false);
    expect(h.sync.getStatus().state).toBe('failed');
    expect(h.active()[0]?.provider.upstreamGuide).toEqual({ hint: 'Initial guide' });
  });

  it('keeps its existing error handling for other HTTP statuses', async () => {
    const h = setup();
    h.fetch.mockRejectedValueOnce(new ServerApiError('RATE_LIMITED', 429, 'busy'));
    await h.sync.sync();
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(h.sync.getStatus().state).toBe('failed');
  });

  it('fetches directory then batch credentials once and never exposes keys in status', async () => {
    const h = setup();
    h.fetch
      .mockResolvedValueOnce(directory([provider(), provider('byok-b')]))
      .mockResolvedValueOnce(credentials(['byok-a', 'byok-b']));
    const first = h.sync.sync();
    expect(h.sync.sync()).toBe(first);
    await first;
    expect(h.fetch).toHaveBeenCalledTimes(2);
    expect(h.active()).toHaveLength(2);
    expect(JSON.stringify(h.sync.getStatus())).not.toContain('invalid-test-key');
    expect(h.fetch.mock.calls.every(([, options]) => options.cache === 'no-store')).toBe(true);
  });

  it('retains valid routes on a network failure but removes them on a successful empty directory', async () => {
    const h = setup();
    h.fetch.mockResolvedValueOnce(directory()).mockResolvedValueOnce(credentials());
    await h.sync.sync();
    h.fetch.mockRejectedValueOnce(new Error('offline'));
    await h.sync.sync();
    expect(h.active()).toHaveLength(1);
    expect(h.sync.getStatus().state).toBe('failed');
    h.fetch.mockResolvedValueOnce(directory([], '2'));
    await h.sync.sync();
    expect(h.active()).toEqual([]);
    expect(h.sync.getStatus().state).toBe('ready');
    expect(h.fetch).toHaveBeenCalledTimes(4);
  });

  it('keeps cached routes usable during a throttled picker refresh and after a network failure', async () => {
    vi.useFakeTimers();
    const h = setup();
    const directoryResponse = deferred<ReturnType<typeof directory>>();
    try {
      h.fetch.mockResolvedValueOnce(directory()).mockResolvedValueOnce(credentials());
      await h.sync.sync();
      await vi.advanceTimersByTimeAsync(59_999);
      await h.sync.sync(60_000);
      await h.sync.sync(300_000);
      expect(h.fetch).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(1);
      h.fetch.mockReturnValueOnce(directoryResponse.promise);
      const refresh = h.sync.sync(60_000);
      await Promise.resolve();
      expect(h.fetch).toHaveBeenCalledTimes(3);
      expect(h.active()).toHaveLength(1);
      expect(h.sync.sync(60_000)).toBe(refresh);
      expect(h.sync.sync(300_000)).toBe(refresh);
      directoryResponse.resolve(directory([provider('byok-b')], '2'));
      h.fetch.mockResolvedValueOnce(credentials(['byok-b']));
      await refresh;
      expect(h.active().map(({ provider }) => provider.id)).toEqual(['byok-b']);

      await vi.advanceTimersByTimeAsync(60_000);
      h.fetch.mockRejectedValueOnce(new Error('offline'));
      await h.sync.sync(60_000);
      await h.sync.sync(60_000);
      expect(h.fetch).toHaveBeenCalledTimes(5);
      expect(h.active().map(({ provider }) => provider.id)).toEqual(['byok-b']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never combines a new connection revision with an old key', async () => {
    const h = setup();
    h.fetch.mockResolvedValueOnce(directory()).mockResolvedValueOnce(credentials());
    await h.sync.sync();
    h.fetch
      .mockResolvedValueOnce(directory([provider('byok-a', 2)], '2'))
      .mockResolvedValueOnce(credentials());
    await h.sync.sync();
    expect(h.active()).toEqual([]);
  });

  it('persists only the current directory revision during a refresh', async () => {
    const cache = { load: vi.fn(() => null), save: vi.fn(), clearGuideCopy: vi.fn() };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(directory())
      .mockResolvedValueOnce(credentials())
      .mockResolvedValueOnce(directory([provider()], '2'))
      .mockResolvedValueOnce(credentials());
    const sync = createByokSync({ fetch, replace: vi.fn(), cache });
    sync.setOwner({
      scope: 'membership-a:cn:1',
      cacheScope: 'membership-a:cn:org-a',
      organizationId: 'org-a',
    });
    await sync.sync();
    cache.save.mockClear();

    await sync.sync();

    expect(cache.save).toHaveBeenCalledTimes(2);
    expect(cache.save.mock.calls.map(([, catalog]) => catalog.revision)).toEqual(['2', '2']);
  });

  it('discards a late old-account response without blocking the new account', async () => {
    const h = setup();
    const late = deferred<unknown>();
    h.fetch.mockReturnValueOnce(late.promise);
    const old = h.sync.sync();
    await Promise.resolve();
    h.sync.setOwner({ scope: 'membership-b:cn:2', organizationId: 'org-a' });
    h.fetch.mockResolvedValueOnce(directory([], '2'));
    await h.sync.sync();
    late.resolve(directory());
    await old;
    expect(h.active()).toEqual([]);
    expect(h.fetch).toHaveBeenCalledTimes(2);
  });

  it('isolates pending/revoked providers and rejects cross-organization credentials', async () => {
    const h = setup();
    h.fetch
      .mockResolvedValueOnce(directory([provider(), provider('byok-b')]))
      .mockResolvedValueOnce({
        ...credentials(),
        credentials: [
          ...credentials().credentials,
          { providerId: 'byok-b', connectionRevision: 1, status: 'pending' },
        ],
      });
    await h.sync.sync();
    expect(h.active().map((entry) => entry.provider.id)).toEqual(['byok-a']);
    expect(h.sync.getStatus().providers[1].state).toBe('pending');
    h.fetch
      .mockResolvedValueOnce(directory())
      .mockResolvedValueOnce({ ...credentials(), organizationId: 'org-b' });
    await h.sync.sync();
    expect(h.sync.getStatus().state).toBe('failed');
    expect(h.active()).toHaveLength(1);
  });

  it('refuses conflicting same-revision snapshots and never writes credentials to xd', async () => {
    const h = setup();
    h.fetch.mockResolvedValueOnce(directory()).mockResolvedValueOnce(credentials());
    await h.sync.sync();
    h.fetch.mockResolvedValueOnce(directory([provider('byok-b')]));
    await h.sync.sync();
    expect(h.sync.getStatus().state).toBe('failed');
    expect(h.active()[0].provider.id).toBe('byok-a');
    expect(h.fetch).toHaveBeenCalledTimes(3);
  });

  describe('pending self-heal', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    function pendingHarness(next: () => unknown) {
      vi.useFakeTimers();
      const h = setup();
      h.fetch
        .mockResolvedValueOnce(directory([provider(), provider('byok-b')]))
        .mockResolvedValueOnce({
          ...credentials(['byok-a']),
          credentials: [
            credentials(['byok-a']).credentials[0],
            { providerId: 'byok-b', connectionRevision: 1, status: 'pending' },
          ],
        });
      h.fetch.mockImplementation(async (path: string) =>
        path === '/api/model-access/byok/providers?schemaVersion=2'
          ? directory([provider(), provider('byok-b')])
          : next(),
      );
      return h;
    }
    const readyBoth = () => credentials(['byok-a', 'byok-b']);

    it('retries the credentials endpoint only, and converges without a directory refetch', async () => {
      const h = pendingHarness(readyBoth);
      await h.sync.sync();
      expect(PENDING_RETRY_DELAY_MS).toBeGreaterThan(20_000);
      expect(h.sync.getStatus().providers[1].state).toBe('pending');
      expect(h.active().map((entry) => entry.provider.id)).toEqual(['byok-a']);
      const callsAfterFirstSync = h.fetch.mock.calls.length;

      await vi.advanceTimersByTimeAsync(PENDING_RETRY_DELAY_MS);

      expect(h.sync.getStatus().providers[1].state).toBe('ready');
      expect(h.active().map((entry) => entry.provider.id)).toEqual(['byok-a', 'byok-b']);
      const retryCalls = h.fetch.mock.calls.slice(callsAfterFirstSync);
      expect(retryCalls).toHaveLength(1);
      expect(retryCalls[0]![0]).toBe('/api/model-access/byok/credentials?schemaVersion=1');
    });

    it('stops after three attempts while the server keeps answering pending', async () => {
      const pendingOnly = () => ({
        ...credentials(['byok-a']),
        credentials: [
          credentials(['byok-a']).credentials[0],
          { providerId: 'byok-b', connectionRevision: 1, status: 'pending' },
        ],
      });
      const h = pendingHarness(pendingOnly);
      await h.sync.sync();
      const callsAfterFirstSync = h.fetch.mock.calls.length;

      await vi.advanceTimersByTimeAsync(PENDING_RETRY_DELAY_MS * 10);

      expect(PENDING_RETRY_LIMIT).toBe(3);
      expect(h.fetch.mock.calls.length - callsAfterFirstSync).toBe(3);
      expect(h.sync.getStatus().providers[1].state).toBe('pending');
    });

    it('schedules nothing when every provider is ready', async () => {
      vi.useFakeTimers();
      const h = setup();
      h.fetch.mockResolvedValueOnce(directory()).mockResolvedValueOnce(credentials());
      await h.sync.sync();
      const callsAfterFirstSync = h.fetch.mock.calls.length;

      await vi.advanceTimersByTimeAsync(PENDING_RETRY_DELAY_MS * 4);

      expect(h.fetch.mock.calls.length).toBe(callsAfterFirstSync);
    });

    it('cancels the pending retry when the account changes', async () => {
      const h = pendingHarness(readyBoth);
      await h.sync.sync();
      const callsAfterFirstSync = h.fetch.mock.calls.length;

      h.sync.setOwner({ scope: 'membership-b:cn:2', organizationId: 'org-b' });
      await vi.advanceTimersByTimeAsync(PENDING_RETRY_DELAY_MS * 4);

      expect(h.fetch.mock.calls.length).toBe(callsAfterFirstSync);
    });

    it('keeps the pending overlay after a mid-retry fetch failure and still converges', async () => {
      let retries = 0;
      const h = pendingHarness(() => {
        retries += 1;
        if (retries === 1) throw new Error('BYOK_SYNC_TIMEOUT');
        return readyBoth();
      });
      await h.sync.sync();
      const callsAfterFirstSync = h.fetch.mock.calls.length;
      expect(h.sync.getStatus().providers[1].state).toBe('pending');
      expect(h.sync.getStatus().state).toBe('ready');

      await vi.advanceTimersByTimeAsync(PENDING_RETRY_DELAY_MS);

      expect(h.fetch.mock.calls.length - callsAfterFirstSync).toBe(1);
      expect(h.sync.getStatus().providers[1].state).toBe('pending');
      expect(h.sync.getStatus().state).toBe('ready');
      expect(h.active().map((entry) => entry.provider.id)).toEqual(['byok-a']);

      await vi.advanceTimersByTimeAsync(PENDING_RETRY_DELAY_MS);

      expect(h.fetch.mock.calls.length - callsAfterFirstSync).toBe(2);
      expect(h.sync.getStatus().providers[1].state).toBe('ready');
      expect(h.sync.getStatus().state).toBe('ready');
      expect(h.active().map((entry) => entry.provider.id)).toEqual(['byok-a', 'byok-b']);
    });

    it('counts fetch failures toward the retry budget without marking the provider unavailable', async () => {
      const h = pendingHarness(() => {
        throw new Error('offline');
      });
      await h.sync.sync();
      const callsAfterFirstSync = h.fetch.mock.calls.length;

      await vi.advanceTimersByTimeAsync(PENDING_RETRY_DELAY_MS * 10);

      expect(h.fetch.mock.calls.length - callsAfterFirstSync).toBe(3);
      expect(h.sync.getStatus().providers[1].state).toBe('pending');
      expect(h.sync.getStatus().state).toBe('ready');
      expect(h.active().map((entry) => entry.provider.id)).toEqual(['byok-a']);
    });
  });
});
