import { beforeEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { PluginUsageService } from '../service';
import type { DbClient } from '../../localDb/client/DbClient';
import { runPluginUsageTransaction } from '../../localDb/worker/opHandlers/pluginUsageTx';
import type { PluginUsageIdentity, PluginUsageReportTarget } from '../../../shared/pluginUsage';
import { createPluginUsageReporting } from '../reporting';
import { PluginUsageOperations } from '../operations';
vi.mock('electron', () => ({ app: { getVersion: () => '1.0.0' } }));

const state = vi.hoisted(() => ({
  allowed: true,
  readable: true,
  currentTerms: true,
  preferenceWritePending: false,
  local: false,
  owner: 'owner',
  root: 'https://one/',
  token: 'test-token',
  orgId: 'org',
  report: vi.fn(),
  reportOperations: vi.fn(),
  capabilities: vi.fn(),
  invalidateCapabilities: vi.fn(),
}));
vi.mock('../../authManager', () => ({
  getActiveAuthRealm: () => 'global',
  getAccessToken: () => state.token,
  getCurrentUserId: () => state.owner,
  getCurrentOrganizationId: () => state.orgId,
  isLocalMode: () => state.local,
}));
vi.mock('../../analytics-settings-store', () => ({
  isAnalyticsAllowed: () => state.allowed,
  isAnalyticsAllowedInMemory: () => state.readable && state.allowed,
}));
vi.mock('../../analyticsSettingsService', () => ({ isAnalyticsPreferenceWritePending: () => state.preferenceWritePending }));
vi.mock('../../legal-terms-store', () => ({ hasCurrentLegalTermsInMemory: () => state.currentTerms }));
vi.mock('../../clientEndpointsService', () => ({ getClientEndpoint: () => state.root }));
vi.mock('../../plugin-market/api', () => ({
  PluginMarketApi: class {
    reportUsageBuckets = state.report;
    reportUsageOperations = state.reportOperations;
    usageCapabilities = state.capabilities;
    invalidateUsageCapabilities = state.invalidateCapabilities;
  },
}));

const identity: PluginUsageIdentity = {
  ghostId: 'plugin',
  displayName: 'Official',
  revision: 'rev',
  sourceKind: 'server',
  stableKey: 'source',
  pluginId: 'id',
  organizationId: null,
  sourceKey: null,
  serverRoot: 'https://one',
  verifiedServerRoot: 'https://one',
  reportingScope: 'public',
  version: '1',
  releaseId: 'release',
};
beforeEach(() => {
  Object.assign(state, {
    allowed: true,
    readable: true,
    currentTerms: true,
    preferenceWritePending: false,
    local: false,
    owner: 'owner',
    root: 'https://one/',
    token: 'test-token',
  });
  state.report.mockReset();
  state.reportOperations.mockReset();
  state.capabilities.mockReset();
  state.invalidateCapabilities.mockReset();
});

it('wires original and extended installations to existing permission', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  const reporting = createPluginUsageReporting('owner');
  const queue = new PluginUsageOperations({ ...reporting.operations!, now: Date.now });
  const distributed = { ...identity, pluginId: 'c' + 'a'.repeat(24) };
  const attributed = { kind: 'install', installAttribution: {
    channel: 'market_search', behavior: 'new_install', initiator: 'mobile',
  } } as const;
  state.capabilities.mockResolvedValue({ operationsSchemaVersion: 1, installAttributionSchemaVersion: 1 });
  state.reportOperations.mockImplementation(async rows => ({
    format: 'usage-operations-v1', accepted: rows.map((row: { eventId: string }) => row.eventId), duplicate: [], rejected: [],
  }));
  try {
    state.currentTerms = false;
    queue.record(queue.admitInstallation()!, distributed, { kind: 'install', installAttribution: {
      channel: 'unknown', behavior: 'new_install', initiator: 'mobile',
    } }, undefined, 'remote_management');
    await vi.advanceTimersByTimeAsync(5_001);
    expect(state.reportOperations.mock.calls[0]?.[0]).toMatchObject([{ kind: 'install', installSource: 'remote_management' }]);
    expect(state.reportOperations.mock.calls[0]?.[0][0]).not.toHaveProperty('installAttribution');

    state.currentTerms = true;
    queue.record(queue.admitInstallation()!, distributed, attributed);
    await vi.advanceTimersByTimeAsync(5_001);
    expect(state.reportOperations.mock.calls[1]?.[0]).toMatchObject([attributed]);

    for (const changed of [{ allowed: false }, { readable: false }, { preferenceWritePending: true }, { token: '' }]) {
      const started = queue.admitInstallation()!;
      const prior = { allowed: state.allowed, readable: state.readable, preferenceWritePending: state.preferenceWritePending, token: state.token };
      Object.assign(state, changed);
      queue.record(started, distributed, attributed);
      await vi.advanceTimersByTimeAsync(5_001);
      Object.assign(state, prior);
    }
    for (const changed of [{ owner: 'next-owner' }, { orgId: 'next-org' }, { root: 'https://two' }]) {
      const started = queue.admitInstallation()!;
      const prior = { owner: state.owner, orgId: state.orgId, root: state.root };
      queue.record(started, distributed, attributed);
      Object.assign(state, changed);
      queue.admitInstallation();
      await vi.advanceTimersByTimeAsync(5_001);
      Object.assign(state, prior);
      queue.admitInstallation();
      queue.record(started, distributed, attributed);
    }
    await vi.advanceTimersByTimeAsync(5_001);
    expect(state.reportOperations).toHaveBeenCalledTimes(2);
    expect(state.capabilities).toHaveBeenCalledTimes(2);
  } finally {
    queue.invalidate();
    vi.useRealTimers();
  }
});

