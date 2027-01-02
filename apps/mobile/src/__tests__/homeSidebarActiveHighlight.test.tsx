// @vitest-environment jsdom
import { act, createContext, createElement as el, Profiler, useContext } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const wallpaperSelection = createContext<'none' | 'custom'>('none');
const h = vi.hoisted(() => ({
  mode: 'light' as 'light' | 'dark',
}));

vi.mock('react-native-reanimated', async () => (await import('./homeRowFixture')).rowReanimatedModule(({ testID }: any) => el('i', { 'data-testid': testID })));
vi.mock('@/platform/gestureHandler', async () => (await import('./homeRowFixture')).rowGestureModule);
vi.mock('react-native', () => ({
  LayoutAnimation: { configureNext: vi.fn(), Presets: { easeInEaseOut: {} } },
  View: ({ children, testID, style }: any) => el('div', {
    'data-testid': testID,
    'data-fill': Object.assign({}, ...[style].flat(Infinity).filter(Boolean)).backgroundColor,
    style: Object.assign({}, ...[style].flat(Infinity).filter(Boolean)),
  }, children),
  Pressable: ({ children, testID, accessibilityLabel, accessibilityState, disabled, onPress, style }: any) => {
    const resolved = Object.assign({}, ...[typeof style === 'function' ? style({ pressed: false }) : style].flat(Infinity).filter(Boolean));
    return el('button', {
      'data-testid': testID,
      'aria-label': accessibilityLabel,
      'aria-selected': accessibilityState?.selected,
      disabled,
      onClick: onPress,
      'data-fill': resolved.backgroundColor,
      style: resolved,
    }, children);
  },
  StyleSheet: { create: <T,>(v: T) => v, hairlineWidth: 1 },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }),
}));
vi.mock('lucide-react-native', () => ({
  ChevronDown: () => null,
  ChevronRight: () => null,
  Circle: () => null,
  CircleCheck: () => null,
  Clock: () => null,
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ user: { id: 'owner' } }) }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID, style }: any) => el('span', {
    'data-testid': testID,
    style: Object.assign({}, ...[style].flat(Infinity).filter(Boolean)),
  }, children),
}));
vi.mock('@/components/MobilePrimitives', () => ({ StatusDot: () => null }));
vi.mock('@/components/RemoteCompanionAvatar', () => ({ RemoteCompanionAvatar: () => null }));
vi.mock('@/session/BotGroupAvatars', () => ({
  BotGroupDuoAvatar: () => null,
  useBotGroupIdentities: () => () => ({ botId: 'b1', name: 'Bot' }),
}));
vi.mock('@/session/SessionRightSpinner', () => ({ SessionRightSpinner: ({ testID }: any) => el('i', { 'data-testid': testID }) }));
vi.mock('@/session/sessionList', () => ({ formatRemoteSessionSidebarTime: () => '2m' }));
vi.mock('@/device-link/remoteResourceCache', () => ({
  isRemoteResourceUnread: () => false,
  subscribeRemoteResourceCache: () => () => {},
  remoteResourceCacheRevision: () => 0,
}));
vi.mock('@/utils/useMinuteNow', () => ({ useMinuteNow: () => Date.UTC(2026, 11, 10, 12, 0, 0) }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    useTheme: () => ({ colors: tokens.palettes[h.mode], mode: h.mode }),
    useThemedStyles: <T,>(factory: (colors: typeof tokens.lightColors) => T) => factory(tokens.palettes[h.mode]),
  };
});
vi.mock('@/theme/wallpaper', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/theme/wallpaper')>(),
  useWallpaper: () => ({ selected: useContext(wallpaperSelection), dynamic: false, custom: null, appearance: { visibility: 100, blur: 0 } }),
}));

