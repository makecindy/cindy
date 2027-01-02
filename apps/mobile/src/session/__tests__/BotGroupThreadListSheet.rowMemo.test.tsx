// @vitest-environment jsdom
import { act, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BotGroupRoundView, BotGroupThreadSummary } from '@cindy/maker-shared/botGroupChat';
import { reconcileForegroundStateFromNative, resetAppForegroundStateForTests } from '@/platform/appForegroundState';
import { i18n } from '@/i18n';
import { clearPresentationDateFormatters } from '@/i18n/dateFormatters';
import { BotGroupThreadListSheet } from '@/session/BotGroupThreadListSheet';

const native = vi.hoisted(() => ({
  appState: 'active',
  listeners: new Set<(state: string) => void>(),
  rowRenders: 0,
  rowPrefix: 'botGroup.threadIndex.row.',
  changeText: null as null | ((text: string) => void),
}));

vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: (name: string) => name === 'CindyBackgroundWork'
  ? { getForegroundState: async () => ({ appState: 'active', windowSceneState: 'foregroundActive' }) } : null }));
vi.mock('react-native', () => ({
  ActivityIndicator: () => <i data-testid="spinner" />,
  AppState: {
    get currentState() { return native.appState; },
    addEventListener: (_event: string, listener: (state: string) => void) => {
      native.listeners.add(listener);
      return { remove: () => native.listeners.delete(listener) };
    },
  },
  Linking: { openURL: () => {} },
  Pressable: ({ children, onPress, testID }: { children?: ReactNode; onPress?: () => void; testID?: string }) => {
    if (testID?.startsWith(native.rowPrefix)) native.rowRenders += 1;
    return <button data-testid={testID} onClick={onPress}>{children}</button>;
  },
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) => <div data-testid={testID}>{children}</div>,
}));

vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID }: { children?: ReactNode; testID?: string }) => <span data-testid={testID}>{children}</span>,
  TextInput: ({ onChangeText, testID, value }: { onChangeText?: (text: string) => void; testID?: string; value?: string }) => {
    native.changeText = onChangeText ?? null;
    return <input data-testid={testID} readOnly value={value ?? ''} />;
  },
}));

vi.mock('lucide-react-native', () => Object.fromEntries(
  ['BellRing', 'CircleDot', 'GitPullRequest', 'Lock', 'MessagesSquare', 'Search', 'X'].map((name) => [name, () => null]),
));

vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  const colors = () => tokens.lightColors;
  return { ...tokens, useTheme: () => ({ colors: colors() }), useThemedStyles: (make: (value: typeof tokens.lightColors) => unknown) => make(colors()) };
});

