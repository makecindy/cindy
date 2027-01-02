import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { TEST_CDN_BASE_URL as CDN_EXTERNAL_BASE_URL } from '../../test/vitest/clientEndpointsFixture';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion';
import { ENDPOINT_MANIFEST_BASE_URL } from '../../shared/endpoints';
import type { DownloadOptions } from '../downloader/index';

const originalPlatform = process.platform;
const originalArch = process.arch;
let TEST_ROOT: string;
let TEST_USER_DATA: string;
let TEST_EXE: string;

const browserWindowGetAllWindows = vi.fn(() => []);
const ipcMainHandle = vi.fn();
const ipcMainOn = vi.fn();
const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
const ipcListeners = new Map<string, (...args: unknown[]) => unknown>();
const powerMonitorGetSystemIdleState = vi.fn(() => 'idle');
const powerMonitorGetSystemIdleTime = vi.fn(() => 600);
const powerMonitorOn = vi.fn();
const powerMonitorRemoveListener = vi.fn();
const appGetVersion = vi.fn(() => '0.0.64');
const appRelaunch = vi.fn();
const appQuit = vi.fn();
const appGetAppPath = vi.fn(() => path.join(TEST_ROOT, 'Cindy.app', 'Contents', 'Resources', 'app.asar'));
const appIsInApplicationsFolder = vi.fn(() => true);
const appGetPath = vi.fn((name: string) => {
  if (name === 'userData') return TEST_USER_DATA;
  if (name === 'exe') return TEST_EXE;
  return TEST_ROOT;
});
const fetchManifest = vi.fn();
const getBaseUrl = vi.fn(() => CDN_EXTERNAL_BASE_URL);
const isDev = vi.fn(() => false);
const syncWindowsVersionAfterUpdate = vi.fn(async () => undefined);
const download = vi.fn();
const requestResponse = vi.fn();
const readBetaReleaseSchema = vi.fn();
vi.mock('../downloader/http', () => ({ requestResponse }));
vi.mock('../betaReleaseMetadata', () => ({ readBetaReleaseSchema }));
const packageHasManagedHost = vi.fn(async (..._args: unknown[]) => true);
vi.mock('../updateHostPackage', () => ({ packageHasManagedHost }));
vi.mock('../updatePartsThread', async () => {
  const { composeUpdate, findChangedFiles } = await import('../updatePartsCore');
  type Thread = typeof import('../updatePartsThread');
  return {
    findChangedFilesInThread: (installedApp, files) => findChangedFiles(fs, installedApp, files),
    composeUpdateInThread: (input, fetchParts) => composeUpdate({ ...input, io: fs, fetchParts }),
    verifyHostReleaseInThread: async () => undefined,
  } satisfies Thread;
});
const runMacTool = vi.fn<(command: string, args: string[]) => string | void>();
const hotUpdateAgentBinary = vi.fn(async () => ({ ready: true, applied: true, changed: true }));
vi.mock('../agent-binaries/index.js', () => ({
  hotUpdate: hotUpdateAgentBinary,
  isManagedCliDisabled: () => false,
}));
type TestAutoUpdateSettings = {
  autoRelaunchOnIdle: boolean;
  autoUpdateWindow?: { startHour: number; durationHours: number } | null;
  scheduledRelaunch?: { hour: number; weekdays: number[] } | null;
};
const readAutoUpdateSettings = vi.fn<() => TestAutoUpdateSettings>(() => ({ autoRelaunchOnIdle: true }));
const writeAutoUpdateSettings = vi.fn((patch: Partial<TestAutoUpdateSettings>) => {
  readAutoUpdateSettings.mockReturnValue({ ...readAutoUpdateSettings(), ...patch });
});
const promptScheduledRelaunch = vi.fn<
  (options: { countdownMs: number; signal: AbortSignal }) => Promise<string>
>(async () => 'countdown-elapsed');
vi.mock('../updateScheduledRelaunchPrompt', () => ({
  promptScheduledRelaunch: (options: { countdownMs: number; signal: AbortSignal }) =>
    promptScheduledRelaunch(options),
}));
function macJobFile(args: string[], name: string): string {
  return path.join(path.dirname(args[2]), name);
}

const spawnProcess = vi.fn((command: string, args: string[]) => {
  const on = vi.fn();
  if (command === '/bin/launchctl') {
    if (args[0] === 'bootstrap') fs.writeFileSync(macJobFile(args, 'ready'), String(process.pid));
    on.mockImplementation((event: string, callback: (code: number) => void) => {
      if (event === 'close') queueMicrotask(() => callback(0));
    });
  }
  return { unref: vi.fn(), on };
});
type TestLinuxInstallation = { prefix: string; current: string; region: 'global' | 'cn' };
const findLinuxUserInstallation = vi.fn<() => TestLinuxInstallation | null>(() => null);
const recognizeLinuxUserInstallation = vi.fn<() => TestLinuxInstallation | null>(() => null);
const hasLinuxPkexec = vi.fn(() => true);
const isLinuxPkexecPreauthorized = vi.fn(() => false);
const checkDebianManagedInstallation = vi.fn<() =>
  | { status: 'managed' }
  | { status: 'not-managed' }
  | { status: 'error'; error: unknown }
>(() => ({ status: 'not-managed' }));
const missingLinuxUserInstallTools = vi.fn(() => [] as string[]);
vi.mock('../linuxInstallation', () => ({
  findLinuxUserInstallation, checkDebianManagedInstallation, missingLinuxUserInstallTools,
  recognizeLinuxUserInstallation, hasLinuxPkexec, isLinuxPkexecPreauthorized,
}));
const checkWindowsUpdaterPrerequisites = vi.fn<
  () => { satisfied: boolean; missingFiles: string[] }
>(() => ({
  satisfied: true,
  missingFiles: [],
}));
const stageBundledWindowsUpdaterRuntime = vi.fn<
  () => 'staged' | 'fallback-safe' | 'blocked'
>(() => 'staged');

const logInfo = vi.fn();
const logWarn = vi.fn();
const logError = vi.fn();
const logDebug = vi.fn();
const maskPath = vi.fn((value: string) => value);

vi.mock('electron', () => ({
  app: {
    getVersion: appGetVersion,
    getPath: appGetPath,
    relaunch: appRelaunch,
    quit: appQuit,
    getAppPath: appGetAppPath,
    isPackaged: true,
    isInApplicationsFolder: appIsInApplicationsFolder,
    moveToApplicationsFolder: vi.fn(),
  },
  BrowserWindow: {
    getAllWindows: browserWindowGetAllWindows,
  },
  ipcMain: {
    handle: ipcMainHandle,
    on: ipcMainOn,
  },
  powerMonitor: {
    getSystemIdleState: powerMonitorGetSystemIdleState,
    getSystemIdleTime: powerMonitorGetSystemIdleTime,
    on: powerMonitorOn,
    removeListener: powerMonitorRemoveListener,
  },
}));

vi.mock('../auto-update-settings-store', () => ({
  readAutoUpdateSettings,
  readAutoUpdateSettingsState: () => ({
    value: readAutoUpdateSettings(),
    isCustomized: true,
    customizedKeys: Object.keys(readAutoUpdateSettings()),
    defaults: { autoRelaunchOnIdle: false },
  }),
  isIdleAutoUpdateCustomized: (state: { customizedKeys: string[] }) =>
    state.customizedKeys.some((key) => key === 'autoRelaunchOnIdle' || key === 'autoUpdateWindow'),
  resetIdleAutoUpdateSettings: () => writeAutoUpdateSettings({ autoRelaunchOnIdle: false, autoUpdateWindow: null }),
  writeAutoRelaunchOnIdle: vi.fn(),
  writeAutoUpdateSettings: (patch: Partial<TestAutoUpdateSettings>) => writeAutoUpdateSettings(patch),
}));

const tryEnableUncustomizedBetaAtomic = vi.fn(async () => true);
const writeEnableBeta = vi.fn(async () => undefined);
const readUpdateChannelSettings = vi.fn(() => ({
  enableBeta: false,
  orgDefaultEnableBeta: false,
}));

const nativeArmManifests = new WeakSet<object>();
const runningTranslated = vi.fn(() => false);
vi.mock('../arm64Translation', () => ({ isRunningUnderArm64Translation: runningTranslated }));

vi.mock('../manifestService', () => ({
  fetchManifest,
  fetchAppUpdateManifest: (...args: unknown[]) => fetchManifest(...args),
  getAppUpdateTargetArch: (manifest: object) => (nativeArmManifests.has(manifest) ? 'arm64' : undefined),
  getBaseUrl,
  isDev,
  clearCachedManifest: vi.fn(),
}));

vi.mock('../updateChannelStore', () => ({
  readUpdateChannelSettings,
  readUpdateChannelSettingsState: () => ({
    value: readUpdateChannelSettings(),
    isCustomized: false,
    customizedKeys: [],
    defaults: { enableBeta: false, orgDefaultEnableBeta: false },
  }),
  resetUpdateChannelSettings: () => ({ enableBeta: false, orgDefaultEnableBeta: false }),
  writeEnableBeta,
  tryEnableUncustomizedBetaAtomic,
  isEnableBetaUserCustomized: () => false,
  isBetaChannelEnabled: () => readUpdateChannelSettings().enableBeta === true,
}));

vi.mock('../downloader/index', () => ({
  download,
  DownloadError: class DownloadError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  },
}));

const ghostNodeBrokerDestroyAll = vi.fn();
const freezeSessionActiveTurnMarkers = vi.fn();

vi.mock('../cindy-brain/index', () => ({
  getGhostNodeRuntimeBroker: () => ({ destroyAll: ghostNodeBrokerDestroyAll }),
}));

vi.mock('../localDb/sessionActiveTurn', () => ({
  freezeSessionActiveTurnMarkers,
}));

const handOffCompletedUnread = vi.fn();
vi.mock('../agent-island/completedUnreadHandoff.js', () => ({ handOffCompletedUnread }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const run = promisify(actual.execFile);
  return {
    ...actual,
    spawn: spawnProcess,
    execFile: Object.assign((...args: Parameters<typeof actual.execFile>) => actual.execFile(...args), {
      [promisify.custom]: async (command: string, args: string[], options: object) => {
        if (!/^\/usr\/bin\/(?:ditto|codesign|zipinfo|plutil)$/.test(command)) return run(command, args, options);
        return { stdout: runMacTool(command, args) ?? '', stderr: '' };
      },
    }),
  };
});

vi.mock('../windowsUpdaterPrerequisites', () => ({
  WINDOWS_UPDATER_RUNTIME_MISSING_ERROR_CODE: 'windows_vc_runtime_missing',
  WINDOWS_UPDATER_RUNTIME_FILES: ['vcruntime140.dll', 'vcruntime140_1.dll'],
  checkWindowsUpdaterPrerequisites,
  stageBundledWindowsUpdaterRuntime,
}));

vi.mock('../windowsInstallationVersion', async (importOriginal) => ({
  ...await importOriginal<typeof import('../windowsInstallationVersion')>(),
  syncWindowsVersionAfterUpdate,
}));

const guardTrustedAppRendererIpcOnEvent = vi.fn((..._args: unknown[]) => true);
const assertTrustedAppRendererEvent = vi.fn((..._args: unknown[]) => undefined);

vi.mock('../security/trustedAppRenderer', () => ({
  assertTrustedAppRendererEvent: (...args: unknown[]) => assertTrustedAppRendererEvent(...args),
  guardTrustedAppRendererIpcOnEvent: (...args: unknown[]) =>
    guardTrustedAppRendererIpcOnEvent(...args),
}));

type PiSubagentRunsModule = typeof import('@cindy/maker-core/pi-subagent-runs');
let actualPiSubagentRuns: PiSubagentRunsModule | null = null;
const acquirePiSubagentLaunchFenceSpy = vi.fn<PiSubagentRunsModule['acquirePiSubagentLaunchFence']>();
const hasActivePiSubagentRunsSyncSpy = vi.fn<PiSubagentRunsModule['hasActivePiSubagentRunsSync']>();
type ChildListener = (...args: unknown[]) => void;

const realSetTimeout = globalThis.setTimeout;
const realPerformanceNow = performance.now.bind(performance);
const REAL_POLL_MS = 10;

function trackChildListeners() {
  const listeners = new Map<string, ChildListener>();
  let testFinished = false;
  onTestFinished(() => { testFinished = true; });
  const on = vi.fn((event: string, listener: ChildListener) => { listeners.set(event, listener); });
  const registered = async (event: string, finished?: Promise<unknown>) => {
    let settled = false;
    void finished?.then(() => { settled = true; }, () => { settled = true; });
    const startedAt = realPerformanceNow();
    let advanced = 0;
    while (!listeners.has(event)) {
      if (settled) throw new Error(`the updater finished without registering its '${event}' listener`);
      if (testFinished) throw new Error(`the test ended before the updater registered its '${event}' listener`);
      // real-wait: lets the real file system and event loop progress while the fake clock follows real time
      await new Promise<void>((resolve) => { realSetTimeout(resolve, REAL_POLL_MS); });
      const elapsed = Math.floor(realPerformanceNow() - startedAt);
      await vi.advanceTimersByTimeAsync(elapsed - advanced);
      advanced = elapsed;
    }
  };
  return { listeners, on, registered };
}

const stopAllPiSubagentRunsForExitSpy = vi.fn<PiSubagentRunsModule['stopAllPiSubagentRunsForExit']>();

vi.mock('@cindy/maker-core/pi-subagent-runs', async (importOriginal) => {
  const actual = await importOriginal<PiSubagentRunsModule>();
  actualPiSubagentRuns = actual;
  acquirePiSubagentLaunchFenceSpy.mockImplementation(actual.acquirePiSubagentLaunchFence);
  hasActivePiSubagentRunsSyncSpy.mockImplementation(actual.hasActivePiSubagentRunsSync);
  stopAllPiSubagentRunsForExitSpy.mockImplementation(actual.stopAllPiSubagentRunsForExit);
  return {
    ...actual,
    acquirePiSubagentLaunchFence: (...args: Parameters<PiSubagentRunsModule['acquirePiSubagentLaunchFence']>) =>
      acquirePiSubagentLaunchFenceSpy(...args),
    hasActivePiSubagentRunsSync: (...args: Parameters<PiSubagentRunsModule['hasActivePiSubagentRunsSync']>) =>
      hasActivePiSubagentRunsSyncSpy(...args),
    stopAllPiSubagentRunsForExit: (...args: Parameters<PiSubagentRunsModule['stopAllPiSubagentRunsForExit']>) =>
      stopAllPiSubagentRunsForExitSpy(...args),
  };
});


vi.mock('../logger', () => ({
  createLogger: () => ({
    info: logInfo,
    warn: logWarn,
    error: logError,
    debug: logDebug,
  }),
  maskPath,
}));

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

function setArch(value: string): void {
  Object.defineProperty(process, 'arch', { value, configurable: true });
}

async function freshUpdateService(platform: NodeJS.Platform, arch: string = originalArch) {
  vi.resetModules();
  if (platform === 'darwin') {
    vi.spyOn(os, 'tmpdir').mockReturnValue(TEST_ROOT);
  }
  setPlatform(platform);
  setArch(arch);
  return import('../updateService');
}

await import('../updateService');

function resetUpdateServiceFixture() {
  if (TEST_ROOT) {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
  TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-maker-update-service-test-'));
  TEST_USER_DATA = path.join(TEST_ROOT, 'user-data');
  TEST_EXE = path.join(TEST_ROOT, 'app', 'xdt-maker.exe');
  fs.mkdirSync(TEST_USER_DATA, { recursive: true });
  fs.mkdirSync(path.dirname(TEST_EXE), { recursive: true });
}

beforeAll(() => {
  resetUpdateServiceFixture();
});
afterAll(() => {
  if (!TEST_ROOT) return;
  fs.rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});
beforeEach(() => {
  vi.useFakeTimers();
  ghostNodeBrokerDestroyAll.mockReset();
  freezeSessionActiveTurnMarkers.mockReset();
  syncWindowsVersionAfterUpdate.mockClear();
  browserWindowGetAllWindows.mockReset();
  browserWindowGetAllWindows.mockReturnValue([]);
  ipcHandlers.clear();
  ipcListeners.clear();
  ipcMainHandle.mockReset();
  ipcMainHandle.mockImplementation((channel: string, handler: (...args: unknown[]) => unknown) => {
    ipcHandlers.set(channel, handler);
  });
  ipcMainOn.mockReset();
  ipcMainOn.mockImplementation((channel: string, handler: (...args: unknown[]) => unknown) => {
    ipcListeners.set(channel, handler);
  });
  powerMonitorGetSystemIdleState.mockReset();
  powerMonitorGetSystemIdleState.mockReturnValue('idle');
  powerMonitorGetSystemIdleTime.mockReset();
  powerMonitorGetSystemIdleTime.mockReturnValue(600);
  powerMonitorOn.mockReset();
  powerMonitorRemoveListener.mockReset();
  appGetVersion.mockReset();
  appGetVersion.mockReturnValue('0.0.64');
  appRelaunch.mockReset();
  appQuit.mockReset();
  appIsInApplicationsFolder.mockReset();
  appIsInApplicationsFolder.mockReturnValue(true);
  appGetPath.mockReset();
  appGetPath.mockImplementation((name: string) => {
    if (name === 'userData') return TEST_USER_DATA;
    if (name === 'exe') return TEST_EXE;
    return TEST_ROOT;
  });
  fetchManifest.mockReset();
  runningTranslated.mockReset();
  runningTranslated.mockReturnValue(false);
  getBaseUrl.mockReset();
  getBaseUrl.mockReturnValue(CDN_EXTERNAL_BASE_URL);
  isDev.mockReset();
  isDev.mockReturnValue(false);
  download.mockReset();
  tryEnableUncustomizedBetaAtomic.mockReset();
  tryEnableUncustomizedBetaAtomic.mockResolvedValue(true);
  writeEnableBeta.mockReset();
  writeEnableBeta.mockResolvedValue(undefined);
  readUpdateChannelSettings.mockReset();
  readUpdateChannelSettings.mockReturnValue({
    enableBeta: false,
    orgDefaultEnableBeta: false,
  });
  readAutoUpdateSettings.mockReset();
  readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: true });
  writeAutoUpdateSettings.mockClear();
  promptScheduledRelaunch.mockReset();
  promptScheduledRelaunch.mockResolvedValue('countdown-elapsed');
  assertTrustedAppRendererEvent.mockReset();
  spawnProcess.mockClear();
  findLinuxUserInstallation.mockReset();
  findLinuxUserInstallation.mockReturnValue(null);
  recognizeLinuxUserInstallation.mockReset();
  recognizeLinuxUserInstallation.mockReturnValue(null);
  hasLinuxPkexec.mockReset();
  hasLinuxPkexec.mockReturnValue(true);
  isLinuxPkexecPreauthorized.mockReset();
  isLinuxPkexecPreauthorized.mockReturnValue(false);
  checkDebianManagedInstallation.mockReset();
  checkDebianManagedInstallation.mockReturnValue({ status: 'not-managed' });
  missingLinuxUserInstallTools.mockReset();
  missingLinuxUserInstallTools.mockReturnValue([]);
  checkWindowsUpdaterPrerequisites.mockReset();
  checkWindowsUpdaterPrerequisites.mockReturnValue({
    satisfied: true,
    missingFiles: [],
  });
  stageBundledWindowsUpdaterRuntime.mockReset();
  stageBundledWindowsUpdaterRuntime.mockReturnValue('staged');
  logInfo.mockReset();
  logWarn.mockReset();
  logError.mockReset();
  logDebug.mockReset();
  maskPath.mockClear();
  acquirePiSubagentLaunchFenceSpy.mockReset();
  hasActivePiSubagentRunsSyncSpy.mockReset();
  stopAllPiSubagentRunsForExitSpy.mockReset();
  if (actualPiSubagentRuns) {
    acquirePiSubagentLaunchFenceSpy.mockImplementation(actualPiSubagentRuns.acquirePiSubagentLaunchFence);
    hasActivePiSubagentRunsSyncSpy.mockImplementation(actualPiSubagentRuns.hasActivePiSubagentRunsSync);
    stopAllPiSubagentRunsForExitSpy.mockImplementation(actualPiSubagentRuns.stopAllPiSubagentRunsForExit);
  }
  resetUpdateServiceFixture();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  if (vi.isMockFunction(os.tmpdir)) vi.mocked(os.tmpdir).mockRestore();
  setPlatform(originalPlatform);
  setArch(originalArch);
});