import { touchRow } from './homeRowFixture';
import { fontWeight, palettes } from '@/theme/tokens';
import { wallpaperRaisedFill } from '@/theme/wallpaper';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import { BotGroupListRow } from '@/session/BotGroupList';
import { CompanionListRow } from '@/session/CompanionListRow';
import { beginPendingOpen, cancelWaitingOpen } from '@/session/pendingOpen';
import {
  HomeActiveSelectionProvider,
  isBotGroupRowActive,
  isNestedTaskActive,
  isSessionRowActive,
  isTeammateRowActive,
  resolveSidebarActiveFill,
  type HomeActiveSelection,
} from '@/session/HomeActiveSelectionContext';
import {
  HomeTeammateNestedTasks,
  HomeTeammatesStripActiveTasks,
  type MobileStripPartnerTaskEntry,
} from '@/session/HomeTeammateTasks';
import type { MobileTeammateTasksSummary } from '@/session/teammateWorkspaceTasks';
import type { RemoteSession } from '@/session/types';

function makeSession(id: string, overrides: Partial<RemoteSession> = {}): RemoteSession {
  return {
    id,
    userId: 'owner',
    source: 'cc',
    title: `Task ${id}`,
    workingDir: null,
    workspaceKind: 'dialogue',
    model: '',
    effort: '',
    permissionMode: 'ask',
    fastMode: false,
    agentKind: 'cc',
    status: 'active',
    userSendAt: null,
    createdAt: '2026-12-10T10:00:00.000Z',
    updatedAt: '2026-12-10T11:00:00.000Z',
    deviceLinkDeviceId: 'mac-1',
    ...overrides,
  };
}

function makeSummary(sessions: RemoteSession[]): MobileTeammateTasksSummary {
  const items = sessions.map((session, index) => ({
    session,
    status: 'pending' as const,
    bucket: 'inbox' as const,
    inboxSection: 'inbox' as const,
    isRunning: false,
    isSidebarTask: true,
    unreadDone: false,
    activityAtMs: Date.UTC(2026, 11, 10, 11, 0, index),
  }));
  return {
    sidebarTasks: items,
    allTasks: items,
    inbox: items,
    working: [],
    snoozed: [],
    archived: [],
    channelTasks: [],
    inboxCount: items.length,
    workingCount: 0,
    snoozedCount: 0,
    archivedCount: 0,
    awaitingCount: 0,
    errorCount: 0,
    unreadDoneCount: 0,
    unreadDoneKeys: [],
  };
}

function makeGroupRow(groupId: string, deviceId: string): HostedRemoteCollectionItem {
  return {
    key: `${deviceId}:${groupId}`,
    host: { deviceId, deviceName: deviceId ? 'Mac' : '' },
    item: {
      ref: { collectionId: 'bot-groups', kind: 'bot-group', id: groupId },
      revision: '1',
      links: [],
      display: { title: 'Cindy反馈交流', preview: 'Hello' },
    },
  };
}

