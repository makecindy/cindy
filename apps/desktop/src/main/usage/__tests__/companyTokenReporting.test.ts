import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs, { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCompanyTokenReporting } from '../companyTokenReporting.desktop';
import { beginCompanyTurn, companyExecutionReporting, startCompanyUsage, takeCompanyTurn } from '../companyTokenFacts';
import { closeLegacyConsentMigration, isAnalyticsAllowed, setAnalyticsEnabled } from '../../analytics-settings-store';

const ports = vi.hoisted(() => ({
  fetch: vi.fn(),
  getPath: vi.fn(),
  getAuthState: vi.fn(),
  token: vi.fn(),
  subscribe: vi.fn(),
  refreshAuth: vi.fn(),
}));
vi.mock('electron', () => ({ app: { getPath: ports.getPath, isPackaged: true }, net: { fetch: ports.fetch } }));
vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn() }) },
}));
vi.mock('../../authManager.js', () => ({
  getActiveAuthRealm: () => 'cn',
  getAuthState: ports.getAuthState,
  getAccessToken: ports.token,
  onAuthStateChange: ports.subscribe,
  refresh: ports.refreshAuth,
}));
vi.mock('../../clientEndpointsService.js', () => ({
  getClientEndpointForRealm: () => 'https://tenant.invalid',
}));
vi.mock('../../maker-host/active-catalog.js', () => ({
  getActiveCatalog: () => ({ providers: [] }),
}));
vi.mock('../../model-access/effectiveEndpoint.js', () => ({ effectiveXdGatewayBaseUrl: () => '' }));
vi.mock('../../cindy-brain/pluginHarnesses.js', () => ({
  getPluginHarnessRegistry: () => ({ list: () => [
    { key: '_root__cindy-antigravity-acp:agy', reportsUsage: true },
    { key: 'registered:without-usage', reportsUsage: false },
  ] }),
}));
const org = { id: 'member1', orgId: 'org1', membershipKind: 'org' };
const state = {
  user: org,
  isAuthenticated: true,
  mode: 'cloud',
  canEnterApp: true,
  ownerGeneration: 1,
  deviceId: 'device1',
};
const member = {
  id: org.id,
  orgId: org.orgId,
  kind: 'org',
  role: 'member',
  displayName: 'Employee',
  email: null,
  orgName: 'Company',
};
const rule = { models: ['gpt-5'], memberRevision: 1, orgRevision: 2, participating: true };
const me = (enabled: boolean) => ({
  membership: { ...member, ...(enabled && { companyTokenReporting: rule }) },
  passportId: 'p',
  identities: [],
});
const counts = { input: 11, output: 2, cacheRead: 1, cacheWrite: 3 };
let dir: string;
let service: ReturnType<typeof createCompanyTokenReporting>;
let settingsChanged: (allowed: boolean, explicitEnabled?: boolean) => void;
const subscribeSettings = (listener: typeof settingsChanged) => {
  settingsChanged = listener;
  return () => {};
};
beforeEach(() => {
  vi.resetAllMocks();
  dir = mkdtempSync(path.join(os.tmpdir(), 'cindy-company-test-'));
  ports.getPath.mockReturnValue(dir);
  ports.getAuthState.mockReturnValue(state);
  ports.token.mockReturnValue('test');
  ports.subscribe.mockReturnValue(() => undefined);
  ports.refreshAuth.mockResolvedValue(false);
  service = createCompanyTokenReporting(subscribeSettings);
});
afterEach(() => {
  service.dispose();
  rmSync(dir, { recursive: true, force: true });
});

it('delivers enterprise SSO usage without granting personal analytics consent', async () => {
  closeLegacyConsentMigration();
  const settingsFile = path.join(dir, 'analytics-settings.json');
  const before = readFileSync(settingsFile, 'utf8');
  expect(JSON.parse(before)).toEqual({ legacyConsentMigrationClosed: true });
  const batches: unknown[] = [];
  ports.fetch.mockImplementation(async (url, options) => {
    if (url.endsWith('/api/me')) return Response.json(me(true));
    if (url.endsWith('/batches')) batches.push(JSON.parse(options.body).rows);
    return new Response(null, { status: 204 });
  });
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date('2026-01-05T08:00:00Z'));
    const onAuthChange = ports.subscribe.mock.lastCall![0];
    ports.getAuthState.mockReturnValue({ ...state, isAuthenticated: false, user: null });
    onAuthChange();
    expect(startCompanyUsage()).toBeUndefined();
    expect(ports.fetch).not.toHaveBeenCalled();
    ports.getAuthState.mockReturnValue(state);
    onAuthChange();
    await vi.advanceTimersByTimeAsync(0);
    const record = startCompanyUsage();
    expect(record).toBeTypeOf('function');
    record!([{ model: 'gpt-5', ...counts }]);
    expect(isAnalyticsAllowed()).toBe(false);
    settingsChanged(isAnalyticsAllowed());
    const opens = vi.spyOn(fs, 'openSync');
    try {
      for (let i = 0; i < 100; i++) startCompanyUsage();
      expect(opens).not.toHaveBeenCalled();
    } finally {
      opens.mockRestore();
    }
    expect(ports.fetch).toHaveBeenCalledTimes(1);
    expect(batches).toEqual([]);
    vi.setSystemTime(new Date('2026-01-07T08:00:00Z'));
    service.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(batches).toEqual([[{ day: '2026-01-05', model: 'gpt-5', ...counts }]]);
    expect(isAnalyticsAllowed()).toBe(false);
    expect(readFileSync(settingsFile, 'utf8')).toBe(before);
  } finally { vi.useRealTimers(); }
});

