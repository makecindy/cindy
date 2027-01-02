// @vitest-environment jsdom
import { act, createElement, useImperativeHandle, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const viewportHarness = vi.hoisted(() => ({ list: null as any, finishReveal: null as any, renders: 0, expanded: false, accountGeneration: 1, scrollToEnd: vi.fn(), scrollToIndex: vi.fn(), memoizedCells: false }));
const cardHarness = vi.hoisted(() => ({ read: vi.fn(() => ({})) }));

vi.mock('react-native-reanimated', async () => ({
  default: { View: (await import('react-native')).View },
}));

vi.mock('@/session/usePreviewChromeFrame', () => ({ usePreviewChromeFrame: () => ({
  top: 0, bottom: 0, left: 12, right: 12, contentTop: 48,
  documentContentTop: 64, documentHeaderHeight: 64, sharedStatusRow: false,
}) }));
vi.mock('@/platform/gestureHandler', () => {
  const chain = (): any => new Proxy({}, { get: (_target, key) => key === 'then' ? undefined : () => chain() });
  return { GestureDetector: ({ children }: { children: unknown }) => children, Gesture: { LongPress: chain } };
});
vi.mock('react-native-webview', () => ({ WebView: () => null }));
vi.mock('@/plugins/PluginNativeIntent', () => ({ PluginNativeIntent: () => null }));
vi.mock('@/plugins/PluginModelPicker', () => ({ PluginModelPicker: () => null }));
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: () => null,
  requireNativeViewManager: () => () => null,
}));
vi.mock('@/session/NativeVideoPlayer', () => ({ NativeVideoPlayer: () => null }));
vi.mock('@/session/NoticeExplainSheet', () => ({ NoticeExplainButton: () => null, NoticeExplainSheet: () => null }));

vi.mock('react-native', async () => {
  const React = await import('react');
  const window = { width: 402, height: 874, scale: 3, fontScale: 1 };
  const view = ({ children, testID, accessibilityLabel, accessibilityState, accessibilityRole, 'aria-expanded': ariaExpanded, onPress }: any) => React.createElement('div', { 'data-testid': testID, 'aria-label': accessibilityLabel, 'aria-expanded': ariaExpanded ?? accessibilityState?.expanded, role: accessibilityRole, onClick: onPress }, children);
  class Value { constructor(public value: number) {} interpolate() { return 0; } setValue() {} stopAnimation() {} }
  return {
    View: view, Text: view, Pressable: view, ScrollView: view, Modal: () => null,
    Image: Object.assign(view, { getSize() {} }), ActivityIndicator: view,
    Animated: { Value, View: view, Text: view, createAnimatedComponent: (c: any) => c,
      timing: () => ({ start(callback: any) { viewportHarness.finishReveal = callback; }, stop() {} }), loop: () => ({ start() {}, stop() {} }), sequence: () => ({ start() {}, stop() {} }) },
    Platform: { OS: 'ios', select: (s: any) => s.ios ?? s.default },
    StyleSheet: { create: (s: any) => s, flatten: (s: any) => s, hairlineWidth: 1 },
    Easing: { linear: (n: number) => n, bezier: () => (n: number) => n },
    AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    AccessibilityInfo: { isReduceMotionEnabled: () => Promise.resolve(true), addEventListener: () => ({ remove() {} }) }, Alert: {}, Linking: {}, StatusBar: {},
    Dimensions: { get: () => window, addEventListener: () => ({ remove() {} }) },
    useWindowDimensions: () => ({ width: 402, height: 874, scale: 3, fontScale: 1 }),
  };
});
vi.mock('@legendapp/list/react-native', async () => {
  const React = await import('react');
  const MemoizedCell = React.memo(function MemoizedCell({ itemKey, data, extraData, renderItem, index, item }: any) {
    const rendered = React.useMemo(() => renderItem({ item, index }), [itemKey, data, extraData]);
    return createElement('section', { key: itemKey }, rendered);
  });
  return {
    LegendList: ({ data, renderItem, ref, ...props }: any) => {
      viewportHarness.renders += 1;
      viewportHarness.list = { ...props, data };
      useImperativeHandle(ref, () => ({ scrollToEnd: viewportHarness.scrollToEnd, scrollToIndex: viewportHarness.scrollToIndex, scrollToOffset() {}, getState() { return undefined; } }));
      return data.map((item: any, index: number) => viewportHarness.memoizedCells
        ? createElement(MemoizedCell, { key: item.key, itemKey: item.key, data, extraData: props.extraData, renderItem, index, item })
        : createElement('section', { key: item.key }, renderItem({ item, index })));
    },
    useRecyclingState: (initial: any) => useState(initial), useViewability: () => {},
    useViewabilityAmount: () => {},
  };
});
vi.mock('lucide-react-native', () => ({
  CornerDownRight: () => null, Mail: () => null, CalendarDays: () => null, Folder: () => null, ChartColumn: () => null, Info: () => null, Clock: () => null, MapPin: () => null, Coffee: () => null, Image: () => null, Users: () => null, Star: () => null,
  Database: () => null, FileArchive: () => null, FileAudio: () => null, FileChartColumn: () => null,
  FileCode: () => null, FileImage: () => null, FileSpreadsheet: () => null, FileText: () => null, FileVideo: () => null,
  ArrowLeftRight: () => null, ArrowUp: () => null, Bot: () => null, Check: () => null, ChevronDown: () => null, ChevronRight: () => null, ChevronUp: () => null, Circle: () => null, CircleAlert: () => null, CircleCheck: () => null, CircleDashed: () => null, CircleMinus: () => null, CircleStop: () => null, CircleX: () => null, Copy: () => null, Ellipsis: () => null, ExternalLink: () => null, File: () => null, Ghost: () => null, Layers: () => null, ListTodo: () => null, LoaderCircle: () => null, PencilLine: () => null, RefreshCw: () => null, Send: () => null, Share: () => null, Sparkles: () => null, Split: () => null, Timer: () => null, Trash2: () => null, TriangleAlert: () => null, Undo2: () => null, X: () => null,
}));
vi.mock('react-native-svg', () => ({ default: () => null, Circle: () => null }));
vi.mock('react-native-uitextview', () => ({ UITextView: () => null }));
vi.mock('expo-image', () => ({ Image: () => null }));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }), useFocusEffect: vi.fn(), useNavigation: () => ({ isFocused: () => true, addListener: () => () => {} }) }));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({ status: 'offline', connectionEpoch: 0, getPresenceAvailability: () => false,
    invoke: vi.fn(), openLink: vi.fn() }),
  subscribeRemoteBotChanges: () => () => {},
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  const colors = new Proxy({}, { get: () => '#777777' });
  return { ...tokens, monoFont: 'monospace', useTheme: () => ({ colors, mode: 'light' }), useThemedStyles: (make: any) => make(colors) };
});
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text, MAX_FONT_SIZE_MULTIPLIER: 2 }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: viewportHarness.accountGeneration }) }));
vi.mock('@/session/usePluginResultCard', () => ({ usePluginResultCard: cardHarness.read, useSessionPluginResource: () => ({ title: 'Art' }) }));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({ downloadRemoteMediaShareTemp: vi.fn() }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
vi.mock('@/session/expandedBlockMemory', () => ({ useFoldableExpandedState: vi.fn(() => [viewportHarness.expanded, vi.fn()]) }));
vi.mock('@/platform/chrome', () => ({ NativePullDownMenu: () => null, showActionMenu: vi.fn(), usesNativePullDownMenu: () => false, usesSystemActionMenu: () => false }));
vi.mock('@/session/MobileComposerInputRow', () => ({ MobileComposerInputRow: () => null, MOBILE_COMPOSER_VOICE_ANCHOR_RIGHT: 0, MOBILE_COMPOSER_CONTROL_SIZE: 44 }));
vi.mock('@/session/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/session/McpAppCard', () => ({ McpAppCard: () => null }));
vi.mock('@/session/mermaidWebView', () => ({ MermaidDiagram: () => null }));
vi.mock('@/session/mathWebView', () => ({ MathFormulaWebView: () => null }));
vi.mock('@/session/mediaPlayerWebView', () => ({ RemoteMediaPlayerWebView: () => null }));
vi.mock('@/session/MarkdownBlockContent', () => ({ MarkdownBlockContent: () => null }));
vi.mock('@/session/MessageActionSheet', () => ({ MessageActionSheet: () => null }));
vi.mock('@/session/AuthorizationMessageCard', () => ({ AuthorizationMessageCard: () => null }));
vi.mock('@/session/CompanionMessageActions', () => ({ CompanionMessageActions: () => <div data-testid="companion.messageActions" /> }));
vi.mock('@/session/CompanionMessageCard', () => ({ CompanionMessageCard: () => null }));
vi.mock('@/session/PendingSendBubble', () => ({ PendingSendBubble: () => null }));
vi.mock('@/session/messageActions', async (original) => ({ ...await original<object>(), copyMessageText: vi.fn(), writeClipboardText: vi.fn() }));

import { MessageRenderer } from '@/session/MessageRenderer';
import { urlsShownOutsideCard } from '@/session/PluginCardImageGrid';
import { useFoldableExpandedState } from '@/session/expandedBlockMemory';
import { MessageHistoryActive, MessageHistoryPositioning } from '@/session/messageHistoryActivity';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  clearMessageReadingPositions, flushMessageReadingPositions, hydrateMessageReadingPositions,
  installMessageReadingPositionStorage, messageReadingPosition,
} from '@/session/messageReadingPosition';
import { buildMobileMessageRenderItems } from '@/session/messageRenderModel';
import { attachCompanionStartedTasks, companionConversationItems, companionProcessItems } from '@/session/companionConversationPresentation';
import type { RemoteMessage } from '@/session/types';
import { collectGarbage, countAlive } from './fixtures/collectGarbage';
const msg = (id: string, role: RemoteMessage['role'], content: unknown, extra: Partial<RemoteMessage> = {}): RemoteMessage => ({ id, clientId: id, sessionId: 's', role, content, toolUseId: null, agentMeta: null, createdAt: '2026-01-01T00:00:00Z', ...extra });

