import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { create as createTar } from 'tar';
import { createHash, randomUUID } from 'node:crypto';
import { app } from 'electron';

import type { VendorAsset } from '../manifest.js';

const FAKE_SHA = 'b'.repeat(64);

const mocks = vi.hoisted(() => ({
  download: vi.fn(),
  backgroundDownload: vi.fn(),
  fetchManifest: vi.fn(async () => ({ app: {} })),
  cachedManifest: { current: { app: {} } as { app: Record<string, never> } | null },
  archiveState: { srcDir: '' },
  asset: {
    current: {
      version: '9.9.9-test',
      file: 'pi/9.9.9-test/darwin-arm64/pi.dist.tar.gz',
      sha256: 'b'.repeat(64),
      size: 128,
    } as VendorAsset | undefined,
  },
}));

vi.mock('../../downloader/index.js', () => ({
  download: mocks.download,
  createDownloader: () => mocks.backgroundDownload,
  DownloadError: class DownloadError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  },
}));

vi.mock('../../manifestService.js', () => ({
  fetchManifest: mocks.fetchManifest,
  getCachedManifest: vi.fn(() => mocks.cachedManifest.current),
  getBaseUrl: () => 'https://cdn.test',
  getPlatformKey: () => 'darwin-arm64',
}));

vi.mock('../manifest.js', () => ({
  getVendorAsset: () => mocks.asset.current,
  resolveVendorAssetUrl: (base: string, asset: { file: string }) => `${base}/${asset.file}`,
}));

import { createBinaryProvisioner } from '../factory.js';

const BIN_NAME = 'pi-test-bin';

interface DownloadOpts { targetPath: string; signal?: AbortSignal }

async function fulfillDownloadWithTarGz(opts: DownloadOpts) {
  fs.mkdirSync(path.dirname(opts.targetPath), { recursive: true });
  await createTar(
    { gzip: true, file: opts.targetPath, cwd: mocks.archiveState.srcDir },
    fs.readdirSync(mocks.archiveState.srcDir),
  );
  return {
    path: opts.targetPath,
    size: fs.statSync(opts.targetPath).size,
    sha256: FAKE_SHA,
    fromCache: false,
    durationMs: 1,
    resumedFromBytes: 0,
  };
}

