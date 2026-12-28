// @vitest-environment jsdom
import { act, createElement, useContext, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native-reanimated', async () => ({ default: { View: (await import('react-native')).View } }));
vi.mock('@/session/usePreviewChromeFrame', () => ({ usePreviewChromeFrame: () => ({
  top: 0, bottom: 0, left: 12, right: 12, contentTop: 48, documentContentTop: 64, documentHeaderHeight: 64, sharedStatusRow: false,
}) }));
for (const locale of ['es', 'fr', 'de', 'pt-PT', 'pt-BR', 'zh-Hant-x-lzh', 'zh-Hans-x-lzh', 'zh-TW', 'ja', 'ko']) {
  vi.doMock(`@/i18n/locales/${locale}`, () => ({ default: {} }));
}
vi.mock('@cindy/maker-shared', async () => ({
  ...await import('../../../../packages/maker-shared/src/filePresentation'),
  ...await import('../../../../packages/maker-shared/src/sessionPrRefs'),
  ...await import('../../../../packages/maker-shared/src/sharedTask'),
  ...await import('../../../../packages/maker-shared/src/outputLimitError'),
  ...await import('../../../../packages/maker-shared/src/taskTags'),
  ...await import('../../../../packages/maker-shared/src/userBubbleAppearance'),
  ...await import('../../../../packages/maker-shared/src/hostTurnIdentity'),
  ...await import('../../../../packages/maker-shared/src/botDmThread'),
}));
vi.mock('@/platform/gestureHandler', () => {
  const chain = (): any => new Proxy({}, { get: (_target, key) => key === 'then' ? undefined : () => chain() });
  return { GestureDetector: ({ children }: { children: unknown }) => children, Gesture: { LongPress: chain } };
});
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => null, requireNativeViewManager: () => () => null }));
vi.mock('react-native', async () => {
  const React = await import('react');
  const view = ({ children, testID, onTouchStart }: any) => {
    if (onTouchStart) sim.touch = onTouchStart;
    return React.createElement('div', { 'data-testid': testID }, children);
  };
  class Value {
    constructor(public value: number) {}
    interpolate() { return 0; }
    setValue() {}
    stopAnimation() {}
  }
  const idle = () => ({ start() {}, stop() {} });
  const window = { width: 320, height: 640, scale: 3, fontScale: 1 };
  return {
    View: view, Text: view, Pressable: view, ScrollView: view, ActivityIndicator: view, Modal: () => null,
    Image: Object.assign(view, { getSize() {} }),
    Animated: { Value, View: view, Text: view, createAnimatedComponent: (component: unknown) => component,
      timing: () => ({ start(end?: () => void) { if (end) sim.animationEnds.push(end); }, stop() {} }), loop: idle, sequence: idle },
    AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    Platform: { OS: 'ios', select: (options: any) => options.ios ?? options.default },
    StyleSheet: { create: (styles: unknown) => styles, flatten: (style: unknown) => style, hairlineWidth: 1, absoluteFill: {} },
    Easing: { linear: (n: number) => n, bezier: () => (n: number) => n, step1: (n: number) => n },
    AccessibilityInfo: {
      isScreenReaderEnabled: () => Promise.resolve(false),
      isReduceMotionEnabled: () => Promise.resolve(false),
      addEventListener: () => ({ remove() {} }),
    },
    Alert: {}, Linking: { openURL: async () => undefined }, StatusBar: {},
    Dimensions: { get: () => window, addEventListener: () => ({ remove() {} }) },
    useWindowDimensions: () => window,
  };
});
const sim = vi.hoisted(() => ({
  animationEnds: [] as Array<() => void>,
  holdListSize: () => {},
  viewport: 640,
  width: 320,
  offset: 0,
  believed: null as number | null,
  losing: 0,
  virtualGap: 0,
  short: Number.POSITIVE_INFINITY,
  queueing: false,
  queued: null as (() => void) | null,
  touch: null as ((event: object) => void) | null,
  props: null as any,
  data: [] as any[],
  heights: new Map<string, number>(),
  pending: [] as Array<() => void>,
  log: [] as string[],
  inspectProcess: null as ((shrinkingBy: number) => void) | null,
}));
function simStyle() {
  return Object.assign({}, ...[sim.props?.contentContainerStyle].flat(Infinity).filter(Boolean)) as { paddingTop?: number; paddingBottom?: number };
}
function simFooterHeight(): number {
  const rows = [sim.props?.ListFooterComponent?.props?.children].flat(Infinity).filter(Boolean);
  return rows.reduce((total: number, row: any) => total + (row.props?.style?.height ?? 0), 0);
}
function simLayout() {
  const style = simStyle();
  const top = style.paddingTop ?? 0;
  const positions: number[] = [];
  let cursor = 0;
  for (const item of sim.data) {
    positions.push(cursor);
    cursor += sim.heights.get(item.key) ?? 120;
  }
  const dataLength = cursor;
  const contentLength = top + dataLength + simFooterHeight() + (style.paddingBottom ?? 0);
  return { top, positions, contentLength, maxOffset: Math.max(0, contentLength - sim.viewport) };
}
function simEmit() {
  const { contentLength } = simLayout();
  sim.props?.onScroll?.({ nativeEvent: {
    contentOffset: { y: sim.offset, x: 0 },
    contentSize: { height: contentLength, width: sim.width },
    layoutMeasurement: { height: sim.viewport, width: sim.width },
  } });
}
function simRequest(next: number, reason: string) {
  sim.queued = null;
  if (!sim.queueing) return simSetOffset(next, reason);
  sim.log.push('queued:' + Math.round(next));
  sim.queued = () => simSetOffset(next, reason);
}
function simRelease() {
  const run = sim.queued;
  sim.queueing = false;
  sim.queued = null;
  run?.();
}
function simSetOffset(next: number, reason: string) {
  const { maxOffset } = simLayout();
  const previous = sim.offset;
  if (sim.losing > 0) {
    sim.losing -= 1;
    sim.believed = Math.max(0, Math.min(maxOffset, next));
    sim.log.push('lost:' + Math.round(sim.believed));
    return;
  }
  if (next > sim.short) {
    sim.believed = Math.max(0, Math.min(maxOffset, next));
    sim.offset = sim.short;
    sim.log.push('short:' + sim.short);
    sim.pending.push(() => { sim.believed = null; simEmit(); });
    return;
  }
  sim.believed = null;
  sim.offset = Math.max(0, Math.min(maxOffset, next));
  sim.log.push(reason + ':' + Math.round(sim.offset));
  if (sim.offset !== previous) sim.pending.push(simEmit);
}
const holdSimListSize = () => sim.holdListSize();
vi.mock("@legendapp/list/react-native", () => ({
  useSyncLayout: () => holdSimListSize,
  LegendList: ({ data, renderItem, ref, ...props }: any) => {
    const previous = useRef<{ keys: string[]; positions: number[]; top: number } | null>(null);
    sim.props = props;
    sim.data = data;
    sim.inspectProcess = useContext(ProcessDisclosureViewport);
    const layout = simLayout();
    const keys = data.map((item: any) => item.key);
    const before = previous.current;
    if (before && props.maintainVisibleContentPosition && before.keys.join('\u0000') !== keys.join('\u0000')) {
      const first = before.keys.findIndex((_key, index) => before.top + before.positions[index]! + (sim.heights.get(before.keys[index]!) ?? 120) > sim.offset);
      const anchorKey = first >= 0 ? before.keys[first] : undefined;
      const nextIndex = anchorKey ? keys.indexOf(anchorKey) : -1;
      if (anchorKey && nextIndex >= 0 && (props.maintainVisibleContentPosition.data || first > 0)) {
        sim.offset = Math.max(0, sim.offset + (layout.top + layout.positions[nextIndex]!) - (before.top + before.positions[first]!));
      }
    }
    previous.current = { keys, positions: layout.positions, top: layout.top };
    useImperativeHandle(ref, () => ({
      getNativeScrollRef: () => ({
        getBoundingClientRect: () => ({ top: 0, bottom: sim.viewport }),
        scrollTo: ({ y }: { y: number }) => simSetOffset(y, 'native'),
      }),
      scrollItemIntoView() { sim.queued = null; return Promise.resolve(); },
      scrollToEnd() { simRequest(Number.POSITIVE_INFINITY, 'end'); return Promise.resolve(); },
      scrollToOffset({ offset }: { offset: number }) { simRequest(offset, 'offset'); return Promise.resolve(); },
      scrollToIndex({ index, viewOffset = 0, viewPosition = 0 }: { index: number; viewOffset?: number; viewPosition?: number }) {
        const current = simLayout();
        const size = sim.heights.get(sim.data[index]?.key) ?? 120;
        simRequest(current.top + (current.positions[index] ?? 0) - viewOffset - viewPosition * (sim.viewport - size), 'index' + index);
        return Promise.resolve();
      },
      getState() {
        const current = simLayout();
        const scroll = sim.believed ?? sim.offset;
        const sizes = new Map<string, number>(sim.data.map((item: any) => [item.key, sim.heights.get(item.key) ?? 120]));
        const start = current.positions.findIndex((position, index) => current.top + position + (sizes.get(sim.data[index].key) ?? 0) > scroll);
        return {
          data: sim.data, contentLength: current.contentLength + sim.virtualGap, scrollLength: sim.viewport, scroll,
          start, end: sim.data.length - 1, isAtEnd: scroll >= current.maxOffset - 1, isAtStart: scroll <= 1,
          sizes,
          positionAtIndex: (index: number) => current.positions[index],
          sizeAtIndex: (index: number) => sizes.get(sim.data[index]?.key),
          positionByKey: (key: string) => {
            const index = sim.data.findIndex((item: any) => item.key === key);
            return index >= 0 ? current.positions[index] : undefined;
          },
        };
      },
    }));
    useLayoutEffect(() => {
      props.onLayout?.({ nativeEvent: { layout: { x: 0, y: 0, width: sim.width, height: sim.viewport } } });
    }, []);
    useLayoutEffect(() => {
      props.onContentSizeChange?.(sim.width, layout.contentLength);
    }, [layout.contentLength]);
    return [createElement("header", { key: "list-header" }, props.ListHeaderComponent), ...data.map((item: any, index: number) =>
      createElement("section", { key: item.key, "data-row": item.key }, renderItem({ item, index })))];
  },
  useRecyclingState: (initial: any) => useState(initial),
  useViewabilityAmount: () => {},
  useViewability: () => {},
}));
vi.mock('lucide-react-native', () => new Proxy({}, {
  get: (_target, name) => name === 'then' || name === '__esModule' ? undefined : () => null,
  has: () => true,
}));
vi.mock('react-native-svg', () => Object.fromEntries(
  ['default', 'Path', 'Rect', 'Ellipse', 'Polygon', 'Polyline', 'Line', 'Circle', 'Text', 'TSpan'].map(name => [name, () => null]),
));
vi.mock('react-native-uitextview', async () => ({ UITextView: (await import('react-native')).Text }));
vi.mock('expo-image', () => ({ Image: () => null }));
vi.mock('react-native-webview', () => ({ WebView: () => null }));
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useFocusEffect: vi.fn(),
  useNavigation: () => ({ isFocused: () => true, addListener: () => () => {} }),
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({ status: 'offline', connectionEpoch: 0, getPresenceAvailability: () => false, invoke: vi.fn(), openLink: vi.fn() }),
  subscribeRemoteBotChanges: () => () => {},
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  const colors = new Proxy({}, { get: () => '#777777' });
  return { ...tokens, monoFont: 'monospace', useTheme: () => ({ colors, mode: 'light' }), useThemedStyles: (make: any) => make(colors) };
});
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text, MAX_FONT_SIZE_MULTIPLIER: 2 }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 1 }) }));
vi.mock('@/session/usePluginResultCard', () => ({ usePluginResultCard: () => ({}), useSessionPluginResource: () => ({ title: 'Art' }) }));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({ downloadRemoteMediaShareTemp: vi.fn() }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
vi.mock('@/platform/chrome', () => ({
  NativePullDownMenu: ({ children }: any) => children,
  showActionMenu: vi.fn(),
  usesNativePullDownMenu: () => false,
  usesSystemActionMenu: () => false,
}));
vi.mock('@/session/MobileComposerInputRow', () => ({
  MobileComposerInputRow: () => null, MOBILE_COMPOSER_VOICE_ANCHOR_RIGHT: 0, MOBILE_COMPOSER_CONTROL_SIZE: 44,
}));
vi.mock('expo-file-system', () => ({ Directory: class {}, File: class {}, Paths: {} }));
for (const [module, name] of [
  ['@/session/NativeVideoPlayer', 'NativeVideoPlayer'], ['@/session/SheetModal', 'SheetModal'],
  ['@/session/PiSubagentControlSheet', 'PiSubagentControlSheet'], ['@/plugins/PluginNativeIntent', 'PluginNativeIntent'],
  ['@/plugins/PluginModelPicker', 'PluginModelPicker'], ['@/session/ImageLightbox', 'ImageLightbox'],
  ['@/session/McpAppCard', 'McpAppCard'], ['@/session/mediaPlayerWebView', 'RemoteMediaPlayerWebView'],
  ['@/session/MessageActionSheet', 'MessageActionSheet'], ['@/session/AuthorizationMessageCard', 'AuthorizationMessageCard'],
  ['@/session/CompanionMessageActions', 'CompanionMessageActions'], ['@/session/CompanionMessageCard', 'CompanionMessageCard'],
  ['@/session/PendingSendBubble', 'PendingSendBubble'], ['@/session/RemoteAttachmentPreview', 'RemoteAttachmentPreview'],
] as const) vi.doMock(module, () => ({ [name]: () => null }));

const { MessageRenderer } = await import("@/session/MessageRenderer");
import { Platform } from "react-native";
import { spacing } from "@/theme/tokens";
import { ProcessDisclosureViewport } from "@/session/useProcessDisclosureViewport";
import { buildMobileMessageRenderItems } from "@/session/messageRenderModel";
import { messageReadingPosition, clearMessageReadingPositions } from "@/session/messageReadingPosition";
import { MessageHistoryActive, MessageHistoryPositioning } from "@/session/messageHistoryActivity";
import { companionEntryUsesReadMark, COMPANION_UNREAD_BACKFILL_PAGES, useCompanionEntry } from "@/session/companionEntryPosition";
import { companionProcessItems } from "@/session/companionConversationPresentation";
import { useCompanionSilentTurns } from "@/session/useCompanionSilentTurns";
import { __test_internals as expandedBlocks } from "@/session/expandedBlockMemory";
import type { RemoteMessage } from "@/session/types";

const BASE = Date.parse('2026-03-02T08:00:00Z');
function conversation(count: number, longIds: string[] = []): RemoteMessage[] {
  return Array.from({ length: count }, (_, index) => {
    const id = 'm' + String(index + 1).padStart(2, '0');
    const assistant = index % 2 === 1;
    return {
      id, clientId: id, sessionId: 'companion-dm', role: assistant ? 'assistant' : 'user',
      content: longIds.includes(id) ? 'Long reply '.repeat(400) : (assistant ? 'Reply ' : 'Question ') + id,
      toolUseId: null, agentMeta: assistant ? { turnCompleted: true } : null,
      createdAt: new Date(BASE + index * 60_000).toISOString(),
    } as RemoteMessage;
  });
}

function open(
  messages: RemoteMessage[],
  props: Record<string, unknown> = {},
  heights: Record<string, number> = {},
  losing = 0,
  rounds = 20,
  render?: (props: Record<string, unknown>) => ReactNode,
) {
  vi.useFakeTimers();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const items = buildMobileMessageRenderItems(messages, {});
  sim.offset = 0;
  sim.believed = null;
  sim.losing = losing;
  sim.virtualGap = Platform.OS === 'android' ? spacing.lg : 0;
  sim.short = Number.POSITIVE_INFINITY;
  sim.queueing = false;
  sim.queued = null;
  sim.pending = [];
  sim.log = [];
  sim.heights = new Map(items.map(item => [item.key, heights[item.key] ?? (item.type === 'message' && String((item as any).message?.body ?? '').length > 1000 ? 1400 : 96)]));
  const host = document.createElement('div');
  const root = createRoot(host);
  const element = ({ active = true, ...extra }: Record<string, unknown> = {}) => {
    const rendererProps = {
      items, companion: true, remoteDeviceId: 'desk', scrollResetKey: 'companion-dm',
      topOverlayHeight: 56, bottomOverlayHeight: 88, contentBottomInset: 88,
      readingTail: { clientId: messages.at(-1)!.clientId! }, readingTailFresh: true,
      ...props, ...extra,
    };
    return (
      <MessageHistoryPositioning.Provider value={active as boolean}>
        <MessageHistoryActive.Provider value={active as boolean}>
          {render ? render(rendererProps) : <MessageRenderer {...rendererProps} />}
        </MessageHistoryActive.Provider>
      </MessageHistoryPositioning.Provider>
    );
  };
  act(() => root.render(element()));
  const settle = (times = 20) => {
    for (let round = 0; round < times; round++) {
      act(() => { vi.advanceTimersByTime(50); });
      const queued = sim.pending.splice(0);
      if (queued.length) act(() => { for (const run of queued) run(); });
    }
  };
  settle(rounds);
  const view = () => {
    const layout = simLayout();
    const visible = sim.data.map((item, index) => ({ key: item.key, top: layout.top + layout.positions[index]! - sim.offset,
      bottom: layout.top + layout.positions[index]! + (sim.heights.get(item.key) ?? 0) - sim.offset }))
      .filter(row => row.bottom > 56 && row.top < sim.viewport - 88);
    const last = sim.data.at(-1);
    const lastBottom = layout.top + layout.positions.at(-1)! + (sim.heights.get(last.key) ?? 0) - sim.offset;
    return { firstVisible: visible[0]?.key, lastVisible: visible.at(-1)?.key, latestClear: lastBottom <= sim.viewport - 88 + 1,
      atLatest: sim.offset >= layout.maxOffset - 1, log: sim.log.join(' ') };
  };
  const top = (id: string) => {
    const layout = simLayout();
    const index = sim.data.findIndex(item => item.key === key(id));
    return layout.top + layout.positions[index]! - sim.offset;
  };
  return { items, host, view, top, settle, rerender: (extra: Record<string, unknown>) => { act(() => root.render(element(extra))); settle(); }, unmount: () => act(() => root.unmount()) };
}

afterEach(() => {
  clearMessageReadingPositions();
  vi.useRealTimers();
});

const at = (id: string) => BASE + (Number(id.slice(1)) - 1) * 60_000;
const key = (id: string) => 'message-' + id;
const tall = (ids: string[], height = 420) => Object.fromEntries(ids.map(id => [key(id), height]));
const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => 'm' + String(from + i).padStart(2, '0'));