it('keeps dispatch request text separate from a compact, interactive Worker sentence', async () => {
  const { createRoot } = await import('react-dom/client');
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  const { i18n } = await import('@/i18n');
  const previous = i18n.language;
  await i18n.changeLanguage('zh-CN');
  const long = 'very-long-developer-name-for-truncation';
  const names = { tester: 'tester', developer: long, designer: 'designer' };
  const expansion = vi.mocked(useFoldableExpandedState);
  const previousExpansion = expansion.getMockImplementation()!;
  expansion.mockImplementation((key, ...args) => {
    const [expanded, setExpanded] = useState(false);
    return key?.startsWith('orca-expanded-') || key?.startsWith('orca-dispatch:')
      ? [expanded, () => setExpanded(value => !value)] : previousExpansion(key, ...args);
  });
  try {
    const rows = [msg('orca-user', 'user', 'Do a review')];
    for (const [target, title] of [...Object.keys(names).map(id => [id, 'old name']), ['missing', 'reviewer'], ['no-name', undefined]] as const) {
      rows.push(msg(`tool-${target}`, 'tool_use', { toolName: 'mcp:cindy_orca:send_to_worker', input: { message: 'Read the release notes' }, toolUseId: target }),
        msg(`result-${target}`, 'tool_result', { ok: true, target_session_id: `id-${target}`, target_title: title }, { toolUseId: target }));
    }
    const reply = msg('orca-answer', 'assistant', 'Working on it.', { agentMeta: { turnCompleted: true } });
    const onOpenOriginSession = vi.fn();
    const onOpenOrcaWorker = vi.fn();
    const orcaWorkers = Object.entries(names).map(([id, label]) => ({ workerId: `id-${id}`, sessionId: id, label, role: 'worker' }));
    function show(inputs: RemoteMessage[]) {
      const items = attachCompanionStartedTasks(buildMobileMessageRenderItems([...inputs, reply]));
      act(() => root.render(<MessageRenderer items={items} orcaWorkers={orcaWorkers} onOpenOriginSession={onOpenOriginSession} onOpenOrcaWorker={onOpenOrcaWorker} />));
      return host.querySelector<HTMLElement>('[data-testid="companion.orcaDispatchLine"]')!;
    }
    const history = show([
      rows[0]!,
      msg('create', 'tool_use', { toolName: 'mcp:cindy_orca:create_worker', toolUseId: 'create' }),
      msg('created', 'tool_result', { ok: true, worker_session_id: 'archived', worker_id: 'archived-worker-ref', role: 'archived tester',
        initial_task_state: 'delivered' }, { toolUseId: 'create' }),
      msg('send', 'tool_use', { toolName: 'mcp:cindy_orca:send_to_worker', toolUseId: 'send' }),
      msg('sent', 'tool_result', { ok: true, target_session_id: 'archived' }, { toolUseId: 'send' }),
      msg('interrupt', 'tool_use', { toolName: 'mcp:cindy_orca:interrupt_worker', toolUseId: 'interrupt' }),
      msg('interrupted', 'tool_result', { ok: true, target_session_id: 'archived-worker-ref', target_title: 'archived tester' }, { toolUseId: 'interrupt' }),
    ]);
    expect(history.textContent).toBe('已交给 archived tester');
    act(() => history.querySelector<HTMLElement>('[aria-label]')!.click());
    expect(onOpenOriginSession).toHaveBeenLastCalledWith('archived');
    onOpenOriginSession.mockClear();
    const few = show(rows.slice(0, 5));
    const sentence = (node: HTMLElement) => node.textContent!.replaceAll('\u00a0', ' ');
    expect(sentence(few)).toBe('已交给 tester、' + long.slice(0, 24) + '…');
    expect(few.querySelector('[aria-expanded]')).toBeNull();
    const threeNamed = show([...rows.slice(0, 7), ...rows.slice(-2)]);
    expect(threeNamed.querySelector('[aria-expanded]')).toBeNull();
    expect(sentence(threeNamed)).toContain('designer 和 1 位未命名 Worker');
    const line = show(rows);
    const dispatch = host.querySelector<HTMLElement>('[data-testid="message.orcaCard.dispatch"]')!;
    expect(dispatch).toBeTruthy();
    expect(host.textContent).not.toContain('Read the release notes');
    act(() => dispatch.click());
    expect(host.textContent).toContain('Read the release notes');

    const toggle = line.querySelector<HTMLElement>('[aria-expanded]')!;
    expect(sentence(toggle)).toBe('等 5 位 Worker ›');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(sentence(line)).toContain('tester、' + long.slice(0, 24) + '…、designer 等 5 位 Worker');
    expect(line.textContent).not.toContain('\u2060');
    expect(sentence(line)).not.toContain('未命名 Worker');
    expect(line.textContent).not.toContain('id-no-name');
    expect(line.textContent).not.toContain('reviewer');
    act(() => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.textContent).toBe('收起');
    expect(sentence(line)).toContain('reviewer 和 1 位未命名 Worker 收起');
    const reviewer = [...line.querySelectorAll<HTMLElement>('[aria-label]')].find(el => el.textContent === 'reviewer');
    expect(reviewer?.getAttribute('role')).toBeNull();
    act(() => reviewer!.click());
    expect(onOpenOriginSession).not.toHaveBeenCalled();
    const tester = [...line.querySelectorAll<HTMLElement>('[role="link"]')].find(el => el.textContent === 'tester');
    expect(tester).toBeDefined();
    act(() => tester!.click());
    expect(onOpenOrcaWorker).toHaveBeenCalledWith('tester');
    expect(onOpenOriginSession).not.toHaveBeenCalled();
    act(() => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(line.textContent).not.toContain('reviewer');
    expect(line.querySelector('[data-testid="companion.startedTaskStatus"]')).toBeNull();
    const historical = show([
      rows[0],
      msg('historical-tool', 'tool_use', { toolName: 'mcp:cindy_orca:create_worker', input: {} }, { toolUseId: 'historical' }),
      msg('historical-result', 'tool_result', { ok: true, worker_session_id: 'archived-session', label: 'archived', initial_task_state: 'delivered' }, { toolUseId: 'historical' }),
    ]);
    const archived = historical.querySelector<HTMLElement>('[role="link"]')!;
    expect(archived.textContent).toBe('archived');
    act(() => archived.click());
    expect(onOpenOriginSession).toHaveBeenCalledWith('archived-session');
    expect(onOpenOrcaWorker).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    expansion.mockImplementation(previousExpansion);
    await i18n.changeLanguage(previous);
  }
});

it('shows only the two model labels for a change within the same plugin on one device', () => {
  const provider = 'acp-plugin:_root__example:engine';
  const items = buildMobileMessageRenderItems([
    msg('switch', 'assistant', '', { agentMeta: { modelChange: {
      modelOnly: true, fromModel: 'test-model', toModel: 'claude-sonnet-5-5',
      fromProviderId: provider, toProviderId: provider, fromProviderDeviceId: 'origin', toProviderDeviceId: 'origin',
    } } }),
  ]);
  const html = renderToStaticMarkup(<MessageRenderer items={items} />);
  expect(html).toContain('test-model → Sonnet 5.5');
  expect(html).not.toContain(provider);
});

it.each([
  ['origin', 'origin', 'provA · shared-luna → provB · shared-luna'],
  ['other', 'origin', 'prova · shared-luna → provb · shared-luna'],
  [undefined, 'origin', 'prova · shared-luna → provb · shared-luna'],
  ['origin', undefined, 'prova · shared-luna → provb · shared-luna'],
] as const)('renders configured provider names only for their catalog (%s, %s)', (catalog, origin, label) => {
  const items = buildMobileMessageRenderItems([
    msg('old', 'assistant', '', { agentMeta: { modelChange: { modelOnly: true, fromModel: 'previous-model', toModel: 'shared-luna' } } }),
    msg('switch', 'assistant', '', { agentMeta: { modelChange: {
      modelOnly: true, fromModel: 'shared-luna', toModel: 'shared-luna', fromProviderId: 'prova', toProviderId: 'provb',
      fromProviderDeviceId: origin, toProviderDeviceId: origin,
    } } }),
  ]);
  const html = renderToStaticMarkup(<MessageRenderer items={items} modelCatalogDeviceId={catalog} modelProviders={[
    { id: 'provb', name: 'provB' }, { id: 'prova', name: 'provA' },
  ]} />);
  expect(html).toContain(label);
  expect(html).toContain('previous-model → shared-luna');
});

it.each([false, true])('renders discovered action results once (child already anchored=%s)', anchored => {
  cardHarness.read.mockImplementation((...args: unknown[]) => args[2] === 'card-root'
    ? { blocks: [{ id: 'text', primitive: 'markdown', fallbackMarkdown: 'Parent card' }], spawnCallIds: ['card-root::sp1'] }
    : { blocks: [{ id: 'text', primitive: 'markdown', fallbackMarkdown: 'Action result' }], spawnCallIds: [] });
  try {
    const items = buildMobileMessageRenderItems([
      msg('call', 'tool_use', { toolName: 'mcp__cindy__ghost_call', input: {}, toolUseId: 'call' }),
      msg('result', 'tool_result', JSON.stringify({ xdt_card_id: 'card-root', ...(anchored ? { xdt_anchor_card_id: 'card-root::sp1' } : {}) }), { toolUseId: 'call' }),
    ]);
    const html = renderToStaticMarkup(<MessageRenderer items={items} />);
    expect(html).toContain('Parent card');
    expect(html).toContain('Action result');
    expect(html.split('Action result')).toHaveLength(2);
    expect(html.indexOf('Parent card')).toBeLessThan(html.indexOf('Action result'));
  } finally { cardHarness.read.mockImplementation(() => ({})); }
});

describe('images placed in a plugin card', () => {
  const blob = (digit: string) => `cindy-media://blobs/${digit.repeat(64)}.png`;
  const image = (digit: string) => ({ id: `image-${digit}`, primitive: 'image', fallbackMarkdown: blob(digit), data: { url: blob(digit) } });
  const show = (card: Record<string, unknown>, inCard: boolean, digits: string[]) => {
    cardHarness.read.mockImplementation(() => ({ spawnCallIds: [], ...card }));
    try {
      const items = buildMobileMessageRenderItems([
        msg('call', 'tool_use', { toolName: 'mcp__cindy__ghost_call', input: {}, toolUseId: 'call' }),
        msg('result', 'tool_result', JSON.stringify({ ok: true, result: {
          xdt_image_urls: digits.map(blob), xdt_anchor_card_id: 'card', ...(inCard ? { xdt_images_in_card: true } : {}),
        } }), { toolUseId: 'call' }),
      ]);
      const host = document.createElement('div');
      host.innerHTML = renderToStaticMarkup(<MessageRenderer items={items} remoteDeviceId="mac" />);
      const tiles = host.querySelectorAll('[data-testid="message.pluginCardImageGrid"] [role="button"]');
      const outside = [...host.querySelectorAll('[role="button"][aria-label*=".png"]')]
        .map((node) => /([0-9])\1{63}\.png/.exec(node.getAttribute('aria-label')!)![1]);
      return { inside: tiles.length, outside };
    } finally { cardHarness.read.mockImplementation(() => ({})); }
  };
  const blocks = [{ id: 'text', primitive: 'markdown', fallbackMarkdown: '4 张图片' }, ...['1', '2', '3', '4'].map(image)];

  it('groups them into one grid and does not repeat them below the card', () => {
    expect(show({ blocks }, true, ['1', '2', '3', '4'])).toEqual({ inside: 4, outside: [] });
  });
  it('still shows an image that the card does not contain', () => {
    expect(show({ blocks }, true, ['1', '5'])).toEqual({ inside: 4, outside: ['5'] });
  });
  it.each([{ hidden: true, blocks }, { error: true }, { offline: true }])('falls back to the message when the card cannot be shown: %j', (card) => {
    expect(show(card, true, ['1', '2'])).toEqual({ inside: 0, outside: ['1', '2'] });
  });
  it('keeps undeclared result images outside the card', () => {
    expect(show({ blocks }, false, ['1', '2'])).toEqual({ inside: 2, outside: ['1', '2'] });
  });
  it('reads the card from the session of the tool that anchors it', () => {
    cardHarness.read.mockImplementation((...args: unknown[]) => args[1] === 'second' && args[2] === 'card'
      ? { spawnCallIds: [], blocks }
      : { spawnCallIds: [], error: true });
    try {
      const result = (digit: string, anchor: string, inCard: boolean) => JSON.stringify({ ok: true, result: {
        xdt_image_urls: [blob(digit)], xdt_anchor_card_id: anchor, ...(inCard ? { xdt_images_in_card: true } : {}),
      } });
      const items = buildMobileMessageRenderItems([
        msg('call-a', 'tool_use', { toolName: 'mcp__cindy__ghost_call', input: {}, toolUseId: 'call-a' }, { sessionId: 'first' }),
        msg('result-a', 'tool_result', result('5', 'other', false), { toolUseId: 'call-a', sessionId: 'first' }),
        msg('call-b', 'tool_use', { toolName: 'mcp__cindy__ghost_call', input: {}, toolUseId: 'call-b' }, { sessionId: 'second' }),
        msg('result-b', 'tool_result', result('1', 'card', true), { toolUseId: 'call-b', sessionId: 'second' }),
      ]);
      const host = document.createElement('div');
      host.innerHTML = renderToStaticMarkup(<MessageRenderer items={items} remoteDeviceId="mac" />);
      const outside = [...host.querySelectorAll('[role="button"][aria-label*=".png"]')]
        .filter((node) => !node.closest('[data-testid="message.pluginCardImageGrid"]'))
        .map((node) => /([0-9])\1{63}\.png/.exec(node.getAttribute('aria-label')!)![1]);
      expect(outside).toEqual(['5']);
    } finally { cardHarness.read.mockImplementation(() => ({})); }
  });
  it('lists the images shown outside cards from the results alone, first result deciding', () => {
    const result = (urls: string[], inCard: boolean) => JSON.stringify({ ok: true, result: {
      xdt_image_urls: urls.map(blob), xdt_anchor_card_id: 'card', ...(inCard ? { xdt_images_in_card: true } : {}),
    } });
    expect(urlsShownOutsideCard([result(['1', '2'], false), result(['2', '3'], true), 'no media', result(['3', '4'], false)]))
      .toEqual([blob('1'), blob('2'), blob('4')]);
  });
  it.each([
    { firstInCard: true, secondInCard: false, expected: { inside: 4, outside: [] } },
    { firstInCard: false, secondInCard: true, expected: { inside: 3, outside: ['1'] } },
  ])('shows a repeated image exactly once when the results disagree: $firstInCard/$secondInCard', ({ firstInCard, secondInCard, expected }) => {
    cardHarness.read.mockImplementation(() => ({ spawnCallIds: [], blocks }));
    try {
      const result = (inCard: boolean) => JSON.stringify({ ok: true, result: {
        xdt_image_urls: [blob('1')], xdt_anchor_card_id: 'card', ...(inCard ? { xdt_images_in_card: true } : {}),
      } });
      const items = buildMobileMessageRenderItems([
        msg('call-a', 'tool_use', { toolName: 'mcp__cindy__ghost_call', input: {}, toolUseId: 'call-a' }),
        msg('result-a', 'tool_result', result(firstInCard), { toolUseId: 'call-a' }),
        msg('call-b', 'tool_use', { toolName: 'mcp__cindy__ghost_call', input: {}, toolUseId: 'call-b' }),
        msg('result-b', 'tool_result', result(secondInCard), { toolUseId: 'call-b' }),
      ]);
      const host = document.createElement('div');
      host.innerHTML = renderToStaticMarkup(<MessageRenderer items={items} remoteDeviceId="mac" />);
      const inside = host.querySelectorAll('[data-testid="message.pluginCardImageGrid"] [role="button"]').length;
      const outside = [...host.querySelectorAll('[role="button"][aria-label*=".png"]')]
        .map((node) => /([0-9])\1{63}\.png/.exec(node.getAttribute('aria-label')!)![1]);
      expect({ inside, outside }).toEqual(expected);
    } finally { cardHarness.read.mockImplementation(() => ({})); }
  });
});

function render(companion = false, settled = false, withCall = true, kind: 'file' | 'image' = 'file') {
  const messages = [msg('u', 'user', JSON.stringify(kind === 'file' ? { text: '', files: [{ name: 'sample.txt', path: '/tmp/sample.txt' }] } : { text: '', images: [{ url: 'https://example.com/sample.png', originalName: 'sample.png', mimeType: 'image/png' }] }))];
  if (withCall) messages.push(msg('c', 'tool_use', { toolName: 'mcp__cindy__ghost_call', toolUseId: 'c', input: { ghost_id: 'art', tool: 'generate' } }, { toolUseId: 'c' }));
  if (settled) messages.push(msg('r', 'tool_result', 'done', { toolUseId: 'c' }));
  const items = buildMobileMessageRenderItems(messages, { isSessionStreaming: true }).filter((item) => item.type === 'message');
  expect(items[0]).toMatchObject({ message: { body: '', attachments: [{ kind }] } });
  return renderToStaticMarkup(<MessageRenderer items={items} isSessionStreaming companion={companion} />);
}

describe('attachment-only user plugin bubble', () => {
  it.each(['file', 'image'] as const)('does not turn a %s-only user message into a plugin execution bubble', (kind) => {
    for (const settled of [false, true]) {
      const html = render(false, settled, true, kind);
      expect(html).not.toContain('message.userBubble');
      expect(html).not.toContain('Art');
      expect(html).not.toContain(settled ? 'Called' : 'Calling…');
    }
  });
  it('keeps partner attachment messages free of plugin shells', () => {
    expect(render(true)).not.toContain('message.userBubble');
  });
  it('does not add an empty bubble to ordinary attachments', () => {
    expect(render(false, false, false)).not.toContain('message.userBubble');
  });
});

it('shows the image of a question answer under the last question and loads it through the task resolver', async () => {
  const { createRoot } = await import('react-dom/client');
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  const url = `cindy-media://blobs/${'a'.repeat(64)}.png`;
  const resolve = vi.fn(async () => ({ url: 'https://example.com/answer.png', ossKey: '', mimeType: 'image/png', size: 1, expiresAt: '2027-01-01T00:00:00.000Z', previewable: true }));
  const items = buildMobileMessageRenderItems([msg('ask', 'ask_user', { status: 'answered',
    questions: [{ question: 'A' }, { question: 'Q' }], answers: { A: 'yes', Q: '' }, images: [{ url }] })]);
  await act(async () => root.render(<MessageRenderer items={items} remoteDeviceId="mac" onResolveRemoteMedia={resolve} />));
  expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ url, thumbnail: true }), expect.anything());
  expect(host.querySelector('[data-testid="message.askUserCard.item.0"] [data-testid="message.attachmentImageRow"]')).toBeNull();
  expect(host.querySelector('[data-testid="message.askUserCard.item.1"] [data-testid="message.attachmentImageRow"]')).not.toBeNull();
  act(() => root.unmount());
});

