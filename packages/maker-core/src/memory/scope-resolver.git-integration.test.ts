import { execFileSync } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import DatabaseCtor from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MakerMemoryManager } from './manager.js';
import {
  __clearMemoryScopeKeyCacheForTests,
  resolveMemoryScopeKey,
} from './scope-resolver.js';
import { memoryScopeDirName, sanitizeWorkdir } from './storage.js';
import type { Logger } from '../interfaces/logger.js';

function gitAvailable(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

beforeEach(() => {
  __clearMemoryScopeKeyCacheForTests();
});

describe.skipIf(!gitAvailable())('resolveMemoryScopeKey — 真实临时 git 仓库矩阵', () => {
  async function makeFixture() {
    const tmpRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'scope-resolver-')));
    const repoRoot = path.join(tmpRoot, 'repo');
    const wt1 = path.join(tmpRoot, 'wt1');
    const wt2 = path.join(tmpRoot, 'wt2');
    const git = (args: string[], cwd: string) =>
      execFileSync('git', args, { cwd, stdio: 'ignore' });

    await fs.mkdir(repoRoot, { recursive: true });
    git(['init'], repoRoot);
    git(['config', 'user.email', 'test@example.com'], repoRoot);
    git(['config', 'user.name', 'scope-resolver-test'], repoRoot);
    git(['commit', '--allow-empty', '-m', 'init'], repoRoot);
    git(['worktree', 'add', '-b', 'wt1-branch', wt1], repoRoot);
    git(['worktree', 'add', '-b', 'wt2-branch', wt2], repoRoot);
    await fs.mkdir(path.join(repoRoot, 'apps', 'a'), { recursive: true });
    await fs.mkdir(path.join(repoRoot, 'apps', 'b'), { recursive: true });
    await fs.mkdir(path.join(wt1, 'apps', 'a'), { recursive: true });
    await fs.mkdir(path.join(wt2, 'apps', 'a'), { recursive: true });
    await fs.mkdir(path.join(wt1, 'apps', 'only-in-wt'), { recursive: true });

    const cleanup = async () => {
      try {
        await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 3 });
      } catch {
      }
    };
    return { tmpRoot, repoRoot, wt1, wt2, git, cleanup };
  }

  it('uses the destination repository root for a link directly into another repository’s subdirectory', async () => {
    const { tmpRoot, repoRoot, git, cleanup } = await makeFixture();
    try {
      const outerRepo = path.join(tmpRoot, 'outer');
      await fs.mkdir(outerRepo);
      git(['init'], outerRepo);
      const alias = path.join(outerRepo, 'alias');
      await fs.symlink(path.join(repoRoot, 'apps', 'a'), alias, 'junction');
      expect(await resolveMemoryScopeKey(alias)).toBe(repoRoot);
    } finally {
      await cleanup();
    }
  });

  it('仓库内任何 cwd (主仓 / linked worktree, 根 / 子目录) → 主工作树根', async () => {
    const f = await makeFixture();
    try {
      const cwds: Array<[label: string, cwd: string]> = [
        ['主仓根', f.repoRoot],
        ['主仓子目录', path.join(f.repoRoot, 'apps', 'b')],
        ['linked worktree 根', f.wt1],
        ['linked worktree 子目录', path.join(f.wt1, 'apps', 'a')],
        ['只在 worktree 里存在的子目录', path.join(f.wt1, 'apps', 'only-in-wt')],
        ['另一个 linked worktree 的子目录', path.join(f.wt2, 'apps', 'a')],
      ];
      for (const [label, cwd] of cwds) {
        expect(await resolveMemoryScopeKey(cwd), label).toBe(f.repoRoot);
      }
    } finally {
      await f.cleanup();
    }
  });

  it('git clone --separate-git-dir 的 checkout: 仓库根是它自己的 toplevel (Codex review 第一轮场景)', async () => {
    const f = await makeFixture();
    try {
      const storage = path.join(f.tmpRoot, 'storage', '.git');
      const checkout = path.join(f.tmpRoot, 'separate-checkout');
      await fs.mkdir(path.dirname(storage), { recursive: true });
      f.git(['clone', '--separate-git-dir', storage, f.repoRoot, checkout], f.tmpRoot);
      const sub = path.join(checkout, 'apps', 'a');
      await fs.mkdir(sub, { recursive: true });
      expect(await resolveMemoryScopeKey(checkout)).toBe(checkout);
      expect(await resolveMemoryScopeKey(sub)).toBe(checkout);
    } finally {
      await f.cleanup();
    }
  });

  it('主仓是 clone --separate-git-dir (无 core.worktree 指针): linked worktree 跟随 git worktree list 的 canonical 答案 (已知限制)', async () => {
    const f = await makeFixture();
    try {
      const storage = path.join(f.tmpRoot, 'storage2', '.git');
      const main = path.join(f.tmpRoot, 'separate-main');
      const wt3 = path.join(f.tmpRoot, 'wt3');
      await fs.mkdir(path.dirname(storage), { recursive: true });
      f.git(['clone', '--separate-git-dir', storage, f.repoRoot, main], f.tmpRoot);
      f.git(['worktree', 'add', '-b', 'wt3-branch', wt3], main);
      const sub = path.join(wt3, 'apps', 'a');
      await fs.mkdir(sub, { recursive: true });
      const canonical = path.dirname(storage);
      expect(await resolveMemoryScopeKey(wt3)).toBe(canonical);
      expect(await resolveMemoryScopeKey(sub)).toBe(canonical);
    } finally {
      await f.cleanup();
    }
  });

  it('bare repo 的 linked worktree: 没有主工作树可归, 用该 worktree 自己的根', async () => {
    const f = await makeFixture();
    try {
      const bare = path.join(f.tmpRoot, 'bare.git');
      const bareWt = path.join(f.tmpRoot, 'bare-wt');
      f.git(['clone', '--bare', f.repoRoot, bare], f.tmpRoot);
      f.git(['worktree', 'add', '-b', 'bare-wt-branch', bareWt], bare);
      const sub = path.join(bareWt, 'apps', 'a');
      await fs.mkdir(sub, { recursive: true });
      expect(await resolveMemoryScopeKey(bareWt)).toBe(bareWt);
      expect(await resolveMemoryScopeKey(sub)).toBe(bareWt);
    } finally {
      await f.cleanup();
    }
  });

  it('submodule (主仓内 / linked worktree 内初始化过的) → 外层项目的主工作树根 (Codex #2399 P1)', async () => {
    const tmpRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'scope-resolver-sub-')));
    const subRepo = path.join(tmpRoot, 'sub');
    const repoRoot = path.join(tmpRoot, 'repo');
    const wt = path.join(tmpRoot, 'wt');
    const git = (args: string[], cwd: string, extraEnv?: NodeJS.ProcessEnv) =>
      execFileSync('git', args, {
        cwd,
        stdio: 'ignore',
        env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
      });
    try {
      await fs.mkdir(subRepo, { recursive: true });
      git(['init'], subRepo);
      git(['config', 'user.email', 'test@example.com'], subRepo);
      git(['config', 'user.name', 'scope-resolver-test'], subRepo);
      await fs.writeFile(path.join(subRepo, 'README'), 'sub\n');
      git(['add', '.'], subRepo);
      git(['commit', '-m', 'sub'], subRepo);

      await fs.mkdir(repoRoot, { recursive: true });
      git(['init'], repoRoot);
      git(['config', 'user.email', 'test@example.com'], repoRoot);
      git(['config', 'user.name', 'scope-resolver-test'], repoRoot);
      git(['-c', 'protocol.file.allow=always', 'submodule', 'add', subRepo, 'mod'], repoRoot);
      git(['commit', '-m', 'add sub'], repoRoot);
      git(['worktree', 'add', '-b', 'wt-branch', wt], repoRoot);
      git(['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init'], wt);

      expect(await resolveMemoryScopeKey(path.join(wt, 'mod'))).toBe(repoRoot);
      expect(await resolveMemoryScopeKey(path.join(repoRoot, 'mod'))).toBe(repoRoot);
    } finally {
      try {
        await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 3 });
      } catch {
      }
    }
  }, 20_000);

  it('二级 submodule (主仓内 / linked worktree 内) → 最外层项目的主工作树根 (Codex #2399 P1)', async () => {
    const tmpRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'scope-resolver-nested-sub-')));
    const innerRepo = path.join(tmpRoot, 'inner');
    const midRepo = path.join(tmpRoot, 'mid');
    const repoRoot = path.join(tmpRoot, 'repo');
    const wt = path.join(tmpRoot, 'wt');
    const git = (args: string[], cwd: string) =>
      execFileSync('git', args, {
        cwd,
        stdio: 'ignore',
        env: { ...process.env, GIT_ALLOW_PROTOCOL: 'file' },
      });
    try {
      await fs.mkdir(innerRepo, { recursive: true });
      git(['init'], innerRepo);
      git(['config', 'user.email', 'test@example.com'], innerRepo);
      git(['config', 'user.name', 'scope-resolver-test'], innerRepo);
      await fs.writeFile(path.join(innerRepo, 'README'), 'inner\n');
      git(['add', '.'], innerRepo);
      git(['commit', '-m', 'inner'], innerRepo);

      await fs.mkdir(midRepo, { recursive: true });
      git(['init'], midRepo);
      git(['config', 'user.email', 'test@example.com'], midRepo);
      git(['config', 'user.name', 'scope-resolver-test'], midRepo);
      git(['-c', 'protocol.file.allow=always', 'submodule', 'add', innerRepo, 'inner'], midRepo);
      git(['commit', '-m', 'add inner'], midRepo);

      await fs.mkdir(repoRoot, { recursive: true });
      git(['init'], repoRoot);
      git(['config', 'user.email', 'test@example.com'], repoRoot);
      git(['config', 'user.name', 'scope-resolver-test'], repoRoot);
      git(['-c', 'protocol.file.allow=always', 'submodule', 'add', midRepo, 'mod'], repoRoot);
      git(['commit', '-m', 'add mid'], repoRoot);
      git(['worktree', 'add', '-b', 'wt-nested', wt], repoRoot);
      git(['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--recursive'], wt);

      expect(await resolveMemoryScopeKey(path.join(wt, 'mod', 'inner'))).toBe(repoRoot);
      expect(await resolveMemoryScopeKey(path.join(repoRoot, 'mod', 'inner'))).toBe(repoRoot);
    } finally {
      try {
        await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 3 });
      } catch {
      }
    }
  }, 15_000);

  it('非 git 目录原样返回', async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'scope-resolver-nogit-')));
    try {
      expect(await resolveMemoryScopeKey(dir)).toBe(dir);
    } finally {
      try {
        await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
      } catch {
      }
    }
  });
});