describe.sequential('updateService', () => {
describe('explicit Beta recovery to the official release', () => {
  const payload = 'verified release';
  const sha256 = createHash('sha256').update(payload).digest('hex');
  const version = '0.0.63';
  const schema = 12;
  const beforeInstall = vi.fn(async () => undefined);
  const releaseFence = vi.fn(async () => undefined);
  const resourcesDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');

  function manifest() {
    const key = `${process.platform}-${process.arch}`;
    const arch = process.platform === 'darwin' ? `-${process.arch}` : '';
    const asset = { size: payload.length, sha256 };
    return { app: {
      version,
      hotfix: { ...asset, file: `hotfix/${key}/cindy-${version}${arch}-hotfix.zip` },
      installer: { ...asset, file: `app/${key}/cindy-${version}-amd64.deb` },
    } };
  }

  function mockUpdaterEvent(event: 'spawn' | 'error') {
    spawnProcess.mockImplementationOnce(() => ({
      unref: vi.fn(),
      on: vi.fn((name: string, listener: () => void) => {
        if (name === event) queueMicrotask(listener);
      }),
    }));
  }

  beforeEach(() => {
    vi.spyOn(os, 'tmpdir').mockReturnValue(TEST_ROOT);
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    Object.defineProperty(process, 'resourcesPath', { value: TEST_ROOT, configurable: true });
    fs.writeFileSync(path.join(TEST_ROOT, 'cindy-updater.exe'), 'updater');
    readUpdateChannelSettings.mockReturnValue({ enableBeta: true, orgDefaultEnableBeta: false });
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
    checkDebianManagedInstallation.mockReturnValue({ status: 'managed' });
    requestResponse.mockReset().mockImplementation(async () => Response.json(manifest()));
    readBetaReleaseSchema.mockReset().mockResolvedValue(schema);
    beforeInstall.mockReset().mockResolvedValue(undefined);
    releaseFence.mockClear();
    acquirePiSubagentLaunchFenceSpy.mockResolvedValue(releaseFence);
    hasActivePiSubagentRunsSyncSpy.mockReturnValue(false);
    stopAllPiSubagentRunsForExitSpy.mockResolvedValue(true);
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.writeFileSync(targetPath, payload);
      return { path: targetPath, size: payload.length, sha256 };
    });
  });
  afterEach(() => {
    vi.mocked(os.tmpdir).mockRestore();
    vi.mocked(process.exit).mockRestore();
    if (resourcesDescriptor) Object.defineProperty(process, 'resourcesPath', resourcesDescriptor);
    else Reflect.deleteProperty(process, 'resourcesPath');
  });

  it.each(['win32', 'darwin', 'linux'] as const)(
    'pins the %s release before service startup and hands it off only after consent',
    async (platform) => {
      const service = await freshUpdateService(platform, 'x64');
      runningTranslated.mockReturnValue(true);
      await expect(service.prepareBetaRelease()).resolves.toEqual({ version, schema });
      expect(requestResponse.mock.calls[0][0]).toBe(`${ENDPOINT_MANIFEST_BASE_URL}/manifest-${platform}-x64.json?t=${Date.now()}`);
      const targetPath = path.join(TEST_USER_DATA, 'updates', 'beta-release', platform === 'linux' ? 'installer.deb' : 'hotfix.zip');
      const asset = platform === 'linux' ? manifest().app.installer : manifest().app.hotfix;
      expect(download).toHaveBeenCalledWith(expect.objectContaining({
        url: `${ENDPOINT_MANIFEST_BASE_URL}/${asset.file}`, targetPath, sha256,
        expectedSize: payload.length, maxBytes: payload.length, redirect: 'error',
      }));
      expect(readBetaReleaseSchema).toHaveBeenCalledWith(targetPath, platform);
      expect(readBetaReleaseSchema.mock.invocationCallOrder[0]).toBeGreaterThan(download.mock.invocationCallOrder[0]);
      expect(service.getUpdateStatus()).toBe('idle');
      expect(spawnProcess).not.toHaveBeenCalled();
      if (platform !== 'darwin') mockUpdaterEvent('spawn');
      await service.installBetaRelease(version, schema, beforeInstall);
      expect(requestResponse).toHaveBeenCalledTimes(2);
      expect(fetchManifest).not.toHaveBeenCalled();
      expect(getBaseUrl).not.toHaveBeenCalled();
      expect(download).toHaveBeenCalledOnce();
      expect(beforeInstall).toHaveBeenCalledOnce();
      expect(spawnProcess).toHaveBeenCalledOnce();
      expect(spawnProcess.mock.invocationCallOrder[0]).toBeGreaterThan(beforeInstall.mock.invocationCallOrder[0]);
      const [, args] = spawnProcess.mock.calls[0] as unknown as [string, string[]];
      if (platform === 'win32') expect(args).toContain(targetPath);
      if (platform === 'darwin') {
        expect(fs.readFileSync(macJobFile(args, 'update.sh'), 'utf8')).toContain(targetPath);
        expect(fs.existsSync(macJobFile(args, 'commit'))).toBe(true);
      }
      if (platform === 'linux') {
        expect(args[1]).toContain(targetPath);
        expect(args[1]).toContain(sha256);
      }
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(false);
      expect(process.exit).toHaveBeenCalledWith(0);
    },
  );

  it('refuses missing or changed package metadata and an altered release after confirmation', async () => {
    const service = await freshUpdateService('darwin', 'arm64');
    await expect(service.installBetaRelease(version, schema, beforeInstall)).rejects.toThrow('release_target_changed');
    readBetaReleaseSchema.mockRejectedValueOnce(new Error('missing metadata'));
    await expect(service.prepareBetaRelease()).rejects.toThrow('missing metadata');
    await expect(service.installBetaRelease(version, schema, beforeInstall)).rejects.toThrow('release_target_changed');
    await service.prepareBetaRelease();
    await expect(service.installBetaRelease('1.0.0', schema, beforeInstall)).rejects.toThrow('release_target_changed');
    await expect(service.installBetaRelease(version, schema + 1, beforeInstall)).rejects.toThrow('release_target_changed');
    const changed = manifest();
    changed.app.hotfix.sha256 = 'ab'.repeat(32);
    requestResponse.mockResolvedValueOnce(Response.json(changed));
    await expect(service.installBetaRelease(version, schema, beforeInstall)).rejects.toThrow('release_target_changed');
    fs.writeFileSync(download.mock.calls[1][0].targetPath, 'x'.repeat(payload.length));
    await expect(service.installBetaRelease(version, schema, beforeInstall)).rejects.toThrow('release_checksum_failed');
    expect(beforeInstall).not.toHaveBeenCalled();
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it('refuses redirects, prereleases, URLs, mismatched architectures, invalid hashes and download failures', async () => {
    const service = await freshUpdateService('darwin', 'x64');
    const { app } = manifest();
    requestResponse.mockResolvedValueOnce(new Response(null, { status: 302 }));
    await expect(service.prepareBetaRelease()).rejects.toThrow('release_manifest_unavailable');
    for (const invalid of [
      { ...app, version: '0.0.63-beta' },
      { ...app, hotfix: { ...app.hotfix, file: 'https://untrusted.invalid/app.zip' } },
      { ...app, hotfix: { ...app.hotfix, file: app.hotfix.file.replace('darwin-x64', 'darwin-arm64') } },
      { ...app, hotfix: { ...app.hotfix, sha256: '1234' } },
      { ...app, hotfix: { ...app.hotfix, size: 0 } },
    ]) {
      requestResponse.mockResolvedValueOnce(Response.json({ app: invalid }));
      await expect(service.prepareBetaRelease()).rejects.toThrow(/release_(version|asset)_invalid/);
    }
    expect(download).not.toHaveBeenCalled();
    download.mockRejectedValueOnce(new Error('checksum'));
    await expect(service.prepareBetaRelease()).rejects.toThrow('checksum');
    expect(readBetaReleaseSchema).not.toHaveBeenCalled();
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it('excludes all normal update entry points and keeps their staged patch on a cancelled recovery', async () => {
    const service = await freshUpdateService('darwin', 'x64');
    service.initUpdateService();
    try {
      await expect(service.checkForUpdate(updateManifest())).resolves.toBe('ready');
      const info = path.join(TEST_USER_DATA, 'updates', 'patch-info.json');
      const original = fs.readFileSync(info, 'utf8');
      let finishRequest!: (response: Response) => void;
      requestResponse.mockImplementationOnce(() => new Promise(resolve => { finishRequest = resolve; }));
      const pending = service.prepareBetaRelease();
      await expect(service.prepareBetaRelease()).rejects.toThrow('update_busy');
      expect(await service.checkForUpdate(updateManifest('0.0.66'))).toBe('idle');
      expect(await ipcHandlers.get('update-check-now')?.()).toEqual({ result: 'ready' });
      expect(await ipcHandlers.get('update-check-startup')?.()).toMatchObject({ hasUpdate: false });
      finishRequest(Response.json(manifest()));
      await pending;
      await expect(service.installBetaRelease(version, schema, async () => {
        ipcListeners.get('update-relaunch')?.({}, 'dark');
        expect(await ipcHandlers.get('update-relaunch-auto')?.({}, 'dark')).toMatchObject({ accepted: false });
        await expect(service.installBetaRelease(version, schema, beforeInstall)).rejects.toThrow('update_busy');
        throw new Error('marker_failed');
      })).rejects.toThrow('marker_failed');
      expect(service.isUpdateRelaunchImminent()).toBe(false);
      expect(releaseFence).toHaveBeenCalledOnce();
      expect(fs.readFileSync(info, 'utf8')).toBe(original);
      expect(service.getUpdateStatus()).toBe('ready');
      expect(spawnProcess).not.toHaveBeenCalled();
      expect(process.exit).not.toHaveBeenCalled();
    } finally {
      service.stopUpdateService();
    }
  });

  it('checks activity before and after fencing and aborts before handoff on a failed busy probe', async () => {
    const service = await freshUpdateService('win32', 'x64');
    await service.prepareBetaRelease();
    const busy = vi.fn(async () => false).mockRejectedValueOnce(new Error('unavailable'));
    service.setUpdateAutoRelaunchBusyProbe(busy);
    await vi.advanceTimersByTimeAsync(0);
    await expect(service.installBetaRelease(version, schema, beforeInstall)).rejects.toThrow('update_busy');
    expect(acquirePiSubagentLaunchFenceSpy).not.toHaveBeenCalled();
    hasActivePiSubagentRunsSyncSpy.mockReturnValueOnce(true);
    await expect(service.installBetaRelease(version, schema, beforeInstall)).rejects.toThrow('update_busy');
    expect(stopAllPiSubagentRunsForExitSpy).not.toHaveBeenCalled();
    busy.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await expect(service.installBetaRelease(version, schema, beforeInstall)).rejects.toThrow('update_busy');
    expect(beforeInstall).not.toHaveBeenCalled();
    stageBundledWindowsUpdaterRuntime.mockReturnValueOnce('blocked');
    await expect(service.installBetaRelease(version, schema, beforeInstall)).rejects.toThrow('runtime_missing');
    expect(beforeInstall).not.toHaveBeenCalled();
    expect(spawnProcess).not.toHaveBeenCalled();
    expect(releaseFence).toHaveBeenCalledTimes(3);
  });

  it('propagates asynchronous spawn errors and clears the Linux lock and launch fence', async () => {
    const service = await freshUpdateService('linux', 'x64');
    await service.prepareBetaRelease();
    const dir = path.join(TEST_USER_DATA, 'updates');
    const patch = path.join(dir, 'beta.deb');
    const info = path.join(dir, 'patch-info.json');
    fs.writeFileSync(patch, 'previous');
    fs.writeFileSync(info, JSON.stringify({ fileName: 'beta.deb', version: '0.0.65', enableBeta: true }));
    mockUpdaterEvent('error');
    await expect(service.installBetaRelease(version, schema, beforeInstall)).rejects.toThrow('updater_spawn_failed');
    expect(beforeInstall).toHaveBeenCalledOnce();
    expect(process.exit).not.toHaveBeenCalled();
    expect(service.isUpdateRelaunchImminent()).toBe(false);
    expect(fs.existsSync(service.getUpdateLockPath())).toBe(false);
    expect(releaseFence).toHaveBeenCalledOnce();
    expect(fs.existsSync(info)).toBe(true);
    expect(fs.readFileSync(patch, 'utf8')).toBe('previous');
    mockUpdaterEvent('spawn');
    freezeSessionActiveTurnMarkers.mockImplementationOnce(() => {
      expect(fs.existsSync(info)).toBe(false);
      expect(fs.existsSync(patch)).toBe(false);
      expect(fs.readFileSync(path.join(dir, 'beta-release', 'installer.deb'), 'utf8')).toBe(payload);
    });
    await service.installBetaRelease(version, schema, beforeInstall);
    expect(freezeSessionActiveTurnMarkers).toHaveBeenCalledOnce();
  });

  it('allows recovery after switching Beta off in this session but rejects an ordinary stable start', async () => {
    const service = await freshUpdateService('darwin', 'arm64');
    service.initUpdateService();
    try {
      let finishWrite!: () => void;
      writeEnableBeta.mockImplementationOnce(() => new Promise<undefined>(resolve => {
        finishWrite = () => {
          readUpdateChannelSettings.mockReturnValue({ enableBeta: false, orgDefaultEnableBeta: false });
          resolve(undefined);
        };
      }));
      const switching = ipcHandlers.get('update-channel-settings-set')?.({}, { enableBeta: false });
      expect(writeEnableBeta).toHaveBeenCalledWith(false);
      await expect(service.prepareBetaRelease()).rejects.toThrow('update_busy');
      expect(download).not.toHaveBeenCalled();
      finishWrite();
      await expect(switching).resolves.toMatchObject({ enableBeta: false });
      await expect(service.prepareBetaRelease()).resolves.toEqual({ version, schema });
      await service.installBetaRelease(version, schema, beforeInstall);
      expect(beforeInstall).toHaveBeenCalledOnce();
      expect(spawnProcess).toHaveBeenCalledOnce();
    } finally {
      service.stopUpdateService();
    }
    const stable = await freshUpdateService('darwin', 'arm64');
    await expect(stable.prepareBetaRelease()).rejects.toThrow('release_unsupported');
    expect(download).toHaveBeenCalledOnce();
  });
});

describe('installation version repair scope', () => {
  it.each(['darwin', 'linux'] as const)('does not add metadata work to %s startup', async (platform) => {
    const service = await freshUpdateService(platform);
    service.initUpdateService();
    expect(syncWindowsVersionAfterUpdate).not.toHaveBeenCalled();
    service.stopUpdateService();
  });

  it('does not touch Windows development installations', async () => {
    const service = await freshUpdateService('win32');
    isDev.mockReturnValue(true);
    service.initUpdateService();
    expect(syncWindowsVersionAfterUpdate).not.toHaveBeenCalled();
    service.stopUpdateService();
  });

  it('checks only the current Windows install and its existing update receipt', async () => {
    const service = await freshUpdateService('win32');
    service.initUpdateService();
    expect(syncWindowsVersionAfterUpdate).toHaveBeenCalledOnce();
    expect(syncWindowsVersionAfterUpdate).toHaveBeenCalledWith(expect.objectContaining({
      platform: 'win32', packaged: true, version: appGetVersion(), exePath: TEST_EXE,
      patchInfoPath: path.join(TEST_USER_DATA, 'updates', 'patch-info.json'),
    }));
    service.stopUpdateService();
  });
});

describe('agent-facing managed app update check', () => {
  it('checks version metadata without staging a patch or arming auto-relaunch', async () => {
    fetchManifest.mockResolvedValueOnce(updateManifest()).mockResolvedValue(updateManifest('0.0.64'));
    const service = await freshUpdateService('darwin');
    try {
      service.initUpdateService();
      expect(await service.checkAppUpdateForAgent()).toMatchObject({
        status: 'available', currentVersion: '0.0.64', targetVersion: '0.0.65',
      });
      expect(download).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(65_000);
      expect(download).not.toHaveBeenCalled();
      expect(spawnProcess).not.toHaveBeenCalled();
      expect(appQuit).not.toHaveBeenCalled();
    } finally {
      service.stopUpdateService();
    }
  });

  it('reports an already staged update while offline or when the manifest changes', async () => {
    fetchManifest.mockResolvedValue(updateManifest());
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, 'update');
      return { path: targetPath, size: 123 };
    });
    const service = await freshUpdateService('darwin');
    try {
      expect(await service.checkForUpdate()).toBe('ready');
      expect(download).toHaveBeenCalledTimes(1);
      fetchManifest.mockResolvedValueOnce(null).mockResolvedValue(updateManifest('0.0.64'));
      for (let i = 0; i < 2; i += 1) {
        expect(await service.checkAppUpdateForAgent()).toMatchObject({
          status: 'ready', currentVersion: '0.0.64', targetVersion: '0.0.65',
        });
      }
      expect(fetchManifest).toHaveBeenCalledTimes(1);
      expect(download).toHaveBeenCalledTimes(1);
      expect(spawnProcess).not.toHaveBeenCalled();
      expect(appQuit).not.toHaveBeenCalled();
    } finally {
      service.stopUpdateService();
    }
  });

  it('rejects a translocated macOS app without staging a patch', async () => {
    fetchManifest.mockResolvedValue(updateManifest());
    const service = await freshUpdateService('darwin');
    expect(await service.checkAppUpdateForAgent()).toMatchObject({ status: 'available' });
    appIsInApplicationsFolder.mockReturnValue(false);
    expect(await service.checkAppUpdateForAgent()).toMatchObject({ status: 'unsupported' });
    expect(download).not.toHaveBeenCalled();
    service.stopUpdateService();
  });

  it('reports an unsupported Linux installation before fetching an update', async () => {
    const service = await freshUpdateService('linux');
    expect(await service.checkAppUpdateForAgent()).toMatchObject({ status: 'unsupported' });
    expect(fetchManifest).not.toHaveBeenCalled();
    checkDebianManagedInstallation.mockReturnValue({ status: 'managed' });
    expect(await service.checkAppUpdateForAgent()).not.toMatchObject({ status: 'unsupported' });
    service.stopUpdateService();
  });

  it('reports missing Windows updater prerequisites before fetching an update', async () => {
    const service = await freshUpdateService('win32');
    checkWindowsUpdaterPrerequisites.mockReturnValue({ satisfied: false, missingFiles: ['vcruntime140.dll'] });
    expect(await service.checkAppUpdateForAgent()).toMatchObject({ status: 'unsupported' });
    expect(fetchManifest).not.toHaveBeenCalled();
    service.stopUpdateService();
  });

  it('reports an unsupported development build and an up-to-date release', async () => {
    const service = await freshUpdateService('darwin');
    isDev.mockReturnValue(true);
    expect(await service.checkAppUpdateForAgent()).toMatchObject({ status: 'unsupported' });
    isDev.mockReturnValue(false);
    fetchManifest.mockResolvedValue(updateManifest('0.0.64'));
    expect(await service.checkAppUpdateForAgent()).toMatchObject({ status: 'no_installable_update' });
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it('checks beyond a staged version when the remote channel requests a fresh result', async () => {
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, 'update');
      return { path: targetPath, size: 123 };
    });
    const service = await freshUpdateService('darwin');
    expect(await service.checkForUpdate(updateManifest('0.0.65'))).toBe('ready');
    fetchManifest.mockResolvedValueOnce(updateManifest('0.0.66'));
    expect(await service.checkAppUpdateForAgent({ refreshChannel: true })).toMatchObject({
      status: 'available', currentVersion: '0.0.64', targetVersion: '0.0.66', channelChecked: true,
    });
    fetchManifest.mockResolvedValueOnce(null);
    expect(await service.checkAppUpdateForAgent({ refreshChannel: true })).toMatchObject({ status: 'manifest_failed' });
    expect(download).toHaveBeenCalledOnce();
  });

  it('returns manual_download and rejects remote install when a same-version staged hotfix is withdrawn from the manifest', async () => {
    const { createPeerAppUpdateHandler } = await import('../device-link/peerAppUpdate');
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, 'update');
      return { path: targetPath, size: 123 };
    });
    const service = await freshUpdateService('darwin');
    const withdrawnManifest = { ...updateManifest('0.0.65'), app: { version: '0.0.65' } };
    const handler = createPeerAppUpdateHandler({
      platform: 'darwin',
      appVersion: () => '0.0.64',
      check: (options) => service.checkAppUpdateForAgent(options),
      apply: (options) => service.applyConfirmedAppUpdateForAgent(options),
      isBusy: async () => false,
      captureScope: () => () => true,
      now: () => Date.now(),
      log: { info: vi.fn(), warn: vi.fn() },
    });
    try {
      expect(await service.checkForUpdate(updateManifest('0.0.65'))).toBe('ready');
      fetchManifest.mockResolvedValue(withdrawnManifest);

      const refreshed = await service.checkAppUpdateForAgent({ refreshChannel: true });
      expect(refreshed).toEqual({
        status: 'manual_download',
        currentVersion: '0.0.64',
        targetVersion: '0.0.65',
      });
      await expect(handler.handle({ action: 'status', forceRefresh: true }, 'ctrl-1', 'iPhone'))
        .resolves.toMatchObject({ state: 'failed', errorCode: 'manual_download', currentVersion: '0.0.64' });
      await expect(handler.handle({ action: 'install', expectedVersion: '0.0.65' }, 'ctrl-1', 'iPhone'))
        .rejects.toThrow('[PEER_APP_UPDATE_UNAVAILABLE]');
      const beforeRelaunch = vi.fn(async () => true);
      await expect(
        service.applyConfirmedAppUpdateForAgent({ expectedVersion: '0.0.65', beforeRelaunch }),
      ).resolves.toMatchObject({ status: 'failed', errorCode: 'manual_download' });
      expect(beforeRelaunch).not.toHaveBeenCalled();
      expect(spawnProcess).not.toHaveBeenCalled();
    } finally {
      handler.dispose();
      service.stopUpdateService();
    }
  });

  it('does not discard a concurrently downloading or newly staged patch when a stale refreshChannel manifest arrives late', async () => {
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
    let finishSupersedeDownload!: () => void;
    download.mockImplementation(({ targetPath }: { targetPath: string }) => {
      const write = () => {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, 'update');
        return { path: targetPath, size: 123 };
      };
      if (download.mock.calls.length === 2) {
        return new Promise((resolve) => {
          finishSupersedeDownload = () => resolve(write());
        });
      }
      return Promise.resolve(write());
    });
    const service = await freshUpdateService('darwin');
    const withdrawnManifest = { ...updateManifest('0.0.65'), app: { version: '0.0.65' } };
    try {
      expect(await service.checkForUpdate(updateManifest('0.0.65'))).toBe('ready');

      let resolveStaleDuringDownload!: (manifest: unknown) => void;
      fetchManifest.mockImplementationOnce(() => new Promise((resolve) => {
        resolveStaleDuringDownload = resolve;
      }));
      const staleDuringDownload = service.checkAppUpdateForAgent({ refreshChannel: true });
      await vi.waitFor(() => { expect(resolveStaleDuringDownload).toBeTypeOf('function'); });

      const supersedeCheck = service.checkForUpdate(updateManifest('0.0.66'));
      await vi.waitFor(() => { expect(download).toHaveBeenCalledTimes(2); });

      resolveStaleDuringDownload(withdrawnManifest);
      await expect(staleDuringDownload).resolves.toEqual({
        status: 'manual_download',
        currentVersion: '0.0.64',
        targetVersion: '0.0.65',
      });
      expect(service.getUpdateStatus()).toBe('superseding');
      await expect(service.checkAppUpdateForAgent()).resolves.toMatchObject({
        status: 'downloading',
        targetVersion: '0.0.66',
      });

      finishSupersedeDownload();
      expect(await supersedeCheck).toBe('ready');

      let resolveStaleAfterStage!: (manifest: unknown) => void;
      fetchManifest.mockImplementationOnce(() => new Promise((resolve) => {
        resolveStaleAfterStage = resolve;
      }));
      const staleAfterStage = service.checkAppUpdateForAgent({ refreshChannel: true });
      await vi.waitFor(() => { expect(resolveStaleAfterStage).toBeTypeOf('function'); });

      expect(await service.checkForUpdate(updateManifest('0.0.67'))).toBe('ready');

      resolveStaleAfterStage(updateManifest('0.0.64'));
      await expect(staleAfterStage).resolves.toMatchObject({
        status: 'no_installable_update',
        currentVersion: '0.0.64',
      });
      expect(service.getUpdateStatus()).toBe('ready');
      const info = JSON.parse(fs.readFileSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'), 'utf8'));
      expect(info.version).toBe('0.0.67');
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', info.fileName))).toBe(true);
      await expect(service.checkAppUpdateForAgent()).resolves.toMatchObject({
        status: 'ready',
        targetVersion: '0.0.67',
      });
    } finally {
      service.stopUpdateService();
    }
  });

  it('refuses direct applyConfirmedAppUpdateForAgent when a staged same-version hotfix was withdrawn from the manifest', async () => {
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, 'update');
      return { path: targetPath, size: 123 };
    });
    const service = await freshUpdateService('darwin');
    const beforeRelaunch = vi.fn(async () => true);
    try {
      expect(await service.checkForUpdate(updateManifest('0.0.65'))).toBe('ready');
      fetchManifest.mockResolvedValue({ ...updateManifest('0.0.65'), app: { version: '0.0.65' } });

      await expect(
        service.applyConfirmedAppUpdateForAgent({ expectedVersion: '0.0.65', beforeRelaunch }),
      ).resolves.toMatchObject({ status: 'failed', errorCode: 'manual_download' });
      expect(beforeRelaunch).not.toHaveBeenCalled();
      expect(spawnProcess).not.toHaveBeenCalled();
    } finally {
      service.stopUpdateService();
    }
  });

  it('does not overwrite or launch an older confirmed version when a newer update finishes staging while apply awaits a stale manifest', async () => {
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, `payload:${path.basename(targetPath)}`);
      return { path: targetPath, size: 123 };
    });
    const service = await freshUpdateService('darwin');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const beforeRelaunch = vi.fn(async () => true);
    try {
      let resolveStaleManifest!: (manifest: unknown) => void;
      fetchManifest.mockImplementationOnce(() => new Promise((resolve) => {
        resolveStaleManifest = resolve;
      }));

      const applyPromise = service.applyConfirmedAppUpdateForAgent({
        expectedVersion: '0.0.65',
        beforeRelaunch,
      });
      await vi.waitFor(() => { expect(resolveStaleManifest).toBeTypeOf('function'); });

      expect(await service.checkForUpdate(updateManifest('0.0.66'))).toBe('ready');
      expect(download).toHaveBeenCalledTimes(1);

      resolveStaleManifest(updateManifest('0.0.65'));
      await expect(applyPromise).resolves.toMatchObject({
        status: 'failed',
        errorCode: 'version_changed',
        stagedVersion: '0.0.66',
      });
      expect(download).toHaveBeenCalledTimes(1);
      expect(beforeRelaunch).not.toHaveBeenCalled();
      expect(spawnProcess).not.toHaveBeenCalled();
      const info = JSON.parse(fs.readFileSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'), 'utf8'));
      expect(info.version).toBe('0.0.66');
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', info.fileName))).toBe(true);
    } finally {
      service.stopUpdateService();
      exitSpy.mockRestore();
    }
  });

  it('does not retry with a stale manifest or overwrite a newer update currently downloading when apply awaits a stale manifest', async () => {
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
    let finishNewDownload!: () => void;
    download.mockImplementation(({ targetPath }: { targetPath: string }) => new Promise((resolve) => {
      const write = () => {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, `payload:${path.basename(targetPath)}`);
        return { path: targetPath, size: 123 };
      };
      if (download.mock.calls.length === 1) {
        finishNewDownload = () => resolve(write());
        return;
      }
      resolve(write());
    }));
    const service = await freshUpdateService('darwin');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const beforeRelaunch = vi.fn(async () => true);
    try {
      let resolveStaleManifest!: (manifest: unknown) => void;
      fetchManifest.mockImplementationOnce(() => new Promise((resolve) => {
        resolveStaleManifest = resolve;
      }));

      const applyPromise = service.applyConfirmedAppUpdateForAgent({
        expectedVersion: '0.0.65',
        beforeRelaunch,
      });
      await vi.waitFor(() => { expect(resolveStaleManifest).toBeTypeOf('function'); });

      const newerCheck = service.checkForUpdate(updateManifest('0.0.66'));
      await vi.waitFor(() => { expect(download).toHaveBeenCalledTimes(1); });

      resolveStaleManifest(updateManifest('0.0.65'));
      const settled = applyPromise.then((value) => value);
      finishNewDownload();
      expect(await newerCheck).toBe('ready');

      await expect(settled).resolves.toMatchObject({
        status: 'failed',
        errorCode: 'version_changed',
        stagedVersion: '0.0.66',
      });
      expect(download).toHaveBeenCalledTimes(1);
      expect(beforeRelaunch).not.toHaveBeenCalled();
      expect(spawnProcess).not.toHaveBeenCalled();
      const info = JSON.parse(fs.readFileSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'), 'utf8'));
      expect(info.version).toBe('0.0.66');
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', info.fileName))).toBe(true);
    } finally {
      service.stopUpdateService();
      exitSpy.mockRestore();
    }
  });

  it('does not overwrite a newer update when apply joins an in-flight check that finishes staging after a stale manifest', async () => {
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, `payload:${path.basename(targetPath)}`);
      return { path: targetPath, size: 123 };
    });
    const service = await freshUpdateService('darwin');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const beforeRelaunch = vi.fn(async () => true);
    try {
      let resolveStaleManifest!: (manifest: unknown) => void;
      let resolveLiveManifest!: (manifest: unknown) => void;
      fetchManifest
        .mockImplementationOnce(() => new Promise((resolve) => { resolveStaleManifest = resolve; }))
        .mockImplementationOnce(() => new Promise((resolve) => { resolveLiveManifest = resolve; }));

      const applyPromise = service.applyConfirmedAppUpdateForAgent({
        expectedVersion: '0.0.65',
        beforeRelaunch,
      });
      await vi.waitFor(() => { expect(resolveStaleManifest).toBeTypeOf('function'); });

      const newerCheck = service.checkForUpdate();
      await vi.waitFor(() => { expect(resolveLiveManifest).toBeTypeOf('function'); });

      resolveStaleManifest(updateManifest('0.0.65'));
      await Promise.resolve();
      resolveLiveManifest(updateManifest('0.0.66'));

      expect(await newerCheck).toBe('ready');
      await expect(applyPromise).resolves.toMatchObject({
        status: 'failed',
        errorCode: 'version_changed',
        stagedVersion: '0.0.66',
      });
      expect(download).toHaveBeenCalledTimes(1);
      expect(beforeRelaunch).not.toHaveBeenCalled();
      expect(spawnProcess).not.toHaveBeenCalled();
      const info = JSON.parse(fs.readFileSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'), 'utf8'));
      expect(info.version).toBe('0.0.66');
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', info.fileName))).toBe(true);
    } finally {
      service.stopUpdateService();
      exitSpy.mockRestore();
    }
  });

  describe('confirmed Agent install', () => {
    beforeEach(() => {
      readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
      fetchManifest.mockResolvedValue(updateManifest());
    });

    it('stages through checkForUpdate and relaunches with the built-in updater', async () => {
      download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, 'update');
        return { path: targetPath, size: 123 };
      });
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const service = await freshUpdateService('darwin');
      const order: string[] = [];
      const beforeRelaunch = vi.fn(async () => {
        order.push(`before:${download.mock.calls.length}:${spawnProcess.mock.calls.length}`);
        return true;
      });
      try {
        await expect(service.applyConfirmedAppUpdateForAgent({ beforeRelaunch }))
          .resolves.toEqual({ status: 'relaunching', targetVersion: '0.0.65' });
        expect(download).toHaveBeenCalledOnce();
        expect(order).toEqual(['before:1:0']);
        expect(spawnProcess).toHaveBeenCalledOnce();
        await expect(service.applyConfirmedAppUpdateForAgent({ beforeRelaunch }))
          .resolves.toMatchObject({ status: 'failed', errorCode: 'relaunch_in_progress' });
        expect(download).toHaveBeenCalledOnce();
        expect(spawnProcess).toHaveBeenCalledOnce();
      } finally {
        service.stopUpdateService();
        exitSpy.mockRestore();
      }
    });

    it('joins concurrent requests onto one download and keeps the patch when relaunch is skipped', async () => {
      let finishDownload!: () => void;
      download.mockImplementation(({ targetPath }: { targetPath: string }) => new Promise((resolve) => {
        finishDownload = () => {
          fs.mkdirSync(path.dirname(targetPath), { recursive: true });
          fs.writeFileSync(targetPath, 'update');
          resolve({ path: targetPath, size: 123 });
        };
      }));
      const service = await freshUpdateService('darwin');
      try {
        const beforeRelaunch = vi.fn(async () => false);
        const first = service.applyConfirmedAppUpdateForAgent({ beforeRelaunch });
        const second = service.applyConfirmedAppUpdateForAgent({ beforeRelaunch });
        await vi.waitFor(() => { expect(download).toHaveBeenCalledOnce(); });
        finishDownload();
        await expect(first).resolves.toMatchObject({ status: 'failed', errorCode: 'relaunch_cancelled' });
        await expect(second).resolves.toMatchObject({ status: 'failed', errorCode: 'relaunch_cancelled' });
        expect(download).toHaveBeenCalledOnce();
        expect(spawnProcess).not.toHaveBeenCalled();
        expect(await service.checkAppUpdateForAgent()).toMatchObject({ status: 'ready', targetVersion: '0.0.65' });
      } finally {
        service.stopUpdateService();
      }
    });

    it('does not install a different version than the one the owner confirmed', async () => {
      download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, 'update');
        return { path: targetPath, size: 123 };
      });
      const service = await freshUpdateService('darwin');
      const beforeRelaunch = vi.fn(async () => true);
      try {
        await expect(
          service.applyConfirmedAppUpdateForAgent({ expectedVersion: '0.0.66', beforeRelaunch }),
        ).resolves.toMatchObject({ status: 'failed', errorCode: 'version_changed' });
        expect(beforeRelaunch).not.toHaveBeenCalled();
        expect(spawnProcess).not.toHaveBeenCalled();
        expect(await service.checkAppUpdateForAgent()).toMatchObject({ status: 'ready', targetVersion: '0.0.65' });
      } finally {
        service.stopUpdateService();
      }
    });

    it('reports the version actually being downloaded, not the latest manifest', async () => {
      let finishDownload!: () => void;
      download.mockImplementation(({ targetPath }: { targetPath: string }) => new Promise((resolve) => {
        finishDownload = () => {
          fs.mkdirSync(path.dirname(targetPath), { recursive: true });
          fs.writeFileSync(targetPath, 'update');
          resolve({ path: targetPath, size: 123 });
        };
      }));
      const service = await freshUpdateService('darwin');
      try {
        const staging = service.checkForUpdate();
        await vi.waitFor(() => { expect(download).toHaveBeenCalledOnce(); });
        fetchManifest.mockResolvedValue(updateManifest('0.0.66'));
        await expect(service.checkAppUpdateForAgent()).resolves.toMatchObject({
          status: 'downloading', targetVersion: '0.0.65',
        });
        finishDownload();
        await staging;
      } finally {
        service.stopUpdateService();
      }
    });

    it('reports a Windows updater spawn failure instead of claiming a relaunch', async () => {
      download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, 'update');
        return { path: targetPath, size: 123 };
      });
      const service = await freshUpdateService('win32');
      const resourcesPath = path.join(TEST_ROOT, 'resources');
      fs.mkdirSync(resourcesPath, { recursive: true });
      fs.writeFileSync(path.join(resourcesPath, 'cindy-updater.exe'), 'updater');
      const resourcesDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
      Object.defineProperty(process, 'resourcesPath', { value: resourcesPath, configurable: true });
      const tmpdirSpy = vi.spyOn(os, 'tmpdir').mockReturnValue(TEST_ROOT);
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const spawned = trackChildListeners();
      const childListeners = spawned.listeners;
      spawnProcess.mockImplementationOnce(() => ({
        unref: vi.fn(),
        on: spawned.on,
      }));
      onTestFinished(() => {
        service.stopUpdateService();
        tmpdirSpy.mockRestore();
        exitSpy.mockRestore();
        if (resourcesDescriptor) Object.defineProperty(process, 'resourcesPath', resourcesDescriptor);
        else Reflect.deleteProperty(process, 'resourcesPath');
      });
      const pending = service.applyConfirmedAppUpdateForAgent({
        expectedVersion: '0.0.65', beforeRelaunch: async () => true,
      });
      await spawned.registered('error', pending);
      childListeners.get('error')?.(Object.assign(new Error('spawn denied'), { code: 'EACCES' }));
      await vi.advanceTimersByTimeAsync(200);
      await expect(pending).resolves.toMatchObject({ status: 'failed', errorCode: 'updater_spawn_failed' });
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('kills a late-spawning Windows updater without calling forceQuit after the 5 s spawn timeout', async () => {
      download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, 'update');
        return { path: targetPath, size: 123 };
      });
      const service = await freshUpdateService('win32');
      const resourcesPath = path.join(TEST_ROOT, 'resources');
      fs.mkdirSync(resourcesPath, { recursive: true });
      fs.writeFileSync(path.join(resourcesPath, 'cindy-updater.exe'), 'updater');
      const resourcesDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
      Object.defineProperty(process, 'resourcesPath', { value: resourcesPath, configurable: true });
      const tmpdirSpy = vi.spyOn(os, 'tmpdir').mockReturnValue(TEST_ROOT);
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const spawned = trackChildListeners();
      const childListeners = spawned.listeners;
      const unref = vi.fn();
      const kill = vi.fn().mockImplementationOnce(() => { throw new Error('ESRCH'); });
      spawnProcess.mockImplementationOnce(() => ({
        unref,
        kill,
        on: spawned.on,
      }));
      onTestFinished(() => {
        service.stopUpdateService();
        tmpdirSpy.mockRestore();
        exitSpy.mockRestore();
        if (resourcesDescriptor) Object.defineProperty(process, 'resourcesPath', resourcesDescriptor);
        else Reflect.deleteProperty(process, 'resourcesPath');
      });
      const pending = service.applyConfirmedAppUpdateForAgent({
        expectedVersion: '0.0.65', beforeRelaunch: async () => true,
      });
      await spawned.registered('spawn', pending);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(pending).resolves.toMatchObject({ status: 'failed', errorCode: 'updater_spawn_failed' });
      expect(kill).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(false);
      expect(service.getUpdateStatus()).toBe('error');

      await vi.advanceTimersByTimeAsync(200);
      childListeners.get('spawn')?.();
      expect(unref).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();
      expect(kill).toHaveBeenCalledTimes(2);
    });

    it('ignores a late Windows updater error after spawn timeout so a newly staged patch stays ready', async () => {
      download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, 'update');
        return { path: targetPath, size: 123 };
      });
      const service = await freshUpdateService('win32');
      const resourcesPath = path.join(TEST_ROOT, 'resources');
      fs.mkdirSync(resourcesPath, { recursive: true });
      fs.writeFileSync(path.join(resourcesPath, 'cindy-updater.exe'), 'updater');
      const resourcesDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
      Object.defineProperty(process, 'resourcesPath', { value: resourcesPath, configurable: true });
      const tmpdirSpy = vi.spyOn(os, 'tmpdir').mockReturnValue(TEST_ROOT);
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const spawned = trackChildListeners();
      const childListeners = spawned.listeners;
      const kill = vi.fn();
      spawnProcess.mockImplementationOnce(() => ({
        unref: vi.fn(),
        kill,
        on: spawned.on,
      }));
      onTestFinished(() => {
        service.stopUpdateService();
        tmpdirSpy.mockRestore();
        exitSpy.mockRestore();
        if (resourcesDescriptor) Object.defineProperty(process, 'resourcesPath', resourcesDescriptor);
        else Reflect.deleteProperty(process, 'resourcesPath');
      });
      const pending = service.applyConfirmedAppUpdateForAgent({
        expectedVersion: '0.0.65', beforeRelaunch: async () => true,
      });
      await spawned.registered('error', pending);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(pending).resolves.toMatchObject({ status: 'failed', errorCode: 'updater_spawn_failed' });

      fetchManifest.mockResolvedValue(updateManifest('0.0.66'));
      expect(await service.checkForUpdate()).toBe('ready');
      const patchInfoPath = path.join(TEST_USER_DATA, 'updates', 'patch-info.json');
      expect(JSON.parse(fs.readFileSync(patchInfoPath, 'utf8')).version).toBe('0.0.66');

      await vi.advanceTimersByTimeAsync(200);
      childListeners.get('error')?.(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      expect(fs.existsSync(patchInfoPath)).toBe(true);
      expect(JSON.parse(fs.readFileSync(patchInfoPath, 'utf8')).version).toBe('0.0.66');
      expect(service.getUpdateStatus()).toBe('ready');
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('clears the Windows spawn timeout and ignores late errors after a timely spawn', async () => {
      download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, 'update');
        return { path: targetPath, size: 123 };
      });
      const service = await freshUpdateService('win32');
      const resourcesPath = path.join(TEST_ROOT, 'resources');
      fs.mkdirSync(resourcesPath, { recursive: true });
      fs.writeFileSync(path.join(resourcesPath, 'cindy-updater.exe'), 'updater');
      const resourcesDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
      Object.defineProperty(process, 'resourcesPath', { value: resourcesPath, configurable: true });
      const tmpdirSpy = vi.spyOn(os, 'tmpdir').mockReturnValue(TEST_ROOT);
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const spawned = trackChildListeners();
      const childListeners = spawned.listeners;
      const unref = vi.fn();
      const kill = vi.fn();
      spawnProcess.mockImplementationOnce(() => ({
        unref,
        kill,
        on: spawned.on,
      }));
      onTestFinished(() => {
        service.stopUpdateService();
        tmpdirSpy.mockRestore();
        exitSpy.mockRestore();
        if (resourcesDescriptor) Object.defineProperty(process, 'resourcesPath', resourcesDescriptor);
        else Reflect.deleteProperty(process, 'resourcesPath');
      });
      const pending = service.applyConfirmedAppUpdateForAgent({
        expectedVersion: '0.0.65', beforeRelaunch: async () => true,
      });
      await spawned.registered('spawn', pending);
      await vi.advanceTimersByTimeAsync(200);
      childListeners.get('spawn')?.();
      expect(unref).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledTimes(1);
      expect(kill).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(6_000);
      childListeners.get('error')?.(Object.assign(new Error('late'), { code: 'EPIPE' }));
      await vi.advanceTimersByTimeAsync(4_000);
      await expect(pending).resolves.toEqual({ status: 'relaunching', targetVersion: '0.0.65' });
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(true);
      expect(service.getUpdateStatus()).not.toBe('error');
      expect(kill).not.toHaveBeenCalled();
    });

    it('re-checks the caller condition right before the updater spawns', async () => {
      download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, 'update');
        return { path: targetPath, size: 123 };
      });
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const service = await freshUpdateService('darwin');
      const beforeSpawn = vi.fn(() => false);
      try {
        await expect(service.applyConfirmedAppUpdateForAgent({
          expectedVersion: '0.0.65', beforeRelaunch: async () => true, beforeSpawn,
        })).resolves.toMatchObject({ status: 'failed', errorCode: 'relaunch_cancelled' });
        expect(beforeSpawn).toHaveBeenCalledOnce();
        expect(spawnProcess).not.toHaveBeenCalled();
        expect(exitSpy).not.toHaveBeenCalled();
        expect(await service.checkAppUpdateForAgent()).toMatchObject({ status: 'ready', targetVersion: '0.0.65' });
      } finally {
        service.stopUpdateService();
        exitSpy.mockRestore();
      }
    });

    it('does not claim a relaunch that is already under way', async () => {
      readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: true });
      download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, 'update');
        return { path: targetPath, size: 123 };
      });
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const service = await freshUpdateService('darwin');
      try {
        expect(await service.checkForUpdate()).toBe('ready');
        await vi.waitFor(() => { expect(spawnProcess).toHaveBeenCalledOnce(); });
        const beforeRelaunch = vi.fn(async () => true);
        const beforeSpawn = vi.fn(() => true);
        await expect(service.applyConfirmedAppUpdateForAgent({ expectedVersion: '0.0.65', beforeRelaunch, beforeSpawn }))
          .resolves.toMatchObject({ status: 'failed', errorCode: 'relaunch_in_progress' });
        expect(beforeRelaunch).not.toHaveBeenCalled();
        expect(beforeSpawn).not.toHaveBeenCalled();
        expect(spawnProcess).toHaveBeenCalledOnce();
      } finally {
        service.stopUpdateService();
        exitSpy.mockRestore();
      }
    });

    it('never restarts into the confirmed version while a newer one is superseding it', async () => {
      let finishSecond: (() => void) | undefined;
      download.mockImplementation(({ targetPath }: { targetPath: string }) => {
        const write = () => {
          fs.mkdirSync(path.dirname(targetPath), { recursive: true });
          fs.writeFileSync(targetPath, 'update');
          return { path: targetPath, size: 123 };
        };
        if (download.mock.calls.length === 1) return Promise.resolve(write());
        return new Promise((resolve) => { finishSecond = () => resolve(write()); });
      });
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const service = await freshUpdateService('darwin');
      try {
        const result = await service.applyConfirmedAppUpdateForAgent({
          expectedVersion: '0.0.65',
          beforeRelaunch: async () => {
            void service.checkForUpdate(updateManifest('0.0.66'));
            await vi.waitFor(() => { expect(download).toHaveBeenCalledTimes(2); });
            return true;
          },
        });
        expect(result).toMatchObject({ status: 'failed', errorCode: 'version_changed', stagedVersion: '0.0.66' });
        expect(spawnProcess).not.toHaveBeenCalled();
        expect(exitSpy).not.toHaveBeenCalled();
        finishSecond?.();
      } finally {
        service.stopUpdateService();
        exitSpy.mockRestore();
      }
    });

    it('does not relaunch when the download fails or the build is unsupported', async () => {
      download.mockRejectedValue(new Error('network'));
      const service = await freshUpdateService('darwin');
      const beforeRelaunch = vi.fn(async () => true);
      try {
        await expect(service.applyConfirmedAppUpdateForAgent({ beforeRelaunch }))
          .resolves.toMatchObject({ status: 'failed', errorCode: 'download_failed' });
        isDev.mockReturnValue(true);
        download.mockClear();
        await expect(service.applyConfirmedAppUpdateForAgent({ beforeRelaunch }))
          .resolves.toMatchObject({ status: 'failed', errorCode: 'unsupported' });
        expect(download).not.toHaveBeenCalled();
        expect(beforeRelaunch).not.toHaveBeenCalled();
        expect(spawnProcess).not.toHaveBeenCalled();
      } finally {
        service.stopUpdateService();
      }
    });

    it('puts an unattended confirmed install off instead of stopping a subagent that just started', async () => {
      download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, 'update');
        return { path: targetPath, size: 123 };
      });
      const service = await freshUpdateService('darwin');
      hasActivePiSubagentRunsSyncSpy.mockReturnValue(true);
      const options = { expectedVersion: '0.0.65', beforeRelaunch: vi.fn(async () => true) };
      try {
        await expect(service.applyConfirmedAppUpdateForAgent({ ...options, unattended: true }))
          .resolves.toMatchObject({ status: 'failed', errorCode: 'relaunch_not_started' });
        expect(options.beforeRelaunch).toHaveBeenCalledOnce();
        expect(stopAllPiSubagentRunsForExitSpy).not.toHaveBeenCalled();
        expect(spawnProcess).not.toHaveBeenCalled();
        expect(service.getUpdateStatus()).toBe('ready');
        await expect(service.readIdleInstallBlockReasonForPeer()).resolves.toBe('recent-busy');
      } finally {
        hasActivePiSubagentRunsSyncSpy.mockReturnValue(false);
        service.stopUpdateService();
      }
    });

    it('judges a requested idle install by use of the computer, not by its automatic-update setting', async () => {
      readAutoUpdateSettings.mockReturnValue({
        autoRelaunchOnIdle: false,
        autoUpdateWindow: { startHour: (new Date().getHours() + 12) % 24, durationHours: 1 },
      });
      powerMonitorGetSystemIdleState.mockReturnValue('idle');
      powerMonitorGetSystemIdleTime.mockReturnValue(600);
      const service = await freshUpdateService('darwin');
      let busy = false;
      const probe = vi.fn<(ignoredViewerDeviceId?: string) => boolean>(() => busy);
      service.setUpdateAutoRelaunchBusyProbe(probe);
      try {
        await expect(service.readIdleInstallBlockReasonForPeer('studio')).resolves.toBeNull();
        expect(probe).toHaveBeenLastCalledWith('studio');

        service.notifyUpdateAutoRelaunchBusyStateChanged('remote');
        await expect(service.readIdleInstallBlockReasonForPeer('studio')).resolves.toBeNull();

        busy = true;
        await expect(service.readIdleInstallBlockReasonForPeer('studio')).resolves.toBe('busy');
        busy = false;
        await expect(service.readIdleInstallBlockReasonForPeer('studio')).resolves.toBe('recent-busy');
        await vi.advanceTimersByTimeAsync(60_000);
        await expect(service.readIdleInstallBlockReasonForPeer('studio')).resolves.toBeNull();

        powerMonitorGetSystemIdleTime.mockReturnValue(599);
        await expect(service.readIdleInstallBlockReasonForPeer('studio')).resolves.toBe('user-active');
      } finally {
        service.stopUpdateService();
      }
    });

    it('reads and writes the existing idle auto-install switch', async () => {
      const { writeAutoRelaunchOnIdle } = await import('../auto-update-settings-store');
      const service = await freshUpdateService('darwin');
      expect(service.readAutoRelaunchOnIdleForAgent()).toBe(false);
      readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: true });
      expect(service.setAutoRelaunchOnIdleForAgent(true)).toBe(true);
      expect(writeAutoRelaunchOnIdle).toHaveBeenCalledWith(true);
      service.stopUpdateService();
    });
  });

  it('does not advertise an invalid or asset-free manifest as an installable update', async () => {
    const service = await freshUpdateService('darwin');
    fetchManifest.mockResolvedValueOnce(updateManifest('not-semver'));
    expect(await service.checkAppUpdateForAgent()).toMatchObject({ status: 'manifest_failed' });
    fetchManifest.mockResolvedValueOnce({ app: { version: '0.0.65' } });
    expect(await service.checkAppUpdateForAgent()).toMatchObject({ status: 'no_installable_update' });
    expect(download).not.toHaveBeenCalled();
    service.stopUpdateService();
  });
});