describe('home selection matching rules', () => {
  it('keeps phone and floating-drawer selection rules without sidebar opt-in', () => {
    expect(isTeammateRowActive({ botId: 'cindy', deviceId: 'mac-1' },
      { botId: 'cindy', deviceId: 'mac-1' })).toBe(false);
    expect(isBotGroupRowActive({ groupId: 'g1' }, { groupId: 'g1', deviceId: '' })).toBe(false);
    expect(isNestedTaskActive({ sessionId: 't1' }, makeSession('t1'))).toBe(false);
    expect(isSessionRowActive({ sessionId: 's1' }, {
      sessionId: 's0', automationGroupSessionIds: ['s0', 's1'], automationGroupExpanded: true,
    })).toBe(true);
    expect(isSessionRowActive({ sessionId: 's1', deviceId: 'mac-1' },
      { sessionId: 's1', source: 'plugin-page', deviceId: 'mac-2' })).toBe(true);
  });

  it('matches regular sessions, plugin-page device scoping, and automation groups only while collapsed', () => {
    const selection: HomeActiveSelection = { highlightSidebarSelection: true, sessionId: 's1', deviceId: 'mac-1' };
    expect(isSessionRowActive(selection, { sessionId: 's1' })).toBe(true);
    expect(isSessionRowActive(selection, { sessionId: 's2' })).toBe(false);
    expect(isSessionRowActive(selection, { sessionId: 's1', source: 'plugin-page', deviceId: 'mac-1' })).toBe(true);
    expect(isSessionRowActive(selection, { sessionId: 's1', source: 'plugin-page', deviceId: 'mac-2' })).toBe(false);
    expect(isSessionRowActive(selection, {
      sessionId: 's0',
      automationGroupSessionIds: ['s0', 's1'],
      automationGroupExpanded: false,
    })).toBe(true);
    expect(isSessionRowActive(selection, {
      sessionId: 's0',
      automationGroupSessionIds: ['s0', 's1'],
      automationGroupExpanded: true,
    })).toBe(false);
  });

  it('matches teammates by botId + deviceId or fallback conversationSessionId and isolates nested tasks', () => {
    expect(isTeammateRowActive(
      { highlightSidebarSelection: true, sessionId: 'bot-s1', deviceId: 'mac-1', botId: 'cindy' },
      { botId: 'cindy', deviceId: 'mac-1', conversationSessionId: 'bot-s1' },
    )).toBe(true);
    expect(isTeammateRowActive(
      { highlightSidebarSelection: true, sessionId: 'bot-s1', deviceId: 'mac-1', botId: 'cindy' },
      { botId: 'cindy', deviceId: 'mac-2', conversationSessionId: 'bot-s2' },
    )).toBe(false);
    expect(isTeammateRowActive(
      { highlightSidebarSelection: true, sessionId: 'bot-s1', deviceId: 'mac-1' },
      { botId: 'cindy', deviceId: 'mac-1', conversationSessionId: 'bot-s1' },
    )).toBe(true);
    expect(isTeammateRowActive(
      { highlightSidebarSelection: true, sessionId: 'nested-task-1', deviceId: 'mac-1' },
      { botId: 'cindy', deviceId: 'mac-1', conversationSessionId: 'bot-s1' },
    )).toBe(false);
    expect(isTeammateRowActive(
      { highlightSidebarSelection: true, groupId: 'g1', deviceId: 'mac-1', botId: 'cindy' },
      { botId: 'cindy', deviceId: 'mac-1', conversationSessionId: 'bot-s1' },
    )).toBe(false);
    expect(isNestedTaskActive({ highlightSidebarSelection: true, sessionId: 'nested-task-1', deviceId: 'mac-1' }, makeSession('nested-task-1'))).toBe(true);
    expect(isNestedTaskActive({ highlightSidebarSelection: true, sessionId: 'bot-s1', deviceId: 'mac-1', botId: 'cindy' }, makeSession('nested-task-1'))).toBe(false);
  });

  it('matches both server-backed and device-hosted groups precisely', () => {
    expect(isBotGroupRowActive({ highlightSidebarSelection: true, groupId: 'g1' }, { groupId: 'g1', deviceId: '' })).toBe(true);
    expect(isBotGroupRowActive({ highlightSidebarSelection: true, groupId: 'g1', deviceId: '' }, { groupId: 'g1', deviceId: '' })).toBe(true);
    expect(isBotGroupRowActive({ highlightSidebarSelection: true, groupId: 'g1', deviceId: 'mac-1' }, { groupId: 'g1', deviceId: 'mac-1' })).toBe(true);
    expect(isBotGroupRowActive({ highlightSidebarSelection: true, groupId: 'g1', deviceId: 'mac-1' }, { groupId: 'g1', deviceId: 'mac-2' })).toBe(false);
    expect(isBotGroupRowActive({ highlightSidebarSelection: true, groupId: 'g1', deviceId: 'mac-1' }, { groupId: 'g1', deviceId: '' })).toBe(false);
    expect(isBotGroupRowActive({ highlightSidebarSelection: true, sessionId: 's1' }, { groupId: 'g1', deviceId: '' })).toBe(false);
  });
});

