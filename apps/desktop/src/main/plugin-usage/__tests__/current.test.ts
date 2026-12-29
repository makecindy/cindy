import { beforeEach, expect, it, vi } from 'vitest';
import { setImmediate } from 'node:timers/promises';
import type { DbClient } from '../../localDb/client/DbClient';
import type { PluginUsageIdentity, PluginUsageTransaction } from '../../../shared/pluginUsage';
import { applyAdditionalSettings } from '../../host-settings/additionalApplication';
import { beginAppSessionBoundary, commitActiveAppSession } from '../../appSessionState';
import {
  capturePluginUsageOperationReporter, currentPluginUsageService, flushPluginUsageLifecycle,
  initializePluginUsageForegroundAdmission, sampleEnabledPluginsOnForegroundInput, shouldSamplePluginUsageForegroundInput,
  readPluginRosterOptions,
} from '../current';
import type { PluginUsageReporting } from '../reporting';
const state = vi.hoisted(() => ({
  snapshot: null as { client: DbClient; userId: string; clientEpoch: number } | null,
  analyticsAllowed: true,
  realm: 'global',
  authListener: undefined as (() => void) | undefined,
  reportingScope: vi.fn<PluginUsageReporting['scope']>(),
  send: vi.fn<PluginUsageReporting['send']>(),
  sendOperations: vi.fn<NonNullable<PluginUsageReporting['operations']>['send']>(),
}));
vi.mock('../../localDb/client/current', () => ({
  getCurrentDbClientSnapshot: () => state.snapshot,
  onCurrentDbClientInstalled: vi.fn(),
}));
vi.mock('../../appSessionState', async importOriginal => ({
  ...await importOriginal<typeof import('../../appSessionState')>(),
  ownerScopedUserDataPath: (...parts: string[]) => parts.join('/'),
}));
vi.mock('../../maker-host/override-settings-file', () => ({
  createOverrideSettingsFile: () => ({ read: () => ({ activeMode: 'signed-out' }), writePatch: vi.fn() }),
}));
vi.mock('../../logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn() }) }));
vi.mock('../../authManager', () => ({
  onAuthStateChange: (listener: () => void) => { state.authListener = listener; },
  isLocalMode: () => false,
}));
vi.mock('../../analytics-settings-store', () => ({
  isAnalyticsAllowed: () => state.analyticsAllowed,
  isAnalyticsEnabledCustomized: () => true,
  readAnalyticsSettings: () => ({ privacyConsentAccepted: true, analyticsEnabled: state.analyticsAllowed }),
}));
vi.mock('../../legal-terms-store', () => ({ readLegalTermsConsentStatus: () => 'current' }));
vi.mock('../../maker-host/index', () => ({ getMakerIfReady: vi.fn() }));
vi.mock('../reporting', () => ({
  createPluginUsageReporting: (): PluginUsageReporting => {
    const target = () => ({
      serverRoot: 'https://plugins.example', ownerId: 'owner1', pluginId: `c${'a'.repeat(24)}`,
      scope: 'public' as const, organizationId: null,
    });
    return {
      scope: state.reportingScope, target, send: state.send,
      operations: {
        scope: () => {
          const key = state.reportingScope();
          return key == null ? null : { key, organizationId: null };
        },
        allowed: () => state.analyticsAllowed,
        target, supports: async () => 'legacy', installationPermission: () => 'legacy', send: state.sendOperations,
      },
    };
  },
}));
const identity: PluginUsageIdentity = {
  ghostId: 'plugin',
  displayName: 'Plugin',
  revision: 'revision',
  sourceKind: 'manual',
  stableKey: null,
  pluginId: null,
  organizationId: null,
  sourceKey: null,
  serverRoot: null,
  version: '1',
  releaseId: null,
};
beforeEach(async () => {
  state.analyticsAllowed = true;
  state.realm = 'global';
  state.reportingScope.mockReset().mockImplementation(() => state.analyticsAllowed ? state.realm : null);
  state.send.mockReset();
  state.sendOperations.mockReset();
  state.snapshot = null;
  await flushPluginUsageLifecycle();
  commitActiveAppSession('cloud', 'owner1');
});

it('only reads the memory ranking for the active account', async () => {
  const makeClient = (ghostId: string) => {
    const query = vi.fn(async () => [{ subjectId: ghostId, ghostId, occurredAt: Date.now() }]);
    return { client: { query } as unknown as DbClient, query };
  };
  const first = makeClient('first');
  state.snapshot = { client: first.client, clientEpoch: 1, userId: 'owner1' };
  initializePluginUsageForegroundAdmission();
  expect(readPluginRosterOptions()).toBeUndefined();
  await setImmediate();
  await setImmediate();
  expect(readPluginRosterOptions()?.ranking?.has('first')).toBe(true);
  expect(first.query).toHaveBeenCalledTimes(1);

  commitActiveAppSession('cloud', 'owner2');
  expect(readPluginRosterOptions()).toBeUndefined();
  const second = makeClient('second');
  state.snapshot = { client: second.client, clientEpoch: 2, userId: 'owner2' };
  initializePluginUsageForegroundAdmission();
  await setImmediate();
  await setImmediate();
  expect([...readPluginRosterOptions()?.ranking?.keys() ?? []]).toEqual(['second']);
  expect(second.query).toHaveBeenCalledTimes(1);
  expect(first.query).toHaveBeenCalledTimes(1);
});

it('refreshes the memory-only foreground gate on consent, realm, and owner changes', async () => {
  const read = async () => ({ identities: [], complete: true });
  initializePluginUsageForegroundAdmission();
  expect(shouldSamplePluginUsageForegroundInput()).toBe(true);
  sampleEnabledPluginsOnForegroundInput(read);
  state.reportingScope.mockClear();
  expect(shouldSamplePluginUsageForegroundInput()).toBe(false);
  expect(state.reportingScope).not.toHaveBeenCalled();

  state.analyticsAllowed = false;
  await applyAdditionalSettings('privacy');
  expect(shouldSamplePluginUsageForegroundInput()).toBe(false);
  state.analyticsAllowed = true;
  await applyAdditionalSettings('privacy');
  expect(shouldSamplePluginUsageForegroundInput()).toBe(true);
  sampleEnabledPluginsOnForegroundInput(read);
  state.realm = 'cn';
  state.authListener?.();
  expect(shouldSamplePluginUsageForegroundInput()).toBe(true);
  sampleEnabledPluginsOnForegroundInput(read);
  commitActiveAppSession('cloud', 'owner2');
  state.authListener?.();
  expect(shouldSamplePluginUsageForegroundInput()).toBe(true);
});

it('reopens the memory-only gate when same-owner projection repair commits and releases without an Auth notification', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const read = vi.fn(async () => ({ identities: [], complete: true }));
  try {
    vi.setSystemTime(Date.parse('2026-12-07T23:59:59Z'));
    initializePluginUsageForegroundAdmission();
    expect(shouldSamplePluginUsageForegroundInput()).toBe(true);
    sampleEnabledPluginsOnForegroundInput(read);
    expect(shouldSamplePluginUsageForegroundInput()).toBe(false);

    const release = beginAppSessionBoundary();
    try {
      commitActiveAppSession('cloud', 'owner1', true);
      expect(shouldSamplePluginUsageForegroundInput()).toBe(false);
      expect(capturePluginUsageOperationReporter()).toBeUndefined();
    } finally {
      release();
    }
    state.reportingScope.mockClear();
    expect(shouldSamplePluginUsageForegroundInput()).toBe(true);
    expect(state.reportingScope).not.toHaveBeenCalled();
    sampleEnabledPluginsOnForegroundInput(read);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledOnce();
    expect(shouldSamplePluginUsageForegroundInput()).toBe(false);

    vi.setSystemTime(Date.parse('2026-12-08T00:00:00Z'));
    expect(shouldSamplePluginUsageForegroundInput()).toBe(true);
    sampleEnabledPluginsOnForegroundInput(read);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
function client() {
  return {
    tx: vi.fn(async (_name: string, body: PluginUsageTransaction) => {
      if (body.action === 'bind')
        return { subjectId: body.newId, historyGeneration: 0, identity: body.identity };
      if (body.action === 'accept') return { ...body.handle, recorded: true };
      return null;
    }),
  } as unknown as DbClient;
}
it('never treats a retained inproc client reference as proof of owner/epoch continuity', async () => {
  const db = client();
  state.snapshot = { client: db, userId: 'owner1', clientEpoch: 1 };
  const old = currentPluginUsageService()!;
  await old.bind(identity);
  const h = old.captureBound('plugin', 'revision')!;
  commitActiveAppSession('cloud', 'owner2');
  state.snapshot = { client: db, userId: 'owner2', clientEpoch: 2 };
  const next = currentPluginUsageService();
  expect(next).not.toBe(old);
  old.accept(h, 'late', 'tool', null, 1);
  await old.close();
  expect(db.tx).toHaveBeenCalledTimes(1);
  await next!.close();
});
it('blocks recreation throughout DB teardown/quit and only reopens for a newly attached epoch', async () => {
  const db = client();
  state.snapshot = { client: db, userId: 'owner1', clientEpoch: 1 };
  expect(currentPluginUsageService()).not.toBeNull();
  await flushPluginUsageLifecycle();
  expect(currentPluginUsageService()).toBeNull();
  state.snapshot = { client: db, userId: 'owner1', clientEpoch: 2 };
  expect(currentPluginUsageService()).not.toBeNull();
  await flushPluginUsageLifecycle();
});
it('does not bind a DB during a boundary or to a different account', async () => {
  state.snapshot = { client: client(), userId: 'other', clientEpoch: 1 };
  expect(currentPluginUsageService()).toBeNull();
  state.snapshot.userId = 'owner1';
  const release = beginAppSessionBoundary();
  try {
    expect(currentPluginUsageService()).toBeNull();
  } finally {
    release();
  }
});

it('captures one committed default install during startup before the owner database is attached', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  state.sendOperations.mockImplementation(async (_target, events) => ({
    format: 'usage-operations-v1', accepted: events.map(event => event.eventId), duplicate: [], rejected: [],
  }));
  try {
    expect(currentPluginUsageService()).toBeNull();
    const report = capturePluginUsageOperationReporter();
    expect(report).toBeTypeOf('function');
    report?.({ ...identity, releaseId: 'startup-release' }, { kind: 'install', installSource: 'default_install' });
    state.snapshot = { client: client(), userId: 'owner1', clientEpoch: 1 };
    expect(currentPluginUsageService()).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(state.sendOperations).toHaveBeenCalledExactlyOnceWith(expect.anything(),
      [expect.objectContaining({ releaseId: 'startup-release', kind: 'install', installSource: 'default_install' })],
      expect.anything(), expect.any(Function));
  } finally {
    await flushPluginUsageLifecycle();
    vi.useRealTimers();
  }
});

it('cancels the in-flight upload and drops pending usage when Host settings disable analytics', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  let finishUpload: (() => void) | undefined;
  const accept: PluginUsageReporting['send'] = async (_target, rows) => ({
    accepted: rows.map(({ eventId, count }) => ({ eventId, count })),
    duplicate: [],
    rejected: [],
  });
  state.send.mockImplementation(accept).mockImplementationOnce(async (...args) => {
    await new Promise<void>(resolve => { finishUpload = resolve; });
    return accept(...args);
  });
  try {
    state.snapshot = { client: client(), userId: 'owner1', clientEpoch: 1 };
    const service = currentPluginUsageService()!;
    const handle = (await service.ensure({ ...identity, releaseId: 'release' }))!;
    service.accept(handle, 'in-flight', 'tool', null, Date.now());
    await vi.advanceTimersByTimeAsync(630_001);
    expect(state.send).toHaveBeenCalledTimes(1);
    service.accept(handle, 'pending', 'tool', null, Date.now());
    await vi.advanceTimersByTimeAsync(0);

    state.analyticsAllowed = false;
    await applyAdditionalSettings('privacy');
    const aborted = state.send.mock.calls[0]?.[2].aborted;
    state.analyticsAllowed = true;
    await applyAdditionalSettings('privacy');
    finishUpload?.();
    service.accept(handle, 'after-reenable', 'tool', null, Date.now());
    await vi.advanceTimersByTimeAsync(630_001);
    expect({ aborted, counts: state.send.mock.calls.map(([, rows]) => rows.map(row => row.count)) })
      .toEqual({ aborted: true, counts: [[1], [1]] });
  } finally {
    finishUpload?.();
    await flushPluginUsageLifecycle();
    vi.useRealTimers();
  }
});
