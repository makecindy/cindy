import { describe, expect, it, vi } from 'vitest';
import { buildOrganizationConsoleUsageUrl } from '../../consoleHandoff.js';
import { ServerApiError } from '../../serverApiClient.js';
import { createByokGroupQuotaReader, parseByokGroupQuota, type ByokGroupQuotaOwner } from '../byokGroupQuota.js';

const model = 'byok-openai/gpt-6.3-astra';
const quota = (currency = 'CNY') => ({ organizationId: 'org-1', currency, groups: [
  { accessGroupId: 'astra', name: 'Astra', modelIds: [model], models: ['Astra'], limit: 1500, spend: 1499.9, resetAt: null },
] });

function setup() {
  let now = 1000;
  let owner: ByokGroupQuotaOwner | null = { realm: 'cn', organizationId: 'org-1', memberId: 'member-1', baseUrl: 'https://model.example.test' };
  const fetch = vi.fn(async (_path: string, _options: unknown): Promise<unknown> => quota());
  const consoleUsageUrl = vi.fn(async () => 'https://console.example.test/orgs/org-1/personal/overview');
  const onInvalidResponse = vi.fn();
  const reader = createByokGroupQuotaReader({ owner: () => owner, fetch, consoleUsageUrl, onInvalidResponse, now: () => now });
  return { reader, fetch, consoleUsageUrl, onInvalidResponse, advance: (ms: number) => { now += ms; },
    changeOwner: (newOwner: ByokGroupQuotaOwner | null) => { owner = newOwner; reader.resetIfOwnerChanged(); } };
}

const apiError = (status: number, retryAt?: number) => new ServerApiError('ERROR', status, 'Error', retryAt);

describe('BYOK group quota', () => {
  it.each(['CNY', 'USD'])('preserves %s values, including overspend and unrounded spend', currency => {
    const data = quota(currency);
    data.groups[0]!.spend = 1500.001;
    expect(parseByokGroupQuota(data, 'org-1')).toEqual(data);
    expect(parseByokGroupQuota(data, 'other')).toBeNull();
    expect(parseByokGroupQuota({ ...data, groups: [{ ...data.groups[0], resetAt: 'no date' }] }, 'org-1')).toBeNull();
  });

  it('filters empty groups and resolves overlaps by lowest limit then group ID', () => {
    const data = quota();
    const base = data.groups[0]!;
    data.groups = [base, { ...base, accessGroupId: 'z', limit: 100 }, { ...base, accessGroupId: 'a', limit: 100 },
      { ...base, accessGroupId: 'empty', modelIds: [], models: [] }];
    expect(parseByokGroupQuota(data, 'org-1')?.groups).toEqual([{ ...base, accessGroupId: 'a', limit: 100 }]);
  });

  it('coalesces reads over the canonical query-free endpoint and keeps a 60 second cache', async () => {
    const { reader, fetch, advance, consoleUsageUrl } = setup();
    const first = reader.read();
    expect(reader.read()).toBe(first);
    expect(await first).toMatchObject({ currency: 'CNY', groups: quota().groups });
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/model-access/personal/usage/group-limits', expect.objectContaining({
      method: 'GET', baseUrl: 'https://model.example.test', cache: 'no-store', redactErrorDetails: true,
    }));
    advance(59_999);
    expect(await reader.read()).toEqual(await first);
    expect(consoleUsageUrl).toHaveBeenCalledTimes(1);
    advance(1);
    await reader.read();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([[0, 5000], [85_000, 84_000], [undefined, 60_000], [400_000, 300_000]])('clamps Retry-After %s to %s ms', async (retryAt, delay) => {
    const { reader, fetch, advance } = setup();
    fetch.mockRejectedValueOnce(apiError(429, retryAt));
    expect(await reader.read()).toBeNull();
    advance(delay - 1);
    expect(await reader.read()).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    advance(1);
    expect(await reader.read()).not.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('backs off 30 seconds, 60 seconds and 5 minutes and drops stale data at 5 minutes', async () => {
    const { reader, fetch, advance } = setup();
    const fresh = await reader.read();
    advance(60_000);
    fetch.mockRejectedValueOnce(apiError(503)).mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(apiError(500));
    for (const delay of [30_000, 60_000]) {
      expect(await reader.read()).toEqual(fresh);
      advance(delay - 1);
      const calls = fetch.mock.calls.length;
      expect(await reader.read()).toEqual(fresh);
      expect(fetch).toHaveBeenCalledTimes(calls);
      advance(1);
    }
    expect(await reader.read()).toEqual(fresh);
    advance(150_000);
    expect(await reader.read()).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(4);
    advance(150_000);
    expect(await reader.read()).not.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it.each([401, 403, 404])('drops the old snapshot and negatively caches %s for five minutes', async status => {
    const { reader, fetch, advance } = setup();
    await reader.read();
    advance(60_000);
    fetch.mockRejectedValueOnce(apiError(status));
    expect(await reader.read()).toBeNull();
    advance(299_999);
    expect(await reader.read()).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
    advance(1);
    expect(await reader.read()).not.toBeNull();
  });

  it('drops old in-flight work and cached data after the active member changes', async () => {
    const { reader, fetch, changeOwner, advance } = setup();
    await reader.read();
    advance(60_000);
    let resolve!: (value: unknown) => void;
    fetch.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const old = reader.read();
    changeOwner(null);
    expect(await reader.read()).toBeNull();
    changeOwner({ realm: 'cn', organizationId: 'org-1', memberId: 'member-2', baseUrl: 'https://model.example.test' });
    fetch.mockResolvedValueOnce(quota('USD'));
    expect(await reader.read()).toMatchObject({ currency: 'USD' });
    resolve(quota());
    expect(await old).toBeNull();
    expect(await reader.read()).toMatchObject({ currency: 'USD' });
  });

  it('builds a same-site hosted or standalone Console URL and handles an invalid Auth base', async () => {
    const auth = 'https://auth.example.test';
    expect(await buildOrganizationConsoleUsageUrl(auth, 'one/two', async () => auth))
      .toBe(auth + '/console/orgs/one%2Ftwo/personal/overview');
    expect(await buildOrganizationConsoleUsageUrl(auth, 'org', async () => 'https://console.example.test'))
      .toBe('https://console.example.test/orgs/org/personal/overview');
    expect(await buildOrganizationConsoleUsageUrl(auth, 'org', async () => 'https://foreign.test'))
      .toBe(auth + '/console/orgs/org/personal/overview');
    expect(await buildOrganizationConsoleUsageUrl(null, 'org', async () => auth)).toBeNull();
  });
});