describe('iPad sidebar active highlight rendering', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    h.mode = 'light';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('keeps nested task spacing, weight and accessibility unchanged outside iPad sidebar', async () => {
    const summary = makeSummary([makeSession('t1')]);
    await act(async () => root.render(
      el(HomeActiveSelectionProvider, { value: { sessionId: 't1', deviceId: 'mac-1' } },
        el(HomeTeammateNestedTasks, {
          teammateKey: 'mac-1:cindy', summary, expanded: true, lastPartner: false, onOpenTask: vi.fn(),
        }),
      ),
    ));
    const row = container.querySelector<HTMLElement>('[data-testid="home.teammateTask.t1"]')!;
    expect(row.getAttribute('aria-selected')).toBeNull();
    expect(row.getAttribute('data-fill')).toBeNull();
    expect(row.style.paddingLeft).toBe('');
    expect(row.style.paddingRight).toBe('');
    expect(row.style.marginLeft).toBe('');
    expect((row.querySelector('span') as HTMLElement).style.fontWeight).toBe(fontWeight.regular);
  });

  it.each(['light', 'dark'] as const)('highlights active nested tasks in both list and icon-strip layouts in %s mode', async (mode) => {
    h.mode = mode;
    const t1 = makeSession('t1');
    const t2 = makeSession('t2');
    const summary = makeSummary([t1, t2]);
    const stripEntries: MobileStripPartnerTaskEntry[] = summary.sidebarTasks.map((item) => ({
      teammateKey: 'mac-1:cindy',
      teammateName: 'Cindy',
      deviceId: 'mac-1',
      avatar: undefined,
      online: true,
      item,
    }));

    for (const selectedWallpaper of ['none', 'custom'] as const) {
      const expectedFill = resolveSidebarActiveFill(
        palettes[mode],
        mode,
        { selected: selectedWallpaper, dynamic: false, custom: null, appearance: { visibility: 100, blur: 0 } },
      );
      expect(expectedFill).toBe(
        selectedWallpaper === 'none'
          ? palettes[mode].surfaceChip
          : wallpaperRaisedFill(palettes[mode].surfaceChip, mode, { visibility: 100, blur: 0 }),
      );

      await act(async () => root.render(
        el(wallpaperSelection.Provider, { value: selectedWallpaper },
          el(HomeActiveSelectionProvider, { value: { highlightSidebarSelection: true, sessionId: 't1', deviceId: 'mac-1' } },
            el('div', null,
              el(HomeTeammateNestedTasks, {
                teammateKey: 'mac-1:cindy',
                summary,
                expanded: true,
                lastPartner: false,
                onOpenTask: vi.fn(),
              }),
              el(HomeTeammatesStripActiveTasks, {
                entries: stripEntries,
                expanded: true,
                onToggleExpand: vi.fn(),
                onOpenTask: vi.fn(),
              }),
            ),
          ),
        ),
      ));

      const nestedActive = container.querySelector<HTMLElement>('[data-testid="home.teammateTask.t1"]')!;
      const nestedInactive = container.querySelector<HTMLElement>('[data-testid="home.teammateTask.t2"]')!;
      expect(nestedActive.getAttribute('aria-selected')).toBe('true');
      expect(nestedActive.getAttribute('data-fill')).toBe(expectedFill);
      expect((nestedActive.querySelector('span') as HTMLElement).style.fontWeight).toBe(fontWeight.medium);
      expect(nestedInactive.getAttribute('aria-selected')).toBe('false');
      expect(nestedInactive.getAttribute('data-fill')).toBeNull();

      const stripActive = container.querySelector<HTMLElement>('[data-testid="home.teammatesStripTask.t1"]')!;
      const stripInactive = container.querySelector<HTMLElement>('[data-testid="home.teammatesStripTask.t2"]')!;
      expect(stripActive.getAttribute('aria-selected')).toBe('true');
      expect(stripActive.getAttribute('data-fill')).toBe(expectedFill);
      expect(stripInactive.getAttribute('aria-selected')).toBe('false');
      expect(stripInactive.getAttribute('data-fill')).toBeNull();
    }
  });

  it('turns the current row dark while another one opens and back on if it never opens, without redrawing the other groups', async () => {
    const renders: string[] = [];
    const nested = (key: string, id: string) => el(Profiler, { key, id: key, onRender: () => renders.push(key) }, el(HomeTeammateNestedTasks, {
      teammateKey: key, summary: makeSummary([makeSession(id), makeSession(`${id}-other`)]), expanded: true, lastPartner: false, onOpenTask }));
    const onOpenTask = vi.fn();
    const show = (selection: object) => act(async () => root.render(el(HomeActiveSelectionProvider, { value: { highlightSidebarSelection: true, deviceId: 'mac-1', ...selection } },
      nested('open', 't1'), nested('quiet', 'q1'),
      el(BotGroupListRow, { row: makeGroupRow('g1', 'mac-1'), online: true, active: 'groupId' in selection, onPress: vi.fn() }),
      el(BotGroupListRow, { row: makeGroupRow('g2', 'mac-1'), online: true, onPress: vi.fn() }))));
    const spoken = (id: string) => container.querySelector(`[data-testid="${id}"]`)!.getAttribute('aria-selected');
    const filled = () => ['home.teammateTask.t1', 'home.teammateTask.t1-other', 'home.teammateTask.q1', 'botGroups.item.mac-1.g1']
      .filter(id => container.querySelector(`[data-testid="${id}"]`)!.getAttribute('data-fill'));
    try {
      await show({ sessionId: 't1' });
      expect(filled()).toEqual(['home.teammateTask.t1']);
      renders.length = 0;
      await act(async () => { beginPendingOpen({ kind: 'task', id: 'elsewhere', deviceId: 'mac-1' }); });
      expect(filled()).toEqual([]);
      expect(renders).toEqual(['open']);
      expect(['home.teammateTask.t1', 'home.teammateTask.t1-other', 'botGroups.item.mac-1.g2'].map(spoken)).toEqual(['true', 'false', null]);
      await act(async () => cancelWaitingOpen());
      expect(filled()).toEqual(['home.teammateTask.t1']);
      await show({ groupId: 'g1' });
      expect(filled()).toEqual(['botGroups.item.mac-1.g1']);
      await act(async () => { beginPendingOpen({ kind: 'task', id: 't1', deviceId: 'mac-1' }); });
      expect(filled()).toEqual([]);
      expect(spoken('botGroups.item.mac-1.g1')).toBe('true');
    } finally { await act(async () => cancelWaitingOpen()); }
  });

  it('dims both kinds of nested task rows from the touch alone', async () => {
    const summary = makeSummary([makeSession('t1')]);
    const entries: MobileStripPartnerTaskEntry[] = summary.sidebarTasks.map(item => ({
      teammateKey: 'mac-1:cindy', teammateName: 'Cindy', deviceId: 'mac-1', avatar: undefined, online: true, item }));
    await act(async () => root.render(el('div', null,
      el(HomeTeammateNestedTasks, { teammateKey: 'mac-1:cindy', summary, expanded: true, lastPartner: false, onOpenTask: vi.fn() }),
      el(HomeTeammatesStripActiveTasks, { entries, expanded: true, onToggleExpand: vi.fn(), onOpenTask: vi.fn() }))));
    for (const id of ['home.teammateTask.t1', 'home.teammatesStripTask.t1']) {
      const opacity = () => container.querySelector<HTMLElement>(`[data-testid="${id}"]`)!.style.opacity;
      const finger = touchRow(id);
      expect(opacity()).toBe('1');
      await act(async () => finger.down());
      expect(opacity()).toBe('0.72');
      await act(async () => finger.cancelled());
      expect(opacity()).toBe('1');
    }
  });

  it('lights the row being opened in every companion, group and nested task layout, never on top of the current one', async () => {
    const summary = makeSummary([makeSession('t1'), makeSession('t2')]);
    const entries: MobileStripPartnerTaskEntry[] = summary.sidebarTasks.map(item => ({
      teammateKey: 'mac-1:cindy', teammateName: 'Cindy', deviceId: 'mac-1', avatar: undefined, online: true, item }));
    const companion = (testID: string, extra: object) => el(CompanionListRow, {
      avatar: el('span'), title: 'Cindy', trailing: { kind: 'time' }, preview: '', accessibilityLabel: testID, active: false,
      opens: { kind: 'companion', id: 'cindy', deviceId: 'mac-1' }, onPress: vi.fn(), testID, ...extra });
    await act(async () => root.render(el(HomeActiveSelectionProvider, { value: { highlightSidebarSelection: true, sessionId: 't2', deviceId: 'mac-1' } },
      el(HomeTeammateNestedTasks, { teammateKey: 'mac-1:cindy', summary, expanded: true, lastPartner: false, onOpenTask: vi.fn() }),
      el(HomeTeammatesStripActiveTasks, { entries, expanded: true, onToggleExpand: vi.fn(), onOpenTask: vi.fn() }),
      companion('plain', {}), companion('current', { active: true }),
      el('section', { 'data-testid': 'withAction' }, companion('inner', { trailingAction: el('span') })),
      el(BotGroupListRow, { row: makeGroupRow('g1', 'mac-1'), online: true, active: false, onPress: vi.fn() }),
    )));
    const ids = ['home.teammateTask.t1', 'home.teammateTask.t2', 'home.teammatesStripTask.t1', 'home.teammatesStripTask.t2',
      'plain', 'current', 'withAction', 'botGroups.item.mac-1.g1'];
    const lit = () => ids.filter(id => container.querySelector(`[data-testid="${id}"] [data-testid="home.pendingOpen"]`));
    expect(lit()).toEqual([]);
    try {
      await act(async () => { beginPendingOpen({ kind: 'task', id: 't1', deviceId: 'mac-1' }); });
      expect(lit()).toEqual(['home.teammateTask.t1', 'home.teammatesStripTask.t1']);
      await act(async () => { beginPendingOpen({ kind: 'task', id: 't2', deviceId: 'mac-1' }); });
      expect(lit()).toEqual([]);
      await act(async () => { beginPendingOpen({ kind: 'companion', id: 'cindy', deviceId: 'mac-1' }); });
      expect(lit()).toEqual(['plain', 'withAction']);
      await act(async () => { beginPendingOpen({ kind: 'group', id: 'g1', deviceId: 'mac-1' }); });
      expect(lit()).toEqual(['botGroups.item.mac-1.g1']);
    } finally { await act(async () => cancelWaitingOpen()); }
  });

  it.each(['light', 'dark'] as const)('highlights CompanionListRow with and without trailingAction and aligns BotGroupListRow status dot cutout in %s mode', async (mode) => {
    h.mode = mode;
    const expectedFill = palettes[mode].surfaceChip;

    await act(async () => root.render(
      el(wallpaperSelection.Provider, { value: 'none' },
        el('div', null,
          el(CompanionListRow, {
            avatar: el('span'),
            title: 'Cindy',
            trailing: { kind: 'time', timestamp: Date.UTC(2026, 11, 10, 10, 0, 0) },
            preview: 'Ready',
            accessibilityLabel: 'Cindy',
            active: true,
            onPress: vi.fn(),
            testID: 'companion.plain.active',
          }),
          el(CompanionListRow, {
            avatar: el('span'),
            title: 'hihi',
            trailing: { kind: 'time', timestamp: Date.UTC(2026, 11, 10, 10, 0, 0) },
            trailingAction: el('span', { 'data-testid': 'chevron' }),
            preview: 'Working',
            accessibilityLabel: 'hihi',
            active: true,
            onPress: vi.fn(),
            testID: 'companion.trailing.active',
          }),
          el(BotGroupListRow, {
            row: makeGroupRow('g1', 'mac-1'),
            online: false,
            active: true,
            onPress: vi.fn(),
          }),
        ),
      ),
    ));

    const plainRow = container.querySelector<HTMLElement>('[data-testid="companion.plain.active"]')!;
    expect(plainRow.getAttribute('aria-selected')).toBe('true');
    expect(plainRow.getAttribute('data-fill')).toBe(expectedFill);

    const trailingButton = container.querySelector<HTMLElement>('[data-testid="companion.trailing.active"]')!;
    expect(trailingButton.getAttribute('aria-selected')).toBe('true');
    expect(trailingButton.parentElement!.getAttribute('data-fill')).toBe(expectedFill);

    const groupRow = container.querySelector<HTMLElement>('[data-testid="botGroups.item.mac-1.g1"]')!;
    expect(groupRow.getAttribute('aria-selected')).toBe('true');
    expect(groupRow.getAttribute('data-fill')).toBe(expectedFill);
    const statusDot = groupRow.querySelector<HTMLElement>('[data-testid="teammate.status.error"]')!;
    expect(statusDot.getAttribute('data-fill')).toBe(expectedFill);
  });
});
