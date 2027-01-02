// @vitest-environment jsdom
import { act, createElement, useContext, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Platform } from 'react-native';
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
  const view = ({ children, testID, onPress, onTouchStart, onTouchEnd, onTouchCancel }: any) => {
    if (onTouchStart) sim.touch = onTouchStart;
    return React.createElement('div', { 'data-testid': testID, onClick: onPress, onTouchStart, onTouchEnd, onTouchCancel }, children);
  };
  class Value {
    constructor(public value: number) {}
    interpolate() { return 0; }
    setValue(value: number) { this.value = value; }
    addListener() { return ''; }
    removeListener() {}
    stopAnimation() {}
  }
  const idle = () => ({ start() {}, stop() {} });
  const timing = (value: Value, { toValue, duration }: { toValue: number; duration: number }) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled: ((result: { finished: boolean }) => void) | undefined;
    const end = (finished: boolean) => {
      clearTimeout(timer);
      if (finished) value.value = toValue;
      const done = settled;
      settled = undefined;
      done?.({ finished });
    };
    return {
      start(done?: typeof settled) {
        settled = done;
        if (duration === 0) end(true);
        else timer = setTimeout(() => React.act(() => end(true)), duration);
      },
      stop() { end(false); },
    };
  };
  const window = { width: 320, height: 640, scale: 3, fontScale: 1 };
  return {
    View: view, Text: view, Pressable: view, ScrollView: view, ActivityIndicator: view, Modal: () => null,
    Image: Object.assign(view, { getSize() {} }),
    Animated: { Value, View: view, Text: view, createAnimatedComponent: (component: unknown) => component,
      timing, loop: idle, sequence: idle },
    AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    Platform: { OS: 'ios', select: (options: any) => options.ios ?? options.default },
    StyleSheet: { create: (styles: unknown) => styles, flatten: (style: unknown) => style, hairlineWidth: 1, absoluteFill: {} },
    Easing: { linear: (n: number) => n, quad: (n: number) => n, out: (curve: unknown) => curve, bezier: () => (n: number) => n, step1: (n: number) => n },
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
  holdListSize: () => {},
  viewport: 640,
  width: 320,
  offset: 0,
  believed: null as number | null,
  losing: 0,
  short: Number.POSITIVE_INFINITY,
  queueing: false,
  queued: null as (() => void) | null,
  touch: null as ((event: object) => void) | null,
  props: null as any,
  data: [] as any[],
  heights: new Map<string, number>(),
  frames: 0,
  lag: 0,
  sizeLag: 0,
  coalesceSize: false,
  sizeReports: 0,
  trailingGap: 0,
  reports: [] as Array<{ due: number; deliver: () => void }>,
  log: [] as string[],
  glide: null as ReturnType<typeof setInterval> | null,
  glided: null as (() => void) | null,
  native: 'ios' as 'ios' | 'android',
  reduceMotion: true as boolean | null,
  inspectProcess: null as ((shrinkingBy: number) => void) | null,
  reveal: null as ((rect: { top: number; bottom: number }) => void) | null,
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
  const rawLength = top + dataLength + simFooterHeight() + (style.paddingBottom ?? 0);
  const fill = sim.props?.alignItemsAtEnd ? Math.max(0, sim.viewport - sim.trailingGap - rawLength) : 0;
  const contentLength = rawLength + fill;
  return { top: top + fill, positions, contentLength, maxOffset: Math.max(0, contentLength - sim.viewport) };
}
function simEvent(name: string, lag = sim.lag) {
  const nativeEvent = {
    contentOffset: { y: sim.offset, x: 0 },
    contentSize: { height: simLayout().contentLength, width: sim.width },
    layoutMeasurement: { height: sim.viewport, width: sim.width },
  };
  sim.reports.push({ due: sim.frames + lag, deliver: () => {
    if (name === 'onScroll') sim.believed = null;
    sim.props?.[name]?.({ nativeEvent });
  } });
}
function simDeliver() {
  const due = sim.reports.filter(report => report.due <= sim.frames);
  sim.reports = sim.reports.filter(report => report.due > sim.frames);
  if (due.length) act(() => { for (const report of due) report.deliver(); });
}
function simEmit() {
  simEvent('onScroll', 0);
  simDeliver();
}
function simFrame() {
  sim.frames++;
  simDeliver();
}
const simPixel = (y: number) => Math.round(y * 4) / 4;
const simReachable = (y: number) => Math.max(0, Math.min(simLayout().maxOffset, y));
function simResolveScroll() {
  const done = sim.glided;
  sim.glided = null;
  done?.();
}
function simStopGlide() {
  if (!sim.glide) return;
  clearInterval(sim.glide);
  sim.glide = null;
  if (sim.native === 'android') simEvent('onMomentumScrollEnd');
}
function simNativeScrollTo({ y, animated }: { y: number; animated?: boolean }, reason = 'native') {
  if (sim.losing > 0) {
    sim.losing -= 1;
    sim.believed = simReachable(y);
    sim.log.push('lost:' + Math.round(sim.believed));
    return;
  }
  if (y > sim.short) {
    sim.believed = simReachable(y);
    sim.offset = sim.short;
    sim.log.push('short:' + sim.short);
    simEvent('onScroll');
    return;
  }
  sim.believed = null;
  const target = simPixel(simReachable(y));
  if (!animated) sim.log.push(reason + ':' + Math.round(target));
  if (target === sim.offset) return;
  if (!animated) {
    if (sim.native === 'ios') simStopGlide();
    sim.offset = target;
    simEvent('onScroll');
    if (sim.native === 'ios' && sim.lag) { simEvent('onScroll'); simEvent('onMomentumScrollEnd'); }
    return;
  }
  simStopGlide();
  sim.log.push('glide');
  sim.glide = setInterval(() => act(() => {
    const left = Math.min(target, simLayout().maxOffset) - sim.offset;
    sim.offset = simPixel(sim.offset + (Math.abs(left) > 1 ? Math.sign(left) * Math.max(1, Math.abs(left) * 0.2) : left));
    simEvent('onScroll');
    if (Math.abs(left) > 1) return;
    clearInterval(sim.glide!);
    sim.glide = null;
    simEvent('onMomentumScrollEnd');
    requestAnimationFrame(simResolveScroll);
  }), 16);
  if (sim.native === 'android') simEvent('onMomentumScrollBegin');
}
function simDropQueued() {
  sim.queued = null;
  simResolveScroll();
}
function simScroll(y: number, animated: boolean | undefined, reason: string) {
  simDropQueued();
  return new Promise<void>(done => {
    sim.glided = done;
    const send = () => {
      simNativeScrollTo({ y, animated }, reason);
      if (!sim.glide) requestAnimationFrame(() => { if (sim.glided === done) simResolveScroll(); });
    };
    if (!sim.queueing) return send();
    sim.log.push('queued:' + Math.round(y));
    sim.queued = send;
  });
}
function simRelease() {
  const run = sim.queued;
  sim.queueing = false;
  sim.queued = null;
  run?.();
}
const holdSimListSize = () => sim.holdListSize();
vi.mock("@legendapp/list/react-native", () => ({
  useSyncLayout: () => holdSimListSize,
  LegendList: ({ data, renderItem, ref, ...props }: any) => {
    const previous = useRef<{ keys: string[]; positions: number[]; top: number } | null>(null);
    const reported = useRef<number | null>(null);
    sim.props = props;
    sim.data = data;
    sim.inspectProcess = useContext(ProcessDisclosureViewport);
    sim.reveal = useContext(MessageListRevealContext);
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
        scrollTo: (options: { y: number; animated?: boolean }) => simNativeScrollTo(options),
        getBoundingClientRect: () => ({ top: 0, bottom: sim.viewport }),
        measureInWindow: (done: (...frame: number[]) => void) => done(0, 0, sim.width, sim.viewport),
      }),
      scrollItemIntoView() { simDropQueued(); return Promise.resolve(); },
      scrollToEnd({ animated }: { animated?: boolean } = {}) { return simScroll(Number.POSITIVE_INFINITY, animated, 'end'); },
      scrollToOffset({ offset, animated }: { offset: number; animated?: boolean }) { return simScroll(offset, animated, 'offset'); },
      scrollToIndex({ index, viewOffset = 0, viewPosition = 0 }: { index: number; viewOffset?: number; viewPosition?: number }) {
        const current = simLayout();
        const size = sim.heights.get(sim.data[index]?.key) ?? 120;
        return simScroll(current.top + (current.positions[index] ?? 0) - viewOffset - viewPosition * (sim.viewport - size), false, 'index' + index);
      },
      getState() {
        const current = simLayout();
        const scroll = sim.believed ?? sim.offset;
        const sizes = new Map<string, number>(sim.data.map((item: any) => [item.key, sim.heights.get(item.key) ?? 120]));
        const start = current.positions.findIndex((position, index) => current.top + position + (sizes.get(sim.data[index].key) ?? 0) > scroll);
        return {
          data: sim.data, contentLength: current.contentLength + sim.trailingGap, scrollLength: sim.viewport, scroll,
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
    const measured = useRef(new Map<string, number>());
    useLayoutEffect(() => {
      const last = measured.current;
      measured.current = new Map(sim.data.map((item: any) => [item.key, sim.heights.get(item.key) ?? 120]));
      for (const [itemKey, size] of measured.current) {
        const previous = last.get(itemKey);
        if (previous !== undefined && previous !== size) sim.props?.onItemSizeChanged?.({ itemKey, size, previous });
      }
    });
    useLayoutEffect(() => {
      const { maxOffset } = simLayout();
      if (sim.offset > maxOffset) {
        sim.offset = maxOffset;
        simEvent('onScroll');
      }
      const deliver = () => {
        const height = sim.coalesceSize ? simLayout().contentLength : layout.contentLength;
        if (sim.coalesceSize && height === reported.current) return;
        reported.current = height;
        sim.sizeReports++;
        sim.props?.onContentSizeChange?.(sim.width, height);
      };
      if (sim.sizeLag) sim.reports.push({ due: sim.frames + sim.sizeLag, deliver });
      else deliver();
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
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => sim.reduceMotion }));
vi.mock('@/components/LoopMotion', () => ({ LoopMotion: ({ children }: any) => children, LoopClock: ({ children }: any) => children }));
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
const { SessionMessageHistory } = await import("@/session/SessionMessageHistory");
import { spacing } from "@/theme/tokens";
import { ProcessDisclosureViewport } from "@/session/useProcessDisclosureViewport";
import { MessageListRevealContext } from "@/session/messageListReveal";
import { buildMobileMessageRenderItems } from "@/session/messageRenderModel";
import { messageReadingPosition, clearMessageReadingPositions } from "@/session/messageReadingPosition";
import { MessageHistoryActive, MessageHistoryPositioning, MessageHistoryVisible } from "@/session/messageHistoryActivity";
import { companionEntryUsesReadMark, COMPANION_UNREAD_BACKFILL_PAGES, useCompanionEntry } from "@/session/companionEntryPosition";
import { companionProcessItems } from "@/session/companionConversationPresentation";
import { useCompanionSilentTurns } from "@/session/useCompanionSilentTurns";
import { projectCompanionSilentTurns } from "@/session/companionSilentTurns";
import { createSilentTurnGate } from "@cindy/maker-shared/silent-turn-fold";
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
  sim.reports = [];
  sim.believed = null;
  sim.losing = losing;
  sim.trailingGap = Platform.OS === 'android' ? spacing.lg : 0;
  sim.short = Number.POSITIVE_INFINITY;
  sim.queueing = false;
  sim.queued = null;
  sim.log = [];
  if (sim.glide) clearInterval(sim.glide);
  sim.glide = null;
  sim.glided = null;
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
      simFrame();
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
  const paint = (extra: Record<string, unknown>) => act(() => root.render(element(extra)));
  const frame = () => {
    act(() => { vi.advanceTimersByTime(16); });
    simFrame();
  };
  return { items, host, view, top, settle, paint, frame, rerender: (extra: Record<string, unknown>) => { act(() => root.render(element(extra))); settle(); }, unmount: () => act(() => root.unmount()) };
}

afterEach(() => {
  clearMessageReadingPositions();
  vi.useRealTimers();
});

const at = (id: string) => BASE + (Number(id.slice(1)) - 1) * 60_000;
const key = (id: string) => 'message-' + id;
const tall = (ids: string[], height = 420) => Object.fromEntries(ids.map(id => [key(id), height]));
const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => 'm' + String(from + i).padStart(2, '0'));

function touch(r: ReturnType<typeof open>, type: string, pageY: number) {
  act(() => { r.host.querySelector('[data-testid="message.workGroupToggle"]')!.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { pageY })); });
}
function drag(r: ReturnType<typeof open>, deltas: number[]) {
  const metrics = () => ({ contentOffset: { y: sim.offset }, contentSize: { height: simLayout().contentLength }, layoutMeasurement: { height: sim.viewport } });
  simStopGlide();
  simEvent('onScrollBeginDrag', 0);
  simDeliver();
  sim.believed = null;
  for (const delta of deltas) {
    sim.offset = Math.max(0, Math.min(simLayout().maxOffset, sim.offset + delta));
    simEmit();
  }
  act(() => { sim.props.onScrollEndDrag?.({ nativeEvent: { ...metrics(), velocity: { y: 0 } } }); });
  return r.settle();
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
      simFrame();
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
      expect(sim.trailingGap).toBeGreaterThan(0);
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
      simDeliver();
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

  it('loads no earlier messages when a row is opened, until the reader scrolls', () => {
    const messages = withTurn('m13', true);
    const onLoadEarlier = vi.fn();
    const r = openChat(messages, { canLoadEarlier: true, onLoadEarlier, loadEarlierProgressKey: 'page-1' });
    expect(onLoadEarlier).not.toHaveBeenCalled();
    act(() => r.host.querySelector<HTMLElement>('[data-testid="message.silentTurns"]')!.click());
    sim.heights.set('silent-turns-m13', 700);
    r.rerender({});
    sim.offset = Math.min(sim.offset + 200, simLayout().maxOffset);
    act(() => simEmit());
    r.settle(40);
    expect(r.host.querySelector('[data-row="silent-turns-m13"]')!.textContent).toContain('Question m13');
    expect(onLoadEarlier).not.toHaveBeenCalled();
    drag(r, [-300]);
    expect(onLoadEarlier).toHaveBeenCalledTimes(1);
    r.unmount();
  });

  it('folds a turn that was read open only after the reader is back at the latest message and has let go', () => {
    const r = openChat(withTurn('m13', false));
    r.settle();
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
    r.settle();
    const rowsWhenHeld: string[][] = [];
    sim.holdListSize = () => { rowsWhenHeld.push(rowKeys()); };
    r.rerender({ messages: withTurn('m13', true) });
    expect(rowKeys()).toContain('silent-turns-m13');
    expect(rowsWhenHeld).toHaveLength(1);
    expect(rowsWhenHeld[0]).toContain(key('m13'));
    r.unmount();
  });

  describe('folded while the reader is on another page', () => {
    const ROW = 'silent-turns-m07';
    const STAMPED_ROW = 62;
    const ROW_HEIGHT = 24;
    const openResident = () => {
      const messages = withTurn('m07', true);
      const opened = rows(messages);
      const silentTurns = {
        gate: createSilentTurnGate(), held: false, setRevealedAt() {}, release() {},
        leave: () => projectCompanionSilentTurns(opened, createSilentTurnGate()).items,
      };
      const r = open(messages, entry(at('m14')), {}, 0, 20, ({ visible = true, ...props }) => (
        <MessageHistoryVisible.Provider value={visible as boolean}>
          <SessionMessageHistory {...(props as any)} items={opened} silentTurns={silentTurns} companionThreadOptions={{ enabled: false }} />
        </MessageHistoryVisible.Provider>
      ));
      expect(rowKeys()).toContain(key('m07'));
      sim.heights.set(ROW, STAMPED_ROW);
      return r;
    };
    const away = { active: false, visible: false };
    const measureFoldedRow = (r: ReturnType<typeof open>, heightFirst: boolean) => {
      expect(rowKeys()).toContain(ROW);
      sim.heights.set(ROW, ROW_HEIGHT);
      if (heightFirst) r.rerender(away);
      sim.offset = simLayout().maxOffset - (STAMPED_ROW - ROW_HEIGHT);
      if (!heightFirst) r.paint(away);
      act(() => simEmit());
    };

    it.each([
      ['ios', 'with', false], ['android', 'with', false], ['ios', 'after', true], ['android', 'after', true],
    ] as const)('is at the latest message before the reader is back on %s when the list moves back %s its new height', (native, _order, heightFirst) => {
      const os = Platform.OS;
      (Platform as { OS: string }).OS = native;
      try {
        const r = openResident();
        expect(r.view().atLatest).toBe(true);
        r.rerender(away);
        measureFoldedRow(r, heightFirst);
        r.settle();
        expect(sim.offset).toBe(simLayout().maxOffset);
        r.paint({ active: false, visible: true });
        r.paint(entry(at('m14'), 'visit-2'));
        for (let frame = 0; frame < 60; frame++) {
          r.frame();
          expect(sim.offset).toBe(simLayout().maxOffset);
        }
        r.unmount();
      } finally {
        (Platform as { OS: string }).OS = os;
      }
    });

    it('stays at the message that was being read', () => {
      const r = openResident();
      drag(r, [-300]);
      const reading = r.view().firstVisible!.replace('message-', '');
      const top = r.top(reading);
      r.rerender(away);
      expect(rowKeys()).toContain(ROW);
      expect(r.top(reading)).toBe(top);
      const sent = sim.log.length;
      sim.heights.set(ROW, ROW_HEIGHT);
      r.rerender(away);
      act(() => simEmit());
      r.settle();
      r.rerender({});
      expect(sim.log.slice(sent)).toEqual([]);
      expect(r.view().atLatest).toBe(false);
      r.unmount();
    });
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

describe('opening a tool step while a task is running', () => {
  const row = (id: string, role: string, minute: number, content: unknown, extra: object = {}) => ({
    id, clientId: id, sessionId: 'task', role, toolUseId: null, agentMeta: null, content,
    createdAt: new Date(BASE + minute * 60_000).toISOString(), ...extra,
  }) as unknown as RemoteMessage;
  const step = (id: string, minute: number) => [
    row(id, 'tool_use', minute, { toolName: 'Bash', toolUseId: id, input: { command: 'echo ' + id } }, { toolUseId: id }),
    row(id + '-result', 'tool_result', minute + 0.01, 'line '.repeat(50), { toolUseId: id }),
  ];
  const thinking = (id: string, minute: number) => [row(id, 'thinking', minute, { text: 'First thought\nSecond thought' })];
  const card = (minute: number) => [row('card', 'tool_use', minute,
    { toolName: 'TodoWrite', toolUseId: 'card', input: { todos: [{ content: 'Next', status: 'pending' }] } }, { toolUseId: 'card' })];
  const answer = (minute: number) => [row('reply', 'assistant', minute, 'Reply')];
  const CLOSED = 96;
  const OPEN = 900;
  const CARD = 'todo-card';

  beforeEach(() => { sim.reduceMotion = false; sim.lag = 2; });
  afterEach(() => { sim.reduceMotion = true; sim.native = 'ios'; sim.lag = 0; sim.sizeLag = 0; sim.coalesceSize = false; sim.trailingGap = 0; Platform.OS = 'ios'; });

  let opened = 0;
  async function openTask(count: number, { work = step, streaming = true, after = [] as RemoteMessage[], props = {} as Record<string, unknown> } = {}) {
    const run = ++opened;
    let messages = [...conversation(count), ...work('work-' + run, count), ...after];
    const build = () => buildMobileMessageRenderItems(messages, { isSessionStreaming: streaming });
    const group = build().find(item => item.type === 'work_group')!.key;
    const shown = () => ({ items: build(), isSessionStreaming: streaming, ...props });
    const r = open(messages, { companion: false, ...shown() });
    const frame = async () => { r.frame(); await act(async () => {}); };
    const settle = async () => { for (let count = 0; count < 60; count++) await frame(); };
    sim.heights.set(group, CLOSED);
    r.paint(shown());
    await settle();
    const groupTop = () => {
      const layout = simLayout();
      return layout.top + layout.positions[sim.data.findIndex(item => item.key === group)]! - sim.offset;
    };
    const press = (id: string, index = 0) =>
      act(() => r.host.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)[index]!.click());
    const animate = async (from: number, to: number, extra: Record<string, unknown> = {}) => {
      const tops: number[] = [];
      for (const progress of [0.1, 0.3, 0.6, 0.9, 1]) {
        sim.heights.set(group, from + (to + 1 - from) * progress);
        r.paint({ ...shown(), ...extra });
        for (let count = 0; count < 3; count++) await frame();
        tops.push(groupTop());
      }
      sim.heights.set(group, to);
      r.paint({ ...shown(), ...extra });
      return [...tops, groupTop()];
    };
    const play = async (frames: number) => {
      let largest = 0;
      for (let count = 0; count < frames; count++) {
        const before = sim.offset;
        await frame();
        largest = Math.max(largest, Math.abs(sim.offset - before));
      }
      return largest;
    };
    const add = async (more: RemoteMessage[], tail: string, height: number) => {
      if (!messages.includes(more[0]!)) messages = [...messages, ...more];
      sim.heights.set(tail, height);
      r.paint({ ...shown(), readingTail: { clientId: more[0]!.clientId! } });
      await settle();
    };
    const later = card(count + 1);
    const reply = answer(count + 2);
    return {
      ...r, group, groupTop, press, animate, play, settle, shown,
      grow(height: number) { sim.heights.set(CARD, height); r.paint(shown()); },
      async resize(item: string, height: number) {
        sim.heights.set(item, height);
        messages = [...messages];
        r.paint(shown());
        await play(1);
      },
      dropDetails() {
        messages = messages.filter(message => message.role !== 'tool_result');
        r.paint(shown());
      },
      tap: (index = 0) => press('message.toolRowToggle', index),
      async openStep(index = 0) { this.tap(index); const tops = await animate(CLOSED, OPEN); await settle(); return tops; },
      closeStep(index = 0, height = CLOSED) {
        this.tap(index);
        sim.heights.set(group, height);
        r.paint(shown());
        return groupTop();
      },
      async cardWith(groupHeight: number, height: number, frames = 60) {
        sim.heights.set(group, groupHeight).set(CARD, height);
        messages = [...messages, ...later];
        r.paint({ ...shown(), readingTail: { clientId: 'card' } });
        await play(frames);
      },
      newCard: (height: number) => add(later, CARD, height),
      reply: (height: number) => add(reply, key('reply'), height),
    };
  }
  const LATEST = '[data-testid="message.jumpToLatestButton"], [data-testid="message.newMessageButton"]';
  const scrolls = () => sim.log.filter(entry => !entry.startsWith('index'));
  const following = async (r: Awaited<ReturnType<typeof openTask>>) => {
    const seen: boolean[] = [];
    for (const height of [40, 120, 280]) {
      await r.reply(height);
      const { atLatest, latestClear } = r.view();
      seen.push(atLatest && latestClear);
    }
    return seen;
  };
  const still = (count: number, value: number) => Array.from({ length: count }, () => value);

  const jumpToLatest = async (r: Awaited<ReturnType<typeof openTask>>) => {
    act(() => r.host.querySelector<HTMLElement>(LATEST)!.click());
    await r.play(120);
    expect(r.view()).toMatchObject({ atLatest: true, latestClear: true });
    expect(r.host.querySelector(LATEST)).toBeNull();
  };

  it.each([60, 400, 2560])('leaves the title where it was tapped when the step closes with %s pt of output below it, and follows again from the button', async height => {
    const r = await openTask(12);
    const start = r.groupTop();
    expect(r.view().atLatest).toBe(true);
    expect(await r.openStep()).toEqual(still(6, start));
    await r.newCard(height);
    expect(r.groupTop()).toBe(start);
    sim.log = [];
    expect(r.closeStep()).toBe(start);
    expect(await r.play(60)).toBe(0);
    await r.newCard(height + 200);
    expect(r.groupTop()).toBe(start);
    expect(scrolls()).toEqual([]);
    expect(r.host.querySelector(LATEST)).not.toBeNull();
    await jumpToLatest(r);
    if (height + 200 < sim.viewport) expect(await following(r)).toEqual([true, true, true]);
    r.unmount();
  });

  it.each([3, 12, 20, 24])('rests at the end in one step, keeps the title on screen and keeps following when the closed step ends %s pt from the end', async distance => {
    const r = await openTask(12);
    const start = r.groupTop();
    await r.openStep(); await r.newCard(distance);
    sim.log = [];
    expect(r.closeStep()).toBe(start - distance);
    expect(sim.offset).toBe(simLayout().maxOffset);
    expect(await r.play(130)).toBe(0);
    tapList(r);
    expect(await r.play(60)).toBe(0);
    expect(sim.log).not.toContain('glide');
    expect(r.host.querySelector(LATEST)).toBeNull();
    await r.newCard(200);
    expect(r.view()).toMatchObject({ atLatest: true, latestClear: true });
    expect(await following(r)).toEqual([true, true, true]);
    r.unmount();
  });

  it.each(['ios', 'android'] as const)('rests at the end in one step on %s when the content left after closing is too short to hold the title', async native => {
    sim.native = native;
    const r = await openTask(12);
    await r.openStep(); await r.newCard(60);
    await drag(r, [200, 200]);
    const before = sim.offset;
    expect(r.view().atLatest).toBe(false);
    r.closeStep();
    expect(sim.offset).toBe(simLayout().maxOffset);
    expect(sim.offset).toBeLessThan(before);
    expect(await r.play(60)).toBe(0);
    expect(sim.log).not.toContain('glide');
    r.unmount();
  });

  describe.each([1, 3, 12, 40])('when the list reports its new height %s frames late', late => {
    it.each([
      ['output lands, then the step grows', { output: 2, grows: 3, refresh: 8, more: 12 }],
      ['the step grows, then output lands', { output: 4, grows: 3, refresh: 8, more: 12 }],
      ['both land together', { output: 3, grows: 3, refresh: 8, more: 12 }],
      ['output keeps landing back to back', { output: 3, grows: 3, refresh: 4, more: 5 }],
    ])('keeps an opened step above a running reply in place: %s', async (_, at) => {
      const running = [...step('work-' + (opened + 1), 12), row('running', 'assistant', 12.5, 'Reply')];
      const r = await openTask(12, { work: () => running });
      const cards = (count: number, end = '') => Array.from({ length: count }, (_, i) =>
        row('late' + i, 'assistant', 13 + i * 0.1, 'Card ' + i + (i === 3 ? end : '')));
      let shown: RemoteMessage[] = [];
      const show = (messages = shown) => {
        shown = messages;
        for (const message of messages) sim.heights.set(key(message.clientId!), 200);
        r.paint({ ...r.shown(), items: buildMobileMessageRenderItems([...conversation(12), ...running, ...messages], { isSessionStreaming: true }) });
      };
      r.press('message.workGroupToggle');
      await r.settle();
      const start = r.groupTop();
      sim.sizeLag = late;
      r.tap();
      const tops = new Set<number>();
      for (let frame = 1; frame <= late + 20; frame++) {
        if (frame === at.grows) { sim.heights.set(r.group, OPEN); show(); }
        if (frame === at.output) show(cards(4));
        if (frame === at.refresh) show(cards(4, '.'));
        if (frame === at.more) show(cards(8, '.'));
        await r.play(1);
        tops.add(r.groupTop());
      }
      expect([...tops]).toEqual([start]);
      expect(r.host.querySelector(LATEST)).not.toBeNull();
      r.unmount();
    });
  });

  it('keeps the newest rows laid out only while an open step holds the list back', async () => {
    const r = await openTask(12);
    expect(sim.props.alwaysRender?.bottom).toBeUndefined();
    await r.openStep();
    expect(sim.props.alwaysRender?.bottom).toBe(6);
    await r.newCard(400);
    expect(sim.props.alwaysRender?.bottom).toBe(6);
    r.closeStep();
    await r.newCard(430);
    expect(sim.props.alwaysRender?.bottom).toBeUndefined();
    r.unmount();
  });

  it('keeps following when nothing arrived while the step was open', async () => {
    const r = await openTask(12);
    const start = r.groupTop();
    await r.openStep();
    sim.log = [];
    expect(r.closeStep()).toBe(start);
    await r.settle();
    expect(scrolls()).toEqual([]);
    expect(r.groupTop()).toBe(start);
    expect(await following(r)).toEqual([true, true, true]);
    r.unmount();
  });

  it('ends where a task ends whose steps were never opened, also when the reply outgrows the screen', async () => {
    const heights = [40, 120, 280, 700, 1500];
    const positions = async (r: Awaited<ReturnType<typeof openTask>>) => {
      const seen: { offset: number; atLatest: boolean }[] = [];
      for (const height of heights) {
        await r.reply(height);
        seen.push({ offset: sim.offset, atLatest: r.view().atLatest });
      }
      return seen;
    };
    const r = await openTask(12);
    await r.openStep(); r.closeStep(); await r.settle();
    const touched = await positions(r);
    r.unmount();
    clearMessageReadingPositions();
    const untouched = await openTask(12);
    expect(touched).toEqual(await positions(untouched));
    expect(touched.at(-1)!.atLatest).toBe(false);
    untouched.unmount();
  });

  it('stays where it was when the reader was not at the latest output before opening the step', async () => {
    const r = await openTask(12);
    await drag(r, [-60, -60]);
    const before = sim.offset;
    await r.openStep(); await r.newCard(60); r.closeStep(); await r.settle();
    expect(sim.offset).toBe(before);
    await r.reply(200);
    expect(sim.offset).toBe(before);
    r.unmount();
  });

  it('stays where the reader scrolled to while the step was open', async () => {
    const r = await openTask(12);
    await r.openStep(); await r.newCard(60);
    await drag(r, [-60, -60]);
    const before = sim.offset;
    r.closeStep(); await r.settle();
    expect(sim.offset).toBe(before);
    await r.reply(200);
    expect(sim.offset).toBe(before);
    r.unmount();
  });

  it('follows again when the reader scrolled away and then back to the end while the step was open', async () => {
    const r = await openTask(12);
    await r.openStep(); await r.newCard(60);
    await drag(r, [-60, -60]);
    await drag(r, Array(12).fill(300));
    expect(r.view().atLatest).toBe(true);
    r.closeStep(); await r.settle();
    expect(r.view().atLatest).toBe(true);
    expect(await following(r)).toEqual([true, true, true]);
    r.unmount();
  });

  it.each([[0, 1], [1, 0]])('leaves the titles where they are when two open steps close, step %s first', async (first, second) => {
    const r = await openTask(12, { work: (id, minute) => [...step(id + 'a', minute), ...step(id + 'b', minute + 0.1)] });
    const start = r.groupTop();
    r.tap(0); await r.animate(CLOSED, 500); await r.settle();
    r.tap(1); await r.animate(500, OPEN); await r.settle();
    await r.newCard(60);
    sim.log = [];
    r.tap(first); await r.animate(OPEN, 500); await r.settle();
    await r.newCard(90);
    expect(r.groupTop()).toBe(start);
    r.tap(second); await r.animate(500, CLOSED); await r.settle();
    expect(r.groupTop()).toBe(start);
    expect(scrolls()).toEqual([]);
    await jumpToLatest(r);
    expect(await following(r)).toEqual([true, true, true]);
    r.unmount();
  });

  describe.each(['work group', 'thinking line'])('with a %s', kind => {
    async function openLine() {
      if (kind === 'work group') return { r: await openTask(12, { streaming: false, after: [row('done', 'assistant', 12.5, 'Done', { agentMeta: { turnCompleted: true } })] }), toggle: 'message.workGroupToggle' };
      const r = await openTask(12, { work: (id, minute) => [...step(id, minute), ...thinking(id + '-thought', minute + 0.1)] });
      r.press('message.workGroupToggle'); await r.animate(CLOSED, CLOSED); await r.settle();
      await drag(r, [-60, 300]);
      return { r, toggle: 'message.workThinkingToggle' };
    }
    const openAndClose = async ({ r, toggle }: Awaited<ReturnType<typeof openLine>>, between: () => unknown) => {
      expect(r.view().atLatest).toBe(true);
      r.press(toggle); await r.animate(OPEN, OPEN); await r.settle();
      await r.newCard(60);
      await between();
      sim.log = [];
      const before = sim.offset;
      r.press(toggle); await r.animate(CLOSED, CLOSED);
      return { before, largest: await r.play(60) };
    };

    it('does not move when it closes', async () => {
      const line = await openLine();
      const { before, largest } = await openAndClose(line, () => {});
      expect(largest).toBe(0);
      expect(sim.offset).toBe(before);
      expect(scrolls()).toEqual([]);
      await jumpToLatest(line.r);
      expect(await following(line.r)).toEqual([true, true, true]);
      line.r.unmount();
    });

    it('stays where the reader scrolled to', async () => {
      const line = await openLine();
      const { before } = await openAndClose(line, () => drag(line.r, [-60, -60]));
      expect(sim.offset).toBe(before);
      await line.r.reply(200);
      expect(sim.offset).toBe(before);
      line.r.unmount();
    });
  });

  type Task = Awaited<ReturnType<typeof openTask>>;
  const tapList = (r: Task) => { touch(r, 'touchstart', 300); touch(r, 'touchend', 300); };
  async function staysThroughNewOutput(r: Task, shown = 400) {
    await r.play(100);
    const before = sim.offset;
    for (const more of [30, 60, 120, 300]) { r.grow(shown + more); await r.play(30); }
    await r.play(100);
    r.grow(shown + 360);
    await r.play(30);
    await r.reply(200);
    expect(sim.offset).toBe(before);
    expect(r.host.querySelector(LATEST)).not.toBeNull();
    return before;
  }

  describe.each(['ios', 'android'] as const)('with a list that scrolls like %s', native => {
    beforeEach(() => { sim.native = native; });

    async function closedTask() {
      const r = await openTask(12);
      await r.openStep(); await r.newCard(400); r.closeStep();
      expect(r.view().atLatest).toBe(false);
      return r;
    }

    it('stays where the reader drags to right after the step closed, and follows again from the button or the end', async () => {
      const r = await closedTask();
      await drag(r, [-60, -60]);
      await staysThroughNewOutput(r);
      await jumpToLatest(r);
      await drag(r, [-60, -60]);
      await staysThroughNewOutput(r, 800);
      await drag(r, Array(12).fill(300));
      expect(r.host.querySelector(LATEST)).toBeNull();
      expect(await following(r)).toEqual([true, true, true]);
      r.unmount();
    });

    it('does not move under a tap or a resting finger right after the step closed', async () => {
      const r = await closedTask();
      sim.log = [];
      tapList(r);
      touch(r, 'touchstart', 300);
      expect(await r.play(30)).toBe(0);
      touch(r, 'touchend', 300);
      expect(await r.play(30)).toBe(0);
      expect(scrolls()).toEqual([]);
      expect(r.host.querySelector(LATEST)).not.toBeNull();
      r.unmount();
    });

    it('does nothing more once the task is closed', async () => {
      const r = await closedTask();
      sim.log = [];
      r.unmount();
      await r.play(100);
      expect(sim.log).toEqual([]);
    });

    it('keeps following after an ordinary tap at the latest output', async () => {
      const r = await openTask(12);
      await r.newCard(60);
      sim.log = [];
      const before = sim.offset;
      tapList(r);
      await r.play(30);
      expect(sim.log).toEqual([]);
      expect(sim.offset).toBe(before);
      expect(await following(r)).toEqual([true, true, true]);
      r.unmount();
    });

    it('stays where the reader scrolled to by hand', async () => {
      const r = await openTask(12);
      await r.newCard(400);
      await drag(r, [-120, -120]);
      const before = sim.offset;
      sim.log = [];
      await r.reply(200);
      expect(sim.offset).toBe(before);
      expect(scrolls()).toEqual([]);
      expect(r.host.querySelector(LATEST)).not.toBeNull();
      r.unmount();
    });

    it('returns to the latest output when the reader sends a message', async () => {
      const r = await openTask(12);
      await r.newCard(400);
      await drag(r, [-120, -120]);
      r.paint({ ...r.shown(), followLatestRequestKey: 'sent' });
      await r.play(120);
      expect(r.view().atLatest).toBe(true);
      expect(r.host.querySelector(LATEST)).toBeNull();
      r.unmount();
    });

    it('returns to the latest output from the button, and a tap on the way does not add a scroll', async () => {
      const r = await openTask(12);
      await r.newCard(400);
      await drag(r, [-120, -120]);
      await jumpToLatest(r);
      await drag(r, [-120, -120]);
      act(() => r.host.querySelector<HTMLElement>(LATEST)!.click());
      await r.play(3);
      sim.log = [];
      touch(r, 'touchstart', 300);
      await r.play(3);
      expect(sim.log).toEqual([]);
      touch(r, 'touchend', 300);
      await r.play(120);
      expect(await following(r)).toEqual([true, true, true]);
      r.unmount();
    });
  });

  it.each(['touchend', 'touchcancel'])('does not move under a finger resting while the step closes, nor after %s', async lift => {
    const r = await openTask(12);
    await r.openStep(); await r.newCard(400);
    touch(r, 'touchstart', 300);
    const before = sim.offset;
    r.closeStep();
    await r.play(40);
    touch(r, lift, 300);
    await r.play(20);
    await r.newCard(430);
    expect(sim.offset).toBe(before);
    expect(r.host.querySelector(LATEST)).not.toBeNull();
    r.unmount();
  });

  it('stays put and keeps the way back to the latest output when a finger lifts while another step is still open', async () => {
    const r = await openTask(12, { work: (id, minute) => [...step(id + 'a', minute), ...step(id + 'b', minute + 0.1)] });
    r.tap(0); await r.animate(CLOSED, 500); await r.settle();
    r.tap(1); await r.animate(500, OPEN); await r.settle();
    await r.newCard(400);
    touch(r, 'touchstart', 300);
    r.closeStep(0, 500);
    await r.newCard(700);
    const before = sim.offset;
    touch(r, 'touchend', 300);
    await r.play(40);
    expect(sim.offset).toBe(before);
    expect(r.host.querySelector(LATEST)).not.toBeNull();
    r.unmount();
  });

  it('does not move when the step closes while earlier messages load', async () => {
    const r = await openTask(12);
    await r.openStep(); await r.newCard(400);
    let loaded = () => {};
    const onLoadEarlier = vi.fn(() => new Promise<void>(done => { loaded = done; }));
    const history = { onLoadEarlier, canLoadEarlier: true, loadEarlierProgressKey: 'page-1' };
    r.paint({ ...r.shown(), ...history });
    act(() => { simEmit(); });
    await r.play(20);
    expect(onLoadEarlier).toHaveBeenCalledTimes(1);
    const before = sim.offset;
    r.tap(); await r.animate(CLOSED, CLOSED, history);
    await r.play(40);
    expect(sim.offset).toBe(before);
    await act(async () => { loaded(); });
    await r.play(120);
    await r.newCard(430);
    expect(sim.offset).toBe(before);
    r.unmount();
  });

  it('keeps the title where it is when the step is opened and closed again right after closing', async () => {
    const r = await openTask(12);
    const start = r.groupTop();
    await r.openStep(); await r.newCard(400);
    sim.log = [];
    r.closeStep();
    await r.play(3);
    r.tap(); await r.play(12);
    expect(await r.animate(CLOSED, OPEN)).toEqual(still(6, start));
    r.closeStep(); await r.settle();
    expect(r.groupTop()).toBe(start);
    expect(scrolls()).toEqual([]);
    r.unmount();
  });

  it('does not scroll a task the reader has left', async () => {
    const r = await openTask(12);
    await r.openStep(); await r.newCard(400); r.closeStep();
    await r.play(3);
    const before = sim.offset;
    sim.log = [];
    r.paint({ ...r.shown(), active: false });
    await r.play(60);
    sim.heights.set(CARD, 700);
    r.paint({ ...r.shown(), active: false });
    await r.play(60);
    expect(scrolls()).toEqual([]);
    expect(sim.offset).toBe(before);
    r.unmount();
  });

  it('does not move when the details of an open step disappear', async () => {
    const r = await openTask(12, { work: (id, minute) => [
      row(id, 'tool_use', minute, { toolName: 'collab:wait', toolUseId: id, input: {} }, { toolUseId: id }),
      row(id + '-result', 'tool_result', minute + 0.01, 'Waiting for the helper', { toolUseId: id }),
    ] });
    await r.openStep(); await r.newCard(400);
    expect(r.host.textContent).toContain('Waiting for the helper');
    r.dropDetails();
    expect(r.host.textContent).not.toContain('Waiting for the helper');
    expect(r.host.querySelectorAll('[data-testid="message.toolRowToggle"]')).toHaveLength(1);
    const before = sim.offset;
    await r.animate(CLOSED, CLOSED);
    expect(await r.play(80)).toBe(0);
    expect(sim.offset).toBe(before);
    expect(r.host.querySelector(LATEST)).not.toBeNull();
    r.unmount();
  });

  it('leaves the title where it was tapped with reduce motion', async () => {
    sim.reduceMotion = true;
    const r = await openTask(12);
    const start = r.groupTop();
    r.tap(); await r.animate(OPEN, OPEN); await r.settle();
    await r.newCard(400);
    sim.log = [];
    expect(r.closeStep()).toBe(start);
    await r.settle();
    expect(r.groupTop()).toBe(start);
    expect(scrolls()).toEqual([]);
    r.unmount();
  });

  it.each([OPEN, 180])('follows new output again after a step opened to %s pt closes in a task shorter than the screen', async height => {
    const arriving = [40, 120, 200, 280, 700, 1500];
    const views = async (task: Task) => {
      const seen: { offset: number; atLatest: boolean; latestClear: boolean }[] = [];
      for (const size of arriving) {
        await task.reply(size);
        const { atLatest, latestClear } = task.view();
        seen.push({ offset: sim.offset, atLatest, latestClear });
      }
      return seen;
    };
    const r = await openTask(2);
    r.tap(); await r.animate(CLOSED, height); await r.settle();
    r.tap(); await r.animate(height, CLOSED); await r.settle();
    const afterClosing = await views(r);
    r.unmount();
    clearMessageReadingPositions();
    const neverOpened = await openTask(2);
    expect(afterClosing).toEqual(await views(neverOpened));
    expect(afterClosing.slice(0, 4).every(view => view.atLatest && view.latestClear)).toBe(true);
    neverOpened.unmount();
  });

  it.each([12, 2])('leaves an open step where it is until the reader returns to the end of a task with %s messages', async count => {
    const r = await openTask(count);
    await r.openStep();
    const start = r.groupTop();
    await r.newCard(200); await r.newCard(500);
    expect(r.groupTop()).toBe(start);
    await drag(r, [-60, -60]);
    const away = r.groupTop();
    await r.newCard(800);
    expect(r.groupTop()).toBe(away);
    await drag(r, Array(12).fill(300));
    for (const height of [1000, 1400]) {
      await r.newCard(height);
      expect(r.view()).toMatchObject({ atLatest: true, latestClear: true });
    }
    r.unmount();
  });

  describe('when the first new output lands with the step', () => {
    const jump = (r: Awaited<ReturnType<typeof openTask>>) => r.host.querySelector<HTMLElement>('[data-testid="message.jumpToLatestButton"], [data-testid="message.newMessageButton"]');

    it.each([OPEN, 200, CLOSED])('keeps the step where it was tapped when it is %s pt tall as the output lands, and the button returns to the end', async height => {
      const r = await openTask(12);
      const start = r.groupTop();
      r.tap(); await r.play(3); await r.cardWith(height, 104, 8);
      expect(r.groupTop()).toBe(start);
      await r.animate(height, OPEN); await r.newCard(400);
      expect(r.groupTop()).toBe(start);
      expect(r.view().atLatest).toBe(false);
      expect(jump(r)).not.toBeNull();
      act(() => jump(r)!.click()); await r.settle();
      expect(r.view()).toMatchObject({ atLatest: true, latestClear: true });
      expect(jump(r)).toBeNull();
      expect(await following(r)).toEqual([true, true, true]);
      r.unmount();
    });

    it.each([['refreshes without growing', 40], ['grows', 80]])('keeps the step where it was tapped when the running reply %s before the step opens', async (_, to) => {
      const r = await openTask(12, { after: [row('running', 'assistant', 12.5, 'Reply')] });
      await r.resize(key('running'), 40); await r.settle();
      const start = r.groupTop();
      expect(r.view().atLatest).toBe(true);
      r.press('message.workGroupToggle'); await r.play(6);
      await r.resize(key('running'), to); await r.play(24);
      await r.cardWith(CLOSED, 900, 30);
      expect(r.groupTop()).toBe(start);
      await r.animate(CLOSED, OPEN); await r.settle();
      expect(r.groupTop()).toBe(start);
      expect(jump(r)).not.toBeNull();
      act(() => jump(r)!.click()); await r.settle();
      expect(r.view()).toMatchObject({ atLatest: true, latestClear: true });
      expect(await following(r)).toEqual([true, true, true]);
      r.unmount();
    });

    it('does not scroll a task that fit the screen when the running reply grows and the output lands before the step opens', async () => {
      const r = await openTask(1, { after: [row('running', 'assistant', 1.5, 'Reply')] });
      await r.resize(key('running'), 40); await r.settle();
      expect(simLayout().maxOffset).toBe(0);
      r.press('message.workGroupToggle'); await r.play(6);
      await r.resize(key('running'), 80); await r.play(24);
      expect(simLayout().maxOffset).toBe(0);
      await r.cardWith(CLOSED, 900, 30); await r.animate(CLOSED, OPEN); await r.settle();
      expect(sim.offset).toBe(0);
      expect(r.groupTop()).toBeGreaterThan(0);
      expect(jump(r)).not.toBeNull();
      act(() => jump(r)!.click()); await r.settle();
      expect(r.view()).toMatchObject({ atLatest: true, latestClear: true });
      r.unmount();
    });

    it('keeps the step where it was tapped when the output arrives a while later', async () => {
      const r = await openTask(12);
      const start = r.groupTop();
      await r.openStep(); await r.newCard(104); await r.newCard(400);
      expect(r.groupTop()).toBe(start);
      expect(jump(r)).not.toBeNull();
      r.unmount();
    });

    it('keeps the step where it was tapped when the output lands 1070 ms after the tap and before the step opens', async () => {
      const r = await openTask(12);
      const start = r.groupTop();
      r.tap(); await r.play(66); await r.cardWith(CLOSED, 900, 8);
      expect(r.groupTop()).toBe(start);
      await r.animate(CLOSED, OPEN); await r.settle();
      expect(r.groupTop()).toBe(start);
      expect(jump(r)).not.toBeNull();
      r.unmount();
    });

    it('offers the way back to the end when opening the step changed no height and output lands right after', async () => {
      const r = await openTask(12);
      const start = r.groupTop();
      r.tap(); await r.play(6); await r.cardWith(CLOSED, 900);
      expect(r.groupTop()).toBe(start);
      expect(r.view().atLatest).toBe(false);
      expect(jump(r)).not.toBeNull();
      act(() => jump(r)!.click()); await r.settle();
      expect(r.view()).toMatchObject({ atLatest: true, latestClear: true });
      expect(jump(r)).toBeNull();
      expect(await following(r)).toEqual([true, true, true]);
      r.unmount();
    });

    it.each([6, 130])('keeps the step of a short task where it was tapped when only the total height was reported %s frames before output lands', async wait => {
      const r = await openTask(2);
      r.tap(); act(() => sim.props.onContentSizeChange(sim.width, simLayout().contentLength)); await r.play(wait);
      await r.cardWith(CLOSED, 400);
      expect(sim.offset).toBe(0);
      expect(jump(r)).not.toBeNull();
      r.unmount();
    });

    it.each([1, 3, 12])('keeps the step of a short task where it was tapped when the list reports %s frames late that the step outgrew the screen', async late => {
      const r = await openTask(2);
      sim.sizeLag = late;
      r.tap(); await r.cardWith(OPEN, 60, late + 30);
      expect(simLayout().maxOffset).toBeGreaterThan(0);
      expect(sim.offset).toBe(0);
      expect(jump(r)).not.toBeNull();
      r.unmount();
    });

    it('keeps the step where it was tapped when nothing was measured for longer than the opening and output lands first', async () => {
      const r = await openTask(12);
      const start = r.groupTop();
      r.tap(); await r.play(130); await r.cardWith(CLOSED, 400, 8);
      expect(r.groupTop()).toBe(start);
      await r.animate(CLOSED, OPEN); await r.settle();
      expect(r.groupTop()).toBe(start);
      expect(jump(r)).not.toBeNull();
      r.unmount();
    });

    it('leaves the title where it was tapped when the step closed in the same update', async () => {
      const r = await openTask(12);
      await r.openStep();
      const start = r.groupTop();
      r.tap(); await r.play(20); await r.cardWith(CLOSED, 104);
      expect(r.groupTop()).toBe(start);
      expect(jump(r)).not.toBeNull();
      r.unmount();
    });

    it.each([200, CLOSED])('returns a reader at the end to the latest output when it lands with the closing step at %s pt', async height => {
      const r = await openTask(12);
      r.tap(); await r.animate(CLOSED, 300); await r.newCard(104);
      act(() => jump(r)!.click()); await r.settle();
      expect(r.view().atLatest).toBe(true);
      r.tap(); await r.play(2); sim.heights.set(r.group, height); await r.reply(200);
      if (height !== CLOSED) await r.animate(height, CLOSED);
      await r.settle();
      expect(r.view()).toMatchObject({ atLatest: true, latestClear: true });
      expect(jump(r)).toBeNull();
      await r.reply(280);
      expect(r.view()).toMatchObject({ atLatest: true, latestClear: true });
      r.unmount();
    });

    it.each([['within the opening', 0, 0], ['later', 45, 60]])('keeps following a short task whose new output fit beside the open step and outgrows the screen %s', async (_when, before, after) => {
      const r = await openTask(2);
      r.tap(); await r.animate(CLOSED, 140); await r.play(before);
      await r.cardWith(140, 80, after);
      expect(simLayout().maxOffset).toBe(0);
      expect(r.view().atLatest).toBe(true);
      await r.play(10);
      for (const height of [160, 200, 240, 280]) {
        await r.newCard(height);
        expect(simLayout().maxOffset).toBeGreaterThan(0);
        expect(sim.offset).toBe(simLayout().maxOffset);
        expect(r.view()).toMatchObject({ atLatest: true, latestClear: true });
        expect(jump(r)).toBeNull();
      }
      r.unmount();
    });

    describe.each(['ios', 'android'] as const)('on %s when a step opened above the keyboard outgrows the space left', platform => {
      beforeEach(() => { sim.native = platform; Platform.OS = platform; });
      afterEach(() => { sim.viewport = 640; });
      const resizeViewport = async (r: Task, height: number) => {
        sim.viewport = height;
        act(() => sim.props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: sim.width, height } } }));
        r.paint(r.shown());
        await r.play(30);
      };
      const openAboveKeyboard = async (options?: Parameters<typeof openTask>[1], toggle = 'message.toolRowToggle') => {
        const r = await openTask(2, options);
        await resizeViewport(r, 400);
        expect(r.view().atLatest).toBe(true);
        const start = r.groupTop();
        r.press(toggle); await r.animate(CLOSED, 200); await r.play(30);
        expect(simLayout().maxOffset).toBeGreaterThan(0);
        expect(r.groupTop()).toBe(start);
        expect(jump(r)).not.toBeNull();
        return { r, start };
      };

      it('follows output past the screen without a flash of the button once the page fits with the keyboard gone', async () => {
        const { r } = await openAboveKeyboard();
        await resizeViewport(r, 640);
        expect(simLayout().maxOffset).toBe(0);
        expect(jump(r)).toBeNull();
        for (const height of [320, 400]) {
          await r.cardWith(200, height, 0);
          const flashes: boolean[] = [];
          for (let count = 0; count < 60; count++) {
            await r.play(1);
            flashes.push(jump(r) !== null);
          }
          expect(flashes).not.toContain(true);
          expect(simLayout().maxOffset).toBeGreaterThan(0);
          expect(r.view()).toMatchObject({ atLatest: true, latestClear: true });
        }
        r.unmount();
      });

      it('follows a growing reply past the screen when the total height is reported late with the keyboard gone', async () => {
        const { r } = await openAboveKeyboard({
          props: { conversationHeader: createElement('div') }, after: [row('running', 'assistant', 2.5, 'Reply')],
        }, 'message.workGroupToggle');
        await r.resize(key('running'), 40); await r.play(30);
        const total = simLayout().contentLength;
        await resizeViewport(r, 640);
        expect(simLayout()).toMatchObject({ contentLength: total, maxOffset: 0 });
        expect(total).toBeGreaterThan(400);
        sim.sizeLag = 3; sim.coalesceSize = true;
        await r.resize(key('running'), 60);
        expect(simLayout().maxOffset).toBe(0);
        expect(jump(r)).toBeNull();
        for (const height of [400, 480]) {
          await r.resize(key('running'), height); await r.play(60);
          expect(simLayout().maxOffset).toBeGreaterThan(0);
          expect(r.view()).toMatchObject({ atLatest: true, latestClear: true });
          expect(jump(r)).toBeNull();
        }
        r.unmount();
      });

      it('keeps the title where it was tapped when output lands with the keyboard still up', async () => {
        const { r, start } = await openAboveKeyboard();
        await r.cardWith(200, 320);
        expect(r.groupTop()).toBe(start);
        expect(jump(r)).not.toBeNull();
        r.unmount();
      });

      it('keeps the title where it was tapped when output lands with the keyboard gone before the step is measured', async () => {
        const r = await openTask(2);
        await resizeViewport(r, 400);
        r.tap(); await r.play(6);
        await resizeViewport(r, 640);
        await r.cardWith(CLOSED, 700);
        expect(sim.offset).toBe(0);
        await r.animate(CLOSED, 200); await r.settle();
        expect(sim.offset).toBe(0);
        expect(jump(r)).not.toBeNull();
        r.unmount();
      });

      it('holds the title again when the rest of the step loads past the screen with the keyboard gone', async () => {
        const { r } = await openAboveKeyboard();
        await resizeViewport(r, 640);
        await r.animate(200, OPEN); await r.settle();
        expect(simLayout().maxOffset).toBeGreaterThan(0);
        expect(sim.offset).toBe(0);
        expect(jump(r)).not.toBeNull();
        r.unmount();
      });
    });

    describe.each([['ios', 1], ['ios', 3], ['ios', 12], ['android', 1], ['android', 3], ['android', 12]] as const)('on %s when new output beside an open step in a short task is measured %s frames after it is estimated', (platform, late) => {
      beforeEach(() => { Platform.OS = platform; sim.trailingGap = platform === 'android' ? 16 : 0; });
      async function landEstimated(room: number, measured: number) {
        const props = { itemsStructureKey: 'before' };
        const r = await openTask(2, { props });
        const space = simLayout().top - (simStyle().paddingTop ?? 0);
        r.tap(); await r.play(6);
        sim.heights.set(r.group, CLOSED + space + sim.trailingGap - room); r.paint(r.shown()); await r.play(6);
        expect(simLayout().maxOffset).toBe(0);
        sim.sizeLag = late + 1;
        sim.coalesceSize = true;
        props.itemsStructureKey = 'card';
        const shown = [jump(r) !== null];
        const watch = async (frames: number) => {
          for (let count = 0; count < frames; count++) {
            await r.play(1);
            if (shown.at(-1) !== (jump(r) !== null)) shown.push(jump(r) !== null);
          }
        };
        await r.cardWith(sim.heights.get(r.group)!, 100, 0);
        await watch(late);
        const reports = sim.sizeReports;
        sim.heights.set(CARD, measured);
        r.paint(r.shown());
        await watch(60);
        return Object.assign(r, { buttons: shown, reports: sim.sizeReports - reports });
      }

      it.each([[3, 87], [30, 60], [60, 30], [30, 70], [4, 96], [30, 40]])('keeps following when the estimate overflowed by %s pt but the output is %s pt and fits', async (over, measured) => {
        const r = await landEstimated(100 - over, measured);
        expect(simLayout().maxOffset).toBe(0);
        expect(r.buttons).toEqual([false]);
        if (measured === 40) expect(r.reports).toBe(0);
        await r.play(130);
        for (const height of [160, 240, 400]) {
          await r.newCard(height);
          expect(r.view()).toMatchObject({ atLatest: true, latestClear: true });
          expect(jump(r)).toBeNull();
        }
        r.unmount();
      });

      it.each([[70, 74], [70, 90], [96, 104]])('keeps following without a flash of the button when %s pt are free and the output is %s pt', async (room, measured) => {
        const r = await landEstimated(room, measured);
        expect(simLayout().maxOffset).toBeGreaterThan(0);
        expect(sim.offset).toBe(simLayout().maxOffset);
        expect(r.buttons).toEqual([false]);
        r.unmount();
      });

      it.each([6, 130])('keeps following when the first output lands past the screen at once, %s frames after the step', async wait => {
        const r = await openTask(2);
        r.tap(); await r.animate(CLOSED, 140); await r.play(wait);
        expect(simLayout().maxOffset).toBe(0);
        await r.cardWith(140, 520, 0);
        for (const height of [520, 900]) {
          await r.newCard(height);
          expect(r.view()).toMatchObject({ atLatest: true, latestClear: true });
        }
        expect(jump(r)).toBeNull();
        r.unmount();
      });

      it('does not hold output that is estimated and measured to end exactly at the end of the screen', async () => {
        const r = await landEstimated(100, 100);
        expect(simLayout().maxOffset).toBe(0);
        expect(r.buttons).toEqual([false]);
        r.unmount();
      });

      it('keeps following when the estimate fit but the output does not', async () => {
        const r = await landEstimated(130, 220);
        expect(simLayout().maxOffset).toBeGreaterThan(0);
        expect(sim.offset).toBe(simLayout().maxOffset);
        expect(r.buttons).toEqual([false]);
        expect(r.view()).toMatchObject({ atLatest: true, latestClear: true });
        r.unmount();
      });
    });

    it.each([8, 130])('keeps following a short task when the second of two open steps closes and the page fits again, output landing %s frames later', async wait => {
      const r = await openTask(1, { work: (id, minute) => [...step(id + 'a', minute), ...step(id + 'b', minute + 0.1)] });
      r.tap(0); await r.resize(r.group, 200); await r.settle();
      expect(simLayout().maxOffset).toBe(0);
      r.tap(1); await r.resize(r.group, OPEN); await r.settle();
      expect(simLayout().maxOffset).toBeGreaterThan(0);
      expect(sim.offset).toBe(0);
      expect(jump(r)).not.toBeNull();
      r.tap(1); await r.resize(r.group, 200); await r.play(wait);
      expect(simLayout().maxOffset).toBe(0);
      expect(jump(r)).toBeNull();
      await r.cardWith(200, 520, 0);
      expect(jump(r)).toBeNull();
      for (const height of [520, 900]) {
        await r.newCard(height);
        expect(sim.offset).toBe(simLayout().maxOffset);
        expect(sim.offset).toBeGreaterThan(0);
        expect(jump(r)).toBeNull();
      }
      r.unmount();
    });

    it.each([8, 130])('keeps the step where it was tapped when its first part fits and the rest loads %s frames later and outgrows the screen', async wait => {
      const r = await openTask(1);
      r.tap(); await r.resize(r.group, 200); await r.play(wait);
      expect(simLayout().maxOffset).toBe(0);
      await r.resize(r.group, OPEN); await r.settle();
      expect(simLayout().maxOffset).toBeGreaterThan(0);
      expect(sim.offset).toBe(0);
      expect(r.groupTop()).toBeGreaterThan(0);
      expect(jump(r)).not.toBeNull();
      r.unmount();
    });

    it.each([['bit by bit', 8], ['at once, long after the tap', 130]])('keeps the step where it was tapped when a short reply landed first and the step then outgrows the screen %s', async (_how, wait) => {
      const r = await openTask(1);
      r.tap(); await r.play(6); await r.cardWith(CLOSED, 40, wait);
      expect(simLayout().maxOffset).toBe(0);
      if (wait === 8) await r.animate(CLOSED, OPEN);
      else await r.resize(r.group, OPEN);
      await r.settle();
      expect(simLayout().maxOffset).toBeGreaterThan(0);
      expect(sim.offset).toBe(0);
      expect(r.groupTop()).toBeGreaterThan(0);
      expect(jump(r)).not.toBeNull();
      r.unmount();
    });

    it.each([6, 130])('keeps following a short task when the reply already below the open step starts growing past the screen %s frames later', async wait => {
      const r = await openTask(1, { after: [row('running', 'assistant', 1.5, 'Reply')] });
      await r.resize(key('running'), 40); r.press('message.workGroupToggle'); await r.settle();
      r.tap(); await r.animate(CLOSED, 300); await r.play(wait);
      for (const height of [80, 160, 240]) {
        await r.resize(key('running'), height); await r.play(8);
        expect(sim.offset).toBe(simLayout().maxOffset);
      }
      expect(sim.offset).toBeGreaterThan(0);
      expect(jump(r)).toBeNull();
      r.unmount();
    });

    it('does not move a reader who was not at the end', async () => {
      const r = await openTask(12);
      await drag(r, [-60, -60]);
      const before = sim.offset;
      r.tap(); await r.cardWith(OPEN, 104); await r.newCard(400);
      expect(sim.offset).toBe(before);
      expect(jump(r)).not.toBeNull();
      r.unmount();
    });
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
