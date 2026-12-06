// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：移动端伙伴活跃任务归属与 Inbox 分桶（classifyMobileTeammateTasks / groupHomeTeammateTasks）、
 *   首页下方任务列表去重（omitClaimedTeammateTasks）、伙伴列表行下嵌套任务（HomeTeammateNestedTasks）
 *   与头像模式下活跃任务条（HomeTeammatesStripActiveTasks）点按直进任务页。
 * - 规则依据：与桌面端共用 @cindy/maker-shared/live-task-priority 的 taskInboxSection / isTeammateOwnInboxTask，
 *   待处理与进行中任务收束到伙伴名下，已处理自动退场到「近况」，单栏移动端点击任务直达会话页。
 * - tier：unit（jsdom）。
 */
import { act, createElement as el } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import type { MobileHomePresentation } from '@cindy/maker-shared/mobile-home';
import type { RemoteSession } from '@/session/types';

vi.mock('react-native', () => ({
  View: ({ children, testID }: any) => el('div', { 'data-testid': testID }, children),
  Pressable: ({ children, testID, onPress, accessibilityLabel }: any) =>
    el('button', { 'data-testid': testID, 'aria-label': accessibilityLabel, onClick: onPress }, children),
  StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1 },
}));
vi.mock('lucide-react-native', () => ({
  ChevronDown: () => null,
  ChevronRight: () => null,
  CircleCheck: () => null,
  LoaderCircle: () => null,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }),
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID }: any) => el('span', { 'data-testid': testID }, children),
}));
vi.mock('@/components/RemoteCompanionAvatar', () => ({
  RemoteCompanionAvatar: ({ name }: any) => el('i', { 'data-testid': `mini-avatar.${name}` }),
}));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (fn: (c: typeof tokens.lightColors) => unknown) => fn(tokens.lightColors),
  };
});
vi.mock('@/session/CompanionListRow', () => ({ COMPANION_ROW_AVATAR_SIZE: 44 }));
vi.mock('@/session/listDisclosureTransition', () => ({
  DisclosureItem: ({ children }: any) => el('div', null, children),
}));
vi.mock('@/utils/useMinuteNow', () => ({ useMinuteNow: () => Date.now() }));
vi.mock('@/session/sessionList', () => ({
  formatRemoteSessionSidebarTime: () => '2m',
}));

const {
  classifyMobileTeammateTasks,
  groupHomeTeammateTasks,
  mergeMobileTeammateStatus,
  omitClaimedTeammateTasks,
} = await import('@/session/teammateWorkspaceTasks');
const { HomeTeammateNestedTasks, HomeTeammatesStripActiveTasks } = await import(
  '@/session/HomeTeammateTasks'
);

const BOT_WS = '/Users/chris/.config/Cindy/owners/owner-1/bots/cindy-default/workspace';

function makeSession(overrides: Partial<RemoteSession> & { id: string; title: string }): RemoteSession {
  return {
    status: 'active',
    agentKind: 'codex',
    deviceLinkDeviceId: 'mac-1',
    deviceLinkDeviceName: 'Mac Studio',
    workingDir: BOT_WS,
    projectDir: BOT_WS,
    updatedAt: '2026-12-06T09:30:00Z',
    createdAt: '2026-12-06T09:00:00Z',
    taskTeammate: { id: 'cindy-default', name: 'Cindy' },
    ...overrides,
  } as RemoteSession;
}

function makeTeammateRow(botId: string, deviceId = 'mac-1', mainSessionId = 'main-s1'): HostedRemoteCollectionItem {
  return {
    key: `${deviceId}:${botId}`,
    host: { deviceId, deviceName: 'Mac Studio' },
    item: {
      ref: { collectionId: 'teammates', kind: 'bot', id: botId },
      revision: '1',
      links: [
        { rel: 'conversation', target: { kind: 'session', sessionId: mainSessionId } },
      ],
      display: { title: botId === 'cindy-default' ? 'Cindy' : botId },
    },
  } as HostedRemoteCollectionItem;
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
});

