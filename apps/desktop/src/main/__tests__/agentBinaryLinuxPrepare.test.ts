import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import type { StartupBinaryUpdateScope } from '../agent-binaries/startup-update';

const {
  appMock,
  cdndProvisioner,
  createBinaryProvisioner,
  findDevBinary,
  findCachedLinuxRuntimeFallbackBinary,
  findUsableLinuxRuntimeFallbackBinary,
  prepareLinuxRuntimeFallback,
  probeBinaryVersion,
  consumeStartupBinaryUpdateMarker,
} = vi.hoisted(() => {
  const cdndProvisioner = {
    prepare: vi.fn(),
    peekNeedsDownload: vi.fn(),
    getState: vi.fn(async () => ({ status: 'not_installed' })),
    cleanup: vi.fn(),
    discardPartialDownloads: vi.fn(async () => undefined),
  };
  return {
    appMock: { isPackaged: true, getPath: vi.fn(() => '/tmp/xdt-userdata'), getVersion: () => '1.0.0' },
    cdndProvisioner,
    createBinaryProvisioner: vi.fn(() => cdndProvisioner),
    findDevBinary: vi.fn((): string | null => null),
    findCachedLinuxRuntimeFallbackBinary: vi.fn((): string | null => null),
    findUsableLinuxRuntimeFallbackBinary: vi.fn(async (): Promise<string | null> => null),
    prepareLinuxRuntimeFallback: vi.fn(),
    probeBinaryVersion: vi.fn(),
    consumeStartupBinaryUpdateMarker: vi.fn((): StartupBinaryUpdateScope => true),
  };
});