function drag(r: ReturnType<typeof open>, deltas: number[]) {
  const metrics = () => ({ contentOffset: { y: sim.offset }, contentSize: { height: simLayout().contentLength }, layoutMeasurement: { height: sim.viewport } });
  act(() => { sim.props.onScrollBeginDrag?.({ nativeEvent: metrics() }); });
  sim.believed = null;
  for (const delta of deltas) {
    sim.offset = Math.max(0, Math.min(simLayout().maxOffset, sim.offset + delta));
    act(() => simEmit());
  }
  act(() => { sim.props.onScrollEndDrag?.({ nativeEvent: { ...metrics(), velocity: { y: 0 } } }); });
  r.settle();
}

const TOP_BAR = 56;
const COMPOSER = 88;
const entry = (readAt?: number, visit = 'visit-1') => ({ companionEntry: { visit, ...(readAt !== undefined ? { readAt } : {}) } });

function LiveCompanionEntry({ host, local, fresh, ...props }: Record<string, unknown> & {
  host?: number; local?: number | null; fresh?: boolean;
}) {
  const companionEntry = useCompanionEntry(
    'live-entry', true, host, local, fresh === true,
  );
  return <MessageRenderer {...(props as any)} companionEntry={companionEntry} />;
}

describe('opening a one-on-one companion chat', () => {
  it('opens at the latest reply above the composer instead of a position saved on an earlier visit', () => {
    const messages = conversation(30);
    const items = buildMobileMessageRenderItems(messages, {});
    messageReadingPosition('desk', 'companion-dm').write({
      atEnd: false, anchor: { key: items[4]!.key, viewportOffset: 120 }, readingTail: { clientId: 'm30' },
    });
    const r = open(messages, entry(at('m30')));
    expect(r.view()).toMatchObject({ lastVisible: key('m30'), latestClear: true, atLatest: true });
    expect(r.view().log).not.toContain('index4');
    r.unmount();
  });

  it('keeps an already-read long latest reply at its end instead of pinning its top', () => {
    const r = open(conversation(30, ['m30']), entry(at('m30')));
    expect(r.view()).toMatchObject({ lastVisible: key('m30'), latestClear: true, atLatest: true });
    r.rerender({ ...entry(at('m30')), bottomOverlayHeight: COMPOSER, contentBottomInset: COMPOSER + 1 });
    expect(r.view()).toMatchObject({ latestClear: true, atLatest: true });
    r.unmount();
  });

  it('stops at the first unread reply and leaves a little earlier context under the top bar', () => {
    const r = open(conversation(36), entry(at('m30')), tall(ids(31, 36)));
    expect(r.top('m32')).toBe(TOP_BAR + 64);
    expect(r.top('m31') + 420).toBeGreaterThan(TOP_BAR);
    expect(r.view()).toMatchObject({ firstVisible: key('m31'), atLatest: false });
    r.unmount();
  });

  it('treats the chat as at the latest reply when every unread reply already fits on screen', () => {
    const r = open(conversation(30), entry(at('m28')));
    expect(r.view()).toMatchObject({ lastVisible: key('m30'), latestClear: true, atLatest: true });
    expect(r.host.querySelector('[data-testid="message.jumpToLatestButton"]')).toBeNull();
    r.unmount();
  });

  it('follows the next turn instead of holding the first unread reply when the chat fit on one screen', () => {
    const messages = conversation(4);
    const r = open(messages, entry(at('m02')));
    const next = conversation(6).slice(4);
    sim.heights.set(key('m05'), 96);
    sim.heights.set(key('m06'), 900);
    r.rerender({ items: buildMobileMessageRenderItems([...messages, ...next], {}), readingTail: { clientId: 'm06' } });
    expect(r.view().log).toMatch(/index4:\d+$/);
    expect(r.view().log).not.toContain('offset');
    r.unmount();
  });

  it('offers the way back to the latest reply while the first unread reply is held at the top', () => {
    const r = open(conversation(36), entry(at('m30')), tall(ids(31, 36)));
    expect(r.top('m32')).toBe(TOP_BAR + 64);
    expect(r.host.querySelector('[data-testid="message.jumpToLatestButton"]')).not.toBeNull();
    r.unmount();
  });

  it('opens at the latest reply when the read position is not known yet', () => {
    const r = open(conversation(36), entry(), tall(ids(31, 36)));
    expect(r.view()).toMatchObject({ lastVisible: key('m36'), latestClear: true, atLatest: true });
    r.unmount();
  });

  it('moves to the first unread reply when fresher history arrives before the user scrolls', () => {
    const r = open(conversation(30), { ...entry(at('m30')), readingTailFresh: false }, tall(ids(31, 36)));
    expect(r.view()).toMatchObject({ atLatest: true });
    r.rerender({ ...entry(at('m30')), items: buildMobileMessageRenderItems(conversation(36), {}),
      readingTail: { clientId: 'm36' }, readingTailFresh: true });
    expect(r.top('m32')).toBe(TOP_BAR + 64);
    r.unmount();
  });

  it('leaves the reader in control once they scroll before fresher history arrives', () => {
    const r = open(conversation(30), { ...entry(at('m30')), readingTailFresh: false });
    drag(r, [-300, -300]);
    const before = r.view().firstVisible;
    r.rerender({ ...entry(at('m30')), items: buildMobileMessageRenderItems(conversation(36), {}),
      readingTail: { clientId: 'm36' }, readingTailFresh: true });
    expect(r.view().firstVisible).toBe(before);
    expect(r.view().log).not.toContain('index31');
    r.unmount();
  });

  it('positions a chat kept in memory again on the next visit', () => {
    const r = open(conversation(36), entry(at('m30')), tall(ids(31, 36)));
    drag(r, Array(12).fill(-300));
    r.rerender({ active: false, ...entry(at('m30')) });
    r.rerender({ active: true, ...entry(at('m32'), 'visit-2') });
    expect(r.top('m34')).toBe(TOP_BAR + 64);
    drag(r, Array(12).fill(-300));
    r.rerender({ active: false, ...entry(at('m32'), 'visit-2') });
    r.rerender({ active: true, ...entry(at('m36'), 'visit-3') });
    expect(r.view()).toMatchObject({ lastVisible: key('m36'), latestClear: true, atLatest: true });
    r.unmount();
  });

  it('drops the space kept for a collapsed process on the previous visit when a new reply is unread', () => {
    const r = open(conversation(30), entry(at('m30')));
    act(() => sim.inspectProcess!(240));
    r.settle();
    expect(simFooterHeight()).toBe(240);
    r.rerender({ active: false, ...entry(at('m30')) });
    r.rerender({ active: true, ...entry(at('m30'), 'visit-2'),
      items: buildMobileMessageRenderItems(conversation(32), {}), readingTail: { clientId: 'm32' } });
    expect(simFooterHeight()).toBe(0);
    expect(r.view()).toMatchObject({ lastVisible: key('m32'), latestClear: true, atLatest: true });
    expect(r.host.querySelector('[data-testid="message.jumpToLatestButton"]')).toBeNull();
    r.unmount();
  });

  it('keeps a mentioned or searched message as the target over the first unread reply', () => {
    const messages = conversation(36);
    const items = buildMobileMessageRenderItems(messages, {});
    const r = open(messages, { ...entry(at('m30')), focusedItemKey: items[6]!.key, focusedRequestKey: 'search-1' }, tall(ids(31, 36)));
    expect(r.top('m07')).toBeGreaterThanOrEqual(0);
    expect(r.top('m07')).toBeLessThan(sim.viewport - COMPOSER);
    expect(r.view().log).not.toContain('index31');
    r.unmount();
  });

  it('still loads earlier messages when scrolling up from the first unread reply', () => {
    const onLoadEarlier = vi.fn();
    const all = conversation(60);
    const r = open(all.slice(30), { ...entry(at('m50')), canLoadEarlier: true, onLoadEarlier, readingTail: { clientId: 'm60' } }, tall(ids(51, 60)));
    expect(r.top('m52')).toBe(TOP_BAR + 64);
    drag(r, Array(30).fill(-200));
    expect(onLoadEarlier).toHaveBeenCalledOnce();
    const firstVisible = r.view().firstVisible;
    const firstTop = r.top('m31');
    r.rerender({ ...entry(at('m50')), items: buildMobileMessageRenderItems(all, {}), loadEarlierProgressKey: 'page-2' });
    expect(r.view().firstVisible).toBe(firstVisible);
    expect(r.top('m31')).toBe(firstTop);
    r.unmount();
  });
});