describe('binary version checks after an applied update', () => {
  beforeEach(() => {
    hotUpdateAgentBinary.mockReset().mockResolvedValue({ ready: true, applied: true, changed: true });
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, 'update');
      return { path: targetPath, size: 123 };
    });
  });

  it('refuses both backends for desktop harness updates in Host client mode', async () => {
    const service = await freshUpdateService('darwin');
    service.initUpdateService({ hostClientMode: true });
    const event = { sender: { id: 1 } };
    try {
      await expect(ipcHandlers.get('update-harness-prepare')?.(event, 'codex', '9.0.0')).rejects.toThrow('PRECONDITION_FAILED');
      expect(() => ipcHandlers.get('update-harness-relaunch')?.(event, 'codex')).toThrow('PRECONDITION_FAILED');
      expect(hotUpdateAgentBinary).not.toHaveBeenCalled();
      expect(appRelaunch).not.toHaveBeenCalled();
      expect(appQuit).not.toHaveBeenCalled();
    } finally { service.stopUpdateService(); }
  });

  it('keeps the application update ready while About hot-applies an engine, including preparation failure', async () => {
    const service = await freshUpdateService('darwin');
    service.initUpdateService();
    try {
      await service.checkForUpdate(updateManifest());
      const manifest = { ...updateManifest(), codexPackage: { version: '9.0.0', file: 'codex-package/runtime.tar.gz', sha256: 'a'.repeat(64), size: 123 } };
      fetchManifest.mockResolvedValue(manifest);
      const preparation = Promise.withResolvers<{ ready: boolean; applied: boolean; changed: boolean }>();
      hotUpdateAgentBinary.mockReturnValueOnce(preparation.promise);
      const prepare = ipcHandlers.get('update-harness-prepare');
      const result = prepare?.({ sender: { id: 1 } }, 'codex', '9.0.0');
      await vi.waitFor(() => expect(hotUpdateAgentBinary).toHaveBeenCalled());
      expect(service.getUpdateStatus()).toBe('ready');
      expect(appRelaunch).not.toHaveBeenCalled();
      preparation.resolve({ ready: false, applied: false, changed: false });
      await expect(result).rejects.toThrow('could not prepare harness update');
      expect(service.getUpdateStatus()).toBe('ready');
      await expect(prepare?.({ sender: { id: 1 } }, 'codex', '9.0.0')).resolves.toEqual({ ready: true, applied: true });
      expect(() => ipcHandlers.get('update-harness-relaunch')?.({ sender: { id: 1 } }, 'codex', '9.0.0')).toThrow('prepare the requested');
      expect(appRelaunch).not.toHaveBeenCalled();
      expect(appQuit).not.toHaveBeenCalled();
    } finally { service.stopUpdateService(); }
  });

  it('rejects a changed engine version before downloading or scheduling a restart', async () => {
    const service = await freshUpdateService('darwin');
    service.initUpdateService();
    try {
      fetchManifest.mockResolvedValue({ ...updateManifest(), codexPackage: { version: '9.1.0', file: 'runtime.tar.gz', sha256: 'a'.repeat(64), size: 123 } });
      await expect(ipcHandlers.get('update-harness-prepare')?.({ sender: { id: 1 } }, 'codex', '9.0.0')).rejects.toThrow('harness update changed');
      expect(hotUpdateAgentBinary).not.toHaveBeenCalled();
      expect(appRelaunch).not.toHaveBeenCalled();
    } finally { service.stopUpdateService(); }
  });

  it('falls back to restarting a prefetched harness when live hot-apply cannot complete', async () => {
    const service = await freshUpdateService('darwin');
    const { consumeStartupBinaryUpdateMarker } = await import('../agent-binaries/startup-update');
    service.initUpdateService();
    try {
      await service.checkForUpdate(updateManifest());
      expect(() => ipcHandlers.get('update-harness-relaunch')?.({ sender: { id: 1 } }, 'codex', '9.0.0')).toThrow('prepare the requested');
      expect(appRelaunch).not.toHaveBeenCalled();
      hotUpdateAgentBinary.mockResolvedValueOnce({ ready: true, applied: false, changed: false });
      fetchManifest.mockResolvedValue({ ...updateManifest(), codexPackage: { version: '9.0.0', file: 'runtime.tar.gz', sha256: 'a'.repeat(64), size: 123 } });
      await expect(ipcHandlers.get('update-harness-prepare')?.({ sender: { id: 1 } }, 'codex', '9.0.0')).resolves.toEqual({ ready: true, applied: false });
      expect(() => ipcHandlers.get('update-harness-relaunch')?.({ sender: { id: 1 } }, 'codex', '9.1.0')).toThrow('prepare the requested');
      fetchManifest.mockResolvedValue({ ...updateManifest(), codexPackage: { version: '9.1.0', file: 'runtime.tar.gz', sha256: 'b'.repeat(64), size: 123 } });
      const checks = fetchManifest.mock.calls.length;
      expect(ipcHandlers.get('update-harness-relaunch')?.({ sender: { id: 1 } }, 'codex', '9.0.0')).toEqual({ accepted: true });
      expect(consumeStartupBinaryUpdateMarker(TEST_USER_DATA, appGetVersion())).toBe(false);
      expect(fetchManifest).toHaveBeenCalledTimes(checks);
      expect(service.getUpdateStatus()).toBe('ready');
      expect(appRelaunch).toHaveBeenCalledExactlyOnceWith({ args: process.argv.slice(1) });
      expect(appQuit).toHaveBeenCalledOnce();
    } finally { service.stopUpdateService(); }
  });

  it('schedules a one-time refresh of only the confirmed harness before a graceful relaunch', async () => {
    const service = await freshUpdateService('darwin');
    const { consumeStartupBinaryUpdateMarker } = await import('../agent-binaries/startup-update');
    service.initUpdateService();
    try {
      const relaunch = ipcHandlers.get('update-harness-relaunch');
      expect(relaunch).toBeTypeOf('function');
      expect(relaunch?.({ sender: { id: 1 } }, 'codex')).toEqual({ accepted: true });
      expect(appRelaunch).toHaveBeenCalledWith({ args: process.argv.slice(1) });
      expect(appQuit).toHaveBeenCalled();
      expect(consumeStartupBinaryUpdateMarker(TEST_USER_DATA, appGetVersion())).toEqual(['codex']);
    } finally {
      service.stopUpdateService();
    }
  });

  it.each([undefined, 'pi', 'gemini'])('rejects a harness relaunch for %s without restarting', async (kind) => {
    const service = await freshUpdateService('darwin');
    const { consumeStartupBinaryUpdateMarker } = await import('../agent-binaries/startup-update');
    service.initUpdateService();
    try {
      const relaunch = ipcHandlers.get('update-harness-relaunch');
      expect(() => relaunch?.({ sender: { id: 1 } }, kind)).toThrow();
      expect(appRelaunch).not.toHaveBeenCalled();
      expect(appQuit).not.toHaveBeenCalled();
      expect(consumeStartupBinaryUpdateMarker(TEST_USER_DATA, appGetVersion())).toBe(false);
    } finally {
      service.stopUpdateService();
    }
  });

  it('writes the target-version marker only when the update is actually applied', async () => {
    const service = await freshUpdateService('darwin');
    const { consumeStartupBinaryUpdateMarker } = await import('../agent-binaries/startup-update');
    const { consumeStartupInterruptedResumeMarker } = await import('../maker-host/startupInterruptedResume');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    service.initUpdateService();
    try {
      await expect(service.checkForUpdate(updateManifest())).resolves.toBe('ready');
      const markerPath = path.join(TEST_USER_DATA, 'agent-binary-update-once.json');
      const resumeMarkerPath = path.join(TEST_USER_DATA, 'resume-interrupted-tasks-on-startup.json');
      expect(fs.existsSync(markerPath)).toBe(false);
      expect(fs.existsSync(resumeMarkerPath)).toBe(false);
      ipcListeners.get('update-relaunch')?.({}, 'dark');
      await vi.waitFor(() => { expect(spawnProcess).toHaveBeenCalledOnce(); });
      expect(JSON.parse(fs.readFileSync(markerPath, 'utf8'))).toMatchObject({ version: '0.0.65' });
      expect(consumeStartupBinaryUpdateMarker(TEST_USER_DATA, '0.0.65')).toBe(true);
      expect(fs.existsSync(markerPath)).toBe(false);
      expect(consumeStartupBinaryUpdateMarker(TEST_USER_DATA, '0.0.65')).toBe(false);
      expect(consumeStartupInterruptedResumeMarker(TEST_USER_DATA)).toBe(true);
      expect(fs.existsSync(resumeMarkerPath)).toBe(false);
      expect(consumeStartupInterruptedResumeMarker(TEST_USER_DATA)).toBe(false);
    } finally {
      service.stopUpdateService();
      exitSpy.mockRestore();
    }
  });

  it('asks the Host to continue interrupted tasks when attached, naming the version and account being updated', async () => {
    const service = await freshUpdateService('darwin');
    const { applyAttachedClientElectronPaths } = await import('../attachedClientDataCore');
    const profileDir = path.join(TEST_ROOT, 'profile');
    applyAttachedClientElectronPaths({ setPath: vi.fn() }, {
      profileDir, scope: 'scope', root: TEST_USER_DATA, sessionDataDir: TEST_USER_DATA, crashDumpsDir: TEST_USER_DATA,
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    service.initUpdateService({ hostClientMode: true, currentOwnerId: () => 'owner-a' });
    try {
      await expect(service.checkForUpdate(updateManifest())).resolves.toBe('ready');
      ipcListeners.get('update-relaunch')?.({}, 'dark');
      await vi.waitFor(() => { expect(spawnProcess).toHaveBeenCalledOnce(); });
      const marker = 'resume-interrupted-tasks-on-startup.json';
      expect(JSON.parse(fs.readFileSync(path.join(profileDir, marker), 'utf8')))
        .toMatchObject({ resume: true, version: '0.0.65', ownerId: 'owner-a' });
      expect(fs.existsSync(path.join(TEST_USER_DATA, marker))).toBe(false);
    } finally {
      service.stopUpdateService();
      exitSpy.mockRestore();
    }
  });

  it('blocks automatic apply during confirmed system sleep but keeps the staged update ready for wake', async () => {
    const service = await freshUpdateService('darwin');
    const { installSleepAware } = await import('../sleepAware.js');
    const events = new Map<string, () => void>();
    const dispose = installSleepAware({
      platform: 'darwin', mode: 'enforce',
      subscribe(event, listener) { events.set(event, listener); return () => { events.delete(event); }; },
      now: Date.now, getSystemIdleTime: () => 600, startSampling: () => () => {},
      log: () => {},
    });
    service.initUpdateService();
    try {
      events.get('suspend')?.();
      await expect(service.checkForUpdate(updateManifest())).resolves.toBe('ready');
      const request = ipcHandlers.get('update-relaunch-auto');
      await expect(request?.({}, 'dark')).resolves.toEqual({ accepted: false, blockReason: 'busy' });
      events.get('resume')?.();
      await expect(request?.({}, 'dark')).resolves.toEqual({ accepted: false, blockReason: 'busy' });
      expect(spawnProcess).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'resume-interrupted-tasks-on-startup.json'))).toBe(false);
    } finally {
      dispose();
      service.stopUpdateService();
    }
  });

  it('writes the same marker for an automatic update relaunch', async () => {
    const service = await freshUpdateService('darwin');
    const { consumeStartupBinaryUpdateMarker } = await import('../agent-binaries/startup-update');
    const { consumeStartupInterruptedResumeMarker } = await import('../maker-host/startupInterruptedResume');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    service.initUpdateService();
    try {
      await service.checkForUpdate(updateManifest());
      const markerPath = path.join(TEST_USER_DATA, 'agent-binary-update-once.json');
      const resumeMarkerPath = path.join(TEST_USER_DATA, 'resume-interrupted-tasks-on-startup.json');
      expect(fs.existsSync(markerPath)).toBe(false);
      expect(fs.existsSync(resumeMarkerPath)).toBe(false);
      await expect(ipcHandlers.get('update-relaunch-auto')?.({}, 'dark')).resolves.toMatchObject({ accepted: true });
      await vi.waitFor(() => { expect(spawnProcess).toHaveBeenCalledOnce(); });
      expect(JSON.parse(fs.readFileSync(markerPath, 'utf8'))).toMatchObject({ version: '0.0.65' });
      expect(consumeStartupBinaryUpdateMarker(TEST_USER_DATA, '0.0.65')).toBe(true);
      expect(consumeStartupInterruptedResumeMarker(TEST_USER_DATA)).toBe(true);
    } finally {
      service.stopUpdateService();
      exitSpy.mockRestore();
    }
  });

  it('does not write the marker when Windows updater prerequisites block applying', async () => {
    const service = await freshUpdateService('win32');
    checkWindowsUpdaterPrerequisites.mockReturnValue({ satisfied: false, missingFiles: ['vcruntime140.dll'] });
    service.initUpdateService();
    try {
      await service.checkForUpdate(updateManifest());
      ipcListeners.get('update-relaunch')?.({}, 'dark');
      expect(spawnProcess).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'agent-binary-update-once.json'))).toBe(false);
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'resume-interrupted-tasks-on-startup.json'))).toBe(false);
      expect(freezeSessionActiveTurnMarkers).not.toHaveBeenCalled();
    } finally {
      service.stopUpdateService();
    }
  });

  it('freezes session active-turn markers before destroying ghost node runtimes and exiting during forceQuit', async () => {
    const service = await freshUpdateService('darwin');
    const order: string[] = [];
    freezeSessionActiveTurnMarkers.mockImplementation(() => {
      order.push('freeze');
    });
    ghostNodeBrokerDestroyAll.mockImplementation(() => {
      order.push('destroyAll');
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      order.push('exit');
      return undefined;
    }) as never);
    service.initUpdateService();
    try {
      await expect(service.checkForUpdate(updateManifest())).resolves.toBe('ready');
      ipcListeners.get('update-relaunch')?.({}, 'dark');
      await vi.waitFor(() => { expect(exitSpy).toHaveBeenCalledWith(0); });
      expect(order).toEqual(['freeze', 'destroyAll', 'exit']);
      expect(service.isUpdateRelaunchImminent()).toBe(true);
    } finally {
      service.stopUpdateService();
      exitSpy.mockRestore();
    }
  });

  it.each([false, true])('hands off unread results before destroying windows during forceQuit (handoff throws: %s)', async (throws) => {
    const service = await freshUpdateService('darwin');
    const order: string[] = [];
    ghostNodeBrokerDestroyAll.mockImplementation(() => { order.push('destroyAll'); });
    handOffCompletedUnread.mockReset().mockImplementation(() => {
      order.push('handoff');
      if (throws) throw new Error('disk full');
    });
    const destroy = vi.fn(() => { order.push('destroyWindow'); });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      order.push('exit');
      return undefined;
    }) as never);
    service.initUpdateService();
    try {
      await expect(service.checkForUpdate(updateManifest())).resolves.toBe('ready');
      browserWindowGetAllWindows.mockReturnValue([{ isDestroyed: () => false, destroy, webContents: { send: vi.fn(), isDestroyed: () => false } }] as never);
      ipcListeners.get('update-relaunch')?.({}, 'dark');
      await vi.waitFor(() => { expect(exitSpy).toHaveBeenCalledWith(0); });
      expect(order).toEqual(['destroyAll', 'handoff', 'destroyWindow', 'exit']);
    } finally {
      service.stopUpdateService();
      exitSpy.mockRestore();
      browserWindowGetAllWindows.mockReturnValue([]);
    }
  });

  it('clears the marker when the Windows updater reports an asynchronous spawn error', async () => {
    const service = await freshUpdateService('win32');
    const resourcesPath = path.join(TEST_ROOT, 'resources');
    fs.mkdirSync(resourcesPath, { recursive: true });
    fs.writeFileSync(path.join(resourcesPath, 'cindy-updater.exe'), 'updater');
    const resourcesDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
    Object.defineProperty(process, 'resourcesPath', { value: resourcesPath, configurable: true });
    const tmpdirSpy = vi.spyOn(os, 'tmpdir').mockReturnValue(TEST_ROOT);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const spawned = trackChildListeners();
    const childListeners = spawned.listeners;
    spawnProcess.mockImplementationOnce(() => ({
      unref: vi.fn(),
      on: spawned.on,
    }));
    service.initUpdateService();
    onTestFinished(() => {
      service.stopUpdateService();
      tmpdirSpy.mockRestore();
      exitSpy.mockRestore();
      if (resourcesDescriptor) Object.defineProperty(process, 'resourcesPath', resourcesDescriptor);
      else Reflect.deleteProperty(process, 'resourcesPath');
    });
    await service.checkForUpdate(updateManifest());
    ipcListeners.get('update-relaunch')?.({}, 'dark');
    await spawned.registered('error');
    const [, updaterArgs, updaterOptions] = spawnProcess.mock.calls.at(-1)! as unknown as [string, string[], { env: Record<string, string> }];
    expect(updaterArgs).not.toContain('--install-key');
    expect(updaterOptions.env.CINDY_VERSION_SYNC_KEY).toMatch(/^[0-9a-f-]{36}$/);
    const markerPath = path.join(TEST_USER_DATA, 'agent-binary-update-once.json');
    const resumeMarkerPath = path.join(TEST_USER_DATA, 'resume-interrupted-tasks-on-startup.json');
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(fs.existsSync(resumeMarkerPath)).toBe(true);
    childListeners.get('error')?.(Object.assign(new Error('spawn denied'), { code: 'EACCES' }));
    expect(fs.existsSync(markerPath)).toBe(false);
    expect(fs.existsSync(resumeMarkerPath)).toBe(false);
    expect(service.getUpdateStatus()).toBe('error');
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('launches the bundled Windows updater with the existing CLI before quitting Cindy', async () => {
    const service = await freshUpdateService('win32');
    const resourcesPath = path.join(TEST_ROOT, 'resources');
    fs.mkdirSync(resourcesPath, { recursive: true });
    fs.writeFileSync(path.join(resourcesPath, 'cindy-updater.exe'), 'installed updater');
    const resourcesDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
    Object.defineProperty(process, 'resourcesPath', { value: resourcesPath, configurable: true });
    const tmpdirSpy = vi.spyOn(os, 'tmpdir').mockReturnValue(TEST_ROOT);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const unref = vi.fn();
    const spawned = trackChildListeners();
    const childListeners = spawned.listeners;
    spawnProcess.mockImplementationOnce(() => ({
      unref,
      on: spawned.on,
    }));
    service.initUpdateService();
    onTestFinished(() => {
      service.stopUpdateService();
      tmpdirSpy.mockRestore();
      exitSpy.mockRestore();
      if (resourcesDescriptor) Object.defineProperty(process, 'resourcesPath', resourcesDescriptor);
      else Reflect.deleteProperty(process, 'resourcesPath');
    });
    const manifest = updateManifest('0.0.65', 'app/win32-x64/cindy-0.0.65.zip');
    manifest.app.hotfix.sha256 = 'AB'.repeat(32);
    await expect(service.checkForUpdate(manifest)).resolves.toBe('ready');
    const zipPath = path.join(TEST_USER_DATA, 'updates', 'cindy-0.0.65.zip');
    expect(download).toHaveBeenCalledWith(expect.objectContaining({
      targetPath: zipPath, sha256: 'ab'.repeat(32), expectedSize: 123,
    }));

    ipcListeners.get('update-relaunch')?.({}, 'dark');
    await spawned.registered('spawn');
    const [updaterPath, updaterArgs, updaterOptions] = spawnProcess.mock.calls.at(-1)! as unknown as [
      string, string[], { detached: boolean; stdio: string; windowsHide: boolean; env: Record<string, string> },
    ];
    const workDir = path.dirname(updaterPath);
    expect(path.dirname(workDir)).toBe(TEST_ROOT);
    expect(fs.readFileSync(updaterPath, 'utf8')).toBe('installed updater');
    expect(updaterArgs).toEqual([
      '--zip', zipPath,
      '--app-dir', path.dirname(TEST_EXE),
      '--exe-name', path.basename(TEST_EXE),
      '--pid', String(process.pid),
      '--log', path.join(TEST_USER_DATA, 'logs', 'cindy-update.log'),
      '--lock', path.join(TEST_USER_DATA, 'updates', '.updating'),
      '--theme', 'dark',
      '--workdir', workDir,
    ]);
    expect(stageBundledWindowsUpdaterRuntime).toHaveBeenCalledWith(resourcesPath, workDir);
    expect(updaterOptions).toMatchObject({ detached: true, stdio: 'ignore', windowsHide: false });
    expect(updaterOptions.env.CINDY_VERSION_SYNC_KEY).toMatch(/^[0-9a-f-]{36}$/);
    expect(exitSpy).not.toHaveBeenCalled();

    childListeners.get('spawn')?.();
    expect(unref).toHaveBeenCalledOnce();
    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(JSON.parse(fs.readFileSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'), 'utf8'))).toMatchObject({ applyAttempts: 1 });
  });

  it('keeps Cindy open until the independent macOS task acknowledges and the launch succeeds', async () => {
    const service = await freshUpdateService('darwin');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    service.initUpdateService();
    try {
      await service.checkForUpdate(updateManifest());
      let close!: (code: number) => void;
      spawnProcess.mockImplementationOnce(() => ({
        unref: vi.fn(),
        on: vi.fn((event: string, listener: (code: number) => void) => {
          if (event === 'close') close = listener;
        }),
      }));
      ipcListeners.get('update-relaunch')?.({}, 'dark');
      await vi.waitFor(() => { expect(close).toBeDefined(); });
      const [command, args] = spawnProcess.mock.calls[0];
      expect(command).toBe('/bin/launchctl');
      expect(args.slice(0, 2)).toEqual(['bootstrap', `gui/${os.userInfo().uid}`]);
      const plist = fs.readFileSync(args[2], 'utf8');
      expect(plist).toContain('<key>KeepAlive</key><false/>');
      expect(plist).toContain('<key>RunAtLoad</key><true/>');
      expect(exit).not.toHaveBeenCalled();
      close(0);
      await vi.advanceTimersByTimeAsync(100);
      expect(exit).not.toHaveBeenCalled();
      expect(fs.existsSync(macJobFile(args, 'commit'))).toBe(false);
      fs.writeFileSync(macJobFile(args, 'ready'), String(process.pid));
      await vi.advanceTimersByTimeAsync(50);
      expect(fs.existsSync(macJobFile(args, 'commit'))).toBe(true);
      expect(exit).toHaveBeenCalledWith(0);
    } finally {
      exit.mockRestore();
      service.stopUpdateService();
    }
  });

  it.each(['denied', 'timeout', 'invalid-pid'])('cancels the macOS job on %s without quitting or retrying automatically', async (failure) => {
    const service = await freshUpdateService('darwin');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const release = vi.fn(async () => undefined);
    acquirePiSubagentLaunchFenceSpy.mockResolvedValue(release);
    service.initUpdateService();
    try {
      await service.checkForUpdate(updateManifest());
      spawnProcess.mockImplementationOnce((_, args) => ({
        unref: vi.fn(),
        on: vi.fn((event: string, listener: (code: number) => void) => {
          if (event !== 'close') return;
          if (failure === 'invalid-pid') fs.writeFileSync(macJobFile(args, 'ready'), '0');
          queueMicrotask(() => listener(failure === 'denied' ? 5 : 0));
        }),
      }));
      ipcListeners.get('update-relaunch')?.({}, 'dark');
      await vi.waitFor(() => { expect(spawnProcess).toHaveBeenCalled(); });
      await vi.advanceTimersByTimeAsync(5_100);
      expect(spawnProcess.mock.calls[1][1]).toEqual(['bootout', expect.stringContaining('/app.cindy.update.')]);
      expect(fs.existsSync(path.dirname(spawnProcess.mock.calls[0][1][2]))).toBe(false);
      expect(ipcHandlers.get('update-get-status')?.()).toMatchObject({ status: 'error', errorCode: 'updater_spawn_failed' });
      expect(release).toHaveBeenCalledOnce();
      expect(exit).not.toHaveBeenCalled();
      const infoPath = path.join(TEST_USER_DATA, 'updates', 'patch-info.json');
      expect(JSON.parse(fs.readFileSync(infoPath, 'utf8')).applyAttempts).toBe(1);
      await service.checkForUpdate(updateManifest());
      expect(JSON.parse(fs.readFileSync(infoPath, 'utf8')).applyAttempts).toBe(1);
      await expect(ipcHandlers.get('update-relaunch-auto')?.({}, 'dark')).resolves.toMatchObject({ accepted: false });
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'agent-binary-update-once.json'))).toBe(false);
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'resume-interrupted-tasks-on-startup.json'))).toBe(false);
    } finally {
      service.stopUpdateService();
      exit.mockRestore();
    }
  });

  it('removes the marker when spawning the updater fails', async () => {
    const service = await freshUpdateService('darwin');
    service.initUpdateService();
    try {
      await service.checkForUpdate(updateManifest());
      spawnProcess.mockImplementationOnce(() => {
        expect(fs.existsSync(path.join(TEST_USER_DATA, 'agent-binary-update-once.json'))).toBe(true);
        throw new Error('updater spawn failed');
      });
      ipcListeners.get('update-relaunch')?.({}, 'dark');
      await vi.waitFor(() => { expect(service.getUpdateStatus()).toBe('error'); });
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'agent-binary-update-once.json'))).toBe(false);
    } finally {
      service.stopUpdateService();
    }
  });
});

function updateManifest(version = '0.0.65', hotfixFile?: string) {
  return {
    app: {
      version,
      hotfix: {
        file: hotfixFile ?? `app/darwin-arm64/xdt-maker-${version}.zip`,
        sha256: 'abc',
        size: 123,
      },
    },
    claudeCode: {
      version: '1.0.0',
      file: 'claude-code/1.0.0/darwin-arm64/claude.gz',
      sha256: 'def',
      size: 456,
    },
  };
}

async function runStartupUpdate(
  options: {
    idleState?: 'active' | 'idle' | 'locked' | 'unknown';
    enabled?: boolean;
    busy?: boolean;
    platform?: NodeJS.Platform;
  } = {},
) {
  vi.useFakeTimers();
  powerMonitorGetSystemIdleState.mockReturnValue(options.idleState ?? 'idle');
  readAutoUpdateSettings.mockReturnValue({
    autoRelaunchOnIdle: options.enabled ?? true,
  });
  fetchManifest.mockResolvedValue(
    options.platform === 'linux' ? linuxInstallerManifest() : updateManifest(),
  );
  download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
    fs.mkdirSync(path.join(TEST_USER_DATA, 'updates'), { recursive: true });
    fs.writeFileSync(targetPath, 'update');
    return { path: targetPath, size: 123 };
  });

  const service = await freshUpdateService(options.platform ?? 'darwin');
  if (options.busy) service.setUpdateAutoRelaunchBusyProbe(() => true);
  service.initUpdateService();
  const handler = ipcHandlers.get('update-check-startup');
  if (!handler) throw new Error('update-check-startup handler not registered');
  try {
    return await handler();
  } finally {
    service.stopUpdateService();
  }
}

function linuxInstallerManifest(version = '0.0.65') {
  return {
    app: {
      version,
      installer: {
        file: `app/linux-x64/cindy-${version}-amd64.deb`,
        sha256: 'abc',
        size: 123,
      },
    },
  };
}

function expectProbeFailureLog(
  label: string,
  fields: { reason: string; status: number | null; code: string | null; signal: string | null },
  leakedPath: string,
): void {
  const detail = logError.mock.calls.find((call) => call[0] === label)?.[1];
  expect(typeof detail).toBe('string');
  const text = String(detail);
  expect(text).not.toContain(leakedPath);
  expect(text).not.toContain('devuser');
  expect(text).not.toContain('Command failed');
  expect(JSON.parse(text)).toEqual({ ...fields, path: TEST_EXE });
  expect(maskPath).toHaveBeenCalledWith(TEST_EXE);
}

describe('checkForUpdate Linux installer flow', () => {
  it('keeps a staged update ready when the Debian ownership check fails', async () => {
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, 'deb');
      return { path: targetPath, size: 123 };
    });
    const leakedPath = '/home/devuser/custom-builds/Cindy';
    checkDebianManagedInstallation.mockReturnValue({
      status: 'error',
      error: Object.assign(new Error(`Command failed: /usr/bin/dpkg-query -S ${leakedPath}`), {
        code: 'ETIMEDOUT', status: null, signal: 'SIGTERM',
      }),
    });
    const service = await freshUpdateService('linux', 'x64');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    service.initUpdateService();
    try {
      await expect(service.checkForUpdate(linuxInstallerManifest())).resolves.toBe('ready');
      ipcListeners.get('update-relaunch')?.({}, 'dark');
      await vi.waitFor(() => expect(ipcHandlers.get('update-get-status')?.()).toMatchObject({
        status: 'ready', version: '0.0.65', errorCode: undefined,
      }));
      const info = JSON.parse(fs.readFileSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'), 'utf8'));
      expect(info.applyAttempts).toBeUndefined();
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', info.fileName))).toBe(true);
      expect(spawnProcess).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();
      expect(logError.mock.calls.map((call) => String(call[0]))).toContain(
        'Linux Debian ownership check failed: %s',
      );
      expectProbeFailureLog('Linux Debian ownership check failed: %s', {
        reason: 'timeout', status: null, code: 'ETIMEDOUT', signal: 'SIGTERM',
      }, leakedPath);
    } finally {
      service.stopUpdateService();
      exitSpy.mockRestore();
    }
  });

  it('keeps the staged update when the Debian recheck fails after preflight', async () => {
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, 'deb');
      return { path: targetPath, size: 123 };
    });
    const leakedPath = '/home/devuser/custom-builds/Cindy';
    checkDebianManagedInstallation
      .mockReturnValueOnce({ status: 'managed' })
      .mockReturnValueOnce({
        status: 'error',
        error: Object.assign(new Error(`Command failed: /usr/bin/dpkg-query -S ${leakedPath}`), {
          status: 2, signal: null,
        }),
      });
    const service = await freshUpdateService('linux', 'x64');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    service.initUpdateService();
    try {
      const manifest = linuxInstallerManifest();
      manifest.app.installer.sha256 = 'ab'.repeat(32);
      await expect(service.checkForUpdate(manifest)).resolves.toBe('ready');
      ipcListeners.get('update-relaunch')?.({}, 'dark');
      await vi.waitFor(() => expect(logError.mock.calls.map((call) => String(call[0]))).toContain(
        'Linux Debian ownership recheck failed: %s',
      ));
      const info = JSON.parse(fs.readFileSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'), 'utf8'));
      expect(checkDebianManagedInstallation).toHaveBeenCalledTimes(2);
      expect(info.applyAttempts).toBeUndefined();
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', info.fileName))).toBe(true);
      expect(ipcHandlers.get('update-get-status')?.()).toMatchObject({
        status: 'ready', version: '0.0.65', errorCode: undefined,
      });
      expect(exitSpy).not.toHaveBeenCalled();
      expect(logError.mock.calls.map((call) => String(call[0]))).toContain(
        'Linux Debian ownership recheck failed: %s',
      );
      expectProbeFailureLog('Linux Debian ownership recheck failed: %s', {
        reason: 'query-failed', status: 2, code: null, signal: null,
      }, leakedPath);
    } finally {
      service.stopUpdateService();
      exitSpy.mockRestore();
    }
  });

  it.each([
    { name: 'an unmanaged Linux installation', debian: 'not-managed' as const, pkexec: true },
    { name: 'a system .deb without pkexec', debian: 'managed' as const, pkexec: false },
  ])('does not quit or increment attempts for $name', async ({ debian, pkexec }) => {
    checkDebianManagedInstallation.mockReturnValue({ status: debian });
    hasLinuxPkexec.mockReturnValue(pkexec);
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, 'deb');
      return { path: targetPath, size: 123 };
    });
    const service = await freshUpdateService('linux', 'x64');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    service.initUpdateService();
    try {
      await expect(service.checkForUpdate(linuxInstallerManifest())).resolves.toBe('ready');
      ipcListeners.get('update-relaunch')?.({}, 'dark');
      await vi.waitFor(() => expect(ipcHandlers.get('update-get-status')?.()).toMatchObject({
        status: 'ready', errorCode: 'linux_installation_unsupported',
      }));
      const info = JSON.parse(fs.readFileSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'), 'utf8'));
      expect(info.applyAttempts).toBeUndefined();
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', info.fileName))).toBe(true);
      expect(spawnProcess).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();
      expect(service.isUpdateRelaunchImminent()).toBe(false);
    } finally {
      service.stopUpdateService();
      exitSpy.mockRestore();
    }
  });

  it('downloads the Linux installer .deb instead of a hotfix zip', async () => {
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.join(TEST_USER_DATA, 'updates'), { recursive: true });
      fs.writeFileSync(targetPath, 'deb');
      return { path: targetPath, size: 123 };
    });
    const { checkForUpdate, getUpdateStatus } = await freshUpdateService('linux', 'x64');

    const result = await checkForUpdate(linuxInstallerManifest('9.9.9'));

    expect(result).toBe('ready');
    expect(getUpdateStatus()).toBe('ready');
    expect(download).toHaveBeenCalledTimes(1);
    expect(download.mock.calls[0]?.[0]).toMatchObject({
      url: expect.stringContaining('cindy-9.9.9-amd64.deb'),
      sha256: 'abc',
    });
  });

  it('ignores a Linux hotfix zip and stays idle without an installer', async () => {
    const { checkForUpdate, getUpdateStatus } = await freshUpdateService('linux', 'x64');

    const result = await checkForUpdate({
      app: {
        version: '9.9.9',
        hotfix: {
          file: 'app/linux-x64/app.hotfix.zip',
          sha256: 'abc',
          size: 123,
        },
      },
    });

    expect(result).toBe('idle');
    expect(getUpdateStatus()).toBe('idle');
    expect(download).not.toHaveBeenCalled();
  });

  const currentRegion: TestLinuxInstallation['region'] = CURRENT_CINDY_REGION === 'cn' ? 'cn' : 'global';
  const otherRegion: TestLinuxInstallation['region'] = currentRegion === 'cn' ? 'global' : 'cn';
  const userInstall: TestLinuxInstallation = {
    prefix: '/home/u/.local/opt/cindy', current: 'releases/0.0.64', region: currentRegion,
  };
  it('allows peer idle install on Linux after missing user-install tools are fixed without restarting', async () => {
    vi.useFakeTimers();
    const manifest = linuxInstallerManifest('0.0.65');
    manifest.app.installer.sha256 = 'ab'.repeat(32);
    fetchManifest.mockResolvedValue(manifest);
    checkDebianManagedInstallation.mockReturnValue({ status: 'not-managed' });
    recognizeLinuxUserInstallation.mockReturnValue(userInstall);
    findLinuxUserInstallation.mockReturnValue(userInstall);
    missingLinuxUserInstallTools.mockReturnValue(['bsdtar']);
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, 'deb');
      return { path: targetPath, size: 123 };
    });
    const { createPeerAppUpdateHandler, peerIdleWait, PEER_APP_UPDATE_APPLY_DELAY_MS } = await import('../device-link/peerAppUpdate');
    const service = await freshUpdateService('linux', 'x64');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    service.initUpdateService();
    const handler = createPeerAppUpdateHandler({
      platform: 'linux',
      runtimeKind: 'desktop',
      appVersion: () => appGetVersion(),
      check: (options) => service.checkAppUpdateForAgent(options),
      apply: (options) => service.applyConfirmedAppUpdateForAgent(options),
      isBusy: async () => false,
      captureScope: () => () => true,
      readIdleWait: async (deviceId, targetVersion) => peerIdleWait(
        await service.readIdleInstallBlockReasonForPeer(deviceId, targetVersion),
        { tasksRunning: async () => false, remotelyUsed: () => false },
      ),
      readPolicy: () => service.readAutoUpdatePolicyForPeer(),
      now: () => Date.now(),
      log: { info: () => {}, warn: () => {} },
    });
    try {
      await expect(service.checkForUpdate(manifest)).resolves.toBe('ready');
      ipcListeners.get('update-relaunch')?.({}, 'dark');
      await vi.waitFor(() => expect(ipcHandlers.get('update-get-status')?.()).toMatchObject({
        status: 'ready',
        errorCode: 'linux_installation_unsupported',
      }));

      missingLinuxUserInstallTools.mockReturnValue([]);
      powerMonitorGetSystemIdleState.mockReturnValue('idle');
      powerMonitorGetSystemIdleTime.mockReturnValue(600);

      await expect(service.readIdleInstallBlockReasonForPeer('studio')).resolves.toBeNull();
      await handler.handle({ action: 'install', expectedVersion: '0.0.65', whenIdle: true }, 'studio', 'Studio Mac');
      await vi.advanceTimersByTimeAsync(PEER_APP_UPDATE_APPLY_DELAY_MS + 1_000);
      await vi.waitFor(() => expect(spawnProcess).toHaveBeenCalledOnce());
      expect(ipcHandlers.get('update-get-status')?.()).toMatchObject({
        status: 'ready',
        errorCode: undefined,
      });
    } finally {
      handler.dispose();
      service.stopUpdateService();
      exitSpy.mockRestore();
    }
  });

  it('does not defer IM startup when a user install cannot apply unattended', async () => {
    checkDebianManagedInstallation.mockReturnValue({ status: 'not-managed' });
    recognizeLinuxUserInstallation.mockReturnValue(userInstall);
    findLinuxUserInstallation.mockReturnValue(userInstall);
    missingLinuxUserInstallTools.mockReturnValue(['bsdtar']);
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, 'deb');
      return { path: targetPath, size: 123 };
    });
    const service = await freshUpdateService('linux', 'x64');
    service.initUpdateService();
    try {
      await expect(service.checkForUpdate(linuxInstallerManifest())).resolves.toBe('ready');
      expect(service.isUpdateRelaunchImminent()).toBe(false);
    } finally {
      service.stopUpdateService();
    }
  });

  it.each([
    { name: 'a system .deb', recognized: null, strict: null, missingTools: [], action: 'none' },
    { name: 'a passwordless system .deb', recognized: null, strict: null, missingTools: [], preauthorized: true, action: 'relaunch' },
    { name: 'a user install', recognized: userInstall, strict: userInstall, missingTools: [], action: 'relaunch' },
    { name: 'a user install missing bsdtar', recognized: userInstall, strict: userInstall, missingTools: ['bsdtar'], action: 'none' },
  ])('applies a staged Linux update at startup only for $name', async ({ recognized, strict, missingTools, preauthorized, action }) => {
    checkDebianManagedInstallation.mockReturnValue({ status: 'managed' });
    isLinuxPkexecPreauthorized.mockReturnValue(preauthorized ?? false);
    recognizeLinuxUserInstallation.mockReturnValue(recognized);
    findLinuxUserInstallation.mockReturnValue(strict);
    missingLinuxUserInstallTools.mockReturnValue(missingTools);
    await expect(runStartupUpdate({ platform: 'linux' })).resolves.toMatchObject({
      hasUpdate: true,
      action,
      version: '0.0.65',
    });
  });

  it.each([
    { name: 'a system .deb', recognized: null, expected: false },
    { name: 'a passwordless system .deb', recognized: null, preauthorized: true, expected: true },
    { name: 'a passwordless system .deb without pkexec', recognized: null, preauthorized: true, pkexec: false, expected: false },
    { name: 'a user install', recognized: userInstall, expected: true },
    { name: 'a user install of another region', recognized: { ...userInstall, region: otherRegion }, expected: false },
  ])('tells Settings whether idle install can work for $name', async ({ recognized, preauthorized, pkexec, expected }) => {
    checkDebianManagedInstallation.mockReturnValue({ status: 'managed' });
    isLinuxPkexecPreauthorized.mockReturnValue(preauthorized ?? false);
    hasLinuxPkexec.mockReturnValue(pkexec ?? true);
    recognizeLinuxUserInstallation.mockReturnValue(recognized);
    const service = await freshUpdateService('linux', 'x64');
    service.initUpdateService();
    try {
      expect(ipcHandlers.get('update-auto-settings-get')?.()).toMatchObject({
        unattendedInstallSupported: expected,
      });
    } finally {
      service.stopUpdateService();
    }
  });

  it.each(['x64', 'arm64'])('allows the xd org beta default on Linux %s', async (arch) => {
    tryEnableUncustomizedBetaAtomic.mockReset();
    tryEnableUncustomizedBetaAtomic.mockResolvedValue(true);
    const { enableUncustomizedBetaChannel } = await freshUpdateService('linux', arch);

    await expect(enableUncustomizedBetaChannel()).resolves.toBe(true);
    expect(tryEnableUncustomizedBetaAtomic).toHaveBeenCalledOnce();
  });

  it('refuses the xd org beta default on unsupported Linux architectures without writing to disk', async () => {
    tryEnableUncustomizedBetaAtomic.mockReset();
    const { enableUncustomizedBetaChannel } = await freshUpdateService('linux', 'ia32');

    await expect(enableUncustomizedBetaChannel()).resolves.toBe(false);
    expect(tryEnableUncustomizedBetaAtomic).not.toHaveBeenCalled();
  });

  it.each(['x64', 'arm64'])('allows the beta channel setting to be written on Linux %s', async (arch) => {
    const service = await freshUpdateService('linux', arch);
    service.initUpdateService();
    try {
      const setHandler = ipcHandlers.get('update-channel-settings-set');
      expect(setHandler).toBeTypeOf('function');

      await expect(
        setHandler?.({ sender: { id: 1 } }, { enableBeta: true }),
      ).resolves.toBeDefined();
      expect(writeEnableBeta).toHaveBeenCalledWith(true);
    } finally {
      service.stopUpdateService();
    }
  });

  it('rejects beta channel setting writes on unsupported Linux architectures', async () => {
    const service = await freshUpdateService('linux', 'ia32');
    service.initUpdateService();
    try {
      const setHandler = ipcHandlers.get('update-channel-settings-set');
      expect(setHandler).toBeTypeOf('function');

      await expect(
        setHandler?.({ sender: { id: 1 } }, { enableBeta: true }),
      ).rejects.toThrow('This build does not support the beta update channel');
      expect(writeEnableBeta).not.toHaveBeenCalled();
    } finally {
      service.stopUpdateService();
    }
  });

  it.each([
    { arch: 'x64', expected: true },
    { arch: 'arm64', expected: true },
    { arch: 'ia32', expected: false },
  ])('reports a persisted beta setting correctly on Linux $arch', async ({ arch, expected }) => {
    readUpdateChannelSettings.mockReturnValue({
      enableBeta: true,
      orgDefaultEnableBeta: false,
    });
    const service = await freshUpdateService('linux', arch);
    service.initUpdateService();
    try {
      const getHandler = ipcHandlers.get('update-channel-settings-get');
      expect(getHandler).toBeTypeOf('function');

      expect(getHandler?.({ sender: { id: 1 } })).toMatchObject({ enableBeta: expected });
    } finally {
      service.stopUpdateService();
    }
  });
});

