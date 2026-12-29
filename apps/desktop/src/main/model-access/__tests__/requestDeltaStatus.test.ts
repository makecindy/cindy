import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discardManagedRequestDeltaBases } from '@cindy/anthropic-compat-proxy';
import { createServerApiClient } from '../../serverApiClient.js';
import { createRequestDeltaStatus, REQUEST_DELTA_PATH, requestDeltaApiOptions } from '../requestDeltaStatusCore.js';

vi.mock('@cindy/anthropic-compat-proxy', () => ({
  discardManagedRequestDeltaBases: vi.fn(),
}));

const HOUR = 60 * 60_000;
const clients: ReturnType<typeof createRequestDeltaStatus>[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(new Date('2030-01-01'));
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.mocked(discardManagedRequestDeltaBases).mockClear();
});

afterEach(() => {
  for (const client of clients.splice(0)) client.reset();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function fixture() {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = createRequestDeltaStatus();
  clients.push(client);
  const refresh = vi.fn(async () => true);
  const invalidateSession = vi.fn(async () => {});
  const api = createServerApiClient({
    fetch,
    locale: () => 'en',
    auth: { getAccessToken: () => 'fixture', refresh, invalidateSession },
    log: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  const request = (signal: AbortSignal) => api<unknown>(REQUEST_DELTA_PATH, requestDeltaApiOptions('http://127.0.0.1:1', signal));
  const start = (key = 'member', isCurrent = () => true) => client.setScope({ key, request, isCurrent });
  return { client, fetch, refresh, start };
}

function allow(enabled: boolean): Response {
  return Response.json({ enabled });
}

describe('managed request delta status', () => {
  it('defaults off and follows activation and removal on a nonblocking refresh', async () => {
    const { client, fetch, start } = fixture();
    fetch.mockResolvedValueOnce(allow(true)).mockResolvedValueOnce(allow(false));
    expect(client.isEnabled()).toBe(false);
    start();
    start();
    expect(fetch).not.toHaveBeenCalled();
    expect(client.isEnabled()).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toBe('http://127.0.0.1:1' + REQUEST_DELTA_PATH);
    expect(client.isEnabled()).toBe(true);
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(client.isEnabled()).toBe(false);
    expect(discardManagedRequestDeltaBases).toHaveBeenCalledTimes(1);
  });

  it.each([403, 404])('disables on %s and polls on the regular schedule', async status => {
    const { client, fetch, start } = fixture();
    fetch.mockResolvedValueOnce(allow(true))
      .mockResolvedValueOnce(Response.json({}, { status }))
      .mockResolvedValueOnce(allow(true));
    start();
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(client.isEnabled()).toBe(false);
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(client.isEnabled()).toBe(true);
  });

  it('keeps the current value for network and server errors, retries at bounded intervals, and honors Retry-After', async () => {
    const { client, fetch, refresh, start } = fixture();
    fetch.mockResolvedValueOnce(allow(true))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(Response.json({}, { status: 429, headers: { 'Retry-After': '90' } }))
      .mockResolvedValueOnce(Response.json({}, { status: 502, headers: { 'Retry-After': '240' } }))
      .mockResolvedValueOnce(Response.json({}, { status: 500 }))
      .mockResolvedValueOnce(allow(false));
    start();
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(client.isEnabled()).toBe(true);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(89_999);
    expect(fetch).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(239_999);
    expect(fetch).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(client.isEnabled()).toBe(true);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(fetch).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(fetch).toHaveBeenCalledTimes(6);
    expect(client.isEnabled()).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('times out an unresponsive server and recovers without waiting for the regular refresh', async () => {
    const { client, fetch, start } = fixture();
    fetch.mockImplementationOnce(() => new Promise(() => {})).mockResolvedValueOnce(allow(true));
    start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(client.isEnabled()).toBe(false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(client.isEnabled()).toBe(true);
  });

  it('expires after six hours and checks an overdue refresh on wake without starting another one', async () => {
    const { client, fetch, start } = fixture();
    fetch.mockResolvedValueOnce(allow(true)).mockImplementationOnce(() => new Promise(() => {}));
    start();
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.now() + 5 * HOUR + 59 * 60_000);
    client.refreshIfDue();
    client.refreshIfDue();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(client.isEnabled()).toBe(true);
    vi.setSystemTime(Date.now() + 60_000);
    client.refreshIfDue();
    expect(client.isEnabled()).toBe(false);
    expect(discardManagedRequestDeltaBases).toHaveBeenCalledTimes(1);
  });

  it.each([
    { sleepMs: 7 * HOUR, enabledOnWake: false },
    { sleepMs: HOUR, enabledOnWake: true },
  ])('does not extend the original lease when an old positive response arrives after sleep ($sleepMs ms)', async ({ sleepMs, enabledOnWake }) => {
    const client = createRequestDeltaStatus();
    clients.push(client);
    let resolveOld!: (value: { enabled: boolean }) => void;
    const old = new Promise<{ enabled: boolean }>(resolve => { resolveOld = resolve; });
    const request = vi.fn<() => Promise<{ enabled: boolean }>>()
      .mockResolvedValueOnce({ enabled: true })
      .mockReturnValueOnce(old)
      .mockResolvedValueOnce({ enabled: true });
    client.setScope({ key: 'member', isCurrent: () => true, request });
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(request).toHaveBeenCalledTimes(2);

    vi.setSystemTime(Date.now() + sleepMs);
    client.refreshIfDue();
    expect(client.isEnabled()).toBe(enabledOnWake);
    resolveOld({ enabled: true });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(client.isEnabled()).toBe(enabledOnWake);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledTimes(3);
    expect(client.isEnabled()).toBe(true);
  });

  it.each([200, 403, 404])('honors a late negative status (%s) immediately', async status => {
    const client = createRequestDeltaStatus();
    clients.push(client);
    let finishOld!: () => void;
    const old = new Promise<{ enabled: boolean }>((resolve, reject) => {
      finishOld = () => status === 200 ? resolve({ enabled: false }) : reject({ statusCode: status });
    });
    const request = vi.fn<() => Promise<{ enabled: boolean }>>()
      .mockResolvedValueOnce({ enabled: true })
      .mockReturnValueOnce(old);
    client.setScope({ key: 'member', isCurrent: () => true, request });
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    vi.setSystemTime(Date.now() + HOUR);
    expect(client.isEnabled()).toBe(true);
    finishOld();
    await vi.advanceTimersByTimeAsync(0);
    expect(client.isEnabled()).toBe(false);
  });

  it('discards a slow response after a scope switch and cancels the old query', async () => {
    const client = createRequestDeltaStatus();
    clients.push(client);
    let resolveOld!: (result: { enabled: boolean }) => void;
    const oldResult = new Promise<{ enabled: boolean }>(resolve => { resolveOld = resolve; });
    const oldRequest = vi.fn((_signal: AbortSignal) => oldResult);
    const scope = { key: 'old member and gateway', isCurrent: () => true, request: oldRequest };
    client.setScope(scope);
    await vi.advanceTimersByTimeAsync(0);
    client.setScope(scope);
    expect(oldRequest).toHaveBeenCalledTimes(1);
    client.setScope({ ...scope, key: 'another member or gateway', request: async () => ({ enabled: false }) });
    expect(oldRequest.mock.calls[0]?.[0].aborted).toBe(true);
    resolveOld({ enabled: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(client.isEnabled()).toBe(false);
  });

  it('closes the gate immediately when the credential scope is invalidated', async () => {
    const { client, fetch, start } = fixture();
    let current = true;
    fetch.mockResolvedValueOnce(allow(true));
    start('gateway', () => current);
    await vi.advanceTimersByTimeAsync(0);
    expect(client.isEnabled()).toBe(true);
    current = false;
    expect(client.isEnabled()).toBe(false);
    expect(discardManagedRequestDeltaBases).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