const PAGE = 20;
function paged(source: number | RemoteMessage[], readId: string, extra: Record<string, unknown> = {}, heights: Record<string, number> = {}) {
  const all = typeof source === 'number' ? conversation(source) : source;
  let loaded = PAGE;
  const onLoadEarlier = vi.fn();
  const pageProps = () => ({ canLoadEarlier: loaded < all.length, loadEarlierProgressKey: 'page-' + loaded });
  const r = open(all.slice(-loaded), { ...entry(at(readId)), onLoadEarlier, ...pageProps(), ...extra }, heights);
  const serve = () => {
    while (onLoadEarlier.mock.calls.length > (loaded - PAGE) / PAGE && loaded < all.length) {
      loaded += PAGE;
      r.rerender({ items: buildMobileMessageRenderItems(all.slice(-loaded), {}), ...pageProps() });
    }
  };
  return { ...r, onLoadEarlier, serve, loadedFrom: () => all[all.length - loaded]!.id };
}

describe('a scroll the screen never carried out while the list believes it did', () => {
  const lost = () => sim.log.filter(line => line.startsWith('lost'));
  const jump = (r: ReturnType<typeof open>) => r.host.querySelector('[data-testid="message.jumpToLatestButton"]');
  const touch = () => act(() => { sim.touch!({ nativeEvent: { pageY: 300 } }); });
  const frames = (count: number) => {
    for (let frame = 0; frame < count; frame++) {
      act(() => { vi.advanceTimersByTime(16); });
      act(() => { for (const run of sim.pending.splice(0)) run(); });
    }
  };

  it.each([2, 5])('still reaches the first unread reply when the first %i scrolls are lost', (losing) => {
    const r = open(conversation(36), entry(at('m30')), tall(ids(31, 36)), losing);
    expect(lost()).toHaveLength(losing);
    expect(r.top('m32')).toBe(TOP_BAR + 64);
    expect(jump(r)).not.toBeNull();
    const landed = sim.log.length;
    r.settle();
    expect(sim.log).toHaveLength(landed);
    r.unmount();
  });

  it('reaches a single unread reply at the end after lost scrolls', () => {
    const r = open(conversation(30), entry(at('m28')), {}, 5);
    expect(lost()).toHaveLength(5);
    expect(r.view()).toMatchObject({ lastVisible: key('m30'), latestClear: true, atLatest: true });
    expect(jump(r)).toBeNull();
    r.unmount();
  });

  it('takes a short unread reply at the end for reached and follows the next one on Android, where the list counts a last row gap the screen does not have', () => {
    const os = Platform.OS;
    Platform.OS = 'android';
    try {
      const onCompanionReadThrough = vi.fn();
      const r = open(conversation(30), { ...entry(at('m28')), onCompanionReadThrough }, {}, 2);
      expect(sim.virtualGap).toBeGreaterThan(0);
      expect(r.view().atLatest).toBe(true);
      expect(jump(r)).toBeNull();
      for (const id of ids(31, 32)) sim.heights.set(key(id), 96);
      r.rerender({ items: buildMobileMessageRenderItems(conversation(32), {}), readingTail: { clientId: 'm32' } });
      expect(r.view()).toMatchObject({ lastVisible: key('m32'), latestClear: true, atLatest: true });
      expect(jump(r)).toBeNull();
      act(() => {
        sim.props.onViewableItemsChanged({ viewableItems: [{ item: sim.data.at(-1), key: key('m32'), index: 31, isViewable: true }], changed: [] });
      });
      expect(onCompanionReadThrough).toHaveBeenLastCalledWith(at('m32'));
      r.unmount();
    } finally {
      Platform.OS = os;
    }
  });

  it('marks a single unread reply read and follows the next one when the screen gets there after 90 frames', () => {
    const onCompanionReadThrough = vi.fn();
    const r = open(conversation(30), { ...entry(at('m28')), onCompanionReadThrough }, {}, Number.POSITIVE_INFINITY, 0);
    sim.believed = null;
    sim.losing = 0;
    sim.queueing = true;
    frames(120);
    expect(sim.offset).toBe(0);
    act(() => simRelease());
    act(() => {
      for (const run of sim.pending.splice(0)) run();
      sim.props.onViewableItemsChanged({ viewableItems: [{ item: sim.data.at(-1), key: key('m30'), index: 29, isViewable: true }], changed: [] });
    });
    expect(r.view().atLatest).toBe(true);
    expect(jump(r)).not.toBeNull();
    frames(5);
    expect(jump(r)).toBeNull();
    expect(onCompanionReadThrough).toHaveBeenLastCalledWith(at('m30'));
    for (const id of ids(31, 32)) sim.heights.set(key(id), 96);
    r.rerender({ items: buildMobileMessageRenderItems(conversation(32), {}), readingTail: { clientId: 'm32' } });
    expect(r.view()).toMatchObject({ lastVisible: key('m32'), latestClear: true, atLatest: true });
    expect(jump(r)).toBeNull();
    r.unmount();
  });

  it.each([true, false])('asks for no more frames once the time to reach a single unread reply is up, with the chat on screen: %s', (active) => {
    const r = open(conversation(30), entry(at('m28')), {}, Number.POSITIVE_INFINITY, 0);
    sim.believed = null;
    sim.queueing = true;
    frames(20);
    if (!active) r.rerender({ active });
    const asked = vi.spyOn(globalThis, 'requestAnimationFrame');
    frames(100);
    expect(asked).toHaveBeenCalled();
    frames(100);
    asked.mockClear();
    frames(60);
    expect(asked).not.toHaveBeenCalled();
    asked.mockRestore();
    r.unmount();
  });

  it('does not take a single unread reply for already reached while the screen is still at the top', () => {
    const r = open(conversation(30), entry(at('m28')), {}, Number.POSITIVE_INFINITY, 80);
    expect(sim.offset).toBe(0);
    r.rerender({ ...entry(at('m28')), items: buildMobileMessageRenderItems(conversation(32), {}), readingTail: { clientId: 'm32' } });
    expect(r.host.querySelector('[data-testid="message.newMessageButton"]')).not.toBeNull();
    r.unmount();
  });

  it('lands before the 300 ms cover lifts when the scrolls sent on entry are lost', () => {
    const r = open(conversation(36), entry(at('m30')), tall(ids(31, 36)), 2, 5);
    expect(lost()).toHaveLength(2);
    expect(r.top('m32')).toBe(TOP_BAR + 64);
    r.unmount();
  });

  it('sends nothing more, even on a touch, once the screen carried out the entry scroll', () => {
    const r = open(conversation(36), entry(at('m30')), tall(ids(31, 36)));
    expect(sim.log.at(-1)).toMatch(/^index31:/);
    const landed = sim.log.length;
    touch();
    r.settle(80);
    expect(sim.log).toHaveLength(landed);
    r.unmount();
  });

  it('stops for good as soon as the reader touches the screen', () => {
    const r = open(conversation(36), entry(at('m30')), tall(ids(31, 36)), Number.POSITIVE_INFINITY, 6);
    const tries = lost().length;
    expect(tries).toBeGreaterThan(2);
    expect(tries).toBeLessThan(8);
    touch();
    sim.losing = 0;
    r.settle(80);
    expect(sim.log).toHaveLength(tries);
    expect(sim.offset).toBe(0);
    drag(r, [200]);
    r.settle(80);
    expect(sim.offset).toBe(200);
    r.unmount();
  });

  it('keeps the reader where they dragged when the list still holds a scroll from before the touch', () => {
    const r = open(conversation(36), entry(at('m30')), tall(ids(31, 36)), Number.POSITIVE_INFINITY, 0);
    sim.believed = null;
    sim.queueing = true;
    r.settle(2);
    expect(sim.queued).not.toBeNull();
    touch();
    sim.losing = 0;
    drag(r, [200]);
    act(() => simRelease());
    r.settle(80);
    expect(sim.offset).toBe(200);
    r.unmount();
  });

  it('asks once while the list holds the same scroll back, and lands when it lets go', () => {
    const r = open(conversation(36), entry(at('m30')), tall(ids(31, 36)), Number.POSITIVE_INFINITY, 0);
    sim.believed = null;
    sim.queueing = true;
    r.settle(16);
    expect(sim.log.filter(line => line.startsWith('queued'))).toHaveLength(1);
    sim.losing = 0;
    act(() => simRelease());
    r.settle();
    expect(r.top('m32')).toBe(TOP_BAR + 64);
    r.unmount();
  });

  it('lands right after the content grows when the screen could only go part of the way', () => {
    const r = open(conversation(36), entry(at('m30')), tall(ids(31, 36)), Number.POSITIVE_INFINITY, 0);
    sim.losing = 0;
    sim.short = 300;
    sim.believed = null;
    frames(30);
    expect(sim.log.at(-1)).toBe('short:300');
    sim.short = Number.POSITIVE_INFINITY;
    frames(10);
    expect(r.top('m32')).toBe(TOP_BAR + 64);
    r.unmount();
  });

  it.each(['lost', 'queued'])('sends at most 20 scrolls when the target keeps moving and every scroll is %s', (mode) => {
    const r = open(conversation(36), entry(at('m30')), tall(ids(31, 36)), Number.POSITIVE_INFINITY, 0);
    sim.queueing = mode === 'queued';
    const before = sim.log.length;
    for (let frame = 0; frame < 250; frame++) {
      sim.heights.set(sim.data[0].key, 100 + frame * 20);
      act(() => { vi.advanceTimersByTime(16); });
    }
    expect(sim.log.length - before).toBeGreaterThan(10);
    expect(sim.log.length - before).toBeLessThanOrEqual(20);
    r.unmount();
  });

  it.each([false, true])('does not jump to an expired target after coming back, with a scroll held back by the list: %s', (queueing) => {
    const r = open(conversation(36), entry(at('m30')), tall(ids(31, 36)), Number.POSITIVE_INFINITY, 0);
    if (queueing) {
      sim.believed = null;
      sim.queueing = true;
    }
    r.settle(2);
    r.rerender({ ...entry(at('m30')), active: false });
    act(() => { vi.advanceTimersByTime(4000); });
    sim.losing = 0;
    const sent = sim.log.length;
    r.rerender({ ...entry(at('m30')), active: true });
    act(() => simRelease());
    sim.heights.set(sim.data[0].key, 300);
    r.rerender({ ...entry(at('m30')), topOverlayHeight: 80 });
    r.settle(80);
    expect(sim.log.slice(sent).filter(line => !line.startsWith('offset:' + sim.offset))).toEqual([]);
    expect(sim.offset).toBeLessThan(100);
    r.unmount();
  });

  it('picks the entry back up after a short trip away', () => {
    const r = open(conversation(36), entry(at('m30')), tall(ids(31, 36)), Number.POSITIVE_INFINITY, 2);
    r.rerender({ ...entry(at('m30')), active: false });
    sim.losing = 0;
    r.rerender({ ...entry(at('m30')), active: true });
    expect(r.top('m32')).toBe(TOP_BAR + 64);
    r.unmount();
  });

  it('gives up after twenty more tries when the screen never answers', () => {
    const r = open(conversation(36), entry(at('m30')), tall(ids(31, 36)), Number.POSITIVE_INFINITY, 80);
    expect(lost()).toHaveLength(22);
    sim.losing = 0;
    r.settle(80);
    expect(sim.log).toHaveLength(22);
    r.unmount();
  });

  it('still reaches the first unread reply when the screen starts answering after more than a second', () => {
    const r = open(conversation(36), entry(at('m30')), tall(ids(31, 36)), Number.POSITIVE_INFINITY, 30);
    expect(sim.offset).toBe(0);
    sim.losing = 0;
    r.settle();
    expect(r.top('m32')).toBe(TOP_BAR + 64);
    r.unmount();
  });

  it('goes straight to the latest reply in one move when nothing is unread', () => {
    const r = open(conversation(30), entry(at('m30')));
    expect(r.view()).toMatchObject({ latestClear: true, atLatest: true });
    expect(sim.log.filter(line => !line.endsWith(':' + simLayout().maxOffset))).toEqual([]);
    r.unmount();
  });

  it('brings an ordinary task back to the saved place', () => {
    const messages = conversation(36);
    const items = buildMobileMessageRenderItems(messages, {});
    messageReadingPosition('desk', 'companion-dm').write({
      atEnd: false, anchor: { key: items[11]!.key, viewportOffset: 120 }, readingTail: { clientId: 'm36' },
    });
    const r = open(messages, { companion: false }, tall(ids(20, 36)), 1);
    expect(lost()).toHaveLength(1);
    expect(sim.data[11]!.key).toBe(items[11]!.key);
    expect(simLayout().top + simLayout().positions[11]! - sim.offset).toBe(120);
    r.unmount();
  });
});

