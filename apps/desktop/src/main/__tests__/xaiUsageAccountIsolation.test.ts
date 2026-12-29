import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { XaiSubscriptionUsageSnapshot } from '../../shared/xaiSubscriptionUsage';

interface ControlledDb {
  name: string;
  rows: Map<string, string>;
  pauseNextQueryOne: boolean;
  pauseNextInsert: boolean;
  queryOneEntered?: PromiseWithResolvers<void>;
  queryOneRelease?: PromiseWithResolvers<void>;
  insertEntered?: PromiseWithResolvers<void>;
  insertRelease?: PromiseWithResolvers<void>;
  queryOne<T>(sql: string, params?: unknown[]): Promise<T | undefined>;
  exec(sql: string, params?: unknown[]): Promise<void>;
}

function makeControlledDb(name: string): ControlledDb {
  const rows = new Map<string, string>();
  const ctrl: ControlledDb = {
    name,
    rows,
    pauseNextQueryOne: false,
    pauseNextInsert: false,
    async queryOne<T>(sql: string, params: unknown[] = []) {
      const key = String(params[0] ?? '');
      const snapshot = /^\s*SELECT\b/i.test(sql) ? rows.get(key) : undefined;
      const row = snapshot !== undefined ? ({ snapshot } as T) : undefined;
      if (ctrl.pauseNextQueryOne) {
        ctrl.pauseNextQueryOne = false;
        ctrl.queryOneEntered?.resolve();
        await ctrl.queryOneRelease?.promise;
      }
      return row;
    },
    async exec(sql: string, params: unknown[] = []) {
      const key = String(params[0] ?? '');
      if (/^\s*INSERT\b/i.test(sql)) {
        rows.set(key, String(params[1] ?? ''));
        if (ctrl.pauseNextInsert) {
          ctrl.pauseNextInsert = false;
          ctrl.insertEntered?.resolve();
          await ctrl.insertRelease?.promise;
        }
      } else if (/^\s*DELETE\b/i.test(sql)) {
        rows.delete(key);
      }
    },
  };
  return ctrl;
}

