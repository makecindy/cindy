import { execFile } from 'node:child_process';
import {
  constants as fsConstants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import {
  prepareAttachedClientDataDir,
  resolveAttachedClientDataPlan,
} from '../attachedClientDataCore.js';
import {
  copyAttachedWindowDataOnce,
  formatWindowDataCopyErrorCode,
  runAttachedWindowDataStartupCopy,
  stripHandoverResultArg,
  WINDOW_DATA_BROWSER_PARTITION_REL,
  WINDOW_DATA_LOCAL_STORAGE_DIR,
  WINDOW_DATA_ROOT_FILES,
  WINDOWS_LOCAL_STATE_FILE,
} from '../attachedWindowDataCopyCore.js';
import { promptAttachedWindowDataCopyFailure } from '../attachedWindowDataCopyPrompt.js';

const execFileAsync = promisify(execFile);
const tempRoots: string[] = [];

function mkRoot(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}

function seedLegacyDesktopProfile(profileDir: string, externalTarget: string): void {
  mkdirSync(path.join(profileDir, WINDOW_DATA_LOCAL_STORAGE_DIR, 'leveldb'), { recursive: true });
  writeFileSync(path.join(profileDir, WINDOW_DATA_LOCAL_STORAGE_DIR, 'leveldb', 'CURRENT'), 'MANIFEST-000001\n');
  writeFileSync(path.join(profileDir, WINDOW_DATA_LOCAL_STORAGE_DIR, 'leveldb', 'MANIFEST-000001'), 'manifest-bytes');
  writeFileSync(path.join(profileDir, WINDOW_DATA_LOCAL_STORAGE_DIR, 'leveldb', '000003.log'), 'wal-data');
  writeFileSync(path.join(profileDir, WINDOW_DATA_LOCAL_STORAGE_DIR, 'leveldb', '000004.ldb'), 'leveldb-data');
  writeFileSync(path.join(profileDir, WINDOW_DATA_LOCAL_STORAGE_DIR, 'leveldb', 'LOCK'), '');
  writeFileSync(path.join(profileDir, WINDOW_DATA_LOCAL_STORAGE_DIR, 'leveldb', 'LOG'), 'debug-log');
  writeFileSync(path.join(profileDir, WINDOW_DATA_LOCAL_STORAGE_DIR, 'leveldb', 'LOG.old'), 'old-debug-log');
  symlinkSync(externalTarget, path.join(profileDir, WINDOW_DATA_LOCAL_STORAGE_DIR, 'leveldb', 'escape-link'));

  const browserDir = path.join(profileDir, WINDOW_DATA_BROWSER_PARTITION_REL);
  mkdirSync(path.join(browserDir, 'Network'), { recursive: true });
  writeFileSync(path.join(browserDir, 'Network', 'Cookies'), 'encrypted-cookies');
  writeFileSync(path.join(browserDir, 'Network', 'Cookies-journal'), 'journal');
  mkdirSync(path.join(browserDir, 'Local Storage', 'leveldb'), { recursive: true });
  writeFileSync(path.join(browserDir, 'Local Storage', 'leveldb', '000005.ldb'), 'site-ls');
  writeFileSync(path.join(browserDir, 'Local Storage', 'leveldb', 'LOCK'), '');
  writeFileSync(path.join(browserDir, 'Preferences'), '{"browser":true}');
  mkdirSync(path.join(browserDir, 'Service Worker', 'Database'), { recursive: true });
  writeFileSync(path.join(browserDir, 'Service Worker', 'Database', 'meta'), 'sw-meta');
  mkdirSync(path.join(browserDir, 'Service Worker', 'CacheStorage'), { recursive: true });
  writeFileSync(path.join(browserDir, 'Service Worker', 'CacheStorage', 'huge.bin'), 'skip-cache');
  mkdirSync(path.join(browserDir, 'Service Worker', 'ScriptCache'), { recursive: true });
  writeFileSync(path.join(browserDir, 'Service Worker', 'ScriptCache', 'script.js'), 'skip-script');
  for (const skipped of ['Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'Crashpad', 'blob_storage']) {
    mkdirSync(path.join(browserDir, skipped), { recursive: true });
    writeFileSync(path.join(browserDir, skipped, 'junk.bin'), 'skip');
  }
  writeFileSync(path.join(browserDir, 'LOCK'), '');

  writeFileSync(path.join(profileDir, WINDOWS_LOCAL_STATE_FILE), '{"os_crypt":{"encrypted_key":"DPAPI_KEY"}}');
  for (const file of WINDOW_DATA_ROOT_FILES) {
    writeFileSync(path.join(profileDir, file), JSON.stringify({ file, x: 100 }));
  }

  writeFileSync(path.join(profileDir, 'cindy-owner.db'), 'sqlite-data');
  mkdirSync(path.join(profileDir, 'safe-storage'), { recursive: true });
  writeFileSync(path.join(profileDir, 'safe-storage', 'secret.enc'), 'ciphertext');
  mkdirSync(path.join(profileDir, 'logs'), { recursive: true });
  writeFileSync(path.join(profileDir, 'logs', 'main.log'), 'logs');
  mkdirSync(path.join(profileDir, 'voice-models', 'asr'), { recursive: true });
  writeFileSync(path.join(profileDir, 'voice-models', 'asr', 'model.onnx'), 'voice-weights');
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

describe('attachedWindowDataCopyCore', () => {
  it('copies only whitelisted window data on darwin with clone mode, skips caches/locks/symlinks, and keeps source read-only', () => {
    const root = mkRoot('cindy-wcopy-darwin-');
    const appDataDir = path.join(root, 'appData');
    const profileDir = path.join(appDataDir, 'Cindy');
    const outsideFile = path.join(root, 'outside.txt');
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    writeFileSync(outsideFile, 'do-not-copy');
    seedLegacyDesktopProfile(profileDir, outsideFile);

    const plan = resolveAttachedClientDataPlan({
      appDataDir,
      profileDir,
      region: 'global',
      platform: 'darwin',
      sameDirectoryCutover: true,
    })!;
    expect(existsSync(plan.root)).toBe(false);

    const seenModes: number[] = [];
    const result = copyAttachedWindowDataOnce(plan, {
      platform: 'darwin',
      fsOps: {
        copyFileSync: (src, dest, mode) => {
          seenModes.push(mode ?? 0);
          copyFileSync(src, dest, mode);
        },
      },
    });
    expect(result.status).toBe('copied');
    expect(seenModes.length).toBeGreaterThan(0);
    expect(seenModes.every((mode) => mode === fsConstants.COPYFILE_FICLONE)).toBe(true);

    expect(readFileSync(path.join(plan.sessionDataDir, 'Local Storage', 'leveldb', '000003.log'), 'utf8')).toBe('wal-data');
    expect(readFileSync(path.join(plan.sessionDataDir, 'Local Storage', 'leveldb', '000004.ldb'), 'utf8')).toBe('leveldb-data');
    expect(existsSync(path.join(plan.sessionDataDir, 'Local Storage', 'leveldb', 'LOCK'))).toBe(false);
    expect(existsSync(path.join(plan.sessionDataDir, 'Local Storage', 'leveldb', 'LOG'))).toBe(false);
    expect(existsSync(path.join(plan.sessionDataDir, 'Local Storage', 'leveldb', 'LOG.old'))).toBe(false);
    expect(existsSync(path.join(plan.sessionDataDir, 'Local Storage', 'leveldb', 'escape-link'))).toBe(false);

    const copiedBrowser = path.join(plan.sessionDataDir, WINDOW_DATA_BROWSER_PARTITION_REL);
    expect(readFileSync(path.join(copiedBrowser, 'Network', 'Cookies'), 'utf8')).toBe('encrypted-cookies');
    expect(readFileSync(path.join(copiedBrowser, 'Local Storage', 'leveldb', '000005.ldb'), 'utf8')).toBe('site-ls');
    expect(readFileSync(path.join(copiedBrowser, 'Preferences'), 'utf8')).toBe('{"browser":true}');
    expect(readFileSync(path.join(copiedBrowser, 'Service Worker', 'Database', 'meta'), 'utf8')).toBe('sw-meta');
    for (const skipped of ['Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'Crashpad', 'blob_storage', 'LOCK']) {
      expect(existsSync(path.join(copiedBrowser, skipped))).toBe(false);
    }
    expect(existsSync(path.join(copiedBrowser, 'Service Worker', 'CacheStorage'))).toBe(false);
    expect(existsSync(path.join(copiedBrowser, 'Service Worker', 'ScriptCache'))).toBe(false);

    for (const file of WINDOW_DATA_ROOT_FILES) {
      expect(readFileSync(path.join(plan.root, file), 'utf8')).toBe(JSON.stringify({ file, x: 100 }));
    }
    expect(existsSync(path.join(plan.sessionDataDir, WINDOWS_LOCAL_STATE_FILE))).toBe(false);
    expect(existsSync(path.join(plan.root, 'cindy-owner.db'))).toBe(false);
    expect(existsSync(path.join(plan.root, 'safe-storage'))).toBe(false);
    expect(existsSync(path.join(plan.root, 'logs'))).toBe(false);
    expect(existsSync(path.join(plan.root, 'voice-models'))).toBe(false);
    expect(readFileSync(path.join(profileDir, 'cindy-owner.db'), 'utf8')).toBe('sqlite-data');
  });

  it('copies Local State into sessionData on win32 with standard copy mode and passes prepareAttachedClientDataDir', () => {
    const root = mkRoot('cindy-wcopy-win32-');
    const appDataDir = path.join(root, 'appData');
    const profileDir = path.join(appDataDir, 'Cindy');
    const outsideFile = path.join(root, 'outside.txt');
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    writeFileSync(outsideFile, 'do-not-copy');
    seedLegacyDesktopProfile(profileDir, outsideFile);

    const plan = resolveAttachedClientDataPlan({
      appDataDir,
      profileDir,
      region: 'cn',
      platform: 'win32',
      sameDirectoryCutover: true,
    })!;

    const seenModes: number[] = [];
    const result = copyAttachedWindowDataOnce(plan, {
      platform: 'win32',
      fsOps: {
        copyFileSync: (src, dest, mode) => {
          seenModes.push(mode ?? 0);
          copyFileSync(src, dest, mode);
        },
      },
    });
    expect(result.status).toBe('copied');
    expect(seenModes.every((mode) => mode === 0)).toBe(true);
    expect(readFileSync(path.join(plan.sessionDataDir, WINDOWS_LOCAL_STATE_FILE), 'utf8')).toBe(
      '{"os_crypt":{"encrypted_key":"DPAPI_KEY"}}',
    );

    const layout = prepareAttachedClientDataDir({
      appDataDir,
      profileDir,
      region: 'cn',
      platform: 'win32',
      sameDirectoryCutover: true,
    });
    expect(layout?.root).toBe(plan.root);
    expect(layout?.sessionDataDir).toBe(plan.sessionDataDir);
  });

  it('skips completely without overwriting or merging when target already exists', () => {
    const root = mkRoot('cindy-wcopy-existing-');
    const appDataDir = path.join(root, 'appData');
    const profileDir = path.join(appDataDir, 'Cindy');
    const outsideFile = path.join(root, 'outside.txt');
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    writeFileSync(outsideFile, 'outside');
    seedLegacyDesktopProfile(profileDir, outsideFile);

    const layout = prepareAttachedClientDataDir({
      appDataDir,
      profileDir,
      region: 'global',
      platform: 'darwin',
      sameDirectoryCutover: true,
    })!;
    mkdirSync(path.join(layout.sessionDataDir, 'Local Storage', 'leveldb'), { recursive: true });
    writeFileSync(path.join(layout.sessionDataDir, 'Local Storage', 'leveldb', '000004.ldb'), 'newer-client-data');
    writeFileSync(path.join(layout.root, 'window-state.json'), '{"x":999}');

    const plan = resolveAttachedClientDataPlan({
      appDataDir,
      profileDir,
      region: 'global',
      platform: 'darwin',
      sameDirectoryCutover: true,
    })!;
    expect(copyAttachedWindowDataOnce(plan, { platform: 'darwin' })).toEqual({ status: 'skipped-existing' });
    expect(readFileSync(path.join(layout.sessionDataDir, 'Local Storage', 'leveldb', '000004.ldb'), 'utf8')).toBe(
      'newer-client-data',
    );
    expect(readFileSync(path.join(layout.root, 'window-state.json'), 'utf8')).toBe('{"x":999}');
    expect(existsSync(path.join(layout.sessionDataDir, WINDOW_DATA_BROWSER_PARTITION_REL))).toBe(false);
    expect(existsSync(path.join(layout.root, 'voice-input-overlay-position.v1.json'))).toBe(false);

    const leakedPrompt = path.join(plan.parent, `.${plan.name}.prompt-99999999-abc`);
    mkdirSync(leakedPrompt, { recursive: true });
    expect(copyAttachedWindowDataOnce(plan, { platform: 'darwin' })).toEqual({ status: 'skipped-existing' });
    expect(existsSync(leakedPrompt)).toBe(false);
  });

  it('leaves no half-copied target on mid-copy failure and cleans dead staging directories on next launch', () => {
    const root = mkRoot('cindy-wcopy-crash-');
    const appDataDir = path.join(root, 'appData');
    const profileDir = path.join(appDataDir, 'Cindy');
    const outsideFile = path.join(root, 'outside.txt');
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    writeFileSync(outsideFile, 'outside');
    seedLegacyDesktopProfile(profileDir, outsideFile);

    const plan = resolveAttachedClientDataPlan({
      appDataDir,
      profileDir,
      region: 'global',
      platform: 'darwin',
      sameDirectoryCutover: true,
    })!;

    let count = 0;
    expect(() => copyAttachedWindowDataOnce(plan, {
      platform: 'darwin',
      fsOps: {
        copyFileSync: (src, dest, mode) => {
          count += 1;
          if (count === 4) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
          copyFileSync(src, dest, mode);
        },
      },
    })).toThrow(/disk full/);

    expect(existsSync(plan.root)).toBe(false);
    expect(readdirSync(plan.parent).filter((name) => name.includes('.copying-'))).toEqual([]);

    const crashedStaging = path.join(plan.parent, `.${plan.name}.copying-99999999-deadbeef`);
    mkdirSync(path.join(crashedStaging, 'session'), { recursive: true });
    writeFileSync(path.join(crashedStaging, 'partial.json'), '{}');

    const recovered = copyAttachedWindowDataOnce(plan, { platform: 'darwin' });
    expect(recovered.status).toBe('copied');
    expect(existsSync(crashedStaging)).toBe(false);
    expect(readFileSync(path.join(plan.root, 'window-state.json'), 'utf8')).toBe(
      JSON.stringify({ file: 'window-state.json', x: 100 }),
    );
  });

  it('rejects symlinked target roots, intermediate Partitions symlinks, and symlink races fail-closed', () => {
    const root = mkRoot('cindy-wcopy-symlink-');
    const appDataDir = path.join(root, 'appData');
    const profileDir = path.join(appDataDir, 'Cindy');
    const externalDir = path.join(root, 'external-partitions');
    mkdirSync(path.join(externalDir, 'xdmaker-browser-app'), { recursive: true });
    writeFileSync(path.join(externalDir, 'xdmaker-browser-app', 'Cookies'), 'external-secret');
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(profileDir, 'window-state.json'), '{}');
    symlinkSync(externalDir, path.join(profileDir, 'Partitions'), process.platform === 'win32' ? 'junction' : 'dir');

    const plan = resolveAttachedClientDataPlan({
      appDataDir,
      profileDir,
      region: 'global',
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      sameDirectoryCutover: true,
    })!;
    const copied = copyAttachedWindowDataOnce(plan);
    expect(copied.status).toBe('copied');
    expect(existsSync(path.join(plan.sessionDataDir, WINDOW_DATA_BROWSER_PARTITION_REL))).toBe(false);

    rmSync(plan.root, { recursive: true, force: true });
    symlinkSync(profileDir, plan.root, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => copyAttachedWindowDataOnce(plan)).toThrow(AdmissionError);

    rmSync(plan.root, { recursive: true, force: true });
    expect(() => copyAttachedWindowDataOnce(plan, {
      fsOps: {
        renameSync: () => {
          symlinkSync(profileDir, plan.root, process.platform === 'win32' ? 'junction' : 'dir');
          throw Object.assign(new Error('exists'), { code: 'EEXIST' });
        },
      },
    })).toThrow(AdmissionError);
  });

  it('handles startup failure prompt retry, skip, cloud guest non-blocking fallback, and handover arg stripping', async () => {
    const root = mkRoot('cindy-wcopy-prompt-');
    const appDataDir = path.join(root, 'appData');
    const profileDir = path.join(appDataDir, 'Cindy');
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(profileDir, 'window-state.json'), '{"x":42}');

    const plan = resolveAttachedClientDataPlan({
      appDataDir,
      profileDir,
      region: 'global',
      platform: 'darwin',
      sameDirectoryCutover: true,
    })!;

    const prepareCloud = vi.fn(async () => () => {});
    const promptCloud = vi.fn(async (): Promise<'retry' | 'skip'> => 'skip');
    const warnings: string[] = [];
    const cloudOutcome = await runAttachedWindowDataStartupCopy({
      plan,
      platform: 'darwin',
      isCloudGuest: () => true,
      onWarn: (msg) => warnings.push(msg),
      prepareDialog: prepareCloud,
      promptChoice: promptCloud,
      createEmptyTarget: () => {},
      copy: () => { throw new Error('EIO'); },
    });
    expect(cloudOutcome).toBe('continue');
    expect(warnings.length).toBe(1);
    expect(prepareCloud).not.toHaveBeenCalled();
    expect(promptCloud).not.toHaveBeenCalled();

    let attempts = 0;
    let promptCleaned = false;
    const retryOutcome = await runAttachedWindowDataStartupCopy({
      plan,
      platform: 'darwin',
      isCloudGuest: () => false,
      onWarn: () => {},
      prepareDialog: async () => () => { promptCleaned = true; },
      promptChoice: async () => 'retry',
      createEmptyTarget: () => { throw new Error('should not create empty target'); },
      copy: (p) => {
        attempts += 1;
        if (attempts < 3) throw new Error('busy');
        return copyAttachedWindowDataOnce(p, { platform: 'darwin' });
      },
    });
    expect(retryOutcome).toBe('relaunch');
    expect(attempts).toBe(3);
    expect(promptCleaned).toBe(true);
    expect(readFileSync(path.join(plan.root, 'window-state.json'), 'utf8')).toBe('{"x":42}');

    rmSync(plan.root, { recursive: true, force: true });
    let emptyCreated = false;
    const skipOutcome = await runAttachedWindowDataStartupCopy({
      plan,
      platform: 'darwin',
      isCloudGuest: () => false,
      onWarn: () => {},
      prepareDialog: async () => () => {},
      promptChoice: async () => 'skip',
      createEmptyTarget: () => {
        emptyCreated = true;
        prepareAttachedClientDataDir({
          appDataDir,
          profileDir,
          region: 'global',
          platform: 'darwin',
          sameDirectoryCutover: true,
        });
      },
      copy: () => { throw new Error('still failing'); },
    });
    expect(skipOutcome).toBe('relaunch');
    expect(emptyCreated).toBe(true);
    expect(existsSync(plan.root)).toBe(true);
    expect(copyAttachedWindowDataOnce(plan, { platform: 'darwin' })).toEqual({ status: 'skipped-existing' });

    expect(stripHandoverResultArg(['--flag', '--profile-handover-result=ok', '--other=1'])).toEqual([
      '--flag',
      '--other=1',
    ]);

    rmSync(plan.root, { recursive: true, force: true });
    const abortPrepare = vi.fn(async () => () => {});
    const abortCreate = vi.fn();
    const abortOutcome = await runAttachedWindowDataStartupCopy({
      plan,
      platform: 'darwin',
      isCloudGuest: () => false,
      onWarn: () => {},
      prepareDialog: abortPrepare,
      promptChoice: async () => 'abort',
      createEmptyTarget: abortCreate,
      retryDelaysMs: [],
      copy: () => { throw new Error('disk-full'); },
    });
    expect(abortOutcome).toBe('abort');
    expect(abortCreate).not.toHaveBeenCalled();
    expect(existsSync(plan.root)).toBe(false);

    let busyAttempts = 0;
    const busyDialog = vi.fn(async () => () => {});
    const busyOutcome = await runAttachedWindowDataStartupCopy({
      plan,
      platform: 'darwin',
      isCloudGuest: () => false,
      onWarn: () => {},
      prepareDialog: busyDialog,
      promptChoice: async () => 'skip',
      createEmptyTarget: () => {},
      retryDelaysMs: [1, 1],
      sleep: async () => {},
      copy: (p) => {
        busyAttempts += 1;
        if (busyAttempts < 3) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        return copyAttachedWindowDataOnce(p, { platform: 'darwin' });
      },
    });
    expect(busyOutcome).toBe('continue');
    expect(busyAttempts).toBe(3);
    expect(busyDialog).not.toHaveBeenCalled();

    const admissionDialog = vi.fn(async () => () => {});
    await expect(runAttachedWindowDataStartupCopy({
      plan,
      platform: 'darwin',
      isCloudGuest: () => false,
      onWarn: () => {},
      prepareDialog: admissionDialog,
      promptChoice: async () => 'skip',
      createEmptyTarget: () => {},
      retryDelaysMs: [],
      copy: () => { throw new AdmissionError('HANDOVER_UNVERIFIED'); },
    })).rejects.toThrow(AdmissionError);
    expect(admissionDialog).not.toHaveBeenCalled();

    let capturedOptions: { buttons?: string[]; cancelId?: number; defaultId?: number } | undefined;
    expect(await promptAttachedWindowDataCopyFailure({
      showMessageBox: async (opts) => {
        capturedOptions = 'buttons' in opts ? opts : undefined;
        return { response: 0, checkboxChecked: false };
      },
    }, (k) => k)).toBe('retry');
    expect(capturedOptions?.buttons).toEqual([
      'profileHandover.WINDOW_DATA_COPY_RETRY',
      'profileHandover.WINDOW_DATA_COPY_SKIP',
      'profileHandover.WINDOW_DATA_COPY_CANCEL',
    ]);
    expect(capturedOptions?.cancelId).toBe(2);
    expect((capturedOptions?.cancelId ?? -1) < (capturedOptions?.buttons?.length ?? 0)).toBe(true);
    expect(await promptAttachedWindowDataCopyFailure({ showMessageBox: async () => ({ response: 1, checkboxChecked: false }) }, (k) => k)).toBe('skip');
    expect(await promptAttachedWindowDataCopyFailure({ showMessageBox: async () => ({ response: 2, checkboxChecked: false }) }, (k) => k)).toBe('abort');

    expect(formatWindowDataCopyErrorCode(Object.assign(new Error('EACCES: permission denied, open /Users/alice/IndexedDB/https_bank.example'), { code: 'EACCES' }))).toBe('EACCES');
    expect(formatWindowDataCopyErrorCode(new Error('/Users/alice/secret'))).toBe('UNKNOWN');
    expect(formatWindowDataCopyErrorCode({ code: '../bad/path' })).toBe('UNKNOWN');
  });

  it('serializes concurrent skip against an active copy and reclaims stale dead-PID copy locks', async () => {
    const root = mkRoot('cindy-wcopy-lock-');
    const appDataDir = path.join(root, 'appData');
    const profileDir = path.join(appDataDir, 'Cindy');
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(profileDir, 'window-state.json'), '{"x":77}');

    const plan = resolveAttachedClientDataPlan({
      appDataDir,
      profileDir,
      region: 'global',
      platform: 'darwin',
      sameDirectoryCutover: true,
    })!;

    const lockDir = path.join(plan.parent, `.${plan.name}.copy-lock`);
    mkdirSync(lockDir, { mode: 0o700 });
    writeFileSync(path.join(lockDir, 'pid'), '99999999', 'utf8');

    const staleRecovered = await runAttachedWindowDataStartupCopy({
      plan,
      platform: 'darwin',
      isCloudGuest: () => false,
      onWarn: () => {},
      prepareDialog: async () => () => {},
      promptChoice: async () => 'abort',
      createEmptyTarget: () => {},
      lockPollMs: 5,
    });
    expect(staleRecovered).toBe('continue');
    expect(existsSync(lockDir)).toBe(false);
    expect(readFileSync(path.join(plan.root, 'window-state.json'), 'utf8')).toBe('{"x":77}');

    rmSync(plan.root, { recursive: true, force: true });
    let releaseOtherCopy: () => void = () => {};
    const otherCopyStarted = new Promise<void>((resolve) => {
      releaseOtherCopy = resolve;
    });
    const emptyTargetSpy = vi.fn();
    let skipWaitPolls = 0;

    const skipOutcome = await runAttachedWindowDataStartupCopy({
      plan,
      platform: 'darwin',
      isCloudGuest: () => false,
      onWarn: () => {},
      prepareDialog: async () => () => {},
      promptChoice: async () => {
        mkdirSync(lockDir, { mode: 0o700 });
        writeFileSync(path.join(lockDir, 'pid'), String(process.ppid), 'utf8');
        releaseOtherCopy();
        return 'skip';
      },
      createEmptyTarget: emptyTargetSpy,
      retryDelaysMs: [],
      lockPollMs: 5,
      sleep: async () => {
        skipWaitPolls += 1;
        await otherCopyStarted;
        if (skipWaitPolls === 2) {
          copyAttachedWindowDataOnce(plan, { platform: 'darwin' });
          rmSync(lockDir, { recursive: true, force: true });
        }
      },
      copy: () => { throw Object.assign(new Error('transient fail'), { code: 'EIO' }); },
    });

    expect(skipOutcome).toBe('relaunch');
    expect(skipWaitPolls).toBeGreaterThanOrEqual(2);
    expect(emptyTargetSpy).not.toHaveBeenCalled();
    expect(readFileSync(path.join(plan.root, 'window-state.json'), 'utf8')).toBe('{"x":77}');
    expect(existsSync(lockDir)).toBe(false);

    rmSync(plan.root, { recursive: true, force: true });
    const copyCalled = vi.fn();
    const pidFailOutcome = await runAttachedWindowDataStartupCopy({
      plan,
      platform: 'darwin',
      isCloudGuest: () => false,
      onWarn: () => {},
      prepareDialog: async () => () => {},
      promptChoice: async () => 'abort',
      createEmptyTarget: () => {},
      retryDelaysMs: [],
      writeLockPid: () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); },
      copy: () => {
        copyCalled();
        return { status: 'nothing-to-copy' };
      },
    });
    expect(pidFailOutcome).toBe('abort');
    expect(copyCalled).not.toHaveBeenCalled();
    expect(existsSync(lockDir)).toBe(false);

    mkdirSync(lockDir, { mode: 0o700 });
    writeFileSync(path.join(lockDir, 'pid'), String(process.pid), 'utf8');
    const selfPidRecovered = await runAttachedWindowDataStartupCopy({
      plan,
      platform: 'darwin',
      isCloudGuest: () => false,
      onWarn: () => {},
      prepareDialog: async () => () => {},
      promptChoice: async () => 'abort',
      createEmptyTarget: () => {},
      lockPollMs: 5,
    });
    expect(selfPidRecovered).toBe('continue');
    expect(existsSync(lockDir)).toBe(false);

    rmSync(plan.root, { recursive: true, force: true });
    mkdirSync(lockDir, { mode: 0o700 });
    const recycledPidFile = path.join(lockDir, 'pid');
    writeFileSync(recycledPidFile, String(process.ppid), 'utf8');
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(recycledPidFile, oldTime, oldTime);
    utimesSync(lockDir, oldTime, oldTime);
    const recycledPidRecovered = await runAttachedWindowDataStartupCopy({
      plan,
      platform: 'darwin',
      isCloudGuest: () => true,
      onWarn: () => {},
      prepareDialog: async () => () => {},
      promptChoice: async () => 'abort',
      createEmptyTarget: () => {},
      lockPollMs: 5,
      staleLockGraceMs: 50,
    });
    expect(recycledPidRecovered).toBe('continue');
    expect(existsSync(lockDir)).toBe(false);
    expect(readFileSync(path.join(plan.root, 'window-state.json'), 'utf8')).toBe('{"x":77}');
  });

  it('publishes cleanly under concurrent startup race and slow-fs without leaving partial targets or temp dirs', async () => {
    const root = mkRoot('cindy-wcopy-race-');
    const appDataDir = path.join(root, 'appData');
    const profileDir = path.join(appDataDir, 'Cindy');
    const outsideFile = path.join(root, 'outside.txt');
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    writeFileSync(outsideFile, 'outside');
    seedLegacyDesktopProfile(profileDir, outsideFile);

    const moduleDir = path.dirname(fileURLToPath(import.meta.url));
    const coreModule = pathToFileURL(path.resolve(moduleDir, '../attachedWindowDataCopyCore.ts')).href;
    const clientModule = pathToFileURL(path.resolve(moduleDir, '../attachedClientDataCore.ts')).href;
    const slowFsLoader = pathToFileURL(path.resolve(moduleDir, '../../../../host/src/loaders/test-slow-fs.ts')).href;
    const script = [
      `import { resolveAttachedClientDataPlan } from ${JSON.stringify(clientModule)};`,
      `import { copyAttachedWindowDataOnce } from ${JSON.stringify(coreModule)};`,
      `const [appDataDir, profileDir] = process.argv.slice(1);`,
      `const plan = resolveAttachedClientDataPlan({ appDataDir, profileDir, region: 'global', platform: process.platform === 'win32' ? 'win32' : 'darwin', sameDirectoryCutover: true });`,
      `const res = copyAttachedWindowDataOnce(plan, { platform: process.platform === 'win32' ? 'win32' : 'darwin' });`,
      `const slowState = globalThis[Symbol.for('cindy.testSlowFs')];`,
      `const positive = slowState ? slowState.first.filter((d) => d > 0).length : 0;`,
      `console.log(JSON.stringify({ status: res.status, positive }));`,
    ].join('\n');
    const slowArgs = process.env.CINDY_TEST_SLOW_FS === '1' ? ['--import', slowFsLoader] : [];
    const runChild = () => execFileAsync(
      process.execPath,
      ['--import', 'tsx', ...slowArgs, '--input-type=module', '-e', script, appDataDir, profileDir],
      { env: process.env, timeout: 60_000 },
    );

    const [a, b] = await Promise.all([runChild(), runChild()]);
    const parsed = [JSON.parse(a.stdout.trim()), JSON.parse(b.stdout.trim())] as Array<{ status: string; positive: number }>;
    const statuses = parsed.map((p) => p.status).sort();
    expect(statuses).toEqual(['copied', 'skipped-existing']);
    if (process.env.CINDY_TEST_SLOW_FS === '1' && Number(process.env.CINDY_TEST_SLOW_FS_MIN_MS ?? 0) > 0) {
      expect(parsed.some((p) => p.positive > 0)).toBe(true);
    }

    const plan = resolveAttachedClientDataPlan({
      appDataDir,
      profileDir,
      region: 'global',
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      sameDirectoryCutover: true,
    })!;
    expect(readFileSync(path.join(plan.root, 'window-state.json'), 'utf8')).toBe(
      JSON.stringify({ file: 'window-state.json', x: 100 }),
    );
    expect(readFileSync(path.join(plan.sessionDataDir, 'Local Storage', 'leveldb', '000004.ldb'), 'utf8')).toBe(
      'leveldb-data',
    );
    expect(readdirSync(plan.parent).filter((name) => name.includes('.copying-'))).toEqual([]);
  });
});
