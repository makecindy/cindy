import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const envState = vi.hoisted(() => ({
  appData: '',
  userData: '',
  version: '0.1.241',
  online: true,
  userId: null as string | null,
  authListeners: new Set<() => void>(),
  sentBodies: [] as Array<{ url: string; body: string }>,
}));

vi.mock('electron', () => ({
  app: {
    getPath: (key: string) => (key === 'appData' ? envState.appData : envState.userData),
    getVersion: () => envState.version,
    getLocale: () => 'en',
  },
  net: { isOnline: () => envState.online },
  powerMonitor: { on: vi.fn(), removeListener: vi.fn() },
}));

vi.mock('../../authManager', () => ({
  getAuthState: () => (envState.userId ? { user: { id: envState.userId } } : {}),
  getDeviceId: () => 'dev_runtime_test',
  onAuthStateChange: (cb: () => void) => {
    envState.authListeners.add(cb);
    return () => {
      envState.authListeners.delete(cb);
    };
  },
}));

vi.mock('../../lifecycle', () => ({ onQuit: vi.fn() }));
vi.mock('../../logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../../maker-host/outbound-fetch.desktop', () => ({
  outboundFetch: async (url: string, init: { body: string }) => {
    envState.sentBodies.push({ url, body: init.body });
    return { status: 200, headers: { get: () => null } };
  },
}));

import { resolveAttachedClientDataPlan } from '../../attachedClientDataCore.js';
import { copyAttachedWindowDataOnce } from '../../attachedWindowDataCopyCore.js';
import { installHandoverSwitch } from '../../hostHandoverSwitchCore.js';
import * as outcomeRuntime from '../outcomeDiagnosticsRuntime';
import type { OutcomeAutoPolicy, OutcomeDiagnosticsReporter } from '../outcomeDiagnosticsCore';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function resolveTarget() {
  return {
    project: 'cindy-sgp',
    logstore: 'client',
    endpointHost: 'ap-southeast-1.log.aliyuncs.com',
  };
}

function parseSentCodes(): string[] {
  const codes: string[] = [];
  for (const item of envState.sentBodies) {
    const parsed = JSON.parse(item.body) as { __logs__?: Array<{ code?: string }> };
    for (const log of parsed.__logs__ ?? []) {
      if (typeof log.code === 'string') codes.push(log.code);
    }
  }
  return codes;
}

function settleAuthIfSupported(): void {
  const fn = (outcomeRuntime as Record<string, unknown>).noteOutcomeDiagnosticsAuthSettled;
  if (typeof fn === 'function') {
    (fn as () => void)();
  }
}

function emitAuthStateChange(): void {
  for (const cb of [...envState.authListeners]) cb();
}

async function drainReporter(r: OutcomeDiagnosticsReporter): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await r.flush({ force: true });
    if (r.pendingCount() === 0) break;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

