import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { create } from 'tar';
import { afterEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ userData: '', version: '', archive: Buffer.alloc(0) as Buffer }));
vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));
vi.mock('electron', () => ({
  app: { isPackaged: true, getPath: () => state.userData, getVersion: () => '1.0.0' },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../manifestService.js', () => ({
  getCachedManifest: () => ({ app: {} }), fetchManifest: async () => ({ app: {} }),
  getBaseUrl: () => 'https://cdn.test', getPlatformKey: () => 'darwin-arm64',
}));
vi.mock('../manifest.js', () => ({
  getVendorAsset: () => ({
    version: state.version, file: 'runtime.gz', size: state.archive.length,
    sha256: createHash('sha256').update(state.archive).digest('hex'),
  }),
  resolveVendorAssetUrl: () => 'https://cdn.test/runtime.gz',
}));
vi.mock('../../downloader/index.js', () => {
  const download = async ({ targetPath }: { targetPath: string }) => {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, state.archive);
    return { path: targetPath, size: state.archive.length, sha256: createHash('sha256').update(state.archive).digest('hex') };
  };
  return { download, createDownloader: () => download, DownloadError: class extends Error {} };
});
vi.mock('../binary-version-probe.js', async importOriginal => ({
  ...await importOriginal<typeof import('../binary-version-probe.js')>(),
  probeBinaryVersion: async (file: string) => fs.readFileSync(file, 'utf8'),
}));

afterEach(async () => {
  (await import('../managed-root.js')).selectInitialEngineRoot('');
  fs.rmSync(state.userData, { recursive: true, force: true });
});