describe('opening a companion chat whose first unread reply is on an earlier page', () => {
  it.each([1, 2, 3, 4])('loads %i earlier page(s) and stops at the first unread reply found there', (pages) => {
    const readId = 'm' + (120 - pages * PAGE - 10);
    const firstUnread = 'm' + (120 - pages * PAGE - 8);
    const r = paged(120, readId);
    r.serve();
    expect(r.onLoadEarlier).toHaveBeenCalledTimes(pages);
    expect(r.top(firstUnread)).toBe(TOP_BAR + 64);
    expect(r.view().atLatest).toBe(false);
    r.unmount();
  });

  it('stops after the page limit and stays at the earliest unread reply it has loaded', () => {
    const r = paged(160, 'm10');
    r.serve();
    expect(COMPANION_UNREAD_BACKFILL_PAGES).toBe(4);
    expect(r.onLoadEarlier).toHaveBeenCalledTimes(4);
    expect(r.loadedFrom()).toBe('m61');
    expect(r.top('m62')).toBe(TOP_BAR + 64);
    r.unmount();
  });

  it('keeps paging after an earlier page brings no replies and its request settles late', async () => {
    const all = conversation(80).map((message, index) => index >= 40 && index < 60
      ? { ...message, role: 'user', content: 'Question ' + message.id, agentMeta: null } as RemoteMessage
      : message);
    const r = paged(all, 'm30');
    for (let round = 0; round < 4; round++) {
      r.serve();
      await act(async () => { await Promise.resolve(); });
      r.settle();
    }
    expect(r.onLoadEarlier).toHaveBeenCalledTimes(2);
    expect(r.top('m32')).toBe(TOP_BAR + 64);
    r.unmount();
  });

  it('stops paging and leaves the reader where they scrolled to while a page is loading', () => {
    const r = paged(120, 'm30');
    expect(r.onLoadEarlier).toHaveBeenCalledTimes(1);
    drag(r, [240, 240]);
    const log = r.view().log.length;
    const firstVisible = r.view().firstVisible;
    r.serve();
    expect(r.onLoadEarlier).toHaveBeenCalledTimes(1);
    expect(r.view().firstVisible).toBe(firstVisible);
    expect(r.view().log.slice(log)).not.toContain('index');
    r.unmount();
  });

  it('stops paging once the reader sends a message or asks for the latest reply', () => {
    const r = paged(120, 'm30');
    r.rerender({ followLatestRequestKey: 'send:1:' });
    r.serve();
    expect(r.onLoadEarlier).toHaveBeenCalledTimes(1);
    expect(r.view()).toMatchObject({ lastVisible: key('m120'), atLatest: true });
    r.unmount();
  });

  it('does not page back when every reply is already read', () => {
    const r = paged(120, 'm120');
    r.serve();
    expect(r.onLoadEarlier).not.toHaveBeenCalled();
    expect(r.view()).toMatchObject({ lastVisible: key('m120'), latestClear: true, atLatest: true });
    r.unmount();
  });
});