describe('checkForUpdate 版本无关(占位 0.0.0)打包豁免', () => {
  it('占位版本 0.0.0 时直接 idle,不拉 manifest 不下载(即便传入含热更的 manifest)', async () => {
    appGetVersion.mockReturnValue('0.0.0');
    const { checkForUpdate, getUpdateStatus } = await freshUpdateService('darwin');

    const result = await checkForUpdate(updateManifest('9.9.9'));

    expect(result).toBe('idle');
    expect(getUpdateStatus()).toBe('idle');
    expect(fetchManifest).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
  });

  it('update-check-startup 同样豁免:即便本地残留已下好的 patch 也不触发 relaunch', async () => {
    appGetVersion.mockReturnValue('0.0.0');
    fetchManifest.mockResolvedValue(null);
    const updatesDir = path.join(TEST_USER_DATA, 'updates');
    fs.mkdirSync(updatesDir, { recursive: true });
    fs.writeFileSync(path.join(updatesDir, 'stale.zip'), 'zip');
    fs.writeFileSync(
      path.join(updatesDir, 'patch-info.json'),
      JSON.stringify({ version: '9.9.9', fileName: 'stale.zip', sha256: 'abc' }),
    );

    const service = await freshUpdateService('win32');
    service.initUpdateService();
    try {
      const handler = ipcHandlers.get('update-check-startup');
      if (!handler) throw new Error('update-check-startup handler not registered');
      const reply = (await handler()) as { hasUpdate: boolean; action: string };
      expect(reply.hasUpdate).toBe(false);
      expect(reply.action).toBe('none');
      expect(service.getUpdateStatus()).toBe('idle');
      expect(download).not.toHaveBeenCalled();
    } finally {
      service.stopUpdateService();
      fs.rmSync(updatesDir, { recursive: true, force: true });
    }
  });

  it('0.0.0-dev 形态同样豁免;真实版本不受影响', async () => {
    appGetVersion.mockReturnValue('0.0.0-dev');
    const service = await freshUpdateService('win32');
    expect(await service.checkForUpdate(updateManifest('9.9.9'))).toBe('idle');
    expect(download).not.toHaveBeenCalled();

    expect(service.isVersionlessAppVersion('0.0.0')).toBe(true);
    expect(service.isVersionlessAppVersion('0.0.0-dev')).toBe(true);
    expect(service.isVersionlessAppVersion('0.0.1')).toBe(false);
    expect(service.isVersionlessAppVersion('1.0.0')).toBe(false);
  });
});

describe('personal version app update policy', () => {
  it('skips app checks, background polling and relaunch even with an ordinary version number', async () => {
    appGetVersion.mockReturnValue('1.2.3');
    const service = await freshUpdateService('win32');
    const identity = await import('../cindy-make/versionRuntimeIdentity');
    identity.setCindyPersonalRuntime(true);
    try {
      service.initUpdateService();
      expect(await service.checkForUpdate(updateManifest('9.9.9'))).toBe('idle');
      expect(await ipcHandlers.get('update-check-startup')!()).toMatchObject({ hasUpdate: false, action: 'none' });
      ipcListeners.get('update-relaunch')!({}, 'dark');
      expect(fetchManifest).not.toHaveBeenCalled();
      expect(download).not.toHaveBeenCalled();
      expect(powerMonitorOn).not.toHaveBeenCalled();
      expect(spawnProcess).not.toHaveBeenCalled();
      expect(appQuit).not.toHaveBeenCalled();
    } finally {
      service.stopUpdateService();
      identity.setCindyPersonalRuntime(false);
    }
  });
});


describe('small Mac updates', () => {
  const version = '0.0.65';
  const partsBase = `cindy-${version}-arm64-parts`;
  const fullName = `cindy-${version}-arm64-hotfix.zip`;
  const engine = 'Contents/Resources/engine';
  const digest = (content: string | Buffer) => createHash('sha256').update(content).digest('hex');
  const published = (file: string, content: string | Buffer) => ({ file, sha256: digest(content), size: content.length });
  const engineArchive = gzipSync('new engine');
  const edges = 'signed again';
  const plist = (shown: string) => JSON.stringify({ CFBundleIdentifier: 'com.example.cindy', CFBundleShortVersionString: shown });
  const small = JSON.stringify({ 'Contents/Info.plist': plist(version) });
  const index = JSON.stringify({
    schemaVersion: 1, version, arch: 'arm64', app: 'Cindy.app', package: published(`${partsBase}.zip`, small),
    files: [{
      path: engine, mode: 0o644, size: `new engine${edges}`.length, sha256: digest(`new engine${edges}`),
      head: 0, tail: edges.length, bodySha256: digest('new engine'), part: published('cindy-part-engine.gz', engineArchive),
    }],
  });
  const full = 'full package '.repeat(200);
  const served: Record<string, string | Buffer> = {
    [`${partsBase}.json`]: index, [`${partsBase}.zip`]: small, 'cindy-part-engine.gz': engineArchive, [fullName]: full,
  };
  const updates = (...names: string[]) => path.join(TEST_USER_DATA, 'updates', ...names);
  const patchInfo = () => JSON.parse(fs.readFileSync(updates('patch-info.json'), 'utf8'));
  const requested = () => download.mock.calls.map(([{ url }]) => path.basename(url));
  let currentManifest: ReturnType<typeof manifest>;

  function manifest() {
    return { app: { version, hotfix: {
      ...published(`hotfix/darwin-arm64/${fullName}`, full),
      parts: published(`hotfix/darwin-arm64/parts/${partsBase}.json`, index),
    } } };
  }

  async function installScript(service: Awaited<ReturnType<typeof freshUpdateService>>) {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      ipcListeners.get('update-relaunch')?.({}, 'dark');
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
      return fs.readFileSync(macJobFile(spawnProcess.mock.calls[0]![1], 'update.sh'), 'utf8');
    } finally {
      exit.mockRestore();
      service.stopUpdateService();
    }
  }

  beforeEach(() => {
    acquirePiSubagentLaunchFenceSpy.mockResolvedValue(async () => {});
    stopAllPiSubagentRunsForExitSpy.mockResolvedValue(true);
    hasActivePiSubagentRunsSyncSpy.mockReturnValue(false);
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
    fetchManifest.mockResolvedValue(manifest());
    const installed = path.join(TEST_ROOT, 'Cindy.app', engine);
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.writeFileSync(installed, 'old engine');
    fs.writeFileSync(path.join(TEST_ROOT, 'Cindy.app/Contents/Info.plist'), plist('0.0.64'));
    runMacTool.mockReset().mockImplementation((command, args) => {
      const [, key, archive, directory] = args;
      if (command === '/usr/bin/zipinfo') return '3 files, 300 bytes uncompressed';
      if (command === '/usr/bin/plutil') return JSON.parse(fs.readFileSync(args.at(-1)!, 'utf8'))[key];
      if (command !== '/usr/bin/ditto') return;
      fs.mkdirSync(path.join(directory, 'Cindy.app/Contents/Resources'), { recursive: true });
      for (const [name, content] of Object.entries(JSON.parse(fs.readFileSync(archive, 'utf8')) as Record<string, string>)) {
        fs.writeFileSync(path.join(directory, 'Cindy.app', name), content);
      }
      fs.writeFileSync(path.join(directory, 'update-edges.bin'), edges);
    });
    download.mockImplementation(async ({ url, targetPath, onProgress }: DownloadOptions) => {
      const content = served[path.basename(url)]!;
      fs.writeFileSync(targetPath, content);
      onProgress?.({ loaded: content.length, total: content.length, percent: 100, speedBps: 0 });
      return { path: targetPath, size: content.length, sha256: digest(content) };
    });
  });

  it('downloads the changed parts, reports them as one download and installs the prepared app', async () => {
    const send = vi.fn();
    browserWindowGetAllWindows.mockReturnValue([{ isDestroyed: () => false, destroy: vi.fn(), webContents: { send } }] as never);
    const service = await freshUpdateService('darwin', 'arm64');
    service.initUpdateService();
    await expect(service.checkForUpdate()).resolves.toBe('ready');

    expect(requested()).toEqual([`${partsBase}.json`, `${partsBase}.zip`, 'cindy-part-engine.gz']);
    expect(download.mock.calls[2]![0].url).toBe(`${CDN_EXTERNAL_BASE_URL}/hotfix/darwin-arm64/parts/cindy-part-engine.gz`);
    const total = index.length + small.length + engineArchive.length;
    const progress = send.mock.calls.filter(([channel]) => channel === 'app-update-progress').map(([, payload]) => payload);
    const percents = progress.map((payload) => payload.progress);
    expect(percents).toEqual([...percents].sort((a, b) => a - b));
    expect(progress.filter((payload) => payload.received > 0).every((payload) => payload.total === total)).toBe(true);
    expect(progress.at(-1)).toMatchObject({ progress: 100, received: total });
    expect(patchInfo()).toMatchObject({ version, fileName: `${partsBase}.zip`, sha256: digest(small) });
    expect(fs.readFileSync(updates(partsBase, 'Cindy.app', engine), 'utf8')).toBe(`new engine${edges}`);
    expect(fs.readFileSync(path.join(TEST_ROOT, 'Cindy.app', engine), 'utf8')).toBe('old engine');

    const script = await installScript(service);
    expect(script).toContain(`NEW_APP="${updates(partsBase, 'Cindy.app')}"`);
    expect(script).not.toContain('for candidate in');
    expect(script).not.toContain('ditto');
  });

  it('downloads the full package in the same check when the small update cannot be used', async () => {
    const unpack = runMacTool.getMockImplementation()!;
    runMacTool.mockImplementation((command, args) => {
      if (args[0] === '--verify') throw new Error('signature rejected');
      return unpack(command, args);
    });
    const service = await freshUpdateService('darwin', 'arm64');
    service.initUpdateService();
    await expect(service.checkForUpdate()).resolves.toBe('ready');

    expect(requested().slice(-2)).toEqual(['cindy-part-engine.gz', fullName]);
    expect(patchInfo()).toMatchObject({ fileName: fullName, sha256: digest(full) });
    expect(fs.existsSync(updates(partsBase))).toBe(false);
    expect(fs.existsSync(updates(`${partsBase}.zip`))).toBe(false);
    expect(await installScript(service)).toContain(`ditto -x -k "${updates(fullName)}"`);
  });

  it.each([
    ['another version', false, (app: string) => fs.writeFileSync(path.join(app, 'Contents/Info.plist'), plist('0.0.63'))],
    ['a version without the Host', true, () => {}],
  ] as const)('refuses to install a prepared app that was replaced with %s, then downloads the full package', async (_name, requiresManagedHost, replace) => {
    fetchManifest.mockResolvedValue({ app: { version, hotfix: { ...manifest().app.hotfix, managedHost: true } } });
    const release = 'Contents/Resources/cindy-host/release.json';
    const unpack = runMacTool.getMockImplementation()!;
    runMacTool.mockImplementation((command, args) => {
      const output = unpack(command, args);
      if (command === '/usr/bin/ditto') {
        fs.mkdirSync(path.dirname(path.join(args[3]!, 'Cindy.app', release)));
        for (const name of [release, release.replace('release', 'SHA256SUMS')]) fs.writeFileSync(path.join(args[3]!, 'Cindy.app', name), '{}');
      }
      return output;
    });
    const service = await freshUpdateService('darwin', 'arm64');
    service.initUpdateService({ hostClientMode: requiresManagedHost, requiresManagedHost });
    try {
      await expect(service.checkForUpdate()).resolves.toBe('ready');
      expect(requested()).not.toContain(fullName);
      const prepared = updates(partsBase, 'Cindy.app');
      if (requiresManagedHost) fs.rmSync(path.join(prepared, release));
      replace(prepared);
      ipcListeners.get('update-relaunch')?.({}, 'dark');
      await vi.waitFor(() => expect(fs.existsSync(updates(partsBase))).toBe(false));
      expect(spawnProcess).not.toHaveBeenCalled();
      await expect(service.checkForUpdate()).resolves.toBe('ready');
      expect(requested().at(-1)).toBe(fullName);
    } finally {
      service.stopUpdateService();
    }
  });

  it('waits for the next check when the network fails, without starting the full download', async () => {
    const serve = download.getMockImplementation()!;
    const service = await freshUpdateService('darwin', 'arm64');
    const { DownloadError } = await import('../downloader/index');
    download.mockImplementationOnce(serve).mockRejectedValueOnce(new DownloadError('NETWORK', 'offline'));
    await expect(service.checkForUpdate()).resolves.toBe('download_failed');
    expect(requested()).not.toContain(fullName);
    await expect(service.checkForUpdate()).resolves.toBe('ready');
    expect(requested()).not.toContain(fullName);
  });

  it('keeps a prepared app across restarts and checks again when it is gone', async () => {
    let service = await freshUpdateService('darwin', 'arm64');
    await service.checkForUpdate();
    download.mockClear();
    service = await freshUpdateService('darwin', 'arm64');
    service.initUpdateService();
    await expect(ipcHandlers.get('update-check-startup')?.()).resolves.toMatchObject({ hasUpdate: true, version });
    expect(download).not.toHaveBeenCalled();
    service.stopUpdateService();

    fs.rmSync(updates(partsBase, 'Cindy.app'), { recursive: true });
    service = await freshUpdateService('darwin', 'arm64');
    service.initUpdateService();
    await ipcHandlers.get('update-check-startup')?.();
    await vi.waitFor(() => expect(requested()).toContain(`${partsBase}.json`));
    service.stopUpdateService();
  });

  it.each([
    ['an earlier installation of this version did not finish', () => {
      fs.mkdirSync(updates(), { recursive: true });
      fs.writeFileSync(updates('patch-info.json'), JSON.stringify({ version, fileName: `${partsBase}.zip`, enableBeta: false, applyAttempts: 1 }));
    }, 'darwin'],
    ['the update changes the chip version', () => { nativeArmManifests.add(currentManifest); }, 'darwin'],
    ['this is Windows', () => {}, 'win32'],
  ] as const)('uses the full package when %s', async (_name, prepare, platform) => {
    currentManifest = manifest();
    fetchManifest.mockResolvedValue(currentManifest);
    prepare();
    const service = await freshUpdateService(platform, 'arm64');
    service.initUpdateService();
    try {
      await expect(service.checkForUpdate()).resolves.toBe('ready');
      expect(requested()).toEqual([fullName]);
    } finally {
      service.stopUpdateService();
    }
  });
});

describe('native architecture switch for Rosetta-translated macOS builds', () => {
  function armManifest(version = '0.0.64') {
    const manifest = updateManifest(version, `app/darwin-arm64/xdt-maker-${version}-arm64.zip`);
    nativeArmManifests.add(manifest);
    return manifest;
  }

  function stagePatch(patch: Record<string, unknown>) {
    const updatesDir = path.join(TEST_USER_DATA, 'updates');
    const patchPath = path.join(updatesDir, 'staged.zip');
    fs.mkdirSync(updatesDir, { recursive: true });
    fs.writeFileSync(patchPath, 'update');
    fs.writeFileSync(path.join(updatesDir, 'patch-info.json'), JSON.stringify({
      version: '0.0.64', fileName: 'staged.zip', sha256: 'abc', enableBeta: false, ...patch,
    }));
    return patchPath;
  }

  beforeEach(() => {
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, 'update');
      return { path: targetPath, size: 123 };
    });
  });

  it('stages and applies the same-version arm64 package when translated', async () => {
    runningTranslated.mockReturnValue(true);
    const service = await freshUpdateService('darwin', 'x64');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    service.initUpdateService();
    try {
      await expect(service.checkForUpdate(armManifest())).resolves.toBe('ready');
      expect(download).toHaveBeenCalledOnce();
      const info = JSON.parse(fs.readFileSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'), 'utf8'));
      expect(info).toMatchObject({ version: '0.0.64', targetArch: 'arm64' });

      ipcListeners.get('update-relaunch')?.({}, 'dark');
      await vi.waitFor(() => { expect(spawnProcess).toHaveBeenCalledOnce(); });
    } finally {
      service.stopUpdateService();
      exitSpy.mockRestore();
    }
  });

  it('does not write a relogin flag for a same-version switch', async () => {
    runningTranslated.mockReturnValue(true);
    const service = await freshUpdateService('darwin', 'x64');
    const manifest = armManifest();
    Object.assign(manifest.app, { requireRelogin: true });

    await expect(service.checkForUpdate(manifest)).resolves.toBe('ready');

    expect(fs.existsSync(path.join(TEST_USER_DATA, 'relogin-required.flag'))).toBe(false);
    const info = JSON.parse(fs.readFileSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'), 'utf8'));
    expect(info.requireRelogin).toBe(false);
  });

  it('does not offer a staged same-version switch to the Agent update flow', async () => {
    runningTranslated.mockReturnValue(true);
    const service = await freshUpdateService('darwin', 'x64');
    const manifest = armManifest();
    fetchManifest.mockResolvedValue(manifest);

    await expect(service.checkForUpdate(manifest)).resolves.toBe('ready');

    expect(await service.checkAppUpdateForAgent()).toMatchObject({
      status: 'no_installable_update', currentVersion: '0.0.64',
    });
  });

  it.each([
    ['a native Intel Mac', false, true],
    ['an x64 manifest under translation', true, false],
  ])('keeps rejecting same-version packages on %s', async (_label, translated, fromArmManifest) => {
    runningTranslated.mockReturnValue(translated);
    const service = await freshUpdateService('darwin', 'x64');
    const manifest = fromArmManifest ? armManifest() : updateManifest('0.0.64');

    await expect(service.checkForUpdate(manifest)).resolves.toBe('idle');

    expect(download).not.toHaveBeenCalled();
  });

  it('keeps a staged arm64 switch across an offline restart and clears it once native', async () => {
    fetchManifest.mockResolvedValue(null);
    runningTranslated.mockReturnValue(true);
    const patchPath = stagePatch({ targetArch: 'arm64' });
    let service = await freshUpdateService('darwin', 'x64');
    service.initUpdateService();
    try {
      await expect(ipcHandlers.get('update-check-startup')?.()).resolves.toMatchObject({
        hasUpdate: true, action: 'relaunch', version: '0.0.64',
      });
    } finally {
      service.stopUpdateService();
    }

    runningTranslated.mockReturnValue(false);
    service = await freshUpdateService('darwin', 'arm64');
    service.initUpdateService();
    try {
      await expect(ipcHandlers.get('update-check-startup')?.()).resolves.toMatchObject({ hasUpdate: false });
      expect(fs.existsSync(patchPath)).toBe(false);
    } finally {
      service.stopUpdateService();
    }
  });

  it('supersedes a staged x64 update with same-version arm64 on remote install instead of launching old x64', async () => {
    const { createPeerAppUpdateHandler, PEER_APP_UPDATE_APPLY_DELAY_MS } = await import('../device-link/peerAppUpdate');
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
    runningTranslated.mockReturnValue(true);
    const service = await freshUpdateService('darwin', 'x64');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const handler = createPeerAppUpdateHandler({
      platform: 'darwin',
      appVersion: () => '0.0.64',
      check: (options) => service.checkAppUpdateForAgent(options),
      apply: (options) => service.applyConfirmedAppUpdateForAgent(options),
      isBusy: async () => false,
      captureScope: () => () => true,
      now: () => Date.now(),
      log: { info: vi.fn(), warn: vi.fn() },
    });
    try {
      const x64Manifest = updateManifest('0.0.65', 'app/darwin-x64/xdt-maker-0.0.65-x64.zip');
      expect(await service.checkForUpdate(x64Manifest)).toBe('ready');
      const initialInfo = JSON.parse(
        fs.readFileSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'), 'utf8'),
      );
      expect(initialInfo.version).toBe('0.0.65');
      expect(initialInfo.targetArch).toBeUndefined();

      fetchManifest.mockResolvedValue(armManifest('0.0.65'));

      await expect(handler.handle({ action: 'status', forceRefresh: true }, 'ctrl-1', 'iPhone'))
        .resolves.toMatchObject({ state: 'available', targetVersion: '0.0.65', channelChecked: true });
      await expect(handler.handle({ action: 'install', expectedVersion: '0.0.65' }, 'ctrl-1', 'iPhone'))
        .resolves.toEqual({ version: 1, accepted: true, state: 'downloading', targetVersion: '0.0.65' });

      await vi.advanceTimersByTimeAsync(PEER_APP_UPDATE_APPLY_DELAY_MS);
      await vi.waitFor(() => { expect(spawnProcess).toHaveBeenCalledOnce(); });

      expect(download).toHaveBeenCalledTimes(2);
      const secondDownload = download.mock.calls[1]?.[0] as { targetPath: string };
      expect(secondDownload.targetPath.endsWith('xdt-maker-0.0.65-arm64.zip')).toBe(true);
      const updatedInfo = JSON.parse(
        fs.readFileSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'), 'utf8'),
      );
      expect(updatedInfo).toMatchObject({ version: '0.0.65', targetArch: 'arm64' });
      const [, spawnArgs] = (spawnProcess.mock.calls[0] ?? []) as unknown as [string, string[]];
      const script = fs.readFileSync(macJobFile(spawnArgs, 'update.sh'), 'utf8');
      expect(script).toContain('xdt-maker-0.0.65-arm64.zip');
      expect(script).not.toContain('xdt-maker-0.0.65-x64.zip');
    } finally {
      handler.dispose();
      service.stopUpdateService();
      exitSpy.mockRestore();
    }
  });

  it('refuses to launch a staged x64 update when superseding the same version to arm64 fails to download', async () => {
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
    runningTranslated.mockReturnValue(true);
    const service = await freshUpdateService('darwin', 'x64');
    const beforeRelaunch = vi.fn(async () => true);
    try {
      const x64Manifest = updateManifest('0.0.65', 'app/darwin-x64/xdt-maker-0.0.65-x64.zip');
      expect(await service.checkForUpdate(x64Manifest)).toBe('ready');
      fetchManifest.mockResolvedValue(armManifest('0.0.65'));
      download.mockRejectedValueOnce(new Error('network'));

      await expect(
        service.applyConfirmedAppUpdateForAgent({ expectedVersion: '0.0.65', beforeRelaunch }),
      ).resolves.toMatchObject({ status: 'failed', errorCode: 'download_failed' });
      expect(beforeRelaunch).not.toHaveBeenCalled();
      expect(spawnProcess).not.toHaveBeenCalled();
    } finally {
      service.stopUpdateService();
    }
  });

  it('refuses to launch when the update channel changes on disk or the target architecture changes before relaunch', async () => {
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
    runningTranslated.mockReturnValue(true);
    const service = await freshUpdateService('darwin', 'x64');
    try {
      const x64Manifest = updateManifest('0.0.65', 'app/darwin-x64/xdt-maker-0.0.65-x64.zip');
      expect(await service.checkForUpdate(x64Manifest)).toBe('ready');
      fetchManifest.mockResolvedValue(x64Manifest);

      const channelSwitchBeforeRelaunch = vi.fn(async () => true);
      readUpdateChannelSettings.mockReturnValue({ enableBeta: true, orgDefaultEnableBeta: false });
      await expect(
        service.applyConfirmedAppUpdateForAgent({
          expectedVersion: '0.0.65',
          beforeRelaunch: channelSwitchBeforeRelaunch,
        }),
      ).resolves.toMatchObject({ status: 'failed', errorCode: 'idle' });
      expect(channelSwitchBeforeRelaunch).not.toHaveBeenCalled();
      expect(spawnProcess).not.toHaveBeenCalled();

      readUpdateChannelSettings.mockReturnValue({ enableBeta: false, orgDefaultEnableBeta: false });
      expect(await service.checkForUpdate(x64Manifest)).toBe('idle');
      expect(await service.checkForUpdate(x64Manifest)).toBe('ready');
      await expect(
        service.applyConfirmedAppUpdateForAgent({
          expectedVersion: '0.0.65',
          beforeRelaunch: async () => {
            expect(await service.checkForUpdate(armManifest('0.0.65'))).toBe('ready');
            return true;
          },
        }),
      ).resolves.toMatchObject({ status: 'failed', errorCode: 'not_ready' });
      expect(spawnProcess).not.toHaveBeenCalled();
    } finally {
      service.stopUpdateService();
    }
  });
});

