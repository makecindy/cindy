import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Manifest } from '../../manifestService';

const mocks = vi.hoisted(() => ({
  userDataDir: '',
  manifest: null as Manifest | null,
  observe: undefined as ((manifest: Manifest) => void) | undefined,
  cycleDone: undefined as (() => void) | undefined,
  download: vi.fn(),
  backgroundDownload: vi.fn(),
  execFile: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { isPackaged: true, getPath: () => mocks.userDataDir, getVersion: () => '2.0.0' },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('node:child_process', () => ({ execFile: mocks.execFile }));
vi.mock('../../cindy-make/versionRuntimeIdentity.js', () => ({ isCindyPersonalRuntime: () => false }));
vi.mock('../../manifestService.js', () => ({
  getCachedManifest: () => mocks.manifest,
  fetchManifest: async () => mocks.manifest,
  getPlatformKey: () => 'darwin-arm64',
  getBaseUrl: () => 'https://cdn.test',
  onManifestFetched: (listener: (manifest: Manifest) => void) => {
    mocks.observe = listener;
    return () => { mocks.observe = undefined; };
  },
}));
vi.mock('../../downloader/index.js', () => ({
  download: mocks.download,
  createDownloader: () => mocks.backgroundDownload,
  DownloadError: class DownloadError extends Error {},
}));
vi.mock('../../logger', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }) }));
vi.mock('../dev-fallback.js', () => ({ findDevBinary: () => null }));

const TARGET_VERSION = '2.0.0';
const POLL_INTERVAL_MS = 30 * 60_000;
const archive = gzipSync(Buffer.from(TARGET_VERSION));
const originalPlatform = process.platform;
let binaries: typeof import('../index');
let stopApp: (() => void) | undefined;

function createManifest(claudeVersion = TARGET_VERSION): Manifest {
  return {
    app: { version: '2.0.0' },
    claudeCode: {
      version: claudeVersion,
      file: `claude-code/${claudeVersion}/darwin-arm64/claude.gz`,
      sha256: createHash('sha256').update(archive).digest('hex'),
      size: archive.length,
    },
    get pi() {
      mocks.cycleDone?.();
      return undefined;
    },
  };
}

function installClaude(version: string, output: string): string {
  const directory = path.join(mocks.userDataDir, 'claude-code', version);
  fs.mkdirSync(directory, { recursive: true });
  const binaryPath = path.join(directory, 'claude');
  fs.writeFileSync(binaryPath, output, { mode: 0o755 });
  fs.writeFileSync(path.join(directory, '.verified'), '');
  return binaryPath;
}

async function runUpdateCycle(trigger: () => void): Promise<void> {
  const cycle = Promise.withResolvers<void>();
  mocks.cycleDone = cycle.resolve;
  trigger();
  await cycle.promise;
  mocks.cycleDone = undefined;
}

async function launchApp(): Promise<void> {
  stopApp?.();
  // reset-modules: a relaunch must drop the in-memory ready path and background-update state
  vi.resetModules();
  binaries = await import('../index');
  await binaries.prepare('claude-code', { localOnly: true, broadcastProgress: false, broadcastFailure: false });
  const background = await import('../background-update');
  stopApp = background.stopBinaryBackgroundUpdates;
  await runUpdateCycle(() => {
    background.startBinaryBackgroundUpdates();
    vi.advanceTimersByTime(10_001);
  });
}

async function checkForUpdates(): Promise<void> {
  await runUpdateCycle(() => {
    mocks.observe?.(mocks.manifest!);
    vi.advanceTimersByTime(1);
  });
}

async function writeArchive({ targetPath }: { targetPath: string }) {
  fs.writeFileSync(targetPath, archive);
  return { path: targetPath, size: archive.length };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  mocks.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-background-repair-'));
  mocks.manifest = createManifest();
  mocks.download.mockReset().mockImplementation(writeArchive);
  mocks.backgroundDownload.mockReset().mockImplementation(writeArchive);
  mocks.execFile.mockReset().mockImplementation((
    command: string, _args: string[], _options: unknown,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => { callback(null, fs.readFileSync(command, 'utf8'), ''); });
});

afterEach(() => {
  stopApp?.();
  stopApp = undefined;
  vi.useRealTimers();
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  fs.rmSync(mocks.userDataDir, { recursive: true, force: true });
});