it.each(['claude-code', 'codex'] as const)('keeps %s installs, updates and cleanup in the chosen root', async kind => {
  state.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-root-'));
  const root = path.join(state.userData, '引擎 目录');
  fs.mkdirSync(root);
  const settings = await import('../managed-root.js');
  expect(settings.engineRoot()).toBe(state.userData);
  expect(() => settings.saveEngineRoot('relative')).toThrow();
  settings.saveEngineRoot(root);
  // reset-modules: 模拟首次保存目录后重启，重新加载托管目录与引擎实例。
  vi.resetModules();
  const binaries = await import('../index.js');
  const { AGENT_BINARY_LAYOUT } = await import('../binaryStatus.js');
  const { installSubdir, binaryName } = AGENT_BINARY_LAYOUT[kind];
  const binary = (version: string) => path.join(root, installSubdir, version, binaryName);
  const publish = (version: string) => {
    state.version = version;
    state.archive = gzipSync(version);
    if (kind === 'claude-code') return;
    const file = path.join(state.userData, binaryName);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, version, { mode: 0o755 });
    const archive = path.join(state.userData, 'runtime.tgz');
    create({ sync: true, gzip: true, cwd: state.userData, file: archive }, [binaryName]);
    state.archive = fs.readFileSync(archive);
  };
  publish('1.0.0');
  expect(await binaries.prepare(kind, { checkForUpdates: true })).toMatchObject({ path: binary('1.0.0') });
  publish('2.0.0');
  await binaries.getBaseProvisioner(kind).prefetch({ manifest: { app: {} } as never });
  expect(fs.existsSync(path.join(root, 'agent-binary-downloads', kind === 'codex' ? 'codex' : 'claude'))).toBe(true);
  expect(await binaries.hotUpdate(kind)).toMatchObject({ applied: true, path: binary('2.0.0') });
  // reset-modules: 模拟热更新后重启，清空运行路径和热更新标记并从磁盘探测。
  vi.resetModules();
  const restarted = await import('../index.js');
  expect(restarted.getCachedBinaryStatus(kind).binaryPath).toBe(binary('2.0.0'));
  expect(await restarted.prepare(kind, { localOnly: true })).toMatchObject({ path: binary('2.0.0') });
  const ready = binary('2.0.0');
  const launch = (await import('../../maker-host/launch-binary.js')).createLaunchBinaryResolver();
  const pkg = path.join(root, installSubdir, '2.0.0');
  const launcher = path.join(pkg, 'codex-path', 'codex');
  if (kind === 'codex') {
    fs.mkdirSync(path.dirname(launcher));
    fs.writeFileSync(path.join(pkg, 'codex-package.json'), JSON.stringify({ pathDir: 'codex-path' }));
  }
  expect(launch(kind)).toBe(ready);
  if (kind === 'codex' && process.platform !== 'win32') {
    fs.unlinkSync(launcher);
    fs.mkdirSync(launcher);
    expect(() => launch(kind)).toThrow('engineRootUnavailable');
    expect(restarted.getReadyBinaryPath(kind)).toBeUndefined();
    fs.rmdirSync(launcher);
    expect(await restarted.prepare(kind, { localOnly: true })).toMatchObject({ path: ready });
    fs.writeFileSync(launcher, 'unmanaged', { mode: 0o755 });
    expect(() => launch(kind)).toThrow('engineRootUnavailable');
    expect(fs.readFileSync(launcher, 'utf8')).toBe('unmanaged');
    expect(restarted.getReadyBinaryPath(kind)).toBeUndefined();
    fs.unlinkSync(launcher);
    expect(await restarted.prepare(kind, { localOnly: true })).toMatchObject({ path: ready });
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('write denied'); });
    try {
      expect(() => launch(kind)).toThrow('engineRootUnavailable');
      expect(rename).toHaveBeenCalledOnce();
    } finally {
      rename.mockRestore();
    }
    expect(fs.readdirSync(path.dirname(launcher))).toEqual([]);
    expect(restarted.getReadyBinaryPath(kind)).toBeUndefined();
    expect(await restarted.prepare(kind, { localOnly: true })).toMatchObject({ path: ready });
    expect(launch(kind)).toBe(ready);
    expect(fs.readFileSync(launcher, 'utf8')).toContain('../bin/codex');
    fs.unlinkSync(launcher);
  }
  const prepareAgain = async () => {
    expect(() => launch(kind)).toThrow('engineRootUnavailable');
    expect(restarted.getReadyBinaryPath(kind)).toBeUndefined();
    expect(await restarted.prepare(kind, { localOnly: true })).toMatchObject({ path: ready });
    expect(launch(kind)).toBe(ready);
    if (kind === 'codex' && process.platform !== 'win32') expect(fs.existsSync(launcher)).toBe(true);
  };
  expect(restarted.getReadyBinaryPath(kind)).toBe(ready);
  fs.renameSync(root, root + '-original');
  try {
    launch(kind);
    throw new Error('expected unavailable directory');
  } catch (error) {
    expect(error).toMatchObject({ code: 'ENGINE_DIRECTORY_UNAVAILABLE' });
  }
  fs.mkdirSync(path.dirname(ready), { recursive: true });
  fs.writeFileSync(ready, 'replacement', { mode: 0o755 });
  expect(() => launch(kind)).toThrow('engineRootUnavailable');
  expect(restarted.getReadyBinaryPath(kind)).toBeUndefined();
  fs.renameSync(root, root + '-replacement');
  fs.renameSync(root + '-original', root);
  await prepareAgain();

  fs.renameSync(ready, ready + '-original');
  fs.writeFileSync(ready, 'replacement', { mode: 0o755 });
  expect(restarted.getReadyBinaryPath(kind)).toBeUndefined();
  fs.unlinkSync(ready);
  fs.renameSync(ready + '-original', ready);
  await prepareAgain();

  fs.renameSync(ready, ready + '-missing');
  expect(() => launch(kind)).toThrow('engineRootUnavailable');
  fs.renameSync(ready + '-missing', ready);
  await prepareAgain();

  const verified = path.join(pkg, '.verified');
  fs.renameSync(verified, verified + '-original');
  expect(restarted.getReadyBinaryPath(kind)).toBeUndefined();
  fs.renameSync(verified + '-original', verified);
  await prepareAgain();
  expect(fs.existsSync(binary('1.0.0'))).toBe(true);
  await restarted.cleanupObsoleteVersions(kind, binary('2.0.0'));
  expect(fs.existsSync(binary('1.0.0'))).toBe(false);
  expect(fs.existsSync(binary('2.0.0'))).toBe(true);
  for (const dir of ['claude-code', 'codex-package', 'agent-binary-downloads']) {
    expect(fs.existsSync(path.join(state.userData, dir))).toBe(false);
  }
  const active = await import('../managed-root.js');
  expect(active.engineRoot('pi')).toBe(state.userData);
  active.saveEngineRoot('');
  expect(active.engineRoot()).toBe(root);
  // reset-modules: 模拟重置目录后重启，验证不再沿用旧的进程目录。
  vi.resetModules();
  expect((await import('../managed-root.js')).engineRoot()).toBe(state.userData);
});