describe('app update forward-only policy', () => {
  it('does not download a manifest version lower than the running app', async () => {
    const service = await freshUpdateService('darwin');

    await expect(service.checkForUpdate(updateManifest('0.0.63'))).resolves.toBe('idle');

    expect(service.getUpdateStatus()).toBe('idle');
    expect(download).not.toHaveBeenCalled();
    expect(logWarn.mock.calls.map((call) => String(call[0]))).toContain(
      'Skipping app downgrade from %s to %s',
    );
  });

  it('fails closed when the manifest app version is not valid SemVer', async () => {
    const service = await freshUpdateService('darwin');

    await expect(service.checkForUpdate(updateManifest('not-semver'))).resolves.toBe(
      'manifest_failed',
    );

    expect(service.getUpdateStatus()).toBe('idle');
    expect(download).not.toHaveBeenCalled();
  });

  it.each(['0.0.63', 'not-semver'])(
    'does not apply an offline non-upgrade staged patch (%s)',
    async (patchVersion) => {
      vi.useFakeTimers();
      fetchManifest.mockResolvedValue(null);
      const updatesDir = path.join(TEST_USER_DATA, 'updates');
      const patchPath = path.join(updatesDir, 'staged.zip');
      const flagPath = path.join(TEST_USER_DATA, 'relogin-required.flag');
      fs.mkdirSync(updatesDir, { recursive: true });
      fs.writeFileSync(patchPath, 'update');
      fs.writeFileSync(
        path.join(updatesDir, 'patch-info.json'),
        JSON.stringify({
          version: patchVersion,
          fileName: 'staged.zip',
          sha256: 'abc',
          requireRelogin: true,
          enableBeta: false,
        }),
      );
      fs.writeFileSync(flagPath, JSON.stringify({ version: patchVersion }));

      const service = await freshUpdateService('darwin');
      service.initUpdateService();
      try {
        const handler = ipcHandlers.get('update-check-startup');
        await expect(handler?.()).resolves.toMatchObject({
          hasUpdate: false,
          action: 'none',
          error: 'manifest_failed',
        });
        expect(service.getUpdateStatus()).toBe('idle');
        expect(fs.existsSync(patchPath)).toBe(false);
        expect(fs.existsSync(path.join(updatesDir, 'patch-info.json'))).toBe(false);
        expect(fs.existsSync(flagPath)).toBe(false);
      } finally {
        service.stopUpdateService();
      }
    },
  );

  it.each([1, 3])('keeps an interrupted Mac patch available for manual installation after %i attempts', async (applyAttempts) => {
    fetchManifest.mockResolvedValue(updateManifest());
    const dir = path.join(TEST_USER_DATA, 'updates');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'staged.zip'), 'update');
    fs.writeFileSync(path.join(dir, 'patch-info.json'), JSON.stringify({
      version: '0.0.65', fileName: 'staged.zip', sha256: 'abc', enableBeta: false, applyAttempts,
    }));
    const service = await freshUpdateService('darwin');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    service.initUpdateService();
    try {
      await expect(ipcHandlers.get('update-check-startup')?.()).resolves.toMatchObject({
        hasUpdate: true, action: 'none', version: '0.0.65',
      });
      expect(service.getUpdateStatus()).toBe('ready');
      await expect(ipcHandlers.get('update-relaunch-auto')?.({}, 'dark')).resolves.toMatchObject({ accepted: false });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(download).not.toHaveBeenCalled();
      expect(spawnProcess).not.toHaveBeenCalled();
      expect(exit).not.toHaveBeenCalled();
      ipcListeners.get('update-relaunch')?.({}, 'dark');
      await vi.waitFor(() => { expect(exit).toHaveBeenCalledWith(0); });
      expect(spawnProcess).toHaveBeenCalledOnce();
    } finally {
      service.stopUpdateService();
      exit.mockRestore();
    }
  });

  describe('first Mac background check after an interrupted update', () => {
    const stagedVersion = '0.0.65';
    const applyAttempts = 3;

    async function prepareColdStart(
      file: 'cached' | 'corrupt' | 'missing',
      policy: 'idle' | 'scheduled',
      latestVersion = stagedVersion,
      patchInfo: Record<string, unknown> = {},
    ) {
      vi.setSystemTime(new Date(2026, 11, 8, 2, 59));
      readAutoUpdateSettings.mockReturnValue(policy === 'scheduled'
        ? { autoRelaunchOnIdle: false, scheduledRelaunch: { hour: 3, weekdays: [0, 1, 2, 3, 4, 5, 6] } }
        : { autoRelaunchOnIdle: true });
      powerMonitorGetSystemIdleState.mockReturnValue('active');
      const payload = 'update archive';
      const sha256 = createHash('sha256').update(payload).digest('hex');
      const manifest = updateManifest(latestVersion);
      manifest.app.hotfix = { ...manifest.app.hotfix, sha256, size: payload.length };
      fetchManifest.mockResolvedValue(manifest);

      const dir = path.join(TEST_USER_DATA, 'updates');
      const infoPath = path.join(dir, 'patch-info.json');
      const fileName = path.basename(updateManifest(stagedVersion).app.hotfix.file);
      fs.mkdirSync(dir, { recursive: true });
      if (file !== 'missing') fs.writeFileSync(path.join(dir, fileName), file === 'cached' ? payload : 'corrupt archive');
      fs.writeFileSync(infoPath, JSON.stringify({
        version: stagedVersion, fileName, sha256, enableBeta: false, applyAttempts, ...patchInfo,
      }));

      const service = await freshUpdateService('darwin', 'arm64');
      acquirePiSubagentLaunchFenceSpy.mockResolvedValue(async () => {});
      stopAllPiSubagentRunsForExitSpy.mockResolvedValue(true);
      hasActivePiSubagentRunsSyncSpy.mockReturnValue(false);
      const { createDownloader } = await import('../downloader/service');
      const transfer = createDownloader();
      const request = vi.fn(async () => ({ response: new Response(payload) }));
      download.mockImplementation((options: Parameters<typeof transfer>[0]) => transfer({ ...options, request }));
      return { service, request, readInfo: () => JSON.parse(fs.readFileSync(infoPath, 'utf8')) };
    }

    it('preserves attempts when the startup IPC stages a cached Mac patch', async () => {
      const { service, request, readInfo } = await prepareColdStart('cached', 'idle');
      service.initUpdateService();
      try {
        await expect(ipcHandlers.get('update-check-startup')?.()).resolves.toMatchObject({
          hasUpdate: true, action: 'none', version: stagedVersion,
        });
        expect(download).not.toHaveBeenCalled();
        expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts });

        await expect(service.checkForUpdate(updateManifest('0.0.64'))).resolves.toBe('idle');
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.waitFor(() => expect(service.getUpdateStatus()).toBe('ready'));
        expect(request).toHaveBeenCalledOnce();
        expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts });
        await expect(ipcHandlers.get('update-relaunch-auto')?.({}, 'dark')).resolves.toMatchObject({ accepted: false });
        expect(spawnProcess).not.toHaveBeenCalled();
      } finally {
        service.stopUpdateService();
      }
    });

    it('preserves accumulated attempts after repeated failed Mac handoffs and rechecks', async () => {
      const { service, readInfo } = await prepareColdStart('cached', 'idle');
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      service.initUpdateService();
      try {
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.waitFor(() => expect(service.getUpdateStatus()).toBe('ready'));
        for (const expected of [applyAttempts + 1, applyAttempts + 2]) {
          spawnProcess.mockImplementationOnce(() => ({
            unref: vi.fn(),
            on: vi.fn((event: string, listener: (code: number) => void) => {
              if (event === 'close') queueMicrotask(() => listener(5));
            }),
          }));
          ipcListeners.get('update-relaunch')?.({}, 'dark');
          await vi.waitFor(() => expect(service.getUpdateStatus()).toBe('error'));
          expect.soft(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts: expected });

          await expect(service.checkForUpdate()).resolves.toBe('ready');
          expect.soft(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts: expected });
          await expect(ipcHandlers.get('update-relaunch-auto')?.({}, 'dark')).resolves.toMatchObject({ accepted: false });
        }
        expect(exit).not.toHaveBeenCalled();
      } finally {
        service.stopUpdateService();
        exit.mockRestore();
      }
    });

    it.each([
      ['cached', 'idle'],
      ['corrupt', 'idle'],
      ['missing', 'idle'],
      ['cached', 'scheduled'],
      ['corrupt', 'scheduled'],
    ] as const)('holds a %s patch for manual restart with %s auto-install enabled', async (file, policy) => {
      const { service, request, readInfo } = await prepareColdStart(file, policy);
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      service.initUpdateService();
      try {
        await vi.advanceTimersByTimeAsync(9_999);
        expect(fetchManifest).not.toHaveBeenCalled();
        expect(readInfo()).toMatchObject({ applyAttempts });
        await vi.advanceTimersByTimeAsync(1);
        await vi.waitFor(() => expect(service.getUpdateStatus()).toBe('ready'));
        expect(request).toHaveBeenCalledTimes(file === 'cached' ? 0 : 1);
        expect.soft(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts });

        powerMonitorGetSystemIdleState.mockReturnValue('idle');
        await vi.advanceTimersByTimeAsync(120_000);
        expect.soft(promptScheduledRelaunch).not.toHaveBeenCalled();
        expect.soft(spawnProcess).not.toHaveBeenCalled();
        expect(exit).not.toHaveBeenCalled();

        ipcListeners.get('update-relaunch')?.({}, 'dark');
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
        expect(spawnProcess).toHaveBeenCalledOnce();
      } finally {
        service.stopUpdateService();
        exit.mockRestore();
      }
    });

    it.each([
      ['a newer target', '0.0.66', {}],
      ['another channel', stagedVersion, { enableBeta: true }],
      ['an invalid saved version', stagedVersion, { version: 'not-semver' }],
      ['an invalid attempts count', stagedVersion, { applyAttempts: '3' }],
    ] as const)('does not let %s block the downloaded patch', async (_scenario, latestVersion, patchInfo) => {
      const { service, readInfo } = await prepareColdStart('missing', 'scheduled', latestVersion, patchInfo);
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      service.initUpdateService();
      try {
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.waitFor(() => expect(service.getUpdateStatus()).toBe('ready'));
        expect(readInfo()).toMatchObject({ version: latestVersion });
        expect(readInfo()).not.toHaveProperty('applyAttempts');

        await vi.advanceTimersByTimeAsync(60_000);
        expect(promptScheduledRelaunch).toHaveBeenCalledOnce();
        expect(exit).toHaveBeenCalledWith(0);
      } finally {
        service.stopUpdateService();
        exit.mockRestore();
      }
    });

    describe('manual retry stopped before handoff', () => {
      type Service = Awaited<ReturnType<typeof freshUpdateService>>;
      const infoPath = () => path.join(TEST_USER_DATA, 'updates', 'patch-info.json');
      const attemptAuto = () => ipcHandlers.get('update-relaunch-auto')?.({}, 'dark');
      let service: Service | undefined;
      let exit: { mockRestore(): void };

      beforeEach(() => {
        exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      });
      afterEach(() => {
        service?.stopUpdateService();
        service = undefined;
        exit.mockRestore();
      });

      async function boot(next: Service, status = 'ready') {
        service = next;
        next.initUpdateService();
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.waitFor(() => expect(next.getUpdateStatus()).toBe(status));
      }

      async function restart(status = 'ready') {
        service?.stopUpdateService();
        await boot(await freshUpdateService('darwin', 'arm64'), status);
      }

      async function retryWithoutConfirmedStop(whileStopping: () => unknown = () => {}) {
        stopAllPiSubagentRunsForExitSpy.mockImplementationOnce(async () => {
          await whileStopping();
          return false;
        });
        ipcListeners.get('update-relaunch')?.({}, 'dark');
        await vi.waitFor(() => expect(service?.getUpdateStatus()).toBe('error'));
        expect(ipcHandlers.get('update-get-status')?.()).toMatchObject({ errorCode: 'updater_spawn_failed' });
        expect(spawnProcess).not.toHaveBeenCalled();
      }

      it('keeps the interrupted record so a restart still waits for a manual install', async () => {
        const { service: first, request, readInfo } = await prepareColdStart('cached', 'idle');
        await boot(first);
        const before = readInfo();
        await retryWithoutConfirmedStop();
        expect(readInfo()).toEqual(before);

        await restart();
        expect(request).not.toHaveBeenCalled();
        expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts });
        await expect(attemptAuto()).resolves.toMatchObject({ accepted: false });
        powerMonitorGetSystemIdleState.mockReturnValue('idle');
        await vi.advanceTimersByTimeAsync(120_000);
        expect(spawnProcess).not.toHaveBeenCalled();

        ipcListeners.get('update-relaunch')?.({}, 'dark');
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
        expect(spawnProcess).toHaveBeenCalledOnce();
        expect(readInfo()).toMatchObject({ applyAttempts: applyAttempts + 1 });
      });

      it('keeps the interrupted record when a background check is in flight', async () => {
        const { service: first, request, readInfo } = await prepareColdStart('cached', 'idle');
        await boot(first);
        const before = readInfo();
        const manifest = await fetchManifest();
        let resolveManifest: ((value: unknown) => void) | undefined;
        fetchManifest.mockImplementationOnce(() => new Promise((resolve) => { resolveManifest = resolve; }));
        const check = first.checkForUpdate();
        await vi.waitFor(() => expect(resolveManifest).toBeTypeOf('function'));
        await retryWithoutConfirmedStop();
        expect(readInfo()).toEqual(before);
        resolveManifest?.(manifest);
        await check;

        await restart();
        expect(request).not.toHaveBeenCalled();
        expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts });
        await expect(attemptAuto()).resolves.toMatchObject({ accepted: false });
      });

      it('abandons the in-flight check when the manual stop kept the ready patch', async () => {
        const { service: first, request, readInfo } = await prepareColdStart('cached', 'idle');
        await boot(first);
        const before = readInfo();
        const manifest = await fetchManifest();
        let resolveManifest: ((value: unknown) => void) | undefined;
        fetchManifest.mockImplementationOnce(() => new Promise((resolve) => { resolveManifest = resolve; }));
        const check = first.checkForUpdate();
        await vi.waitFor(() => expect(resolveManifest).toBeTypeOf('function'));
        await retryWithoutConfirmedStop();
        resolveManifest?.({ ...manifest, app: { ...manifest.app, version: '0.0.66' } });

        await expect(check).resolves.toBe('idle');
        expect(request).not.toHaveBeenCalled();
        expect(readInfo()).toEqual(before);
      });

      it('downloads a damaged archive again while keeping the interrupted record', async () => {
        const { service: first, request, readInfo } = await prepareColdStart('cached', 'idle');
        await boot(first);
        const archive = path.join(TEST_USER_DATA, 'updates', readInfo().fileName);
        fs.writeFileSync(archive, 'damaged archive');
        await retryWithoutConfirmedStop();

        await restart();
        expect(request).toHaveBeenCalledOnce();
        expect(fs.readFileSync(archive, 'utf8')).toBe('update archive');
        expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts });
        await expect(attemptAuto()).resolves.toMatchObject({ accepted: false });
      });

      it.each([
        ['there was no earlier interruption', stagedVersion, { applyAttempts: undefined }],
        ['the interruption belongs to an older target', '0.0.66', {}],
      ] as const)('still clears the staged record when %s', async (_scenario, latestVersion, patchInfo) => {
        const { service: first, readInfo } = await prepareColdStart('missing', 'idle', latestVersion, patchInfo);
        await boot(first);
        await retryWithoutConfirmedStop();
        expect(fs.existsSync(infoPath())).toBe(false);

        await restart();
        expect(readInfo()).toMatchObject({ version: latestVersion });
        expect(readInfo()).not.toHaveProperty('applyAttempts');
        await expect(attemptAuto()).resolves.toMatchObject({ accepted: true });
      });

      it.each([
        ['is unreadable', () => fs.writeFileSync(infoPath(), '{')],
        ['names another version', () => fs.writeFileSync(infoPath(), JSON.stringify({
          version: '0.0.66', fileName: 'other.zip', sha256: 'abc', enableBeta: false, applyAttempts,
        }))],
        ['belongs to the previous channel', async () => {
          writeEnableBeta.mockImplementationOnce(async () => {
            readUpdateChannelSettings.mockReturnValue({ enableBeta: true, orgDefaultEnableBeta: false });
            return undefined;
          });
          await ipcHandlers.get('update-channel-settings-set')?.({}, { enableBeta: true });
        }],
      ] as const)('does not keep a saved record that %s', async (_scenario, change) => {
        const { service: first } = await prepareColdStart('cached', 'idle');
        await boot(first);
        await retryWithoutConfirmedStop(change);
        await vi.waitFor(() => expect(fs.existsSync(infoPath())).toBe(false));
      });

      it('does not carry a completed update into the next version', async () => {
        const { service: first, readInfo } = await prepareColdStart('cached', 'idle');
        await boot(first);
        await retryWithoutConfirmedStop();
        await expect(first.checkForUpdate()).resolves.toBe('ready');
        ipcListeners.get('update-relaunch')?.({}, 'dark');
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));

        appGetVersion.mockReturnValue(stagedVersion);
        const manifest = await fetchManifest();
        await restart('idle');
        fetchManifest.mockResolvedValue({ ...manifest, app: { ...manifest.app, version: '0.0.66' } });
        await expect(service?.checkForUpdate()).resolves.toBe('ready');
        expect(readInfo()).toMatchObject({ version: '0.0.66' });
        expect(readInfo()).not.toHaveProperty('applyAttempts');
        await expect(attemptAuto()).resolves.toMatchObject({ accepted: true });
      });

      describe('archive checks after a kept record', () => {
        const updateFiles = () => path.join(TEST_USER_DATA, 'updates');
        const archive = () => path.join(updateFiles(), path.basename(updateManifest(stagedVersion).app.hotfix.file));

        async function startupCheck() {
          service?.stopUpdateService();
          service = await freshUpdateService('darwin', 'arm64');
          service.initUpdateService();
          return ipcHandlers.get('update-check-startup')?.();
        }

        function damageStoredArchive() {
          const stored = fs.readdirSync(updateFiles()).filter((name) => name !== 'patch-info.json');
          expect(stored).toHaveLength(1);
          fs.writeFileSync(path.join(updateFiles(), stored[0]), 'damaged archive');
        }

        async function abortRetry(damage: 'none' | 'before' | 'after') {
          const prepared = await prepareColdStart('cached', 'idle');
          await boot(prepared.service);
          if (damage === 'before') damageStoredArchive();
          await retryWithoutConfirmedStop();
          if (damage === 'after') damageStoredArchive();
          return prepared;
        }

        it('reuses the intact archive at startup and still waits for a manual install', async () => {
          const { request, readInfo } = await abortRetry('none');
          await expect(startupCheck()).resolves.toMatchObject({ hasUpdate: true, version: stagedVersion });
          expect(request).not.toHaveBeenCalled();
          expect(fs.readFileSync(archive(), 'utf8')).toBe('update archive');
          expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts });
          await expect(attemptAuto()).resolves.toMatchObject({ accepted: false });
          ipcListeners.get('update-relaunch')?.({}, 'dark');
          await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
          expect(readInfo()).toMatchObject({ applyAttempts: applyAttempts + 1 });
        });

        it.each(['before', 'after'] as const)('replaces an archive damaged %s the stop at startup', async (damage) => {
          const { request, readInfo } = await abortRetry(damage);
          await expect(startupCheck()).resolves.toMatchObject({ hasUpdate: true, version: stagedVersion });
          expect(request).toHaveBeenCalledOnce();
          expect(fs.readFileSync(archive(), 'utf8')).toBe('update archive');
          expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts });
          await expect(attemptAuto()).resolves.toMatchObject({ accepted: false });
        });

        it('replaces an archive whose published digest changed', async () => {
          const { request, readInfo } = await abortRetry('none');
          const payload = 'republished archive';
          const sha256 = createHash('sha256').update(payload).digest('hex');
          const manifest = await fetchManifest();
          fetchManifest.mockResolvedValue({
            ...manifest, app: { ...manifest.app, hotfix: { ...manifest.app.hotfix, sha256, size: payload.length } },
          });
          request.mockImplementation(async () => ({ response: new Response(payload) }));
          await startupCheck();
          expect(fs.readFileSync(archive(), 'utf8')).toBe(payload);
          expect(readInfo()).toMatchObject({ sha256, applyAttempts });
        });

        it('does not offer an unchecked archive offline and recovers once online', async () => {
          const { request, readInfo } = await abortRetry('after');
          const manifest = await fetchManifest();
          fetchManifest.mockResolvedValue(null);
          await expect(startupCheck()).resolves.toMatchObject({ hasUpdate: false, error: 'manifest_failed' });
          expect(service?.getUpdateStatus()).not.toBe('ready');
          expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts });

          fetchManifest.mockResolvedValue(manifest);
          await restart();
          expect(request).toHaveBeenCalledOnce();
          expect(fs.readFileSync(archive(), 'utf8')).toBe('update archive');
          expect(readInfo()).toMatchObject({ applyAttempts });
          await expect(attemptAuto()).resolves.toMatchObject({ accepted: false });
        });

        it('does not trust a damaged archive after its replacement download fails', async () => {
          const { readInfo } = await abortRetry('after');
          const transfer = download.getMockImplementation();
          const { DownloadError } = await import('../downloader/index');
          download.mockImplementation(async () => { throw new DownloadError('NETWORK', 'offline'); });
          await expect(startupCheck()).resolves.toMatchObject({ action: 'none', error: 'download_failed' });
          fetchManifest.mockResolvedValueOnce(null);
          await expect(startupCheck()).resolves.toMatchObject({ hasUpdate: false });
          expect(readInfo()).toMatchObject({ applyAttempts });

          download.mockImplementation(transfer!);
          await startupCheck();
          expect(fs.readFileSync(archive(), 'utf8')).toBe('update archive');
          expect(readInfo()).toMatchObject({ applyAttempts });
        });

        it('keeps the intact archive reusable when the next click comes before a check', async () => {
          const { request } = await abortRetry('none');
          ipcListeners.get('update-relaunch')?.({}, 'dark');
          await vi.waitFor(() => expect(fs.existsSync(infoPath())).toBe(false));
          await restart();
          expect(request).not.toHaveBeenCalled();
          expect(fs.readFileSync(archive(), 'utf8')).toBe('update archive');
        });

        it('leaves the archive in place while a newer download may roll back to it', async () => {
          const { service: first } = await prepareColdStart('cached', 'idle');
          await boot(first);
          const manifest = await fetchManifest();
          fetchManifest.mockResolvedValue({ ...manifest, app: { ...manifest.app, version: '0.0.66' } });
          const { DownloadError } = await import('../downloader/index');
          let failDownload = () => {};
          download.mockImplementationOnce(() => new Promise((_resolve, reject) => {
            failDownload = () => reject(new DownloadError('NETWORK', 'offline'));
          }));
          const check = first.checkForUpdate();
          await vi.waitFor(() => expect(first.getUpdateStatus()).toBe('superseding'));
          await retryWithoutConfirmedStop();
          failDownload();
          await expect(check).resolves.toBe('ready');
          expect(fs.readFileSync(archive(), 'utf8')).toBe('update archive');
          await expect(attemptAuto()).resolves.toMatchObject({ accepted: false });
          ipcListeners.get('update-relaunch')?.({}, 'dark');
          await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
        });

        it('keeps the interrupted record when a superseding download fails after the stop', async () => {
          const { service: first, readInfo } = await prepareColdStart('cached', 'idle');
          await boot(first);
          const manifest = await fetchManifest();
          fetchManifest.mockResolvedValue({ ...manifest, app: { ...manifest.app, version: '0.0.66' } });
          const { DownloadError } = await import('../downloader/index');
          let failDownload = () => {};
          download.mockImplementationOnce(() => new Promise((_resolve, reject) => {
            failDownload = () => reject(new DownloadError('NETWORK', 'offline'));
          }));
          const check = first.checkForUpdate();
          await vi.waitFor(() => expect(first.getUpdateStatus()).toBe('superseding'));
          await retryWithoutConfirmedStop();
          expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts });
          failDownload();
          await expect(check).resolves.toBe('ready');
          expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts });
          expect(fs.readFileSync(archive(), 'utf8')).toBe('update archive');
          await expect(attemptAuto()).resolves.toMatchObject({ accepted: false });

          fetchManifest.mockResolvedValue(manifest);
          await restart();
          expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts });
          await expect(attemptAuto()).resolves.toMatchObject({ accepted: false });
          powerMonitorGetSystemIdleState.mockReturnValue('idle');
          await vi.advanceTimersByTimeAsync(120_000);
          expect(spawnProcess).not.toHaveBeenCalled();
        });

        it('drops the record when the archive cannot be set aside', async () => {
          const prepared = await prepareColdStart('cached', 'idle');
          await boot(prepared.service);
          const occupied = `${archive()}.part`;
          await retryWithoutConfirmedStop(() => fs.mkdirSync(path.join(occupied, 'occupied'), { recursive: true }));
          expect(fs.existsSync(infoPath())).toBe(false);
          expect(fs.readFileSync(archive(), 'utf8')).toBe('update archive');
        });
      });
    });

    it('blocks peer idle install after a macOS cold start while keeping manual peer install available', async () => {
      const { service, readInfo } = await prepareColdStart('cached', 'idle');
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      service.initUpdateService();
      try {
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.waitFor(() => expect(service.getUpdateStatus()).toBe('ready'));
        powerMonitorGetSystemIdleState.mockReturnValue('idle');
        powerMonitorGetSystemIdleTime.mockReturnValue(600);

        expect.soft(await service.readIdleInstallBlockReasonForPeer('studio')).toBe('not-ready');

        const beforeRelaunch = vi.fn(async () => true);
        expect.soft(await service.applyConfirmedAppUpdateForAgent({
          expectedVersion: stagedVersion,
          unattended: true,
          beforeRelaunch,
        })).toMatchObject({ status: 'failed', errorCode: 'relaunch_not_started' });
        expect.soft(beforeRelaunch).not.toHaveBeenCalled();
        expect.soft(spawnProcess).not.toHaveBeenCalled();
        expect.soft(exit).not.toHaveBeenCalled();
        expect.soft(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts });
      } finally {
        service.stopUpdateService();
        exit.mockRestore();
      }
    });

    it('still allows explicit manual peer install after a macOS cold start', async () => {
      const { service, readInfo } = await prepareColdStart('cached', 'idle');
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      service.initUpdateService();
      try {
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.waitFor(() => expect(service.getUpdateStatus()).toBe('ready'));
        powerMonitorGetSystemIdleState.mockReturnValue('idle');
        powerMonitorGetSystemIdleTime.mockReturnValue(600);

        const beforeRelaunch = vi.fn(async () => true);
        await expect(service.applyConfirmedAppUpdateForAgent({
          expectedVersion: stagedVersion,
          beforeRelaunch,
        })).resolves.toMatchObject({ status: 'relaunching', targetVersion: stagedVersion });
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
        expect(spawnProcess).toHaveBeenCalledOnce();
        expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts: applyAttempts + 1 });
      } finally {
        service.stopUpdateService();
        exit.mockRestore();
      }
    });

    it('blocks a peer install-when-idle request that arrives on cold start before the first check finishes', async () => {
      const { service, readInfo } = await prepareColdStart('cached', 'idle');
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const { createPeerAppUpdateHandler, peerIdleWait, PEER_APP_UPDATE_APPLY_DELAY_MS } = await import('../device-link/peerAppUpdate');
      powerMonitorGetSystemIdleState.mockReturnValue('idle');
      powerMonitorGetSystemIdleTime.mockReturnValue(600);
      service.initUpdateService();
      const handler = createPeerAppUpdateHandler({
        platform: 'darwin',
        runtimeKind: 'desktop',
        appVersion: () => appGetVersion(),
        check: (options) => service.checkAppUpdateForAgent(options),
        apply: (options) => service.applyConfirmedAppUpdateForAgent(options),
        isBusy: async () => false,
        captureScope: () => () => true,
        readIdleWait: async (deviceId, targetVersion) => peerIdleWait(
          await service.readIdleInstallBlockReasonForPeer(deviceId, targetVersion),
          { tasksRunning: async () => false, remotelyUsed: () => false },
        ),
        readPolicy: () => service.readAutoUpdatePolicyForPeer(),
        now: () => Date.now(),
        log: { info: () => {}, warn: () => {} },
      });
      try {
        await handler.handle({ action: 'install', expectedVersion: stagedVersion, whenIdle: true }, 'studio', 'Studio Mac');
        await vi.advanceTimersByTimeAsync(PEER_APP_UPDATE_APPLY_DELAY_MS);
        await vi.waitFor(() => expect(service.getUpdateStatus()).toBe('ready'));

        expect.soft(spawnProcess).not.toHaveBeenCalled();
        expect.soft(exit).not.toHaveBeenCalled();
        expect.soft(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts });
        await expect(handler.handle({ action: 'status' }, 'studio', 'Studio Mac')).resolves.toMatchObject({
          state: 'ready',
          idleBlockedBy: 'unknown',
          idleInstall: { targetVersion: stagedVersion, waitingFor: 'unknown' },
        });
      } finally {
        handler.dispose();
        service.stopUpdateService();
        exit.mockRestore();
      }
    });

    it('allows peer idle install when the manifest moves to a newer target version', async () => {
      const { service, readInfo } = await prepareColdStart('missing', 'idle', '0.0.66');
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      service.initUpdateService();
      try {
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.waitFor(() => expect(service.getUpdateStatus()).toBe('ready'));
        powerMonitorGetSystemIdleState.mockReturnValue('idle');
        powerMonitorGetSystemIdleTime.mockReturnValue(600);

        await expect(service.readIdleInstallBlockReasonForPeer('studio')).resolves.toBeNull();
        expect(readInfo()).toMatchObject({ version: '0.0.66' });
        expect(readInfo()).not.toHaveProperty('applyAttempts');
      } finally {
        service.stopUpdateService();
        exit.mockRestore();
      }
    });

    it.each(['fresh', 'status', 'poll', 'repeat', 'recent-busy'])('allows peer idle install once idle when an interrupted patch is ready and the manifest moves to a newer target version (%s)', async (entry) => {
      const { service, readInfo } = await prepareColdStart('cached', 'idle');
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const { createPeerAppUpdateHandler, peerIdleWait, PEER_APP_UPDATE_APPLY_DELAY_MS } = await import('../device-link/peerAppUpdate');
      if (entry !== 'fresh') readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
      let busy = false;
      service.initUpdateService();
      const handler = createPeerAppUpdateHandler({
        platform: 'darwin',
        runtimeKind: 'desktop',
        appVersion: () => appGetVersion(),
        check: (options) => service.checkAppUpdateForAgent(options),
        apply: (options) => service.applyConfirmedAppUpdateForAgent(options),
        isBusy: async () => busy,
        captureScope: () => () => true,
        readIdleWait: async (deviceId, targetVersion) => peerIdleWait(
          await service.readIdleInstallBlockReasonForPeer(deviceId, targetVersion),
          { tasksRunning: async () => false, remotelyUsed: () => false },
        ),
        readPolicy: () => service.readAutoUpdatePolicyForPeer(),
        now: () => Date.now(),
        log: { info: () => {}, warn: () => {} },
      });
      try {
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.waitFor(() => expect(service.getUpdateStatus()).toBe('ready'));
        expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts });

        if (entry === 'recent-busy') {
          powerMonitorGetSystemIdleState.mockReturnValue('idle');
          powerMonitorGetSystemIdleTime.mockReturnValue(3600);
          busy = true;
          service.setUpdateAutoRelaunchBusyProbe(() => busy);
          const queued = await handler.handle({ action: 'install', expectedVersion: stagedVersion, whenIdle: true }, 'studio', 'Studio Mac');
          expect.soft(queued).toMatchObject({ busy: true, idleInstall: { targetVersion: stagedVersion, waitingFor: 'tasks' } });
          busy = false;
        } else if (entry !== 'fresh') {
          await expect(handler.handle({ action: 'install', expectedVersion: stagedVersion, whenIdle: true }, 'studio', 'Studio Mac'))
            .resolves.toMatchObject({ idleInstall: { targetVersion: stagedVersion, waitingFor: 'unknown' } });
          await vi.advanceTimersByTimeAsync(30_000);
          expect(spawnProcess).not.toHaveBeenCalled();
          expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts });
        }

        const payload = 'update archive';
        const sha256 = createHash('sha256').update(payload).digest('hex');
        const newerManifest = updateManifest('0.0.66');
        newerManifest.app.hotfix = { ...newerManifest.app.hotfix, sha256, size: payload.length };
        fetchManifest.mockResolvedValue(newerManifest);
        if (entry === 'status' || entry === 'repeat') {
          const request = entry === 'status'
            ? { action: 'status', forceRefresh: true }
            : { action: 'install', expectedVersion: '0.0.66', whenIdle: true };
          await expect(handler.handle(request, 'studio', 'Studio Mac')).resolves.toMatchObject({
            targetVersion: '0.0.66', idleInstall: { targetVersion: '0.0.66', waitingFor: 'person' },
          });
          expect(spawnProcess).not.toHaveBeenCalled();
        }
        powerMonitorGetSystemIdleState.mockReturnValue('idle');
        powerMonitorGetSystemIdleTime.mockReturnValue(3600);

        if (entry === 'fresh') {
          await expect(handler.handle({ action: 'install', expectedVersion: '0.0.66', whenIdle: true }, 'studio', 'Studio Mac'))
            .resolves.toMatchObject({ state: 'downloading', targetVersion: '0.0.66' });
        } else {
          await vi.advanceTimersByTimeAsync(30_000);
          if (entry === 'recent-busy') {
            const waiting = await handler.handle({ action: 'status' }, 'studio', 'Studio Mac');
            expect.soft(waiting).toMatchObject({ busy: false, idleInstall: { targetVersion: '0.0.66', waitingFor: 'tasks' } });
            await vi.advanceTimersByTimeAsync(29_999);
            expect(spawnProcess).not.toHaveBeenCalled();
            expect(exit).not.toHaveBeenCalled();
            expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts });
            await vi.advanceTimersByTimeAsync(1);
          }
          await expect(handler.handle({ action: 'status' }, 'studio', 'Studio Mac'))
            .resolves.toMatchObject({ state: 'downloading', targetVersion: '0.0.66' });
        }

        await vi.advanceTimersByTimeAsync(PEER_APP_UPDATE_APPLY_DELAY_MS);
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
        expect(spawnProcess).toHaveBeenCalledOnce();
        expect(readInfo()).toMatchObject({ version: '0.0.66', applyAttempts: 1 });
      } finally {
        handler.dispose();
        service.stopUpdateService();
        exit.mockRestore();
      }
    });

    it('keeps the full busy quiet period for local and peer idle install when an interrupted patch moves to a newer target version', async () => {
      const { service, readInfo } = await prepareColdStart('cached', 'idle');
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      let busy = true;
      const startMs = Date.now();
      let busyLocalPollCount = 0;
      powerMonitorGetSystemIdleState.mockReturnValue('idle');
      powerMonitorGetSystemIdleTime.mockReturnValue(3600);
      service.setUpdateAutoRelaunchBusyProbe((viewer) => {
        if (busy && viewer === undefined) busyLocalPollCount += 1;
        return busy;
      });
      service.initUpdateService();
      try {
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.waitFor(() => expect(service.getUpdateStatus()).toBe('ready'));
        expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts });

        await vi.advanceTimersByTimeAsync(90_000 - (Date.now() - startMs));
        expect(busyLocalPollCount).toBeGreaterThanOrEqual(3);
        expect(spawnProcess).not.toHaveBeenCalled();
        expect(exit).not.toHaveBeenCalled();
        expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts });
        await expect(service.readIdleInstallBlockReasonForPeer('studio', stagedVersion)).resolves.toBe('busy');

        busy = false;
        await expect(ipcHandlers.get('update-relaunch-auto')?.({}, 'dark')).resolves.toMatchObject({
          accepted: false,
          blockReason: 'not-ready',
        });
        await expect(service.readIdleInstallBlockReasonForPeer('studio', stagedVersion)).resolves.toBe('not-ready');

        const payload = 'update archive';
        const sha256 = createHash('sha256').update(payload).digest('hex');
        const newerManifest = updateManifest('0.0.66');
        newerManifest.app.hotfix = { ...newerManifest.app.hotfix, sha256, size: payload.length };
        fetchManifest.mockResolvedValue(newerManifest);

        await expect(service.checkForUpdate(newerManifest)).resolves.toBe('ready');
        await expect(service.readIdleInstallBlockReasonForPeer('studio', '0.0.66')).resolves.toBe('recent-busy');
        expect(spawnProcess).not.toHaveBeenCalled();
        expect(exit).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(59_999);
        expect(spawnProcess).not.toHaveBeenCalled();
        expect(exit).not.toHaveBeenCalled();
        expect(readInfo()).toMatchObject({ version: '0.0.66' });
        expect(readInfo()).not.toHaveProperty('applyAttempts');
        await expect(service.readIdleInstallBlockReasonForPeer('studio', '0.0.66')).resolves.toBe('recent-busy');

        await vi.advanceTimersByTimeAsync(1);
        await expect(service.readIdleInstallBlockReasonForPeer('studio', '0.0.66')).resolves.toBeNull();
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
        expect(spawnProcess).toHaveBeenCalledOnce();
        expect(readInfo()).toMatchObject({ version: '0.0.66', applyAttempts: 1 });
      } finally {
        service.stopUpdateService();
        exit.mockRestore();
      }
    });

    it('keeps a ready interrupted patch and queue on offline status reads and repeated same-version whenIdle', async () => {
      const { service, readInfo } = await prepareColdStart('cached', 'idle');
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const { createPeerAppUpdateHandler, peerIdleWait } = await import('../device-link/peerAppUpdate');
      readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
      service.initUpdateService();
      const handler = createPeerAppUpdateHandler({
        platform: 'darwin',
        runtimeKind: 'desktop',
        appVersion: () => appGetVersion(),
        check: (options) => service.checkAppUpdateForAgent(options),
        apply: (options) => service.applyConfirmedAppUpdateForAgent(options),
        isBusy: async () => false,
        captureScope: () => () => true,
        readIdleWait: async (deviceId, targetVersion) => peerIdleWait(
          await service.readIdleInstallBlockReasonForPeer(deviceId, targetVersion),
          { tasksRunning: async () => false, remotelyUsed: () => false },
        ),
        readPolicy: () => service.readAutoUpdatePolicyForPeer(),
        now: () => Date.now(),
        log: { info: () => {}, warn: () => {} },
      });
      try {
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.waitFor(() => expect(service.getUpdateStatus()).toBe('ready'));
        expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts });

        await expect(handler.handle({ action: 'install', expectedVersion: stagedVersion, whenIdle: true }, 'studio', 'Studio Mac'))
          .resolves.toMatchObject({
            state: 'ready',
            targetVersion: stagedVersion,
            idleBlockedBy: 'unknown',
            idleInstall: { targetVersion: stagedVersion, waitingFor: 'unknown' },
          });

        fetchManifest.mockResolvedValue(null);
        await vi.advanceTimersByTimeAsync(31_000);
        const callsBeforeQueries = fetchManifest.mock.calls.length;
        const expectedReady = {
          state: 'ready',
          targetVersion: stagedVersion,
          idleBlockedBy: 'unknown',
          idleInstall: { targetVersion: stagedVersion, waitingFor: 'unknown' },
        };

        await expect(handler.handle({ action: 'status' }, 'studio', 'Studio Mac')).resolves.toMatchObject(expectedReady);
        await expect(handler.handle({ action: 'status' }, 'studio', 'Studio Mac')).resolves.toMatchObject(expectedReady);
        await expect(handler.handle({ action: 'install', expectedVersion: stagedVersion, whenIdle: true }, 'studio', 'Studio Mac'))
          .resolves.toMatchObject(expectedReady);
        expect(fetchManifest).toHaveBeenCalledTimes(callsBeforeQueries);
        expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts });
        expect(spawnProcess).not.toHaveBeenCalled();

        await expect(handler.handle({ action: 'status', forceRefresh: true }, 'studio', 'Studio Mac')).resolves.toMatchObject({
          state: 'failed',
          errorCode: 'manifest_failed',
          idleInstall: { targetVersion: stagedVersion, waitingFor: 'unknown' },
        });
        expect(fetchManifest).toHaveBeenCalledTimes(callsBeforeQueries + 1);
        await expect(handler.handle({ action: 'status' }, 'studio', 'Studio Mac')).resolves.toMatchObject(expectedReady);
        expect(fetchManifest).toHaveBeenCalledTimes(callsBeforeQueries + 1);

        const newerManifest = updateManifest('0.0.66');
        fetchManifest.mockResolvedValue(newerManifest);
        await expect(handler.handle({ action: 'status', forceRefresh: true }, 'studio', 'Studio Mac')).resolves.toMatchObject({
          state: 'available',
          targetVersion: '0.0.66',
          channelChecked: true,
          idleBlockedBy: 'person',
          idleInstall: { targetVersion: '0.0.66', waitingFor: 'person' },
        });
        expect(fetchManifest).toHaveBeenCalledTimes(callsBeforeQueries + 2);
        expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts });
        expect(spawnProcess).not.toHaveBeenCalled();
      } finally {
        handler.dispose();
        service.stopUpdateService();
        exit.mockRestore();
      }
    });

    it('blocks peer idle install right after a same-process Mac handoff failure while still allowing a newer target', async () => {
      const { service, readInfo } = await prepareColdStart('cached', 'idle', stagedVersion, { applyAttempts: undefined });
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const { createPeerAppUpdateHandler, peerIdleWait, PEER_APP_UPDATE_APPLY_DELAY_MS } = await import('../device-link/peerAppUpdate');
      service.initUpdateService();
      const handler = createPeerAppUpdateHandler({
        platform: 'darwin',
        runtimeKind: 'desktop',
        appVersion: () => appGetVersion(),
        check: (options) => service.checkAppUpdateForAgent(options),
        apply: (options) => service.applyConfirmedAppUpdateForAgent(options),
        isBusy: async () => false,
        captureScope: () => () => true,
        readIdleWait: async (deviceId, targetVersion) => peerIdleWait(
          await service.readIdleInstallBlockReasonForPeer(deviceId, targetVersion),
          { tasksRunning: async () => false, remotelyUsed: () => false },
        ),
        readPolicy: () => service.readAutoUpdatePolicyForPeer(),
        now: () => Date.now(),
        log: { info: () => {}, warn: () => {} },
      });
      try {
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.waitFor(() => expect(service.getUpdateStatus()).toBe('ready'));

        spawnProcess.mockImplementationOnce(() => ({
          unref: vi.fn(),
          on: vi.fn((event: string, listener: (code: number) => void) => {
            if (event === 'close') queueMicrotask(() => listener(5));
          }),
        }));
        ipcListeners.get('update-relaunch')?.({}, 'dark');
        await vi.waitFor(() => expect(service.getUpdateStatus()).toBe('error'));
        spawnProcess.mockClear();
        expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts: 1 });

        powerMonitorGetSystemIdleState.mockReturnValue('idle');
        powerMonitorGetSystemIdleTime.mockReturnValue(3600);

        await handler.handle({ action: 'install', expectedVersion: stagedVersion, whenIdle: true }, 'studio', 'Studio Mac');
        await vi.advanceTimersByTimeAsync(PEER_APP_UPDATE_APPLY_DELAY_MS);
        await vi.waitFor(() => expect(service.getUpdateStatus()).toBe('ready'));
        await expect(handler.handle({ action: 'status' }, 'studio', 'Studio Mac')).resolves.toMatchObject({
          state: 'ready',
          idleBlockedBy: 'unknown',
          idleInstall: { targetVersion: stagedVersion, waitingFor: 'unknown' },
        });
        expect(spawnProcess).not.toHaveBeenCalled();
        expect(exit).not.toHaveBeenCalled();
        expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts: 1 });

        await handler.handle({ action: 'cancel-idle-install' }, 'studio', 'Studio Mac');
        const payload = 'update archive';
        const sha256 = createHash('sha256').update(payload).digest('hex');
        const newerManifest = updateManifest('0.0.66');
        newerManifest.app.hotfix = { ...newerManifest.app.hotfix, sha256, size: payload.length };
        fetchManifest.mockResolvedValue(newerManifest);

        await expect(handler.handle({ action: 'install', expectedVersion: '0.0.66', whenIdle: true }, 'studio', 'Studio Mac'))
          .resolves.toMatchObject({ state: 'downloading', targetVersion: '0.0.66' });
        await vi.advanceTimersByTimeAsync(PEER_APP_UPDATE_APPLY_DELAY_MS);
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
        expect(spawnProcess).toHaveBeenCalledOnce();
        expect(readInfo()).toMatchObject({ version: '0.0.66', applyAttempts: 1 });
      } finally {
        handler.dispose();
        service.stopUpdateService();
        exit.mockRestore();
      }
    });

    it('allows a manual peer install that takes over a downloading idle install on macOS cold start', async () => {
      const { service, request, readInfo } = await prepareColdStart('missing', 'idle');
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const { createPeerAppUpdateHandler, peerIdleWait, PEER_APP_UPDATE_APPLY_DELAY_MS } = await import('../device-link/peerAppUpdate');
      let resolveDownload: ((value: { response: Response }) => void) | undefined;
      const payload = 'update archive';
      request.mockImplementationOnce(() => new Promise<{ response: Response }>((resolve) => {
        resolveDownload = resolve;
      }));
      powerMonitorGetSystemIdleState.mockReturnValue('idle');
      powerMonitorGetSystemIdleTime.mockReturnValue(600);
      service.initUpdateService();
      const handler = createPeerAppUpdateHandler({
        platform: 'darwin',
        runtimeKind: 'desktop',
        appVersion: () => appGetVersion(),
        check: (options) => service.checkAppUpdateForAgent(options),
        apply: (options) => service.applyConfirmedAppUpdateForAgent(options),
        isBusy: async () => false,
        captureScope: () => () => true,
        readIdleWait: async (deviceId, targetVersion) => peerIdleWait(
          await service.readIdleInstallBlockReasonForPeer(deviceId, targetVersion),
          { tasksRunning: async () => false, remotelyUsed: () => false },
        ),
        readPolicy: () => service.readAutoUpdatePolicyForPeer(),
        now: () => Date.now(),
        log: { info: () => {}, warn: () => {} },
      });
      try {
        await handler.handle({ action: 'install', expectedVersion: stagedVersion, whenIdle: true }, 'studio', 'Studio Mac');
        await vi.advanceTimersByTimeAsync(PEER_APP_UPDATE_APPLY_DELAY_MS);
        await vi.waitFor(() => expect(resolveDownload).toBeTypeOf('function'));

        await expect(handler.handle({ action: 'install', expectedVersion: stagedVersion }, 'studio', 'Studio Mac'))
          .resolves.toMatchObject({ accepted: true, targetVersion: stagedVersion });

        resolveDownload?.({ response: new Response(payload) });
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
        expect(spawnProcess).toHaveBeenCalledOnce();
        await expect(handler.handle({ action: 'status' }, 'studio', 'Studio Mac'))
          .resolves.toMatchObject({ state: 'relaunching', targetVersion: stagedVersion });
        expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts: applyAttempts + 1 });
      } finally {
        handler.dispose();
        service.stopUpdateService();
        exit.mockRestore();
      }
    });

    it('blocks idle auto-relaunch if a macOS interruption appears while checking busy state', async () => {
      const { service, readInfo } = await prepareColdStart('cached', 'idle', stagedVersion, { applyAttempts: undefined });
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      service.initUpdateService();
      try {
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.waitFor(() => expect(service.getUpdateStatus()).toBe('ready'));
        powerMonitorGetSystemIdleState.mockReturnValue('idle');
        powerMonitorGetSystemIdleTime.mockReturnValue(600);

        let resolveBusy: ((busy: boolean) => void) | undefined;
        service.setUpdateAutoRelaunchBusyProbe(() => new Promise<boolean>((resolve) => {
          resolveBusy = resolve;
        }));
        await vi.waitFor(() => expect(resolveBusy).toBeTypeOf('function'));

        spawnProcess.mockImplementationOnce(() => ({
          unref: vi.fn(),
          on: vi.fn((event: string, listener: (code: number) => void) => {
            if (event === 'close') queueMicrotask(() => listener(5));
          }),
        }));
        ipcListeners.get('update-relaunch')?.({}, 'dark');
        await vi.waitFor(() => expect(service.getUpdateStatus()).toBe('error'));
        spawnProcess.mockClear();
        await expect(service.checkForUpdate()).resolves.toBe('ready');
        expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts: 1 });

        resolveBusy?.(false);
        await vi.advanceTimersByTimeAsync(1_000);

        expect(spawnProcess).not.toHaveBeenCalled();
        expect(exit).not.toHaveBeenCalled();
        expect(readInfo()).toMatchObject({ version: stagedVersion, applyAttempts: 1 });
      } finally {
        service.stopUpdateService();
        exit.mockRestore();
      }
    });
  });

  it.each(['darwin', 'win32'] as const)('still restores a newer staged patch when %s startup is offline', async (platform) => {
    vi.useFakeTimers();
    fetchManifest.mockResolvedValue(null);
    const updatesDir = path.join(TEST_USER_DATA, 'updates');
    const patchPath = path.join(updatesDir, 'staged.zip');
    fs.mkdirSync(updatesDir, { recursive: true });
    fs.writeFileSync(patchPath, 'update');
    fs.writeFileSync(
      path.join(updatesDir, 'patch-info.json'),
      JSON.stringify({
        version: '0.0.65',
        fileName: 'staged.zip',
        sha256: 'abc',
        enableBeta: false,
      }),
    );

    const service = await freshUpdateService(platform);
    service.initUpdateService();
    try {
      const handler = ipcHandlers.get('update-check-startup');
      await expect(handler?.()).resolves.toMatchObject({
        hasUpdate: true,
        action: 'relaunch',
        version: '0.0.65',
      });
      expect(service.getUpdateStatus()).toBe('ready');
      expect(fs.existsSync(patchPath)).toBe(true);
    } finally {
      service.stopUpdateService();
    }
  });

  it('does not apply a lower local patch that matches the online manifest', async () => {
    vi.useFakeTimers();
    fetchManifest.mockResolvedValue(updateManifest('0.0.63'));
    const updatesDir = path.join(TEST_USER_DATA, 'updates');
    const patchPath = path.join(updatesDir, 'staged.zip');
    fs.mkdirSync(updatesDir, { recursive: true });
    fs.writeFileSync(patchPath, 'update');
    fs.writeFileSync(
      path.join(updatesDir, 'patch-info.json'),
      JSON.stringify({
        version: '0.0.63',
        fileName: 'staged.zip',
        sha256: 'abc',
        enableBeta: false,
      }),
    );

    const service = await freshUpdateService('darwin');
    service.initUpdateService();
    try {
      const handler = ipcHandlers.get('update-check-startup');
      await expect(handler?.()).resolves.toMatchObject({
        hasUpdate: false,
        action: 'none',
      });
      expect(download).not.toHaveBeenCalled();
      expect(fs.existsSync(patchPath)).toBe(false);
      expect(fs.existsSync(path.join(updatesDir, 'patch-info.json'))).toBe(false);
    } finally {
      service.stopUpdateService();
    }
  });

  it('discards a newer local patch that is no longer advertised by the online manifest', async () => {
    vi.useFakeTimers();
    fetchManifest.mockResolvedValue(updateManifest('0.0.64'));
    const updatesDir = path.join(TEST_USER_DATA, 'updates');
    const patchPath = path.join(updatesDir, 'staged.zip');
    fs.mkdirSync(updatesDir, { recursive: true });
    fs.writeFileSync(patchPath, 'update');
    fs.writeFileSync(
      path.join(updatesDir, 'patch-info.json'),
      JSON.stringify({
        version: '0.0.65',
        fileName: 'staged.zip',
        sha256: 'abc',
        enableBeta: false,
      }),
    );

    const service = await freshUpdateService('darwin');
    service.initUpdateService();
    try {
      const handler = ipcHandlers.get('update-check-startup');
      await expect(handler?.()).resolves.toMatchObject({
        hasUpdate: false,
        action: 'none',
      });
      expect(service.getUpdateStatus()).toBe('idle');
      expect(fs.existsSync(patchPath)).toBe(false);
      expect(fs.existsSync(path.join(updatesDir, 'patch-info.json'))).toBe(false);
    } finally {
      service.stopUpdateService();
    }
  });

  it('drops a ready patch when a later manifest no longer advertises an upgrade', async () => {
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, 'update');
      return { path: targetPath, size: 123 };
    });
    const service = await freshUpdateService('darwin');

    await expect(service.checkForUpdate(updateManifest('0.0.65'))).resolves.toBe('ready');
    await expect(service.checkForUpdate(updateManifest('0.0.63'))).resolves.toBe('idle');

    expect(service.getUpdateStatus()).toBe('idle');
    expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(false);
  });

  it('rechecks the version immediately before launching the native updater', async () => {
    vi.useFakeTimers();
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, 'update');
      return { path: targetPath, size: 123 };
    });

    const service = await freshUpdateService('darwin');
    service.initUpdateService();
    try {
      await expect(service.checkForUpdate(updateManifest('0.0.65'))).resolves.toBe('ready');
      expect(service.getUpdateStatus()).toBe('ready');

      appGetVersion.mockReturnValue('0.0.65');
      ipcListeners.get('update-relaunch')?.({}, 'dark');

      await vi.waitFor(() => {
        expect(service.getUpdateStatus()).toBe('idle');
      });
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(false);
      expect(logError.mock.calls.map((call) => String(call[0]))).toContain(
        'executeRelaunch() refused non-upgrade patch: current=%s patch=%s relation=%s',
      );
    } finally {
      service.stopUpdateService();
    }
  });

  it('does not discard a staged patch while the native updater is already applying it', async () => {
    vi.useFakeTimers();
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, 'update');
      return { path: targetPath, size: 123 };
    });

    const service = await freshUpdateService('darwin');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    service.initUpdateService();
    try {
      await expect(service.checkForUpdate(updateManifest('0.0.65'))).resolves.toBe('ready');
      expect(service.getUpdateStatus()).toBe('ready');

      ipcListeners.get('update-relaunch')?.({}, 'dark');
      await vi.waitFor(() => {
        expect(logInfo.mock.calls.map((call) => String(call[0]))).toContain(
          'executeRelaunch() called, theme=%s, readyFilePath=%s',
        );
      });

      await expect(service.checkForUpdate(updateManifest('0.0.63'))).resolves.toBe('idle');
      const stagedFile = path.basename(updateManifest('0.0.65').app.hotfix.file);
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', stagedFile))).toBe(true);
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(true);
    } finally {
      exitSpy.mockRestore();
      service.stopUpdateService();
    }
  });

  it('defers manifest-driven discard while auto-relaunch eligibility is pending', async () => {
    vi.useFakeTimers();
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, 'update');
      return { path: targetPath, size: 123 };
    });

    const service = await freshUpdateService('darwin');
    let releaseProbe: ((busy: boolean) => void) | undefined;
    try {
      await expect(service.checkForUpdate(updateManifest('0.0.65'))).resolves.toBe('ready');
      const stagedFile = path.join(
        TEST_USER_DATA,
        'updates',
        path.basename(updateManifest('0.0.65').app.hotfix.file),
      );
      expect(fs.existsSync(stagedFile)).toBe(true);

      readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: true });
      const probeStarted = new Promise<void>((resolveStarted) => {
        service.setUpdateAutoRelaunchBusyProbe(
          () =>
            new Promise<boolean>((resolveProbe) => {
              resolveStarted();
              releaseProbe = resolveProbe;
            }),
        );
      });
      await probeStarted;

      await expect(service.checkForUpdate(updateManifest('0.0.63'))).resolves.toBe('idle');
      expect(fs.existsSync(stagedFile)).toBe(true);
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(false);

      releaseProbe?.(true);
      await vi.waitFor(() => {
        expect(service.getUpdateStatus()).toBe('idle');
      });
      expect(fs.existsSync(stagedFile)).toBe(false);
    } finally {
      releaseProbe?.(true);
      service.stopUpdateService();
    }
  });
});

