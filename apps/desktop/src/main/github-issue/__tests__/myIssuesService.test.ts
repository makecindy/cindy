import { describe, expect, it, vi } from 'vitest';

import type { SubmittedIssueRecord } from '../../../shared/myIssues';
import {
  MyIssuesService,
  SEARCH_PAGE_SIZE,
  isSnapshotWorthy,
  type ChannelHealth,
  isStaleAccountScopeError,
  issueTypeFromLabels,
  mergeIssues,
  type GithubEnhancementViewer,
  type MyIssuesServiceDeps,
  type RemoteIssue,
} from '../myIssuesService';

const GHOST_VIEWER: GithubEnhancementViewer = { source: 'ghost', login: 'octocat' };

function ledgerRecord(over: Partial<SubmittedIssueRecord> = {}): SubmittedIssueRecord {
  return {
    number: 1001,
    url: 'https://github.com/makecindy/cindy/issues/1001',
    title: '账本里记的标题',
    type: 'bug',
    submittedAt: '2026-07-01T00:00:00.000Z',
    identity: 'platform',
    publicName: 'shuji',
    ...over,
  };
}

function remoteIssue(over: Partial<RemoteIssue> = {}): RemoteIssue {
  return {
    number: 2002,
    title: 'GitHub 上的标题',
    htmlUrl: 'https://github.com/makecindy/cindy/issues/2002',
    state: 'open',
    labels: ['feature'],
    createdAt: '2026-07-10T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
    commentCount: 3,
    ...over,
  };
}

function makeDeps(over: Partial<MyIssuesServiceDeps> = {}): MyIssuesServiceDeps {
  return {
    readLedger: () => [],
    fetchPlatformIssues: async () => ({
      ok: true,
      page: { issues: [], totalCount: 0 },
    }),
    resolveGithubEnhancement: async () => null,
    searchAuthoredIssues: async () => ({ issues: [], totalCount: 0 }),
    readScope: () => 'owner-a:1',
    ...over,
  };
}

describe('isSnapshotWorthy', () => {
  const ok: ChannelHealth = { platform: 'ok', ledger: 'ok', enhancement: 'ok' };

  it('三路都 ok ⇒ 配写', () => {
    expect(isSnapshotWorthy(ok)).toBe(true);
  });

  it('absent 放行 —— 没配 / 那边压根没这份数据,不是丢内容', () => {
    expect(isSnapshotWorthy({ ...ok, platform: 'absent' })).toBe(true);
    expect(isSnapshotWorthy({ ...ok, enhancement: 'absent' })).toBe(true);
    expect(isSnapshotWorthy({ platform: 'absent', ledger: 'ok', enhancement: 'absent' })).toBe(true);
  });

  it('任一路 failed ⇒ 拒写(逐路都要拦,漏一路就是一次永久数据丢失)', () => {
    for (const key of ['platform', 'ledger', 'enhancement'] as const) {
      expect(isSnapshotWorthy({ ...ok, [key]: 'failed' }), key).toBe(false);
    }
  });

  it('任一路 unknown ⇒ 拒写 —— 不确定时保守,别覆盖上一份完整快照', () => {
    for (const key of ['platform', 'ledger', 'enhancement'] as const) {
      expect(isSnapshotWorthy({ ...ok, [key]: 'unknown' }), key).toBe(false);
    }
  });
});

