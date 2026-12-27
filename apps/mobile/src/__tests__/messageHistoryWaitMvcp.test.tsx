// @vitest-environment jsdom
import { StrictMode, act, createElement, useImperativeHandle, useLayoutEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildMobileMessageRenderItems } from '@/session/messageRenderModel';
import { PaneViewportProvider } from '@/platform/AdaptiveWindowContext';
import { noteLocalSend } from '@/session/localSendMotion';
import { pendingSendItemKey } from '@/session/pendingSendItems';
import type { MobileMessageRenderItem } from '@/session/messageRenderModel';
import type { RemoteMessage } from '@/session/types';

type MvcpProp = false | { data?: boolean; size?: boolean } | undefined;

interface DeferredScrollEntry {
  token: number;
  run: () => void;
}

interface CommitRecord {
  dataLength: number;
  firstKey: string | null;
  mvcp: MvcpProp;
  hasLoadEarlierHeader: boolean;
}

const platformState = vi.hoisted(() => ({ os: 'android' as 'android' | 'ios' }));

const listHarness = vi.hoisted(() => {
  const sizes = new Map<string, number>();
  const textRuns = new Set<(event: unknown) => void>();
  const commits: CommitRecord[] = [];
  const scrollToOffsetCalls: number[] = [];
  const executedScrollOffsets: number[] = [];
  const scrollItemIntoViewCalls: unknown[] = [];
  const runWhenReadyQueue: DeferredScrollEntry[] = [];
  let latestProps: any = null;
  let frameHandlers: any = null;
  let data: MobileMessageRenderItem[] = [];
  let mvcp: MvcpProp = undefined;
  let viewportHeight = 800;
  let headerHeight = 0;
  let scrollOffset = 0;
  let ignoreScrollFromMVCP = false;
  let ignoreMvcpTimer: ReturnType<typeof setTimeout> | null = null;
  let scheduleDelay: (fn: () => void, ms: number) => ReturnType<typeof setTimeout> = (fn) => {
    fn();
    return 0 as unknown as ReturnType<typeof setTimeout>;
  };
  let imperativeScrollToken = 0;
  let pendingScrollResolve: (() => void) | null = null;
  let autoEchoNativeScroll = true;
  let scrollToEndCount = 0;
  let scrollToIndexCount = 0;

  const sizeOf = (item: MobileMessageRenderItem) => sizes.get(item.key) ?? 100;
  const contentHeight = () => headerHeight + data.reduce((sum, item) => sum + sizeOf(item), 0);
  const positionAtIndex = (index: number): number | undefined => {
    if (index < 0 || index >= data.length) return undefined;
    let offset = 0;
    for (let i = 0; i < index; i += 1) offset += sizeOf(data[i]);
    return offset;
  };
  const positionByKey = (key: string): number | undefined => {
    const idx = data.findIndex((item) => item.key === key);
    return idx === -1 ? undefined : positionAtIndex(idx);
  };
  const makeScrollEvent = (offsetY = scrollOffset) => ({
    nativeEvent: {
      contentOffset: { x: 0, y: offsetY },
      contentSize: { width: 402, height: contentHeight() },
      layoutMeasurement: { width: 402, height: viewportHeight },
    },
  });
  const getState = () => {
    const total = contentHeight();
    let start = -1;
    let cursor = 0;
    for (let i = 0; i < data.length; i += 1) {
      const next = cursor + sizeOf(data[i]);
      if (next > scrollOffset) {
        start = i;
        break;
      }
      cursor = next;
    }
    return {
      contentLength: total,
      data,
      isAtEnd: total - viewportHeight - scrollOffset <= 2,
      isAtStart: scrollOffset <= 2,
      isNearStart: scrollOffset <= viewportHeight * 2,
      positionAtIndex,
      positionByKey,
      scroll: scrollOffset,
      scrollLength: viewportHeight,
      sizeAtIndex: (index: number) => (index >= 0 && index < data.length ? sizeOf(data[index]) : undefined),
      start,
    };
  };
  const armIgnoreScrollFromMvcp = () => {
    ignoreScrollFromMVCP = true;
    if (ignoreMvcpTimer !== null) clearTimeout(ignoreMvcpTimer);
    ignoreMvcpTimer = scheduleDelay(() => {
      ignoreMvcpTimer = null;
      ignoreScrollFromMVCP = false;
      const queued = runWhenReadyQueue.splice(0);
      for (const entry of queued) {
        if (entry.token === imperativeScrollToken) {
          entry.run();
        }
      }
    }, 100);
  };
  const queueOrRunScroll = (offset: number) => {
    scrollToOffsetCalls.push(offset);
    imperativeScrollToken += 1;
    const token = imperativeScrollToken;
    const execute = () => {
      if (token !== imperativeScrollToken) return;
      executedScrollOffsets.push(offset);
      scrollOffset = Math.max(0, offset);
      if (autoEchoNativeScroll) {
        latestProps?.onScroll?.(makeScrollEvent(scrollOffset));
      }
      const resolve = pendingScrollResolve;
      pendingScrollResolve = null;
      resolve?.();
    };
    return new Promise<void>((resolve) => {
      pendingScrollResolve = resolve;
      if (ignoreScrollFromMVCP) {
        runWhenReadyQueue.push({ token, run: execute });
      } else {
        execute();
      }
    });
  };

  return {
    reset() {
      textRuns.clear();
      sizes.clear();
      commits.length = 0;
      scrollToOffsetCalls.length = 0;
      executedScrollOffsets.length = 0;
      scrollItemIntoViewCalls.length = 0;
      runWhenReadyQueue.length = 0;
      latestProps = null;
      frameHandlers = null;
      data = [];
      mvcp = undefined;
      viewportHeight = 800;
      headerHeight = 0;
      scrollOffset = 0;
      ignoreScrollFromMVCP = false;
      if (ignoreMvcpTimer !== null) {
        clearTimeout(ignoreMvcpTimer);
        ignoreMvcpTimer = null;
      }
      imperativeScrollToken = 0;
      pendingScrollResolve = null;
      autoEchoNativeScroll = true;
      scrollToEndCount = 0;
      scrollToIndexCount = 0;
    },
    setTimerScheduler(scheduler: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>) {
      scheduleDelay = scheduler;
    },
    onFrameMount(handlers: any) {
      frameHandlers = handlers;
    },
    onRender(props: any) {
      latestProps = props;
      data = props.data;
      mvcp = props.maintainVisibleContentPosition;
      const headerChildren = props.ListHeaderComponent?.props?.children;
      const hasLoadEarlierHeader = Array.isArray(headerChildren)
        ? headerChildren.some((child: any) => child?.props?.testID === 'message.loadEarlierButton')
        : headerChildren?.props?.testID === 'message.loadEarlierButton';
      headerHeight = hasLoadEarlierHeader ? 32 : 0;
      commits.push({
        dataLength: data.length,
        firstKey: data[0]?.key ?? null,
        mvcp,
        hasLoadEarlierHeader,
      });
    },
    emitMetrics() {
      latestProps?.onMetricsChange?.({ headerSize: headerHeight, footerSize: 0 });
    },
    textRuns,
    measureRun(index: number, y: number, height: number, width: number, currentTarget?: unknown) {
      [...textRuns][index]({ nativeEvent: { layout: { x: 0, y, height, width } }, currentTarget });
    },
    createHandle() {
      return {
        getState,
        scrollToEnd: () => {
          scrollToEndCount += 1;
          const end = Math.max(0, contentHeight() - viewportHeight);
          return queueOrRunScroll(end);
        },
        scrollToIndex: ({ index }: { index: number }) => {
          scrollToIndexCount += 1;
          const pos = positionAtIndex(index) ?? 0;
          return queueOrRunScroll(pos);
        },
        scrollToOffset: ({ offset }: { offset: number }) => queueOrRunScroll(offset),
        scrollItemIntoView: ({ item }: { item: unknown }) => {
          scrollItemIntoViewCalls.push(item);
          imperativeScrollToken += 1;
          const index = data.indexOf(item as MobileMessageRenderItem);
          if (index === -1) return Promise.resolve();
          return queueOrRunScroll(positionAtIndex(index) ?? 0);
        },
      };
    },
    emitLayout(height = 800, width = 402) {
      viewportHeight = height;
      latestProps?.onLayout?.({ nativeEvent: { layout: { width, height } } });
      latestProps?.onContentSizeChange?.(width, contentHeight());
    },
    scrollTo(offset: number, withDrag = true) {
      if (withDrag) {
        frameHandlers?.onTouchStart?.({ nativeEvent: { pageY: 400 } });
        latestProps?.onScrollBeginDrag?.(makeScrollEvent(scrollOffset));
      }
      scrollOffset = Math.max(0, offset);
      latestProps?.onScroll?.(makeScrollEvent(scrollOffset));
      if (withDrag) {
        frameHandlers?.onTouchEnd?.({ nativeEvent: { pageY: 520 } });
        latestProps?.onScrollEndDrag?.(makeScrollEvent(scrollOffset));
      }
    },
    startDrag(nextOffset?: number) {
      frameHandlers?.onTouchStart?.({ nativeEvent: { pageY: 400 } });
      latestProps?.onScrollBeginDrag?.(makeScrollEvent(scrollOffset));
      if (nextOffset !== undefined) {
        scrollOffset = Math.max(0, nextOffset);
        latestProps?.onScroll?.(makeScrollEvent(scrollOffset));
      }
    },
    endDrag() {
      frameHandlers?.onTouchEnd?.({ nativeEvent: { pageY: 520 } });
      latestProps?.onScrollEndDrag?.(makeScrollEvent(scrollOffset));
    },
    startMomentum(nextOffset?: number) {
      latestProps?.onMomentumScrollBegin?.();
      if (nextOffset !== undefined) {
        scrollOffset = Math.max(0, nextOffset);
        latestProps?.onScroll?.(makeScrollEvent(scrollOffset));
      }
    },
    endMomentum(nextOffset?: number) {
      if (nextOffset !== undefined) scrollOffset = Math.max(0, nextOffset);
      latestProps?.onMomentumScrollEnd?.(makeScrollEvent(scrollOffset));
    },
    emitNativeScroll(offsetY: number) {
      scrollOffset = Math.max(0, offsetY);
      latestProps?.onScroll?.(makeScrollEvent(scrollOffset));
    },
    stationaryTouchStart() {
      frameHandlers?.onTouchStart?.({ nativeEvent: { pageY: 400 } });
    },
    stationaryTouchEnd() {
      frameHandlers?.onTouchEnd?.({ nativeEvent: { pageY: 400 } });
    },
    resizeItemAboveViewport(key: string, delta: number) {
      const top = positionByKey(key);
      if (top === undefined) throw new Error(`Missing item key ${key}`);
      const prevSize = sizes.get(key) ?? 100;
      const nextSize = prevSize + delta;
      sizes.set(key, nextSize);
      const sizeMvcpEnabled = typeof mvcp === 'object' && mvcp !== null && mvcp.size === true;
      if (top < scrollOffset && sizeMvcpEnabled) {
        scrollOffset = Math.max(0, scrollOffset + delta);
        armIgnoreScrollFromMvcp();
      }
      latestProps?.onItemSizeChanged?.({ itemKey: key, previous: prevSize, size: nextSize });
      latestProps?.onContentSizeChange?.(402, contentHeight());
      if (top < scrollOffset && sizeMvcpEnabled) {
        latestProps?.onScroll?.(makeScrollEvent(scrollOffset));
      }
    },
    armIgnoreScrollFromMvcp,
    finishOlderScrollPrematurely() {
      const resolve = pendingScrollResolve;
      pendingScrollResolve = null;
      resolve?.();
    },
    setAutoEchoNativeScroll(enabled: boolean) {
      autoEchoNativeScroll = enabled;
    },
    rowScreenY(key: string): number {
      const top = positionByKey(key);
      if (top === undefined) throw new Error(`Missing item key ${key}`);
      return headerHeight + top - scrollOffset;
    },
    get offsetY() { return scrollOffset; },
    get mvcp() { return mvcp; },
    get data() { return data; },
    get commits() { return commits; },
    get scrollToOffsetCalls() { return scrollToOffsetCalls; },
    get executedScrollOffsets() { return executedScrollOffsets; },
    get scrollItemIntoViewCalls() { return scrollItemIntoViewCalls; },
    get pendingDeferredScrollCount() { return runWhenReadyQueue.length; },
    get scrollToEndCount() { return scrollToEndCount; },
    get scrollToIndexCount() { return scrollToIndexCount; },
  };
});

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
vi.mock('expo-blur', () => ({ BlurView: ({ children }: { children?: unknown }) => children ?? null }));
vi.mock('expo-web-browser', () => ({ openBrowserAsync: vi.fn(async () => ({})) }));
vi.mock('expo-sharing', () => ({ isAvailableAsync: vi.fn(async () => false), shareAsync: vi.fn(async () => {}) }));
vi.mock('expo-file-system', () => ({ Directory: class {}, File: class {}, Paths: {} }));
vi.mock('@/session/RemoteAttachmentPreview', () => ({ RemoteAttachmentPreview: () => null }));
vi.mock('@/session/SheetModal', () => ({ SheetModal: () => null }));
vi.mock('@/session/PiSubagentControlSheet', () => ({ PiSubagentControlSheet: () => null }));
vi.mock('@/session/NativeVideoPlayer', () => ({ NativeVideoPlayer: () => null }));
vi.mock('@/session/NoticeExplainSheet', () => ({ NoticeExplainButton: () => null, NoticeExplainSheet: () => null }));

