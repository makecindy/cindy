import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { GitExecOpts } from '../gitExec';

const mocks = vi.hoisted(() => ({
  impl: undefined as
    | undefined
    | ((args: readonly string[]) => string | undefined | Promise<string | undefined>),
  calls: [] as { args: string[]; opts?: { timeoutMs?: number } }[],
}));

vi.mock('../gitExec', () => ({
  KILL_CLEANUP_BUDGET_MS: 3_000,
  gitExec: async (args: readonly string[], _cwd?: string, opts?: GitExecOpts) => {
    mocks.calls.push({ args: [...args], opts });
    const out = await mocks.impl?.(args);
    if (out === undefined) throw new Error(`git ${args.join(' ')} failed`);
    return { stdout: out, stderr: '' };
  },
}));

vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { resolveExplicitSourceRef, resolveFreshSourceBranch, refreshSelectedDefaultSource } from '../freshBase';

const REPO = '/repo';

beforeEach(() => {
  mocks.impl = undefined;
  mocks.calls = [];
});

function call(prefix: string) {
  return mocks.calls.find((c) => c.args.join(' ').startsWith(prefix));
}

describe('resolveFreshSourceBranch', () => {
  it('有 upstream → ls-remote 查远端默认分支真值,fetch 后返回 upstream/<db>', async () => {
    mocks.impl = (args) => {
      const key = args.join(' ');
      if (key === 'remote get-url upstream') return 'git@github.com:up/repo.git';
      if (key === 'ls-remote --symref upstream HEAD')
        return 'ref: refs/heads/main\tHEAD\nabc123\tHEAD';
      if (key === 'fetch --quiet upstream +refs/heads/main:refs/remotes/upstream/main') return '';
      if (key === 'rev-parse --verify refs/remotes/upstream/main') return 'abc123';
      return undefined;
    };
    const res = await resolveFreshSourceBranch(REPO, 'feature-x');
    expect(res).toEqual({ sourceBranch: 'refs/remotes/upstream/main', fetched: true, reason: undefined });
    expect(call('ls-remote')?.opts?.timeoutMs).toBeGreaterThan(0);
    expect(call('fetch')?.opts?.timeoutMs).toBeGreaterThan(0);
    expect(call('symbolic-ref')).toBeUndefined();
  });

  it('远端默认分支已改名 → 以 ls-remote 真值为准,不用本地过期的 remote HEAD', async () => {
    mocks.impl = (args) => {
      const key = args.join(' ');
      if (key === 'remote get-url upstream') return 'git@github.com:up/repo.git';
      if (key === 'symbolic-ref --short refs/remotes/upstream/HEAD') return 'upstream/main';
      if (key === 'ls-remote --symref upstream HEAD')
        return 'ref: refs/heads/trunk\tHEAD\ndef456\tHEAD';
      if (key === 'fetch --quiet upstream +refs/heads/trunk:refs/remotes/upstream/trunk') return '';
      if (key === 'rev-parse --verify refs/remotes/upstream/trunk') return 'def456';
      return undefined;
    };
    const res = await resolveFreshSourceBranch(REPO, 'feature-x');
    expect(res.sourceBranch).toBe('refs/remotes/upstream/trunk');
    expect(res.fetched).toBe(true);
    expect(call('fetch')?.args).toEqual([
      'fetch',
      '--quiet',
      'upstream',
      '+refs/heads/trunk:refs/remotes/upstream/trunk',
    ]);
  });

  it('ls-remote 失败(离线)→ 退本地 symbolic-ref,fetch 成功', async () => {
    mocks.impl = (args) => {
      const key = args.join(' ');
      if (key === 'remote get-url origin') return 'git@github.com:me/repo.git';
      if (key === 'symbolic-ref --short refs/remotes/origin/HEAD') return 'origin/main';
      if (key === 'fetch --quiet origin +refs/heads/main:refs/remotes/origin/main') return '';
      if (key === 'rev-parse --verify refs/remotes/origin/main') return 'abc123';
      return undefined;
    };
    const res = await resolveFreshSourceBranch(REPO, 'feature-x');
    expect(res.sourceBranch).toBe('refs/remotes/origin/main');
    expect(res.fetched).toBe(true);
  });

  it('ls-remote 与 symbolic-ref 都缺 → 探测 refs/remotes/origin/main', async () => {
    mocks.impl = (args) => {
      const key = args.join(' ');
      if (key === 'remote get-url origin') return 'git@github.com:me/repo.git';
      if (key === 'rev-parse --verify refs/remotes/origin/main') return 'abc123';
      if (key === 'fetch --quiet origin +refs/heads/main:refs/remotes/origin/main') return '';
      return undefined;
    };
    const res = await resolveFreshSourceBranch(REPO, 'feature-x');
    expect(res.sourceBranch).toBe('refs/remotes/origin/main');
    expect(res.fetched).toBe(true);
  });

  it('fetch 成功但远端默认分支没有新提交、本地默认分支已领先 → 以本地默认分支为基底', async () => {
    mocks.impl = (args) => {
      const key = args.join(' ');
      if (key === 'remote get-url origin') return 'git@github.com:me/repo.git';
      if (key === 'ls-remote --symref origin HEAD') return 'ref: refs/heads/main\tHEAD\nabc123\tHEAD';
      if (key === 'fetch --quiet origin +refs/heads/main:refs/remotes/origin/main') return '';
      if (key === 'rev-parse --verify refs/remotes/origin/main') return 'abc123';
      if (key === 'merge-base --is-ancestor refs/remotes/origin/main main') return '';
      return undefined;
    };
    const res = await resolveFreshSourceBranch(REPO, 'main');
    expect(res).toEqual({
      sourceBranch: 'main',
      fetched: true,
      reason: 'local-default-ahead-of-remote',
    });
  });

  it('fetch 成功且本地默认分支未领先（落后/分叉）→ 仍用刚 fetch 的远端 ref', async () => {
    mocks.impl = (args) => {
      const key = args.join(' ');
      if (key === 'remote get-url origin') return 'git@github.com:me/repo.git';
      if (key === 'ls-remote --symref origin HEAD') return 'ref: refs/heads/main\tHEAD\nabc123\tHEAD';
      if (key === 'fetch --quiet origin +refs/heads/main:refs/remotes/origin/main') return '';
      if (key === 'rev-parse --verify refs/remotes/origin/main') return 'abc123';
      return undefined;
    };
    const res = await resolveFreshSourceBranch(REPO, 'main');
    expect(res).toEqual({
      sourceBranch: 'refs/remotes/origin/main',
      fetched: true,
      reason: undefined,
    });
  });

  it('fetch 失败但本地已有远端 ref 且 fallback 未领先 → 退用 stale ref', async () => {
    mocks.impl = (args) => {
      const key = args.join(' ');
      if (key === 'remote get-url origin') return 'git@github.com:me/repo.git';
      if (key === 'symbolic-ref --short refs/remotes/origin/HEAD') return 'origin/main';
      if (key === 'rev-parse --verify refs/remotes/origin/main') return 'abc123';
      return undefined;
    };
    const res = await resolveFreshSourceBranch(REPO, 'feature-x');
    expect(res).toEqual({ sourceBranch: 'refs/remotes/origin/main', fetched: false, reason: 'stale-remote-ref' });
  });

  it('fetch 失败且 fallback 已领先 stale ref → 保留 fallback,不丢本地提交', async () => {
    mocks.impl = (args) => {
      const key = args.join(' ');
      if (key === 'remote get-url origin') return 'git@github.com:me/repo.git';
      if (key === 'symbolic-ref --short refs/remotes/origin/HEAD') return 'origin/main';
      if (key === 'rev-parse --verify refs/remotes/origin/main') return 'abc123';
      if (key === 'merge-base --is-ancestor refs/remotes/origin/main feature-x') return '';
      return undefined;
    };
    const res = await resolveFreshSourceBranch(REPO, 'feature-x');
    expect(res).toEqual({
      sourceBranch: 'feature-x',
      fetched: false,
      reason: 'stale-remote-ref-behind-fallback',
    });
  });

  it('预算耗尽跳过 fetch 且 fallback 领先 → 同样保留 fallback', async () => {
    vi.useFakeTimers();
    try {
      mocks.impl = (args) => {
        const key = args.join(' ');
        if (key === 'remote get-url origin') return 'git@github.com:me/repo.git';
        if (key.startsWith('ls-remote')) {
          vi.setSystemTime(Date.now() + 15_000);
          return undefined;
        }
        if (key === 'symbolic-ref --short refs/remotes/origin/HEAD') return 'origin/main';
        if (key === 'rev-parse --verify refs/remotes/origin/main') return 'abc123';
        if (key === 'merge-base --is-ancestor refs/remotes/origin/main feature-x') return '';
        return undefined;
      };
      const res = await resolveFreshSourceBranch(REPO, 'feature-x');
      expect(res).toEqual({
        sourceBranch: 'feature-x',
        fetched: false,
        reason: 'stale-remote-ref-behind-fallback',
      });
      expect(call('fetch')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ls-remote 挂满耗尽总预算 → 不再发起 fetch,退用本地已有远端 ref', async () => {
    vi.useFakeTimers();
    try {
      mocks.impl = (args) => {
        const key = args.join(' ');
        if (key === 'remote get-url origin') return 'git@github.com:me/repo.git';
        if (key.startsWith('ls-remote')) {
          vi.setSystemTime(Date.now() + 15_000);
          return undefined;
        }
        if (key === 'symbolic-ref --short refs/remotes/origin/HEAD') return 'origin/main';
        if (key === 'rev-parse --verify refs/remotes/origin/main') return 'abc123';
        return undefined;
      };
      const res = await resolveFreshSourceBranch(REPO, 'feature-x');
      expect(res).toEqual({ sourceBranch: 'refs/remotes/origin/main', fetched: false, reason: 'stale-remote-ref' });
      expect(call('fetch')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ls-remote 耗掉部分预算 → fetch 只拿剩余预算,不是全新 15s', async () => {
    vi.useFakeTimers();
    try {
      mocks.impl = (args) => {
        const key = args.join(' ');
        if (key === 'remote get-url origin') return 'git@github.com:me/repo.git';
        if (key.startsWith('ls-remote')) {
          vi.setSystemTime(Date.now() + 10_000);
          return undefined;
        }
        if (key === 'symbolic-ref --short refs/remotes/origin/HEAD') return 'origin/main';
        if (key === 'fetch --quiet origin +refs/heads/main:refs/remotes/origin/main') return '';
        if (key === 'rev-parse --verify refs/remotes/origin/main') return 'abc123';
        return undefined;
      };
      const res = await resolveFreshSourceBranch(REPO, 'feature-x');
      expect(res.fetched).toBe(true);
      const fetchOpts = call('fetch')?.opts;
      expect(fetchOpts?.timeoutMs).toBeGreaterThan(0);
      expect(fetchOpts?.timeoutMs).toBeLessThanOrEqual(2_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fetch 超时且清理未确认(cleanup unconfirmed)→ 仍按契约 fail-open 回退,不阻断创建', async () => {
    mocks.impl = (args) => {
      const key = args.join(' ');
      if (key === 'remote get-url origin') return 'git@github.com:me/repo.git';
      if (key === 'symbolic-ref --short refs/remotes/origin/HEAD') return 'origin/main';
      if (key === 'rev-parse --verify refs/remotes/origin/main') return 'abc123';
      if (key.startsWith('fetch'))
        throw new Error('git fetch failed: timed out after 2000ms; process tree cleanup unconfirmed');
      return undefined;
    };
    const res = await resolveFreshSourceBranch(REPO, 'feature-x');
    expect(res).toEqual({ sourceBranch: 'refs/remotes/origin/main', fetched: false, reason: 'stale-remote-ref' });
  });

  it('总预算 ≤0 → 不发起任何网络操作(0/负数不传给 gitExec),纯本地元数据回退', async () => {
    mocks.impl = (args) => {
      const key = args.join(' ');
      if (key === 'remote get-url origin') return 'git@github.com:me/repo.git';
      if (key === 'symbolic-ref --short refs/remotes/origin/HEAD') return 'origin/main';
      if (key === 'rev-parse --verify refs/remotes/origin/main') return 'abc123';
      return undefined;
    };
    const res = await resolveFreshSourceBranch(REPO, 'feature-x', 0);
    expect(res).toEqual({ sourceBranch: 'refs/remotes/origin/main', fetched: false, reason: 'stale-remote-ref' });
    expect(call('ls-remote')).toBeUndefined();
    expect(call('fetch')).toBeUndefined();
  });

  it('无任何 remote → 回退 fallback', async () => {
    mocks.impl = () => undefined;
    const res = await resolveFreshSourceBranch(REPO, 'feature-x');
    expect(res).toEqual({ sourceBranch: 'feature-x', fetched: false, reason: 'no-remote' });
  });

  it('有 remote 但解析不出默认分支 → 回退 fallback,不 fetch', async () => {
    mocks.impl = (args) => {
      const key = args.join(' ');
      if (key === 'remote get-url origin') return 'git@github.com:me/repo.git';
      return undefined;
    };
    const res = await resolveFreshSourceBranch(REPO, 'feature-x');
    expect(res).toEqual({ sourceBranch: 'feature-x', fetched: false, reason: 'no-default-branch' });
    expect(call('fetch')).toBeUndefined();
  });
});

it('keeps the selected origin default after a fetch timeout, without probing upstream', async () => {
  mocks.impl = (args) => {
    const key = args.join(' ');
    if (key === 'symbolic-ref refs/remotes/origin/HEAD') return 'refs/remotes/origin/trunk';
    if (key === 'rev-parse --verify refs/remotes/origin/trunk^{commit}') return 'old';
    if (args[0] === 'fetch') throw new Error('timed out');
    return undefined;
  };
  await expect(
    refreshSelectedDefaultSource(REPO, 'refs/remotes/origin/trunk', 5000),
  ).resolves.toBeUndefined();
  expect(call('fetch')?.args).toEqual([
    'fetch',
    '--quiet',
    'origin',
    '+refs/heads/trunk:refs/remotes/origin/trunk',
  ]);
  expect(call('fetch')?.opts?.timeoutMs).toBeGreaterThan(0);
  expect(call('fetch')?.opts?.timeoutMs).toBeLessThanOrEqual(2000);
  expect(call('ls-remote')).toBeUndefined();
  expect(call('remote get-url upstream')).toBeUndefined();
});

describe('resolveExplicitSourceRef', () => {
  const impl = (args: readonly string[]) => {
    const key = args.join(' ');
    if (key === 'remote') return 'origin\nupstream';
    if (key.startsWith('for-each-ref')) return '';
    if (key === 'check-ref-format refs/heads/release/2.x') return '';
    if (key === 'fetch --quiet origin +refs/heads/release/2.x:refs/remotes/origin/release/2.x') return '';
    return undefined;
  };

  it('fetch 带真超时且不超过总预算、禁用终端提问', async () => {
    mocks.impl = impl;
    expect(await resolveExplicitSourceRef(REPO, 'origin/release/2.x', 15_000))
      .toEqual({ sourceBranch: 'refs/remotes/origin/release/2.x', fetched: true });
    const fetch = call('fetch') as { opts?: GitExecOpts } | undefined;
    expect(fetch?.opts?.timeoutMs).toBeGreaterThan(0);
    expect(fetch?.opts?.timeoutMs).toBeLessThanOrEqual(15_000 - 3_000);
    expect(fetch?.opts?.extraEnv?.GIT_TERMINAL_PROMPT).toBe('0');
  });

  it('总预算 ≤0 → 不联网,沿用本地副本并回报没能刷新', async () => {
    mocks.impl = impl;
    expect(await resolveExplicitSourceRef(REPO, 'origin/release/2.x', 0))
      .toEqual({ sourceBranch: 'refs/remotes/origin/release/2.x', fetched: false, reason: 'fetch-failed' });
    expect(call('fetch')).toBeUndefined();
  });
});

describe('freshBase in-flight single-flight coalescing', () => {
  it('coalesces concurrent resolveFreshSourceBranch calls and fetches fresh after settlement', async () => {
    let releaseFetch!: () => void;
    let fetchCalls = 0;
    const fetchEntered = new Promise<void>((resolve) => {
      mocks.impl = async (args) => {
        const key = args.join(' ');
        if (key === 'remote get-url origin') return 'git@github.com:me/repo.git';
        if (key === 'ls-remote --symref origin HEAD') return 'ref: refs/heads/main\tHEAD\nabc123\tHEAD';
        if (key === 'fetch --quiet origin +refs/heads/main:refs/remotes/origin/main') {
          fetchCalls += 1;
          if (fetchCalls === 1) {
            resolve();
            await new Promise<void>((r) => {
              releaseFetch = r;
            });
          }
          return '';
        }
        if (key === 'rev-parse --verify refs/remotes/origin/main') return 'abc123';
        return undefined;
      };
    });

    const p1 = resolveFreshSourceBranch(REPO, 'feature-a');
    await fetchEntered;
    const p2 = resolveFreshSourceBranch(REPO, 'feature-a');
    await new Promise((r) => setTimeout(r, 15));
    releaseFetch();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ sourceBranch: 'refs/remotes/origin/main', fetched: true, reason: undefined });
    expect(r2).toEqual(r1);
    expect(fetchCalls).toBe(1);

    const r3 = await resolveFreshSourceBranch(REPO, 'feature-a');
    expect(r3.fetched).toBe(true);
    expect(fetchCalls).toBe(2);
  });

  it('coalesces concurrent refreshSelectedDefaultSource calls for the same ref', async () => {
    let releaseFetch!: () => void;
    let fetchCalls = 0;
    const fetchEntered = new Promise<void>((resolve) => {
      mocks.impl = async (args) => {
        const key = args.join(' ');
        if (key === 'symbolic-ref refs/remotes/origin/HEAD') return 'refs/remotes/origin/main';
        if (key === 'rev-parse --verify refs/remotes/origin/main^{commit}') return 'abc123';
        if (args[0] === 'fetch') {
          fetchCalls += 1;
          if (fetchCalls === 1) {
            resolve();
            await new Promise<void>((r) => {
              releaseFetch = r;
            });
          }
          return '';
        }
        return undefined;
      };
    });

    const p1 = refreshSelectedDefaultSource(REPO, 'refs/remotes/origin/main', 5000);
    await fetchEntered;
    const p2 = refreshSelectedDefaultSource(REPO, 'refs/remotes/origin/main', 5000);
    await new Promise((r) => setTimeout(r, 15));
    releaseFetch();
    await Promise.all([p1, p2]);
    expect(fetchCalls).toBe(1);

    await refreshSelectedDefaultSource(REPO, 'refs/remotes/origin/main', 5000);
    expect(fetchCalls).toBe(2);
  });
});