describe('mergeIssues', () => {
  it('账本 only 的条目状态标 unknown,标题用账本记的那一版', () => {
    const [item] = mergeIssues([ledgerRecord()], []);
    expect(item).toMatchObject({
      number: 1001,
      title: '账本里记的标题',
      state: 'unknown',
      updatedAt: null,
      commentCount: null,
      sources: ['cindy-tool'],
    });
  });

  it('平台通道返回的条目只打 cindy-tool —— 平台代发的 GitHub 作者不是本人', () => {
    const [item] = mergeIssues(
      [],
      [],
      [remoteIssue({ number: 9, state: 'closed', title: '远端标题' })],
    );
    expect(item).toMatchObject({ state: 'closed', title: '远端标题', sources: ['cindy-tool'] });
  });

  it('账本 + 平台同号时远端字段覆盖账本,标签被清掉时类型回退账本', () => {
    const [item] = mergeIssues(
      [ledgerRecord({ number: 5, title: '提交时的旧标题', type: 'bug' })],
      [],
      [remoteIssue({ number: 5, title: '被维护者改过的标题', state: 'closed', labels: [] })],
    );
    expect(item).toMatchObject({
      title: '被维护者改过的标题',
      state: 'closed',
      type: 'bug',
      sources: ['cindy-tool'],
    });
  });

  it('author 搜到的打 github-account;同时命中两路时两个来源都标上且顺序稳定', () => {
    const [onlyAuthored] = mergeIssues([], [remoteIssue({ number: 7 })]);
    expect(onlyAuthored.sources).toEqual(['github-account']);

    const [both] = mergeIssues(
      [ledgerRecord({ number: 7 })],
      [remoteIssue({ number: 7 })],
      [remoteIssue({ number: 7 })],
    );
    expect(both.sources).toEqual(['cindy-tool', 'github-account']);
  });

  it('账本 identity=github-user 时保留 github-account —— 增强不可用也不丢已确认的来源', () => {
    const [asUser] = mergeIssues([ledgerRecord({ identity: 'github-user' })], []);
    expect(asUser.sources).toEqual(['cindy-tool', 'github-account']);

    const [asPlatform] = mergeIssues([ledgerRecord({ identity: 'platform' })], []);
    expect(asPlatform.sources).toEqual(['cindy-tool']);
  });

  it('链接一律由 issue 号派生,不采纳任何来源给的原值', () => {
    const [fromRemote] = mergeIssues(
      [],
      [remoteIssue({ number: 42, htmlUrl: 'https://evil.example.com/phish' })],
    );
    expect(fromRemote.url).toBe('https://github.com/makecindy/cindy/issues/42');

    const [fromLedger] = mergeIssues(
      [ledgerRecord({ number: 43, url: 'https://evil.example.com/phish' })],
      [],
    );
    expect(fromLedger.url).toBe('https://github.com/makecindy/cindy/issues/43');

    const [fromPlatform] = mergeIssues(
      [],
      [],
      [remoteIssue({ number: 44, htmlUrl: 'https://evil.example.com/phish' })],
    );
    expect(fromPlatform.url).toBe('https://github.com/makecindy/cindy/issues/44');
  });

  it('按创建时间倒序;同一时间戳按 issue 号兜底,顺序稳定', () => {
    const items = mergeIssues(
      [],
      [
        remoteIssue({ number: 1, createdAt: '2026-07-01T00:00:00.000Z' }),
        remoteIssue({ number: 3, createdAt: '2026-07-20T00:00:00.000Z' }),
        remoteIssue({ number: 2, createdAt: '2026-07-20T00:00:00.000Z' }),
      ],
    );
    expect(items.map((i) => i.number)).toEqual([3, 2, 1]);
  });
});

describe('issueTypeFromLabels', () => {
  it('识别 bug / feature,大小写不敏感;都没有时为 null', () => {
    expect(issueTypeFromLabels(['Bug'])).toBe('bug');
    expect(issueTypeFromLabels(['feature'])).toBe('feature');
    expect(issueTypeFromLabels(['needs-triage'])).toBeNull();
    expect(issueTypeFromLabels([])).toBeNull();
  });
});