describe('startup update relaunch safety', () => {
  it('auto-applies a staged startup update as soon as it is ready', async () => {
    await expect(runStartupUpdate()).resolves.toMatchObject({
      hasUpdate: true,
      action: 'relaunch',
      version: '0.0.65',
    });
  });

  it.each(['idle', 'active', 'unknown', 'locked'] as const)(
    'auto-applies at startup regardless of system idle state (%s)',
    async (idleState) => {
      await expect(runStartupUpdate({ idleState })).resolves.toMatchObject({
        hasUpdate: true,
        action: 'relaunch',
        version: '0.0.65',
      });
    },
  );

  it('auto-applies at startup even when agent tasks are busy', async () => {
    await expect(runStartupUpdate({ busy: true })).resolves.toMatchObject({
      action: 'relaunch',
    });
  });

  it('auto-applies startup updates even when idle auto-install is disabled', async () => {
    await expect(runStartupUpdate({ enabled: false })).resolves.toMatchObject({
      hasUpdate: true,
      action: 'relaunch',
      version: '0.0.65',
    });
  });

  it('never runs the startup update flow (nor the native updater) on a dev build', async () => {
    isDev.mockReturnValue(true);
    await expect(runStartupUpdate()).resolves.toMatchObject({ hasUpdate: false, action: 'none' });
  });

  it('keeps startup and manual relaunch IPC paths separate', async () => {
    vi.useFakeTimers();
    fetchManifest.mockResolvedValue(updateManifest());
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.join(TEST_USER_DATA, 'updates'), { recursive: true });
      fs.writeFileSync(targetPath, 'update');
      return { path: targetPath, size: 123 };
    });

    const service = await freshUpdateService('darwin');
    service.initUpdateService();
    try {
      const startupHandler = ipcHandlers.get('update-check-startup');
      const autoApplyHandler = ipcHandlers.get('update-relaunch-auto');
      expect(startupHandler).toBeTypeOf('function');
      expect(autoApplyHandler).toBeTypeOf('function');
      expect(ipcListeners.get('update-relaunch')).toBeTypeOf('function');

      await expect(startupHandler?.()).resolves.toMatchObject({ action: 'relaunch' });

      readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
      expect(service.getUpdateStatus()).toBe('ready');
    } finally {
      service.stopUpdateService();
    }
  });

  async function bootWithStagedPatch(options: {
    enabled?: boolean;
    manifest?: ReturnType<typeof updateManifest>;
  } = {}) {
    vi.useFakeTimers();
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: options.enabled ?? true });
    fetchManifest.mockResolvedValue(options.manifest ?? updateManifest());
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.join(TEST_USER_DATA, 'updates'), { recursive: true });
      fs.writeFileSync(targetPath, 'update');
      return { path: targetPath, size: 123 };
    });

    const service = await freshUpdateService('darwin');
    service.initUpdateService();
    const handler = ipcHandlers.get('update-check-startup');
    if (!handler) throw new Error('update-check-startup handler not registered');
    await handler();
    return service;
  }

  it('is false with nothing staged', async () => {
    const service = await freshUpdateService('darwin');
    try {
      expect(service.getUpdateStatus()).toBe('idle');
      expect(service.isUpdateRelaunchImminent()).toBe(false);
    } finally {
      service.stopUpdateService();
    }
  });

  it('is false for a patch staged while auto-relaunch is off', async () => {
    const service = await bootWithStagedPatch({ enabled: false });
    try {
      expect(service.getUpdateStatus()).toBe('ready');
      expect(service.isUpdateRelaunchImminent()).toBe(false);
    } finally {
      service.stopUpdateService();
    }
  });

  it('is false when a ready update is deferred because tasks are busy', async () => {
    const service = await bootWithStagedPatch();
    try {
      service.setUpdateAutoRelaunchBusyProbe(() => true);
      await vi.waitFor(() => expect(logInfo).toHaveBeenCalledWith('auto relaunch blocked (%s)', 'busy'));
      expect(service.getUpdateStatus()).toBe('ready');
      expect(service.isUpdateRelaunchImminent()).toBe(false);
    } finally {
      service.stopUpdateService();
    }
  });

  it('is false on a dev build even with a staged patch', async () => {
    const service = await bootWithStagedPatch({ enabled: true });
    try {
      expect(service.getUpdateStatus()).toBe('ready');
      isDev.mockReturnValue(true);
      expect(service.isUpdateRelaunchImminent()).toBe(false);
    } finally {
      service.stopUpdateService();
    }
  });

  it('does not clear the staged patch while busyProbe is still pending', async () => {
    const service = await bootWithStagedPatch({ enabled: true });
    let releaseProbe: ((busy: boolean) => void) | undefined;
    const probeStarted = new Promise<void>((resolveStarted) => {
      service.setUpdateAutoRelaunchBusyProbe(
        () =>
          new Promise<boolean>((resolveProbe) => {
            resolveStarted();
            releaseProbe = resolveProbe;
          }),
      );
    });
    try {
      await probeStarted;
      expect(service.getUpdateStatus()).toBe('ready');
      await expect(service.enableUncustomizedBetaChannel()).resolves.toBe(true);
      expect(service.getUpdateStatus()).toBe('ready');
    } finally {
      releaseProbe?.(true);
      service.stopUpdateService();
    }
  });

  it('clears a matching relogin flag when the staged patch is discarded', async () => {
    const service = await bootWithStagedPatch({ enabled: false });
    const flagPath = path.join(TEST_USER_DATA, 'relogin-required.flag');
    fs.writeFileSync(flagPath, JSON.stringify({ version: '0.0.65' }));
    try {
      await expect(service.enableUncustomizedBetaChannel()).resolves.toBe(true);
      expect(fs.existsSync(flagPath)).toBe(false);
    } finally {
      service.stopUpdateService();
    }
  });

  it('clears the deferred staged patch after a busy eligibility check settles', async () => {
    const service = await bootWithStagedPatch({ enabled: true });
    let releaseProbe: ((busy: boolean) => void) | undefined;
    const probeStarted = new Promise<void>((resolveStarted) => {
      service.setUpdateAutoRelaunchBusyProbe(
        () =>
          new Promise<boolean>((resolveProbe) => {
            resolveStarted();
            releaseProbe = resolveProbe;
          }),
      );
    });
    try {
      await probeStarted;
      await expect(service.enableUncustomizedBetaChannel()).resolves.toBe(true);
      expect(service.getUpdateStatus()).toBe('ready');
      releaseProbe?.(true);
      await vi.waitFor(() => {
        expect(service.getUpdateStatus()).toBe('idle');
      });
    } finally {
      service.stopUpdateService();
    }
  });

  it('aborts auto-relaunch when the channel changes during eligibility', async () => {
    const service = await bootWithStagedPatch({ enabled: true });
    let releaseProbe: ((busy: boolean) => void) | undefined;
    const probeStarted = new Promise<void>((resolveStarted) => {
      service.setUpdateAutoRelaunchBusyProbe(
        () =>
          new Promise<boolean>((resolveProbe) => {
            resolveStarted();
            releaseProbe = resolveProbe;
          }),
      );
    });
    try {
      await probeStarted;
      await expect(service.enableUncustomizedBetaChannel()).resolves.toBe(true);
      expect(service.getUpdateStatus()).toBe('ready');
      releaseProbe?.(false);
      await vi.waitFor(() => {
        expect(service.getUpdateStatus()).toBe('idle');
      });
      expect(service.isUpdateRelaunchImminent()).toBe(false);
    } finally {
      service.stopUpdateService();
    }
  });

  it('keeps a same-path newer patch after deferred channel-change clear', async () => {
    const sharedHotfix = 'app/darwin-arm64/xdt-maker-hotfix.zip';
    const service = await bootWithStagedPatch({
      enabled: true,
      manifest: updateManifest('0.0.65', sharedHotfix),
    });
    service.stopUpdateService();
    vi.useRealTimers();
    let releaseProbe: ((busy: boolean) => void) | undefined;
    const probeStarted = new Promise<void>((resolveStarted) => {
      service.setUpdateAutoRelaunchBusyProbe(
        () =>
          new Promise<boolean>((resolveProbe) => {
            resolveStarted();
            releaseProbe = resolveProbe;
          }),
      );
    });
    try {
      await probeStarted;
      await expect(service.enableUncustomizedBetaChannel()).resolves.toBe(true);
      expect(service.getUpdateStatus()).toBe('ready');
      service.setUpdateAutoRelaunchBusyProbe(() => true);

      readUpdateChannelSettings.mockReturnValue({
        enableBeta: true,
        orgDefaultEnableBeta: true,
      });
      fetchManifest.mockResolvedValue(updateManifest('0.0.66', sharedHotfix));
      await expect(service.checkForUpdate()).resolves.toBe('ready');
      expect(service.getUpdateStatus()).toBe('ready');

      const destPath = path.join(TEST_USER_DATA, 'updates', path.basename(sharedHotfix));
      const patchInfoPath = path.join(TEST_USER_DATA, 'updates', 'patch-info.json');
      expect(fs.existsSync(destPath)).toBe(true);
      expect(fs.existsSync(patchInfoPath)).toBe(true);
      expect(fs.readFileSync(patchInfoPath, 'utf-8')).toContain('0.0.66');

      releaseProbe?.(true);
      await vi.waitFor(() => {
        expect(
          logInfo.mock.calls.some((call) =>
            String(call[0]).includes('keeping newer staged patch after deferred channel-change clear'),
          ),
        ).toBe(true);
      });
      expect(service.getUpdateStatus()).toBe('ready');
      expect(fs.existsSync(destPath)).toBe(true);
    } finally {
      releaseProbe?.(true);
      service.stopUpdateService();
    }
  });

  it('drops patch-info immediately so a channel relaunch cannot revive the old zip', async () => {
    const service = await bootWithStagedPatch({ enabled: true });
    let releaseProbe: ((busy: boolean) => void) | undefined;
    const probeStarted = new Promise<void>((resolveStarted) => {
      service.setUpdateAutoRelaunchBusyProbe(
        () =>
          new Promise<boolean>((resolveProbe) => {
            resolveStarted();
            releaseProbe = resolveProbe;
          }),
      );
    });
    try {
      await probeStarted;
      await expect(service.enableUncustomizedBetaChannel()).resolves.toBe(true);
      expect(service.getUpdateStatus()).toBe('ready');
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(false);

      const relaunch = ipcHandlers.get('update-channel-relaunch');
      expect(relaunch).toBeTypeOf('function');
      relaunch?.({ sender: { id: 1 } });
      expect(appRelaunch).toHaveBeenCalledWith({ args: process.argv.slice(1) });
      expect(appQuit).toHaveBeenCalled();
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(false);
    } finally {
      releaseProbe?.(true);
      service.stopUpdateService();
    }
  });

  it('does not bump the channel epoch again when flushing during a same-path download', async () => {
    const sharedHotfix = 'app/darwin-arm64/xdt-maker-hotfix.zip';
    const service = await bootWithStagedPatch({
      enabled: true,
      manifest: updateManifest('0.0.65', sharedHotfix),
    });
    service.stopUpdateService();
    vi.useRealTimers();
    let releaseProbe: ((busy: boolean) => void) | undefined;
    const probeStarted = new Promise<void>((resolveStarted) => {
      service.setUpdateAutoRelaunchBusyProbe(
        () =>
          new Promise<boolean>((resolveProbe) => {
            resolveStarted();
            releaseProbe = resolveProbe;
          }),
      );
    });
    let finishDownload: (() => void) | undefined;
    let downloadEntered: (() => void) | undefined;
    const downloadStarted = new Promise<void>((resolve) => {
      downloadEntered = resolve;
    });
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      downloadEntered?.();
      await new Promise<void>((resolve) => {
        finishDownload = resolve;
      });
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, 'newer-update');
      return { path: targetPath, size: 123 };
    });
    try {
      await probeStarted;
      await expect(service.enableUncustomizedBetaChannel()).resolves.toBe(true);
      service.setUpdateAutoRelaunchBusyProbe(() => true);
      readUpdateChannelSettings.mockReturnValue({
        enableBeta: true,
        orgDefaultEnableBeta: true,
      });
      fetchManifest.mockResolvedValue(updateManifest('0.0.66', sharedHotfix));
      const checkPromise = service.checkForUpdate();
      await downloadStarted;
      expect(service.getUpdateStatus()).toBe('superseding');
      releaseProbe?.(true);
      finishDownload?.();
      await expect(checkPromise).resolves.toBe('ready');
      expect(service.getUpdateStatus()).toBe('ready');
      expect(
        fs.readFileSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'), 'utf-8'),
      ).toContain('0.0.66');
    } finally {
      finishDownload?.();
      releaseProbe?.(true);
      service.stopUpdateService();
    }
  });

  it('invalidates an in-flight check when another instance changes the shared channel', async () => {
    const service = await bootWithStagedPatch({ enabled: true });
    try {
      expect(service.getUpdateStatus()).toBe('ready');
      readUpdateChannelSettings.mockReturnValue({
        enableBeta: true,
        orgDefaultEnableBeta: true,
      });
      await expect(service.checkForUpdate()).resolves.toBe('idle');
      expect(service.getUpdateStatus()).toBe('idle');
    } finally {
      service.stopUpdateService();
    }
  });

  it('does not restore a superseded patch after a channel change', async () => {
    const { DownloadError } = await import('../downloader/index');
    const service = await bootWithStagedPatch({ enabled: true });
    service.stopUpdateService();
    vi.useRealTimers();
    let releaseProbe: ((busy: boolean) => void) | undefined;
    const probeStarted = new Promise<void>((resolveStarted) => {
      service.setUpdateAutoRelaunchBusyProbe(
        () =>
          new Promise<boolean>((resolveProbe) => {
            resolveStarted();
            releaseProbe = resolveProbe;
          }),
      );
    });
    let failDownload: ((error: Error) => void) | undefined;
    let downloadEntered: (() => void) | undefined;
    const downloadStarted = new Promise<void>((resolve) => {
      downloadEntered = resolve;
    });
    download.mockImplementation(() => {
      downloadEntered?.();
      return new Promise((_, reject) => {
        failDownload = reject;
      });
    });
    try {
      await probeStarted;
      await expect(service.enableUncustomizedBetaChannel()).resolves.toBe(true);
      service.setUpdateAutoRelaunchBusyProbe(() => true);
      readUpdateChannelSettings.mockReturnValue({
        enableBeta: true,
        orgDefaultEnableBeta: true,
      });
      fetchManifest.mockResolvedValue(updateManifest('0.0.66'));
      const checkPromise = service.checkForUpdate();
      await downloadStarted;
      expect(service.getUpdateStatus()).toBe('superseding');
      releaseProbe?.(true);
      failDownload?.(new DownloadError('NETWORK', 'boom'));
      await expect(checkPromise).resolves.toBe('idle');
      expect(service.getUpdateStatus()).toBe('idle');
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(false);
    } finally {
      releaseProbe?.(true);
      service.stopUpdateService();
    }
  });

  it('aborts a manual relaunch when a channel change is still deferred', async () => {
    const service = await bootWithStagedPatch({ enabled: true });
    let releaseProbe: ((busy: boolean) => void) | undefined;
    const probeStarted = new Promise<void>((resolveStarted) => {
      service.setUpdateAutoRelaunchBusyProbe(
        () =>
          new Promise<boolean>((resolveProbe) => {
            resolveStarted();
            releaseProbe = resolveProbe;
          }),
      );
    });
    try {
      await probeStarted;
      const setHandler = ipcHandlers.get('update-channel-settings-set');
      expect(setHandler).toBeTypeOf('function');
      await setHandler?.({ sender: { id: 1 } }, { enableBeta: true });
      expect(service.getUpdateStatus()).toBe('ready');
      const relaunch = ipcListeners.get('update-relaunch');
      expect(relaunch).toBeTypeOf('function');
      guardTrustedAppRendererIpcOnEvent.mockReturnValueOnce(false);
      logInfo.mockClear();
      expect(() => relaunch?.({}, 'dark')).not.toThrow();
      expect(logInfo).not.toHaveBeenCalled();

      logInfo.mockClear();
      relaunch?.({}, 'dark');
      expect(logInfo.mock.calls.map((call) => String(call[0]))).toEqual(
        expect.arrayContaining([
          expect.stringContaining('executeRelaunch() aborted'),
        ]),
      );
      releaseProbe?.(false);
      await vi.waitFor(() => {
        expect(service.getUpdateStatus()).toBe('idle');
      });
      expect(service.isUpdateRelaunchImminent()).toBe(false);
    } finally {
      service.stopUpdateService();
    }
  });

  it('invalidates the staged patch before the settings write settles', async () => {
    const service = await bootWithStagedPatch({ enabled: false });
    let releaseWrite: (() => void) | undefined;
    writeEnableBeta.mockImplementation(
      () =>
        new Promise<undefined>((resolve) => {
          releaseWrite = () => resolve(undefined);
        }),
    );
    try {
      const setHandler = ipcHandlers.get('update-channel-settings-set');
      expect(setHandler).toBeTypeOf('function');
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(true);
      const writePromise = setHandler?.({ sender: { id: 1 } }, { enableBeta: true });
      await vi.waitFor(() => {
        expect(releaseWrite).toBeTypeOf('function');
      });
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(true);
      releaseWrite?.();
      await writePromise;
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(false);
    } finally {
      service.stopUpdateService();
    }
  });

  it('keeps the staged patch when an org-default write is rejected', async () => {
    const service = await bootWithStagedPatch({ enabled: false });
    tryEnableUncustomizedBetaAtomic.mockResolvedValue(false);
    try {
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(true);
      await expect(service.enableUncustomizedBetaChannel()).resolves.toBe(false);
      expect(service.getUpdateStatus()).toBe('ready');
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(true);
    } finally {
      service.stopUpdateService();
    }
  });

  it('keeps a settings-page hold when a concurrent org-default write throws', async () => {
    const service = await bootWithStagedPatch({ enabled: true });
    let releaseProbe: ((busy: boolean) => void) | undefined;
    const probeStarted = new Promise<void>((resolveStarted) => {
      service.setUpdateAutoRelaunchBusyProbe(
        () =>
          new Promise<boolean>((resolveProbe) => {
            resolveStarted();
            releaseProbe = resolveProbe;
          }),
      );
    });
    let releaseWrite: (() => void) | undefined;
    writeEnableBeta.mockImplementation(
      () =>
        new Promise<undefined>((resolve) => {
          releaseWrite = () => resolve(undefined);
        }),
    );
    tryEnableUncustomizedBetaAtomic.mockRejectedValue(new Error('lock timeout'));
    try {
      await probeStarted;
      const setHandler = ipcHandlers.get('update-channel-settings-set');
      expect(setHandler).toBeTypeOf('function');
      const writePromise = setHandler?.({ sender: { id: 1 } }, { enableBeta: true });
      await vi.waitFor(() => {
        expect(releaseWrite).toBeTypeOf('function');
      });
      await expect(service.enableUncustomizedBetaChannel()).rejects.toThrow('lock timeout');
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(true);
      releaseProbe?.(false);
      await vi.waitFor(() => {
        expect(service.getUpdateStatus()).toBe('ready');
      });
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(true);
      logInfo.mockClear();
      ipcListeners.get('update-relaunch')?.({}, 'dark');
      expect(logInfo.mock.calls.map((call) => String(call[0]))).toEqual(
        expect.arrayContaining([
          expect.stringContaining('executeRelaunch() aborted'),
        ]),
      );
      expect(service.getUpdateStatus()).toBe('ready');
      releaseWrite?.();
      await writePromise;
      await vi.waitFor(() => {
        expect(service.getUpdateStatus()).toBe('idle');
      });
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(false);
    } finally {
      service.stopUpdateService();
    }
  });

  it('applies a newer same-path patch after a deferred channel change', async () => {
    const sharedHotfix = 'app/darwin-arm64/xdt-maker-hotfix.zip';
    const service = await bootWithStagedPatch({
      enabled: true,
      manifest: updateManifest('0.0.65', sharedHotfix),
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    let releaseProbe: ((busy: boolean) => void) | undefined;
    const probeStarted = new Promise<void>((resolveStarted) => {
      service.setUpdateAutoRelaunchBusyProbe(
        () =>
          new Promise<boolean>((resolveProbe) => {
            resolveStarted();
            releaseProbe = resolveProbe;
          }),
      );
    });
    try {
      await probeStarted;
      await expect(service.enableUncustomizedBetaChannel()).resolves.toBe(true);
      service.setUpdateAutoRelaunchBusyProbe(() => true);
      readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
      readUpdateChannelSettings.mockReturnValue({
        enableBeta: true,
        orgDefaultEnableBeta: true,
      });
      fetchManifest.mockResolvedValue(updateManifest('0.0.66', sharedHotfix));
      await expect(service.checkForUpdate()).resolves.toBe('ready');
      expect(service.getUpdateStatus()).toBe('ready');
      logInfo.mockClear();
      ipcListeners.get('update-relaunch')?.({}, 'dark');
      expect(logInfo.mock.calls.map((call) => String(call[0])).join('\n')).not.toContain(
        'executeRelaunch() aborted',
      );
      expect(logInfo.mock.calls.map((call) => String(call[0])).join('\n')).toContain(
        'executeRelaunch() called',
      );
      expect(
        fs.readFileSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'), 'utf-8'),
      ).toContain('0.0.66');
    } finally {
      exitSpy.mockRestore();
      releaseProbe?.(true);
      service.stopUpdateService();
    }
  });

  it('does not treat a failed settings write as a committed channel change', async () => {
    const service = await bootWithStagedPatch({ enabled: true });
    let releaseProbe: ((busy: boolean) => void) | undefined;
    const probeStarted = new Promise<void>((resolveStarted) => {
      service.setUpdateAutoRelaunchBusyProbe(
        () =>
          new Promise<boolean>((resolveProbe) => {
            resolveStarted();
            releaseProbe = resolveProbe;
          }),
      );
    });
    let rejectWrite: ((error: Error) => void) | undefined;
    writeEnableBeta.mockImplementation(
      () =>
        new Promise<undefined>((_resolve, reject) => {
          rejectWrite = reject;
        }),
    );
    try {
      await probeStarted;
      const setHandler = ipcHandlers.get('update-channel-settings-set');
      expect(setHandler).toBeTypeOf('function');
      const writePromise = setHandler?.({ sender: { id: 1 } }, { enableBeta: true });
      await vi.waitFor(() => {
        expect(rejectWrite).toBeTypeOf('function');
      });
      rejectWrite?.(new Error('lock timeout'));
      await expect(writePromise).rejects.toThrow();
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(true);
      releaseProbe?.(true);
      await vi.waitFor(() => {
        expect(service.getUpdateStatus()).toBe('ready');
      });
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(true);
    } finally {
      service.stopUpdateService();
    }
  });

  it('does not treat a failed settings write as an external channel change', async () => {
    const service = await bootWithStagedPatch({ enabled: true });
    let releaseProbe: ((busy: boolean) => void) | undefined;
    const probeStarted = new Promise<void>((resolveStarted) => {
      service.setUpdateAutoRelaunchBusyProbe(
        () =>
          new Promise<boolean>((resolveProbe) => {
            resolveStarted();
            releaseProbe = resolveProbe;
          }),
      );
    });
    writeEnableBeta.mockRejectedValueOnce(new Error('lock timeout'));
    try {
      await probeStarted;
      const setHandler = ipcHandlers.get('update-channel-settings-set');
      expect(setHandler).toBeTypeOf('function');
      await expect(setHandler?.({ sender: { id: 1 } }, { enableBeta: true })).rejects.toThrow();
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(true);
      releaseProbe?.(true);
      await vi.waitFor(() => {
        expect(service.getUpdateStatus()).toBe('ready');
      });
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(true);
    } finally {
      service.stopUpdateService();
    }
  });

  it('does not let a failed settings write overwrite a committed observed channel', async () => {
    const service = await bootWithStagedPatch({ enabled: false });
    let releaseFirstWrite: (() => void) | undefined;
    let rejectSecondWrite: ((error: Error) => void) | undefined;
    let writeCalls = 0;
    writeEnableBeta.mockImplementation(
      () =>
        new Promise<undefined>((resolve, reject) => {
          writeCalls += 1;
          if (writeCalls === 1) {
            releaseFirstWrite = () => resolve(undefined);
            return;
          }
          rejectSecondWrite = reject;
        }),
    );
    try {
      const setHandler = ipcHandlers.get('update-channel-settings-set');
      expect(setHandler).toBeTypeOf('function');
      const firstWrite = setHandler?.({ sender: { id: 1 } }, { enableBeta: true });
      const secondWrite = setHandler?.({ sender: { id: 1 } }, { enableBeta: true });
      await vi.waitFor(() => {
        expect(releaseFirstWrite).toBeTypeOf('function');
        expect(rejectSecondWrite).toBeTypeOf('function');
      });
      readUpdateChannelSettings.mockReturnValue({
        enableBeta: true,
        orgDefaultEnableBeta: true,
      });
      releaseFirstWrite?.();
      await firstWrite;
      rejectSecondWrite?.(new Error('lock timeout'));
      await expect(secondWrite).rejects.toThrow();
      await expect(service.checkForUpdate()).resolves.toBe('ready');
      expect(service.getUpdateStatus()).toBe('ready');
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(true);
    } finally {
      service.stopUpdateService();
    }
  });

  it('invalidates the staged patch when another instance already enabled beta', async () => {
    const service = await bootWithStagedPatch({ enabled: true });
    let releaseProbe: ((busy: boolean) => void) | undefined;
    const probeStarted = new Promise<void>((resolveStarted) => {
      service.setUpdateAutoRelaunchBusyProbe(
        () =>
          new Promise<boolean>((resolveProbe) => {
            resolveStarted();
            releaseProbe = resolveProbe;
          }),
      );
    });
    tryEnableUncustomizedBetaAtomic.mockImplementation(async () => {
      readUpdateChannelSettings.mockReturnValue({
        enableBeta: true,
        orgDefaultEnableBeta: true,
      });
      return false;
    });
    try {
      await probeStarted;
      await expect(service.enableUncustomizedBetaChannel()).resolves.toBe(false);
      expect(service.getUpdateStatus()).toBe('ready');
      releaseProbe?.(false);
      await vi.waitFor(() => {
        expect(service.getUpdateStatus()).toBe('idle');
      });
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(false);
    } finally {
      service.stopUpdateService();
    }
  });

  it('releases a pending hold when the org-default write throws', async () => {
    const service = await bootWithStagedPatch({ enabled: true });
    let releaseProbe: ((busy: boolean) => void) | undefined;
    const probeStarted = new Promise<void>((resolveStarted) => {
      service.setUpdateAutoRelaunchBusyProbe(
        () =>
          new Promise<boolean>((resolveProbe) => {
            resolveStarted();
            releaseProbe = resolveProbe;
          }),
      );
    });
    tryEnableUncustomizedBetaAtomic.mockRejectedValue(new Error('lock timeout'));
    try {
      await probeStarted;
      await expect(service.enableUncustomizedBetaChannel()).rejects.toThrow('lock timeout');
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(true);
      releaseProbe?.(true);
      await vi.waitFor(() => {
        expect(service.getUpdateStatus()).toBe('ready');
      });
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(true);
    } finally {
      service.stopUpdateService();
    }
  });

  it('does not apply a leftover patch after an offline channel change', async () => {
    const updatesDir = path.join(TEST_USER_DATA, 'updates');
    fs.mkdirSync(updatesDir, { recursive: true });
    fs.writeFileSync(path.join(updatesDir, 'xdt-maker-0.0.65.zip'), 'update');
    fs.writeFileSync(
      path.join(updatesDir, 'patch-info.json'),
      JSON.stringify({
        version: '0.0.65',
        fileName: 'xdt-maker-0.0.65.zip',
        sha256: 'abc',
        enableBeta: false,
      }),
    );
    const flagPath = path.join(TEST_USER_DATA, 'relogin-required.flag');
    fs.writeFileSync(flagPath, JSON.stringify({ version: '0.0.65' }));
    readUpdateChannelSettings.mockReturnValue({
      enableBeta: true,
      orgDefaultEnableBeta: true,
    });
    fetchManifest.mockResolvedValue(null);
    const service = await freshUpdateService('darwin');
    service.initUpdateService();
    try {
      const handler = ipcHandlers.get('update-check-startup');
      expect(handler).toBeTypeOf('function');
      await expect(handler?.()).resolves.toMatchObject({
        hasUpdate: false,
        action: 'none',
        error: 'manifest_failed',
      });
      expect(service.getUpdateStatus()).toBe('idle');
      await vi.waitFor(() => {
        expect(fs.existsSync(path.join(updatesDir, 'patch-info.json'))).toBe(false);
        expect(fs.existsSync(path.join(updatesDir, 'xdt-maker-0.0.65.zip'))).toBe(false);
        expect(fs.existsSync(flagPath)).toBe(false);
      });
    } finally {
      service.stopUpdateService();
    }
  });
});

