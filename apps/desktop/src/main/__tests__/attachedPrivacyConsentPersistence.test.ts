import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import type { DbClient } from '../localDb/client/DbClient.js';
import { LEGAL_TERMS_VERSION } from '../../shared/legalTermsVersion.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../profile/profileRegistryModel.js';

const harness = vi.hoisted(() => ({
  paths: {
    userData: '',
    sessionData: '',
    crashDumps: '',
  } as Record<string, string>,
  isPackaged: true,
  appVersion: '1.4.0',
  userId: 'user-privacy-1' as string | null,
  localMode: false,
  boundaryPending: false,
  delegated: false,
  handlers: new Map<string, (event: object, ...args: unknown[]) => unknown>(),
  broadcasts: [] as Array<{ channel: string; payload: unknown }>,
  quitHooks: [] as Array<{ name: string; fn: () => unknown; phase?: string }>,
  authListeners: new Set<() => void>(),
  logUploadTarget: { project: 'p', logstore: 'l', endpointHost: 'cn-shanghai.log.aliyuncs.com' } as {
    project: string;
    logstore: string;
    endpointHost: string;
  } | null,
  sendLogs: vi.fn(),
  collectLogs: vi.fn(),
  netFetch: vi.fn(),
}));

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => harness.paths[name] ?? harness.paths.userData,
    setPath: (name: string, value: string) => {
      harness.paths[name] = value;
      if (name === 'userData') harness.paths.sessionData = value;
    },
    get isPackaged() {
      return harness.isPackaged;
    },
    getVersion: () => harness.appVersion,
    getLocale: () => 'zh-CN',
  },
  BrowserWindow: {
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        webContents: {
          send: (channel: string, payload: unknown) => {
            harness.broadcasts.push({ channel, payload });
          },
        },
      },
    ],
  },
  ipcMain: {
    handle: (channel: string, fn: (event: object, ...args: unknown[]) => unknown) => {
      harness.handlers.set(channel, fn);
    },
  },
  net: {
    fetch: (...args: unknown[]) => harness.netFetch(...args),
    isOnline: () => false,
  },
}));

vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  getLogDir: () => path.join(harness.paths.userData, 'logs'),
}));

vi.mock('../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
}));

vi.mock('../lifecycle', () => ({
  isFatalShutdownReason: () => false,
  onFatalShutdown: vi.fn(),
  onQuit: (name: string, fn: () => unknown, phase?: string) => {
    harness.quitHooks.push({ name, fn, phase });
  },
}));

vi.mock('../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: vi.fn(),
}));

vi.mock('../authManager', () => ({
  getAccessToken: () => null,
  getActiveAuthRealm: () => 'cn',
  getCurrentUserId: () => harness.delegated ? null : harness.userId,
  getDeviceId: () => 'device-privacy-test',
  getAuthState: () =>
    harness.userId
      ? { isAuthenticated: true, user: { id: harness.userId } }
      : { isAuthenticated: false, user: null },
  isLocalMode: () => harness.localMode,
  hasNoPersistedAuthCredentials: () => true,
  onAuthStateChange: (listener: () => void) => {
    harness.authListeners.add(listener);
    return () => {
      harness.authListeners.delete(listener);
    };
  },
}));

vi.mock('../maker-host/active-catalog.js', () => ({
  getBaseOfficialCatalog: () => undefined,
  getMagpieDiscoveredProviderIds: () => new Map(),
}));

vi.mock('../clientEndpointsService', () => ({
  getClientEndpointForRealm: () => 'https://fixture.invalid',
}));

vi.mock('../i18n.desktop.js', () => ({
  getResolvedMainLocale: () => 'zh-CN',
}));

vi.mock('../startup-diagnostics', () => ({
  getPreviousRunReports: () => [],
}));

vi.mock('../maker-host/outbound-fetch.desktop', () => ({
  outboundFetch: vi.fn(async () => {
    throw new Error('unexpected real outbound fetch');
  }),
}));

vi.mock('../appSessionState', () => ({
  activeOwnerScopeKey: () => harness.userId ?? 'anonymous',
  isAppSessionBoundaryPending: () => harness.boundaryPending,
}));

vi.mock('../performance-trace/upload', () => ({
  submitPerformanceReport: vi.fn(),
}));

vi.mock('../log-upload/logUploadTarget', () => ({
  resolveLogUploadTarget: () => harness.logUploadTarget,
}));

vi.mock('../log-upload/collectRuntime', () => ({
  collectLogsFromDisk: (...args: unknown[]) => harness.collectLogs(...args),
}));

vi.mock('../log-upload/logSink', () => ({
  sendLogs: (...args: unknown[]) => harness.sendLogs(...args),
}));

vi.mock('../log-upload/structuredDiagnosticsRuntime', () => ({
  getDesktopStructuredDiagnostics: () => null,
  initDesktopStructuredDiagnostics: vi.fn(),
  noteStructuredDiagnosticsAuthSettled: vi.fn(),
}));

function setElectronPaths(dir: string): void {
  harness.paths.userData = dir;
  harness.paths.sessionData = dir;
  harness.paths.crashDumps = path.join(dir, 'Crashpad');
}

function createTempProfile(prefix: string) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const appDataDir = path.join(root, 'appData');
  const profileDir = path.join(appDataDir, 'Cindy');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  return { root, appDataDir, profileDir };
}

function createTokenReportingDb(filePath: string) {
  const db = new Database(filePath);
  const migrationSql = fs.readFileSync(
    new URL('../../../drizzle/0155_account_usage_first_day.sql', import.meta.url),
    'utf8',
  );
  db.exec(migrationSql);
  db.exec(`ALTER TABLE token_reporting_first_day ADD COLUMN harness TEXT;
    CREATE TABLE daily_token_attribution(day,provider,billing_source,model,harness,input_tokens,output_tokens,cache_read_tokens,cache_create_tokens);
    CREATE TABLE auxiliary_usage_receipts(day,recorded_at,provider_id,model,harness,input_tokens,output_tokens,cache_read_tokens,cache_create_tokens);`);
  let sqlHook: ((query: string) => Promise<void> | void) | undefined;
  const client = {
    query: async (query: string, args: unknown[] = []) => db.prepare(query).all(...args),
    queryOne: async (query: string, args: unknown[] = []) => db.prepare(query).get(...args),
    exec: async (query: string, args: unknown[] = [], guard?: () => void) => {
      await sqlHook?.(query);
      guard?.();
      db.prepare(query).run(...args);
    },
  } as unknown as DbClient;
  return {
    db,
    client,
    setSqlHook: (fn?: (query: string) => Promise<void> | void) => {
      sqlHook = fn;
    },
  };
}

async function runQuitHooks(): Promise<void> {
  const hooks = harness.quitHooks.splice(0);
  const syncHooks = hooks.filter((h) => h.phase !== 'async');
  const asyncHooks = hooks.filter((h) => h.phase === 'async');
  for (const h of syncHooks) h.fn();
  for (const h of asyncHooks) await h.fn();
}

async function loadModules() {
  await runQuitHooks();
  harness.handlers.clear();
  harness.broadcasts.length = 0;
  harness.authListeners.clear();
  // reset-modules: reload attached client layout, consent/settings stores, token reporter, and IPC services across simulated restarts
  vi.resetModules();
  const [
    attachedCore,
    analyticsStore,
    analyticsService,
    legalTermsStore,
    reporting,
    revocationCore,
    currentDb,
    logUploadSettings,
    autoDiagnostics,
    canaryFlagStore,
    updateChannelStore,
    logUploadService,
  ] = await Promise.all([
    import('../attachedClientDataCore.js'),
    import('../analytics-settings-store.js'),
    import('../analyticsSettingsService.js'),
    import('../legal-terms-store.js'),
    import('../product-token-usage/reporting.js'),
    import('../product-token-usage/revocationCore.js'),
    import('../localDb/client/current.js'),
    import('../log-upload/logUploadSettingsStore.js'),
    import('../log-upload/autoDiagnosticsDefault.js'),
    import('../canaryFlagStore.js'),
    import('../updateChannelStore.js'),
    import('../log-upload/index.js'),
  ]);
  return {
    attachedCore,
    analyticsStore,
    analyticsService,
    legalTermsStore,
    reporting,
    revocationCore,
    currentDb,
    logUploadSettings,
    autoDiagnostics,
    canaryFlagStore,
    updateChannelStore,
    logUploadService,
  };
}

