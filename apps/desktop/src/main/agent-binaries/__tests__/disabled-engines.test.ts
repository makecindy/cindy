import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  userData: '',
  isPackaged: true,
  version: '2.1.358',
  archive: Buffer.alloc(0) as Buffer,
  failDownload: false,
  downloadError: null as string | null,
  manifestListeners: new Set<(manifest: unknown) => void>(),
  cachedManifest: { app: { version: '2.0.0' } } as Record<string, unknown> | null,
}));

vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));
vi.mock('electron', () => ({
  app: {
    get isPackaged() { return state.isPackaged; },
    getPath: () => state.userData,
    getVersion: () => '2.0.0',
  },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../cindy-make/versionRuntimeIdentity.js', () => ({
  isCindyPersonalRuntime: () => false,
}));
vi.mock('../../manifestService.js', () => ({
  getCachedManifest: () => state.cachedManifest,
  fetchManifest: async () => state.cachedManifest,
  onManifestFetched: (cb: (manifest: unknown) => void) => {
    state.manifestListeners.add(cb);
    return () => { state.manifestListeners.delete(cb); };
  },
  getBaseUrl: () => 'https://cdn.test',
  getPlatformKey: () => 'darwin-arm64',
}));
vi.mock('../manifest.js', () => ({
  getVendorAsset: () => ({
    version: state.version,
    file: 'claude/2.1.358/runtime.gz',
    size: state.archive.length,
    sha256: createHash('sha256').update(state.archive).digest('hex'),
  }),
  resolveVendorAssetUrl: () => 'https://cdn.test/claude/2.1.358/runtime.gz',
}));
vi.mock('../../downloader/index.js', () => {
  const download = async ({ targetPath }: { targetPath: string }) => {
    if (state.downloadError) throw new Error(state.downloadError);
    if (state.failDownload) throw new Error('network_offline');
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, state.archive);
    return {
      path: targetPath,
      size: state.archive.length,
      sha256: createHash('sha256').update(state.archive).digest('hex'),
    };
  };
  return { download, createDownloader: () => download, DownloadError: class extends Error {} };
});
vi.mock('../binary-version-probe.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../binary-version-probe.js')>()),
  probeBinaryVersion: async (file: string) => fs.readFileSync(file, 'utf8'),
}));
vi.mock('../dev-fallback.js', () => ({ findDevBinary: () => null }));

describe('disabledEnginesCore', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'disabled-engines-core-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('parses env disabled engines and ignores unknown tokens', async () => {
    const core = await import('../disabledEnginesCore.js');
    expect([...core.parseEnvDisabledEngines(undefined)]).toEqual([]);
    expect([...core.parseEnvDisabledEngines('claude-code, unknown, CODEX, pi')]).toEqual([
      'claude-code',
      'codex',
    ]);
  });

  it('persists disabled engines atomically and cleans managed targets across roots', async () => {
    const core = await import('../disabledEnginesCore.js');
    const customRoot = path.join(root, 'custom-root');
    fs.mkdirSync(path.join(root, 'claude-code', '1.0.0'), { recursive: true });
    fs.writeFileSync(path.join(root, 'claude-code', '1.0.0', 'claude'), 'bin');
    fs.mkdirSync(path.join(customRoot, 'claude-code', '2.0.0'), { recursive: true });
    fs.writeFileSync(path.join(customRoot, 'claude-code', '2.0.0', 'claude'), 'bin');
    fs.mkdirSync(path.join(customRoot, 'agent-binary-downloads', 'claude'), { recursive: true });
    fs.mkdirSync(path.join(root, 'agent-runtime', 'claude-code'), { recursive: true });
    fs.mkdirSync(path.join(root, 'codex-package', '1.0.0'), { recursive: true });
    fs.mkdirSync(path.join(root, 'codex', '0.9.0'), { recursive: true });

    expect(core.writeDisabledEnginesFile(root, ['claude-code'])).toEqual(['claude-code']);
    expect([...core.readDisabledEnginesFile(root)]).toEqual(['claude-code']);

    const removed = await core.removeManagedCliFiles({
      kind: 'claude-code',
      roots: [root, customRoot, root],
    });
    expect(removed.failedPaths).toEqual([]);
    expect(removed.removedPaths.length).toBe(4);
    expect(fs.existsSync(path.join(root, 'claude-code'))).toBe(false);
    expect(fs.existsSync(path.join(customRoot, 'claude-code'))).toBe(false);
    expect(fs.existsSync(path.join(customRoot, 'agent-binary-downloads', 'claude'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'agent-runtime', 'claude-code'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'codex-package', '1.0.0'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'codex', '0.9.0'))).toBe(true);

    const removedCodex = await core.removeManagedCliFiles({
      kind: 'codex',
      roots: [root, customRoot],
      legacyRoots: [root],
    });
    expect(removedCodex.failedPaths).toEqual([]);
    expect(fs.existsSync(path.join(root, 'codex-package'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'codex'))).toBe(false);
  });
  it('captures controlled diagnostic reasons when removal fails', async () => {
    const core = await import('../disabledEnginesCore.js');
    const targetDir = path.join(root, 'claude-code', '1.0.0');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'claude'), 'bin');

    const rmSpy = vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(
      Object.assign(new Error('permission denied'), { code: 'EACCES' }),
    );
    try {
      const result = await core.removeManagedCliFiles({
        kind: 'claude-code',
        roots: [root],
      });
      expect(result.failedPaths).toEqual([path.join(root, 'claude-code')]);
      expect(result.failures).toEqual([
        {
          path: path.join(root, 'claude-code'),
          targetKind: 'install',
          stage: 'remove',
          code: 'EACCES',
        },
      ]);
      expect(core.hasManagedCliFilesOnDisk('claude-code', [root])).toBe(true);
    } finally {
      rmSpy.mockRestore();
    }
  });
});