describe('teammateWorkspaceTasks (mobile Inbox parity)', () => {
  it('groups active partner tasks using shared Inbox rules, recedes settled teammate tasks, and deduplicates lower Home list without touching pinned tasks', () => {
    const errTask = makeSession({ id: 't-err', title: 'Fix CI timeout', updatedAt: '2026-12-06T09:40:00Z' });
    const runTask = makeSession({ id: 't-run', title: 'Run OIDC tests', updatedAt: '2026-12-06T09:45:00Z' });
    const unreadDone = makeSession({ id: 't-unread', title: 'Fresh summary', updatedAt: '2026-12-06T09:35:00Z' });
    const settledTask = makeSession({ id: 't-settled', title: 'Old read summary', updatedAt: '2026-12-01T09:00:00Z' });
    const pinnedTask = makeSession({ id: 't-pinned', title: 'Pinned active task', pinnedAt: '2026-12-06T09:00:00Z', updatedAt: '2026-12-06T09:50:00Z' });
    const mainChat = makeSession({ id: 'main-s1', title: 'Cindy' });
    const userTask = makeSession({ id: 't-user', title: 'Owner standalone task', workingDir: '/repo/app', projectDir: '/repo/app', taskTeammate: null });

    const activities = new Map<string, any>([
      ['t-err', { phase: 'error', attention: true }],
      ['t-unread', { phase: 'completed', attention: true }],
    ]);

    const grouping = groupHomeTeammateTasks({
      sessions: [errTask, runTask, unreadDone, settledTask, pinnedTask, mainChat, userTask],
      teammates: [makeTeammateRow('cindy-default')],
      cloudIds: new Set(),
      cindyIds: new Set(['cindy-default']),
      signals: {
        runningSessionIds: new Set(['t-run', 't-pinned']),
        getLiveActivity: (id) => activities.get(id) ?? null,
      },
      nowMs: Date.parse('2026-12-06T10:00:00Z'),
    });

    const cindyKey = JSON.stringify(['teammate', 'cindy']);
    const summary = grouping.byTeammateKey.get(cindyKey)!;
    expect(summary).toBeDefined();
    // Main conversation & standalone user task excluded; settled task recedes out of sidebarTasks.
    expect(summary.sidebarTasks.map((t) => t.session.id)).toEqual([
      't-err',
      't-pinned',
      't-run',
      't-unread',
    ]);
    expect(summary.done.map((t) => t.session.id)).toContain('t-settled');
    expect(mergeMobileTeammateStatus('idle', summary)).toBe('error');

    // Claimed keys exclude pinned tasks so explicit pins stay in Pinned.
    expect(grouping.claimedSessionKeys.has('mac-1:t-err')).toBe(true);
    expect(grouping.claimedSessionKeys.has('mac-1:t-run')).toBe(true);
    expect(grouping.claimedSessionKeys.has('mac-1:t-pinned')).toBe(false);

    const home = {
      pinned: [{ session: pinnedTask }],
      chats: [{ session: errTask }, { session: userTask }],
      projects: [{ key: 'p1', sessions: [{ session: runTask }, { session: userTask }] }],
      deviceFilters: [],
      selectedDeviceId: null,
      primaryDevice: null,
    } as unknown as MobileHomePresentation;

    const deduped = omitClaimedTeammateTasks(home, grouping.claimedSessionKeys);
    expect(deduped.chats.map((i) => i.session.id)).toEqual(['t-user']);
    expect(deduped.projects[0]?.sessions.map((i) => i.session.id)).toEqual(['t-user']);
    expect(deduped.pinned.map((i) => i.session.id)).toEqual(['t-pinned']);
  });
});

describe('HomeTeammateNestedTasks & HomeTeammatesStripActiveTasks', () => {
  it('renders List Mode nested active tasks without a home-chat row and opens the task directly on tap', async () => {
    const tRun = makeSession({ id: 't-run', title: 'Run unit tests' });
    const tSettled = makeSession({ id: 't-settled', title: 'Old done task' });
    const summary = classifyMobileTeammateTasks(
      [tRun, tSettled],
      { runningSessionIds: new Set(['t-run']), getLiveActivity: () => null },
      Date.now(),
    );
    const onOpenTask = vi.fn();

    await act(async () => {
      root.render(
        el(HomeTeammateNestedTasks, {
          teammateKey: 'cindy',
          summary,
          expanded: true,
          lastPartner: false,
          onOpenTask,
        }),
      );
    });

    expect(container.textContent).toContain('Run unit tests');
    expect(container.textContent).not.toContain('Old done task');
    const btn = container.querySelector<HTMLButtonElement>('[data-testid="home.teammateTask.t-run"]');
    expect(btn).toBeTruthy();
    await act(async () => btn!.click());
    expect(onOpenTask).toHaveBeenCalledWith(tRun);
  });

  it('renders Avatar Mode collapsible active tasks strip and opens the tapped task directly', async () => {
    const tErr = makeSession({ id: 't-err', title: 'Fix login bug' });
    const summary = classifyMobileTeammateTasks(
      [tErr],
      {
        runningSessionIds: new Set(),
        getLiveActivity: () => ({ phase: 'error', attention: true } as any),
      },
      Date.now(),
    );
    const onToggle = vi.fn();
    const onOpenTask = vi.fn();

    await act(async () => {
      root.render(
        el(HomeTeammatesStripActiveTasks, {
          entries: [
            {
              teammateKey: 'cindy',
              teammateName: 'Cindy',
              deviceId: 'mac-1',
              avatar: undefined,
              online: true,
              item: summary.sidebarTasks[0]!,
            },
          ],
          expanded: true,
          onToggleExpand: onToggle,
          onOpenTask,
        }),
      );
    });

    expect(container.querySelector('[data-testid="home.teammatesStripTasks"]')).toBeTruthy();
    const toggle = container.querySelector<HTMLButtonElement>('[data-testid="home.teammatesStripTasksToggle"]');
    await act(async () => toggle!.click());
    expect(onToggle).toHaveBeenCalledTimes(1);

    const taskBtn = container.querySelector<HTMLButtonElement>('[data-testid="home.teammatesStripTask.t-err"]');
    await act(async () => taskBtn!.click());
    expect(onOpenTask).toHaveBeenCalledWith(tErr);
  });
});