vi.mock('react-native', async () => {
  const React = await import('react');
  const window = { width: 402, height: 800, scale: 3, fontScale: 1 };
  const View = ({ children, onTouchStart, onTouchMove, onTouchEnd, onTouchCancel, testID }: any) => {
    if (onTouchStart || onTouchEnd) {
      listHarness.onFrameMount({ onTouchStart, onTouchMove, onTouchEnd, onTouchCancel });
    }
    return React.createElement('div', { 'data-testid': testID }, children);
  };
  const Simple = ({ children, testID, onLayout, onPress }: any) => {
    React.useLayoutEffect(() => {
      if (testID !== 'message.markdownTextRun' || !onLayout) return;
      listHarness.textRuns.add(onLayout);
      return () => { listHarness.textRuns.delete(onLayout); };
    }, [testID, onLayout]);
    return React.createElement('div', { 'data-testid': testID, onClick: onPress }, children);
  };
  class Value { constructor(public value: number) {} interpolate() { return 0; } setValue() {} stopAnimation() {} }
  return {
    View, Text: Simple, Pressable: Simple, ScrollView: Simple, Modal: () => null,
    Image: Object.assign(Simple, { getSize() {} }), ActivityIndicator: Simple,
    Animated: {
      Value, View: Simple, Text: Simple, createAnimatedComponent: (c: any) => c,
      timing: () => ({ start(callback?: (res: { finished: boolean }) => void) { callback?.({ finished: true }); }, stop() {} }),
      loop: () => ({ start() {}, stop() {} }), sequence: () => ({ start() {}, stop() {} }),
    },
    Platform: {
      get OS() { return platformState.os; },
      select: (s: any) => s[platformState.os] ?? s.default,
    },
    StyleSheet: { create: (s: any) => s, flatten: (s: any) => s, hairlineWidth: 1, absoluteFill: {} },
    Easing: { linear: (n: number) => n, bezier: () => (n: number) => n, step1: (n: number) => n },
    AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    AccessibilityInfo: { isReduceMotionEnabled: () => Promise.resolve(true), addEventListener: () => ({ remove() {} }) },
    Alert: {}, Linking: {}, StatusBar: {},
    Dimensions: { get: () => window, addEventListener: () => ({ remove() {} }) },
    useWindowDimensions: () => ({ width: 402, height: 800, scale: 3, fontScale: 1 }),
  };
});