describe('managed CLI uninstall and disable gates', () => {
  const originalEnv = process.env.CINDY_DISABLED_ENGINES;

  beforeEach(async () => {
    delete process.env.CINDY_DISABLED_ENGINES;
    state.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-cli-disable-'));
    state.isPackaged = true;
    state.failDownload = false;
    state.archive = gzipSync('2.1.358');
    state.manifestListeners.clear();
    (await import('../managed-root.js')).selectInitialEngineRoot('');
  });

  afterEach(async () => {
    if (originalEnv === undefined) delete process.env.CINDY_DISABLED_ENGINES;
    else process.env.CINDY_DISABLED_ENGINES = originalEnv;
    const bg = await import('../background-update.js');
    bg.stopBinaryBackgroundUpdates();
    (await import('../managed-root.js')).selectInitialEngineRoot('');
    fs.rmSync(state.userData, { recursive: true, force: true });
  });

  it('uninstalls managed Claude Code files, blocks background pre-download and launch, and keeps disabled when reinstall fails', async () => {
    const binaries = await import('../index.js');
    const launch = (await import('../../maker-host/launch-binary.js')).createLaunchBinaryResolver();
    const { createDesktopEngineStartup } = await import('../desktop-engine-startup.js');

    const installed = await binaries.prepare('claude-code', {
      checkForUpdates: true,
      broadcastProgress: false,
      broadcastFailure: false,
    });
    expect(installed.ready).toBe(true);
    expect(binaries.getReadyBinaryPath('claude-code')).toBe(installed.path);
    expect(launch('claude-code')).toBe(installed.path);

    const uninstallRes = await binaries.uninstallManagedCli('claude-code');
    expect(uninstallRes.failedPaths).toEqual([]);
    expect(binaries.isManagedCliDisabled('claude-code')).toBe(true);
    expect(binaries.isManagedCliDisabled('codex')).toBe(false);
    expect(binaries.getReadyBinaryPath('claude-code')).toBeUndefined();
    expect(binaries.getCachedBinaryStatus('claude-code')).toEqual({ binaryReady: false });
    expect(fs.existsSync(path.join(state.userData, 'claude-code'))).toBe(false);
    expect(() => launch('claude-code')).toThrow('settings.about.harnessUninstalledError');

    expect(await binaries.prepare('claude-code')).toMatchObject({ ready: false, error: 'engine_disabled' });
    expect(await binaries.prefetch('claude-code')).toBe(false);
    expect(await binaries.hotUpdate('claude-code')).toEqual({ ready: false, applied: false, changed: false });
    expect(await binaries.peekNeedsDownload('claude-code')).toBe(false);

    const prepareSpy = vi.fn(async (kind: string) => ({ ready: true, path: `/mock/${kind}` }));
    const loginSpy = vi.fn(async () => undefined);
    const startup = createDesktopEngineStartup({
      hostClientMode: false,
      isPackaged: true,
      platform: 'darwin',
      markRendererAlive: vi.fn(),
      registerLocalServices: vi.fn(async () => undefined),
      hasCachedManifest: () => true,
      fetchManifest: vi.fn(async () => null),
      prepare: prepareSpy as never,
      isEngineDisabled: binaries.isManagedCliDisabled,
      isClaudeAuthRevoked: () => false,
      refreshClaudeLoginStatus: loginSpy,
      ensureRipgrepReady: vi.fn(),
      canRegisterPi: () => true,
      createPiRecovery: () => ({ retryNow: vi.fn(), markUnavailable: vi.fn(), isDisabled: () => false, dispose: vi.fn() }),
      startBackgroundUpdates: vi.fn(),
      onStartupReady: vi.fn(),
      logRipgrepFailure: vi.fn(),
      logPiFailure: vi.fn(),
    });
    const envRes = await startup.checkEnvironment();
    expect(envRes.allPassed).toBe(true);
    expect(envRes.claudeCode).toEqual({ status: 'skipped' });
    expect(prepareSpy).not.toHaveBeenCalledWith('claude-code', expect.anything());
    expect(prepareSpy).toHaveBeenCalledWith('codex', expect.anything());
    expect(loginSpy).not.toHaveBeenCalled();

    state.failDownload = true;
    const failedReinstall = await binaries.installManagedCli('claude-code');
    expect(failedReinstall.ready).toBe(false);
    expect(binaries.isManagedCliDisabled('claude-code')).toBe(true);

    state.failDownload = false;
    const reinstalled = await binaries.installManagedCli('claude-code');
    expect(reinstalled.ready).toBe(true);
    expect(binaries.isManagedCliDisabled('claude-code')).toBe(false);
    expect(binaries.getReadyBinaryPath('claude-code')).toBe(reinstalled.path);
  });

  it('respects CINDY_DISABLED_ENGINES before first download and rejects reinstall while env-locked', async () => {
    process.env.CINDY_DISABLED_ENGINES = 'claude-code,codex';
    const binaries = await import('../index.js');

    expect(binaries.isManagedCliEnvDisabled('claude-code')).toBe(true);
    expect(binaries.isManagedCliDisabled('claude-code')).toBe(true);
    expect(binaries.isManagedCliDisabled('codex')).toBe(true);
    expect(binaries.isManagedCliDisabled('pi')).toBe(false);

    expect(await binaries.prepare('claude-code')).toMatchObject({ ready: false, error: 'engine_disabled' });
    expect(await binaries.installManagedCli('claude-code')).toMatchObject({
      ready: false,
      error: 'engine_disabled_by_env',
    });
    expect(fs.existsSync(path.join(state.userData, 'claude-code'))).toBe(false);
  });

  it('refuses to delete an unowned custom engine root and reports incomplete cleanup', async () => {
    const managedRoot = await import('../managed-root.js');
    const binaries = await import('../index.js');

    const replacedRoot = path.join(state.userData, 'replaced-drive');
    fs.mkdirSync(replacedRoot, { recursive: true });
    managedRoot.selectInitialEngineRoot(replacedRoot);
    fs.rmSync(path.join(replacedRoot, '.cindy-managed-engines'), { force: true });
    const unrelatedFile = path.join(replacedRoot, 'claude-code', 'important-user-data.txt');
    fs.mkdirSync(path.dirname(unrelatedFile), { recursive: true });
    fs.writeFileSync(unrelatedFile, 'do-not-delete');

    const result = await binaries.uninstallManagedCli('claude-code');
    expect(binaries.isManagedCliDisabled('claude-code')).toBe(true);
    expect(fs.existsSync(unrelatedFile)).toBe(true);
    expect(result.failures).toEqual([
      {
        path: path.resolve(replacedRoot),
        targetKind: 'custom-root',
        stage: 'ownership',
        code: 'UNVERIFIED_ROOT',
      },
    ]);
    expect(binaries.hasResidualManagedCliFiles('claude-code')).toBe(true);
  });

  it('cleans both the active runtime root and a newly saved custom root before restart', async () => {
    const managedRoot = await import('../managed-root.js');
    const binaries = await import('../index.js');

    const oldRoot = path.join(state.userData, 'old-root');
    const newRoot = path.join(state.userData, 'new-root');
    fs.mkdirSync(oldRoot, { recursive: true });
    fs.mkdirSync(newRoot, { recursive: true });

    managedRoot.selectInitialEngineRoot(oldRoot);
    fs.mkdirSync(path.join(oldRoot, 'claude-code', '1.0.0'), { recursive: true });
    fs.writeFileSync(path.join(oldRoot, 'claude-code', '1.0.0', 'claude'), 'old-bin');
    fs.mkdirSync(path.join(oldRoot, 'agent-binary-downloads', 'claude'), { recursive: true });

    managedRoot.saveEngineRoot(newRoot);
    fs.mkdirSync(path.join(newRoot, 'claude-code', '2.0.0'), { recursive: true });
    fs.writeFileSync(path.join(newRoot, 'claude-code', '2.0.0', 'claude'), 'new-bin');

    const result = await binaries.uninstallManagedCli('claude-code');
    expect(result.failures).toEqual([]);
    expect(fs.existsSync(path.join(oldRoot, 'claude-code'))).toBe(false);
    expect(fs.existsSync(path.join(oldRoot, 'agent-binary-downloads', 'claude'))).toBe(false);
    expect(fs.existsSync(path.join(newRoot, 'claude-code'))).toBe(false);
    expect(binaries.hasResidualManagedCliFiles('claude-code')).toBe(false);
  });

  it('preserves unrelated codex directory inside an owned custom root while cleaning legacy userData/codex', async () => {
    const managedRoot = await import('../managed-root.js');
    const binaries = await import('../index.js');

    const customRoot = path.join(state.userData, 'custom-codex-root');
    const unrelatedNote = path.join(customRoot, 'codex', 'projects', 'notes.txt');
    fs.mkdirSync(path.dirname(unrelatedNote), { recursive: true });
    fs.writeFileSync(unrelatedNote, 'user-notes');
    managedRoot.selectInitialEngineRoot(customRoot);

    fs.mkdirSync(path.join(customRoot, 'codex-package', '0.180.0'), { recursive: true });
    fs.mkdirSync(path.join(state.userData, 'codex', '0.9.0'), { recursive: true });

    const result = await binaries.uninstallManagedCli('codex');
    expect(result.failures).toEqual([]);
    expect(fs.existsSync(unrelatedNote)).toBe(true);
    expect(fs.existsSync(path.join(customRoot, 'codex-package'))).toBe(false);
    expect(fs.existsSync(path.join(state.userData, 'codex'))).toBe(false);
    expect(binaries.hasResidualManagedCliFiles('codex')).toBe(false);
  });

  it('aborts and awaits an in-flight foreground hotUpdate before deleting managed CLI files', async () => {
    const binaries = await import('../index.js');
    const probeModule = await import('../binary-version-probe.js');

    const installed = await binaries.prepare('claude-code', {
      checkForUpdates: true,
      broadcastProgress: false,
      broadcastFailure: false,
    });
    expect(installed.ready).toBe(true);

    let releaseProbe!: () => void;
    let probeStarted!: () => void;
    const probeStartedPromise = new Promise<void>((resolve) => { probeStarted = resolve; });
    const probeReleasePromise = new Promise<void>((resolve) => { releaseProbe = resolve; });
    const probeSpy = vi.spyOn(probeModule, 'probeBinaryVersion').mockImplementationOnce(async () => {
      probeStarted();
      await probeReleasePromise;
      return '2.1.358';
    });

    try {
      state.version = '2.1.359';
      state.archive = gzipSync('2.1.359');
      const hotUpdatePromise = binaries.hotUpdate('claude-code');
      await probeStartedPromise;

      const uninstallPromise = binaries.uninstallManagedCli('claude-code');
      releaseProbe();

      const [hotResult, uninstallResult] = await Promise.all([hotUpdatePromise, uninstallPromise]);
      expect(hotResult).toEqual({ ready: false, applied: false, changed: false });
      expect(uninstallResult.failures).toEqual([]);
      expect(fs.existsSync(path.join(state.userData, 'claude-code'))).toBe(false);
      expect(binaries.hasResidualManagedCliFiles('claude-code')).toBe(false);
    } finally {
      probeSpy.mockRestore();
      state.version = '2.1.358';
      state.archive = gzipSync('2.1.358');
    }
  });

  it('restores the disabled state when installManagedCli rejects during prepare', async () => {
    const binaries = await import('../index.js');
    const core = await import('../disabledEnginesCore.js');
    const originalPlatform = process.platform;

    await binaries.uninstallManagedCli('claude-code');
    expect(binaries.isManagedCliDisabled('claude-code')).toBe(true);

    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    state.downloadError = 'NOT_IMPLEMENTED';
    try {
      await expect(binaries.installManagedCli('claude-code')).rejects.toThrow('NOT_IMPLEMENTED');
      expect(binaries.isManagedCliDisabled('claude-code')).toBe(true);
      expect([...core.readDisabledEnginesFile(state.userData)]).toEqual(['claude-code']);
    } finally {
      state.downloadError = null;
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    }
  });
});