describe('already read messages above pages that are still missing', () => {
  const gap = (loading: boolean) => ({ type: 'history_gap' as const, key: 'history-gap-m20', loading });
  const all = conversation(80);
  const items = (from: number, to: number) => buildMobileMessageRenderItems(all.slice(from - 1, to), {});
  const split = (from: number, loading = true) => [...items(1, 20), gap(loading), ...items(from, 80)];

  it('pages back through the missing part to the first unread reply', () => {
    const onLoadEarlier = vi.fn();
    const r = open(all, { ...entry(at('m20')), items: split(61, false), onLoadEarlier, canLoadEarlier: true, loadEarlierProgressKey: 'm61' });
    expect(onLoadEarlier).toHaveBeenCalledTimes(1);
    r.rerender({ items: split(41, false), loadEarlierProgressKey: 'm41' });
    expect(onLoadEarlier).toHaveBeenCalledTimes(2);
    r.rerender({ items: items(1, 80), loadEarlierProgressKey: 'm01', canLoadEarlier: true });
    expect(onLoadEarlier).toHaveBeenCalledTimes(2);
    expect(r.top('m22')).toBe(TOP_BAR + 64);
    r.unmount();
  });

  it('does not page back when the latest messages already contain a read reply', () => {
    const onLoadEarlier = vi.fn();
    const r = open(all, { ...entry(at('m70')), items: split(61), onLoadEarlier, canLoadEarlier: true, loadEarlierProgressKey: 'm61' });
    expect(onLoadEarlier).not.toHaveBeenCalled();
    r.unmount();
  });

  it.each(['task', 'companion'])('stays at the latest message while newer messages arrive and the missing part is filled (%s)', async (kind) => {
    const companion = kind === 'companion';
    const r = open(all.slice(0, 20), { companion, ...(companion ? entry(at('m80')) : {}), canLoadEarlier: true, loadEarlierProgressKey: 'm01' });
    await act(async () => {});
    expect(r.view().atLatest).toBe(true);
    for (const next of [split(61), split(41), split(41, false), items(1, 80)]) {
      r.rerender({ items: next, readingTail: { clientId: 'm80' }, loadEarlierProgressKey: next[21]!.key });
      await act(async () => {});
      expect(r.view()).toMatchObject({ atLatest: true, latestClear: true, lastVisible: key('m80') });
    }
    r.unmount();
  });

  it('does not move what is being read when newer messages arrive and the missing part is filled', async () => {
    const r = open(all.slice(0, 20), { companion: false, canLoadEarlier: true, loadEarlierProgressKey: 'm01' });
    await act(async () => {});
    drag(r, [-300, -300]);
    const reading = r.view().firstVisible!;
    const id = reading.slice('message-'.length);
    const before = r.top(id);
    for (const next of [split(61), split(41), split(41, false), items(1, 80)]) {
      r.rerender({ items: next, readingTail: { clientId: 'm80' }, loadEarlierProgressKey: next[21]!.key });
      await act(async () => {});
      expect(r.view().firstVisible).toBe(reading);
      expect(r.top(id)).toBe(before);
    }
    r.unmount();
  });
});