vi.mock('@legendapp/list/react-native', () => ({
  LegendList: ({ data, renderItem, ref, ...props }: any) => {
    listHarness.onRender({ ...props, data });
    useImperativeHandle(ref, () => listHarness.createHandle(), []);
    useLayoutEffect(() => {
      listHarness.emitMetrics();
    }, [props.ListHeaderComponent]);
    return createElement(
      'div',
      { 'data-testid': props.testID },
      data.slice(0, 3).map((item: any, index: number) => createElement('section', { key: item.key }, renderItem({ item, index }))),
    );
  },
  useRecyclingState: (initial: any) => useState(initial),
  useViewability: () => {},
  useViewabilityAmount: () => {},
}));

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
vi.mock('@/session/expandedBlockMemory', () => ({ useFoldableExpandedState: () => [false, vi.fn()] }));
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
vi.mock('@/session/CompanionMessageActions', () => ({ CompanionMessageActions: () => null }));
vi.mock('@/session/CompanionMessageCard', () => ({ CompanionMessageCard: () => null }));
vi.mock('@/session/PendingSendBubble', () => ({ PendingSendBubble: () => null }));
vi.mock('@/session/messageActions', async (original) => ({ ...await original<object>(), copyMessageText: vi.fn(), writeClipboardText: vi.fn() }));

import { MessageRenderer } from '@/session/MessageRenderer';
import { i18n } from '@/i18n';

function makeItems(startIndex: number, count: number, reply?: string): MobileMessageRenderItem[] {
  const messages: RemoteMessage[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = `m${startIndex + i}`;
    messages.push({
      id,
      clientId: id,
      sessionId: 's1',
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: i === 1 && reply ? reply : `Message ${startIndex + i}`,
      toolUseId: null,
      agentMeta: null,
      createdAt: new Date(1_700_000_000_000 + (startIndex + i) * 1000).toISOString(),
    });
  }
  return buildMobileMessageRenderItems(messages);
}

async function mountRenderer(
  Component: typeof import('@/session/MessageRenderer').MessageRenderer,
  initialProps: Record<string, unknown>,
  container = document.createElement('div'),
) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const root: Root = createRoot(container);
  let currentProps = { ...initialProps };
  const render = (nextProps?: Record<string, unknown>) => {
    if (nextProps) currentProps = { ...currentProps, ...nextProps };
    act(() => {
      const renderer = createElement(Component as any, currentProps);
      root.render(currentProps.sidebarCollapsed === undefined ? renderer : createElement(PaneViewportProvider, {
        value: { width: currentProps.sidebarCollapsed ? 800 : 402, height: 800 },
      }, renderer));
    });
  };
  render();
  act(() => {
    listHarness.emitLayout(800);
    vi.advanceTimersByTime(64);
  });
  return {
    render,
    unmount: () => {
      act(() => root.unmount());
    },
  };
}