describe('background repair after a failed engine download', () => {
  it('repairs an unusable old engine at the next regular check instead of treating it as ready', async () => {
    installClaude('1.0.0', 'broken executable');
    mocks.download.mockRejectedValueOnce(new Error('CDN unavailable'));
    await launchApp();
    expect(mocks.download).toHaveBeenCalledOnce();

    vi.advanceTimersByTime(POLL_INTERVAL_MS);
    await checkForUpdates();

    expect(mocks.download).toHaveBeenCalledTimes(2);
    const repaired = path.join(mocks.userDataDir, 'claude-code', TARGET_VERSION, 'claude');
    expect(binaries.getReadyBinaryPath('claude-code')).toBe(repaired);
    expect(fs.readFileSync(repaired, 'utf8')).toBe(TARGET_VERSION);
  });

  it('stops downloading once the repair has installed the target version', async () => {
    installClaude('1.0.0', 'broken executable');
    mocks.download.mockRejectedValueOnce(new Error('CDN unavailable'));
    await launchApp();
    vi.advanceTimersByTime(POLL_INTERVAL_MS);
    await checkForUpdates();
    const repaired = path.join(mocks.userDataDir, 'claude-code', TARGET_VERSION, 'claude');
    expect(binaries.getReadyBinaryPath('claude-code')).toBe(repaired);

    for (let launch = 0; launch < 3; launch += 1) {
      vi.advanceTimersByTime(POLL_INTERVAL_MS);
      await launchApp();
      await checkForUpdates();
      expect(binaries.getReadyBinaryPath('claude-code')).toBe(repaired);
    }
    expect(mocks.download).toHaveBeenCalledTimes(2);
    expect(mocks.backgroundDownload).not.toHaveBeenCalled();
  });

  it('keeps a working old engine available and still updates it at the next check', async () => {
    const oldPath = installClaude('1.0.0', '1.0.0');
    mocks.backgroundDownload.mockRejectedValueOnce(new Error('CDN unavailable'));
    await launchApp();
    expect(binaries.getReadyBinaryPath('claude-code')).toBe(oldPath);

    vi.advanceTimersByTime(POLL_INTERVAL_MS);
    await checkForUpdates();

    expect(binaries.getReadyBinaryPath('claude-code'))
      .toBe(path.join(mocks.userDataDir, 'claude-code', TARGET_VERSION, 'claude'));
    expect(mocks.backgroundDownload).toHaveBeenCalledTimes(2);
    expect(mocks.download).not.toHaveBeenCalled();
  });

  it('installs the new version even when the old engine probe keeps timing out', async () => {
    const oldPath = installClaude('1.0.0', '1.0.0');
    mocks.execFile.mockImplementation((
      command: string, _args: string[], _options: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      if (command === oldPath) {
        callback(
          Object.assign(new Error('probe timed out'), { killed: true, signal: 'SIGTERM', code: null }),
          '',
          '',
        );
        return;
      }
      callback(null, fs.readFileSync(command, 'utf8'), '');
    });

    await launchApp();

    const updated = path.join(mocks.userDataDir, 'claude-code', TARGET_VERSION, 'claude');
    expect(binaries.getReadyBinaryPath('claude-code')).toBe(updated);
    expect(fs.readFileSync(updated, 'utf8')).toBe(TARGET_VERSION);
    expect(mocks.backgroundDownload).toHaveBeenCalledOnce();
    expect(mocks.download).not.toHaveBeenCalled();
  });

  it('keeps the old version when the new version fails verification while the old probe times out', async () => {
    const oldPath = installClaude('1.0.0', '1.0.0');
    mocks.execFile.mockImplementation((
      command: string, _args: string[], _options: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      if (command === oldPath) {
        callback(
          Object.assign(new Error('probe timed out'), { killed: true, signal: 'SIGTERM', code: null }),
          '',
          '',
        );
        return;
      }
      callback(null, 'unexpected output', '');
    });

    await launchApp();

    expect(binaries.getReadyBinaryPath('claude-code')).toBe(oldPath);
    expect(fs.readFileSync(oldPath, 'utf8')).toBe('1.0.0');
    expect(fs.existsSync(path.join(mocks.userDataDir, 'claude-code', TARGET_VERSION))).toBe(false);
    expect(mocks.backgroundDownload).toHaveBeenCalledOnce();
    expect(mocks.download).not.toHaveBeenCalled();
  });

  it('does not retry the same version when its probe keeps timing out', async () => {
    const oldPath = installClaude('1.0.0', '1.0.0');
    mocks.manifest = createManifest('1.0.0');
    mocks.execFile.mockImplementation((
      command: string, _args: string[], _options: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      if (command === oldPath) {
        callback(
          Object.assign(new Error('probe timed out'), { killed: true, signal: 'SIGTERM', code: null }),
          '',
          '',
        );
        return;
      }
      callback(null, fs.readFileSync(command, 'utf8'), '');
    });

    await launchApp();

    expect(binaries.getReadyBinaryPath('claude-code')).toBe(oldPath);
    expect(mocks.backgroundDownload).not.toHaveBeenCalled();
    expect(mocks.download).not.toHaveBeenCalled();
  });

  it.each([
    ['spawn failure', Object.assign(new Error('spawn ENOEXEC'), { code: 'ENOEXEC', killed: false })],
    ['non-zero exit without version', Object.assign(new Error('exit 1'), { code: 1, killed: false })],
  ] as const)('still repairs an engine that fails probe with explicit %s', async (_label, probeError) => {
    const oldPath = installClaude('1.0.0', '1.0.0');
    mocks.execFile.mockImplementation((
      command: string, _args: string[], _options: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      if (command === oldPath) {
        callback(probeError, '', '');
        return;
      }
      callback(null, fs.readFileSync(command, 'utf8'), '');
    });
    mocks.download.mockRejectedValueOnce(new Error('CDN unavailable'));

    await launchApp();
    expect(binaries.getReadyBinaryPath('claude-code')).toBeUndefined();
    expect(mocks.download).toHaveBeenCalledOnce();

    vi.advanceTimersByTime(POLL_INTERVAL_MS);
    await checkForUpdates();

    const repaired = path.join(mocks.userDataDir, 'claude-code', TARGET_VERSION, 'claude');
    expect(binaries.getReadyBinaryPath('claude-code')).toBe(repaired);
    expect(mocks.download).toHaveBeenCalledTimes(2);
  });
});