describe('late information while opening a companion chat', () => {
  it('moves to an earlier unread reply that background history fills in before the user scrolls', () => {
    const all = conversation(60);
    const r = open(all.slice(40), entry(at('m30')), tall(ids(31, 60)));
    expect(r.top('m42')).toBe(TOP_BAR + 64);
    r.rerender({ items: buildMobileMessageRenderItems(all.slice(20), {}) });
    expect(r.top('m32')).toBe(TOP_BAR + 64);
    r.unmount();
  });

  it('moves to the first unread reply when the read position arrives after the history', () => {
    const r = open(conversation(36), entry(), tall(ids(31, 36)));
    expect(r.view().atLatest).toBe(true);
    r.rerender(entry(at('m30')));
    expect(r.top('m32')).toBe(TOP_BAR + 64);
    r.unmount();
  });

  it('keeps the latest reply once the reader asked for it before fresher history arrives', () => {
    const r = open(conversation(30), { ...entry(at('m30')), readingTailFresh: false });
    r.rerender({ followLatestRequestKey: 1 });
    r.rerender({ items: buildMobileMessageRenderItems(conversation(36), {}), readingTail: { clientId: 'm36' }, readingTailFresh: true });
    expect(r.view().log).not.toContain('index31');
    expect(r.top('m32')).not.toBe(TOP_BAR + 64);
    r.unmount();
  });

  it('positions the chat once it is recognised as a companion chat after the history appeared', () => {
    const r = open(conversation(36), { ...entry(at('m30')), companion: false }, tall(ids(31, 36)));
    r.rerender({ companion: true });
    expect(r.top('m32')).toBe(TOP_BAR + 64);
    r.unmount();
  });

  it('returns to the latest reply when the fresh read position shows every reply was already read', () => {
    const r = open(conversation(36), entry(at('m30')), tall(ids(31, 36)));
    expect(r.top('m32')).toBe(TOP_BAR + 64);
    r.rerender(entry(at('m36')));
    expect(r.view()).toMatchObject({ lastVisible: key('m36'), latestClear: true, atLatest: true });
    r.unmount();
  });

  it('returns to the latest reply when the first verified host read mark arrives after a cached one', () => {
    const r = open(conversation(36), { host: undefined, local: undefined, fresh: true }, tall(ids(31, 36)), 0, 20,
      props => <LiveCompanionEntry {...props} />);
    expect(r.view()).toMatchObject({ lastVisible: key('m36'), latestClear: true, atLatest: true });
    r.rerender({ host: at('m30'), local: at('m30'), fresh: false });
    expect(r.top('m32')).toBe(TOP_BAR + 64);
    r.rerender({ host: at('m36'), local: at('m30'), fresh: true });
    expect(r.view()).toMatchObject({ lastVisible: key('m36'), latestClear: true, atLatest: true });
    r.unmount();
  });

  it('drops a saved task position once the chat is recognised as a companion chat before fresher history arrives', () => {
    const messages = conversation(36);
    const items = buildMobileMessageRenderItems(messages, {});
    messageReadingPosition('desk', 'companion-dm').write({
      atEnd: false, anchor: { key: items[4]!.key, viewportOffset: 120 }, readingTail: { clientId: 'm20' },
    });
    const r = open(messages, { ...entry(at('m30')), companion: false, readingTailFresh: false }, tall(ids(31, 36)));
    r.rerender({ companion: true, readingTailFresh: true });
    expect(r.top('m32')).toBe(TOP_BAR + 64);
    expect(r.view().atLatest).toBe(false);
    r.unmount();
  });
});