describe('Android history wait MVCP and staged prepend lifecycle', () => {
  beforeEach(() => {
    platformState.os = 'android';
    listHarness.reset();
    vi.useFakeTimers();
    listHarness.setTimerScheduler((fn, ms) => setTimeout(fn, ms));
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 16));
    vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(['layout-first', 'row-first'])('keeps the middle of a long reply visible across repeated sidebar toggles (%s)', async (order) => {
    const items = makeItems(0, 6, '阅读位置'.repeat(400));
    const key = items[1].key;
    const view = await mountRenderer(MessageRenderer, {
      items, scrollResetKey: 'session-1', sidebarCollapsed: false,
    });
    try {
      act(() => {
        listHarness.resizeItemAboveViewport(key, 4100);
        vi.advanceTimersByTime(300);
        listHarness.scrollTo(1800);
        vi.advanceTimersByTime(300);
      });
      for (const collapsed of [true, false, true, false]) {
        const calls = listHarness.scrollToOffsetCalls.length;
        view.render({ sidebarCollapsed: collapsed });
        act(() => {
          const layout = () => listHarness.emitLayout(800, collapsed ? 800 : 402);
          if (order === 'layout-first') layout();
          vi.advanceTimersByTime(900);
          listHarness.resizeItemAboveViewport(key, collapsed ? -1500 : 1500);
          if (order === 'row-first') layout();
          vi.advanceTimersByTime(350);
        });
        expect(listHarness.rowScreenY(key) + (collapsed ? 1350 : 2100)).toBeCloseTo(400);
        expect(listHarness.scrollToOffsetCalls).toHaveLength(calls + 1);
      }
    } finally {
      view.unmount();
    }
  });

  it.each(['text-first', 'row-first', 'synchronous', 'late-mvcp'])('anchors the visible text run when paragraphs reflow unevenly (%s)', async order => {
    const synchronous = order === 'synchronous' || order === 'late-mvcp';
    const items = makeItems(0, 6, Array.from({ length: 30 }, (_, i) => `Section ${i} ${'正文'.repeat(45)}`).join('\n\n'));
    const key = items[1].key;
    const view = await mountRenderer(MessageRenderer, {
      items, scrollResetKey: 'session-1', sidebarCollapsed: false,
    });
    try {
      act(() => {
        listHarness.resizeItemAboveViewport(key, 4100);
        vi.advanceTimersByTime(300);
        listHarness.scrollTo(1800);
        vi.advanceTimersByTime(300);
        const node = synchronous ? { offsetTop: 900, offsetHeight: 900, offsetWidth: 700 } : undefined;
        listHarness.measureRun(1, 1800, 1200, 360, node);
      });
      const calls = listHarness.scrollToOffsetCalls.length;
      view.render({ sidebarCollapsed: true });
      if (synchronous) expect(listHarness.rowScreenY(key) + 900 + 900 / 4).toBeCloseTo(400);
      act(() => {
        const text = () => listHarness.measureRun(1, 900, 900, 700);
        const row = () => listHarness.resizeItemAboveViewport(key, -1500);
        if (order === 'text-first') text();
        else row();
        vi.advanceTimersByTime(64);
        expect(listHarness.scrollToOffsetCalls).toHaveLength(calls + (synchronous ? 1 : 0));
        if (order === 'synchronous') listHarness.emitNativeScroll(825);
        if (order === 'text-first') row();
        else text();
        vi.advanceTimersByTime(350);
      });
      expect(listHarness.rowScreenY(key) + 900 + 900 / 4).toBeCloseTo(400);
      expect(listHarness.scrollToOffsetCalls.slice(calls)).toEqual(order === 'late-mvcp' ? [825, 825] : [825]);
    } finally {
      view.unmount();
    }
  });

  it.each(['gesture', 'session', 'tail', 'expired', 'already-adjusted', 'short', 'ios'])('does not override %s during sidebar reflow', async mode => {
    if (mode === 'ios') platformState.os = 'ios';
    const items = makeItems(0, 6, '阅读位置'.repeat(400));
    const key = items[1].key;
    const view = await mountRenderer(MessageRenderer, {
      items, scrollResetKey: 'session-1', sidebarCollapsed: false,
    });
    try {
      act(() => {
        listHarness.resizeItemAboveViewport(key, mode === 'short' ? 600 : 4100);
        vi.advanceTimersByTime(300);
        if (mode !== 'tail') listHarness.scrollTo(mode === 'short' ? 180 : 1800);
        vi.advanceTimersByTime(300);
      });
      view.render({ sidebarCollapsed: true });
      if (mode === 'session') view.render({ scrollResetKey: 'session-2' });
      const calls = listHarness.scrollToOffsetCalls.length;
      act(() => {
        if (mode === 'gesture') listHarness.scrollTo(1900);
        if (mode === 'expired') vi.advanceTimersByTime(3000);
        listHarness.resizeItemAboveViewport(key, mode === 'short' ? -100 : -1500);
        if (mode === 'already-adjusted') listHarness.emitNativeScroll(1050);
        vi.advanceTimersByTime(350);
      });
      if (mode === 'tail') expect(listHarness.offsetY).toBe(2400);
      else expect(listHarness.scrollToOffsetCalls).toHaveLength(calls);
    } finally {
      view.unmount();
    }
  });

  it.each([
    [true, true], [false, true], [false, false],
  ])('shows the gap between read and latest messages and continues only when idle and connected (loading=%s, connected=%s)', async (loading, connected) => {
    const rendered = document.createElement('div');
    const onLoadEarlier = vi.fn(async () => {});
    const [read, latest] = [makeItems(0, 1), makeItems(20, 1)];
    const view = await mountRenderer(MessageRenderer, {
      items: [...read, { type: 'history_gap', key: 'history-gap-read', loading }, ...latest],
      onLoadEarlier, historyGapAvailable: connected, scrollResetKey: 'session-1',
    }, rendered);
    try {
      expect(rendered.querySelectorAll('[data-testid="message.historyGap"]')).toHaveLength(1);
      expect(rendered.textContent).toContain(i18n.t(loading ? 'message.renderer.historyGapLoading' : 'message.renderer.historyGapLoad'));
      const button = rendered.querySelector<HTMLElement>('[data-testid="message.historyGapButton"]');
      expect(button === null).toBe(loading);
      onLoadEarlier.mockClear();
      act(() => { button?.click(); });
      expect(onLoadEarlier).toHaveBeenCalledTimes(loading || !connected ? 0 : 1);
    } finally {
      view.unmount();
    }
  });

  it('keeps MVCP size compensation active during Android page wait and re-enables MVCP immediately after anchor settle', async () => {
    const page2 = makeItems(20, 30);
    const page1And2 = makeItems(0, 50);
    let resolveLoadEarlier!: () => void;
    const onLoadEarlier = vi.fn(() => new Promise<void>((resolve) => { resolveLoadEarlier = resolve; }));

    const view = await mountRenderer(MessageRenderer, {
      items: page2,
      canLoadEarlier: true,
      loadingEarlier: false,
      loadEarlierProgressKey: 'cursor-20',
      onLoadEarlier,
      scrollResetKey: 'session-1',
    });

    try {
      act(() => {
        listHarness.scrollTo(900, true);
        vi.advanceTimersByTime(100);
      });
      expect(onLoadEarlier).toHaveBeenCalledTimes(1);
      expect(listHarness.mvcp).toEqual({ data: true, size: true });

      const visibleKey = page2[9].key;
      const beforeScreenY = listHarness.rowScreenY(visibleKey);
      const callsBeforeResize = listHarness.scrollToOffsetCalls.length;

      act(() => {
        listHarness.resizeItemAboveViewport(page2[3].key, 276);
        vi.advanceTimersByTime(32);
      });

      expect(listHarness.mvcp).toEqual({ data: true, size: true });
      expect(listHarness.rowScreenY(visibleKey)).toBe(beforeScreenY);
      expect(listHarness.scrollToOffsetCalls.length).toBe(callsBeforeResize);

      act(() => {
        vi.advanceTimersByTime(200);
      });

      listHarness.commits.length = 0;
      view.render({
        items: page1And2,
        loadingEarlier: true,
        loadEarlierProgressKey: 'cursor-0',
      });

      const commit1 = listHarness.commits.find((c) => c.mvcp === false && c.dataLength === page2.length);
      const commit2 = listHarness.commits.find((c) => c.mvcp === false && c.dataLength === page1And2.length);
      expect(commit1).toBeDefined();
      expect(commit2).toBeDefined();

      act(() => {
        vi.advanceTimersByTime(80);
      });

      expect(listHarness.rowScreenY(visibleKey)).toBe(beforeScreenY);
      expect(listHarness.mvcp).toEqual({ data: true, size: true });

      act(() => {
        resolveLoadEarlier();
      });
      view.render({ loadingEarlier: false });
      await act(async () => {
        await Promise.resolve();
        vi.advanceTimersByTime(32);
      });
      expect(listHarness.mvcp).toEqual({ data: true, size: true });
    } finally {
      view.unmount();
    }
  });

  it('revokes deferred scrollToOffset on drag takeover even when an older finishScrollTo prematurely resolves the shared Promise', async () => {
    const page2 = makeItems(20, 30);
    const page1And2 = makeItems(0, 50);
    const onLoadEarlier = vi.fn(() => new Promise<void>(() => {}));

    const view = await mountRenderer(MessageRenderer, {
      items: page2,
      canLoadEarlier: true,
      loadingEarlier: false,
      loadEarlierProgressKey: 'cursor-20',
      onLoadEarlier,
      scrollResetKey: 'session-race',
    });

    try {
      act(() => {
        listHarness.scrollTo(900, true);
        vi.advanceTimersByTime(100);
      });
      expect(onLoadEarlier).toHaveBeenCalledTimes(1);

      act(() => {
        listHarness.armIgnoreScrollFromMvcp();
      });
      view.render({
        items: page1And2,
        loadingEarlier: true,
        loadEarlierProgressKey: 'cursor-0',
      });
      act(() => {
        listHarness.armIgnoreScrollFromMvcp();
        vi.advanceTimersByTime(16);
      });

      act(() => {
        listHarness.finishOlderScrollPrematurely();
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(listHarness.pendingDeferredScrollCount).toBeGreaterThan(0);
      const executedBeforeDrag = listHarness.executedScrollOffsets.length;
      const revokesBeforeDrag = listHarness.scrollItemIntoViewCalls.length;
      const dragOffset = 2520;

      act(() => {
        listHarness.startDrag(dragOffset);
      });

      expect(listHarness.scrollItemIntoViewCalls.length).toBeGreaterThan(revokesBeforeDrag);
      expect(listHarness.mvcp).toEqual({ data: true, size: true });

      act(() => {
        vi.advanceTimersByTime(1000);
      });

      expect(listHarness.executedScrollOffsets.length).toBe(executedBeforeDrag);
      expect(listHarness.offsetY).toBe(dragOffset);
    } finally {
      view.unmount();
    }
  });

  it('does not un-settle or deadlock cleanup on stationary touch after terminal anchor settle', async () => {
    const page2 = makeItems(20, 30);
    const page1And2 = makeItems(0, 50);
    let resolveLoadEarlier!: () => void;
    const onLoadEarlier = vi.fn(() => new Promise<void>((resolve) => { resolveLoadEarlier = resolve; }));

    const view = await mountRenderer(MessageRenderer, {
      items: page2,
      canLoadEarlier: true,
      loadingEarlier: false,
      loadEarlierProgressKey: 'cursor-20',
      onLoadEarlier,
      scrollResetKey: 'session-touch-after-settle',
    });

    try {
      act(() => {
        listHarness.scrollTo(900, true);
        vi.advanceTimersByTime(100);
      });
      view.render({
        items: page1And2,
        loadingEarlier: true,
        loadEarlierProgressKey: 'cursor-0',
      });
      act(() => {
        vi.advanceTimersByTime(80);
      });
      expect(listHarness.mvcp).toEqual({ data: true, size: true });

      const callsAfterSettle = listHarness.scrollToOffsetCalls.length;
      act(() => {
        listHarness.stationaryTouchStart();
        listHarness.stationaryTouchEnd();
        vi.advanceTimersByTime(64);
      });

      expect(listHarness.mvcp).toEqual({ data: true, size: true });
      expect(listHarness.scrollToOffsetCalls.length).toBe(callsAfterSettle);

      act(() => {
        resolveLoadEarlier();
      });
      view.render({ loadingEarlier: false });
      await act(async () => {
        await Promise.resolve();
        vi.advanceTimersByTime(64);
      });

      act(() => {
        listHarness.scrollTo(200, true);
        vi.advanceTimersByTime(100);
      });
      expect(onLoadEarlier).toHaveBeenCalledTimes(2);
    } finally {
      view.unmount();
    }
  });

  it('revokes deferred scrollToOffset before restoring MVCP when verify bound times out', async () => {
    const page2 = makeItems(20, 30);
    const page1And2 = makeItems(0, 50);
    const onLoadEarlier = vi.fn(() => new Promise<void>(() => {}));

    const view = await mountRenderer(MessageRenderer, {
      items: page2,
      canLoadEarlier: true,
      loadingEarlier: false,
      loadEarlierProgressKey: 'cursor-20',
      onLoadEarlier,
      scrollResetKey: 'session-timeout',
    });

    try {
      act(() => {
        listHarness.scrollTo(900, true);
        vi.advanceTimersByTime(100);
      });
      listHarness.setAutoEchoNativeScroll(false);

      view.render({
        items: page1And2,
        loadingEarlier: true,
        loadEarlierProgressKey: 'cursor-0',
      });

      act(() => {
        vi.advanceTimersByTime(2832);
        listHarness.armIgnoreScrollFromMvcp();
        listHarness.emitNativeScroll(880);
        vi.advanceTimersByTime(16);
      });

      expect(listHarness.pendingDeferredScrollCount).toBeGreaterThan(0);
      const revokesBeforeTimeout = listHarness.scrollItemIntoViewCalls.length;
      const executedBeforeTimeout = listHarness.executedScrollOffsets.length;

      act(() => {
        vi.advanceTimersByTime(80);
      });

      expect(listHarness.scrollItemIntoViewCalls.length).toBeGreaterThan(revokesBeforeTimeout);
      expect(listHarness.mvcp).toEqual({ data: true, size: true });

      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(listHarness.executedScrollOffsets.length).toBe(executedBeforeTimeout);
    } finally {
      view.unmount();
    }
  });

  it('waits for macrotask drain execution rather than wall-clock time during JS stall, and bounds continuous resize storms by drain cap', async () => {
    const page2 = makeItems(20, 30);
    const page1And2 = makeItems(0, 50);
    const onLoadEarlier = vi.fn(() => new Promise<void>(() => {}));

    const view = await mountRenderer(MessageRenderer, {
      items: page2,
      canLoadEarlier: true,
      loadingEarlier: false,
      loadEarlierProgressKey: 'cursor-20',
      onLoadEarlier,
      scrollResetKey: 'session-stall',
    });

    try {
      act(() => {
        listHarness.scrollTo(900, true);
        vi.advanceTimersByTime(100);
      });

      act(() => {
        listHarness.resizeItemAboveViewport(page2[3].key, 80);
      });

      view.render({
        items: page1And2,
        loadingEarlier: true,
        loadEarlierProgressKey: 'cursor-0',
      });
      expect(listHarness.data.length).toBe(page2.length);
      expect(listHarness.mvcp).toEqual({ data: true, size: true });

      vi.setSystemTime(Date.now() + 250);
      view.render({
        items: page1And2,
        loadingEarlier: true,
        loadEarlierProgressKey: 'cursor-0',
      });
      expect(listHarness.data.length).toBe(page2.length);

      for (let i = 0; i < 6; i += 1) {
        act(() => {
          vi.advanceTimersByTime(60);
          listHarness.resizeItemAboveViewport(page2[4].key, 10);
        });
      }

      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(listHarness.data.length).toBe(page1And2.length);
      act(() => {
        vi.advanceTimersByTime(80);
      });
      expect(listHarness.mvcp).toEqual({ data: true, size: true });
    } finally {
      view.unmount();
    }
  });

  it('flushes held Android prepend immediately on focus jump, fresh local send, or follow-latest request', async () => {
    const page2 = makeItems(20, 30);
    const page1And2 = makeItems(0, 50);

    const runEscapeCase = async (kind: 'focus' | 'local-send' | 'follow-latest') => {
      listHarness.reset();
      const onLoadEarlier = vi.fn(() => new Promise<void>(() => {}));
      const view = await mountRenderer(MessageRenderer, {
        items: page2,
        canLoadEarlier: true,
        loadingEarlier: false,
        loadEarlierProgressKey: 'cursor-20',
        onLoadEarlier,
        scrollResetKey: `session-escape-${kind}`,
        followLatestRequestKey: 0,
      });
      try {
        act(() => {
          listHarness.scrollTo(900, true);
          vi.advanceTimersByTime(100);
        });
        act(() => {
          listHarness.startDrag(850);
        });
        view.render({
          items: page1And2,
          loadingEarlier: true,
          loadEarlierProgressKey: 'cursor-0',
        });
        expect(listHarness.data.length).toBe(page2.length);

        if (kind === 'focus') {
          view.render({
            items: page1And2,
            focusedItemKey: page1And2[5].key,
            focusedRequestKey: 1,
          });
          expect(listHarness.data.length).toBe(page1And2.length);
          expect(listHarness.mvcp).toEqual({ data: true, size: true });
        } else if (kind === 'local-send') {
          const freshSendMsg: RemoteMessage = {
            id: 'fresh-send-1',
            clientId: 'fresh-send-1',
            sessionId: 's1',
            role: 'user',
            content: 'Hello now',
            toolUseId: null,
            agentMeta: null,
            createdAt: new Date(1_700_000_999_000).toISOString(),
          };
          const withSend = [
            ...page1And2,
            {
              key: pendingSendItemKey('fresh-send-1'),
              type: 'pending_send' as const,
              clientId: 'fresh-send-1',
              text: 'Hello now',
              sentAt: Date.now(),
              message: freshSendMsg,
            } as unknown as MobileMessageRenderItem,
          ];
          noteLocalSend('fresh-send-1', Date.now());
          view.render({ items: withSend });
          expect(listHarness.data.length).toBe(withSend.length);
          expect(listHarness.scrollToEndCount).toBeGreaterThan(0);
        } else {
          const prevEnds = listHarness.scrollToEndCount;
          view.render({ items: page1And2, followLatestRequestKey: 1 });
          act(() => {
            vi.advanceTimersByTime(32);
          });
          expect(listHarness.data.length).toBe(page1And2.length);
          expect(listHarness.scrollToEndCount).toBeGreaterThan(prevEnds);
        }
      } finally {
        view.unmount();
      }
    };

    await runEscapeCase('focus');
    await runEscapeCase('local-send');
    await runEscapeCase('follow-latest');
  });

  it('keeps staged Android prepend held across the onScrollEndDrag to onMomentumScrollBegin fling gap', async () => {
    const page2 = makeItems(20, 30);
    const page1And2 = makeItems(0, 50);
    const onLoadEarlier = vi.fn(() => new Promise<void>(() => {}));

    const view = await mountRenderer(MessageRenderer, {
      items: page2,
      canLoadEarlier: true,
      loadingEarlier: false,
      loadEarlierProgressKey: 'cursor-20',
      onLoadEarlier,
      scrollResetKey: 'session-fling-gap',
    });

    try {
      act(() => {
        listHarness.scrollTo(900, true);
        vi.advanceTimersByTime(100);
      });
      expect(onLoadEarlier).toHaveBeenCalledTimes(1);

      act(() => {
        listHarness.startDrag(860);
      });
      view.render({
        items: page1And2,
        loadingEarlier: true,
        loadEarlierProgressKey: 'cursor-0',
      });
      expect(listHarness.data.length).toBe(page2.length);
      expect(listHarness.mvcp).toEqual({ data: true, size: true });

      act(() => {
        listHarness.endDrag();
        listHarness.startMomentum(720);
        vi.advanceTimersByTime(64);
      });
      expect(listHarness.data.length).toBe(page2.length);
      expect(listHarness.mvcp).toEqual({ data: true, size: true });

      act(() => {
        listHarness.endMomentum(680);
        vi.advanceTimersByTime(16);
      });
      act(() => {
        vi.advanceTimersByTime(80);
      });
      expect(listHarness.data.length).toBe(page1And2.length);
      expect(listHarness.mvcp).toEqual({ data: true, size: true });
    } finally {
      view.unmount();
    }
  });

  it('preserves staged Android app-owned anchoring for under-one-screen initial autofill at bottom', async () => {
    const shortTail = makeItems(20, 4);
    const fullHistory = makeItems(0, 24);
    let resolveLoadEarlier!: () => void;
    const onLoadEarlier = vi.fn(() => new Promise<void>((resolve) => { resolveLoadEarlier = resolve; }));

    const view = await mountRenderer(MessageRenderer, {
      items: shortTail,
      canLoadEarlier: true,
      loadingEarlier: false,
      loadEarlierProgressKey: 'cursor-20',
      onLoadEarlier,
      scrollResetKey: 'session-autofill',
    });

    try {
      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(onLoadEarlier).toHaveBeenCalledTimes(1);

      listHarness.commits.length = 0;
      view.render({
        items: fullHistory,
        loadingEarlier: true,
        loadEarlierProgressKey: 'cursor-0',
      });
      expect(listHarness.commits.some((c) => c.mvcp === false && c.dataLength === shortTail.length)).toBe(true);
      expect(listHarness.commits.some((c) => c.mvcp === false && c.dataLength === fullHistory.length)).toBe(true);

      act(() => {
        vi.advanceTimersByTime(80);
        resolveLoadEarlier();
      });
      view.render({ loadingEarlier: false });
      await act(async () => {
        await Promise.resolve();
        vi.advanceTimersByTime(64);
      });
      expect(listHarness.data.length).toBe(fullHistory.length);
      expect(listHarness.mvcp).toEqual({ data: false, size: true });
    } finally {
      view.unmount();
    }
  });

  it('keeps the load-earlier header mounted across Commit 1 when the final older page sets canLoadEarlier to false', async () => {
    const page2 = makeItems(20, 30);
    const page1And2 = makeItems(0, 50);
    const onLoadEarlier = vi.fn(() => new Promise<void>(() => {}));

    const view = await mountRenderer(MessageRenderer, {
      items: page2,
      canLoadEarlier: true,
      loadingEarlier: false,
      loadEarlierProgressKey: 'cursor-20',
      onLoadEarlier,
      scrollResetKey: 'session-final-page',
    });

    try {
      act(() => {
        listHarness.scrollTo(900, true);
        vi.advanceTimersByTime(100);
      });
      expect(onLoadEarlier).toHaveBeenCalledTimes(1);

      const visibleKey = page2[9].key;
      const beforeScreenY = listHarness.rowScreenY(visibleKey);

      listHarness.commits.length = 0;
      view.render({
        items: page1And2,
        canLoadEarlier: false,
        loadingEarlier: false,
        loadEarlierProgressKey: 'cursor-0',
      });

      const commit1 = listHarness.commits.find((c) => c.mvcp === false && c.dataLength === page2.length);
      const commit2 = listHarness.commits.find((c) => c.mvcp === false && c.dataLength === page1And2.length);
      expect(commit1?.hasLoadEarlierHeader).toBe(true);
      expect(commit2?.hasLoadEarlierHeader).toBe(false);

      act(() => {
        vi.advanceTimersByTime(80);
      });
      expect(listHarness.rowScreenY(visibleKey)).toBe(beforeScreenY);
      expect(listHarness.mvcp).toEqual({ data: true, size: true });
    } finally {
      view.unmount();
    }
  });

  it('cancels a pending pre-commit handoff frame before Commit 2 so anchor restore starts immediately', async () => {
    const page2 = makeItems(20, 30);
    const page1And2 = makeItems(0, 50);
    const onLoadEarlier = vi.fn(() => new Promise<void>(() => {}));

    const view = await mountRenderer(MessageRenderer, {
      items: page2,
      canLoadEarlier: true,
      loadingEarlier: false,
      loadEarlierProgressKey: 'cursor-20',
      onLoadEarlier,
      scrollResetKey: 'session-precommit-handoff-frame',
    });

    try {
      act(() => {
        listHarness.scrollTo(900, true);
        vi.advanceTimersByTime(100);
      });
      expect(onLoadEarlier).toHaveBeenCalledTimes(1);

      const visibleKey = page2[8].key;
      act(() => {
        listHarness.startDrag(840);
        listHarness.endDrag();
      });
      const beforeScreenY = listHarness.rowScreenY(visibleKey);

      view.render({
        items: page1And2,
        loadingEarlier: true,
        loadEarlierProgressKey: 'cursor-0',
      });

      act(() => {
        vi.advanceTimersByTime(32);
      });
      act(() => {
        vi.advanceTimersByTime(80);
      });

      expect(listHarness.data.length).toBe(page1And2.length);
      expect(listHarness.rowScreenY(visibleKey)).toBe(beforeScreenY);
      expect(listHarness.mvcp).toEqual({ data: true, size: true });
    } finally {
      view.unmount();
    }
  });

  it('holds page arrival and drain timer completion inside the onScrollEndDrag to onMomentumScrollBegin gap until momentum ends', async () => {
    const page2 = makeItems(20, 30);
    const page1And2 = makeItems(0, 50);
    const onLoadEarlier = vi.fn(() => new Promise<void>(() => {}));

    const view = await mountRenderer(MessageRenderer, {
      items: page2,
      canLoadEarlier: true,
      loadingEarlier: false,
      loadEarlierProgressKey: 'cursor-20',
      onLoadEarlier,
      scrollResetKey: 'session-fling-arrival-gap',
    });

    try {
      act(() => {
        listHarness.scrollTo(900, true);
        vi.advanceTimersByTime(100);
      });
      expect(onLoadEarlier).toHaveBeenCalledTimes(1);

      act(() => {
        listHarness.startDrag(840);
        listHarness.resizeItemAboveViewport(page2[3].key, 40);
        vi.advanceTimersByTime(112);
        listHarness.endDrag();
      });

      view.render({
        items: page1And2,
        loadingEarlier: true,
        loadEarlierProgressKey: 'cursor-0',
      });
      expect(listHarness.data.length).toBe(page2.length);
      expect(listHarness.mvcp).toEqual({ data: true, size: true });

      act(() => {
        vi.advanceTimersByTime(8);
      });
      expect(listHarness.data.length).toBe(page2.length);
      expect(listHarness.mvcp).toEqual({ data: true, size: true });

      act(() => {
        listHarness.startMomentum(700);
        vi.advanceTimersByTime(160);
      });
      expect(listHarness.data.length).toBe(page2.length);
      expect(listHarness.mvcp).toEqual({ data: true, size: true });

      const visibleKey = page2[7].key;
      let beforeScreenY = 0;

      act(() => {
        listHarness.endMomentum(680);
        beforeScreenY = listHarness.rowScreenY(visibleKey);
        vi.advanceTimersByTime(16);
      });
      act(() => {
        vi.advanceTimersByTime(80);
      });
      expect(listHarness.data.length).toBe(page1And2.length);
      expect(listHarness.rowScreenY(visibleKey)).toBe(beforeScreenY);
      expect(listHarness.mvcp).toEqual({ data: true, size: true });
    } finally {
      view.unmount();
    }
  });

  it('stays safe under React StrictMode and releases held prepends cleanly on viewport or detached-reading switch', async () => {
    const page2 = makeItems(20, 30);
    const page1And2 = makeItems(0, 50);
    const otherSession = makeItems(100, 12);
    const onLoadEarlier = vi.fn(() => new Promise<void>(() => {}));

    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.createElement('div');
    const root: Root = createRoot(container);
    let props: Record<string, unknown> = {
      items: page2,
      canLoadEarlier: true,
      loadingEarlier: false,
      loadEarlierProgressKey: 'cursor-20',
      onLoadEarlier,
      scrollResetKey: 'session-strict',
      detachedReading: false,
    };
    const renderStrict = (next?: Record<string, unknown>) => {
      if (next) props = { ...props, ...next };
      act(() => {
        root.render(createElement(StrictMode, null, createElement(MessageRenderer as any, props)));
      });
    };

    renderStrict();
    act(() => {
      listHarness.emitLayout(800);
      vi.advanceTimersByTime(64);
    });

    try {
      act(() => {
        listHarness.scrollTo(900, true);
        vi.advanceTimersByTime(100);
      });
      expect(onLoadEarlier).toHaveBeenCalledTimes(1);

      act(() => {
        listHarness.startDrag(860);
      });
      renderStrict({
        items: page1And2,
        loadingEarlier: true,
        loadEarlierProgressKey: 'cursor-0',
      });
      expect(listHarness.data.length).toBe(page2.length);

      renderStrict({
        items: page1And2,
        detachedReading: true,
      });
      expect(listHarness.data.length).toBe(page1And2.length);
      expect(listHarness.mvcp).toEqual({ data: true, size: true });

      act(() => {
        listHarness.endDrag();
      });
      renderStrict({
        items: page2,
        canLoadEarlier: true,
        loadingEarlier: false,
        loadEarlierProgressKey: 'cursor-20',
        scrollResetKey: 'session-strict-2',
        detachedReading: false,
      });
      act(() => {
        listHarness.emitLayout(800);
        vi.advanceTimersByTime(64);
        listHarness.scrollTo(900, true);
        vi.advanceTimersByTime(100);
      });
      expect(onLoadEarlier).toHaveBeenCalledTimes(2);

      act(() => {
        listHarness.startDrag(860);
      });
      renderStrict({
        items: page1And2,
        loadingEarlier: true,
        loadEarlierProgressKey: 'cursor-0',
      });
      expect(listHarness.data.length).toBe(page2.length);

      renderStrict({
        items: otherSession,
        scrollResetKey: 'session-strict-3',
        loadingEarlier: false,
        canLoadEarlier: false,
      });
      expect(listHarness.data.length).toBe(otherSession.length);
      expect(listHarness.mvcp).toEqual({ data: false, size: true });
    } finally {
      act(() => root.unmount());
    }
  });

  it('keeps iOS native MVCP enabled throughout without staging or app-owned prepend scrollToOffset', async () => {
    vi.useRealTimers();
    // reset-modules: MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR caches Platform.OS at module load
    vi.resetModules();
    platformState.os = 'ios';
    const { MessageRenderer: IosMessageRenderer } = await import('@/session/MessageRenderer');
    vi.useFakeTimers();
    listHarness.setTimerScheduler((fn, ms) => setTimeout(fn, ms));
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 16));
    vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
    const page2 = makeItems(20, 30);
    const page1And2 = makeItems(0, 50);
    let resolveLoadEarlier!: () => void;
    const onLoadEarlier = vi.fn(() => new Promise<void>((resolve) => { resolveLoadEarlier = resolve; }));

    const view = await mountRenderer(IosMessageRenderer, {
      items: page2,
      canLoadEarlier: true,
      loadingEarlier: false,
      loadEarlierProgressKey: 'cursor-20',
      onLoadEarlier,
      scrollResetKey: 'session-ios',
    });

    try {
      act(() => {
        listHarness.scrollTo(900, true);
        vi.advanceTimersByTime(100);
      });
      expect(onLoadEarlier).toHaveBeenCalledTimes(1);

      const visibleKey = page2[9].key;
      const beforeScreenY = listHarness.rowScreenY(visibleKey);
      const callsBefore = listHarness.scrollToOffsetCalls.length;

      act(() => {
        listHarness.resizeItemAboveViewport(page2[3].key, 276);
      });
      expect(listHarness.rowScreenY(visibleKey)).toBe(beforeScreenY);

      listHarness.commits.length = 0;
      view.render({
        items: page1And2,
        loadingEarlier: false,
        loadEarlierProgressKey: 'cursor-0',
      });
      act(() => {
        resolveLoadEarlier();
        vi.advanceTimersByTime(64);
      });

      expect(listHarness.commits.some((c) => c.mvcp === false)).toBe(false);
      expect(listHarness.data.length).toBe(page1And2.length);
      expect(listHarness.scrollToOffsetCalls.length).toBe(callsBefore);
    } finally {
      view.unmount();
    }
  });
});
