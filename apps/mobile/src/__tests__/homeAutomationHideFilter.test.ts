/**
 * 测试价值
 * - 生产入口与可观察结果：createHomeContentFilter（Mobile 首页内容筛选），断言开启
 *   hideAutomations 后同步隐藏 scheduler、历史 `[Schedule] ` 前缀以及伙伴例行任务。
 * - Bug／规则依据：修复 Mobile homeContentFilters.ts 仅判断 source === 'scheduler' 导致的过滤遗漏。
 * - 现有覆盖缺口：此前无单测覆盖 legacy [Schedule] 与伙伴例行任务在 hideAutomations 下的行为。
 * - 最小失败输入：4 条最小 RemoteSessionListItem（普通、scheduler、[Schedule] 前缀、伙伴例行）。
 * - tier：unit（纯内存）。
 */

import { describe, expect, it } from 'vitest';

import { applyHomeContentFilters, createHomeContentFilter } from '@/session/homeContentFilters';
import { buildInboxHomeSections } from '@/session/homeSections';
import { EMPTY_HOME_PRIORITY_CONTEXT } from '@/session/homeListPriority';
import type { MobileHomePresentation } from '@/session/mobileHome';
import type { RemoteSessionListItem } from '@/session/sessionList';

function makeItem(id: string, sessionOverrides: Partial<RemoteSessionListItem['session']>): RemoteSessionListItem {
  return {
    session: {
      id,
      title: sessionOverrides.title ?? id,
      workingDir: '/repo',
      projectDir: '/repo',
      workspaceKind: 'project',
      model: 'claude-sonnet-4-6',
      status: 'active',
      agentKind: 'cc',
      source: 'desktop',
      userSendAt: '2026-11-26T10:00:00.000Z',
      createdAt: '2026-11-26T10:00:00.000Z',
      updatedAt: '2026-11-26T10:00:00.000Z',
      ...sessionOverrides,
    },
    title: sessionOverrides.title ?? id,
    subtitle: '',
    detail: '',
    lastActivityAt: '2026-11-26T10:00:00.000Z',
    pendingInteractionCount: 0,
    scheduleInfo: null,
  };
}

