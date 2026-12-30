import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  userData: '', choose: vi.fn(), probe: vi.fn(), launcher: vi.fn(), handle: vi.fn(), fetch: vi.fn(),
}));
vi.mock('electron', () => ({
  app: { isPackaged: true, getPath: () => mocks.userData, getVersion: () => '1.0.0' },
  dialog: { showOpenDialogSync: mocks.choose },
  ipcMain: { handle: mocks.handle },
}));
vi.mock('../../manifestService.js', () => ({ fetchManifest: mocks.fetch, getCachedManifest: () => null }));
vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));
vi.mock('../../maker-ipc/pi-kernel.js', () => ({ registerPiKernelIpc: vi.fn() }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../../device-link/invoke-context.js', () => ({ isDeviceLinkInvoke: () => false }));
vi.mock('../codex-cli-launcher.js', () => ({ ensureCodexCliLauncher: mocks.launcher }));
vi.mock('../binary-version-probe.js', async original => ({
  ...await original<typeof import('../binary-version-probe.js')>(), readBinaryVersionOutput: mocks.probe,
}));

it('uses only confirmed Windows executables across restarts and fails closed on replacement', async () => {
  const platform = process.platform;
  mocks.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'local-cli-'));
  const claude = 'D:\\开发 工具\\claude.exe';
  const codex = 'E:\\开发 工具\\codex.exe';
  const file = path.join(mocks.userData, 'fixture');
  fs.writeFileSync(file, 'original', { mode: 0o755 });
  const stat = fs.statSync;
  const access = fs.accessSync;
  const mapFile = (name: fs.PathLike) => name === claude || name === codex ? file : name;
  vi.spyOn(fs, 'statSync').mockImplementation(((name: fs.PathLike, opts: fs.StatOptions) =>
    stat(mapFile(name), opts)) as typeof stat);
  vi.spyOn(fs, 'accessSync').mockImplementation((name, mode) => access(mapFile(name), mode));
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const { windowsSource } = await import('../windows-local.js');
    mocks.choose.mockReturnValue([claude]);
    mocks.probe.mockResolvedValueOnce('codex-cli 99.0.0').mockResolvedValueOnce('0.0.1 (Claude Code)');
    await expect(windowsSource('claude-code', 'choose')).rejects.toMatchObject({ code: 'incompatible_version' });
    await expect(windowsSource('claude-code', 'choose')).rejects.toMatchObject({ code: 'incompatible_version' });
    mocks.probe.mockRejectedValueOnce(Object.assign(new Error(`${claude} --version timed out after 20000ms`), { cause: { killed: true } }));
    await expect(windowsSource('claude-code', 'choose')).rejects.toMatchObject({ code: 'probe_timeout', message: 'probe_timeout' });
    mocks.probe.mockRejectedValueOnce(new Error('empty --version output'));
    await expect(windowsSource('claude-code', 'choose')).rejects.toMatchObject({ code: 'probe_empty_output', message: 'probe_empty_output' });
    mocks.probe.mockRejectedValueOnce(new Error(`${claude} crashed with secret`));
    await expect(windowsSource('claude-code', 'choose')).rejects.toMatchObject({ code: 'probe_failed', message: 'probe_failed' });
    mocks.probe.mockImplementation(async name => {
      if (name === claude) fs.appendFileSync(file, 'race');
      return '99.0.0 (Claude Code)';
    });
    await expect(windowsSource('claude-code', 'choose')).rejects.toMatchObject({ code: 'file_changed' });
    mocks.probe.mockImplementation(async name => name === claude ? '99.0.0 (Claude Code)' : 'codex-cli 99.0.0');
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('EPERM'); });
    await expect(windowsSource('claude-code', 'choose')).rejects.toMatchObject({ code: 'persist_failed' });
    renameSpy.mockRestore();
    mocks.probe.mockImplementation(async name => name === claude ? '99.0.0 (Claude Code)' : 'codex-cli 99.0.0');
    await windowsSource('claude-code', 'choose', true);
    const mixed = await import('../index.js');
    expect(mixed.getReadyBinaryPath('claude-code')).toBe(claude);
    expect(mixed.getReadyBinaryPath('codex')).toBeUndefined();
    const managed = path.join(mocks.userData, 'codex-package', '1.0.0');
    const managedBinary = path.join(managed, 'bin', 'codex.exe');
    fs.mkdirSync(path.dirname(managedBinary), { recursive: true });
    fs.writeFileSync(managedBinary, 'managed', { mode: 0o755 });
    fs.writeFileSync(path.join(managed, '.verified'), '');
    expect(mixed.getCachedBinaryStatus('codex').binaryPath).toBe(managedBinary);
    mocks.choose.mockReturnValue([codex]);
    await windowsSource('codex', 'choose');
    mocks.choose.mockReturnValue(undefined);
    expect(await windowsSource('codex', 'choose')).toEqual({ path: codex, invalid: false });
    // reset-modules: 重新加载已保存的引擎来源和启动器。
    vi.resetModules();
    const binaries = await import('../index.js');
    const launch = (await import('../../maker-host/launch-binary.js')).createLaunchBinaryResolver();
    (await import('../../maker-ipc/binary-version.js')).registerMakerBinaryVersionIpc();
    const version = mocks.handle.mock.calls[0][1];
    mocks.fetch.mockResolvedValue({
      claudeCode: { version: '999.0.0', file: 'runtime/999.0.0/pkg', sha256: 'a'.repeat(64), size: 7 },
      codexPackage: { version: '999.0.0', file: 'runtime/999.0.0/pkg', sha256: 'a'.repeat(64), size: 7 },
    });
    for (const [kind, binary] of [['claude-code', claude], ['codex', codex]] as const) {
      expect(await binaries.prepare(kind, { checkForUpdates: true })).toMatchObject({ path: binary, downloaded: false });
      expect(await binaries.peekNeedsDownload(kind)).toBe(false);
      expect(await binaries.prefetch(kind)).toBe(false);
      expect((await binaries.hotUpdate(kind)).applied).toBe(false);
      expect(launch(kind)).toBe(binary);
      expect(await version({}, kind)).toMatchObject({ binaryPath: binary, version: kind === 'codex' ? 'codex-cli 99.0.0' : '99.0.0 (Claude Code)' });
      expect(await version({}, kind, { checkLatest: true })).toMatchObject({
        binaryPath: binary,
        version: kind === 'codex' ? 'codex-cli 99.0.0' : '99.0.0 (Claude Code)',
        latestVersion: null,
        updateAvailable: false,
        latestCheckFailed: false,
      });
    }
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.probe).toHaveBeenCalledWith(claude);
    expect(mocks.probe).toHaveBeenCalledWith(codex);
    expect(mocks.launcher).not.toHaveBeenCalled();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const current = await import('../windows-local.js');
    let denied = true;
    vi.mocked(fs.accessSync).mockImplementation((name, mode) => {
      if (denied && name === codex) throw Object.assign(new Error(codex), { code: 'EACCES' });
      access(mapFile(name), mode);
    });
    expect((await current.windowsSource('codex', 'get')).invalid).toBe(true);
    expect(binaries.getReadyBinaryPath('codex')).toBeUndefined();
    expect(warn.mock.calls).toEqual([['Local engine validation failed', 'codex', 'EACCES']]);
    denied = false;
    expect(binaries.getReadyBinaryPath('codex')).toBe(codex);
    denied = true;
    expect(binaries.getReadyBinaryPath('codex')).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
    denied = false;
    const catalog = await import('../codexCatalogVersion.js');
    catalog.configureCodexCatalogBinary(binaries.resolveCodexCatalogBinary);
    expect(catalog.codexCatalogVersion()).toBe('99.0.0');
    fs.appendFileSync(file, 'changed');
    expect(catalog.codexCatalogVersion()).not.toBe('99.0.0');
    expect(() => launch('codex')).toThrow(/localEngineError/);
    expect(await binaries.prepare('codex')).toMatchObject({ ready: false });
    expect((await version({}, 'codex')).binaryPath).toBeNull();
    expect(await version({}, 'codex', { checkLatest: true })).toMatchObject({
      binaryPath: null,
      version: null,
      latestVersion: null,
      updateAvailable: false,
      latestCheckFailed: false,
      error: 'binary_not_ready',
    });
    expect(mocks.fetch).not.toHaveBeenCalled();
    await (await import('../windows-local.js')).windowsSource('codex', 'reset');
    // reset-modules: 恢复托管后模拟下一次应用启动。
    vi.resetModules();
    expect((await import('../windows-local.js')).localEngine('codex')).toBeUndefined();
    expect((await import('../index.js')).getCachedBinaryStatus('codex').binaryPath).toBe(managedBinary);
  } finally {
    Object.defineProperty(process, 'platform', { value: platform });
    vi.restoreAllMocks();
    fs.rmSync(mocks.userData, { recursive: true, force: true });
  }
});