describe('Windows updater prerequisites', () => {
  it('defers the first startup relaunch and exposes the prerequisite error', async () => {
    vi.useFakeTimers();
    checkWindowsUpdaterPrerequisites.mockReturnValue({
      satisfied: false,
      missingFiles: ['vcruntime140.dll', 'vcruntime140_1.dll'],
    });
    fetchManifest.mockResolvedValue(updateManifest('0.0.65'));
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, 'update');
      return { path: targetPath, size: 123 };
    });

    const service = await freshUpdateService('win32');
    service.initUpdateService();
    try {
      const startupHandler = ipcHandlers.get('update-check-startup');
      await expect(startupHandler?.()).resolves.toMatchObject({
        hasUpdate: true,
        action: 'none',
        version: '0.0.65',
      });
      expect(ipcHandlers.get('update-get-status')?.()).toMatchObject({
        status: 'ready',
        version: '0.0.65',
        errorCode: 'windows_vc_runtime_missing',
      });
      expect(spawnProcess).not.toHaveBeenCalled();
      expect(service.isUpdateRelaunchImminent()).toBe(false);
    } finally {
      service.stopUpdateService();
    }
  });

  it('allows peer idle install on Windows after missing VC++ runtime is fixed without restarting', async () => {
    vi.useFakeTimers();
    const manifest = updateManifest('0.0.65');
    fetchManifest.mockResolvedValue(manifest);
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
    checkWindowsUpdaterPrerequisites.mockReturnValue({
      satisfied: false,
      missingFiles: ['vcruntime140_1.dll'],
    });
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, 'update');
      return { path: targetPath, size: 123 };
    });

    const resourcesPath = path.join(TEST_ROOT, 'resources-win-recover');
    fs.mkdirSync(resourcesPath, { recursive: true });
    fs.writeFileSync(path.join(resourcesPath, 'cindy-updater.exe'), 'updater');
    const resourcesPathDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
    Object.defineProperty(process, 'resourcesPath', {
      value: resourcesPath,
      configurable: true,
    });
    const { createPeerAppUpdateHandler, peerIdleWait, PEER_APP_UPDATE_APPLY_DELAY_MS } = await import('../device-link/peerAppUpdate');
    const service = await freshUpdateService('win32');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    service.initUpdateService();
    const handler = createPeerAppUpdateHandler({
      platform: 'win32',
      runtimeKind: 'desktop',
      appVersion: () => appGetVersion(),
      check: (options) => service.checkAppUpdateForAgent(options),
      apply: (options) => service.applyConfirmedAppUpdateForAgent(options),
      isBusy: async () => false,
      captureScope: () => () => true,
      readIdleWait: async (deviceId, targetVersion) => peerIdleWait(
        await service.readIdleInstallBlockReasonForPeer(deviceId, targetVersion),
        { tasksRunning: async () => false, remotelyUsed: () => false },
      ),
      readPolicy: () => service.readAutoUpdatePolicyForPeer(),
      now: () => Date.now(),
      log: { info: () => {}, warn: () => {} },
    });
    try {
      await expect(service.checkForUpdate(manifest)).resolves.toBe('ready');
      ipcListeners.get('update-relaunch')?.({}, 'dark');
      await vi.waitFor(() => expect(ipcHandlers.get('update-get-status')?.()).toMatchObject({
        status: 'ready',
        version: '0.0.65',
        errorCode: 'windows_vc_runtime_missing',
      }));

      checkWindowsUpdaterPrerequisites.mockReturnValue({ satisfied: true, missingFiles: [] });
      powerMonitorGetSystemIdleState.mockReturnValue('idle');
      powerMonitorGetSystemIdleTime.mockReturnValue(600);

      await expect(service.readIdleInstallBlockReasonForPeer('studio')).resolves.toBeNull();
      await handler.handle({ action: 'install', expectedVersion: '0.0.65', whenIdle: true }, 'studio', 'Studio Mac');
      await vi.advanceTimersByTimeAsync(PEER_APP_UPDATE_APPLY_DELAY_MS + 1_000);
      await vi.waitFor(() => expect(spawnProcess).toHaveBeenCalledOnce());
      expect(ipcHandlers.get('update-get-status')?.()).toMatchObject({
        status: 'ready',
        version: '0.0.65',
        errorCode: undefined,
      });
    } finally {
      handler.dispose();
      service.stopUpdateService();
      exitSpy.mockRestore();
      const spawnedCommand = spawnProcess.mock.calls[0]?.[0];
      if (typeof spawnedCommand === 'string' && path.basename(path.dirname(spawnedCommand)).startsWith('cindy-update-')) {
        fs.rmSync(path.dirname(spawnedCommand), { recursive: true, force: true });
      }
      fs.rmSync(resourcesPath, { recursive: true, force: true });
      if (resourcesPathDescriptor) {
        Object.defineProperty(process, 'resourcesPath', resourcesPathDescriptor);
      } else {
        delete (process as { resourcesPath?: string }).resourcesPath;
      }
    }
  });

  it('keeps Cindy and the staged patch intact when the VC++ Runtime is missing', async () => {
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
    checkWindowsUpdaterPrerequisites.mockReturnValue({
      satisfied: false,
      missingFiles: ['vcruntime140_1.dll'],
    });
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, 'update');
      return { path: targetPath, size: 123 };
    });

    const service = await freshUpdateService('win32');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    service.initUpdateService();
    try {
      await expect(service.checkForUpdate(updateManifest('0.0.65'))).resolves.toBe('ready');
      const patchInfoPath = path.join(TEST_USER_DATA, 'updates', 'patch-info.json');
      const patchInfoBefore = JSON.parse(fs.readFileSync(patchInfoPath, 'utf-8')) as {
        fileName: string;
      };
      const stagedPatchPath = path.join(TEST_USER_DATA, 'updates', patchInfoBefore.fileName);

      ipcListeners.get('update-relaunch')?.({}, 'dark');

      await vi.waitFor(() => {
        expect(ipcHandlers.get('update-get-status')?.()).toMatchObject({
          status: 'ready',
          version: '0.0.65',
          errorCode: 'windows_vc_runtime_missing',
        });
      });
      const patchInfoAfter = JSON.parse(fs.readFileSync(patchInfoPath, 'utf-8')) as {
        applyAttempts?: number;
      };
      expect(patchInfoAfter.applyAttempts).toBeUndefined();
      expect(fs.existsSync(stagedPatchPath)).toBe(true);
      expect(spawnProcess).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();
      expect(service.isUpdateRelaunchImminent()).toBe(false);
    } finally {
      exitSpy.mockRestore();
      service.stopUpdateService();
    }
  });

  it.each([
    { stageResult: 'fallback-safe' as const, prerequisiteChecks: 2 },
    { stageResult: 'blocked' as const, prerequisiteChecks: 1 },
  ])('keeps the patch and retry count when Runtime staging is $stageResult', async ({
    stageResult,
    prerequisiteChecks,
  }) => {
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
    checkWindowsUpdaterPrerequisites
      .mockReturnValueOnce({ satisfied: true, missingFiles: [] })
      .mockReturnValue({
        satisfied: false,
        missingFiles: ['vcruntime140.dll', 'vcruntime140_1.dll'],
      });
    stageBundledWindowsUpdaterRuntime.mockReturnValue(stageResult);
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, 'update');
      return { path: targetPath, size: 123 };
    });

    const resourcesPath = path.join(TEST_ROOT, 'resources');
    fs.mkdirSync(resourcesPath, { recursive: true });
    fs.writeFileSync(path.join(resourcesPath, 'cindy-updater.exe'), 'updater');
    const resourcesPathDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
    Object.defineProperty(process, 'resourcesPath', {
      value: resourcesPath,
      configurable: true,
    });
    const now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    const updaterWorkDir = path.join(os.tmpdir(), `cindy-update-${now}`);

    const service = await freshUpdateService('win32');
    service.initUpdateService();
    try {
      await expect(service.checkForUpdate(updateManifest('0.0.65'))).resolves.toBe('ready');
      const patchInfoPath = path.join(TEST_USER_DATA, 'updates', 'patch-info.json');
      const patchInfoBefore = JSON.parse(fs.readFileSync(patchInfoPath, 'utf-8')) as {
        fileName: string;
      };
      const stagedPatchPath = path.join(TEST_USER_DATA, 'updates', patchInfoBefore.fileName);

      ipcListeners.get('update-relaunch')?.({}, 'dark');

      await vi.waitFor(() => {
        expect(checkWindowsUpdaterPrerequisites).toHaveBeenCalledTimes(prerequisiteChecks);
        expect(ipcHandlers.get('update-get-status')?.()).toMatchObject({
          status: 'ready',
          version: '0.0.65',
          errorCode: 'windows_vc_runtime_missing',
        });
      });
      if (stageResult === 'fallback-safe') {
        expect(checkWindowsUpdaterPrerequisites).toHaveBeenNthCalledWith(2, undefined, '');
      }
      const patchInfoAfter = JSON.parse(fs.readFileSync(patchInfoPath, 'utf-8')) as {
        applyAttempts?: number;
      };
      expect(patchInfoAfter.applyAttempts).toBeUndefined();
      expect(fs.existsSync(stagedPatchPath)).toBe(true);
      expect(spawnProcess).not.toHaveBeenCalled();
      expect(service.isUpdateRelaunchImminent()).toBe(false);
    } finally {
      service.stopUpdateService();
      nowSpy.mockRestore();
      fs.rmSync(updaterWorkDir, { recursive: true, force: true });
      if (resourcesPathDescriptor) {
        Object.defineProperty(process, 'resourcesPath', resourcesPathDescriptor);
      } else {
        Reflect.deleteProperty(process, 'resourcesPath');
      }
    }
  });

  it('does not repeatedly auto-relaunch a prerequisite-blocked patch', async () => {
    vi.useFakeTimers();
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: true });
    checkWindowsUpdaterPrerequisites.mockReturnValue({
      satisfied: false,
      missingFiles: ['vcruntime140.dll', 'vcruntime140_1.dll'],
    });
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, 'update');
      return { path: targetPath, size: 123 };
    });

    const service = await freshUpdateService('win32');
    service.initUpdateService();
    try {
      await expect(service.checkForUpdate(updateManifest('0.0.65'))).resolves.toBe('ready');
      await vi.waitFor(() => {
        expect(checkWindowsUpdaterPrerequisites).toHaveBeenCalledTimes(1);
      });

      await vi.advanceTimersByTimeAsync(2 * 60 * 1000);

      expect(checkWindowsUpdaterPrerequisites).toHaveBeenCalledTimes(1);
      expect(spawnProcess).not.toHaveBeenCalled();
      expect(service.getUpdateStatus()).toBe('ready');
      expect(service.isUpdateRelaunchImminent()).toBe(false);
    } finally {
      service.stopUpdateService();
    }
  });
});

describe('splash 启动下载 0% 显式广播', () => {
  interface SentIpc {
    channel: string;
    payload: { progress?: number; received?: number; total?: number };
  }

  function makeProgressCollector() {
    const sends: SentIpc[] = [];
    const win = {
      isDestroyed: () => false,
      webContents: {
        send: (channel: string, payload: SentIpc['payload']) => {
          sends.push({ channel, payload });
        },
      },
    };
    browserWindowGetAllWindows.mockReturnValue([win as never]);
    const progressSends = () => sends.filter((s) => s.channel === 'app-update-progress');
    return { sends, progressSends };
  }

  function mockDownloadSuccess(onInvoke?: () => void) {
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      onInvoke?.();
      fs.mkdirSync(path.join(TEST_USER_DATA, 'updates'), { recursive: true });
      fs.writeFileSync(targetPath, 'update');
      return { path: targetPath, size: 123 };
    });
  }

  beforeEach(() => {
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
  });

  it('启动(非 wasReady)路径:download() 之前恰好广播一次 progress:0', async () => {
    const { progressSends } = makeProgressCollector();
    let progressCountWhenDownloadStarted = -1;
    mockDownloadSuccess(() => {
      progressCountWhenDownloadStarted = progressSends().length;
    });

    const { checkForUpdate } = await freshUpdateService('darwin');
    expect(await checkForUpdate(updateManifest())).toBe('ready');

    expect(progressCountWhenDownloadStarted).toBe(1);
    const payloads = progressSends().map((s) => s.payload);
    expect(payloads[0]).toMatchObject({ progress: 0, received: 0, total: 123 });
    expect(payloads[payloads.length - 1]).toMatchObject({ progress: 100 });
  });

  it.each([false, true])('streams slow bytes and repeated retries without extra logs (wasReady=%s)', async (wasReady) => {
    const { sends, progressSends } = makeProgressCollector();
    const service = await freshUpdateService('darwin');
    if (wasReady) {
      mockDownloadSuccess();
      expect(await service.checkForUpdate(updateManifest('0.0.65'))).toBe('ready');
      sends.length = 0;
    }
    const progressLogs = () => logInfo.mock.calls.filter(([msg]) => String(msg).includes('broadcastUpdateProgress')).length;
    const samples: Array<{ payload: SentIpc['payload'] | undefined; logs: number }> = [];
    const sample = () => samples.push({ payload: progressSends().at(-1)?.payload, logs: progressLogs() });
    download.mockImplementation(async (opts: {
      targetPath: string;
      onProgress: (e: object) => void;
      onRetry: (e: object) => void;
    }) => {
      const total = 1024 ** 3;
      const tick = (loaded: number, speedBps: number) => {
        opts.onProgress({ loaded, total, percent: loaded / total * 100, speedBps });
      };
      tick(1024, 1024);
      sample();
      vi.advanceTimersByTime(200);
      tick(4096, 2048);
      sample();
      for (const attempt of [2, 3]) {
        opts.onRetry({ attempt, delayMs: 1000, cause: new Error('connection reset') });
        sample();
      }
      fs.mkdirSync(path.join(TEST_USER_DATA, 'updates'), { recursive: true });
      fs.writeFileSync(opts.targetPath, 'update');
      return { path: opts.targetPath, size: 123 };
    });
    vi.useFakeTimers();
    try {
      expect(await service.checkForUpdate(updateManifest('0.0.66'))).toBe('ready');
      expect(samples[1].payload).toMatchObject({
        progress: 0, received: 4096, total: 1024 ** 3, download: { loaded: 4096, speedBps: 2048 },
      });
      expect(samples[1].logs).toBe(samples[0].logs);
      for (const attempt of [2, 3]) {
        expect(samples[attempt].payload).toMatchObject({ download: { phase: 'retrying', attempt } });
        expect(samples[attempt].logs).toBe(samples[0].logs + 1);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('announces a retry and verification on the splash channel before the next byte', async () => {
    const { progressSends } = makeProgressCollector();
    download.mockImplementation(
      async (opts: {
        targetPath: string;
        onProgress: (e: object) => void;
        onRetry: (e: object) => void;
        onVerifying: () => void;
      }) => {
        opts.onProgress({ loaded: 40, total: 123, percent: 32.5, speedBps: 10 });
        opts.onRetry({ attempt: 2, delayMs: 1000, cause: new Error('connection reset') });
        opts.onProgress({ loaded: 40, total: 123, percent: 32.5, speedBps: 10 });
        opts.onVerifying();
        fs.mkdirSync(path.join(TEST_USER_DATA, 'updates'), { recursive: true });
        fs.writeFileSync(opts.targetPath, 'update');
        return { path: opts.targetPath, size: 123 };
      },
    );

    const { checkForUpdate } = await freshUpdateService('darwin');
    expect(await checkForUpdate(updateManifest())).toBe('ready');

    const phases = progressSends().map(
      (s) => (s.payload as { download?: { phase: string } }).download?.phase,
    );
    expect(progressSends().map((s) => s.payload)).toContainEqual(
      expect.objectContaining({
        download: expect.objectContaining({ phase: 'retrying', attempt: 2, retryReason: 'network' }),
      }),
    );
    const announced = phases.filter((phase, i) => phase && phase !== phases[i - 1]);
    expect(announced).toEqual(['downloading', 'retrying', 'downloading', 'verifying', 'completed']);
  });

  it('superseding(wasReady)路径:下载前不向 splash 通道广播 0%', async () => {
    const { sends, progressSends } = makeProgressCollector();
    mockDownloadSuccess();

    const service = await freshUpdateService('darwin');
    expect(await service.checkForUpdate(updateManifest('0.0.65'))).toBe('ready');

    sends.length = 0;
    let progressCountWhenDownloadStarted = -1;
    mockDownloadSuccess(() => {
      progressCountWhenDownloadStarted = progressSends().length;
    });

    expect(await service.checkForUpdate(updateManifest('0.0.66'))).toBe('ready');
    expect(progressCountWhenDownloadStarted).toBe(0);
  });
});

describe('update-get-status download snapshot', () => {
  beforeEach(() => {
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
  });

  it('omits download fields while idle and after the update becomes ready', async () => {
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, 'update');
      return { path: targetPath, size: 123 };
    });
    const service = await freshUpdateService('darwin');
    service.initUpdateService();
    try {
      const idle = ipcHandlers.get('update-get-status')?.() as Record<string, unknown>;
      expect(idle).toMatchObject({ status: 'idle' });
      expect(idle).not.toHaveProperty('download');
      expect(idle).not.toHaveProperty('downloadingVersion');

      expect(await service.checkForUpdate(updateManifest('0.0.65'))).toBe('ready');
      const ready = ipcHandlers.get('update-get-status')?.() as Record<string, unknown>;
      expect(ready).toMatchObject({ status: 'ready', version: '0.0.65' });
      expect(ready).not.toHaveProperty('download');
      expect(ready).not.toHaveProperty('downloadingVersion');
    } finally {
      service.stopUpdateService();
    }
  });

  it('returns the live download snapshot and target version while downloading', async () => {
    let finish!: () => void;
    download.mockImplementation(
      ({
        targetPath,
        onProgress,
      }: {
        targetPath: string;
        onProgress: (event: { loaded: number; total: number; percent: number; speedBps: number }) => void;
      }) =>
        new Promise((resolve) => {
          onProgress({ loaded: 40, total: 123, percent: 32.5, speedBps: 10 });
          finish = () => {
            fs.mkdirSync(path.dirname(targetPath), { recursive: true });
            fs.writeFileSync(targetPath, 'update');
            resolve({ path: targetPath, size: 123 });
          };
        }),
    );
    const service = await freshUpdateService('darwin');
    service.initUpdateService();
    try {
      const pending = service.checkForUpdate(updateManifest('0.0.65'));
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
      const snapshot = ipcHandlers.get('update-get-status')?.() as {
        status: string;
        downloadingVersion?: string;
        download?: { phase: string; loaded: number; total: number | null; speedBps: number; percent: number | null };
      };
      expect(snapshot).toMatchObject({ status: 'downloading', downloadingVersion: '0.0.65' });
      expect(snapshot.download).toMatchObject({
        phase: 'downloading',
        loaded: 40,
        total: 123,
        speedBps: 10,
      });
      expect(snapshot.download?.percent).toBeCloseTo((40 / 123) * 100, 5);
      finish();
      expect(await pending).toBe('ready');
    } finally {
      service.stopUpdateService();
    }
  });

  it('returns the downloading target and snapshot while a newer update supersedes a ready one', async () => {
    let finishSecond!: () => void;
    download.mockImplementation(
      ({
        targetPath,
        onProgress,
      }: {
        targetPath: string;
        onProgress?: (event: { loaded: number; total: number; percent: number; speedBps: number }) => void;
      }) => {
        if (download.mock.calls.length === 2) {
          return new Promise((resolve) => {
            onProgress?.({ loaded: 30, total: 123, percent: 24.4, speedBps: 5 });
            finishSecond = () => {
              fs.mkdirSync(path.dirname(targetPath), { recursive: true });
              fs.writeFileSync(targetPath, 'update');
              resolve({ path: targetPath, size: 123 });
            };
          });
        }
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, 'update');
        return Promise.resolve({ path: targetPath, size: 123 });
      },
    );
    const service = await freshUpdateService('darwin');
    service.initUpdateService();
    try {
      expect(await service.checkForUpdate(updateManifest('0.0.65'))).toBe('ready');
      const pending = service.checkForUpdate(updateManifest('0.0.66'));
      await vi.waitFor(() => expect(finishSecond).toBeTypeOf('function'));
      const snapshot = ipcHandlers.get('update-get-status')?.() as {
        status: string;
        version?: string;
        downloadingVersion?: string;
        download?: { phase: string; loaded: number; total: number | null; speedBps: number };
      };
      expect(snapshot).toMatchObject({
        status: 'superseding',
        version: '0.0.65',
        downloadingVersion: '0.0.66',
      });
      expect(snapshot.download).toMatchObject({
        phase: 'downloading',
        loaded: 30,
        total: 123,
        speedBps: 5,
      });
      finishSecond();
      expect(await pending).toBe('ready');
      const ready = ipcHandlers.get('update-get-status')?.() as Record<string, unknown>;
      expect(ready).toMatchObject({ status: 'ready', version: '0.0.66' });
      expect(ready).not.toHaveProperty('download');
      expect(ready).not.toHaveProperty('downloadingVersion');
    } finally {
      service.stopUpdateService();
    }
  });
});

describe('unattended auto-relaunch Pi subagent launch-fence deferral', () => {
  const RUN_ID = '123e4567-e89b-42d3-a456-426614174099';

  function writePiSubagentStatus(
    state: 'running' | 'completed',
    nowMs = Date.now(),
  ): { agentHome: string; statusPath: string; fencePath: string } {
    const agentHome = path.join(TEST_USER_DATA, 'pi-agent-home');
    const runDir = path.join(agentHome, 'runtime', 'pi-subagent-runs', 'session-1', RUN_ID);
    fs.mkdirSync(runDir, { recursive: true });
    const statusPath = path.join(runDir, 'status.json');
    fs.writeFileSync(
      statusPath,
      JSON.stringify({
        version: 1,
        runId: RUN_ID,
        taskId: 'tool-1',
        parentSessionId: 'session-1',
        runtimeOwnerId: `${process.pid}.1:test-host`,
        runnerInstanceId: 'runner-1',
        runnerPid: process.pid,
        state,
        startedAt: nowMs,
        updatedAt: nowMs,
        tasks: [
          {
            childId: `${RUN_ID}-1`,
            sessionId: `${RUN_ID}-1`,
            agent: 'scout',
            status: state === 'running' ? 'running' : 'completed',
          },
        ],
      }),
    );
    const fencePath = actualPiSubagentRuns!.piSubagentLaunchFencePath(agentHome, process.pid);
    return { agentHome, statusPath, fencePath };
  }

  async function stagePatchForRelaunch(options: { autoRelaunchOnIdle: boolean }) {
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: options.autoRelaunchOnIdle });
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.join(TEST_USER_DATA, 'updates'), { recursive: true });
      fs.writeFileSync(targetPath, 'update');
      return { path: targetPath, size: 123 };
    });
    const service = await freshUpdateService('darwin');
    service.initUpdateService();
    return service;
  }

  function createDeferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  function createExitSignal() {
    const exited = createDeferred();
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      exited.resolve();
      return undefined;
    }) as never);
    return { exitSpy, exited: exited.promise };
  }

  function createFenceRetryController() {
    const pendingRetryDelays = new Map<ReturnType<typeof setTimeout>, number>();
    let onRetryTimerScheduled: (() => void) | null = null;
    const originalFakeSetTimeout = globalThis.setTimeout;
    const originalFakeClearTimeout = globalThis.clearTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      const isRetryTimer = typeof delay === 'number' && delay > 0 && delay <= 100;
      let handle!: ReturnType<typeof setTimeout>;
      const wrapped = (...cbArgs: unknown[]) => {
        if (isRetryTimer) {
          pendingRetryDelays.delete(handle);
        }
        callback(...cbArgs);
      };
      handle = originalFakeSetTimeout(wrapped, delay, ...args);
      if (isRetryTimer) {
        pendingRetryDelays.set(handle, delay);
        onRetryTimerScheduled?.();
      }
      return handle;
    }) as typeof globalThis.setTimeout);
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((
      handle?: ReturnType<typeof setTimeout>,
    ) => {
      if (handle !== undefined) {
        pendingRetryDelays.delete(handle);
      }
      return originalFakeClearTimeout(handle);
    }) as typeof globalThis.clearTimeout);

    return {
      async waitFor(promise: Promise<void>): Promise<void> {
        let settled = false;
        void promise.finally(() => {
          settled = true;
          onRetryTimerScheduled?.();
        });
        let advancedMs = 0;
        while (!settled) {
          if (pendingRetryDelays.size > 0) {
            const stepMs = Math.min(100, Math.max(...pendingRetryDelays.values()));
            if (advancedMs + stepMs > 2_000) {
              throw new Error('Launch fence retry timers exceeded budget while waiting for settlement');
            }
            await vi.advanceTimersByTimeAsync(stepMs);
            advancedMs += stepMs;
            continue;
          }
          const nextEvent = createDeferred();
          onRetryTimerScheduled = nextEvent.resolve;
          await Promise.race([promise, nextEvent.promise]);
          onRetryTimerScheduled = null;
        }
        await promise;
      },
      restore() {
        onRetryTimerScheduled = null;
        pendingRetryDelays.clear();
        clearTimeoutSpy.mockRestore();
        setTimeoutSpy.mockRestore();
      },
    };
  }

  function readPatchInfo(patchInfoPath: string): { applyAttempts?: number } {
    return JSON.parse(fs.readFileSync(patchInfoPath, 'utf8')) as { applyAttempts?: number };
  }

  it('defers without stopping runners when a Pi subagent starts before the launch fence closes, then applies once idle', async () => {
    const fenceRetry = createFenceRetryController();
    const { exitSpy, exited } = createExitSignal();
    const service = await stagePatchForRelaunch({ autoRelaunchOnIdle: false });
    try {
      expect(await service.checkForUpdate(updateManifest('0.0.65'))).toBe('ready');
      const updatesDir = path.join(TEST_USER_DATA, 'updates');
      const stagedFile = path.join(updatesDir, path.basename(updateManifest('0.0.65').app.hotfix.file));
      const patchInfoPath = path.join(updatesDir, 'patch-info.json');
      const resumeMarkerPath = path.join(TEST_USER_DATA, 'resume-interrupted-tasks-on-startup.json');
      const patchInfoBefore = readPatchInfo(patchInfoPath);
      expect(patchInfoBefore.applyAttempts ?? 0).toBe(0);
      expect(fs.existsSync(resumeMarkerPath)).toBe(false);

      const agentHome = path.join(TEST_USER_DATA, 'pi-agent-home');
      const fencePath = actualPiSubagentRuns!.piSubagentLaunchFencePath(agentHome, process.pid);

      let fenceExistedDuringRecheck = false;
      let injectRace = true;
      const firstFenceReleased = createDeferred();
      let releaseCount = 0;

      acquirePiSubagentLaunchFenceSpy.mockImplementation(async (home: string) => {
        if (injectRace) {
          injectRace = false;
          writePiSubagentStatus('running');
        }
        const release = await actualPiSubagentRuns!.acquirePiSubagentLaunchFence(home);
        return async () => {
          await release();
          releaseCount += 1;
          if (releaseCount === 1) {
            firstFenceReleased.resolve();
          }
        };
      });
      hasActivePiSubagentRunsSyncSpy.mockImplementation((home, scope) => {
        if (fs.existsSync(fencePath)) {
          fenceExistedDuringRecheck = true;
        }
        return actualPiSubagentRuns!.hasActivePiSubagentRunsSync(home, scope);
      });

      readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: true });
      service.setUpdateAutoRelaunchBusyProbe(() => false);

      await fenceRetry.waitFor(firstFenceReleased.promise);
      await Promise.resolve();

      expect(acquirePiSubagentLaunchFenceSpy).toHaveBeenCalledTimes(1);
      expect(fenceExistedDuringRecheck).toBe(true);
      expect(hasActivePiSubagentRunsSyncSpy).toHaveBeenCalledWith(agentHome, { hostPid: process.pid });
      expect(stopAllPiSubagentRunsForExitSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(fencePath)).toBe(false);

      expect(spawnProcess).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();
      expect(service.getUpdateStatus()).toBe('ready');
      expect(fs.existsSync(stagedFile)).toBe(true);
      expect(fs.existsSync(patchInfoPath)).toBe(true);
      const patchInfoAfterDefer = readPatchInfo(patchInfoPath);
      expect(patchInfoAfterDefer.applyAttempts).toBe(patchInfoBefore.applyAttempts);
      expect(patchInfoAfterDefer.applyAttempts ?? 0).toBe(0);
      expect(fs.existsSync(resumeMarkerPath)).toBe(false);

      writePiSubagentStatus('completed');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(spawnProcess).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(60_000);
      await fenceRetry.waitFor(exited);
      expect(spawnProcess).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledWith(0);
      expect(readPatchInfo(patchInfoPath).applyAttempts).toBe(1);
      expect(fs.existsSync(resumeMarkerPath)).toBe(true);
    } finally {
      fenceRetry.restore();
      exitSpy.mockRestore();
      service.stopUpdateService();
    }
  });

  it('fails closed and defers unattended relaunch when post-fence Pi activity re-check throws, then applies once idle', async () => {
    const fenceRetry = createFenceRetryController();
    const { exitSpy, exited } = createExitSignal();
    const service = await stagePatchForRelaunch({ autoRelaunchOnIdle: false });
    try {
      expect(await service.checkForUpdate(updateManifest('0.0.65'))).toBe('ready');
      const updatesDir = path.join(TEST_USER_DATA, 'updates');
      const stagedFile = path.join(updatesDir, path.basename(updateManifest('0.0.65').app.hotfix.file));
      const patchInfoPath = path.join(updatesDir, 'patch-info.json');
      const resumeMarkerPath = path.join(TEST_USER_DATA, 'resume-interrupted-tasks-on-startup.json');
      const patchInfoBefore = readPatchInfo(patchInfoPath);
      expect(patchInfoBefore.applyAttempts ?? 0).toBe(0);
      expect(fs.existsSync(resumeMarkerPath)).toBe(false);

      const agentHome = path.join(TEST_USER_DATA, 'pi-agent-home');
      const fencePath = actualPiSubagentRuns!.piSubagentLaunchFencePath(agentHome, process.pid);

      let fenceExistedDuringRecheck = false;
      const firstFenceReleased = createDeferred();
      let releaseCount = 0;
      acquirePiSubagentLaunchFenceSpy.mockImplementation(async (home: string) => {
        const release = await actualPiSubagentRuns!.acquirePiSubagentLaunchFence(home);
        return async () => {
          await release();
          releaseCount += 1;
          if (releaseCount === 1) {
            firstFenceReleased.resolve();
          }
        };
      });
      hasActivePiSubagentRunsSyncSpy.mockImplementationOnce(() => {
        if (fs.existsSync(fencePath)) {
          fenceExistedDuringRecheck = true;
        }
        throw new Error('EACCES: simulated unreadable pi-agent-home');
      });

      readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: true });
      service.setUpdateAutoRelaunchBusyProbe(() => false);

      await fenceRetry.waitFor(firstFenceReleased.promise);
      await Promise.resolve();

      expect(acquirePiSubagentLaunchFenceSpy).toHaveBeenCalledTimes(1);
      expect(fenceExistedDuringRecheck).toBe(true);
      expect(stopAllPiSubagentRunsForExitSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(fencePath)).toBe(false);
      expect(spawnProcess).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();
      expect(service.getUpdateStatus()).toBe('ready');
      expect(fs.existsSync(stagedFile)).toBe(true);
      expect(fs.existsSync(patchInfoPath)).toBe(true);
      const patchInfoAfterDefer = readPatchInfo(patchInfoPath);
      expect(patchInfoAfterDefer.applyAttempts).toBe(patchInfoBefore.applyAttempts);
      expect(patchInfoAfterDefer.applyAttempts ?? 0).toBe(0);
      expect(fs.existsSync(resumeMarkerPath)).toBe(false);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(spawnProcess).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(60_000);
      await fenceRetry.waitFor(exited);
      expect(spawnProcess).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledWith(0);
      expect(readPatchInfo(patchInfoPath).applyAttempts).toBe(1);
      expect(fs.existsSync(resumeMarkerPath)).toBe(true);
    } finally {
      fenceRetry.restore();
      exitSpy.mockRestore();
      service.stopUpdateService();
    }
  });

  it('keeps manual update-relaunch behavior unchanged by reclaiming active Pi subagents', async () => {
    const fenceRetry = createFenceRetryController();
    const { exitSpy, exited } = createExitSignal();
    const service = await stagePatchForRelaunch({ autoRelaunchOnIdle: false });
    try {
      expect(await service.checkForUpdate(updateManifest('0.0.65'))).toBe('ready');
      writePiSubagentStatus('running');
      stopAllPiSubagentRunsForExitSpy.mockImplementationOnce(async () => {
        writePiSubagentStatus('completed');
        return true;
      });

      ipcListeners.get('update-relaunch')?.({}, 'dark');

      await fenceRetry.waitFor(exited);
      expect(spawnProcess).toHaveBeenCalledTimes(1);
      expect(stopAllPiSubagentRunsForExitSpy).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      fenceRetry.restore();
      exitSpy.mockRestore();
      service.stopUpdateService();
    }
  });

  it('keeps startup splash update-relaunch-auto behavior unchanged by reclaiming active Pi subagents', async () => {
    const fenceRetry = createFenceRetryController();
    const { exitSpy, exited } = createExitSignal();
    const service = await stagePatchForRelaunch({ autoRelaunchOnIdle: false });
    try {
      expect(await service.checkForUpdate(updateManifest('0.0.65'))).toBe('ready');
      writePiSubagentStatus('running');
      stopAllPiSubagentRunsForExitSpy.mockImplementationOnce(async () => {
        writePiSubagentStatus('completed');
        return true;
      });

      const autoHandler = ipcHandlers.get('update-relaunch-auto');
      expect(autoHandler).toBeTypeOf('function');
      await expect(autoHandler?.({}, 'dark')).resolves.toMatchObject({ accepted: true });

      await fenceRetry.waitFor(exited);
      expect(spawnProcess).toHaveBeenCalledTimes(1);
      expect(stopAllPiSubagentRunsForExitSpy).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      fenceRetry.restore();
      exitSpy.mockRestore();
      service.stopUpdateService();
    }
  });
});

