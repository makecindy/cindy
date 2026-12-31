import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  FIRST_SERVICE_CONNECTION_RELAUNCH_ARG,
  PRE_READY_RELAUNCH_ARG,
  prepareAttachedClientDataDir,
} from '../attachedClientDataCore.js';
import { GPU_RENDERING_POLICY_FILE } from '../gpuRenderingPolicy.js';

const mainDir = path.resolve(__dirname, '..');
const localRequire = createRequire(__filename);

describe('isolated profile identity at Desktop startup', () => {
  let root: string;
  let entry: string;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'cindy-keychain-start-')));
    const main = path.join(root, 'build', 'main');
    mkdirSync(path.dirname(main), { recursive: true });
    symlinkSync(mainDir, main, 'junction');
    symlinkSync(path.resolve(mainDir, '../shared'), path.join(root, 'build', 'shared'), 'junction');
    entry = path.join(main, 'index.ts');
  });

  afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  for (const mode of ['client', 'embedded']) {
    it.each([false, true])(`${mode}: pre-existing unmarked logs=%s`, (existing) => {
      const defaultDir = path.join(root, mode + '-' + existing, 'Cindy');
      const sandbox = defaultDir + '-dev2';
      if (existing) mkdirSync(path.join(sandbox, 'logs'), { recursive: true });
      const receipt = path.join(root, mode + '-' + existing + '.json');
      const child = spawnSync(process.execPath, [
        '--preserve-symlinks', '--require', localRequire.resolve('tsx/cjs'),
        path.join(__dirname, 'devKeychainStartup.fixture.cjs'), entry, defaultDir, receipt,
      ], {
        stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env,
          NODE_PATH: localRequire.resolve.paths('@cindy/maker-shared')!.join(path.delimiter),
          CINDY_HOST_API: mode === 'client' ? 'http://127.0.0.1' : '' },
      });
      if (child.error) throw child.error;
      expect(child.signal).toBeNull();
      expect(child.status).toBe(0);
      const result = JSON.parse(readFileSync(receipt, 'utf8'));
      expect(result.userData).toBe(sandbox);
      expect(result.logDir).toBe(mode === 'client' ? path.join(sandbox, 'logs') : path.join(root, 'logs'));
      expect(existsSync(path.join(sandbox, 'logs'))).toBe(true);
      expect(result.appName).toBe(existing ? 'Cindy' : 'CindyDev');
      expect(result.v8Flags).toEqual(['--flush-baseline-code']);
      const marker = path.join(sandbox, 'keychain-identity');
      if (existing) expect(existsSync(marker)).toBe(false);
      else expect(readFileSync(marker, 'utf8')).toBe('CindyDev\n');
    });
  }
});

it('buffers macOS open-url during managed release verification and replays it once', () => {
  const profile = mkdtempSync(path.join(tmpdir(), 'cindy-open-url-'));
  const receipt = path.join(profile, 'delivered.json');
  try {
    const child = spawnSync(process.execPath, [
      '--require', localRequire.resolve('tsx/cjs'),
      path.join(__dirname, 'devKeychainStartup.fixture.cjs'), path.join(mainDir, 'index.ts'), profile, receipt, 'open-url',
    ], { encoding: 'utf8' });
    if (child.error) throw child.error;
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(readFileSync(receipt, 'utf8'))).toEqual(['cindy://session/task-1?device=desktop&message=m%202']);
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
});

it('opens the keyring for the Host without starting the Desktop', () => {
  const profile = mkdtempSync(path.join(tmpdir(), 'cindy-credential-start-'));
  const receipt = path.join(profile, 'receipt.json');
  try {
    const child = spawnSync(process.execPath, [
      '--require', localRequire.resolve('tsx/cjs'),
      path.join(__dirname, 'devKeychainStartup.fixture.cjs'), path.join(mainDir, 'index.ts'), profile, receipt, 'credential-helper',
    ], { encoding: 'utf8' });
    if (child.error) throw child.error;
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(readFileSync(receipt, 'utf8'))).toEqual({ userData: profile, appName: 'Cindy', admitted: null, appReady: false, v8Flags: [] });
    expect(readdirSync(profile)).toEqual(['receipt.json']);
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
});

