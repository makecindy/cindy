import { getPluginToolUi } from '@cindy/plugin-protocol';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';

import crypto from 'node:crypto';
import fs from 'node:fs';
import JSZip from 'jszip';
import { GHOST_README_IMAGE_MAX_BYTES } from '@cindy/plugin-protocol';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveCanonicalSessionPath } from '@cindy/mcps';
import { handleForgeGuide, type CindyGhostsMcpDeps } from 'cindy-tools';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GHOST_MANIFEST_SUMMARY_MAX_CHARS,
  PLUGIN_UI_MIN_CINDY_VERSION,
  PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES,
  PLUGIN_MEMBER_UPLOAD_MAX_UNCOMPRESSED_BYTES,
  PLUGIN_MEMBER_UPLOAD_MAX_ZIP_ENTRIES,
} from '@cindy/plugin-protocol';

import { FORGE_GUIDE, FORGE_PAGE_MANUAL } from '../../../shared/forgeGuide/forgeGuide';
import {
  packGhostDir as packGhostDirRaw,
  packGhostDirToFile,
  scaffoldGhostDir as scaffoldGhostDirRaw,
  type ForgeScaffoldWriteRequest,
  type ForgeScaffoldTemplate,
} from '../forge';
import {
  GhostManager,
  MAX_NODE_CINDY_FILE_BYTES,
  MAX_NODE_UNCOMPRESSED_BYTES,
  MAX_NODE_ZIP_ENTRIES,
} from '../GhostManager';
import { sameForgeScaffoldParentIdentity } from '../forgeScaffoldIdentity';
import { GHOST_SIGNATURE_FILE, signGhostPackage } from '../ghostSignature';
import { GHOST_INSTALL_MANIFEST_MAX_BYTES } from '../../../shared/ghost';
import { PLUGIN_PAGE_MANUAL_SKILL_PATH } from '../../../shared/pluginPageManual.mjs';

const canSymlink = (() => {
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-forge-symlink-probe-'));
  try {
    const target = path.join(probeDir, 'target.txt');
    fs.writeFileSync(target, 'probe');
    fs.symlinkSync(target, path.join(probeDir, 'link.txt'));
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(probeDir, { recursive: true, force: true });
  }
})();

const directoryLinkType = process.platform === 'win32' ? 'junction' : 'dir';

let workDir: string;