describe('partner work feedback', () => {
  it.each([false, true])('keeps error notices action-free without hiding ordinary messages (companion=%s)', (companion) => {
    const host = document.createElement('div');
    const errorItems = buildMobileMessageRenderItems([
      msg('error', 'error', 'Connection interrupted'),
    ], { isSessionStreaming: false });
    host.innerHTML = renderClient(<MessageRenderer items={errorItems} companion={companion} />);
    expect(host.textContent).toContain('Could not complete the reply');
    expect(host.textContent).toContain('Error Details');
    expect(host.querySelectorAll('[data-testid="message.actionBar"], [data-testid="companion.messageActions"], [data-testid="message.actionSlot"]')).toHaveLength(0);

    const messages = buildMobileMessageRenderItems([
      msg('user', 'user', 'Please continue'),
      msg('answer', 'assistant', 'Completed answer', { agentMeta: { turnCompleted: true } }),
    ], { isSessionStreaming: false });
    host.innerHTML = renderClient(<MessageRenderer items={messages} companion={companion} />);
    expect(host.querySelectorAll(companion
      ? '[data-testid="companion.messageActions"]'
      : '[data-testid="message.actionBar"]')).toHaveLength(2);
  });

  it('retains failed reply warnings inside expanded work and the upstream error notice', () => {
    const items = buildMobileMessageRenderItems([
      msg('failed', 'assistant', 'Incomplete opening', { agentMeta: { failedSamplingAttempt: {
        threadId: 'thread', turnId: 'turn', attempt: 1, itemId: 'item',
      } } }),
      msg('error', 'error', 'Connection interrupted'),
      msg('answer', 'assistant', 'Accepted answer', { agentMeta: { turnCompleted: true } }),
    ], { isSessionStreaming: false });
    viewportHarness.expanded = true;
    try {
      const host = document.createElement('div');
      host.innerHTML = renderClient(<MessageRenderer items={items} />);
      expect(host.textContent).toContain('This reply did not complete. Its content is for reference only.');
      expect(host.textContent).toContain('Could not complete the reply');
      expect(host.textContent).toContain('Error Details');
      expect(host.querySelectorAll('[data-testid="message.agentBubble"]')).toHaveLength(2);
    } finally {
      viewportHarness.expanded = false;
    }
  });

  it('uses the short hint in the existing live work row and preserves the completed record', () => {
    const messages = [msg('u', 'user', 'Remember this'), msg('c', 'tool_use', {
      toolName: 'bot_memory', toolUseId: 'c', input: { action: 'write' },
    }, { toolUseId: 'c' })];
    const items = buildMobileMessageRenderItems(messages, { isSessionStreaming: true }).filter(item => item.type === 'work_group');
    expect(items).toHaveLength(1);
    const live = renderToStaticMarkup(<MessageRenderer items={items} companion isSessionStreaming companionWorkingLabel="Saving memory…" />);
    expect(live).toContain('Expand Saving memory…');
    expect(live).not.toContain('Expand Working…');
    const ordinary = renderToStaticMarkup(<MessageRenderer items={items} isSessionStreaming companionWorkingLabel="Saving memory…" />);
    expect(ordinary).not.toContain('Saving memory…');
    const done = items.map(item => ({ ...item, isStreaming: false }));
    const completed = renderToStaticMarkup(<MessageRenderer items={done} companion companionWorkingLabel="Saving memory…" />);
    expect(completed).not.toContain('Saving memory…');
    expect(completed).toContain('message.workGroupToggle');
  });

  it('updates the live work title without invalidating every row', () => {
    const messages = [msg('u', 'user', 'Remember this'), msg('c', 'tool_use', {
      toolName: 'bot_memory', toolUseId: 'c', input: { action: 'write' },
    }, { toolUseId: 'c' })];
    const items = buildMobileMessageRenderItems(messages, { isSessionStreaming: true });
    const { act } = require('react') as typeof import('react');
    const { createRoot } = require('react-dom/client') as typeof import('react-dom/client');
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const host = document.createElement('div');
    const root = createRoot(host);
    act(() => root.render(<MessageRenderer items={items} companion isSessionStreaming companionWorkingLabel="Saving memory…"
      onCopyMessageLink={() => {}} />));
    const before = viewportHarness.list.extraData;
    expect(host.innerHTML).toContain('Expand Saving memory…');
    act(() => root.render(<MessageRenderer items={items} companion isSessionStreaming companionWorkingLabel="Reading memory…"
      onCopyMessageLink={() => {}} />));
    expect(host.innerHTML).toContain('Expand Reading memory…');
    expect(host.innerHTML).not.toContain('Saving memory…');
    expect(viewportHarness.list.extraData).toBe(before);
    act(() => root.unmount());
  });
});

