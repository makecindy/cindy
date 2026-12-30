// @vitest-environment jsdom
import { act, createElement as el, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BotGroupRemoteChatData } from '@cindy/maker-shared/botGroupChat';

const h = vi.hoisted(() => ({
  push: vi.fn(),
  invoke: vi.fn(),
  subscribe: vi.fn(async () => undefined),
  unsubscribe: vi.fn(async () => undefined),
  setPending: vi.fn(),
  pending: {} as Record<string, unknown[]>,
  live: {} as Record<string, unknown>,
  copy: vi.fn(),
  panel: null as any,
  openLink: vi.fn(async () => undefined),
  availability: vi.fn(() => true),
  resourceChanged: vi.fn(() => () => {}),
  focused: true,
  remoteGroup: null as BotGroupRemoteChatData | null,
  elapsed: 'Working',
  elapsedCalls: [] as Array<{ running: boolean; startedAtMs?: number }>,
}));

vi.mock('react-native', () => ({
  View: ({ children, testID, accessibilityLabel, style }: any) => {
    const flat = Object.assign({}, ...[style].flat());
    const picked: Record<string, unknown> = {};
    for (const key of ['flexDirection', 'justifyContent', 'alignItems', 'flexShrink', 'marginLeft', 'minWidth', 'flex']) {
      if (flat[key] !== undefined) picked[key] = flat[key];
    }
    return el('div', {
      'data-testid': testID,
      'aria-label': accessibilityLabel,
      style: picked,
    }, children);
  },
  ScrollView: ({ children, testID }: any) => el('div', { 'data-testid': testID }, children),
  Pressable: ({ children, testID, onPress, accessibilityLabel, accessibilityState, disabled, style }: any) => {
    const resolved = typeof style === 'function' ? style({ pressed: false }) : style;
    const flat = Object.assign({}, ...[resolved].flat());
    return el('button', {
      'data-testid': testID,
      'aria-label': accessibilityLabel,
      'aria-expanded': accessibilityState?.expanded,
      onClick: onPress,
      disabled,
      style: {
        flexShrink: flat.flexShrink,
        alignSelf: flat.alignSelf,
      },
    }, children);
  },
  AccessibilityInfo: { isScreenReaderEnabled: vi.fn(async () => false), addEventListener: () => ({ remove() {} }) },
  Platform: { OS: 'ios', select: (value: Record<string, unknown>) => value.ios ?? value.default },
  useWindowDimensions: () => ({ width: 390, height: 844 }),
  StyleSheet: { create: (value: unknown) => value },
}));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionButton: ({ action }: any) => el('button', { onClick: action.onPress }, action.label) }));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: h.push }), useFocusEffect: (effect: () => void) => useEffect(() => h.focused ? effect() : undefined, [effect, h.focused]) }));
vi.mock('lucide-react-native', () => ({ CircleAlert: () => null, Sparkles: () => null, ChevronDown: () => null, ChevronUp: () => null, Square: () => null }));
vi.mock('@/theme', () => ({ useThemedStyles: (factory: (colors: object) => unknown) => factory({}), useTheme: () => ({ colors: {} }), iconStroke: { regular: 1.5 } }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, style, numberOfLines, ellipsizeMode }: any) => {
    const flat = Object.assign({}, ...[style].flat());
    return el('span', {
      'data-lines': numberOfLines,
      'data-ellipsis': ellipsizeMode,
      style: { flexShrink: flat.flexShrink, minWidth: flat.minWidth },
    }, children);
  },
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ invoke: h.invoke, subscribe: h.subscribe, unsubscribe: h.unsubscribe,
  openLink: h.openLink, getPresenceAvailability: h.availability, onRemoteResourceChanged: h.resourceChanged }) }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 1 }) }));