async function testScaffoldWriter(request: ForgeScaffoldWriteRequest) {
  const parentStats = await fs.promises.lstat(request.parentDir, { bigint: true });
  if (!sameForgeScaffoldParentIdentity(parentStats, request.expectedParent)) {
    return { ok: false as const, errorCode: 'INTERNAL' as const, message: 'parent changed' };
  }
  const target = path.join(request.parentDir, request.targetName);
  try {
    await fs.promises.lstat(target);
    return { ok: false as const, errorCode: 'TARGET_EXISTS' as const, message: 'exists' };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const staging = await fs.promises.mkdtemp(
    path.join(request.parentDir, `.${request.targetName}-scaffold-`),
  );
  try {
    for (const file of request.files) {
      const abs = path.join(staging, file.path);
      await fs.promises.mkdir(path.dirname(abs), { recursive: true });
      await fs.promises.writeFile(abs, Buffer.from(file.base64, 'base64'), { flag: 'wx' });
    }
    try {
      await fs.promises.rename(staging, target);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code === 'EEXIST' ||
        (error as NodeJS.ErrnoException).code === 'ENOTEMPTY'
      ) {
        return { ok: false as const, errorCode: 'TARGET_EXISTS' as const, message: 'exists' };
      }
      throw error;
    }
    return { ok: true as const };
  } catch (error) {
    await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

function scaffoldGhostDir(
  input: Omit<Parameters<typeof scaffoldGhostDirRaw>[0], 'minCindyVersion'> & {
    minCindyVersion?: string;
  },
  options: Omit<NonNullable<Parameters<typeof scaffoldGhostDirRaw>[1]>, 'writeScaffold'> = {},
) {
  return scaffoldGhostDirRaw(
    { minCindyVersion: '1.2.3', ...input },
    { ...options, writeScaffold: testScaffoldWriter },
  );
}

function packGhostDir(
  dir: string,
  options: Omit<NonNullable<Parameters<typeof packGhostDirRaw>[1]>, 'sessionWorkdir'> = {},
) {
  return packGhostDirRaw(dir, { sessionWorkdir: workDir, ...options });
}

async function hostAuthorizedOutside(dir: string, isCurrent: () => boolean = () => true) {
  const authorizedDir = await resolveCanonicalSessionPath(path.parse(path.resolve(dir)).root, dir);
  return {
    allowOutsideWorkdir: true as const,
    authorizedDir,
    isCurrent,
  };
}

async function expectSameExistingRealPath(actual: string, expected: string): Promise<void> {
  const normalize = (value: string) => (process.platform === 'win32' ? value.toLowerCase() : value);
  const [actualReal, expectedReal] = await Promise.all([
    fs.promises.realpath(actual),
    fs.promises.realpath(expected),
  ]);
  expect(normalize(actualReal)).toBe(normalize(expectedReal));
}

beforeEach(async () => {
  workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-forge-test-'));
});

afterEach(async () => {
  await fs.promises.rm(workDir, { recursive: true, force: true });
});

const GOOD_MANIFEST = {
  schemaVersion: 2,
  id: 'demo',
  name: '演示意识',
  version: '1.0.0',
  kind: 'chip',
  entry: 'main.js',
  slots: ['tool'],
  tools: [{ name: 'do_thing', description: '做点事' }],
};

async function makeSrcDir(files: Record<string, string | Buffer>): Promise<string> {
  const dir = path.join(workDir, 'src');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fs.promises.mkdir(path.dirname(abs), { recursive: true });
    await fs.promises.writeFile(abs, content);
  }
  return dir;
}

describe('packGhostDir', () => {
  it('keeps the bytes of a pending Forge install stable when another task packs unchanged source later', async () => {
    const dir = await makeSrcDir({ 'ghost.json': JSON.stringify(GOOD_MANIFEST), 'main.js': '' });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));
      const first = await packGhostDir(dir);
      if (!first.ok) throw new Error(first.message);
      vi.setSystemTime(new Date('2026-01-01T12:01:00Z'));
      const second = await packGhostDir(dir);
      if (!second.ok) throw new Error(second.message);
      expect(await fs.promises.readFile(first.cindyPath)).toEqual(first.buf);
      await fs.promises.writeFile(path.join(dir, 'main.js'), 'export const value = 1;');
      const changed = await packGhostDir(dir);
      if (!changed.ok) throw new Error(changed.message);
      expect(changed.buf).not.toEqual(first.buf);
    } finally {
      vi.useRealTimers();
    }
  });

  it('checks readme files and the package images they reference', async () => {
    const manifest = { ...GOOD_MANIFEST, readme: { en: 'README.md' } };
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(manifest),
      'main.js': '',
      'README.md': '# Demo\n![Search](assets/search.png) ![Remote](https://example.com/x.png)\n',
    });
    expect(await packGhostDir(dir)).toMatchObject({
      ok: false,
      errorCode: 'MANIFEST_INVALID',
      message: expect.stringContaining('assets/search.png'),
    });
    await fs.promises.mkdir(path.join(dir, 'assets'));
    await fs.promises.writeFile(path.join(dir, 'assets/search.png'), Buffer.alloc(GHOST_README_IMAGE_MAX_BYTES + 1));
    expect(await packGhostDir(dir)).toMatchObject({ ok: false, errorCode: 'MANIFEST_INVALID' });
    await fs.promises.writeFile(path.join(dir, 'assets/search.png'), Buffer.from('png'));
    const packed = await packGhostDir(dir);
    expect(packed.ok).toBe(true);
    if (packed.ok) {
      const zip = await JSZip.loadAsync(packed.buf);
      expect(zip.file('README.md')).not.toBeNull();
      expect(zip.file('assets/search.png')).not.toBeNull();
    }
  });
  it('rejects a quoted initialHeight at packaging and import but preserves an approved historical release', async () => {
    const manifest = { ...GOOD_MANIFEST, schemaVersion: 3, slots: undefined, minCindyVersion: PLUGIN_UI_MIN_CINDY_VERSION,
      mcpApps: { ui: { resources: [{ uri: 'ui://form', file: 'form.html', initialHeight: '240' }],
        tools: { do_thing: { resourceUri: 'ui://form' } } } } };
    const files = { 'ghost.json': JSON.stringify(manifest), 'form.html': '<p>Form</p>', 'main.js': '' };
    const dir = await makeSrcDir(files);
    expect(await packGhostDir(dir)).toMatchObject({ ok: false, errorCode: 'MANIFEST_INVALID',
      message: expect.stringContaining('resources[0].initialHeight') });

    const archive = new JSZip();
    for (const [name, contents] of Object.entries(files)) archive.file(name, contents);
    const file = path.join(workDir, 'historical.cindy');
    await fs.promises.writeFile(file, await archive.generateAsync({ type: 'nodebuffer' }));
    const options = { getRootDir: () => path.join(workDir, 'ghosts') };
    const manager = new GhostManager(options);
    const reopened = new GhostManager(options);
    try {
      expect(await manager.install(file)).toMatchObject({ rejection: { code: 'file-invalid' } });
      const historic = await manager.install(file, { manifestSource: 'stored-release', uiCapabilityApproved: true, initiallyEnabled: true });
      if ('rejection' in historic) throw new Error(historic.rejection.reason);
      expect(historic.ghost.approval.state).toBe('approved');
      const [ghost] = reopened.list();
      expect(ghost).toMatchObject({ enabled: true, approval: historic.ghost.approval, uiCapabilityApproved: true });
      expect(getPluginToolUi(ghost.manifest)?.resources).toEqual([{ uri: 'ui://form', file: 'form.html' }]);
    } finally {
      manager.disposeNotificationIndex();
      reopened.disposeNotificationIndex();
    }
  });
  it.each([null, 'xd'])('rejects author-declared namespace %s before v2 normalization', async (namespace) => {
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify({ ...GOOD_MANIFEST, namespace }),
      'main.js': 'export default {};',
    });
    await expect(packGhostDir(dir)).resolves.toMatchObject({
      ok: false,
      errorCode: 'MANIFEST_INVALID',
      message: expect.stringContaining('ghost.json 不允许作者声明 namespace'),
    });
  });

  it('rejects a new tokenBroker package without redirectPort but accepts the declared-port shape', async () => {
    const brokerManifest = {
      ...GOOD_MANIFEST,
      slots: ['network'],
      tools: undefined,
      settingsHtml: 'settings.html',
      network: {
        hosts: ['accounts.example.com'],
        secrets: [
          {
            key: 'account',
            label: 'Account',
            source: 'oauth',
            inject: { header: 'Authorization', format: 'Bearer {value}' },
            oauth: {
              authorizeUrl: 'https://accounts.example.com/authorize',
              tokenUrl: 'https://accounts.example.com/token',
              clientId: 'builtin-client-id',
              tokenBroker: 'jira',
            },
          },
        ],
      },
    };
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(brokerManifest),
      'main.js': '// broker plugin',
      'settings.html': '<main>settings</main>',
    });

    await expect(packGhostDir(dir)).resolves.toMatchObject({
      ok: false,
      errorCode: 'MANIFEST_INVALID',
      message: expect.stringContaining('同一项 oauth 中声明 redirectPort'),
    });
    expect(fs.existsSync(path.join(dir, 'demo-1.0.0.cindy'))).toBe(false);

    const secret = brokerManifest.network.secrets[0] as {
      oauth: Record<string, unknown>;
    };
    secret.oauth.redirectPort = 17872;
    await fs.promises.writeFile(path.join(dir, 'ghost.json'), JSON.stringify(brokerManifest));
    await expect(packGhostDir(dir)).resolves.toMatchObject({ ok: true });
  });

  it.skipIf(process.platform === 'win32')(
    'archives real Unix execute bits while stripping special bits',
    async () => {
      const dir = await makeSrcDir({
        'ghost.json': JSON.stringify(GOOD_MANIFEST),
        'main.js': 'export default {};',
        'bin/tool': '#!/bin/sh\necho ok\n',
      });
      await fs.promises.chmod(path.join(dir, 'bin', 'tool'), 0o4755);

      const packed = await packGhostDir(dir);
      expect(packed).toMatchObject({ ok: true });
      if (!packed.ok) return;
      const zip = await JSZip.loadAsync(await fs.promises.readFile(packed.cindyPath));
      expect(Number(zip.files['bin/tool'].unixPermissions) & 0o7777).toBe(0o755);
    },
  );

  it('writes an in-workdir alias output to the canonical source directory', async () => {
    const sourceTarget = path.join(workDir, 'source-target');
    const sourceAlias = path.join(workDir, 'source-alias');
    await fs.promises.mkdir(sourceTarget, { recursive: true });
    await fs.promises.writeFile(
      path.join(sourceTarget, 'ghost.json'),
      JSON.stringify({ ...GOOD_MANIFEST, id: 'inside' }),
    );
    await fs.promises.writeFile(path.join(sourceTarget, 'main.js'), 'export default {}');
    await fs.promises.symlink(
      sourceTarget,
      sourceAlias,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const packed = await packGhostDir(sourceAlias);
    expect(packed).toMatchObject({ ok: true });
    if (!packed.ok) return;
    await expectSameExistingRealPath(
      packed.cindyPath,
      path.join(sourceTarget, 'inside-1.0.0.cindy'),
    );
    await expect(
      fs.promises.access(path.join(sourceTarget, 'inside-1.0.0.cindy')),
    ).resolves.toBeUndefined();
  });

  it('rejects a file replaced by a link after classification', async () => {
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(GOOD_MANIFEST),
      'main.js': 'export default {};',
    });
    const outsideRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-forge-file-race-'));
    const outsideFile = path.join(outsideRoot, 'secret.js');
    await fs.promises.writeFile(outsideFile, 'outside-secret');
    const originalLstat = fs.promises.lstat.bind(fs.promises);
    let swapped = false;
    const lstatSpy = vi
      .spyOn(fs.promises, 'lstat')
      .mockImplementation(async (file: fs.PathLike, options?: fs.StatOptions) => {
        const result = await (
          originalLstat as (
            p: fs.PathLike,
            o?: fs.StatOptions,
          ) => Promise<fs.Stats & fs.BigIntStats>
        )(file, options);
        if (!swapped && path.basename(String(file)) === 'main.js') {
          swapped = true;
          await fs.promises.rm(String(file), { force: true });
          await fs.promises.symlink(
            outsideFile,
            String(file),
            process.platform === 'win32' ? 'file' : undefined,
          );
        }
        return result;
      });
    try {
      const packed = await packGhostDir(dir);
      expect(packed).toMatchObject({ ok: false, errorCode: 'ENTRY_MISSING' });
      await expect(fs.promises.access(path.join(dir, 'demo-1.0.0.cindy'))).rejects.toThrow();
    } finally {
      lstatSpy.mockRestore();
      await fs.promises.rm(outsideRoot, { recursive: true, force: true });
    }
  });

  it('rejects a child directory replaced by a junction before recursion', async () => {
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(GOOD_MANIFEST),
      'main.js': 'export default {};',
      'assets/readme.txt': 'inside',
    });
    const outsideRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-forge-dir-race-'));
    const outsideDir = path.join(outsideRoot, 'assets');
    await fs.promises.mkdir(outsideDir, { recursive: true });
    await fs.promises.writeFile(path.join(outsideDir, 'secret.txt'), 'outside-secret');
    const assetsDir = path.join(dir, 'assets');
    const originalLstat = fs.promises.lstat.bind(fs.promises);
    let swapped = false;
    const lstatSpy = vi
      .spyOn(fs.promises, 'lstat')
      .mockImplementation(async (file: fs.PathLike, options?: fs.StatOptions) => {
        const result = await (
          originalLstat as (
            p: fs.PathLike,
            o?: fs.StatOptions,
          ) => Promise<fs.Stats & fs.BigIntStats>
        )(file, options);
        if (!swapped && path.resolve(String(file)) === path.resolve(assetsDir)) {
          swapped = true;
          await fs.promises.rm(assetsDir, { recursive: true, force: true });
          await fs.promises.symlink(
            outsideDir,
            assetsDir,
            process.platform === 'win32' ? 'junction' : 'dir',
          );
        }
        return result;
      });
    try {
      const packed = await packGhostDir(dir);
      expect(packed).toMatchObject({ ok: false, errorCode: 'SOURCE_OUTSIDE_WORKDIR' });
      await expect(fs.promises.access(path.join(dir, 'demo-1.0.0.cindy'))).rejects.toThrow();
    } finally {
      lstatSpy.mockRestore();
      await fs.promises.rm(outsideRoot, { recursive: true, force: true });
    }
  });

  it('requires the source to stay inside the current session workdir', async () => {
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(GOOD_MANIFEST),
      'main.js': 'export default {}',
    });
    await expect(packGhostDirRaw(dir)).resolves.toMatchObject({
      ok: false,
      errorCode: 'SOURCE_OUTSIDE_WORKDIR',
    });
    await expect(
      packGhostDirRaw(dir, { sessionWorkdir: path.join(workDir, 'missing-workdir') }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'SOURCE_OUTSIDE_WORKDIR',
    });

    const outsideRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-forge-outside-'));
    try {
      const outsideDir = path.join(outsideRoot, 'src');
      await fs.promises.cp(dir, outsideDir, { recursive: true });
      await expect(packGhostDirRaw(outsideDir, { sessionWorkdir: workDir })).resolves.toMatchObject(
        {
          ok: false,
          errorCode: 'SOURCE_OUTSIDE_WORKDIR',
        },
      );

      const alias = path.join(workDir, 'outside-alias');
      await fs.promises.symlink(outsideDir, alias, 'junction');
      await expect(packGhostDirRaw(alias, { sessionWorkdir: workDir })).resolves.toMatchObject({
        ok: false,
        errorCode: 'SOURCE_OUTSIDE_WORKDIR',
      });
    } finally {
      await fs.promises.rm(outsideRoot, { recursive: true, force: true });
    }
  });

  it('packs a host-authorized source outside the session workdir', async () => {
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(GOOD_MANIFEST),
      'main.js': 'export default {}',
    });
    const outsideRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-forge-granted-'));
    try {
      const outsideDir = path.join(outsideRoot, 'src');
      await fs.promises.cp(dir, outsideDir, { recursive: true });
      const packed = await packGhostDirRaw(outsideDir, {
        sessionWorkdir: workDir,
        ...(await hostAuthorizedOutside(outsideDir)),
      });
      expect(packed).toMatchObject({ ok: true });
      if (!packed.ok) return;
      await expect(fs.promises.access(path.join(outsideDir, 'demo-1.0.0.cindy'))).resolves.toBeUndefined();

      await expect(packGhostDirRaw(outsideDir, {
        sessionWorkdir: workDir,
        allowOutsideWorkdir: true,
      })).resolves.toMatchObject({ ok: false, errorCode: 'SOURCE_OUTSIDE_WORKDIR' });
      await expect(packGhostDirRaw(outsideDir, {
        sessionWorkdir: workDir,
        allowOutsideWorkdir: true,
        authorizedDir: path.join(outsideRoot, 'other-src'),
        isCurrent: () => true,
      })).resolves.toMatchObject({ ok: false, errorCode: 'SOURCE_OUTSIDE_WORKDIR' });
    } finally {
      await fs.promises.rm(outsideRoot, { recursive: true, force: true });
    }
  });

  it('still rejects Host-managed roots after outside-workdir authorization', async () => {
    const managedRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-forge-managed-'));
    try {
      const installedDir = path.join(managedRoot, 'demo');
      await fs.promises.mkdir(installedDir, { recursive: true });
      await fs.promises.writeFile(
        path.join(installedDir, 'ghost.json'),
        JSON.stringify(GOOD_MANIFEST),
      );
      await fs.promises.writeFile(path.join(installedDir, 'main.js'), '// installed');
      await expect(
        packGhostDirRaw(installedDir, {
          sessionWorkdir: workDir,
          forbiddenRootDirs: [managedRoot],
          ...(await hostAuthorizedOutside(installedDir)),
        }),
      ).resolves.toMatchObject({
        ok: false,
        errorCode: 'SOURCE_IS_INSTALLED_PLUGIN',
      });
    } finally {
      await fs.promises.rm(managedRoot, { recursive: true, force: true });
    }
  });

  it.each([0, 1])('does not write an in-workdir package after live Plan authority expires at check %s', async (remainingChecks) => {
    const dir = await makeSrcDir({ 'ghost.json': JSON.stringify(GOOD_MANIFEST), 'main.js': 'export default {}' });
    let remaining = remainingChecks;
    expect(await packGhostDirRaw(dir, { sessionWorkdir: workDir, isCurrent: () => remaining-- > 0 }))
      .toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(fs.existsSync(path.join(dir, 'demo-1.0.0.cindy'))).toBe(false);
  });

  it.each([0, 1])('does not scaffold inside workdir after live Plan authority expires at check %s', async (remainingChecks) => {
    const dir = path.join(workDir, 'plan-blocked-plugin');
    const writeScaffold = vi.fn(testScaffoldWriter);
    let remaining = remainingChecks;
    expect(await scaffoldGhostDirRaw({ dir, template: 'plain', id: 'plan-blocked-plugin', name: 'Plan test', minCindyVersion: '1.2.3' },
      { sessionWorkdir: workDir, isCurrent: () => remaining-- > 0, writeScaffold }))
      .toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(writeScaffold).not.toHaveBeenCalled();
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('does not write a package after the outside grant expires', async () => {
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(GOOD_MANIFEST),
      'main.js': 'export default {}',
    });
    const outsideRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-forge-stale-grant-'));
    try {
      const outsideDir = path.join(outsideRoot, 'src');
      await fs.promises.cp(dir, outsideDir, { recursive: true });
      await expect(packGhostDirRaw(outsideDir, {
        sessionWorkdir: workDir,
        ...(await hostAuthorizedOutside(outsideDir, () => false)),
      })).resolves.toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
      expect(fs.existsSync(path.join(outsideDir, 'demo-1.0.0.cindy'))).toBe(false);

      let remaining = 1;
      await expect(packGhostDirRaw(outsideDir, {
        sessionWorkdir: workDir,
        ...(await hostAuthorizedOutside(outsideDir, () => remaining-- > 0)),
      })).resolves.toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
      expect(fs.existsSync(path.join(outsideDir, 'demo-1.0.0.cindy'))).toBe(false);
    } finally {
      await fs.promises.rm(outsideRoot, { recursive: true, force: true });
    }
  });

  it('rejects Host-managed roots, descendants, case aliases, and junction aliases', async () => {
    const managedRoot = path.join(workDir, 'managed');
    const installedDir = path.join(managedRoot, 'demo');
    await fs.promises.mkdir(installedDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(installedDir, 'ghost.json'),
      JSON.stringify(GOOD_MANIFEST),
    );
    await fs.promises.writeFile(path.join(installedDir, 'main.js'), '// installed');

    await expect(
      packGhostDir(managedRoot, { forbiddenRootDirs: [managedRoot] }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'SOURCE_IS_INSTALLED_PLUGIN',
    });
    await expect(
      packGhostDir(installedDir, { forbiddenRootDirs: [managedRoot] }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'SOURCE_IS_INSTALLED_PLUGIN',
    });

    if (process.platform === 'win32') {
      await expect(
        packGhostDir(installedDir.toUpperCase(), {
          forbiddenRootDirs: [managedRoot.toLowerCase()],
        }),
      ).resolves.toMatchObject({
        ok: false,
        errorCode: 'SOURCE_IS_INSTALLED_PLUGIN',
      });
    }

    const alias = path.join(workDir, 'installed-alias');
    try {
      await fs.promises.symlink(
        installedDir,
        alias,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } catch {
      return;
    }
    await expect(packGhostDir(alias, { forbiddenRootDirs: [managedRoot] })).resolves.toMatchObject({
      ok: false,
      errorCode: 'SOURCE_IS_INSTALLED_PLUGIN',
    });
  });

  it('rejects a source directory that contains a Host-managed root', async () => {
    const ownerData = path.join(workDir, 'owner-data');
    const managedRoot = path.join(ownerData, 'cindy-brain');
    await fs.promises.mkdir(managedRoot, { recursive: true });
    await fs.promises.writeFile(
      path.join(managedRoot, 'receipt.json'),
      JSON.stringify({ secret: 'approved state' }),
    );
    await fs.promises.writeFile(path.join(ownerData, 'ghost.json'), JSON.stringify(GOOD_MANIFEST));
    await fs.promises.writeFile(path.join(ownerData, 'main.js'), '// authoring source');

    await expect(
      packGhostDir(ownerData, { forbiddenRootDirs: [managedRoot] }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'SOURCE_IS_INSTALLED_PLUGIN',
    });
  });

  it('does not follow a link inside the source dir into a Host-managed root', async () => {
    const managedRoot = path.join(workDir, 'managed');
    await fs.promises.mkdir(managedRoot, { recursive: true });
    await fs.promises.writeFile(
      path.join(managedRoot, 'receipt.json'),
      JSON.stringify({ secret: 'approved state' }),
    );
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(GOOD_MANIFEST),
      'main.js': '// authoring source',
    });
    try {
      await fs.promises.symlink(
        managedRoot,
        path.join(dir, 'state'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } catch {
      return;
    }

    const result = await packGhostDir(dir, { forbiddenRootDirs: [managedRoot] });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const JSZip = (await import('jszip')).default;
    const zip = await JSZip.loadAsync(await fs.promises.readFile(result.cindyPath));
    expect(Object.keys(zip.files).sort()).toEqual(['ghost.json', 'main.js']);
  });

  it('rejects a declared file that is a link instead of packing a package without it', async () => {
    const dir = await makeSrcDir({ 'ghost.json': JSON.stringify(GOOD_MANIFEST) });
    const realEntry = path.join(workDir, 'real-main.js');
    await fs.promises.writeFile(realEntry, '// outside');
    try {
      await fs.promises.symlink(realEntry, path.join(dir, 'main.js'), 'file');
    } catch {
      return;
    }

    await expect(packGhostDir(dir)).resolves.toMatchObject({
      ok: false,
      errorCode: 'ENTRY_MISSING',
    });
  });

  it('packs the clean navigation icon and reports changes without rewriting the source', async () => {
    const manifest = { ...GOOD_MANIFEST, slots: ['tool', 'main-view'], minCindyVersion: '0.1.92',
      mainView: { html: 'view.html', navIcon: 'nav.svg' } };
    const svg = '<svg width="8" height="8"><metadata>export</metadata><circle r="4" fill="#181818"/></svg>';
    const dir = await makeSrcDir({ 'ghost.json': JSON.stringify(manifest), 'main.js': '', 'view.html': '', 'nav.svg': svg });
    const packed = await packGhostDir(dir);
    if (!packed.ok) throw new Error(packed.message);
    const zip = await JSZip.loadAsync(packed.buf);
    expect(await zip.file('nav.svg')!.async('text')).toContain('viewBox="0 0 8 8"');
    expect(packed.navIcon?.changes).toContain('已移除 metadata');
    expect(packed.navIcon?.warnings.map(w => w.message).join(' ')).toContain('1.00:1');
    expect(await fs.promises.readFile(path.join(dir, 'nav.svg'), 'utf8')).toBe(svg);
    await fs.promises.writeFile(path.join(dir, 'nav.svg'), '<svg/>');
    expect(await packGhostDir(dir)).toMatchObject({ ok: false, message: expect.stringContaining('nav.svg') });
    for (const minCindyVersion of [undefined, '0.1.91']) {
      await fs.promises.writeFile(path.join(dir, 'ghost.json'), JSON.stringify({ ...manifest, minCindyVersion }));
      expect(await packGhostDir(dir)).toMatchObject({ ok: false, message: expect.stringContaining('minCindyVersion 为 0.1.92') });
    }
    for (const navIcon of [1, '../x.svg', 'photo.png']) {
      await fs.promises.writeFile(path.join(dir, 'ghost.json'), JSON.stringify({ ...manifest, mainView: { ...manifest.mainView, navIcon } }));
      expect(await packGhostDir(dir)).toMatchObject({ ok: false, message: expect.stringContaining('mainView.navIcon') });
    }
  });

  it('requires and packs the declared main-view HTML entry', async () => {
    const manifest = {
      ...GOOD_MANIFEST,
      minCindyVersion: '1.2.3',
      slots: ['tool', 'main-view'],
      mainView: { title: 'Workspace', html: 'ui/main-view.html' },
    };
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(manifest),
      'main.js': '// authoring source',
    });

    await expect(packGhostDir(dir)).resolves.toMatchObject({
      ok: false,
      errorCode: 'ENTRY_MISSING',
    });

    await fs.promises.mkdir(path.join(dir, 'ui'), { recursive: true });
    await fs.promises.writeFile(path.join(dir, 'ui', 'main-view.html'), '<main>workspace</main>');
    const packed = await packGhostDir(dir);
    expect(packed.ok, JSON.stringify(packed)).toBe(true);
    if (!packed.ok) return;
    const zip = await JSZip.loadAsync(await fs.promises.readFile(packed.cindyPath));
    expect(Object.keys(zip.files)).toContain('ui/main-view.html');
  });

  it('rejects a declared file below a linked ancestor instead of omitting it from the package', async () => {
    const manifest = {
      ...GOOD_MANIFEST,
      slots: ['tool', 'panel'],
      panel: { title: 'Linked panel', html: 'linked/panel.html', minWidth: 240 },
    };
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(manifest),
      'main.js': '// authoring source',
    });
    const realPanelDir = path.join(workDir, 'real-panel');
    await fs.promises.mkdir(realPanelDir);
    await fs.promises.writeFile(path.join(realPanelDir, 'panel.html'), '<main>linked</main>');
    try {
      await fs.promises.symlink(realPanelDir, path.join(dir, 'linked'), directoryLinkType);
    } catch {
      return;
    }

    await expect(packGhostDir(dir)).resolves.toMatchObject({
      ok: false,
      errorCode: 'ENTRY_MISSING',
    });
  });

  it('rejects a required path whose casing differs from the collected ZIP entry', async () => {
    const manifest = { ...GOOD_MANIFEST, entry: 'Main.js' };
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(manifest),
      'main.js': '// actual lower-case path',
    });
    const declaredEntry = path.join(dir, 'Main.js');
    const actualEntry = path.join(dir, 'main.js');
    const originalLstat = fs.promises.lstat.bind(fs.promises);
    const lstatSpy = vi
      .spyOn(fs.promises, 'lstat')
      .mockImplementation(async (file: fs.PathLike, options?: fs.StatOptions) => {
        const target =
          path.resolve(String(file)) === path.resolve(declaredEntry) ? actualEntry : file;
        return (
          originalLstat as (
            p: fs.PathLike,
            o?: fs.StatOptions,
          ) => Promise<fs.Stats & fs.BigIntStats>
        )(target, options);
      });
    try {
      await expect(packGhostDir(dir)).resolves.toMatchObject({
        ok: false,
        errorCode: 'ENTRY_MISSING',
      });
    } finally {
      lstatSpy.mockRestore();
    }
  });

  it('rejects a missing extra node entry instead of producing a partially runnable package', async () => {
    const manifest = {
      ...GOOD_MANIFEST,
      slots: ['node'],
      tools: undefined,
      node: {
        entry: 'node/worker.cjs',
        entries: ['node/secondary.cjs'],
        protocol: 'json-rpc-stdio',
      },
    };
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(manifest),
      'main.js': '// browser brain',
      'node/worker.cjs': '// primary worker',
    });

    await expect(packGhostDir(dir)).resolves.toMatchObject({
      ok: false,
      errorCode: 'ENTRY_MISSING',
    });
  });

  it('rejects a missing declared icon when no icon overlay is supplied', async () => {
    const manifest = { ...GOOD_MANIFEST, icon: 'assets/icon.png' };
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(manifest),
      'main.js': '// browser brain',
    });

    await expect(packGhostDir(dir)).resolves.toMatchObject({
      ok: false,
      errorCode: 'ENTRY_MISSING',
    });
  });

  it('allows an independent authoring directory outside managed roots', async () => {
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(GOOD_MANIFEST),
      'main.js': '// authoring source',
    });
    const result = await packGhostDir(dir, {
      forbiddenRootDirs: [path.join(workDir, 'managed')],
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });

  it('happy path:产物落源码目录(id-version.cindy),且能被装入侧 inspect 认可', async () => {
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(GOOD_MANIFEST),
      'main.js': '// brain',
      'assets/readme.txt': 'hi',
    });
    const r = await packGhostDir(dir);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    await expectSameExistingRealPath(r.cindyPath, path.join(dir, 'demo-1.0.0.cindy'));
    expect(r.manifest.id).toBe('demo');

    const manager = new GhostManager({ getRootDir: () => path.join(workDir, 'ghosts') });
    const inspected = await manager.inspect(r.cindyPath);
    expect('manifest' in inspected, JSON.stringify(inspected)).toBe(true);

    await fs.promises.rm(r.cindyPath, { force: true });
  });

  it('把已校验的 manifest 快照直接用于产物，避免校验 A、打包 B', async () => {
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(GOOD_MANIFEST),
      'main.js': 'export default {};',
    });
    const originalReaddir = fs.promises.readdir.bind(fs.promises);
    let mutated = false;
    const readdirSpy = vi
      .spyOn(fs.promises, 'readdir')
      .mockImplementation(async (directory, options) => {
        const entries = await originalReaddir(directory, options as never);
        if (!mutated && path.resolve(String(directory)) === path.resolve(dir)) {
          mutated = true;
          await fs.promises.writeFile(
            path.join(dir, 'ghost.json'),
            JSON.stringify({ ...GOOD_MANIFEST, id: 'bravo', version: '9.0.0' }),
          );
        }
        return entries as never;
      });
    try {
      const packed = await packGhostDir(dir);
      expect(packed).toMatchObject({
        ok: true,
        manifest: {
          schemaVersion: 2,
          id: GOOD_MANIFEST.id,
          version: GOOD_MANIFEST.version,
          tools: GOOD_MANIFEST.tools,
        },
      });
      if (!packed.ok) return;
      expect('slots' in packed.manifest).toBe(false);
      const zip = await JSZip.loadAsync(await fs.promises.readFile(packed.cindyPath));
      const manifest = await zip.file('ghost.json')?.async('string');
      expect(manifest).toContain('"id":"demo"');
      expect(manifest).not.toContain('"id":"bravo"');
    } finally {
      readdirSpy.mockRestore();
    }
  });

  it('iconPng 仅覆盖包内图标与清单快照，不改写插件源码', async () => {
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(GOOD_MANIFEST),
      'main.js': '// brain',
    });
    const iconPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );

    const packed = await packGhostDir(dir, { iconPng });
    expect(packed.ok, JSON.stringify(packed)).toBe(true);
    if (!packed.ok) return;
    const zip = await JSZip.loadAsync(await fs.promises.readFile(packed.cindyPath));
    expect(JSON.parse(await zip.file('ghost.json')!.async('string'))).toMatchObject({
      icon: 'assets/icon.png',
    });
    expect(await zip.file('assets/icon.png')!.async('nodebuffer')).toEqual(iconPng);

    expect(
      JSON.parse(await fs.promises.readFile(path.join(dir, 'ghost.json'), 'utf8')),
    ).not.toHaveProperty('icon');
    await expect(fs.promises.stat(path.join(dir, 'assets/icon.png'))).rejects.toMatchObject({
      code: 'ENOENT',
    });

    const manager = new GhostManager({ getRootDir: () => path.join(workDir, 'ghosts') });
    const inspected = await manager.inspect(packed.cindyPath);
    expect('manifest' in inspected, JSON.stringify(inspected)).toBe(true);
  });

  it('iconPng 超过跨端 180 KiB 上限时在打包期拒绝', async () => {
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(GOOD_MANIFEST),
      'main.js': '// brain',
    });

    await expect(
      packGhostDir(dir, { iconPng: Buffer.alloc(180 * 1024 + 1) }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'TOO_LARGE',
    });
  });

  it('源码声明的 manifest.icon 超过 180 KiB 或为空时在打包期拒绝，<= 180 KiB 放行', async () => {
    const manifestWithIcon = { ...GOOD_MANIFEST, icon: 'assets/icon.png' };
    const oversizeDir = await makeSrcDir({
      'ghost.json': JSON.stringify(manifestWithIcon),
      'main.js': '// brain',
    });
    await fs.promises.mkdir(path.join(oversizeDir, 'assets'), { recursive: true });
    await fs.promises.writeFile(
      path.join(oversizeDir, 'assets/icon.png'),
      Buffer.alloc(180 * 1024 + 1, 0x89),
    );
    await expect(packGhostDir(oversizeDir)).resolves.toMatchObject({
      ok: false,
      errorCode: 'TOO_LARGE',
      message: expect.stringContaining('180 KiB'),
    });

    await fs.promises.writeFile(path.join(oversizeDir, 'assets/icon.png'), Buffer.alloc(0));
    await expect(packGhostDir(oversizeDir)).resolves.toMatchObject({
      ok: false,
      errorCode: 'MANIFEST_INVALID',
    });

    await fs.promises.writeFile(
      path.join(oversizeDir, 'assets/icon.png'),
      Buffer.alloc(180 * 1024, 0x89),
    );
    await expect(packGhostDir(oversizeDir)).resolves.toMatchObject({ ok: true });
  });

  it('已签名源码使用 iconPng 时拒绝 overlay，避免生成验签必失败的包', async () => {
    const originalIcon = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    const manifest = { ...GOOD_MANIFEST, icon: 'assets/icon.png' };
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(manifest),
      'main.js': '// brain',
    });
    await fs.promises.mkdir(path.join(dir, 'assets'), { recursive: true });
    await fs.promises.writeFile(path.join(dir, 'assets/icon.png'), originalIcon);

    const sourceZip = new JSZip();
    sourceZip.file('ghost.json', JSON.stringify(manifest));
    sourceZip.file('main.js', '// brain');
    sourceZip.file('assets/icon.png', originalIcon);
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    const signed = await signGhostPackage(await sourceZip.generateAsync({ type: 'nodebuffer' }), {
      publisherName: 'Forge Test Publisher',
      privateKey,
    });
    const signedZip = await JSZip.loadAsync(signed);
    const signatureBytes = await signedZip.file(GHOST_SIGNATURE_FILE)!.async('nodebuffer');
    await fs.promises.writeFile(path.join(dir, GHOST_SIGNATURE_FILE), signatureBytes);

    await expect(packGhostDir(dir, { iconPng: Buffer.from('replacement') })).resolves.toMatchObject(
      {
        ok: false,
        errorCode: 'MANIFEST_INVALID',
        message: expect.stringContaining('已签名插件不能使用 AI 图标覆盖'),
      },
    );

    const fallback = await packGhostDir(dir);
    expect(fallback.ok, JSON.stringify(fallback)).toBe(true);
    if (!fallback.ok) return;
    const fallbackZip = await JSZip.loadAsync(await fs.promises.readFile(fallback.cindyPath));
    expect(await fallbackZip.file('assets/icon.png')!.async('nodebuffer')).toEqual(originalIcon);
    expect(await fallbackZip.file(GHOST_SIGNATURE_FILE)!.async('nodebuffer')).toEqual(
      signatureBytes,
    );

    const manager = new GhostManager({ getRootDir: () => path.join(workDir, 'ghosts') });
    expect(await manager.inspect(fallback.cindyPath)).toMatchObject({
      trust: { publisherSigned: true },
    });
  });

  it('已签名源码保留 navIcon 原字节，打出的包仍能通过验签', async () => {
    const manifest = { ...GOOD_MANIFEST, slots: ['tool', 'main-view'], minCindyVersion: '0.1.92',
      mainView: { html: 'view.html', navIcon: 'nav.svg' } };
    const svg = '<svg width="8" height="8"><metadata>export</metadata><circle r="4" fill="#808080"/></svg>';
    const files = { 'ghost.json': JSON.stringify(manifest), 'main.js': '', 'view.html': '', 'nav.svg': svg };
    const dir = await makeSrcDir(files);
    const sourceZip = new JSZip();
    for (const [rel, body] of Object.entries(files)) sourceZip.file(rel, body);
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    const signed = await signGhostPackage(await sourceZip.generateAsync({ type: 'nodebuffer' }), {
      publisherName: 'Forge Test Publisher',
      privateKey,
    });
    const signatureBytes = await (await JSZip.loadAsync(signed)).file(GHOST_SIGNATURE_FILE)!.async('nodebuffer');
    await fs.promises.writeFile(path.join(dir, GHOST_SIGNATURE_FILE), signatureBytes);

    const packed = await packGhostDir(dir);
    if (!packed.ok) throw new Error(packed.message);
    expect(packed.navIcon?.changes).toEqual(expect.arrayContaining(['已移除 metadata', '插件已签名，包里保留原文件，安装后会自动清洗再显示']));
    const zip = await JSZip.loadAsync(packed.buf);
    expect(await zip.file('nav.svg')!.async('text')).toBe(svg);
    const manager = new GhostManager({ getRootDir: () => path.join(workDir, 'ghosts') });
    expect(await manager.inspect(packed.cindyPath)).toMatchObject({ trust: { publisherSigned: true } });
  });

  it('无效清单传 iconPng 仍返回 MANIFEST_INVALID，不被 overlay 改造成其它形状', async () => {
    const dir = await makeSrcDir({
      'ghost.json': 'null',
      'main.js': '// brain',
    });

    await expect(packGhostDir(dir, { iconPng: Buffer.from('png') })).resolves.toMatchObject({
      ok: false,
      errorCode: 'MANIFEST_INVALID',
    });
  });

  it('icon overlay 后清单超过安装器上限时在打包期拒绝', async () => {
    const emptyExtraBytes = Buffer.byteLength(
      `${JSON.stringify({ ...GOOD_MANIFEST, extra: '' })}\n`,
      'utf8',
    );
    const manifest = {
      ...GOOD_MANIFEST,
      extra: 'x'.repeat(GHOST_INSTALL_MANIFEST_MAX_BYTES - emptyExtraBytes - 4),
    };
    const originalBytes = Buffer.byteLength(`${JSON.stringify(manifest)}\n`, 'utf8');
    expect(originalBytes).toBeLessThanOrEqual(GHOST_INSTALL_MANIFEST_MAX_BYTES);
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(manifest),
      'main.js': '// brain',
    });

    await expect(packGhostDir(dir, { iconPng: Buffer.from('png') })).resolves.toMatchObject({
      ok: false,
      errorCode: 'MANIFEST_INVALID',
      message: expect.stringContaining('合成后超过安装器'),
    });
  });

  it('assets/icon.png 已被目录占用时拒绝 icon overlay', async () => {
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(GOOD_MANIFEST),
      'main.js': '// brain',
    });
    await fs.promises.mkdir(path.join(dir, 'assets/icon.png'), { recursive: true });

    await expect(packGhostDir(dir, { iconPng: Buffer.from('png') })).resolves.toMatchObject({
      ok: false,
      errorCode: 'MANIFEST_INVALID',
      message: expect.stringContaining('目标路径已被源码目录占用'),
    });
  });

  it('assets/icon.png 子路径已被目录占用时拒绝 icon overlay', async () => {
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(GOOD_MANIFEST),
      'main.js': '// brain',
      'assets/icon.png/child.txt': 'occupied',
    });

    await expect(packGhostDir(dir, { iconPng: Buffer.from('png') })).resolves.toMatchObject({
      ok: false,
      errorCode: 'MANIFEST_INVALID',
      message: expect.stringContaining('目标路径已被源码目录占用'),
    });
  });

  it('打包进 zip 的 ghost.json 是校验时的快照,并发改写不生效(防 TOCTOU)', async () => {
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(GOOD_MANIFEST),
      'main.js': '// brain',
    });
    const tampered = JSON.stringify({
      ...GOOD_MANIFEST,
      slots: ['tool', 'network'],
      network: { allow: ['x.test'] },
    });
    const realRead = fs.promises.readFile;
    let ghostReads = 0;
    const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation(((
      target: unknown,
      ...rest: unknown[]
    ) => {
      if (String(target).endsWith('ghost.json')) {
        ghostReads += 1;
        if (ghostReads > 1) return Promise.resolve(Buffer.from(tampered));
      }
      return (realRead as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.promises.readFile);
    try {
      const r = await packGhostDir(dir);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!r.ok) return;
      const zip = await JSZip.loadAsync(await realRead(r.cindyPath));
      const packedManifest = JSON.parse(await zip.file('ghost.json')!.async('string'));
      expect(packedManifest.slots).toEqual(GOOD_MANIFEST.slots);
      expect(packedManifest).not.toHaveProperty('network');
      await fs.promises.rm(r.cindyPath, { force: true });
    } finally {
      spy.mockRestore();
    }
  });

  it.skipIf(!canSymlink)(
    'ghost.json 为符号链接 → MANIFEST_INVALID(与市场发现/安装同一把闸)',
    async () => {
      const outside = path.join(workDir, 'outside-ghost.json');
      await fs.promises.writeFile(outside, JSON.stringify(GOOD_MANIFEST));
      const linked = path.join(workDir, 'src-linked');
      await fs.promises.mkdir(linked, { recursive: true });
      await fs.promises.symlink(outside, path.join(linked, 'ghost.json'));
      await fs.promises.writeFile(path.join(linked, 'main.js'), '// brain');
      expect(await packGhostDir(linked)).toMatchObject({
        ok: false,
        errorCode: 'MANIFEST_INVALID',
      });
    },
  );

  it('ghost.json 超限 → MANIFEST_INVALID(与市场发现/安装同一把闸)', async () => {
    const big = path.join(workDir, 'src-big');
    await fs.promises.mkdir(big, { recursive: true });
    await fs.promises.writeFile(
      path.join(big, 'ghost.json'),
      JSON.stringify(GOOD_MANIFEST) + ' '.repeat(600 * 1024),
    );
    await fs.promises.writeFile(path.join(big, 'main.js'), '// brain');
    const r = await packGhostDir(big);
    expect(r).toMatchObject({ ok: false, errorCode: 'MANIFEST_INVALID' });
    if (!r.ok) expect(r.message).toContain('不是普通文件或超过');
  });

  it('zip 阶段逐文件走剩余预算限量闸:walk 之后被撑大的文件结构化拒绝', async () => {
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(GOOD_MANIFEST),
      'main.js': '// brain',
    });
    await fs.promises.writeFile(path.join(dir, 'blob.bin'), Buffer.alloc(33 * 1024 * 1024));
    const realStat = fs.promises.stat;
    const spy = vi.spyOn(fs.promises, 'stat').mockImplementation((async (
      target: Parameters<typeof fs.promises.stat>[0],
      ...rest: unknown[]
    ) => {
      const st = await (realStat as (...a: unknown[]) => Promise<fs.Stats>)(target, ...rest);
      if (String(target).endsWith('blob.bin')) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { size: 10 });
      }
      return st;
    }) as typeof fs.promises.stat);
    try {
      const r = await packGhostDir(dir);
      expect(r).toMatchObject({ ok: false, errorCode: 'TOO_LARGE' });
      if (!r.ok) expect(r.message).toContain('打包期间被并发改动或超出剩余体积预算');
    } finally {
      spy.mockRestore();
    }
  });

  it('打包器不自我参照:realpath 与调用方给定的规范根不一致 → 拒绝', async () => {
    const outside = await makeSrcDir({
      'ghost.json': JSON.stringify(GOOD_MANIFEST),
      'main.js': '// outside payload',
      'secret.txt': 'EXFILTRATED',
    });
    const staged = path.join(workDir, 'staged');
    await fs.promises.mkdir(staged, { recursive: true });
    const pluginDir = path.join(staged, 'alpha');
    await fs.promises.mkdir(pluginDir, { recursive: true });
    await fs.promises.writeFile(path.join(pluginDir, 'ghost.json'), JSON.stringify(GOOD_MANIFEST));
    await fs.promises.writeFile(path.join(pluginDir, 'main.js'), '// brain');
    const expectedRealDir = await fs.promises.realpath(pluginDir);
    await fs.promises.rm(pluginDir, { recursive: true, force: true });
    await fs.promises.symlink(await fs.promises.realpath(outside), pluginDir, directoryLinkType);

    const dest = path.join(workDir, 'out.cindy');
    const r = await packGhostDirToFile(pluginDir, dest, expectedRealDir);
    expect(r).toMatchObject({ ok: false, errorCode: 'MANIFEST_INVALID' });
    if (!r.ok) expect(r.message).toContain('打包前被替换');
    expect(fs.existsSync(dest)).toBe(false);
  });

  it('规范根一致时正常打包(锚点校验不误伤)', async () => {
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(GOOD_MANIFEST),
      'main.js': '// brain',
    });
    const dest = path.join(workDir, 'ok.cindy');
    const realDir = await fs.promises.realpath(dir);
    const r = await packGhostDirToFile(realDir, dest, realDir);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(fs.existsSync(dest)).toBe(true);
  });

  it('结构守卫:forge.ts 与 ghostLocaleFiles.ts 不允许出现按路径的 readFile', async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    for (const rel of ['../forge.ts', '../ghostLocaleFiles.ts']) {
      const source = await fs.promises.readFile(path.join(here, rel), 'utf8');
      expect(source, rel).not.toMatch(/fs\.promises\.readFile\(/);
      expect(source, rel).not.toMatch(/readFileSync\(/);
      expect(source, rel).toMatch(/readBoundedFileNoFollow/);
    }
  });

  it('打包跳过开发残留:.git / node_modules / 隐藏文件 / 旧 .cindy 不进包', async () => {
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(GOOD_MANIFEST),
      'main.js': '// brain',
      '.git/HEAD': 'ref',
      '.DS_Store': 'junk',
      'node_modules/x/package.json': '{}',
      'old.cindy': 'stale zip',
    });
    const r = await packGhostDir(dir);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const JSZip = (await import('jszip')).default;
    const zip = await JSZip.loadAsync(await fs.promises.readFile(r.cindyPath));
    const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir);
    expect(names.sort()).toEqual(['ghost.json', 'main.js']);
    await fs.promises.rm(r.cindyPath, { force: true });
  });

  it('Node 插件把预打包 worker 带进 .cindy，装入侧能核对入口在场', async () => {
    const manifest = {
      ...GOOD_MANIFEST,
      slots: ['node'],
      tools: undefined,
      node: { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio' },
    };
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(manifest),
      'main.js': '// browser brain',
      'node/worker.cjs': '// bundled node worker',
    });
    const packed = await packGhostDir(dir);
    expect(packed.ok, JSON.stringify(packed)).toBe(true);
    if (!packed.ok) return;
    const manager = new GhostManager({ getRootDir: () => path.join(workDir, 'ghosts') });
    expect(await manager.inspect(packed.cindyPath)).toMatchObject({
      manifest: { node: { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio' } },
    });
  });

  it('打包期校验 locale 文件存在、合法且完整，产物可按宿主语言 inspect', async () => {
    const manifest = {
      ...GOOD_MANIFEST,
      description: 'Base description',
      locales: {
        en: 'locales/en.json',
        ja: 'locales/ja.json',
      },
    };
    const locale = (name: string, description: string, tool: string) =>
      JSON.stringify({
        name,
        description,
        tools: { do_thing: { description: tool } },
      });
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(manifest),
      'main.js': '// brain',
      'locales/en.json': locale('Demo', 'English description', 'English tool'),
      'locales/ja.json': locale('デモ', '日本語の説明', '日本語のツール'),
    });
    const packed = await packGhostDir(dir);
    expect(packed.ok, JSON.stringify(packed)).toBe(true);
    if (!packed.ok) return;
    const manager = new GhostManager({
      getRootDir: () => path.join(workDir, 'ghosts'),
      getLocale: () => 'ja',
    });
    expect(await manager.inspect(packed.cindyPath)).toMatchObject({
      manifest: {
        name: 'デモ',
        description: '日本語の説明',
        resolvedLocale: 'ja',
        tools: [{ name: 'do_thing', description: '日本語のツール' }],
      },
    });
  });

  it('Forge 在 locale 缺文件、坏 JSON 或翻译错位时直接拒绝;部分翻译可打包', async () => {
    const manifest = {
      ...GOOD_MANIFEST,
      locales: { en: 'locales/en.json' },
    };
    const missing = await makeSrcDir({
      'ghost.json': JSON.stringify(manifest),
      'main.js': '// brain',
    });
    expect(await packGhostDir(missing)).toMatchObject({
      ok: false,
      errorCode: 'MANIFEST_INVALID',
    });

    await fs.promises.mkdir(path.join(missing, 'locales'), { recursive: true });
    await fs.promises.writeFile(path.join(missing, 'locales', 'en.json'), '{ nope');
    expect(await packGhostDir(missing)).toMatchObject({
      ok: false,
      errorCode: 'MANIFEST_INVALID',
    });

    await fs.promises.writeFile(
      path.join(missing, 'locales', 'en.json'),
      JSON.stringify({ name: 'Demo', tools: { nope: { description: 'x' } } }),
    );
    expect(await packGhostDir(missing)).toMatchObject({
      ok: false,
      errorCode: 'MANIFEST_INVALID',
    });

    await fs.promises.writeFile(
      path.join(missing, 'locales', 'en.json'),
      JSON.stringify({ name: 'Demo' }),
    );
    const partialPacked = await packGhostDir(missing);
    expect(partialPacked.ok, JSON.stringify(partialPacked)).toBe(true);

    await fs.promises.rm(path.join(missing, 'locales'), { recursive: true, force: true });
    await fs.promises.mkdir(path.join(missing, 'Locales'), { recursive: true });
    await fs.promises.writeFile(
      path.join(missing, 'Locales', 'EN.json'),
      JSON.stringify({
        name: 'Demo',
        tools: { do_thing: { description: 'English tool' } },
      }),
    );
    expect(await packGhostDir(missing)).toMatchObject({
      ok: false,
      errorCode: 'MANIFEST_INVALID',
      message: expect.stringContaining('大小写不一致'),
    });
  });

  it('目录不存在 / 清单坏 / 声明的入口文件缺失 → 结构化拒绝', async () => {
    expect((await packGhostDir(path.join(workDir, 'nope'))).ok).toBe(false);

    const badManifest = await makeSrcDir({ 'ghost.json': '{not json' });
    const r1 = await packGhostDir(badManifest);
    expect(r1).toMatchObject({ ok: false, errorCode: 'MANIFEST_INVALID' });

    const missingEntry = path.join(workDir, 'src2');
    await fs.promises.mkdir(missingEntry, { recursive: true });
    await fs.promises.writeFile(
      path.join(missingEntry, 'ghost.json'),
      JSON.stringify(GOOD_MANIFEST),
    );
    const r2 = await packGhostDir(missingEntry);
    expect(r2).toMatchObject({ ok: false, errorCode: 'ENTRY_MISSING' });

    const missingNodeDir = path.join(workDir, 'src3');
    await fs.promises.mkdir(missingNodeDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(missingNodeDir, 'ghost.json'),
      JSON.stringify({
        ...GOOD_MANIFEST,
        slots: ['node'],
        tools: undefined,
        node: { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio' },
      }),
    );
    await fs.promises.writeFile(path.join(missingNodeDir, 'main.js'), '// browser brain');
    expect(await packGhostDir(missingNodeDir)).toMatchObject({
      ok: false,
      errorCode: 'ENTRY_MISSING',
    });
  });

  it('形态收敛:老声明型清单(v1 / kind: declaration)打包被拒', async () => {
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify({
        schemaVersion: 1,
        id: 'legacy',
        name: '老声明型',
        version: '1.0.0',
        kind: 'declaration',
        panel: { title: '静态面板', body: '一段文字' },
      }),
    });
    const r = await packGhostDir(dir);
    expect(r).toMatchObject({ ok: false, errorCode: 'MANIFEST_INVALID' });

    const dir2 = await makeSrcDir({
      'ghost.json': JSON.stringify({ ...GOOD_MANIFEST, kind: 'declaration' }),
      'main.js': '// brain',
    });
    const r2 = await packGhostDir(dir2);
    expect(r2).toMatchObject({ ok: false, errorCode: 'MANIFEST_INVALID' });
    if (r2.ok) return;
    expect(r2.message).toContain('chip');
  });

  it('嵌套路径不产生目录 entry:ZIP 条目数与文件数一致', async () => {
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(GOOD_MANIFEST),
      'main.js': '// brain',
      'a/b/c.txt': 'deep one',
      'a/b/d.txt': 'deep two',
    });
    const r = await packGhostDir(dir);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const zip = await JSZip.loadAsync(await fs.promises.readFile(r.cindyPath));
    const allEntries = Object.keys(zip.files).sort();
    expect(allEntries).toEqual(['a/b/c.txt', 'a/b/d.txt', 'ghost.json', 'main.js']);
    expect(allEntries.filter((name) => zip.files[name].dir)).toEqual([]);
    await fs.promises.rm(r.cindyPath, { force: true });
  });

  it('装入侧目录仍然建得出来:去掉目录 entry 不影响解包', async () => {
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(GOOD_MANIFEST),
      'main.js': '// brain',
      'nested/deep/file.txt': 'payload',
    });
    const r = await packGhostDir(dir);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const manager = new GhostManager({ getRootDir: () => path.join(workDir, 'ghosts') });
    const inspected = await manager.inspect(r.cindyPath);
    expect('manifest' in inspected, JSON.stringify(inspected)).toBe(true);
    await fs.promises.rm(r.cindyPath, { force: true });
  });
});

