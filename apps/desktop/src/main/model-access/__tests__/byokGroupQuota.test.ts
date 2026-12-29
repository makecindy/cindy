import { describe, expect, it, vi } from 'vitest';
import type { ByokQuotaGroup } from '../../../shared/modelAccess.js';
import { buildOrganizationConsoleUsageUrl } from '../../consoleHandoff.js';
import { ServerApiError, type ApiFetchOptions } from '../../serverApiClient.js';
import { createByokGroupQuotaReader, parseByokGroupQuota, type ByokGroupQuotaOwner } from '../byokGroupQuota.js';

const model = 'byok-openai/gpt-6.3-astra';
const quota = (currency = 'CNY'): { organizationId: string; currency: string; groups: ByokQuotaGroup[] } => ({ organizationId: 'org-1', currency, groups: [
  { accessGroupId: 'astra', name: 'Astra', modelIds: [model], models: ['Astra'], limit: 1500, spend: 1499.9, resetAt: null },
] });
const resetAt = new Date(41_000).toISOString();
const exhaustedGroup = { ...quota().groups[0]!, limit: 100, spend: 100, resetAt };
const activeGroup = { ...exhaustedGroup, accessGroupId: 'nova', modelIds: ['byok-example/nova'], models: ['Nova'],
  limit: 50, spend: 25, resetAt: new Date(71_000).toISOString() };

