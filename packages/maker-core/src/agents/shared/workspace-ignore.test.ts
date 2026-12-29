import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { captureProjectRoot, scanProjectAtResources, scanWorkspaceFileResources } from './palette-scanner.js';
import { WorkspaceDirectoryCache } from './workspace-directory-cache.js';
import {
  __clearWorkspaceIgnoreCacheForTesting,
  loadDirectoryIgnoreScope,
} from './workspace-ignore.js';

describe('workspace ignore rules in @ file scanning', () => {
  afterEach(() => {
    __clearWorkspaceIgnoreCacheForTesting();
    vi.restoreAllMocks();
  });

  it('skips Unity and common cache directories by default without entering them', async ({ onTestFinished }) => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ignore-defaults-')));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));

    const skippedDirs = [
      'Library',
      'Temp',
      'obj',
      'Logs',
      'UserSettings',
      '__pycache__',
      'AssetDepotOutput',
      'ChuangXiangEditorCache',
    ];
    for (const dir of skippedDirs) {
      await fs.mkdir(path.join(root, dir, 'nested'), { recursive: true });
      await fs.writeFile(path.join(root, dir, 'nested', 'noise.txt'), 'noise');
    }
    await fs.mkdir(path.join(root, 'Assets', 'Scripts'), { recursive: true });
    await fs.writeFile(path.join(root, 'Assets', 'Scripts', 'Config.cs'), 'class Config {}');
    await fs.mkdir(path.join(root, 'src', 'library'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'library', 'helper.ts'), 'export const helper = 1;');

    const readdirSpy = vi.spyOn(fs, 'readdir');
    const result = await scanWorkspaceFileResources(root, 100);
    const relPaths = result.items.map((item) => item.relPath);

    expect(relPaths).toContain('Assets/Scripts/Config.cs');
    expect(relPaths).toContain('src/library/helper.ts');
    for (const dir of skippedDirs) {
      expect(relPaths).not.toContain(dir);
      expect(relPaths.some((rel) => rel.startsWith(`${dir}/`))).toBe(false);
    }
    const readDirs = readdirSpy.mock.calls.map(([dir]) => String(dir));
    for (const dir of skippedDirs) {
      expect(readDirs).not.toContain(path.join(root, dir));
    }
  });

  it('honors .gitignore, .p4ignore, and .ignore with UTF-8 BOM and prunes ignored directories', async ({ onTestFinished }) => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ignore-files-')));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));

    await fs.writeFile(path.join(root, '.gitignore'), '\uFEFF/BuildOutput/\n*.csproj\n', 'utf8');
    await fs.writeFile(path.join(root, '.p4ignore'), '*.bak\n', 'utf8');
    await fs.writeFile(path.join(root, '.ignore'), 'ExtraGenerated/\n*.tmp\n', 'utf8');

    await fs.mkdir(path.join(root, 'BuildOutput', 'deep'), { recursive: true });
    await fs.writeFile(path.join(root, 'BuildOutput', 'deep', 'bundle.js'), '');
    await fs.mkdir(path.join(root, 'ExtraGenerated', 'deep'), { recursive: true });
    await fs.writeFile(path.join(root, 'ExtraGenerated', 'deep', 'gen.ts'), '');
    await fs.mkdir(path.join(root, 'Assets'), { recursive: true });
    await fs.writeFile(path.join(root, 'Assets', 'App.cs'), '');
    await fs.writeFile(path.join(root, 'Game.csproj'), '');
    await fs.writeFile(path.join(root, 'backup.bak'), '');
    await fs.writeFile(path.join(root, 'scratch.tmp'), '');

    const readdirSpy = vi.spyOn(fs, 'readdir');
    const result = await scanWorkspaceFileResources(root, 100);
    const relPaths = result.items.map((item) => item.relPath);

    expect(relPaths).toEqual(['Assets', 'Assets/App.cs']);
    const readDirs = readdirSpy.mock.calls.map(([dir]) => String(dir));
    expect(readDirs).not.toContain(path.join(root, 'BuildOutput'));
    expect(readDirs).not.toContain(path.join(root, 'ExtraGenerated'));
  });

  it('applies .ignore precedence over .gitignore and allows explicit negation overrides', async ({ onTestFinished }) => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ignore-negation-')));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));

    await fs.writeFile(
      path.join(root, '.gitignore'),
      '*.log\nartifacts/*\n!artifacts/keep.txt\n',
      'utf8',
    );
    await fs.writeFile(path.join(root, '.ignore'), '!important.log\n!Logs/\n', 'utf8');

    await fs.writeFile(path.join(root, 'debug.log'), '');
    await fs.writeFile(path.join(root, 'important.log'), '');
    await fs.mkdir(path.join(root, 'artifacts'), { recursive: true });
    await fs.writeFile(path.join(root, 'artifacts', 'drop.txt'), '');
    await fs.writeFile(path.join(root, 'artifacts', 'keep.txt'), '');
    await fs.mkdir(path.join(root, 'Logs'), { recursive: true });
    await fs.writeFile(path.join(root, 'Logs', 'audit.txt'), '');

    const result = await scanWorkspaceFileResources(root, 100);
    const relPaths = result.items.map((item) => item.relPath);

    expect(relPaths).toContain('important.log');
    expect(relPaths).not.toContain('debug.log');
    expect(relPaths).toContain('artifacts/keep.txt');
    expect(relPaths).not.toContain('artifacts/drop.txt');
    expect(relPaths).toContain('Logs');
    expect(relPaths).toContain('Logs/audit.txt');
  });

  it('scopes nested ignore files to their own subtrees and supports nested unignore', async ({ onTestFinished }) => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ignore-nested-')));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));

    await fs.writeFile(path.join(root, '.gitignore'), '*.log\n', 'utf8');
    await fs.mkdir(path.join(root, 'packages', 'app', 'generated'), { recursive: true });
    await fs.writeFile(path.join(root, 'packages', 'app', '.gitignore'), 'generated/\n', 'utf8');
    await fs.writeFile(path.join(root, 'packages', 'app', '.ignore'), '!keep.log\n', 'utf8');
    await fs.writeFile(path.join(root, 'packages', 'app', 'generated', 'hidden.ts'), '');
    await fs.writeFile(path.join(root, 'packages', 'app', 'keep.log'), '');
    await fs.writeFile(path.join(root, 'packages', 'app', 'skip.log'), '');

    await fs.mkdir(path.join(root, 'packages', 'other', 'generated'), { recursive: true });
    await fs.writeFile(path.join(root, 'packages', 'other', 'generated', 'visible.ts'), '');

    const result = await scanWorkspaceFileResources(root, 100);
    const relPaths = result.items.map((item) => item.relPath);

    expect(relPaths).toContain('packages/app/keep.log');
    expect(relPaths).not.toContain('packages/app/skip.log');
    expect(relPaths).not.toContain('packages/app/generated');
    expect(relPaths).not.toContain('packages/app/generated/hidden.ts');
    expect(relPaths).toContain('packages/other/generated/visible.ts');
  });

  it('reflects ignore file edits and deletions across cached directory scans', async ({ onTestFinished }) => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ignore-cache-')));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));

    const ignorePath = path.join(root, '.gitignore');
    await fs.writeFile(ignorePath, 'alpha.txt\n', 'utf8');
    await fs.writeFile(path.join(root, 'alpha.txt'), '');
    await fs.writeFile(path.join(root, 'beta.txt'), '');

    const cached = { key: root, directories: new WorkspaceDirectoryCache() };

    const first = await scanWorkspaceFileResources(root, 20, { cached });
    expect(first.items.map((item) => item.relPath)).toEqual(['beta.txt']);

    await fs.writeFile(ignorePath, 'beta.txt\n', 'utf8');
    const futureSeconds = (Date.now() + 10_000) / 1000;
    await fs.utimes(ignorePath, futureSeconds, futureSeconds);

    const second = await scanWorkspaceFileResources(root, 20, { cached });
    expect(second.items.map((item) => item.relPath)).toEqual(['alpha.txt']);

    await fs.rm(ignorePath);
    const third = await scanWorkspaceFileResources(root, 20, { cached });
    expect(third.items.map((item) => item.relPath)).toEqual(['alpha.txt', 'beta.txt']);
  });

  it('ignores symlinked ignore files and rejects replaced directories during project scans', async ({ onTestFinished }) => {
    const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ignore-security-')));
    onTestFinished(() => fs.rm(temp, { recursive: true, force: true }));

    const project = path.join(temp, 'project');
    const outside = path.join(temp, 'outside');
    await fs.mkdir(path.join(project, 'sub'), { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(outside, 'external-rules'), 'visible.txt\n', 'utf8');
    await fs.writeFile(path.join(project, 'visible.txt'), '');
    await fs.writeFile(path.join(project, 'sub', '.gitignore'), '*.tmp\n', 'utf8');
    await fs.writeFile(path.join(project, 'sub', 'keep.txt'), '');

    try {
      await fs.symlink(path.join(outside, 'external-rules'), path.join(project, '.gitignore'));
    } catch {
      await fs.writeFile(path.join(project, '.gitignore'), 'visible.txt\n', 'utf8');
      const originalLstat = fs.lstat.bind(fs);
      vi.spyOn(fs, 'lstat').mockImplementation((async (target: Parameters<typeof fs.lstat>[0], options?: Parameters<typeof fs.lstat>[1]) => {
        const stat = await originalLstat(target, options as never);
        if (path.resolve(String(target)) === path.join(project, '.gitignore')) {
          return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
            isFile: () => false,
            isSymbolicLink: () => true,
          });
        }
        return stat;
      }) as typeof fs.lstat);
    }

    const identity = await captureProjectRoot(project);
    const initial = await scanProjectAtResources(identity, false, 50, undefined, () => {});
    expect(initial.items.map((item) => item.relPath)).toContain('visible.txt');
    expect(initial.items.map((item) => item.relPath)).toContain('sub/keep.txt');

    vi.restoreAllMocks();
    const sub = path.join(project, 'sub');
    const moved = path.join(outside, 'moved-sub');
    await fs.rename(sub, moved);
    await fs.symlink(moved, sub, process.platform === 'win32' ? 'junction' : 'dir');

    const afterSwap = await scanProjectAtResources(identity, false, 50, 'keep', () => {});
    expect(afterSwap.items).toEqual([]);
  });

  it('bounds oversized ignore files and drops any truncated trailing line', async ({ onTestFinished }) => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ignore-large-')));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));

    const filler = '# ' + 'x'.repeat(100) + '\n';
    const oversized = 'ignored-early.txt\n' + filler.repeat(3000) + 'keep-after-limit.txt\n';
    await fs.writeFile(path.join(root, '.gitignore'), oversized, 'utf8');
    await fs.writeFile(path.join(root, 'ignored-early.txt'), '');
    await fs.writeFile(path.join(root, 'keep-after-limit.txt'), '');

    const result = await scanWorkspaceFileResources(root, 20);
    const relPaths = result.items.map((item) => item.relPath);
    expect(relPaths).not.toContain('ignored-early.txt');
    expect(relPaths).toContain('keep-after-limit.txt');
  });

  it('evaluates full wildcard ignore and Unicode negation rules under unified NFC form', async ({ onTestFinished }) => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ignore-unicode-')));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));

    const decomposedKeep = 'résumé.log'.normalize('NFD');
    const decomposedDir = 'café'.normalize('NFD');
    await fs.writeFile(
      path.join(root, '.gitignore'),
      '*.log\n!résumé.log\n!café/notes.log\n',
      'utf8',
    );
    await fs.writeFile(path.join(root, decomposedKeep), '');
    await fs.writeFile(path.join(root, 'drop.log'), '');
    await fs.mkdir(path.join(root, decomposedDir), { recursive: true });
    await fs.writeFile(path.join(root, decomposedDir, 'notes.log'), '');
    await fs.writeFile(path.join(root, decomposedDir, 'other.log'), '');
    await fs.writeFile(path.join(root, 'keep.txt'), '');

    const result = await scanWorkspaceFileResources(root, 20);
    const relPaths = result.items.map((item) => item.relPath);
    expect(relPaths).toContain(decomposedKeep);
    expect(relPaths).toContain(`${decomposedDir}/notes.log`);
    expect(relPaths).toContain('keep.txt');
    expect(relPaths).not.toContain('drop.log');
    expect(relPaths).not.toContain(`${decomposedDir}/other.log`);

    const nfdRuleRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ignore-nfd-rule-')));
    onTestFinished(() => fs.rm(nfdRuleRoot, { recursive: true, force: true }));
    await fs.writeFile(
      path.join(nfdRuleRoot, '.gitignore'),
      '*.log\n!résumé.log\n'.normalize('NFD'),
      'utf8',
    );
    await fs.writeFile(path.join(nfdRuleRoot, 'résumé.log'.normalize('NFC')), '');
    await fs.writeFile(path.join(nfdRuleRoot, 'drop.log'), '');

    const nfdResult = await scanWorkspaceFileResources(nfdRuleRoot, 20);
    expect(nfdResult.items.map((item) => item.relPath)).toEqual(['résumé.log'.normalize('NFC')]);
  });

  it('logs controlled throttled diagnostics for unexpected ignore-file failures without leaking raw details', async ({ onTestFinished }) => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ignore-diag-')));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));

    const ignorePath = path.join(root, '.gitignore');
    await fs.writeFile(ignorePath, 'secret-pattern/\n', 'utf8');

    const warnings: Array<{ msg: string; ctx?: Record<string, unknown> }> = [];
    const logger = {
      warn(msg: string, ctx?: Record<string, unknown>) {
        warnings.push({ msg, ctx });
      },
    };
    let now = 1_000;

    const enoentError = Object.assign(new Error('missing file'), { code: 'ENOENT' });
    const originalOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open').mockRejectedValueOnce(enoentError);
    await loadDirectoryIgnoreScope(root, '', ['.gitignore'], { logger, now: () => now });
    expect(warnings).toEqual([]);

    const eioError = Object.assign(
      new Error(`EIO reading ${ignorePath} containing secret-pattern/`),
      { code: 'EIO' },
    );
    openSpy.mockRejectedValue(eioError);

    await loadDirectoryIgnoreScope(root, '', ['.gitignore'], { logger, now: () => now });
    await loadDirectoryIgnoreScope(root, '', ['.gitignore'], { logger, now: () => now + 5_000 });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toEqual({
      msg: 'workspace ignore file fallback',
      ctx: { operation: 'workspace-ignore', stage: 'open', code: 'EIO' },
    });
    expect(JSON.stringify(warnings[0])).not.toContain('secret-pattern');
    expect(JSON.stringify(warnings[0])).not.toContain(root);

    now += 61_000;
    await loadDirectoryIgnoreScope(root, '', ['.gitignore'], { logger, now: () => now });
    expect(warnings).toHaveLength(2);

    const unknownError = new Error('unmapped failure with sensitive details');
    openSpy.mockRejectedValueOnce(unknownError);
    await loadDirectoryIgnoreScope(root, '', ['.gitignore'], { logger, now: () => now });
    expect(warnings).toHaveLength(3);
    expect(warnings[2]).toEqual({
      msg: 'workspace ignore file fallback',
      ctx: { operation: 'workspace-ignore', stage: 'open', code: 'FS_UNEXPECTED_ERROR' },
    });
    expect(JSON.stringify(warnings[2])).not.toContain('sensitive details');

    openSpy.mockImplementation(originalOpen);
    const recovered = await loadDirectoryIgnoreScope(root, '', ['.gitignore'], { logger, now: () => now });
    expect(recovered.ok).toBe(true);
    expect(recovered.ok && recovered.scope).not.toBeNull();

    const futureSeconds = (Date.now() + 20_000) / 1000;
    await fs.utimes(ignorePath, futureSeconds, futureSeconds);
    openSpy.mockRejectedValueOnce(eioError);
    await loadDirectoryIgnoreScope(root, '', ['.gitignore'], { logger, now: () => now + 1_000 });
    expect(warnings).toHaveLength(4);
    expect(warnings[3]?.ctx).toEqual({ operation: 'workspace-ignore', stage: 'open', code: 'EIO' });

    const futureSeconds2 = (Date.now() + 30_000) / 1000;
    await fs.utimes(ignorePath, futureSeconds2, futureSeconds2);
    const realHandle = await originalOpen(ignorePath, 0);
    const readError = Object.assign(new Error('disk read failure'), { code: 'EIO' });
    openSpy.mockResolvedValueOnce({
      stat: (options: Parameters<typeof realHandle.stat>[0]) => realHandle.stat(options),
      read: () => Promise.reject(readError),
      close: () => realHandle.close(),
    } as unknown as fs.FileHandle);
    await loadDirectoryIgnoreScope(root, '', ['.gitignore'], { logger, now: () => now + 2_000 });
    expect(warnings).toHaveLength(5);
    expect(warnings[4]?.ctx).toEqual({ operation: 'workspace-ignore', stage: 'read', code: 'EIO' });
  });
});
