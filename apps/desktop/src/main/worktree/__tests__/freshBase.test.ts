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

import {
  fetchRemoteBranchDetailed,
  refreshSelectedDefaultSource,
  refreshSelectedDefaultSourceDetailed,
  resolveExplicitSourceRef,
  resolveFreshSourceBranch,
  resolvePreferredSourceRef,
} from '../freshBase';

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

  it('ls-remote 失败且本地 remote HEAD 短名有歧义时按完整引用解析默认分支', async () => {
    mocks.impl = (args) => {
      const key = args.join(' ');
      if (key === 'remote get-url origin') return 'git@github.com:me/repo.git';
      if (key === 'symbolic-ref --short refs/remotes/origin/HEAD') return 'remotes/origin/main';
      if (key === 'fetch --quiet origin +refs/heads/main:refs/remotes/origin/main') return '';
      if (key === 'rev-parse --verify refs/remotes/origin/main') return 'abc123';
      return undefined;
    };
    const res = await resolveFreshSourceBranch(REPO, 'feature-x');
    expect(res).toEqual({ sourceBranch: 'refs/remotes/origin/main', fetched: true, reason: undefined });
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
    expect(res).toMatchObject({
      sourceBranch: 'main',
      fetched: true,
      reason: 'local-default-ahead-of-remote',
      staleBase: {
        code: 'local-ahead',
        legacyReason: 'local-default-ahead-of-remote',
        remote: 'origin',
        remoteBranch: 'main',
        targetRef: 'refs/remotes/origin/main',
      },
    });
  });

  it('fetch 成功且本地默认分支与远端提交一致 → 不误报 local-ahead，使用远端 ref', async () => {
    mocks.impl = (args) => {
      const key = args.join(' ');
      if (key === 'remote get-url origin') return 'git@github.com:me/repo.git';
      if (key === 'ls-remote --symref origin HEAD') return 'ref: refs/heads/main\tHEAD\nabc123\tHEAD';
      if (key === 'fetch --quiet origin +refs/heads/main:refs/remotes/origin/main') return '';
      if (key === 'rev-parse --verify refs/remotes/origin/main') return 'abc123';
      if (key === 'merge-base --is-ancestor refs/remotes/origin/main main') return '';
      if (key === 'merge-base --is-ancestor main refs/remotes/origin/main') return '';
      return undefined;
    };
    const res = await resolveFreshSourceBranch(REPO, 'main');
    expect(res).toEqual({
      sourceBranch: 'refs/remotes/origin/main',
      fetched: true,
      reason: undefined,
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
    expect(res).toMatchObject({
      sourceBranch: 'refs/remotes/origin/main',
      fetched: false,
      reason: 'stale-remote-ref',
      staleBase: {
        legacyReason: 'stale-remote-ref',
        remote: 'origin',
        remoteBranch: 'main',
        targetRef: 'refs/remotes/origin/main',
      },
    });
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
    expect(res).toMatchObject({
      sourceBranch: 'feature-x',
      fetched: false,
      reason: 'stale-remote-ref-behind-fallback',
      staleBase: {
        legacyReason: 'stale-remote-ref-behind-fallback',
        remote: 'origin',
        remoteBranch: 'main',
      },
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
      expect(res).toMatchObject({
        sourceBranch: 'feature-x',
        fetched: false,
        reason: 'stale-remote-ref-behind-fallback',
        staleBase: {
          code: 'timeout',
          legacyReason: 'stale-remote-ref-behind-fallback',
        },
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
      expect(res).toMatchObject({
        sourceBranch: 'refs/remotes/origin/main',
        fetched: false,
        reason: 'stale-remote-ref',
        staleBase: { code: 'timeout', legacyReason: 'stale-remote-ref' },
      });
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
    expect(res).toMatchObject({
      sourceBranch: 'refs/remotes/origin/main',
      fetched: false,
      reason: 'stale-remote-ref',
      staleBase: { code: 'timeout', legacyReason: 'stale-remote-ref' },
    });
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
    expect(res).toMatchObject({
      sourceBranch: 'refs/remotes/origin/main',
      fetched: false,
      reason: 'stale-remote-ref',
      staleBase: { code: 'timeout', legacyReason: 'stale-remote-ref' },
    });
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
    expect(res).toMatchObject({
      sourceBranch: 'feature-x',
      fetched: false,
      reason: 'no-default-branch',
      staleBase: { legacyReason: 'no-default-branch', remote: 'origin' },
    });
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
    expect(await resolveExplicitSourceRef(REPO, 'origin/release/2.x', 0)).toMatchObject({
      sourceBranch: 'refs/remotes/origin/release/2.x',
      fetched: false,
      reason: 'fetch-failed',
      staleBase: {
        code: 'timeout',
        legacyReason: 'fetch-failed',
        remote: 'origin',
        remoteBranch: 'release/2.x',
        targetRef: 'refs/remotes/origin/release/2.x',
      },
    });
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
    // real-wait: let the concurrent caller enter the single-flight map before releasing the gate.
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
    // real-wait: let the concurrent caller enter the single-flight map before releasing the gate.
    await new Promise((r) => setTimeout(r, 15));
    releaseFetch();
    await Promise.all([p1, p2]);
    expect(fetchCalls).toBe(1);

    await refreshSelectedDefaultSource(REPO, 'refs/remotes/origin/main', 5000);
    expect(fetchCalls).toBe(2);
  });
});

describe('resolvePreferredSourceRef', () => {
  const LOCAL = 'refs/heads/team/feature';
  const REMOTE = 'refs/remotes/origin/team/feature';
  const verify = (ref: string) => `rev-parse --verify --quiet --end-of-options ${ref}^{commit}`;

  function repo(state: {
    remotes?: string;
    local?: boolean;
    upstream?: string;
    upstreamDetail?: { remote: string; remoteRef: string; trackingRef: string };
    fetch?: 'ok' | 'missing' | 'offline';
    staleRemote?: boolean;
    ancestors?: Array<[string, string]>;
    extra?: Record<string, string>;
  }) {
    return (args: readonly string[]) => {
      const key = args.join(' ');
      if (key === 'remote') return state.remotes ?? 'origin';
      if (key.startsWith('check-ref-format refs/heads/')) return '';
      if (key === verify(LOCAL)) return state.local ? 'aaa111' : undefined;
      if (key === `for-each-ref --format=%(upstream:remotename)\t%(upstream:remoteref)\t%(upstream) ${LOCAL}`) {
        const detail = state.upstreamDetail;
        if (detail) return `${detail.remote}\t${detail.remoteRef}\t${detail.trackingRef}`;
        return state.upstream ? `origin\trefs/heads/team/feature\t${state.upstream}` : '';
      }
      if (key.startsWith('for-each-ref --format=%(refname)')) return '';
      if (args[0] === 'fetch') {
        if (state.fetch === 'ok') return '';
        if (state.fetch === 'missing') {
          throw new Error("fatal: couldn't find remote ref refs/heads/team/feature");
        }
        return undefined;
      }
      if (key === verify(REMOTE)) return state.fetch === 'ok' || state.staleRemote ? 'bbb222' : undefined;
      if (args[0] === 'merge-base' && args[1] === '--is-ancestor') {
        return state.ancestors?.some(([a, d]) => a === args[2] && d === args[3]) ? '' : undefined;
      }
      return state.extra?.[key];
    };
  }

  it('custom fetch mapping → fetches the real upstream branch into its own tracking ref', async () => {
    const tracking = 'refs/remotes/origin/cache/team/feature';
    mocks.impl = repo({
      local: true,
      fetch: 'ok',
      upstreamDetail: { remote: 'origin', remoteRef: 'refs/heads/team/feature', trackingRef: tracking },
    });
    expect(await resolvePreferredSourceRef(REPO, 'team/feature'))
      .toEqual({ sourceBranch: tracking, fetched: true });
    expect(call('fetch')?.args).toEqual([
      'fetch', '--quiet', 'origin', `+refs/heads/team/feature:${tracking}`,
    ]);
  });

  it('remembered local branch name → fetches its remote counterpart and bases on the fresh remote ref', async () => {
    mocks.impl = repo({ local: true, upstream: REMOTE, fetch: 'ok' });
    expect(await resolvePreferredSourceRef(REPO, 'team/feature'))
      .toEqual({ sourceBranch: REMOTE, fetched: true });
    expect(call('fetch')?.args).toEqual(['fetch', '--quiet', 'origin', `+refs/heads/team/feature:${REMOTE}`]);
    expect(call('fetch')?.opts?.timeoutMs).toBeGreaterThan(0);
  });

  it('remembered branch with no upstream and no local copy → still probes origin/<branch>', async () => {
    mocks.impl = repo({ local: false, fetch: 'ok' });
    expect(await resolvePreferredSourceRef(REPO, 'team/feature'))
      .toEqual({ sourceBranch: REMOTE, fetched: true });
  });

  it.each(['origin/team/feature', REMOTE])('remembered remote form %s → explicit remote refresh', async (preferred) => {
    mocks.impl = repo({ fetch: 'ok' });
    expect(await resolvePreferredSourceRef(REPO, preferred))
      .toEqual({ sourceBranch: REMOTE, fetched: true });
    expect(call('fetch')?.args.at(-1)).toBe(`+refs/heads/team/feature:${REMOTE}`);
  });

  it('refs/heads/<branch> is treated like the plain local branch name', async () => {
    mocks.impl = repo({ local: true, upstream: REMOTE, fetch: 'ok' });
    expect(await resolvePreferredSourceRef(REPO, LOCAL))
      .toEqual({ sourceBranch: REMOTE, fetched: true });
  });

  it('local branch has unpushed commits on top of the fetched remote → keeps the local branch', async () => {
    mocks.impl = repo({ local: true, upstream: REMOTE, fetch: 'ok', ancestors: [[REMOTE, LOCAL]] });
    expect(await resolvePreferredSourceRef(REPO, 'team/feature')).toMatchObject({
      sourceBranch: 'team/feature',
      fetched: true,
      reason: 'local-ahead-of-remote',
      staleBase: {
        code: 'local-ahead',
        legacyReason: 'local-ahead-of-remote',
        remote: 'origin',
        remoteBranch: 'team/feature',
        targetRef: REMOTE,
      },
    });
  });

  it('local branch equal to the fetched remote → uses the remote ref', async () => {
    mocks.impl = repo({
      local: true, upstream: REMOTE, fetch: 'ok', ancestors: [[REMOTE, LOCAL], [LOCAL, REMOTE]],
    });
    expect((await resolvePreferredSourceRef(REPO, 'team/feature'))?.sourceBranch).toBe(REMOTE);
  });

  it('offline and the stale remote ref is newer than the local branch → stale remote ref, flagged', async () => {
    mocks.impl = repo({
      local: true, upstream: REMOTE, fetch: 'offline', staleRemote: true, ancestors: [[LOCAL, REMOTE]],
    });
    expect(await resolvePreferredSourceRef(REPO, 'team/feature')).toMatchObject({
      sourceBranch: REMOTE,
      fetched: false,
      reason: 'fetch-failed',
      staleBase: { legacyReason: 'fetch-failed' },
    });
  });

  it('offline and only the local branch exists → local branch, flagged as not refreshed', async () => {
    mocks.impl = repo({ local: true, fetch: 'offline' });
    expect(await resolvePreferredSourceRef(REPO, 'team/feature')).toMatchObject({
      sourceBranch: 'team/feature',
      fetched: false,
      reason: 'fetch-failed',
      staleBase: { legacyReason: 'fetch-failed' },
    });
  });

  it('offline with a local branch that diverged from the stale remote ref → keeps the local branch', async () => {
    mocks.impl = repo({ local: true, upstream: REMOTE, fetch: 'offline', staleRemote: true });
    expect(await resolvePreferredSourceRef(REPO, 'team/feature')).toMatchObject({
      sourceBranch: 'team/feature',
      fetched: false,
      reason: 'fetch-failed',
      staleBase: { legacyReason: 'fetch-failed' },
    });
  });

  it('branch deleted on the remote but still present locally → local branch, flagged', async () => {
    mocks.impl = repo({ local: true, fetch: 'missing' });
    expect(await resolvePreferredSourceRef(REPO, 'team/feature')).toMatchObject({
      sourceBranch: 'team/feature',
      fetched: false,
      reason: 'not-on-remote',
      staleBase: { code: 'not-on-remote', legacyReason: 'not-on-remote' },
    });
  });

  it('branch gone both locally and on the remote → null so the caller falls back to the default branch', async () => {
    mocks.impl = repo({ local: false, fetch: 'missing' });
    expect(await resolvePreferredSourceRef(REPO, 'team/feature')).toBeNull();
  });

  it('remote-form preference deleted on the remote → null even when a stale tracking ref remains', async () => {
    mocks.impl = repo({ fetch: 'missing', staleRemote: true });
    expect(await resolvePreferredSourceRef(REPO, 'origin/team/feature')).toBeNull();
  });

  it('remote-form preference offline with no local copy at all → null', async () => {
    mocks.impl = repo({ fetch: 'offline' });
    expect(await resolvePreferredSourceRef(REPO, REMOTE)).toBeNull();
  });

  it('no remote configured → uses the local branch without touching the network', async () => {
    mocks.impl = repo({ remotes: '', local: true });
    expect(await resolvePreferredSourceRef(REPO, 'team/feature')).toEqual({ sourceBranch: 'team/feature' });
    expect(call('fetch')).toBeUndefined();
  });

  it('offline with no branch copy but a verifiable tag → used as-is, not refreshed', async () => {
    mocks.impl = repo({ fetch: 'offline', extra: { [verify('v1.2.0')]: 'ccc333' } });
    expect(await resolvePreferredSourceRef(REPO, 'v1.2.0')).toEqual({ sourceBranch: 'v1.2.0' });
  });

  it('a commit or tag that is not a branch anywhere → used as-is once verified', async () => {
    mocks.impl = repo({
      fetch: 'missing',
      extra: { [verify('v1.2.0')]: 'ccc333' },
    });
    expect(await resolvePreferredSourceRef(REPO, 'v1.2.0')).toEqual({ sourceBranch: 'v1.2.0' });
  });

  it('other refs/ namespaces are verified locally without fetching', async () => {
    mocks.impl = repo({ extra: { [verify('refs/tags/v1.2.0')]: 'ccc333' } });
    expect(await resolvePreferredSourceRef(REPO, 'refs/tags/v1.2.0')).toEqual({ sourceBranch: 'refs/tags/v1.2.0' });
    expect(call('fetch')).toBeUndefined();
    mocks.calls = [];
    expect(await resolvePreferredSourceRef(REPO, 'refs/tags/missing')).toBeNull();
  });

  it('rejects option-like or blank preferences without running git', async () => {
    mocks.impl = repo({});
    expect(await resolvePreferredSourceRef(REPO, '--upload-pack=x')).toBeNull();
    expect(await resolvePreferredSourceRef(REPO, '   ')).toBeNull();
    expect(mocks.calls).toEqual([]);
  });

  it('coalesces concurrent resolutions of the same preference into one fetch', async () => {
    let fetchCalls = 0;
    const base = repo({ local: true, upstream: REMOTE, fetch: 'ok' });
    mocks.impl = async (args) => {
      if (args[0] === 'fetch') {
        fetchCalls += 1;
        // real-wait: let the concurrent caller enter the single-flight map before releasing the gate.
        await new Promise((r) => setTimeout(r, 10));
      }
      return base(args);
    };
    const [a, b] = await Promise.all([
      resolvePreferredSourceRef(REPO, 'team/feature'),
      resolvePreferredSourceRef(REPO, 'team/feature'),
    ]);
    expect(a).toEqual(b);
    expect(fetchCalls).toBe(1);
  });
});

describe('fetchRemoteBranchDetailed classification and redaction', () => {
  it.each([
    ['network', "fatal: unable to access 'https://git.example.test/org/app.git/': Could not resolve host: git.example.test"],
    ['auth', "fatal: Authentication failed for 'https://git.example.test/org/app.git/'"],
    ['auth', "fatal: unable to access 'https://git.example.test/org/app.git/': The requested URL returned error: 403"],
    ['auth', 'Permission denied (publickey).\nfatal: Could not read from remote repository.'],
    ['auth', "fatal: could not read Username for 'https://git.example.test': terminal prompts disabled"],
    ['timeout', 'fatal: operation timed out after 12000ms'],
    ['not-on-remote', "fatal: couldn't find remote ref refs/heads/release/old"],
    ['unknown', 'fatal: unexpected transport failure'],
  ] as const)('classifies %s fetch errors accurately', async (expectedCode, stderr) => {
    mocks.impl = (args) => {
      if (args[0] === 'fetch') throw new Error(stderr);
      return undefined;
    };
    const res = await fetchRemoteBranchDetailed(REPO, 'origin', 'main', 5_000);
    expect(res.outcome).toBe(expectedCode === 'not-on-remote' ? 'not-on-remote' : 'fetch-failed');
    if (res.outcome !== 'fetched') {
      expect(res.staleBase.code).toBe(expectedCode);
      expect(res.staleBase.remote).toBe('origin');
      expect(res.staleBase.remoteBranch).toBe('main');
    }
  });

  it('redacts URL credentials, query tokens, PATs, extraheader secrets, and local paths', async () => {
    mocks.impl = (args) => {
      if (args[0] === 'fetch') {
        throw new Error(
          "fatal: Authentication failed for 'https://alex:ghp_SecretTokenValue1234567890@git.example.test/org/app.git?access_token=tok_hidden_999' using http.extraheader=Authorization: Basic dXNlcjpzZWNyZXQ= at /Users/alex/private/workspace",
        );
      }
      return undefined;
    };
    const res = await fetchRemoteBranchDetailed(REPO, 'origin', 'main', 5_000);
    expect(res.outcome).toBe('fetch-failed');
    if (res.outcome !== 'fetched') {
      const summary = res.staleBase.errorSummary ?? '';
      expect(res.staleBase.code).toBe('auth');
      expect(summary).toContain('https://[REDACTED]@git.example.test');
      expect(summary).not.toContain('ghp_SecretTokenValue1234567890');
      expect(summary).not.toContain('tok_hidden_999');
      expect(summary).not.toContain('dXNlcjpzZWNyZXQ=');
      expect(summary).not.toContain('/Users/alex/private/workspace');
    }
  });

  it('refreshSelectedDefaultSourceDetailed returns structured failure info when fetch fails and null on success', async () => {
    mocks.impl = (args) => {
      const key = args.join(' ');
      if (key === 'symbolic-ref refs/remotes/origin/HEAD') return 'refs/remotes/origin/main';
      if (key === 'rev-parse --verify refs/remotes/origin/main^{commit}') return 'abc123';
      if (args[0] === 'fetch') throw new Error("fatal: unable to access 'https://git.example.test/a/b.git': Could not resolve host");
      return undefined;
    };
    const failed = await refreshSelectedDefaultSourceDetailed(REPO, 'refs/remotes/origin/main', 5_000);
    expect(failed).toMatchObject({
      code: 'network',
      remote: 'origin',
      remoteBranch: 'main',
      targetRef: 'refs/remotes/origin/main',
    });

    mocks.impl = (args) => {
      const key = args.join(' ');
      if (key === 'symbolic-ref refs/remotes/origin/HEAD') return 'refs/remotes/origin/main';
      if (key === 'rev-parse --verify refs/remotes/origin/main^{commit}') return 'abc123';
      if (args[0] === 'fetch') return '';
      return undefined;
    };
    expect(await refreshSelectedDefaultSourceDetailed(REPO, 'refs/remotes/origin/main', 5_000)).toBeNull();
  });
});
