// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';
import type { AgentIslandSessionActivity } from '../../../../shared/agentIsland';
import type { BotGroupSummary } from '../../../../shared/botGroupChat';

const stats = vi.hoisted(() => ({
  sectionRenders: 0,
  groupAvatarRenders: new Map<string, number>(),
  deleteDialogRenders: 0,
  taskStatusIconRenders: 0,
  pushActivity: null as ((list: AgentIslandSessionActivity[]) => void) | null,
}));

const mocks = vi.hoisted(() => ({
  profiles: [] as unknown[],
  groups: [] as BotGroupSummary[],
  sessions: [] as Session[],
  navigate: vi.fn(),
}));

vi.mock('@/hooks/useProviderOnboarding', () => ({
  useProviderOnboarding: () => ({ visible: false }),
}));
vi.mock('@/components/onboarding/ConnectProviderCard', () => ({
  ConnectProviderCard: () => null,
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ dataOwnerId: 'owner' }),
  useOptionalAuthDeviceId: () => null,
}));

const translate = (key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key;
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: translate, i18n: { resolvedLanguage: 'en' } }),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn() }),
}));
vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => ({ dataOwnerId: 'owner', generation: 1 }),
  isDataOwnerGenerationCurrent: () => true,
  isDataOwnerPushCurrent: () => true,
  subscribeDataOwnerGeneration: () => () => {},
}));
vi.mock('../useRemoteBots', () => {
  const none: unknown[] = [];
  const noIds = new Set<string>();
  return { useRemoteBots: () => none, useRemoteCindyIds: () => noIds };
});
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => {
  const none: unknown[] = [];
  return { useDeviceLinkDeviceList: () => none };
});
vi.mock('@/hooks/useCCSessions', async importOriginal => ({
  ...await importOriginal<typeof import('@/hooks/useCCSessions')>(),
  useCCSessions: () => ({ sessions: mocks.sessions }),
}));
vi.mock('react-router-dom', async importOriginal => ({
  ...await importOriginal<typeof import('react-router-dom')>(),
  useNavigate: () => mocks.navigate,
  useLocation: () => ({ pathname: '/bots', search: '', hash: '' }),
  useParams: () => ({}),
}));
vi.mock('../botStore', () => {
  const unread = {};
  return {
    useBotProfiles: () => mocks.profiles,
    hasLoadedBotProfiles: () => true,
    useBotProfilesLoadState: () => 'ready',
    useBotUnreadCounts: () => unread,
    refreshBotProfiles: vi.fn(),
    setBotHidden: vi.fn(),
    setBotPinned: vi.fn(),
    duplicateBotProfile: vi.fn(),
    canonicalBotSessionId: (bot: { sessions?: Array<{ id: string; role?: string }> }) =>
      bot.sessions?.find((session) => session.role === 'canonical')?.id,
  };
});
vi.mock('../botGroupStore', () => ({
  useBotGroupList: () => ({ groups: mocks.groups, loaded: true }),
  refreshBotGroups: vi.fn(),
}));
vi.mock('@/lib/makerChatStore', () => {
  const running = new Map();
  return { makerChatStore: { ensureInitialMessages: vi.fn(), getRunningSnapshot: () => running, subscribeAll: () => () => {} } };
});
vi.mock('../BotGenerationLabel', () => ({
  BotGenerationLabel: () => <span />,
}));
vi.mock('../BotCreateMenu', () => ({
  BotCreateMenu: ({ variant }: { variant?: string }) => {
    if (variant === 'header') stats.sectionRenders += 1;
    return null;
  },
}));
vi.mock('../BotDeleteDialog', () => ({
  BotDeleteDialog: () => {
    stats.deleteDialogRenders += 1;
    return null;
  },
}));
vi.mock('../BotGroupAvatars', async importOriginal => ({
  ...await importOriginal<typeof import('../BotGroupAvatars')>(),
  BotGroupSidebarAvatar: ({ group }: { group?: { id: string } }) => {
    const id = group?.id ?? '';
    stats.groupAvatarRenders.set(id, (stats.groupAvatarRenders.get(id) ?? 0) + 1);
    return <span data-testid={`group-avatar-${id}`} />;
  },
}));
vi.mock('../BotTaskStatusIcon', () => ({
  BotTaskStatusIcon: () => {
    stats.taskStatusIconRenders += 1;
    return <span data-testid="task-status-icon" />;
  },
}));