it('captures only reported public usage from registered ACP engines that declare usage', async () => {
  const batches: unknown[] = [];
  ports.fetch.mockImplementation(async (url, options) => {
    if (url.endsWith('/api/me')) return Response.json(me(true));
    if (url.endsWith('/batches')) batches.push(JSON.parse(options.body).rows);
    return new Response(null, { status: 204 });
  });
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date('2026-01-05T08:00:00Z'));
    ports.subscribe.mock.lastCall![0]();
    await vi.advanceTimersByTimeAsync(0);
    const context = {};
    beginCompanyTurn(context, 'acp-plugin:unregistered:agy', 'acp');
    expect(takeCompanyTurn(context)).toBeUndefined();
    beginCompanyTurn(context, 'acp-plugin:registered:without-usage', 'acp');
    expect(takeCompanyTurn(context)).toBeUndefined();
    beginCompanyTurn(context, 'acp-plugin:_root__cindy-antigravity-acp:agy', 'acp');
    takeCompanyTurn(context)!([{ model: 'openai/gpt-5-high', ...counts }, { model: 'byok-hidden/gpt-5', ...counts }]);
    expect(takeCompanyTurn(context)).toBeUndefined();
    vi.setSystemTime(new Date('2026-01-07T08:00:00Z'));
    service.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(batches).toEqual([[{ day: '2026-01-05', model: 'gpt-5', ...counts }]]);
  } finally { vi.useRealTimers(); }
});

it('pauses on an unreadable usage preference and delivers the saved aggregate after a settings change', async () => {
  const settingsFile = path.join(dir, 'analytics-settings.json');
  const outbox = path.join(dir, 'company-token-outbox.json');
  const { CompanyTokenQueue } = await import('../companyTokenQueue');
  new CompanyTokenQueue(outbox).add(
    { owner: JSON.stringify(['cn', org.orgId, org.id]), orgRevision: 2, memberRevision: 1 },
    [{ day: '2020-01-01', model: 'gpt-5', ...counts }],
  );
  writeFileSync(settingsFile, '{broken');
  ports.fetch.mockImplementation(async url => url.endsWith('/api/me') ? Response.json(me(true)) : new Response(null, { status: 204 }));
  service.refresh();
  expect(startCompanyUsage()).toBeUndefined();
  expect(ports.fetch).not.toHaveBeenCalled();
  expect(existsSync(outbox)).toBe(true);
  writeFileSync(settingsFile, JSON.stringify({ analyticsEnabled: true }));
  settingsChanged(isAnalyticsAllowed());
  await vi.waitFor(() => expect(existsSync(outbox)).toBe(false));
  expect(ports.fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    '/api/me', '/api/orgs/org1/company-token-reporting/batches',
  ]);
});

it('restores enterprise capture after an explicit enable repairs wrongly typed preferences', async () => {
  const file = path.join(dir, 'analytics-settings.json');
  writeFileSync(file, JSON.stringify({
    analyticsEnabled: false, privacyConsentAccepted: 'true', legacyConsentMigrationClosed: 'bad',
    futureSetting: { keep: true },
  }));
  expect(isAnalyticsAllowed()).toBe(false);
  ports.fetch.mockImplementation(async url => {
    if (url.endsWith('/api/me')) return Response.json(me(true));
    throw new Error('unexpected request');
  });
  service.refresh();
  expect(ports.fetch).not.toHaveBeenCalled();
  expect(startCompanyUsage()).toBeUndefined();
  setAnalyticsEnabled(true);
  settingsChanged(isAnalyticsAllowed(), true);
  await vi.waitFor(() => expect(startCompanyUsage()).toBeTypeOf('function'));
  startCompanyUsage()!([{ model: 'gpt-5', ...counts }]);
  expect(existsSync(path.join(dir, 'company-token-outbox.json'))).toBe(true);
  expect(isAnalyticsAllowed()).toBe(false);
  expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
    analyticsEnabled: true, futureSetting: { keep: true },
  });
});

it.each([
  { ...state, mode: 'local' },
  { ...state, isAuthenticated: false },
  { ...state, user: { ...org, membershipKind: 'personal' } },
])(
  'does not expose, collect or call services without an active company identity',
  async (status) => {
    ports.getAuthState.mockReturnValue(status);
    service.refresh();
    expect(startCompanyUsage()).toBeUndefined();
    settingsChanged(isAnalyticsAllowed(), true);
    expect(ports.fetch).not.toHaveBeenCalled();
    expect(readdirSync(dir)).toEqual([]);
  },
);
it('keeps the policy until its 12-hour recheck and ignores unchanged identity notifications', async () => {
  service.dispose();
  vi.useFakeTimers();
  try {
    let finish!: (response: Response) => void;
    ports.fetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(Response.json(me(false)));
    service = createCompanyTokenReporting(subscribeSettings);
    service.refresh();
    await vi.advanceTimersByTimeAsync(1_000);
    finish(Response.json(me(true)));
    await vi.advanceTimersByTimeAsync(0);
    const onAuthChange = ports.subscribe.mock.lastCall![0];
    onAuthChange();
    await vi.advanceTimersByTimeAsync(12 * 60 * 60_000 - 60_000 - 1_000);
    expect(ports.fetch).toHaveBeenCalledTimes(1);
    expect(startCompanyUsage()).toBeTypeOf('function');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ports.fetch).toHaveBeenCalledTimes(2);
    expect(startCompanyUsage()).toBeUndefined();
  } finally {
    service.dispose();
    vi.useRealTimers();
  }
});