describe('silent collaboration turns in a companion chat', () => {
  const NO_STARTS = new Set<string>();
  const withTurn = (id: string, silenced: boolean) => {
    const messages = conversation(14);
    const at = messages.findIndex(message => message.clientId === id);
    messages[at] = { ...messages[at]!, agentMeta: {
      origin: { kind: 'session', senderSessionId: 'peer' }, ...(silenced ? { turnSilenced: true } : {}),
    } };
    return messages;
  };
  const rows = (messages: RemoteMessage[]) => companionProcessItems(buildMobileMessageRenderItems(messages, {}), false);
  function SilentTurnsChat({ messages, ...props }: Record<string, unknown> & { messages: RemoteMessage[] }) {
    const { items, control } = useCompanionSilentTurns({ items: rows(messages), hiddenTurnStarts: NO_STARTS, enabled: true,
      scope: 'companion-dm', onScreen: true, detached: false, accountGeneration: 1, deviceId: 'desk' });
    return <MessageRenderer {...(props as any)} items={items} silentTurns={control} />;
  }
  const openChat = (messages: RemoteMessage[], props: Record<string, unknown> = {}) =>
    open(messages, { ...entry(at('m14')), messages, ...props }, {}, 0, 20, value => <SilentTurnsChat {...(value as any)} />);
  const rowKeys = () => sim.data.map(item => item.key as string);

  beforeEach(() => { expandedBlocks.reset(); sim.holdListSize = () => {}; });

  it('lists a marked turn as one row and opens it around the message a search jumps to', () => {
    const messages = withTurn('m07', true);
    const r = openChat(messages);
    expect(rowKeys()).toContain('silent-turns-m07');
    expect(rowKeys()).not.toContain(key('m08'));
    expect(r.host.querySelector('[data-row="silent-turns-m07"]')!.textContent).not.toContain('Question m07');
    r.rerender({ focusedItemKey: key('m08'), focusedRequestKey: 'search-1' });
    expect(r.host.querySelector('[data-row="silent-turns-m07"]')!.textContent).toContain('Question m07');
    r.unmount();
  });

  it('folds a turn that was read open only after the reader is back at the latest message and has let go', () => {
    const r = openChat(withTurn('m13', false));
    act(() => { for (const end of sim.animationEnds.splice(0)) end(); });
    expect(rowKeys()).toContain(key('m13'));
    drag(r, [-600]);
    r.rerender({ messages: withTurn('m13', true) });
    expect(rowKeys()).toContain(key('m13'));
    const metrics = () => ({ contentOffset: { y: sim.offset }, contentSize: { height: simLayout().contentLength }, layoutMeasurement: { height: sim.viewport } });
    act(() => { sim.props.onScrollBeginDrag?.({ nativeEvent: metrics() }); });
    sim.offset = simLayout().maxOffset;
    act(() => simEmit());
    r.settle();
    expect(rowKeys()).toContain(key('m13'));
    act(() => { sim.props.onScrollEndDrag?.({ nativeEvent: { ...metrics(), velocity: { y: 0 } } }); });
    r.settle();
    expect(rowKeys()).toContain('silent-turns-m13');
    expect(rowKeys()).not.toContain(key('m13'));
    r.unmount();
  });

  it('folds a turn that was read open at the latest message without waiting for a gesture', () => {
    const r = openChat(withTurn('m13', false));
    act(() => { for (const end of sim.animationEnds.splice(0)) end(); });
    const rowsWhenHeld: string[][] = [];
    sim.holdListSize = () => { rowsWhenHeld.push(rowKeys()); };
    r.rerender({ messages: withTurn('m13', true) });
    expect(rowKeys()).toContain('silent-turns-m13');
    expect(rowsWhenHeld).toHaveLength(1);
    expect(rowsWhenHeld[0]).toContain(key('m13'));
    r.unmount();
  });
});

