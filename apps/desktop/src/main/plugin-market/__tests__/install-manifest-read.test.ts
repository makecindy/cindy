import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getSystemErrorMap } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => os.tmpdir()) },
}));

const brain = vi.hoisted(() => ({
  inspect: vi.fn(),
  installOrUpdateMarketGhostPackage: vi.fn(
    async (filePath: string, options: unknown) => {
      if (filePath.length === 0 || options === undefined) throw new Error('invalid install call');
      return {} as never;
    },
  ),
  rejectReservedGhostIdForCustomMarket: vi.fn(),
  packGhostDirToFile: vi.fn(
    async (pluginDir: string, tempPath: string, expectedRoot: string) => {
      void pluginDir;
      void tempPath;
      void expectedRoot;
      return {
        ok: true as const,
        manifest: {},
      };
    },
  ),
}));
vi.mock('../../cindy-brain/index.js', () => ({
  refreshPluginUsageBindings: vi.fn(async () => undefined),
  confirmLegacyLibraryReattach: async () => false,
  getGhostManager: () => ({ inspect: brain.inspect }),
  installOrUpdateMarketGhostPackage: async (
    filePath: string,
    options: {
      afterCommitInLock?: (
        installed: unknown,
        evidence: {
          rawManifestSha256: string;
          legacyManifestDigest: string;
          canonicalManifest: GhostManifest;
        },
      ) => void | Promise<void>;
    },
  ) => {
    const installed = await brain.installOrUpdateMarketGhostPackage(filePath, options);
    await options.afterCommitInLock?.(installed, {
      rawManifestSha256: 'b'.repeat(64),
      legacyManifestDigest: 'c'.repeat(64),
      canonicalManifest: (installed as { manifest: GhostManifest }).manifest,
    });
    return installed;
  },
  rejectReservedGhostIdForCustomMarket: brain.rejectReservedGhostIdForCustomMarket,
}));
vi.mock('../../cindy-brain/forge.js', () => ({
  packGhostDirToFile: brain.packGhostDirToFile,
}));
const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../../logger.js', () => ({ createLogger: () => logger }));

import type { GhostManifest } from '../../../shared/ghost.js';
import { installCustomMarketPlugin } from '../install';

const GOOD_MANIFEST: GhostManifest = {
  schemaVersion: 3,
  minCindyVersion: '0.1.61',
  id: 'demo',
  name: '演示插件',
  version: '1.0.0',
  kind: 'chip',
  entry: 'main.js',
  tools: [{ name: 'do_thing', description: '做点事' }],
};
const GOOD_IDENTITY = {
  expectedGhostId: GOOD_MANIFEST.id,
  expectedVersion: GOOD_MANIFEST.version,
  resolveConsent: async () => ({ mode: 'unprompted' as const }),
};

let workDir: string;

beforeEach(async () => {
  workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-market-install-'));
  brain.packGhostDirToFile.mockReset();
  brain.packGhostDirToFile.mockResolvedValue({
    ok: true as const,
    manifest: GOOD_MANIFEST,
  });
  brain.installOrUpdateMarketGhostPackage.mockReset();
  brain.installOrUpdateMarketGhostPackage.mockResolvedValue({
    manifest: GOOD_MANIFEST,
    dir: path.join(workDir, 'installed'),
    enabled: true,
  } as never);
  brain.inspect.mockReset();
  brain.inspect.mockResolvedValue({
    manifest: GOOD_MANIFEST,
    canonicalManifest: GOOD_MANIFEST,
    unsupportedLegacySlots: [],
    trust: {
      level: 'unverified',
      publisherSigned: false,
      publisherVerified: false,
      reviewed: false,
    },
    packageSha256: 'a'.repeat(64),
  });
  logger.warn.mockClear();
});

afterEach(async () => {
  await fs.promises.rm(workDir, { recursive: true, force: true });
});

