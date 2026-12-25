import { describe, expect, it } from 'vitest';

import type { MyIssueItem, MyIssuesResult } from '@/../shared/myIssues';

import { canTrustEmptyList, selectMyIssuesNotices } from '../lib/myIssuesNotices';

function item(over: Partial<MyIssueItem> = {}): MyIssueItem {
  return {
    number: 1,
    url: 'https://github.com/makecindy/cindy/issues/1',
    title: 't',
    type: 'bug',
    state: 'unknown',
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: null,
    commentCount: null,
    sources: ['cindy-tool'],
    ...over,
  };
}

function result(over: Partial<MyIssuesResult> = {}): MyIssuesResult {
  return {
    items: [],
    githubEnhancement: null,
    githubEnhancementFailed: false,
    degraded: null,
    truncated: false,
    ...over,
  };
}

const enhanced = { login: 'octocat', source: 'ghost' as const };

describe('selectMyIssuesNotices', () => {
  it('一切正常时不打扰用户', () => {
    expect(selectMyIssuesNotices(result({ items: [item()] }))).toEqual([]);
  });

  it('平台接口未就绪 + 列表只有本机账本:说「只显示本机记录」成立', () => {
    expect(
      selectMyIssuesNotices(
        result({ degraded: 'platform-unavailable', items: [item({ state: 'unknown' })] }),
      ),
    ).toEqual(['issueTracker.mine.platformUnavailableHint']);
  });

  it('平台接口未就绪 + 一条都没有:**必须**提示 —— 空的本机兜底不能证明远端历史为空', () => {
    expect(selectMyIssuesNotices(result({ degraded: 'platform-unavailable' }))).toEqual([
      'issueTracker.mine.platformUnavailableHint',
    ]);
  });

  it('平台接口未就绪但列表全部来自远端:提示历史可能不全,但不说「只显示本机记录」', () => {
    expect(
      selectMyIssuesNotices(
        result({
          degraded: 'platform-unavailable',
          items: [
            item({ number: 1, state: 'open', sources: ['github-account'] }),
            item({ number: 2, state: 'closed', sources: ['github-account'] }),
          ],
        }),
      ),
    ).toEqual(['issueTracker.mine.platformUnavailablePartialHint']);
  });

  it('混合列表(增强有内容 + 账本里一条平台代发):不得谎称「只显示本机记录」', () => {
    expect(
      selectMyIssuesNotices(
        result({
          degraded: 'platform-unavailable',
          items: [
            item({ number: 1, state: 'open', sources: ['github-account'] }),
            item({ number: 2, state: 'unknown', sources: ['cindy-tool'] }),
          ],
        }),
      ),
    ).toEqual(['issueTracker.mine.platformUnavailablePartialHint']);
  });

  it('未登录 / 取数失败无条件提示,空列表时也要说清是「没查到」而不是「没有」', () => {
    expect(selectMyIssuesNotices(result({ degraded: 'not-signed-in' }))).toEqual([
      'issueTracker.mine.notSignedInHint',
    ]);
    expect(selectMyIssuesNotices(result({ degraded: 'fetch-failed' }))).toEqual([
      'issueTracker.mine.fetchFailedHint',
    ]);
  });

  it('取数失败但增强带回了远端条目:不说「只显示本机记录」(否则与同页列出的自相矛盾)', () => {
    const withRemote = result({
      degraded: 'fetch-failed',
      items: [item({ state: 'open' }), item({ number: 2 })],
    });
    expect(selectMyIssuesNotices(withRemote)).toEqual([
      'issueTracker.mine.fetchFailedPartialHint',
    ]);

    const ledgerOnly = result({ degraded: 'fetch-failed', items: [item(), item({ number: 2 })] });
    expect(selectMyIssuesNotices(ledgerOnly)).toEqual(['issueTracker.mine.fetchFailedHint']);
  });

  it('判据看 state 而不是 sources —— 账本里 github-user 的记录也打 github-account', () => {
    const ledgerGithubUser = result({
      degraded: 'fetch-failed',
      items: [item({ sources: ['cindy-tool', 'github-account'], state: 'unknown' })],
    });
    expect(selectMyIssuesNotices(ledgerGithubUser)).toEqual(['issueTracker.mine.fetchFailedHint']);
  });

  it('增强配了却没用上:单独一条提示,排在主来源之后', () => {
    const ghostFailed = { githubEnhancementFailed: true, githubEnhancement: enhanced } as const;
    expect(selectMyIssuesNotices(result(ghostFailed))).toEqual([
      'issueTracker.mine.enhancementFailedHint',
    ]);
    expect(
      selectMyIssuesNotices(result({ degraded: 'platform-unavailable', ...ghostFailed })),
    ).toEqual([
      'issueTracker.mine.platformUnavailableHint',
      'issueTracker.mine.enhancementFailedHint',
    ]);
  });

  it('回退救回来时不提示 —— 没有可见损失就不打扰用户', () => {
    expect(
      selectMyIssuesNotices(
        result({ githubEnhancementFailed: false, items: [item({ state: 'open' })] }),
      ),
    ).toEqual([]);
  });

  describe('canTrustEmptyList', () => {
    it('三路都真查过且成功才可确证「真的没有」', () => {
      expect(canTrustEmptyList(result({ githubEnhancement: enhanced }))).toBe(true);
    });

    it('没配增强 ⇒ 不可确证 —— GitHub 账号那一路根本没查过', () => {
      expect(canTrustEmptyList(result({ githubEnhancement: null }))).toBe(false);
    });

    it('任一路降级或失败就不可确证', () => {
      for (const over of [
        { degraded: 'platform-unavailable' as const },
        { degraded: 'not-signed-in' as const },
        { degraded: 'fetch-failed' as const },
        { githubEnhancementFailed: true },
      ]) {
        expect(canTrustEmptyList(result({ githubEnhancement: enhanced, ...over }))).toBe(false);
      }
    });
  });

  describe('增强失败提示按来源分版', () => {
    it('ghost 来源:给插件令牌那版指引', () => {
      expect(
        selectMyIssuesNotices(
          result({
            githubEnhancementFailed: true,
            githubEnhancement: { login: 'octocat', source: 'ghost' },
          }),
        ),
      ).toEqual(['issueTracker.mine.enhancementFailedHint']);
    });

    it('gh-cli 来源:用不提插件的通用版 —— 那种用户根本没在用插件', () => {
      expect(
        selectMyIssuesNotices(
          result({
            githubEnhancementFailed: true,
            githubEnhancement: { login: 'octocat', source: 'gh-cli' },
          }),
        ),
      ).toEqual(['issueTracker.mine.enhancementFailedGenericHint']);
    });

    it('连来源都不知道(配了却问不出身份)→ 也用通用版,不指向插件页', () => {
      expect(
        selectMyIssuesNotices(
          result({ githubEnhancementFailed: true, githubEnhancement: null }),
        ),
      ).toEqual(['issueTracker.mine.enhancementFailedGenericHint']);
    });
  });

  it('截断与降级可以同时提示', () => {
    expect(
      selectMyIssuesNotices(result({ degraded: 'fetch-failed', truncated: true, items: [item()] })),
    ).toEqual(['issueTracker.mine.fetchFailedHint', 'issueTracker.mine.truncatedHint']);
  });

  it('提示文案 key 与 UI 用的一致(没有 GitHub 身份时绝不提示连接 GitHub)', () => {
    const keys = [
      ...selectMyIssuesNotices(result({ degraded: 'platform-unavailable', items: [item()] })),
      ...selectMyIssuesNotices(result({ degraded: 'not-signed-in' })),
      ...selectMyIssuesNotices(result({ degraded: 'fetch-failed' })),
      ...selectMyIssuesNotices(result({ truncated: true })),
    ];
    expect(keys.some((key) => /viewerNone|noToken|connectGithub/i.test(key))).toBe(false);
  });
});