describe('settled Markdown body reuse', () => {
  it('parses a settled reply once across remounts and does not keep streaming text', async () => {
    const { setMobileDebugSink } = await import('@/debug/mobileDebugLog');
    const metrics = await import('@/session/mobileMarkdownRenderMetrics');
    const { clearMobileMarkdownDocumentCache } = await import('@/session/messageMarkdown');
    clearMobileMarkdownDocumentCache();
    setMobileDebugSink(() => {});
    try {
      const settled = buildMobileMessageRenderItems([msg('a', 'assistant', 'Settled **reply** body')], { isSessionStreaming: false });
      metrics.resetMobileMarkdownRenderMetrics();
      renderClient(<MessageRenderer items={settled} />);
      renderClient(<MessageRenderer items={settled} />);
      expect(metrics.getMobileMarkdownRenderMetrics()).toMatchObject({ fullParseCount: 1, cacheHitCount: 1 });
      const streaming = buildMobileMessageRenderItems([msg('b', 'assistant', 'Streaming **reply** so far', { agentMeta: { isStreaming: true } })], { isSessionStreaming: true });
      metrics.resetMobileMarkdownRenderMetrics();
      renderClient(<MessageRenderer items={streaming} isSessionStreaming />);
      renderClient(<MessageRenderer items={streaming} isSessionStreaming />);
      expect(metrics.getMobileMarkdownRenderMetrics()).toMatchObject({ fullParseCount: 2, cacheHitCount: 0 });
    } finally {
      setMobileDebugSink(undefined);
      clearMobileMarkdownDocumentCache();
    }
  });
});