const mocks = vi.hoisted(() => ({
  activeUser: 'user-init',
  activeScope: 'cloud:user-init:0',
  boundaryPending: false,
  activeDb: null as ControlledDb | null,
  capacityFileByUser: new Map<string, string>(),
  broadcasts: [] as Array<{ user: string; scope: string; payload: unknown }>,
  fetchXai: vi.fn(),
  grokToken: 'shared-local-grok-token' as string | null,
}));

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => os.tmpdir(), getVersion: () => '1.0.0' },
  ipcMain: { handle: vi.fn() },
  net: { fetch: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../appSessionState.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../appSessionState.js')>()),
  activeOwnerScopeKey: () => mocks.activeScope,
  isAppSessionBoundaryPending: () => mocks.boundaryPending,
  ownerScopedUserDataPath: () => mocks.capacityFileByUser.get(mocks.activeUser) ?? '',
}));
vi.mock('../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../device-link/broadcast-tap.js', () => ({
  tapWindowBroadcast: (_ch: string, payload: unknown) => {
    mocks.broadcasts.push({ user: mocks.activeUser, scope: mocks.activeScope, payload });
  },
  captureDataOwnerBroadcastScope: () => ({ scope: mocks.activeScope }),
  isDataOwnerBroadcastScopeCurrent: () => true,
}));
vi.mock('../localDb/dailySpend', () => ({
  incrementDailySpend: vi.fn(),
  getTodaySpend: vi.fn(async () => 0),
  getAllSpendDays: vi.fn(async () => []),
  localDayKey: () => '2026-12-29',
}));
vi.mock('../localDb/dailySpend.js', () => ({
  incrementDailySpend: vi.fn(),
  getTodaySpend: vi.fn(async () => 0),
  getAllSpendDays: vi.fn(async () => []),
  localDayKey: () => '2026-12-29',
}));
vi.mock('../localDb/dailyModelUsage', () => ({
  incrementDailyModelUsage: vi.fn(),
  getModelUsageSince: vi.fn(async () => []),
}));
vi.mock('../localDb/dailyModelUsage.js', () => ({
  incrementDailyModelUsage: vi.fn(),
  getModelUsageSince: vi.fn(async () => []),
}));
vi.mock('../localDb/dailySessionUsage', () => ({
  incrementDailySessionUsage: vi.fn(),
  getSessionUsageSince: vi.fn(async () => []),
}));
vi.mock('../localDb/dailySessionUsage.js', () => ({
  incrementDailySessionUsage: vi.fn(),
  getSessionUsageSince: vi.fn(async () => []),
}));
vi.mock('../localDb/client/current', () => ({
  getDbClient: () => mocks.activeDb,
  tryGetDbClient: () => mocks.activeDb,
  getCurrentDbClientUserId: () => mocks.activeUser,
}));
vi.mock('../localDb/client/current.js', () => ({
  getDbClient: () => mocks.activeDb,
  tryGetDbClient: () => mocks.activeDb,
  getCurrentDbClientUserId: () => mocks.activeUser,
}));
vi.mock('../maker-host/grok-oauth-login.desktop.js', () => ({
  hasGrokOAuthLogin: () => mocks.grokToken !== null,
  getGrokAccessToken: async () => mocks.grokToken,
  grokAccountIdentity: () => 'grok-id',
}));
vi.mock('../usage/xaiSubscriptionUsage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../usage/xaiSubscriptionUsage.js')>();
  return {
    ...actual,
    fetchXaiSubscriptionUsageSnapshot: mocks.fetchXai,
  };
});
vi.mock('../scheduler-host/billingHolds.js', () => ({
  captureScheduledBillingRecovery: () => undefined,
}));
vi.mock('../lifecycle.js', () => ({
  onQuit: vi.fn(),
}));
vi.mock('../powerMonitorHub.js', () => ({
  onPowerMonitorEvent: vi.fn(),
}));
vi.mock('../sleepAware.js', () => ({
  getSystemPresence: () => 'awake',
}));
vi.mock('../maker-host/auth-adapters.js', () => ({
  desktopCodexAuthAdapter: {},
}));
vi.mock('../maker-host/claude-native-auth.js', () => ({
  hasClaudeNativeLogin: () => false,
}));
vi.mock('../maker-host/claude-native-cli-status.js', () => ({
  peekClaudeCliLoginStatus: () => null,
}));
vi.mock('../maker-host/claude-native-cli.desktop.js', () => ({
  readClaudeCliPlanUsage: vi.fn(async () => null),
}));
vi.mock('../maker-host/codex-account-auth.desktop.js', () => ({
  isCodexAccountProvider: () => false,
}));
vi.mock('../maker-host/subscription-account-auth.js', () => ({
  subscriptionAccountKind: () => null,
}));
vi.mock('../usage/subscriptionAccountUsage.js', () => ({
  readSubscriptionAccountUsage: vi.fn(async () => null),
  triggerSubscriptionAccountUsage: vi.fn(),
  syncSubscriptionAccountUsage: vi.fn(async () => {}),
  setSubscriptionAccountUsageBroadcaster: vi.fn(),
}));
vi.mock('../device-link/index.js', () => ({
  getSelfDeviceId: () => 'dev-1',
  remoteBackgroundInvoke: vi.fn(),
}));
vi.mock('../device-link/ipc.js', () => ({
  handleListDevices: vi.fn(),
  defaultDeps: {},
}));
vi.mock('../host-settings/managementCalls.js', () => ({
  cloudManagementProviderRegistry: {},
}));
vi.mock('../usage/claudeAccountUsage.js', () => ({
  readClaudeAccountUsageSnapshot: () => null,
  readClaudeAccountQuotaClear: () => null,
  triggerClaudeAccountUsageRefresh: vi.fn(),
}));
vi.mock('../usage/usageHistory.js', () => ({
  emptyUsageHistoryPayload: vi.fn(),
  readUsageHistory: vi.fn(),
}));
vi.mock('../usage/modelPricing.js', () => ({
  getGatewayModelPricing: vi.fn(async () => null),
  isModelPricingRefreshInFlight: () => false,
}));
vi.mock('../usage/referenceModelPricing.js', () => ({
  getDisplayReferenceModelPricing: vi.fn(() => ({})),
  getReferenceModelPricing: vi.fn(() => ({})),
  readModelPriceOverridesSnapshot: vi.fn(() => ({})),
}));
vi.mock('../maker-host/outbound-fetch.desktop.js', () => ({
  outboundFetch: vi.fn(),
}));
vi.mock('../subscription-accounts/runtime.js', () => ({
  codexPoolResetAccountGone: () => false,
  codexResetProviderIdForAccount: () => undefined,
  observeSubscriptionAccountUsage: vi.fn(),
  onSubscriptionAccountsChanged: () => () => {},
  pooledCodexResetTarget: () => false,
}));