import { __resetAgentIslandActivityForTests } from '@/state/agentIslandActivity';
import { BotIconStripActiveTasks, useStableIconStripEntries, type IconStripPartnerTaskEntry } from '../BotSidebarNestedTasks';
import { TeammatesSection } from '../TeammatesSection';
import { writeTeammatesViewMode } from '../teammatesSectionPrefs';
import * as nestedTasks from '../useCompanionNestedTasks';
import * as remoteRoster from '../useRemoteBots';

const noop = () => {};

function bot(id: string, name: string, extraSessions: unknown[] = []) {
  return {
    id,
    name,
    description: '',
    avatar: '🧭',
    avatarColor: 'violet',
    enabled: true,
    status: 'active',
    skills: [],
    capabilities: {},
    createdAt: 0,
    lastMessagePreview: `${name} preview`,
    sessions: [{ id: `${id}-chat`, kind: 'chat', role: 'canonical', title: name }, ...extraSessions],
  };
}

function group(overrides: Partial<BotGroupSummary> = {}): BotGroupSummary {
  return {
    id: 'g1',
    name: '周末出游',
    replyMode: 'all',
    speakingMode: 'auto',
    members: [
      { botId: 'mimi', name: '咪咪', avatar: '', avatarColor: 'red', status: 'active' },
      { botId: 'xiaoman', name: '小满', avatar: '', avatarColor: 'blue', status: 'active' },
    ],
    organizerBotId: 'mimi',
    projectDir: null,
    lastMessage: { authorKind: 'bot', authorName: '阿布', preview: '下午见', createdAt: 10 },
    speakingBotIds: [],
    planningBotId: null,
    openPlan: null,
    createdAt: 1,
    updatedAt: 10,
    ...overrides,
  };
}

function activity(
  sessionId: string,
  phase: AgentIslandSessionActivity['phase'],
  extra: Partial<AgentIslandSessionActivity> = {},
): AgentIslandSessionActivity {
  return { sessionId, phase, attention: false, ...extra } as AgentIslandSessionActivity;
}

function push(list: AgentIslandSessionActivity[]) {
  act(() => stats.pushActivity?.(list));
}

function groupRenders(id: string) {
  return stats.groupAvatarRenders.get(id) ?? 0;
}

async function renderSettledSidebar() {
  const view = render(<TeammatesSection />);
  await waitFor(() => expect(screen.getByTestId('group-avatar-g2')).toBeTruthy());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return view;
}

beforeEach(() => {
  stats.sectionRenders = 0;
  stats.groupAvatarRenders.clear();
  stats.deleteDialogRenders = 0;
  stats.taskStatusIconRenders = 0;
  mocks.navigate.mockReset();
  mocks.sessions = [];
  mocks.profiles = [
    bot('mimi', '咪咪', [{ id: 'lane-mimi', kind: 'group', role: 'group', groupId: 'g1', title: 'group lane' }]),
    bot('xiaoman', '小满'),
  ];
  mocks.groups = [
    group({ speakingBotIds: ['mimi'] }),
    group({ id: 'g2', name: '周报', updatedAt: 9 }),
  ];
  window.localStorage.clear();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    writable: true,
    value: {
      agentIsland: {
        onSessionActivity: (cb: (list: AgentIslandSessionActivity[]) => void) => {
          stats.pushActivity = cb;
          return () => undefined;
        },
      },
      localDb: { messages: { onCreated: () => () => undefined } },
      maker: { chatServer: { status: async () => ({ enabled: false }) } },
    },
  });
});

afterEach(() => {
  cleanup();
  act(() => __resetAgentIslandActivityForTests());
  vi.restoreAllMocks();
});