it('chooses before first install and rejects a conflicting folder without replacing the setting', async () => {
  state.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-choice-'));
  const settings = await import('../managed-root.js');
  expect(settings.needsInitialEngineChoice()).toBe(true);
  const root = path.join(state.userData, '引擎 目录');
  fs.mkdirSync(root);
  settings.selectInitialEngineRoot(root);
  expect(settings.needsInitialEngineChoice()).toBe(false);
  expect(settings.engineRoot()).toBe(root);
  const pkg = path.join(root, 'codex-package', '1.0.0');
  fs.mkdirSync(path.join(pkg, 'codex-path'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'codex-package.json'), JSON.stringify({ pathDir: 'codex-path' }));
  const { ensureCodexCliLauncher } = await import('../codex-cli-launcher.js');
  ensureCodexCliLauncher(path.join(pkg, 'bin', 'codex'), { platform: 'darwin' });
  expect(fs.existsSync(path.join(pkg, 'codex-path', 'codex'))).toBe(true);
  fs.mkdirSync(path.join(state.userData, 'claude-code'));
  expect(() => settings.saveEngineRoot(state.userData)).toThrow();
  expect(settings.configuredEngineRoot()).toBe(root);
});

it.each(['claude-code', 'codex'] as const)('protects unrelated files when the %s root is replaced', async kind => {
  state.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-swap-'));
  const root = path.join(state.userData, '引擎 目录');
  fs.mkdirSync(root);
  (await import('../managed-root.js')).selectInitialEngineRoot(root);
  fs.renameSync(root, root + '-original');
  const { installSubdir, binaryName } = (await import('../binaryStatus.js')).AGENT_BINARY_LAYOUT[kind];
  const photos = path.join(root, installSubdir, 'photos');
  fs.mkdirSync(photos, { recursive: true });
  // reset-modules: 模拟换盘后重启，配置仍指向同名目录。
  vi.resetModules();
  const binaries = await import('../index.js');
  const checkUnavailable = async () => {
    await expect(binaries.prepare(kind, { localOnly: true })).resolves.toMatchObject({
      ready: false, downloaded: false, error: 'engine_directory_unavailable',
    });
    expect(binaries.getCachedBinaryStatus(kind)).toEqual({ binaryReady: false });
    await expect(binaries.getBaseProvisioner(kind).prepare({ localOnly: true })).resolves.toMatchObject({
      ready: false, error: 'engine_directory_unavailable',
    });
    await expect(binaries.hotUpdate(kind)).resolves.toMatchObject({ ready: false, applied: false });
    await expect(binaries.peekNeedsDownload(kind)).resolves.toBe(false);
    expect(fs.existsSync(path.join(state.userData, installSubdir))).toBe(false);
  };
  await checkUnavailable();
  const binary = path.join(root, installSubdir, '2.0.0', binaryName);
  const cleanup = await binaries.cleanupObsoleteVersions(kind, binary).catch(error => error);
  expect(fs.existsSync(photos)).toBe(true);
  expect(cleanup).toBeInstanceOf(Error);
  const settings = await import('../managed-root.js');
  expect(() => settings.engineRoot(kind)).toThrow();
  fs.renameSync(root, root + '-replacement');
  fs.renameSync(root + '-original', root);
  expect(settings.engineRoot(kind)).toBe(root);
  fs.renameSync(root, root + '-original');
  expect(() => settings.engineRoot(kind)).toThrow();
  await checkUnavailable();
  expect(fs.existsSync(root)).toBe(false);
  settings.selectInitialEngineRoot('');
});