it.each(['policy', 'withdrawal', 'batch'] as const)(
  'automatically retries a failed %s after five minutes and restores the normal cadence',
  async (failure) => {
    const { CompanyTokenQueue } = await import('../companyTokenQueue');
    service.dispose();
    vi.useFakeTimers();
    try {
      const file = path.join(dir, 'company-token-outbox.json');
      if (failure === 'batch') {
        new CompanyTokenQueue(file).add(
          { owner: JSON.stringify(['cn', org.orgId, org.id]), orgRevision: 2, memberRevision: 1 },
          [{ day: '2020-01-01', model: 'gpt-5', ...counts }],
        );
      }
      const failedRoute = { policy: '/api/me', withdrawal: '/participation', batch: '/batches' }[failure];
      const batches: string[] = [];
      let attempts = 0;
      let participating = true;
      ports.fetch.mockImplementation(async (url: string, options) => {
        if (url.endsWith('/batches')) batches.push(JSON.parse(options.body).batchId);
        if (url.endsWith(failedRoute) && ++attempts === 1) throw new Error('offline');
        if (url.endsWith('/api/me')) return Response.json({
          ...me(true), membership: { ...member, companyTokenReporting: { ...rule, participating } },
        });
        if (url.endsWith('/participation')) participating = JSON.parse(options.body).participating;
        return new Response(null, { status: 204 });
      });
      service = createCompanyTokenReporting(subscribeSettings);
      if (failure === 'withdrawal') {
        writeFileSync(path.join(dir, 'analytics-settings.json'), JSON.stringify({
          analyticsEnabled: true, privacyConsentAccepted: true, legacyConsentMigrationClosed: 'bad',
        }));
        setAnalyticsEnabled(false);
        settingsChanged(false, false);
      } else {
        service.refresh();
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toBe(1);
      expect(companyExecutionReporting()?.available()).toBe(failure === 'batch');
      if (failure === 'withdrawal') {
        expect(readdirSync(dir).some(name => name.startsWith('company-token-opt-out-'))).toBe(true);
        const file = path.join(dir, 'analytics-settings.json');
        const saved = JSON.parse(readFileSync(file, 'utf8'));
        expect(saved).toMatchObject({ analyticsEnabled: false, privacyConsentAccepted: true });
        writeFileSync(file, JSON.stringify({ ...saved, legacyConsentMigrationClosed: 'bad' }));
      }
      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
      expect(attempts).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempts).toBe(2);
      expect(companyExecutionReporting()?.available()).toBe(failure !== 'withdrawal');
      if (failure === 'withdrawal') {
        expect(participating).toBe(false);
        expect(ports.fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
          '/api/me', '/api/orgs/org1/company-token-reporting/participation',
          '/api/me', '/api/orgs/org1/company-token-reporting/participation',
        ]);
        expect(readdirSync(dir)).toEqual(['analytics-settings.json']);
      }
      if (failure === 'batch') expect(batches).toEqual([batches[0], batches[0]]);
      const requests = ports.fetch.mock.calls.length;
      await vi.advanceTimersByTimeAsync(12 * 60 * 60_000 - 1);
      expect(ports.fetch).toHaveBeenCalledTimes(requests);
      await vi.advanceTimersByTimeAsync(1);
      expect(ports.fetch).toHaveBeenCalledTimes(requests + (failure === 'withdrawal' ? 0 : 1));
    } finally {
      service.dispose();
      vi.useRealTimers();
    }
  },
);

