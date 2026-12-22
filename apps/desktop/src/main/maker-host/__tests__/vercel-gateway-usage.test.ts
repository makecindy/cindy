import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentKind, Provider } from '@cindy/model-providers';

const persisted = vi.hoisted(() => ({ stored: null as { data: unknown; savedAt: number } | null }));
vi.mock('../../usage/usageSnapshotPersistenceCore.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../usage/usageSnapshotPersistenceCore.js')>()),
  canReadPersistedUsageSnapshots: () => true,
  writePersistedUsageSnapshot: async () => undefined,
  readPersistedUsageSnapshot: async (_key: string, options: { validate: (value: unknown) => unknown }) => {
    const data = persisted.stored && options.validate(persisted.stored.data);
    return data ? { data, savedAt: persisted.stored!.savedAt } : null;
  },
}));

import {
  peekMeteredProviderAccountUsage,
  readProviderAccountUsage,
  readScopedProviderUsage,
  resetProviderAccountUsageForTest,
  setAccountUsageFetch,
  setAccountUsageKeyReader,
  setAccountUsageNow,
  setAccountUsageOwnerStampReader,
  setAccountUsageProviderReader,
} from '../provider-account-usage.js';

const NOW = Date.parse('2027-01-10T08:00:00Z');
const ENDPOINT = 'https://ai-gateway.vercel.sh/v1/credits';
const PASS_RESET = '2027-02-01T00:00:00Z';
const WINDOW_RESET = '2027-01-10T11:00:00.000Z';
const payload = {
  balance: '95.50', total_used: '4.50',
  token_pass: { remaining: '0', resets_at: PASS_RESET,
    window: { limit: '20', used: '0.0042', started_at: null, resets_at: WINDOW_RESET } },
};
type Routes = Provider['routing'];
const preset = 'vercel-ai-gateway';
const route = (upstream: string, extra: object = {}) =>
  ({ upstream, authStrategy: 'api-key-header' as const, catalogPresetId: preset, ...extra });
const official = (): Routes => ({
  'claude-code': route('https://ai-gateway.vercel.sh'),
  codex: route('https://ai-gateway.vercel.sh/v1'),
  pi: route('https://ai-gateway.vercel.sh/v1/'),
});
const mkProvider = (routing: Routes = official(), extra: object = {}) => ({
  id: 'gateway', name: 'Gateway', source: 'user', agents: ['claude-code', 'codex', 'pi'],
  auth: { method: 'apiKey' }, models: {}, routing, ...extra,
}) as Provider;
const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const fetcher = vi.fn<typeof fetch>();
const read = (agent?: AgentKind, forceRefresh = false) => readProviderAccountUsage({ providerId: 'gateway', agent, forceRefresh });