afterEach(() => {
  outcomeRuntime.disposeDesktopOutcomeDiagnostics();
  envState.authListeners.clear();
  envState.sentBodies.length = 0;
  envState.online = true;
  envState.userId = null;
  envState.version = '0.1.241';
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('outcomeDiagnosticsRuntime P1 regression tests (T1-T4)', () => {
  it('T1: isolates persisted queue by account scope across restarts, waits for auth settle, and clears on sign-out independently', async () => {
    const root = makeTempDir('cindy-t1-auth-scope-');
    envState.appData = root;
    envState.userData = path.join(root, 'Cindy');
    fs.mkdirSync(envState.userData, { recursive: true });

    envState.userId = 'user-account-a';
    envState.online = false;
    const first = outcomeRuntime.initDesktopOutcomeDiagnostics({
      evaluatePolicy: () => 'on',
      resolveTarget,
      hostClientMode: false,
    });
    settleAuthIfSupported();
    await first.start();
    expect(outcomeRuntime.recordUpdateOutcome({
      category: 'update-result',
      stage: 'download',
      status: 'failed',
      code: 'UPDATE_DL_NETWORK',
      targetVersion: '0.1.242',
    })).toBe(true);
    await first.whenPersisted();
    outcomeRuntime.disposeDesktopOutcomeDiagnostics();

    envState.userId = 'user-account-b';
    envState.online = true;
    const second = outcomeRuntime.initDesktopOutcomeDiagnostics({
      evaluatePolicy: () => 'on',
      resolveTarget,
      hostClientMode: false,
    });
    await second.start();
    await second.flush({ force: true });
    expect(envState.sentBodies).toHaveLength(0);

    settleAuthIfSupported();
    await second.flush({ force: true });
    await second.whenPersisted();
    expect(envState.sentBodies).toHaveLength(0);
    expect(second.pendingCount()).toBe(0);
    outcomeRuntime.disposeDesktopOutcomeDiagnostics();

    envState.userId = 'user-account-c';
    envState.online = false;
    const sw = installHandoverSwitch({
      packaged: 'off',
      appData: envState.appData,
      region: 'global',
      argv: [],
      started: () => false,
    });
    sw.choose(true, { recordPendingReportId: 'sw_t1_signout' });
    const third = outcomeRuntime.initDesktopOutcomeDiagnostics({
      evaluatePolicy: () => 'on',
      resolveTarget,
      hostClientMode: false,
    });
    settleAuthIfSupported();
    await third.start();
    expect(outcomeRuntime.stagePendingUpdateLaunch('0.1.242')).toBe(true);
    expect(outcomeRuntime.recordUpdateOutcome({
      category: 'update-result',
      stage: 'verify',
      status: 'failed',
      code: 'UPDATE_VERIFY_CHECKSUM',
      targetVersion: '0.1.242',
    })).toBe(true);
    await third.whenPersisted();

    envState.userId = null;
    emitAuthStateChange();
    await third.whenPersisted();
    expect(third.pendingCount()).toBe(0);
    expect(sw.peekPendingReport()).toBeNull();
    outcomeRuntime.disposeDesktopOutcomeDiagnostics();

    envState.userId = 'user-account-a';
    envState.online = false;
    const fourth = outcomeRuntime.initDesktopOutcomeDiagnostics({
      evaluatePolicy: () => 'on',
      resolveTarget,
      hostClientMode: false,
    });
    settleAuthIfSupported();
    await fourth.start();
    expect(outcomeRuntime.recordUpdateOutcome({
      category: 'update-result',
      stage: 'download',
      status: 'failed',
      code: 'UPDATE_DL_TIMEOUT',
      targetVersion: '0.1.242',
    })).toBe(true);
    await fourth.whenPersisted();
    outcomeRuntime.disposeDesktopOutcomeDiagnostics();

    envState.userId = 'user-account-a';
    envState.online = true;
    const fifth = outcomeRuntime.initDesktopOutcomeDiagnostics({
      evaluatePolicy: () => 'on',
      resolveTarget,
      hostClientMode: false,
    });
    await fifth.start();
    await fifth.flush({ force: true });
    expect(envState.sentBodies).toHaveLength(0);

    settleAuthIfSupported();
    await drainReporter(fifth);
    expect(parseSentCodes()).toEqual(['UPDATE_DL_TIMEOUT']);
    expect(envState.sentBodies[0]!.body).not.toContain('user-account-a');
    expect(envState.sentBodies[0]!.body).not.toContain('userId');
    expect(envState.sentBodies[0]!.body).not.toContain('acct-');
  });

  it('T2: clears pending update and switch files when canUpload observes unknown -> off so later re-enable does not replay them', async () => {
    const root = makeTempDir('cindy-t2-unknown-off-');
    envState.appData = root;
    envState.userData = path.join(root, 'Cindy');
    fs.mkdirSync(envState.userData, { recursive: true });
    envState.userId = 'user-t2';
    envState.online = false;

    const sw = installHandoverSwitch({
      packaged: 'off',
      appData: envState.appData,
      region: 'global',
      argv: [],
      started: () => false,
    });
    sw.choose(true, { recordPendingReportId: 'sw_t2_pending' });
    sw.abandon('VERIFY');

    let policy: OutcomeAutoPolicy = 'on';
    const first = outcomeRuntime.initDesktopOutcomeDiagnostics({
      evaluatePolicy: () => policy,
      resolveTarget,
      hostClientMode: false,
    });
    settleAuthIfSupported();
    await first.start();
    expect(outcomeRuntime.stagePendingUpdateLaunch('0.1.242')).toBe(true);
    expect(outcomeRuntime.recordUpdateOutcome({
      category: 'update-result',
      stage: 'download',
      status: 'failed',
      code: 'UPDATE_DL_NETWORK',
      targetVersion: '0.1.242',
    })).toBe(true);
    await first.whenPersisted();
    outcomeRuntime.disposeDesktopOutcomeDiagnostics();

    policy = 'unknown';
    envState.version = '0.1.242';
    envState.online = true;
    const second = outcomeRuntime.initDesktopOutcomeDiagnostics({
      evaluatePolicy: () => policy,
      resolveTarget,
      hostClientMode: false,
    });
    settleAuthIfSupported();
    await second.start();
    await second.flush({ force: true });
    expect(envState.sentBodies).toHaveLength(0);

    policy = 'off';
    await second.flush({ force: true });
    await second.whenPersisted();
    expect(sw.peekPendingReport()).toBeNull();
    expect(second.pendingCount()).toBe(0);
    expect(envState.sentBodies).toHaveLength(0);

    policy = 'on';
    outcomeRuntime.refreshOutcomeDiagnosticsPolicy();
    await second.flush({ force: true });
    expect(envState.sentBodies).toHaveLength(0);
  });

  it('T3: keeps pendingReport across recoverable failure and legacy postpone, then reports SWITCH_OK once handover completes', async () => {
    const root = makeTempDir('cindy-t3-recoverable-switch-');
    envState.appData = root;
    envState.userData = path.join(root, 'Cindy');
    fs.mkdirSync(envState.userData, { recursive: true });
    envState.userId = 'user-t3';
    envState.online = true;

    const sw = installHandoverSwitch({
      packaged: 'off',
      appData: envState.appData,
      region: 'global',
      argv: [],
      started: () => false,
    });
    sw.choose(true, { recordPendingReportId: 'sw_t3_recover' });
    sw.noteFailure('BUSY');

    const legacy = outcomeRuntime.initDesktopOutcomeDiagnostics({
      evaluatePolicy: () => 'on',
      resolveTarget,
      hostClientMode: false,
    });
    settleAuthIfSupported();
    await legacy.start();
    await legacy.flush({ force: true });
    expect(parseSentCodes()).toEqual([]);
    expect(sw.peekPendingReport()).toEqual({
      id: 'sw_t3_recover',
      code: 'PH_BUSY',
      enabled: true,
      failed: false,
    });
    outcomeRuntime.disposeDesktopOutcomeDiagnostics();

    const switched = outcomeRuntime.initDesktopOutcomeDiagnostics({
      evaluatePolicy: () => 'on',
      resolveTarget,
      hostClientMode: true,
    });
    settleAuthIfSupported();
    await switched.start();
    await drainReporter(switched);
    expect(parseSentCodes()).toEqual(['SWITCH_OK']);
    expect(sw.peekPendingReport()).toBeNull();
  });

  it('T4: shares pending update and outcome queue in appData across legacy-to-hostClient userData transition without businessProfile orphans', async () => {
    const root = makeTempDir('cindy-t4-appdata-split-');
    envState.appData = root;
    const businessProfile = path.join(root, 'Cindy');
    fs.mkdirSync(businessProfile, { recursive: true });
    fs.writeFileSync(path.join(businessProfile, 'config.json'), '{"v":1}\n', 'utf8');
    envState.userData = businessProfile;
    envState.version = '0.1.241';
    envState.userId = 'user-t4';
    envState.online = false;

    const { scanSharedProfile } = await vi.importActual<{
      scanSharedProfile(dir: string): Promise<{ fingerprint: string }>;
    }>('../../../../../host/src/agent/retirement-coordinator');
    const baselineFingerprint = (await scanSharedProfile(businessProfile)).fingerprint;

    const legacy = outcomeRuntime.initDesktopOutcomeDiagnostics({
      evaluatePolicy: () => 'on',
      resolveTarget,
      hostClientMode: false,
    });
    settleAuthIfSupported();
    await legacy.start();
    expect(outcomeRuntime.stagePendingUpdateLaunch('0.1.242')).toBe(true);
    expect(outcomeRuntime.recordUpdateOutcome({
      category: 'update-result',
      stage: 'download',
      status: 'failed',
      code: 'UPDATE_DL_NETWORK',
      targetVersion: '0.1.242',
    })).toBe(true);
    await legacy.whenPersisted();
    expect(fs.existsSync(path.join(businessProfile, 'diagnostics', 'pending-update-result.json'))).toBe(false);
    expect(fs.existsSync(path.join(businessProfile, 'diagnostics', 'outcome-events.json'))).toBe(false);
    expect((await scanSharedProfile(businessProfile)).fingerprint).toBe(baselineFingerprint);
    outcomeRuntime.disposeDesktopOutcomeDiagnostics();

    const plan = resolveAttachedClientDataPlan({
      appDataDir: root,
      profileDir: businessProfile,
      region: 'global',
      platform: 'darwin',
      sameDirectoryCutover: true,
    });
    expect(plan).not.toBeNull();
    copyAttachedWindowDataOnce(plan!, { platform: process.platform });

    envState.userData = plan!.root;
    envState.version = '0.1.242';
    envState.online = true;
    const attached = outcomeRuntime.initDesktopOutcomeDiagnostics({
      evaluatePolicy: () => 'on',
      resolveTarget,
      hostClientMode: true,
    });
    await attached.start();
    settleAuthIfSupported();
    await drainReporter(attached);
    expect(parseSentCodes()).toContain('UPDATE_OK');
    expect(parseSentCodes()).toContain('UPDATE_DL_NETWORK');

    outcomeRuntime.clearPendingOutcomeData();
    await attached.whenPersisted();
    outcomeRuntime.disposeDesktopOutcomeDiagnostics();

    envState.sentBodies.length = 0;
    envState.userData = businessProfile;
    envState.version = '0.1.243';
    envState.online = true;
    const laterLegacy = outcomeRuntime.initDesktopOutcomeDiagnostics({
      evaluatePolicy: () => 'on',
      resolveTarget,
      hostClientMode: false,
    });
    settleAuthIfSupported();
    await laterLegacy.start();
    await laterLegacy.flush({ force: true });
    expect(parseSentCodes()).toEqual([]);
  });
});