vi.mock('@/device-link/remoteResources', () => ({ getRemoteResource: vi.fn(async () => null) }));
vi.mock('@/session/botGroupRemote', () => ({ BOT_GROUP_CLIENT_PRIMITIVES: [], botGroupChatDataFromResource: () => h.remoteGroup, botGroupResourceRef: (id: string) => ({ id }) }));
vi.mock('@/session/BotGroupAvatars', () => ({ BOT_GROUP_MESSAGE_AVATAR_SIZE: 28, BOT_GROUP_INLINE_AVATAR_SIZE: 20, BotGroupAvatar: () => null }));
vi.mock('@/session/InteractionPanel', () => ({ InteractionPanel: (props: any) => { h.panel = props; return el('div', { 'data-testid': 'panel' }); } }));
vi.mock('@/session/remoteSessionStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/session/remoteSessionStore')>();
  return { ...actual,
  remoteSessionStore: {
    ...actual.remoteSessionStore,
    subscribe: () => () => {},
    getSessionLiveActivity: (sessionId: string) => h.live[sessionId] ?? null,
    setPendingInteractions: h.setPending.mockImplementation(actual.remoteSessionStore.setPendingInteractions),
  },
  useSessionPendingInteractions: (sessionId: string) => h.pending[sessionId] ?? [],
}; });
vi.mock('@/session/useCompanionGenerationCopy', () => ({
  useCompanionGenerationCopy: (input: { phase: string | null; active: boolean }) => { h.copy(input); return input.active ? `copy:${input.phase}` : null; },
}));
vi.mock('@/session/TeammateProcess', () => ({
  useTeammateElapsedTitle: (running: boolean, startedAtMs?: number) => {
    h.elapsedCalls.push({ running, startedAtMs });
    return h.elapsed;
  },
  TeammateWorkSegment: ({ title, children }: any) => el('div', null, title, children),
  TeammateProcessLink: ({ title, onPress }: any) => el('button', { onClick: onPress }, title),
  TeammateProcess: ({ title, titleContent, titleAccessory, children }: any) => el('section', { 'data-testid': 'process' },
    el('span', { 'data-testid': 'status' }, title),
    titleContent != null ? el('span', { 'data-testid': 'title-content' }, titleContent) : null,
    titleAccessory != null ? el('span', { 'data-testid': 'title-accessory' }, titleAccessory) : null,
    children),
}));
vi.mock('@/session/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/session/useBotGroupRemoteMedia', () => ({ useBotGroupRemoteMedia: () => async (media: any) => ({ url: media.url }) }));
vi.mock('@/session/MessageRenderer', () => ({ WorkToolActivityRow: ({ activity }: any) => el('p', null, activity.message.normalized.label, activity.toolResult) }));
vi.mock('@/session/BotGroupMessageText', () => ({ BotGroupMarkdownText: ({ content }: any) => el('p', null, content) }));
vi.mock('@/session/WorkingStatusText', () => ({ WorkingStatusText: ({ text }: any) => el('span', { 'data-testid': 'status' }, text) }));

vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
vi.mock('@/session/CompanionPresenceRing', () => ({ CompanionPresenceRing: () => null }));
vi.mock('@/platform/chrome/AnchoredPullDownMenu', () => ({ AnchoredPullDownMenu: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/session/BotGroupMenu', () => ({ BotGroupMenu: ({ children }: any) => children(() => {}) }));
vi.mock('@/session/ThinkingDots', () => ({ ThinkingDots: () => null }));
import { BotGroupSpeakerRow } from '@/session/BotGroupSpeakerRow';
import { BotGroupWorkArea } from '@/session/BotGroupWorkArea';
import i18n from '@/i18n';
import { remoteSessionStore } from '@/session/remoteSessionStore';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let node: HTMLDivElement;
const identity = { botId: 'abu', name: '阿布' };
async function render(props: Record<string, unknown>) {
  await act(async () => root.render(el(BotGroupSpeakerRow, { deviceId: 'mac', identity, online: true, onError: vi.fn(), sessionId: 's1', activity: 'reply', ...props } as any)));
}
beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
  vi.clearAllMocks(); h.pending = {}; h.live = {}; h.panel = null;
  h.focused = true;
  h.remoteGroup = null;
  h.elapsed = 'Working';
  h.elapsedCalls = [];
  remoteSessionStore.clear();
  h.invoke.mockResolvedValue([{ request: { requestId: 'r1' } }]);
  node = document.createElement('div'); root = createRoot(node);
});
afterEach(async () => { await act(async () => root.unmount()); vi.useRealTimers(); });

it('follows the speaking lane while focused and seeds its pending prompts', async () => {
  await render({});
  expect(h.subscribe).toHaveBeenCalledWith(expect.stringMatching(/^bot-group-speaker:s1:focus:/), 'mac', ['session:s1']);
  expect(h.invoke).toHaveBeenCalledWith('mac', 'maker:get-pending-interactions', ['s1']);
  expect(h.setPending).toHaveBeenCalledWith('s1', [{ request: { requestId: 'r1' } }], { deviceId: 'mac' });
  expect(node.textContent).toContain('Working');
  await act(async () => root.unmount());
  expect(h.unsubscribe).toHaveBeenCalledWith(expect.stringMatching(/^bot-group-speaker:s1:focus:/), 'mac', ['session:s1']);
  root = createRoot(node);
});

it('keeps a new speaker question and does not restore another one dismissed during the read', async () => {
  const first = { request: { kind: 'ask_user_question', requestId: 'first' } };
  const second = { request: { kind: 'ask_user_question', requestId: 'second' } };
  const read = Promise.withResolvers<typeof first[]>();
  h.invoke.mockReturnValueOnce(read.promise);
  await render({});
  expect(h.invoke).toHaveBeenCalledOnce();
  for (const item of [first, second]) {
    remoteSessionStore.applyRemotePush('mac', 'maker:interaction-request', { sessionId: 's1', ...item });
  }
  remoteSessionStore.applyRemotePush('mac', 'maker:interaction-dismissed', { sessionId: 's1', requestId: 'first' });
  await act(async () => read.resolve([first]));
  expect(h.setPending).toHaveBeenCalledOnce();
  expect(remoteSessionStore.getVisiblePendingInteractions('s1')).toEqual([second]);
});

it('uses the live phase, and plain copy while planning or before a step reports one', async () => {
  h.live.s1 = { sessionId: 's1', phase: 'running', compactDetail: '', workingPhase: 'reading-file' };
  await render({});
  expect(node.textContent).toContain('Working');
  await render({ activity: 'planning', sessionId: null });
  expect(node.textContent).toContain(i18n.t('groupChat.speaking.planning'));
  expect(h.copy).not.toHaveBeenCalled();
  await render({ activity: 'step', sessionId: 's2' });
  expect(node.textContent).toContain('Working');
});

it('shows the teammate’s pending prompt inline instead of the working line', async () => {
  h.pending.s1 = [{ request: { requestId: 'r1', kind: 'permission' } }];
  await render({});
  expect(h.panel).toMatchObject({ companion: true, embedded: true, deviceId: 'mac', sessionId: 's1', interactions: h.pending.s1 });
  expect(h.panel.companionIdentity.name).toBe('阿布');
  expect(node.querySelector('[data-testid="panel"]')).not.toBeNull();
});

it('says it is waiting when the host reports a prompt the phone cannot show yet', async () => {
  h.live.s1 = { sessionId: 's1', phase: 'needs-interaction', compactDetail: '' };
  await render({});
  expect(node.querySelector('[data-testid="status"]')?.textContent).toContain(i18n.t('groupChat.waitingConfirm', { name: '' }).trim());
  expect(h.panel).toBeNull();
});

it('does not subscribe without a lane or while the computer is offline', async () => {
  await render({ sessionId: null, activity: 'planning' });
  await render({ online: false, sessionId: 's3' });
  expect(h.subscribe).not.toHaveBeenCalled();
  expect(h.invoke).not.toHaveBeenCalled();
});

it('hides original-task navigation while keeping the group stop action available', async () => {
  const stop = vi.fn();
  await render({ sessionId: 'group-lane', deviceId: 'studio', online: false,
    footer: el('button', { onClick: stop }, 'Stop') });
  h.invoke.mockClear();
  expect(node.querySelectorAll('button')).toHaveLength(1);
  await act(async () => node.querySelector('button')!.click());
  expect(stop).toHaveBeenCalledOnce();
  expect(h.push).not.toHaveBeenCalled();
  expect(h.invoke).not.toHaveBeenCalled();
});

it.each([
  ['en', 'Queued'],
  ['zh-CN', '排队中'],
  ['zh-TW', '排隊中'],
  ['ja', '待機中'],
  ['ko', '대기 중'],
  ['de', 'In der Warteschlange'],
  ['es', 'En cola'],
  ['fr', 'En attente'],
  ['pt-BR', 'Na fila'],
  ['pt-PT', 'Em fila'],
  ['zh-Hans-x-lzh', '待次'],
  ['zh-Hant-x-lzh', '待次'],
])('localizes queued work with the real %s catalog', async (locale, expected) => {
  await i18n.changeLanguage(locale);
  await render({ executionStatus: 'queued' });
  expect(node.querySelector('[data-testid="status"]')?.textContent).toContain(expected);
});

function workGroup(): BotGroupRemoteChatData {
  return { id: 'group', supportsOwnedStop: true, members: [{ botId: 'abu', name: '阿布', isOwned: true }, { botId: 'other', name: '其他伙伴', isOwned: false }],
    round: { status: 'running', speakers: [
      { botId: 'abu', sessionId: 's1', executionId: 'e1', isSelfRequested: true, executionStatus: 'queued', activity: 'reply' },
      { botId: 'other', sessionId: 's2', executionId: 'e2', isSelfRequested: false, executionStatus: 'running', activity: 'reply' },
    ] } } as BotGroupRemoteChatData;
}
async function renderWork(group: BotGroupRemoteChatData, online = true, controls: { onStop?: () => Promise<void>; stopping?: boolean; onMentionMember?: (botId: string) => void } = {}) {
  await act(async () => root.render(el(BotGroupWorkArea, { group, deviceId: 'mac', online, identityFor: (botId, name) => ({ botId, name }), onError: vi.fn(), ...controls })));
}
it.each([undefined, 'bot-group:group:e1:3:abu', 'chat-only-queue'].flatMap(inputClientId => [false, true].map(remote => ({ inputClientId, remote }))))('loads existing process history with host input $inputClientId (remote=$remote)', async ({ inputClientId, remote }) => {
  const group = workGroup();
  group.round.speakers = [{ ...group.round.speakers[0], executionStatus: 'running', inputClientId }];
  if (remote) {
    h.remoteGroup = { ...group, round: { ...group.round, speakers: [...group.round.speakers] } };
    group.members[0].homeDeviceId = 'executor';
    group.round.speakers = [{ ...group.round.speakers[0], sessionId: null, inputClientId: 'wrong-host-input' }];
  }
  const anchor = inputClientId ?? 'bot-group:group:e1:abu';
  h.invoke.mockImplementation(async (_device, channel, args) => {
    if (channel !== 'local-db:messages:around-client-id') return [];
    if (args[1] !== anchor && args[1] !== 'stage') throw new Error('NOT_FOUND');
    return [{ clientId: anchor, role: 'user', content: 'hidden input' },
      { clientId: 'stage', role: 'assistant', content: 'Saved stage before opening', agentMeta: { assistantPhase: 'commentary' } }];
  });
  await renderWork(group);
  expect(h.invoke).toHaveBeenCalledWith(remote ? 'executor' : 'mac', 'local-db:messages:around-client-id', ['s1', anchor, { radius: 80 }]);
  expect(node.textContent).toContain('Saved stage before opening');
});
it('names each requester on concurrent Cindy progress rows', async () => {
  await i18n.changeLanguage('en');
  const group = workGroup();
  group.members[0]!.name = 'Cindy';
  group.round.speakers = [
    { ...group.round.speakers[0]!, requesterName: 'Ann' },
    { ...group.round.speakers[0]!, requesterName: 'Chris', executionId: 'e2', executionStatus: 'running' },
  ];
  await renderWork(group, false);
  const rows = node.querySelectorAll('[data-testid="botGroup.speaking"]');
  expect(rows[0]?.querySelector('[data-testid="botGroup.speaking.header"]')?.textContent).toBe('Cindy');
  expect(rows[1]?.querySelector('[data-testid="botGroup.speaking.header"]')?.textContent).toBe('Cindy');
  expect(rows[0]?.textContent).not.toContain('·');
  expect(rows[1]?.textContent).not.toContain('·');
  expect(rows[0]?.textContent).not.toContain('for Ann');
  expect(rows[1]?.textContent).not.toContain('for Chris');
  expect(rows[0]?.querySelector('[data-testid="title-content"]')?.textContent).toBe('Reply to Ann');
  expect(rows[0]?.querySelector('[data-testid="title-accessory"]')?.textContent).toBe('Queued');
  expect(rows[1]?.querySelector('[data-testid="status"]')?.textContent).toBe('Replying to Chris');
  expect(rows[1]?.querySelector('[data-testid="title-accessory"]')).toBeNull();
  expect(rows[0]?.getAttribute('aria-label')).toContain('Cindy');
  expect(rows[0]?.getAttribute('aria-label')).toContain('Reply to Ann');
  expect(rows[0]?.getAttribute('aria-label')).not.toContain('·');
  expect(rows[1]?.getAttribute('aria-label')).toContain('Replying to Chris');
  expect(rows[1]?.getAttribute('aria-label')).not.toContain('·');
});

it('separates requester and state on subtitle across waiting, stopping, and elapsed states and falls back when unrequested', async () => {
  await i18n.changeLanguage('zh-CN');
  const group = workGroup();
  group.members[0]!.name = 'Cindy';
  group.round.speakers = [
    { ...group.round.speakers[0]!, executionId: 'e-run', requesterName: 'Ann', executionStatus: 'running' },
    { ...group.round.speakers[0]!, executionId: 'e-wait', requesterName: 'Ann', executionStatus: 'needs_input' },
    { ...group.round.speakers[0]!, executionId: 'e-stop', requesterName: 'Ann', stopping: true, executionStatus: 'stopping' },
    { ...group.round.speakers[0]!, executionId: 'e-plain', executionStatus: 'running' },
    { ...group.round.speakers[0]!, executionId: 'e-time', requesterName: 'Ann', executionStatus: 'running', startedAt: 1_000 },
  ];
  h.elapsed = '已处理 12 秒';
  await renderWork(group, false);
  const rows = node.querySelectorAll('[data-testid="botGroup.speaking"]');
  expect(rows[0]?.querySelector('[data-testid="title-content"]')?.textContent).toBe('正在回复 Ann');
  expect(rows[0]?.querySelector('[data-testid="title-accessory"]')).toBeNull();
  expect(rows[0]?.textContent).not.toContain('已处理 12 秒');
  expect(rows[1]?.querySelector('[data-testid="title-content"]')?.textContent).toBe('回复 Ann');
  expect(rows[1]?.querySelector('[data-testid="title-accessory"]')?.textContent).toBe(i18n.t('groupChat.waitingConfirm', { name: '' }).trim());
  expect(rows[2]?.querySelector('[data-testid="title-content"]')?.textContent).toBe('回复 Ann');
  expect(rows[2]?.querySelector('[data-testid="title-accessory"]')?.textContent).toBe(i18n.t('groupChat.speaking.stopping'));
  expect(rows[3]?.querySelector('[data-testid="status"]')?.textContent).toBe('已处理 12 秒');
  expect(rows[3]?.textContent).not.toContain('回复');
  expect(rows[3]?.textContent).not.toContain('正在回复');
  expect(rows[4]?.querySelector('[data-testid="title-content"]')?.textContent).toBe('回复 Ann');
  expect(rows[4]?.querySelector('[data-testid="title-accessory"]')?.textContent).toBe('已处理 12 秒');
});

it('keeps the running and stopping state in the row label while replying for a requester', async () => {
  await i18n.changeLanguage('zh-CN');
  const group = workGroup();
  group.members[0]!.name = 'Cindy';
  group.round.speakers = [
    { ...group.round.speakers[0]!, executionId: 'e-run', requesterName: 'Ann', executionStatus: 'running', startedAt: 1_000 },
    { ...group.round.speakers[0]!, executionId: 'e-stop', requesterName: 'Ann', executionStatus: 'stopping', stopping: true, startedAt: 1_000 },
  ];
  h.elapsed = '已处理 12 秒';
  await renderWork(group, false);
  const rows = node.querySelectorAll('[data-testid="botGroup.speaking"]');
  expect(rows[0]?.getAttribute('aria-label')).toContain('已处理 12 秒');
  expect(rows[1]?.getAttribute('aria-label')).toContain(i18n.t('groupChat.speaking.stopping'));
});

it('places the stop button at the trailing end of the nickname header row without shrinking', async () => {
  await i18n.changeLanguage('en');
  const group = workGroup();
  const longName = 'A very long assistant nickname that should truncate cleanly';
  group.members[0] = { ...group.members[0]!, name: longName, status: 'active' } as any;
  group.round.speakers = [
    { ...group.round.speakers[0]!, requesterName: 'Ann', executionStatus: 'running' },
  ];
  const onStop = vi.fn(async () => undefined);
  const onMentionMember = vi.fn();
  await renderWork(group, true, { onStop, onMentionMember });
  const row = node.querySelector('[data-testid="botGroup.speaking"]')!;
  const header = row.querySelector<HTMLElement>('[data-testid="botGroup.speaking.header"]')!;
  const process = row.querySelector<HTMLElement>('[data-testid="process"]')!;
  const name = header.querySelector<HTMLElement>('[data-lines="1"]')!;
  const stop = header.querySelector<HTMLButtonElement>('[data-testid="botGroup.work.stop"]')!;
  expect(name.textContent).toBe(longName);
  expect(name.dataset.ellipsis).toBe('tail');
  expect(name.style.flexShrink).toBe('1');
  expect(stop).not.toBeNull();
  expect(process.contains(stop)).toBe(false);
  expect(header.compareDocumentPosition(process) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(name.compareDocumentPosition(stop) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(stop.parentElement?.style.flexShrink).toBe('0');
  expect(stop.parentElement?.style.marginLeft).toBe('auto');
  expect(stop.style.flexShrink).toBe('0');
  expect(row.querySelector('[data-testid="botGroup.avatarMention.abu"]')?.getAttribute('aria-label')).toBe(longName);
});
it('shows every execution directly, including two executions for the same teammate offline', async () => {
  const group = workGroup();
  group.round.speakers.push({ ...group.round.speakers[0], executionId: 'e3', sessionId: 's3', executionStatus: 'running' });
  await renderWork(group, false);
  expect(node.querySelectorAll('[data-testid="botGroup.speaking"]')).toHaveLength(3);
  expect(node.querySelector('[data-testid="botGroup.work.toggle"]')).toBeNull();
  expect(node.textContent).toContain('排队中');
  expect(node.textContent).toContain('其他伙伴');
});

it('keeps confirmations for my requests outside process folds and never reads another requester’s lane', async () => {
  h.invoke.mockResolvedValue([]);
  const group = workGroup();
  group.round.speakers.push({ ...group.round.speakers[0], executionId: 'e3', sessionId: 's3', executionStatus: 'needs_input' });
  group.round.speakers[0].executionStatus = 'needs_input';
  group.round.speakers[1].executionStatus = 'needs_input';
  h.pending.s1 = [{ request: { requestId: 'permission', kind: 'permission' } }];
  h.pending.s3 = [{ request: { requestId: 'question', kind: 'ask_user' } }];
  h.pending.s2 = [{ request: { requestId: 'foreign', kind: 'permission' } }];
  await renderWork(group);
  const panels = node.querySelectorAll('[data-testid="panel"]');
  expect(panels).toHaveLength(2);
  for (const panel of panels) expect(panel.closest('section')).toBeNull();
  expect(h.subscribe).toHaveBeenCalledWith(expect.any(String), 'mac', ['session:s1']);
  expect(h.subscribe).not.toHaveBeenCalledWith(expect.any(String), 'mac', ['session:s2']);
  expect(node.textContent).toContain('其他伙伴');
  expect(node.textContent).not.toContain('其他伙伴在等你确认');
});

it('removes live process entries when the round finishes', async () => {
  const group = workGroup();
  await renderWork(group);
  expect(node.querySelectorAll('[data-testid="botGroup.speaking"]')).toHaveLength(2);
  await renderWork({ ...group, round: { ...group.round, status: 'idle', speakers: [] } });
  expect(node.textContent).toBe('');
});

it('keeps new stage text visible after returning from the task and releases it on blur', async () => {
  h.invoke.mockResolvedValue([]);
  const stop = vi.fn(async () => undefined);
  const props = { groupId: 'g1', executionId: 'exec', startedAt: 0, onStop: stop };
  await render(props);
  h.focused = false;
  await render(props);
  const task = remoteSessionStore.enterSessionMessageDetail('s1');
  remoteSessionStore.leaveSessionMessageDetail('s1', 'detail-blur', task);
  h.focused = true;
  await render(props);
  await act(async () => remoteSessionStore.applyMakerEvent('s1', {
    type: 'text', data: { text: 'New stage after return', isFullText: true, isFinal: false },
  }, 'continued'));
  expect(remoteSessionStore.getMessages('s1').some(message => message.content === 'New stage after return')).toBe(true);
  expect(node.textContent).toContain('New stage after return');
  h.focused = false;
  await render(props);
  await act(async () => remoteSessionStore.applyMakerEvent('s1', {
    type: 'text', data: { text: 'Late text after leaving', isFullText: true, isFinal: false },
  }, 'late'));
  expect(remoteSessionStore.getMessages('s1').some(message => message.content === 'Late text after leaving')).toBe(false);
});

it('preserves exactly one group stop across disclosure and pending snapshots', async () => {
  const group = workGroup();
  group.round.speakers[1].executionStatus = 'stopping';
  const onStop = vi.fn(async () => undefined);
  const stopButton = () => node.querySelector<HTMLButtonElement>('[data-testid="botGroup.work.stop"]')!;
  await renderWork(group, true, { onStop });
  expect(node.querySelectorAll('[data-testid="botGroup.work.stop"]')).toHaveLength(1);
  expect(stopButton().disabled).toBe(false);
  await act(async () => stopButton().click());
  expect(onStop).toHaveBeenCalledTimes(1);
  await renderWork(group, true, { onStop, stopping: true });
  expect(stopButton().disabled).toBe(true);
  expect(node.querySelectorAll('[data-testid="botGroup.work.stop"]')).toHaveLength(1);
  expect(stopButton().disabled).toBe(true);
  expect(node.textContent).toContain('其他伙伴');
  await renderWork(group, false, { onStop });
  expect(node.querySelector('[data-testid="botGroup.work.stop"]')).toBeNull();
});

it('does not claim it is still thinking or processing while a confirmation is pending', async () => {
  h.invoke.mockResolvedValue([]);
  h.pending.s1 = [{ request: { requestId: 'permission', kind: 'permission' } }];
  await render({ groupId: 'g', executionId: 'e', startedAt: 1 });
  expect(node.textContent).toContain(i18n.t('groupChat.waitingConfirm', { name: '' }).trim());
  expect(node.textContent).not.toContain(i18n.t('chat.teammateProcess.processing'));
  expect(node.textContent).not.toContain(i18n.t('chat.teammateProcess.thinking'));
});

it.each([true, false])('labels only an unambiguous current step execution (identity supplied: %s)', async identified => {
  const group = workGroup();
  group.plans = [{ id: 'p', kind: 'work', status: 'running', currentStep: 0, steps: [
    { position: 0, status: 'running', botId: 'abu', task: 'Only the current execution', ...(identified ? { executionId: 'current' } : {}) },
  ] }] as any;
  group.round.speakers = [
    { botId: 'abu', activity: 'step', executionId: 'old', executionStatus: 'running', sessionId: null },
    { botId: 'abu', activity: 'step', executionId: 'current', executionStatus: 'running', sessionId: null },
    { botId: 'abu', activity: 'step', executionId: 'queued', executionStatus: 'queued', sessionId: null },
  ];
  await renderWork(group);
  const rows = node.querySelectorAll('section');
  expect(rows[0].textContent).not.toContain('Only the current execution');
  expect(rows[1].textContent?.includes('Only the current execution')).toBe(identified);
  expect(rows[2].textContent).not.toContain('Only the current execution');
});

it('lets me stop my companion without exposing another requester?s pending confirmations', async () => {
  const group = workGroup();
  group.serverBacked = true;
  group.round.speakers[0].isSelfRequested = false;
  group.round.speakers[0].executionStatus = 'needs_input';
  h.pending.s1 = [{ request: { requestId: 'foreign-request', kind: 'permission' } }];
  await renderWork(group, true, { onStop: vi.fn(async () => undefined) });
  expect(node.querySelectorAll('[data-testid="panel"]')).toHaveLength(0);
  expect(node.querySelector('[data-testid="botGroup.work.stop"]')).not.toBeNull();
  expect(h.subscribe).not.toHaveBeenCalledWith(expect.any(String), 'mac', ['session:s1']);
});



it('keeps all work visible without offering an unauthorized stop', async () => {
  const group = workGroup();
  group.round.canStop = false;
  await renderWork(group, true, { onStop: vi.fn(async () => undefined) });
  expect(node.querySelectorAll('[data-testid="botGroup.speaking"]')).toHaveLength(2);
  expect(node.querySelector('[data-testid="botGroup.work.stop"]')).toBeNull();
});

it('places the stop on the latest own source when execution receipts arrive reversed', async () => {
  const group = workGroup();
  group.messages = [{ id: 'early', createdAt: 10 }, { id: 'later', createdAt: 30 }] as any;
  group.round.speakers = [
    { botId: 'abu', activity: 'reply', sessionId: null, executionId: 'later-work', sourceMessageId: 'later', isSelfRequested: true, executionStatus: 'queued' },
    { botId: 'abu', activity: 'reply', sessionId: null, executionId: 'early-work', sourceMessageId: 'early', isSelfRequested: true, executionStatus: 'running' },
  ];
  await renderWork(group, true, { onStop: vi.fn(async () => undefined) });
  const rows = node.querySelectorAll('[data-testid="botGroup.speaking"]');
  expect(rows[0]?.querySelector('[data-testid="botGroup.work.stop"]')).toBeNull();
  expect(rows[1]?.textContent).toContain(i18n.t('groupChat.speaking.queued'));
  expect(rows[1]?.querySelector('[data-testid="botGroup.work.stop"]')).not.toBeNull();
});

it.each([
  { serverBacked: true, own: true, admin: false },
  { serverBacked: false, own: true, admin: false },
  { serverBacked: true, own: false, admin: true },
])('keeps the stop off the newest planning row ($serverBacked, $own, $admin)', async ({ serverBacked, own, admin }) => {
  const group = workGroup();
  Object.assign(group, { serverBacked, supportsScopedStop: true, canStopAll: admin });
  group.round.othersActive = true;
  group.round.speakers = [
    { ...group.round.speakers[0]!, timelineAt: 10, isSelfRequested: own, executionStatus: 'running' },
    { botId: 'abu', sessionId: null, activity: 'planning', timelineAt: 20, isSelfRequested: true },
  ];
  await renderWork(group, true, { onStop: vi.fn(async () => undefined) });
  const rows = node.querySelectorAll('[data-testid="botGroup.speaking"]');
  expect(rows).toHaveLength(2);
  expect(rows[0]?.querySelector('[data-testid="botGroup.work.stop"]')).not.toBeNull();
  expect(rows[1]?.querySelector('[data-testid="botGroup.work.stop"]')).toBeNull();
  expect(node.querySelectorAll('[data-testid="botGroup.work.stop"]')).toHaveLength(1);
});

it.each([true, false])('shows planning without an execution stop (admin: %s)', async admin => {
  const group = workGroup();
  Object.assign(group, { serverBacked: true, supportsScopedStop: true, canStopAll: admin });
  group.round.othersActive = true;
  group.round.speakers = [{ botId: 'abu', sessionId: null, activity: 'planning', isSelfRequested: true }];
  await renderWork(group, true, { onStop: vi.fn(async () => undefined) });
  expect(node.querySelector('[data-testid="botGroup.speaking"]')).not.toBeNull();
  expect(node.querySelector('[data-testid="botGroup.work.stop"]')).toBeNull();
});