function makeProvisioner(overrides?: { optionalAsset?: boolean; binaryName?: string }) {
  const { binaryName = BIN_NAME, ...configOverrides } = overrides ?? {};
  return createBinaryProvisioner({
    vendorKey: 'pi',
    manifestField: 'pi',
    installSubdir: `dir-dist-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    artifact: { kind: 'tar-gz-dir', binaryName },
    ...configOverrides,
  });
}

function stageDist(layout: 'flat' | 'nested', withBinary = true): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-dist-src-'));
  const distDir = layout === 'flat' ? root : path.join(root, BIN_NAME);
  fs.mkdirSync(path.join(distDir, 'theme'), { recursive: true });
  if (withBinary) {
    fs.writeFileSync(path.join(distDir, BIN_NAME), '#!/bin/sh\necho pi\n', { mode: 0o755 });
  }
  fs.writeFileSync(path.join(distDir, 'theme', 'dark.json'), '{}');
  return root;
}

beforeEach(() => {
  mocks.download.mockReset();
  mocks.fetchManifest.mockReset();
  mocks.fetchManifest.mockResolvedValue({ app: {} });
  mocks.cachedManifest.current = { app: {} };
  mocks.asset.current = {
    version: '9.9.9-test',
    file: 'pi/9.9.9-test/darwin-arm64/pi.dist.tar.gz',
    sha256: FAKE_SHA,
    size: 128,
  };
});

describe('createBinaryProvisioner tar-gz-dir', () => {
  it('adopts a prefetched directory package with a nested entrypoint without downloading on startup', async () => {
    const source = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-prefetch-'));
    const binaryName = path.join('bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
    const installSubdir = 'prefetch-dist-' + randomUUID();
    const installRoot = path.join(app.getPath('userData'), installSubdir);
    let cacheDirectory: string | undefined;
    try {
      fs.mkdirSync(path.join(source, 'bin'));
      fs.writeFileSync(path.join(source, binaryName), 'codex-runtime', { mode: 0o755 });
      fs.writeFileSync(path.join(source, 'codex-package.json'), '{}');
      const archivePath = path.join(source, 'payload.tar.gz');
      await createTar({ gzip: true, cwd: source, file: archivePath }, ['bin', 'codex-package.json']);
      const bytes = fs.readFileSync(archivePath);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      mocks.asset.current = { version: '9.0.0', file: 'codex-package/9.0.0/darwin-arm64/dist.tar.gz', sha256, size: bytes.length };
      cacheDirectory = path.join(app.getPath('userData'), 'agent-binary-downloads', 'codex', sha256);
      mocks.backgroundDownload.mockImplementation(async ({ targetPath }: DownloadOpts) => {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, bytes);
        return { path: targetPath, sha256, size: bytes.length };
      });
      const provisioner = createBinaryProvisioner({
        vendorKey: 'codex', manifestField: 'codexPackage', installSubdir,
        artifact: { kind: 'tar-gz-dir', binaryName },
      });
      await expect(provisioner.prefetch({ manifest: { app: { version: '1.0.0' } } })).resolves.toBe(true);
      const result = await provisioner.prepare({ checkForUpdates: false });
      expect(result).toEqual({ ready: true, binaryPath: path.join(installRoot, '9.0.0', binaryName) });
      expect(fs.readFileSync(result.binaryPath, 'utf8')).toBe('codex-runtime');
      expect(fs.readFileSync(path.join(installRoot, '9.0.0', 'codex-package.json'), 'utf8')).toBe('{}');
      expect(mocks.download).not.toHaveBeenCalled();
      expect(fs.existsSync(cacheDirectory)).toBe(false);
    } finally {
      fs.rmSync(source, { recursive: true, force: true });
      fs.rmSync(installRoot, { recursive: true, force: true });
      if (cacheDirectory) fs.rmSync(cacheDirectory, { recursive: true, force: true });
    }
  });

  it('平铺归档:解压出完整目录、写 .verified、清理归档中间文件', async () => {
    mocks.archiveState.srcDir = stageDist('flat');
    mocks.download.mockImplementation(fulfillDownloadWithTarGz);

    const p = makeProvisioner();
    const result = await p.prepare();

    expect(result.ready).toBe(true);
    expect(path.basename(result.binaryPath)).toBe(BIN_NAME);
    const versionDir = path.dirname(result.binaryPath);
    expect(fs.existsSync(result.binaryPath)).toBe(true);
    expect(fs.existsSync(path.join(versionDir, 'theme', 'dark.json'))).toBe(true);
    expect(fs.existsSync(path.join(versionDir, '.verified'))).toBe(true);
    expect(fs.existsSync(path.join(versionDir, `${BIN_NAME}.dist.tar.gz`))).toBe(false);
    if (process.platform !== 'win32') {
      expect(fs.statSync(result.binaryPath).mode & 0o111).not.toBe(0);
    }
  });

  it('supports a nested package entrypoint such as bin/codex', async () => {
    const binaryName = path.join('bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
    const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-package-src-'));
    const sourceBinary = path.join(sourceRoot, binaryName);
    fs.mkdirSync(path.dirname(sourceBinary), { recursive: true });
    fs.writeFileSync(sourceBinary, '#!/bin/sh\necho codex\n', { mode: 0o755 });
    fs.writeFileSync(path.join(sourceRoot, 'codex-package.json'), '{}');
    mocks.archiveState.srcDir = sourceRoot;
    mocks.download.mockImplementation(fulfillDownloadWithTarGz);

    let installRoot: string | undefined;
    try {
      const result = await makeProvisioner({ binaryName }).prepare();

      expect(result.ready).toBe(true);
      const versionDir = path.dirname(path.dirname(result.binaryPath));
      installRoot = path.dirname(versionDir);
      expect(result.binaryPath).toBe(path.join(versionDir, binaryName));
      expect(fs.existsSync(path.join(versionDir, 'codex-package.json'))).toBe(true);
      expect(fs.existsSync(path.join(versionDir, '.verified'))).toBe(true);
      expect(fs.existsSync(path.join(versionDir, `${binaryName}.dist.tar.gz`))).toBe(false);
    } finally {
      fs.rmSync(sourceRoot, { recursive: true, force: true });
      if (installRoot) fs.rmSync(installRoot, { recursive: true, force: true });
    }
  });

  it('嵌套归档(上游 Unix 布局):内容上移到版本目录根', async () => {
    mocks.archiveState.srcDir = stageDist('nested');
    mocks.download.mockImplementation(fulfillDownloadWithTarGz);

    const p = makeProvisioner();
    const result = await p.prepare();

    expect(result.ready).toBe(true);
    const versionDir = path.dirname(result.binaryPath);
    expect(fs.statSync(result.binaryPath).isFile()).toBe(true);
    expect(fs.existsSync(path.join(versionDir, 'theme', 'dark.json'))).toBe(true);
    expect(fs.existsSync(path.join(versionDir, '.dist-extract-tmp'))).toBe(false);
  });

  it('归档缺主执行文件:失败且不写 .verified', async () => {
    mocks.archiveState.srcDir = stageDist('flat', false);
    mocks.download.mockImplementation(fulfillDownloadWithTarGz);

    const p = makeProvisioner();
    const result = await p.prepare();

    expect(result.ready).toBe(false);
    const state = await p.getState();
    expect(state.status).toBe('failed');
  });

  it('拒绝 win32-arm64 资产被错误地用于当前平台', async () => {
    mocks.asset.current = {
      version: '9.9.9-test',
      file: 'pi/9.9.9-test/win32-arm64/pi.dist.tar.gz',
      sha256: FAKE_SHA,
      size: 128,
    };

    const result = await makeProvisioner({ optionalAsset: true }).prepare();

    expect(result).toEqual({ ready: false, binaryPath: '', error: 'asset_platform_mismatch' });
    expect(mocks.download).not.toHaveBeenCalled();
  });

  it('二次 prepare 命中已安装版本,不再下载', async () => {
    mocks.archiveState.srcDir = stageDist('flat');
    mocks.download.mockImplementation(fulfillDownloadWithTarGz);

    const p = makeProvisioner();
    const first = await p.prepare();
    expect(first.ready).toBe(true);
    expect(mocks.download).toHaveBeenCalledTimes(1);

    const second = await p.prepare();
    expect(second.ready).toBe(true);
    expect(second.binaryPath).toBe(first.binaryPath);
    expect(mocks.download).toHaveBeenCalledTimes(1);
  });

  it('把宿主的启动取消信号传给统一下载器', async () => {
    mocks.archiveState.srcDir = stageDist('flat');
    mocks.download.mockImplementation(fulfillDownloadWithTarGz);
    const controller = new AbortController();

    mocks.cachedManifest.current = null;
    const result = await makeProvisioner({ optionalAsset: true }).prepare({
      signal: controller.signal,
    });

    expect(result.ready).toBe(true);
    expect(mocks.fetchManifest).toHaveBeenCalledWith(undefined, controller.signal);
    expect(mocks.download).toHaveBeenCalledWith(
      expect.objectContaining({
        signal: controller.signal,
        retry: { maxAttempts: 1 },
      }),
    );
  });

  it('optionalAsset: manifest 缺字段 → peekNeedsDownload false;非 optional 保守 true', async () => {
    mocks.asset.current = undefined;
    expect(await makeProvisioner({ optionalAsset: true }).peekNeedsDownload()).toBe(false);
    expect(await makeProvisioner().peekNeedsDownload()).toBe(true);
  });

  describe.each(['version directory', 'bin directory'] as const)('when the %s is a link to another place', (linked) => {
    const binaryName = path.join('bin', 'codex');
    const partials = ['.part', '.meta.json'].map((suffix) => `codex.dist.tar.gz${suffix}`);
    let outside = '';
    let installRoot = '';
    let installSubdir = '';

    function linkVersion(version: string): void {
      const versionDir = path.join(installRoot, version);
      if (linked === 'version directory') {
        fs.symlinkSync(outside, versionDir, 'junction');
      } else {
        fs.mkdirSync(versionDir);
        fs.symlinkSync(path.join(outside, 'bin'), path.join(versionDir, 'bin'), 'junction');
      }
    }

    beforeEach(() => {
      outside = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-outside-'));
      installSubdir = `linked-dist-${randomUUID()}`;
      installRoot = path.join(app.getPath('userData'), installSubdir);
      fs.mkdirSync(path.join(outside, 'bin'));
      fs.mkdirSync(installRoot, { recursive: true });
      for (const name of partials) fs.writeFileSync(path.join(outside, 'bin', name), 'keep');
    });

    afterEach(() => {
      fs.rmSync(installRoot, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    });

    it.each(['9.0.0', '9.9.9-test'])('never touches files outside the install directory (%s)', async (version) => {
      linkVersion(version);
      const { DownloadError } = await import('../../downloader/types.js');
      mocks.download.mockRejectedValue(new DownloadError('HTTP_4XX', 'refused'));

      const provisioner = createBinaryProvisioner({
        vendorKey: 'codex', manifestField: 'codexPackage', installSubdir,
        artifact: { kind: 'tar-gz-dir', binaryName },
      });
      await expect(provisioner.prepare()).resolves.toMatchObject({ ready: false });

      expect(mocks.download).toHaveBeenCalledOnce();
      expect(partials.map((name) => fs.readFileSync(path.join(outside, 'bin', name), 'utf8'))).toEqual(['keep', 'keep']);
      expect(fs.existsSync(path.join(installRoot, '9.9.9-test'))).toBe(false);
    });
  });

  describe('unusual install directories', () => {
    const binaryName = path.join('bin', 'codex');
    const partial = `${binaryName}.dist.tar.gz.part`;
    let installSubdir = '';
    let installRoot = '';

    const provision = () => createBinaryProvisioner({
      vendorKey: 'codex', manifestField: 'codexPackage', installSubdir,
      artifact: { kind: 'tar-gz-dir', binaryName },
    });

    beforeEach(() => {
      installSubdir = `unusual-dist-${randomUUID()}`;
      installRoot = path.join(app.getPath('userData'), installSubdir);
    });

    afterEach(() => {
      vi.restoreAllMocks();
      fs.rmSync(installRoot, { recursive: true, force: true });
    });

    it('leaves other versions alone when the whole install directory is a link', async () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-root-outside-'));
      try {
        fs.mkdirSync(path.join(outside, '9.0.0', 'bin'), { recursive: true });
        fs.writeFileSync(path.join(outside, '9.0.0', partial), 'keep');
        fs.mkdirSync(path.dirname(installRoot), { recursive: true });
        fs.symlinkSync(outside, installRoot, 'junction');
        await provision().discardPartialDownloads();
        expect(fs.readFileSync(path.join(outside, '9.0.0', partial), 'utf8')).toBe('keep');
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });

    it('installs through a version link that the user placed inside a linked install directory', async () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-linked-version-'));
      try {
        const versionLink = path.join(outside, '9.9.9-test');
        fs.mkdirSync(path.join(outside, 'elsewhere'));
        fs.symlinkSync(path.join(outside, 'elsewhere'), versionLink, 'junction');
        fs.mkdirSync(path.dirname(installRoot), { recursive: true });
        fs.symlinkSync(outside, installRoot, 'junction');
        let linkedDuringDownload = false;
        mocks.download.mockImplementation(async () => {
          linkedDuringDownload = fs.lstatSync(versionLink).isSymbolicLink();
          throw new Error('stopped');
        });

        await expect(provision().prepare()).resolves.toMatchObject({ ready: false });

        expect(linkedDuringDownload).toBe(true);
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });

    it('keeps the linked entry of a verified version when reinstalling it is refused', async () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-verified-outside-'));
      try {
        const versionDir = path.join(installRoot, '9.9.9-test');
        fs.mkdirSync(versionDir, { recursive: true });
        fs.writeFileSync(path.join(versionDir, '.verified'), '');
        fs.symlinkSync(outside, path.join(versionDir, 'bin'), 'junction');
        fs.writeFileSync(path.join(installRoot, '9.9.9-test', partial), 'keep');
        const { DownloadError } = await import('../../downloader/types.js');
        mocks.download.mockRejectedValue(new DownloadError('HTTP_4XX', 'refused'));
        await expect(provision().prepare()).resolves.toMatchObject({ ready: false });
        expect(mocks.download).toHaveBeenCalledOnce();
        expect(fs.readFileSync(path.join(outside, path.basename(partial)), 'utf8')).toBe('keep');
        expect(fs.lstatSync(path.join(versionDir, 'bin')).isSymbolicLink()).toBe(true);
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });

    it('installs the current version even when the install directory cannot be listed', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      fs.mkdirSync(installRoot, { recursive: true });
      const readdir = fs.readdirSync;
      vi.spyOn(fs, 'readdirSync').mockImplementation(((target: fs.PathLike, options?: never) => {
        if (target === installRoot) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return readdir(target, options);
      }) as typeof fs.readdirSync);
      mocks.download.mockRejectedValue(new Error('reached'));

      await expect(provision().prepare()).resolves.toMatchObject({ ready: false });

      expect(mocks.download).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(expect.any(String), { code: 'EACCES' });
    });

    it('installs the current version even when an old unfinished download cannot be removed', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      for (const version of ['8.0.0', '9.0.0']) fs.mkdirSync(path.join(installRoot, version, 'bin'), { recursive: true });
      fs.mkdirSync(path.join(installRoot, '9.0.0', partial));
      const lstat = fs.lstatSync;
      vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
        if (target === path.join(installRoot, '8.0.0', 'bin')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return lstat(target, options);
      }) as typeof fs.lstatSync);
      mocks.download.mockRejectedValue(new Error('reached'));

      await expect(provision().prepare()).resolves.toMatchObject({ ready: false });

      expect(mocks.download).toHaveBeenCalledOnce();
      expect(warn.mock.calls.map(([, details]) => Object.keys(details as object))).toEqual([['code'], ['code']]);
      expect(warn.mock.calls.map(([, details]) => (details as { code: string }).code)).toContain('EACCES');
    });
  });

  it('drops unfinished downloads of every version on request but keeps installed files', async () => {
    const binaryName = path.join('bin', 'codex');
    const installSubdir = `partial-dist-${randomUUID()}`;
    const installRoot = path.join(app.getPath('userData'), installSubdir);
    try {
      for (const version of ['9.0.0', '9.9.9-test']) {
        fs.mkdirSync(path.join(installRoot, version, 'bin'), { recursive: true });
        for (const suffix of ['', '.dist.tar.gz.part', '.dist.tar.gz.meta.json']) {
          fs.writeFileSync(path.join(installRoot, version, `${binaryName}${suffix}`), 'x');
        }
      }
      await createBinaryProvisioner({
        vendorKey: 'codex', manifestField: 'codexPackage', installSubdir,
        artifact: { kind: 'tar-gz-dir', binaryName },
      }).discardPartialDownloads();

      for (const version of ['9.0.0', '9.9.9-test']) {
        expect(fs.readdirSync(path.join(installRoot, version, 'bin'))).toEqual(['codex']);
      }
    } finally {
      fs.rmSync(installRoot, { recursive: true, force: true });
    }
  });
});