describe('scheduled forced relaunch', () => {
  const BEFORE_THREE = new Date(2026, 11, 8, 2, 59, 0);
  const EVERY_DAY_AT_THREE = { hour: 3, weekdays: [0, 1, 2, 3, 4, 5, 6] };

  async function stageScheduledPatch(settings: TestAutoUpdateSettings) {
    vi.setSystemTime(BEFORE_THREE);
    readAutoUpdateSettings.mockReturnValue(settings);
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, 'update');
      return { path: targetPath, size: 123 };
    });
    const service = await freshUpdateService('darwin');
    service.initUpdateService();
    return service;
  }

  async function installScheduledRelaunchSleepTracker(mode: 'enforce' | 'shadow') {
    const { installSleepAware } = await import('../sleepAware.js');
    const events = new Map<string, () => void>();
    const log = vi.fn();
    const dispose = installSleepAware({
      platform: 'darwin', mode,
      subscribe(event, listener) { events.set(event, listener); return () => { events.delete(event); }; },
      now: Date.now, getSystemIdleTime: () => 600, startSampling: () => () => {},
      log,
    });
    return { emit: (event: 'suspend' | 'resume' | 'unlock-screen') => events.get(event)!(), log, dispose };
  }

  it.each(['awake', 'shadow'] as const)('restarts at the scheduled hour while the user and tasks are active (%s)', async (scenario) => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const service = await stageScheduledPatch({ autoRelaunchOnIdle: false, scheduledRelaunch: EVERY_DAY_AT_THREE });
    const sleep = await installScheduledRelaunchSleepTracker(scenario === 'shadow' ? 'shadow' : 'enforce');
    const { consumeStartupInterruptedResumeMarker } = await import('../maker-host/startupInterruptedResume');
    powerMonitorGetSystemIdleState.mockReturnValue('active');
    powerMonitorGetSystemIdleTime.mockReturnValue(0);
    service.setUpdateAutoRelaunchBusyProbe(() => true);
    try {
      expect(await service.checkForUpdate(updateManifest())).toBe('ready');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(promptScheduledRelaunch).not.toHaveBeenCalled();
      if (scenario === 'shadow') sleep.emit('suspend');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(promptScheduledRelaunch).toHaveBeenCalledOnce();
      expect(promptScheduledRelaunch.mock.calls[0]?.[0]).toMatchObject({ countdownMs: 60_000 });
      await vi.waitFor(() => { expect(spawnProcess).toHaveBeenCalledOnce(); });
      expect(consumeStartupInterruptedResumeMarker(TEST_USER_DATA)).toBe(true);
      if (scenario === 'shadow') {
        for (const stage of ['due', 'request', 'apply']) {
          expect(sleep.log).toHaveBeenCalledWith('would-hold', { source: 'scheduled-relaunch', stage, state: 'asleep' });
        }
      } else {
        expect(sleep.log).not.toHaveBeenCalled();
      }
    } finally {
      sleep.dispose();
      service.stopUpdateService();
      exitSpy.mockRestore();
    }
  });

  it.each(['asleep', 'waking'] as const)('marks the scheduled occurrence missed while %s and does not retry on wake', async (state) => {
    const service = await stageScheduledPatch({ autoRelaunchOnIdle: false, scheduledRelaunch: EVERY_DAY_AT_THREE });
    const sleep = await installScheduledRelaunchSleepTracker('enforce');
    try {
      expect(await service.checkForUpdate(updateManifest())).toBe('ready');
      await vi.advanceTimersByTimeAsync(30_000);
      sleep.emit('suspend');
      if (state === 'waking') sleep.emit('resume');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sleep.log).toHaveBeenCalledWith('hold', { source: 'scheduled-relaunch', stage: 'due', state });
      expect(logInfo).toHaveBeenCalledWith(expect.stringContaining('waiting for the next selected day'));
      sleep.emit('unlock-screen');
      await vi.advanceTimersByTimeAsync(120_000);
      expect(promptScheduledRelaunch).not.toHaveBeenCalled();
      expect(spawnProcess).not.toHaveBeenCalled();
      expect(service.getUpdateStatus()).toBe('ready');
    } finally {
      sleep.dispose();
      service.stopUpdateService();
    }
  });

  it('rejects the scheduled relaunch request if sleep begins after the countdown starts', async () => {
    const service = await stageScheduledPatch({ autoRelaunchOnIdle: false, scheduledRelaunch: EVERY_DAY_AT_THREE });
    const sleep = await installScheduledRelaunchSleepTracker('enforce');
    promptScheduledRelaunch.mockImplementationOnce(async () => {
      sleep.emit('suspend');
      return 'countdown-elapsed';
    });
    try {
      expect(await service.checkForUpdate(updateManifest())).toBe('ready');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(promptScheduledRelaunch).toHaveBeenCalledOnce();
      expect(sleep.log).toHaveBeenCalledWith('hold', { source: 'scheduled-relaunch', stage: 'request', state: 'asleep' });
      expect(acquirePiSubagentLaunchFenceSpy).not.toHaveBeenCalled();
      expect(spawnProcess).not.toHaveBeenCalled();
    } finally {
      sleep.dispose();
      service.stopUpdateService();
    }
  });

  it('keeps the update staged if sleep begins during the final relaunch preparation', async () => {
    const service = await stageScheduledPatch({ autoRelaunchOnIdle: false, scheduledRelaunch: EVERY_DAY_AT_THREE });
    const sleep = await installScheduledRelaunchSleepTracker('enforce');
    const releaseFence = vi.fn(async () => undefined);
    acquirePiSubagentLaunchFenceSpy.mockImplementationOnce(async () => {
      sleep.emit('suspend');
      sleep.emit('resume');
      return releaseFence;
    });
    stopAllPiSubagentRunsForExitSpy.mockResolvedValueOnce(true);
    try {
      expect(await service.checkForUpdate(updateManifest())).toBe('ready');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(promptScheduledRelaunch).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(releaseFence).toHaveBeenCalledOnce());
      expect(sleep.log).toHaveBeenCalledWith('hold', { source: 'scheduled-relaunch', stage: 'apply', state: 'waking' });
      expect(spawnProcess).not.toHaveBeenCalled();
      expect(service.getUpdateStatus()).toBe('ready');
    } finally {
      sleep.dispose();
      service.stopUpdateService();
    }
  });

  it('keeps the update staged when the user skips today', async () => {
    promptScheduledRelaunch.mockResolvedValue('skip-today');
    const service = await stageScheduledPatch({ autoRelaunchOnIdle: false, scheduledRelaunch: EVERY_DAY_AT_THREE });
    try {
      expect(await service.checkForUpdate(updateManifest())).toBe('ready');
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(promptScheduledRelaunch).toHaveBeenCalledOnce();
      expect(spawnProcess).not.toHaveBeenCalled();
      expect(service.getUpdateStatus()).toBe('ready');
    } finally {
      service.stopUpdateService();
    }
  });

  it('does not restart when the computer went back to sleep before the countdown finished', async () => {
    promptScheduledRelaunch.mockImplementation(async () => {
      vi.setSystemTime(new Date(2026, 11, 8, 8, 30, 0));
      return 'countdown-elapsed';
    });
    const service = await stageScheduledPatch({ autoRelaunchOnIdle: false, scheduledRelaunch: EVERY_DAY_AT_THREE });
    try {
      expect(await service.checkForUpdate(updateManifest())).toBe('ready');
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => {
        expect(logInfo).toHaveBeenCalledWith(
          'scheduled relaunch not applied today — the computer slept during the countdown',
        );
      });
      expect(promptScheduledRelaunch).toHaveBeenCalledOnce();
      expect(spawnProcess).not.toHaveBeenCalled();
      expect(service.getUpdateStatus()).toBe('ready');
    } finally {
      service.stopUpdateService();
    }
  });

  it('still restarts when the user chooses Restart Now after the computer slept during the countdown', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    promptScheduledRelaunch.mockImplementation(async () => {
      vi.setSystemTime(new Date(2026, 11, 8, 8, 30, 0));
      return 'restart-now';
    });
    const service = await stageScheduledPatch({ autoRelaunchOnIdle: false, scheduledRelaunch: EVERY_DAY_AT_THREE });
    try {
      expect(await service.checkForUpdate(updateManifest())).toBe('ready');
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => { expect(spawnProcess).toHaveBeenCalledOnce(); });
    } finally {
      service.stopUpdateService();
      exitSpy.mockRestore();
    }
  });

  it('does not catch up when the computer slept across the scheduled time, even briefly', async () => {
    const service = await stageScheduledPatch({ autoRelaunchOnIdle: false, scheduledRelaunch: EVERY_DAY_AT_THREE });
    try {
      expect(await service.checkForUpdate(updateManifest())).toBe('ready');
      vi.setSystemTime(new Date(2026, 11, 8, 3, 2, 0));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(promptScheduledRelaunch).not.toHaveBeenCalled();
      expect(spawnProcess).not.toHaveBeenCalled();
    } finally {
      service.stopUpdateService();
    }
  });

  it('does not count down when no update has been downloaded', async () => {
    const service = await stageScheduledPatch({ autoRelaunchOnIdle: false, scheduledRelaunch: EVERY_DAY_AT_THREE });
    try {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(promptScheduledRelaunch).not.toHaveBeenCalled();
      expect(spawnProcess).not.toHaveBeenCalled();
    } finally {
      service.stopUpdateService();
    }
  });

  it('cancels the countdown when the switch is turned off', async () => {
    promptScheduledRelaunch.mockImplementation(({ signal }) => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve('aborted'), { once: true });
    }));
    const service = await stageScheduledPatch({ autoRelaunchOnIdle: false, scheduledRelaunch: EVERY_DAY_AT_THREE });
    try {
      expect(await service.checkForUpdate(updateManifest())).toBe('ready');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(promptScheduledRelaunch).toHaveBeenCalledOnce();
      const set = ipcHandlers.get('update-auto-settings-set');
      expect(set?.({ sender: { id: 1 } }, { scheduledRelaunch: null })).toMatchObject({ scheduledRelaunch: null });
      expect(writeAutoUpdateSettings).toHaveBeenCalledWith({ scheduledRelaunch: null });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(spawnProcess).not.toHaveBeenCalled();
    } finally {
      service.stopUpdateService();
    }
  });

  it('cancels the countdown when the hour or days change, and follows the new schedule', async () => {
    promptScheduledRelaunch.mockImplementation(({ signal }) => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve('aborted'), { once: true });
    }));
    const service = await stageScheduledPatch({ autoRelaunchOnIdle: false, scheduledRelaunch: EVERY_DAY_AT_THREE });
    try {
      expect(await service.checkForUpdate(updateManifest())).toBe('ready');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(promptScheduledRelaunch).toHaveBeenCalledOnce();
      const signal = promptScheduledRelaunch.mock.calls[0]?.[0].signal;
      const set = ipcHandlers.get('update-auto-settings-set');
      set?.({ sender: { id: 1 } }, { scheduledRelaunch: { hour: 3, weekdays: [0] } });
      expect(signal?.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(spawnProcess).not.toHaveBeenCalled();
      expect(promptScheduledRelaunch).toHaveBeenCalledOnce();
    } finally {
      service.stopUpdateService();
    }
  });

  it('cancels the countdown when the computer goes to sleep and does not catch up after a short sleep', async () => {
    promptScheduledRelaunch.mockImplementation(({ signal }) => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve('aborted'), { once: true });
    }));
    const service = await stageScheduledPatch({ autoRelaunchOnIdle: false, scheduledRelaunch: EVERY_DAY_AT_THREE });
    const suspend = powerMonitorOn.mock.calls.find(([event]) => event === 'suspend')?.[1] as (() => void) | undefined;
    expect(suspend).toBeTypeOf('function');
    try {
      expect(await service.checkForUpdate(updateManifest())).toBe('ready');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(promptScheduledRelaunch).toHaveBeenCalledOnce();
      suspend?.();
      expect(promptScheduledRelaunch.mock.calls[0]?.[0].signal.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(spawnProcess).not.toHaveBeenCalled();
    } finally {
      service.stopUpdateService();
    }

    promptScheduledRelaunch.mockClear();
    const next = await stageScheduledPatch({ autoRelaunchOnIdle: false, scheduledRelaunch: EVERY_DAY_AT_THREE });
    const nextSuspend = powerMonitorOn.mock.calls.filter(([event]) => event === 'suspend').at(-1)?.[1] as () => void;
    try {
      expect(await next.checkForUpdate(updateManifest())).toBe('ready');
      await vi.advanceTimersByTimeAsync(30_000);
      nextSuspend();
      vi.setSystemTime(new Date(2026, 11, 8, 3, 0, 30));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(promptScheduledRelaunch).not.toHaveBeenCalled();
      expect(spawnProcess).not.toHaveBeenCalled();
    } finally {
      next.stopUpdateService();
    }
  });

  it('only accepts the schedule from the trusted settings page with a whole hour and at least one day', async () => {
    const service = await stageScheduledPatch({ autoRelaunchOnIdle: false });
    const set = ipcHandlers.get('update-auto-settings-set');
    const event = { sender: { id: 1 } };
    try {
      expect(() => set?.(event, { scheduledRelaunch: { hour: 24, weekdays: [1] } })).toThrow('scheduledRelaunch');
      expect(() => set?.(event, { scheduledRelaunch: { hour: 3, weekdays: [] } })).toThrow('scheduledRelaunch');
      expect(() => set?.(event, { scheduledRelaunch: 3 })).toThrow('scheduledRelaunch');
      expect(writeAutoUpdateSettings).not.toHaveBeenCalled();
      assertTrustedAppRendererEvent.mockImplementationOnce(() => {
        throw new Error('PERMISSION_DENIED');
      });
      expect(() => set?.(event, { scheduledRelaunch: EVERY_DAY_AT_THREE })).toThrow('PERMISSION_DENIED');
      expect(writeAutoUpdateSettings).not.toHaveBeenCalled();
      expect(set?.(event, { scheduledRelaunch: { hour: 4, weekdays: [5, 1] } }))
        .toMatchObject({ scheduledRelaunch: { hour: 4, weekdays: [1, 5] } });
      expect(writeAutoUpdateSettings).toHaveBeenCalledWith({ scheduledRelaunch: { hour: 4, weekdays: [1, 5] } });
    } finally {
      service.stopUpdateService();
    }
  });
});

describe('update-check-now when an update is already ready', () => {
  it('checks the manifest and supersedes the staged update when a newer version is available', async () => {
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
    const service = await freshUpdateService('darwin', 'arm64');
    service.initUpdateService();
    let finishSecond: (() => void) | undefined;
    let secondStartedResolve: (() => void) | undefined;
    const secondStarted = new Promise<void>((resolve) => {
      secondStartedResolve = resolve;
    });
    try {
      download.mockImplementationOnce(async ({ targetPath }: { targetPath: string }) => {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, 'patch-65');
        return { path: targetPath, size: 123 };
      });
      await expect(service.checkForUpdate(updateManifest('0.0.65'))).resolves.toBe('ready');
      expect(ipcHandlers.get('update-get-status')?.()).toMatchObject({
        status: 'ready',
        version: '0.0.65',
      });

      fetchManifest.mockResolvedValueOnce(
        updateManifest('0.0.66', 'app/darwin-arm64/xdt-maker-0.0.66-arm64.zip'),
      );
      download.mockImplementationOnce(async ({ targetPath }: { targetPath: string }) => {
        secondStartedResolve?.();
        await new Promise<void>((resolve) => {
          finishSecond = resolve;
        });
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, 'patch-66');
        return { path: targetPath, size: 456 };
      });

      const checkNow = ipcHandlers.get('update-check-now');
      expect(checkNow).toBeTypeOf('function');
      const pending = checkNow?.();
      await secondStarted;

      expect(service.getUpdateStatus()).toBe('superseding');
      expect(ipcHandlers.get('update-get-status')?.()).toMatchObject({
        status: 'superseding',
        version: '0.0.65',
        downloadingVersion: '0.0.66',
      });
      await expect(checkNow?.()).resolves.toEqual({ result: 'downloading' });

      finishSecond?.();
      await expect(pending).resolves.toEqual({ result: 'ready' });
      expect(ipcHandlers.get('update-get-status')?.()).toMatchObject({
        status: 'ready',
        version: '0.0.66',
      });
    } finally {
      finishSecond?.();
      service.stopUpdateService();
    }
  });

  it('returns ready without re-downloading when the staged update still matches the manifest', async () => {
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
    const service = await freshUpdateService('darwin', 'arm64');
    service.initUpdateService();
    try {
      download.mockImplementationOnce(async ({ targetPath }: { targetPath: string }) => {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, 'patch-65');
        return { path: targetPath, size: 123 };
      });
      await expect(service.checkForUpdate(updateManifest('0.0.65'))).resolves.toBe('ready');
      download.mockClear();

      fetchManifest.mockResolvedValueOnce(updateManifest('0.0.65'));
      await expect(ipcHandlers.get('update-check-now')?.()).resolves.toEqual({ result: 'ready' });
      expect(fetchManifest).toHaveBeenCalledTimes(1);
      expect(download).not.toHaveBeenCalled();
      expect(ipcHandlers.get('update-get-status')?.()).toMatchObject({
        status: 'ready',
        version: '0.0.65',
      });
    } finally {
      service.stopUpdateService();
    }
  });

  it('keeps the previous ready update when superseding download fails during update-check-now', async () => {
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
    const service = await freshUpdateService('darwin', 'arm64');
    service.initUpdateService();
    try {
      download.mockImplementationOnce(async ({ targetPath }: { targetPath: string }) => {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, 'patch-65');
        return { path: targetPath, size: 123 };
      });
      await expect(service.checkForUpdate(updateManifest('0.0.65'))).resolves.toBe('ready');

      fetchManifest.mockResolvedValueOnce(
        updateManifest('0.0.66', 'app/darwin-arm64/xdt-maker-0.0.66-arm64.zip'),
      );
      download.mockRejectedValueOnce(new Error('network_reset'));

      await expect(ipcHandlers.get('update-check-now')?.()).resolves.toEqual({ result: 'ready' });
      expect(ipcHandlers.get('update-get-status')?.()).toMatchObject({
        status: 'ready',
        version: '0.0.65',
      });
    } finally {
      service.stopUpdateService();
    }
  });
});
});

describe('managed Host update guard', () => {
  const BEFORE_THREE = new Date(2026, 11, 8, 2, 59, 0);
  type Manifest = import('../manifestService').Manifest;
  type Service = Awaited<ReturnType<typeof freshUpdateService>>;
  const SWITCHED = { hostClientMode: true, requiresManagedHost: true };
  const stagedFile = (version = '0.0.65') => path.join(TEST_USER_DATA, 'updates', `xdt-maker-${version}.zip`);

  function manifestFor(marked: boolean | undefined, sha256 = 'abc', version = '0.0.65'): Manifest {
    return {
      app: {
        version,
        hotfix: {
          file: `app/darwin-arm64/xdt-maker-${version}.zip`, sha256, size: 123,
          ...(marked === undefined ? {} : { managedHost: marked as true }),
        },
      },
    };
  }

  beforeEach(() => {
    packageHasManagedHost.mockReset();
    packageHasManagedHost.mockResolvedValue(true);
    readAutoUpdateSettings.mockReturnValue({ autoRelaunchOnIdle: false });
    download.mockImplementation(async ({ targetPath }: { targetPath: string }) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, 'update');
      return { path: targetPath, size: 123 };
    });
  });

  describe('computers that did not switch to the Host', () => {
    async function outcome(init: object, marked: boolean) {
      fs.rmSync(path.join(TEST_USER_DATA, 'updates'), { recursive: true, force: true });
      download.mockClear();
      spawnProcess.mockClear();
      appQuit.mockClear();
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const service = await freshUpdateService('darwin');
      service.initUpdateService(init);
      try {
        const manifest = manifestFor(marked);
        const agent = await service.checkAppUpdateForAgent({ refreshChannel: true });
        const result = await service.checkForUpdate(manifest);
        const status = service.getUpdateStatus();
        ipcListeners.get('update-relaunch')?.({}, 'dark');
        await vi.waitFor(() => { expect(spawnProcess).toHaveBeenCalledOnce(); });
        return {
          agent, result, status, downloads: download.mock.calls.map(([call]) => (call as { url: string }).url),
          spawned: spawnProcess.mock.calls.length, quit: appQuit.mock.calls.length,
          staged: fs.existsSync(stagedFile()),
        };
      } finally {
        service.stopUpdateService();
        exitSpy.mockRestore();
      }
    }

    it.each([
      ['a plain desktop', {}],
      ['a switched computer running its own background service', { hostClientMode: true, requiresManagedHost: false }],
    ])('updates %s the same way with or without the marker, and never opens the package', async (_name, init) => {
      fetchManifest.mockResolvedValue(manifestFor(true));
      const marked = await outcome(init, true);
      fetchManifest.mockResolvedValue(manifestFor(false));
      const unmarked = await outcome(init, false);
      expect(marked.result).toBe('ready');
      expect(marked.downloads).toHaveLength(1);
      expect(unmarked).toEqual(marked);
      expect(packageHasManagedHost).not.toHaveBeenCalled();
    });
  });

  describe('switched computers', () => {
    async function switched(options: { sha256?: string } = {}) {
      fetchManifest.mockResolvedValue(manifestFor(true, options.sha256));
      const service = await freshUpdateService('darwin');
      service.initUpdateService(SWITCHED);
      return service;
    }

    it.each([
      ['no marker', undefined],
      ['marker false', false],
    ])('treats a manifest with %s as having no update', async (_name, marker) => {
      const manifest = manifestFor(marker);
      fetchManifest.mockResolvedValue(manifest);
      const service = await freshUpdateService('darwin');
      service.initUpdateService(SWITCHED);
      try {
        expect(await service.checkForUpdate(manifest)).toBe('idle');
        expect(service.getUpdateStatus()).toBe('idle');
        expect(await service.checkAppUpdateForAgent({ refreshChannel: true })).toMatchObject({
          status: 'no_installable_update', channelChecked: true,
        });
        await expect(service.applyConfirmedAppUpdateForAgent({ beforeRelaunch: async () => true }))
          .resolves.toMatchObject({ status: 'failed', errorCode: 'idle' });
        expect(await ipcHandlers.get('update-check-startup')?.()).toMatchObject({ hasUpdate: false });
        expect(download).not.toHaveBeenCalled();
        expect(packageHasManagedHost).not.toHaveBeenCalled();
      } finally {
        service.stopUpdateService();
      }
    });

    it('discards a package staged before the manifest lost its marker', async () => {
      const service = await switched();
      try {
        expect(await service.checkForUpdate(manifestFor(true))).toBe('ready');
        expect(await service.checkForUpdate(manifestFor(undefined))).toBe('idle');
        expect(service.getUpdateStatus()).toBe('idle');
        expect(fs.existsSync(stagedFile())).toBe(false);
      } finally {
        service.stopUpdateService();
      }
    });

    it('installs a marked package that really carries the Host', async () => {
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const service = await switched();
      try {
        expect(await service.checkForUpdate(manifestFor(true))).toBe('ready');
        ipcListeners.get('update-relaunch')?.({}, 'dark');
        await vi.waitFor(() => { expect(spawnProcess).toHaveBeenCalledOnce(); });
        expect(packageHasManagedHost).toHaveBeenCalledWith(stagedFile(), 'darwin', 'Cindy');
      } finally {
        service.stopUpdateService();
        exitSpy.mockRestore();
      }
    });

    it('keeps the old version when a marked package turns out to have no Host, and does not fetch it again', async () => {
      packageHasManagedHost.mockResolvedValue(false);
      const service = await switched();
      try {
        expect(await service.checkForUpdate(manifestFor(true))).toBe('ready');
        ipcListeners.get('update-relaunch')?.({}, 'dark');
        await vi.waitFor(() => { expect(service.getUpdateStatus()).toBe('idle'); });
        expect(spawnProcess).not.toHaveBeenCalled();
        expect(appQuit).not.toHaveBeenCalled();
        expect(freezeSessionActiveTurnMarkers).not.toHaveBeenCalled();
        expect(stopAllPiSubagentRunsForExitSpy).not.toHaveBeenCalled();
        expect(fs.existsSync(stagedFile())).toBe(false);
        expect(fs.existsSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'))).toBe(false);
        expect(fs.existsSync(path.join(TEST_USER_DATA, 'resume-interrupted-tasks-on-startup.json'))).toBe(false);

        for (let i = 0; i < 3; i += 1) expect(await service.checkForUpdate(manifestFor(true))).toBe('idle');
        expect(await service.checkAppUpdateForAgent()).toMatchObject({ status: 'no_installable_update' });
        expect(download).toHaveBeenCalledOnce();

        expect(await service.checkForUpdate(manifestFor(true, 'def'))).toBe('ready');
        expect(download).toHaveBeenCalledTimes(2);
      } finally {
        service.stopUpdateService();
      }
    });

    it('does not install a package downloaded before the switch when the computer starts offline', async () => {
      const before = await freshUpdateService('darwin');
      before.initUpdateService({});
      expect(await before.checkForUpdate(manifestFor(undefined))).toBe('ready');
      before.stopUpdateService();

      packageHasManagedHost.mockResolvedValue(false);
      fetchManifest.mockResolvedValue(null);
      const service = await freshUpdateService('darwin');
      service.initUpdateService(SWITCHED);
      try {
        expect(await ipcHandlers.get('update-check-startup')?.()).toMatchObject({ action: 'relaunch' });
        await ipcHandlers.get('update-relaunch-auto')?.({}, 'dark');
        await vi.waitFor(() => { expect(service.getUpdateStatus()).toBe('idle'); });
        expect(packageHasManagedHost).toHaveBeenCalledOnce();
        expect(spawnProcess).not.toHaveBeenCalled();
        expect(fs.existsSync(stagedFile())).toBe(false);
      } finally {
        service.stopUpdateService();
      }
    });

    const patchSha = () => JSON.parse(
      fs.readFileSync(path.join(TEST_USER_DATA, 'updates', 'patch-info.json'), 'utf8'),
    ).sha256 as string;

    it('keeps a newer package that arrives while the old one is being read for the Host', async () => {
      const service = await switched();
      try {
        expect(await service.checkForUpdate(manifestFor(true))).toBe('ready');
        let finish: (hasHost: boolean) => void = () => undefined;
        packageHasManagedHost.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
        ipcListeners.get('update-relaunch')?.({}, 'dark');
        await vi.waitFor(() => { expect(packageHasManagedHost).toHaveBeenCalledOnce(); });
        expect(await service.checkForUpdate(manifestFor(true, 'def', '0.0.66'))).toBe('ready');
        finish(false);
        await vi.advanceTimersByTimeAsync(0);
        expect(spawnProcess).not.toHaveBeenCalled();
        expect(service.getUpdateStatus()).toBe('ready');
        expect(fs.existsSync(stagedFile('0.0.66'))).toBe(true);
        expect(patchSha()).toBe('def');

        const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
        ipcListeners.get('update-relaunch')?.({}, 'dark');
        await vi.waitFor(() => { expect(spawnProcess).toHaveBeenCalledOnce(); });
        expect(packageHasManagedHost).toHaveBeenLastCalledWith(stagedFile('0.0.66'), 'darwin', 'Cindy');
        exitSpy.mockRestore();
      } finally {
        service.stopUpdateService();
      }
    });

    it('does not install a package that changed after it was found to carry the Host', async () => {
      const service = await switched();
      try {
        expect(await service.checkForUpdate(manifestFor(true))).toBe('ready');
        acquirePiSubagentLaunchFenceSpy.mockImplementationOnce(async (...args) => {
          expect(await service.checkForUpdate(manifestFor(true, 'def', '0.0.66'))).toBe('ready');
          return actualPiSubagentRuns!.acquirePiSubagentLaunchFence(...args);
        });
        ipcListeners.get('update-relaunch')?.({}, 'dark');
        await vi.waitFor(() => { expect(patchSha()).toBe('def'); });
        await vi.advanceTimersByTimeAsync(0);
        expect(packageHasManagedHost).toHaveBeenCalledOnce();
        expect(spawnProcess).not.toHaveBeenCalled();
        expect(appQuit).not.toHaveBeenCalled();
        expect(fs.existsSync(stagedFile('0.0.66'))).toBe(true);
        expect(service.getUpdateStatus()).toBe('ready');
        expect(fs.existsSync(path.join(TEST_USER_DATA, 'resume-interrupted-tasks-on-startup.json'))).toBe(false);

        const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
        ipcListeners.get('update-relaunch')?.({}, 'dark');
        await vi.waitFor(() => { expect(spawnProcess).toHaveBeenCalledOnce(); });
        expect(packageHasManagedHost).toHaveBeenLastCalledWith(stagedFile('0.0.66'), 'darwin', 'Cindy');
        exitSpy.mockRestore();
      } finally {
        service.stopUpdateService();
      }
    });

    const entries: Array<{
      name: string;
      run: (service: Service, manifest: Manifest) => Promise<unknown>;
      settings?: TestAutoUpdateSettings;
    }> = [
      { name: 'the restart button', run: async (service, manifest) => {
        await service.checkForUpdate(manifest);
        ipcListeners.get('update-relaunch')?.({}, 'dark');
      } },
      { name: 'automatic restart from the renderer', run: async (service, manifest) => {
        await service.checkForUpdate(manifest);
        await ipcHandlers.get('update-relaunch-auto')?.({}, 'dark');
      } },
      { name: 'idle automatic update', settings: { autoRelaunchOnIdle: true }, run: async (service, manifest) => {
        await service.checkForUpdate(manifest);
        await vi.advanceTimersByTimeAsync(65_000);
      } },
      { name: 'scheduled restart', settings: { autoRelaunchOnIdle: false, scheduledRelaunch: { hour: 3, weekdays: [0, 1, 2, 3, 4, 5, 6] } }, run: async (service, manifest) => {
        vi.setSystemTime(BEFORE_THREE);
        await service.checkForUpdate(manifest);
        await vi.advanceTimersByTimeAsync(90_000);
      } },
      { name: 'install at startup', run: async () => {
        await ipcHandlers.get('update-check-startup')?.();
        await ipcHandlers.get('update-relaunch-auto')?.({}, 'dark');
      } },
      { name: 'the AI update tool', run: async (service) => {
        await service.applyConfirmedAppUpdateForAgent({ beforeRelaunch: async () => true });
      } },
      { name: 'the remote update-all-computers request', run: async (service) => {
        const { createPeerAppUpdateHandler, PEER_APP_UPDATE_APPLY_DELAY_MS } = await import('../device-link/peerAppUpdate');
        const handler = createPeerAppUpdateHandler({
          platform: 'darwin',
          appVersion: () => appGetVersion(),
          check: (options) => service.checkAppUpdateForAgent(options),
          apply: (options) => service.applyConfirmedAppUpdateForAgent(options),
          isBusy: async () => false,
          captureScope: () => () => true,
          now: () => Date.now(),
          log: { info: vi.fn(), warn: vi.fn() },
        });
        try {
          await handler.handle({ action: 'install', expectedVersion: '0.0.65' }, 'studio', 'Studio Mac');
          await vi.advanceTimersByTimeAsync(PEER_APP_UPDATE_APPLY_DELAY_MS + 1_000);
        } finally {
          handler.dispose();
        }
      } },
    ];

    describe.each(entries)('through $name', ({ run, settings }) => {
      async function start(hasHost: boolean) {
        packageHasManagedHost.mockResolvedValue(hasHost);
        if (settings) readAutoUpdateSettings.mockReturnValue(settings);
        const manifest = manifestFor(true);
        fetchManifest.mockResolvedValue(manifest);
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
        const service = await freshUpdateService('darwin');
        service.initUpdateService(SWITCHED);
        return { service, manifest, exitSpy };
      }

      it('installs a package that carries the Host', async () => {
        const { service, manifest, exitSpy } = await start(true);
        try {
          await run(service, manifest);
          await vi.waitFor(() => { expect(spawnProcess).toHaveBeenCalledOnce(); });
        } finally {
          service.stopUpdateService();
          exitSpy.mockRestore();
        }
      });

      it('keeps the old version for a package without the Host', async () => {
        const { service, manifest, exitSpy } = await start(false);
        try {
          await run(service, manifest);
          await vi.waitFor(() => { expect(packageHasManagedHost).toHaveBeenCalledOnce(); });
          await vi.advanceTimersByTimeAsync(0);
          expect(spawnProcess).not.toHaveBeenCalled();
          expect(appQuit).not.toHaveBeenCalled();
          expect(service.getUpdateStatus()).toBe('idle');
          expect(fs.existsSync(stagedFile())).toBe(false);
        } finally {
          service.stopUpdateService();
          exitSpy.mockRestore();
        }
      });
    });
  });
});