it('never schedules another request when an offline response arrives after disposal', async () => {
  service.dispose();
  vi.useFakeTimers();
  try {
    let fail!: (error: Error) => void;
    ports.fetch.mockReturnValue(new Promise((_resolve, reject) => { fail = reject; }));
    service = createCompanyTokenReporting(subscribeSettings);
    service.refresh();
    service.dispose();
    fail(new Error('offline'));
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(ports.fetch).toHaveBeenCalledTimes(1);
    expect(companyExecutionReporting()?.available()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    service.dispose();
    vi.useRealTimers();
  }
});

it('does not use the short retry cadence when the server denies company authorization', async () => {
  service.dispose();
  vi.useFakeTimers();
  try {
    ports.fetch.mockResolvedValue(new Response(null, { status: 403 }));
    service = createCompanyTokenReporting(subscribeSettings);
    service.refresh();
    await vi.advanceTimersByTimeAsync(12 * 60 * 60_000 - 1);
    expect(ports.fetch).toHaveBeenCalledTimes(1);
    expect(startCompanyUsage()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(ports.fetch).toHaveBeenCalledTimes(2);
  } finally {
    service.dispose();
    vi.useRealTimers();
  }
});

it('uses only the account endpoint until the company enables reporting; stops and purges immediately on opt-out', async () => {
  let enabled = false;
  ports.fetch.mockImplementation(async (url: string) => {
    if (url.endsWith('/api/me')) return Response.json(me(enabled));
    throw new Error('offline');
  });
  service.refresh();
  await vi.waitFor(() => expect(ports.fetch).toHaveBeenCalledTimes(1));
  expect(startCompanyUsage()).toBeUndefined();
  enabled = true;
  service.refresh();
  await vi.waitFor(() => expect(startCompanyUsage()).toBeTypeOf('function'));
  expect(companyExecutionReporting()?.available()).toBe(true);
  expect(companyExecutionReporting()?.challenge('nonce')).toMatchObject({ nonce: 'nonce' });
  const record = startCompanyUsage()!;
  record([{ model: 'gpt-5', ...counts }]);
  const file = path.join(dir, 'company-token-outbox.json');
  expect(existsSync(file)).toBe(true);
  setAnalyticsEnabled(false);
  settingsChanged(false, false);
  expect(companyExecutionReporting()?.available()).toBe(false);
  record([{ model: 'gpt-5', ...counts }]);
  expect(existsSync(file)).toBe(false);
  await vi.waitFor(() => expect(ports.fetch.mock.calls.filter(([url]) => url.endsWith('/participation'))).toHaveLength(1));
  expect(
    ports.fetch.mock.calls.map((call) => call[0]).filter((url) => !url.endsWith('/api/me')),
  ).toEqual(['https://tenant.invalid/api/orgs/org1/company-token-reporting/participation']);
  service.dispose();
  service = createCompanyTokenReporting(subscribeSettings);
  service.refresh();
  await vi.waitFor(() =>
    expect(
      ports.fetch.mock.calls.filter((call) => call[0].endsWith('/participation')),
    ).toHaveLength(2),
  );
  expect(startCompanyUsage()).toBeUndefined();
});
it('leaves a previous member withdrawal in place until an explicit enable, then only records new turns', async () => {
  let participating = false;
  const changes: boolean[] = [];
  ports.fetch.mockImplementation(async (url, options) => {
    if (url.endsWith('/api/me')) return Response.json({
      ...me(true), membership: { ...member, companyTokenReporting: { ...rule, participating } },
    });
    if (url.endsWith('/participation')) {
      participating = JSON.parse(options.body).participating;
      changes.push(participating);
      return new Response(null, { status: 204 });
    }
    throw new Error('unexpected delivery');
  });
  service.dispose();
  setAnalyticsEnabled(false);
  service = createCompanyTokenReporting(subscribeSettings);
  service.refresh();
  expect(ports.fetch).not.toHaveBeenCalled();
  setAnalyticsEnabled(true);
  settingsChanged(isAnalyticsAllowed());
  await vi.waitFor(() => expect(ports.fetch).toHaveBeenCalledTimes(1));
  expect(startCompanyUsage()).toBeUndefined();
  expect(changes).toEqual([]);
  settingsChanged(isAnalyticsAllowed(), true);
  await vi.waitFor(() => expect(startCompanyUsage()).toBeTypeOf('function'));
  expect(changes).toEqual([true]);
  const prior = startCompanyUsage()!;
  setAnalyticsEnabled(false);
  settingsChanged(false, false);
  prior([{ model: 'gpt-5', ...counts }]);
  expect(existsSync(path.join(dir, 'company-token-outbox.json'))).toBe(false);
  expect(companyExecutionReporting()?.challenge('nonce')).toBeNull();
  await vi.waitFor(() => expect(changes).toEqual([true, false]));
});

it('cancels an in-flight report and discards its pending batch when the master switch closes', async () => {
  const { CompanyTokenQueue } = await import('../companyTokenQueue');
  const file = path.join(dir, 'company-token-outbox.json');
  const scope = { owner: JSON.stringify(['cn', org.orgId, org.id]), orgRevision: 2, memberRevision: 1 };
  new CompanyTokenQueue(file).add(scope, [{ day: '2020-01-01', model: 'gpt-5', ...counts }]);
  let sent: AbortSignal | undefined;
  ports.fetch.mockImplementation(async (url, options) => {
    if (url.endsWith('/api/me')) return Response.json(me(true));
    if (url.endsWith('/participation')) return new Response(null, { status: 204 });
    sent = options.signal;
    return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  });
  service.refresh();
  await vi.waitFor(() => expect(sent).toBeDefined());
  setAnalyticsEnabled(false);
  settingsChanged(false, false);
  expect(sent?.aborted).toBe(true);
  expect(existsSync(file)).toBe(false);
  await vi.waitFor(() => expect(ports.fetch.mock.calls.some(([url]) => url.endsWith('/participation'))).toBe(true));
});

it('drops an old in-flight policy response after logout and never reports a turn across identities', async () => {
  let finish!: (r: Response) => void;
  ports.fetch.mockReturnValue(
    new Promise<Response>((resolve) => {
      finish = resolve;
    }),
  );
  service.refresh();
  ports.getAuthState.mockReturnValue({
    ...state,
    isAuthenticated: false,
    user: null,
    ownerGeneration: 2,
  });
  service.refresh();
  finish(Response.json(me(true)));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(startCompanyUsage()).toBeUndefined();
  expect(readdirSync(dir)).toEqual([]);
});

it('accepts proven subscription and BYOK routes and rejects explicit or disguised Gateway routes', async () => {
  const { directCompanyTokenRoute } = await import('../companyTokenRoute');
  const gateway = 'https://gateway.example.test/api';
  const direct = {
    upstream: 'https://provider.example.test/v1',
    authStrategy: 'api-key-header' as const,
  };
  expect(directCompanyTokenRoute('byok', direct, gateway)).toBe(true);
  expect(
    directCompanyTokenRoute(
      'subscription',
      { ...direct, authStrategy: 'oauth-passthrough' },
      gateway,
    ),
  ).toBe(true);
  expect(directCompanyTokenRoute('xd', direct, gateway)).toBe(false);
  expect(
    directCompanyTokenRoute(
      'custom',
      { ...direct, upstream: 'https://gateway.example.test/model' },
      gateway,
    ),
  ).toBe(false);
  expect(
    directCompanyTokenRoute('custom', { ...direct, authStrategy: 'gateway-key' }, gateway),
  ).toBe(false);
  expect(directCompanyTokenRoute('unresolved', undefined, gateway)).toBe(false);
});

it('retains valid collection and the same pending batch when delivery fails', async () => {
  const { CompanyTokenQueue } = await import('../companyTokenQueue');
  const file = path.join(dir, 'company-token-outbox.json');
  const scope = { owner: JSON.stringify(['cn', org.orgId, org.id]), orgRevision: 2, memberRevision: 1 };
  new CompanyTokenQueue(file).add(scope, [{ day: '2020-01-01', model: 'gpt-5', ...counts }]);
  const batches: string[] = [];
  ports.fetch.mockImplementation(async (url, options) => {
    if (url.endsWith('/api/me')) return Response.json(me(true));
    batches.push(JSON.parse(options.body).batchId);
    return new Response(null, { status: batches.length === 1 ? 503 : 200 });
  });
  service.refresh();
  await vi.waitFor(() => expect(batches).toHaveLength(1));
  expect(companyExecutionReporting()?.available()).toBe(true);
  startCompanyUsage()!([{ model: 'gpt-5', ...counts }]);
  service.refresh();
  await vi.waitFor(() => expect(batches).toEqual([batches[0], batches[0]]));
});

it('reports only confirmed Pi root requests even when a Gateway child used the same model', async () => {
  const { recordCompanyPiRoots } = await import('../companyPiReceipts');
  const record = vi.fn();
  const request = { model: 'gpt-5', inputTokens: 12, outputTokens: 7 };
  recordCompanyPiRoots(record, ['pi:1', 'pi:2', 'pi:1', 'pi-child:task:1', 'pi-unattributed:3', undefined]
    .map(id => ({ id, ...request })));
  const sample = { model: 'gpt-5', input: 12, output: 7, cacheRead: 0, cacheWrite: 0 };
  expect(record.mock.calls).toEqual([[[sample, sample]]]);
});

it('coalesces remote renewals and reauthorizes after midnight or a long idle period', async () => {
  const { createCompanyReportingRenewal } = await import('../../remote-agent/controller/companyReportingRenewal');
  const { installExecutionReporting } = await import('../companyTokenFacts');
  const issue = vi.fn().mockResolvedValue('grant');
  installExecutionReporting({ available: () => true, issue, challenge: () => null,
    redeem: async () => undefined, direct: () => false });
  const invoke = vi.fn().mockImplementation(async ([request]) => request.op === 'company-reporting-challenge'
    ? { nonce: '0'.repeat(36), recipient: 'a'.repeat(64) } : { authorized: true });
  const renew = createCompanyReportingRenewal(invoke);
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-18T23:59:50Z'));
  try {
    await Promise.all([renew('run', () => true), renew('run', () => true)]);
    await renew('run', () => true);
    expect(issue).toHaveBeenCalledTimes(1);
    now.mockReturnValue(Date.parse('2026-11-19T00:00:01Z'));
    await renew('run', () => true);
    now.mockReturnValue(Date.parse('2026-11-19T01:30:00Z'));
    await renew('run', () => true);
    expect(issue).toHaveBeenCalledTimes(3);
  } finally {
    now.mockRestore();
    installExecutionReporting(undefined);
  }
});

it('keeps one slow handshake in flight, then backs off failed sends for 30 seconds', async () => {
  const { createCompanyReportingRenewal } = await import('../../remote-agent/controller/companyReportingRenewal');
  const { installExecutionReporting } = await import('../companyTokenFacts');
  installExecutionReporting({ available: () => true, direct: () => true, challenge: () => null,
    issue: async () => null, redeem: async () => undefined });
  let finish!: () => void;
  const invoke = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(null); }))
    .mockResolvedValue(null);
  const now = vi.spyOn(Date, 'now').mockReturnValue(0);
  try {
    const renew = createCompanyReportingRenewal(invoke);
    const first = renew('run', () => true);
    now.mockReturnValue(40_000);
    const second = renew('run', () => true);
    expect(invoke).toHaveBeenCalledTimes(1);
    finish();
    await Promise.all([first, second]);
    for (let i = 0; i < 10; i++) await renew('run', () => true);
    expect(invoke).toHaveBeenCalledTimes(1);
    now.mockReturnValue(70_000);
    await renew('run', () => true);
    expect(invoke).toHaveBeenCalledTimes(2);
  } finally {
    now.mockRestore();
    installExecutionReporting(undefined);
  }
});