function attachClient(
  attachedCore: Awaited<ReturnType<typeof loadModules>>['attachedCore'],
  appDataDir: string,
  profileDir: string,
  region: 'cn' | 'global' = 'cn',
) {
  setElectronPaths(profileDir);
  const layout = attachedCore.prepareAttachedClientDataDir({
    appDataDir,
    profileDir,
    region,
    platform: 'darwin',
    sameDirectoryCutover: true,
  })!;
  expect(layout).not.toBeNull();
  attachedCore.applyAttachedClientElectronPaths(
    {
      setPath: (name: string, value: string) => {
        harness.paths[name] = value;
        if (name === 'userData') harness.paths.sessionData = value;
      },
    },
    layout,
  );
  expect(harness.paths.userData).toBe(layout.root);
  return layout;
}

const itPosixDirectorySwap = it.skipIf(process.platform === 'win32');

describe('attached client privacy, revocation, legal terms, and log-upload consent persistence', () => {
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    harness.isPackaged = true;
    harness.appVersion = '1.4.0';
    harness.userId = 'user-privacy-1';
    harness.localMode = false;
    harness.boundaryPending = false;
    harness.delegated = false;
    harness.logUploadTarget = {
      project: 'p',
      logstore: 'l',
      endpointHost: 'cn-shanghai.log.aliyuncs.com',
    };
    harness.handlers.clear();
    harness.broadcasts.length = 0;
    harness.quitHooks.length = 0;
    harness.authListeners.clear();
    harness.sendLogs.mockReset();
    harness.sendLogs.mockResolvedValue({ ok: true, records: 1, batches: 1 });
    harness.collectLogs.mockReset();
    harness.collectLogs.mockResolvedValue({
      records: [
        {
          ts: '2026-12-16T08:00:00.000Z',
          level: 'INFO',
          src: 'main',
          scope: 'lifecycle',
          msg: 'synthetic diagnostic record',
        },
      ],
      coveredAnchors: [],
      stats: {
        filesRead: 1,
        kept: 1,
        lookbackDays: 2,
        bytesRead: 32,
        linesScanned: 1,
        droppedBySource: 0,
        droppedByCap: 0,
        filesSkippedLegacyFormat: 0,
        mainFilesStoppedAtViolation: 0,
      },
    });
    harness.netFetch.mockReset();
    harness.netFetch.mockImplementation(async () => {
      throw new Error('real network reporting forbidden in test');
    });
    setElectronPaths('');
  });

  afterEach(async () => {
    await runQuitHooks();
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it('keeps signed-out consent local and resumes the delegated reporter only after an explicit verified change', async () => {
    const { root, appDataDir, profileDir } = createTempProfile('attached-analytics-native-');
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const m = await loadModules();
    attachClient(m.attachedCore, appDataDir, profileDir, 'cn');
    const file = path.join(profileDir, 'analytics-settings.json');
    fs.writeFileSync(file, JSON.stringify({ analyticsEnabled: false }));
    harness.delegated = true;
    harness.userId = null;
    const reporter = {
      prepare: m.reporting.prepareTokenReporting, interrupt: m.reporting.interruptTokenReporting,
      revokeAll: m.reporting.revokeAllTokenReporting, report: m.reporting.reportTokenUsage,
    };
    m.analyticsService.initAnalyticsSettingsService(reporter, true);
    expect(harness.handlers.has('analytics:settings-set-enabled')).toBe(false);
    expect(harness.handlers.has('analytics:settings-reset-enabled')).toBe(false);
    const accept = harness.handlers.get('analytics:consent-accept')!;
    expect(await accept({})).toMatchObject({ privacyConsentAccepted: true, allowed: false });
    expect(harness.handlers.get('analytics:legal-terms-accept')!({})).toMatchObject({ legalTermsUpdateRequired: false });
    harness.userId = 'user-privacy-1';
    const owner = { dataOwnerId: harness.userId, ownerGeneration: 7 };
    const lifetime = new AbortController();
    const stream = { id: 'synthetic', instance: 'host', owner, signal: lifetime.signal };
    const calls: string[] = [];
    const submit = (enabled: boolean) => m.analyticsService.invokeAnalyticsPreference({
      scope: () => owner, connection: () => stream,
    }, lifetime.signal, 'analytics:settings-set-enabled', [enabled], async body => {
      const step = (body as { step: string }).step;
      calls.push(step);
      if (step === 'finish') fs.writeFileSync(file, JSON.stringify({ privacyConsentAccepted: true, analyticsEnabled: enabled }));
      expect((body as { reporting: boolean }).reporting).toBe(true);
      return { step, ticket: step + calls.length, batch: false, enabled, consent: true, customized: true };
    });
    await expect(submit(true)).resolves.toMatchObject({ allowed: true });
    expect(calls).toEqual(['drain', 'apply', 'finish']);
    await expect(submit(false)).resolves.toMatchObject({ allowed: false });
    await expect(submit(true)).resolves.toMatchObject({ allowed: true });
    expect(() => reporter.revokeAll()).toThrow();
    expect(m.reporting.captureModelChoice('auto')).toBeUndefined();
    lifetime.abort();
    await expect(submit(true)).rejects.toThrow();
    expect(calls).toHaveLength(9);
    await reporter.report();
    expect(harness.netFetch).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(profileDir, m.revocationCore.TOKEN_GRANTS_FILE))).toBe(false);
  });

  it('P1-1: revoking analytics in attached mode clears business product-token-grants and SQLite window, verifies receipt, leaves isolated decoys untouched, and persists across restart', async () => {
    const { root, appDataDir, profileDir } = createTempProfile('attached-privacy-p1-');
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));

    const m = await loadModules();
    const layout = attachClient(m.attachedCore, appDataDir, profileDir, 'cn');

    const dbHarness = createTokenReportingDb(path.join(root, 'account.sqlite'));
    cleanups.push(() => dbHarness.db.close());
    dbHarness.db
      .prepare('INSERT INTO token_reporting_window(id,generation,day,starts_at) VALUES(1,?,?,?)')
      .run('a'.repeat(64), '2026-12-15', 1);
    dbHarness.db
      .prepare('INSERT INTO token_reporting_first_day(provider,billing,model,generation,input,output,cache_read,cache_write,harness) VALUES(?,?,?,?,1,2,0,0,?)')
      .run('cindy', 'plan', 'auto', 'a'.repeat(64), 'codex');
    m.currentDb.setCurrentDbClient(dbHarness.client, 'user-privacy-1');

    const bizAnalyticsFile = path.join(profileDir, 'analytics-settings.json');
    const isoAnalyticsFile = path.join(layout.root, 'analytics-settings.json');
    const bizGrantsFile = path.join(profileDir, m.revocationCore.TOKEN_GRANTS_FILE);
    const isoGrantsFile = path.join(layout.root, m.revocationCore.TOKEN_GRANTS_FILE);

    const initialGrants = JSON.stringify({
      memberGrant: {
        secret: '11'.repeat(32),
        day: '2026-12-15',
        baseline: {},
        acknowledged: {},
      },
    });
    const isoDecoyAnalytics = JSON.stringify({ privacyConsentAccepted: false, analyticsEnabled: false });
    const isoDecoyGrants = JSON.stringify({ isolatedDecoy: { secret: '22'.repeat(32) } });

    fs.writeFileSync(bizAnalyticsFile, JSON.stringify({ privacyConsentAccepted: true, analyticsEnabled: true }));
    fs.writeFileSync(bizGrantsFile, initialGrants);
    fs.writeFileSync(isoAnalyticsFile, isoDecoyAnalytics);
    fs.writeFileSync(isoGrantsFile, isoDecoyGrants);

    m.analyticsService.initAnalyticsSettingsService({
      prepare: m.reporting.prepareTokenReporting,
      interrupt: m.reporting.interruptTokenReporting,
      revokeAll: m.reporting.revokeAllTokenReporting,
      report: m.reporting.reportTokenUsage,
    });

    const lateChoice = m.reporting.captureModelChoice('gpt-6.2-sol', 'codex');
    expect(lateChoice).toBeTypeOf('function');

    const setEnabled = harness.handlers.get('analytics:settings-set-enabled')!;
    const receipt = setEnabled({}, false) as {
      privacyConsentAccepted: boolean;
      analyticsEnabled: boolean;
      analyticsEnabledCustomized: boolean;
      allowed: boolean;
    };

    expect(receipt).toMatchObject({
      privacyConsentAccepted: true,
      analyticsEnabled: false,
      analyticsEnabledCustomized: true,
      allowed: false,
    });
    expect(fs.readFileSync(bizGrantsFile, 'utf8')).toBe('{}');
    expect(m.reporting.reportTokenUsage.control?.profile()).toBe(profileDir);
    expect(m.reporting.reportTokenUsage.control?.clean()).toBe(true);
    expect(JSON.parse(fs.readFileSync(bizAnalyticsFile, 'utf8'))).toMatchObject({
      privacyConsentAccepted: true,
      analyticsEnabled: false,
    });
    expect(fs.readFileSync(isoAnalyticsFile, 'utf8')).toBe(isoDecoyAnalytics);
    expect(fs.readFileSync(isoGrantsFile, 'utf8')).toBe(isoDecoyGrants);

    await lateChoice!();
    expect(fs.readFileSync(bizGrantsFile, 'utf8')).toBe('{}');

    await runQuitHooks();
    expect(dbHarness.db.prepare('SELECT count(*) AS n FROM token_reporting_window').get()).toEqual({ n: 0 });
    expect(dbHarness.db.prepare('SELECT count(*) AS n FROM token_reporting_first_day').get()).toEqual({ n: 0 });

    const restarted = await loadModules();
    attachClient(restarted.attachedCore, appDataDir, profileDir, 'cn');
    expect(restarted.analyticsStore.readAnalyticsSettings()).toMatchObject({
      privacyConsentAccepted: true,
      analyticsEnabled: false,
    });
    expect(restarted.analyticsStore.isAnalyticsAllowed()).toBe(false);
    expect(restarted.reporting.reportTokenUsage.control?.clean()).toBe(true);
    expect(restarted.reporting.reportTokenUsage.control?.profile()).toBe(profileDir);
    expect(harness.netFetch).not.toHaveBeenCalled();
  });

  itPosixDirectorySwap('P1-1 fence: rejects revocation on replaced business dir, publish-point swap, retired writer, account mismatch, and late callbacks while preserving business grants', async () => {
    const { root, appDataDir, profileDir } = createTempProfile('attached-privacy-p1-fence-');
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));

    const m = await loadModules();
    const layout = attachClient(m.attachedCore, appDataDir, profileDir, 'cn');
    const dbHarness = createTokenReportingDb(path.join(root, 'account.sqlite'));
    cleanups.push(() => dbHarness.db.close());
    m.currentDb.setCurrentDbClient(dbHarness.client, 'user-privacy-1');

    const bizAnalyticsFile = path.join(profileDir, 'analytics-settings.json');
    const bizGrantsFile = path.join(profileDir, m.revocationCore.TOKEN_GRANTS_FILE);
    const grantsJson = JSON.stringify({
      memberGrant: { secret: '33'.repeat(32), day: '2026-12-15', baseline: {}, acknowledged: {} },
    });
    fs.writeFileSync(bizAnalyticsFile, JSON.stringify({ privacyConsentAccepted: true, analyticsEnabled: true }));
    fs.writeFileSync(bizGrantsFile, grantsJson);

    m.analyticsService.initAnalyticsSettingsService({
      prepare: m.reporting.prepareTokenReporting,
      interrupt: m.reporting.interruptTokenReporting,
      revokeAll: m.reporting.revokeAllTokenReporting,
      report: m.reporting.reportTokenUsage,
    });

    const setEnabled = harness.handlers.get('analytics:settings-set-enabled')!;
    const getSettings = harness.handlers.get('analytics:settings-get')!;
    const movedDir = path.join(appDataDir, 'Cindy-moved-p1');

    fs.renameSync(profileDir, movedDir);
    fs.mkdirSync(profileDir, { mode: 0o700 });
    fs.writeFileSync(bizGrantsFile, JSON.stringify({ spoofed: { secret: '44'.repeat(32) } }));

    expect(() => setEnabled({}, false)).toThrow('[INTERNAL]');
    expect(() => getSettings({})).toThrow(AdmissionError);
    expect(fs.readFileSync(path.join(movedDir, m.revocationCore.TOKEN_GRANTS_FILE), 'utf8')).toBe(grantsJson);
    expect(JSON.parse(fs.readFileSync(bizGrantsFile, 'utf8'))).toEqual({ spoofed: { secret: '44'.repeat(32) } });
    expect(fs.existsSync(path.join(profileDir, 'analytics-settings.json'))).toBe(false);

    fs.rmSync(profileDir, { recursive: true, force: true });
    fs.renameSync(movedDir, profileDir);
    expect(getSettings({})).toMatchObject({ analyticsEnabled: true, allowed: true });

    const origRename = fs.renameSync;
    let swappedAtPublish = false;
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (!swappedAtPublish && String(to).endsWith(m.revocationCore.TOKEN_GRANTS_FILE)) {
        swappedAtPublish = true;
        origRename(profileDir, movedDir);
        fs.mkdirSync(profileDir, { mode: 0o700 });
      }
      return origRename(from, to);
    });
    const origLstat = fs.lstatSync;
    const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, opts?: unknown) => {
      const result = origLstat(target, opts as never);
      if (!swappedAtPublish && String(target).includes(`${m.revocationCore.TOKEN_GRANTS_FILE}.`) && String(target).endsWith('.tmp')) {
        swappedAtPublish = true;
        origRename(profileDir, movedDir);
        fs.mkdirSync(profileDir, { mode: 0o700 });
      }
      return result;
    }) as typeof fs.lstatSync);
    try {
      expect(() => setEnabled({}, false)).toThrow('[INTERNAL]');
    } finally {
      renameSpy.mockRestore();
      lstatSpy.mockRestore();
    }
    expect(swappedAtPublish).toBe(true);
    expect(fs.existsSync(bizGrantsFile)).toBe(false);
    expect(fs.readdirSync(profileDir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    expect(fs.readdirSync(movedDir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    expect(fs.readFileSync(path.join(movedDir, m.revocationCore.TOKEN_GRANTS_FILE), 'utf8')).toBe(grantsJson);

    fs.rmSync(profileDir, { recursive: true, force: true });
    fs.renameSync(movedDir, profileDir);
    expect(getSettings({})).toMatchObject({ analyticsEnabled: true, allowed: true });

    harness.userId = 'other-account';
    expect(() => setEnabled({}, false)).toThrow('[INTERNAL]');
    expect(fs.readFileSync(bizGrantsFile, 'utf8')).toBe(grantsJson);
    harness.userId = 'user-privacy-1';

    const lateBeforeSwap = m.reporting.captureModelChoice('gpt-6.2-sol', 'codex');
    expect(lateBeforeSwap).toBeTypeOf('function');
    fs.renameSync(profileDir, movedDir);
    fs.mkdirSync(profileDir, { mode: 0o700 });
    await expect(lateBeforeSwap!()).rejects.toThrow(AdmissionError);
    expect(fs.existsSync(bizGrantsFile)).toBe(false);

    fs.rmSync(profileDir, { recursive: true, force: true });
    fs.renameSync(movedDir, profileDir);

    const handover = m.analyticsService.connectAnalyticsReporter({
      profile: profileDir,
      generation: {},
      owner: () => ({ dataOwnerId: 'user-privacy-1', ownerGeneration: 1 }),
      database: m.currentDb.getCurrentDbClientSnapshot,
      assertExclusive: () => {},
      assertPeer: () => {},
      acceptTerms: () => {},
      notify: () => {},
    });
    const cancel = new AbortController();
    await handover.drainPrevious('drain-ticket-1', cancel.signal, () => {});
    expect(() => setEnabled({}, false)).toThrow('[PRECONDITION_FAILED]');
    expect(() => m.reporting.revokeAllTokenReporting()).toThrow('Statistics writer retired');
    expect(fs.readFileSync(bizGrantsFile, 'utf8')).toBe(grantsJson);
    expect(fs.existsSync(path.join(layout.root, m.revocationCore.TOKEN_GRANTS_FILE))).toBe(false);

    const waitCase = await loadModules();
    attachClient(waitCase.attachedCore, appDataDir, profileDir, 'cn');
    const waitDb = createTokenReportingDb(path.join(root, 'account-wait.sqlite'));
    cleanups.push(() => waitDb.db.close());
    waitDb.db
      .prepare('INSERT INTO token_reporting_window(id,generation,day,starts_at) VALUES(1,?,?,?)')
      .run('b'.repeat(64), '2026-12-15', 1);
    waitDb.db
      .prepare('INSERT INTO token_reporting_first_day(provider,billing,model,generation,input,output,cache_read,cache_write,harness) VALUES(?,?,?,?,1,1,0,0,?)')
      .run('cindy', 'plan', 'auto', 'b'.repeat(64), 'codex');
    waitCase.currentDb.setCurrentDbClient(waitDb.client, 'user-privacy-1');
    const waitPaused = Promise.withResolvers<void>();
    const waitRelease = Promise.withResolvers<void>();
    waitDb.setSqlHook(async (query) => {
      if (query.startsWith('DELETE FROM token_reporting_first_day')) {
        waitPaused.resolve();
        await waitRelease.promise;
      }
    });
    waitCase.analyticsService.initAnalyticsSettingsService({
      prepare: waitCase.reporting.prepareTokenReporting,
      interrupt: waitCase.reporting.interruptTokenReporting,
      revokeAll: waitCase.reporting.revokeAllTokenReporting,
      report: waitCase.reporting.reportTokenUsage,
    });
    const lockAnalytics = `${bizAnalyticsFile}.lock`;
    fs.writeFileSync(lockAnalytics, '99999');
    let lockSwapDone = false;
    const waitedLock = waitCase.analyticsStore.applyHandedOffSetting('disable', () => {
      if (!lockSwapDone && fs.existsSync(lockAnalytics)) {
        lockSwapDone = true;
        fs.renameSync(profileDir, movedDir);
        fs.mkdirSync(profileDir, { mode: 0o700 });
        fs.rmSync(path.join(movedDir, 'analytics-settings.json.lock'), { force: true });
      }
    });
    await expect(waitedLock).rejects.toThrow(AdmissionError);
    expect(lockSwapDone).toBe(true);
    expect(fs.existsSync(bizAnalyticsFile)).toBe(false);
    fs.rmSync(profileDir, { recursive: true, force: true });
    fs.renameSync(movedDir, profileDir);

    waitCase.reporting.revokeAllTokenReporting();
    await waitPaused.promise;
    fs.renameSync(profileDir, movedDir);
    fs.mkdirSync(profileDir, { mode: 0o700 });
    waitRelease.resolve();
    await runQuitHooks();
    expect(waitDb.db.prepare('SELECT count(*) AS n FROM token_reporting_first_day').get()).toEqual({ n: 1 });
    expect(waitCase.reporting.reportTokenUsage.control?.revoked()).toBe(true);
    fs.rmSync(profileDir, { recursive: true, force: true });
    fs.renameSync(movedDir, profileDir);
  });

  itPosixDirectorySwap('P1-2: legal terms read and accept target verified business profile, refuse spoofed replacement dir and publish-point swap, and never poison session cache on failure', async () => {
    const { root, appDataDir, profileDir } = createTempProfile('attached-privacy-p2-');
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));

    const m = await loadModules();
    const layout = attachClient(m.attachedCore, appDataDir, profileDir, 'cn');

    const bizAnalyticsFile = path.join(profileDir, 'analytics-settings.json');
    const bizTermsFile = path.join(profileDir, 'legal-terms-consent.json');
    const isoTermsFile = path.join(layout.root, 'legal-terms-consent.json');
    const isoDecoy = JSON.stringify({ acceptedVersion: LEGAL_TERMS_VERSION });

    fs.writeFileSync(bizAnalyticsFile, JSON.stringify({ privacyConsentAccepted: true, analyticsEnabled: true }));
    fs.writeFileSync(isoTermsFile, isoDecoy);

    m.analyticsService.initAnalyticsSettingsService({
      prepare: m.reporting.prepareTokenReporting,
      interrupt: m.reporting.interruptTokenReporting,
      revokeAll: m.reporting.revokeAllTokenReporting,
      report: m.reporting.reportTokenUsage,
    });

    expect(m.legalTermsStore.readLegalTermsConsentStatus()).toBe('outdated');
    expect(m.analyticsService.analyticsSettingsPayload().legalTermsUpdateRequired).toBe(true);

    const movedDir = path.join(appDataDir, 'Cindy-moved-p2');
    fs.renameSync(profileDir, movedDir);
    fs.mkdirSync(profileDir, { mode: 0o700 });
    fs.writeFileSync(bizTermsFile, JSON.stringify({ acceptedVersion: LEGAL_TERMS_VERSION }));

    expect(() => m.analyticsStore.readAnalyticsSettings()).toThrow(AdmissionError);
    expect(() => m.legalTermsStore.readLegalTermsConsentStatus()).toThrow(AdmissionError);
    expect(() => m.legalTermsStore.acceptCurrentLegalTerms()).toThrow(AdmissionError);

    const acceptTermsIpc = harness.handlers.get('analytics:legal-terms-accept')!;
    const acceptConsentIpc = harness.handlers.get('analytics:consent-accept')!;
    expect(() => acceptTermsIpc({})).toThrow('[INTERNAL]');
    expect(() => acceptConsentIpc({})).toThrow('[INTERNAL]');
    expect(fs.existsSync(path.join(movedDir, 'legal-terms-consent.json'))).toBe(false);

    fs.rmSync(profileDir, { recursive: true, force: true });
    fs.renameSync(movedDir, profileDir);
    expect(m.legalTermsStore.readLegalTermsConsentStatus()).toBe('outdated');

    const origWriteFile = fs.writeFileSync;
    let swappedBeforeRename = false;
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, opts?: unknown) => {
      const res = origWriteFile(target, data as never, opts as never);
      if (!swappedBeforeRename && typeof target === 'number' && String(data).includes(LEGAL_TERMS_VERSION)) {
        swappedBeforeRename = true;
        fs.renameSync(profileDir, movedDir);
        fs.mkdirSync(profileDir, { mode: 0o700 });
      }
      return res;
    }) as typeof fs.writeFileSync);
    try {
      expect(() => m.legalTermsStore.acceptCurrentLegalTerms()).toThrow(AdmissionError);
    } finally {
      writeSpy.mockRestore();
    }
    expect(swappedBeforeRename).toBe(true);
    expect(fs.existsSync(bizTermsFile)).toBe(false);
    expect(fs.readdirSync(profileDir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    expect(fs.existsSync(path.join(movedDir, 'legal-terms-consent.json'))).toBe(false);

    fs.rmSync(profileDir, { recursive: true, force: true });
    fs.renameSync(movedDir, profileDir);
    expect(m.legalTermsStore.readLegalTermsConsentStatus()).toBe('outdated');

    const rogueDir = path.join(root, 'rogue-p2');
    fs.mkdirSync(rogueDir, { mode: 0o700 });
    harness.paths.userData = rogueDir;
    expect(() => m.legalTermsStore.readLegalTermsConsentStatus()).toThrow(AdmissionError);
    expect(() => m.legalTermsStore.acceptCurrentLegalTerms()).toThrow(AdmissionError);
    expect(fs.existsSync(path.join(rogueDir, 'legal-terms-consent.json'))).toBe(false);

    harness.paths.userData = layout.root;
    const acceptedPayload = acceptTermsIpc({}) as { legalTermsUpdateRequired: boolean };
    expect(acceptedPayload.legalTermsUpdateRequired).toBe(false);
    expect(JSON.parse(fs.readFileSync(bizTermsFile, 'utf8'))).toEqual({ acceptedVersion: LEGAL_TERMS_VERSION });
    expect(fs.readFileSync(isoTermsFile, 'utf8')).toBe(isoDecoy);

    fs.renameSync(profileDir, movedDir);
    fs.mkdirSync(profileDir, { mode: 0o700 });
    expect(() => m.legalTermsStore.readLegalTermsConsentStatus()).toThrow(AdmissionError);
    fs.rmSync(profileDir, { recursive: true, force: true });
    fs.renameSync(movedDir, profileDir);

    const restarted = await loadModules();
    attachClient(restarted.attachedCore, appDataDir, profileDir, 'cn');
    expect(restarted.legalTermsStore.readLegalTermsConsentStatus()).toBe('current');
  });

  it('P1-3 Beta: preserves explicit crash auto-upload opt-out in attached mode against opposing isolated settings, persists across restart, and keeps Beta default untouched when uncustomized', async () => {
    const { root, appDataDir, profileDir } = createTempProfile('attached-privacy-p3-beta-');
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));

    const m = await loadModules();
    const layout = attachClient(m.attachedCore, appDataDir, profileDir, 'cn');

    const bizAnalytics = path.join(profileDir, 'analytics-settings.json');
    const bizChannel = path.join(profileDir, 'update-channel-settings.json');
    const bizLogUpload = path.join(profileDir, 'log-upload-settings.json');
    const isoChannel = path.join(layout.root, 'update-channel-settings.json');
    const isoLogUpload = path.join(layout.root, 'log-upload-settings.json');

    fs.writeFileSync(bizAnalytics, JSON.stringify({ privacyConsentAccepted: true }));
    fs.writeFileSync(bizChannel, JSON.stringify({ enableBeta: true }));
    fs.writeFileSync(bizLogUpload, JSON.stringify({ crashAutoUploadEnabled: false }));
    fs.writeFileSync(isoChannel, JSON.stringify({ enableBeta: false }));

    m.logUploadService.initLogUploadService();
    const getSettings = harness.handlers.get('log-upload:settings-get')!;

    await expect(getSettings({})).resolves.toMatchObject({
      crashAutoUploadEnabled: false,
      crashAutoUploadCustomized: true,
      autoDiagnosticsDefaultEnabled: true,
      autoDiagnosticsDefaultSource: 'beta',
    });

    const isoDecoy = JSON.stringify({ crashAutoUploadEnabled: true });
    fs.writeFileSync(isoLogUpload, isoDecoy);
    const afterOptOutOnDisk = await loadModules();
    attachClient(afterOptOutOnDisk.attachedCore, appDataDir, profileDir, 'cn');
    afterOptOutOnDisk.logUploadService.initLogUploadService();
    const getAfterDisk = harness.handlers.get('log-upload:settings-get')!;
    const setAfterDisk = harness.handlers.get('log-upload:set-crash-auto')!;

    await expect(getAfterDisk({})).resolves.toMatchObject({
      crashAutoUploadEnabled: false,
      crashAutoUploadCustomized: true,
      autoDiagnosticsDefaultEnabled: true,
      autoDiagnosticsDefaultSource: 'beta',
    });
    expect(afterOptOutOnDisk.logUploadSettings.isCrashAutoUploadEnabled()).toBe(false);
    expect(afterOptOutOnDisk.logUploadSettings.inspectLogUploadSettings()).toMatchObject({
      status: 'ready',
      value: { crashAutoUploadEnabled: false },
    });
    expect(afterOptOutOnDisk.logUploadService.__testing.evaluateAutoDiagnosticsPolicy()).toBe('off');

    await expect(setAfterDisk({}, true)).resolves.toMatchObject({
      crashAutoUploadEnabled: true,
      crashAutoUploadCustomized: true,
    });
    await expect(setAfterDisk({}, false)).resolves.toMatchObject({
      crashAutoUploadEnabled: false,
      crashAutoUploadCustomized: true,
    });
    expect(JSON.parse(fs.readFileSync(bizLogUpload, 'utf8'))).toEqual({ crashAutoUploadEnabled: false });
    expect(fs.readFileSync(isoLogUpload, 'utf8')).toBe(isoDecoy);

    const restarted = await loadModules();
    attachClient(restarted.attachedCore, appDataDir, profileDir, 'cn');
    restarted.logUploadService.initLogUploadService();
    await expect(harness.handlers.get('log-upload:settings-get')!({})).resolves.toMatchObject({
      crashAutoUploadEnabled: false,
      crashAutoUploadCustomized: true,
      autoDiagnosticsDefaultEnabled: true,
      autoDiagnosticsDefaultSource: 'beta',
    });
    expect(restarted.logUploadService.__testing.evaluateAutoDiagnosticsPolicy()).toBe('off');

    fs.unlinkSync(bizLogUpload);
    const uncustomizedBeta = await loadModules();
    attachClient(uncustomizedBeta.attachedCore, appDataDir, profileDir, 'cn');
    uncustomizedBeta.logUploadService.initLogUploadService();
    await expect(harness.handlers.get('log-upload:settings-get')!({})).resolves.toMatchObject({
      crashAutoUploadEnabled: true,
      crashAutoUploadCustomized: false,
      autoDiagnosticsDefaultEnabled: true,
      autoDiagnosticsDefaultSource: 'beta',
    });
    fs.writeFileSync(bizLogUpload, JSON.stringify({ crashAutoUploadEnabled: false }));

    const ordinaryRestart = await loadModules();
    setElectronPaths(profileDir);
    ordinaryRestart.logUploadService.initLogUploadService();
    await expect(harness.handlers.get('log-upload:settings-get')!({})).resolves.toMatchObject({
      crashAutoUploadEnabled: false,
      crashAutoUploadCustomized: true,
      autoDiagnosticsDefaultSource: 'beta',
    });
    expect(harness.sendLogs).not.toHaveBeenCalled();
  });

  it('P1-3 Canary: reads and writes canary-flag on verified business profile, preserves Canary default and explicit opt-out across restart, and fails closed on replaced dir', async () => {
    const { root, appDataDir, profileDir } = createTempProfile('attached-privacy-p3-canary-');
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));

    const m = await loadModules();
    const layout = attachClient(m.attachedCore, appDataDir, profileDir, 'cn');

    const bizAnalytics = path.join(profileDir, 'analytics-settings.json');
    const bizCanary = path.join(profileDir, 'canary-flag.json');
    const bizLogUpload = path.join(profileDir, 'log-upload-settings.json');
    const isoCanary = path.join(layout.root, 'canary-flag.json');
    const isoLogUpload = path.join(layout.root, 'log-upload-settings.json');

    fs.writeFileSync(bizAnalytics, JSON.stringify({ privacyConsentAccepted: true }));
    fs.writeFileSync(bizCanary, JSON.stringify({ canary: true }));
    const isoCanaryDecoy = JSON.stringify({ canary: false });
    const isoLogDecoy = JSON.stringify({ crashAutoUploadEnabled: false });
    fs.writeFileSync(isoCanary, isoCanaryDecoy);
    fs.writeFileSync(isoLogUpload, isoLogDecoy);

    m.logUploadService.initLogUploadService();
    const getSettings = harness.handlers.get('log-upload:settings-get')!;
    const setCrashAuto = harness.handlers.get('log-upload:set-crash-auto')!;

    expect(m.canaryFlagStore.read()).toBe(true);
    expect(m.canaryFlagStore.readState()).toBe(true);
    expect(m.autoDiagnostics.readAutoDiagnosticsDefault()).toEqual({ enabled: true, source: 'canary' });
    await expect(getSettings({})).resolves.toMatchObject({
      crashAutoUploadEnabled: true,
      crashAutoUploadCustomized: false,
      autoDiagnosticsDefaultEnabled: true,
      autoDiagnosticsDefaultSource: 'canary',
    });
    expect(m.logUploadService.__testing.evaluateAutoDiagnosticsPolicy()).toBe('on');

    await expect(setCrashAuto({}, false)).resolves.toMatchObject({
      crashAutoUploadEnabled: false,
      crashAutoUploadCustomized: true,
      autoDiagnosticsDefaultEnabled: true,
      autoDiagnosticsDefaultSource: 'canary',
    });
    expect(JSON.parse(fs.readFileSync(bizLogUpload, 'utf8'))).toEqual({ crashAutoUploadEnabled: false });
    expect(m.logUploadService.__testing.evaluateAutoDiagnosticsPolicy()).toBe('off');

    const restarted = await loadModules();
    attachClient(restarted.attachedCore, appDataDir, profileDir, 'cn');
    restarted.logUploadService.initLogUploadService();
    expect(restarted.canaryFlagStore.readState()).toBe(true);
    await expect(harness.handlers.get('log-upload:settings-get')!({})).resolves.toMatchObject({
      crashAutoUploadEnabled: false,
      crashAutoUploadCustomized: true,
      autoDiagnosticsDefaultEnabled: true,
      autoDiagnosticsDefaultSource: 'canary',
    });
    expect(restarted.logUploadService.__testing.evaluateAutoDiagnosticsPolicy()).toBe('off');

    restarted.canaryFlagStore.sync(false);
    expect(fs.existsSync(bizCanary)).toBe(false);
    expect(fs.readFileSync(isoCanary, 'utf8')).toBe(isoCanaryDecoy);
    restarted.canaryFlagStore.sync(true);
    expect(JSON.parse(fs.readFileSync(bizCanary, 'utf8'))).toEqual({ canary: true });
    expect(fs.readFileSync(isoCanary, 'utf8')).toBe(isoCanaryDecoy);

    const movedDir = path.join(appDataDir, 'Cindy-moved-canary');
    fs.renameSync(profileDir, movedDir);
    fs.mkdirSync(profileDir, { mode: 0o700 });
    fs.writeFileSync(bizCanary, JSON.stringify({ canary: false }));

    expect(restarted.canaryFlagStore.readState()).toBeNull();
    expect(() => restarted.autoDiagnostics.readAutoDiagnosticsDefault()).toThrow(
      restarted.autoDiagnostics.AutoDiagnosticsChannelUnreadableError,
    );
    expect(restarted.logUploadSettings.inspectLogUploadSettings()).toEqual({ status: 'unreadable' });
    expect(restarted.logUploadService.__testing.evaluateAutoDiagnosticsPolicy()).toBe('unknown');

    restarted.canaryFlagStore.sync(true);
    expect(JSON.parse(fs.readFileSync(bizCanary, 'utf8'))).toEqual({ canary: false });
    restarted.canaryFlagStore.clear();
    expect(fs.existsSync(bizCanary)).toBe(true);
    expect(fs.existsSync(path.join(movedDir, 'canary-flag.json'))).toBe(true);
    expect(harness.sendLogs).not.toHaveBeenCalled();
  });

  itPosixDirectorySwap('P1-3 Manual consent & auto/manual boundary: persists manual consent on verified business profile, ignores isolated decoys, refuses replaced dir and publish-point swap, and keeps client markers isolated', async () => {
    const { root, appDataDir, profileDir } = createTempProfile('attached-privacy-p3-manual-');
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));

    const m = await loadModules();
    const layout = attachClient(m.attachedCore, appDataDir, profileDir, 'cn');

    const bizAnalytics = path.join(profileDir, 'analytics-settings.json');
    const bizChannel = path.join(profileDir, 'update-channel-settings.json');
    const bizLogUpload = path.join(profileDir, 'log-upload-settings.json');
    const bizManualConsent = path.join(profileDir, 'manual-log-upload-consent.json');
    const isoManualConsent = path.join(layout.root, 'manual-log-upload-consent.json');

    fs.writeFileSync(bizAnalytics, JSON.stringify({ privacyConsentAccepted: false }));
    fs.writeFileSync(bizChannel, JSON.stringify({ enableBeta: true }));
    fs.writeFileSync(bizLogUpload, JSON.stringify({ crashAutoUploadEnabled: false }));
    const isoDecoyConsent = JSON.stringify(LEGAL_TERMS_VERSION);
    fs.writeFileSync(isoManualConsent, isoDecoyConsent);

    m.logUploadService.initLogUploadService();
    const getSettings = harness.handlers.get('log-upload:settings-get')!;
    const acceptManual = harness.handlers.get('log-upload:accept-manual-consent')!;
    const setCrashAuto = harness.handlers.get('log-upload:set-crash-auto')!;
    const uploadNow = harness.handlers.get('log-upload:upload-now')!;

    await expect(getSettings({})).resolves.toMatchObject({
      privacyConsentAccepted: false,
      crashAutoUploadEnabled: false,
      crashAutoUploadCustomized: true,
      manualUploadAvailable: false,
      manualUploadConsentRequired: true,
    });
    await expect(uploadNow({})).rejects.toThrow('[PRIVACY_CONSENT_REQUIRED]');
    expect(harness.sendLogs).not.toHaveBeenCalled();

    const movedDir = path.join(appDataDir, 'Cindy-moved-manual');
    fs.renameSync(profileDir, movedDir);
    fs.mkdirSync(profileDir, { mode: 0o700 });
    fs.writeFileSync(bizManualConsent, JSON.stringify(LEGAL_TERMS_VERSION));

    await expect(getSettings({})).rejects.toThrow(AdmissionError);
    await expect(setCrashAuto({}, true)).rejects.toThrow('[INTERNAL]');
    await expect(harness.handlers.get('log-upload:reset-crash-auto')!({})).rejects.toThrow('[INTERNAL]');
    await expect(acceptManual({}, LEGAL_TERMS_VERSION)).rejects.toThrow('[PRIVACY_CONSENT_REQUIRED]');
    await expect(uploadNow({})).rejects.toThrow('[PRIVACY_CONSENT_REQUIRED]');
    expect(m.logUploadService.__testing.evaluateAutoDiagnosticsPolicy()).toBe('unknown');
    expect(harness.sendLogs).not.toHaveBeenCalled();

    fs.rmSync(profileDir, { recursive: true, force: true });
    fs.renameSync(movedDir, profileDir);

    const origWriteFile = fs.promises.writeFile;
    let swappedManualPublish = false;
    const writeSpy = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (target, data, opts) => {
      const res = await origWriteFile(target, data as never, opts as never);
      if (!swappedManualPublish && String(target).includes('manual-log-upload-consent.json.')) {
        swappedManualPublish = true;
        fs.renameSync(profileDir, movedDir);
        fs.mkdirSync(profileDir, { mode: 0o700 });
      }
      return res;
    });
    try {
      await expect(acceptManual({}, LEGAL_TERMS_VERSION)).rejects.toThrow('[INTERNAL]');
    } finally {
      writeSpy.mockRestore();
    }
    expect(swappedManualPublish).toBe(true);
    expect(fs.existsSync(bizManualConsent)).toBe(false);
    expect(fs.readdirSync(profileDir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    expect(fs.existsSync(path.join(movedDir, 'manual-log-upload-consent.json'))).toBe(false);
    expect(fs.readdirSync(movedDir).filter((n) => n.endsWith('.tmp'))).toEqual([]);

    fs.rmSync(profileDir, { recursive: true, force: true });
    fs.renameSync(movedDir, profileDir);

    await expect(getSettings({})).resolves.toMatchObject({
      manualUploadAvailable: false,
      manualUploadConsentRequired: true,
    });

    await expect(acceptManual({}, LEGAL_TERMS_VERSION)).resolves.toMatchObject({
      privacyConsentAccepted: false,
      crashAutoUploadEnabled: false,
      crashAutoUploadCustomized: true,
      manualUploadAvailable: true,
      manualUploadConsentRequired: false,
    });
    expect(JSON.parse(fs.readFileSync(bizManualConsent, 'utf8'))).toBe(LEGAL_TERMS_VERSION);
    expect(fs.readFileSync(isoManualConsent, 'utf8')).toBe(isoDecoyConsent);
    expect(m.logUploadService.__testing.evaluateAutoDiagnosticsPolicy()).toBe('off');
    expect(fs.existsSync(path.join(profileDir, 'diagnostics'))).toBe(false);

    const restarted = await loadModules();
    attachClient(restarted.attachedCore, appDataDir, profileDir, 'cn');
    restarted.logUploadService.initLogUploadService();
    await expect(harness.handlers.get('log-upload:settings-get')!({})).resolves.toMatchObject({
      privacyConsentAccepted: false,
      crashAutoUploadEnabled: false,
      crashAutoUploadCustomized: true,
      manualUploadAvailable: true,
      manualUploadConsentRequired: false,
    });
    expect(restarted.logUploadService.__testing.evaluateAutoDiagnosticsPolicy()).toBe('off');
    await expect(harness.handlers.get('log-upload:upload-now')!({})).resolves.toMatchObject({ recordCount: 1 });
    expect(harness.sendLogs).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(profileDir, 'diagnostics'))).toBe(false);

    fs.writeFileSync(bizAnalytics, JSON.stringify({ privacyConsentAccepted: true }));
    fs.writeFileSync(bizLogUpload, '{corrupt');
    const markerCheck = await loadModules();
    attachClient(markerCheck.attachedCore, appDataDir, profileDir, 'cn');
    markerCheck.logUploadService.initLogUploadService();
    markerCheck.logUploadService.__testing.handleFatalShutdown('synthetic-crash');
    expect(fs.existsSync(path.join(profileDir, 'diagnostics'))).toBe(false);
    expect(fs.existsSync(path.join(layout.root, 'diagnostics', 'log-upload'))).toBe(true);
    expect(fs.readdirSync(path.join(layout.root, 'diagnostics', 'log-upload')).length).toBeGreaterThan(0);
  });

  itPosixDirectorySwap('ADV2 manual consent pinned identity: rejects double-swap before pinDirectory with zero writes to wrong directory while preserving normal persistence', async () => {
    const { root, appDataDir, profileDir } = createTempProfile('attached-privacy-adv2-');
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));

    const m = await loadModules();
    const layout = attachClient(m.attachedCore, appDataDir, profileDir, 'cn');
    const bizAnalytics = path.join(profileDir, 'analytics-settings.json');
    const bizChannel = path.join(profileDir, 'update-channel-settings.json');
    const bizLogUpload = path.join(profileDir, 'log-upload-settings.json');
    const bizManualConsent = path.join(profileDir, 'manual-log-upload-consent.json');
    const isoManualConsent = path.join(layout.root, 'manual-log-upload-consent.json');

    fs.writeFileSync(bizAnalytics, JSON.stringify({ privacyConsentAccepted: false }));
    fs.writeFileSync(bizChannel, JSON.stringify({ enableBeta: true }));
    fs.writeFileSync(bizLogUpload, JSON.stringify({ crashAutoUploadEnabled: false }));
    const isoDecoy = JSON.stringify('stale-client-decoy');
    fs.writeFileSync(isoManualConsent, isoDecoy);

    m.logUploadService.initLogUploadService();
    const getSettings = harness.handlers.get('log-upload:settings-get')!;
    const acceptManual = harness.handlers.get('log-upload:accept-manual-consent')!;

    const movedDir = path.join(appDataDir, 'Cindy-adv2-moved');
    const fakeDir = path.join(appDataDir, 'Cindy-adv2-fake');
    fs.mkdirSync(fakeDir, { mode: 0o700 });

    const origRealpathNative = fs.realpathSync.native;
    let swappedToFake = false;
    let swappedBackToOrig = false;
    const realpathSpy = vi.spyOn(fs.realpathSync, 'native').mockImplementation((target, options) => {
      const targetStr = String(target);
      if (!swappedToFake && targetStr === appDataDir) {
        swappedToFake = true;
        fs.renameSync(profileDir, movedDir);
        fs.renameSync(fakeDir, profileDir);
      } else if (swappedToFake && !swappedBackToOrig && targetStr === profileDir) {
        swappedBackToOrig = true;
        fs.renameSync(profileDir, fakeDir);
        fs.renameSync(movedDir, profileDir);
      }
      return origRealpathNative(target, options as never);
    });
    try {
      await expect(acceptManual({}, LEGAL_TERMS_VERSION)).rejects.toThrow('[INTERNAL]');
    } finally {
      realpathSpy.mockRestore();
      if (swappedToFake && !swappedBackToOrig) {
        fs.renameSync(profileDir, fakeDir);
        fs.renameSync(movedDir, profileDir);
      }
    }

    expect(swappedToFake).toBe(true);
    expect(swappedBackToOrig).toBe(true);
    expect(fs.readdirSync(fakeDir)).toEqual([]);
    expect(fs.existsSync(bizManualConsent)).toBe(false);
    expect(fs.readdirSync(profileDir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    expect(fs.readFileSync(isoManualConsent, 'utf8')).toBe(isoDecoy);
    expect(harness.sendLogs).not.toHaveBeenCalled();

    await expect(getSettings({})).resolves.toMatchObject({
      privacyConsentAccepted: false,
      crashAutoUploadEnabled: false,
      crashAutoUploadCustomized: true,
      manualUploadAvailable: false,
      manualUploadConsentRequired: true,
    });

    await expect(acceptManual({}, LEGAL_TERMS_VERSION)).resolves.toMatchObject({
      privacyConsentAccepted: false,
      crashAutoUploadEnabled: false,
      crashAutoUploadCustomized: true,
      manualUploadAvailable: true,
      manualUploadConsentRequired: false,
    });
    expect(JSON.parse(fs.readFileSync(bizManualConsent, 'utf8'))).toBe(LEGAL_TERMS_VERSION);
    expect(fs.readdirSync(fakeDir)).toEqual([]);
    expect(fs.readFileSync(isoManualConsent, 'utf8')).toBe(isoDecoy);
    expect(fs.existsSync(path.join(profileDir, 'diagnostics'))).toBe(false);
  });

  it('keeps non-attached ordinary mode and Linux separate-target mode unregressed across all 3 privacy flows', async () => {
    for (const mode of ['ordinary', 'linux'] as const) {
      const { root, appDataDir, profileDir } = createTempProfile(`attached-privacy-${mode}-`);
      cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));

      const m = await loadModules();
      expect(
        m.attachedCore.prepareAttachedClientDataDir({
          appDataDir,
          profileDir,
          region: 'cn',
          platform: mode === 'linux' ? 'linux' : 'darwin',
          sameDirectoryCutover: mode === 'linux',
        }),
      ).toBeNull();

      setElectronPaths(profileDir);
      const dbHarness = createTokenReportingDb(path.join(root, `account-${mode}-${randomUUID()}.sqlite`));
      cleanups.push(() => dbHarness.db.close());
      m.currentDb.setCurrentDbClient(dbHarness.client, 'user-privacy-1');

      fs.writeFileSync(path.join(profileDir, 'analytics-settings.json'), JSON.stringify({ privacyConsentAccepted: true, analyticsEnabled: true }));
      fs.writeFileSync(path.join(profileDir, m.revocationCore.TOKEN_GRANTS_FILE), JSON.stringify({ u: { secret: '55'.repeat(32) } }));
      fs.writeFileSync(path.join(profileDir, 'canary-flag.json'), JSON.stringify({ canary: true }));

      m.analyticsService.initAnalyticsSettingsService({
        prepare: m.reporting.prepareTokenReporting,
        interrupt: m.reporting.interruptTokenReporting,
        revokeAll: m.reporting.revokeAllTokenReporting,
        report: m.reporting.reportTokenUsage,
      });
      m.logUploadService.initLogUploadService();

      expect(m.reporting.reportTokenUsage.control?.profile()).toBe(profileDir);
      expect(harness.handlers.get('analytics:settings-set-enabled')!({}, false)).toMatchObject({
        analyticsEnabled: false,
        allowed: false,
      });
      expect(fs.readFileSync(path.join(profileDir, m.revocationCore.TOKEN_GRANTS_FILE), 'utf8')).toBe('{}');

      expect(m.legalTermsStore.readLegalTermsConsentStatus()).toBe('outdated');
      expect(harness.handlers.get('analytics:legal-terms-accept')!({})).toMatchObject({
        legalTermsUpdateRequired: false,
      });
      expect(JSON.parse(fs.readFileSync(path.join(profileDir, 'legal-terms-consent.json'), 'utf8'))).toEqual({
        acceptedVersion: LEGAL_TERMS_VERSION,
      });

      await expect(harness.handlers.get('log-upload:set-crash-auto')!({}, false)).resolves.toMatchObject({
        crashAutoUploadEnabled: false,
        crashAutoUploadCustomized: true,
        autoDiagnosticsDefaultSource: 'canary',
      });
      expect(JSON.parse(fs.readFileSync(path.join(profileDir, 'log-upload-settings.json'), 'utf8'))).toEqual({
        crashAutoUploadEnabled: false,
      });
    }
  });

  it('allows disabling analytics in local mode without prior grants and keeps it off across restart and subsequent cloud login', async () => {
    const { root, profileDir } = createTempProfile('local-mode-analytics-disable-');
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    setElectronPaths(profileDir);

    const m = await loadModules();
    const dbHarness = createTokenReportingDb(path.join(root, 'cindy-local-v1.sqlite'));
    cleanups.push(() => dbHarness.db.close());
    dbHarness.db
      .prepare('INSERT INTO token_reporting_window(id,generation,day,starts_at) VALUES(1,?,?,?)')
      .run('c'.repeat(64), '2026-12-18', 1);
    dbHarness.db
      .prepare('INSERT INTO token_reporting_first_day(provider,billing,model,generation,input,output,cache_read,cache_write,harness) VALUES(?,?,?,?,1,1,0,0,?)')
      .run('cindy', 'plan', 'auto', 'c'.repeat(64), 'codex');

    harness.userId = null;
    harness.localMode = true;
    m.currentDb.setCurrentDbClient(dbHarness.client, LOCAL_PROFILE_DATA_OWNER_ID);

    m.analyticsService.initAnalyticsSettingsService({
      prepare: m.reporting.prepareTokenReporting,
      interrupt: m.reporting.interruptTokenReporting,
      revokeAll: m.reporting.revokeAllTokenReporting,
      report: m.reporting.reportTokenUsage,
    });

    const analyticsFile = path.join(profileDir, 'analytics-settings.json');
    const grantsFile = path.join(profileDir, m.revocationCore.TOKEN_GRANTS_FILE);
    expect(fs.existsSync(grantsFile)).toBe(false);

    const setEnabled = harness.handlers.get('analytics:settings-set-enabled')!;
    expect(setEnabled({}, false)).toMatchObject({
      privacyConsentAccepted: false,
      analyticsEnabled: false,
      analyticsEnabledCustomized: true,
      allowed: false,
    });
    expect(fs.existsSync(grantsFile)).toBe(false);
    expect(JSON.parse(fs.readFileSync(analyticsFile, 'utf8'))).toMatchObject({
      analyticsEnabled: false,
    });

    await runQuitHooks();
    expect(dbHarness.db.prepare('SELECT count(*) AS n FROM token_reporting_window').get()).toEqual({ n: 0 });
    expect(dbHarness.db.prepare('SELECT count(*) AS n FROM token_reporting_first_day').get()).toEqual({ n: 0 });
    expect(m.reporting.reportTokenUsage.control?.revoked()).toBe(false);

    const restarted = await loadModules();
    expect(restarted.analyticsStore.readAnalyticsSettings()).toMatchObject({
      analyticsEnabled: false,
      privacyConsentAccepted: false,
    });

    harness.userId = 'cloud-user-after-local';
    harness.localMode = false;
    restarted.currentDb.setCurrentDbClient(dbHarness.client, 'cloud-user-after-local');
    restarted.analyticsService.initAnalyticsSettingsService({
      prepare: restarted.reporting.prepareTokenReporting,
      interrupt: restarted.reporting.interruptTokenReporting,
      revokeAll: restarted.reporting.revokeAllTokenReporting,
      report: restarted.reporting.reportTokenUsage,
    });
    const acceptConsent = harness.handlers.get('analytics:consent-accept')!;
    expect(acceptConsent({})).toMatchObject({
      privacyConsentAccepted: true,
      analyticsEnabled: false,
      allowed: false,
    });
    await restarted.reporting.reportTokenUsage();
    expect(harness.netFetch).not.toHaveBeenCalled();
  });

  it('rejects analytics disable on stale DB, cross-account mismatch, inconsistent local mode, active boundary, and mid-revocation mode flip without POSIX swaps', async () => {
    const { root, profileDir } = createTempProfile('analytics-mismatch-controls-');
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    setElectronPaths(profileDir);

    const m = await loadModules();
    const dbHarness = createTokenReportingDb(path.join(root, 'account.sqlite'));
    cleanups.push(() => dbHarness.db.close());

    const analyticsFile = path.join(profileDir, 'analytics-settings.json');
    const grantsFile = path.join(profileDir, m.revocationCore.TOKEN_GRANTS_FILE);
    const grantsJson = JSON.stringify({
      otherGrant: { secret: '66'.repeat(32), day: '2026-12-18', baseline: {}, acknowledged: {} },
    });
    const settingsJson = JSON.stringify({ privacyConsentAccepted: true, analyticsEnabled: true });
    fs.writeFileSync(analyticsFile, settingsJson);
    fs.writeFileSync(grantsFile, grantsJson);

    m.analyticsService.initAnalyticsSettingsService({
      prepare: m.reporting.prepareTokenReporting,
      interrupt: m.reporting.interruptTokenReporting,
      revokeAll: m.reporting.revokeAllTokenReporting,
      report: m.reporting.reportTokenUsage,
    });
    const setEnabled = harness.handlers.get('analytics:settings-set-enabled')!;

    const expectRejected = (userId: string | null, localMode: boolean, dbOwner: string) => {
      harness.userId = userId;
      harness.localMode = localMode;
      m.currentDb.setCurrentDbClient(dbHarness.client, dbOwner);
      expect(() => setEnabled({}, false)).toThrow('[INTERNAL]');
      expect(fs.readFileSync(grantsFile, 'utf8')).toBe(grantsJson);
      expect(fs.readFileSync(analyticsFile, 'utf8')).toBe(settingsJson);
    };

    expectRejected(null, true, 'user-privacy-1');
    expectRejected(null, false, 'user-privacy-1');
    expectRejected(null, false, LOCAL_PROFILE_DATA_OWNER_ID);
    expectRejected('user-privacy-1', false, LOCAL_PROFILE_DATA_OWNER_ID);
    expectRejected('other-account', false, 'user-privacy-1');
    expectRejected('user-privacy-1', true, LOCAL_PROFILE_DATA_OWNER_ID);

    harness.userId = null;
    harness.localMode = true;
    harness.boundaryPending = true;
    m.currentDb.setCurrentDbClient(dbHarness.client, LOCAL_PROFILE_DATA_OWNER_ID);
    expect(() => setEnabled({}, false)).toThrow('[INTERNAL]');
    expect(fs.readFileSync(grantsFile, 'utf8')).toBe(grantsJson);
    expect(fs.readFileSync(analyticsFile, 'utf8')).toBe(settingsJson);
    harness.boundaryPending = false;

    harness.userId = null;
    harness.localMode = false;
    m.currentDb.clearCurrentDbClient();
    expect(setEnabled({}, false)).toMatchObject({ analyticsEnabled: false, allowed: false });
    expect(fs.readFileSync(grantsFile, 'utf8')).toBe('{}');

    const flipCase = await loadModules();
    const flipDb = createTokenReportingDb(path.join(root, 'flip-local.sqlite'));
    cleanups.push(() => flipDb.db.close());
    flipDb.db
      .prepare('INSERT INTO token_reporting_window(id,generation,day,starts_at) VALUES(1,?,?,?)')
      .run('d'.repeat(64), '2026-12-18', 1);
    flipDb.db
      .prepare('INSERT INTO token_reporting_first_day(provider,billing,model,generation,input,output,cache_read,cache_write,harness) VALUES(?,?,?,?,1,1,0,0,?)')
      .run('cindy', 'plan', 'auto', 'd'.repeat(64), 'codex');
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    flipDb.setSqlHook(async (query) => {
      if (query.startsWith('DELETE FROM token_reporting_first_day')) {
        paused.resolve();
        await resume.promise;
      }
    });
    harness.userId = null;
    harness.localMode = true;
    flipCase.currentDb.setCurrentDbClient(flipDb.client, LOCAL_PROFILE_DATA_OWNER_ID);
    flipCase.analyticsService.initAnalyticsSettingsService({
      prepare: flipCase.reporting.prepareTokenReporting,
      interrupt: flipCase.reporting.interruptTokenReporting,
      revokeAll: flipCase.reporting.revokeAllTokenReporting,
      report: flipCase.reporting.reportTokenUsage,
    });
    flipCase.reporting.revokeAllTokenReporting();
    await paused.promise;
    harness.localMode = false;
    resume.resolve();
    await runQuitHooks();
    expect(flipDb.db.prepare('SELECT count(*) AS n FROM token_reporting_first_day').get()).toEqual({ n: 1 });
    expect(flipCase.reporting.reportTokenUsage.control?.revoked()).toBe(true);
  });

  it('refreshes analytics settings from disk on auth state change in attached mode', async () => {
    const { root, profileDir } = createTempProfile('analytics-attached-auth-refresh-');
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    setElectronPaths(profileDir);

    const analyticsFile = path.join(profileDir, 'analytics-settings.json');
    fs.writeFileSync(
      analyticsFile,
      JSON.stringify({ privacyConsentAccepted: true, analyticsEnabled: true }),
    );

    const m = await loadModules();
    m.analyticsService.initAnalyticsSettingsService(
      {
        prepare: m.reporting.prepareTokenReporting,
        interrupt: m.reporting.interruptTokenReporting,
        revokeAll: m.reporting.revokeAllTokenReporting,
        report: m.reporting.reportTokenUsage,
      },
      true,
    );

    const listenerValues: boolean[] = [];
    m.analyticsService.onAnalyticsPermissionChange((allowed) => {
      listenerValues.push(allowed);
    });
    expect(m.analyticsService.analyticsSettingsPayload()).toMatchObject({
      analyticsEnabled: true,
      allowed: true,
    });

    fs.writeFileSync(
      analyticsFile,
      JSON.stringify({ privacyConsentAccepted: true, analyticsEnabled: false }),
    );
    harness.broadcasts.length = 0;
    for (const fn of harness.authListeners) fn();

    expect(m.analyticsService.analyticsSettingsPayload()).toMatchObject({
      analyticsEnabled: false,
      allowed: false,
    });
    expect(listenerValues).toEqual([false]);
    expect(harness.broadcasts.at(-1)).toMatchObject({
      channel: 'analytics:settings-change',
      payload: expect.objectContaining({ analyticsEnabled: false, allowed: false }),
    });

    fs.writeFileSync(
      analyticsFile,
      JSON.stringify({ privacyConsentAccepted: true, analyticsEnabled: 'false' }),
    );
    harness.broadcasts.length = 0;
    listenerValues.length = 0;
    for (const fn of harness.authListeners) fn();

    expect(m.analyticsStore.isAnalyticsAllowed()).toBe(false);
    expect(m.analyticsStore.isAnalyticsAllowedInMemory()).toBe(false);
    expect(m.analyticsService.analyticsSettingsPayload()).toMatchObject({ allowed: false });
    expect(listenerValues).toEqual([false]);
    expect(harness.broadcasts.at(-1)).toMatchObject({
      channel: 'analytics:settings-change',
      payload: expect.objectContaining({ allowed: false }),
    });
    const settingsGet = harness.handlers.get('analytics:settings-get')!;
    expect(settingsGet({})).toMatchObject({ allowed: false });

    fs.writeFileSync(
      analyticsFile,
      JSON.stringify({ privacyConsentAccepted: true, analyticsEnabled: true }),
    );
    for (const fn of harness.authListeners) fn();
    expect(m.analyticsStore.isAnalyticsAllowed()).toBe(true);
    expect(m.analyticsStore.isAnalyticsAllowedInMemory()).toBe(true);
    expect(settingsGet({})).toMatchObject({ analyticsEnabled: true, allowed: true });

    fs.writeFileSync(
      analyticsFile,
      JSON.stringify({ privacyConsentAccepted: true, analyticsEnabled: 'false' }),
    );
    harness.broadcasts.length = 0;
    listenerValues.length = 0;
    for (const fn of harness.authListeners) fn();
    expect(m.analyticsStore.isAnalyticsAllowed()).toBe(false);
    expect(m.analyticsService.analyticsSettingsPayload()).toMatchObject({ allowed: false });
    expect(settingsGet({})).toMatchObject({ allowed: false });
    expect(listenerValues).toEqual([false]);
    expect(harness.broadcasts.at(-1)).toMatchObject({
      channel: 'analytics:settings-change',
      payload: expect.objectContaining({ allowed: false }),
    });
  });
});