describe.skipIf(!gitAvailable())('MakerMemoryManager — 旧子目录记忆并入仓库根 (真实 Git)', () => {
  const noopLogger: Logger = {
    trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {},
    child: () => noopLogger,
  };
  const RECEIPT = '.cindy-memory-merged-v1.json';

  let tmpRoot: string;
  let ownerRoot: string;
  let repo: string;
  let sub: string;
  let nested: string;
  let managers: MakerMemoryManager[];

  function launch(): MakerMemoryManager {
    const manager = new MakerMemoryManager({
      basePath: ownerRoot,
      sqliteFactory: (filePath) => new DatabaseCtor(filePath),
      agents: {},
      logger: noopLogger,
      initialEnabled: true,
    });
    managers.push(manager);
    return manager;
  }

  const legacyDir = (scopeKey: string) =>
    path.join(ownerRoot, 'maker-memory', memoryScopeDirName(scopeKey));
  const note = (name: string, body: string) => ({
    type: 'project' as const, name, title: `title-${name}`, description: `about ${name}`, body,
  });
  const filenames = async (manager: MakerMemoryManager) =>
    (await (await manager.getStore(repo)).list()).map((r) => r.filename);

  beforeEach(async () => {
    managers = [];
    tmpRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'memory-subscope-merge-')));
    ownerRoot = path.join(tmpRoot, 'owner');
    repo = path.join(tmpRoot, 'repo');
    sub = path.join(repo, 'sub');
    nested = path.join(repo, 'vendor', 'nested');
    await fs.mkdir(sub, { recursive: true });
    await fs.mkdir(nested, { recursive: true });
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['init'], { cwd: nested, stdio: 'ignore' });

    const before = launch();
    await (await before.getStore(repo)).write(note('note', 'root says A'));
    const subStore = await before.getStore(sub);
    await subStore.write(note('note', 'sub says B'));
    await subStore.write(note('only-sub', 'only in sub'));
    await (await before.getStore(nested)).write(note('nested-only', 'belongs to nested repo'));
    before.dispose();
  });

  afterEach(async () => {
    for (const manager of managers) manager.dispose();
    try {
      await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 3 });
    } catch {
    }
  });

  it('首次打开仓库根: 子目录的记忆并入, 同名不同内容换名并入, 来源保留并留下回执', async () => {
    const store = await launch().getStore(repo);

    expect((await store.list()).map((r) => r.filename)).toEqual([
      'project_note.md', 'project_note-2.md', 'project_only-sub.md',
    ]);
    expect((await store.read('project_note.md')).body.trim()).toBe('root says A');
    expect((await store.read('project_note-2.md')).body.trim()).toBe('sub says B');
    expect(await store.getIndex()).toContain('[project_only-sub.md]');

    const source = legacyDir(sub);
    expect(existsSync(path.join(source, 'project_note.md'))).toBe(true);
    expect(existsSync(path.join(source, 'project_only-sub.md'))).toBe(true);
    expect(JSON.parse(await fs.readFile(path.join(source, RECEIPT), 'utf8'))).toMatchObject({
      mergedInto: repo,
    });
  });

  it('再次打开不产生副本: 有回执时跳过来源; 回执丢失时靠同内容比对', async () => {
    const expected = ['project_note.md', 'project_note-2.md', 'project_only-sub.md'];
    expect(await filenames(launch())).toEqual(expected);
    expect(await filenames(launch())).toEqual(expected);
    await fs.rm(path.join(legacyDir(sub), RECEIPT));
    expect(await filenames(launch())).toEqual(expected);
  });

  it.each(['list', 'store', 'digests'])('retires an open nested repository after merging via %s', async (entry) => {
    const manager = launch();
    const gitDir = path.join(nested, '.git');
    const backup = path.join(tmpRoot, 'backup');
    const key = await resolveMemoryScopeKey(nested);
    const original = await manager.getStore(key);
    expect(await original.list()).toHaveLength(1);
    await fs.rename(gitDir, backup);
    __clearMemoryScopeKeyCacheForTests();
    if (entry === 'list') await manager.listScopes();
    else await manager.getStore(await resolveMemoryScopeKey(nested));
    expect(await filenames(manager)).toContain('project_nested-only.md');
    if (entry === 'digests') await expect(manager.resetDigests()).resolves.toEqual({ removedCount: 0 });
    await expect(original.write(note('stale', 'stalecanary'))).rejects.toMatchObject({ code: 'not-ready' });
    await fs.rename(backup, gitDir);
    __clearMemoryScopeKeyCacheForTests();
    const restored = await resolveMemoryScopeKey(nested);
    expect(restored).toBe(key);
    await manager.write(restored, note('fresh', 'freshcanary'));
    manager.dispose();
    const reopened = launch();
    expect(await (await reopened.getStore(restored)).search('freshcanary')).toHaveLength(1);
    expect(await (await reopened.getStore(repo)).search('freshcanary')).toEqual([]);
  });

  it('allows a merged folder to become an independent repository without reviving the source', async () => {
    const parent = launch();
    await parent.listScopes();
    parent.dispose();
    const source = legacyDir(sub);
    const receipt = await fs.readFile(path.join(source, RECEIPT), 'utf8');
    execFileSync('git', ['init', '-q'], { cwd: sub, stdio: 'ignore' });
    __clearMemoryScopeKeyCacheForTests();
    const key = await resolveMemoryScopeKey(sub);
    expect(key).toBe(sub);
    const child = launch();
    expect(await child.getStore(key, { createIfMissing: false })).toBeNull();
    await child.write(key, note('independent', 'childcanary'));
    child.dispose();
    const reopened = launch();
    expect(await reopened.listScopes()).toContainEqual({ scopeKey: sub, kind: 'project', count: 1 });
    expect(await (await reopened.getStore(sub)).search('childcanary')).toHaveLength(1);
    expect(await (await reopened.getStore(repo)).search('childcanary')).toEqual([]);
    expect(await filenames(reopened)).toContain('project_only-sub.md');
    expect(await fs.readFile(path.join(source, RECEIPT), 'utf8')).toBe(receipt);
    expect(existsSync(path.join(source, 'project_only-sub.md'))).toBe(true);
  });

  it('子目录已不存在: 按最近一层还在的上级目录判断, 仍并入仓库根', async () => {
    await fs.rm(sub, { recursive: true, force: true });
    expect(await filenames(launch())).toContain('project_only-sub.md');
  });

  it('嵌套的独立仓库不并入: 它今天解析到的是自己, 不是外层仓库', async () => {
    expect(await filenames(launch())).not.toContain('project_nested-only.md');
    expect(existsSync(path.join(legacyDir(nested), RECEIPT))).toBe(false);
    expect(await (await launch().getStore(nested)).list()).toHaveLength(1);
  });

  it('shares the main store with a linked worktree and isolates an independently initialized repository', async () => {
    const linked = path.join(tmpRoot, 'linked');
    execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com',
      'commit', '--allow-empty', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['worktree', 'add', '--detach', linked], { cwd: repo, stdio: 'ignore' });
    const manager = launch();
    const store = await manager.getStore(await resolveMemoryScopeKey(linked));
    expect(store).toBe(await manager.getStore(await resolveMemoryScopeKey(sub)));
    await store.write(note('shared', 'worktreecanary'));
    expect(await (await manager.getStore(repo)).search('worktreecanary')).toHaveLength(1);
    expect(await (await manager.getStore(await resolveMemoryScopeKey(nested))).search('worktreecanary')).toEqual([]);
  });

  it.each(['list', 'store'])('keeps a colliding legacy folder out of repository migration via %s', async (entry) => {
    const foreign = path.join(tmpRoot, 'repo-sub');
    const previous = path.join(ownerRoot, 'maker-memory', sanitizeWorkdir(foreign));
    expect(sanitizeWorkdir(foreign)).toBe(sanitizeWorkdir(sub));
    const before = launch();
    await before.write(foreign, note('foreign', 'foreigncanary'));
    before.dispose();
    await fs.rename(legacyDir(foreign), previous);
    const manager = launch();
    if (entry === 'list') await manager.listScopes();
    const store = await manager.getStore(repo);
    expect(await store.search('foreigncanary')).toEqual([]);
    expect(await store.list()).toHaveLength(3);
    expect(await (await manager.getStore(foreign)).search('foreigncanary')).toHaveLength(1);
    expect(existsSync(path.join(previous, RECEIPT))).toBe(false);
  });

  it('首次打开记忆页 (listScopes) 即可将旧子目录记忆并入仓库根，无需先打开该仓库的任务', async () => {
    const manager = launch();
    const scopes = await manager.listScopes();
    const projects = scopes.filter((s) => s.kind === 'project');
    expect(projects.some((s) => s.scopeKey === repo && s.count === 3)).toBe(true);
    expect(projects.some((s) => s.scopeKey === sub)).toBe(false);
    expect(projects.some((s) => s.scopeKey === nested && s.count === 1)).toBe(true);
  });
});