it('isolates rejected and damaged receipt queues while delivering local and healthy delegated batches', async () => {
  const { CompanyTokenQueue } = await import('../companyTokenQueue');
  const receipts = Array.from({ length: 6 }, (_, i) => `00000000-0000-4000-8000-00000000000${i}`);
  const [denied, revoked, badRequest, conflict, damaged, healthy] = receipts;
  const root = path.join(dir, 'company-token-executor');
  const scope = { owner: JSON.stringify(['cn', org.orgId, org.id]), orgRevision: 2, memberRevision: 1 };
  const row = { day: '2020-01-01', model: 'gpt-5', ...counts };
  fs.mkdirSync(root);
  for (const receipt of receipts) new CompanyTokenQueue(path.join(root, receipt)).add(scope, [row]);
  writeFileSync(path.join(root, damaged), '{');
  new CompanyTokenQueue(path.join(dir, 'company-token-outbox.json')).add(scope, [row]);
  const checked: string[][] = [];
  const uploads: string[] = [];
  ports.fetch.mockImplementation(async (url, opts) => {
    if (url.endsWith('/api/me')) return Response.json(me(true));
    if (url.endsWith('/receipts/check')) {
      const ids: string[] = JSON.parse(opts.body).receipts;
      checked.push(ids);
      return Response.json({ receipts: checked.length === 1 ? ids : ids.filter(id => id !== revoked) });
    }
    const id = url.split('/').at(-2);
    uploads.push(id);
    return new Response(null, { status: id === denied || id === revoked ? 403
      : id === badRequest ? 400 : id === conflict ? 409 : 204 });
  });
  service.refresh();
  await vi.waitFor(() => {
    expect(checked).toEqual([receipts, [denied, revoked]]);
    expect(uploads).toEqual(['company-token-reporting', denied, revoked, badRequest, conflict, healthy]);
    expect(readdirSync(root)).toEqual([denied, badRequest, conflict, damaged]);
  });
  const saved = [badRequest, conflict].map(id => readFileSync(path.join(root, id), 'utf8'));
  expect(saved.map(value => JSON.parse(value).pending.batchId)).toEqual([expect.any(String), expect.any(String)]);
  expect(companyExecutionReporting()?.available()).toBe(true);
  service.refresh();
  await vi.waitFor(() => expect(checked).toHaveLength(3));
  expect(uploads).toHaveLength(6);
  expect([badRequest, conflict].map(id => readFileSync(path.join(root, id), 'utf8'))).toEqual(saved);
});

it('preserves receipt files when the check response contains invalid entries', async () => {
  const { CompanyTokenQueue } = await import('../companyTokenQueue');
  const root = path.join(dir, 'company-token-executor');
  const receipt = '00000000-0000-4000-8000-000000000000';
  const scope = { owner: JSON.stringify(['cn', org.orgId, org.id]), orgRevision: 2, memberRevision: 1 };
  const row = { day: '2020-01-01', model: 'gpt-5', ...counts };
  fs.mkdirSync(root);
  new CompanyTokenQueue(path.join(root, receipt)).add(scope, [row]);
  ports.fetch.mockImplementation(async url => url.endsWith('/api/me')
    ? Response.json(me(true)) : Response.json({ receipts: [null] }));
  service.refresh();
  await vi.waitFor(() => expect(ports.fetch).toHaveBeenCalledTimes(2));
  expect(new CompanyTokenQueue(path.join(root, receipt)).next(scope, row.day)?.rows).toEqual([row]);
  expect(companyExecutionReporting()?.available()).toBe(true);
});

it('shares executor Retry-After while keeping collection and direct uploads available', async () => {
  const { CompanyTokenQueue } = await import('../companyTokenQueue');
  service.dispose();
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));
    const calls: string[] = [];
    ports.fetch.mockImplementation(async url => {
      calls.push(url.split('/').at(-1));
      if (url.endsWith('/api/me')) return Response.json(me(true));
      if (url.endsWith('/grants')) return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
      if (url.endsWith('/redeem')) return Response.json({});
      return new Response(null, { status: 204 });
    });
    service = createCompanyTokenReporting(subscribeSettings);
    service.refresh();
    await vi.advanceTimersByTimeAsync(0);
    const execution = companyExecutionReporting()!;
    await expect(execution.issue({ nonce: 'nonce', recipient: 'recipient' })).rejects.toThrow('deferred');
    const scope = { owner: JSON.stringify(['cn', org.orgId, org.id]), orgRevision: 2, memberRevision: 1 };
    new CompanyTokenQueue(path.join(dir, 'company-token-outbox.json')).add(scope, [{ day: '2020-01-01', model: 'gpt-5', ...counts }]);
    service.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(['me', 'grants', 'me', 'batches']);
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(execution.redeem('nonce', 'grant')).rejects.toThrow('deferred');
    expect(execution.available()).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(execution.redeem('nonce', 'grant')).resolves.toBeUndefined();
    expect(calls.at(-1)).toBe('redeem');
  } finally {
    service.dispose();
    vi.useRealTimers();
  }
});

