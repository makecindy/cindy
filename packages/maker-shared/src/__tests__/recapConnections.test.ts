import { describe, expect, it, vi } from 'vitest';
import {
  parseProviderYears,
  readRecapConnections,
  recapProviderId,
  type RecapSource,
} from '../recapConnections.js';

const gemini = 'acp-plugin:cindy-antigravity-acp:agy';
const plugin = {
  providerId: gemini,
  availability: { state: 'available' },
  accounts: { methods: [] },
};
const ready = (identity: string) => ({ status: 'ready', identity });
function source(overrides: Partial<RecapSource> = {}): RecapSource {
  return {
    catalog: async () => ({ providers: [] }),
    engines: async () => [],
    accounts: async (providerId) => ({ providerId, accounts: [] }),
    ...overrides,
  };
}

describe('recap across devices', () => {
  it('deduplicates native pools, xAI logins and separate Gemini plugin accounts across devices', async () => {
    const first = source({
      catalog: async () => ({
        providers: [
          { id: 'openai', connected: true, subscriptionAccountKeys: ['work', 'personal'] },
          { id: 'anthropic', connected: true, subscriptionAccountPool: 'anthropic' },
          {
            id: 'xai-11223344',
            connected: true,
            auth: { native: 'xai' },
            subscriptionAccount: ready('A@example.test'),
          },
          { id: 'custom-api', connected: true, auth: { method: 'apiKey' } },
        ],
      }),
      engines: async () => [plugin, { ...plugin, providerId: gemini + '~01020304' }],
      accounts: async (providerId) => ({
        providerId,
        accounts:
          providerId === 'anthropic'
            ? [ready('a@example.test'), { ...ready('b@example.test'), status: 'limited' }]
            : [ready('c@example.test'), { status: 'signed-out' }],
      }),
    });
    const second = source({
      catalog: async () => ({
        providers: [
          { id: 'openai-sub-12345678', connected: true, subscriptionAccountKeys: ['work'] },
          { id: 'xai-aabbccdd', connected: true, subscriptionAccountKeys: ['xai:a@example.test'] },
          { id: 'anthropic', connected: true, subscriptionAccount: ready(' B@EXAMPLE.TEST ') },
        ],
      }),
      engines: async () => [
        plugin,
        { ...plugin, suspended: true },
        { ...plugin, providerId: 'acp-plugin:api:relay', boundByokModels: [] },
      ],
      accounts: async (providerId) => ({
        providerId,
        accounts: [ready('C@example.test'), ready('d@example.test')],
      }),
    });
    const result = await readRecapConnections([first, second], () => true);
    expect(result).toEqual({ counts: { providers: 5, accounts: 7 }, partial: false });
    expect(JSON.stringify(result)).not.toContain('example.test');
  });

  it('keeps verified members when a different pool, account or catalog fails', async () => {
    const local = source({
      catalog: async () => ({
        providers: [
          {
            id: 'openai',
            connected: true,
            subscriptionAccountPool: 'openai',
            subscriptionReadUnavailable: true,
          },
          { id: 'xai', connected: true, subscriptionAccount: ready('person@example.test') },
        ],
      }),
      accounts: async (providerId) => ({
        providerId,
        accounts: [
          { status: 'ready', accountKey: 'stable' },
          { status: 'unavailable', accountKey: 'unknown' },
          { ...ready('api@example.test'), apiKey: {} },
          { status: 'signed-out', accountKey: 'stale' },
        ],
      }),
    });
    const failed = async (): Promise<never> => {
      throw new Error('offline');
    };
    const peer = source({ catalog: failed, engines: async () => [plugin], accounts: failed });
    expect(await readRecapConnections([local, peer], () => true)).toEqual({
      counts: { providers: 2, accounts: 2 },
      partial: true,
    });
  });

  it('fills a partially projected workspace pool without double-counting a legacy identity', async () => {
    const legacy = source({
      catalog: async () => ({ providers: [
        { id: 'openai', connected: true, openAiAccount: { identity: 'first@example.test' } },
      ] }),
    });
    const pooled = source({
      catalog: async () => ({ providers: [{
        id: 'openai', subscriptionAccountPool: 'openai', connected: true,
        subscriptionAccountKeys: ['primary'],
        openAiAccount: { accountKey: 'primary', identity: 'First@example.test' },
      }] }),
      accounts: async providerId => ({ providerId, accounts: [
        { ...ready('first@example.test'), accountKey: 'primary' },
        { ...ready('first@example.test'), accountKey: 'another-workspace' },
      ] }),
    });
    for (const sources of [[legacy, pooled], [pooled, legacy]]) {
      expect(await readRecapConnections(sources, () => true)).toEqual({
        counts: { providers: 1, accounts: 2 }, partial: false,
      });
    }
  });

  it('bounds wait time and ignores late replies and switched users', async () => {
    vi.useFakeTimers();
    try {
      const local = source({
        catalog: async () => ({ providers: [{ id: 'local', connected: true }] }),
      });
      const late = source({
        engines: () => new Promise((resolve) => setTimeout(() => resolve([plugin]), 4000)),
      });
      const pending = readRecapConnections([local, late], () => true);
      await vi.advanceTimersByTimeAsync(3000);
      const result = await pending;
      await vi.advanceTimersByTimeAsync(1000);
      expect(result).toEqual({ counts: { providers: 1, accounts: 0 }, partial: true });
      let live = true;
      const read = readRecapConnections([local], () => live);
      live = false;
      expect(await read).toEqual({ counts: undefined, partial: true });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('only accepts bounded annual provider tokens and preserves unrelated provider IDs', () => {
    expect(parseProviderYears({ 2026: ['private@example.test'] })).toBeUndefined();
    expect(parseProviderYears({ 2026: Array(513).fill('a'.repeat(24)) })).toBeUndefined();
    expect(parseProviderYears({ bad: [] })).toBeUndefined();
    expect(recapProviderId('xai-proxy')).toBe('xai-proxy');
    expect(recapProviderId('acp-plugin:proxy:relay@xai-12345678')).toBe('xai');
    expect(recapProviderId('acp-plugin:_root__cindy-antigravity-acp:agy~12345678')).toBe('gemini');
  });
});