it.each([
  { switches: { 'enable-features': 'SomeFeature', 'disable-features': 'OtherFeature' }, expected: ['--flush-baseline-code'] },
  { switches: { 'js-flags': '' }, expected: [] },
  { switches: { 'js-flags': '--no-flush-baseline-code,--abort-on-contradictory-flags' }, expected: [] },
  { switches: { 'disable-features': 'SomeFeature, V8FlushBaselineCode' }, expected: [] },
  { switches: { 'enable-features': 'V8Flag_no_flush_baseline_code' }, expected: [] },
])('leaves V8 flags to launch switches: $switches', async ({ switches, expected }) => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'cindy-v8-switches-')));
  const receipt = path.join(root, 'receipt.json');
  const env = { ...process.env, CINDY_HOST_API: 'http://127.0.0.1', STARTUP_SWITCHES: JSON.stringify(switches) };
  Reflect.deleteProperty(env, 'XDT_USER_DATA_DIR');
  try {
    await promisify(execFile)(process.execPath, [
      '--require', localRequire.resolve('tsx/cjs'),
      path.join(__dirname, 'devKeychainStartup.fixture.cjs'), path.join(mainDir, 'index.ts'), path.join(root, 'Cindy'), receipt,
    ], { env });
    const result = JSON.parse(readFileSync(receipt, 'utf8'));
    expect(result.logDir).toBe(path.join(root, 'Cindy-dev2', 'logs'));
    expect(result.v8Flags).toEqual(expected);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

describe('default Desktop profile rejection', () => {
  it.each([
    ['service', 'handover', 'discovery', 'service-registration-identity', ''],
    ['ledger', 'handover', 'adopted', 'ledger-identity', ''],
    ['manifest', 'handover', 'adopted', 'migration-manifest', ''],
    ['sqlite', 'profile-admission', 'embedded', 'ledger-sqlite-read', ' code=SQLITE_IOERR'],
  ])('records the first failing %s check before showing the dialog', (scenario, phase, branch, check, code) => {
    const profile = mkdtempSync(path.join(tmpdir(), 'private-profile-sentinel-'));
    try {
      const ledger = path.join(profile, 'writer-admission.sqlite');
      if (scenario === 'ledger') mkdirSync(ledger);
      else writeFileSync(ledger, '');
      if (scenario === 'manifest') {
        writeFileSync(path.join(profile, 'cindy-test.db.migration-runtime.json'), 'private-manifest-sentinel');
      }
      const child = spawnSync(process.execPath, [
        '--require', localRequire.resolve('tsx/cjs'),
        path.join(__dirname, 'devKeychainStartup.fixture.cjs'), path.join(mainDir, 'index.ts'), profile, '', scenario,
      ], {
        encoding: 'utf8', env: { ...process.env, CINDY_HOST_API: '', CINDY_HOST_INSTANCE: '',
          XDT_USER_DATA_DIR: '', XDT_DEVICE_ID_OVERRIDE: '', XDT_ISOLATED_NAME: '', XDT_ISOLATED: '' },
      });
      if (child.error) throw child.error;
      expect(child.status).toBe(1);
      const lines = child.stderr.split('\n');
      const diagnostic = lines.findIndex(line => line.startsWith('[cindy] profile-startup '));
      expect(diagnostic, child.stderr).toBeGreaterThanOrEqual(0);
      expect(lines[diagnostic]).toMatch(new RegExp(
        `^\\[cindy\\] profile-startup id=[0-9a-f-]{36} phase=${phase} branch=${branch} check=${check}${code}$`,
      ));
      expect(lines.indexOf('dialog-shown')).toBeGreaterThan(diagnostic);
      expect(child.stderr).not.toContain('private-');
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  });
});

describe('pre-ready GPU policy during managed-host startup', () => {
  function runGpuScenario(scenario: string, seed: (appData: string, profile: string) => void) {
    const appData = realpathSync(mkdtempSync(path.join(tmpdir(), 'cindy-gpu-startup-')));
    const profile = path.join(appData, 'CindyGlobal');
    mkdirSync(profile, { recursive: true });
    const receipt = path.join(appData, 'receipt.json');
    try {
      seed(appData, profile);
      const child = spawnSync(process.execPath, [
        '--require', localRequire.resolve('tsx/cjs'),
        path.join(__dirname, 'devKeychainStartup.fixture.cjs'), path.join(mainDir, 'index.ts'), profile, receipt, scenario,
      ], {
        encoding: 'utf8',
        env: {
          ...process.env,
          CINDY_HOST_API: '',
          CINDY_HOST_INSTANCE: '',
          XDT_USER_DATA_DIR: '',
          XDT_DISABLE_HARDWARE_ACCELERATION: '',
          XDT_ENABLE_SKIA_GRAPHITE: '',
        },
      });
      if (child.error) throw child.error;
      expect(child.status, child.stderr).toBe(0);
      return JSON.parse(readFileSync(receipt, 'utf8')) as {
        appReady: boolean;
        disableHwCalls: number;
        disableHwCalledAfterReady: boolean;
        skiaDisabledBeforeReady: boolean;
        disableFeatures: string;
        gpuCalls: Array<{
          appReady: boolean;
          repairBackup: boolean;
          userDataDir: string | null;
          userDataDirs: string[] | null;
        }>;
        activePolicy: {
          hardwareAccelerationDisabled: boolean;
          fallbackReason: string | null;
          skiaGraphiteDisabled: boolean;
        };
      };
    } finally {
      rmSync(appData, { recursive: true, force: true });
    }
  }

  it('disables hardware acceleration before ready when user disabled it in primary profile', () => {
    const result = runGpuScenario('gpu-managed-primary-only', (appData, profile) => {
      prepareAttachedClientDataDir({
        appDataDir: appData,
        profileDir: profile,
        region: 'global',
        platform: 'darwin',
        sameDirectoryCutover: true,
      });
      writeFileSync(
        path.join(profile, GPU_RENDERING_POLICY_FILE),
        JSON.stringify({ version: 1, disableHardwareAcceleration: true, reason: 'user', updatedAt: '2026-12-31T00:00:00.000Z' }),
      );
    });
    expect(result.appReady).toBe(true);
    expect(result.disableHwCalls).toBe(1);
    expect(result.disableHwCalledAfterReady).toBe(false);
    expect(result.gpuCalls).toHaveLength(1);
    expect(result.gpuCalls[0]?.appReady).toBe(false);
    expect(result.activePolicy).toEqual({
      hardwareAccelerationDisabled: true,
      fallbackReason: 'user',
      skiaGraphiteDisabled: false,
    });
  }, 15_000);

  it('disables hardware acceleration before ready when gpu-crash-loop is only in attached client dir', () => {
    const result = runGpuScenario('gpu-managed-attached-only', (appData, profile) => {
      const layout = prepareAttachedClientDataDir({
        appDataDir: appData,
        profileDir: profile,
        region: 'global',
        platform: 'darwin',
        sameDirectoryCutover: true,
      });
      expect(layout).not.toBeNull();
      writeFileSync(
        path.join(layout!.root, GPU_RENDERING_POLICY_FILE),
        JSON.stringify({
          version: 1,
          disableHardwareAcceleration: true,
          reason: 'gpu-crash-loop',
          appVersion: '1.2.3',
          crashCount: 3,
          updatedAt: '2026-12-31T00:00:00.000Z',
        }),
      );
    });
    expect(result.appReady).toBe(true);
    expect(result.disableHwCalls).toBe(1);
    expect(result.disableHwCalledAfterReady).toBe(false);
    expect(result.gpuCalls).toHaveLength(1);
    expect(result.gpuCalls[0]?.appReady).toBe(false);
    expect(result.activePolicy).toEqual({
      hardwareAccelerationDisabled: true,
      fallbackReason: 'gpu-crash-loop',
      skiaGraphiteDisabled: false,
    });
  }, 15_000);

  it('disables SkiaGraphite before ready when neither directory has a policy and tolerates corrupt files', () => {
    const unset = runGpuScenario('gpu-managed-none', () => {});
    expect(unset.appReady).toBe(true);
    expect(unset.disableHwCalls).toBe(0);
    expect(unset.skiaDisabledBeforeReady).toBe(true);
    expect(unset.gpuCalls).toHaveLength(1);
    expect(unset.gpuCalls[0]?.appReady).toBe(false);
    expect(unset.activePolicy).toEqual({
      hardwareAccelerationDisabled: false,
      fallbackReason: null,
      skiaGraphiteDisabled: true,
    });

    const corrupt = runGpuScenario('gpu-managed-corrupt', (_appData, profile) => {
      writeFileSync(path.join(profile, GPU_RENDERING_POLICY_FILE), '{broken-json');
    });
    expect(corrupt.disableHwCalls).toBe(0);
    expect(corrupt.skiaDisabledBeforeReady).toBe(true);
    expect(corrupt.activePolicy).toEqual({
      hardwareAccelerationDisabled: false,
      fallbackReason: null,
      skiaGraphiteDisabled: true,
    });
  }, 15_000);

  it('keeps the legacy desktop on its own profile when the profile check is refused before any switch started', () => {
    const refused = runGpuScenario('gpu-managed-verify-failed', () => {}) as Record<string, unknown>;
    expect(refused.setPathCalls).toEqual([]);
    expect(refused.exitedVia).toBe('compile-cache');
    expect(refused.userData).toBe(refused.configuredBusinessUserDataDir);
  }, 15_000);

  it('preserves repairBackup=true single-dir behavior for non-managed packages', () => {
    const result = runGpuScenario('gpu-unmanaged', (_appData, profile) => {
      writeFileSync(
        path.join(profile, `${GPU_RENDERING_POLICY_FILE}.bak`),
        JSON.stringify({ version: 1, disableHardwareAcceleration: true, reason: 'user', updatedAt: '2026-12-31T00:00:00.000Z' }),
      );
    });
    expect(result.appReady).toBe(false);
    expect(result.disableHwCalls).toBe(1);
    expect(result.gpuCalls).toHaveLength(1);
    expect(result.gpuCalls[0]?.repairBackup).toBe(true);
    expect(result.gpuCalls[0]?.userDataDirs).toBeNull();
    expect(result.activePolicy).toEqual({
      hardwareAccelerationDisabled: true,
      fallbackReason: 'user',
      skiaGraphiteDisabled: false,
    });
  }, 15_000);

  it('disables hardware acceleration before ready for unattended service when policy is in service attached client dir', () => {
    const appData = realpathSync(mkdtempSync(path.join(tmpdir(), 'cindy-gpu-service-startup-')));
    const profile = path.join(appData, 'CindyGlobal');
    const serviceProfile = path.join(appData, 'CindyHost', 'global');
    mkdirSync(profile, { recursive: true });
    mkdirSync(serviceProfile, { recursive: true });
    const receipt = path.join(appData, 'receipt.json');
    try {
      const layout = prepareAttachedClientDataDir({
        appDataDir: appData,
        profileDir: serviceProfile,
        region: 'global',
        platform: 'darwin',
        sameDirectoryCutover: false,
        unattendedService: true,
      });
      expect(layout).not.toBeNull();
      writeFileSync(
        path.join(layout!.root, GPU_RENDERING_POLICY_FILE),
        JSON.stringify({ version: 1, disableHardwareAcceleration: true, reason: 'user', updatedAt: '2026-12-31T00:00:00.000Z' }),
      );
      const child = spawnSync(process.execPath, [
        '--require', localRequire.resolve('tsx/cjs'),
        path.join(__dirname, 'devKeychainStartup.fixture.cjs'), path.join(mainDir, 'index.ts'), profile, receipt, 'gpu-unattended-service',
      ], {
        encoding: 'utf8',
        env: {
          ...process.env,
          CINDY_TEST_SERVICE_PROFILE: serviceProfile,
          CINDY_HOST_API: '',
          CINDY_HOST_INSTANCE: '',
          XDT_USER_DATA_DIR: '',
          XDT_DISABLE_HARDWARE_ACCELERATION: '',
          XDT_ENABLE_SKIA_GRAPHITE: '',
        },
      });
      if (child.error) throw child.error;
      expect(child.status, child.stderr).toBe(0);
      const result = JSON.parse(readFileSync(receipt, 'utf8'));
      expect(result.appReady).toBe(true);
      expect(result.disableHwCalls).toBe(1);
      expect(result.disableHwCalledAfterReady).toBe(false);
      expect(result.gpuCalls).toHaveLength(1);
      expect(result.gpuCalls[0]?.appReady).toBe(false);
      expect(result.activePolicy).toEqual({
        hardwareAccelerationDisabled: true,
        fallbackReason: 'user',
        skiaGraphiteDisabled: false,
      });
      expect(result.setPathCalls.every((entry: { appReady: boolean }) => entry.appReady === false)).toBe(true);
      expect(result.userData).toBe(layout!.root);
      expect(result.configuredBusinessUserDataDir).toBe(serviceProfile);
      expect(result.acquiredBusinessDirs).toEqual([serviceProfile]);
      expect(result.relaunchCalls).toEqual([]);
    } finally {
      rmSync(appData, { recursive: true, force: true });
    }
  }, 15_000);

  it('binds attached client paths before ready without touching original profile after ready', () => {
    let expectedRoot = '';
    let expectedSession = '';
    let expectedProfile = '';
    const result = runGpuScenario('gpu-managed-primary-only', (appData, profile) => {
      expectedProfile = profile;
      const layout = prepareAttachedClientDataDir({
        appDataDir: appData,
        profileDir: profile,
        region: 'global',
        platform: 'darwin',
        sameDirectoryCutover: true,
      });
      expect(layout).not.toBeNull();
      expectedRoot = layout!.root;
      expectedSession = layout!.sessionDataDir;
    }) as Record<string, unknown>;
    const setPathCalls = result.setPathCalls as Array<{ key: string; dir: string; appReady: boolean }>;
    expect(setPathCalls.some(entry => entry.key === 'userData' && entry.dir === expectedRoot && entry.appReady === false)).toBe(true);
    expect(setPathCalls.some(entry => entry.key === 'sessionData' && entry.dir === expectedSession && entry.appReady === false)).toBe(true);
    expect(setPathCalls.every(entry => entry.appReady === false)).toBe(true);
    expect(result.userData).toBe(expectedRoot);
    expect(result.configuredBusinessUserDataDir).toBe(expectedProfile);
    expect(result.acquiredBusinessDirs).toEqual([expectedProfile]);
    expect(result.relaunchCalls).toEqual([]);
  }, 15_000);

  it('relaunches once when attached client path was not bound before ready and fails closed on second attempt', () => {
    const appData = realpathSync(mkdtempSync(path.join(tmpdir(), 'cindy-gpu-relaunch-')));
    const profile = path.join(appData, 'CindyGlobal');
    mkdirSync(profile, { recursive: true });
    const receipt1 = path.join(appData, 'receipt1.json');
    const receipt2 = path.join(appData, 'receipt2.json');
    try {
      const first = spawnSync(process.execPath, [
        '--require', localRequire.resolve('tsx/cjs'),
        path.join(__dirname, 'devKeychainStartup.fixture.cjs'), path.join(mainDir, 'index.ts'), profile, receipt1, 'gpu-relaunch-when-late-ready',
      ], {
        encoding: 'utf8',
        env: { ...process.env, CINDY_HOST_API: '', CINDY_HOST_INSTANCE: '', XDT_USER_DATA_DIR: '' },
      });
      if (first.error) throw first.error;
      expect(first.status, first.stderr).toBe(0);
      const firstRes = JSON.parse(readFileSync(receipt1, 'utf8'));
      expect(firstRes.exitedVia).toBe('app.exit');
      expect(firstRes.exitCode).toBe(0);
      expect(firstRes.relaunchCalls).toHaveLength(1);
      expect(firstRes.relaunchCalls[0].args).toContain(PRE_READY_RELAUNCH_ARG);

      const second = spawnSync(process.execPath, [
        '--require', localRequire.resolve('tsx/cjs'),
        path.join(__dirname, 'devKeychainStartup.fixture.cjs'), path.join(mainDir, 'index.ts'), profile, receipt2, 'gpu-relaunch-fail-closed-second-time',
      ], {
        encoding: 'utf8',
        env: {
          ...process.env,
          CINDY_TEST_EXTRA_ARGV: JSON.stringify([PRE_READY_RELAUNCH_ARG]),
          CINDY_HOST_API: '',
          CINDY_HOST_INSTANCE: '',
          XDT_USER_DATA_DIR: '',
        },
      });
      if (second.error) throw second.error;
      expect(second.status).toBe(1);
      expect(second.stderr).toContain('dialog-shown');
      expect(JSON.parse(readFileSync(receipt2, 'utf8'))).toMatchObject({ exitedVia: 'app.exit', exitCode: 1 });
    } finally {
      rmSync(appData, { recursive: true, force: true });
    }
  }, 15_000);

  it.each([
    { scenario: 'gpu-switch-off', expectedAppReady: false, expectedRepairBackup: true },
    { scenario: 'gpu-switch-on-not-cutover', expectedAppReady: true, expectedRepairBackup: false },
    { scenario: 'gpu-unmanaged', expectedAppReady: false, expectedRepairBackup: true },
  ])('keeps userData, singleton profile, and GPU policy intact for non-cutover case: $scenario', ({
    scenario, expectedAppReady, expectedRepairBackup,
  }) => {
    let expectedProfile = '';
    const result = runGpuScenario(scenario, (_appData, profile) => {
      expectedProfile = profile;
    }) as Record<string, unknown>;
    expect(result.appReady).toBe(expectedAppReady);
    expect(result.userData).toBe(expectedProfile);
    expect(result.configuredBusinessUserDataDir).toBe(expectedProfile);
    expect(result.acquiredBusinessDirs).toEqual([expectedProfile]);
    expect(result.setPathCalls).toEqual([]);
    expect(result.relaunchCalls).toEqual([]);
    const gpuCalls = result.gpuCalls as Array<{ appReady: boolean; repairBackup: boolean }>;
    expect(gpuCalls).toHaveLength(1);
    expect(gpuCalls[0]?.appReady).toBe(false);
    expect(gpuCalls[0]?.repairBackup).toBe(expectedRepairBackup);
    expect(result.skiaDisabledBeforeReady).toBe(true);
  }, 15_000);

  it('does not let unsealed Linux mid-cutover receipt bypass enterManagedDesktop or mask handover result', () => {
    const appData = realpathSync(mkdtempSync(path.join(tmpdir(), 'cindy-gpu-linux-mid-')));
    const profile = path.join(appData, 'CindyGlobal');
    const linuxReceiptDir = path.join(appData, 'CindyHost', '.profile-handover-global');
    mkdirSync(profile, { recursive: true });
    mkdirSync(linuxReceiptDir, { recursive: true });
    const receiptCoord = path.join(appData, 'receipt-coord.json');
    const receiptOffline = path.join(appData, 'receipt-offline.json');
    try {
      const coord = spawnSync(process.execPath, [
        '--require', localRequire.resolve('tsx/cjs'),
        path.join(__dirname, 'devKeychainStartup.fixture.cjs'), path.join(mainDir, 'index.ts'), profile, receiptCoord, 'gpu-linux-mid-cutover-coordinate',
      ], {
        encoding: 'utf8',
        env: { ...process.env, CINDY_HOST_API: '', CINDY_HOST_INSTANCE: '', XDT_USER_DATA_DIR: '' },
      });
      if (coord.error) throw coord.error;
      expect(coord.status, coord.stderr).toBe(0);
      const coordRes = JSON.parse(readFileSync(receiptCoord, 'utf8'));
      expect(coordRes.enterManagedCalls).toBe(1);
      expect(coordRes.dialogMessages).toEqual([]);

      const offline = spawnSync(process.execPath, [
        '--require', localRequire.resolve('tsx/cjs'),
        path.join(__dirname, 'devKeychainStartup.fixture.cjs'), path.join(mainDir, 'index.ts'), profile, receiptOffline, 'gpu-linux-mid-cutover-offline',
      ], {
        encoding: 'utf8',
        env: {
          ...process.env,
          CINDY_TEST_EXTRA_ARGV: JSON.stringify(['--profile-handover-result=OFFLINE']),
          CINDY_HOST_API: '',
          CINDY_HOST_INSTANCE: '',
          XDT_USER_DATA_DIR: '',
        },
      });
      if (offline.error) throw offline.error;
      expect(offline.status).toBe(1);
      expect(offline.stderr).toContain('[PH-OFFLINE]');
      expect(offline.stderr).not.toContain('[PH-REBOOT]');
    } finally {
      rmSync(appData, { recursive: true, force: true });
    }
  }, 15_000);

  it('strips pre-ready relaunch flags from process.argv on startup so later relaunches do not inherit them', () => {
    const appData = realpathSync(mkdtempSync(path.join(tmpdir(), 'cindy-gpu-strip-argv-')));
    const profile = path.join(appData, 'CindyGlobal');
    mkdirSync(profile, { recursive: true });
    const receipt = path.join(appData, 'receipt.json');
    try {
      prepareAttachedClientDataDir({
        appDataDir: appData,
        profileDir: profile,
        region: 'global',
        platform: 'darwin',
        sameDirectoryCutover: true,
      });
      const child = spawnSync(process.execPath, [
        '--require', localRequire.resolve('tsx/cjs'),
        path.join(__dirname, 'devKeychainStartup.fixture.cjs'), path.join(mainDir, 'index.ts'), profile, receipt, 'gpu-managed-primary-only',
      ], {
        encoding: 'utf8',
        env: {
          ...process.env,
          CINDY_TEST_EXTRA_ARGV: JSON.stringify([PRE_READY_RELAUNCH_ARG, FIRST_SERVICE_CONNECTION_RELAUNCH_ARG, '--keep-me']),
          CINDY_HOST_API: '',
          CINDY_HOST_INSTANCE: '',
          XDT_USER_DATA_DIR: '',
        },
      });
      if (child.error) throw child.error;
      expect(child.status, child.stderr).toBe(0);
      const res = JSON.parse(readFileSync(receipt, 'utf8'));
      expect(res.finalArgv).not.toContain(PRE_READY_RELAUNCH_ARG);
      expect(res.finalArgv).not.toContain(FIRST_SERVICE_CONNECTION_RELAUNCH_ARG);
      expect(res.finalArgv).toContain('--keep-me');
      expect(res.relaunchCalls).toEqual([]);
    } finally {
      rmSync(appData, { recursive: true, force: true });
    }
  }, 15_000);

  it('parks Electron in a temp dir when pre-ready copy throws EBUSY and shows error box on ENOSPC mkdir failure', () => {
    const appData = realpathSync(mkdtempSync(path.join(tmpdir(), 'cindy-gpu-park-')));
    const profile = path.join(appData, 'CindyGlobal');
    mkdirSync(profile, { recursive: true });
    const receiptEbusy = path.join(appData, 'receipt-ebusy.json');
    const receiptEnospc = path.join(appData, 'receipt-enospc.json');
    try {
      const ebusy = spawnSync(process.execPath, [
        '--require', localRequire.resolve('tsx/cjs'),
        path.join(__dirname, 'devKeychainStartup.fixture.cjs'), path.join(mainDir, 'index.ts'), profile, receiptEbusy, 'gpu-copy-ebusy-parks-temp',
      ], {
        encoding: 'utf8',
        env: { ...process.env, CINDY_HOST_API: '', CINDY_HOST_INSTANCE: '', XDT_USER_DATA_DIR: '' },
      });
      if (ebusy.error) throw ebusy.error;
      expect(ebusy.status, ebusy.stderr).toBe(0);
      const ebusyRes = JSON.parse(readFileSync(receiptEbusy, 'utf8'));
      expect(ebusyRes.userDataAtReady).not.toBe(profile);
      expect(String(ebusyRes.userDataAtReady)).toContain('cindy-pre-ready-park-');
      expect(ebusyRes.startupCopyCalls).toBe(1);
      expect(ebusyRes.relaunchCalls).toHaveLength(1);
      expect(ebusyRes.relaunchCalls[0].args).toContain(PRE_READY_RELAUNCH_ARG);

      const enospc = spawnSync(process.execPath, [
        '--require', localRequire.resolve('tsx/cjs'),
        path.join(__dirname, 'devKeychainStartup.fixture.cjs'), path.join(mainDir, 'index.ts'), profile, receiptEnospc, 'gpu-mkdir-enospc-prompt',
      ], {
        encoding: 'utf8',
        env: { ...process.env, CINDY_HOST_API: '', CINDY_HOST_INSTANCE: '', XDT_USER_DATA_DIR: '' },
      });
      if (enospc.error) throw enospc.error;
      expect(enospc.status).toBe(1);
      const enospcRes = JSON.parse(readFileSync(receiptEnospc, 'utf8'));
      expect(enospcRes.userDataAtReady).not.toBe(profile);
      expect(String(enospcRes.userDataAtReady)).toContain('cindy-pre-ready-park-');
      expect(enospcRes.dialogMessages).toContain('profileHandover.WINDOW_DATA_COPY_FAILED');
    } finally {
      rmSync(appData, { recursive: true, force: true });
    }
  }, 15_000);

  it('preserves the original logical symlink path string for business userDataDir while isolating Electron paths', () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'cindy-gpu-symlink-')));
    const appData = path.join(root, 'appData');
    const realTarget = path.join(root, 'external-profile');
    const linkProfile = path.join(appData, 'CindyGlobal');
    mkdirSync(appData, { recursive: true });
    mkdirSync(realTarget, { recursive: true });
    symlinkSync(realTarget, linkProfile, process.platform === 'win32' ? 'junction' : undefined);
    const receipt = path.join(root, 'receipt.json');
    try {
      const layout = prepareAttachedClientDataDir({
        appDataDir: appData,
        profileDir: linkProfile,
        region: 'global',
        platform: 'darwin',
        sameDirectoryCutover: true,
      });
      expect(layout).not.toBeNull();
      const child = spawnSync(process.execPath, [
        '--require', localRequire.resolve('tsx/cjs'),
        path.join(__dirname, 'devKeychainStartup.fixture.cjs'), path.join(mainDir, 'index.ts'), linkProfile, receipt, 'gpu-managed-primary-only',
      ], {
        encoding: 'utf8',
        env: { ...process.env, CINDY_HOST_API: '', CINDY_HOST_INSTANCE: '', XDT_USER_DATA_DIR: '' },
      });
      if (child.error) throw child.error;
      expect(child.status, child.stderr).toBe(0);
      const res = JSON.parse(readFileSync(receipt, 'utf8'));
      expect(res.userData).toBe(layout!.root);
      expect(res.configuredBusinessUserDataDir).toBe(linkProfile);
      expect(res.acquiredBusinessDirs).toEqual([linkProfile]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  it('avoids creating CindyClient before unattended service attach succeeds and preserves firstServiceConnection across pre-ready relaunch', () => {
    const appData = realpathSync(mkdtempSync(path.join(tmpdir(), 'cindy-gpu-first-svc-')));
    const profile = path.join(appData, 'CindyGlobal');
    const serviceProfile = path.join(appData, 'CindyHost', 'global');
    mkdirSync(profile, { recursive: true });
    mkdirSync(serviceProfile, { recursive: true });
    const receiptFail = path.join(appData, 'receipt-fail.json');
    const receiptFirst = path.join(appData, 'receipt-first.json');
    const receiptSecond = path.join(appData, 'receipt-second.json');
    try {
      const failed = spawnSync(process.execPath, [
        '--require', localRequire.resolve('tsx/cjs'),
        path.join(__dirname, 'devKeychainStartup.fixture.cjs'), path.join(mainDir, 'index.ts'), profile, receiptFail, 'gpu-unattended-service-first-fail',
      ], {
        encoding: 'utf8',
        env: {
          ...process.env,
          CINDY_TEST_SERVICE_PROFILE: serviceProfile,
          CINDY_HOST_API: '',
          CINDY_HOST_INSTANCE: '',
          XDT_USER_DATA_DIR: '',
        },
      });
      if (failed.error) throw failed.error;
      expect(failed.status).toBe(1);
      expect(failed.stderr).toContain('[PH-OFFLINE]');
      expect(existsSync(path.join(appData, 'CindyClient'))).toBe(false);

      const first = spawnSync(process.execPath, [
        '--require', localRequire.resolve('tsx/cjs'),
        path.join(__dirname, 'devKeychainStartup.fixture.cjs'), path.join(mainDir, 'index.ts'), profile, receiptFirst, 'gpu-unattended-service-first-success',
      ], {
        encoding: 'utf8',
        env: {
          ...process.env,
          CINDY_TEST_SERVICE_PROFILE: serviceProfile,
          CINDY_HOST_API: '',
          CINDY_HOST_INSTANCE: '',
          XDT_USER_DATA_DIR: '',
        },
      });
      if (first.error) throw first.error;
      expect(first.status, first.stderr).toBe(0);
      const firstRes = JSON.parse(readFileSync(receiptFirst, 'utf8'));
      expect(firstRes.exitedVia).toBe('app.exit');
      expect(firstRes.relaunchCalls).toHaveLength(1);
      expect(firstRes.relaunchCalls[0].args).toContain(PRE_READY_RELAUNCH_ARG);
      expect(firstRes.relaunchCalls[0].args).toContain(FIRST_SERVICE_CONNECTION_RELAUNCH_ARG);
      expect(String(firstRes.userDataAtReady)).toContain('cindy-pre-ready-park-');

      const second = spawnSync(process.execPath, [
        '--require', localRequire.resolve('tsx/cjs'),
        path.join(__dirname, 'devKeychainStartup.fixture.cjs'), path.join(mainDir, 'index.ts'), profile, receiptSecond, 'gpu-unattended-service-first-success',
      ], {
        encoding: 'utf8',
        env: {
          ...process.env,
          CINDY_TEST_SERVICE_PROFILE: serviceProfile,
          CINDY_TEST_EXTRA_ARGV: JSON.stringify([PRE_READY_RELAUNCH_ARG, FIRST_SERVICE_CONNECTION_RELAUNCH_ARG]),
          CINDY_HOST_API: '',
          CINDY_HOST_INSTANCE: '',
          XDT_USER_DATA_DIR: '',
        },
      });
      if (second.error) throw second.error;
      expect(second.status, second.stderr).toBe(0);
      const secondRes = JSON.parse(readFileSync(receiptSecond, 'utf8'));
      expect(secondRes.exitedVia).toBe('compile-cache');
      expect(secondRes.relaunchCalls).toEqual([]);
      expect(secondRes.finalArgv).not.toContain(PRE_READY_RELAUNCH_ARG);
      expect(secondRes.finalArgv).not.toContain(FIRST_SERVICE_CONNECTION_RELAUNCH_ARG);
      expect(secondRes.activeAttachedClientData?.firstServiceConnection).toBe(true);
    } finally {
      rmSync(appData, { recursive: true, force: true });
    }
  }, 20_000);

  it('fails closed if isHostProfileAdopted flips false after pre-ready binding, restores clobbered userData, and ignores stale attached GPU policy when unadopted', () => {
    const appData = realpathSync(mkdtempSync(path.join(tmpdir(), 'cindy-gpu-guards-')));
    const profile = path.join(appData, 'CindyGlobal');
    mkdirSync(profile, { recursive: true });
    const receiptFlip = path.join(appData, 'receipt-flip.json');
    const receiptClobber = path.join(appData, 'receipt-clobber.json');
    try {
      const layout = prepareAttachedClientDataDir({
        appDataDir: appData,
        profileDir: profile,
        region: 'global',
        platform: 'darwin',
        sameDirectoryCutover: true,
      });
      expect(layout).not.toBeNull();

      const flipped = spawnSync(process.execPath, [
        '--require', localRequire.resolve('tsx/cjs'),
        path.join(__dirname, 'devKeychainStartup.fixture.cjs'), path.join(mainDir, 'index.ts'), profile, receiptFlip, 'gpu-adopted-flip-fail-closed',
      ], {
        encoding: 'utf8',
        env: { ...process.env, CINDY_HOST_API: '', CINDY_HOST_INSTANCE: '', XDT_USER_DATA_DIR: '' },
      });
      if (flipped.error) throw flipped.error;
      expect(flipped.status).toBe(1);
      expect(flipped.stderr).toContain('[PH-VERIFY]');
      expect(JSON.parse(readFileSync(receiptFlip, 'utf8'))).toMatchObject({ exitedVia: 'app.exit', exitCode: 1 });

      const clobbered = spawnSync(process.execPath, [
        '--require', localRequire.resolve('tsx/cjs'),
        path.join(__dirname, 'devKeychainStartup.fixture.cjs'), path.join(mainDir, 'index.ts'), profile, receiptClobber, 'gpu-version-startup-clobber-restore',
      ], {
        encoding: 'utf8',
        env: { ...process.env, CINDY_HOST_API: '', CINDY_HOST_INSTANCE: '', XDT_USER_DATA_DIR: '' },
      });
      if (clobbered.error) throw clobbered.error;
      expect(clobbered.status, clobbered.stderr).toBe(0);
      const clobberRes = JSON.parse(readFileSync(receiptClobber, 'utf8'));
      expect(clobberRes.userData).toBe(layout!.root);
      expect(clobberRes.configuredBusinessUserDataDir).toBe(profile);

      const staleRes = runGpuScenario('gpu-switch-on-not-cutover', (staleAppData, staleProfile) => {
        const staleLayout = prepareAttachedClientDataDir({
          appDataDir: staleAppData,
          profileDir: staleProfile,
          region: 'global',
          platform: 'darwin',
          sameDirectoryCutover: true,
        });
        expect(staleLayout).not.toBeNull();
        writeFileSync(
          path.join(staleLayout!.root, GPU_RENDERING_POLICY_FILE),
          JSON.stringify({ version: 1, disableHardwareAcceleration: true, reason: 'user', updatedAt: '2026-12-31T00:00:00.000Z' }),
        );
      }) as Record<string, unknown>;
      expect(staleRes.disableHwCalls).toBe(0);
      expect(staleRes.skiaDisabledBeforeReady).toBe(true);
    } finally {
      rmSync(appData, { recursive: true, force: true });
    }
  }, 20_000);
});