import * as broadcaster from '../usageBroadcaster';
import * as makerUsage from '../maker-ipc/usage';
import { readAccountUsageLimit } from '../usage/accountUsageLimit';
import { XaiSubscriptionUsageUnauthorizedError } from '../usage/xaiSubscriptionUsage';
import {
  getSubscriptionCapacityStore,
  observeXaiCapacityQuota,
} from '../usage/subscriptionCapacityQuota';
import { SubscriptionCapacityStore } from '../usage/subscriptionCapacityStore';

function makeSnapshot(
  accountFingerprint: string,
  planLabel: string,
  creditUsagePercent: number,
  nowMs: number,
): XaiSubscriptionUsageSnapshot {
  return {
    planLabel,
    creditUsagePercent,
    resetsAt: Math.floor(nowMs / 1000) + 604_800,
    productUsage: [],
    prepaidBalance: null,
    source: 'xai-api',
    updatedAt: nowMs,
    accountFingerprint,
  };
}

function readDbXaiRow(db: ControlledDb): XaiSubscriptionUsageSnapshot | null {
  const snapshot = db.rows.get('xai');
  return snapshot !== undefined ? (JSON.parse(snapshot) as XaiSubscriptionUsageSnapshot) : null;
}

describe('built-in xAI subscription usage account and generation isolation', () => {
  let tmpDir = '';
  let dbA: ControlledDb;
  let dbB: ControlledDb;
  let caseId = 0;
  let userA = '';
  let userB = '';

  function setActiveOwner(user: string, generation: number, db: ControlledDb, boundaryPending = false) {
    mocks.activeUser = user;
    mocks.activeScope = `cloud:${user}:${generation}`;
    mocks.boundaryPending = boundaryPending;
    mocks.activeDb = db;
  }

  beforeEach(() => {
    caseId += 1;
    userA = `user-a-${caseId}`;
    userB = `user-b-${caseId}`;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xai-iso-'));
    dbA = makeControlledDb('dbA');
    dbB = makeControlledDb('dbB');
    mocks.capacityFileByUser = new Map([
      [userA, path.join(tmpDir, 'cap-a.json')],
      [userB, path.join(tmpDir, 'cap-b.json')],
    ]);
    mocks.broadcasts = [];
    mocks.fetchXai.mockReset();
    mocks.grokToken = 'shared-local-grok-token';
    setActiveOwner(userA, caseId * 10 + 1, dbA);
  });

  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('drops Account A in-flight hydration write after switching A -> B while persisting Account B first record before releasing A', async () => {
    const now = Date.now();
    const snapA = makeSnapshot('acct-a-fp', 'Account A Heavy', 100, now);
    const snapB = makeSnapshot('acct-b-fp', 'Account B Light', 12, now + 50);

    dbA.pauseNextQueryOne = true;
    dbA.queryOneEntered = Promise.withResolvers<void>();
    dbA.queryOneRelease = Promise.withResolvers<void>();

    const writeA = broadcaster.recordXaiSubscriptionUsageSnapshot(snapA);
    await dbA.queryOneEntered.promise;

    setActiveOwner(userB, caseId * 10 + 2, dbB);
    await broadcaster.recordXaiSubscriptionUsageSnapshot(snapB);
    expect(readDbXaiRow(dbB)).toMatchObject({
      accountFingerprint: 'acct-b-fp',
      creditUsagePercent: 12,
    });
    expect(await broadcaster.readXaiSubscriptionUsageSnapshot()).toMatchObject({
      accountFingerprint: 'acct-b-fp',
      creditUsagePercent: 12,
    });

    dbA.queryOneRelease.resolve();
    await writeA;

    expect(readDbXaiRow(dbA)).toBeNull();
    expect(readDbXaiRow(dbB)).toMatchObject({
      accountFingerprint: 'acct-b-fp',
      creditUsagePercent: 12,
    });
    expect(
      mocks.broadcasts
        .filter((b) => b.user === userB)
        .map((b) => (b.payload as XaiSubscriptionUsageSnapshot | null)?.accountFingerprint),
    ).toEqual(['acct-b-fp']);
    expect(await broadcaster.readXaiSubscriptionUsageSnapshot()).toMatchObject({
      accountFingerprint: 'acct-b-fp',
      creditUsagePercent: 12,
    });
    expect(await readAccountUsageLimit('pi', 'xai')).toEqual({ limited: false, resetAtMs: null });
  });

  it('persists Account B first record and prevents Account A stale INSERT completion from deleting DB B', async () => {
    const now = Date.now();
    const snapA0 = makeSnapshot('acct-a-fp', 'Account A Plan', 75, now);
    const snapA1 = makeSnapshot('acct-a-fp', 'Account A Plan', 80, now + 5);
    const snapB = makeSnapshot('acct-b-fp', 'Account B Plan', 5, now + 10);

    await broadcaster.recordXaiSubscriptionUsageSnapshot(snapA0);

    dbA.pauseNextInsert = true;
    dbA.insertEntered = Promise.withResolvers<void>();
    dbA.insertRelease = Promise.withResolvers<void>();

    const writeA = broadcaster.recordXaiSubscriptionUsageSnapshot(snapA1);
    await dbA.insertEntered.promise;

    setActiveOwner(userB, caseId * 10 + 2, dbB);
    await broadcaster.recordXaiSubscriptionUsageSnapshot(snapB);

    expect(readDbXaiRow(dbB)).toMatchObject({
      planLabel: 'Account B Plan',
      creditUsagePercent: 5,
      accountFingerprint: 'acct-b-fp',
    });
    expect(await broadcaster.readXaiSubscriptionUsageSnapshot()).toMatchObject({
      planLabel: 'Account B Plan',
      creditUsagePercent: 5,
      accountFingerprint: 'acct-b-fp',
    });

    dbA.insertRelease.resolve();
    await writeA;

    expect(readDbXaiRow(dbB)).toMatchObject({
      planLabel: 'Account B Plan',
      creditUsagePercent: 5,
      accountFingerprint: 'acct-b-fp',
    });
    expect(readDbXaiRow(dbA)).toMatchObject({
      planLabel: 'Account A Plan',
      creditUsagePercent: 80,
      accountFingerprint: 'acct-a-fp',
    });
  });

  it('isolates maker-ipc/usage xAI reader across A -> B switches, boundary transitions, and stale 401/empty clears', async () => {
    const now = Date.now();
    const snapA = makeSnapshot('acct-a-fp', 'Account A Heavy', 100, now);
    const snapB = makeSnapshot('acct-b-fp', 'Account B Normal', 5, now + 100);

    const fetchAEntered = Promise.withResolvers<void>();
    const fetchARelease = Promise.withResolvers<XaiSubscriptionUsageSnapshot>();
    mocks.fetchXai.mockImplementationOnce(async () => {
      fetchAEntered.resolve();
      return fetchARelease.promise;
    });

    makerUsage.triggerXaiSubscriptionUsageRefresh(undefined, { source: 'manual' });
    await fetchAEntered.promise;

    setActiveOwner(userB, caseId * 10 + 2, dbB);
    const storeB = getSubscriptionCapacityStore();
    observeXaiCapacityQuota('xai', snapB, snapB.updatedAt!, storeB);
    storeB.recordTurn({
      accountScopeKey: 'provider:xai',
      poolKey: 'weekly',
      usd: 5,
      tokens: 1_000,
      cacheReadTokens: 0,
      atMs: now + 150,
    });
    storeB.flush();
    await broadcaster.recordXaiSubscriptionUsageSnapshot(snapB);

    fetchARelease.resolve(snapA);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    storeB.flush();

    expect(readDbXaiRow(dbB)).toMatchObject({
      accountFingerprint: 'acct-b-fp',
      creditUsagePercent: 5,
    });
    expect(await readAccountUsageLimit('pi', 'xai')).toEqual({
      limited: false,
      resetAtMs: null,
    });
    const capBAfterLateA = new SubscriptionCapacityStore(() => mocks.capacityFileByUser.get(userB)!, 0);
    expect(capBAfterLateA.readPoolRecords('provider:xai')[0]?.active?.baselineUsedPercent).toBe(5);
    expect(capBAfterLateA.readPoolRecords('provider:xai')[0]?.active?.lastUsedPercent).toBe(5);

    const fetchBUnauthorizedEntered = Promise.withResolvers<void>();
    const fetchBUnauthorizedRelease = Promise.withResolvers<never>();
    mocks.fetchXai.mockImplementationOnce(async () => {
      fetchBUnauthorizedEntered.resolve();
      return fetchBUnauthorizedRelease.promise;
    });
    makerUsage.triggerXaiSubscriptionUsageRefresh(undefined, { source: 'manual' });
    await fetchBUnauthorizedEntered.promise;

    setActiveOwner(userA, caseId * 10 + 3, dbA);
    const storeA3 = getSubscriptionCapacityStore();
    const snapA3 = makeSnapshot('acct-a-fp', 'Account A Fresh', 15, now + 500);
    observeXaiCapacityQuota('xai', snapA3, snapA3.updatedAt!, storeA3);
    storeA3.flush();
    await broadcaster.recordXaiSubscriptionUsageSnapshot(snapA3);

    fetchBUnauthorizedRelease.reject(new XaiSubscriptionUsageUnauthorizedError(401));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    storeA3.flush();

    expect(readDbXaiRow(dbA)).toMatchObject({
      accountFingerprint: 'acct-a-fp',
      creditUsagePercent: 15,
    });
    const capA3AfterStale401 = new SubscriptionCapacityStore(() => mocks.capacityFileByUser.get(userA)!, 0);
    expect(capA3AfterStale401.readPoolRecords('provider:xai')).toHaveLength(1);

    setActiveOwner(userA, caseId * 10 + 3, dbA, true);
    await broadcaster.clearXaiSubscriptionUsageSnapshot();
    await broadcaster.recordXaiSubscriptionUsageSnapshot(makeSnapshot('acct-a-fp', 'Boundary Write', 99, now + 600));
    expect(readDbXaiRow(dbA)).toMatchObject({
      accountFingerprint: 'acct-a-fp',
      creditUsagePercent: 15,
    });
    const capA3AfterBoundaryClear = new SubscriptionCapacityStore(() => mocks.capacityFileByUser.get(userA)!, 0);
    expect(capA3AfterBoundaryClear.readPoolRecords('provider:xai')).toHaveLength(1);
  });

  it('reads and writes independently by dataOwnerGeneration across A -> B -> A round-trip without losing valid records', async () => {
    const now = Date.now();
    const snapA1 = makeSnapshot('acct-a-fp', 'Account A Gen1', 20, now);
    const snapA1Late = makeSnapshot('acct-a-fp', 'Account A Gen1 Stale', 100, now + 5);
    const snapB2 = makeSnapshot('acct-b-fp', 'Account B Gen2', 10, now + 10);
    const snapA3 = makeSnapshot('acct-a-fp', 'Account A Gen3', 35, now + 20);

    await broadcaster.recordXaiSubscriptionUsageSnapshot(snapA1);
    expect(readDbXaiRow(dbA)).toMatchObject({ planLabel: 'Account A Gen1', creditUsagePercent: 20 });

    dbA.pauseNextInsert = true;
    dbA.insertEntered = Promise.withResolvers<void>();
    dbA.insertRelease = Promise.withResolvers<void>();
    const staleGen1Write = broadcaster.recordXaiSubscriptionUsageSnapshot(snapA1Late);
    await dbA.insertEntered.promise;

    setActiveOwner(userB, caseId * 10 + 2, dbB);
    await broadcaster.recordXaiSubscriptionUsageSnapshot(snapB2);
    expect(readDbXaiRow(dbB)).toMatchObject({ planLabel: 'Account B Gen2', creditUsagePercent: 10 });
    expect(readDbXaiRow(dbA)).toMatchObject({ creditUsagePercent: 100 });

    setActiveOwner(userA, caseId * 10 + 3, dbA);
    expect(await broadcaster.readXaiSubscriptionUsageSnapshot()).toBeNull();
    await broadcaster.recordXaiSubscriptionUsageSnapshot(snapA3);
    expect(readDbXaiRow(dbA)).toMatchObject({ planLabel: 'Account A Gen3', creditUsagePercent: 35 });
    expect(await broadcaster.readXaiSubscriptionUsageSnapshot()).toMatchObject({
      planLabel: 'Account A Gen3',
      creditUsagePercent: 35,
    });

    dbA.insertRelease.resolve();
    await staleGen1Write;

    expect(readDbXaiRow(dbA)).toMatchObject({ planLabel: 'Account A Gen3', creditUsagePercent: 35 });
    expect(await broadcaster.readXaiSubscriptionUsageSnapshot()).toMatchObject({
      planLabel: 'Account A Gen3',
      creditUsagePercent: 35,
    });
    expect(readDbXaiRow(dbB)).toMatchObject({ planLabel: 'Account B Gen2', creditUsagePercent: 10 });
  });
});