vi.mock('electron', () => ({
  app: appMock,
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../agent-binaries/factory.js', () => ({ createBinaryProvisioner }));
vi.mock('../agent-binaries/dev-fallback.js', () => ({ findDevBinary }));
vi.mock('../agent-binaries/binary-version-probe.js', () => ({ probeBinaryVersion }));
vi.mock('../agent-binaries/startup-update.js', () => ({ consumeStartupBinaryUpdateMarker }));
vi.mock('../agent-binaries/linux-runtime-fallback.js', () => ({
  findCachedLinuxRuntimeFallbackBinary,
  findUsableLinuxRuntimeFallbackBinary,
  prepareLinuxRuntimeFallback,
}));
vi.mock('../manifestService.js', () => ({
  getPlatformKey: () => 'linux-x64',
  getCachedManifest: vi.fn((): unknown => null),
  fetchManifest: vi.fn(async (): Promise<unknown> => null),
}));
vi.mock('../updateProgressNormalizer.js', () => ({
  ProgressNormalizer: class {
    handle(): void {}
    flush(): void {}
    getCurrent(): number { return 0; }
  },
}));

const originalPlatform = process.platform;
let binaries: typeof import('../agent-binaries/index');
let manifestService: { getCachedManifest: ReturnType<typeof vi.fn>; fetchManifest: ReturnType<typeof vi.fn> };

beforeAll(async () => {
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
});

async function reloadBinaries(): Promise<void> {
  vi.resetModules();
  manifestService = (await import('../manifestService.js')) as never;
  binaries = await import('../agent-binaries/index');
}

beforeEach(async () => {
  await reloadBinaries();
  vi.clearAllMocks();
  appMock.isPackaged = true;
  cdndProvisioner.prepare.mockReset().mockResolvedValue({ ready: false, binaryPath: '', error: 'asset_missing' });
  cdndProvisioner.peekNeedsDownload.mockReset().mockResolvedValue(true);
  manifestService.getCachedManifest.mockReturnValue(null);
  manifestService.fetchManifest.mockResolvedValue(null);
  findDevBinary.mockReset().mockReturnValue(null);
  findCachedLinuxRuntimeFallbackBinary.mockReturnValue(null);
  findUsableLinuxRuntimeFallbackBinary.mockReset().mockResolvedValue(null);
  consumeStartupBinaryUpdateMarker.mockReturnValue(['claude-code', 'codex', 'pi']);
  probeBinaryVersion.mockReset().mockResolvedValue('1.0.0');
  prepareLinuxRuntimeFallback.mockResolvedValue({
    ready: true,
    binaryPath: '/tmp/xdt-userdata/agent-runtime/claude-code/bin/claude',
    installed: true,
    source: 'installed',
  });
});

describe('startup binary update policy forwarding', () => {
  it.each([true, false])('passes checkForUpdates=false through prepare with broadcastProgress=%s', async (broadcastProgress) => {
    const binaryPath = path.join('/tmp/xdt-userdata', 'claude-code', '1.0.0', 'claude');
    manifestService.getCachedManifest.mockReturnValue({ app: {} });
    cdndProvisioner.prepare.mockResolvedValue({ ready: true, binaryPath });
    await expect(binaries.prepare('claude-code', { checkForUpdates: false, broadcastProgress }))
      .resolves.toMatchObject({ ready: true, path: binaryPath });
    expect(cdndProvisioner.prepare).toHaveBeenCalledWith(expect.objectContaining({ checkForUpdates: false }));
    expect(binaries.getReadyBinaryPath('claude-code')).toBe(binaryPath);
  });

  it('still probes the manifest but keeps a cached Linux fallback instead of downloading a newer CDN asset', async () => {
    const binaryPath = path.join('/tmp/xdt-userdata', 'agent-runtime', 'claude-code', 'bin', 'claude');
    findCachedLinuxRuntimeFallbackBinary.mockReturnValue(binaryPath);
    findUsableLinuxRuntimeFallbackBinary.mockResolvedValue(binaryPath);
    const options = { checkForUpdates: false };
    await expect(binaries.peekNeedsDownload('claude-code', options)).resolves.toBe(false);
    await expect(binaries.prepare('claude-code', options)).resolves.toEqual({ ready: true, path: binaryPath, downloaded: false });
    expect(manifestService.fetchManifest).toHaveBeenCalledOnce();
    expect(findUsableLinuxRuntimeFallbackBinary).toHaveBeenCalledWith('claude-code', expect.any(AbortSignal));
    expect(cdndProvisioner.prepare).not.toHaveBeenCalled();
    expect(prepareLinuxRuntimeFallback).not.toHaveBeenCalled();
    expect(binaries.getReadyBinaryPath('claude-code')).toBe(binaryPath);
  });

  it('does not skip the CDN version check after an update relaunch even with a local Linux fallback', async () => {
    findCachedLinuxRuntimeFallbackBinary.mockReturnValue(path.join('/tmp/xdt-userdata', 'old-claude'));
    const binaryPath = path.join('/tmp/xdt-userdata', 'new-claude');
    manifestService.getCachedManifest.mockReturnValue({ app: {} });
    cdndProvisioner.prepare.mockResolvedValue({ ready: true, binaryPath });
    await expect(binaries.prepare('claude-code', { checkForUpdates: true }))
      .resolves.toMatchObject({ ready: true, path: binaryPath });
    expect(cdndProvisioner.prepare).toHaveBeenCalledWith(expect.objectContaining({ checkForUpdates: true }));
  });

  it('repairs a cached Linux fallback that is present but cannot run', async () => {
    const brokenPath = path.join('/tmp/xdt-userdata', 'old-claude');
    const repairedPath = path.join('/tmp/xdt-userdata', 'new-claude');
    findCachedLinuxRuntimeFallbackBinary.mockReturnValue(brokenPath);
    probeBinaryVersion.mockResolvedValue(null);
    manifestService.getCachedManifest.mockReturnValue({ app: {} });
    cdndProvisioner.prepare.mockResolvedValue({ ready: true, binaryPath: repairedPath });
    await expect(binaries.prepare('claude-code', { checkForUpdates: false }))
      .resolves.toMatchObject({ ready: true, path: repairedPath });
    expect(findUsableLinuxRuntimeFallbackBinary).toHaveBeenCalledWith('claude-code', expect.any(AbortSignal));
    expect(cdndProvisioner.prepare).toHaveBeenCalledOnce();
  });

  it('keeps the managed CDN runtime ahead of an older Linux fallback on ordinary startup', async () => {
    findCachedLinuxRuntimeFallbackBinary.mockReturnValue(path.join('/tmp/xdt-userdata', 'old-claude'));
    findUsableLinuxRuntimeFallbackBinary.mockResolvedValue(path.join('/tmp/xdt-userdata', 'old-claude'));
    const binaryPath = path.join('/tmp/xdt-userdata', 'managed-claude');
    manifestService.getCachedManifest.mockReturnValue({ app: {} });
    cdndProvisioner.peekNeedsDownload.mockResolvedValue(false);
    cdndProvisioner.prepare.mockResolvedValue({ ready: true, binaryPath });
    await expect(binaries.prepare('claude-code', { checkForUpdates: false }))
      .resolves.toMatchObject({ ready: true, path: binaryPath });
    expect(cdndProvisioner.prepare).toHaveBeenCalledWith(expect.objectContaining({ checkForUpdates: false }));
    expect(findUsableLinuxRuntimeFallbackBinary).not.toHaveBeenCalled();
  });

  it('keeps first-install fallback working when update checks are disabled and the CDN is unavailable', async () => {
    await expect(binaries.prepare('claude-code', { checkForUpdates: false })).resolves.toMatchObject({ ready: true });
    expect(prepareLinuxRuntimeFallback).toHaveBeenCalledOnce();
  });

  it.each(['darwin', 'win32'] as const)('forwards the ordinary startup policy for %s', async (platform) => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    try {
      cdndProvisioner.prepare.mockResolvedValue({ ready: true, binaryPath: path.join('/tmp/xdt-userdata', 'claude') });
      await binaries.peekNeedsDownload('claude-code', { checkForUpdates: false });
      await binaries.prepare('claude-code', { checkForUpdates: false });
      expect(cdndProvisioner.peekNeedsDownload).toHaveBeenCalledWith({ checkForUpdates: false });
      expect(cdndProvisioner.prepare).toHaveBeenCalledWith(expect.objectContaining({ checkForUpdates: false }));
    } finally {
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    }
  });
});

describe('dev Codex package selection', () => {
  it('starts Codex from the complete local package entrypoint', async () => {
    appMock.isPackaged = false;
    const expectedPath = '/repo/apps/codex-package-bin/linux-x64/bin/codex';
    findDevBinary.mockReturnValue(expectedPath);

    await expect(binaries.prepare('codex')).resolves.toEqual({
      ready: true,
      path: expectedPath,
      downloaded: false,
    });
    expect(findDevBinary).toHaveBeenCalledWith({
      vendorBinDir: 'codex-package-bin',
      binaryName: path.join('bin', 'codex'),
    });
    expect(createBinaryProvisioner).not.toHaveBeenCalled();
  });

  it('starts the packaged release from the complete Codex package entrypoint', async () => {
    const expectedPath = path.join(
      '/tmp/xdt-userdata',
      'codex-package',
      '0.153.0',
      'bin',
      'codex',
    );
    cdndProvisioner.prepare.mockResolvedValueOnce({
      ready: true,
      binaryPath: expectedPath,
    });

    await expect(binaries.prepare('codex')).resolves.toMatchObject({
      ready: true,
      path: expectedPath,
    });
    expect(createBinaryProvisioner).toHaveBeenCalledWith(expect.objectContaining({
      manifestField: 'codexPackage',
      installSubdir: 'codex-package',
      artifact: { kind: 'tar-gz-dir', binaryName: path.join('bin', 'codex') },
    }));
  });
});

describe('packaged Linux agent binary prepare', () => {
  it('keeps cached status fs-only and does not run runtime verification', () => {
    findCachedLinuxRuntimeFallbackBinary.mockReturnValue(
      '/tmp/xdt-userdata/agent-runtime/codex/codex-home/bin/codex',
    );

    expect(binaries.getCachedBinaryStatus('codex')).toEqual({
      binaryReady: true,
      binaryPath: '/tmp/xdt-userdata/agent-runtime/codex/codex-home/bin/codex',
    });
    expect(findCachedLinuxRuntimeFallbackBinary).toHaveBeenCalledWith('codex');
  });

  it('falls back to the runtime chain when the CDN chain reports asset_missing', async () => {
    prepareLinuxRuntimeFallback.mockResolvedValueOnce({
      ready: true,
      binaryPath: '/usr/local/bin/claude',
      installed: false,
      source: 'system',
    });

    const result = await binaries.prepare('claude-code');

    expect(result).toEqual({
      ready: true,
      path: '/usr/local/bin/claude',
      downloaded: false,
    });
    expect(cdndProvisioner.prepare).toHaveBeenCalled();
    expect(prepareLinuxRuntimeFallback).toHaveBeenCalledWith('claude-code', {
      signal: expect.any(AbortSignal),
      onProgress: expect.any(Function),
      onRetry: expect.any(Function),
      onVerifying: expect.any(Function),
    });
  });

  it('propagates signal and returns fallback install result when CDN misses', async () => {
    const controller = new AbortController();
    const result = await binaries.prepare('claude-code');

    expect(result).toEqual({
      ready: true,
      path: '/tmp/xdt-userdata/agent-runtime/claude-code/bin/claude',
      downloaded: true,
    });
    await binaries.prepare('codex', { signal: controller.signal });
    expect(prepareLinuxRuntimeFallback).toHaveBeenNthCalledWith(1, 'claude-code', {
      signal: expect.any(AbortSignal),
      onProgress: expect.any(Function),
      onRetry: expect.any(Function),
      onVerifying: expect.any(Function),
    });
    expect(prepareLinuxRuntimeFallback).toHaveBeenNthCalledWith(2, 'codex', {
      signal: expect.any(AbortSignal),
      onProgress: expect.any(Function),
      onRetry: expect.any(Function),
      onVerifying: expect.any(Function),
    });
    const codexSignal = prepareLinuxRuntimeFallback.mock.calls[1][1].signal as AbortSignal;
    expect(codexSignal.aborted).toBe(false);
    controller.abort();
    expect(codexSignal.aborted).toBe(true);
  });

  it('prefers the CDN chain when the manifest publishes a linux asset, without touching the fallback', async () => {
    manifestService.getCachedManifest.mockReturnValue({
      app: { version: '0.1.59' },
      claudeCode: {
        version: '2.1.219',
        file: 'claude-code/2.1.219/linux-x64/claude.gz',
        sha256: 'a'.repeat(64),
        size: 1234,
      },
    });
    cdndProvisioner.prepare.mockResolvedValueOnce({
      ready: true,
      binaryPath: '/tmp/xdt-userdata/claude-code/2.1.219/claude',
    });

    const result = await binaries.prepare('claude-code');

    expect(result.ready).toBe(true);
    expect(result.path).toBe('/tmp/xdt-userdata/claude-code/2.1.219/claude');
    expect(prepareLinuxRuntimeFallback).not.toHaveBeenCalled();
  });

  it('survives a throwing CDN chain and still resolves via the fallback', async () => {
    cdndProvisioner.prepare.mockReset().mockRejectedValue(new Error('disk exploded'));

    const result = await binaries.prepare('claude-code');

    expect(result.ready).toBe(true);
    expect(result.path).toBe('/tmp/xdt-userdata/agent-runtime/claude-code/bin/claude');
    expect(prepareLinuxRuntimeFallback).toHaveBeenCalled();
  });

  it('peek pulls a manifest when none is cached and falls back to the fs check on a miss', async () => {
    await expect(binaries.peekNeedsDownload('codex')).resolves.toBe(true);
    expect(manifestService.fetchManifest).toHaveBeenCalled();
    expect(findCachedLinuxRuntimeFallbackBinary).toHaveBeenCalledWith('codex');
    expect(cdndProvisioner.peekNeedsDownload).not.toHaveBeenCalled();
  });

  it('peek probes the manifest once per splash round across vendors (single flight)', async () => {
    manifestService.fetchManifest.mockRejectedValue(new Error('offline'));
    await expect(binaries.peekNeedsDownload('claude-code')).resolves.toBe(true);
    await expect(binaries.peekNeedsDownload('codex')).resolves.toBe(true);
    expect(manifestService.fetchManifest).toHaveBeenCalledTimes(1);
    expect(findCachedLinuxRuntimeFallbackBinary).toHaveBeenCalledTimes(2);
  });

  it('prepare clears the probe memo so the next retry round re-probes the manifest', async () => {
    manifestService.fetchManifest.mockRejectedValue(new Error('offline'));
    await expect(binaries.peekNeedsDownload('codex')).resolves.toBe(true);
    await expect(binaries.peekNeedsDownload('claude-code')).resolves.toBe(true);
    expect(manifestService.fetchManifest).toHaveBeenCalledTimes(1);
    await expect(binaries.prepare('claude-code')).resolves.toMatchObject({ ready: true });
    await expect(binaries.peekNeedsDownload('claude-code')).resolves.toBe(true);
    expect(manifestService.fetchManifest).toHaveBeenCalledTimes(2);
  });

  it('skips the CDN leg when the round peek probe failed and goes straight to fallback', async () => {
    manifestService.fetchManifest.mockRejectedValue(new Error('offline'));
    await expect(binaries.peekNeedsDownload('codex')).resolves.toBe(true);
    const result = await binaries.prepare('claude-code');
    expect(result.ready).toBe(true);
    expect(cdndProvisioner.prepare).not.toHaveBeenCalled();
    expect(prepareLinuxRuntimeFallback).toHaveBeenCalled();
  });

  it('peek delegates to the CDN check when the manifest publishes a linux asset', async () => {
    manifestService.getCachedManifest.mockReturnValue({
      app: { version: '0.1.59' },
      codexPackage: {
        version: '0.153.0',
        file: 'codex-package/0.153.0/linux-x64/codex-package.dist.tar.gz',
        sha256: 'b'.repeat(64),
        size: 5678,
      },
    });

    await expect(binaries.peekNeedsDownload('codex')).resolves.toBe(true);
    expect(cdndProvisioner.peekNeedsDownload).toHaveBeenCalled();
    expect(findCachedLinuxRuntimeFallbackBinary).not.toHaveBeenCalled();
  });

  it('runs a settings reinstall through one fallback download on its own queue', async () => {
    const finish = Promise.withResolvers<void>();
    prepareLinuxRuntimeFallback.mockImplementationOnce(async () => {
      await finish.promise;
      return { ready: true, binaryPath: '/tmp/xdt-userdata/agent-runtime/claude-code/bin/claude', installed: true, source: 'installed' };
    });
    const install = binaries.installManagedCli('claude-code');
    await vi.waitFor(() => expect(prepareLinuxRuntimeFallback).toHaveBeenCalledOnce());

    await expect(binaries.prepare('claude-code')).resolves.toMatchObject({ ready: false, error: 'install_busy' });
    finish.resolve();
    await expect(install).resolves.toMatchObject({ ready: true });

    expect(prepareLinuxRuntimeFallback).toHaveBeenCalledOnce();
    const { download } = await import('../downloader/index');
    const reinstallDownload = prepareLinuxRuntimeFallback.mock.calls[0]![1].download;
    expect(reinstallDownload).toBeTypeOf('function');
    expect(reinstallDownload).not.toBe(download);
    expect(cdndProvisioner.prepare).toHaveBeenCalledWith(expect.objectContaining({ download: reinstallDownload }));
  });

  it.each([undefined, new Error('EACCES')])('drops the unfinished main download once the fallback is ready, even if that fails: %s', async (failure) => {
    if (failure) cdndProvisioner.discardPartialDownloads.mockRejectedValueOnce(failure);
    await expect(binaries.prepare('claude-code')).resolves.toMatchObject({ ready: true });
    expect(cdndProvisioner.discardPartialDownloads).toHaveBeenCalledOnce();
  });

  it('keeps the unfinished main download when the fallback fails too', async () => {
    prepareLinuxRuntimeFallback.mockRejectedValueOnce(new Error('offline'));
    await expect(binaries.prepare('claude-code')).resolves.toMatchObject({ ready: false });
    expect(cdndProvisioner.discardPartialDownloads).not.toHaveBeenCalled();
  });

  it('waits for an earlier background fallback to stop before reinstalling', async () => {
    const events: string[] = [];
    prepareLinuxRuntimeFallback.mockImplementationOnce((_kind, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => { events.push('background stopped'); reject(new Error('cancelled')); }, { once: true });
    })).mockImplementationOnce(async () => {
      events.push('reinstall started');
      return { ready: true, binaryPath: '/tmp/xdt-userdata/agent-runtime/claude-code/bin/claude', installed: true, source: 'installed' };
    });
    const background = binaries.prepare('claude-code', { broadcastProgress: false });
    await vi.waitFor(() => expect(prepareLinuxRuntimeFallback).toHaveBeenCalledOnce());

    await expect(binaries.installManagedCli('claude-code')).resolves.toMatchObject({ ready: true });
    await expect(background).resolves.toMatchObject({ ready: false });
    expect(events).toEqual(['background stopped', 'reinstall started']);
  });

  it('gives the CDN leg its own signal and preserves the original one for the fallback', async () => {
    const controller = new AbortController();
    cdndProvisioner.prepare.mockReset().mockRejectedValue(new Error('cdn leg timed out'));

    const result = await binaries.prepare('claude-code', { signal: controller.signal });

    expect(result.ready).toBe(true);
    const cdnArgs = cdndProvisioner.prepare.mock.calls[0][0];
    const fallbackArgs = prepareLinuxRuntimeFallback.mock.calls[0][1];
    expect(cdnArgs.signal).toBeInstanceOf(AbortSignal);
    expect(fallbackArgs.signal).toBeInstanceOf(AbortSignal);
    expect(cdnArgs.signal).not.toBe(controller.signal);
    expect(cdnArgs.signal).not.toBe(fallbackArgs.signal);
    expect(fallbackArgs.signal.aborted).toBe(false);
    controller.abort();
    expect(fallbackArgs.signal.aborted).toBe(true);
  });
});

afterAll(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
});
