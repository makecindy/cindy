import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const childProcess = vi.hoisted(() => ({
  execFile: null as null | ((file: string, args: string[], ...rest: unknown[]) => unknown),
}));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const custom = Symbol.for('nodejs.util.promisify.custom');
  const execFile = Object.assign(
    (...args: unknown[]) =>
      childProcess.execFile
        ? childProcess.execFile(...(args as [string, string[], ...unknown[]]))
        : (actual.execFile as (...a: unknown[]) => unknown)(...args),
    { [custom]: (actual.execFile as unknown as Record<symbol, unknown>)[custom] },
  );
  return { ...actual, execFile };
});

import {
  __clearMemoryScopeKeyCacheForTests,
  findMemoryScopeMatch,
  resolveMemoryScopeKey,
  type GitProbe,
} from './scope-resolver.js';
import { buildMemoryScopeKey } from './storage.js';

function gitAvailable(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe('findMemoryScopeMatch', () => {
  it('uses Windows path identity for a unique fallback and keeps exact matches ahead of aliases', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      const stored = { scopeKey: '/work/Tests/Project' };
      const alias = { scopeKey: '/work/tests/project' };
      expect(findMemoryScopeMatch([stored], '/WORK/TESTS/PROJECT')).toBe(stored);
      expect(findMemoryScopeMatch([stored, alias], stored.scopeKey)).toBe(stored);
      expect(findMemoryScopeMatch([stored, alias], '/WORK/TESTS/PROJECT')).toBeNull();
      expect(findMemoryScopeMatch([{ scopeKey: 'ssh:build:/work/Tests/Project' }], 'ssh:build:/work/tests/project')).toBeNull();
      expect(findMemoryScopeMatch([{ scopeKey: 'bot:Ops' }], 'bot:ops')).toBeNull();
      Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
      expect(findMemoryScopeMatch([stored], alias.scopeKey)).toBeNull();
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('keeps drive identities separate and only normalizes drive paths on Windows', () => {
    const projects = [
      { scopeKey: 'C:\\Repo\\Project' },
      { scopeKey: 'D:\\Repo\\Project' },
    ];
    expect(findMemoryScopeMatch(projects, 'c:/repo/project')).toBe(process.platform === 'win32' ? projects[0] : null);
    expect(findMemoryScopeMatch(projects, 'E:\\Repo\\Project')).toBeNull();
  });
});

beforeEach(() => {
  __clearMemoryScopeKeyCacheForTests();
});

describe('resolveMemoryScopeKey — SSH 与空输入旁路', () => {
  it('SSH remote 会话产出 ssh: 复合键且不 spawn git', async () => {
    let probeCalls = 0;
    const probe: GitProbe = async () => {
      probeCalls += 1;
      throw new Error('should not be called');
    };
    const key = await resolveMemoryScopeKey('/home/me/proj', 'my-host', { execGit: probe });
    expect(key).toBe(buildMemoryScopeKey('/home/me/proj', 'my-host'));
    expect(key).toBe('ssh:my-host:/home/me/proj');
    expect(probeCalls).toBe(0);
  });

  it('空 workingDir 原样返回', async () => {
    expect(await resolveMemoryScopeKey('')).toBe('');
  });

  it.each(['bot:cindy', 'ssh:my-host:%2Fhome%2Fme', 'user:account'])(
    '已是复合键 %s 时原样透传且不 spawn git',
    async (key) => {
      let probeCalls = 0;
      const probe: GitProbe = async () => {
        probeCalls += 1;
        throw new Error('should not be called');
      };
      await expect(resolveMemoryScopeKey(key, null, { execGit: probe })).resolves.toBe(key);
      expect(probeCalls).toBe(0);
    },
  );
});

const probeFor =
  (
    toplevel: string,
    gitDir: string,
    commonDir: string,
    mainRoot?: string,
    superproject = '',
  ): GitProbe =>
  async (args) => {
    if (args.includes('worktree')) {
      if (mainRoot === undefined) throw new Error('worktree list should not be spawned');
      return `worktree ${mainRoot}\n`;
    }
    return `${toplevel}\n${gitDir}\n${commonDir}\n${superproject}\n`;
  };

describe('resolveMemoryScopeKey — fake probe 回落与缓存', () => {
  const failingProbe =
    (makeErr: () => Error): GitProbe =>
    async () => {
      throw makeErr();
    };

  const probeFor =
    (
      toplevel: string,
      gitDir: string,
      commonDir: string,
      mainRoot?: string,
      superproject = '',
    ): GitProbe =>
    async (args) => {
      if (args.includes('worktree')) {
        if (mainRoot === undefined) throw new Error('worktree list should not be spawned');
        return `worktree ${mainRoot}\n`;
      }
      return `${toplevel}\n${gitDir}\n${commonDir}\n${superproject}\n`;
    };

  it.each([
    ['git 不存在 (ENOENT)', () => Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' })],
    ['非 git 目录 (exit 128)', () => Object.assign(new Error('not a git repository'), { code: 128 })],
    ['探测超时', () => Object.assign(new Error('timed out'), { killed: true })],
  ] as const)('%s → 返回本地目录', async (_label, makeErr) => {
    const cwd = path.resolve('/fake/dir/sub');
    expect(await resolveMemoryScopeKey(cwd, null, { execGit: failingProbe(makeErr) })).toBe(cwd);
  });

  it.each([
    ['普通 clone 的根', '/fake/checkout/.git', '/fake/checkout', path.resolve('/fake/checkout')],
    ['普通 clone 的子目录', '/fake/checkout/.git', '/fake/checkout/apps/a', path.resolve('/fake/checkout')],
    ['separate-git-dir checkout 的子目录', '/some/storage/.git', '/fake/checkout/apps/a', path.resolve('/fake/checkout')],
  ])('%s → 仓库根 (toplevel)', async (_label, gitDir, cwd, expected) => {
    const probe = probeFor('/fake/checkout', gitDir, gitDir);
    expect(await resolveMemoryScopeKey(cwd, null, { execGit: probe })).toBe(expected);
  });

  it.each([
    ['主仓内 submodule', '/main/mod', '/main/.git/modules/mod', '/main', path.resolve('/main')],
    ['linked worktree 内 submodule', '/wt/mod', '/main/.git/worktrees/wt/modules/mod', '/wt', path.resolve('/main')],
  ])('%s → 外层项目的主工作树根', async (_label, cwd, gitDir, superproject, expected) => {
    const probe = probeFor(cwd, gitDir, gitDir, '/main', superproject);
    expect(await resolveMemoryScopeKey(cwd, null, { execGit: probe })).toBe(expected);
  });

  it('linked worktree 内二级 submodule 沿 superproject 链归到最外层项目的主工作树根 (Codex #2399 P1)', async () => {
    const abs = (p: string) => path.resolve(p);
    const inner = abs('/wt/mod/inner');
    const parentMod = abs('/wt/mod');
    const wt = abs('/wt');
    const main = abs('/main');
    const byCwd: Record<string, { toplevel: string; gitDir: string; commonDir: string; superproject: string }> = {
      [inner]: {
        toplevel: inner,
        gitDir: abs('/main/.git/worktrees/wt/modules/mod/modules/inner'),
        commonDir: abs('/main/.git/worktrees/wt/modules/mod/modules/inner'),
        superproject: parentMod,
      },
      [parentMod]: {
        toplevel: parentMod,
        gitDir: abs('/main/.git/worktrees/wt/modules/mod'),
        commonDir: abs('/main/.git/worktrees/wt/modules/mod'),
        superproject: wt,
      },
      [wt]: {
        toplevel: wt,
        gitDir: abs('/main/.git/worktrees/wt'),
        commonDir: abs('/main/.git'),
        superproject: '',
      },
    };
    const probe: GitProbe = async (args, cwd) => {
      if (args.includes('worktree')) {
        if (path.normalize(cwd) !== wt) throw new Error(`worktree list asked at ${cwd}`);
        return `worktree ${main}\n`;
      }
      const rec = byCwd[path.normalize(cwd)] ?? byCwd[cwd];
      if (!rec) throw new Error(`unexpected cwd ${cwd}`);
      return `${rec.toplevel}\n${rec.gitDir}\n${rec.commonDir}\n${rec.superproject}\n`;
    };
    expect(await resolveMemoryScopeKey(inner, null, { execGit: probe })).toBe(main);
  });

  it.each([
    ['bare repo 的 linked worktree', '/fake/repo.git/worktrees/x', '/fake/repo.git', undefined],
    ['worktree list 取不到主工作树', '/main/.git/worktrees/w', '/main/.git', ''],
  ])('%s → 该 worktree 自己的根', async (_label, gitDir, commonDir, worktreeList) => {
    const probe: GitProbe = async (args) => {
      if (args.includes('worktree')) {
        if (worktreeList === undefined) throw new Error('worktree list should not be spawned');
        return `${worktreeList}\n`;
      }
      return `/fake/wt\n${gitDir}\n${commonDir}\n`;
    };
    expect(await resolveMemoryScopeKey('/fake/wt/apps/a', null, { execGit: probe })).toBe(
      path.resolve('/fake/wt'),
    );
  });

  it('主仓本身是 separate-git-dir 布局: linked worktree 归到真实主 checkout 的根', async () => {
    const probe = probeFor(
      '/fake/wt',
      '/storage/.git/worktrees/w',
      '/storage/.git',
      '/real/checkout',
    );
    expect(await resolveMemoryScopeKey('/fake/wt/apps/a', null, { execGit: probe })).toBe(
      path.resolve('/real/checkout'),
    );
  });

  it(
    '经符号链接进入仓库: 仓库根沿用调用方的路径写法',
    async () => {
      const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'scope-resolver-link-')));
      try {
        const physicalRepo = path.join(tmp, 'physical', 'repo');
        await fs.mkdir(path.join(physicalRepo, 'apps', 'a'), { recursive: true });
        await fs.symlink(path.join(tmp, 'physical'), path.join(tmp, 'link'), 'junction');
        const gitDir = path.join(physicalRepo, '.git');
        const probe = probeFor(physicalRepo, gitDir, gitDir);
        expect(
          await resolveMemoryScopeKey(path.join(tmp, 'link', 'repo', 'apps', 'a'), null, {
            execGit: probe,
          }),
        ).toBe(path.join(tmp, 'link', 'repo'));
      } finally {
        await fs.rm(tmp, { recursive: true, force: true });
      }
    },
  );

  it('cwd 与 git 报的仓库根对不上 (物理路径也对不上) → 用 git 报的仓库根', async () => {
    const probe = probeFor('/totally/other', '/totally/other/.git', '/totally/other/.git');
    expect(await resolveMemoryScopeKey('/fake/escape', null, { execGit: probe })).toBe(
      path.resolve('/totally/other'),
    );
  });

  it('同 cwd 重复解析只 spawn 一轮 git (正结果缓存)', async () => {
    const abs = (p: string) => (process.platform === 'win32' ? `C:${p}` : p);
    let calls = 0;
    const base = probeFor(
      abs('/repo/.cindy-worktrees/feat'),
      abs('/repo/.git/worktrees/feat'),
      abs('/repo/.git'),
      abs('/repo'),
    );
    const probe: GitProbe = async (args, cwd) => {
      calls += 1;
      return base(args, cwd);
    };
    const first = await resolveMemoryScopeKey(abs('/repo/.cindy-worktrees/feat/apps/a'), null, {
      execGit: probe,
    });
    const second = await resolveMemoryScopeKey(abs('/repo/.cindy-worktrees/feat/apps/a'), null, {
      execGit: probe,
    });
    expect(first).toBe(path.normalize(abs('/repo')));
    expect(second).toBe(first);
    expect(calls).toBe(2);
  });

  it('失败结果同样缓存 (负结果不重复 spawn)', async () => {
    let calls = 0;
    const probe: GitProbe = async () => {
      calls += 1;
      throw Object.assign(new Error('not a git repository'), { code: 128 });
    };
    await resolveMemoryScopeKey('/fake/neg-cache', null, { execGit: probe });
    await resolveMemoryScopeKey('/fake/neg-cache', null, { execGit: probe });
    expect(calls).toBe(1);
  });

  it('TTL 过期后重新探测', async () => {
    let calls = 0;
    let tick = 0;
    const base = probeFor('/repo/.wt/x', '/repo/.git/worktrees/x', '/repo/.git', '/repo');
    const probe: GitProbe = async (args, cwd) => {
      calls += 1;
      return base(args, cwd);
    };
    const now = () => tick;
    await resolveMemoryScopeKey('/repo/.wt/x', null, { execGit: probe, now });
    tick = 30_000;
    await resolveMemoryScopeKey('/repo/.wt/x', null, { execGit: probe, now });
    expect(calls).toBe(2);
    tick = 61_000;
    await resolveMemoryScopeKey('/repo/.wt/x', null, { execGit: probe, now });
    expect(calls).toBe(4);
  });

  it.skipIf(process.platform !== 'win32')('Windows 仓库根与子目录使用同一种路径分隔符', async () => {
    const probe = probeFor('C:/repo', 'C:/repo/.git', 'C:/repo/.git');
    expect(await resolveMemoryScopeKey('C:/repo', null, { execGit: probe })).toBe('C:\\repo');
    expect(await resolveMemoryScopeKey('C:\\repo\\sub', null, { execGit: probe })).toBe('C:\\repo');
  });

  it.skipIf(process.platform !== 'win32')(
    'Windows 风格路径: git 正斜杠输出 + 反斜杠 cwd 混合归一化',
    async () => {
      const probe = probeFor(
        'C:/repo/.cindy-worktrees/feat',
        'C:/repo/.git/worktrees/feat',
        'C:/repo/.git',
        'C:/repo',
      );
      const key = await resolveMemoryScopeKey('C:\\repo\\.cindy-worktrees\\feat\\apps\\a', null, {
        execGit: probe,
      });
      expect(key).toBe('C:\\repo');
    },
  );
});

