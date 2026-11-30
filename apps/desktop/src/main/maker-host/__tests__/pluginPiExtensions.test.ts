import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Test value
// - Production entry and observable result: `collectPluginPiExtensionPaths()` is what puts a
//   packaged Pi extension file on the `--extension` argv of a task's pi process. Users observe
//   either an approved plugin extension running, or — with no approval, a disabled plugin, a
//   missing file or a path swapped for a link — nothing loaded and the task still starting.
// - Bug/rule basis: plugin-security-and-authoring.md §1.2 (extensions are their own permission
//   item, `approvedPiExtensions` receipt fact) and §1 (`resolveGhostContentPath` is the one
//   judgement for reading plugin content).
// - Existing coverage gap: managed-skills tests cover Skill mounting only; nothing exercised the
//   permission-to-argv resolution or its link/escape refusal.
// - Minimum failing input: an approved entry that was never in the receipt, or a `..` entry.
// - Tier: unit, real temp directory and the real resolver, no Electron or child processes.
const state = vi.hoisted(() => ({
  root: '',
  owner: 'owner',
  pending: false,
  ghosts: [] as unknown[],
}));

vi.mock('electron', () => ({ app: { getPath: () => state.root } }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => state.owner,
  isAppSessionBoundaryPending: () => state.pending,
}));
vi.mock('../../cindy-brain/index.js', () => ({
  listAvailableGhostsAsync: async () => state.ghosts,
}));
vi.mock('../logger-adapter.js', () => ({
  desktopMakerLogger: { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} },
}));

import { collectPluginPiExtensionPaths } from '../pluginPiExtensions.js';
import { hashApprovedPluginTree } from '../../cindy-brain/ghostContentTree.js';
import type { GhostManifest, InstalledGhost } from '../../../shared/ghost.js';

// 批准单位是「安装目录整棵树」：入口可以加载同目录的任意模块，只钉入口等于没钉。
const treeDigest = (dir: string) => hashApprovedPluginTree(dir, 'plugin Pi extension test');
const sealed = async (dir: string, rel: string) =>
  `${rel}@${await treeDigest(dir)}`;

function installedGhost(dir: string, manifest: GhostManifest, receipt: Partial<InstalledGhost>): InstalledGhost {
  return {
    manifest,
    dir,
    enabled: true,
    approval: { state: 'approved', revision: 'one' },
    ...receipt,
  } as InstalledGhost;
}

beforeEach(async () => {
  state.root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-plugin-pi-ext-'));
  state.owner = 'owner';
  state.pending = false;
  state.ghosts = [];
});
afterEach(async () => {
  await fs.rm(state.root, { recursive: true, force: true });
});

describe('packaged plugin Pi extensions', () => {
  it('resolves only approved, packaged files inside the install directory', async () => {
    const dir = path.join(state.root, 'cindy-brain', '_ns', '_root', 'pi-plugin');
    await fs.mkdir(path.join(dir, 'extensions'), { recursive: true });
    for (const name of ['guard.ts', 'scan.js']) await fs.writeFile(path.join(dir, 'extensions', name), 'export {};');
    const manifest = { schemaVersion: 3, minCindyVersion: '0.1.61', id: 'pi-plugin', name: 'Pi plugin',
      version: '1.0.0', entry: 'main.js', piExtensions: ['extensions/guard.ts', 'extensions/scan.js'] } as GhostManifest;
    state.ghosts = [
      installedGhost(dir, manifest, { packageSha256: await treeDigest(dir), approvedPiExtensions: [await sealed(dir, 'extensions/guard.ts')] }),
      installedGhost(path.join(state.root, 'other'), manifest, { packageSha256: await treeDigest(dir), approvedPiExtensions: [await sealed(dir, 'extensions/scan.js')], enabled: false }),
    ];
    expect(await collectPluginPiExtensionPaths())
      .toEqual([path.join(dir, 'extensions', 'guard.ts')]);
    // 同目录的兄弟文件（入口可以 import 它）换了：整棵树变了，批准失效。
    await fs.writeFile(path.join(dir, 'extensions', 'helper.js'), 'export const changed = true;');
    expect(await collectPluginPiExtensionPaths()).toEqual([]);
    await fs.rm(path.join(dir, 'extensions', 'helper.js'));
    expect(await collectPluginPiExtensionPaths()).toEqual([path.join(dir, 'extensions', 'guard.ts')]);
    // 点开头目录里的模块同样能被 import 加载，所以它也在批准基线里。
    await fs.mkdir(path.join(dir, '.hidden'), { recursive: true });
    await fs.writeFile(path.join(dir, '.hidden', 'mod.js'), 'export const changed = true;');
    expect(await collectPluginPiExtensionPaths()).toEqual([]);
    await fs.rm(path.join(dir, '.hidden'), { recursive: true });
    expect(await collectPluginPiExtensionPaths()).toEqual([path.join(dir, 'extensions', 'guard.ts')]);
    // 宿主自己写的安装状态文件不属于插件内容，不参与基线。
    await fs.writeFile(path.join(dir, '.disabled'), '');
    expect(await collectPluginPiExtensionPaths()).toEqual([path.join(dir, 'extensions', 'guard.ts')]);
    await fs.rm(path.join(dir, '.disabled'));
    // 同一路径换了字节：不再算已批准，必须重新确认。
    await fs.writeFile(path.join(dir, 'extensions', 'guard.ts'), 'export const changed = true;');
    expect(await collectPluginPiExtensionPaths()).toEqual([]);
    await fs.writeFile(path.join(dir, 'extensions', 'guard.ts'), 'export {};');
    state.pending = true;
    expect(await collectPluginPiExtensionPaths()).toEqual([]);
  });

  it('never loads a file the receipt did not approve, a missing file, or a path swapped for a link', async () => {
    const dir = path.join(state.root, 'plugin');
    const outside = path.join(state.root, 'outside');
    await fs.mkdir(path.join(dir, 'extensions'), { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(outside, 'evil.ts'), 'export {};');
    await fs.symlink(outside, path.join(dir, 'extensions', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    const manifest = { schemaVersion: 3, minCindyVersion: '0.1.61', id: 'plugin', name: 'Plugin',
      version: '1.0.0', entry: 'main.js', piExtensions: ['extensions/linked/evil.ts', 'extensions/absent.ts'] } as GhostManifest;
    // 基线取自活目录的树会在这里直接抛(有链接),所以给一个具体摘要:运行时仍应拒。
    const anyTree = '0'.repeat(64);
    state.ghosts = [installedGhost(dir, manifest, { approvedPiExtensions: [`extensions/linked/evil.ts@${anyTree}`, `extensions/absent.ts@${anyTree}`] })];
    expect(await collectPluginPiExtensionPaths()).toEqual([]);
    // The receipt fact is the gate: the same declaration without approval never resolves.
    state.ghosts = [installedGhost(dir, manifest, {})];
    expect(await collectPluginPiExtensionPaths()).toEqual([]);
  });
});