describe('Vercel AI Gateway credits', () => {
  let provider: Provider;
  beforeEach(() => {
    resetProviderAccountUsageForTest();
    persisted.stored = null;
    provider = mkProvider();
    setAccountUsageNow(() => NOW);
    setAccountUsageProviderReader(() => provider);
    setAccountUsageOwnerStampReader(() => ({ dataOwnerId: 'fixture', generation: 1 }));
    setAccountUsageKeyReader((_id, agent) => `synthetic-${agent}`);
    fetcher.mockReset().mockImplementation(async () => reply(payload));
    setAccountUsageFetch(fetcher);
  });
  afterEach(resetProviderAccountUsageForTest);

  it.each(['claude-code', 'codex', 'pi'] as const)('sends only the %s key to the fixed endpoint without redirects', async agent => {
    expect(await read(agent)).toMatchObject({ status: 'ready', stale: false, agent, snapshot: {
      kind: 'vercel-gateway-credits', balance: '95.50', fetchedAt: NOW,
      tokenPass: { remaining: '0', resetsAt: Date.parse(PASS_RESET),
        window: { used: '0.0042', limit: '20', resetsAt: Date.parse(WINDOW_RESET) } },
    } });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(ENDPOINT, expect.objectContaining({
      redirect: 'error', headers: { Authorization: `Bearer synthetic-${agent}`, Accept: 'application/json' },
    }));
    expect(JSON.stringify(await read(agent))).not.toMatch(/4\.50|synthetic/);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a custom provider', { codex: { upstream: 'https://ai-gateway.vercel.sh/v1', authStrategy: 'api-key-header' } }],
    ['another preset', { codex: route('https://ai-gateway.vercel.sh/v1', { catalogPresetId: 'openrouter' }) }],
    ['a lookalike host', { codex: route('https://ai-gateway.vercel.sh.example/v1') }],
    ['plain HTTP', { codex: route('http://ai-gateway.vercel.sh/v1') }],
    ['another port', { codex: route('https://ai-gateway.vercel.sh:8443/v1') }],
    ['URL credentials', { codex: route('https://user:pass@ai-gateway.vercel.sh/v1') }],
    ['a query', { codex: route('https://ai-gateway.vercel.sh/v1?team=a') }],
    ['another path', { codex: route('https://ai-gateway.vercel.sh/v2') }],
    ['a custom request path', { codex: route('https://ai-gateway.vercel.sh/v1', { requestPath: '/other' }) }],
    ['an overridden credential', { codex: route('https://ai-gateway.vercel.sh/v1', { headerOverride: { AUTHORIZATION: 'Bearer other' } }) }],
    ['a disabled route', { codex: route('https://ai-gateway.vercel.sh/v1', { disabled: true }) }],
  ] as [string, Routes][])('does not query for %s', async (_name, routing) => {
    provider = mkProvider(routing);
    expect(await read()).toEqual({ status: 'unsupported' });
    expect(await read('codex')).toEqual({ status: 'unsupported' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('keeps the original DeepSeek reader and key on a mixed connection', async () => {
    provider = mkProvider({ ...official(), codex: { upstream: 'https://api.deepseek.com', authStrategy: 'api-key-header' } });
    await read();
    await read('claude-code');
    expect(fetcher.mock.calls.map(([url, init]) => [url, new Headers(init?.headers).get('Authorization')]))
      .toEqual([['https://api.deepseek.com/user/balance', 'Bearer synthetic-codex']]);
  });

  it('refuses non-local, after-limit, built-in and OAuth reads', async () => {
    expect(await readProviderAccountUsage({ providerId: 'gateway' }, undefined, false)).toEqual({ status: 'unsupported' });
    expect(await readProviderAccountUsage({ providerId: 'gateway' }, 'after-limit')).toEqual({ status: 'unsupported' });
    provider = mkProvider(official(), { source: 'builtin' });
    expect(await read()).toEqual({ status: 'unsupported' });
    provider = mkProvider(official(), { auth: { method: 'oauth' } });
    expect(await read()).toEqual({ status: 'unsupported' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('reports a missing key without a request and exposes nothing to plugins', async () => {
    await read('codex');
    expect(peekMeteredProviderAccountUsage({ providerId: 'gateway', agent: 'codex' })).toBeNull();
    fetcher.mockClear();
    setAccountUsageKeyReader(() => null);
    expect(await read('codex')).toEqual({ status: 'unavailable', error: 'no-credentials' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(['0', '0.00', '-0.02', '0.000001'])('keeps the confirmed balance %s and a confirmed absence of a pass', async balance => {
    fetcher.mockResolvedValue(reply({ balance, token_pass: null }));
    expect(await read()).toMatchObject({ status: 'ready', snapshot: { balance, tokenPass: null } });
  });

  it.each([undefined, null, '', ' ', 0, '1e3', 'NaN', '1,000', '$1', '9'.repeat(200)])('rejects balance %j instead of showing zero', async balance => {
    fetcher.mockResolvedValue(reply({ balance, token_pass: null }));
    expect(await read()).toMatchObject({ status: 'unavailable', error: 'invalid-response', usageKind: 'vercel-gateway-credits' });
  });

  it.each([
    [{ remaining: null, resets_at: PASS_RESET, window: null }, { remaining: null, resetsAt: Date.parse(PASS_RESET), window: null }],
    [{ remaining: 0, resets_at: 1, window: { limit: 20, used: '1' } }, { remaining: null, resetsAt: null, window: null }],
    [{ remaining: '3', resets_at: '2027-02-01', window: { limit: '20', used: null } }, { remaining: '3', resetsAt: null, window: null }],
    [{ remaining: '3', resets_at: null, window: { limit: '20', used: '0', started_at: null, resets_at: null } },
      { remaining: '3', resetsAt: null, window: { limit: '20', used: '0', resetsAt: null } }],
    ['broken', { remaining: null, resetsAt: null, window: null }],
    [undefined, { remaining: null, resetsAt: null, window: null }],
  ])('keeps unreadable pass fields unknown: %j', async (token_pass, tokenPass) => {
    fetcher.mockResolvedValue(reply({ balance: '1', token_pass }));
    expect(await read()).toMatchObject({ status: 'ready', snapshot: { balance: '1', tokenPass } });
  });

  it('keeps the previous amount on a failed refresh and drops it when the key is rejected', async () => {
    let now = NOW;
    setAccountUsageNow(() => now);
    await read();
    now += 20_000;
    fetcher.mockResolvedValue(reply({}, 503));
    expect(await read(undefined, true)).toMatchObject({ status: 'ready', stale: true, error: 'server', snapshot: { balance: '95.50', fetchedAt: NOW } });
    expect(await read(undefined, true)).toMatchObject({ stale: true });
    expect(fetcher).toHaveBeenCalledTimes(2);
    now += 20_000;
    fetcher.mockResolvedValue(reply({}, 401));
    expect(await read(undefined, true)).toMatchObject({ status: 'unavailable', error: 'auth' });
    now += 1000;
    expect(await read()).toMatchObject({ status: 'unavailable', error: 'auth' });
  });

  it('treats a rejected redirect as a failure', async () => {
    fetcher.mockRejectedValue(new TypeError('redirect'));
    expect(await read()).toMatchObject({ status: 'unavailable', error: 'network' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('shows a valid saved snapshot and ignores a malformed one', async () => {
    const snapshot = { kind: 'vercel-gateway-credits', balance: '7', tokenPass: null, fetchedAt: NOW - 1000 };
    persisted.stored = { data: snapshot, savedAt: NOW - 1000 };
    expect(await read()).toMatchObject({ snapshot });
    expect(fetcher).not.toHaveBeenCalled();
    for (const patch of [{ balance: null }, { tokenPass: undefined }, { tokenPass: { remaining: 0 } }, { fetchedAt: null }]) {
      resetProviderAccountUsageForTest();
      setAccountUsageNow(() => NOW);
      setAccountUsageProviderReader(() => provider);
      setAccountUsageKeyReader(() => 'synthetic');
      setAccountUsageFetch(fetcher);
      persisted.stored = { data: { ...snapshot, ...patch }, savedAt: NOW - 1000 };
      expect(await read()).toMatchObject({ snapshot: { balance: '95.50' } });
    }
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it('uses the Host outbound transport for the original window read', async () => {
    const outbound = vi.fn<typeof fetch>(async () => reply(payload));
    const readers = { providerReader: () => provider, keyReader: () => 'synthetic-host',
      copilotCredentialReader: () => null, oauthReader: () => null };
    expect(await readScopedProviderUsage({ providerId: 'gateway' }, readers, { current() {}, outbound, identity: 'window' }))
      .toMatchObject({ status: 'ready', snapshot: { balance: '95.50' } });
    expect(outbound).toHaveBeenCalledExactlyOnceWith(ENDPOINT, expect.objectContaining({ redirect: 'error' }));
    expect(fetcher).not.toHaveBeenCalled();
  });
});