describe('resolveMemoryScopeKey — Windows 探测超时', () => {
  it('taskkill 后管道仍被占住时也有界回落为 cwd', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scope-timeout-'));
    await fs.mkdir(path.join(dir, '.git'));
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    let gitStarted = false;
    childProcess.execFile = (file, _args, _options, callback) => {
      if (file === 'taskkill') {
        queueMicrotask(() => (callback as (error: Error | null) => void)(null));
        return {};
      }
      gitStarted = true;
      return { pid: 4242, exitCode: null, stdout: { destroy() {} }, stderr: { destroy() {} }, kill() {} };
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      let key: string | undefined;
      void resolveMemoryScopeKey(dir).then((value) => { key = value; });
      await vi.waitFor(() => expect(gitStarted).toBe(true));
      await vi.advanceTimersByTimeAsync(3_000);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(key).toBe(dir);
    } finally {
      Object.defineProperty(process, 'platform', platform);
      vi.useRealTimers();
      childProcess.execFile = null;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('signal 中止时立即 taskkill 探测树、不缓存回落 cwd，且不影响仍有活跃等待者的共享探测', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scope-abort-'));
    await fs.mkdir(path.join(dir, '.git'));
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    let taskkillPids: string[] = [];
    let gitCallback: ((error: Error | null, stdout: string) => void) | null = null;
    childProcess.execFile = (file, args, _options, callback) => {
      if (file === 'taskkill') {
        taskkillPids.push(args[1] ?? '');
        queueMicrotask(() => {
          (callback as (error: Error | null) => void)(null);
          gitCallback?.(new Error('killed'), '');
          gitCallback = null;
        });
        return {};
      }
      gitCallback = callback as (error: Error | null, stdout: string) => void;
      return { pid: 5151, exitCode: null, stdout: { destroy() {} }, stderr: { destroy() {} }, kill() {} };
    };
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      const controller = new AbortController();
      const abortedProbe = resolveMemoryScopeKey(dir, null, { signal: controller.signal });
      await vi.waitFor(() => expect(gitCallback).not.toBeNull());
      controller.abort();
      expect(await abortedProbe).toBe(dir);
      expect(taskkillPids).toEqual(['5151']);

      let reProbeCalls = 0;
      const reProbe = probeFor(dir, `${dir}/.git/worktrees/x`, `${dir}/../main/.git`, `${dir}/../main`);
      const freshKey = await resolveMemoryScopeKey(dir, null, {
        execGit: async (args, cwd) => {
          reProbeCalls += 1;
          return reProbe(args, cwd);
        },
      });
      expect(reProbeCalls).toBeGreaterThan(0);
      expect(freshKey).toBe(path.normalize(`${dir}/../main`));

      const sharedAbort = new AbortController();
      let sharedSignalAborted = false;
      let releaseShared!: () => void;
      const sharedGate = new Promise<void>((resolve) => { releaseShared = resolve; });
      const base = probeFor('/repo/.wt/x', '/repo/.git/worktrees/x', '/repo/.git', '/repo');
      const sharedProbe: GitProbe = async (args, cwd, sig) => {
        sig?.addEventListener('abort', () => { sharedSignalAborted = true; });
        await sharedGate;
        return base(args, cwd);
      };
      const first = resolveMemoryScopeKey('/repo/.wt/x', null, { execGit: sharedProbe, signal: sharedAbort.signal });
      const second = resolveMemoryScopeKey('/repo/.wt/x', null, { execGit: sharedProbe });
      sharedAbort.abort();
      expect(sharedSignalAborted).toBe(false);
      releaseShared();
      expect(await second).toBe(path.resolve('/repo'));
      expect(await first).toBe(path.resolve('/repo'));
    } finally {
      Object.defineProperty(process, 'platform', platform);
      childProcess.execFile = null;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!gitAvailable())('resolveMemoryScopeKey — 真实 Git smoke', () => {
  let tmpRoot: string | undefined;
  let repoRoot: string;
  let sub: string;

  beforeAll(async () => {
    tmpRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'scope-resolver-')));
    repoRoot = path.join(tmpRoot, 'repo');
    const wt = path.join(tmpRoot, 'wt');
    const git = (args: string[], cwd: string) =>
      execFileSync('git', args, { cwd, stdio: 'ignore' });
    await fs.mkdir(repoRoot, { recursive: true });
    git(['init'], repoRoot);
    git([
      '-c', 'user.email=test@example.com',
      '-c', 'user.name=scope-resolver-test',
      'commit', '--allow-empty', '-m', 'init',
    ], repoRoot);
    git(['worktree', 'add', '-b', 'wt-branch', wt], repoRoot);
    sub = path.join(wt, 'apps', 'a');
    await fs.mkdir(sub, { recursive: true });
  });

  afterAll(async () => {
    if (!tmpRoot) return;
    try {
      await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 3 });
    } catch {
    }
  });

  it('linked worktree 子目录 cwd → 主工作树根', async () => {
    expect(await resolveMemoryScopeKey(sub)).toBe(repoRoot);
  });

  it('仓库根带结尾分隔符 → 与从子目录解析出的是同一把钥匙', async () => {
    expect(await resolveMemoryScopeKey(`${repoRoot}${path.sep}`)).toBe(repoRoot);
  });

  it('仓库根后面跟着大量连续分隔符: 去干净, 仍是同一把钥匙', async () => {
    expect(await resolveMemoryScopeKey(`${repoRoot}${path.sep.repeat(20_000)}`)).toBe(repoRoot);
  });

  it.each([false, true])('Windows 本地路径归一化覆盖 Git 探测失败和无仓库目录（%s）', async (withFailingProbe) => {
    const plainDir = await fs.mkdtemp(path.join(os.tmpdir(), 'scope-win-alias-'));
    const location = withFailingProbe ? sub : plainDir;
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      const alias = [location, 'child', '..', '.', ''].join(path.sep);
      const options = withFailingProbe ? {
        execGit: async () => { throw new Error('Git unavailable'); },
      } : undefined;
      expect(await resolveMemoryScopeKey(alias, null, options)).toBe(location);
      expect(await resolveMemoryScopeKey(location, null, options)).toBe(location);
    } finally {
      Object.defineProperty(process, 'platform', platform);
      await fs.rm(plainDir, { recursive: true, force: true });
    }
  });

  it('Git 探测失败时保留工作目录作用域', async () => {
    const probe: GitProbe = async () => { throw new Error('git probe timed out'); };
    const options = { execGit: probe };
    expect(await resolveMemoryScopeKey(sub, null, options)).toBe(sub);
    expect(await resolveMemoryScopeKey(sub, null, options)).toBe(sub);
  });
});