vi.mock('@/chat/chatServerClient', () => ({ chatRateLimitDeadline: () => undefined }));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionButton: () => null }));
vi.mock('@/session/BotGroupAvatars', () => ({ BotGroupAvatar: () => null }));
vi.mock('@/plugins/groupPluginShare', () => ({ readGroupPluginPreview: vi.fn() }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 1 }) }));
vi.mock('@/config/env', () => ({ BUILD_AUTH_REGION: 'global', getMobileEndpointForRealm: () => 'https://share.invalid' }));
vi.mock('@/plugins/usePluginMarket', () => ({ peekPublicMarketShare: vi.fn(), publicMarketPreviewWriter: vi.fn() }));
vi.mock('@/session/CompanionSheet', () => ({ CompanionSheet: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/session/FileBrowserSegmentedControl', () => ({ FileBrowserSegmentedControl: () => null }));

type Props = ComponentProps<typeof BotGroupThreadListSheet>;
type Overrides = Partial<Props>;

const DAY = 86_400_000;
const MONTH_DAY = { month: 'short', day: 'numeric' } as const;
const deviceLocaleMonthDay = Date.prototype.toLocaleDateString;

function thread(rootId: string, activityAt: number, changes: Partial<BotGroupThreadSummary> = {}): BotGroupThreadSummary {
  return {
    rootId, rootAuthorName: 'Ada', rootAuthorBotId: 'ada', rootText: `Topic ${rootId}`, replyCount: 2,
    rootCreatedAt: activityAt - 3_600_000, unread: { count: 0, mentioned: false }, following: false,
    lastReply: { authorName: 'Bob', text: `Reply on ${rootId}`, createdAt: activityAt },
    ...changes,
  };
}

const identityFor: Props['identityFor'] = (botId, fallbackName = '') => ({ botId, name: fallbackName });

function sheetProps(overrides: Overrides = {}): Props {
  return {
    visible: true,
    groupId: 'room-1',
    threads: [],
    filter: 'all',
    onFilterChange: () => {},
    identityFor,
    onSelect: () => {},
    onClose: () => {},
    ...overrides,
  };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  native.appState = 'active';
  native.rowRenders = 0;
  native.changeText = null;
  clearPresentationDateFormatters();
  await i18n.changeLanguage('en');
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  resetAppForegroundStateForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function draw(overrides: Overrides = {}) {
  await act(async () => root.render(<BotGroupThreadListSheet {...sheetProps(overrides)} />));
}

async function changeAppState(state: 'active' | 'background') {
  await act(async () => {
    native.appState = state;
    for (const listener of native.listeners) listener(state);
  });
}

async function type(text: string) {
  const changeText = native.changeText;
  if (!changeText) throw new Error('search input is not rendered');
  await act(async () => changeText(text));
}

async function press(rootId: string) {
  await act(async () => row(rootId).click());
}

function row(rootId: string): HTMLButtonElement {
  const element = host.querySelector<HTMLButtonElement>(`[data-testid="${native.rowPrefix}${rootId}"]`);
  if (!element) throw new Error(`row ${rootId} is not rendered`);
  return element;
}

function rows() {
  return Array.from(host.querySelectorAll(`[data-testid^="${native.rowPrefix}"]`), (element) => element.getAttribute('data-testid')!.slice(native.rowPrefix.length));
}

function timeText(rootId: string) {
  return row(rootId).firstElementChild?.lastElementChild?.textContent ?? null;
}

function snippet(rootId: string) {
  return row(rootId).parentElement?.lastElementChild?.firstElementChild?.firstElementChild?.textContent ?? null;
}

function deviceLocaleDate(at: number) {
  return deviceLocaleMonthDay.call(new Date(at), undefined, MONTH_DAY);
}

it.each(['before', 'after'])('loads threads when iOS confirms foreground %s opening the sheet', async timing => {
  native.appState = 'background';
  const listThreads = vi.fn(async () => ({ threads: [thread('topic', Date.now())], hasMore: false, nextBefore: null }));
  if (timing === 'after') {
    await draw({ listThreads });
    expect(listThreads).not.toHaveBeenCalled();
  }
  await act(async () => {
    expect(await reconcileForegroundStateFromNative('device-link-init', { force: true })).toBe(true);
  });
  if (timing === 'before') await draw({ listThreads });
  expect(listThreads).toHaveBeenCalledTimes(1);
  expect(rows()).toEqual(['topic']);
});

it('formats month-day dates with one cached formatter instead of one per row per render', async () => {
  const now = Date.UTC(2026, 11, 22, 12);
  const threads = Array.from({ length: 30 }, (_, index) => thread(`old-${String(index).padStart(2, '0')}`, now - (index + 2) * DAY));
  const expected = threads.map((item) => deviceLocaleDate(item.lastReply!.createdAt));
  const constructor = vi.spyOn(Intl, 'DateTimeFormat');
  const toLocaleDateString = vi.spyOn(Date.prototype, 'toLocaleDateString');

  await draw({ threads });
  expect(rows()).toHaveLength(30);
  expect(rows().map((rootId) => timeText(rootId))).toEqual(expected);
  expect(toLocaleDateString).toHaveBeenCalledTimes(0);
  expect(constructor).toHaveBeenCalledTimes(1);

  await type('topic');
  expect(rows()).toHaveLength(30);
  expect(rows().map((rootId) => timeText(rootId))).toEqual(expected);
  expect(toLocaleDateString).toHaveBeenCalledTimes(0);
  expect(constructor).toHaveBeenCalledTimes(1);
});

it('does not re-render the rows that stay mounted while the search query changes', async () => {
  const now = Date.UTC(2026, 11, 22, 12);
  const threads = Array.from({ length: 30 }, (_, index) => thread(`t-${String(index).padStart(2, '0')}`, now - index * 60_000));
  await draw({ threads });
  expect(rows()).toEqual(threads.map((item) => item.rootId));
  const mounted = native.rowRenders;

  await type('topic');
  expect(rows()).toHaveLength(30);
  expect(native.rowRenders).toBe(mounted);

  await type('t-1');
  expect(rows()).toEqual(threads.slice(10, 20).map((item) => item.rootId));
  expect(native.rowRenders).toBe(mounted);

  await type('');
  expect(rows()).toHaveLength(30);
  expect(native.rowRenders).toBe(mounted + 20);
});

it('keeps rows untouched when the parent re-renders with a new onSelect and re-renders only the rows whose data changed', async () => {
  const now = Date.UTC(2026, 11, 22, 12);
  const threads = Array.from({ length: 30 }, (_, index) => thread(`t-${String(index).padStart(2, '0')}`, now - index * 60_000));
  const first = vi.fn();
  const latest = vi.fn();
  await draw({ threads, onSelect: first });
  const mounted = native.rowRenders;

  await draw({ threads, onSelect: latest });
  expect(native.rowRenders).toBe(mounted);

  const mentioned = threads.map((item, index) => index === 4 ? {
    ...item, unread: { count: 2, mentioned: true },
    lastMention: { messageId: 'm-4', authorName: 'Cid', text: 'check this', createdAt: now },
  } : item);
  await draw({ threads: mentioned, onSelect: latest });
  expect(native.rowRenders).toBe(mounted + 1);
  expect(row('t-04').textContent).toContain(i18n.t('groupChat.thread.mentioned'));
  expect(row('t-05').textContent).not.toContain(i18n.t('groupChat.thread.mentioned'));

  const round = (threadRootId?: string): BotGroupRoundView => ({
    status: threadRootId ? 'running' : 'idle', canContinue: false,
    speakers: threadRootId ? [{ botId: 'bob', threadRootId, executionStatus: 'running', sessionId: null, activity: 'reply' }] : [],
  });
  await draw({ threads: mentioned, onSelect: latest, round: round('t-07') });
  expect(native.rowRenders).toBe(mounted + 2);
  expect(row('t-07').querySelector('[data-testid="spinner"]')).not.toBeNull();
  expect(row('t-08').querySelector('[data-testid="spinner"]')).toBeNull();

  await draw({ threads: mentioned, onSelect: latest, round: round() });
  expect(native.rowRenders).toBe(mounted + 3);
  expect(row('t-07').querySelector('[data-testid="spinner"]')).toBeNull();

  await press('t-04');
  await press('t-11');
  expect(latest.mock.calls).toEqual([['t-04', undefined], ['t-11', undefined]]);
  expect(first).not.toHaveBeenCalled();
});

it('re-renders the rows when the identity lookup changes and refreshes a preview when its mention is read', async () => {
  const now = Date.UTC(2026, 11, 22, 12);
  const threads = [
    thread('mine', now - 2 * 60_000, { participated: true, unread: { count: 1, mentioned: true },
      lastMention: { messageId: 'mm', authorName: 'Cid', text: 'check this', createdAt: now - 60_000 } }),
  ];
  await draw({ threads, filter: 'mine' });
  const mounted = native.rowRenders;
  expect(rows()).toEqual(['mine']);
  expect(snippet('mine')).toBe('Cid · check this');

  const nextIdentityFor: Props['identityFor'] = (botId, fallbackName = '') => ({ botId, name: `${fallbackName}!` });
  await draw({ threads, filter: 'mine', identityFor: nextIdentityFor });
  expect(native.rowRenders).toBe(mounted + 1);

  await draw({ threads, filter: 'mine', identityFor: nextIdentityFor, threadReadSignature: '#mm' });
  expect(native.rowRenders).toBe(mounted + 2);
  expect(snippet('mine')).toBe('Bob · Reply on mine');
});

it('refreshes a relative time label when its value changes and leaves the rows whose label is unchanged alone', async () => {
  const now = Date.UTC(2026, 11, 22, 12);
  vi.useFakeTimers({ toFake: ['Date'], now });
  const threads = [
    thread('minutes', now - 5 * 60_000),
    thread('almost-day', now - DAY + 60_000),
    thread('day', now - 2 * DAY),
  ];
  await draw({ threads });
  const mounted = native.rowRenders;
  expect(timeText('minutes')).toBe(i18n.t('groupChat.thread.lastMinutes', { count: 5 }));
  expect(timeText('almost-day')).toBe(i18n.t('groupChat.thread.lastHours', { count: 23 }));
  expect(timeText('day')).toBe(deviceLocaleDate(now - 2 * DAY));

  vi.setSystemTime(now + 60_000);
  await type('reply');
  expect(rows()).toHaveLength(3);
  expect(timeText('minutes')).toBe(i18n.t('groupChat.thread.lastMinutes', { count: 6 }));
  expect(timeText('almost-day')).toBe(deviceLocaleDate(now - DAY + 60_000));
  expect(timeText('day')).toBe(deviceLocaleDate(now - 2 * DAY));
  expect(native.rowRenders).toBe(mounted + 2);

  vi.setSystemTime(now + 120_000);
  await type('reply on');
  expect(timeText('minutes')).toBe(i18n.t('groupChat.thread.lastMinutes', { count: 7 }));
  expect(native.rowRenders).toBe(mounted + 3);

  vi.setSystemTime(now + 180_000);
  await draw({ threads, onSelect: () => {} });
  expect(timeText('minutes')).toBe(i18n.t('groupChat.thread.lastMinutes', { count: 8 }));
  expect(timeText('day')).toBe(deviceLocaleDate(now - 2 * DAY));
  expect(native.rowRenders).toBe(mounted + 4);
});

it.each([
  [59_999, 0],
  [60_000, 1],
  [67_000, 1],
  [96_000, 1],
])('refreshes only changed times on resume %i ms after the reply without refetching', async (elapsed, minutes) => {
  const repliedAt = Date.UTC(2026, 11, 22, 6, 45, 25);
  vi.useFakeTimers({ toFake: ['Date'], now: repliedAt + 41_000 });
  const threads = [
    thread('target', repliedAt),
    thread('newer', repliedAt + 40_000),
    ...Array.from({ length: 28 }, (_, index) => thread(`old-${index}`, repliedAt - (index + 2) * DAY)),
  ];
  const listThreads = vi.fn(async () => ({ threads, hasMore: false, nextBefore: null }));
  await draw({ listThreads });
  const mounted = native.rowRenders;
  const initial = i18n.t('groupChat.thread.lastMinutes', { count: 0 });
  expect(rows()).toHaveLength(threads.length);
  expect(timeText('target')).toBe(initial);

  vi.setSystemTime(repliedAt + 46_000);
  await changeAppState('background');
  expect(native.rowRenders).toBe(mounted);
  vi.setSystemTime(repliedAt + elapsed);
  await changeAppState('active');

  expect(timeText('target')).toBe(i18n.t('groupChat.thread.lastMinutes', { count: minutes }));
  expect(timeText('newer')).toBe(initial);
  expect(native.rowRenders).toBe(mounted + (minutes === 0 ? 0 : 1));
  expect(listThreads).toHaveBeenCalledTimes(1);
});

it('refreshes a relative time label across its own minute boundary within the same wall-clock minute', async () => {
  const repliedAt = Date.UTC(2026, 11, 22, 6, 45, 25);
  vi.useFakeTimers({ toFake: ['Date'], now: repliedAt + 59_000 });
  const threads = [thread('target', repliedAt)];
  await draw({ threads });
  const mounted = native.rowRenders;
  expect(timeText('target')).toBe(i18n.t('groupChat.thread.lastMinutes', { count: 0 }));

  vi.setSystemTime(repliedAt + 61_000);
  await draw({ threads, onSelect: () => {} });
  expect(timeText('target')).toBe(i18n.t('groupChat.thread.lastMinutes', { count: 1 }));
  expect(native.rowRenders).toBe(mounted + 1);
});

it('re-renders the rows in the new language and keeps the calendar date in the device locale', async () => {
  const now = Date.UTC(2026, 11, 22, 12);
  vi.useFakeTimers({ toFake: ['Date'], now });
  const threads = [thread('minutes', now - 5 * 60_000), thread('day', now - 2 * DAY)];
  await draw({ threads });
  const mounted = native.rowRenders;
  expect(timeText('minutes')).toBe(i18n.t('groupChat.thread.lastMinutes', { count: 5 }));
  expect(timeText('day')).toBe(deviceLocaleDate(now - 2 * DAY));

  await act(async () => { await i18n.changeLanguage('zh-CN'); });
  expect(native.rowRenders).toBe(mounted + 2);
  expect(timeText('minutes')).toBe(i18n.t('groupChat.thread.lastMinutes', { count: 5 }));
  expect(timeText('minutes')).not.toBe('5 min ago');
  expect(timeText('day')).toBe(deviceLocaleDate(now - 2 * DAY));
});