describe('伙伴区渲染次数', () => {
  it('无关任务的活动更新不重画伙伴区和群聊行', async () => {
    await renderSettledSidebar();
    const section = stats.sectionRenders;
    const first = groupRenders('g1');
    const second = groupRenders('g2');
    expect(section).toBeGreaterThan(0);

    push([activity('project-task', 'running', { compactDetail: '读取文件' })]);
    push([activity('project-task', 'running', { compactDetail: '修改代码' })]);
    push([activity('project-task', 'completed')]);

    expect(stats.sectionRenders).toBe(section);
    expect(groupRenders('g1')).toBe(first);
    expect(groupRenders('g2')).toBe(second);
  });

  it('伙伴自己的会话开始工作时只更新伙伴区，群聊行和删除对话框不跟着重画', async () => {
    await renderSettledSidebar();
    const section = stats.sectionRenders;
    const first = groupRenders('g1');
    const second = groupRenders('g2');
    expect(document.querySelector('[data-teammate-running-preview]')).toBeNull();

    push([activity('xiaoman-chat', 'running')]);

    expect(stats.sectionRenders).toBeGreaterThan(section);
    expect(document.querySelector('[data-teammate-running-preview]')).not.toBeNull();
    expect(groupRenders('g1')).toBe(first);
    expect(groupRenders('g2')).toBe(second);
    expect(stats.deleteDialogRenders).toBe(0);
  });

  it('群聊通道等用户处理时只重画该群聊行', async () => {
    await renderSettledSidebar();
    const first = groupRenders('g1');
    const second = groupRenders('g2');
    expect(screen.queryByTestId('bot-group-running')).toBeNull();

    push([activity('lane-mimi', 'needs-interaction')]);

    expect(groupRenders('g1')).toBeGreaterThan(first);
    expect(groupRenders('g2')).toBe(second);
    const waiting = screen.getByTestId('bot-group-running');
    expect(waiting.textContent).toContain('咪咪');
    expect(waiting.textContent).toContain('bots.groupChat.sidebar.waiting');
  });
});

describe('图标条任务区渲染次数', () => {
  const taskSession = { id: 'task-1', title: '整理周报', status: 'active', createdAt: '2026-12-01T00:00:00.000Z' } as Session;
  const seenEntries: Array<readonly IconStripPartnerTaskEntry[]> = [];

  function taskEntry(status: 'running' | 'awaiting'): IconStripPartnerTaskEntry {
    return {
      partnerKey: 'local:mimi',
      bot: { id: 'mimi', name: '咪咪', sessionId: 'mimi-chat' },
      partnerRoute: '/bots/mimi',
      partnerSelected: false,
      cloudHome: false,
      item: {
        session: taskSession,
        bucket: null,
        status,
        inboxSection: null,
        attention: null,
        unreadDone: false,
        isRunning: status === 'running',
        automatic: false,
        activityAt: 1,
        workingPhase: null,
        compactDetail: null,
        startedAtMs: null,
      },
    };
  }

  it('图标模式首次渲染远程伙伴的进行中任务', () => {
    writeTeammatesViewMode('owner', 'icons');
    vi.spyOn(remoteRoster, 'useRemoteBots').mockReturnValue([{
      ...bot('writer', '写手'), deviceId: 'home', deviceName: 'Home', online: true,
      preview: '', activityAt: 12, sessionId: 'writer-chat', status: 'active',
    }]);
    const tasks = [taskEntry('running').item];
    vi.spyOn(nestedTasks, 'useCompanionNestedTasks').mockReturnValue({
      nestedTasksByGroup: new Map(),
      nestedTasksByPartner: new Map([['home:writer', {
        allTasks: tasks, sidebarTasks: tasks, working: tasks, inbox: [], snoozed: [], archived: [],
        inboxCount: 0, workingCount: 1, snoozedCount: 0, archivedCount: 0,
        awaitingCount: 0, errorCount: 0, unreadDoneCount: 0, unreadDoneKeys: [],
      }]]),
    });
    render(<TeammatesSection />);
    fireEvent.click(screen.getByTestId('bot-icons-active-toggle'));
    expect(screen.getByTestId('bot-icons-active-tasks').textContent).toContain(taskSession.title);
  });

  function IconStripHarness({ status }: { status: 'running' | 'awaiting' }) {
    const entries = useStableIconStripEntries([taskEntry(status)]);
    seenEntries.push(entries);
    return <BotIconStripActiveTasks entries={entries} expanded={false} activeTaskId={null} onToggleExpand={noop} />;
  }

  it('父组件重画但任务内容没变时复用同一组条目，任务区不重画', () => {
    seenEntries.length = 0;
    const view = render(<IconStripHarness status="running" />);
    const initial = stats.taskStatusIconRenders;
    expect(initial).toBeGreaterThan(0);

    view.rerender(<IconStripHarness status="running" />);
    view.rerender(<IconStripHarness status="running" />);

    expect(seenEntries).toHaveLength(3);
    expect(seenEntries[1]).toBe(seenEntries[0]);
    expect(seenEntries[2]).toBe(seenEntries[0]);
    expect(stats.taskStatusIconRenders).toBe(initial);

    view.rerender(<IconStripHarness status="awaiting" />);

    expect(seenEntries[3]).not.toBe(seenEntries[0]);
    expect(seenEntries[3]![0]!.item.status).toBe('awaiting');
    expect(stats.taskStatusIconRenders).toBeGreaterThan(initial);
  });
});