it('requires verified distribution, never labels or custom public flags', () => {
  const r = createPluginUsageReporting('owner');
  expect(r.target({ ...identity, reportingScope: 'personal' })).toBeNull();
  expect(r.target(identity)).toMatchObject({ serverRoot: 'https://one', ownerId: 'owner' });
  for (const change of [
    { sourceKind: 'manual' as const },
    { sourceKind: 'git-market' as const },
    { sourceKind: 'local-market' as const },
    { verifiedServerRoot: undefined },
    { releaseId: null },
    { reportingScope: 'organization' as const },
  ]) {
    expect(r.target({ ...identity, ...change })).toBeNull();
  }
  expect(
    r.target({ ...identity, reportingScope: 'organization', organizationId: 'org' }),
  ).not.toBeNull();
});

it.each([{ allowed: false }, { local: true }, { owner: 'other' }, { root: 'https://two' }])(
  'blocks a frozen target when context changes: %o',
  (change) => {
    const r = createPluginUsageReporting('owner');
    const target = r.target(identity)!;
    Object.assign(state, change);
    expect(r.scope()).not.toBe(JSON.stringify(['global', target.serverRoot]));
    expect(r.target(identity)).toBeNull();
  },
);

it('rechecks the root at request serialization and never falls back to another current account token', async () => {
  const r = createPluginUsageReporting('owner');
  const target = r.target(identity)!;
  state.report.mockImplementation(async (_plugin, _events, context) => {
    expect(context.token).toBe('test-token');
    state.root = 'https://other';
    context.assertCurrent();
  });
  await expect(r.send(target, [], new AbortController().signal, vi.fn())).rejects.toThrow('source changed');
});

it('rejects a queued personal target before contacting the market API', async () => {
  const reporting = createPluginUsageReporting('owner');
  const stale = { ...reporting.target(identity)!, scope: 'personal' } as unknown as PluginUsageReportTarget;
  await expect(reporting.send(stale, [], new AbortController().signal, vi.fn())).rejects.toThrow('source changed');
  expect(state.report).not.toHaveBeenCalled();
});