describe('running work group expansion', () => {
  it('shows the latest thinking without Host lines in ordinary and companion tasks', () => {
    const messages = [msg('u', 'user', 'Check this'), ...Array.from({ length: 6 }, (_, n) =>
      msg(`thought-${n}`, 'thinking', { text: `Thinking step ${n}`, durationMs: 1 }))];
    const items = buildMobileMessageRenderItems(messages, { isSessionStreaming: true }).filter(item => item.type === 'work_group');
    for (const companion of [false, true]) {
      const html = renderToStaticMarkup(<MessageRenderer
        items={companion ? companionConversationItems(items) : items} companion={companion} isSessionStreaming />);
      expect(html).toContain('Thinking step 5');
      expect(html).not.toContain('Thinking step 0');
    }
  });
  it.each([undefined, []])('shows cached old-Host activity only when running lines are absent: %j', (lines) => {
    const setVisible = vi.fn();
    const items = buildMobileMessageRenderItems([
      msg('thought', 'thinking', { text: 'Cached thinking', durationMs: 1 }),
    ], { isSessionStreaming: true }).filter(item => item.type === 'work_group')
      .map(item => ({ ...item, deferred: { owner: {}, key: item.key, expanded: false,
        loading: false, failed: false, lines, setVisible, toggle() {}, retry() {} } }));
    const html = renderClient(<MessageRenderer items={companionConversationItems(items)} companion isSessionStreaming />);
    expect(setVisible).toHaveBeenCalledWith(false, true);
    expect(html.includes('Cached thinking')).toBe(lines === undefined);
  });
  const render = (awaitingDetails: boolean) => {
    const messages = [msg('u', 'user', 'Fix it'), msg('c', 'tool_use', {
      toolName: 'Bash', toolUseId: 'c', input: { command: 'pnpm test' },
    }, { toolUseId: 'c' })];
    const items = buildMobileMessageRenderItems(messages, { isSessionStreaming: true })
      .filter((item) => item.type === 'work_group')
      .map((item) => ({ ...item, deferred: {
        owner: {}, key: 'work-c', expanded: false, loading: awaitingDetails, failed: false, awaitingDetails,
        lines: [{ kind: 'thinking' as const, key: 'line', text: 'Checking the failing case' }],
        setVisible: vi.fn(), toggle: vi.fn(), retry: vi.fn(),
      } }));
    expect(items).toHaveLength(1);
    viewportHarness.expanded = true;
    try {
      return renderToStaticMarkup(<MessageRenderer items={items} isSessionStreaming />);
    } finally {
      viewportHarness.expanded = false;
    }
  };

  it('keeps the Host lines visible after expanding until detail rows arrive', () => {
    const waiting = render(true);
    expect(waiting).toContain('message.workLine');
    expect(waiting).toContain('Collapse ');
    expect(waiting).not.toContain('pnpm test');
    const loaded = render(false);
    expect(loaded).not.toContain('message.workLine');
    expect(loaded).toContain('pnpm test');
  });

  it('folds finished phases under one header with a rhythm bar and a headless current group', async () => {
    const { i18n } = await import('@/i18n');
    const messages = [msg('u', 'user', 'Fix the build'),
      msg('c1', 'tool_use', { toolName: 'Bash', toolUseId: 'c1', input: { command: 'pnpm build' } }, { toolUseId: 'c1' }),
      msg('r1', 'tool_result', 'Error: exit code 2', { toolUseId: 'c1' }),
      msg('a1', 'assistant', 'The build fails; checking the config.'),
      msg('c2', 'tool_use', { toolName: 'Bash', toolUseId: 'c2', input: { command: 'pnpm test' } }, { toolUseId: 'c2' })];
    const items = buildMobileMessageRenderItems(messages, { isSessionStreaming: true });
    expect(items.map((item) => item.type)).toEqual(['message', 'work_group']);
    const toggles = (html: string) => html.split('data-testid="message.workGroupToggle"').length - 1;
    const folded = renderClient(<MessageRenderer items={items} isSessionStreaming />);
    expect(toggles(folded)).toBe(1);
    expect(folded).toContain('message.workFoldTail');
    expect(folded).toContain('message.workStep.running.live');
    expect(folded.split('message.workRhythm.error').length - 1).toBe(1);
    expect(folded).not.toContain('message.workOverview');
    viewportHarness.expanded = true;
    try {
      const opened = renderClient(<MessageRenderer items={items} isSessionStreaming />);
      expect(toggles(opened)).toBe(3);
      const overview = opened.slice(opened.indexOf('message.workOverview'));
      expect(overview).toContain(i18n.t('chat.workGroup.rhythm.steps', { count: 2 }));
      expect(overview).toContain(`${i18n.t('chat.workGroup.rhythm.kind.acting')} 2`);
      expect(overview).toContain(`${i18n.t('chat.workGroup.rhythm.kind.failed')} 1`);
      expect(overview).not.toContain(i18n.t('chat.workGroup.rhythm.kind.editing'));
    } finally {
      viewportHarness.expanded = false;
    }
  });

  it('opens the current Host details when pressing a preview under a collapsed summary', async () => {
    const [{ createRoot }, memory] = await Promise.all([
      import('react-dom/client'),
      vi.importActual<typeof import('@/session/expandedBlockMemory')>('@/session/expandedBlockMemory'),
    ]);
    const setVisible = vi.fn();
    const [summary] = buildMobileMessageRenderItems([
      msg('prior', 'thinking', { text: 'Earlier thought' }),
      msg('phase', 'assistant', 'Moving on'),
      msg('current', 'thinking', { text: 'Full current thought' }),
    ], { isSessionStreaming: true });
    if (summary?.type !== 'work_group' || !summary.openTail) throw new Error('Expected a running work summary');
    const items = [{ ...summary, children: summary.children.map((child, index) =>
      child.type === 'work_group' && index === summary.children.length - 1 ? { ...child, deferred: {
        owner: {}, key: child.key, expanded: false, loading: false, failed: false,
        lines: [{ kind: 'thinking' as const, key: 'current-preview', text: 'Short Host preview' }],
        setVisible, toggle: vi.fn(), retry: vi.fn(),
      } } : child) }];
    const host = document.createElement('div');
    const root = createRoot(host);
    const expansion = vi.mocked(useFoldableExpandedState);
    expansion.mockImplementation(memory.useFoldableExpandedState);
    try {
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      act(() => root.render(<MessageRenderer items={items} isSessionStreaming />));
      expect(host.querySelectorAll('[data-testid="message.workGroupToggle"]')).toHaveLength(1);
      expect(setVisible).toHaveBeenLastCalledWith(false, true);
      const preview = host.querySelector('[data-testid="message.workFoldTail"] [data-testid="message.workLine"]');
      expect(preview?.textContent).toContain('Short Host preview');
      act(() => preview!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
      expect(setVisible).toHaveBeenLastCalledWith(true, true);
      expect(host.textContent).toContain('Full current thought');
      expect(host.querySelector('[data-testid="message.workFoldTail"]')).toBeNull();
    } finally {
      act(() => root.unmount());
      expansion.mockReset();
      memory.__test_internals.reset();
    }
  });
});

function renderClient(element: ReturnType<typeof createElement>): string {
  const { act } = require('react') as typeof import('react');
  const { createRoot } = require('react-dom/client') as typeof import('react-dom/client');
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  act(() => root.render(element));
  const html = host.innerHTML;
  act(() => root.unmount());
  return html;
}

describe('partner conversation presentation', () => {
  const result = (delegationId: string) => ({
    v: 1, role: 'delegation-result', delegationId, fromBotId: 'bot', fromBotName: 'Cindy',
    toBotId: null, toBotName: '', parentSessionId: 's', childSessionId: 'child', objective: 'Report',
    result: { runSequence: 1, status: 'completed', title: `Result ${delegationId}`, text: 'Frozen result', artifacts: [] },
  });
  const resultItems = (body = 'Final summary', turnCompleted = true) => buildMobileMessageRenderItems([
    msg('final', 'assistant', body, { agentMeta: { turnCompleted, botTaskResults: [result('one'), result('two')] } }),
  ], { isSessionStreaming: false });

  it('renders multiple real result cards after the final bubble inside the same partner reply', () => {
    const host = document.createElement('div');
    host.innerHTML = renderClient(<MessageRenderer items={resultItems()} companion companionAvatar={<i />} />);
    const reply = host.querySelector('[data-testid="companion.replyRow"]');
    const bubble = reply?.querySelector('[data-testid="message.agentBubble"]');
    const cards = reply?.querySelectorAll('[data-testid="companion.taskResult"]');
    expect(bubble).toBeTruthy();
    expect(cards).toHaveLength(2);
    expect(cards?.[0].textContent).toContain('Result one');
    expect(cards?.[1].textContent).toContain('Result two');
    for (const card of cards!) {
      expect(bubble!.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(card.parentElement).toBe(bubble!.parentElement);
    }
  });

  it('keeps result attachments out of ordinary tasks, unfinished prose and empty replies', () => {
    const cases = [
      <MessageRenderer items={resultItems()} />,
      <MessageRenderer items={resultItems('Progress', false)} companion />,
      <MessageRenderer items={resultItems('')} companion />,
    ];
    for (const element of cases) expect(renderClient(element)).not.toContain('companion.taskResult');
  });

  it('shares one portrait between the process and final reply, including expanded details', () => {
    const items = companionConversationItems(buildMobileMessageRenderItems([
      msg('u', 'user', 'Check it'),
      msg('p', 'assistant', 'Checking the details', { agentMeta: { assistantPhase: 'commentary' } }),
      msg('t', 'tool_use', { toolName: 'Bash', toolUseId: 't', input: { command: 'pwd' } }, { toolUseId: 't' }),
      msg('f', 'assistant', 'Here is the result', { agentMeta: { assistantPhase: 'final_answer' } }),
    ], { isSessionStreaming: false }));
    viewportHarness.expanded = true;
    try {
      const html = renderClient(<MessageRenderer items={items} companion companionAvatar={<i data-testid="partner-portrait" />} />);
      expect(html.match(/message\.agentBubble/g)).toHaveLength(2);
      expect(html).toContain('message.toolRow');
      expect(html.match(/companion\.replyRow/g)).toHaveLength(1);
      expect(html.match(/companion\.processRow/g)).toHaveLength(1);
      expect(html.match(/partner-portrait/g)).toHaveLength(1);
    } finally {
      viewportHarness.expanded = false;
    }
  });

  it.each([true, false])('retains one portrait for each subsequent turn (user boundary=%s)', userBoundary => {
    const items = companionConversationItems(buildMobileMessageRenderItems([
      msg('u', 'user', 'First request'),
      msg('t1', 'tool_use', { toolName: 'Bash', toolUseId: 't1', input: { command: 'pwd' } }, { toolUseId: 't1' }),
      msg('f1', 'assistant', 'First result', { agentMeta: { assistantPhase: 'final_answer', turnCompleted: true } }),
      ...(userBoundary ? [msg('u2', 'user', 'Second request')] : []),
      msg('t2', 'tool_use', { toolName: 'Bash', toolUseId: 't2', input: { command: 'pwd' } }, { toolUseId: 't2' }),
      msg('f2', 'assistant', 'Second result', { agentMeta: { assistantPhase: 'final_answer', turnCompleted: true } }),
      msg('u3', 'user', 'A quick question'),
      msg('f3', 'assistant', 'Direct result', { agentMeta: { assistantPhase: 'final_answer', turnCompleted: true } }),
    ], { isSessionStreaming: false }));
    const host = document.createElement('div');
    host.innerHTML = renderClient(<MessageRenderer items={items} companion companionAvatar={<i data-testid="partner-portrait" />} />);
    expect(host.querySelectorAll('[data-testid="partner-portrait"]')).toHaveLength(3);
    expect([...host.querySelectorAll('[data-testid="companion.replyRow"]')].map(row =>
      row.querySelectorAll('[data-testid="partner-portrait"]').length)).toEqual([0, 0, 1]);
  });

  it('keeps the main partner portrait out of expanded subagent work', () => {
    const items = companionConversationItems(buildMobileMessageRenderItems([
      msg('u', 'user', 'Research it'),
      msg('agent', 'tool_use', { toolName: 'Agent', toolUseId: 'agent', input: { description: 'Research' } }, { toolUseId: 'agent' }),
      msg('tool', 'tool_use', { toolName: 'Bash', toolUseId: 'tool', input: { command: 'pwd' } }, { toolUseId: 'tool', agentMeta: { parentUuid: 'agent' } }),
      msg('tool-result', 'tool_result', '/repo', { toolUseId: 'tool', agentMeta: { parentUuid: 'agent' } }),
      msg('child-answer', 'assistant', 'Child research complete', { agentMeta: { parentUuid: 'agent', assistantPhase: 'final_answer' } }),
      msg('agent-result', 'tool_result', 'Research summary', { toolUseId: 'agent' }),
      msg('answer', 'assistant', 'Main partner answer', { agentMeta: { assistantPhase: 'final_answer' } }),
    ], { isSessionStreaming: false }));
    viewportHarness.expanded = true;
    try {
      const html = renderClient(<MessageRenderer items={items} companion companionAvatar={<i data-testid="partner-portrait" />} />);
      const host = document.createElement('div');
      host.innerHTML = html;
      expect(host.querySelector('[data-testid="message.subagentToggle"]')).toBeTruthy();
      expect(host.querySelector('[data-testid="message.toolRow"]')).toBeTruthy();
      expect(host.textContent).toContain('Research summary');
      expect(host.querySelectorAll('[data-testid="companion.processRow"]')).toHaveLength(0);
      expect(host.querySelectorAll('[data-testid="partner-portrait"]')).toHaveLength(1);
    } finally {
      viewportHarness.expanded = false;
    }
  });

  it.each([true, false])('places the five-minute reply stamp before its process (streaming=%s)', streaming => {
    const items = companionProcessItems(buildMobileMessageRenderItems([
      msg('ask', 'user', 'Check it', { createdAt: '2026-01-01T09:00:00Z' }),
      msg('work', 'tool_use', { toolName: 'Read', toolUseId: 'work', input: {} }, {
        toolUseId: 'work', createdAt: '2026-01-01T09:04:59Z',
      }),
      msg('answer', 'assistant', 'Here is the result', {
        createdAt: '2026-01-01T09:05:00Z', agentMeta: { assistantPhase: 'final_answer', turnCompleted: !streaming, isStreaming: streaming },
      }),
    ], { isSessionStreaming: streaming }), streaming);
    const html = renderClient(<MessageRenderer items={items} companion isSessionStreaming={streaming} companionAvatar={<i />} />);
    const host = document.createElement('div');
    host.innerHTML = html;
    const stamps = host.querySelectorAll('[data-testid="companion.timeGroup"]');
    const process = host.querySelector('[data-testid="companion.processRow"]')!;
    const reply = host.querySelector('[data-testid="companion.replyRow"]')!;
    expect(stamps).toHaveLength(2);
    expect(stamps[1]?.textContent).toMatch(/:05/);
    expect(process).toBeTruthy();
    expect(reply).toBeTruthy();
    expect(stamps[1]!.compareDocumentPosition(process) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(process.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('hangs replies from the partner portrait and stamps five-minute groups like Desktop', () => {
    const messages = [
      msg('u1', 'user', 'Hi', { createdAt: '2026-01-01T09:00:00Z' }),
      msg('a1', 'assistant', 'Hello', { createdAt: '2026-01-01T09:01:00Z' }),
      msg('u2', 'user', 'Later', { createdAt: '2026-01-01T09:10:00Z' }),
    ];
    const items = buildMobileMessageRenderItems(messages, { isSessionStreaming: false });
    const portrait = <i data-testid="partner-portrait" />;
    const html = renderClient(<MessageRenderer items={items} companion companionAvatar={portrait} />);
    expect(html.match(/companion\.timeGroup/g)).toHaveLength(2);
    expect(html.match(/companion\.replyRow/g)).toHaveLength(1);
    expect(html.match(/partner-portrait/g)).toHaveLength(1);
    const ordinary = renderClient(<MessageRenderer items={items} companionAvatar={portrait} />);
    expect(ordinary).not.toContain('companion.timeGroup');
    expect(ordinary).not.toContain('companion.replyRow');
  });
});

it.each([
  ['a later reply to the same message moves the reply target', (messages: RemoteMessage[]) => [...messages,
    msg('a2', 'assistant', 'Also', { createdAt: '2026-01-01T09:02:00Z', agentMeta: { replyToClientId: 'u1' } })]],
  ['a corrected earlier time regroups the following rows', (messages: RemoteMessage[]) => [
    msg('u1', 'user', 'Hi', { createdAt: '2026-01-01T08:00:00Z' }), ...messages.slice(1)]],
])('refreshes kept companion rows when %s', async (_name, change) => {
  const { createRoot } = await import('react-dom/client');
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const messages = [
    msg('u1', 'user', 'Hi', { createdAt: '2026-01-01T09:00:00Z' }),
    msg('a1', 'assistant', 'Hello', { createdAt: '2026-01-01T09:01:00Z', agentMeta: { replyToClientId: 'u1' } }),
  ];
  const quote = { names: { owner: 'Me', companion: 'Cindy' }, showReplyTargets: true, onQuote: vi.fn(), onLocate: vi.fn() };
  const view = (rows: RemoteMessage[]) => <MessageRenderer
    items={buildMobileMessageRenderItems(rows, { isSessionStreaming: false })} companion companionQuote={quote} />;
  const root = createRoot(document.createElement('div'));
  act(() => root.render(view(messages)));
  const before = viewportHarness.list.extraData;
  act(() => root.render(view(change(messages))));
  expect(viewportHarness.list.extraData).not.toBe(before);
  act(() => root.unmount());
});

it('copies a kept row with the attachment prefix of the current UI language', async () => {
  const [{ createRoot }, { i18n }, { copyMessageText }] = await Promise.all([
    import('react-dom/client'), import('@/i18n'), import('@/session/messageActions')]);
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.mocked(copyMessageText).mockResolvedValue('copied' as never);
  const previous = i18n.language;
  const host = document.createElement('div');
  const root = createRoot(host);
  const items = buildMobileMessageRenderItems([msg('u', 'user', JSON.stringify({
    text: 'Look', files: [{ name: 'sample.txt', path: '/tmp/sample.txt' }] }))], { isSessionStreaming: false });
  const copy = async () => {
    const labels = ['copyStateCopy', 'copyStateCopied', 'copyStateFailed'].map((key) => i18n.t(`message.renderer.${key}`));
    const button = [...host.querySelectorAll('[aria-label]')].find((node) => labels.includes(node.getAttribute('aria-label') ?? ''));
    expect(button).toBeTruthy();
    await act(async () => { button!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    return vi.mocked(copyMessageText).mock.calls.at(-1)?.[0];
  };
  try {
    await act(async () => { await i18n.changeLanguage('en'); });
    act(() => root.render(<MessageRenderer items={items} />));
    expect(await copy()).toContain('Attachments: sample.txt');
    await act(async () => { await i18n.changeLanguage('de'); });
    expect(await copy()).toContain('Anhänge: sample.txt');
  } finally {
    act(() => root.unmount());
    await i18n.changeLanguage(previous);
    vi.mocked(copyMessageText).mockReset();
  }
});

it.each([
  'before mount', 'after mount', 'empty', 'read failed', 'user drag', 'follow latest', 'newer tail', 'message link',
  'task switch', 'account switch', 'cleared', 'preloaded', 'row arrives later', 'late row after drag',
  'same task new account', 'same task new device', 'leave before positioning',
] as const)('restores a persisted reading bookmark only for the eligible viewport (%s)', async (scenario) => {
  const { createRoot } = await import('react-dom/client');
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.createElement('div'));
  const items = buildMobileMessageRenderItems([msg('earlier', 'user', 'Earlier'), msg('latest', 'assistant', 'Latest')]);
  const withoutAnchor = buildMobileMessageRenderItems([msg('other', 'user', 'Other'), msg('latest', 'assistant', 'Latest')]);
  const lateRow = scenario === 'row arrives later' || scenario === 'late row after drag';
  const account = 'cold-bookmark-reader';
  const device = 'cold-bookmark-device';
  const session = 'cold-bookmark-task';
  let persisted: string | null = null;
  let resolveRead!: (value: string | null) => void;
  let rejectRead!: (error: Error) => void;
  const read = new Promise<string | null>((resolve, reject) => { resolveRead = resolve; rejectRead = reject; });
  installMessageReadingPositionStorage({
    getItem: () => read,
    setItem: async (_key, value) => { persisted = value; },
    removeItem: async () => {},
    getAllKeys: async () => [],
  });
  const leaveBeforePositioning = scenario === 'leave before positioning';
  let visibleRows = leaveBeforePositioning ? [] : lateRow ? withoutAnchor : items;
  let tailFresh = true;
  let activeDevice = device;
  const render = (active = true, task = session, followLatestRequestKey?: number) => act(async () => {
    root.render(<MessageHistoryActive.Provider value={active}>
      <MessageRenderer items={visibleRows} remoteDeviceId={activeDevice} scrollResetKey={task}
        followLatestRequestKey={followLatestRequestKey}
        focusedItemKey={scenario === 'message link' ? items[1].key : undefined}
        readingTailFresh={tailFresh}
        readingTail={{ clientId: scenario === 'newer tail' || leaveBeforePositioning ? 'new-tail' : 'latest' }} />
    </MessageHistoryActive.Provider>);
  });
  setMobileAuthOwner(account);
  messageReadingPosition(device, session).write({
    anchor: { key: items[0].key, viewportOffset: 12 }, atEnd: false, readingTail: { clientId: 'latest' },
  });
  await flushMessageReadingPositions();
  setMobileAuthOwner(null);
  setMobileAuthOwner(account);
  const hydration = hydrateMessageReadingPositions();
  const finishRead = () => act(async () => {
    if (scenario === 'read failed') rejectRead(new Error('storage unavailable'));
    else resolveRead(scenario === 'empty' ? null : persisted);
    await hydration;
  });
  viewportHarness.scrollToIndex.mockClear();
  viewportHarness.scrollToEnd.mockClear();
  try {
    if (scenario === 'before mount') await finishRead();
    await render(scenario !== 'preloaded');
    if (leaveBeforePositioning) {
      expect(viewportHarness.scrollToEnd).not.toHaveBeenCalled();
      visibleRows = withoutAnchor;
      tailFresh = false;
      await render();
      await finishRead();
      expect(viewportHarness.scrollToIndex).not.toHaveBeenCalled();
      await render(true, 'another-task');
      expect(messageReadingPosition(device, session).read()?.readingTail?.clientId).toBe('latest');
      return;
    }
    if (scenario !== 'before mount') {
      if (scenario === 'message link') {
        expect(viewportHarness.scrollToEnd).not.toHaveBeenCalled();
        expect(viewportHarness.scrollToIndex).toHaveBeenCalledExactlyOnceWith({ animated: false, index: 1, viewOffset: 16, viewPosition: 0 });
        viewportHarness.scrollToIndex.mockClear();
      } else {
        expect(viewportHarness.scrollToEnd).toHaveBeenCalled();
        expect(viewportHarness.scrollToIndex).not.toHaveBeenCalled();
      }
      if (scenario === 'user drag') await act(async () => viewportHarness.list.onScrollBeginDrag({
        nativeEvent: { contentSize: { height: 1600 }, layoutMeasurement: { height: 400 }, contentOffset: { y: 100 } },
      }));
      if (scenario === 'task switch') await render(true, 'another-task');
      if (scenario === 'follow latest') await render(true, session, 1);
      if (scenario === 'account switch') await act(async () => setMobileAuthOwner('another-reader'));
      if (scenario === 'cleared') clearMessageReadingPositions(device, session);
      if (scenario === 'same task new account' || scenario === 'same task new device') {
        if (scenario === 'same task new account') {
          await act(async () => setMobileAuthOwner('another-reader'));
          viewportHarness.accountGeneration += 1;
        } else {
          activeDevice = 'another-device';
        }
        messageReadingPosition(activeDevice, session).write({ anchor: { key: items[0].key, viewportOffset: 40 }, atEnd: false });
        await render();
        expect(viewportHarness.scrollToIndex).toHaveBeenCalledExactlyOnceWith({
          animated: false, index: 0, viewPosition: 0, viewOffset: 40,
        });
        viewportHarness.scrollToIndex.mockClear();
      }
      await finishRead();
      if (scenario === 'after mount') expect(viewportHarness.scrollToIndex).toHaveBeenCalledTimes(1);
      if (scenario === 'preloaded') {
        expect(viewportHarness.scrollToIndex).not.toHaveBeenCalled();
        await render();
      }
      if (lateRow) {
        expect(viewportHarness.scrollToIndex).not.toHaveBeenCalled();
        if (scenario === 'late row after drag') await act(async () => viewportHarness.list.onScrollBeginDrag({
          nativeEvent: { contentSize: { height: 1600 }, layoutMeasurement: { height: 400 }, contentOffset: { y: 100 } },
        }));
        visibleRows = items;
        await render();
      }
    }
    if (scenario !== 'task switch') await render();
    const restores = ['before mount', 'after mount', 'preloaded', 'row arrives later'].includes(scenario);
    expect(viewportHarness.scrollToIndex).toHaveBeenCalledTimes(restores ? 1 : 0);
    if (restores) expect(viewportHarness.scrollToIndex).toHaveBeenCalledWith({
      animated: false, index: 0, viewPosition: 0, viewOffset: 12,
    });
  } finally {
    act(() => root.unmount());
    resolveRead(null);
    await hydration;
    viewportHarness.accountGeneration = 1;
    installMessageReadingPositionStorage(undefined);
    setMobileAuthOwner(null);
    clearMessageReadingPositions();
  }
});

it.each([false, true])('restores the nearest saved reading row present after reopening (primary present=%s)', async (primaryPresent) => {
  const { createRoot } = await import('react-dom/client');
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.createElement('div'));
  const device = 'fallback-bookmark-device';
  const task = 'fallback-bookmark-task';
  const account = 'fallback-bookmark-reader';
  const first = msg('primary', 'user', 'The saved starting row');
  const neighbor = msg('neighbor', 'assistant', 'Adjacent message');
  const latest = msg('latest', 'user', 'Most recent message');
  const allRows = buildMobileMessageRenderItems([first, neighbor, latest]);
  const visibleRows = primaryPresent ? allRows : allRows.slice(1);
  let value: string | null = null;
  installMessageReadingPositionStorage({
    getItem: async () => value,
    setItem: async (_key, next) => { value = next; },
    removeItem: async () => { value = null; },
    getAllKeys: async () => [],
  });
  setMobileAuthOwner(account);
  clearMessageReadingPositions();
  messageReadingPosition(device, task).write({
    anchor: {
      key: allRows[0].key, viewportOffset: -32,
      fallbacks: [
        { key: 'also-absent', viewportOffset: 8 },
        { key: allRows[1].key, viewportOffset: 24 },
        { key: allRows[2].key, viewportOffset: 90 },
      ],
    },
    atEnd: false,
    readingTail: { clientId: latest.clientId },
  });
  viewportHarness.scrollToIndex.mockClear();
  viewportHarness.scrollToEnd.mockClear();
  try {
    await flushMessageReadingPositions();
    setMobileAuthOwner(null);
    setMobileAuthOwner(account);
    await hydrateMessageReadingPositions();
    await act(async () => root.render(<MessageRenderer items={visibleRows}
      remoteDeviceId={device} scrollResetKey={task}
      readingTail={{ clientId: latest.clientId }} readingTailFresh />));
    expect(viewportHarness.scrollToIndex).toHaveBeenCalledExactlyOnceWith({
      index: 0, animated: false, viewPosition: 0, viewOffset: primaryPresent ? -32 : 24,
    });
    expect(viewportHarness.scrollToEnd).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    installMessageReadingPositionStorage(undefined);
    setMobileAuthOwner(null);
    clearMessageReadingPositions();
    viewportHarness.scrollToIndex.mockClear();
    viewportHarness.scrollToEnd.mockClear();
  }
});

it.each([
  'newer', 'unchanged', 'focused', 'before leaving', 'switch task', 'switch device', 'cached entry', 'user took over',
  'native scroll', 'layout scroll', 'initial seek', 'raw refocus',
] as const)('rechecks a retained bookmark on activation (%s)', async (outcome) => {
  const { createRoot } = await import('react-dom/client');
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.createElement('div'));
  const dev = 'bookmark-test-device';
  const session = `retained-${outcome}`;
  const old = msg('old', 'user', 'Earlier');
  const next = msg('new', 'assistant', 'Latest');
  const items = buildMobileMessageRenderItems([old]);
  const render = (active: boolean, messages = items, focusedItemKey?: string,
    readingTailFresh: boolean | (() => boolean) = true, task = session, device = dev) => act(async () => {
    root.render(<MessageHistoryActive.Provider value={active}>
      <MessageHistoryPositioning.Provider value={active}>
        <MessageRenderer items={messages} remoteDeviceId={device} scrollResetKey={task} focusedItemKey={focusedItemKey}
          readingTail={{ clientId: messages === items ? old.clientId : next.clientId }} readingTailFresh={readingTailFresh} />
      </MessageHistoryPositioning.Provider>
    </MessageHistoryActive.Provider>);
  });
  const bookmark = messageReadingPosition(dev, session);
  bookmark.write({ anchor: { key: items[0].key, viewportOffset: 12 }, atEnd: false, readingTail: { clientId: old.clientId } });
  try {
    const latest = buildMobileMessageRenderItems([old, next]);
    const nativeScroll = outcome === 'native scroll' || outcome === 'layout scroll' || outcome === 'initial seek';
    const cachedEntry = outcome === 'cached entry' || outcome === 'user took over' || nativeScroll;
    const rawRefocus = outcome === 'raw refocus';
    let detailGeneration = 1;
    const firstVisitFresh = () => detailGeneration === 1;
    if (nativeScroll) vi.useFakeTimers();
    await render(true, items, undefined, rawRefocus ? firstVisitFresh : !cachedEntry);
    if (outcome === 'switch task' || outcome === 'switch device') {
      await render(true, latest);
      await render(true, items, undefined, true,
        outcome === 'switch task' ? 'another-task' : session,
        outcome === 'switch device' ? 'another-device' : dev);
      expect(bookmark.read()?.readingTail?.clientId).toBe(next.clientId);
      viewportHarness.scrollToEnd.mockClear();
      await render(true, latest);
      expect(viewportHarness.scrollToEnd).not.toHaveBeenCalled();
      return;
    }
    if (outcome === 'before leaving') await render(true, latest);
    if (!cachedEntry) await render(false);
    if (outcome === 'user took over') await act(async () => viewportHarness.list.onScrollBeginDrag({
      nativeEvent: { contentSize: { height: 1600 }, layoutMeasurement: { height: 400 }, contentOffset: { y: 100 } },
    }));
    if (nativeScroll) {
      const scroll = (y: number, height = 1600) => viewportHarness.list.onScroll({
        nativeEvent: { contentSize: { height }, layoutMeasurement: { height: 400 }, contentOffset: { y } },
      });
      await act(async () => scroll(250));
      if (outcome !== 'initial seek') await act(async () => vi.advanceTimersByTime(1100));
      if (outcome === 'layout scroll') await act(async () => viewportHarness.list.onContentSizeChange(400, 1500));
      await act(async () => scroll(150, outcome === 'layout scroll' ? 1500 : 1600));
    }
    viewportHarness.scrollToEnd.mockClear();
    if (cachedEntry) {
      await render(true, latest, undefined, false);
      expect(viewportHarness.scrollToEnd).not.toHaveBeenCalled();
    }
    if (rawRefocus) {
      detailGeneration += 1;
      await render(true, items, undefined, firstVisitFresh);
      expect(viewportHarness.scrollToEnd).not.toHaveBeenCalled();
      expect(bookmark.read()?.atEnd).toBe(false);
    }
    await render(true, outcome === 'unchanged' ? items : latest, outcome === 'focused' ? items[0].key : undefined);
    const advanced = rawRefocus || outcome === 'newer' || outcome === 'cached entry'
      || outcome === 'layout scroll' || outcome === 'initial seek';
    expect(viewportHarness.scrollToEnd).toHaveBeenCalledTimes(advanced ? 1 : 0);
    expect(bookmark.read()?.atEnd).toBe(advanced);
    if (outcome === 'before leaving') expect(bookmark.read()?.readingTail?.clientId).toBe(next.clientId);
    if (outcome === 'unchanged') {
      await render(true, latest);
      expect(viewportHarness.scrollToEnd).not.toHaveBeenCalled();
    }
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    clearMessageReadingPositions(dev, session);
    viewportHarness.scrollToEnd.mockClear();
  }
});

const requestedTasks = [{ agent: 'worker', task: 'alpha-body', title: 'ALPHA' }, { agent: 'worker', task: 'beta-body', title: 'BETA' }];
type RequestCountCase = {
  input?: unknown; toolName?: string; provider?: 'pi' | 'claude-code' | 'codex' | 'acp' | null;
  content?: Record<string, unknown>; agentMeta?: Record<string, unknown>; streaming?: boolean;
  sessionAgentKind?: 'cc' | 'codex' | 'pi' | 'acp';
};

async function subagentCardText({ input = { tasks: requestedTasks }, toolName = 'subagent', provider = 'pi', content, agentMeta, streaming = true, sessionAgentKind }: RequestCountCase) {
  const { i18n } = await import('@/i18n');
  const previous = i18n.language;
  await i18n.changeLanguage('zh-CN');
  viewportHarness.expanded = true;
  try {
    const updates = provider ? new Map([['x', { provider, taskId: 'x', parentToolUseId: 'x', status: 'running' as const,
      title: 'ALPHA · BETA', description: '2 delegated tasks' }]]) : undefined;
    const rows = [msg('u', 'user', 'go'),
      msg('c', 'tool_use', { toolName, input, toolUseId: 'x', ...content }, { toolUseId: 'x', agentMeta: agentMeta ?? null }),
      ...(streaming ? [] : [msg('r', 'tool_result', 'done', { toolUseId: 'x' })])];
    const items = buildMobileMessageRenderItems(rows, { isSessionStreaming: streaming }, updates);
    const host = document.createElement('div');
    const { createRoot } = await import('react-dom/client');
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const root = createRoot(host);
    await act(async () => root.render(<MessageRenderer items={items} isSessionStreaming={streaming} sessionAgentKind={sessionAgentKind} />));
    expect(host.querySelector('[data-testid="message.agentTaskToggle"], [data-testid="message.subagentToggle"]')).not.toBeNull();
    const text = host.textContent!;
    act(() => root.unmount());
    return text;
  } finally {
    viewportHarness.expanded = false;
    await i18n.changeLanguage(previous);
  }
}

describe('Pi subagent requested task count', () => {
  it.each<[string, RequestCountCase]>([
    ['live', {}],
    ['retained history', { streaming: false }],
    ['explicit run action', { input: { action: 'run', tasks: requestedTasks } }],
    ['ignored top-level task', { input: { agent: 'worker', task: 'top-body', tasks: requestedTasks } }],
  ])('adds the count without replacing title or description: %s', async (_name, options) => {
    const text = await subagentCardText(options);
    expect(text).toContain('请求 2 项');
    expect(text).toContain('ALPHA · BETA');
    expect(text).toContain('2 delegated tasks');
  });

  it('adds the count to reloaded Pi history without live updates', async () => {
    const text = await subagentCardText({ provider: null, streaming: false, sessionAgentKind: 'pi' });
    expect(text).toContain('请求 2 项');
  });

  it('updates a mounted historical Pi card when the session agent kind arrives late or changes', async () => {
    const { i18n } = await import('@/i18n');
    const previous = i18n.language;
    await i18n.changeLanguage('zh-CN');
    viewportHarness.expanded = true;
    viewportHarness.memoizedCells = true;
    const { createRoot } = await import('react-dom/client');
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      const items = buildMobileMessageRenderItems([
        msg('u', 'user', 'go'),
        msg('c', 'tool_use', { toolName: 'subagent', input: { tasks: requestedTasks }, toolUseId: 'x' }, { toolUseId: 'x' }),
        msg('r', 'tool_result', 'done', { toolUseId: 'x' }),
      ], { isSessionStreaming: false });
      await act(async () => root.render(<MessageRenderer items={items} isSessionStreaming={false} />));
      expect(host.textContent).not.toMatch(/请求 \d+ 项/);
      await act(async () => root.render(<MessageRenderer items={items} isSessionStreaming={false} sessionAgentKind="pi" />));
      expect(host.textContent).toContain('请求 2 项');
      await act(async () => root.render(<MessageRenderer items={items} isSessionStreaming={false} sessionAgentKind="codex" />));
      expect(host.textContent).not.toMatch(/请求 \d+ 项/);
    } finally {
      act(() => root.unmount());
      viewportHarness.expanded = false;
      viewportHarness.memoizedCells = false;
      await i18n.changeLanguage(previous);
    }
  });

  it.each<[string, RequestCountCase]>([
    ['no live provider', { provider: null, streaming: false }],
    ['a Codex session without live updates', { provider: null, streaming: false, sessionAgentKind: 'codex' }],
    ['an ACP session without live updates', { provider: null, streaming: false, sessionAgentKind: 'acp' }],
    ['a Claude session without live updates', { provider: null, streaming: false, sessionAgentKind: 'cc' }],
    ['a live Codex update in a Pi session', { provider: 'codex', sessionAgentKind: 'pi' }],
    ['claude provider', { provider: 'claude-code' }],
    ['codex provider', { provider: 'codex' }],
    ['acp provider', { provider: 'acp' }],
    ['native tool', { toolName: 'dynamic:subagent' }],
    ['unrenamed runtime tool without a paired card', { toolName: 'cindy_subagent' }],
    ['other tool', { toolName: 'Agent' }],
    ['ACP signature', { content: { acpKind: 'other' } }],
    ['MCP signature', { content: { mcpToolName: 'subagent' } }],
    ['other action', { input: { action: 'wait', tasks: requestedTasks } }],
    ['single task', { input: { agent: 'worker', task: 'alpha-body' } }],
    ['one listed task', { input: { agent: 'worker', task: 'top-body', tasks: requestedTasks.slice(0, 1) } }],
    ['placeholder tasks', { input: { tasks: '[remote content truncated: payload too large]' } }],
    ['incomplete entry', { input: { tasks: [requestedTasks[0], { agent: 'worker' }] } }],
    ['placeholder entry', { input: { tasks: [requestedTasks[0], '[device-link truncated]'] } }],
    ['truncated push', { content: { __deviceLinkTruncated: true } }],
    ['truncated input', { input: { tasks: requestedTasks, __deviceLinkTruncated: true } }],
    ['truncated entry', { input: { tasks: [requestedTasks[0], { ...requestedTasks[1], __deviceLinkTruncated: true }] } }],
    ['truncated history', { agentMeta: { remoteContentTruncated: true } }],
  ])('shows no count for an uncertain source: %s', async (_name, options) => {
    expect(await subagentCardText(options)).not.toMatch(/请求 \d+ 项/);
  });
});

describe('Pi subagent requested task count limit', () => {
  const listed = (count: number) => ({ tasks: Array.from({ length: count }, (_, index) => (
    { agent: 'worker', task: `body-${index}` })) });

  it('shows the count at the per-call limit of 8', async () => {
    expect(await subagentCardText({ input: listed(8) })).toContain('请求 8 项');
  });

  it.each([9, 80])('shows no count for %i tasks', async (count) => {
    expect(await subagentCardText({ input: listed(count) })).not.toMatch(/请求 \d+ 项/);
  });
});

describe('companion native read position', () => {
  it.each([
    ['ios', false, false],
    ['ios', true, false],
    ['android', false, true],
    ['android', true, false],
  ] as const)('tracks row visibility on %s with companion=%s when expected', async (os, companion, tracked) => {
    const { Platform } = await import('react-native');
    const previous = Platform.OS;
    try {
      Object.assign(Platform, { OS: os });
      const items = buildMobileMessageRenderItems([msg('a', 'assistant', 'Task reply')], { isSessionStreaming: false });
      renderClient(<MessageRenderer items={items} companion={companion} />);
      const observers = viewportHarness.list.viewabilityConfigCallbackPairs ?? [];
      expect(observers.some((pair: { viewabilityConfig: { id: string } }) =>
        pair.viewabilityConfig.id === 'table-body-viewport')).toBe(tracked);
    } finally {
      Object.assign(Platform, { OS: previous });
    }
  });

  it('leaves ordinary task lists without the companion viewability observer', () => {
    const acknowledge = vi.fn();
    const items = buildMobileMessageRenderItems([msg('a', 'assistant', 'Task reply')], { isSessionStreaming: false });
    renderClient(<MessageRenderer items={items} onCompanionReadThrough={acknowledge} />);
    expect(viewportHarness.list.onViewableItemsChanged).toBeTypeOf('function');
    viewportHarness.list.onViewableItemsChanged({ viewableItems: items.map(item => ({
      item, key: item.key, isViewable: true,
    })) });
    expect(acknowledge).not.toHaveBeenCalled();
  });

  it('keeps unseen replies unread until reveal, measured tail and row visibility agree', async () => {
    const { createRoot } = await import('react-dom/client');
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    vi.useFakeTimers();
    const root = createRoot(document.createElement('div'));
    const acknowledge = vi.fn();
    let active = true;
    const isActive = () => active;
    const messages = [msg('a1', 'assistant', 'First reply', { agentMeta: { turnCompleted: true } }),
      msg('a2', 'assistant', 'Latest reply', { agentMeta: { turnCompleted: true }, createdAt: '2026-01-01T00:01:00Z' })];
    const items = companionConversationItems(buildMobileMessageRenderItems(messages, { isSessionStreaming: false }));
    const visible = (rows = items) => viewportHarness.list.onViewableItemsChanged({ viewableItems: rows.map((item, index) => ({
      item, key: item.key, index, containerId: index, isViewable: true,
    })), changed: [], start: 0, end: rows.length, startBuffered: 0, endBuffered: rows.length });
    const scroll = (offsetY: number) => viewportHarness.list.onScroll({ nativeEvent: {
      contentSize: { height: 2000 }, layoutMeasurement: { height: 500 }, contentOffset: { y: offsetY },
    } });
    try {
      await act(async () => root.render(<MessageRenderer items={items} companion onCompanionReadThrough={acknowledge} isReadingPositionActive={isActive} />));
      await act(async () => { await vi.advanceTimersByTimeAsync(32); });
      expect(acknowledge).not.toHaveBeenCalled();
      await act(async () => { visible(); scroll(0); });
      expect(acknowledge).not.toHaveBeenCalled();
      const first = items.filter(item => item.type === 'message' && item.message.source.clientId === 'a1');
      expect(first).toHaveLength(1);
      await act(async () => visible(first));
      await act(async () => { viewportHarness.finishReveal?.({ finished: true }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(32); });
      expect(acknowledge).not.toHaveBeenCalled();
      await act(async () => { visible(first); scroll(1500); });
      expect(acknowledge).toHaveBeenLastCalledWith(Date.parse(messages[0].createdAt));
      acknowledge.mockClear();
      active = false;
      await act(async () => visible());
      expect(acknowledge).not.toHaveBeenCalled();
      active = true;
      const rendersBeforeVisibility = viewportHarness.renders;
      await act(async () => visible());
      expect(acknowledge).toHaveBeenLastCalledWith(Date.parse(messages[1].createdAt));
      expect(viewportHarness.renders).toBe(rendersBeforeVisibility);
      acknowledge.mockClear();
      await act(async () => root.render(<MessageRenderer items={items} companion scrollResetKey="another-chat"
        onCompanionReadThrough={acknowledge} isReadingPositionActive={isActive} />));
      await act(async () => { await vi.advanceTimersByTimeAsync(32); });
      expect(acknowledge).not.toHaveBeenCalled();
      await act(async () => {
        visible();
        viewportHarness.list.onLayout({ nativeEvent: { layout: { height: 500 } } });
        viewportHarness.list.onContentSizeChange(400, 300);
      });
      expect(acknowledge).not.toHaveBeenCalled();
      await act(async () => { viewportHarness.finishReveal?.({ finished: true }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(32); });
      expect(acknowledge).toHaveBeenLastCalledWith(Date.parse(messages[1].createdAt));
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
    }
  });

  it('counts both replies that were on screen when the chat was revealed', async () => {
    const { createRoot } = await import('react-dom/client');
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    vi.useFakeTimers();
    const root = createRoot(document.createElement('div'));
    const acknowledge = vi.fn();
    const messages = [msg('a1', 'assistant', 'Unfinished reply'),
      msg('a2', 'assistant', 'Latest reply', { agentMeta: { turnCompleted: true }, createdAt: '2026-01-01T00:01:00Z' })];
    const items = companionConversationItems(buildMobileMessageRenderItems(messages, { isSessionStreaming: false }));
    const visible = (rows: typeof items) => viewportHarness.list.onViewableItemsChanged({ viewableItems: rows.map((item, index) => ({
      item, key: item.key, index, containerId: index, isViewable: true,
    })), changed: [], start: 0, end: rows.length, startBuffered: 0, endBuffered: rows.length });
    const scroll = (offsetY: number) => viewportHarness.list.onScroll({ nativeEvent: {
      contentSize: { height: 2000 }, layoutMeasurement: { height: 500 }, contentOffset: { y: offsetY },
    } });
    try {
      await act(async () => root.render(<MessageRenderer items={items} companion onCompanionReadThrough={acknowledge} />));
      await act(async () => { await vi.advanceTimersByTimeAsync(32); });
      await act(async () => { visible(items); scroll(0); });
      await act(async () => { viewportHarness.finishReveal?.({ finished: true }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(32); });
      expect(acknowledge).not.toHaveBeenCalled();
      await act(async () => { visible(items.filter(item => item.type === 'message' && item.message.source.clientId === 'a1')); scroll(1500); });
      const latest = Date.parse(messages[1].createdAt);
      expect(acknowledge).toHaveBeenLastCalledWith(latest);
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
    }
  });

  it('does not remember a reply that arrived while the topic list covered the chat', async () => {
    const { createRoot } = await import('react-dom/client');
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    vi.useFakeTimers();
    const root = createRoot(document.createElement('div'));
    const acknowledge = vi.fn();
    const messages = [msg('a1', 'assistant', 'Shown reply', { agentMeta: { turnCompleted: true } }),
      msg('a2', 'assistant', 'Arrived under the list', { agentMeta: { turnCompleted: true }, createdAt: '2026-01-01T00:01:00Z' })];
    const items = companionConversationItems(buildMobileMessageRenderItems(messages, { isSessionStreaming: false }));
    const visible = (clientId: string) => viewportHarness.list.onViewableItemsChanged({ viewableItems: items
      .filter(item => item.type === 'message' && item.message.source.clientId === clientId)
      .map((item, index) => ({ item, key: item.key, index, containerId: index, isViewable: true })), changed: [], start: 0, end: 1, startBuffered: 0, endBuffered: 1 });
    const scroll = (offsetY: number) => viewportHarness.list.onScroll({ nativeEvent: {
      contentSize: { height: 2000 }, layoutMeasurement: { height: 500 }, contentOffset: { y: offsetY },
    } });
    const show = async (covered: boolean) => {
      await act(async () => root.render(<MessageRenderer items={items} companion onCompanionReadThrough={covered ? undefined : acknowledge} />));
      await act(async () => { await vi.advanceTimersByTimeAsync(32); });
    };
    try {
      await show(false);
      await act(async () => { visible('a1'); scroll(0); });
      await act(async () => { viewportHarness.finishReveal?.({ finished: true }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(32); });
      await show(true);
      await act(async () => { scroll(1500); visible('a2'); visible('a1'); });
      expect(acknowledge).not.toHaveBeenCalled();
      await show(false);
      expect(acknowledge).toHaveBeenLastCalledWith(Date.parse(messages[0].createdAt));
      await act(async () => { visible('a2'); scroll(1500); });
      expect(acknowledge).toHaveBeenLastCalledWith(Date.parse(messages[1].createdAt));
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
    }
  });

  it('acknowledges a reply that was shown earlier once the reader reaches the end, and forgets it in another chat', async () => {
    const { createRoot } = await import('react-dom/client');
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    vi.useFakeTimers();
    const root = createRoot(document.createElement('div'));
    const acknowledge = vi.fn();
    let active = true;
    const isActive = () => active;
    const messages = [msg('a1', 'assistant', 'Shown reply', { agentMeta: { turnCompleted: true } }),
      msg('a2', 'assistant', 'Never shown reply', { agentMeta: { turnCompleted: true }, createdAt: '2026-01-01T00:01:00Z' }),
      msg('u1', 'user', 'A long message of my own', { createdAt: '2026-01-01T00:02:00Z' })];
    const items = companionConversationItems(buildMobileMessageRenderItems(messages, { isSessionStreaming: false }));
    const row = (clientId: string) => items.filter(item => item.type === 'message' && item.message.source.clientId === clientId);
    const visible = (rows: typeof items) => viewportHarness.list.onViewableItemsChanged({ viewableItems: rows.map((item, index) => ({
      item, key: item.key, index, containerId: index, isViewable: true,
    })), changed: [], start: 0, end: rows.length, startBuffered: 0, endBuffered: rows.length });
    const scroll = (offsetY: number) => viewportHarness.list.onScroll({ nativeEvent: {
      contentSize: { height: 2000 }, layoutMeasurement: { height: 500 }, contentOffset: { y: offsetY },
    } });
    const chat = (key: string, onRead = acknowledge) => <MessageRenderer items={items} companion scrollResetKey={key} onCompanionReadThrough={onRead} isReadingPositionActive={isActive} />;
    const reveal = async () => {
      await act(async () => { await vi.advanceTimersByTimeAsync(32); });
      await act(async () => { visible(row('u1')); scroll(0); });
      await act(async () => { viewportHarness.finishReveal?.({ finished: true }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(32); });
    };
    try {
      await act(async () => root.render(chat('topic-one')));
      await reveal();
      active = false;
      await act(async () => { visible(row('a2')); visible(row('u1')); });
      active = true;
      await act(async () => { visible(row('a1')); scroll(200); });
      expect(acknowledge).not.toHaveBeenCalled();
      await act(async () => { visible(row('u1')); scroll(1500); });
      expect(acknowledge).toHaveBeenLastCalledWith(Date.parse(messages[0].createdAt));
      expect(acknowledge).not.toHaveBeenCalledWith(Date.parse(messages[1].createdAt));
      const askAgain = async (offsetY: number) => {
        await act(async () => scroll(offsetY));
        const again = vi.fn();
        await act(async () => root.render(chat('topic-one', again)));
        await act(async () => { await vi.advanceTimersByTimeAsync(32); });
        return again;
      };
      expect(await askAgain(1500)).toHaveBeenLastCalledWith(Date.parse(messages[0].createdAt));
      expect(await askAgain(200)).not.toHaveBeenCalled();
      acknowledge.mockClear();
      await act(async () => root.render(chat('topic-two')));
      await reveal();
      await act(async () => { visible(row('u1')); scroll(1500); });
      expect(acknowledge).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
    }
  });
});

vi.mock('@/session/RemoteAttachmentPreview', () => ({ RemoteAttachmentPreview: () => null }));

vi.mock('expo-blur', () => ({ BlurView: () => null }));

it('lets earlier renders of the message list go while a reply and the page around it keep changing', async () => {
  const { createRoot } = await import('react-dom/client');
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.createElement('div'));
  const pages: WeakRef<object>[] = [];
  const replies: WeakRef<object>[] = [];
  const props: Parameters<typeof MessageRenderer>[0] = { items: [] };
  const refreshOneInput = [
    (turn: number) => {
      props.items = buildMobileMessageRenderItems([msg('ask', 'user', 'Hi'), msg('reply', 'assistant', `Part ${turn}`)]);
      replies.push(new WeakRef(props.items));
    },
    (turn: number) => {
      const page = { turn };
      pages.push(new WeakRef(page));
      props.readingTailFresh = () => page.turn >= 0;
    },
  ];
  for (let turn = 0; turn < 24; turn += 1) {
    refreshOneInput[turn % refreshOneInput.length]!(turn);
    await act(async () => root.render(<MessageRenderer {...props} />));
  }
  await collectGarbage();
  expect(countAlive(pages)).toBeLessThanOrEqual(4);
  expect(countAlive(replies)).toBeLessThanOrEqual(4);
  act(() => root.unmount());
});