it('wakes at the upload slot after the first enqueue and backs off a failed delivery', async () => {
  const { dailyUploadSlot } = await import('../enterpriseDailyUpload');
  service.dispose();
  vi.useFakeTimers();
  try {
    const midnight = Date.parse('2026-01-02T00:00:00Z');
    const slot = dailyUploadSlot(state.deviceId);
    vi.setSystemTime(midnight - 1_000);
    service = createCompanyTokenReporting(subscribeSettings);
    const attempts: number[] = [];
    ports.fetch.mockImplementation(async url => {
      if (url.endsWith('/api/me')) return Response.json(me(true));
      attempts.push(Date.now());
      return new Response(null, { status: attempts.length === 1 ? 503 : 204 });
    });
    service.refresh();
    await vi.advanceTimersByTimeAsync(0);
    startCompanyUsage()!([{ model: 'gpt-5', ...counts }]);
    await vi.advanceTimersByTimeAsync(slot + 1_000);
    expect(attempts).toEqual([]);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(attempts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(attempts).toEqual([attempts[0], attempts[0] + 5 * 60_000]);
  } finally {
    service.dispose();
    vi.useRealTimers();
  }
});

it('refreshes the account and preserves pending uploads when the server rejects the access token', async () => {
  const { CompanyTokenQueue } = await import('../companyTokenQueue');
  const scope = { owner: JSON.stringify(['cn', org.orgId, org.id]), orgRevision: 2, memberRevision: 1 };
  const file = path.join(dir, 'company-token-outbox.json');
  new CompanyTokenQueue(file).add(scope, [{ day: '2020-01-01', model: 'gpt-5', ...counts }]);
  ports.fetch.mockImplementation(async url => url.endsWith('/api/me')
    ? Response.json(me(true)) : new Response(null, { status: 401 }));
  service.refresh();
  await vi.waitFor(() => expect(ports.refreshAuth).toHaveBeenCalledExactlyOnceWith({ serverRejectedToken: true }));
  expect(companyExecutionReporting()?.available()).toBe(false);
  expect(JSON.parse(readFileSync(file, 'utf8')).pending.batchId).toEqual(expect.any(String));
});

it('renews an acknowledged pre-open authorization after the host reservation window', async () => {
  const { createCompanyReportingRenewal } = await import('../../remote-agent/controller/companyReportingRenewal');
  const { installExecutionReporting } = await import('../companyTokenFacts');
  const issue = vi.fn().mockResolvedValue('grant');
  installExecutionReporting({ available: () => true, issue, challenge: () => null,
    redeem: async () => undefined, direct: () => true });
  const invoke = vi.fn(async ([request]) => request.op === 'company-reporting-challenge'
    ? { nonce: '0'.repeat(36), recipient: 'a'.repeat(64) } : { authorized: true });
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date('2026-11-18T12:00:00Z'));
    const renew = createCompanyReportingRenewal(invoke);
    await renew('run-a', () => true, true);
    await vi.advanceTimersByTimeAsync(54_000);
    expect(renew('run-a', () => true)).toBeUndefined();
    expect(issue).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(6_000);
    await renew('run-a', () => true);
    await renew('run-b', () => true);
    expect(issue).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
    installExecutionReporting(undefined);
  }
});

it('drops late challenge results after timeout or run replacement and does not carry failure across midnight', async () => {
  const { createCompanyReportingRenewal } = await import('../../remote-agent/controller/companyReportingRenewal');
  const { installExecutionReporting } = await import('../companyTokenFacts');
  const issue = vi.fn().mockResolvedValue('grant');
  installExecutionReporting({ available: () => true, issue, challenge: () => null,
    redeem: async () => undefined, direct: () => true });
  const challenge = { nonce: '0'.repeat(36), recipient: 'a'.repeat(64) };
  let finish!: (value: unknown) => void;
  const invoke = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(challenge)
    .mockResolvedValueOnce({ authorized: true });
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date('2026-11-18T23:59:12Z'));
    const renew = createCompanyReportingRenewal(invoke);
    const first = renew('run-a', () => true);
    await vi.advanceTimersByTimeAsync(45_000);
    await first;
    await renew('run-b', () => true);
    finish(challenge);
    await Promise.resolve();
    expect(issue).not.toHaveBeenCalled();
    expect(renew('run-b', () => true)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(3_001);
    await renew('run-b', () => true);
    expect(issue).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
    installExecutionReporting(undefined);
  }
});

it('keeps the longest live receipt expiry without extending the shorter record callback', async () => {
  service.dispose();
  vi.useFakeTimers();
  try {
    const now = Date.parse('2026-02-01T12:00:00Z');
    vi.setSystemTime(now);
    service = createCompanyTokenReporting(subscribeSettings);
    const receipt = '00000000-0000-4000-8000-000000000000';
    const check = vi.fn();
    let expiry = now + 120_000;
    ports.fetch.mockImplementation(async (url, options) => {
      if (url.endsWith('/api/me')) return Response.json(me(true));
      if (url.endsWith('/redeem')) return Response.json({
        receipt, day: '2026-02-01', expires: expiry, orgRevision: 2, memberRevision: 1,
      });
      check(JSON.parse(options.body));
      return Response.json({ receipts: [receipt] });
    });
    service.refresh();
    await vi.advanceTimersByTimeAsync(0);
    const execution = companyExecutionReporting()!;
    const longer = await execution.redeem('nonce', 'long');
    expiry = now + 60_000;
    const shorter = await execution.redeem('nonce', 'short');
    await vi.advanceTimersByTimeAsync(60_001);
    service.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledExactlyOnceWith({ receipts: [receipt] });
    shorter!.record([{ model: 'gpt-5', ...counts }]);
    const file = path.join(dir, 'company-token-executor', receipt);
    expect(existsSync(file)).toBe(false);
    longer!.record([{ model: 'gpt-5', ...counts }]);
    expect(JSON.parse(readFileSync(file, 'utf8')).rows).toEqual([{ day: '2026-02-01', model: 'gpt-5', ...counts }]);
  } finally {
    service.dispose();
    vi.useRealTimers();
  }
});