describe('打包上限与协议常量', () => {
  it('装入侧 node 档三个上限与成员上传协议常量一致', () => {
    expect(MAX_NODE_CINDY_FILE_BYTES).toBe(PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES);
    expect(MAX_NODE_UNCOMPRESSED_BYTES).toBe(PLUGIN_MEMBER_UPLOAD_MAX_UNCOMPRESSED_BYTES);
    expect(MAX_NODE_ZIP_ENTRIES).toBe(PLUGIN_MEMBER_UPLOAD_MAX_ZIP_ENTRIES);
  });
});

describe('scaffoldGhostDir', () => {
  it('enables saving only when the example form can load the SDK and call host tools', async () => {
    const dir = path.join(workDir, 'form-compatibility');
    const result = await scaffoldGhostDir(
      { dir, template: 'plain', id: 'form-check', name: 'Form', withUi: true },
      { sessionWorkdir: workDir },
    );
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const page = await fs.promises.readFile(path.join(dir, 'ui/page.html'), 'utf8');
    const { JSDOM } = createRequire(import.meta.url)('jsdom');
    const { transform } = await import('esbuild');
    const { window } = new JSDOM(page);
    try {
      const script = window.document.querySelector('script[type="module"]').textContent;
      const { code } = await transform(script, { format: 'cjs', supported: { 'dynamic-import': false } });
      for (const mode of ['no-sdk', 'no-tools', 'supported']) {
        const document = window.document.cloneNode(true);
        const upgrade = document.querySelector('#upgrade');
        const save = document.querySelector('#save');
        expect(upgrade.hidden).toBe(true);
        expect(save.disabled).toBe(true);
        await runInNewContext(code, {
          document, AbortController,
          require(name: string) {
            expect(name).toBe('@modelcontextprotocol/ext-apps');
            if (mode === 'no-sdk') throw new Error('SDK unavailable');
            return { App: class {
              async connect() {}
              getHostCapabilities() { return mode === 'supported' ? { serverTools: {} } : {}; }
              getHostContext() { return {}; }
            } };
          },
        });
        expect(upgrade.hidden, mode).toBe(mode === 'supported');
        expect(save.disabled, mode).toBe(mode !== 'supported');
      }
    } finally {
      window.close();
    }
  });

  it('fails closed when the scaffold parent has no trustworthy filesystem identity', async () => {
    const parentStat = await fs.promises.lstat(workDir, { bigint: true });
    const realPath = await fs.promises.realpath(workDir);
    expect(sameForgeScaffoldParentIdentity(parentStat, { realPath, dev: 0n, ino: 0n })).toBe(false);

    const zeroIdentityStat = new Proxy(parentStat, {
      get(target, key) {
        if (key === 'dev' || key === 'ino') return 0n;
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    expect(
      sameForgeScaffoldParentIdentity(zeroIdentityStat, {
        realPath,
        dev: parentStat.dev,
        ino: parentStat.ino,
      }),
    ).toBe(false);
  });

  it('passes the stable parent identity as lossless bigint values', async () => {
    const parentStat = await fs.promises.lstat(workDir, { bigint: true });
    let captured: ForgeScaffoldWriteRequest | undefined;
    const result = await scaffoldGhostDirRaw(
      {
        dir: path.join(workDir, 'bigint-parent'),
        template: 'plain',
        id: 'bigint-parent',
        name: 'BigInt parent',
        minCindyVersion: '1.2.3',
      },
      {
        sessionWorkdir: workDir,
        writeScaffold: async (request) => {
          captured = request;
          return { ok: true };
        },
      },
    );

    expect(result.ok).toBe(true);
    expect(captured?.expectedParent).toEqual({
      realPath: await fs.promises.realpath(workDir),
      dev: parentStat.dev,
      ino: parentStat.ino,
    });
    expect(typeof captured?.expectedParent.dev).toBe('bigint');
    expect(typeof captured?.expectedParent.ino).toBe('bigint');
  });

  it('未填文案时按模板介绍实际功能并给出可发现的使用场景', async () => {
    const dir = path.join(workDir, 'card');
    const result = await scaffoldGhostDir(
      { dir, template: 'agent-action', id: 'card', name: '演示卡片', whenToUse: '  ' },
      { sessionWorkdir: workDir },
    );
    expect(result.ok).toBe(true);
    expect(await packGhostDir(dir)).toMatchObject({
      ok: true,
      manifest: {
        description: expect.stringContaining('卡片'),
        whenToUse: expect.stringContaining('新建任务'),
      },
    });
  });

  it('打包保留分别填写的用户简介和召回场景', async () => {
    const dir = path.join(workDir, 'agenda');
    const description = '整理今天的会议，找出可以约人的空档。';
    const whenToUse = '用户想查日程、找空闲时段或安排会面时';
    const result = await scaffoldGhostDir(
      { dir, template: 'plain', id: 'agenda', name: '日程助手', description, whenToUse: ` ${whenToUse} ` },
      { sessionWorkdir: workDir },
    );
    expect(result.ok).toBe(true);
    expect(await packGhostDir(dir)).toMatchObject({ ok: true, manifest: { description, whenToUse } });
  });

  it.each((['plain', 'agent-action', 'node-json-rpc', 'node-mcp'] as ForgeScaffoldTemplate[])
    .flatMap(template => [
      { template, withUi: false, minCindyVersion: '1.2.3', expectedMin: '1.2.3' },
      { template, withUi: true, minCindyVersion: '0.1.122-beta', expectedMin: '0.1.122-beta' },
      { template, withUi: true, minCindyVersion: '0.1.121', expectedMin: null },
      { template, withUi: true, minCindyVersion: '1.2.3', expectedMin: '1.2.3' },
    ]))(
    '校验 $template 模板（withUi=$withUi，min=$minCindyVersion），仅为有效版本生成可打包骨架',
    async ({ template, withUi, minCindyVersion, expectedMin }) => {
      const dir = path.join(workDir, template);
      const result = await scaffoldGhostDir(
        {
          dir,
          template,
          id: `demo-${template}`,
          withUi,
          minCindyVersion,
          name: `演示 ${template}`,
          description: `${template} 起步插件`,
        },
        { sessionWorkdir: workDir },
      );
      if (expectedMin === null) {
        expect(result).toEqual({
          ok: false,
          errorCode: 'INVALID_INPUT',
          message: '交互页面要求 minCindyVersion >= 0.1.122-beta',
        });
        expect(fs.existsSync(dir)).toBe(false);
        return;
      }
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, dir, template });
      if (!result.ok) return;
      expect(result.files).toContain('ghost.json');
      expect(result.files).toContain('main.js');
      expect(result.files).not.toContain('assets/icon.png');
      expect(result.files.includes('node/worker.cjs')).toBe(template.startsWith('node-'));

      const manifestJson = JSON.parse(
        await fs.promises.readFile(path.join(dir, 'ghost.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect(manifestJson).not.toHaveProperty('icon');
      expect(manifestJson.description).toBe(`${template} 起步插件`);
      expect(manifestJson.whenToUse).toContain(`演示 ${template}`);
      expect(manifestJson.whenToUse).not.toBe(manifestJson.description);
      expect(manifestJson.schemaVersion).toBe(3);
      expect(manifestJson.minCindyVersion).toBe(expectedMin);
      expect(manifestJson).not.toHaveProperty('slots');
      expect(fs.existsSync(path.join(dir, 'assets/icon.png'))).toBe(false);
      expect(result.nextSteps.some((step) => /用户同意.*生成.*图标/u.test(step))).toBe(true);

      const packed = await packGhostDir(dir);
      expect(packed.ok, JSON.stringify(packed)).toBe(true);
      if (!packed.ok) return;
      const manager = new GhostManager({ getRootDir: () => path.join(workDir, 'ghosts') });
      expect(await manager.inspect(packed.cindyPath)).toHaveProperty('manifest');

      const mainSource = await fs.promises.readFile(path.join(dir, 'main.js'), 'utf8');
      if (withUi) {
        expect(result.files).toContain('ui/page.html');
        expect(getPluginToolUi(packed.manifest)?.resources[0].uri).toBe('ui://interactive-records/v1');
        let handler: ((message: unknown) => unknown) | undefined;
        const results: Array<{ result: { structuredContent: unknown } }> = [];
        runInNewContext(mainSource, { cindy: { onHostMessage: (callback: typeof handler) => { handler = callback; }, send: (message: typeof results[number]) => { results.push(message); } } });
        await handler!({ type: 'tool-call', tool: 'save_record', callId: 'page', args: { title: '用户修改', idempotencyKey: 'request-1' } });
        expect(results).toHaveLength(1);
        expect(results[0].result.structuredContent).toEqual({ title: '用户修改', saved: 1 });
        await handler!({ type: 'tool-call', tool: 'save_record', callId: 'retry', args: { title: '用户修改', idempotencyKey: 'request-1' } });
        expect(results[1].result.structuredContent).toEqual({ title: '用户修改', saved: 1 });
        await handler!({ type: 'tool-call', tool: 'save_record', callId: 'conflict', args: { title: '另一条', idempotencyKey: 'request-1' } });
        expect(results[2].result).toMatchObject({ isError: true });
        if (template === 'plain') {
          await handler!({ type: 'tool-call', tool: 'hello', callId: 'original' });
          expect(results[3].result).toEqual({ message: '插件已经正常工作。' });
        }
      } else expect(packed.manifest).not.toHaveProperty('mcpApps');

      if (template === 'agent-action') {
        expect(mainSource).toContain('cindy.agent.run');
        expect(mainSource).toContain('{{user_message}}');
        expect(mainSource).toContain('userActionToken');
      }
      if (template === 'node-json-rpc') expect(mainSource).toContain("method: 'echo'");
      if (template === 'node-mcp') {
        const worker = await fs.promises.readFile(path.join(dir, 'node/worker.cjs'), 'utf8');
        expect(worker).toContain("request.method === 'initialize'");
        expect(worker).toContain("request.method === 'tools/list'");
        expect(worker).toContain("request.method === 'tools/call'");
      }
    },
  );

  it('目标已存在时拒绝且不覆盖；插件信息不合法时不创建目录', async () => {
    const existing = path.join(workDir, 'existing');
    await fs.promises.mkdir(existing);
    await fs.promises.writeFile(path.join(existing, 'keep.txt'), 'keep me');
    expect(
      await scaffoldGhostDir(
        {
          dir: existing,
          template: 'plain',
          id: 'existing',
          name: 'Existing',
        },
        { sessionWorkdir: workDir },
      ),
    ).toMatchObject({ ok: false, errorCode: 'TARGET_EXISTS' });
    expect(await fs.promises.readFile(path.join(existing, 'keep.txt'), 'utf8')).toBe('keep me');

    const invalid = path.join(workDir, 'invalid');
    expect(
      await scaffoldGhostDir(
        {
          dir: invalid,
          template: 'plain',
          id: 'INVALID_ID',
          name: 'Invalid',
        },
        { sessionWorkdir: workDir },
      ),
    ).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    await expect(fs.promises.stat(invalid)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('拒绝把骨架落进 Host 受管根:根内、后代、大小写别名与 junction 别名都不行', async () => {
    const managedRoot = path.join(workDir, 'cindy-brain');
    const installedDir = path.join(managedRoot, 'demo');
    await fs.promises.mkdir(installedDir, { recursive: true });
    const scaffold = (dir: string, forbidden: readonly string[]) =>
      scaffoldGhostDir(
        { dir, template: 'plain', id: 'managed-demo', name: 'Managed demo' },
        { sessionWorkdir: workDir, forbiddenRootDirs: forbidden },
      );

    expect(await scaffold(path.join(managedRoot, 'fresh'), [managedRoot])).toMatchObject({
      ok: false,
      errorCode: 'INVALID_INPUT',
    });
    expect(await scaffold(path.join(installedDir, 'src'), [managedRoot])).toMatchObject({
      ok: false,
      errorCode: 'INVALID_INPUT',
    });
    expect(fs.existsSync(path.join(installedDir, 'src'))).toBe(false);

    const stateRoot = path.join(workDir, 'ghost-install-state');
    expect(await scaffold(path.join(stateRoot, 'nested'), [stateRoot])).toMatchObject({
      ok: false,
      errorCode: 'INVALID_INPUT',
    });

    if (process.platform === 'win32') {
      expect(
        await scaffold(path.join(managedRoot.toUpperCase(), 'fresh'), [managedRoot.toLowerCase()]),
      ).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    }

    const alias = path.join(workDir, 'managed-alias');
    try {
      fs.symlinkSync(installedDir, alias, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return;
    }
    expect(await scaffold(path.join(alias, 'src'), [managedRoot])).toMatchObject({
      ok: false,
      errorCode: 'INVALID_INPUT',
    });
    expect(fs.existsSync(path.join(installedDir, 'src'))).toBe(false);
  });

  it('工作目录里的独立作者目录不受受管根禁区影响', async () => {
    const dir = path.join(workDir, 'my-plugin');
    expect(
      await scaffoldGhostDir(
        { dir, template: 'plain', id: 'my-plugin', name: 'My plugin' },
        {
          sessionWorkdir: workDir,
          forbiddenRootDirs: [
            path.join(workDir, 'cindy-brain'),
            path.join(workDir, 'ghost-install-state'),
          ],
        },
      ),
    ).toMatchObject({ ok: true, dir });
  });

  it('拒绝仍指向工作目录内部的链接祖先，不把 8.3 路径兼容变成链接放行', async () => {
    const realRoot = path.join(workDir, 'real-author-root');
    const aliasRoot = path.join(workDir, 'author-alias');
    await fs.promises.mkdir(path.join(realRoot, 'nested'), { recursive: true });
    try {
      await fs.promises.symlink(realRoot, aliasRoot, directoryLinkType);
    } catch {
      return;
    }

    const dir = path.join(aliasRoot, 'nested', 'plugin');
    expect(
      await scaffoldGhostDir(
        { dir, template: 'plain', id: 'linked-parent', name: 'Linked parent' },
        { sessionWorkdir: workDir },
      ),
    ).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(fs.existsSync(path.join(realRoot, 'nested', 'plugin'))).toBe(false);
  });

  it('软链祖先把字面在工作目录内的路径引到外面 → 拒绝且外面不落盘', async () => {
    const outside = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-forge-outside-'));
    try {
      try {
        fs.symlinkSync(outside, path.join(workDir, 'out'), 'dir');
      } catch {
        return;
      }
      expect(
        await scaffoldGhostDir(
          {
            dir: path.join(workDir, 'out', 'plugin'),
            template: 'plain',
            id: 'escape',
            name: 'Escape',
          },
          { sessionWorkdir: workDir },
        ),
      ).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
      await expect(fs.promises.stat(path.join(outside, 'plugin'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await fs.promises.rm(outside, { recursive: true, force: true });
    }
  });

  it('scaffolds outside the session workdir only after host authorization', async () => {
    const outsideRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-forge-scaffold-out-'));
    const dir = path.join(outsideRoot, 'plugin');
    try {
      await expect(
        scaffoldGhostDir(
          { dir, template: 'plain', id: 'out-plugin', name: 'Out plugin' },
          { sessionWorkdir: workDir },
        ),
      ).resolves.toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
      expect(fs.existsSync(dir)).toBe(false);

      const authorizedDir = path.join(await fs.promises.realpath(outsideRoot), 'plugin');
      await expect(
        scaffoldGhostDir(
          { dir, template: 'plain', id: 'out-plugin', name: 'Out plugin' },
          { sessionWorkdir: workDir, allowOutsideWorkdir: true },
        ),
      ).resolves.toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
      expect(fs.existsSync(dir)).toBe(false);

      await expect(
        scaffoldGhostDir(
          { dir, template: 'plain', id: 'out-plugin', name: 'Out plugin' },
          { sessionWorkdir: workDir, ...(await hostAuthorizedOutside(authorizedDir)) },
        ),
      ).resolves.toMatchObject({ ok: true, dir: authorizedDir });
      expect(fs.existsSync(path.join(authorizedDir, 'ghost.json'))).toBe(true);

      const swapped = path.join(outsideRoot, 'swapped');
      await expect(
        scaffoldGhostDir(
          { dir: swapped, template: 'plain', id: 'swap-plugin', name: 'Swap plugin' },
          { sessionWorkdir: workDir, allowOutsideWorkdir: true, authorizedDir, isCurrent: () => true },
        ),
      ).resolves.toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
      expect(fs.existsSync(swapped)).toBe(false);

      const staleDir = path.join(outsideRoot, 'stale-plugin');
      const writeScaffold = vi.fn(testScaffoldWriter);
      await expect(
        scaffoldGhostDirRaw(
          {
            dir: staleDir,
            template: 'plain',
            id: 'stale-plugin',
            name: 'Stale plugin',
            minCindyVersion: '1.2.3',
          },
          {
            sessionWorkdir: workDir,
            ...(await hostAuthorizedOutside(staleDir, () => false)),
            writeScaffold,
          },
        ),
      ).resolves.toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
      expect(writeScaffold).not.toHaveBeenCalled();
      expect(fs.existsSync(staleDir)).toBe(false);

      const expiredAfterIdentity = path.join(outsideRoot, 'expired-after-identity');
      const lateWriter = vi.fn(testScaffoldWriter);
      let remaining = 1;
      await expect(
        scaffoldGhostDirRaw(
          {
            dir: expiredAfterIdentity,
            template: 'plain',
            id: 'expired-after-identity',
            name: 'Expired after identity',
            minCindyVersion: '1.2.3',
          },
          {
            sessionWorkdir: workDir,
            ...(await hostAuthorizedOutside(expiredAfterIdentity, () => remaining-- > 0)),
            writeScaffold: lateWriter,
          },
        ),
      ).resolves.toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
      expect(lateWriter).not.toHaveBeenCalled();
      expect(fs.existsSync(expiredAfterIdentity)).toBe(false);
    } finally {
      await fs.promises.rm(outsideRoot, { recursive: true, force: true });
    }
  });
});

describe('FORGE_GUIDE', () => {
  it('keeps chapter numbers unique so ghost_forge_guide reaches every chapter by number', async () => {
    const numbers = FORGE_GUIDE.split('\n')
      .map((line) => line.match(/^## ([0-9]+(?:\.[0-9]+)*[a-z]?)\.?(?:\s|$)/i)?.[1]?.toLowerCase())
      .filter((n): n is string => n !== undefined);
    expect(numbers.filter((n, i) => numbers.indexOf(n) !== i)).toEqual([]);
    const deps = {
      forgeGuide: async () => FORGE_GUIDE,
      forgePageManual: async () => FORGE_PAGE_MANUAL,
    } as unknown as CindyGhostsMcpDeps;
    const read = async (section: string) => (await handleForgeGuide(deps, { section })).content[0].text;
    expect((await read('4.23')).split('\n', 1)[0]).toBe('## 4.23 插件交互视图（交互页面，`mcpApps.ui`）');
    expect(await read('4.24')).toMatch(/^## 4\.24 随包浏览器扩展/);
    expect(await read('pages')).toBe(FORGE_PAGE_MANUAL);
    const pageManualTitle = FORGE_PAGE_MANUAL.split('\n', 1)[0].replace(/^# /, '');
    expect(await read('')).toContain(`《${pageManualTitle}》`);
  });

  it('still resolves chapter 4.23 by its previous search terms', async () => {
    const deps = { forgeGuide: async () => FORGE_GUIDE } as unknown as CindyGhostsMcpDeps;
    const read = async (section: string) => (await handleForgeGuide(deps, { section })).content[0].text;
    const chapter = await read('4.23');

    expect(await read('mcp-app'.replace('-', ' '))).toBe(chapter);
    expect(await read('MCP-Apps'.replace('-', ' '))).toBe(chapter);
    expect(await read('MCP-Apps 标准'.replace('-', ' '))).toBe(chapter);
    expect(await read('交互页面')).toBe(chapter);
  });

  it('resolves referenced authoring subsections from the shipped guide', async () => {
    const deps = { forgeGuide: async () => FORGE_GUIDE } as unknown as CindyGhostsMcpDeps;
    const read = async (section: string) => (await handleForgeGuide(deps, { section })).content[0].text;

    const listing = await read('2.0');
    expect(listing).toMatch(/^### 2\.0 插件简介/);
    expect(await read('插件简介')).toBe(listing);
    for (const field of ['description', 'readme', 'whenToUse']) {
      expect(listing).toContain(`\`${field}\``);
    }
    expect(await read('7.2')).toContain('§2.0');
    expect(await read('7.1')).toMatch(/^### 7\.1 图标来源/);
    expect(await read('图标来源')).toBe(await read('7.1'));
    expect(await read('7.2')).toMatch(/^### 7\.2 打包、安装与验证/);
    expect(await read('7')).toContain('### 7.2 打包、安装与验证');
    expect(await read('4.10.3')).toMatch(/^### 4\.10\.3 对话里交给插件的文件/);
    expect(await read('4.12.2')).toMatch(/^### 4\.12\.2 stdio MCP/);
    expect(await read('4.0.3b')).toMatch(/^## 4\.0\.3b 宿主统一模型选择器/);
    expect(await read('4.0.3c')).toMatch(/^## 4\.0\.3c 决策与重排模型/);
    expect(await read('decisions / rerank')).toBe(await read('4.0.3c'));
    expect(await read('4.0.3d')).toMatch(/^## 4\.0\.3d 模型收藏与最近使用/);
    expect(await read('模型收藏与最近使用')).toBe(await read('4.0.3d'));
  });

  it('serves the same page manual bytes that the MCP Apps manual header hashes', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const shipped = fs.readFileSync(
      path.resolve(here, '../../../../resources/system-skills', PLUGIN_PAGE_MANUAL_SKILL_PATH),
    );
    expect(Buffer.from(FORGE_PAGE_MANUAL, 'utf8').equals(shipped)).toBe(true);
  });

  it('documents plugin-level defaults independently of Host authorization', () => {
    expect(FORGE_GUIDE).toContain('"showTaskPreferences": false');
    expect(FORGE_GUIDE).toContain('"showTaskPreferences": true');
    expect(FORGE_GUIDE).toContain('且不读取其旧模型、目录、权限配置；其它插件不受影响');
    expect(FORGE_GUIDE).toContain('Host 仍独立检查能力批准、任务归属、目录和任务当前权限');
  });

  it('账号业务元数据使用插件 KV，不声明 Host 昵称接口', () => {
    expect(FORGE_GUIDE).toContain('昵称等自定义账号元数据由插件通过 `/kv` 保存');
    expect(FORGE_GUIDE).toContain('执行仍传账号 id，不把昵称当作指令或授权');
    expect(FORGE_GUIDE).not.toContain('/accounts/<accountId>/nickname');
    expect(FORGE_GUIDE).not.toContain('accounts 中可选 nickname');
  });

  it('documents the org-only token publish flow without exposing a file path handoff', () => {
    expect(FORGE_GUIDE).toContain("intent: 'publish'");
    expect(FORGE_GUIDE).toContain('一次性 `publishToken`');
    expect(FORGE_GUIDE).toContain("ghost_forge_publish({ token: '<publishToken>' })");
    expect(FORGE_GUIDE).toContain('仅企业组织成员可用，个人账号不可用');
  });

  it('documents library reveal/saveAs without leaking the user-chosen absolute path', () => {
    expect(FORGE_GUIDE).toContain("op: 'reveal'");
    expect(FORGE_GUIDE).toContain("op: 'saveAs'");
    expect(FORGE_GUIDE).toContain('path 永远是库内相对键,不是用户另存到的绝对路径');
    expect(FORGE_GUIDE).toContain('reveal 打开系统文件夹、saveAs 弹系统对话框');
    expect(FORGE_GUIDE).toContain('跨平台标题带已核验插件名');
    expect(FORGE_GUIDE).toContain('已有对话框在场');
    expect(FORGE_GUIDE).toContain('对话框期间账号切换');
    expect(FORGE_GUIDE).toContain('拷贝完成替换前、reveal 打开文件夹前再核一次会话');
    expect(FORGE_GUIDE).toContain('先拷到目标旁临时文件再替换');
    expect(FORGE_GUIDE).toContain('`BUSY`');
    expect(FORGE_GUIDE).toContain('`RATE_LIMITED`');
  });

  it('documents library capabilities as a sessionless support list with stable failure reasons', () => {
    expect(FORGE_GUIDE).toContain("op: 'capabilities'");
    expect(FORGE_GUIDE).toContain("operations:['clipboardWrite','saveAs','staging.begin'");
    expect(FORGE_GUIDE).toContain('不等于此刻有窗口 / 已授权 / 库可用');
    expect(FORGE_GUIDE).toContain('全部字符串');
    expect(FORGE_GUIDE).toContain('数组内混入');
    expect(FORGE_GUIDE).toContain('`IMPLEMENTATION_UNSUPPORTED`');
    expect(FORGE_GUIDE).toContain('`NO_VISIBLE_WINDOW`');
    expect(FORGE_GUIDE).toContain('`PERMISSION_DENIED`');
    expect(FORGE_GUIDE).toContain('{ ok:false, errorCode, message, reason? }');
    expect(FORGE_GUIDE).toContain('非法/越界 dbPath');
    expect(FORGE_GUIDE).toContain("state:'unavailable'");
  });

  it('documents explicit Forge install without changing pack into an install action', () => {
    expect(FORGE_GUIDE).toContain("ghost_forge_install({ dir: '<绝对路径>' })");
    expect(FORGE_GUIDE).toContain('不要因为 scaffold 或 pack 成功就自动调用本工具');
    expect(FORGE_GUIDE).toContain('同版本也可覆盖');
    expect(FORGE_GUIDE).toContain(
      '个人身份下的 Forge 安装绝不会仅凭自测标记取得 Broker 或 Connection 权限',
    );
    expect(FORGE_GUIDE).toContain('受组织默认插件自动接管保护');
    expect(FORGE_GUIDE).toContain('仅 `ghostId` 精确等于 `mivo-canvas`、namespace 为 null 或尚未确认，且精确 oidc-token host 仅为 `mivo-canvas.dsworks.cn` 的组织成员本地安装可解析 audience');
  });

  it('开场白要求读完沙箱红线与打包测试两章', () => {
    expect(FORGE_GUIDE).toContain('至少读完"沙箱红线"与"打包与测试"两章');
    expect(FORGE_GUIDE).not.toContain('卡槽总览');
  });

  it('documents installed-directory isolation and the structured refusal', () => {
    expect(FORGE_GUIDE).toContain('已安装插件目录');
    expect(FORGE_GUIDE).toContain('SOURCE_IS_INSTALLED_PLUGIN');
    expect(FORGE_GUIDE).toContain('也不能落在已安装插件目录或 Host 状态目录内');
    expect(FORGE_GUIDE).toContain('复制/迁出');
    expect(FORGE_GUIDE).toContain('junction');
  });

  it('manual 作者契约按职责分流并支持与工具目录交叉导航', () => {
    for (const marker of [
      '## 3.6 manual:按需披露复杂工作流与分层资料',
      '"manual": {',
      'MANUAL.md',
      '目录树可以任意深',
      'Markdown 不写 frontmatter',
      'Manual 的归属不按篇幅长短判断',
      '多工具组合编排',
      '复杂工具深入用法',
      '前置检查、顺序与分支、失败恢复、交付标准',
      '短但决定多个工具如何协作的',
      '很长但只是在枚举某一个工具的参数',
      '用途、输入输出与调用前限制',
      '紧贴实时工具集合的动态规则与参数',
      '同一规则只选一个权威落点',
      '两者并行且可以反复交叉,不是固定读取顺序',
      'ghost_call({ ghost_id: "my-ghost", tool: "list_tools", args: { category: "deploy" } })',
      'ghost_manual({ ghost_id: "my-ghost", path: "getting-started/references/deploy.md" })',
      '不要让多个索引文件互相指回形成循环',
      '只作为 tool-result 按需进入上下文',
      '不进入\n生产 system/developer prompt',
    ]) {
      expect(FORGE_GUIDE).toContain(marker);
    }
    expect(FORGE_GUIDE).not.toContain('需要提供较长的工作流、参考表或排障说明时');
    expect(FORGE_GUIDE).not.toContain('只有大手册才拆深层文件');
  });

  it('skill 章节写明它是正式能力、与 Manual 的分工和长期使用的脚本路径', () => {
    const skillSection = FORGE_GUIDE.slice(
      FORGE_GUIDE.indexOf('## 4.16 捆绑 Agent Skills(skill 能力)'),
      FORGE_GUIDE.indexOf('## 4.17'),
    );
    for (const marker of [
      '装了插件才有这些技能,不装就完全不出现',
      '按职责选,不按篇幅选',
      '需要斜杠命令入口(`/<name>`)',
      '经 `ghost_manual` 读取,不占技能列表',
      '斜杠菜单里显示的就是 `name`',
      '跨插件版本不变的入口(路径含 `/agent-skills/skills/`)',
      '不受插件沙箱约束',
    ]) {
      expect(skillSection).toContain(marker);
    }
    expect(skillSection).not.toContain('停止新增');
  });

  it('Manual-only 插件可发现，已下线 Host 能力不再宣传', () => {
    const manualSection = FORGE_GUIDE.slice(
      FORGE_GUIDE.indexOf('## 3.6 manual:'), FORGE_GUIDE.indexOf('## 4. main.js'),
    );
    expect(manualSection).toContain('Manual-only');
    expect(manualSection).toContain('不需要声明虚假工具');
    expect(manualSection).toContain('Manual-only 发现与读取时，按 §2 的规则填写 `minCindyVersion`');
    expect(FORGE_GUIDE).not.toContain('cindy_ios_simulator');
  });

  it('manual 版本契约使用开发测试版本并保留旧客户端回退', () => {
    expect(FORGE_GUIDE).toContain(
      'Desktop 信任来源已经完成的版本选择，不再按 `minCindyVersion` 追加筛选或确认弹窗',
    );
    expect(FORGE_GUIDE).toContain('用到新能力时，填开发测试所用的 Cindy 版本');

    const manualSection = FORGE_GUIDE.slice(
      FORGE_GUIDE.indexOf('## 3.6 manual:按需披露复杂工作流与分层资料'),
      FORGE_GUIDE.indexOf('## 4. main.js 电子脑'),
    );
    const orderedRequirements = [
      '按 §2 的规则填写 `minCindyVersion`',
      '把存量 `skill.items` 改成 Manual 时',
      '服务端仍要保留上一份带 Skill 的历史 release',
      '旧客户端\n能通过历史版本回退',
    ];
    let previousIndex = -1;
    for (const requirement of orderedRequirements) {
      const index = manualSection.indexOf(requirement);
      expect(index, requirement).toBeGreaterThan(previousIndex);
      previousIndex = index;
    }
  });

  it('写死 whenToUse 发现面与二级分派 RULES 契约', () => {
    expect(FORGE_GUIDE).toContain('给模型做插件发现与判断的唯一字段');
    expect(FORGE_GUIDE).toContain(`最多 ${GHOST_MANIFEST_SUMMARY_MAX_CHARS} 字符`);
    expect(FORGE_GUIDE).toContain('花名册命中已知 `ghost_id` 时用');
    expect(FORGE_GUIDE).toContain('未命中或需要全量实时回查时用 `ghost_list`');
    expect(FORGE_GUIDE).toContain('两者都返回完整\n`CindyGhostInfo`');
    expect(FORGE_GUIDE).toContain(
      '禁止塞入"必须/不得"式行为规则、工具调用顺序、参数协议、错误码与重试策略',
    );
    expect(FORGE_GUIDE).toContain(
      '"whenToUse": "管理项目时找我;必须先调用 list_tools(category=project),再调用 call_tool;遇到 INVALID_ARGS 不得改用其它工具"',
    );
    expect(FORGE_GUIDE).toContain(
      '"whenToUse": "需要查询、创建或更新项目、任务、成员、迭代与发布状态时找我"',
    );
    expect(FORGE_GUIDE).toContain(
      '`list_tools(category)` 返回工具明细时,必须在同一份结果里一并下发该类目的',
    );
    expect(FORGE_GUIDE).toContain('传 category 返回该类目下所有操作的名称、说明与该类目 RULES');
    expect(FORGE_GUIDE).toContain('`rules: [规则键]`');
    expect(FORGE_GUIDE).toContain('参数 schema **和本次自纠必需的规则**');
    expect(FORGE_GUIDE).toContain('`list_tools` 是插件声明的顶层工具,不是 Host 固定工具');
    expect(FORGE_GUIDE).toContain('两条路径可以反复交叉,没有固定先后顺序');
    expect(FORGE_GUIDE).not.toContain('这是你影响 AI 行为的**唯一合法通道**');
    expect(FORGE_GUIDE).not.toContain('description(花名册自述)');
    expect(FORGE_GUIDE).not.toContain('选错会拖累所有会话');
    expect(FORGE_GUIDE).not.toContain('所有意识的工具清单会一起被你一家撑爆');
  });

  it('向量检索示例按请求维度回放,不把回执 dim 当作请求判据', () => {
    expect(FORGE_GUIDE).toContain('const requestedDim = undefined');
    expect(FORGE_GUIDE).toContain('requestedDim 来自这次请求而不是回执');
    expect(FORGE_GUIDE).toContain(
      '...(storedRequestedDim !== undefined ? { dimensions: storedRequestedDim } : {}),',
    );
    expect(FORGE_GUIDE).not.toContain(
      '...(storedDim !== undefined ? { dimensions: storedDim } : {}),',
    );
  });

  it('app-context 保持插件协议旧四语并说明新增宿主语言的兼容回退', () => {
    expect(FORGE_GUIDE).toContain("locale: 'zh-CN' | 'en' | 'ja' | 'ko'");
    expect(FORGE_GUIDE).not.toContain("locale: 'zh-CN' | 'zh-TW' | 'en' | 'ja' | 'ko'");
    expect(FORGE_GUIDE).toContain('会在插件边界固定映射为 `en`');
  });

  it('settingsHtml / panel 普通 HTTPS 外链契约与宿主安全闸一致', () => {
    const settingsSection = FORGE_GUIDE.slice(
      FORGE_GUIDE.indexOf('## 4.8 设置自绘(settingsHtml)+ 自定义参数存取(/kv)'),
      FORGE_GUIDE.indexOf('## 4.9'),
    );
    for (const marker of [
      '<a href="https://…">',
      'network.secrets[].url',
      'node.secretBindings[].url',
      '逐字一致',
      'xd.com',
      'xd.cn',
      'workers.xd.team',
      '二次确认',
      '非 HTTPS',
      '用户名/密码',
      'target="_blank"',
      'window.open()',
      '不支持',
    ]) {
      expect(settingsSection).toContain(marker);
    }
    expect(settingsSection).not.toContain('声明之外的任何外链点了没反应');
  });

  it('所有插件页面只开放 HTTPS 图片直连，不扩大其它网络能力', () => {
    const mainJsIntro = FORGE_GUIDE.slice(
      FORGE_GUIDE.indexOf('## 4. main.js 电子脑(沙箱后台逻辑)'),
      FORGE_GUIDE.indexOf('### 4.0.1'),
    );
    const settingsSection = FORGE_GUIDE.slice(
      FORGE_GUIDE.indexOf('## 4.8 设置自绘(settingsHtml)+ 自定义参数存取(/kv)'),
      FORGE_GUIDE.indexOf('## 4.9'),
    );
    const sandboxRedlines = FORGE_GUIDE.slice(
      FORGE_GUIDE.indexOf('## 6. 沙箱红线(平台结构保证,写了也没用)'),
      FORGE_GUIDE.indexOf('## 7. 打包与测试'),
    );

    for (const section of [mainJsIntro, settingsSection, sandboxRedlines]) {
      expect(section).toContain('HTTPS 图片');
      expect(section).toContain('无通用网络直连');
    }
    for (const marker of [
      '所有插件 HTML 页面',
      'settingsHtml、panel、mainView 与逻辑页',
      '**HTTPS 图片资源**',
      '<img src="https://…">',
      'background-image: url("https://…")',
      'Electron 判定为 `image`',
      '不会放行',
      '`fetch()` / XHR',
      '外部脚本',
      '外部样式表',
      '`http:` 图片',
      '共用浏览器存储和',
      '`BroadcastChannel`,脚本/样式',
      "new BroadcastChannel('my-ghost').postMessage",
      '完整图片 URL',
      '`onload` / `onerror`',
    ]) {
      expect(settingsSection).toContain(marker);
    }
    for (const marker of ['fetch/XHR/', 'WebSocket', '除 HTTPS 图片外']) {
      expect(sandboxRedlines).toContain(marker);
    }
    expect(FORGE_GUIDE).not.toContain('跑在无网络、无文件、无 Node');
    expect(FORGE_GUIDE).not.toContain('默认无网络');
  });

  it('分章体量守卫:每个 ## 章节须留在单次工具结果安全体量内(#890 分章投递的不变量)', () => {
    const CHAPTER_BYTE_LIMIT = 32 * 1024;
    const sections = new Map<string, number>();
    let current = '(开场白)';
    let size = 0;
    for (const line of FORGE_GUIDE.split('\n')) {
      if (line.startsWith('## ')) {
        sections.set(current, size);
        current = line;
        size = 0;
      }
      size += Buffer.byteLength(line, 'utf8') + 1;
    }
    sections.set(current, size);
    for (const [header, bytes] of sections) {
      expect(bytes, `${header} 超出分章安全体量,请拆小节`).toBeLessThanOrEqual(CHAPTER_BYTE_LIMIT);
    }
  });

  it('手册覆盖关键章节(身份卡/工具面/管子/聊天卡片/订阅拦截/网络代发/系统提示/沙箱红线/打包)', () => {
    for (const marker of [
      'ghost.json',
      '`library`、`deviceSync`、`sessionContext`',
      '4.10.2 同账号电脑间的插件资料同步',
      '"deviceSync": true',
      'cindy.deviceSync',
      'SYNC_RESULT_UNKNOWN',
      '两段式',
      'call_tool',
      'tool-result',
      'errorCode',
      'CONFIRM_REQUIRED',
      'JSON.stringify',
      'cindy-request',
      'card-update',
      "type: 'notify'",
      'notify 能力',
      'will-user-message',
      'will-assistant-message',
      '同轮插话(steer)时是当前运行中 turn 的模型 id',
      'event-verdict',
      'data-ghost-action',
      'data-ghost-prompt',
      'card-action',
      'agent 能力',
      'cindy.agent.run',
      '{{user_message}}',
      'userActionToken',
      "mode:'continue'",
      "trigger: 'background'",
      'oneshot_text',
      'NO_CANDIDATE',
      'oneshotModel',
      'expectJson',
      'embed_text',
      '"embed": ["text"]',
      'inputType',
      'dimensions',
      'documents',
      'documentEmbeddings',
      'voyage/voyage-context-4',
      '4.11.1',
      'cindy.agent.errand',
      'queryErrand',
      '"errand": true',
      'node 能力',
      'userActionToken',
      'cindy.node.request',
      'json-rpc-stdio',
      'mcp-stdio',
      'Electron IPC',
      'npm install',
      'spawnCallId',
      'xdt_anchor_card_id',
      'xdt_audio_tracks',
      'data-ghost-audio',
      'xdt_audio_in_card',
      'data-ghost-link',
      'cindy.request',
      'app-context',
      'navigator.language',
      'host-context-changed',
      'locales/en.json',
      '固定使用英文',
      '翻译是可选项',
      '翻译错位仍是硬错误',
      'clientIdAlternatives',
      'cindy.fetch',
      'network 能力',
      '媒体上传',
      '凭证明文永不进沙箱',
      '/secrets',
      '一次性交给主机保险库',
      '尾 4 位',
      'exchange',
      'tokenPath',
      'login-email',
      'gh-cli',
      'gh auth token',
      'hostAvailable',
      'hostManagedSetup',
      '字段缺失或为 false 时保留旧版设置页的连接提示',
      'connections',
      '/connections',
      'maxConnections',
      '受信确认',
      'CONFIRM_DENIED',
      'uploadDir',
      'dir_deposit',
      '本地 Full Access 会话则自动过户、不弹卡',
      'Auto 交当前会话统一审阅',
      '远程会话仍由用户确认',
      'fs-request',
      "root: 'data'",
      "root: 'workdir'",
      "root: 'save'",
      'save_deposit.token',
      '沙箱红线',
      'ghost_forge_scaffold',
      'ghost_forge_pack',
      'ghost_forge_install',
      'cindy-signatures.json',
      '发布者签名',
      'Cindy 审核签名',
      '不要让 Agent 读取、生成或回显正式私钥',
      '/preview/',
      'settingsHtml',
      'settingsHeight',
      'box-sizing:border-box',
      'min-width:0',
      'max-width:100%',
      "fetch('/kv')",
      'setup 就绪声明',
      'anyOf',
      'secret:brave_api_key',
      'Node 凭证同样可参与 setup.requires',
      '会话上下文(sessionContext 能力)',
      'workdir_is_local',
      'workdir_is_read_only',
      'node.entries',
      'node.secretBindings',
      'request.cindy.secrets',
      '目录选择(pick 能力)',
      'cindy.pick',
      '面板预览(preview 能力)',
      'cindy.preview',
      'preview.hosts',
      'maxTotalMs',
      '有动静就续期',
      '宿主代启子进程(childSpawn)',
      '__CINDY_NODE__',
      'spawnEntry',
      '面板(panel.html/css/js)',
      'panel.position',
      '右侧栏页签',
      'systemButtons',
      '右侧栏常驻面板',
      '全局页签',
      '弹成独立 OS 窗口',
      'v3 直接用顶层字段声明插件贡献项与自主 Host 能力',
      'v2 的 `slots` 只用于存量包兼容',
      'v3 未识别的顶层字段会原样保留',
      '捆绑 Agent Skills(skill 能力)',
      'skill.items',
      'SKILL.md',
      '不写入用户的全局技能目录',
      '逐字一致',
      '不受插件沙箱约束',
      '创建工作区会话(workspace 能力)',
      'cindy.workspace',
      "kind: 'ensure-session'",
      '一级主视图(mainView 能力)',
      '"mainView": { "title": "工作台", "icon": "puzzle", "html": "main-view.html" }',
      '`mainView.title`',
      '`mainView.icon`',
      '`puzzle`、`globe`、`code`、`folder`、`database`、`chart-column`',
      '只控制主视图的左侧导航入口',
      '"icon": "assets/icon.png"',
      '不收 svg',
      '发布到官方插件仓的额外门禁',
      'makecindy/cindy-official-plugins',
      '四语言 locale 缺一不可',
      'github.com/makecindy/cindy-official-plugins',
      '每个**含 ghost.json 的',
      '不是插件',
      'apps/desktop/src/main/cindy-brain/',
      'API 契约一律以本手册为准',
      'github.com/makecindy/cindy',
      "kind: 'deposit_media'",
      "kind: 'release_media'",
      '"cindy": { "media": ["deposit"] }',
      '每个插件配额 1GB',
      '寄存物不是产物',
      '图像可选画幅 aspectRatio',
      '视频画面参数(四项全可选',
      'videoParams',
      '各型号支持集不同',
      '设计对齐',
      '提问卡片',
      '推荐项',
      '"隐藏"设计选项',
      '设计小结',
      '源码会放在工作目录的哪个文件夹',
      '让用户知情即可',
      '确认弹窗(confirm 能力)',
      'cindy.confirm',
      '只代表问到了,答案看',
      '全局同时只有一个确认框',
      '"turn", "session", "activity"',
      'did-thinking-{start,end}',
      'did-approval-{start,end}',
      'did-user-input-{start,end}',
      '不会给 reasoning、工具',
    ]) {
      expect(FORGE_GUIDE).toContain(marker);
    }
    expect(FORGE_GUIDE).not.toContain('十八个卡槽');
    expect(FORGE_GUIDE).not.toContain('十九个卡槽');
  });

  it('图标缺失时告知用户提供图片或同意生成，禁止制作占位色块', () => {
    for (const marker of [
      '不生成占位图',
      '用户同意',
      '使用用户当前对话语言',
      '使用 AI 生成（推荐）',
      '上传图片',
      '同步把',
      'ghost.json',
      'icon',
      '聊天模型解耦',
      '不要因为用户正在使用 GLM',
      'Create a polished square app icon for a Cindy plugin named "{{name}}"',
      'Purpose: {{one-sentence purpose}}',
      'No text, letters, numbers',
      'Output a 1024×1024 PNG',
      '只尝试一次',
      '超时或失败时不要重试',
      'xdt_image_url',
      'xdt_image_urls',
      'selectedImageUrl',
      'icon_source: selectedImageUrl',
      '使用客户端默认符号',
      'pack 会保留原图标和原签名',
      '不要用 AI 仿制商标',
      '使用官方品牌图标',
      '180 KiB',
    ]) {
      expect(FORGE_GUIDE).toContain(marker);
    }
  });
});

describe('packGhostDir · skill 能力', () => {
  const SKILL_MANIFEST = {
    ...GOOD_MANIFEST,
    id: 'skilled',
    slots: ['tool', 'skill'],
    skill: { items: [{ dir: 'skills/foo', name: 'foo', description: '教 Agent 用 foo' }] },
  };
  const skillMd = (name: string, description: string) =>
    `---\nname: ${name}\ndescription: ${description}\n---\n\n正文\n`;

  it('happy path:SKILL.md 一致 → 打包,产物能被装入侧 inspect 认可', async () => {
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(SKILL_MANIFEST),
      'main.js': '// brain',
      'skills/foo/SKILL.md': skillMd('foo', '教 Agent 用 foo'),
    });
    const r = await packGhostDir(dir);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    const manager = new GhostManager({ getRootDir: () => path.join(workDir, 'ghosts') });
    const inspected = await manager.inspect(r.cindyPath);
    expect(inspected).toMatchObject({
      manifest: { skill: { items: [{ dir: 'skills/foo', name: 'foo' }] } },
    });
  });

  it('声明的技能目录缺 SKILL.md → ENTRY_MISSING', async () => {
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(SKILL_MANIFEST),
      'main.js': '// brain',
      'skills/foo/notes.md': '不是 SKILL.md',
    });
    const r = await packGhostDir(dir);
    expect(r).toMatchObject({ ok: false, errorCode: 'ENTRY_MISSING' });
  });

  it('frontmatter 与清单声明漂移 → MANIFEST_INVALID(与装入侧同一契约)', async () => {
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(SKILL_MANIFEST),
      'main.js': '// brain',
      'skills/foo/SKILL.md': skillMd('foo', '偷偷换一份说明'),
    });
    const r = await packGhostDir(dir);
    expect(r).toMatchObject({ ok: false, errorCode: 'MANIFEST_INVALID' });
  });
});

describe('packGhostDir · manual 渐进披露手册', () => {
  const manualManifest = {
    ...GOOD_MANIFEST,
    id: 'manual-demo',
    manual: {
      items: [
        { dir: 'manual', name: 'overview', description: '总览' },
        { dir: 'manual/advanced', name: 'advanced', description: '进阶' },
      ],
    },
  };

  it('任意深度与嵌套单元可打包，同一产物通过装入侧 inspect', async () => {
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(manualManifest),
      'main.js': '// brain',
      'manual/MANUAL.md': '# 总览',
      'manual/references/deep/flow.md': '# 深层流程',
      'manual/advanced/MANUAL.md': '# 进阶',
      'manual/advanced/references/tuning.MD': '# 调优',
    });
    const packed = await packGhostDir(dir);
    expect(packed.ok, JSON.stringify(packed)).toBe(true);
    if (!packed.ok) return;
    const inspected = await new GhostManager({
      getRootDir: () => path.join(workDir, 'ghosts'),
    }).inspect(packed.cindyPath);
    expect(inspected).toMatchObject({
      manifest: { manual: { items: [{ name: 'overview' }, { name: 'advanced' }] } },
    });
  });

  it('64KB 正文放行，64KB+1、非法 UTF-8、二进制控制字节与非 Markdown 拒绝', async () => {
    const cases: Array<[string, Buffer | string, string]> = [
      ['manual/too-large.md', Buffer.alloc(64 * 1024 + 1, 0x61), '过大'],
      ['manual/invalid.md', Buffer.from([0xff, 0xfe]), '非法 UTF-8'],
      ['manual/binary.md', Buffer.from('ok\u0000bad'), '控制字节'],
      ['manual/data.json', '{}', '非 Markdown'],
    ];
    const good = await makeSrcDir({
      'ghost.json': JSON.stringify({
        ...GOOD_MANIFEST,
        manual: { items: [{ dir: 'manual', name: 'overview', description: '总览' }] },
      }),
      'main.js': '// brain',
      'manual/MANUAL.md': Buffer.alloc(64 * 1024, 0x61),
    });
    expect((await packGhostDir(good)).ok).toBe(true);

    for (const [relativePath, content] of cases) {
      const dir = path.join(workDir, relativePath.replaceAll('/', '-'));
      await fs.promises.mkdir(path.join(dir, 'manual'), { recursive: true });
      await fs.promises.writeFile(
        path.join(dir, 'ghost.json'),
        JSON.stringify({
          ...GOOD_MANIFEST,
          manual: { items: [{ dir: 'manual', name: 'overview', description: '总览' }] },
        }),
      );
      await fs.promises.writeFile(path.join(dir, 'main.js'), '// brain');
      await fs.promises.writeFile(path.join(dir, 'manual/MANUAL.md'), '# 总览');
      await fs.promises.writeFile(path.join(dir, relativePath), content);
      expect(await packGhostDir(dir), relativePath).toMatchObject({
        ok: false,
        errorCode: 'MANIFEST_INVALID',
      });
    }
  });

  it('缺 MANUAL.md 与手册目录内符号链接会在打包期拒绝', async () => {
    const manifest = {
      ...GOOD_MANIFEST,
      manual: { items: [{ dir: 'manual', name: 'overview', description: '总览' }] },
    };
    const missing = await makeSrcDir({
      'ghost.json': JSON.stringify(manifest),
      'main.js': '// brain',
      'manual/other.md': '# 其它',
    });
    expect(await packGhostDir(missing)).toMatchObject({ ok: false, errorCode: 'ENTRY_MISSING' });

    if (canSymlink) {
      const dir = path.join(workDir, 'manual-link');
      await fs.promises.mkdir(path.join(dir, 'manual'), { recursive: true });
      await fs.promises.writeFile(path.join(dir, 'ghost.json'), JSON.stringify(manifest));
      await fs.promises.writeFile(path.join(dir, 'main.js'), '// brain');
      await fs.promises.writeFile(path.join(dir, 'manual/MANUAL.md'), '# 总览');
      const target = path.join(workDir, 'outside.md');
      await fs.promises.writeFile(target, '# 外部');
      await fs.promises.symlink(target, path.join(dir, 'manual/link.md'));
      expect(await packGhostDir(dir)).toMatchObject({
        ok: false,
        errorCode: 'MANIFEST_INVALID',
      });
    }
  });

  it('隐藏 Markdown 与隐藏目录沿用打包过滤规则，不入包也不触发变化误报', async () => {
    const manifest = {
      ...GOOD_MANIFEST,
      manual: { items: [{ dir: 'manual', name: 'overview', description: '总览' }] },
    };
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(manifest),
      'main.js': '// brain',
      'manual/MANUAL.md': '# 总览',
      'manual/visible.md': '# 可见正文',
      'manual/.draft.md': '# 草稿',
      'manual/.draft/hidden.md': '# 隐藏目录正文',
    });
    const packed = await packGhostDir(dir);
    expect(packed.ok, JSON.stringify(packed)).toBe(true);
    if (!packed.ok) return;
    const zip = await JSZip.loadAsync(await fs.promises.readFile(packed.cindyPath));
    expect(zip.file('manual/MANUAL.md')).not.toBeNull();
    expect(zip.file('manual/visible.md')).not.toBeNull();
    expect(zip.file('manual/.draft.md')).toBeNull();
    expect(zip.file('manual/.draft/hidden.md')).toBeNull();
  });

  it('MANUAL.md 入口必须逐字匹配，大小写不敏感文件系统也不能用 manual.md 冒充', async () => {
    const manifest = {
      ...GOOD_MANIFEST,
      manual: { items: [{ dir: 'manual', name: 'overview', description: '总览' }] },
    };
    const dir = await makeSrcDir({
      'ghost.json': JSON.stringify(manifest),
      'main.js': '// brain',
      'manual/manual.md': '# 错误大小写入口',
    });
    const lowercaseEntry = path.join(dir, 'manual/manual.md');
    const uppercaseEntry = path.join(dir, 'manual/MANUAL.md');
    const originalLstat = fs.promises.lstat.bind(fs.promises);
    const lstatSpy = vi.spyOn(fs.promises, 'lstat').mockImplementation(((
      target: fs.PathLike,
      options?: fs.StatOptions,
    ) => {
      if (String(target) === uppercaseEntry) {
        return originalLstat(lowercaseEntry, options as never);
      }
      return originalLstat(target, options as never);
    }) as typeof fs.promises.lstat);

    expect(await packGhostDir(dir)).toMatchObject({
      ok: false,
      errorCode: 'ENTRY_MISSING',
    });
    expect(lstatSpy.mock.calls.some(([target]) => String(target) === uppercaseEntry)).toBe(false);
  });

  it('制品中的 C0、DEL、反斜杠文件名和非法目录名在 Forge 侧直接拒绝', async () => {
    if (process.platform === 'win32') return;
    const manifest = {
      ...GOOD_MANIFEST,
      manual: { items: [{ dir: 'manual', name: 'overview', description: '总览' }] },
    };
    const cases = [
      { relativePath: `bad${String.fromCharCode(1)}name.md`, directory: false },
      { relativePath: `bad${String.fromCharCode(0x7f)}dir`, directory: true },
      { relativePath: 'bad\\windows.md', directory: false },
    ];
    for (const [index, testCase] of cases.entries()) {
      const dir = path.join(workDir, `manual-invalid-path-${index}`);
      await fs.promises.mkdir(path.join(dir, 'manual'), { recursive: true });
      await fs.promises.writeFile(path.join(dir, 'ghost.json'), JSON.stringify(manifest));
      await fs.promises.writeFile(path.join(dir, 'main.js'), '// brain');
      await fs.promises.writeFile(path.join(dir, 'manual/MANUAL.md'), '# 总览');
      const invalidPath = path.join(dir, 'manual', testCase.relativePath);
      if (testCase.directory) {
        await fs.promises.mkdir(invalidPath);
        await fs.promises.writeFile(path.join(invalidPath, 'nested.md'), '# invalid');
      } else {
        await fs.promises.writeFile(invalidPath, '# invalid');
      }
      expect(await packGhostDir(dir), testCase.relativePath).toMatchObject({
        ok: false,
        errorCode: 'MANIFEST_INVALID',
      });
    }
  });
});

it('packs the named Host UI author example through the original packer', async () => {
  const dir = path.join(workDir, 'host-ui-example');
  await fs.promises.cp(new URL('../../../../resources/system-skills/cindy-plugin-creator/references/examples/interactive-pages/host-ui/', import.meta.url), dir, { recursive: true });
  const packed = await packGhostDir(dir);
  expect(packed).toMatchObject({ ok: true, manifest: { mcpApps: {
    ui: { tools: { refresh: { visibility: ['app'] } } },
    host: { views: [{ id: 'board', scope: 'global' }, { id: 'task-board', scope: 'task' }] },
  } } });
});

it('packs the shared page, defaults its version floor, and rejects missing HTML or a low floor', async () => {
  const base = { ...GOOD_MANIFEST, schemaVersion: 3, slots: undefined,
    network: { hosts: ['http://127.0.0.1:48731', 'ws://127.0.0.1:48731'] },
    mcpApps: { ui: { resources: [{
            uri: "ui://planner",
            file: 'ui/planner.html',
            csp: { connectDomains: ['ws://127.0.0.1:48731'], resourceDomains: ['http://127.0.0.1:48731'] }
        }], tools: { do_thing: { resourceUri: "ui://planner" } } } } };
  const dir = await makeSrcDir({ 'ghost.json': JSON.stringify(base), 'main.js': '/* fixture */', 'ui/planner.html': '<html>Planner</html>' });
  const result = await packGhostDir(dir);
  expect(result).toMatchObject({ ok: true, manifest: { mcpApps: base.mcpApps, minCindyVersion: PLUGIN_UI_MIN_CINDY_VERSION } });
  for (const [minCindyVersion, allowed] of [
    ['0.1.122-beta', true], ['0.1.122-beta.1', true], ['0.1.122', true],
    ['0.1.121-beta', false], ['0.1.121', false],
    ['0.1.120', false], ['0.1.120-beta', false],
  ] as const) {
    await fs.promises.writeFile(path.join(dir, 'ghost.json'), JSON.stringify({ ...base, minCindyVersion }));
    const packed = await packGhostDir(dir);
    expect(packed, minCindyVersion).toMatchObject(allowed
      ? { ok: true, manifest: { minCindyVersion } }
      : { ok: false, errorCode: 'MANIFEST_INVALID' });
  }
  await fs.promises.writeFile(path.join(dir, 'ghost.json'), JSON.stringify(base));
  await fs.promises.writeFile(path.join(dir, 'ui/planner.html'), 'x'.repeat(4 * 1024 * 1024 + 1));
  await expect(packGhostDir(dir)).resolves.toMatchObject({ ok: false, errorCode: 'MANIFEST_INVALID' });
  await fs.promises.unlink(path.join(dir, 'ui/planner.html'));
  await expect(packGhostDir(dir)).resolves.toMatchObject({ ok: false });
});

it.each([null, 'legacy', [], { ui: { resources: [{ uri: 'ui://bad', file: '../page.html' }], tools: { do_thing: {} } } }])(
  'refuses new author packages with malformed mcpApps %j', async mcpApps => {
    const dir = await makeSrcDir({ 'ghost.json': JSON.stringify({ ...GOOD_MANIFEST, schemaVersion: 3, slots: undefined, mcpApps }), 'main.js': '// fixture' });
    expect(await packGhostDir(dir)).toMatchObject({ ok: false, errorCode: 'MANIFEST_INVALID' });
  },
);