describe('opening a topic from a companion chat', () => {
  it('opens at the latest message without paging back for unread replies', () => {
    expect(companionEntryUsesReadMark({ companionChat: true, readOnly: false, thread: true })).toBe(false);
    expect(companionEntryUsesReadMark({ companionChat: true, readOnly: false, thread: false })).toBe(true);
    const all = conversation(60);
    const onLoadEarlier = vi.fn();
    const r = open(all.slice(40), { ...entry(), canLoadEarlier: true, onLoadEarlier, loadEarlierProgressKey: 'page-1' }, tall(ids(41, 60)));
    expect(r.view()).toMatchObject({ lastVisible: key('m60'), latestClear: true, atLatest: true });
    expect(onLoadEarlier).not.toHaveBeenCalled();
    r.unmount();
  });
});

describe('companion entry read position', () => {
  type ProbeProps = { scope: string; host?: number; local?: number | null; fresh?: boolean };
  function Probe({ scope, host, local, fresh = true, onEntry }: ProbeProps & { onEntry(value: unknown): void }) {
    onEntry(useCompanionEntry(scope, true, host, local, fresh));
    return null;
  }
  function mountProbe() {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const seen: Array<{ visit: string; readAt?: number }> = [];
    const root = createRoot(document.createElement('div'));
    const render = (props: ProbeProps) =>
      act(() => root.render(<Probe {...props} onEntry={(value) => seen.push(value as never)} />));
    return { seen, render, unmount: () => act(() => root.unmount()) };
  }

  it('keeps the read position from when the chat was opened while reading advances it', () => {
    const probe = mountProbe();
    probe.render({ scope: 'a', host: 100, local: 150 });
    probe.render({ scope: 'a', host: 400, local: 500 });
    expect(probe.seen.at(-1)).toEqual({ visit: probe.seen[0]!.visit, readAt: 150 });
    probe.unmount();
  });

  it('uses the read position from the first host response instead of an older cached one', () => {
    const probe = mountProbe();
    probe.render({ scope: 'a', host: 100, local: 120, fresh: false });
    expect(probe.seen.at(-1)?.readAt).toBe(120);
    probe.render({ scope: 'a', host: 300, local: 120, fresh: true });
    expect(probe.seen.at(-1)).toEqual({ visit: probe.seen[0]!.visit, readAt: 300 });
    probe.render({ scope: 'a', host: 500, local: 500, fresh: true });
    expect(probe.seen.at(-1)?.readAt).toBe(300);
    probe.unmount();
  });

  it('keeps the read position from the first verified host response after a cached resource appears', () => {
    const probe = mountProbe();
    probe.render({ scope: 'a', fresh: true });
    expect(probe.seen.at(-1)?.readAt).toBeUndefined();
    probe.render({ scope: 'a', host: 100, local: 120, fresh: false });
    expect(probe.seen.at(-1)?.readAt).toBe(120);
    probe.render({ scope: 'a', host: 300, local: 120, fresh: true });
    expect(probe.seen.at(-1)?.readAt).toBe(300);
    probe.render({ scope: 'a', host: 500, local: 500, fresh: true });
    expect(probe.seen.at(-1)?.readAt).toBe(300);
    probe.unmount();
  });

  it('adopts a read position that arrives after opening and starts a new visit for each mount', () => {
    const first = mountProbe();
    first.render({ scope: 'a' });
    expect(first.seen.at(-1)?.readAt).toBeUndefined();
    first.render({ scope: 'a', host: 200, local: null });
    expect(first.seen.at(-1)).toEqual({ visit: first.seen[0]!.visit, readAt: 200 });
    first.unmount();
    const second = mountProbe();
    second.render({ scope: 'a', host: 200 });
    expect(second.seen.at(-1)?.visit).not.toBe(first.seen[0]!.visit);
    second.unmount();
  });
});