function setup() {
  let now = 1000;
  let owner: ByokGroupQuotaOwner | null = { realm: 'cn', organizationId: 'org-1', memberId: 'member-1', baseUrl: 'https://model.example.test' };
  const fetch = vi.fn(async (_path: string, _options: ApiFetchOptions): Promise<unknown> => quota());
  const consoleUsageUrl = vi.fn(async (): Promise<string | null> => 'https://console.example.test/orgs/org-1/personal/overview');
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

  it('reuses quota until the earliest reset and then reads the new cycle', async () => {
    const { reader, fetch, advance } = setup();
    const newCycle = { ...exhaustedGroup, spend: 0, resetAt: new Date(141_000).toISOString() };
    fetch.mockResolvedValueOnce({ ...quota(), groups: [activeGroup, exhaustedGroup] })
      .mockResolvedValueOnce({ ...quota(), groups: [activeGroup, newCycle] });
    expect(await reader.read()).toMatchObject({ groups: [activeGroup, exhaustedGroup] });
    advance(39_000);
    expect(await reader.read()).toMatchObject({ groups: [activeGroup, exhaustedGroup] });
    expect(fetch).toHaveBeenCalledTimes(1);
    advance(2_000);
    expect(await reader.read()).toMatchObject({ groups: [activeGroup, newCycle] });
    expect(await reader.read()).toMatchObject({ groups: [activeGroup, newCycle] });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('retains monthly limits when daily groups are null', () => {
    expect(parseByokGroupQuota({ ...quota(), dailyGroups: null }, 'org-1')?.groups).toEqual(quota().groups);
    expect(parseByokGroupQuota({ ...quota(), dailyGroups: false }, 'org-1')).toBeNull();
  });

  it.each([apiError(502), apiError(429, 91_000)])('keeps only the same model monthly limit across midnight on $message', async error => {
    const { reader, fetch, advance } = setup();
    const month = { ...quota().groups[0]!, spend: 320, resetAt: new Date(141_000).toISOString() };
    const day = { ...exhaustedGroup, limit: 20, spend: 20 };
    fetch.mockResolvedValueOnce({ ...quota(), groups: [month], dailyGroups: [day] }).mockRejectedValueOnce(error);
    expect(await reader.read()).toMatchObject({ groups: [{ ...day, daily: true }, month] });
    advance(61_000);
    expect(await reader.read()).toMatchObject({ groups: [month] });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([apiError(502), apiError(429, 91_000), new Error('offline')])('filters expired groups from fallback after $message', async error => {
    const { reader, fetch, advance } = setup();
    const newCycle = { ...exhaustedGroup, spend: 0, resetAt: new Date(141_000).toISOString() };
    fetch.mockResolvedValueOnce({ ...quota(), groups: [activeGroup, exhaustedGroup] })
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce({ ...quota(), groups: [newCycle] });
    expect(await reader.read()).toMatchObject({ groups: [activeGroup, exhaustedGroup] });
    advance(61_000);
    expect(await reader.read()).toMatchObject({ groups: [activeGroup] });
    advance(9_000);
    expect(await reader.read()).toMatchObject({ groups: [] });
    expect(fetch).toHaveBeenCalledTimes(2);
    advance(21_000);
    expect(await reader.read()).toMatchObject({ groups: [newCycle] });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('filters a response that crosses the reset during the request and refreshes on the next read', async () => {
    const { reader, fetch, advance } = setup();
    const response = Promise.withResolvers<unknown>();
    fetch.mockReturnValueOnce(response.promise);
    const pending = reader.read();
    advance(40_000);
    expect(reader.read()).toBe(pending);
    response.resolve({ ...quota(), groups: [exhaustedGroup] });
    expect(await pending).toMatchObject({ groups: [] });
    expect(await reader.read()).toMatchObject({ groups: quota().groups });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('backs off repeated successful responses with groups that expired before the request', async () => {
    const { reader, fetch, advance } = setup();
    const expiredResponse = { ...quota(), groups: [activeGroup, exhaustedGroup] };
    const newCycle = { ...exhaustedGroup, spend: 0, resetAt: new Date(141_000).toISOString() };
    fetch.mockResolvedValueOnce(expiredResponse).mockResolvedValueOnce(expiredResponse)
      .mockResolvedValueOnce({ ...quota(), groups: [activeGroup, newCycle] });
    advance(40_000);
    for (const requests of [1, 2]) {
      expect(await reader.read()).toMatchObject({ groups: [activeGroup] });
      expect(await reader.read()).toMatchObject({ groups: [activeGroup] });
      advance(4_999);
      expect(await reader.read()).toMatchObject({ groups: [activeGroup] });
      expect(fetch).toHaveBeenCalledTimes(requests);
      advance(1);
    }
    expect(await reader.read()).toMatchObject({ groups: [activeGroup, newCycle] });
    expect(await reader.read()).toMatchObject({ groups: [activeGroup, newCycle] });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('checks the deadline again after looking up the usage link', async () => {
    const { reader, fetch, advance, consoleUsageUrl } = setup();
    const link = Promise.withResolvers<string>();
    const lookupStarted = Promise.withResolvers<void>();
    consoleUsageUrl.mockImplementationOnce(() => {
      lookupStarted.resolve();
      return link.promise;
    });
    fetch.mockResolvedValueOnce({ ...quota(), groups: [exhaustedGroup] });
    const pending = reader.read();
    await lookupStarted.promise;
    advance(40_000);
    link.resolve('https://console.example.test/usage');
    expect(await pending).toMatchObject({ groups: [] });
    expect(await reader.read()).toMatchObject({ groups: quota().groups });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('returns the new cycle on the shared read when the first response crosses a reset within budget', async () => {
    const { reader, fetch, advance, consoleUsageUrl } = setup();
    const firstResponse = Promise.withResolvers<unknown>();
    const secondResponse = Promise.withResolvers<unknown>();
    const secondStarted = Promise.withResolvers<void>();
    const newCycle = { ...exhaustedGroup, spend: 0, resetAt: new Date(141_000).toISOString() };
    fetch.mockReturnValueOnce(firstResponse.promise).mockImplementationOnce(() => {
      secondStarted.resolve();
      return secondResponse.promise;
    });
    advance(39_900);
    const pending = reader.read();
    expect(reader.read()).toBe(pending);
    advance(100);
    firstResponse.resolve({ ...quota(), groups: [exhaustedGroup] });
    await Promise.race([secondStarted.promise, pending]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(reader.read()).toBe(pending);
    const firstOptions = fetch.mock.calls[0]![1];
    const secondOptions = fetch.mock.calls[1]![1];
    expect(firstOptions.timeoutMs).toBe(8_000);
    expect(secondOptions.timeoutMs).toBe(7_900);
    expect(secondOptions.signal).toBe(firstOptions.signal);
    secondResponse.resolve({ ...quota(), groups: [newCycle] });
    expect(await pending).toMatchObject({ groups: [newCycle] });
    expect(await reader.read()).toBe(await pending);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(consoleUsageUrl).toHaveBeenCalledTimes(1);
  });

  it('follows a reset crossed during the usage link lookup even when an older group was already expired', async () => {
    const { reader, fetch, advance, consoleUsageUrl } = setup();
    const newCycle = { ...activeGroup, spend: 0, resetAt: new Date(141_000).toISOString() };
    fetch.mockResolvedValueOnce({ ...quota(), groups: [activeGroup, exhaustedGroup] })
      .mockResolvedValueOnce({ ...quota(), groups: [newCycle] });
    consoleUsageUrl.mockImplementationOnce(async () => {
      advance(100);
      return null;
    });
    advance(69_900);
    expect(await reader.read()).toMatchObject({ groups: [newCycle], consoleUsageUrl: null });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1]![1].timeoutMs).toBe(7_900);
    expect(consoleUsageUrl).toHaveBeenCalledTimes(1);
  });

  it('skips the second request when the remaining budget is exactly zero', async () => {
    const { reader, fetch, advance } = setup();
    fetch.mockImplementationOnce(async () => {
      advance(8_000);
      return { ...quota(), groups: [exhaustedGroup] };
    });
    advance(39_900);
    expect(await reader.read()).toMatchObject({ groups: [] });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    { kind: 'an empty list', groups: [] },
    { kind: 'only groups without a reset time', groups: quota().groups },
  ])('does not follow up for $kind', async ({ groups }) => {
    const { reader, fetch, advance } = setup();
    fetch.mockImplementationOnce(async () => {
      advance(100);
      return { ...quota(), groups };
    });
    expect(await reader.read()).toMatchObject({ groups });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([0, 100])('backs off if the second response still has expired groups after %s ms', async secondDelay => {
    const { reader, fetch, advance, consoleUsageUrl } = setup();
    const survivor = quota().groups[0]!;
    const first = { ...exhaustedGroup, accessGroupId: 'orion', modelIds: ['byok-example/orion'], models: ['Orion'] };
    const second = { ...activeGroup, resetAt: new Date(41_050).toISOString() };
    fetch.mockImplementationOnce(async () => {
      advance(100);
      return { ...quota(), groups: [first, second, survivor] };
    }).mockImplementationOnce(async () => {
      advance(secondDelay);
      const expired = secondDelay === 0 ? first : second;
      return { ...quota(), groups: [expired, survivor] };
    });
    advance(39_900);
    expect(await reader.read()).toMatchObject({ groups: [survivor] });
    advance(4_999);
    expect(await reader.read()).toMatchObject({ groups: [survivor] });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(consoleUsageUrl).toHaveBeenCalledTimes(1);
    advance(1);
    expect(await reader.read()).toMatchObject({ groups: [survivor] });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['502', apiError(502), 30_000],
    ['429', apiError(429, 61_000), 20_000],
    ['offline', new Error('offline'), 30_000],
  ] as const)('keeps the valid first-response groups and the existing backoff after a second-read %s', async (_, error, delay) => {
    const { reader, fetch, advance, consoleUsageUrl } = setup();
    fetch.mockImplementationOnce(async () => {
      advance(100);
      return { ...quota(), groups: [activeGroup, exhaustedGroup] };
    }).mockRejectedValueOnce(error);
    advance(39_900);
    expect(await reader.read()).toMatchObject({ groups: [activeGroup] });
    expect(fetch).toHaveBeenCalledTimes(2);
    advance(delay - 1);
    expect(await reader.read()).toMatchObject({ groups: [activeGroup] });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(consoleUsageUrl).toHaveBeenCalledTimes(1);
    advance(1);
    expect(await reader.read()).toMatchObject({ groups: quota().groups });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each(['unauthorized', 'invalid'])('clears the first snapshot if the second response is %s', async outcome => {
    const { reader, fetch, advance, onInvalidResponse } = setup();
    fetch.mockImplementationOnce(async () => {
      advance(100);
      return { ...quota(), groups: [activeGroup, exhaustedGroup] };
    });
    if (outcome === 'unauthorized') fetch.mockRejectedValueOnce(apiError(401));
    else fetch.mockResolvedValueOnce({ ...quota(), organizationId: 'other' });
    advance(39_900);
    expect(await reader.read()).toBeNull();
    expect(await reader.read()).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(onInvalidResponse).toHaveBeenCalledTimes(outcome === 'invalid' ? 1 : 0);
  });

  it('aborts the shared controller and discards the second response on account change', async () => {
    const { reader, fetch, advance, changeOwner } = setup();
    const response = Promise.withResolvers<unknown>();
    const secondStarted = Promise.withResolvers<void>();
    fetch.mockImplementationOnce(async () => {
      advance(100);
      return { ...quota(), groups: [activeGroup, exhaustedGroup] };
    }).mockImplementationOnce(() => {
      secondStarted.resolve();
      return response.promise;
    });
    advance(39_900);
    const pending = reader.read();
    await Promise.race([pending, secondStarted.promise]);
    expect(fetch).toHaveBeenCalledTimes(2);
    const { signal } = fetch.mock.calls[1]![1];
    expect(signal?.aborted).toBe(false);
    changeOwner({ realm: 'cn', organizationId: 'org-1', memberId: 'member-2', baseUrl: 'https://model.example.test' });
    expect(signal?.aborted).toBe(true);
    fetch.mockResolvedValueOnce(quota('USD'));
    expect(await reader.read()).toMatchObject({ currency: 'USD' });
    response.resolve(quota());
    expect(await pending).toBeNull();
    expect(await reader.read()).toMatchObject({ currency: 'USD' });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each([undefined, 'no date'])('keeps the invalid-response fallback for resetAt %s', async invalidResetAt => {
    const { reader, fetch, advance, onInvalidResponse } = setup();
    const { resetAt: _resetAt, ...groupWithoutReset } = exhaustedGroup;
    const group = invalidResetAt === undefined ? groupWithoutReset : { ...groupWithoutReset, resetAt: invalidResetAt };
    fetch.mockResolvedValueOnce({ ...quota(), groups: [group] });
    expect(await reader.read()).toBeNull();
    expect(onInvalidResponse).toHaveBeenCalledTimes(1);
    advance(59_999);
    expect(await reader.read()).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    advance(1);
    expect(await reader.read()).toMatchObject({ groups: quota().groups });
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

it('keeps daily, weekly and monthly allowances for the same model, but only the smallest per period', () => {
  const body = quota();
  const today = { ...body.groups[0]!, limit: 20, spend: 5, resetAt };
  const week = { ...today, limit: 75 };
  const snapshot = parseByokGroupQuota({ ...body, dailyGroups: [{ ...today, limit: 30 }, today], weeklyGroups: [week, { ...week, limit: 95 }] }, 'org-1');
  expect(snapshot?.groups).toHaveLength(3);
  expect(snapshot?.groups).toContainEqual({ ...week, weekly: true });
  expect(parseByokGroupQuota({ ...body, weeklyGroups: false }, 'org-1')).toBeNull();
  expect(snapshot?.groups).toContainEqual({ ...today, daily: true });
  expect(snapshot?.groups).toContainEqual(body.groups[0]);
});