const fixtureReceipt = '00000000-0000-4000-8000-000000000001';
const fixtureScope = { owner: JSON.stringify(['cn', org.orgId, org.id]), orgRevision: 2, memberRevision: 1 };
const fixtureRow = { day: '2020-01-01', model: 'gpt-5', ...counts };

function reportingOutboxes() {
  const local = path.join(dir, 'company-token-outbox.json');
  const delegatedDir = path.join(dir, 'company-token-executor');
  fs.mkdirSync(delegatedDir);
  return { local, delegated: path.join(delegatedDir, fixtureReceipt) };
}

it.each(['/api/me', '/receipts/check', '/batches', '/grants'])(
  'pauses reporting without discarding either queue when %s denies access',
  async deniedRoute => {
    const { CompanyTokenQueue } = await import('../companyTokenQueue');
    service.dispose();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-02T12:00:00Z'));
      service = createCompanyTokenReporting(subscribeSettings);
      const files = reportingOutboxes();
      new CompanyTokenQueue(files.local).add(fixtureScope, [{
        ...fixtureRow, day: deniedRoute === '/batches' ? fixtureRow.day : '2026-12-02',
      }]);
      new CompanyTokenQueue(files.delegated).add(fixtureScope, [{ ...fixtureRow, day: '2026-12-02' }]);
      const saved = [files.local, files.delegated].map(file => readFileSync(file, 'utf8'));
      ports.fetch.mockImplementation(async url => {
        if (url.endsWith(deniedRoute)) return new Response(null, { status: deniedRoute === '/batches' ? 403 : 404 });
        if (url.endsWith('/api/me')) return Response.json(me(true));
        if (url.endsWith('/receipts/check')) return Response.json({ receipts: [fixtureReceipt] });
        return new Response(null, { status: 204 });
      });
      service.refresh();
      await vi.advanceTimersByTimeAsync(0);
      if (deniedRoute === '/grants') {
        await expect(companyExecutionReporting()!.issue({ nonce: 'nonce', recipient: 'recipient' })).rejects.toThrow('Company request failed');
      }
      expect(companyExecutionReporting()?.available()).toBe(false);
      expect(readFileSync(files.delegated, 'utf8')).toBe(saved[1]);
      if (deniedRoute === '/batches') {
        expect(ports.fetch.mock.calls.map(([url]) => url.split('/').at(-1))).toEqual(['me', 'batches']);
        expect(JSON.parse(readFileSync(files.local, 'utf8')).pending.rows).toEqual([fixtureRow]);
      } else {
        expect(readFileSync(files.local, 'utf8')).toBe(saved[0]);
      }
      const count = ports.fetch.mock.calls.length;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(ports.fetch).toHaveBeenCalledTimes(count);
    } finally {
      service.dispose();
      vi.useRealTimers();
    }
  },
);

it.each([{ day: '9/1/2000', pending: false }, { day: '2026-02-30', pending: true }])(
  'quarantines an invalid queue day ($day, pending=$pending) without a refresh loop',
  async ({ day, pending }) => {
    service.dispose();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-02T12:00:00Z'));
      service = createCompanyTokenReporting(subscribeSettings);
      const { delegated } = reportingOutboxes();
      const rows = [{ ...fixtureRow, day }];
      const saved = JSON.stringify({
        ...fixtureScope, rows: pending ? [] : rows,
        pending: pending ? { ...fixtureScope, batchId: 'original', rows } : null,
      });
      writeFileSync(delegated, saved);
      ports.fetch.mockImplementation(async url => url.endsWith('/api/me')
        ? Response.json(me(true)) : Response.json({ receipts: [fixtureReceipt] }));
      service.refresh();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(ports.fetch.mock.calls.map(([url]) => url.split('/').at(-1))).toEqual(['me', 'check']);
      expect(readFileSync(delegated, 'utf8')).toBe(saved);
      expect(companyExecutionReporting()?.available()).toBe(true);
    } finally {
      service.dispose();
      vi.useRealTimers();
    }
  },
);

it('loads the new account while recovery of the old account is still pending', async () => {
  const oldRecovery = Promise.withResolvers<boolean>();
  const newUser = { ...org, id: 'member2' };
  ports.refreshAuth.mockReturnValue(oldRecovery.promise);
  ports.fetch.mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ ...me(true), membership: { ...me(true).membership, id: newUser.id } }));
  try {
    service.refresh();
    await vi.waitFor(() => expect(ports.refreshAuth).toHaveBeenCalledOnce());
    ports.getAuthState.mockReturnValue({ ...state, user: newUser, ownerGeneration: 2 });
    ports.subscribe.mock.lastCall![0]();
    await vi.waitFor(() => expect(companyExecutionReporting()?.available()).toBe(true));
    oldRecovery.resolve(false);
    await Promise.resolve();
    expect(ports.fetch).toHaveBeenCalledTimes(2);
    expect(companyExecutionReporting()?.available()).toBe(true);
  } finally {
    oldRecovery.resolve(false);
  }
});

it.each([400, 409, 'damaged'] as const)(
  'quarantines a bad direct batch (%s) while continuing delegated uploads',
  async status => {
    const { CompanyTokenQueue } = await import('../companyTokenQueue');
    const files = reportingOutboxes();
    if (status === 'damaged') writeFileSync(files.local, '{');
    else new CompanyTokenQueue(files.local).add(fixtureScope, [fixtureRow]);
    new CompanyTokenQueue(files.delegated).add(fixtureScope, [fixtureRow]);
    const requests: string[] = [];
    ports.fetch.mockImplementation(async url => {
      if (url.endsWith('/api/me')) return Response.json(me(true));
      if (url.endsWith('/receipts/check')) return Response.json({ receipts: [fixtureReceipt] });
      requests.push(url.split('/').at(-2)!);
      return new Response(null, { status: url.includes('/receipts/') ? 204 : Number(status) });
    });
    service.refresh();
    await vi.waitFor(() => expect(existsSync(files.delegated)).toBe(false));
    const first = readFileSync(files.local, 'utf8');
    if (status !== 'damaged') expect(JSON.parse(first).pending.batchId).toEqual(expect.any(String));
    new CompanyTokenQueue(files.delegated).add(fixtureScope, [fixtureRow]);
    service.refresh();
    await vi.waitFor(() => expect(existsSync(files.delegated)).toBe(false));
    expect(requests).toEqual([...(status === 'damaged' ? [] : ['company-token-reporting']), fixtureReceipt, fixtureReceipt]);
    expect(readFileSync(files.local, 'utf8')).toBe(first);
  },
);