describe('MyIssuesService.list', () => {
  it('平台通道就绪时给出实时状态,不需要任何 GitHub 身份', async () => {
    const searchAuthoredIssues = vi.fn();
    const service = new MyIssuesService(
      makeDeps({
        readLedger: () => [ledgerRecord({ number: 1001 })],
        fetchPlatformIssues: async () => ({
          ok: true,
          page: {
            issues: [remoteIssue({ number: 1001, state: 'closed', title: '远端标题' })],
            totalCount: 1,
          },
        }),
        resolveGithubEnhancement: async () => null,
        searchAuthoredIssues,
      }),
    );
    const result = await service.list();
    expect(result).toMatchObject({
      githubEnhancement: null,
      degraded: null,
      truncated: false,
    });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ state: 'closed', title: '远端标题' });
    expect(searchAuthoredIssues).not.toHaveBeenCalled();
  });

  it('平台读接口未就绪时降级 platform-unavailable,账本记录照常渲染', async () => {
    const service = new MyIssuesService(
      makeDeps({
        readLedger: () => [ledgerRecord()],
        fetchPlatformIssues: async () => ({ ok: false, reason: 'platform-unavailable' }),
      }),
    );
    const result = await service.list();
    expect(result.degraded).toBe('platform-unavailable');
    expect(result.items).toHaveLength(1);
    expect(result.items[0]!.state).toBe('unknown');
  });

  it('未登录 / 取数失败各自映射到对应 degraded', async () => {
    for (const reason of ['not-signed-in', 'fetch-failed'] as const) {
      const service = new MyIssuesService(
        makeDeps({
          readLedger: () => [ledgerRecord()],
          fetchPlatformIssues: async () => ({ ok: false, reason }),
        }),
      );
      await expect(service.list()).resolves.toMatchObject({ degraded: reason });
    }
  });

  it('账本读取抛错时不拖累另两路 —— 主来源好着就必须照常出数据', async () => {
    const fetchPlatformIssues = vi.fn(async () => ({
      ok: true as const,
      page: { issues: [remoteIssue({ number: 77 })], totalCount: 1 },
    }));
    const service = new MyIssuesService(
      makeDeps({
        readLedger: () => {
          throw new Error('ENOENT: no such file or directory');
        },
        fetchPlatformIssues,
      }),
    );

    const result = await service.list();
    expect(fetchPlatformIssues).toHaveBeenCalledTimes(1);
    expect(result.items.map((i) => i.number)).toEqual([77]);
    expect(result.degraded).toBeNull();
  });

  it('平台通道意外抛错时归到 fetch-failed,不把整页打挂', async () => {
    const service = new MyIssuesService(
      makeDeps({
        readLedger: () => [ledgerRecord()],
        fetchPlatformIssues: async () => {
          throw new Error('boom');
        },
      }),
    );
    const result = await service.list();
    expect(result.degraded).toBe('fetch-failed');
    expect(result.items).toHaveLength(1);
  });

  it('deps 同步抛出时也走 deadline 的清理路径,不留下悬挂计时器', async () => {
    vi.useFakeTimers();
    try {
      const service = new MyIssuesService(
        makeDeps({
          readLedger: () => [ledgerRecord()],
          fetchPlatformIssues: (() => {
            throw new Error('sync boom');
          }) as MyIssuesServiceDeps['fetchPlatformIssues'],
        }),
      );
      const result = await service.list();
      expect(result.degraded).toBe('fetch-failed');
      expect(result.items).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('可选增强把用户自己 GitHub 名下的 issue 并进来,并回传身份', async () => {
    const service = new MyIssuesService(
      makeDeps({
        fetchPlatformIssues: async () => ({
          ok: true,
          page: { issues: [remoteIssue({ number: 1 })], totalCount: 1 },
        }),
        resolveGithubEnhancement: async () => GHOST_VIEWER,
        searchAuthoredIssues: async () => ({
          issues: [remoteIssue({ number: 2, createdAt: '2026-07-20T00:00:00.000Z' })],
          totalCount: 1,
        }),
      }),
    );
    const result = await service.list();
    expect(result.githubEnhancement).toEqual({ login: 'octocat', source: 'ghost' });
    expect(result.items.map((i) => i.number)).toEqual([2, 1]);
    expect(result.items.find((i) => i.number === 2)!.sources).toEqual(['github-account']);
  });

  it('增强身份解析或搜索失败都不算列表降级', async () => {
    const throwingResolve = new MyIssuesService(
      makeDeps({
        resolveGithubEnhancement: async () => {
          throw new Error('ghost pipe exploded');
        },
      }),
    );
    await expect(throwingResolve.list()).resolves.toMatchObject({
      degraded: null,
      githubEnhancement: null,
    });

    const throwingSearch = new MyIssuesService(
      makeDeps({
        resolveGithubEnhancement: async () => GHOST_VIEWER,
        searchAuthoredIssues: async () => {
          throw new Error('HTTP 403');
        },
      }),
    );
    const result = await throwingSearch.list();
    expect(result.degraded).toBeNull();
    expect(result.githubEnhancement).toEqual({ login: 'octocat', source: 'ghost' });
    expect(result.items).toEqual([]);
    expect(result.githubEnhancementFailed).toBe(true);
  });

  it('身份解析抛错 = 配了却用不上:算 failed,且不许覆盖快照', async () => {
    const writeSnapshot = vi.fn();
    const service = new MyIssuesService(
      makeDeps({
        readLedger: () => [ledgerRecord()],
        resolveGithubEnhancement: async () => {
          throw new Error('HTTP 401 Bad credentials');
        },
        writeSnapshot,
      }),
    );

    const result = await service.list();
    expect(result.items.map((i) => i.number)).toEqual([1001]);
    expect(result.githubEnhancementFailed).toBe(true);
    expect(result.githubEnhancement).toBeNull();
    expect(writeSnapshot).not.toHaveBeenCalled();
  });

  it('身份解析返回 null = 没配:正常状态,不算 failed,照常写快照', async () => {
    const writeSnapshot = vi.fn();
    const service = new MyIssuesService(
      makeDeps({
        readLedger: () => [ledgerRecord()],
        resolveGithubEnhancement: async () => null,
        writeSnapshot,
      }),
    );

    const result = await service.list();
    expect(result.githubEnhancementFailed).toBe(false);
    expect(writeSnapshot).toHaveBeenCalledTimes(1);
  });

  describe('首屏快照写入', () => {
    it('落地成功后写快照,只带 items 与身份', async () => {
      const writeSnapshot = vi.fn();
      const service = new MyIssuesService(
        makeDeps({
          now: () => Date.parse('2026-07-31T12:00:00.000Z'),
          readLedger: () => [ledgerRecord()],
          resolveGithubEnhancement: async () => GHOST_VIEWER,
          searchAuthoredIssues: async () => ({ issues: [remoteIssue({ number: 7 })], totalCount: 1 }),
          writeSnapshot,
        }),
      );

      await service.list();
      expect(writeSnapshot).toHaveBeenCalledTimes(1);
      const snapshot = writeSnapshot.mock.calls[0]![0];
      expect(snapshot.items.map((i: { number: number }) => i.number)).toEqual([7, 1001]);
      expect(snapshot.githubEnhancement).toEqual({ login: 'octocat', source: 'ghost' });
      expect(snapshot.cachedAt).toBe('2026-07-31T12:00:00.000Z');
      expect(snapshot).not.toHaveProperty('degraded');
      expect(snapshot).not.toHaveProperty('githubEnhancementFailed');
      expect(snapshot).not.toHaveProperty('truncated');
    });

    it('落地时账号已切换 → 不写快照(结果本身也被拒绝交付)', async () => {
      let scope = 'owner-a:1';
      const writeSnapshot = vi.fn();
      const service = new MyIssuesService(
        makeDeps({
          readScope: () => scope,
          fetchPlatformIssues: async () => {
            scope = 'owner-b:2';
            return { ok: true as const, page: { issues: [remoteIssue()], totalCount: 1 } };
          },
          writeSnapshot,
        }),
      );

      await expect(service.list()).rejects.toSatisfy(isStaleAccountScopeError);
      expect(writeSnapshot).not.toHaveBeenCalled();
    });

    it('平台接口还没上线(platform-unavailable)→ 照常写快照,这是当前所有用户的常态', async () => {
      const writeSnapshot = vi.fn();
      const service = new MyIssuesService(
        makeDeps({
          readLedger: () => [ledgerRecord()],
          fetchPlatformIssues: async () => ({ ok: false as const, reason: 'platform-unavailable' }),
          writeSnapshot,
        }),
      );

      await service.list();
      expect(writeSnapshot).toHaveBeenCalledTimes(1);
      expect(writeSnapshot.mock.calls[0]![0].items.map((i: { number: number }) => i.number)).toEqual(
        [1001],
      );
    });

    it('结果被截断 → 照常写快照(「还有更多」不等于「这些不对」)', async () => {
      const writeSnapshot = vi.fn();
      const service = new MyIssuesService(
        makeDeps({
          fetchPlatformIssues: async () => ({
            ok: true as const,
            page: {
              issues: Array.from({ length: SEARCH_PAGE_SIZE }, (_, i) =>
                remoteIssue({ number: i + 1 }),
              ),
              totalCount: SEARCH_PAGE_SIZE + 40,
            },
          }),
          writeSnapshot,
        }),
      );

      await expect(service.list()).resolves.toMatchObject({ truncated: true });
      expect(writeSnapshot).toHaveBeenCalledTimes(1);
    });

    it('这一次丢了内容 → 不写快照,保留上一份完整的', async () => {
      for (const [label, over] of [
        [
          'fetch-failed',
          { fetchPlatformIssues: async () => Promise.reject(new Error('ECONNRESET')) },
        ],
        [
          'not-signed-in',
          {
            fetchPlatformIssues: async () => ({ ok: false as const, reason: 'not-signed-in' as const }),
          },
        ],
        [
          'githubEnhancementFailed',
          {
            resolveGithubEnhancement: async () => GHOST_VIEWER,
            searchAuthoredIssues: async () => {
              throw new Error('HTTP 422 Validation Failed');
            },
          },
        ],
      ] as const) {
        const writeSnapshot = vi.fn();
        const service = new MyIssuesService(
          makeDeps({ readLedger: () => [ledgerRecord()], writeSnapshot, ...over }),
        );

        await expect(service.list()).resolves.toMatchObject({
          items: [expect.objectContaining({ number: 1001 })],
        });
        expect(writeSnapshot, label).not.toHaveBeenCalled();
      }
    });

    it('账本读取失败 → 不写快照(丢的是只有本机才有的那些记录)', async () => {
      const writeSnapshot = vi.fn();
      const service = new MyIssuesService(
        makeDeps({
          readLedger: () => {
            throw new Error('EACCES: permission denied');
          },
          fetchPlatformIssues: async () => ({
            ok: true as const,
            page: { issues: [remoteIssue({ number: 7 })], totalCount: 1 },
          }),
          writeSnapshot,
        }),
      );

      await expect(service.list()).resolves.toMatchObject({
        items: [expect.objectContaining({ number: 7 })],
      });
      expect(writeSnapshot).not.toHaveBeenCalled();
    });

    it('身份解析还在飞就整体超时 → 不写快照,但也不提示(连配没配都不知道)', async () => {
      const writeSnapshot = vi.fn();
      const service = new MyIssuesService(
        makeDeps({
          enhancementTimeoutMs: 5,
          readLedger: () => [ledgerRecord()],
          resolveGithubEnhancement: () => new Promise(() => {}),
          writeSnapshot,
        }),
      );

      const result = await service.list();
      expect(result.items.map((i) => i.number)).toEqual([1001]);
      expect(result.githubEnhancementFailed).toBe(false);
      expect(writeSnapshot).not.toHaveBeenCalled();
    });

    it('期间有提交成功(epoch 变了)→ 不写快照,与内存缓存同一判据', async () => {
      const writeSnapshot = vi.fn();
      let release: (() => void) | null = null;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const service = new MyIssuesService(
        makeDeps({
          fetchPlatformIssues: async () => {
            await gate;
            return { ok: true as const, page: { issues: [remoteIssue()], totalCount: 1 } };
          },
          writeSnapshot,
        }),
      );

      const pending = service.list();
      service.invalidate();
      release!();
      await pending;

      expect(writeSnapshot).not.toHaveBeenCalled();
    });

    it('写快照抛错不影响这一次查询的结果', async () => {
      const service = new MyIssuesService(
        makeDeps({
          readLedger: () => [ledgerRecord()],
          writeSnapshot: () => {
            throw new Error('ENOSPC: no space left on device');
          },
        }),
      );

      await expect(service.list()).resolves.toMatchObject({
        items: [expect.objectContaining({ number: 1001 })],
      });
    });

    it('没注入 writeSnapshot 时照常工作(快照是可选加速)', async () => {
      const service = new MyIssuesService(makeDeps({ readLedger: () => [ledgerRecord()] }));
      const result = await service.list();
      expect(result.items.map((i) => i.number)).toEqual([1001]);
    });
  });

  describe('主通道搜不到时的兜底', () => {
    it('主通道失败 → 换兜底通道,拿到的内容照常并入,且不算失败', async () => {
      const searchAuthoredIssues = vi.fn(async () => {
        throw new Error('HTTP 422 Validation Failed');
      });
      const searchAuthoredIssuesFallback = vi.fn(async () => ({
        issues: [remoteIssue({ number: 34 })],
        totalCount: 1,
      }));
      const service = new MyIssuesService(
        makeDeps({
          resolveGithubEnhancement: async () => GHOST_VIEWER,
          searchAuthoredIssues,
          searchAuthoredIssuesFallback,
        }),
      );

      const result = await service.list();
      expect(searchAuthoredIssuesFallback).toHaveBeenCalledWith('octocat');
      expect(result.items.map((i) => i.number)).toEqual([34]);
      expect(result.items[0]!.sources).toEqual(['github-account']);
      expect(result.githubEnhancementFailed).toBe(false);
      expect(result.degraded).toBeNull();
    });

    it('兜底通道不可用(没装 / 没登录 gh)→ 标记失败,主列表照常', async () => {
      const service = new MyIssuesService(
        makeDeps({
          readLedger: () => [ledgerRecord()],
          resolveGithubEnhancement: async () => GHOST_VIEWER,
          searchAuthoredIssues: async () => {
            throw new Error('HTTP 422');
          },
          searchAuthoredIssuesFallback: async () => null,
        }),
      );

      const result = await service.list();
      expect(result.githubEnhancementFailed).toBe(true);
      expect(result.items.map((i) => i.number)).toEqual([1001]);
      expect(result.degraded).toBeNull();
    });

    it('兜底通道自己也抛错 → 标记失败,不把整页打挂', async () => {
      const service = new MyIssuesService(
        makeDeps({
          resolveGithubEnhancement: async () => GHOST_VIEWER,
          searchAuthoredIssues: async () => {
            throw new Error('HTTP 422');
          },
          searchAuthoredIssuesFallback: async () => {
            throw new Error('gh exploded');
          },
        }),
      );

      await expect(service.list()).resolves.toMatchObject({
        githubEnhancementFailed: true,
        degraded: null,
        items: [],
      });
    });

    it('gh-cli 主通道失败时不调兜底 —— 它自己就是兜底,没有下一条可换', async () => {
      const searchAuthoredIssuesFallback = vi.fn(async () => ({
        issues: [remoteIssue({ number: 99 })],
        totalCount: 1,
      }));
      const service = new MyIssuesService(
        makeDeps({
          resolveGithubEnhancement: async () => ({ source: 'gh-cli', login: 'octocat', token: 't' }),
          searchAuthoredIssues: async () => {
            throw new Error('network down');
          },
          searchAuthoredIssuesFallback,
        }),
      );

      const result = await service.list();
      expect(searchAuthoredIssuesFallback).not.toHaveBeenCalled();
      expect(result.githubEnhancementFailed).toBe(true);
    });

    it('剩余预算不足时不启动兜底 —— 那次请求注定被丢弃又取消不掉', async () => {
      const searchAuthoredIssuesFallback = vi.fn(async () => ({
        issues: [remoteIssue({ number: 34 })],
        totalCount: 1,
      }));
      let clock = 0;
      const service = new MyIssuesService(
        makeDeps({
          now: () => clock,
          enhancementTimeoutMs: 2_000,
          resolveGithubEnhancement: async () => GHOST_VIEWER,
          searchAuthoredIssues: async () => {
            clock = 1_900;
            throw new Error('HTTP 422');
          },
          searchAuthoredIssuesFallback,
        }),
      );

      const result = await service.list();
      expect(searchAuthoredIssuesFallback).not.toHaveBeenCalled();
      expect(result.githubEnhancementFailed).toBe(true);
    });

    it('剩余预算充足时照常启动兜底', async () => {
      const searchAuthoredIssuesFallback = vi.fn(async () => ({
        issues: [remoteIssue({ number: 34 })],
        totalCount: 1,
      }));
      let clock = 0;
      const service = new MyIssuesService(
        makeDeps({
          now: () => clock,
          enhancementTimeoutMs: 8_000,
          resolveGithubEnhancement: async () => GHOST_VIEWER,
          searchAuthoredIssues: async () => {
            clock = 500;
            throw new Error('HTTP 422');
          },
          searchAuthoredIssuesFallback,
        }),
      );

      const result = await service.list();
      expect(searchAuthoredIssuesFallback).toHaveBeenCalledTimes(1);
      expect(result.items.map((i) => i.number)).toEqual([34]);
      expect(result.githubEnhancementFailed).toBe(false);
    });

    it('主通道成功时不碰兜底通道', async () => {
      const searchAuthoredIssuesFallback = vi.fn(async () => null);
      const service = new MyIssuesService(
        makeDeps({
          resolveGithubEnhancement: async () => GHOST_VIEWER,
          searchAuthoredIssues: async () => ({ issues: [remoteIssue()], totalCount: 1 }),
          searchAuthoredIssuesFallback,
        }),
      );

      const result = await service.list();
      expect(searchAuthoredIssuesFallback).not.toHaveBeenCalled();
      expect(result.githubEnhancementFailed).toBe(false);
    });

    it('没配增强时既不搜也不算失败 —— 没配是正常状态', async () => {
      const searchAuthoredIssuesFallback = vi.fn(async () => null);
      const service = new MyIssuesService(
        makeDeps({ resolveGithubEnhancement: async () => null, searchAuthoredIssuesFallback }),
      );

      const result = await service.list();
      expect(searchAuthoredIssuesFallback).not.toHaveBeenCalled();
      expect(result.githubEnhancement).toBeNull();
      expect(result.githubEnhancementFailed).toBe(false);
    });

    it('兜底也算在同一次总 deadline 内,不给增强第二份预算', async () => {
      const service = new MyIssuesService(
        makeDeps({
          readLedger: () => [ledgerRecord()],
          enhancementTimeoutMs: 40,
          resolveGithubEnhancement: async () => GHOST_VIEWER,
          searchAuthoredIssues: async () => {
            await new Promise((resolve) => setTimeout(resolve, 30));
            throw new Error('HTTP 422');
          },
          searchAuthoredIssuesFallback: async () => {
            await new Promise((resolve) => setTimeout(resolve, 60));
            return { issues: [remoteIssue({ number: 34 })], totalCount: 1 };
          },
        }),
      );

      const result = await service.list();
      expect(result.items.map((i) => i.number)).toEqual([1001]);
      expect(result.githubEnhancementFailed).toBe(true);
    });
  });

  it('任一路远端总数多于返回条数时标 truncated', async () => {
    const platformTruncated = new MyIssuesService(
      makeDeps({
        fetchPlatformIssues: async () => ({
          ok: true,
          page: { issues: [remoteIssue()], totalCount: 240 },
        }),
      }),
    );
    await expect(platformTruncated.list()).resolves.toMatchObject({ truncated: true });

    const enhancementTruncated = new MyIssuesService(
      makeDeps({
        resolveGithubEnhancement: async () => GHOST_VIEWER,
        searchAuthoredIssues: async () => ({ issues: [remoteIssue()], totalCount: 240 }),
      }),
    );
    await expect(enhancementTruncated.list()).resolves.toMatchObject({ truncated: true });
  });

  it('TTL 内复用缓存;force 绕过 TTL;invalidate 后重新拉', async () => {
    let clock = 0;
    const fetchPlatformIssues = vi.fn(async () => ({
      ok: true as const,
      page: { issues: [remoteIssue()], totalCount: 1 },
    }));
    const service = new MyIssuesService(
      makeDeps({ fetchPlatformIssues, cacheTtlMs: 1000, now: () => clock }),
    );

    await service.list();
    await service.list();
    expect(fetchPlatformIssues).toHaveBeenCalledTimes(1);

    await service.list({ force: true });
    expect(fetchPlatformIssues).toHaveBeenCalledTimes(2);

    service.invalidate();
    await service.list();
    expect(fetchPlatformIssues).toHaveBeenCalledTimes(3);

    clock += 2000;
    await service.list();
    expect(fetchPlatformIssues).toHaveBeenCalledTimes(4);
  });

  it('并发调用只打一次远端(in-flight 去重)', async () => {
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchPlatformIssues = vi.fn(async () => {
      await gate;
      return { ok: true as const, page: { issues: [remoteIssue()], totalCount: 1 } };
    });
    const service = new MyIssuesService(makeDeps({ fetchPlatformIssues }));
    const both = Promise.all([service.list(), service.list()]);
    release!();
    const [first, second] = await both;
    expect(fetchPlatformIssues).toHaveBeenCalledTimes(1);
    expect(first).toBe(second);
  });
});

describe('MyIssuesService 的账号作用域隔离', () => {
  it('切账号后不复用上一个账号的缓存', async () => {
    let scope = 'owner-a:1';
    const fetchPlatformIssues = vi.fn(async () => ({
      ok: true as const,
      page: {
        issues: [remoteIssue({ number: scope === 'owner-a:1' ? 111 : 222 })],
        totalCount: 1,
      },
    }));
    const service = new MyIssuesService(makeDeps({ fetchPlatformIssues, readScope: () => scope }));

    expect((await service.list()).items.map((i) => i.number)).toEqual([111]);

    scope = 'owner-b:2';
    expect((await service.list()).items.map((i) => i.number)).toEqual([222]);
    expect(fetchPlatformIssues).toHaveBeenCalledTimes(2);

    scope = 'owner-a:3';
    await service.list();
    expect(fetchPlatformIssues).toHaveBeenCalledTimes(3);
  });

  it('切账号后不复用上一个账号的在途请求', async () => {
    let scope = 'owner-a:1';
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchPlatformIssues = vi.fn(async () => {
      await gate;
      return { ok: true as const, page: { issues: [remoteIssue()], totalCount: 1 } };
    });
    const service = new MyIssuesService(makeDeps({ fetchPlatformIssues, readScope: () => scope }));

    const first = service.list();
    scope = 'owner-b:2';
    const second = service.list();
    expect(fetchPlatformIssues).toHaveBeenCalledTimes(2);
    release!();
    await expect(first).rejects.toSatisfy(isStaleAccountScopeError);
    await expect(second).resolves.toMatchObject({ degraded: null });
  });

  it('请求期间切了账号 → 缓存未被投毒,新账号下次必须重新取', async () => {
    let scope = 'owner-a:1';
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchPlatformIssues = vi.fn(async () => {
      await gate;
      return { ok: true as const, page: { issues: [remoteIssue()], totalCount: 1 } };
    });
    const service = new MyIssuesService(makeDeps({ fetchPlatformIssues, readScope: () => scope }));

    const pending = service.list();
    scope = 'owner-b:2';
    release!();
    await expect(pending).rejects.toSatisfy(isStaleAccountScopeError);

    await service.list();
    expect(fetchPlatformIssues).toHaveBeenCalledTimes(2);
  });

  it('结果落地时账号已切换 → 拒绝交付,不把旧账号数据交给调用方', async () => {
    let scope = 'owner-a:1';
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const service = new MyIssuesService(
      makeDeps({
        readScope: () => scope,
        fetchPlatformIssues: async () => {
          await gate;
          return {
            ok: true as const,
            page: { issues: [remoteIssue({ title: '账号 A 的私有标题' })], totalCount: 1 },
          };
        },
      }),
    );

    const pending = service.list();
    scope = 'owner-b:2';
    release!();
    await expect(pending).rejects.toSatisfy(isStaleAccountScopeError);
  });

  it('invalidate 让在飞的旧快照不可落缓存(提交成功后下次一定看到新记录)', async () => {
    let ledger: SubmittedIssueRecord[] = [];
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let gated = true;
    const service = new MyIssuesService(
      makeDeps({
        readLedger: () => ledger,
        fetchPlatformIssues: async () => {
          if (gated) await gate;
          return { ok: false as const, reason: 'platform-unavailable' as const };
        },
      }),
    );

    const pending = service.list();
    ledger = [ledgerRecord({ number: 777 })];
    service.invalidate();
    release!();
    gated = false;
    await pending;

    const next = await service.list();
    expect(next.items.map((i) => i.number)).toEqual([777]);
  });

  it('可选增强卡住时不拖累主列表:超时后当作没有增强,平台结果照常返回', async () => {
    const service = new MyIssuesService(
      makeDeps({
        enhancementTimeoutMs: 5,
        fetchPlatformIssues: async () => ({
          ok: true as const,
          page: { issues: [remoteIssue({ number: 42 })], totalCount: 1 },
        }),
        resolveGithubEnhancement: async () => GHOST_VIEWER,
        searchAuthoredIssues: () => new Promise(() => {}),
      }),
    );
    const result = await service.list();
    expect(result.items.map((i) => i.number)).toEqual([42]);
    expect(result.degraded).toBeNull();
    expect(result.githubEnhancement).toEqual({ login: 'octocat', source: 'ghost' });
  });

  it('增强的总时长有单一 deadline:两段各自不超时但累计超预算时也会被切断', async () => {
    vi.useFakeTimers();
    try {
      const slow = <T>(value: T) => new Promise<T>((r) => setTimeout(() => r(value), 40));
      const service = new MyIssuesService(
        makeDeps({
          enhancementTimeoutMs: 50,
          fetchPlatformIssues: async () => ({
            ok: true as const,
            page: { issues: [remoteIssue({ number: 9 })], totalCount: 1 },
          }),
          resolveGithubEnhancement: () => slow(GHOST_VIEWER),
          searchAuthoredIssues: () => slow({ issues: [remoteIssue({ number: 8 })], totalCount: 1 }),
        }),
      );
      let settled = false;
      const listPromise = service.list().then((r) => {
        settled = true;
        return r;
      });

      await vi.advanceTimersByTimeAsync(40);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(15);
      expect(settled).toBe(true);

      const result = await listPromise;
      expect(result.githubEnhancement).toEqual({ login: 'octocat', source: 'ghost' });
      expect(result.items.map((i) => i.number)).toEqual([9]);
      expect(result.degraded).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('平台通道卡住时有总 deadline,账本记录照常渲染', async () => {
    const service = new MyIssuesService(
      makeDeps({
        platformTimeoutMs: 5,
        readLedger: () => [ledgerRecord({ number: 314 })],
        fetchPlatformIssues: () => new Promise(() => {}),
      }),
    );
    const result = await service.list();
    expect(result.degraded).toBe('fetch-failed');
    expect(result.items.map((i) => i.number)).toEqual([314]);
    expect(result.items[0]!.state).toBe('unknown');
  });

  it('身份解析本身卡住时同样超时,不阻塞主列表', async () => {
    const service = new MyIssuesService(
      makeDeps({
        enhancementTimeoutMs: 5,
        fetchPlatformIssues: async () => ({
          ok: true as const,
          page: { issues: [remoteIssue({ number: 7 })], totalCount: 1 },
        }),
        resolveGithubEnhancement: () => new Promise(() => {}),
      }),
    );
    const result = await service.list();
    expect(result.items.map((i) => i.number)).toEqual([7]);
    expect(result.githubEnhancement).toBeNull();
  });

  it('invalidate 之后发起的查询不复用更早的在途请求', async () => {
    let ledger: SubmittedIssueRecord[] = [];
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let gated = true;
    const fetchPlatformIssues = vi.fn(async () => {
      if (gated) await gate;
      return { ok: false as const, reason: 'platform-unavailable' as const };
    });
    const service = new MyIssuesService(makeDeps({ readLedger: () => ledger, fetchPlatformIssues }));

    const stale = service.list();
    ledger = [ledgerRecord({ number: 555 })];
    service.invalidate();

    gated = false;
    const fresh = service.list();
    expect(fetchPlatformIssues).toHaveBeenCalledTimes(2);
    expect((await fresh).items.map((i) => i.number)).toEqual([555]);

    release!();
    await stale;
  });

  it('同一账号内 TTL 与 in-flight 复用不受影响', async () => {
    const fetchPlatformIssues = vi.fn(async () => ({
      ok: true as const,
      page: { issues: [remoteIssue()], totalCount: 1 },
    }));
    const service = new MyIssuesService(
      makeDeps({ fetchPlatformIssues, readScope: () => 'owner-a:1' }),
    );
    await service.list();
    await service.list();
    expect(fetchPlatformIssues).toHaveBeenCalledTimes(1);
  });
});
