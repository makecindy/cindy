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

  it('已是 bot: / ssh: 复合键时原样透传且不 spawn git', async () => {
    let probeCalls = 0;
    const probe: GitProbe = async () => {
      probeCalls += 1;
      throw new Error('should not be called');
    };
    await expect(resolveMemoryScopeKey('bot:cindy', null, { execGit: probe })).resolves.toBe('bot:cindy');
    await expect(
      resolveMemoryScopeKey('ssh:my-host:%2Fhome%2Fme', null, { execGit: probe }),
    ).resolves.toBe('ssh:my-host:%2Fhome%2Fme');
    expect(probeCalls).toBe(0);
  });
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

  it('git 不存在 (ENOENT) → 原样返回', async () => {
    const probe = failingProbe(() => Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }));
    expect(await resolveMemoryScopeKey('/fake/no-git', null, { execGit: probe })).toBe('/fake/no-git');
  });

  it('非 git 目录 (exit 128) → 原样返回', async () => {
    const probe = failingProbe(() => Object.assign(new Error('not a git repository'), { code: 128 }));
    expect(await resolveMemoryScopeKey('/fake/not-repo', null, { execGit: probe })).toBe(
      '/fake/not-repo',
    );
  });

  it('探测超时 → 原样返回', async () => {
    const probe = failingProbe(() => Object.assign(new Error('timed out'), { killed: true }));
    expect(await resolveMemoryScopeKey('/fake/timeout', null, { execGit: probe })).toBe(
      '/fake/timeout',
    );
  });

  it('separate-git-dir checkout (gitdir == common-dir 且 basename 为 .git) → 原样返回', async () => {
    const probe = probeFor('/fake/checkout', '/some/storage/.git', '/some/storage/.git');
    expect(await resolveMemoryScopeKey('/fake/checkout', null, { execGit: probe })).toBe(
      '/fake/checkout',
    );
  });

  it('主仓内 submodule (gitdir == common-dir + superproject == 主仓根) → 原样返回', async () => {
    const probe = probeFor(
      '/main/mod',
      '/main/.git/modules/mod',
      '/main/.git/modules/mod',
      '/main',
      '/main',
    );
    expect(await resolveMemoryScopeKey('/main/mod', null, { execGit: probe })).toBe('/main/mod');
  });

  it('linked worktree 内 submodule → 主仓 submodule 路径 (Codex #2399 P1)', async () => {
    const probe = probeFor(
      '/wt/mod',
      '/main/.git/worktrees/wt/modules/mod',
      '/main/.git/worktrees/wt/modules/mod',
      '/main',
      '/wt',
    );
    expect(await resolveMemoryScopeKey('/wt/mod', null, { execGit: probe })).toBe(
      path.join(path.resolve('/main'), 'mod'),
    );
  });

  it('linked worktree 内二级 submodule 沿 superproject 链归一到主仓 (Codex #2399 P1)', async () => {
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
      if (args.includes('worktree')) return `worktree ${main}\n`;
      const rec = byCwd[path.normalize(cwd)] ?? byCwd[cwd];
      if (!rec) throw new Error(`unexpected cwd ${cwd}`);
      return `${rec.toplevel}\n${rec.gitDir}\n${rec.commonDir}\n${rec.superproject}\n`;
    };
    expect(await resolveMemoryScopeKey(inner, null, { execGit: probe })).toBe(
      path.join(main, 'mod', 'inner'),
    );
  });

  it('common-dir 非 <root>/.git 形态 (bare/非常规布局) → 原样返回', async () => {
    const probe = probeFor('/fake/bare-wt', '/fake/repo.git/worktrees/x', '/fake/repo.git');
    expect(await resolveMemoryScopeKey('/fake/bare-wt', null, { execGit: probe })).toBe(
      '/fake/bare-wt',
    );
  });

  it('cwd 不在 toplevel 下 (relative 逃逸) → 原样返回', async () => {
    const probe = probeFor('/totally/other', '/main/.git/worktrees/w', '/main/.git', '/main');
    expect(await resolveMemoryScopeKey('/fake/escape', null, { execGit: probe })).toBe(
      '/fake/escape',
    );
  });

  it('主仓本身是 separate-git-dir 布局: linked worktree 映射到真实主 checkout', async () => {
    const probe = probeFor(
      '/fake/wt',
      '/storage/.git/worktrees/w',
      '/storage/.git',
      '/real/checkout',
    );
    expect(await resolveMemoryScopeKey('/fake/wt/apps/a', null, { execGit: probe })).toBe(
      path.join(path.resolve('/real/checkout'), 'apps', 'a'),
    );
  });

  it('worktree list 取不到主仓根 → 原样返回', async () => {
    const probe: GitProbe = async (args) => {
      if (args.includes('worktree')) return '\n';
      return '/fake/wt\n/main/.git/worktrees/w\n/main/.git\n';
    };
    expect(await resolveMemoryScopeKey('/fake/wt', null, { execGit: probe })).toBe('/fake/wt');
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
    expect(first).toBe(path.join(abs('/repo'), 'apps', 'a'));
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
      expect(key).toBe('C:\\repo\\apps\\a');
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

  it('linked worktree 子目录 cwd → 主仓根 + 相对子路径', async () => {
    expect(await resolveMemoryScopeKey(sub)).toBe(path.join(repoRoot, 'apps', 'a'));
  });
});