it('does not change the source of desktop tools for old operations consumers', async () => {
  const reporting = createPluginUsageReporting('owner');
  const target = reporting.target(identity)!;
  const row = { eventId: 'id', releaseId: 'r', bucketStart: '2026-12-25T08:30:00.000Z', count: 12,
    kind: 'tool', source: 'user', purpose: 'functional' };
  await reporting.send(target, [row], new AbortController().signal, vi.fn(), 'usage-buckets-v2');
  await reporting.send(target, [row], new AbortController().signal, vi.fn(), 'usage-buckets-v3');
  expect(state.report.mock.calls.map(([, rows]) => rows[0].source)).toEqual(['unspecified', 'user']);
});

it.each(['usage-buckets-v2', 'usage-buckets-v3'] as const)('rechecks consent and expires cached capabilities on a %s rejection', async format => {
  const reporting = createPluginUsageReporting('owner');
  const target = reporting.target(identity)!;
  const signal = new AbortController().signal;
  state.allowed = false;
  await expect(reporting.resolveEncoding?.(target, signal, vi.fn())).rejects.toThrow('source changed');
  expect(state.capabilities).not.toHaveBeenCalled();
  state.allowed = true;
  state.capabilities.mockResolvedValue({ schemaVersion: 1, bucketFormat: 'usage-buckets-v2' });
  await expect(reporting.resolveEncoding?.(target, signal, vi.fn())).resolves.toEqual({
    format: 'usage-buckets-v2', failedCount: false,
  });
  state.report.mockRejectedValueOnce({ statusCode: 400 });
  await expect(reporting.send(target, [], signal, vi.fn(), format)).rejects.toMatchObject({ statusCode: 400 });
  expect(state.report).toHaveBeenCalledTimes(1);
  expect(state.invalidateCapabilities).toHaveBeenCalledOnce();
  expect(state.capabilities).toHaveBeenCalledOnce();
});

it('keeps all sources in the local ledger and posts only verified public and organization calls', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  const db = new Database(':memory:');
  for (const migration of ['0128_demonic_odin', '0132_abnormal_dazzler']) {
    db.exec(readFileSync(new URL(`../../../../drizzle/${migration}.sql`, import.meta.url), 'utf8'));
  }
  const client = { tx: async (_name: string, args: unknown) => runPluginUsageTransaction(db, args) } as DbClient;
  const service = new PluginUsageService({ client, isCurrent: () => true, deviceName: 'Test', reporting: createPluginUsageReporting('owner'), warn: vi.fn() });
  state.report.mockImplementation(async (_id, rows) => ({
    accepted: rows.map(({ eventId, count }: { eventId: string; count: number }) => ({ eventId, count })),
    duplicate: [], rejected: [],
  }));
  const sources = ([
    { ...identity, ghostId: 'official', pluginId: 'official' },
    { ...identity, ghostId: 'community', pluginId: 'community', displayName: 'Individual publisher' },
    { ...identity, ghostId: 'enterprise', pluginId: 'enterprise', reportingScope: 'organization', organizationId: 'org' },
    { ...identity, ghostId: 'private', pluginId: 'private', reportingScope: 'personal' },
    { ...identity, ghostId: 'manual', pluginId: 'manual', sourceKind: 'manual' },
    { ...identity, ghostId: 'git', pluginId: 'git', sourceKind: 'git-market' },
    { ...identity, ghostId: 'custom', pluginId: 'custom', sourceKind: 'local-market' },
  ] satisfies PluginUsageIdentity[]).map(source => ({ ...source, stableKey: source.ghostId }));
  try {
    for (const source of sources) {
      const handle = (await service.ensure(source))!;
      service.accept(handle, source.ghostId, 'status', null, Date.now());
    }
    await vi.advanceTimersByTimeAsync(640_000);
    expect(db.prepare('SELECT call_id FROM plugin_usage_events ORDER BY call_id').all())
      .toEqual(sources.map(source => source.ghostId).sort().map(call_id => ({ call_id })));
    expect(state.report.mock.calls.map(([id]) => id).sort()).toEqual(['community', 'enterprise', 'official']);
  } finally {
    await service.close();
    db.close();
    vi.useRealTimers();
  }
});
