import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const MUTATING_GHOST_CHANNELS = [
  'ghosts:restore-builtin',
] as const;

function handlerBlock(source: string, channel: string): string {
  const start = source.indexOf(`ipcMain.handle('${channel}'`);
  expect(start, `handler for ${channel} not found`).toBeGreaterThan(-1);
  const end = source.indexOf('\n  });', start);
  expect(end, `handler block for ${channel} has no terminator`).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe('ghost 写路径 IPC 的 owner 租约(源码契约)', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'index.ts'),
    'utf8',
  );

  for (const channel of MUTATING_GHOST_CHANNELS) {
    it(`${channel} 持租约且入口同步捕获 owner`, () => {
      const block = handlerBlock(source, channel);
      expect(block, `${channel} 缺 beginGhostMutation`).toContain('beginGhostMutation(');
      expect(block, `${channel} 缺 captureGhostMutationOwner`).toContain(
        'captureGhostMutationOwner()',
      );
    });
  }

  it('file and GitHub first installs share the owner lease', () => {
    expect(handlerBlock(source, 'ghosts:install')).toContain('installLocalFile(event.sender, captureGhostMutationOwner(),');
    const github = handlerBlock(source, 'ghosts:install-github-release');
    expect(github).toContain('installLocalFile(event.sender, owner, file,');
    expect(github.indexOf('captureGhostMutationOwner()')).toBeGreaterThan(-1);
    expect(github.indexOf('captureGhostMutationOwner()')).toBeLessThan(github.indexOf('return installGithubPluginRelease('));
    const start = source.indexOf('const installLocalFile = async (');
    expect(start).toBeGreaterThan(-1);
    expect(source.slice(start, source.indexOf('\n  };', start))).toContain('beginGhostMutation(mutationOwner)');
  });

  it('file and GitHub release updates share the owner lease and capture the owner before async work', () => {
    const update = handlerBlock(source, 'ghosts:update');
    expect(update).toContain('updateLocalFile(event.sender, captureGhostMutationOwner(),');
    const github = handlerBlock(source, 'ghosts:github-release');
    expect(github).toContain('return installGithubRelease(target, repository, owner, checked, expectedAssetId, event.sender)');
    expect(github.indexOf('captureGhostMutationOwner()')).toBeGreaterThan(-1);
    expect(github.indexOf('captureGhostMutationOwner()')).toBeLessThan(github.indexOf('await '));
    const releaseStart = source.indexOf('const installGithubRelease = (');
    expect(releaseStart).toBeGreaterThan(-1);
    expect(source.slice(releaseStart, source.indexOf('\n  };', releaseStart)))
      .toContain('updateLocalFile(sender, owner, file,');
    const start = source.indexOf('const updateLocalFile = async (');
    expect(start).toBeGreaterThan(-1);
    const shared = source.slice(start, source.indexOf('\n  };', start));
    expect(shared).toContain('beginGhostMutation(mutationOwner)');
    expect(shared).toMatch(/finally\s*\{\s*releaseMutation\(\)/);
  });

  it('a plugin-requested update captures its owner before the lookup and installs through the same guarded path', () => {
    const start = source.indexOf('const selfUpdate = createPluginSelfUpdate({');
    expect(start).toBeGreaterThan(-1);
    const block = source.slice(start, source.indexOf('\n  });', start));
    expect(block.indexOf('captureGhostMutationOwner()')).toBeGreaterThan(-1);
    expect(block.indexOf('captureGhostMutationOwner()')).toBeLessThan(block.indexOf('checkGithubRelease('));
    expect(block).toMatch(/installGithubRelease\(ghost, repository, owner, [^]*release\.assetId, null, beforeStop\)/);
    expect(source).toContain("sender === null ? { mode: 'automatic' } : {");
  });

  it('ghosts:set-enabled 同步委托共用入口，入口先持 owner 租约再异步修改', () => {
    const block = handlerBlock(source, 'ghosts:set-enabled');
    expect(block).toContain('assertTrustedAppRendererEvent(event)');
    expect(block).toContain('return setGhostEnabledForUser(id, enabled, expectedInstalledApproval)');
    expect(block).toContain('!isGhostInstallApprovalToken(expectedInstalledApproval)');
    expect(block).not.toMatch(/\bawait\b/);
    const start = source.indexOf('async function setGhostEnabledForUser(');
    expect(start).toBeGreaterThan(-1);
    const fn = source.slice(start, source.indexOf('\n}', start)).replace(/\/\/[^\n]*/g, '');
    const lease = fn.indexOf('beginGhostMutation(captureGhostMutationOwner())');
    expect(lease).toBeGreaterThan(-1);
    expect(lease).toBeLessThan(fn.indexOf('await '));
    expect(fn).toContain('return await manager.runExclusiveMutation(mutation => setPluginEnabled(');
    expect(fn).toContain('mutation.setEnabled(relId, next, approval, checkBeforeWrite, async () => {');
    expect(fn).toMatch(/finally\s*\{\s*releaseMutation\(\)/);
    const service = fs.readFileSync(path.join(__dirname, '..', 'pluginEnableService.ts'), 'utf8');
    expect(service.indexOf('ports.acquire(storagePart)')).toBeLessThan(service.indexOf('await ports.stop'));
    expect(service).toContain('installedGhostPhysicalRelId(target)');
    expect(service).toContain('installedGhostStoragePart(target)');
    expect(service).toMatch(/finally\s*\{\s*release\(\)/);
  });

  it('ghosts:uninstall 经 uninstallGhostAndCleanup 复核确认时的安装并持租约', () => {
    const block = handlerBlock(source, 'ghosts:uninstall');
    expect(block).toContain('uninstallGhostAndCleanup(');
    const outerStart = source.indexOf('export async function uninstallGhostAndCleanup');
    expect(outerStart).toBeGreaterThan(-1);
    const outer = source.slice(outerStart, source.indexOf('\n}', outerStart));
    expect(outer).toContain('return runGhostUninstall(');
    expect(outer).toContain('withInstallLock: withGhostInstallLock');
    expect(outer).toContain('beginMutation: beginGhostMutation');
    expect(outer).toContain('uninstallLocked: uninstallGhostAndCleanupLocked');
    const core = fs.readFileSync(path.join(__dirname, '..', 'ghostUninstallCore.ts'), 'utf8');
    const coreStart = core.indexOf('export async function runGhostUninstall(');
    expect(coreStart).toBeGreaterThan(-1);
    const run = core.slice(coreStart, core.indexOf('\n}', coreStart));
    expect(run).toContain('return ports.withInstallLock(identity.ghostId, async () => {');
    expect(run).toMatch(/const release = ports\.beginMutation\(\);\s*try\s*\{\s*await ports\.uninstallLocked\([^\n]+\);\s*\}\s*finally\s*\{\s*release\(\);\s*\}/);
    const start = source.indexOf('async function uninstallGhostAndCleanupLocked');
    expect(start).toBeGreaterThan(-1);
    const fn = source.slice(start, source.indexOf('\n}', start));
    expect(fn).toContain('installedGhostStoragePart(ghost)');
    expect(fn).toContain('beginGhostMutation(');
  });

  it('卸载按物理存储键清理寄存引用、近期使用及提醒，而非目录相对路径', () => {
    const start = source.indexOf('async function uninstallGhostAndCleanupLocked');
    const block = source.slice(start, source.indexOf('\n}', start));
    expect(block).toContain("removeRefs({ refKind: 'ghost-deposit', refId: storagePart })");
    expect(block).toContain('forgetGhostRecentUsage(storagePart)');
    expect(block).toContain('forgetGhostRecommendations(storagePart)');
    expect(block).toContain('extinguishGhostUnread(storagePart)');
    expect(block).toContain('badgeSlotSingleton?.forget(storagePart)');
  });

  it('市场装入/更新持租约(installOrUpdateMarketGhostPackage)', () => {
    const outerStart = source.indexOf('export async function installOrUpdateMarketGhostPackage');
    expect(outerStart).toBeGreaterThan(-1);
    const outer = source.slice(outerStart, source.indexOf('\n}', outerStart));
    expect(outer).toContain('withGhostInstallLock(');
    const start = source.indexOf('async function installOrUpdateMarketGhostPackageLocked');
    expect(start).toBeGreaterThan(-1);
    const block = source.slice(start, source.indexOf('\n}', start));
    expect(block).toContain('captureGhostMutationOwner()');
    expect(block).toContain('beginGhostMutation(');
  });
});