describe('Mobile homeContentFilters hideAutomations', () => {
  it('hides scheduler, legacy [Schedule] prefix, and teammate routine tasks consistently with grouping', () => {
    const filter = createHomeContentFilter({
      projects: 'all',
      vendor: 'all',
      lastActivity: 'all',
      teammates: 'all',
      hideAutomations: true,
    }, Date.parse('2026-11-26T12:00:00.000Z'));

    expect(filter).not.toBeNull();
    const items = [
      makeItem('ordinary', { title: 'User task' }),
      makeItem('scheduler', { title: 'Daily', source: 'scheduler' }),
      makeItem('legacy-sched', { title: '[Schedule] Nightly', source: 'desktop' }),
      makeItem('bot-routine', { title: 'Routine', source: 'bot', companion: { id: 'b1', role: 'routine', routineId: 'r1' } }),
      makeItem('bot-routine-no-id', { title: 'Routine old', source: 'bot', companion: { id: 'b1', role: 'routine' } }),
      makeItem('bot-chat', { title: 'Chat', source: 'bot', companion: { id: 'b1', role: 'conversation' } }),
      makeItem('partial-no-title', { title: undefined as unknown as string, source: 'desktop' }),
    ];

    const kept = items.map((item) => filter!(item)).filter((item): item is RemoteSessionListItem => item !== null);
    expect(kept.map((item) => item.session.id)).toEqual(['ordinary', 'bot-chat', 'partial-no-title']);
  });

  // Unit: hideIm filters built-in IM, official X/Slack, IM plugin, and companion IM lanes while keeping
  // desktop tasks, plain plugin tasks, and internal companion groups visible.
  it('hides IM tasks across all 4 origins when hideIm is enabled', () => {
    const filter = createHomeContentFilter({
      projects: 'all',
      vendor: 'all',
      lastActivity: 'all',
      teammates: 'all',
      hideIm: true,
    }, Date.parse('2026-11-26T12:00:00.000Z'));

    expect(filter).not.toBeNull();
    const items = [
      makeItem('ordinary', { source: 'desktop' }),
      makeItem('wechat', { source: 'wechat' }),
      makeItem('official-x', { source: 'x' }),
      makeItem('official-slack', { source: 'desktop', imChannel: 'slack' }),
      makeItem('plugin-wechat', { source: 'plugin', imChannel: 'wechat' }),
      makeItem('plugin-plain', { source: 'plugin' }),
      makeItem('bot-channel', { source: 'bot', companion: { id: 'b1', role: 'channel', channel: 'feishu' } }),
      makeItem('bot-group', { source: 'bot', companion: { id: 'b1', role: 'group' } }),
    ];

    const kept = items.map((item) => filter!(item)).filter((item): item is RemoteSessionListItem => item !== null);
    expect(kept.map((item) => item.session.id)).toEqual(['ordinary', 'plugin-plain', 'bot-group']);
  });

  // Unit: Mobile Inbox "Pending" (applyHomeContentFilters -> buildInboxHomeSections) hides both IM tasks
  // (WeChat plugin + iMessage companion channel) and automation-sent PR follow-up tasks (both new-host
  // lastUserTurnFromAutomation and old-host active follow-up fallback) while keeping ordinary pending tasks visible.
  it('hides IM tasks and automation-sent PR follow-up tasks from Inbox Pending', () => {
    const now = Date.parse('2026-12-05T12:00:00.000Z');
    const pendingTask = makeItem('ordinary-pending', {
      title: 'Ordinary pending task',
      source: 'desktop',
      lastUserTurnFromAutomation: false,
      lastTurnEndedAt: now - 60_000,
    });
    const wechatPluginIm = makeItem('wechat-plugin', {
      title: '[微信·群] 小鬼当家',
      source: 'plugin',
      imChannel: 'wechat',
      workspaceKind: 'dialogue',
      workingDir: null,
      projectDir: null,
      lastTurnEndedAt: now - 50_000,
    });
    const imessageBotIm: RemoteSessionListItem = {
      ...makeItem('imessage-bot', {
        title: 'iMessage · 小鬼当家',
        source: 'bot',
        companion: { id: 'bot-1', role: 'channel', channel: 'imessage' },
        lastTurnEndedAt: now - 40_000,
      }),
      pendingInteractionCount: 1,
    };
    const prNewHost = makeItem('pr-15717', {
      title: '#15717 PR follow-up',
      source: 'desktop',
      lastUserTurnFromAutomation: true,
      lastTurnEndedAt: now - 30_000,
    });
    const prOldHost: RemoteSessionListItem = {
      ...makeItem('pr-1961-old-host', {
        title: '#1961 PR follow-up (old host)',
        source: 'desktop',
        lastTurnEndedAt: now - 20_000,
      }),
      scheduleInfo: {
        scheduleId: 'sched-1961',
        scheduleName: 'PR #1961',
        scheduleStatus: 'active',
        hasActiveFollowUp: true,
        unreadRunIds: ['r1'],
        unreadCount: 1,
        running: false,
        latestRunAt: now - 25_000,
      },
    };
    const humanWithPausedSchedule: RemoteSessionListItem = {
      ...makeItem('human-paused-sched', {
        title: 'Human chat with paused schedule',
        source: 'desktop',
        lastTurnEndedAt: now - 10_000,
      }),
      scheduleInfo: {
        scheduleId: 'sched-paused',
        scheduleName: 'Old paused schedule',
        scheduleStatus: 'paused',
        hasActiveFollowUp: false,
        allSchedulesStopped: true,
        unreadRunIds: [],
        unreadCount: 0,
        running: false,
        latestRunAt: now - 86_400_000,
      },
    };

    const home = {
      deviceFilters: [],
      pinned: [],
      chats: [wechatPluginIm],
      projects: [{
        key: 'mac:/repo',
        deviceId: 'mac',
        deviceName: 'Mac Studio',
        workingDir: '/repo',
        title: 'cindy',
        subtitle: '',
        pendingInteractionCount: 1,
        sessionCount: 5,
        latestActivityAt: new Date(now).toISOString(),
        sessions: [pendingTask, imessageBotIm, prNewHost, prOldHost, humanWithPausedSchedule],
      }],
    } as unknown as MobileHomePresentation;

    const priorityCtx = {
      ...EMPTY_HOME_PRIORITY_CONTEXT,
      unreadSessionIds: new Set([
        pendingTask.session.id,
        wechatPluginIm.session.id,
        imessageBotIm.session.id,
        prNewHost.session.id,
        prOldHost.session.id,
        humanWithPausedSchedule.session.id,
      ]),
    };

    const unfilteredPending = buildInboxHomeSections(home, new Set(), priorityCtx, now)
      .find((section) => section.key === 'inbox-inbox')
      ?.data.map((row) => (row.kind === 'session' ? row.item.session.id : row.key)) ?? [];
    expect(unfilteredPending.sort()).toEqual([
      'human-paused-sched',
      'imessage-bot',
      'ordinary-pending',
      'pr-15717',
      'pr-1961-old-host',
      'wechat-plugin',
    ]);

    const filtered = applyHomeContentFilters(home, {
      projects: 'all',
      vendor: 'all',
      lastActivity: 'all',
      teammates: 'all',
      hideAutomations: true,
      hideIm: true,
    }, now);

    const sections = buildInboxHomeSections(filtered, new Set(), priorityCtx, now);
    const pendingSection = sections.find((section) => section.key === 'inbox-inbox');
    const pendingIds = (pendingSection?.data ?? []).map((row) => (row.kind === 'session' ? row.item.session.id : row.key));
    expect(pendingIds.sort()).toEqual(['human-paused-sched', 'ordinary-pending']);
  });
});
