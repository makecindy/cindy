import { describe, expect, it } from 'vitest';

import { resolveSessionCardBody } from '../sessionCardPreview';
import { resolvePluginPageListActivity } from '@cindy/maker-shared/session-list';
import { projectSidebarSessionActivity, resolveSidebarRightStatus } from '../sidebarRightStatus';

it('prioritizes the current plugin page phase over a stale unread error', () => {
  const page = (pluginPageActivityPhase: 'running' | 'needs-interaction' | 'error', preview: string) => ({
    id: 'page',
    source: 'plugin-page' as const,
    pluginPageActivityPhase,
    preview,
  });
  const staleError = { sessionId: 'page', phase: 'error' as const, attention: true, compactDetail: '' };
  const resolveStatus = (
    currentPage: ReturnType<typeof page>,
    liveActivity: typeof staleError,
    options: { hasAttentionNotification?: boolean; attentionKind?: 'error' | 'awaiting' } = {},
  ) => resolveSidebarRightStatus(projectSidebarSessionActivity({
    sessionId: currentPage.id,
    liveActivity: resolvePluginPageListActivity(currentPage, liveActivity),
    hasAttentionNotification: options.hasAttentionNotification ?? false,
    isRunning: false,
    isUrgentFromContext: false,
    attentionKind: options.attentionKind,
  }));

  expect(resolveStatus(page('error', 'Step failed'), staleError)).toBe('error');
  expect(resolveStatus(page('running', 'Running: retry'), staleError)).toBe('running');
  expect(resolveStatus(page('running', 'Running: retry'), staleError, {
    hasAttentionNotification: true,
    attentionKind: 'error',
  })).toBe('running');
  expect(resolveStatus(page('needs-interaction', 'Approve next step'), staleError, {
    hasAttentionNotification: true,
    attentionKind: 'error',
  })).toBe('awaiting');
  expect(resolveStatus(page('error', 'Step failed again'), staleError, {
    hasAttentionNotification: true,
    attentionKind: 'error',
  })).toBe('error');

  const ordinaryStatus = projectSidebarSessionActivity({
    sessionId: 'ordinary',
    liveActivity: { phase: 'running', attention: false, compactDetail: '' },
    hasAttentionNotification: true,
    isRunning: false,
    isUrgentFromContext: false,
    attentionKind: 'error',
  });
  expect(resolveSidebarRightStatus(ordinaryStatus)).toBe('error');
  expect(resolvePluginPageListActivity({ ...page('running', 'Working'), source: 'desktop' }, null)).toBeNull();
});

describe('resolveSessionCardBody', () => {
  it('list 模式只用最近消息,即使有摘要', () => {
    expect(
      resolveSessionCardBody({
        variant: 'list',
        pinned: true,
        summary: 'PR 已提交并开启，相关单测通过。',
        preview: '不是键盘没插上，是同时有两份 Cindy 在抢同一块 HID。',
      }),
    ).toBe('不是键盘没插上，是同时有两份 Cindy 在抢同一块 HID。');
  });

  it('卡片 + 置顶才用摘要', () => {
    expect(
      resolveSessionCardBody({
        variant: 'card',
        pinned: true,
        summary: 'PR 已提交并开启，相关单测通过。',
        preview: '不是键盘没插上',
      }),
    ).toBe('PR 已提交并开启，相关单测通过。');
  });

  it('卡片但未置顶回退最近消息', () => {
    expect(
      resolveSessionCardBody({
        variant: 'card',
        pinned: false,
        summary: 'PR 已提交并开启，相关单测通过。',
        preview: '看一下我们现在的开发版',
      }),
    ).toBe('看一下我们现在的开发版');
  });

  it('摘要为空时卡片也回退 preview', () => {
    expect(
      resolveSessionCardBody({
        variant: 'card',
        pinned: true,
        summary: '  ',
        preview: '最近一条消息',
      }),
    ).toBe('最近一条消息');
  });
});
