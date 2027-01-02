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
  contentWidth?: number;
}

const platformState = vi.hoisted(() => ({ os: 'android' as 'android' | 'ios' }));

const listHarness = vi.hoisted(() => {
  const sizes = new Map<string, number>();
  let laidOut = false;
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
  let footerHeight = 0;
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
  const contentHeight = () => headerHeight + data.reduce((sum, item) => sum + sizeOf(item), 0) + footerHeight;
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
  let run = { top: 0, height: 0, width: 0 };
  const runHeights = new Map<number, number>();
  let rewrapped: typeof run | null = null;
  let rowGrowth: Record<number, number> = {};
  let recycledRow: number | undefined;
  let recycleOnLayout: number | undefined;
  let unreported = 0;
  let anchorOffset = 0;
  const rowTop = (index: number) => headerHeight + (positionAtIndex(index) ?? 0) - scrollOffset;
  const makeScrollEvent = (offsetY = scrollOffset) => {
    unreported = 0;
    return { nativeEvent: {
      contentOffset: { x: 0, y: offsetY },
      contentSize: { width: 402, height: contentHeight() },
      layoutMeasurement: { width: 402, height: viewportHeight },
    } };
  };
  const getState = () => {
    const total = contentHeight();
    let start = -1;
    let cursor = 0;
    for (let i = 0; i < data.length; i += 1) {
      const next = cursor + sizeOf(data[i]);
      if (next > scrollOffset - unreported) {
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
      elementAtIndex: (index: number) => index === recycledRow ? null : ({
        getBoundingClientRect: () => ({ top: rowTop(index), height: sizeOf(data[index]), width: 402 }),
      }),
      scroll: scrollOffset - unreported,
      ...(laidOut ? {} : { sizes: new Map() }),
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
      runHeights.clear();
      rewrapped = null;
      anchorOffset = 0;
      sizes.clear();
      laidOut = false;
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
      footerHeight = 0;
      scrollOffset = 0;
      unreported = 0;
      recycledRow = undefined;
      ignoreScrollFromMVCP = false;
      if (ignoreMvcpTimer !== null) {
        clearTimeout(ignoreMvcpTimer);
        ignoreMvcpTimer = null;
      }
      listHarness.probeReady = true;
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
        contentWidth: props.extraData?.contentWidth,
      });
    },
    emitMetrics(nextFooterHeight = footerHeight) {
      footerHeight = nextFooterHeight;
      latestProps?.onMetricsChange?.({ headerSize: headerHeight, footerSize: footerHeight });
    },
    sizes,
    textRuns,
    measureRun(index: number, geometry: { top: number; height: number; width: number }) {
      run = geometry;
      runHeights.set(geometry.width, geometry.height);
      [...textRuns][index]({ nativeEvent: { layout: {} }, currentTarget: {
        getBoundingClientRect: () => ({ ...run, top: rowTop(1) + run.top }),
      } });
    },
    rewrapOnLayout(geometry: { top: number; height: number; width: number }, growth: Record<number, number>, recycled?: number) {
      recycledRow = undefined;
      recycleOnLayout = recycled;
      rewrapped = geometry;
      runHeights.set(geometry.width, geometry.height);
      rowGrowth = growth;
    },
    probeReady: true,
    prefixHeight: (width: number, characters: number) => !listHarness.probeReady ? 0 : (runHeights.get(width) ?? 0) * characters / 1600,
    syncLayout() {
      if (!rewrapped) return;
      run = rewrapped;
      rewrapped = null;
      recycledRow = recycleOnLayout;
      const tops = data.map((_, index) => positionAtIndex(index)!);
      const listScroll = scrollOffset - unreported;
      const visible = tops.findIndex((top, index) => top >= listScroll && top + sizeOf(data[index]) <= listScroll + viewportHeight);
      const held = visible >= 0 ? visible : tops.findIndex((top, index) => top + sizeOf(data[index]) > listScroll);
      for (const [index, delta] of Object.entries(rowGrowth)) {
        const item = data[Number(index)]!;
        sizes.set(item.key, sizeOf(item) + delta);
      }
      const clamped = Math.max(0, scrollOffset - Math.max(0, contentHeight() - viewportHeight));
      scrollOffset -= clamped;
      unreported -= clamped;
      scrollOffset += positionAtIndex(held)! - tops[held]!;
      armIgnoreScrollFromMvcp();
    },
    createHandle() {
      return {
        getState,
        scrollToEnd: () => {
          scrollToEndCount += 1;
          const end = Math.max(0, contentHeight() - viewportHeight);
          return queueOrRunScroll(end);
        },
        scrollToIndex: ({ index, viewPosition = 0, viewOffset = 0 }: { index: number; viewPosition?: number; viewOffset?: number }) => {
          scrollToIndexCount += 1;
          const pos = (positionAtIndex(index) ?? 0) + headerHeight * viewPosition;
          const spare = viewportHeight - (data[index] ? sizeOf(data[index]) : 0);
          return queueOrRunScroll(Math.max(0, pos - viewOffset - viewPosition * spare));
        },
        setVisibleContentAnchorOffset: (value: (offset: number) => number) => {
          const next = value(anchorOffset);
          scrollOffset += next - anchorOffset;
          unreported += next - anchorOffset;
          anchorOffset = next;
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
      laidOut = data.length > 0;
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
    reportItemSize(key: string) {
      latestProps?.onItemSizeChanged?.({ itemKey: key });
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
    get endOffset() { return Math.max(0, contentHeight() - viewportHeight); },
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
  const View = ({ children, onTouchStart, onTouchMove, onTouchEnd, onTouchCancel, testID, style, ref }: any) => {
    const { width } = Object.assign({}, ...[style].flat(Infinity).filter(Boolean));
    if (onTouchStart || onTouchEnd) {
      listHarness.onFrameMount({ onTouchStart, onTouchMove, onTouchEnd, onTouchCancel });
    }
    return React.createElement('div', { 'data-testid': testID, ref: (node: any) => {
      if (node && typeof width === 'number') node.getBoundingClientRect = () => (
        { top: 0, width, height: listHarness.prefixHeight(width, node.textContent.length) });
      if (typeof ref === 'function') ref(node); else if (ref) ref.current = node;
    } }, children);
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
  useSyncLayout: () => listHarness.syncLayout,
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
vi.mock('@/session/MarkdownBlockContent', () => ({ MarkdownBlockContent: ({ block }: any) => block.inlines.map((inline: any) => inline.text).join('') }));
vi.mock('@/session/MessageActionSheet', () => ({ MessageActionSheet: () => null }));
vi.mock('@/session/AuthorizationMessageCard', () => ({ AuthorizationMessageCard: () => null }));
vi.mock('@/session/CompanionMessageActions', () => ({ CompanionMessageActions: () => null }));
vi.mock('@/session/CompanionMessageCard', () => ({ CompanionMessageCard: () => null }));
vi.mock('@/session/PendingSendBubble', () => ({ PendingSendBubble: () => null }));
vi.mock('@/session/messageActions', async (original) => ({ ...await original<object>(), copyMessageText: vi.fn(), writeClipboardText: vi.fn() }));

import { MessageRenderer } from '@/session/MessageRenderer';
import { SettledPaneEdgeProvider } from '@/session/sessionPaneMotion';
import { clearMessageReadingPositions, messageReadingPosition } from '@/session/messageReadingPosition';
import { i18n } from '@/i18n';
import { collectGarbage, countAlive } from './fixtures/collectGarbage';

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

const makeLongReplies = () => makeItems(0, 30).map((item, index) => index < 29 && item.type === 'message' && item.message.kind === 'assistant'
  ? { ...item, message: { ...item.message, body: '一段会折行的正文。\n'.repeat(60) } } : item);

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
      root.render(currentProps.sidebarWidth === undefined ? renderer : createElement(PaneViewportProvider, {
        value: { width: 800 - Number(currentProps.sidebarWidth), height: 800 },
      }, createElement(SettledPaneEdgeProvider, { value: Number(currentProps.sidebarWidth) }, renderer)));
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
      items, scrollResetKey: 'session-1', sidebarWidth: 398,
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
        view.render({ sidebarWidth: collapsed ? 0 : 398 });
        act(() => {
          const layout = () => listHarness.emitLayout(800, collapsed ? 800 : 402);
          if (order === 'layout-first') layout();
          vi.advanceTimersByTime(900);
          listHarness.resizeItemAboveViewport(key, collapsed ? -1500 : 1500);
          if (order === 'row-first') layout();
          vi.advanceTimersByTime(350);
        });
        expect(listHarness.rowScreenY(key) + (collapsed ? 1350 : 2100)).toBeCloseTo(400);
        expect(listHarness.scrollToOffsetCalls).toHaveLength(calls);
      }
    } finally {
      view.unmount();
    }
  });

  it.each([
    ['collapses in the middle', { sidebar: 398, offset: 1800, run: [1800, 1200, 360], next: [900, 900, 700], growth: { 1: -1500 } }],
    ['expands below a short message that also wraps', { sidebar: 0, offset: 60, run: [0, 900, 700], next: [0, 1200, 360], growth: { 0: 26, 1: 300 } }],
    ['expands past the old end of the list', { sidebar: 0, offset: 3700, run: [3200, 1000, 700], next: [3200, 2000, 360], growth: { 1: 1000 } }],
    ['collapses from below the new end of the list', { sidebar: 398, offset: 3500, run: [2200, 2000, 360], next: [2200, 1000, 700], growth: { 1: -1000 } }],
  ].flatMap(([name, layout]) => [true, false].map(probeReady => [name, probeReady, layout] as [string, boolean, typeof layout & { sidebar: number; offset: number; run: number[]; next: number[]; growth: Record<number, number> }]))
  )('keeps the reading line still in one step when the sidebar %s (text already measured: %s)', async (_name, probeReady, { sidebar, offset, run, next, growth }) => {
    listHarness.probeReady = probeReady;
    const items = makeItems(0, 6, '阅读位置'.repeat(400));
    const key = items[1].key;
    const view = await mountRenderer(MessageRenderer, { items, scrollResetKey: 'session-1', sidebarWidth: sidebar });
    try {
      act(() => {
        listHarness.resizeItemAboveViewport(key, 4100);
        vi.advanceTimersByTime(300);
        listHarness.scrollTo(offset);
        vi.advanceTimersByTime(300);
        listHarness.measureRun(0, { top: run[0], height: run[1], width: run[2] });
      });
      const calls = listHarness.scrollToOffsetCalls.length;
      const fraction = (400 - listHarness.rowScreenY(key) - run[0]) / run[1];
      const line = () => listHarness.rowScreenY(key) + next[0] + next[1] * fraction;
      listHarness.rewrapOnLayout({ top: next[0], height: next[1], width: next[2] }, growth);
      view.render({ sidebarWidth: 398 - sidebar });
      expect(Math.abs(line() - 400)).toBeLessThan(probeReady ? 30 : 40);
      const settled = line();
      act(() => { vi.advanceTimersByTime(400); });
      expect(line()).toBe(settled);
      expect(listHarness.scrollToOffsetCalls).toHaveLength(calls);
    } finally {
      view.unmount();
    }
  });

  it.each([
    ['inside it far from the end', 40, 1200, 100 + 1500 / 1700 * 1362 - 400],
    ['inside it near the end', 6, 1200, 100 + 1500 / 1700 * 1362 - 400],
    ['on a short message below it near the end', 8, 1450, 1112],
    ['inside it past the new end', 4, 950, 100 + 1250 / 1700 * 1362 - 400],
  ].flatMap(([name, count, start, collapsed]) => ['at the very moment', 'before the correction', 'before the native scroll report', 'after the native scroll report',
    'after a native scroll report that meets another row resize'].map((reopens) => (
    { name, count, start, collapsed, reopens } as { name: string; count: number; start: number; collapsed: number; reopens: string }
  ))))('keeps the reading line when the sidebar reopens $reopens of a table reply that got shorter: $name', async ({ count, start, collapsed, reopens }) => {
    const items = makeItems(0, count, '阅读位置'.repeat(400));
    const view = await mountRenderer(MessageRenderer, { items, scrollResetKey: 'session-1', sidebarWidth: 398 });
    try {
      act(() => {
        listHarness.resizeItemAboveViewport(items[1].key, 1600);
        vi.advanceTimersByTime(300);
        listHarness.scrollTo(start);
        vi.advanceTimersByTime(300);
      });
      view.render({ sidebarWidth: 0 });
      act(() => {
        listHarness.reportItemSize(items[1].key);
        listHarness.rewrapOnLayout({ top: 0, height: 0, width: 0 }, { 1: -338 });
        listHarness.syncLayout();
      });
      if (reopens !== 'at the very moment') await act(async () => {});
      if (!['at the very moment', 'before the correction'].includes(reopens)) {
        if (reopens === 'after the native scroll report') act(() => { listHarness.scrollTo(listHarness.offsetY, false); });
        act(() => { vi.advanceTimersByTime(48); });
        if (reopens === 'after a native scroll report that meets another row resize') await act(async () => {
          listHarness.reportItemSize(items[3].key);
          listHarness.scrollTo(listHarness.offsetY, false);
        });
        act(() => { vi.advanceTimersByTime(48); });
        expect(Math.abs(listHarness.offsetY - collapsed)).toBeLessThan(2);
      }
      listHarness.rewrapOnLayout({ top: 0, height: 0, width: 0 }, { 1: 338 });
      view.render({ sidebarWidth: 398 });
      await act(async () => { vi.advanceTimersByTime(600); });
      expect(Math.abs(listHarness.offsetY - start)).toBeLessThan(2);
    } finally {
      view.unmount();
    }
  });

  it.each([
    { name: 'a short reply is still being written', count: 10, tall: [9, 600], start: 700, late: [9, 400], collapsed: 700, change: 'grow' },
    { name: 'a reply taller than the screen is still being written', count: 10, tall: [9, 900], start: 850, late: [9, 420], collapsed: 850, change: 'grow' },
    { name: 'a finished table reply is wrapped again before it shrinks', count: 40, tall: [1, 1900], start: 700, late: [1, -338], collapsed: 531, change: 'rewrap' },
    { name: 'its own table shrinks and the list follows the next message', count: 14, tall: [5, 600], start: 550, late: [5, -150], collapsed: 550 },
    { name: 'a table above measured text shrinks near the end', count: 7, tall: [0, 1600], start: 1350, late: [0, -338], collapsed: 1012, measured: true },
  ])('keeps the reading line when $name long after the sidebar collapses', async ({ count, tall, start, late, collapsed, measured, change }) => {
    const items = makeItems(0, count, '阅读位置'.repeat(400));
    const text = { top: 0, height: 100, width: 402 };
    const view = await mountRenderer(MessageRenderer, { items, scrollResetKey: 'session-1', sidebarWidth: 398 });
    try {
      act(() => {
        listHarness.resizeItemAboveViewport(items[tall[0]].key, tall[1]);
        vi.advanceTimersByTime(300);
        listHarness.scrollTo(start);
        if (measured) listHarness.measureRun(0, text);
        vi.advanceTimersByTime(300);
      });
      view.render({ sidebarWidth: 0 });
      act(() => { vi.advanceTimersByTime(300); });
      expect(listHarness.offsetY).toBe(start);
      if (change) view.render({ items: items.map((item, index) => {
        const { message } = item as { message: { body: string } };
        const body = change === 'grow' && index === late[0] ? `${message.body}继续` : message.body;
        return { ...item, message: { ...message, body } } as typeof item;
      }) });
      await act(async () => {
        listHarness.reportItemSize(items[late[0]].key);
        listHarness.rewrapOnLayout(text, { [late[0]]: late[1] });
        listHarness.syncLayout();
      });
      act(() => { vi.advanceTimersByTime(300); });
      expect(listHarness.offsetY).toBe(collapsed);
    } finally {
      view.unmount();
    }
  });

  it.each([
    ['lays rows out at the new width at once when the pane becomes compact', 452, 348],
    ['defers the row update between two regular widths', 398, 640],
  ])('%s', async (_name, sidebarWidth, firstWidth) => {
    const view = await mountRenderer(MessageRenderer, { items: makeItems(0, 6), scrollResetKey: 'session-1', sidebarWidth: 160 });
    try {
      const before = listHarness.commits.length;
      view.render({ sidebarWidth });
      const widths = listHarness.commits.slice(before).map(commit => commit.contentWidth);
      expect(widths[0]).toBe(firstWidth);
      expect(widths.at(-1)).toBe(800 - sidebarWidth);
    } finally {
      view.unmount();
    }
  });

  it('stays inside a long reply when collapsing the sidebar hands its row to later messages', async () => {
    const items = makeItems(0, 40, '阅读位置'.repeat(400));
    const view = await mountRenderer(MessageRenderer, { items, scrollResetKey: 'session-1', sidebarWidth: 398 });
    try {
      act(() => {
        listHarness.resizeItemAboveViewport(items[1].key, 4900);
        vi.advanceTimersByTime(300);
        listHarness.scrollTo(3500);
        vi.advanceTimersByTime(300);
        listHarness.measureRun(0, { top: 0, height: 5000, width: 360 });
      });
      listHarness.rewrapOnLayout({ top: 0, height: 2500, width: 700 }, { 1: -2500 }, 1);
      view.render({ sidebarWidth: 0 });
      expect(listHarness.offsetY).toBe(1600);
      act(() => { vi.advanceTimersByTime(400); });
      expect(listHarness.offsetY).toBe(1600);
    } finally {
      view.unmount();
    }
  });

  it('keeps the middle of a long reply after jumping to a located message', async () => {
    const items = makeItems(0, 6, '阅读位置'.repeat(400));
    const key = items[1].key;
    const view = await mountRenderer(MessageRenderer, {
      items, scrollResetKey: 'session-1', sidebarWidth: 398, focusedItemKey: key, focusedRequestKey: 'search',
    });
    try {
      act(() => {
        listHarness.resizeItemAboveViewport(key, 4100);
        vi.advanceTimersByTime(2500);
        listHarness.scrollTo(1800);
        vi.advanceTimersByTime(300);
      });
      const before = listHarness.rowScreenY(key);
      const size = 4200;
      view.render({ sidebarWidth: 0 });
      act(() => {
        listHarness.resizeItemAboveViewport(key, -1500);
        vi.advanceTimersByTime(350);
      });
      const fraction = (400 - before) / size;
      expect(listHarness.rowScreenY(key) + (size - 1500) * fraction).toBeCloseTo(400);
    } finally {
      view.unmount();
    }
  });

  it('keeps the middle of a long reply restored from its bookmark before any touch', async () => {
    const items = makeItems(0, 6, '阅读位置'.repeat(400));
    const key = items[1].key;
    messageReadingPosition('mac', 'restored').write({ anchor: { key, viewportOffset: -1700 }, atEnd: false });
    listHarness.sizes.set(key, 4200);
    const view = await mountRenderer(MessageRenderer, {
      items, scrollResetKey: 'restored', remoteDeviceId: 'mac', sidebarWidth: 398,
    });
    try {
      act(() => { vi.advanceTimersByTime(2500); });
      const before = listHarness.rowScreenY(key);
      expect(before).toBeLessThan(-1000);
      view.render({ sidebarWidth: 0 });
      act(() => {
        listHarness.resizeItemAboveViewport(key, -1500);
        vi.advanceTimersByTime(350);
      });
      expect(listHarness.rowScreenY(key) + 2700 * (400 - before) / 4200).toBeCloseTo(400);
    } finally {
      view.unmount();
      clearMessageReadingPositions('mac', 'restored');
    }
  });

  it.each([
    ['a history that is already there', true],
    ['a history that arrives after the page opens', false],
  ])('opens %s straight on its last row with a row height read from its content', async (_name, ready) => {
    const onRender = vi.spyOn(listHarness, 'onRender');
    const items = makeLongReplies();
    const view = await mountRenderer(MessageRenderer, { items: ready ? items : [], scrollResetKey: 'session-1' });
    try {
      if (!ready) {
        view.render({ items });
        act(() => { vi.advanceTimersByTime(64); });
      }
      expect(listHarness.scrollToEndCount).toBe(0);
      expect(listHarness.scrollToIndexCount).toBeGreaterThan(0);
      const { contentContainerStyle } = onRender.mock.calls.at(-1)![0] as any;
      const { paddingBottom } = Object.assign({}, ...[contentContainerStyle].flat(Infinity).filter(Boolean));
      expect(paddingBottom).toBeGreaterThan(0);
      expect(listHarness.executedScrollOffsets[0]).toBe(listHarness.data.length * 100 - 800 + paddingBottom);
      const estimates = () => new Set(onRender.mock.calls
        .filter(([props]) => (props as any).data.length > 0).map(([props]) => (props as any).estimatedItemSize));
      expect([...estimates()]).toEqual([expect.any(Number)]);
      expect([...estimates()][0]).toBe(200);
      view.render({ items: [...items, ...makeItems(30, 2)] });
      expect(estimates().size).toBe(1);
    } finally {
      view.unmount();
      onRender.mockRestore();
    }
  });

  it('lands at the same final offset as scrollToEnd when the footer height arrives asynchronously', async () => {
    platformState.os = 'ios';
    const items = makeLongReplies();
    const runPath = async (opensAtMessage: boolean) => {
      listHarness.reset();
      const view = await mountRenderer(MessageRenderer, {
        items, scrollResetKey: opensAtMessage ? 'async-footer-ref' : 'async-footer-fast',
        contentBottomInset: 0, queueFooter: createElement('div'), opensAtMessage,
      });
      try {
        act(() => { vi.advanceTimersByTime(64); });
        const beforeFooter = listHarness.offsetY;
        act(() => {
          listHarness.emitMetrics(40);
          vi.advanceTimersByTime(64);
        });
        return {
          beforeFooter,
          afterFooter: listHarness.offsetY,
          scrollToEndCount: listHarness.scrollToEndCount,
          scrollToIndexCount: listHarness.scrollToIndexCount,
        };
      } finally {
        view.unmount();
      }
    };
    const reference = await runPath(true);
    const opened = await runPath(false);
    expect([reference.scrollToEndCount, reference.scrollToIndexCount]).toEqual([1, 0]);
    expect(opened.scrollToEndCount).toBe(0);
    expect(opened.scrollToIndexCount).toBeGreaterThan(0);
    expect(opened.beforeFooter).toBe(items.length * 100 - 800);
    expect(opened.afterFooter).toBe(items.length * 100 + 40 - 800);
    expect(opened.afterFooter).toBe(reference.afterFooter);
  });

  it.each([
    ['a search result the page has not located yet', { opensAtMessage: true }, true],
    ['a located message', { focusedItemKey: 'target', focusedRequestKey: 'search' }, false],
    ['a saved reading position', {}, false],
    ['the first unread companion reply', { companion: {}, companionEntry: { visit: 'v', readAt: 0 } }, false],
    ['a companion chat whose read position has not arrived', { companion: {}, companionEntry: { visit: 'v' } }, true],
  ])('keeps the old row height and the old way to the end when opening at %s', async (name, props, startsAtEnd) => {
    const onRender = vi.spyOn(listHarness, 'onRender');
    const items = makeLongReplies();
    const saved = name === 'a saved reading position';
    if (saved) messageReadingPosition('mac', 'away').write({ anchor: { key: items[4].key, viewportOffset: 100 }, atEnd: false });
    const view = await mountRenderer(MessageRenderer, {
      items, scrollResetKey: 'away', remoteDeviceId: 'mac', ...props,
      ...('focusedItemKey' in props ? { focusedItemKey: items[4].key } : {}),
    });
    try {
      expect(new Set(onRender.mock.calls.map(([rendered]) => (rendered as any).estimatedItemSize))).toEqual(new Set([100]));
      expect([listHarness.scrollToEndCount, listHarness.scrollToIndexCount]).toEqual(startsAtEnd ? [1, 0] : [0, 1]);
      if (!startsAtEnd) expect(listHarness.executedScrollOffsets[0]).toBeLessThan(1_000);
    } finally {
      view.unmount();
      onRender.mockRestore();
      clearMessageReadingPositions('mac', 'away');
    }
  });

  it('keeps long histories scrollable and short ones at the bottom in the unclipped Android list', async () => {
    const onRender = vi.spyOn(listHarness, 'onRender');
    const view = await mountRenderer(MessageRenderer, { items: makeItems(0, 6), scrollResetKey: 'session-1', sidebarWidth: 398 });
    try {
      const props = onRender.mock.calls.at(-1)?.[0] as any;
      const merge = (value: any): any => Array.isArray(value) ? Object.assign({}, ...value.map(merge)) : value || {};
      expect(merge(props.style).overflow).toBe('visible');
      expect(merge(props.contentContainerStyle).justifyContent).toBe('flex-start');
      expect(merge(props.ListHeaderComponentStyle).marginTop).toBe('auto');
    } finally {
      view.unmount();
      onRender.mockRestore();
    }
  });

  it.each([
    ['below an original message', 'original message', false, { position: 'absolute', width: '100%', minHeight: '100%' }],
    ['with inline issue confirmation', undefined, true, { position: 'absolute', width: '100%', minHeight: '100%' }],
    ['in an ordinary chat', undefined, false, { position: undefined, width: undefined, minHeight: 0 }],
  ] as const)('measures the unclipped Android list by its own height %s', async (_name, conversationHeader, inlineFeedbackInteraction, measured) => {
    const onRender = vi.spyOn(listHarness, 'onRender');
    const view = await mountRenderer(MessageRenderer, {
      items: makeItems(0, 6), scrollResetKey: 'session-1', conversationHeader, inlineFeedbackInteraction,
    });
    try {
      const props = onRender.mock.calls.at(-1)?.[0] as any;
      const merge = (value: any): any => Array.isArray(value) ? Object.assign({}, ...value.map(merge)) : value || {};
      const { position, width, minHeight } = merge(props.contentContainerStyle);
      expect(merge(props.style).overflow).toBe('visible');
      expect({ position, width, minHeight }).toEqual(measured);
    } finally {
      view.unmount();
      onRender.mockRestore();
    }
  });

  it.each(['gesture', 'session', 'tail', 'expired', 'already-adjusted', 'short'])('does not override %s during sidebar reflow', async mode => {
    const items = makeItems(0, 6, '阅读位置'.repeat(400));
    const key = items[1].key;
    const view = await mountRenderer(MessageRenderer, {
      items, scrollResetKey: 'session-1', sidebarWidth: 398,
    });
    try {
      act(() => {
        listHarness.resizeItemAboveViewport(key, mode === 'short' ? 600 : 4100);
        vi.advanceTimersByTime(300);
        if (mode !== 'tail') listHarness.scrollTo(mode === 'short' ? 180 : 1800);
        vi.advanceTimersByTime(300);
      });
      view.render({ sidebarWidth: 0 });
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
    ['collapses', { sidebar: 398, growth: { 1: -1500, 5: -40 } }],
    ['expands', { sidebar: 0, growth: { 1: 1500, 5: 40 } }],
    ['collapses to less than one screen', { sidebar: 398, growth: { 1: -4100 } }],
  ])('keeps the latest reply at the bottom in the same commit when the sidebar %s', async (_name, { sidebar, growth }) => {
    const items = makeItems(0, 6, '阅读位置'.repeat(400));
    const view = await mountRenderer(MessageRenderer, { items, scrollResetKey: 'session-1', sidebarWidth: sidebar });
    try {
      act(() => {
        listHarness.resizeItemAboveViewport(items[1].key, 4100);
        vi.advanceTimersByTime(1000);
      });
      expect(listHarness.offsetY).toBe(listHarness.endOffset);
      const scrolls = listHarness.executedScrollOffsets.length;
      listHarness.rewrapOnLayout({ top: 0, height: 0, width: 0 }, growth);
      view.render({ sidebarWidth: 398 - sidebar });
      expect(listHarness.offsetY).toBe(listHarness.endOffset);
      expect(listHarness.executedScrollOffsets).toHaveLength(scrolls);
    } finally {
      view.unmount();
    }
  });

  it.each([
    ['bottom under a growing earlier reply', 'bottom', 1],
    ['bottom of a growing last reply', 'bottom', 11],
    ['middle', 'middle', 1],
  ] as const)('keeps the %s in place when the sidebar reverses before the native scroll event arrives', async (_name, place, row) => {
    const items = makeItems(0, 12, '阅读位置'.repeat(400));
    const view = await mountRenderer(MessageRenderer, { items, scrollResetKey: 'session-1', sidebarWidth: 0 });
    try {
      act(() => {
        listHarness.resizeItemAboveViewport(items[row].key, 900);
        vi.advanceTimersByTime(1000);
        if (place === 'middle') listHarness.scrollTo(900);
        vi.advanceTimersByTime(300);
      });
      const line = listHarness.rowScreenY(items[4].key);
      for (const [sidebarWidth, growth] of [[398, 338], [0, -338], [398, 338]]) {
        listHarness.rewrapOnLayout({ top: 0, height: 0, width: 0 }, { [row]: growth });
        view.render({ sidebarWidth });
        if (place === 'bottom') expect(listHarness.offsetY).toBe(listHarness.endOffset);
        else expect(listHarness.rowScreenY(items[4].key)).toBe(line);
      }
    } finally {
      view.unmount();
    }
  });

  it.each([
    ['expands first', 1900, 700, 0, [[398, 2000, 1700], [0, -2000, 700], [398, 2000, 1700], [0, -2000, 700]]],
    ['collapses first', 3900, 2150, 398, [[0, -2000, 925], [398, 2000, 2150], [0, -2000, 925], [398, 2000, 2150]]],
  ] as const)('keeps the line inside a screen-crossing reply when the sidebar %s and reverses before the native scroll event arrives', async (_name, extra, start, initialWidth, steps) => {
    const items = makeItems(0, 12, '阅读位置'.repeat(400));
    const view = await mountRenderer(MessageRenderer, { items, scrollResetKey: 'session-1', sidebarWidth: initialWidth });
    try {
      act(() => {
        listHarness.resizeItemAboveViewport(items[1].key, extra);
        vi.advanceTimersByTime(1000);
        listHarness.scrollTo(start);
        vi.advanceTimersByTime(300);
      });
      for (const [sidebarWidth, growth, offset] of steps) {
        listHarness.rewrapOnLayout({ top: 0, height: 0, width: 0 }, { 1: growth });
        view.render({ sidebarWidth });
        expect(listHarness.offsetY).toBe(offset);
      }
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
    const onRender = vi.spyOn(listHarness, 'onRender');

    const view = await mountRenderer(IosMessageRenderer, {
      items: page2,
      canLoadEarlier: true,
      loadingEarlier: false,
      loadEarlierProgressKey: 'cursor-20',
      onLoadEarlier,
      scrollResetKey: 'session-ios',
    });

    try {
      const { style } = onRender.mock.calls.at(-1)![0] as any;
      expect([style].flat(Infinity).some(value => value && 'overflow' in value)).toBe(false);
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
      onRender.mockRestore();
      view.unmount();
    }
  });
});

describe('older pages that only grow the folded work', () => {
  beforeEach(() => {
    listHarness.reset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const time = (index: number) => new Date(1_700_000_000_000 + index * 1000).toISOString();
  const message = (index: number, role: RemoteMessage['role'], content: unknown, toolUseId: string | null = null): RemoteMessage => ({
    id: `m${index}`, clientId: `m${index}`, sessionId: 's1', role, content, toolUseId, agentMeta: null, createdAt: time(index) });
  const steps = (from: number) => Array.from({ length: 160 - from }, (_, offset) => {
    const index = (from + offset) * 3 + 100;
    return [message(index, 'assistant', `Progress ${from + offset}`),
      message(index + 1, 'tool_use', { toolName: 'Bash', toolUseId: `t${index}`, input: { command: 'ls' } }, `t${index}`),
      message(index + 2, 'tool_result', 'ok', `t${index}`)];
  }).flat();
  const loadedFrom = (from: number) => buildMobileMessageRenderItems([message(0, 'user', 'Long task'), ...steps(from)],
    { isSessionStreaming: true });

  it.each(['ios', 'android'] as const)('reads one page per swipe on %s and keeps going once a page shows new rows', async (os) => {
    vi.useRealTimers();
    // reset-modules: MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR caches Platform.OS at module load
    vi.resetModules();
    platformState.os = os;
    const { MessageRenderer: PlatformMessageRenderer } = await import('@/session/MessageRenderer');
    vi.useFakeTimers();
    listHarness.setTimerScheduler((fn, ms) => setTimeout(fn, ms));
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 16));
    vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));

    let from = 150;
    let settle: (() => void) | undefined;
    const onLoadEarlier = vi.fn(() => new Promise<void>((resolve) => { settle = resolve; }));
    const items = loadedFrom(from);
    expect(items.map((item) => item.type)).toEqual(['message', 'work_group']);
    listHarness.sizes.set(items[0].key, 1200);
    const view = await mountRenderer(PlatformMessageRenderer, {
      items, canLoadEarlier: true, loadingEarlier: false, loadEarlierProgressKey: `cursor-${from}`,
      onLoadEarlier, scrollResetKey: 'session-1',
    });
    const answer = async (next: MobileMessageRenderItem[]) => {
      from -= 10;
      view.render({ items: next, loadEarlierProgressKey: `cursor-${from}` });
      await act(async () => { settle?.(); settle = undefined; });
      act(() => { vi.advanceTimersByTime(4000); });
      act(() => { vi.advanceTimersByTime(100); });
    };
    const swipe = () => act(() => {
      listHarness.scrollTo(100, true);
      vi.advanceTimersByTime(100);
    });
    try {
      onLoadEarlier.mockClear();
      swipe();
      expect(onLoadEarlier).toHaveBeenCalledTimes(1);
      await answer(loadedFrom(from - 10));
      expect(listHarness.data).toHaveLength(2);
      expect(onLoadEarlier).toHaveBeenCalledTimes(1);

      swipe();
      expect(onLoadEarlier).toHaveBeenCalledTimes(2);
      await answer([...makeItems(-20, 4), ...loadedFrom(from - 10)]);
      expect(onLoadEarlier).toHaveBeenCalledTimes(3);
    } finally {
      view.unmount();
    }
  });
});

describe('memory held by a message list that stays open', () => {
  beforeEach(() => {
    platformState.os = 'ios';
    listHarness.reset();
    vi.useFakeTimers();
    listHarness.setTimerScheduler((fn, ms) => setTimeout(fn, ms));
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 16));
    vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('lets go of earlier renders while replies stream and older history loads', async () => {
    const renders = 40;
    const view = await mountRenderer(MessageRenderer, { items: makeItems(0, 6), scrollResetKey: 'session-1' });
    const refs: WeakRef<object>[] = [];
    const renderOnce = (round: number) => {
      const page = { messages: new Array(1_000).fill('message') };
      refs.push(new WeakRef(page));
      const historyRound = Math.floor(round / 2);
      view.render({
        ...(round % 2 === 0 ? {
          canLoadEarlier: historyRound % 2 === 0,
          loadEarlierProgressKey: `cursor-${historyRound}`,
          onLoadEarlier: () => { page.messages.push('earlier'); },
        } : {
          bottomOverlayHeight: 80 + round,
          isSessionStreaming: historyRound % 2 === 0,
          items: makeItems(0, 6 + historyRound),
          onFollowUpAskUser: () => { page.messages.push('answer'); },
        }),
      });
    };
    try {
      for (let round = 0; round < renders; round += 1) renderOnce(round);
      act(() => { vi.runOnlyPendingTimers(); });
      await act(collectGarbage);
      expect(countAlive(refs)).toBeLessThanOrEqual(8);
    } finally {
      view.unmount();
    }
  });
});