it('waits on an active grant without reloading company policy every second', async () => {
  const { CompanyTokenQueue } = await import('../companyTokenQueue');
  service.dispose();
  vi.useFakeTimers();
  const grant = Promise.withResolvers<Response>();
  try {
    vi.setSystemTime(new Date('2026-12-02T12:00:00Z'));
    service = createCompanyTokenReporting(subscribeSettings);
    const { delegated } = reportingOutboxes();
    const calls: string[] = [];
    ports.fetch.mockImplementation(async url => {
      calls.push(url.split('/').at(-1)!);
      if (url.endsWith('/api/me')) return Response.json(me(true));
      if (url.endsWith('/grants')) return grant.promise;
      if (url.endsWith('/receipts/check')) return Response.json({ receipts: [fixtureReceipt] });
      return new Response(null, { status: 204 });
    });
    service.refresh();
    await vi.advanceTimersByTimeAsync(0);
    const issuing = companyExecutionReporting()!.issue({ nonce: 'nonce', recipient: 'recipient' });
    new CompanyTokenQueue(delegated).add(fixtureScope, [fixtureRow]);
    service.refresh();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toEqual(['me', 'grants', 'me']);
    grant.resolve(Response.json({ grant: 'test' }));
    await expect(issuing).resolves.toBe('test');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(['me', 'grants', 'me', 'check', 'batches']);
  } finally {
    grant.resolve(Response.json({ grant: 'test' }));
    service.dispose();
    vi.useRealTimers();
  }
});

it('keeps a delegated queue on a malformed policy but clears it on confirmed closure before restart', async () => {
  const { CompanyTokenQueue } = await import('../companyTokenQueue');
  vi.useFakeTimers();
  try {
    const { delegated } = reportingOutboxes();
    new CompanyTokenQueue(delegated).add(fixtureScope, [fixtureRow]);
    const saved = readFileSync(delegated, 'utf8');
    ports.fetch.mockImplementation(async url => url.endsWith('/api/me')
      ? Response.json({ ...me(true), membership: { ...member, companyTokenReporting: { participating: true } } })
      : Response.json({ receipts: [fixtureReceipt] }));
    service.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(companyExecutionReporting()?.available()).toBe(false);
    expect(readFileSync(delegated, 'utf8')).toBe(saved);

    ports.fetch.mockImplementation(async url => url.endsWith('/api/me')
      ? Response.json(me(false))
      : Response.json({ receipts: [fixtureReceipt] }));
    service.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(existsSync(delegated)).toBe(false);

    service.dispose();
    service = createCompanyTokenReporting(subscribeSettings);
    ports.fetch.mockImplementation(async url => url.endsWith('/api/me')
      ? Response.json({ ...me(true), membership: { ...member, companyTokenReporting: { ...rule, orgRevision: 3 } } })
      : Response.json({ receipts: [fixtureReceipt] }));
    service.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(companyExecutionReporting()?.available()).toBe(true);
    expect(ports.fetch.mock.calls.map(([url]) => url.split('/').at(-1))).toEqual(['me', 'me', 'me']);
    expect(existsSync(delegated)).toBe(false);
  } finally {
    service.dispose();
    vi.useRealTimers();
  }
});

it('discards a late redeem after the executor policy changes revisions', async () => {
  service.dispose();
  vi.useFakeTimers();
  const late = Promise.withResolvers<Response>();
  try {
    const now = Date.parse('2026-12-02T12:00:00Z');
    vi.setSystemTime(now);
    service = createCompanyTokenReporting(subscribeSettings);
    let orgRevision = 1;
    let redeemSignal: AbortSignal | undefined;
    const receipt = { receipt: fixtureReceipt, day: '2026-12-02', expires: now + 60_000, orgRevision: 7, memberRevision: 8 };
    ports.fetch.mockImplementation(async (url, options) => {
      if (url.endsWith('/api/me')) return Response.json({
        ...me(true), membership: { ...member, companyTokenReporting: { ...rule, orgRevision } },
      });
      if (url.endsWith('/redeem')) {
        redeemSignal = options.signal;
        return late.promise;
      }
      return Response.json({ receipts: [fixtureReceipt] });
    });
    service.refresh();
    await vi.advanceTimersByTimeAsync(0);
    const execution = companyExecutionReporting()!;
    const redeeming = execution.redeem('nonce', 'old');
    expect(redeemSignal?.aborted).toBe(false);
    orgRevision = 2;
    service.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(redeemSignal?.aborted).toBe(true);
    expect(execution.available()).toBe(true);

    late.resolve(Response.json(receipt));
    await expect(redeeming).resolves.toBeUndefined();
    service.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(ports.fetch.mock.calls.map(([url]) => url.split('/').at(-1))).toEqual(['me', 'redeem', 'me', 'me']);
    expect(existsSync(path.join(dir, 'company-token-executor'))).toBe(false);
  } finally {
    late.resolve(Response.json({}));
    service.dispose();
    vi.useRealTimers();
  }
});

it('classifies only usage-capable standalone ACP harnesses as direct', () => {
  const reporting = companyExecutionReporting()!;
  const antigravity = 'acp-plugin:_root__cindy-antigravity-acp:agy';
  expect(reporting.direct(antigravity, 'acp')).toBe(true);
  expect(reporting.direct(antigravity + '@byok-tenant', 'acp')).toBe(false);
  expect(reporting.direct(antigravity + '@xd', 'acp')).toBe(false);
  expect(reporting.direct(antigravity + '@openai', 'acp')).toBe(false);
  expect(reporting.direct('acp-plugin:registered:without-usage', 'acp')).toBe(false);
});