describe('installCustomMarketPlugin · 身份卡读取闸', () => {
  it.runIf(process.platform !== 'win32')(
    'ghost.json 为符号链接 → GHOST_FILE_INVALID,不进入打包',
    async () => {
      const outside = path.join(workDir, 'outside-ghost.json');
      await fs.promises.writeFile(outside, JSON.stringify(GOOD_MANIFEST));
      const pluginDir = path.join(workDir, 'plugin');
      await fs.promises.mkdir(pluginDir, { recursive: true });
      await fs.promises.symlink(outside, path.join(pluginDir, 'ghost.json'));

      await expect(
        installCustomMarketPlugin({
          pluginDir,
          ...GOOD_IDENTITY,
        }),
      ).rejects.toMatchObject({ code: 'GHOST_FILE_INVALID' });
      expect(brain.packGhostDirToFile).not.toHaveBeenCalled();
    },
  );

  it('ghost.json 超过 512 KiB → GHOST_FILE_INVALID,不进入打包', async () => {
    const pluginDir = path.join(workDir, 'plugin-big');
    await fs.promises.mkdir(pluginDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(pluginDir, 'ghost.json'),
      JSON.stringify(GOOD_MANIFEST) + ' '.repeat(600 * 1024),
    );

    await expect(
      installCustomMarketPlugin({
        pluginDir,
        ...GOOD_IDENTITY,
      }),
    ).rejects.toMatchObject({ code: 'GHOST_FILE_INVALID' });
    expect(brain.packGhostDirToFile).not.toHaveBeenCalled();
  });

  it('目录身份在发现后变化 → 拒绝安装另一个插件', async () => {
    const pluginDir = path.join(workDir, 'plugin-changed-identity');
    await fs.promises.mkdir(pluginDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(pluginDir, 'ghost.json'),
      JSON.stringify({ ...GOOD_MANIFEST, id: 'other-plugin', version: '2.0.0' }),
    );

    await expect(
      installCustomMarketPlugin({
        pluginDir: await fs.promises.realpath(pluginDir),
        ...GOOD_IDENTITY,
      }),
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: expect.stringContaining('identity changed'),
    });
    expect(brain.packGhostDirToFile).not.toHaveBeenCalled();
    expect(brain.installOrUpdateMarketGhostPackage).not.toHaveBeenCalled();
  });

  it('把已校验的规范根同时作为打包输入与打包器锚点传下去', async () => {
    const pluginDir = path.join(workDir, 'plugin-ok');
    await fs.promises.mkdir(pluginDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(pluginDir, 'ghost.json'),
      JSON.stringify(GOOD_MANIFEST),
    );
    const canonical = await fs.promises.realpath(pluginDir);
    brain.packGhostDirToFile.mockResolvedValue({
      ok: true as const,
      manifest: GOOD_MANIFEST,
    });

    await installCustomMarketPlugin({
      pluginDir: canonical,
      ...GOOD_IDENTITY,
    });

    expect(brain.packGhostDirToFile).toHaveBeenCalledWith(
      canonical,
      expect.stringContaining('.cindy'),
      canonical,
    );
  });

  it('真实临时包只提交一次，并以发现清单作为能力上限', async () => {
    const pluginDir = path.join(workDir, 'plugin-commit');
    await fs.promises.mkdir(pluginDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(pluginDir, 'ghost.json'),
      JSON.stringify(GOOD_MANIFEST),
    );
    const canonical = await fs.promises.realpath(pluginDir);
    brain.packGhostDirToFile.mockImplementationOnce(async (_pluginDir, tempPath) => {
      await fs.promises.writeFile(tempPath, 'verified-package');
      return { ok: true as const, manifest: GOOD_MANIFEST };
    });
    let committedTempPath = '';
    brain.installOrUpdateMarketGhostPackage.mockImplementationOnce(async (tempPath: string) => {
      committedTempPath = tempPath;
      expect(fs.existsSync(tempPath)).toBe(true);
      return {
        manifest: GOOD_MANIFEST,
        dir: path.join(workDir, 'installed'),
        enabled: true,
      } as never;
    });
    const afterCommit = vi.fn(async () => undefined);

    await installCustomMarketPlugin({
      pluginDir: canonical,
      ...GOOD_IDENTITY,
      afterCommit,
    });

    expect(brain.installOrUpdateMarketGhostPackage).toHaveBeenCalledTimes(1);
    const [commitPath, commitOptions] = brain.installOrUpdateMarketGhostPackage.mock.calls[0] ?? [];
    expect(commitPath).toBe(committedTempPath);
    expect(commitOptions).toMatchObject({
      ghostId: GOOD_IDENTITY.expectedGhostId,
      version: GOOD_IDENTITY.expectedVersion,
      manifestCap: GOOD_MANIFEST,
    });
    expect(afterCommit).toHaveBeenCalledWith(
      expect.objectContaining({ manifest: GOOD_MANIFEST }),
      GOOD_MANIFEST,
      {
        rawManifestSha256: 'b'.repeat(64),
        legacyManifestDigest: 'c'.repeat(64),
        canonicalManifest: GOOD_MANIFEST,
      },
    );
    expect(fs.existsSync(String(commitPath))).toBe(false);
  });

  it('提交失败后清理临时包', async () => {
    const pluginDir = path.join(workDir, 'plugin-failure');
    await fs.promises.mkdir(pluginDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(pluginDir, 'ghost.json'),
      JSON.stringify(GOOD_MANIFEST),
    );
    brain.installOrUpdateMarketGhostPackage.mockRejectedValueOnce(new Error('commit failed'));
    const afterCommit = vi.fn(async () => undefined);

    await expect(
      installCustomMarketPlugin({
        pluginDir: await fs.promises.realpath(pluginDir),
        ...GOOD_IDENTITY,
        afterCommit,
      }),
    ).rejects.toThrow('commit failed');

    expect(brain.installOrUpdateMarketGhostPackage).toHaveBeenCalledTimes(1);
    expect(afterCommit).not.toHaveBeenCalled();
    const [tempPath] = brain.installOrUpdateMarketGhostPackage.mock.calls[0] ?? [];
    expect(fs.existsSync(String(tempPath))).toBe(false);
  });

  it.runIf(process.platform !== 'win32')(
    '发现后插件目录被换成指向市场外的符号链接 → 拒绝,不进入打包',
    async () => {
      const outside = path.join(workDir, 'outside');
      await fs.promises.mkdir(outside, { recursive: true });
      await fs.promises.writeFile(
        path.join(outside, 'ghost.json'),
        JSON.stringify(GOOD_MANIFEST),
      );
      const realParent = path.join(workDir, 'market');
      await fs.promises.mkdir(realParent, { recursive: true });
      const realPluginDir = path.join(realParent, 'alpha');
      await fs.promises.mkdir(realPluginDir, { recursive: true });
      await fs.promises.writeFile(
        path.join(realPluginDir, 'ghost.json'),
        JSON.stringify(GOOD_MANIFEST),
      );
      const discovered = await fs.promises.realpath(realPluginDir);
      await fs.promises.rm(realPluginDir, { recursive: true, force: true });
      await fs.promises.symlink(outside, realPluginDir);

      await expect(
        installCustomMarketPlugin({
          pluginDir: discovered,
          ...GOOD_IDENTITY,
        }),
      ).rejects.toMatchObject({
        code: 'GHOST_FILE_INVALID',
        message: expect.stringContaining('changed after discovery'),
      });
      expect(brain.packGhostDirToFile).not.toHaveBeenCalled();
    },
  );

  it('记录目录读取错误,已移走的目录保持安静', async () => {
    const pluginDir = path.join(workDir, 'missing');
    const install = () => installCustomMarketPlugin({ pluginDir, ...GOOD_IDENTITY });
    await expect(install()).rejects.toMatchObject({ code: 'GHOST_FILE_INVALID' });
    expect(logger.warn).not.toHaveBeenCalled();

    const [errno] = [...getSystemErrorMap()].find(([, [code]]) => code === 'EACCES')!;
    const failure = Object.assign(new Error(`Permission denied for ${pluginDir}`), { errno, code: 'EACCES' });
    const realpath = vi.spyOn(fs.promises, 'realpath').mockRejectedValueOnce(failure);
    try {
      const error = await install().catch((caught: unknown) => caught);
      expect(error).toMatchObject({
        code: 'GHOST_FILE_INVALID', message: '[GHOST_FILE_INVALID] The Plugin directory is unreadable',
      });
      expect(error).not.toHaveProperty('cause');
      expect(logger.warn.mock.calls).toEqual([['custom market plugin directory unreadable', { code: 'EACCES' }]]);
    } finally {
      realpath.mockRestore();
    }
  });

  it('清单损坏时保留诊断码和通用文案,隐藏清单正文', async () => {
    const pluginDir = path.join(workDir, 'plugin-broken');
    await fs.promises.mkdir(pluginDir, { recursive: true });
    await fs.promises.writeFile(path.join(pluginDir, 'ghost.json'), 'fake-private-manifest-text');

    const error = await installCustomMarketPlugin({
      pluginDir: await fs.promises.realpath(pluginDir),
      ...GOOD_IDENTITY,
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      code: 'GHOST_FILE_INVALID',
      message: expect.stringContaining('missing or unreadable'),
    });
    expect(error).not.toHaveProperty('cause');
    expect(logger.warn.mock.calls).toEqual([['custom market plugin manifest unreadable', { code: 'INVALID_JSON' }]]);
  });
});
