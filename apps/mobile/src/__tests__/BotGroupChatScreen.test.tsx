// @vitest-environment jsdom
import { act, createContext, createElement as el, useContext, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as groupChatContract from '@cindy/maker-shared/botGroupChat';
import { buildBotGroupCapabilityNotice, BOT_GROUP_RUNTIME_FAILURE_CODES, type BotGroupRemoteChatData, type ChatMaskState } from '@cindy/maker-shared/botGroupChat';
import { CHAT_LOAD_MAX_BACKFILL_PAGES, chatGroupView, type ChatMessage, type ChatPage } from '@/chat/chatServerClient';
import { clearChatServerMediaCache } from '@/chat/chatServerMediaCache';
import { enqueueChatShare, settleChatOutbox } from '@/chat/chatOutbox';
import { noteLocalSend, rememberLocalMessageIdentity, resetLocalSendMotionForTests } from '@/session/localSendMotion';
import { createDurableOutbox } from '@/session/durableOutbox';
import { shareSelectionStore } from '@/session/shareSelectionStore';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { clearDeviceAccessRevoked, markDeviceAccessRevoked } from '@/device-link/accessRevoked';
import type { ConversationShareMessage } from '@/session/conversationShareWebViewHtml';
import { i18n, SUPPORTED_LOCALES } from '@/i18n';
import { resolveBotGroupMentions } from '@cindy/maker-shared/botGroupMentions';
import { useWallpaper, WallpaperContext, wallpaperRaisedFill, wallpaperReadingFill, type WallpaperId } from '@/theme/wallpaper';
import { ProcessDisclosureViewport } from '@/session/useProcessDisclosureViewport';
import { consumeRenderErrorBoundary } from '@/debug/renderErrorBoundary';
import { hasActiveNativeModal, presentNativeActionMenu } from '@/session/nativeModalPresentation';
import { RECONCILED_WATCHDOG_INTERVAL_MS, reconcileForegroundStateFromNative, resetAppForegroundStateForTests } from '@/platform/appForegroundState';
import { ApiError } from '@/api/client';

const testThemeContext = createContext('light');

const h = vi.hoisted(() => ({
  window: { width: 390, height: 844, fontScale: 1, scale: 3 },
  apiFetch: async () => ({}),
  processRead: vi.fn(),
  processSubscribe: vi.fn(async () => {}),
  processUnsubscribe: vi.fn(async () => {}),
  openLink: vi.fn(async () => {}),
  resourceChanged: vi.fn((_listener: (host: string, payload: any) => void) => () => {}),
  availability: () => true,
  textRender: vi.fn(),
  translate: null as null | ((key: string, options?: Record<string, unknown>) => string),
  chat: null as any, pngExport: vi.fn(async () => 'encoded'), sharedImage: vi.fn(async () => {}), exported: [] as any[],
  management: null as any,
  openTeammate: vi.fn(),
  pickAvatar: vi.fn(async () => null),
  alert: vi.fn(),
  holdInformationalAlert: false,
  informationalAlertDismissals: [] as Array<() => void>,
  actionSheet: vi.fn(),
  linkingOpenURL: vi.fn(async () => {}),
  leaveGuard: [] as boolean[],
  leaveDecision: (async () => false) as () => Promise<boolean>,
  confirm: vi.fn(),
  leave: vi.fn(),
  focused: true, themeMode: 'light', accountGeneration: 1, userId: 'owner',
  storage: new Map<string, string>(),
  nativeMenus: true,
  appState: 'active',
  windowSceneState: 'foregroundActive',
  appStateListeners: new Set<(state: string) => void>(),
  screenReader: false,
  reduceMotion: true,
  holdAnimationStart: false,
  screenReaderListeners: new Set<(enabled: boolean) => void>(),
  closeSettings: null as null | (() => void),
  row: null as any,
  accessibility: new Map<string, {
    actions?: readonly { name: string; label?: string }[];
    tap?: () => void;
    action?: (event: { nativeEvent: { actionName: string } }) => void;
  }>(),
  inputFocus: vi.fn(),
  inputBlur: vi.fn(),
  inputClear: vi.fn(),
  keyboardDismiss: vi.fn(),
  inputFocused: false,
  keyboardVisible: false,
  keyboardHeight: 0,
  inputs: {} as Record<string, any>,
  teammates: { rows: [] as any[], loading: false, failed: false },
  teammateQuery: '',
  cloudRows: null as any[] | null,
  uuid: 0,
  scroll: null as any,
  nativeMentionLayout: null as null | { id: string; contentY: number; height: number; viewportY: number; viewportHeight: number; offset: number; contentLength?: number; invalid?: boolean; staleOnScroll?: boolean; staleOffset?: number; start?: number; rows?: { ids: string[]; tops: number[] } },
  paneEdge: undefined as number | undefined,
  run: null as null | { height: number; width: number }, runHeights: {} as Record<number, number>, runLayout: null as null | ((event: any) => void), syncLayout: () => {},
  placeCell: new Map<string, (y: number) => void>(),
  rowWindow: null as null | [number, number],
  retainListCells: false,
  listAtEnd: false,
  listFailure: null as null | { rowId: string; error: Error },
  nativeRows: null as null | { height: number; gapBefore?: string },
  omitPinnedCells: false,
  scrollToItem: vi.fn(),
  scrolls: {} as Record<string, any>,
  speakerDisclosure: false,
  scrollToEnd: vi.fn(),
  markRead: vi.fn(),
  localReadAt: vi.fn(async (): Promise<number | null> => null),
  push: vi.fn(), replace: vi.fn(), back: vi.fn(), scrollTo: vi.fn(),
  navigation: { index: 0, routes: [{ params: {} }] } as any,
  hardwareBack: null as null | (() => boolean),
  sessionEntry: undefined as 'drillDown' | undefined,
  hookCalls: vi.fn(),
  local: null as any,
  discarded: [] as any[],
  deleted: [] as string[],
  keyboardAvoidingView: null as any,
  spacer: null as any, menuText: null as any, platform: { OS: 'ios' }, panesSlide: false, insets: { top: 59, bottom: 34, left: 0, right: 0 },
  headerBlur: [] as number[], headerFade: [] as (number | undefined)[], screenOptions: [] as any[],
}));

import { getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { resetOptimisticReactionsForTest } from '@/chat/optimisticReactions';
import {
  clearPersistedBotGroupDrafts,
  flushBotGroupDraftWrites,
  isBotGroupDraftHydrated,
  readBotGroupDraft,
  readBotGroupDraftSync,
  resetBotGroupDraftStoreForTest,
  saveBotGroupComposerDraft,
} from '@/session/botGroupDraftStore';
import {
  __resetIncomingShareForTest,
  incomingShareGroupDestination,
  selectIncomingShareDestination,
  stageIncomingShareBatch,
} from '@/session/incomingShare';
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => h.storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { h.storage.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { h.storage.delete(key); }),
    getAllKeys: vi.fn(async () => [...h.storage.keys()]),
  },
}));
vi.mock('@/session/NativeResidentHistory', async original => ({
  ...await original<typeof import('@/session/NativeResidentHistory')>(),
  get sessionPanesCanSlide() { return h.panesSlide; },
}));
vi.mock('react-native-webview', () => ({ WebView: () => null }));
vi.mock('@/session/ConversationShareSvg', () => ({ ConversationShareSvg: ({ ref, messages }: any) => {
  h.exported.push(messages); useImperativeHandle(ref, () => ({ exportPng: h.pngExport })); return null;
} }));
vi.mock('@/session/ConversationShareWebView', () => ({ cleanupConversationSharePngTemps: async () => {},
  writeConversationSharePngTemp: async () => 'file:///export.png', deleteConversationSharePngTemp: async () => {} }));
vi.mock('expo-sharing', () => ({ shareAsync: h.sharedImage }));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn(async () => {}) }));
vi.mock('expo-glass-effect', () => ({ GlassView: ({ children }: any) => el('div', null, children), isLiquidGlassAvailable: () => false }));
vi.mock('expo-blur', () => ({ BlurView: () => null }));
vi.mock('react-native-uitextview', () => ({
  UITextView: ({ children, testID, onPress, onTouchStart, style, accessibilityRole, onMenuAction, onTextLayout }: any) => {
    h.textRender();
    if (onMenuAction) h.menuText = { onMenuAction, onTextLayout };
    return el('span', { 'data-testid': testID, onClick: onPress, onTouchStart, role: accessibilityRole,
      'data-style': JSON.stringify(Object.assign({}, ...[style].flat(Infinity).filter(Boolean))) }, children);
  },
}));
vi.mock('@/session/SelectionMenuText', () => ({
  SelectionMenuText: ({ children, testID, onPress, onTouchStart, style, onLayout }: any) => {
    h.textRender();
    if (onLayout) h.runLayout = onLayout;
    return el('span', { 'data-testid': testID, onClick: onPress, onTouchStart,
      'data-style': JSON.stringify(Object.assign({}, ...[style].flat(Infinity).filter(Boolean))) }, children);
  },
}));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: (name: string) => name === 'CindyBackgroundWork'
  ? { getForegroundState: async () => ({ appState: 'active', windowSceneState: h.windowSceneState }) } : null }));
vi.mock('expo-file-system', () => ({ Directory: class {}, File: class {}, Paths: { cache: 'file:///test-cache' } }));
vi.mock('expo-web-browser', () => ({ openBrowserAsync: vi.fn(async () => ({})) }));
vi.mock('@/components/ChatReplyIcon', () => ({ ChatReplyIcon: () => null }));
vi.mock('@legendapp/list/react-native', () => ({ useSyncLayout: () => h.syncLayout, LegendList: ({ ref, data, renderItem, ListHeaderComponent, ListFooterComponent, ...props }: any) => {
  if (h.listFailure && data.some((item: any) => item.value.id === h.listFailure!.rowId)) throw h.listFailure.error;
  h.scroll = props; h.scrolls[props.testID] = props;
  const positions = useMemo(() => new Map<string, number>(), []);
  const state = useMemo(() => ({ data, get isAtEnd() { return h.listAtEnd; }, positionByKey: (key: string) => positions.get(key),
    listen: () => () => {}, listenToPosition: () => () => {}, }), [positions]);
  state.data = data;
  const rowFrame = (index: number) => {
    let y = 0;
    for (let i = 0; i <= index; i++) {
      if (data[i].value.id === h.nativeRows!.gapBefore) y += 40;
      if (i < index) y += h.nativeRows!.height;
    }
    return { y, height: h.nativeRows!.height };
  };
  const nativeRows = { start: 0, elementAtIndex: (index: number) => ({ measureInWindow: (callback: any) => {
    const frame = rowFrame(index); callback(0, 62 + frame.y, 400, frame.height);
  } }) };
  const style = Object.assign({}, ...[props.contentContainerStyle].flat(Infinity).filter(Boolean));
  for (const [index, item] of data.entries()) if (item.kind === 'message') h.placeCell.set('botGroup.row.' + item.value.id,
    (y: number) => positions.set(props.keyExtractor(item, index), y - (style.paddingTop ?? style.paddingVertical ?? 0)));
  const handle = useRef<any>(null);
  useImperativeHandle(ref, () => new Proxy({}, { get: (_target, key) => handle.current[key] }), []);
  const rowPosition = (index: number) => h.nativeMentionLayout?.rows ? h.nativeMentionLayout.rows.tops[index]
    : positions.get(props.keyExtractor(data[index], index)) ?? (data[index]?.value?.id === h.nativeMentionLayout?.id ? h.nativeMentionLayout?.contentY : undefined);
  handle.current = { getState: () => h.nativeMentionLayout ? { ...state, scroll: h.nativeMentionLayout.offset, scrollLength: h.nativeMentionLayout.viewportHeight, contentLength: h.nativeMentionLayout.contentLength ?? 1000,
      ...(h.nativeMentionLayout.start !== undefined && { start: h.nativeMentionLayout.start }),
      elementAtIndex: () => ({ getBoundingClientRect: () => ({ top: h.nativeMentionLayout!.viewportY - h.nativeMentionLayout!.offset, width: 400, height: h.nativeMentionLayout!.height + 20 }) }),
      positionAtIndex: rowPosition,
      positionByKey: (key: string) => h.nativeMentionLayout?.rows ? h.nativeMentionLayout.rows.tops[h.nativeMentionLayout.rows.ids.indexOf(key)]
        : rowPosition(data.findIndex((item: any, index: number) => props.keyExtractor(item, index) === key)),
      sizeAtIndex: (index: number) => h.nativeMentionLayout?.rows ? 100 : h.nativeMentionLayout && data[index]?.value?.id === h.nativeMentionLayout.id ? h.nativeMentionLayout.height + 20 : NaN, } : h.nativeRows ? { ...state, ...nativeRows } : state,
    getNativeScrollRef: h.nativeRows ? () => ({ measureInWindow: (callback: any) => callback(0, 62, 400, 600) }) : h.nativeMentionLayout ? () => ({
      measureInWindow: (callback: any) => callback(0, h.nativeMentionLayout!.viewportY, 400, h.nativeMentionLayout!.viewportHeight),
    }) : undefined,
    scrollToEnd: h.scrollToEnd,
    setVisibleContentAnchorOffset: (value: (offset: number) => number) => { h.nativeMentionLayout!.offset += value(0); },
    scrollToOffset: ({ offset, animated }: any) => {
      if (h.nativeMentionLayout) {
        if (h.nativeMentionLayout.staleOnScroll) h.nativeMentionLayout.staleOffset = h.nativeMentionLayout.offset;
        h.nativeMentionLayout.offset = offset;
      }
      return h.scrollTo({ y: offset, animated });
    }, scrollToItem: h.scrollToItem };
  const cells = useMemo(() => data.flatMap((item: any, index: number) =>
    h.rowWindow && (index < h.rowWindow[0] || index >= h.rowWindow[1]) && (h.omitPinnedCells || !props.alwaysRender?.indices?.includes(index)) ? [] : [el('div',
      { key: props.keyExtractor(item, index) }, renderItem({ item, index }))]),
    [data, props.extraData, h.rowWindow, props.alwaysRender?.indices?.join(','), h.retainListCells ? null : renderItem, h.retainListCells ? null : props.keyExtractor]);
  return el('div', { 'data-testid': props.testID }, ListHeaderComponent, cells, ListFooterComponent);
} }));
vi.mock('react-native', () => {
  const horizontalPadding = (style: unknown, edge: 'paddingLeft' | 'paddingRight') => {
    const flat = Object.assign({}, ...[style].flat());
    return flat[edge] ?? flat.paddingHorizontal;
  };
  const box = (tag: string) => ({ children, testID, accessibilityLabel, style, onLayout, onTouchStart, ref }: any) =>
    el(tag, { 'data-testid': testID, 'aria-label': accessibilityLabel,
      'data-fill': Object.assign({}, ...[style].flat()).backgroundColor,
      onTouchStart, ref: (node: any) => {
        if (node) {
          node.nativeLayout = onLayout ? (event: any) => { node.mockLayout = event.nativeEvent.layout; h.placeCell.get(testID)?.(event.nativeEvent.layout.y); onLayout(event); } : undefined;
          node.measureInWindow = (callback: any) => {
            const native = h.nativeMentionLayout;
            if (native && testID === 'botGroup.original.' + native.id) {
              const offset = native.staleOffset ?? native.offset;
              native.staleOffset = undefined;
              callback(0, native.viewportY + native.contentY - offset, native.invalid ? 0 : 402, native.height);
            } else callback(0, 62, 402, 812);
          };
          const { width } = Object.assign({}, ...[style].flat());
          if (h.runHeights[width]) node.getBoundingClientRect = () => (
            { top: 0, width, height: h.runHeights[width]! * node.textContent.length / 1600 });
          node.measureLayout = (_cell: unknown, callback: any) => {
            const layout = node.mockLayout;
            if (layout) callback(layout.x ?? 0, layout.y ?? 0, layout.width ?? 280, layout.height);
          };
        }
        if (typeof ref === 'function') ref(node); else if (ref) ref.current = node;
      },
      style: { minHeight: Object.assign({}, ...[style].flat()).minHeight,
        alignItems: Object.assign({}, ...[style].flat()).alignItems,
        flexWrap: Object.assign({}, ...[style].flat()).flexWrap,
        columnGap: Object.assign({}, ...[style].flat()).columnGap,
        paddingTop: Object.assign({}, ...[style].flat()).paddingTop,
        flexShrink: Object.assign({}, ...[style].flat()).flexShrink,
        paddingBottom: [style].flat().filter(Boolean).findLast((item: any) => item.paddingBottom !== undefined)?.paddingBottom,
        paddingLeft: horizontalPadding(style, 'paddingLeft'),
        paddingRight: horizontalPadding(style, 'paddingRight'),
        opacity: [style].flat().filter(Boolean).findLast((item: any) => item.opacity !== undefined)?.opacity,
        height: [style].flat().filter(Boolean).findLast((item: any) => item.height !== undefined)?.height,
        display: [style].flat().filter(Boolean).findLast((item: any) => item.display !== undefined)?.display } }, children);
  return {
    PanResponder: { create: () => ({ panHandlers: {} }) },
    UIManager: {}, LayoutAnimation: { configureNext() {} },
    View: box('div'), ScrollView: ({ ref, children, ...props }: any) => {
      h.scroll = props;
      h.scrolls[props.testID] = props;
      useImperativeHandle(ref, () => ({ scrollToEnd: h.scrollToEnd, scrollTo: h.scrollTo }));
      return el('div', { 'data-testid': props.testID }, children);
    }, KeyboardAvoidingView: ({ children, ...props }: any) => {
      h.keyboardAvoidingView = props;
      return el('div', null, children);
    },
    Modal: ({ visible, children }: any) => (visible ? el('div', { 'data-testid': 'modal' }, children) : null),
    Pressable: ({ children, onPress, onLongPress, disabled, testID, accessibilityLabel, accessibilityRole, accessibilityHint, accessibilityState,
      accessibilityValue, accessibilityActions, onAccessibilityAction, onAccessibilityTap, style, hitSlop }: any) => {
      const resolvedStyle = typeof style === 'function' ? style({ pressed: false }) : style;
      const flatStyle = Object.assign({}, ...[resolvedStyle].flat(Infinity).filter(Boolean));
      return el(
      onPress || onAccessibilityAction || onAccessibilityTap ? 'button' : 'div',
      {
        'data-testid': testID,
        'data-style': Object.keys(flatStyle).length ? JSON.stringify(flatStyle) : undefined,
        'data-hitslop': hitSlop !== undefined ? JSON.stringify(hitSlop) : undefined,
        'aria-label': accessibilityLabel,
        'aria-description': accessibilityHint,
        'aria-valuetext': accessibilityValue?.text,
        'aria-checked': accessibilityState?.checked !== undefined ? String(accessibilityState.checked) : undefined,
        role: accessibilityRole,
        disabled: onPress ? disabled : undefined,
        onClick: onPress,
        onContextMenu: onLongPress && !disabled ? (event: any) => { event.preventDefault?.(); event.stopPropagation?.(); onLongPress(); } : undefined,
        ref: testID && (onAccessibilityAction || onAccessibilityTap) ? (element: HTMLElement | null) => {
          if (element) h.accessibility.set(testID, { actions: accessibilityActions, tap: onAccessibilityTap, action: onAccessibilityAction });
          else h.accessibility.delete(testID);
        } : undefined,
      },
      typeof children === 'function' ? children({ pressed: false }) : children);
    },
    ActivityIndicator: ({ testID }: any) => el('i', { 'data-testid': testID ?? 'spinner' }),
    StyleSheet: { create: (value: unknown) => value, flatten: (style: unknown) => Object.assign({}, ...[style].flat(Infinity).filter(Boolean)), hairlineWidth: 1 },
    Platform: { get OS() { return h.platform.OS; }, select: (value: any) => value[h.platform.OS] },
    Alert: { alert: (...args: Parameters<typeof h.alert>) => {
      h.alert(...args);
      const [,, buttons, options] = args;
      if (buttons?.length !== 1 || !options?.onDismiss) return;
      if (h.holdInformationalAlert) h.informationalAlertDismissals.push(options.onDismiss);
      else buttons[0].onPress();
    } },
    ActionSheetIOS: { showActionSheetWithOptions: h.actionSheet },
    Linking: { openURL: h.linkingOpenURL },
    useWindowDimensions: () => h.window,
    Dimensions: { get: () => h.window, addEventListener: () => ({ remove() {} }) },
    AppState: { get currentState() { return h.appState; }, addEventListener: (_event: string, listener: (state: string) => void) => {
      h.appStateListeners.add(listener); return { remove: () => h.appStateListeners.delete(listener) };
    } },
    BackHandler: { addEventListener: (_event: string, fn: () => boolean) => { h.hardwareBack = fn; return { remove() {} }; } },
    Keyboard: { dismiss: h.keyboardDismiss, isVisible: () => h.keyboardVisible },
    AccessibilityInfo: {
      isScreenReaderEnabled: () => Promise.resolve(h.screenReader),
      addEventListener: (_event: string, listener: (enabled: boolean) => void) => {
        h.screenReaderListeners.add(listener);
        return { remove: () => h.screenReaderListeners.delete(listener) };
      },
    },
    Animated: { createAnimatedComponent: (component: any) => component, View: box('div'), Value: class { setValue() {} interpolate() { return this; } }, timing: () => ({ start() {}, stop() {} }),
      loop: () => ({ start() {}, stop() {} }), sequence: () => ({}) },
    Easing: { inOut: () => undefined, ease: undefined, bezier: () => undefined },
  };
});
vi.mock('expo-router', () => {
  const router = { back: h.back, replace: h.replace, push: h.push };
  return {
  useIsFocused: () => h.focused,
  Stack: {
    Screen: ({ options }: any) => { h.screenOptions.push(options); return typeof options.headerTitle === 'function' ? options.headerTitle() : null; },
    Toolbar: Object.assign(({ children }: any) => children, {
      View: ({ children }: any) => children,
      Button: ({ children, accessibilityLabel, onPress, disabled, selected }: any) => el('button', {
        'aria-label': accessibilityLabel, 'aria-pressed': selected, disabled, onClick: onPress,
      }, children),
      Menu: ({ children, title, icon, disabled }: any) => el('div', {
        'data-testid': `nativeToolbar.menu.${icon ?? 'menu'}`, 'aria-label': title, 'data-disabled': String(!!disabled),
      }, children),
      MenuAction: ({ children, onPress, disabled, icon }: any) => el('button', {
        'data-testid': `nativeToolbar.action.${icon ?? 'item'}`, disabled, onClick: onPress,
      }, children),
    }),
  },
  useRouter: () => router,
  useNavigation: () => ({ getState: () => h.navigation }),
  useFocusEffect: (effect: () => void) => useEffect(() => h.focused ? effect() : undefined, [effect, h.focused]),
}; });
vi.mock('expo-router/react-navigation', () => ({ useHeaderHeight: () => 72 }));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaInsetsContext: createContext(h.insets),
  SafeAreaView: ({ children, testID }: any) => el('main', { 'data-testid': testID }, children), useSafeAreaInsets: () => h.insets }));
vi.mock('@/session/SessionHeaderNativeControls', () => ({ SessionHeaderNativeBlur: ({ height, fadeInside }: any) => {
  h.headerBlur.push(height); h.headerFade.push(fadeInside);
  return el('div', { 'data-testid': 'headerBlur', 'data-height': height });
} }));
vi.mock('react-i18next', async (importOriginal) => {
  const t = (key: string, options?: Record<string, unknown>) => h.translate ? h.translate(key, options) : options
      ? `${key}(${Object.entries(options).map(([name, value]) => `${name}=${String(value)}`).join(',')})`
      : key;
  return { ...await importOriginal<typeof import('react-i18next')>(),
    useTranslation: () => ({ t, i18n: { language: 'zh-CN' } }),
  };
});
vi.mock('expo-crypto', () => ({ randomUUID: () => `uuid-${++h.uuid}` }));
vi.mock('lucide-react-native', () => Object.fromEntries(
  ['Puzzle', 'Copy', 'Share', 'ArrowUpRight', 'CornerDownRight', 'Circle', 'CircleDot', 'GitPullRequest', 'Bell', 'BellRing', 'ChevronLeft', 'MessagesSquare', 'MessageSquare', 'Search', 'Settings2', 'Plus', 'Square', 'Users', 'X', 'Check', 'CircleAlert', 'CircleCheck', 'CircleDashed', 'FileText', 'Info', 'Sparkles', 'Folder', 'Camera', 'Image',
    'Minus', 'ChevronUp', 'CircleMinus', 'Layers', 'ListChecks', 'ListTodo', 'Ellipsis', 'MoreHorizontal', 'Pencil', 'ChevronRight', 'ChevronDown', 'AtSign', 'Reply', 'SlidersHorizontal', 'UserPlus', 'SmilePlus', 'EyeOff', 'Trash2', 'Lock', 'Unlock']
    .map((name) => [name, () => null]),
));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  const useColors = () => tokens.palettes[useContext(testThemeContext) as keyof typeof tokens.palettes];
  return { ...tokens, useThemedStyles: (makeStyles: any) => makeStyles(useColors()),
    useTheme: () => ({ mode: useContext(testThemeContext), colors: useColors() }), monoFont: 'mono' };
});
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ invoke: h.processRead, subscribe: h.processSubscribe, unsubscribe: h.processUnsubscribe,
  openLink: h.openLink, onRemoteResourceChanged: h.resourceChanged, getPresenceAvailability: h.availability }) }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({
  isAuthenticated: Boolean(h.userId), user: h.userId ? { id: h.userId } : null, accountGeneration: h.accountGeneration, getAccessToken: async () => 'token', apiFetch: h.apiFetch,
}) }));
vi.mock('@/utils/backGuard', () => ({ goBackGuarded: h.leave }));
vi.mock('@/utils/useTaskListBack', () => ({ useTaskListBack: () => h.leave }));
vi.mock('@/platform/chrome/AnchoredPullDownMenu', () => ({ AnchoredPullDownMenu: ({ children, open, actions, onAction, onOpenChange }: any) =>
  el('div', null, children, open && actions.map((action: { id: string; title: string }) => el('button',
    { key: action.id, 'data-testid': `anchor.action.${action.id}`, onClick: () => { onOpenChange(false); onAction(action.id); } }, action.title))) }));
vi.mock('@/device-link/remoteResourceCache', () => ({
  markRemoteResourceRead: h.markRead,
  peekRemoteResourceReadAt: () => undefined,
  readRemoteResourceReadAt: h.localReadAt,
  hideCachedChatRooms: vi.fn(async () => undefined),
}));
vi.mock('@/device-link/remoteResourceAvailability', () => ({ readRemoteCollectionCache: () => [] }));
vi.mock('@/platform/chrome', async () => ({ showConfirm: h.confirm, ...(await import('@/platform/chrome/NativeSwitch')) }));
vi.mock('@/platform/chrome/NativeSwitch', () => ({ NativeSwitch: ({ testID, value, disabled, onValueChange }: any) =>
  el('button', { 'data-testid': testID, role: 'switch', 'aria-checked': value, disabled, onClick: () => onValueChange(!value) }) }));
vi.mock('@/platform/chrome/NativePullDownMenu', () => ({
  usesNativePullDownMenu: () => h.nativeMenus,
  NativePullDownMenu: ({ actions, onAction, children, testID, disabled, longPress }: any) => {
    const [opened, setOpened] = useState(false);
    const flat = (list: any[]): any[] => list.flatMap((action) => action.subactions ? flat(action.subactions) : [action]);
    return el('div', { 'data-testid': testID, onContextMenu: longPress ? () => setOpened(true) : undefined }, children, disabled || (longPress && !opened) ? null : flat(actions).map((action) => el('button', {
      key: action.id, 'data-testid': `${testID}.action.${action.id}`, 'data-state': action.state, disabled: action.disabled,
      onClick: () => onAction(action.id),
    }, action.title)));
  },
}));
vi.mock('@/components/AppText', () => ({
  MAX_FONT_SIZE_MULTIPLIER: 1.5,
  Text: ({ children, testID, onPress, onLongPress, onTouchStart, style, accessibilityRole, accessibilityLabel }: any) => el('span', {
    'aria-label': accessibilityLabel,
    'data-testid': testID,
    role: accessibilityRole,
    onClick: onPress,
    onContextMenu: onLongPress ? (event: any) => { event.preventDefault?.(); onLongPress(event); } : undefined,
    onTouchStart,
    'data-style': JSON.stringify(Object.assign({}, ...[style].flat(Infinity).filter(Boolean))),
  }, children),
  TextInput: ({ testID, ...props }: any) => { h.inputs[testID] = props; return el('input', { 'data-testid': testID, value: props.value ?? '', readOnly: true }); },
}));
vi.mock('@/components/PaperPlaneIcon', () => ({ PaperPlaneIcon: () => null }));
vi.mock('@/session/useConfirmLeaveWhileUploading', () => ({ useConfirmLeaveWhileUploading: (active: boolean) => { h.leaveGuard.push(active); return () => h.leaveDecision(); } }));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowActionButton: ({ action }: any) => el('button', {
    'data-testid': action.testID, 'aria-label': action.accessibilityLabel ?? action.label, 'aria-busy': action.busy ? 'true' : undefined,
    disabled: action.disabled || action.busy || !action.onPress, onClick: action.onPress,
  }, action.label),
  MainWindowActionGroup: ({ cancelAction, primaryActions, testID }: any) => el('div', { 'data-testid': testID },
    cancelAction ? el('button', {
      'data-testid': cancelAction.testID, 'aria-label': cancelAction.accessibilityLabel ?? cancelAction.label,
      disabled: cancelAction.disabled || cancelAction.busy || !cancelAction.onPress, onClick: cancelAction.onPress,
    }, cancelAction.label) : null,
    ...(primaryActions ?? []).map((action: any, idx: number) => el('button', {
      key: action.testID ?? idx, 'data-testid': action.testID, 'aria-label': action.accessibilityLabel ?? action.label,
      'aria-busy': action.busy ? 'true' : undefined,
      disabled: action.disabled || action.busy || !action.onPress, onClick: action.onPress,
    }, action.label)),
  ),
  MainWindowOptionButton: ({ label, onPress, selected, disabled, testID }: any) => el('button',
    { 'data-testid': testID, 'aria-pressed': selected, disabled, onClick: onPress }, label),
  MainWindowRowButton: ({ children, disabled, onPress, testID }: any) => el('button', { 'data-testid': testID, disabled, onClick: onPress }, children),
  MainWindowEmptyState: ({ title, copy, children, testID }: any) => el('section', { 'data-testid': testID }, title, copy, children),
}));
vi.mock('@/session/HomeHeaderGlassButton', () => ({
  HomeHeaderGlassButton: ({ onPress, testID, disabled, children }: any) => el('button', { 'data-testid': testID, disabled, onClick: onPress }, children),
}));
vi.mock('@/session/CompanionSheet', () => ({
  CompanionSheet: ({ visible, children, footer, preventDismiss, onClose, onClosed, onBack, trailingAction, testID }: any) => {
    if (testID === 'botGroup.settings') h.closeSettings = onClose;
    const was = useRef(visible);
    useEffect(() => { if (was.current && !visible) onClosed?.(); was.current = visible; }, [visible]);
    return visible ? el('div', { 'data-testid': testID, 'data-prevent-dismiss': String(!!preventDismiss) },
      el('button', { 'data-testid': `${testID}.close`, onClick: onClose }, 'Close'),
      onBack ? el('button', { 'data-testid': `${testID}.back`, onClick: onBack }) : null,
      trailingAction ? el('button', { 'data-testid': trailingAction.testID, disabled: trailingAction.disabled || trailingAction.busy, onClick: trailingAction.onPress }, trailingAction.label) : null,
      children, footer) : null;
  },
}));
vi.mock('@/session/BotGroupMentionPopover', () => ({
  BotGroupMentionPopover: ({ position, onClose, name, displayName, caption }: any) => el('div', {
    'data-testid': 'mentionPopover', 'data-position': JSON.stringify(position),
  }, el('div', { 'data-testid': 'botGroup.mention.identity' }, name, displayName, caption), el('button', { 'data-testid': 'botGroup.mention.identity.close', onClick: onClose }, 'Close')),
}));
vi.mock('@/session/BotGroupAvatars', () => {
  const identity = (botId: string, fallbackName = '', member?: { name: string }) => ({ botId, name: fallbackName || member?.name || botId });
  return {
  BOT_GROUP_MESSAGE_AVATAR_SIZE: 28, BOT_GROUP_STEP_AVATAR_SIZE: 24, BOT_GROUP_INLINE_AVATAR_SIZE: 20, BOT_GROUP_ROW_AVATAR_SIZE: 32, BOT_GROUP_MENTION_AVATAR_SIZE: 48,
  BotGroupAvatar: () => null, BotGroupDuoAvatar: () => null,
  useBotGroupIdentities: () => identity,
}; });
vi.mock('@/session/TeammateProcess', () => ({ useTeammateElapsedTitle: () => 'Working', TeammateWorkSegment: ({ title, children }: any) => el('div', null, title, children), TeammateProcessLink: ({ title, onPress }: any) => el('button', { onClick: onPress }, title), TeammateProcess: ({ title, children }: any) => el('section', null, title, children) }));
vi.mock('@/session/InteractionPanel', () => ({ InteractionPanel: () => null }));
vi.mock('@/session/BotGroupSpeakerRow', () => ({
  BotGroupSpeakerRow: ({ identity, activity, sessionId, onStop, stopPending, headerAction, footer, avatar }: any) => {
    const inspect = useContext(ProcessDisclosureViewport);
    return el('div', { 'data-testid': `speaker.${identity.botId}.${activity}`, 'data-session': sessionId }, avatar, identity.name, headerAction, footer,
      h.speakerDisclosure ? el('button', { 'data-testid': 'fixture.processCollapse', onClick: () => inspect?.(300) }, 'Collapse process') : null,
      onStop ? el('button', { 'data-testid': 'botGroup.work.stop', disabled: stopPending, onClick: onStop }, 'stop') : null);
  },
}));
vi.mock('expo-constants', () => ({ default: { executionEnvironment: 'bare' }, ExecutionEnvironment: { StoreClient: 'storeClient' } }));
vi.mock('react-native-reanimated', async () => {
  const { useRef } = await import('react');
  return {
    default: { View: ({ children, style }: any) => {
      if (!h.holdAnimationStart) return el('div', null, children);
      const layers = [style].flat();
      return el('div', {
        'data-origin': layers.findLast(layer => layer?.transformOrigin)?.transformOrigin,
        'data-transform': JSON.stringify(layers.findLast(layer => layer?.transform)?.transform),
      }, children);
    } },
    useSharedValue: (value: unknown) => useRef({ value }).current,
    useAnimatedRef: () => useRef(null),
    useDerivedValue: (calculate: () => unknown) => ({ get value() { return calculate(); } }),
    useAnimatedStyle: (calculate: () => any) => new Proxy({}, { get: (_target, key) => calculate()[key] }),
    useAnimatedReaction: () => {}, measure: () => null,
    withSpring: (value: unknown) => value,
    withTiming: (value: unknown) => h.holdAnimationStart ? 0 : value,
    withSequence: (...values: unknown[]) => values.at(-1),
    Easing: { out: (fn: any) => fn, in: (fn: any) => fn, cubic: (t: number) => t },
    interpolate: (value: number, input: number[], output: number[]) => output[input.indexOf(value)] ?? value,
    Extrapolation: { CLAMP: 'clamp' },
    runOnUI: (fn: any) => fn, runOnJS: (fn: any) => fn,
  };
});
vi.mock('@/platform/gestureHandler', () => {
  const gesture = () => { const chain: any = new Proxy({}, { get: () => () => chain }); return chain; };
  return { Gesture: { Pan: gesture, Native: gesture, Manual: gesture },
    GestureDetector: ({ children }: any) => children,
    GestureHandlerRootView: ({ children }: any) => el('div', null, children) };
});
vi.mock('@/session/useMobileKeyboardState', () => ({ useMobileKeyboardState: () => ({ visible: h.keyboardVisible, height: h.keyboardHeight, transition: { current: null } }) }));
vi.mock('@/session/ComposerDockKeyboardFollow', () => ({ DockKeyboardBottomSpacer: (props: any) => { h.spacer = props; return null; } }));
vi.mock('@/session/composerPullThrough', async () => {
  const { useMemo } = await import('react');
  const { ScrollView } = await import('react-native');
  return {
    useComposerPullThroughBridge: () => useMemo(() => ({ armed: { value: false }, event: { value: null }, grabberRef: { current: null } }), []),
    ComposerPullThroughScrollView: ({ bridge, ...props }: any) => el(ScrollView, props),
  };
});
vi.mock('@/session/MobileComposerInputRow', () => ({
  MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT: 28,
  MOBILE_COMPOSER_INPUT_MAX_HEIGHT: 160,
  ComposerResizeGrabber: ({ onAdjust }: any) => el('button', { 'data-testid': 'fixture.resize', onClick: () => onAdjust(1) }),
  MobileComposerInputRow: (props: any) => {
    h.row = props;
    if (props.inputRef) props.inputRef.current = { focus: h.inputFocus, blur: h.inputBlur, clear: h.inputClear, isFocused: () => h.inputFocused };
    return el('div', { 'data-testid': 'composer-row', 'data-card': props.cardActive ? 'true' : 'false' },
      props.resizeHandle, props.cardActive ? props.accessoryAbove : props.leading,
      el('span', { 'data-testid': 'placeholder' }, props.placeholder),
      props.cardActive ? props.toolbar : props.trailing);
  },
  ComposerToolbarLeftGroup: ({ children }: any) => el('div', null, children),
  ComposerToolbarSpacer: () => null,
}));
vi.mock('@/session/useMobileLocalAttachments', () => ({
  useMobileLocalAttachments: (options: any) => {
    const [pendingUploads, setPending] = useState<any[]>([]);
    h.local.options = options;
    h.local.setPending = setPending;
    return {
      pendingUploads, pastePlaceholderCount: 0, getUploadedAttachmentId: () => undefined,
      addImages: h.local.addImages, addDocument: h.local.addDocument, addPastedImages: h.local.addPastedImages,
      beginPastePlaceholders: vi.fn(), failPastePlaceholders: vi.fn(), enqueueUploads: h.local.enqueueUploads,
      removePendingUpload: h.local.removePendingUpload, retryPendingUpload: vi.fn(),
      waitForPendingUploads: h.local.wait, releaseUploadedSources: h.local.release, getPendingUploadCount: () => pendingUploads.length,
      insertUploadedAttachment: (current: any[], attachment: any) => [...current, attachment],
    };
  },
}));
vi.mock('@/session/mobileAttachmentUpload', () => ({ discardMobileUploadedAttachment: (attachment: unknown) => h.discarded.push(attachment) }));
vi.mock('@/session/useContextSheetMediaAssets', () => ({ resolveContextSheetMediaAssetForUpload: vi.fn() }));
vi.mock('@/session/useRecentPhotosPrefetch', () => ({ useRecentPhotosPrefetch: vi.fn() }));
vi.mock('expo-file-system/legacy', () => ({ deleteAsync: async (uri: string) => { h.deleted.push(uri); } }));
vi.mock('@/session/ContextSheet', () => ({
  ContextSheetChoiceRow: ({ options, onChange, testID }: any) => el('div', {}, ...options.map((option: any) =>
    el('button', { key: option.id, 'data-testid': testID + '.' + option.id, onClick: () => onChange(option.id) }, option.label))),
  ContextSheetTextField: ({ value, onChange, testID }: any) => el('input', { value, 'data-testid': testID, onChange: (e: any) => onChange(e.target.value) }),
  ContextSheet: ({ visible, children, media, error, title, testID }: any) => visible
    ? el('div', { 'data-testid': testID, 'aria-label': title }, media, children, error) : null,
  ContextSheetGroup: ({ label, children }: any) => el('section', { 'aria-label': label }, children),
  ContextSheetRow: ({ label, detail, onPress, disabled, testID }: any) => el('button',
    { 'data-testid': testID, disabled, onClick: onPress }, label, detail ? el('small', null, detail) : null),
}));
vi.mock('@/session/ContextSheetMediaViews', () => ({
  RecentPhotosStrip: ({ onToggleAsset, testID }: any) => el('button',
    { 'data-testid': testID, onClick: () => onToggleAsset({ id: 'asset-1', filename: 'IMG_1.HEIC', uri: 'ph://asset-1' }) }),
}));
vi.mock('@/session/ComposerAttachmentTray', () => ({
  ComposerAttachmentTray: ({ attachments, pendingUploads, onRemove, onRemovePending, removeDisabled, testIDPrefix }: any) => el('div',
    { 'data-testid': `${testIDPrefix}.attachmentTray` },
    ...attachments.map((item: any) => el('button', { key: item.id, 'data-testid': `tray.attachment.${item.id}`, disabled: removeDisabled, onClick: () => onRemove(item.id) }, item.name)),
    ...pendingUploads.map((item: any) => el('button', { key: item.localId, 'data-testid': `tray.pending.${item.localId}`, onClick: () => onRemovePending(item.localId) }, item.name))),
  ComposerAttachmentCollapsedBadge: ({ attachments, pendingUploads, onPress, testID }: any) => el('button',
    { 'data-testid': testID, onClick: onPress }, String(attachments.length + pendingUploads.length)),
}));
vi.mock('@/session/ImageLightbox', () => ({
  ImageLightbox: ({ images, initialUrl, resolveOpaqueSource, onResolveRemoteMedia }: any) => {
    const [url, setUrl] = useState(resolveOpaqueSource ? '' : initialUrl);
    useEffect(() => {
      if (resolveOpaqueSource) void onResolveRemoteMedia({ url: initialUrl }, {}).then((value: any) => setUrl(value.url));
    }, []);
    return el('div', { 'data-testid': 'lightbox', 'data-url': url, 'data-count': String(images.length) });
  },
}));
vi.mock('@/session/SvgFenceBlock', () => ({ SvgFenceBlock: () => null }));
vi.mock('@/session/MessageRenderer', async () => {
  const { useSessionQuickSend } = await import('@/session/SessionQuickSendContext');
  const { richAnswerText } = await import('@cindy/maker-shared/rich-answer');
  const { createContext } = await import('react');
  return { MessageHeavyContentVisibilityContext: createContext(true),
  MarkdownBody: ({ text }: any) => {
    const send = useSessionQuickSend();
    return el('button', { 'data-testid': 'rich-group-send', disabled: !send, onClick: () => send?.('Visible rich reply') }, richAnswerText(text));
  },
  WorkToolActivityRow: ({ activity }: any) => el('div', { 'data-testid': 'private-tool-row' }, activity.message.normalized.label, activity.toolResult),
  MessagePayloadModal: ({ payload, onClose }: any) => payload
    ? el('div', { 'data-testid': 'diagramModal', 'data-source': payload.body },
      el('button', { 'data-testid': 'diagramModal.close', onClick: onClose }, '关闭'))
    : null,
  AttachmentStrip: ({ attachments, onOpen, onOpenFile, onOpenImage, align }: any) => el('div', { 'data-testid': 'attachmentStrip', 'data-align': align },
    attachments.map((item: any, index: number) => el('button', {
      key: index, 'data-testid': `attachment.${item.kind}`, 'data-uri': item.uri ?? '',
      onClick: () => {
        const kindIndex = attachments.slice(0, index).filter((attachment: any) => attachment.kind === item.kind).length;
        if (item.kind === 'image' && onOpenImage) return onOpenImage(kindIndex);
        if (item.kind === 'file' && onOpenFile) return onOpenFile(kindIndex);
        return onOpen(item.kind === 'image'
          ? { kind: 'media', media: { kind: 'image', url: item.uri, previewable: false } }
          : { kind: 'file', title: item.name, body: '' });
      },
    }, item.name))),
};
});
vi.mock('@/session/useBotGroupRemoteMedia', () => {
  const resolve = async (media: any) => ({ url: media.url, previewable: true, mimeType: 'image/png' });
  return { useBotGroupRemoteMedia: () => resolve };
});
vi.mock('@/session/useHostTeammates', () => ({ useHostTeammates: (_host: unknown, _enabled: boolean, query = '') => { h.teammateQuery = query; return h.teammates; } }));
vi.mock('@/session/useBotGroupChat', () => ({ useBotGroupChat: (...args: unknown[]) => { h.hookCalls(...args); return h.chat; } }));
vi.mock('@/session/useBotGroupSettingsManagement', () => ({ useBotGroupSettingsManagement: (source: unknown) => {
  const management = h.management ?? { group: undefined, editable: false, loading: false, reason: 'unavailable', act: vi.fn(), refresh: vi.fn() };
  return { shown: management.group ?? source, ...management };
}, useCloudGroupCandidates: () => ({ ...h.teammates, rows: h.cloudRows ?? h.teammates.rows.map(row => ({ id: row.item.ref.id, name: row.item.display.title, avatar: null })) }) }));

vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => h.reduceMotion, getCachedReduceMotionEnabled: () => h.reduceMotion }));
vi.mock('@/session/listDisclosureTransition', () => ({ DisclosureItem: ({ children, testID }: any) => el('div', { 'data-testid': testID }, children) }));
vi.mock('@/session/FileBrowserSegmentedControl', () => ({
  FileBrowserSegmentedControl: ({ options, onChange, value }: any) => el('div', null, options.map((option: any) => el('button', {
    key: option.value, 'data-testid': option.testID, 'aria-pressed': option.value === value, onClick: () => onChange(option.value) }, option.label))),
}));
vi.mock('@/session/useTeammateNavigation', () => ({ useTeammateNavigation: () => ({ openTeammate: h.openTeammate }) }));
vi.mock('@/session/groupAvatarPicker', () => ({ pickGroupAvatar: () => h.pickAvatar() }));
vi.mock('@/session/CompanionPresenceRing', () => ({ CompanionPresenceRing: () => null }));
vi.mock('@/session/ThinkingDots', () => ({ ThinkingDots: () => null }));
const taskCardDevices = vi.hoisted(() => [] as string[]);
vi.mock('@/session/CompanionMessageCard', () => ({ CompanionTaskCard: ({ deviceId }: { deviceId: string }) => { taskCardDevices.push(deviceId); return null; } }));
import { BotGroupChatScreen } from '@/session/BotGroupChatScreen';
import { SettledPaneEdgeProvider } from '@/session/sessionPaneMotion';
import { BotGroupQuote } from '@/session/BotGroupQuote';
import { palettes, spacing } from '@/theme/tokens';
import { BotGroupComposer } from '@/session/BotGroupComposer';
import { computeBotGroupMentionPickerLayout } from '@/session/botGroupMentions';
import { parseBotGroupChatData } from '@/session/botGroupRemote';
import { formatBotGroupSelectionQuotes } from '@cindy/maker-shared/botGroupChat';
import { GeometryContext, PaneViewportProvider } from '@/platform/AdaptiveWindowContext';
import { sessionPaneLayout } from '@/session/sessionPaneLayout';
import { HEADER_BLUR_FADE_OUTSIDE } from '@/session/edgeBlurMask';
import { CHAT_HEADER_MIN_HEIGHT } from '@/session/ChatIdentityHeader';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const message = (id: string, sequence: number, overrides: Partial<BotGroupRemoteChatData['messages'][number]>) => ({
  id, sequence, kind: 'message' as const, authorKind: 'bot' as const, authorBotId: null, authorName: '', content: '',
  mentions: { all: false, botIds: [] }, noticeCode: null, planId: null, files: [], attachments: [], createdAt: sequence * 1000, ...overrides,
});

function group(overrides: Partial<BotGroupRemoteChatData> = {}): BotGroupRemoteChatData {
  return {
    id: 'g1', supportsOwnedStop: true, name: '官网介绍页', replyMode: 'all', speakingMode: 'auto',
    members: [
      { botId: 'mimi', name: '咪咪', avatar: '🐱', avatarColor: 'red', status: 'active', isOwned: true },
      { botId: 'abu', name: '阿布', avatar: '🦉', avatarColor: 'blue', status: 'active', isOwned: true },
      { botId: 'xiaoman', name: '小满', avatar: '', avatarColor: '', status: 'active', isOwned: true },
    ],
    organizerBotId: 'mimi', projectDir: null, projectDirName: 'site', lastMessage: null, speakingBotIds: [], planningBotId: null,
    openPlan: { id: 'p1', status: 'proposed', currentStep: null, stepCount: 2, currentBotName: null, currentStepStatus: null },
    createdAt: 1, updatedAt: 2, hasMoreBefore: true,
    round: { status: 'idle', speakers: [], canContinue: true },
    messages: [
      message('m1', 1, { authorKind: 'user', content: '@咪咪 帮我做官网', mentions: { all: false, botIds: ['mimi'] } }),
      message('m2', 2, { authorBotId: 'mimi', authorName: '咪咪', content: '**好的**，我看看' }),
      message('m3', 3, { kind: 'round-end', authorKind: 'system' }),
      message('m4', 4, { kind: 'notice', authorKind: 'system', authorBotId: 'abu', authorName: '阿布', noticeCode: 'member-failed' }),
      message('m5', 5, { kind: 'round-end', authorKind: 'system' }),
      message('m6', 6, { kind: 'plan', authorBotId: 'mimi', authorName: '咪咪', planId: 'p1' }),
      message('m7', 7, { authorBotId: 'abu', authorName: '阿布', content: '写好了', planId: 'p0', files: ['docs/页面想法.md'] }),
      message('m8', 8, { kind: 'notice', authorKind: 'system', authorName: '阿布', noticeCode: 'member-timeout', planId: 'p0' }),
      message('m9', 9, { kind: 'plan-end', authorKind: 'system', planId: 'p0' }),
    ],
    plans: [
      { id: 'p1', canStop: true, status: 'proposed', organizerBotId: 'mimi', organizerName: '咪咪', currentStep: null, workDir: null, branch: null, createdAt: 1, updatedAt: 1,
        steps: [
          { position: 0, canStop: true, botId: 'mimi', botName: '咪咪', task: '想清楚这页讲什么', status: 'pending' },
          { position: 1, canStop: true, botId: 'abu', botName: '阿布', task: '写代码', status: 'pending' },
        ] },
      { id: 'p0', status: 'done', organizerBotId: 'mimi', organizerName: '咪咪', currentStep: 2, workDir: null, branch: null, createdAt: 1, updatedAt: 1,
        steps: [0, 1, 2].map((position) => ({ position, botId: 'abu', botName: '阿布', task: `步骤${position}`, status: 'done' as const })) },
    ],
    ...overrides,
  };
}

let root: Root;
let node: HTMLDivElement;
const byId = (id: string) =>
  (node.querySelector(`[data-testid="${id}"]`)
    ?? [...node.querySelectorAll('[data-testid]')].find(candidate => candidate.getAttribute('data-testid') === id)
    ?? null) as HTMLButtonElement | null;
const all = (id: string) => [...node.querySelectorAll(`[data-testid="${id}"]`)];
async function click(id: string) {
  const target = byId(id);
  if (!target) throw new Error(`missing ${id}`);
  await act(async () => { target.click(); });
}
function holdAvatar(botId: string) {
  const target = byId(`botGroup.avatarMention.${botId}`);
  if (!target) throw new Error(`Missing mention avatar for ${botId}`);
  target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
}
async function longPress(id: string) {
  const target = byId(id);
  if (!target) throw new Error(`missing ${id}`);
  await act(async () => { target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
}
async function openTopicMenu(messageId: string) {
  await longPress(`botGroup.message.press.${messageId}`);
  const menu = byId(`botGroup.thread.context.${messageId}`);
  expect(menu).not.toBeNull();
}
async function render(data: BotGroupRemoteChatData | null = group(), kind: 'ready' | 'loading' | 'missing' | 'error' = 'ready', threadRootId?: string, deviceId = 'mac', routeGroupId = 'g1', drawerCoveringChat = false) {
  h.chat = { pending: [],
    ...h.chat,
    state: kind === 'ready' ? { kind, group: data } : kind === 'error' ? { kind, message: 'x' } : { kind },
  };
  const screen = el(BotGroupChatScreen, { drawerCoveringChat, deviceId, deviceName: deviceId ? 'Mac' : '', groupId: routeGroupId, threadRootId, sessionEntry: h.sessionEntry });
  await act(async () => root.render(el(testThemeContext.Provider, { value: h.themeMode },
    h.paneEdge === undefined ? screen : el(SettledPaneEdgeProvider, { value: h.paneEdge }, screen))));
}

beforeEach(() => {
  h.holdInformationalAlert = false;
  h.keyboardVisible = false; h.keyboardHeight = 0;
  h.translate = null; h.themeMode = 'light'; h.accountGeneration = 1; h.userId = 'owner';
  h.storage.clear();
  resetBotGroupDraftStoreForTest();
  h.scrolls = {}; h.placeCell.clear(); h.rowWindow = null; h.omitPinnedCells = false; h.speakerDisclosure = false; h.nativeMentionLayout = null; h.paneEdge = undefined; h.run = null; h.runHeights = {}; h.runLayout = null; h.syncLayout = () => {};
  h.retainListCells = false; h.listAtEnd = false; h.listFailure = null; h.nativeRows = null;
  h.nativeMenus = true;
  shareSelectionStore.exit();
  clearChatServerMediaCache();
  h.management = null;
  h.cloudRows = null;
  h.navigation = { index: 0, routes: [{ params: {} }] }; h.hardwareBack = null; h.sessionEntry = undefined;
  vi.clearAllMocks();
  h.exported = []; h.pngExport.mockResolvedValue('encoded');
  h.uuid = 0; h.inputs = {}; h.teammateQuery = ''; h.teammates = { rows: [], loading: false, failed: false };
  h.appState = 'active'; h.appStateListeners.clear();
  h.windowSceneState = 'foregroundActive';
  h.screenReader = false; h.reduceMotion = true; h.screenReaderListeners.forEach(listener => listener(false));
  h.platform.OS = 'ios'; h.focused = true; h.inputFocused = false; h.keyboardVisible = false; h.keyboardAvoidingView = null; h.headerBlur = []; h.headerFade = []; h.screenOptions = [];
  h.insets = { top: 59, bottom: 34, left: 0, right: 0 };
  h.chat = { pending: [], reload: vi.fn(), act: vi.fn(async () => ({ effects: [] })), online: true };
  h.discarded = []; h.deleted = []; h.leaveGuard = []; h.leaveDecision = async () => false;
  h.local = {
    options: null, setPending: null,
    addImages: vi.fn(), addDocument: vi.fn(), addPastedImages: vi.fn(), enqueueUploads: vi.fn(),
    removePendingUpload: vi.fn(), release: vi.fn(), wait: vi.fn(async () => ({ failedCount: 0 })),
  };
  h.confirm.mockResolvedValue(true);
  h.localReadAt.mockResolvedValue(null);
  node = document.createElement('div');
  root = createRoot(node);
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
    for (const dismiss of h.informationalAlertDismissals.splice(0)) dismiss();
  });
  resetAppForegroundStateForTests();
  resetLocalSendMotionForTests();
  vi.useRealTimers();
});

describe('group timeline', () => {
  it.each(['reading', 'latest', 'dragging', 'touched'])('holds the line being read when the sidebar rewraps a long reply (%s)', async mode => {
    vi.useFakeTimers();
    h.platform.OS = 'android';
    h.paneEdge = 0;
    const item = message('long-reply', 1, { content: '阅读位置'.repeat(400) });
    const room = `sidebar-reading-${mode}`;
    const data = group({ id: room, messages: [item], openPlan: null, plans: [] });
    h.nativeMentionLayout = { id: item.id, contentY: 0, height: 3980, viewportY: 100, viewportHeight: 500, offset: 0, contentLength: 4100, start: 0 };
    await render(data, 'ready', undefined, 'mac', room);
    const offset = mode === 'latest' ? 3600 : 1500;
    const event = { nativeEvent: { contentOffset: { y: offset }, contentSize: { height: 4100 }, layoutMeasurement: { height: 500 } } };
    await act(async () => {
      h.scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
      h.scroll.onScrollBeginDrag();
      h.nativeMentionLayout!.offset = offset;
      h.scroll.onScroll(event);
      if (mode !== 'dragging') h.scroll.onScrollEndDrag(event);
      await vi.advanceTimersByTimeAsync(300);
    });
    h.scrollTo.mockClear();
    h.paneEdge = 280;
    await render(data, 'ready', undefined, 'mac', room);
    Object.assign(h.nativeMentionLayout, { height: 5580, contentLength: 5700 });
    await act(async () => {
      if (mode === 'touched') h.scroll.onTouchStart?.();
      h.scroll.onItemSizeChanged({ itemKey: item.id });
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(h.scrollTo).not.toHaveBeenCalled();
    const next = h.nativeMentionLayout.offset;
    if (mode === 'dragging' || mode === 'touched') return expect(next).toBe(offset);
    if (mode === 'latest') return expect(next).toBeGreaterThanOrEqual(offset);
    expect(next).toBeGreaterThan(2150);
    expect(next).toBeLessThanOrEqual(2200);
  });

  it('holds the line in the commit that rewraps a plain group reply below its name', async () => {
    vi.useFakeTimers();
    h.platform.OS = 'android';
    h.paneEdge = 0;
    const item = message('long-reply', 1, { content: '阅读位置'.repeat(400) });
    const data = group({ id: 'sidebar-run', messages: [item], openPlan: null, plans: [] });
    h.nativeMentionLayout = { id: item.id, contentY: 0, height: 3980, viewportY: 100, viewportHeight: 500, offset: 0, contentLength: 4100, start: 0 };
    h.run = { height: 3600, width: 700 };
    h.runHeights = { 700: 3600, 460: 5400 };
    await render(data, 'ready', undefined, 'mac', 'sidebar-run');
    const event = { nativeEvent: { contentOffset: { y: 1500 }, contentSize: { height: 4100 }, layoutMeasurement: { height: 500 } } };
    await act(async () => {
      h.runLayout!({ nativeEvent: { layout: {} }, currentTarget: {
        getBoundingClientRect: () => ({ ...h.run!, top: 100 - h.nativeMentionLayout!.offset + 300 }),
      } });
      h.scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
      h.scroll.onScrollBeginDrag();
      h.nativeMentionLayout!.offset = 1500;
      h.scroll.onScroll(event);
      h.scroll.onScrollEndDrag(event);
      await vi.advanceTimersByTimeAsync(300);
    });
    h.scrollTo.mockClear();
    h.syncLayout = () => {
      h.run = { height: 5400, width: 460 };
      Object.assign(h.nativeMentionLayout!, { height: 5780, contentLength: 5900 });
    };
    h.paneEdge = 280;
    await render(data, 'ready', undefined, 'mac', 'sidebar-run');
    const listPaddingTop = 12;
    expect(Math.abs(h.nativeMentionLayout.offset - 1500 - (1750 - listPaddingTop - 300) * (5400 / 3600 - 1))).toBeLessThan(15);
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(h.scrollTo).not.toHaveBeenCalled();
  });

  it.each([[true, { minIndexForVisible: 0 }], [false, undefined]])('holds the native scroll position on iOS when the panes slide: %s', async (slides, expected) => {
    h.panesSlide = slides;
    try {
      await render(group({ id: `anchor-${slides}`, messages: [message('m', 1, {})], openPlan: null, plans: [] }), 'ready', undefined, 'mac', `anchor-${slides}`);
      expect(h.scroll.renderScrollComponent({}).props.maintainVisibleContentPosition).toEqual(expected);
    } finally {
      h.panesSlide = false;
    }
  });

  it.each([['expands', 0, 5700], ['collapses', 280, 2900]])('keeps the latest group reply at the bottom in the commit that rewraps it when the sidebar %s', async (_name, edge, contentLength) => {
    vi.useFakeTimers();
    h.paneEdge = edge;
    const item = message('long-reply', 1, { authorBotId: 'mimi', content: '阅读位置'.repeat(400) });
    const room = `sidebar-end-${edge}`;
    const data = group({ id: room, messages: [item], openPlan: null, plans: [] });
    h.nativeMentionLayout = { id: item.id, contentY: 0, height: 3980, viewportY: 100, viewportHeight: 500, offset: 3600, contentLength: 4100, start: 0 };
    await render(data, 'ready', undefined, 'mac', room);
    const event = { nativeEvent: { contentOffset: { y: 3600 }, contentSize: { height: 4100 }, layoutMeasurement: { height: 500 } } };
    await act(async () => {
      h.scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
      h.scroll.onScrollBeginDrag();
      h.scroll.onScroll(event);
      h.scroll.onScrollEndDrag(event);
      await vi.advanceTimersByTimeAsync(300);
    });
    h.scrollTo.mockClear();
    h.nativeMentionLayout.offset = 3600;
    h.syncLayout = () => {
      const clamped = Math.min(3600, contentLength - 500);
      Object.assign(h.nativeMentionLayout!, { contentLength, height: contentLength - 120, offset: 3600 });
      nativeClamp = 3600 - clamped;
    };
    let nativeClamp = 0;
    h.paneEdge = 280 - edge;
    await render(data, 'ready', undefined, 'mac', room);
    expect(h.nativeMentionLayout.offset - nativeClamp).toBe(contentLength - 500);
    expect(h.scrollTo).not.toHaveBeenCalled();
  });

  it('shows a cloud group timeline without offering a send or run control before group execution is installed', async () => {
    h.translate = (key, options) => i18n.t(key, { ...options, lng: 'en' });
    await render(group({ serverBacked: true, supportsGroupExecution: false,
      plans: [], round: { status: 'idle', speakers: [], canContinue: false, canStop: false },
      messages: [message('read-only', 1, { content: 'Visible history' })] }));
    expect(byId('botGroup.row.read-only')).not.toBeNull();
    expect(byId('botGroup.executionUnavailable')?.textContent)
      .toBe('This computer can’t reply in group chats yet. You can still view and manage this group.');
    expect(byId('botGroup.composerContainer')).toBeNull();
    expect(byId('botGroup.plan.start')).toBeNull();
  });
  it('opens the group diagram source and dismisses its viewer on close or blur', async () => {
    const source = 'flowchart LR\nA --> B';
    const data = group({ messages: [message('diagram', 1, { authorBotId: 'mimi', content: '```mermaid\n' + source + '\n```' })] });
    await render(data);
    expect(byId('diagramModal')).toBeNull();
    await click('botGroup.openDiagram');
    expect(byId('diagramModal')?.getAttribute('data-source')).toBe(source);
    await click('diagramModal.close');
    expect(byId('diagramModal')).toBeNull();
    await click('botGroup.openDiagram');
    h.focused = false;
    await render(data);
    expect(byId('diagramModal')).toBeNull();
    h.focused = true;
    await render(data);
    expect(byId('diagramModal')).toBeNull();
  });

  it('clears an open diagram on group access loss without reopening it when access returns', async () => {
    h.chat.server = true;
    const source = 'flowchart LR\nA --> B';
    const data = group({ serverBacked: true, messages: [message('diagram', 1, { authorBotId: 'mimi', content: '```mermaid\n' + source + '\n```' })] });
    await render(data, 'ready', undefined, '');
    await click('botGroup.openDiagram');
    expect(byId('diagramModal')?.getAttribute('data-source')).toBe(source);
    await render(null, 'missing', undefined, '');
    expect(byId('botGroup.unavailable')).not.toBeNull();
    expect(byId('diagramModal')).toBeNull();
    await render(data, 'ready', undefined, '');
    expect(byId('diagramModal')).toBeNull();
    await click('botGroup.openDiagram');
    expect(byId('diagramModal')?.getAttribute('data-source')).toBe(source);
  });

  it.each(['deleted', 'unavailable'] as const)('closes a posted-reply diagram when its source is %s while the group stays ready', async status => {
    h.chat.server = true;
    const source = 'flowchart LR\nA --> B';
    const share = { messageId: 'source', threadRootId: 'thread-root', status: 'available' as const,
      authorKind: 'bot' as const, authorBotId: 'mimi', authorName: 'Bot', sharedByAuthor: false,
      content: '```mermaid\n' + source + '\n```', attachments: [], createdAt: 1000, edited: false };
    const posted = message('posted-diagram', 1, { threadShare: share });
    const data = group({ serverBacked: true, messages: [posted] });
    await render(data, 'ready', undefined, '');
    await click('botGroup.openDiagram');
    expect(byId('diagramModal')?.getAttribute('data-source')).toBe(source);
    await render({ ...data, messages: [status === 'deleted' ? { ...posted, deleted: true }
      : { ...posted, threadShare: { ...share, status: 'unavailable', content: '' } }] }, 'ready', undefined, '');
    expect(byId('diagramModal')).toBeNull();
    await render(data, 'ready', undefined, '');
    expect(byId('diagramModal')).toBeNull();
    await click('botGroup.openDiagram');
    expect(byId('diagramModal')?.getAttribute('data-source')).toBe(source);
  });

  function diagramPostFixture() {
    const source = 'flowchart LR\nA --> B';
    const share = { messageId: 'source', threadRootId: 'thread-root', status: 'available' as const,
      authorKind: 'bot' as const, authorBotId: 'mimi', authorName: 'Bot', sharedByAuthor: false,
      content: '```mermaid\n' + source + '\n```', attachments: [], createdAt: 1000, edited: false };
    const posted = message('posted-diagram', 1, { threadShare: share });
    return { source, share, posted, data: group({ serverBacked: true, messages: [posted] }) };
  }

  it('temporarily hides a posted diagram during source loading and restores the unchanged viewer', async () => {
    h.chat.server = true;
    const { source, share, posted, data } = diagramPostFixture();
    await render(data, 'ready', undefined, '');
    await click('botGroup.openDiagram');
    await render({ ...data, messages: [{ ...posted, threadShare: { ...share, status: 'loading', content: '' } }] }, 'ready', undefined, '');
    expect(byId('diagramModal')).toBeNull();
    await render(data, 'ready', undefined, '');
    expect(byId('diagramModal')?.getAttribute('data-source')).toBe(source);
  });

  it.each(['edited', 'removed'])('clears a posted diagram when the source Mermaid is %s', async change => {
    h.chat.server = true;
    const { share, posted, data } = diagramPostFixture();
    await render(data, 'ready', undefined, '');
    await click('botGroup.openDiagram');
    const nextSource = 'flowchart LR\nA --> C';
    const updated = { ...data, messages: [{ ...posted, threadShare: { ...share, edited: true,
      content: change === 'edited' ? '```mermaid\n' + nextSource + '\n```' : 'Diagram removed' } }] };
    await render(updated, 'ready', undefined, '');
    expect(byId('diagramModal')).toBeNull();
    await render(data, 'ready', undefined, '');
    expect(byId('diagramModal')).toBeNull();
    await render(updated, 'ready', undefined, '');
    if (change === 'edited') {
      await click('botGroup.openDiagram');
      expect(byId('diagramModal')?.getAttribute('data-source')).toBe(nextSource);
    } else expect(byId('botGroup.openDiagram')).toBeNull();
  });

  it('keeps an 「@伙伴名 (所属用户)」 spelling whole and opens my own companion', async () => {
    h.translate = (key, options) => i18n.t(key, { ...options, lng: 'en' });
    const data = group({ serverBacked: true, messages: [message('legacy-owner-label', 1, {
      authorKind: 'user', isSelf: true, content: '@Cindy (Me) 先看', mentions: { all: false, botIds: [] },
    })] });
    data.members = [
      { botId: 'mine', actorKind: 'bot', name: 'Cindy', ownerName: 'Me', avatar: '', avatarColor: '', status: 'active', isOwned: true },
      { botId: 'cindy', actorKind: 'bot', assistant: true, name: 'Cindy', avatar: '', avatarColor: '', status: 'active', isOwned: false },
    ];
    await render(data);
    const mention = [...node.querySelectorAll('span')].find(span => span.textContent === '@Cindy (Me)');
    expect(mention).toBeDefined();
    await act(async () => mention!.click());
    expect(byId('botGroup.mention.identity')?.textContent).toContain('Me');
  });

  it.each([
    [true, 'fr', 'Tous', undefined], [false, 'fr', 'Tous', undefined],
    [true, 'de', 'Al', 'Alle Teammitglieder'],
    [true, 'fr', 'Tous', 'Tous les coéquipiers'],
    [true, 'es', 'Todos los', 'Todos los compañeros'],
    [true, 'pt-PT', 'Tod', 'Todos os colegas'],
    [true, 'pt-BR', 'Tod', 'Todos os colegas'],
    [true, 'zh-Hans-x-lzh', '诸', '诸同僚'],
    [true, 'zh-Hant-x-lzh', '諸', '諸同僚'],
    [true, 'en', 'Al', 'All teammates'],
    [true, 'ko', '모든', '모든 동료'],
  ] as const)('keeps a %s/%s broadcast whole beside %s (legacy=%s)', async (own, locale, name, legacyLabel) => {
    h.translate = (key, options) => i18n.t(key, { ...options, lng: 'en' });
    const broadcastLabel = legacyLabel ?? i18n.t('groupChat.mention.allBots', { lng: locale });
    const content = `@${name} @${broadcastLabel}`;
    const mentions = resolveBotGroupMentions(content, { members: [{ botId: 'mimi', name }],
      allLabels: [i18n.t('groupChat.mention.all', { lng: locale })], allBotLabels: [broadcastLabel] });
    expect(mentions).toEqual({ all: false, allBots: true, botIds: ['mimi'] });
    const data = group({ serverBacked: true, messages: [message('prefix-broadcast', 1, {
      authorKind: 'user', isSelf: own, content, mentions,
    })] });
    data.members[0] = { ...data.members[0]!, name };
    await render(data);
    const spans = () => [...node.querySelectorAll('span')];
    const broadcast = spans().find(span => span.textContent === `@${broadcastLabel}`)!;
    expect(broadcast).toBeDefined();
    expect(spans().filter(span => span.textContent === `@${name}`)).toHaveLength(1);
    await act(async () => broadcast.click());
    expect(byId('botGroup.mention.identity')).toBeNull();
    await act(async () => spans().find(span => span.textContent === `@${name}`)!.click());
    expect(byId('botGroup.mention.identity')?.textContent).toContain(name);
    await click('botGroup.mention.identity.close');
    data.messages[0]!.mentions = { all: false, botIds: [] };
    await render(data);
    await act(async () => spans().find(span => span.textContent === `@${broadcastLabel}`)!.click());
    expect(byId('botGroup.mention.identity')).toBeNull();
    expect(h.chat.act).not.toHaveBeenCalled();
  });

  it.each([['es', 'es'], ...SUPPORTED_LOCALES.map(lng => [lng, 'en'])])('keeps %s teammate broadcasts out of personal identity when read in %s', async (senderLocale, readerLocale) => {
    h.translate = (key, options) => i18n.t(key, { ...options, lng: readerLocale });
    const name = i18n.t('groupChat.mention.allBots', { lng: senderLocale });
    const allLabel = i18n.t('groupChat.mention.all', { lng: senderLocale });
    const qualified = `${name} (Ana)`;
    const content = `@${qualified} @${name}`;
    const mentions = resolveBotGroupMentions(content, {
      members: [{ botId: 'mimi', name: qualified }], allLabels: [allLabel], allBotLabels: [name],
    });
    expect(mentions).toEqual({ all: false, allBots: true, botIds: ['mimi'] });
    const data = group({ serverBacked: true, messages: [message('broadcast', 1, {
      authorKind: 'user', isSelf: true, content, mentions,
    })] });
    data.members[0] = { ...data.members[0]!, name, nickname: name, ownerName: 'Ana', isOwned: false, actorKind: 'bot' };
    await render(data);
    const bubble = byId('botGroup.message.user')!;
    expect(bubble.querySelectorAll('span[role="link"]')).toHaveLength(0);
    expect(bubble.textContent).toContain(content);
    expect(byId('botGroup.mention.identity')).toBeNull();
    data.messages[0]!.mentions = { all: false, botIds: [] };
    await render(data);
    await act(async () => [...node.querySelectorAll('span')].find(span => span.textContent === `@${name}`)!.click());
    expect(byId('botGroup.mention.identity')).toBeNull();
  });

  it.each([[true, false], [false, false], [true, true]])('opens the named member from sent text (own=%s, topic=%s) and returns to the message', async (own, topic) => {
    h.translate = (key, options) => i18n.t(key, { ...options, lng: 'zh-CN' });
    const data = group({ serverBacked: true, messages: [message('mention', 1, {
      authorKind: 'user', isSelf: own, content: '@咪咪 看看这段正文', mentions: { all: false, botIds: ['mimi'] }, threadRootId: topic ? 'topic-root' : undefined,
    })] });
    data.members[0] = { ...data.members[0]!, actorKind: 'bot', ownerName: '王悦', isOwned: false, nickname: '咪咪', displayName: 'Cindy', status: 'paused' };
    if (topic) {
      data.messages.unshift(message('topic-root', 0, { content: '话题根消息' }));
      h.chat = { ...h.chat, server: true };
    }
    await render(topic ? data : parseBotGroupChatData(data)!, 'ready', topic ? 'topic-root' : undefined, topic ? '' : 'mac');
    const mention = [...node.querySelectorAll('span')].find(span => span.textContent === '@咪咪')!;
    expect(mention).toBeDefined();
    expect(JSON.parse(mention.getAttribute('data-style')!).textDecorationLine).toBeUndefined();
    const tapMention = async () => act(async () => {
      const touch = new Event('touchstart', { bubbles: true });
      Object.defineProperties(touch, { pageX: { value: 108 }, pageY: { value: 246 } });
      mention.dispatchEvent(touch); mention.click();
    });
    await tapMention();
    expect(JSON.parse(byId('mentionPopover')!.getAttribute('data-position')!)).toMatchObject({ x: 108, y: 184 });
    expect(hasActiveNativeModal()).toBe(true);
    expect(byId('botGroup.mention.identity')?.textContent).toContain('Cindy');
    expect(byId('botGroup.mention.identity')?.textContent).toContain('王悦 的伙伴');
    expect(byId('botGroup.mention.identity')?.textContent).toContain('咪咪');
    expect(byId('botGroup.mention.identity')?.textContent).not.toContain('咪咪 (王悦)');
    expect(byId('botGroup.mention.identity')?.textContent).toContain('已暂停');
    expect(byId('botGroup.mention.identity')?.textContent).not.toContain('groupChat.');
    expect(h.chat.act).not.toHaveBeenCalled();
    h.themeMode = 'dark';
    await render(topic ? data : parseBotGroupChatData(data)!, 'ready', topic ? 'topic-root' : undefined, topic ? '' : 'mac');
    expect(byId('botGroup.mention.identity')).toBeNull();
    expect(hasActiveNativeModal()).toBe(false);
    await tapMention();
    expect(byId('botGroup.mention.identity')?.textContent).toContain('Cindy');
    await click('botGroup.mention.identity.close');
    expect(byId('botGroup.mention.identity')).toBeNull();
    expect(hasActiveNativeModal()).toBe(false);
    expect(node.textContent).toContain('@咪咪 看看这段正文');
    await act(async () => mention.click());
    expect(byId('botGroup.mention.identity')?.textContent).toContain('咪咪');
    expect(byId('botGroup.mention.identity')?.textContent).toContain('王悦 的伙伴');
    expect(JSON.parse(byId('mentionPopover')!.getAttribute('data-position')!)).toMatchObject({ x: 201, y: 406 });
  });

  it('shows a 引用回复 block from the loaded original, and only the author once it is deleted', async () => {
    const originalId = '11111111-1111-4111-8111-111111111111';
    const quote = { messageId: originalId, authorName: '咪咪', authorKind: 'bot' as const, excerpt: 'old snapshot', attachmentCount: 0, attachmentName: null, sequence: 2 };
    const data = group();
    data.messages.push(message(originalId, 9, { authorBotId: 'mimi', authorName: '咪咪', content: '**好的**，我看看' }),
      message('q1', 10, { authorKind: 'user', content: '就按这个来', quote }));
    await render(parseBotGroupChatData(data)!);
    const block = byId('botGroup.quote')!;
    expect(block.textContent).toContain('咪咪');
    expect(block.textContent).toContain('**好的**，我看看');
    expect(block.textContent).not.toContain('old snapshot');
    const deleted = group();
    deleted.messages = [message(originalId, 9, { authorBotId: 'mimi', authorName: '咪咪', deleted: true, content: '（消息已删除）' }),
      message('q1', 10, { authorKind: 'user', content: '就按这个来', quote: { ...quote, excerpt: '私密的原文' } })];
    await render(parseBotGroupChatData(deleted)!);
    expect(byId('botGroup.quote')!.textContent).toContain('groupChat.quote.deleted');
    expect(node.textContent).not.toContain('私密的原文');
    await render({ ...deleted, hasMoreBefore: false, messages: [deleted.messages[1]] });
    await click('botGroup.quote');
    expect(h.alert.mock.lastCall?.slice(0, 1)).toEqual(['groupChat.quote.unavailable']);
  });

  it('shows a task another owner\'s teammate started from the group as its posted title and state', async () => {
    const meta = { v: 1 as const, role: 'delegation-request' as const, delegationId: 'task-1', fromBotId: 'abu', fromBotName: '阿布', toBotId: null,
      toBotName: 'Cindy', parentSessionId: 'group-lane', childSessionId: 'child-1', objective: '写官网首页' };
    const data = group({ serverBacked: true, members: [
      { botId: 'mimi', name: '咪咪', avatar: '🐱', avatarColor: 'red', status: 'active', isOwned: true },
      { botId: 'abu', name: '阿布', avatar: '🦉', avatarColor: 'blue', status: 'active', isOwned: false },
    ] });
    data.messages.push(message('t1', 20, { authorBotId: 'abu', authorName: '阿布', content: '先读伙伴的回复正文',
      task: { meta, state: 'waiting', title: '官网首页', summary: '首页要放几个案例？' } }));
    await render(parseBotGroupChatData(data)!);
    const card = byId('botGroup.task')!;
    const readingOrder = byId('botGroup.row.t1')!.textContent!;
    expect(readingOrder.indexOf('先读伙伴的回复正文')).toBeLessThan(readingOrder.indexOf('官网首页'));
    expect(card.textContent).toContain('官网首页');
    expect(card.textContent).toContain('groupChat.task.state.waiting');
    expect(card.textContent).toContain('首页要放几个案例？');
    expect(byId('botGroup.task.live')).toBeNull();
    await openTopicMenu('t1');
    await click('botGroup.thread.context.t1.action.quote');
    expect(byId('botGroup.cancelReply')).not.toBeNull();
  });

  it('opens my own teammate\'s task live in a group entered straight from the Chat Server, via the companion\'s home computer', async () => {
    const meta = { v: 1 as const, role: 'delegation-request' as const, delegationId: 'task-3', fromBotId: 'mimi', fromBotName: '咪咪', toBotId: null,
      toBotName: 'Cindy', parentSessionId: 'group-lane', childSessionId: 'child-3', objective: '写官网首页' };
    const data = group({ serverBacked: true, members: [
      { botId: 'mimi', name: '咪咪', avatar: '🐱', avatarColor: 'red', status: 'active', isOwned: true, homeDeviceId: 'pc' },
      { botId: 'abu', name: '阿布', avatar: '🦉', avatarColor: 'blue', status: 'active', isOwned: true, homeDeviceId: null },
    ] });
    data.messages.push(message('t3', 22, { authorBotId: 'mimi', authorName: '咪咪', content: '我开了个任务', task: { meta, state: 'started', title: '官网首页' } }),
      message('t4', 23, { authorBotId: 'abu', authorName: '阿布', content: '我也开了', task: { meta: { ...meta, delegationId: 'task-4', fromBotId: 'abu' }, state: 'started', title: '整理行程' } }));
    h.chat = { pending: [], ...h.chat, server: true, state: { kind: 'ready', group: data } };
    await act(async () => root.render(el(BotGroupChatScreen, { deviceId: '', deviceName: '', groupId: 'g1' })));
    expect(all('botGroup.task.live')).toHaveLength(1);
    expect(byId('botGroup.task')!.textContent).toContain('整理行程');
  });

  it('reads my own teammate\'s live task on its home computer when the group is opened through another computer', async () => {
    const meta = { v: 1 as const, role: 'delegation-request' as const, delegationId: 'task-5', fromBotId: 'mimi', fromBotName: '咪咪', toBotId: null,
      toBotName: 'Cindy', parentSessionId: 'group-lane', childSessionId: 'child-5', objective: '写官网首页' };
    const data = group({ serverBacked: true, members: [
      { botId: 'mimi', name: '咪咪', avatar: '🐱', avatarColor: 'red', status: 'active', isOwned: true, homeDeviceId: 'pc' },
      { botId: 'abu', name: '阿布', avatar: '🦉', avatarColor: 'blue', status: 'active', isOwned: true, homeDeviceId: null },
    ] });
    data.messages.push(message('t5', 24, { authorBotId: 'mimi', authorName: '咪咪', content: '我开了个任务', task: { meta, state: 'started', title: '官网首页' } }),
      message('t6', 25, { authorBotId: 'abu', authorName: '阿布', content: '我也开了', task: { meta: { ...meta, delegationId: 'task-6', fromBotId: 'abu' }, state: 'started', title: '整理行程' } }));
    taskCardDevices.length = 0;
    await render(parseBotGroupChatData(data)!);
    expect(all('botGroup.task.live')).toHaveLength(2);
    expect([...new Set(taskCardDevices)].sort()).toEqual(['mac', 'pc']);
  });

  it('shows a task from an author who has left the group as a snapshot, never a lookup on this phone\'s computer', async () => {
    const meta = { v: 1 as const, role: 'delegation-request' as const, delegationId: 'task-2', fromBotId: 'gone', fromBotName: '离开的伙伴', toBotId: null,
      toBotName: 'Cindy', parentSessionId: 'group-lane', childSessionId: 'child-2', objective: '整理行程' };
    const data = group({ serverBacked: true, members: [
      { botId: 'mimi', name: '咪咪', avatar: '🐱', avatarColor: 'red', status: 'active', isOwned: true },
    ] });
    data.messages.push(message('t2', 21, { authorBotId: 'gone', authorName: '离开的伙伴', content: '我也开了',
      task: { meta, state: 'started', title: '整理行程' } }));
    await render(parseBotGroupChatData(data)!);
    const card = byId('botGroup.task')!;
    expect(card.textContent).toContain('整理行程');
    expect(card.textContent).toContain('groupChat.task.state.started');
    expect(byId('botGroup.task.live')).toBeNull();
  });

  it('uses keyboard padding without fixing the Android group height at its first layout', async () => {
    h.platform.OS = 'android';
    await render();
    expect(h.keyboardAvoidingView).toMatchObject({ enabled: true, behavior: 'padding' });
    expect(h.headerBlur).toEqual([]);
    expect(byId('botGroup.timelineViewport')!.style.minHeight).toBe('');
  });

  it.each([undefined, '11111111-1111-4111-8111-111111111111'])('retains an Android group or thread draft and one send control while resizing with the keyboard open (%s)', async threadRootId => {
    h.platform.OS = 'android';
    const original = h.window;
    onTestFinished(() => { h.window = original; });
    const deviceId = threadRootId ? '' : 'mac';
    h.chat.server = Boolean(threadRootId);
    const state = group({ openPlan: null, serverBacked: Boolean(threadRootId), ...(threadRootId
      ? { messages: [message(threadRootId, 1, { authorKind: 'user', content: 'Topic root' })] }
      : {}) });
    h.window = { ...original, width: 840, height: 420 };
    await render(state, 'ready', threadRootId, deviceId);
    await act(async () => { h.row.onFocus(); h.row.onChangeText('Keep the draft on resize'); });
    const composer = byId('composer-row');

    h.keyboardVisible = true;
    h.window = { ...original, width: 320, height: 700 };
    await render(state, 'ready', threadRootId, deviceId);
    expect(h.keyboardAvoidingView).toMatchObject({ enabled: true, behavior: 'padding' });
    expect(byId('composer-row')).toBe(composer);
    expect(h.row.value).toBe('Keep the draft on resize');
    expect(all('botGroup.composer.send')).toHaveLength(1);
    expect(byId('botGroup.composer.send')?.disabled).toBe(false);

    h.window = { ...original, width: 840, height: 390 };
    await render(state, 'ready', threadRootId, deviceId);
    expect(byId('composer-row')).toBe(composer);
    expect(h.row.value).toBe('Keep the draft on resize');
    await click('botGroup.composer.send');
    expect(h.chat.act.mock.calls.filter(([name]: [string]) => name === 'send')).toEqual([
      ['send', expect.objectContaining({ text: 'Keep the draft on resize' })],
    ]);
  });

  it('floats the iOS header on the task header blur instead of an opaque band', async () => {
    await render();
    expect(h.headerBlur.at(-1)).toBe(72);
    expect(h.headerFade.at(-1)).toBe(0);
  });

  it.each([false, true])('acknowledges a displayed capability notice only at the measured tail (thread=%s)', async thread => {
    vi.useFakeTimers();
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const roomId = id(1), selfId = id(2), botId = id(3), rootId = id(4), noticeId = id(5);
    const rootMessage: ChatMessage = { id: rootId, seq: '1', authorId: botId, author: { kind: 'bot', name: 'Bot' },
      origin: 'bot', createdAt: '2026-11-03T00:00:00Z', deleted: false, threadRootId: null,
      content: [{ type: 'text', text: 'Earlier reply' }] };
    const notice: ChatMessage = { ...rootMessage, id: noticeId, seq: '2', threadRootId: thread ? rootId : null,
      content: [buildBotGroupCapabilityNotice('ATTACHMENTS_UNAVAILABLE', 'Attachment unavailable')] };
    const page: ChatPage = { threadRootId: thread ? rootId : undefined, before: null, messages: [rootMessage, notice],
      snapshot: { room: { id: roomId, name: 'Group', kind: 'group', state: 'joined', archived: false,
        revision: 1, created_at: '2026-11-03', updated_at: '2026-11-03', response_mode: 'all', speaking_mode: 'auto' },
        members: [], cursor: '2', messages: [rootMessage, notice], reads: [
          { thread_key: 'main', read_seq: '1' }, ...(thread ? [{ thread_key: rootId, read_seq: '1', following: true }] : []),
        ] } };
    const markRead = vi.fn();
    h.chat = { ...h.chat, server: true, markRead,
      state: { kind: 'ready', group: chatGroupView(page, selfId) } };
    await act(async () => root.render(el(BotGroupChatScreen, { deviceId: '', deviceName: '', groupId: roomId,
      threadRootId: page.threadRootId })));
    expect(node.textContent).toContain('groupChat.notice.capability.ATTACHMENTS_UNAVAILABLE');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(32);
      h.scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
      h.scroll.onContentSizeChange(400, 2000);
    });
    expect(markRead).not.toHaveBeenCalled();
    await act(async () => h.scroll.onScroll({ nativeEvent: { contentOffset: { y: 1500 },
      contentSize: { height: 2000 }, layoutMeasurement: { height: 500 } } }));
    expect(markRead).toHaveBeenCalledWith(expect.arrayContaining([noticeId]));
  });

  it('returns from history without new messages and resumes following the tail', async () => {
    await render();
    await act(async () => h.scroll.onScroll({ nativeEvent: {
      contentOffset: { y: 200 }, contentSize: { height: 2000 }, layoutMeasurement: { height: 500 },
    } }));
    const jump = byId('botGroup.jumpToLatest') as HTMLButtonElement;
    expect(jump).not.toBeNull();
    expect(byId('botGroup.newMessages')).toBeNull();
    h.scrollToEnd.mockClear();
    await act(async () => jump.click());
    expect(h.scrollToEnd).toHaveBeenCalledWith({ animated: true });
    await act(async () => h.scroll.onScroll({ nativeEvent: {
      contentOffset: { y: 400 }, contentSize: { height: 2000 }, layoutMeasurement: { height: 500 },
    } }));
    h.scrollToEnd.mockClear();
    await act(async () => h.scroll.onContentSizeChange(400, 2200));
    expect(h.scrollToEnd).toHaveBeenCalledWith({ animated: false });
    await act(async () => h.scroll.onScrollBeginDrag());
    h.scrollToEnd.mockClear();
    await act(async () => h.scroll.onContentSizeChange(400, 2300));
    expect(h.scrollToEnd).not.toHaveBeenCalled();
    await act(async () => h.scroll.onScrollEndDrag({ nativeEvent: {
      contentOffset: { y: 1500 }, contentSize: { height: 2000 }, layoutMeasurement: { height: 500 },
    } }));
    expect(byId('botGroup.jumpToLatest')).toBeNull();
    h.scrollToEnd.mockClear();
    await act(async () => h.scroll.onContentSizeChange(400, 2100));
    expect(h.scrollToEnd).toHaveBeenCalledWith({ animated: false });
  });

  it('keeps following initial content growth across intermediate layout scroll events on open', async () => {
    await render();
    h.scrollToEnd.mockClear();
    await act(async () => {
      h.scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
      h.scroll.onContentSizeChange(400, 2000);
    });
    expect(h.scrollToEnd).toHaveBeenCalledWith({ animated: false });
    await act(async () => h.scroll.onScroll({ nativeEvent: {
      contentOffset: { y: 0 }, contentSize: { height: 2000 }, layoutMeasurement: { height: 500 },
    } }));
    h.scrollToEnd.mockClear();
    await act(async () => h.scroll.onContentSizeChange(400, 2600));
    expect(h.scrollToEnd).toHaveBeenCalledWith({ animated: false });
  });

  it('reserves the group viewport from the window snapshot before native layout callbacks', async () => {
    h.insets = { top: 59, bottom: 0, left: 0, right: 0 };
    const geometry = { width: 951, height: 669, insets: { top: 0, right: 84, bottom: 34, left: 0 },
      regularWidth: true, regularHeight: true, barEdge: 'right' as const, regions: [], reservedRegionsSupported: false };
    h.chat = { ...h.chat, state: { kind: 'ready', group: group() } };
    const screen = () => act(async () => root.render(el(GeometryContext.Provider, { value: geometry },
      el(BotGroupChatScreen, { deviceId: 'mac', deviceName: 'Mac', groupId: 'g1' }))));
    await screen();
    expect(byId('botGroup.screen')?.style.paddingBottom).toBe('0px');
    expect(h.spacer.restingBottom).toBe(34);
    expect(byId('botGroup.screen')?.style.paddingRight).toBe('0px');
    expect(h.scroll.scrollIndicatorInsets.top).toBeGreaterThan(0);
    const clearance = h.scroll.scrollIndicatorInsets.top;
    h.insets = { ...geometry.insets };
    await screen();
    expect(h.spacer.restingBottom).toBe(34);
    expect(h.scroll.scrollIndicatorInsets.top).toBe(clearance);
  });

  it.each([
    { width: 1194, height: 834, inset: 0, messageId: 'm2', persistent: true },
    { width: 1194, height: 834, inset: 0, messageId: 'm1', persistent: true },
    { width: 844, height: 390, inset: 47, messageId: 'm2', persistent: false },
    { width: 390, height: 844, inset: 0, messageId: 'm2', persistent: false },
  ])('keeps the long-press menu for $messageId in the chat pane at $width × $height', async ({ width, height, inset, messageId, persistent }) => {
    const geometry = { width, height, insets: { top: 24, bottom: 20, left: inset, right: inset },
      regularWidth: width >= 600, regularHeight: height >= 600, barEdge: 'none' as const, regions: [], reservedRegionsSupported: false };
    const layout = sessionPaneLayout(geometry);
    expect(layout.persistent).toBe(persistent);
    const { x, width: paneWidth } = layout.detail;
    const originalWindow = h.window;
    try {
      h.window = { ...originalWindow, width, height };
      h.insets = geometry.insets;
      h.chat = { ...h.chat, state: { kind: 'ready', group: group() } };
      await act(async () => root.render(
        <GeometryContext.Provider value={geometry}>
          <PaneViewportProvider value={{ ...layout.detail, height }}>
            <BotGroupChatScreen deviceId="mac" deviceName="Mac" groupId="g1" />
          </PaneViewportProvider>
        </GeometryContext.Provider>,
      ));
      await openTopicMenu(messageId);
      const placement = byId(`botGroup.thread.context.${messageId}`)?.parentElement?.parentElement?.style;
      expect(placement?.alignItems).toBe(messageId === 'm1' ? 'flex-end' : 'flex-start');
      if (width === 390) expect(placement?.paddingTop).toBe(`${62 + spacing.md}px`);
      expect(placement?.paddingLeft).toBe(`${x + spacing.lg}px`);
      expect(placement?.paddingRight).toBe(`${width - x - paneWidth + spacing.lg}px`);
    } finally {
      h.window = originalWindow;
    }
  });

  it.each([
    { width: 280, hinge: false, scrolls: true },
    { width: 860, hinge: true, scrolls: true },
    { width: 560, hinge: false, scrolls: false },
  ])('leaves room for more reactions in the Android chat pane ($width, hinge=$hinge)', async ({ width, hinge, scrolls }) => {
    const originalWindow = h.window;
    onTestFinished(() => { h.window = originalWindow; });
    const messageId = '11111111-1111-4111-8111-111111111111';
    const geometry = { width, height: 840, insets: { top: 24, bottom: 20, left: 0, right: 0 },
      regularWidth: width >= 600, regularHeight: true, barEdge: 'none' as const, regions: hinge
        ? [{ x: 516, y: 0, width: 24, height: 840, kind: 'division' as const }] : [], reservedRegionsSupported: hinge };
    const graph = sessionPaneLayout(geometry);
    if (hinge) expect(graph.detail.width).toBe(320);
    h.platform.OS = 'android';
    h.window = { ...h.window, width, height: geometry.height };
    h.insets = geometry.insets;
    h.chat.server = true;
    h.chat.react = vi.fn(async () => {});
    h.chat.state = { kind: 'ready', group: group({ serverBacked: true, openPlan: null, messages: [
      message(messageId, 1, { authorKind: 'user', content: 'Synthetic group message' }),
    ] }) };
    await act(async () => root.render(
      <GeometryContext.Provider value={geometry}>
        <PaneViewportProvider value={{ ...graph.detail, height: geometry.height }}>
          <BotGroupChatScreen deviceId="" deviceName="" groupId="g1" />
        </PaneViewportProvider>
      </GeometryContext.Provider>,
    ));
    await openTopicMenu(messageId);
    const shell = byId('botGroup.messageMenu.quickReactions')!;
    expect(shell).not.toBeNull();
    const more = byId('botGroup.messageMenu.react.more')!;
    expect(shell.contains(more)).toBe(true);
    expect(shell.querySelectorAll('[data-testid^="botGroup.messageMenu.react."]')).toHaveLength(7);
    const scrollId = 'botGroup.messageMenu.quickReactionsScroll';
    const scroll = byId(scrollId);
    if (scrolls) {
      expect(scroll).not.toBeNull();
      expect(h.scrolls[scrollId].horizontal).toBe(true);
      expect(h.scrolls[scrollId].keyboardShouldPersistTaps).toBe('handled');
      expect(scroll!.contains(more)).toBe(false);
      expect(scroll!.querySelectorAll('[data-testid^="botGroup.messageMenu.react."]')).toHaveLength(6);
    } else {
      expect(scroll).toBeNull();
    }
    await click('botGroup.messageMenu.react.more');
    expect(byId('botGroup.messageMenu')).toBeNull();
    expect(byId('botGroup.reactions.pickerGrid')).not.toBeNull();
  });

  it('keeps a single open group reaction menu usable while Android unfolds and refolds', async () => {
    const originalWindow = h.window;
    onTestFinished(() => { h.window = originalWindow; });
    const messageId = '11111111-1111-4111-8111-111111111111';
    h.platform.OS = 'android';
    h.chat.server = true;
    h.chat.react = vi.fn(async () => {});
    h.chat.state = { kind: 'ready', group: group({ serverBacked: true, openPlan: null, messages: [
      message(messageId, 1, { authorKind: 'user', content: 'Synthetic group reply' }),
    ] }) };
    const atWidth = async (width: number) => {
      const geometry = { width, height: 840, insets: { top: 24, bottom: 20, left: 0, right: 0 },
        regularWidth: width >= 600, regularHeight: true, barEdge: 'none' as const, regions: [], reservedRegionsSupported: false };
      const layout = sessionPaneLayout(geometry);
      h.window = { ...h.window, width, height: geometry.height };
      h.insets = geometry.insets;
      await act(async () => root.render(
        <GeometryContext.Provider value={geometry}>
          <PaneViewportProvider value={{ ...layout.detail, height: geometry.height }}>
            <BotGroupChatScreen deviceId="" deviceName="" groupId="g1" />
          </PaneViewportProvider>
        </GeometryContext.Provider>,
      ));
    };

    await atWidth(280);
    await openTopicMenu(messageId);
    const tray = byId('botGroup.messageMenu.quickReactions')!;
    const entries = () => Array.from(tray.querySelectorAll('[data-testid^="botGroup.messageMenu.react."]'))
      .map(button => button.getAttribute('data-testid'));
    const first = entries();
    const scrollId = 'botGroup.messageMenu.quickReactionsScroll';
    expect(first).toHaveLength(7);
    expect(byId(scrollId)).not.toBeNull();
    await atWidth(820);
    expect(byId('botGroup.messageMenu.quickReactions')).toBe(tray);
    expect(entries()).toEqual(first);
    expect(byId(scrollId)).toBeNull();
    await atWidth(280);
    expect(byId('botGroup.messageMenu.quickReactions')).toBe(tray);
    expect(entries()).toEqual(first);
    expect(entries().at(-1)).toBe('botGroup.messageMenu.react.more');
    expect(byId(scrollId)).not.toBeNull();
    await click('botGroup.messageMenu.react.more');
    expect(byId('botGroup.messageMenu')).toBeNull();
    expect(byId('botGroup.reactions.pickerGrid')).not.toBeNull();
    expect(h.chat.react).not.toHaveBeenCalled();
  });

  it('keeps the last long-press action reachable below quick reactions in landscape', async () => {
    const originalWindow = h.window;
    const messageId = '11111111-1111-4111-8111-111111111111';
    const menuId = 'botGroup.thread.context.' + messageId;
    try {
      h.window = { ...originalWindow, width: 844, height: 390 };
      h.insets = { top: 24, bottom: 20, left: 47, right: 47 };
      h.chat.server = true;
      await render(group({ serverBacked: true, openPlan: null, messages: [
        message(messageId, 1, { authorKind: 'user', content: 'Landscape', canLock: true, canDelete: true }),
      ] }), 'ready', undefined, '');
      await openTopicMenu(messageId);
      const top = parseFloat(byId(menuId)!.parentElement!.parentElement!.style.paddingTop);
      expect(byId('botGroup.messageMenu.quickReactions')).not.toBeNull();
      const scrollId = 'botGroup.messageMenu.actions';
      expect(byId(scrollId)?.contains(byId(menuId + '.action.delete'))).toBe(true);
      expect(top + 56 + h.scrolls[scrollId].style.maxHeight).toBeLessThanOrEqual(390 - h.insets.bottom);
      await click(menuId + '.action.quote');
      expect(byId('botGroup.quote')?.textContent).toContain('Landscape');
    } finally {
      h.window = originalWindow;
    }
  });

  it.each([
    { direct: true, own: false, width: 390, height: 844, inset: 0, above: false },
    { direct: true, own: true, width: 1194, height: 834, inset: 0, above: true },
    { direct: false, own: false, width: 1194, height: 834, inset: 0, above: true },
    { direct: false, own: true, width: 844, height: 390, inset: 47, above: false },
  ])('opens the long-press menu from the facing bubble edge (direct=$direct, own=$own, width=$width)', async ({ direct, own, width, height, inset, above }) => {
    const originalWindow = h.window;
    onTestFinished(() => { h.window = originalWindow; h.holdAnimationStart = false; });
    const geometry = { width, height, insets: { top: 24, bottom: 20, left: inset, right: inset },
      regularWidth: width >= 600, regularHeight: height >= 600, barEdge: 'none' as const, regions: [], reservedRegionsSupported: false };
    const pane = sessionPaneLayout(geometry).detail;
    const id = '11111111-1111-4111-8111-111111111111';
    h.window = { ...h.window, width, height };
    h.insets = geometry.insets;
    h.reduceMotion = false;
    h.chat.server = true;
    h.chat.state = { kind: 'ready', group: group({ serverBacked: true, openPlan: null, conversationKind: direct ? 'direct' : 'group',
      messages: [message(id, 1, { authorKind: 'user', isSelf: own, content: 'Short message' })] }) };
    await act(async () => root.render(
      <GeometryContext.Provider value={geometry}>
        <PaneViewportProvider value={{ ...pane, height }}>
          <BotGroupChatScreen deviceId="" deviceName="" groupId="g1" />
        </PaneViewportProvider>
      </GeometryContext.Provider>,
    ));
    const y = above ? height - 100 : 100;
    const left = own ? spacing.lg : 54;
    const anchor = byId('botGroup.message.press.' + id)!.parentElement!.parentElement as any;
    anchor.measureInWindow = (callback: any) => callback(pane.x + left, y, pane.width - left - spacing.lg, 44);
    h.holdAnimationStart = true;
    await openTopicMenu(id);
    const menu = byId('botGroup.thread.context.' + id)!;
    const panel = menu.parentElement!;
    const placement = panel.parentElement!.style;
    expect(placement.paddingLeft).toBe(`${pane.x + left}px`);
    expect(placement.paddingRight).toBe(`${width - pane.x - pane.width + spacing.lg}px`);
    expect(!!byId('botGroup.messageMenu.quickReactions')).toBe(!direct);
    const rows = menu.querySelectorAll('[data-testid*=".action."]').length;
    const top = parseFloat(placement.paddingTop);
    const facingEdge = above ? top + rows * 44 + (direct ? 0 : 56) : top;
    const [{ translateY }, { scale }] = JSON.parse(panel.dataset.transform!);
    expect(facingEdge + translateY).toBe(above ? y : y + 44);
    expect(scale).toBeLessThan(1);
    expect(panel.dataset.origin).toBe(`${own ? 'right' : 'left'} ${above ? 'bottom' : 'top'}`);
    await click('botGroup.thread.context.' + id + '.action.quote');
    expect(byId('botGroup.quote')?.textContent).toContain('Short message');
  });

  it('aligns a left-aligned long-press menu with the measured message anchor inside the chat pane', async () => {
    const messageId = '11111111-1111-4111-8111-111111111111';
    h.chat.server = true;
    h.chat.react = vi.fn(async () => {});
    await render(group({ serverBacked: true, openPlan: null, messages: [
      message(messageId, 1, { authorBotId: 'mimi', authorName: '咪咪', content: 'Left bubble' }),
    ] }));
    const anchor = byId('botGroup.message.press.' + messageId)!.parentElement!.parentElement as any;
    anchor.measureInWindow = (callback: any) => callback(54, 320, 320, 60);
    await openTopicMenu(messageId);
    const placement = byId('botGroup.thread.context.' + messageId)!.parentElement!.parentElement!.style;
    expect(placement.paddingLeft).toBe(`${54}px`);
    expect(placement.paddingRight).toBe(`${spacing.lg}px`);
  });

  it('aligns a self-authored topic card long-press menu with its measured anchor instead of the pane right edge', async () => {
    const messageId = '11111111-1111-4111-8111-111111111111';
    h.chat.server = true;
    h.chat.react = vi.fn(async () => {});
    await render(group({ serverBacked: true, chatMode: 'topic', supportsTopicMode: true, topicPostPermission: 'all', openPlan: null, messages: [
      message(messageId, 1, { authorKind: 'user', isSelf: true, authorBotId: 'u-self', authorName: '我', title: 'My topic', content: 'Topic body' }),
    ] }), 'ready', undefined, '');
    const anchor = byId('botGroup.message.press.' + messageId)!.parentElement!.parentElement as any;
    anchor.measureInWindow = (callback: any) => callback(54, 320, 320, 60);
    await openTopicMenu(messageId);
    const placement = byId('botGroup.thread.context.' + messageId)!.parentElement!.parentElement!.style;
    expect(placement.alignItems).toBe('flex-start');
    expect(placement.paddingLeft).toBe(`${54}px`);
    expect(placement.paddingRight).toBe(`${spacing.lg}px`);
  });

  it('keeps a tall long-press menu beside its anchor without covering it', async () => {
    const messageId = '11111111-1111-4111-8111-111111111111';
    const menuId = 'botGroup.thread.context.' + messageId;
    h.chat.server = true;
    h.chat.react = vi.fn(async () => {});
    await render(group({ serverBacked: true, openPlan: null, messages: [
      message(messageId, 1, { authorKind: 'user', content: 'Long message', canLock: true, canDelete: true }),
    ] }), 'ready', undefined, '');
    const anchor = byId('botGroup.message.press.' + messageId)!.parentElement!.parentElement as any;
    anchor.measureInWindow = (callback: any) => callback(16, 200, 358, 450);
    await openTopicMenu(messageId);
    expect(byId('botGroup.messageMenu.quickReactions')).not.toBeNull();
    const rows = byId(menuId)!.querySelectorAll('[data-testid*=".action."]').length;
    expect(rows).toBeGreaterThanOrEqual(3);
    const top = parseFloat(byId(menuId)!.parentElement!.parentElement!.style.paddingTop);
    const maxActionHeight = h.scrolls['botGroup.messageMenu.actions'].style.maxHeight;
    expect(top).toBe(200 + 450 + spacing.sm);
    expect(top + 56 + maxActionHeight).toBeLessThanOrEqual(844 - Math.max(h.insets.bottom, spacing.xl) - spacing.sm);
  });

  it.each([
    { name: 'group phone rotation', threadRootId: undefined, before: [390, 844], after: [844, 390], anchorY: 700,
      insets: { top: 59, bottom: 34, left: 0, right: 0 }, nextInsets: { top: 0, bottom: 21, left: 59, right: 59 } },
    { name: 'topic phone rotation', threadRootId: 't1', before: [390, 844], after: [844, 390], anchorY: 700,
      insets: { top: 59, bottom: 34, left: 0, right: 0 }, nextInsets: { top: 0, bottom: 21, left: 59, right: 59 } },
    { name: 'group iPad window resize', threadRootId: undefined, before: [1000, 1000], after: [1000, 600], anchorY: 850,
      insets: { top: 24, bottom: 20, left: 10, right: 10 }, nextInsets: { top: 24, bottom: 20, left: 10, right: 10 } },
  ])('keeps the open long-press menu on screen after $name', async ({ threadRootId, before, after, anchorY, insets, nextInsets }) => {
    const originalWindow = h.window;
    onTestFinished(() => { h.window = originalWindow; });
    const messageId = '11111111-1111-4111-8111-111111111111';
    const menuId = 'botGroup.thread.context.' + messageId;
    h.chat.server = true;
    h.chat.react = vi.fn(async () => {});
    h.chat.state = { kind: 'ready', group: group({ serverBacked: true, openPlan: null, messages: [
      ...(threadRootId ? [message(threadRootId, 1, { authorKind: 'user', content: 'Topic root' })] : []),
      message(messageId, 2, { authorKind: 'user', content: 'Resize', threadRootId: threadRootId ?? null }),
    ] }) };
    let pane = { x: 0, width: 0 };
    const resize = async ([width, height]: number[], nextInsets: typeof insets) => {
      const geometry = { width: width!, height: height!, insets: nextInsets, regularWidth: width! >= 600, regularHeight: height! >= 600,
        barEdge: 'none' as const, regions: [], reservedRegionsSupported: false };
      h.window = { ...h.window, width: width!, height: height! };
      h.insets = nextInsets;
      pane = sessionPaneLayout(geometry).detail;
      await act(async () => root.render(
        <GeometryContext.Provider value={geometry}>
          <PaneViewportProvider value={{ ...sessionPaneLayout(geometry).detail, height: height! }}>
            <BotGroupChatScreen deviceId="" deviceName="" groupId="g1" threadRootId={threadRootId} />
          </PaneViewportProvider>
        </GeometryContext.Provider>,
      ));
    };
    const place = () => {
      const { paddingTop, paddingLeft, paddingRight } = byId(menuId)!.parentElement!.parentElement!.style;
      const rows = byId(menuId)!.querySelectorAll('[data-testid*=".action."]').length;
      return { top: parseFloat(paddingTop), left: parseFloat(paddingLeft), right: parseFloat(paddingRight),
        menuHeight: 56 + rows * 44, maxHeight: h.scrolls['botGroup.messageMenu.actions'].style.maxHeight };
    };
    await resize(before, insets);
    const anchor = byId('botGroup.message.press.' + messageId)!.parentElement!.parentElement as any;
    const measure = vi.fn((callback: any) => callback(16, anchorY, 358, 44));
    anchor.measureInWindow = measure;
    await openTopicMenu(messageId);
    expect(measure).toHaveBeenCalledOnce();
    const overlay = byId('botGroup.messageMenu');
    const opened = place();
    expect(opened.top).toBe(anchorY - opened.menuHeight - 8);

    await resize(after, nextInsets);
    const bottom = after[1]! - Math.max(nextInsets.bottom, 24) - 8;
    const minTop = Math.max(nextInsets.top, 24) + 8;
    const resized = place();
    expect(byId('botGroup.messageMenu')).toBe(overlay);
    expect(resized.top).toBe(Math.max(minTop, bottom - resized.menuHeight));
    expect(resized.top + 56 + resized.maxHeight).toBeLessThanOrEqual(bottom);
    expect(resized.maxHeight).toBeGreaterThanOrEqual(44);
    expect(resized.left).toBe(pane.x + 16);
    expect(resized.right).toBe(after[0]! - pane.x - pane.width + 16);

    await resize(before, insets);
    expect(place()).toEqual(opened);
    expect(measure).toHaveBeenCalledOnce();
    expect(h.chat.react).not.toHaveBeenCalled();
    await click('botGroup.messageMenu.backdrop');
    expect(byId('botGroup.messageMenu')).toBeNull();
  });

  it('uses the in-pane iOS header beside the persistent sidebar and the native bar when narrow', async () => {
    const window = (width: number) => ({ width, height: 800, insets: { top: 59, right: 0, bottom: 34, left: 0 },
      regularWidth: width >= 600, regularHeight: true, barEdge: 'none' as const, regions: [], reservedRegionsSupported: false });
    h.chat = { pending: [], ...h.chat, state: { kind: 'ready', group: group() } };
    function GroupWithWallpaper() {
      const wallpaper = useWallpaper();
      return <WallpaperContext.Provider value={{ ...wallpaper, selected: 'custom', appearance: { visibility: 100, blur: 0 } }}>
        <BotGroupChatScreen deviceId="mac" deviceName="Mac" groupId="g1" />
      </WallpaperContext.Provider>;
    }
    const screen = (width: number) => act(async () => root.render(el(GeometryContext.Provider, { value: window(width) }, el(GroupWithWallpaper))));
    await screen(1000);
    expect(h.headerBlur.at(-1)).toBe(59 + CHAT_HEADER_MIN_HEIGHT);
    let header = byId('botGroup.header') as HTMLElement & { nativeLayout?: (event: unknown) => void };
    while (!header.nativeLayout) header = header.parentElement as typeof header;
    await act(async () => header.nativeLayout!({ nativeEvent: { layout: { height: 59 + CHAT_HEADER_MIN_HEIGHT } } }));
    await screen(430);
    expect(h.headerBlur.at(-1)).toBe(72);
    const native = h.screenOptions.findLast(options => options.headerShown && options.headerTransparent);
    expect(native?.headerStyle.backgroundColor).toBe('transparent');
    expect(native.headerBlurEffect).toBeUndefined();
  });

  it.each(['left', 'right'] as const)('keeps Duo %s controls native and limits clearance to the identity header', async barEdge => {
    h.insets = { top: 0, right: barEdge === 'right' ? 59 : 0, bottom: 0, left: barEdge === 'left' ? 59 : 0 };
    const geometry = { width: 1000, height: 800, insets: h.insets,
      regularWidth: true, regularHeight: true, barEdge, regions: [], reservedRegionsSupported: false };
    h.chat = { pending: [], ...h.chat, state: { kind: 'ready', group: group() } };
    await act(async () => root.render(el(GeometryContext.Provider, { value: geometry },
      el(BotGroupChatScreen, { deviceId: 'mac', deviceName: 'Mac', groupId: 'g1' }))));
    expect(node.querySelectorAll('button[aria-label="shared.back"]')).toHaveLength(1);
    expect(node.querySelectorAll('button[aria-label="groupChat.settings.open"]')).toHaveLength(1);
    expect(byId('botGroup.back')).toBeNull();
    expect(byId('botGroup.settingsButton')).toBeNull();
    expect(h.screenOptions.some(options => options.headerTitle === group().name)).toBe(false);
    expect(node.textContent).toContain(group().name);
    expect(Number(byId('headerBlur')!.dataset.height)).toBe(CHAT_HEADER_MIN_HEIGHT);
    expect(h.scroll.scrollIndicatorInsets.top).toBe(CHAT_HEADER_MIN_HEIGHT);
  });

  it.each(['offline notice', 'image selection'] as const)('sizes Duo blur to the %s and restores the identity afterwards', async content => {
    vi.useFakeTimers();
    h.insets = { top: 0, right: 59, bottom: 0, left: 0 };
    const geometry = { width: 1000, height: 800, insets: h.insets,
      regularWidth: true, regularHeight: true, barEdge: 'right' as const, regions: [], reservedRegionsSupported: false };
    h.chat = {
      pending: [], ...h.chat, state: { kind: 'ready', group: group() },
      online: content !== 'offline notice',
      hostOffline: content === 'offline notice',
    };
    const screen = () => act(async () => root.render(el(GeometryContext.Provider, { value: geometry },
      el(BotGroupChatScreen, { deviceId: 'mac', deviceName: 'Mac', groupId: 'g1' }))));
    await screen();
    if (content === 'offline notice') await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    else await act(async () => shareSelectionStore.enter('bot-group:owner:1:mac:g1:main', 'm1'));
    let header = byId(content === 'offline notice' ? 'botGroup.offlineNote' : 'session.shareImage.selectAll') as HTMLElement & { nativeLayout?: (event: unknown) => void };
    expect(header).not.toBeNull();
    while (!header.nativeLayout) header = header.parentElement as typeof header;
    const height = content === 'offline notice' ? CHAT_HEADER_MIN_HEIGHT + 24 : 44;
    await act(async () => header.nativeLayout!({ nativeEvent: { layout: { height } } }));
    expect(Number(byId('headerBlur')!.dataset.height)).toBe(height);
    expect(byId('botGroup.timelineViewport')!.style.minHeight).toBe(`${height + HEADER_BLUR_FADE_OUTSIDE}px`);
    expect(h.scroll.scrollIndicatorInsets.top).toBe(height);
    if (content === 'offline notice') { h.chat.online = true; h.chat.hostOffline = false; await screen(); }
    else await act(async () => shareSelectionStore.exit());
    await act(async () => header.nativeLayout!({ nativeEvent: { layout: { height: CHAT_HEADER_MIN_HEIGHT } } }));
    expect(Number(byId('headerBlur')!.dataset.height)).toBe(CHAT_HEADER_MIN_HEIGHT);
    expect(h.scroll.scrollIndicatorInsets.top).toBe(CHAT_HEADER_MIN_HEIGHT);
  });

  it('waits for measured tail positioning before acknowledging replies, including new snapshots', async () => {
    vi.useFakeTimers();
    await render();
    await act(async () => { await vi.advanceTimersByTimeAsync(32); });
    expect(h.markRead).not.toHaveBeenCalled();
    await act(async () => {
      h.scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
      h.scroll.onContentSizeChange(400, 2000);
    });
    expect(h.scrollToEnd).toHaveBeenCalled();
    expect(h.markRead).not.toHaveBeenCalled();
    const scroll = (offsetY: number, contentHeight = 2000) => h.scroll.onScroll({ nativeEvent: {
      contentOffset: { y: offsetY }, contentSize: { height: contentHeight }, layoutMeasurement: { height: 500 },
    } });
    await act(async () => scroll(0));
    expect(h.markRead).not.toHaveBeenCalled();
    await act(async () => scroll(1500));
    expect(h.markRead).toHaveBeenLastCalledWith('owner', 'mac', 'g1', 7000);
    h.markRead.mockClear();
    const next = group();
    next.messages.push(message('new-reply', 10, { content: 'New reply' }));
    await render(next);
    await act(async () => { await vi.advanceTimersByTimeAsync(32); });
    expect(h.markRead).not.toHaveBeenCalled();
    await act(async () => h.scroll.onContentSizeChange(400, 2500));
    expect(h.markRead).not.toHaveBeenCalled();
    await act(async () => scroll(2000, 2500));
    expect(h.markRead).toHaveBeenLastCalledWith('owner', 'mac', 'g1', 10000);
    h.markRead.mockClear();
    await act(async () => scroll(0, 2500));
    const newer = { ...next, messages: [...next.messages, message('newer-reply', 11, { content: 'Unread above tail' })] };
    await render(newer);
    await act(async () => h.scroll.onContentSizeChange(400, 3000));
    expect(h.markRead).not.toHaveBeenCalled();
    const jump = byId('botGroup.newMessages') as HTMLButtonElement;
    expect(byId('botGroup.newMessageDot')).not.toBeNull();
    expect(byId('botGroup.jumpToLatest')).toBeNull();
    h.scrollToEnd.mockClear();
    await act(async () => jump.click());
    expect(h.scrollToEnd).toHaveBeenCalledWith({ animated: true });
    expect(h.markRead).not.toHaveBeenCalled();
    await act(async () => scroll(500, 3000));
    expect(byId('botGroup.newMessages')).not.toBeNull();
    expect(h.markRead).not.toHaveBeenCalled();
    await act(async () => scroll(2500, 3000));
    expect(byId('botGroup.newMessages')).toBeNull();
  });

  it('cancels a delayed notification locate when the reader jumps to the tail', async () => {
    const data = { ...group(), hasMoreBefore: true };
    let finish!: () => void;
    h.chat = { pending: [], ...h.chat, state: { kind: 'ready', group: data },
      loadOlder: vi.fn(() => new Promise<void>(resolve => { finish = resolve; })) };
    const props = { deviceId: 'mac', deviceName: 'Mac', groupId: 'g1', messageId: 'old-notification' };
    await act(async () => root.render(el(BotGroupChatScreen, props)));
    expect(h.chat.loadOlder).toHaveBeenCalledOnce();
    await act(async () => h.scroll.onScroll({ nativeEvent: {
      contentOffset: { y: 200 }, contentSize: { height: 2000 }, layoutMeasurement: { height: 500 },
    } }));
    await click('botGroup.jumpToLatest');
    h.scrollTo.mockClear();
    h.chat = { ...h.chat, state: { kind: 'ready', group: { ...data, hasMoreBefore: false,
      messages: [message('old-notification', 0, {}), ...data.messages] } } };
    await act(async () => { finish(); root.render(el(BotGroupChatScreen, props)); });
    await act(async () => (byId('botGroup.row.old-notification') as any).nativeLayout({ nativeEvent: { layout: { y: 100, height: 100 } } }));
    expect(h.scrollTo).not.toHaveBeenCalled();
    h.scrollToEnd.mockClear();
    await act(async () => h.scroll.onContentSizeChange(400, 2500));
    expect(h.scrollToEnd).toHaveBeenCalledWith({ animated: false });
  });

  it('notices arrivals after a notification opens history without acknowledging the tail', async () => {
    const data = group();
    h.chat = { pending: [], ...h.chat, state: { kind: 'ready', group: data } };
    const props = { deviceId: 'mac', deviceName: 'Mac', groupId: 'g1', messageId: data.messages[0].id };
    await act(async () => root.render(el(BotGroupChatScreen, props)));
    await act(async () => {
      h.scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
      h.scroll.onContentSizeChange(400, 2000);
    });
    h.scrollToEnd.mockClear();
    h.chat = { pending: [], ...h.chat, state: { kind: 'ready', group: { ...data, messages: [...data.messages, message('arrival', 20, {})] } } };
    await act(async () => root.render(el(BotGroupChatScreen, props)));
    await act(async () => h.scroll.onContentSizeChange(400, 2500));
    expect(byId('botGroup.newMessageDot')).not.toBeNull();
    expect(h.markRead).not.toHaveBeenCalled();
    expect(h.scrollToEnd).not.toHaveBeenCalled();
  });

  it('acknowledges a short conversation only after both native dimensions are measured', async () => {
    vi.useFakeTimers();
    await render();
    await act(async () => { await vi.advanceTimersByTimeAsync(32); h.scroll.onContentSizeChange(400, 300); });
    expect(h.markRead).not.toHaveBeenCalled();
    await act(async () => h.scroll.onLayout({ nativeEvent: { layout: { height: 500 } } }));
    expect(h.markRead).toHaveBeenLastCalledWith('owner', 'mac', 'g1', 7000);
  });

  it('renders the joined member as a localized system line without a chat bubble', async () => {
    await render(group({ messages: [message('join', 1, { kind: 'notice', authorKind: 'system',
      authorName: 'Taylor', authorBotId: null, noticeCode: 'member-joined', content: 'Fallback text' })] }));
    expect(all('botGroup.notice').map(entry => entry.textContent)).toEqual(['groupChat.notice.memberJoined(name=Taylor)']);
    expect(all('botGroup.message.user')).toHaveLength(0);
    expect(all('botGroup.message.bot')).toHaveLength(0);
  });

  it('collapses consecutive joined notices into one line and expands inline for 3+ members', async () => {
    h.retainListCells = true;
    const joined = (id: string, sequence: number, authorName: string) => message(id, sequence, {
      kind: 'notice', authorKind: 'system', authorName, authorBotId: null, noticeCode: 'member-joined', content: 'Fallback text',
    });
    await render(group({
      messages: [
        joined('j1', 1, 'Alice'),
        joined('j2', 2, 'Bob'),
        message('m1', 3, { content: 'Welcome' }),
        joined('j3', 4, 'Carol'),
        joined('j4', 5, 'Dave'),
        joined('j5', 6, 'Carol'),
        joined('j6', 7, 'Eve'),
      ],
    }));
    expect(all('botGroup.notice').map(entry => entry.textContent)).toEqual([
      'groupChat.notice.memberJoinedList(names=AlicegroupChat.memberSeparatorBob)',
      'groupChat.notice.memberJoinedSummary(names=CarolgroupChat.memberSeparatorDave,others=1)',
    ]);
    expect(all('botGroup.notice.joinedSummary')).toHaveLength(1);
    await click('botGroup.notice.joinedSummary');
    expect(all('botGroup.notice')[1]?.textContent).toBe(
      'groupChat.notice.memberJoinedList(names=CarolgroupChat.memberSeparatorDavegroupChat.memberSeparatorEve)',
    );
    await click('botGroup.notice.joinedSummary');
    expect(all('botGroup.notice')[1]?.textContent).toBe(
      'groupChat.notice.memberJoinedSummary(names=CarolgroupChat.memberSeparatorDave,others=1)',
    );
  });

  it.each(['REMOTE_DEVICE_LIMIT', 'REMOTE_TOTAL_LIMIT'] as const)('renders lane failure %s on mobile', async runtimeFailureCode => {
    await render(group({ messages: [message('failure', 1, { kind: 'notice', authorKind: 'system',
      authorName: 'Bot', noticeCode: 'member-unavailable', runtimeFailureCode })] }));
    const text = all('botGroup.notice')[0]?.textContent;
    expect(text).toContain(`groupChat.notice.runtimeFailure.${runtimeFailureCode}.summary(name=Bot)`);
    expect(text).not.toContain('groupChat.notice.memberUnavailable');
  });

  it.each(BOT_GROUP_RUNTIME_FAILURE_CODES)('discloses guidance without retrying a failed reply: %s', async runtimeFailureCode => {
    await render(group({ messages: [message('failure', 1, { kind: 'notice', authorKind: 'system',
      authorName: 'Bot', noticeCode: 'member-failed', runtimeFailureCode })] }));
    const text = all('botGroup.notice')[0]?.textContent;
    expect(text).toContain(`groupChat.notice.runtimeFailure.${runtimeFailureCode}.summary(name=Bot)`);
    const guidanceKey = runtimeFailureCode === 'MODEL_UNAVAILABLE'
      ? 'groupChat.notice.modelUnavailableRecovery.unknown' : `groupChat.notice.runtimeFailure.${runtimeFailureCode}`;
    expect(text).toContain(`${guidanceKey}.advice`);
    expect(text).not.toContain(`${guidanceKey}.details`);
    expect(text).not.toContain('groupChat.notice.runtimeFailureSetupHint');
    expect(text).not.toContain('groupChat.notice.memberFailed');
    const toggle = [...all('botGroup.notice')[0]!.querySelectorAll('button')]
      .find(button => button.textContent === 'session.tail.showErrorDetails')!;
    expect(toggle).toBeTruthy();
    await act(async () => toggle.click());
    expect(all('botGroup.notice')[0]?.textContent).toContain(`${guidanceKey}.details`);
    expect(h.chat.act).not.toHaveBeenCalled();
    await act(async () => toggle.click());
    expect(all('botGroup.notice')[0]?.textContent).not.toContain(`${guidanceKey}.details`);
  });

  it.each(['en', 'zh-CN', 'zh-TW'])('shows distinct localized details for a generic failure in %s', async lng => {
    const translate = i18n.getFixedT(lng);
    h.translate = (key, options) => translate(key, options);
    await render(group({ messages: [message('failure', 1, { kind: 'notice', authorKind: 'system',
      authorName: 'Bot', noticeCode: 'member-failed', runtimeFailureCode: 'RUNTIME_ERROR' })] }));
    const notice = all('botGroup.notice')[0]!;
    const advice = translate('groupChat.notice.runtimeFailure.RUNTIME_ERROR.advice');
    const details = translate('groupChat.notice.runtimeFailure.RUNTIME_ERROR.details');
    expect(notice.textContent).toContain(advice);
    expect(notice.textContent).not.toContain(details);
    const showDetails = translate('session.tail.showErrorDetails');
    const toggle = [...notice.querySelectorAll('button')].find(button => button.textContent === showDetails)!;
    await act(async () => toggle.click());
    expect(notice.textContent).toContain(details);
  });

  it.each([false, true])('shows unclaimed timeout guidance in main and thread without model setup advice (thread=%s)', async thread => {
    h.chat.server = true;
    await render(group({ messages: [message('failure', 1, { kind: 'notice', authorKind: 'system',
      authorName: 'Bot', noticeCode: 'member-timeout', runtimeFailureCode: 'RUNTIME_TIMEOUT',
      runtimeFailureReason: 'unclaimed_timeout', ...(thread ? { threadRootId: 'thread-root' } : {}) })] }),
      'ready', thread ? 'thread-root' : '', '');
    const notice = all('botGroup.notice')[0]!;
    expect(notice.textContent).toContain('groupChat.notice.runtimeFailureReason.unclaimed_timeout.summary(name=Bot)');
    expect(notice.textContent).not.toContain('runtimeFailure.RUNTIME_TIMEOUT');
    const toggle = [...notice.querySelectorAll('button')].find(button => button.textContent === 'session.tail.showErrorDetails')!;
    await act(async () => toggle.click());
    expect(notice.textContent).toContain('groupChat.notice.runtimeFailureReason.unclaimed_timeout.details');
    expect(notice.textContent).not.toContain('runtimeFailureSetupHint');
    expect(h.chat.act).not.toHaveBeenCalled();
  });

  it.each(['AUTH_REQUIRED', 'RATE_LIMITED', 'UPSTREAM_OVERLOADED', 'RUNTIME_TIMEOUT'] as const)(
    'keeps computer setup guidance inside thread details: %s', async runtimeFailureCode => {
    h.chat.server = true;
    await render(group({ messages: [message('failure', 1, { kind: 'notice', authorKind: 'system',
      authorName: 'Bot', noticeCode: 'member-failed', runtimeFailureCode, threadRootId: 'thread-root' })] }), 'ready', 'thread-root', '');
    const notice = all('botGroup.notice')[0]!;
    expect(notice.textContent).not.toContain('groupChat.notice.runtimeFailureSetupHint');
    const toggle = [...notice.querySelectorAll('button')].find(button => button.textContent === 'session.tail.showErrorDetails')!;
    await act(async () => toggle.click());
    expect(notice.textContent).toContain('groupChat.notice.runtimeFailureSetupHint');
    expect(h.chat.act).not.toHaveBeenCalled();
  });

  it('renders messages, notices, round ends and plan ends like the desktop timeline', async () => {
    await render();
    expect(byId('botGroup.message.userBubble')?.textContent).toBe('@咪咪 帮我做官网');
    expect(all('botGroup.message.bot')[0]?.textContent).toContain('好的，我看看');
    expect(all('botGroup.message.bot')[0]?.textContent).not.toContain('**');
    const notices = all('botGroup.notice').map((entry) => entry.textContent);
    expect(notices).toEqual(['groupChat.notice.memberFailed(name=阿布)', 'groupChat.notice.stepTimeout(name=阿布)']);
    expect(all('botGroup.roundEnd')).toHaveLength(2);
    expect(all('botGroup.continue')).toHaveLength(1);
    expect(byId('botGroup.planEnd')?.textContent).toBe('groupChat.timeline.planDone(count=3)');
    expect(byId('botGroup.file')?.textContent).toBe('页面想法.md');
    expect(byId('botGroup.olderOnComputer')).not.toBeNull();
    expect(byId('botGroup.organizerTag')?.textContent).toBe('groupChat.organizer');
    expect(node.textContent).toContain('groupChat.memberCount(count=3)');
    expect(node.textContent).not.toContain('咪咪groupChat.memberSeparator阿布');
  });

  it('continues the round and explains files that stay on the computer', async () => {
    await render();
    await click('botGroup.continue');
    expect(h.chat.act).toHaveBeenCalledWith('continue');
    await click('botGroup.file');
    expect(h.alert.mock.lastCall?.slice(0, 2)).toEqual(['docs/页面想法.md', 'groupChat.files.onComputer']);
  });

  it('lets the requester choose a computer or cancel the requests waiting for one', async () => {
    await render(group({ serverBacked: true, assistantDeviceId: null, assistantComputers: [{ id: 'mac', name: 'Mac' }, { id: 'pc', name: 'PC' }],
      assistantDeviceWaits: [{ executionId: 'e1', sourceMessageId: 'm1', requestText: 'Weekly report' }, { executionId: 'e2', sourceMessageId: 'm2', requestText: '' }] }));
    expect(byId('botGroup.assistantDevice')?.textContent).toContain('groupChat.assistantDevice.requests(count=2)');
    await click('botGroup.assistantDevice.continue');
    expect(h.chat.act).toHaveBeenLastCalledWith('assistantDevice', { deviceId: 'mac' });
    await click('botGroup.assistantDevice.cancel');
    expect(h.chat.act.mock.calls.slice(-2)).toEqual([['cancelAssistantDeviceWait', { executionId: 'e1' }], ['cancelAssistantDeviceWait', { executionId: 'e2' }]]);
  });

  it.each(['continue', 'cancel'] as const)('sends only the first assistant device action, %s, until it settles', async first => {
    await render(group({ serverBacked: true, assistantDeviceId: null, assistantComputers: [{ id: 'mac', name: 'Mac' }],
      assistantDeviceWaits: [{ executionId: 'e1', sourceMessageId: 'm1', requestText: 'Weekly report' }] }));
    const next = first === 'continue' ? 'cancel' : 'continue';
    const response = Promise.withResolvers<unknown>();
    h.chat.act.mockClear();
    h.chat.act.mockReturnValueOnce(response.promise);
    await act(async () => {
      byId('botGroup.assistantDevice.' + first)!.click();
      byId('botGroup.assistantDevice.' + first)!.click();
      byId('botGroup.assistantDevice.' + next)!.click();
    });
    const whilePending = [...h.chat.act.mock.calls];
    await act(async () => { response.reject(new Error('offline')); });
    await click('botGroup.assistantDevice.' + next);
    const resume = ['assistantDevice', { deviceId: 'mac' }];
    const cancel = ['cancelAssistantDeviceWait', { executionId: 'e1' }];
    expect(whilePending).toEqual([first === 'continue' ? resume : cancel]);
    expect(h.chat.act.mock.lastCall).toEqual(first === 'continue' ? cancel : resume);
  });

  it('lets the requester cancel a waiting request when there are no computers', async () => {
    await render(group({ serverBacked: true, assistantDeviceId: null, assistantComputers: [],
      assistantDeviceWaits: [{ executionId: 'e1', sourceMessageId: 'm1', requestText: 'Weekly report' }] }));
    expect(byId('botGroup.assistantDevice')?.textContent).toContain('Weekly report');
    expect(byId('botGroup.assistantDevice.computerButton')).toBeNull();
    await click('botGroup.assistantDevice.cancel');
    expect(h.chat.act).toHaveBeenCalledWith('cancelAssistantDeviceWait', { executionId: 'e1' });
  });

  it('resolves directory names, filters retired computers, and picks the online computer first on the waiting card', async () => {
    remoteSessionStore.setDeviceDirectory([
      { deviceId: 'offline-pc', name: 'Office PC', online: false, isSelf: false },
      { deviceId: 'online-mac', name: 'Dash Studio', online: true, isSelf: false },
    ], true);
    try {
      await render(group({
        serverBacked: true,
        assistantDeviceId: null,
        assistantComputers: [
          { id: 'old-vm', name: 'VM-0-26-ubuntu' },
          { id: 'offline-pc', name: 'DESKTOP-RAW.local' },
          { id: 'online-mac', name: 'DashdeMac-Studio.local' },
        ],
        assistantDeviceWaits: [{ executionId: 'e1', sourceMessageId: 'm1', requestText: 'Weekly report' }],
      }));
      expect(byId('botGroup.assistantDevice.computerButton')?.textContent).toBe('Dash Studio');
      expect(byId('botGroup.assistantDevice.computer.action.old-vm')).toBeNull();
      expect(byId('botGroup.assistantDevice.computer.action.online-mac')?.textContent).toContain('Dash Studio');
      expect(byId('botGroup.assistantDevice.computer.action.offline-pc')?.textContent).toContain('Office PC');
      act(() => markDeviceAccessRevoked('offline-pc'));
      expect(byId('botGroup.assistantDevice.computer.action.offline-pc')?.textContent).toContain('Office PC');
      await click('botGroup.assistantDevice.continue');
      expect(h.chat.act).toHaveBeenLastCalledWith('assistantDevice', { deviceId: 'online-mac' });
    } finally {
      act(() => {
        clearDeviceAccessRevoked('offline-pc');
        remoteSessionStore.clear();
      });
    }
  });

  it('starts, dismisses and edits a proposed plan through the group actions', async () => {
    await render();
    expect(byId('botGroup.plan.proposed')).not.toBeNull();
    await click('botGroup.plan.start');
    expect(h.chat.act).toHaveBeenLastCalledWith('plan-start', { planId: 'p1' });
    await click('botGroup.plan.dismiss');
    expect(h.chat.act).toHaveBeenLastCalledWith('plan-dismiss', { planId: 'p1' });
    expect(byId('botGroup.plan.stepMenu.1.action.member:abu')?.getAttribute('data-state')).toBe('on');
    await click('botGroup.plan.stepMenu.1.action.member:abu');
    expect(h.chat.act).toHaveBeenCalledTimes(2);
    await click('botGroup.plan.stepMenu.1.action.member:xiaoman');
    expect(h.chat.act).toHaveBeenLastCalledWith('plan-edit', { planId: 'p1', position: 1, action: 'reassign', botId: 'xiaoman' });
    await click('botGroup.plan.stepMenu.0.action.remove');
    expect(h.chat.act).toHaveBeenLastCalledWith('plan-edit', { planId: 'p1', position: 0, action: 'remove' });
  });

  it.each(['direct', 'bridge'])('keeps the %s pending lock aligned with transport cancellation across blur', async transport => {
    let finish!: () => void;
    let reject!: (error: Error) => void;
    h.chat.server = transport === 'direct';
    const deviceId = transport === 'direct' ? '' : 'mac';
    h.chat.act.mockImplementationOnce(() => new Promise((yes, no) => { finish = () => yes({ effects: [] }); reject = no; }));
    await render(group(), 'ready', undefined, deviceId);
    await click('botGroup.plan.start');
    h.focused = false; await render(group(), 'ready', undefined, deviceId);
    h.focused = true; await render(group(), 'ready', undefined, deviceId);
    expect(byId('botGroup.plan.start')?.disabled).toBe(transport === 'bridge');
    if (transport === 'bridge') {
      await click('botGroup.plan.start');
      expect(h.chat.act).toHaveBeenCalledTimes(1);
      await act(async () => { finish(); });
    } else await act(async () => { reject(new Error('OWNER_CHANGED')); });
    expect(h.alert).not.toHaveBeenCalled();
    await click('botGroup.plan.start');
    expect(h.chat.act).toHaveBeenCalledTimes(2);
  });

  it('closes the old step menu on a plan revision and submits only the newly displayed revision', async () => {
    h.nativeMenus = false; h.chat.server = true;
    const data = group();
    Object.assign(data.plans[0]!, { revision: 2 });
    await render(data, 'ready', undefined, '');
    await click('botGroup.plan.step');
    expect(byId('botGroup.plan.stepMenu.0.sheet')).not.toBeNull();
    const next = { ...data, plans: data.plans.map(plan => ({ ...plan, revision: 3 })) };
    await render(next, 'ready', undefined, '');
    expect(byId('botGroup.plan.stepMenu.0.sheet')).toBeNull();
    expect(h.chat.act).not.toHaveBeenCalled();
    await click('botGroup.plan.step');
    await click('botGroup.plan.stepMenu.0.option.remove');
    expect(h.chat.act).toHaveBeenLastCalledWith('plan-edit', { planId: 'p1', position: 0, action: 'remove', expectedRevision: 3 });
  });

  it('keeps a system-signed plan card and its fallback when plan reading is unavailable', async () => {
    const data = group();
    data.plans = []; data.openPlan = null;
    data.messages = [message('plan', 1, { kind: 'plan', authorKind: 'system', planId: 'p1', content: 'Builder: Build; Reviewer: Review' })];
    await render(data);
    expect(byId('botGroup.message.plan')?.textContent).toContain('Builder: Build; Reviewer: Review');
    expect(byId('botGroup.message.plan')?.textContent).toContain('groupChat.plan.missing');
    expect(byId('botGroup.plan.start')).toBeNull();
  });

  it.each(['proposed', 'waiting'] as const)('shows a read-only %s plan without management controls', async status => {
    h.chat.server = true;
    const data = group();
    data.plans[0] = { ...data.plans[0]!, status, canManage: false, currentStep: status === 'waiting' ? 0 : null,
      steps: data.plans[0]!.steps.map((step, index) => ({ ...step, status: status === 'waiting' && index === 0 ? 'done' : 'pending' })) };
    data.openPlan = { ...data.openPlan!, status, currentStep: status === 'waiting' ? 0 : null };
    await render(data, 'ready', undefined, '');
    expect(byId('botGroup.plan')).not.toBeNull();
    expect(byId('botGroup.plan.start')).toBeNull();
    expect(byId('botGroup.plan.stepMenu.0')).toBeNull();
    expect(byId('botGroup.followUp.continue')).toBeNull();
    expect(byId('botGroup.followUp.end')).toBeNull();
    expect(h.chat.act).not.toHaveBeenCalled();
  });

  it('reads the full step locally and closes its details when the plan revision changes', async () => {
    h.chat.server = true;
    const data = group();
    data.plans[0] = { ...data.plans[0]!, canManage: false, revision: 1 };
    const task = 'A long description that must remain available beyond the compact card preview. '.repeat(8);
    data.plans[0]!.steps[0]!.task = task;
    await render(data, 'ready', undefined, '');
    await click('botGroup.plan.step');
    expect(byId('botGroup.plan.stepDetails')?.textContent).toContain(task);
    expect(byId('botGroup.plan.start')).toBeNull();
    expect(h.chat.act).not.toHaveBeenCalled();
    await render({ ...data, plans: [{ ...data.plans[0]!, revision: 2 }] }, 'ready', undefined, '');
    expect(byId('botGroup.plan.stepDetails')).toBeNull();
  });

  it.each([[true, 'groupChat.plan.autoNote'], [undefined, 'groupChat.plan.pauseNote']] as const)('says how steps hand on (autoContinue=%s)', async (autoContinue, note) => {
    const data = group();
    await render(parseBotGroupChatData({ ...data, plans: data.plans.map(plan => ({ ...plan, ...(autoContinue ? { autoContinue } : {}) })) })!);
    expect(byId('botGroup.message.plan')?.textContent).toContain(note);
  });

  it('changes the computer handoff setting once, waits for its snapshot and allows retry after refusal', async () => {
    const data = group();
    data.plans[0] = { ...data.plans[0]!, kind: 'work', canManage: true, canSetAutoContinue: true, autoContinue: false, revision: 3 };
    await render(data);
    expect(byId('botGroup.plan.autoContinue')?.getAttribute('aria-checked')).toBe('false');
    let reject!: (error: Error) => void;
    h.chat.act.mockImplementationOnce(() => new Promise((_, no) => { reject = no; }));
    await click('botGroup.plan.autoContinue');
    expect(h.chat.act).toHaveBeenLastCalledWith('plan-auto-continue', { planId: 'p1', autoContinue: true, expectedPlanRevision: 3 });
    expect(byId('botGroup.plan.autoContinue')?.disabled).toBe(true);
    expect(byId('botGroup.plan.start')?.disabled).toBe(true);
    await click('botGroup.plan.autoContinue');
    expect(h.chat.act).toHaveBeenCalledTimes(1);
    expect(byId('botGroup.plan.autoContinue')?.getAttribute('aria-checked')).toBe('false');
    await act(async () => reject(new Error('PERMISSION_DENIED')));
    expect(h.alert.mock.lastCall?.slice(0, 1)).toEqual(['groupChat.errors.permissionDenied']);
    expect(byId('botGroup.plan.autoContinue')?.disabled).toBe(false);
    await click('botGroup.plan.autoContinue');
    expect(h.chat.act).toHaveBeenCalledTimes(2);
    await render({ ...data, plans: [{ ...data.plans[0]!, autoContinue: true }] });
    expect(byId('botGroup.plan.autoContinue')?.getAttribute('aria-checked')).toBe('true');
    const waiting = { ...data, openPlan: { ...data.openPlan!, status: 'waiting' as const, currentStep: 0, currentStepStatus: 'done' as const },
      plans: [{ ...data.plans[0]!, status: 'waiting' as const, currentStep: 0,
        steps: data.plans[0]!.steps.map((step, index) => ({ ...step, status: index === 0 ? 'done' as const : 'pending' as const })) }] };
    await render(waiting);
    let finish!: () => void;
    h.chat.act.mockImplementationOnce(() => new Promise<void>(yes => { finish = yes; }));
    await click('botGroup.plan.autoContinue');
    expect(byId('botGroup.followUp.continue')?.disabled).toBe(true);
    expect(byId('botGroup.followUp.end')?.disabled).toBe(true);
    await act(async () => finish());
    h.chat.act.mockImplementationOnce(() => new Promise<void>(yes => { finish = yes; }));
    await click('botGroup.followUp.continue');
    expect(byId('botGroup.plan.autoContinue')?.disabled).toBe(true);
    await act(async () => finish());
  });

  it.each(['legacy', 'other-plan', 'talk', 'read-only', 'direct', 'offline'] as const)('protects the computer setting in the %s view', async scenario => {
    const data = group();
    data.plans[0] = { ...data.plans[0]!, kind: scenario === 'talk' ? 'talk' : 'work', canManage: scenario !== 'read-only',
      canSetAutoContinue: scenario !== 'legacy', autoContinue: false };
    if (scenario === 'other-plan') data.openPlan = null;
    if (scenario === 'offline') h.chat.online = false;
    await render(data, 'ready', undefined, scenario === 'direct' ? '' : 'mac');
    if (scenario === 'offline') expect(byId('botGroup.plan.autoContinue')?.disabled).toBe(true);
    else expect(byId('botGroup.plan.autoContinue')).toBeNull();
    expect(h.chat.act).not.toHaveBeenCalled();
  });

  it.each([undefined, true, false])('renders human-signed plans as organizer cards with working actions and read-only old plans (isSelf=%s)', async (isSelf) => {
    const data = group();
    data.messages = data.messages.map(message => message.kind === 'plan'
      ? { ...message, authorKind: 'user', authorBotId: null, authorName: 'Human creator', isSelf } : message);
    await render(data);
    expect(byId('botGroup.message.plan')?.textContent).toContain('咪咪');
    expect(byId('botGroup.message.plan')?.textContent).not.toContain('Human creator');
    await click('botGroup.plan.start');
    expect(h.chat.act).toHaveBeenLastCalledWith('plan-start', { planId: 'p1' });
    await click('botGroup.plan.dismiss');
    expect(h.chat.act).toHaveBeenLastCalledWith('plan-dismiss', { planId: 'p1' });
    await render({ ...data, openPlan: null,
      plans: data.plans.map((plan, index) => index === 0 ? { ...plan, status: 'superseded' } : plan) });
    expect(byId('botGroup.plan.finalNote')?.textContent).toBe('groupChat.plan.superseded');
    expect(byId('botGroup.plan.start')).toBeNull();
  });

  it('removes a server human by actor identity without offering them as organizer', async () => {
    const data = group({ serverBacked: true, supportsMemberRemoval: true });
    data.members.push({ botId: 'person', actorId: 'actor-person', actorKind: 'human', name: 'Person', avatar: '', avatarColor: '', status: 'active' });
    await render(data);
    expect(byId('botGroup.plan.stepMenu.0.action.member:person')).toBeNull();
    await click('botGroup.settingsButton');
    await click('botGroup.settings.manage');
    expect(byId('botGroup.settings.organizer.action.person')).toBeNull();
    expect(byId('botGroup.settings.organizer.action.abu')).toBeNull();
    await click('botGroup.settings.back');
    await click('botGroup.settings.tab.members');
    await click('botGroup.settings.memberMenu.person.action.remove');
    expect(h.chat.act).toHaveBeenLastCalledWith('remove-member', { actorId: 'actor-person' });
    h.chat.act.mockRejectedValueOnce(new Error('PERMISSION_DENIED'));
    await click('botGroup.settings.memberMenu.person.action.remove');
    expect(node.textContent).toContain('groupChat.errors.permissionDenied');
    expect(byId('botGroup.settings.member.person')).not.toBeNull();
  });

  it('keeps at least one step and names the host’s reason when an action is refused', async () => {
    const data = group();
    data.plans[0]!.steps = [data.plans[0]!.steps[0]!];
    h.chat.act.mockRejectedValueOnce(Object.assign(new Error('PLAN_CLOSED'), { code: 'INVALID_PARAMS' }));
    await render(data);
    expect(byId('botGroup.plan.stepMenu.0.action.remove')?.disabled).toBe(true);
    await click('botGroup.plan.start');
    expect(h.alert.mock.lastCall?.slice(0, 1)).toEqual(['groupChat.errors.planClosed']);
  });

  it('offers 继续 / 结束分工 after a finished step and reassigns only what is not done', async () => {
    const data = group({ openPlan: { id: 'p1', status: 'waiting', currentStep: 0, stepCount: 2, currentBotName: '咪咪', currentStepStatus: 'done' } });
    data.plans[0] = { ...data.plans[0]!, status: 'waiting', currentStep: 0,
      steps: [{ ...data.plans[0]!.steps[0]!, status: 'done' }, data.plans[0]!.steps[1]!] };
    await render(data);
    expect(byId('botGroup.plan.start')).toBeNull();
    expect(byId('botGroup.plan.stepMenu.0')).toBeNull();
    expect(byId('botGroup.plan.stepMenu.1.action.remove')).toBeNull();
    await click('botGroup.plan.stepMenu.1.action.member:xiaoman');
    expect(h.chat.act).toHaveBeenLastCalledWith('plan-edit', { planId: 'p1', position: 1, action: 'reassign', botId: 'xiaoman' });
    expect(byId('botGroup.followUpRow.continue')?.textContent).toContain('阿布');
    await click('botGroup.followUp.continue');
    expect(h.chat.act).toHaveBeenLastCalledWith('plan-continue', { planId: 'p1' });
    await click('botGroup.followUp.end');
    expect(h.chat.act).toHaveBeenLastCalledWith('plan-dismiss', { planId: 'p1' });
    expect(byId('placeholder')?.textContent).toBe('groupChat.composer.placeholderPlanWaiting(name=咪咪)');
  });

  it('offers 重试 when a step did not finish', async () => {
    const data = group({ openPlan: { id: 'p1', status: 'waiting', currentStep: 1, stepCount: 2, currentBotName: '阿布', currentStepStatus: 'failed' } });
    data.plans[0] = { ...data.plans[0]!, status: 'waiting', currentStep: 1,
      steps: [{ ...data.plans[0]!.steps[0]!, status: 'done' }, { ...data.plans[0]!.steps[1]!, status: 'failed' }] };
    await render(data);
    expect(byId('botGroup.followUp.retry')?.textContent).toContain('groupChat.timeline.retryStep');
    expect(node.textContent).toContain('groupChat.timeline.stepFailed(name=阿布)');
    await click('botGroup.followUp.retry');
    expect(h.chat.act).toHaveBeenLastCalledWith('plan-retry', { planId: 'p1' });
  });

  it('shows superseded and stopped plans read-only', async () => {
    const data = group({ openPlan: null });
    data.plans[0] = { ...data.plans[0]!, status: 'superseded' };
    await render(data);
    expect(byId('botGroup.plan.start')).toBeNull();
    expect(byId('botGroup.plan.stepMenu.0')).toBeNull();
    expect(byId('botGroup.plan.finalNote')?.textContent).toBe('groupChat.plan.superseded');
    await render({ ...data, plans: [{ ...data.plans[0]!, status: 'stopped', currentStep: 1,
      steps: [{ ...data.plans[0]!.steps[0]!, status: 'done' }, { ...data.plans[0]!.steps[1]!, status: 'running' }] }, ...data.plans.slice(1)] });
    expect(byId('botGroup.plan.finalNote')?.textContent).toBe('groupChat.plan.stopped');
    expect(byId('botGroup.plan.running')).toBeNull();
    expect(byId('botGroup.message.plan')?.textContent).not.toContain('groupChat.plan.stepRunning');
    expect(byId('botGroup.message.plan')?.textContent).toContain('groupChat.plan.stepDone');
    expect(byId('botGroup.plan.start')).toBeNull();
  });

  it('folds a talk queue and sends the exact queued turn when skipping', async () => {
    const data = group();
    data.openPlan = { id: 'p1', status: 'running', currentStep: 1, stepCount: 6, currentBotName: '阿布', currentStepStatus: 'running' };
    const plan = { ...data.plans[0]!, kind: 'talk' as const, status: 'running' as const, currentStep: 1, canManage: true, supportsPendingSkip: true,
      steps: Array.from({ length: 6 }, (_, position) => ({ ...data.plans[0]!.steps[position === 0 ? 0 : 1]!, position,
        status: position === 0 ? 'done' as const : position === 1 ? 'running' as const : 'pending' as const,
        ...(position === 1 ? { executionId: 'queued-turn', executionStatus: 'queued' as const } : {}),
      })),
    };
    data.plans[0] = plan;
    await render(data);
    const card = byId('botGroup.plan')!;
    expect(card.textContent).toContain('groupChat.plan.talkTitle');
    expect(card.textContent).not.toContain('groupChat.plan.intro');
    expect(card.querySelectorAll('[data-testid="botGroup.plan.step"]')).toHaveLength(3);
    await click('botGroup.plan.fold');
    expect(card.querySelectorAll('[data-testid="botGroup.plan.step"]')).toHaveLength(6);
    await click('botGroup.plan.skipTurn');
    expect(h.chat.act).toHaveBeenLastCalledWith('plan-edit', { planId: 'p1', position: 1, action: 'skip', executionId: 'queued-turn' });
    await render({ ...data, plans: [{ ...plan, steps: plan.steps.map(step => step.position === 1 ? { ...step, executionStatus: 'running' } : step) }, ...data.plans.slice(1)] });
    expect(card.querySelectorAll('[data-testid="botGroup.plan.step"]')[1]?.querySelector('[data-testid="botGroup.plan.skipTurn"]')).toBeNull();
    await click('botGroup.plan.skipTurn');
    expect(h.chat.act).toHaveBeenLastCalledWith('plan-edit', { planId: 'p1', position: 2, action: 'skip', executionId: undefined });
  });

  it('marks a discussion turn that published nothing as skipped', async () => {
    const data = group();
    data.openPlan = { id: 'p1', status: 'running', currentStep: 1, stepCount: 3, currentBotName: '阿布', currentStepStatus: 'running' };
    data.plans[0] = { ...data.plans[0]!, kind: 'talk', status: 'running', currentStep: 1, canManage: true,
      steps: [
        { position: 0, botId: 'mimi', botName: '咪咪', task: '', status: 'done', resultMessageId: null },
        { position: 1, botId: 'abu', botName: '阿布', task: '', status: 'running' },
        { position: 2, botId: 'xiaoman', botName: '小满', task: '', status: 'pending' },
      ] };
    await render(parseBotGroupChatData(data)!);
    const steps = [...byId('botGroup.plan')!.querySelectorAll('[data-testid="botGroup.plan.step"]')];
    expect(steps[0]?.textContent).toContain('groupChat.plan.stepSkipped');
    expect(steps[0]?.textContent).not.toContain('groupChat.plan.stepSpoken');
    expect(steps[1]?.textContent).toContain('groupChat.plan.stepExecuting');
  });

  it.each(['dark', 'light'] as const)('keeps group timeline rows transparent over wallpaper while tinting user bubbles in %s mode', async mode => {
    const actual = await vi.importActual<typeof import('@/session/BotGroupSpeakerRow')>('@/session/BotGroupSpeakerRow');
    const speaker = vi.spyOn(await import('@/session/BotGroupSpeakerRow'), 'BotGroupSpeakerRow').mockImplementation(actual.BotGroupSpeakerRow);
    onTestFinished(() => { speaker.mockRestore(); });
    h.retainListCells = true;
    const data = group({ round: { status: 'running', canContinue: false, speakers: [
      { botId: 'abu', sessionId: null, activity: 'reply', executionStatus: 'needs_input' },
      { botId: 'mimi', sessionId: null, activity: 'planning' },
    ] } });
    h.chat = { ...h.chat, state: { kind: 'ready', group: data } };
    const appearance = { visibility: 100, blur: 0 };
    function Chat({ selected }: { selected: WallpaperId }) {
      const wallpaper = useWallpaper();
      return el(WallpaperContext.Provider, { value: { ...wallpaper, selected, appearance } },
        el(BotGroupChatScreen, { deviceId: 'mac', deviceName: 'Mac', groupId: 'g1' }));
    }
    const readingFill = wallpaperReadingFill(palettes[mode].surface, mode, appearance);
    const raisedFill = wallpaperRaisedFill(palettes[mode].surfaceElevated, mode, appearance);
    for (const selected of ['custom', 'none'] as const) {
      await act(async () => root.render(el(testThemeContext.Provider, { value: mode }, el(Chat, { selected }))));
      const speakers = all('botGroup.speaking');
      expect(speakers.map(row => row.textContent).join(' ')).toContain('groupChat.waitingConfirm');
      expect(speakers.map(row => row.textContent).join(' ')).toContain('groupChat.speaking.planning');
      const userBubble = byId('botGroup.message.userBubble')!;
      for (const row of [...speakers, byId('botGroup.message.bot')!, byId('botGroup.notice')!, userBubble]) {
        expect(row.closest(`[data-fill="${readingFill}"]`), row.getAttribute('data-testid') ?? '').toBeNull();
      }
      expect(userBubble.getAttribute('data-fill')).toBe(selected === 'none' ? palettes[mode].surfaceElevated : raisedFill);
      expect(userBubble.parentElement?.closest('[data-fill]')).toBeNull();
    }
  });

  it('shows one row per speaker with its lane session', async () => {
    await render(group({ round: { status: 'running', canContinue: false, speakers: [
      { botId: 'abu', sessionId: 's-abu', activity: 'reply' },
      { botId: 'mimi', sessionId: null, activity: 'planning' },
      { botId: 'ghost', sessionId: 's-x', activity: 'reply' },
    ] } }));
    expect(byId('speaker.abu.reply')?.getAttribute('data-session')).toBe('s-abu');
    expect(byId('speaker.mimi.planning')).not.toBeNull();
    expect(byId('speaker.ghost.reply')).toBeNull();
    expect(all('botGroup.continue')).toHaveLength(0);
  });

  it('shows the unavailable and failed states', async () => {
    await render(null, 'missing');
    expect(byId('botGroup.unavailable')).not.toBeNull();
    await click('botGroup.leave');
    expect(h.leave).toHaveBeenCalled();
    await render(null, 'error');
    await click('botGroup.retry');
    expect(h.chat.reload).toHaveBeenCalled();
  });
});

describe('group composer', () => {
  it('keeps the send affordance when public work cannot be stopped by this account', async () => {
    await act(async () => root.render(el(BotGroupComposer, {
      members: group().members, identityFor: (botId, name) => ({ botId, name: name ?? botId }),
      deviceId: 'mac', online: true, running: true, canStop: false, planState: null,
      attachmentsSupported: false, pluginCardsSupported: false, onSend: async () => {}, onStop: async () => {},
    })));
    expect(byId('botGroup.composer.stop')).toBeNull();
    expect(byId('botGroup.composer.send')).not.toBeNull();
  });

  it.each(['topic', 'mask'] as const)('keeps the %s composer collapsed until interaction', async variant => {
    await act(async () => root.render(el(BotGroupComposer, {
      members: group().members,
      identityFor: (botId, name) => ({ botId, name: name ?? botId }),
      deviceId: 'mac', online: true, running: false, planState: null,
      attachmentsSupported: false, pluginCardsSupported: false, onSend: async () => {}, onStop: async () => {},
      topic: variant === 'topic',
      maskIndicator: variant === 'mask' ? el('span', null, 'Companion identity') : undefined,
    })));
    expect(h.inputFocus).not.toHaveBeenCalled();
    expect(byId('composer-row')?.getAttribute('data-card')).toBe('false');
    expect(byId('fixture.resize')).toBeNull();
    expect(h.row.toolbar).toBeUndefined();
    await act(async () => h.row.onFocus());
    expect(byId('composer-row')?.getAttribute('data-card')).toBe('true');
    expect(byId('fixture.resize')).not.toBeNull();
    await act(async () => h.row.onBlur());
    expect(byId('composer-row')?.getAttribute('data-card')).toBe('false');
    expect(h.row.toolbar).toBeUndefined();
  });

  it('expands a text-only draft, resizes it, and collapses without losing the draft', async () => {
    await render(group());
    expect(byId('composer-row')?.getAttribute('data-card')).toBe('false');
    await act(async () => { h.row.onFocus(); h.row.onChangeText('Keep this draft'); });
    expect(byId('composer-row')?.getAttribute('data-card')).toBe('true');
    await act(async () => h.row.onContentSizeChange({ nativeEvent: { contentSize: { width: 300, height: 100 } } }));
    await click('fixture.resize');
    expect(h.row.value).toBe('Keep this draft');
    const resizedHeight = h.row.inputFrameAnimatedStyle.height;
    expect(resizedHeight).toBeGreaterThan(34);
    await act(async () => h.row.onBlur());
    expect(byId('composer-row')?.getAttribute('data-card')).toBe('false');
    expect(byId('fixture.resize')).toBeNull();
    await act(async () => h.row.onFocus());
    expect(h.row.value).toBe('Keep this draft');
    expect(byId('fixture.resize')).not.toBeNull();
    expect(h.row.inputFrameAnimatedStyle.height).toBe(resizedHeight);
    await act(async () => h.row.onChangeText(''));
    expect(h.row.inputFrameAnimatedStyle.height).toBe('auto');
  });

  async function type(text: string) {
    await act(async () => {
      h.row.onFocus();
      h.row.onChangeText(text);
      h.row.onSelectionChange({ nativeEvent: { selection: { start: text.length, end: text.length } } });
    });
  }

  it.each(['ios', 'android'] as const)('hands multi-line text to the folded pill to show from its start until the composer opens (%s)', async os => {
    h.platform.OS = os;
    const long = 'please check this text keeps the mention and wraps over several lines';
    await render(group({ openPlan: null }));
    await type(long);
    await act(async () => h.row.onContentSizeChange({ nativeEvent: { contentSize: { height: 84 } } }));
    expect(h.row.cardActive).toBe(true);
    expect(h.row.collapsedOverflowText).toBeUndefined();
    await act(async () => h.row.onBlur());
    expect(h.row.cardActive).toBe(false);
    expect(h.row.collapsedOverflowText).toBe(long);
    expect(h.row.editable).toBe(true);
    await act(async () => h.row.onContentSizeChange({ nativeEvent: { contentSize: { height: 28 } } }));
    expect(h.row.collapsedOverflowText).toBeUndefined();
    await act(async () => h.row.onContentSizeChange({ nativeEvent: { contentSize: { height: 84 } } }));
    await act(async () => h.row.onFocus());
    expect(h.row.collapsedOverflowText).toBeUndefined();
    await act(async () => h.row.onChangeText(`\n${long}`));
    await act(async () => h.row.onBlur());
    expect(h.row.collapsedOverflowText).toBe(long);
  });

  it('submits once from the hardware keyboard without dismissing the focused group editor', async () => {
    await render(group({ openPlan: null }));
    await act(async () => h.row.onFocus());
    expect(h.row.onHardwareSubmit).toBeUndefined();
    await type('看看这张');
    h.inputBlur.mockClear();
    h.keyboardDismiss.mockClear();
    await act(async () => { h.row.onHardwareSubmit(); h.row.onHardwareSubmit(); });
    expect(h.chat.act.mock.calls.filter(([action]: unknown[]) => action === 'send')).toHaveLength(1);
    expect(h.chat.act).toHaveBeenCalledWith('send', expect.objectContaining({ text: '看看这张' }));
    expect(h.row.value).toBe('');
    expect(h.row.onHardwareSubmit).toBeUndefined();
    expect(h.inputBlur).not.toHaveBeenCalled();
    expect(h.keyboardDismiss).not.toHaveBeenCalled();
  });

  it.each([true, false])('sends a quote and retains it after failure (direct server %s)', async server => {
    h.chat.server = server;
    const originalId = '11111111-1111-4111-8111-111111111111';
    await render(group({ serverBacked: true, openPlan: null, messages: [
      message(originalId, 1, { authorName: '咪咪', authorBotId: 'mimi', content: '请回复这条' }),
    ] }));
    await openTopicMenu(originalId);
    await click(`botGroup.thread.context.${originalId}.action.quote`);
    expect(h.row.value).toBe('@咪咪 ');
    expect(h.row.selection).toEqual({ start: 4, end: 4 });
    await type(h.row.value + '引用回复');
    h.chat.act.mockRejectedValueOnce(new Error('QUOTE_UNAVAILABLE'));
    await click('botGroup.composer.send');
    expect(h.row.value).toBe('@咪咪 引用回复');
    expect(byId('botGroup.cancelReply')).not.toBeNull();
    await click('botGroup.cancelReply');
    expect(byId('botGroup.quote')).toBeNull();
    expect(h.row.value).toBe('@咪咪 引用回复');
    await openTopicMenu(originalId);
    await click(`botGroup.thread.context.${originalId}.action.quote`);
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({
      text: '@咪咪 引用回复', mentions: { all: false, botIds: ['mimi'] }, quote: { messageId: originalId }, clientId: 'uuid-1',
    }));
    expect(byId('botGroup.cancelReply')).toBeNull();
    expect(h.row.value).toBe('');
  });

  it.each([
    { state: 'unfocused', platform: 'android', focused: false, keyboard: false, blurs: 0 },
    { state: 'Android focused with the keyboard hidden', platform: 'android', focused: true, keyboard: false, blurs: 1 },
    { state: 'iOS focused with the keyboard hidden', platform: 'ios', focused: true, keyboard: false, blurs: 0 },
    { state: 'focused with the keyboard up', platform: 'android', focused: true, keyboard: true, blurs: 0 },
  ])('re-focuses the input when replying to the same message again ($state)', async ({ platform, focused, keyboard, blurs }) => {
    h.platform.OS = platform;
    const originalId = '22222222-2222-4222-8222-222222222222';
    await render(group({ serverBacked: true, openPlan: null, messages: [
      message(originalId, 1, { authorName: '咪咪', authorBotId: 'mimi', content: '请回复这条' }),
    ] }));
    await openTopicMenu(originalId);
    await click(`botGroup.thread.context.${originalId}.action.quote`);
    h.inputFocus.mockClear(); h.inputBlur.mockClear();
    h.inputFocused = focused; h.keyboardVisible = keyboard;
    await openTopicMenu(originalId);
    await click(`botGroup.thread.context.${originalId}.action.quote`);
    expect(h.row.value).toBe('@咪咪 ');
    expect(h.inputBlur).toHaveBeenCalledTimes(blurs);
    expect(h.inputFocus).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('locks an existing draft when dissolved without being archived (direct server %s)', async server => {
    h.chat.server = server;
    const live = group({ openPlan: null, archived: false });
    await render(live);
    await type('Unsent draft');
    expect(h.row.editable).toBe(true);
    expect(byId('botGroup.composer.send')?.disabled).toBe(false);
    await render({ ...live, dissolvedAt: '2026-10-15T00:00:00.000Z' });
    expect(h.row.editable).toBe(false);
    expect(byId('botGroup.composer.send')?.disabled).toBe(true);
    await click('botGroup.composer.send');
    expect(h.chat.act).not.toHaveBeenCalled();
    expect(node.textContent).toContain('好的，我看看');
  });

  it('lists legacy local buddies with recent speaker first before 所有人 and sends the picked buddy', async () => {
    await render(parseBotGroupChatData(group({ openPlan: null }))!);
    await type('请 @');
    const options = [...node.querySelectorAll('[data-testid^="botGroup.mention."]')].map((entry) => entry.getAttribute('data-testid'));
    expect(options).toEqual(['botGroup.mention.abu', 'botGroup.mention.mimi', 'botGroup.mention.xiaoman', 'botGroup.mention.all']);
    await click('botGroup.mention.abu');
    expect(h.row.value).toBe('请 @阿布 ');
    await type('请 @阿布 写代码');
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', {
      text: '请 @阿布 写代码', mentions: { all: false, botIds: ['abu'] }, clientId: 'uuid-1',
    });
    expect(h.row.value).toBe('');
  });

  it('adds the exact BOT from a message or a running row to the draft on avatar long press', async () => {
    const data = group();
    await render(group({
      openPlan: null,
      members: data.members.slice(0, 2).map(member => ({ ...member, name: 'Ann' })),
      messages: [message('m1', 1, { authorBotId: 'mimi', authorName: 'Ann', content: 'Earlier reply' })],
      round: { status: 'running', speakers: [{ botId: 'abu', activity: 'reply', sessionId: null }], canContinue: false },
    }));
    await type('A draft');
    await act(async () => h.row.onSelectionChange({ nativeEvent: { selection: { start: 0, end: 7 } } }));
    expect(h.row.value).toBe('A draft');

    h.inputFocused = true; h.keyboardVisible = false;
    h.inputBlur.mockClear(); h.inputFocus.mockClear();
    await act(async () => holdAvatar('abu'));
    expect(h.inputBlur).not.toHaveBeenCalled();
    expect(h.inputFocus).toHaveBeenCalledTimes(1);
    expect(h.row.value).toBe('A draft @Ann ');
    expect(h.chat.act).not.toHaveBeenCalled();
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({
      text: 'A draft @Ann', mentions: { all: false, botIds: ['abu'] },
    }));

    await act(async () => { holdAvatar('mimi'); holdAvatar('abu'); });
    expect(h.row.value).toBe('@Ann @Ann ');
    expect(h.chat.act).toHaveBeenCalledTimes(1);
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({
      text: '@Ann @Ann', mentions: { all: false, botIds: ['mimi', 'abu'] },
    }));
  });

  it('opens avatar actions without changing the topic draft, then mentions the chosen human by ID', async () => {
    h.chat.server = true;
    const members = group().members;
    const person = { ...members[0], botId: 'person', actorKind: 'human' as const, isSelf: false };
    const root = message('root', 1, { authorBotId: 'person', authorName: person.name, authorKind: 'user', isSelf: false });
    await render(group({ openPlan: null, members: [...members, person], messages: [root] }), 'ready', root.id, '');
    await type('Draft');
    const trigger = byId('botGroup.avatarMention.person');
    await click('botGroup.avatarMention.person');
    expect(h.row.value).toBe('Draft');
    await click('anchor.action.copy');
    expect((await import('expo-clipboard')).setStringAsync).toHaveBeenCalledWith(person.name);
    expect(byId('botGroup.avatarMention.person')).toBe(trigger);
    expect(h.row.value).toBe('Draft');
    await click('botGroup.avatarMention.person');
    await click('anchor.action.mention');
    expect(h.row.value).toBe(`Draft @${person.name} `);
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({
      text: `Draft @${person.name}`, mentions: { all: false, botIds: ['person'] },
    }));
  });

  it.each(['ios', 'android'])('opens the menu on %s screen-reader activation and mentions directly with the long-press action', async platform => {
    h.platform.OS = platform;
    const data = group();
    await render(group({
      openPlan: null,
      members: [...data.members.slice(0, 2).map(member => ({ ...member, name: 'Ann' })),
        { botId: 'person', actorKind: 'human', name: 'Person', avatar: '', avatarColor: '', status: 'active' }],
      messages: [
        message('m1', 1, { authorBotId: 'mimi', authorName: 'Ann', content: 'Earlier reply' }),
        message('m2', 2, { authorBotId: 'person', authorName: 'Person', authorKind: 'user', isSelf: false, content: 'Human reply' }),
      ],
      round: { status: 'running', speakers: [{ botId: 'abu', activity: 'reply', sessionId: null }], canContinue: false },
    }));
    const messageAvatar = 'botGroup.avatarMention.mimi';
    const runningAvatar = 'botGroup.avatarMention.abu';
    expect(byId('botGroup.row.m2')?.textContent).toContain('Human reply');
    await act(async () => holdAvatar('person'));
    expect(h.row.value).toBe('@Person ');
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({
      text: '@Person', mentions: { all: false, botIds: ['person'] },
    }));
    h.chat.act.mockClear();
    await type('A draft');
    for (const id of [messageAvatar, runningAvatar]) {
      const control = h.accessibility.get(id);
      await act(async () => {
        if (platform === 'ios') control?.tap?.();
        else control?.action?.({ nativeEvent: { actionName: 'activate' } });
      });
      expect(byId('anchor.action.mention')).not.toBeNull();
      await click('anchor.action.copy');
      expect(h.row.value).toBe('A draft');
      expect(byId(id)?.getAttribute('role')).toBe('button');
      expect(control?.actions).toContainEqual({ name: 'longpress', label: 'groupChat.mention.memberAction(name=Ann)' });
    }
    await act(async () => h.accessibility.get(messageAvatar)?.action?.({ nativeEvent: { actionName: 'longpress' } }));
    await act(async () => h.accessibility.get(runningAvatar)?.action?.({ nativeEvent: { actionName: 'longpress' } }));
    expect(byId('anchor.action.mention')).toBeNull();
    expect(h.row.value).toBe('A draft @Ann @Ann ');
    expect(h.chat.act).not.toHaveBeenCalled();
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({
      text: 'A draft @Ann @Ann', mentions: { all: false, botIds: ['mimi', 'abu'] },
    }));
  });

  it.each([
    { draft: '', names: ['Ann', 'Ann Lee'], typedAfter: 'Lee, can you check?', recipients: ['mimi'], labels: ['@Ann'] },
    { draft: '@Team', names: ['Ann', 'Team @Ann', 'Team'], typedAfter: '', recipients: ['xiaoman', 'mimi'], labels: ['@Team', '@Ann'] },
    { draft: '@Team', names: ['Ann', 'Team @Ann'], typedAfter: '', recipients: ['mimi'], labels: ['@Ann'] },
    { draft: '@Team', names: ['Ann', 'Team @Ann'], typedAfter: '', recipients: ['mimi', 'abu'], labels: [], twoPicks: true },
  ])('sends and renders the avatar pick with members $names ($recipients)', async ({ draft, names, typedAfter, recipients, labels, twoPicks }) => {
    const data = group();
    const chat = group({
      openPlan: null,
      members: data.members.slice(0, names.length).map((member, index) => ({ ...member, name: names[index]! })),
      messages: [
        message('m1', 1, { authorBotId: 'mimi', authorName: 'Ann', content: 'Earlier reply' }),
        message('m2', 2, { authorBotId: 'abu', authorName: names[1], content: 'Another reply' }),
      ],
    });
    await render(chat);
    if (draft) await type(draft);
    await act(async () => holdAvatar('mimi'));
    if (twoPicks) await act(async () => holdAvatar('abu'));
    if (typedAfter) await type(h.row.value + typedAfter);
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({
      mentions: { all: false, botIds: recipients },
    }));
    const { text: content, mentions } = h.chat.act.mock.lastCall[1];
    await render({ ...chat, messages: [...chat.messages, message('sent', 3, { authorKind: 'user', content, mentions })] });
    const bubble = byId('botGroup.message.user')!;
    const links = [...bubble.querySelectorAll('span[role="link"]')];
    expect(links.map(link => link.textContent)).toEqual(labels);
    if (twoPicks) {
      const plain = [...bubble.querySelectorAll('span[data-style]')].find(span => !span.children.length && span.textContent === '@Team @Ann @Team @Ann');
      expect(plain).toBeDefined();
      expect(JSON.parse(plain!.getAttribute('data-style')!).color).toBeUndefined();
      await act(async () => (plain as HTMLElement).click());
      expect(byId('botGroup.mention.identity')).toBeNull();
    }
    if (draft && labels.length === 1) {
      const unaddressed = [...bubble.querySelectorAll('span[data-style]')].find(span => span.textContent === '@Team ');
      expect(unaddressed).toBeDefined();
      expect(JSON.parse(unaddressed!.getAttribute('data-style')!).color).toBeUndefined();
    }
    for (const [index, link] of links.entries()) {
      expect(JSON.parse(link.getAttribute('data-style')!).color).toBeTruthy();
      await act(async () => (link as HTMLElement).click());
      expect(byId('botGroup.mention.identity')?.textContent).toContain(labels[index]!.slice(1));
      await click('botGroup.mention.identity.close');
    }
  });

  it('keeps the full member card link when picking a cross-org human mention', async () => {
    const alice = {
      botId: 'alice-acme', actorKind: 'human' as const, name: 'Alice', orgName: 'Acme', showOrgName: true,
      avatar: '', avatarColor: '', status: 'active' as const,
    };
    const chat = group({
      openPlan: null,
      serverBacked: true,
      members: [...group().members, alice],
      messages: [],
    });
    await render(chat);
    await type('@Ali');
    await click('botGroup.mention.alice-acme');
    expect(h.row.value).toBe('@Alice · Acme ');
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({
      text: '@Alice · Acme', mentions: { all: false, botIds: ['alice-acme'] },
    }));
    const { text: content, mentions } = h.chat.act.mock.lastCall[1];
    await render({ ...chat, messages: [...chat.messages, message('sent', 3, { authorKind: 'user', content, mentions })] });
    const bubble = byId('botGroup.message.user')!;
    const links = [...bubble.querySelectorAll('span[role="link"]')];
    expect(links.map(link => link.textContent)).toEqual(['@Alice · Acme']);
    expect(JSON.parse(links[0]!.getAttribute('data-style')!).color).toBeTruthy();
    await act(async () => (links[0] as HTMLElement).click());
    expect(byId('botGroup.mention.identity')?.textContent).toContain('Alice · Acme');
    await click('botGroup.mention.identity.close');

    await render({
      ...chat,
      messages: [...chat.messages, message('sent-twice', 4, {
        authorKind: 'user', content: '@Alice · Acme 请看，再次确认 @Alice · Acme', mentions,
      })],
    });
    const repeatedBubble = [...node.querySelectorAll('[data-testid="botGroup.message.user"]')].at(-1)!;
    expect([...repeatedBubble.querySelectorAll('span[role="link"]')].map(link => link.textContent)).toEqual([
      '@Alice · Acme', '@Alice · Acme',
    ]);
  });

  it.each(['scheduled', 'manual', 'always'] as const)('honors %s delegation when a long press starts an empty draft', async trigger => {
    const repliesEnabled = vi.spyOn(groupChatContract, 'BOT_GROUP_PERSONAL_REPLIES_ENABLED', 'get').mockReturnValue(true);
    onTestFinished(() => repliesEnabled.mockRestore());
    let state: ChatMaskState = {
      revision: 1, status: 'enabled', manualRunning: trigger === 'manual',
      self: { id: 'owner', name: 'Me', avatarUrl: null }, companions: [{ id: 'mask-bot', name: 'Proxy', avatarUrl: null }],
      settings: { companionId: 'mask-bot', enabled: true, trigger, start: '09:00', end: '18:00', timeZone: 'UTC',
        resumeMinutes: 15, collectTodos: false, digest: 'manual' },
    };
    h.chat.act.mockImplementation(async (action: string, input?: { action?: { type: string } }) => {
      if (action === 'mask-mentions') return { result: { mentions: [], hasMore: false } };
      if (input?.action?.type === 'participate') state = { ...state, status: 'paused', manualRunning: false };
      return { result: { state } };
    });
    await render(group({ openPlan: null, serverBacked: true, supportsPersonalMask: true }));
    expect(h.row.value).toBe('');
    await act(async () => holdAvatar('mimi'));
    expect(h.row.value).toBe('@咪咪 ');
    const mutations = h.chat.act.mock.calls.filter(([action, input]: [string, { action?: unknown } | undefined]) => action !== 'mask-mentions' && (action !== 'mask' || input?.action));
    expect(mutations).toEqual(trigger === 'always' ? [] : [
      ['mask', { action: { type: 'participate' }, operationId: expect.any(String) }],
    ]);
  });

  it('finds group mentions by Chinese name, pinyin fragments and initials', async () => {
    const data = group({ openPlan: null });
    const members = [
      { ...data.members[0]!, name: '黄晓文' },
      { ...data.members[1]!, name: '黄晓文', status: 'archived' as const },
      { ...data.members[2]!, name: '单乐' },
    ];
    await render({ ...data, members });
    await type('请 @shanyue');
    expect(byId('botGroup.mention.xiaoman')).not.toBeNull();
    for (const query of ['黄晓文', '晓', 'huangxiaowen', 'huang', 'ang', 'hxw', 'xw', 'xiaow', 'huangxw']) {
      await type(`请 @${query}`);
      expect(byId('botGroup.mention.mimi'), query).not.toBeNull();
      expect(byId('botGroup.mention.abu'), query).toBeNull();
    }
    await click('botGroup.mention.mimi');
    expect(h.row.value).toBe('请 @黄晓文 ');
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({
      text: '请 @黄晓文', mentions: { all: false, botIds: ['mimi'] },
    }));
  });

  it.each(['[INVALID_PARAMS] MENTION_UNAVAILABLE', 'MENTION_UNAVAILABLE'])('keeps a stale selected target through a refused send (%s) and lets a new pick replace it', async message => {
    const data = group({ openPlan: null });
    const namesakes = [{ ...data.members[0]!, name: 'Ann' }, { ...data.members[1]!, name: 'Ann' }];
    await render(group({ openPlan: null, members: namesakes }));
    await type('@');
    await click('botGroup.mention.mimi');
    await render(group({ openPlan: null, members: namesakes.slice(1) }));
    h.chat.act.mockRejectedValue(new Error(message));
    for (let retry = 0; retry < 2; retry++) {
      await click('botGroup.composer.send');
      expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({ mentions: { all: false, botIds: ['mimi'] } }));
      expect(h.row.value).toBe('@Ann ');
    }
    expect(h.alert.mock.lastCall?.slice(0, 1)).toEqual(['groupChat.errors.mentionUnavailable']);
    const originalClientId = h.chat.act.mock.calls[0][1].clientId;
    expect(h.chat.act.mock.calls[1][1].clientId).toBe(originalClientId);
    await type('@');
    await click('botGroup.mention.abu');
    h.chat.act.mockResolvedValue({ effects: [] });
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({ mentions: { all: false, botIds: ['abu'] } }));
    expect(h.chat.act.mock.calls.at(-1)[1].clientId).not.toBe(originalClientId);
    expect(h.row.value).toBe('');
  });

  it('drops a deleted selected mention before a namesake is manually mentioned again', async () => {
    const data = group({ openPlan: null });
    const namesakes = [{ ...data.members[0]!, name: 'Ann' }, { ...data.members[1]!, name: 'Ann' }];
    await render(group({ openPlan: null, members: namesakes }));
    await type('@');
    await click('botGroup.mention.mimi');
    await render(group({ openPlan: null, members: namesakes.slice(1) }));
    await type('hello');
    await type('@Ann hello');
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({ mentions: { all: false, botIds: ['abu'] } }));
  });

  it('holds a typed name that two members share until one is picked from the list', async () => {
    const data = group({ openPlan: null });
    const namesakes = [{ ...data.members[0]!, name: 'Ann' }, { ...data.members[1]!, name: 'Ann' }];
    await render(group({ openPlan: null, members: namesakes }));
    await type('@Ann hello');
    await click('botGroup.composer.send');
    expect(h.alert.mock.lastCall?.slice(0, 1)).toEqual(['groupChat.errors.mentionAmbiguous(name=Ann)']);
    expect(h.chat.act).not.toHaveBeenCalled();
    expect(h.row.value).toBe('@Ann hello');
    await type('@');
    await click('botGroup.mention.abu');
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({ mentions: { all: false, botIds: ['abu'] } }));
  });

  it('keeps @everyone available to a regular member in a direct server conversation', async () => {
    h.chat.server = true;
    h.translate = key => key === 'groupChat.mention.all' ? '所有人' : key;
    const data = group({ openPlan: null, serverBacked: true, conversationKind: 'direct',
      supportsMemberMentionAll: true, allowMemberMentionAll: false });
    data.members = [
      { ...data.members[0]!, actorKind: 'human', role: 'member', isSelf: true },
      { ...data.members[1]!, actorKind: 'human', role: 'member', isSelf: false },
    ];
    await render(data, 'ready', undefined, '');
    await type('@');
    expect(byId('botGroup.mention.all')).not.toBeNull();
    await type('@所有人 hello');
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({
      mentions: { all: true, botIds: [] },
    }));
  });

  it.each([false, true])('offers and resolves the current human only in groups (direct: %s)', async direct => {
    h.chat.server = true;
    const data = group({ openPlan: null, ...(direct ? { conversationKind: 'direct' as const } : {}) });
    data.members.unshift({ ...data.members[0]!, botId: 'self', name: 'Me', actorKind: 'human', isSelf: true });
    await render(data);
    await type('@');
    expect(!!byId('botGroup.mention.self')).toBe(!direct);
    expect(byId('botGroup.mention.mimi')).not.toBeNull();
    await type('@Me @阿布 hello');
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({ mentions: { all: false, botIds: direct ? ['abu'] : ['self', 'abu'] } }));
  });

  it.each(['ios', 'android'] as const)('keeps Cindy selectable in a shrinkable topic mention list (%s)', async os => {
    h.platform.OS = os;
    h.chat.server = true;
    const members = Array.from({ length: 8 }, (_, index) => ({
      botId: index ? `bot-${index}` : 'cindy', name: index ? `Cindy (${index})` : 'Cindy',
      actorKind: 'bot' as const, assistant: index === 0, status: 'active' as const, avatar: '', avatarColor: '',
    }));
    await render(group({ openPlan: null, serverBacked: true, assistantEnabled: true, members,
      messages: [message('root', 1, { content: 'Topic' })] }), 'ready', 'root', '');
    await type('@cin');
    expect(node.querySelector('[data-testid^="botGroup.mention."]')).toBe(byId('botGroup.mention.cindy'));
    for (const id of ['botGroup.composerContainer', 'botGroup.composer', 'botGroup.mentionPicker']) {
      expect(byId(id)!.style.flexShrink).toBe('1');
    }
    await click('botGroup.mention.cindy');
    expect(h.row.value).toBe('@Cindy ');
    expect(byId('botGroup.mentionPicker')).toBeNull();
  });

  it('switches to a compact horizontal mention strip on short screens with keyboard open so top Cindy candidates stay visible', async () => {
    const tight = computeBotGroupMentionPickerLayout({
      viewportHeight: 560,
      keyboardHeight: 300,
      keyboardVisible: true,
      topReserve: 88,
      bottomReserve: 24,
      composerHeight: 112,
      chromeHeight: 90,
      singleLineInputHeight: 22,
      baseComposerMaxHeight: 188,
      optionCount: 8,
    });
    expect(tight.orientation).toBe('horizontal');
    expect(tight.compact).toBe(true);
    expect(tight.scrollMaxHeight).toBe(44);
    expect(tight.composerAutoMaxHeight).toBeLessThanOrEqual(112);

    const roomy = computeBotGroupMentionPickerLayout({
      viewportHeight: 852,
      keyboardHeight: 320,
      keyboardVisible: true,
      topReserve: 116,
      bottomReserve: 34,
      composerHeight: 112,
      chromeHeight: 90,
      singleLineInputHeight: 22,
      baseComposerMaxHeight: 216,
      optionCount: 8,
    });
    expect(roomy.orientation).toBe('vertical');
    expect(roomy.scrollMaxHeight).toBe(220);

    h.platform.OS = 'android';
    h.keyboardVisible = true;
    h.keyboardHeight = 300;
    h.chat.server = true;
    const members = [
      { botId: 'peer-1', actorId: 'peer-1', name: 'Cindy (Alice)', displayName: 'Cindy', ownerName: 'Alice', actorKind: 'bot' as const, isOwned: false, status: 'active' as const, avatar: '', avatarColor: '' },
      { botId: 'peer-2', actorId: 'peer-2', name: 'Cindy (Bob)', displayName: 'Cindy', ownerName: 'Bob', actorKind: 'bot' as const, isOwned: false, status: 'active' as const, avatar: '', avatarColor: '' },
      { botId: 'my-cindy', actorId: 'my-cindy', name: 'Chris的Cindy', displayName: 'Cindy', ownerName: 'Chris', actorKind: 'bot' as const, isOwned: true, status: 'active' as const, avatar: '', avatarColor: '' },
      { botId: 'cindy', actorId: 'cindy', name: 'Cindy', actorKind: 'bot' as const, assistant: true, status: 'active' as const, avatar: '', avatarColor: '' },
    ];
    const outerScreen = {
      width: 360, height: 560,
      insets: { top: 32, bottom: 24, left: 0, right: 0 },
      regions: [],
      barEdge: 'none' as const,
      orientation: 'portrait' as const,
      sizeClass: { horizontal: 'compact' as const, vertical: 'regular' as const },
      regularWidth: false,
      regularHeight: false,
      reservedRegionsSupported: false,
      isPad: false, isDesktop: false, hinge: null, keyboardOverlap: 300,
    };
    h.chat = {
      pending: [], ...h.chat,
      state: { kind: 'ready', group: group({ openPlan: null, serverBacked: true, assistantEnabled: true, members, messages: [message('root', 1, { content: 'Topic' })] }) },
    };
    await act(async () => root.render(el(GeometryContext.Provider, { value: outerScreen },
      el(testThemeContext.Provider, { value: h.themeMode },
        el(BotGroupChatScreen, { deviceId: '', deviceName: '', groupId: 'g1', threadRootId: 'root' })))));
    await type('@cin');
    expect(byId('botGroup.mentionPicker.strip')).not.toBeNull();
    const ids = [...node.querySelectorAll('[data-testid^="botGroup.mention."]')].map(entry => entry.getAttribute('data-testid'));
    expect(ids).toEqual([
      'botGroup.mention.cindy',
      'botGroup.mention.my-cindy',
      'botGroup.mention.peer-1',
      'botGroup.mention.peer-2',
    ]);
    await click('botGroup.mention.cindy');
    expect(h.row.value).toBe('@Cindy ');
  });

  it('recommends recent participants, labels own buddy, and keeps assistant toggle responsive on mobile', async () => {
    h.chat.server = true;
    const data = group({
      openPlan: null,
      serverBacked: true,
      assistantEnabled: true,
      supportsMentionAudiences: true,
      allowMentionAllBots: true,
      members: [
        { botId: 'h-bob', actorId: 'h-bob', name: 'Bob', actorKind: 'human', role: 'member', status: 'active', avatar: '', avatarColor: '' },
        { botId: 'self-me', actorId: 'self-me', name: 'Me', actorKind: 'human', role: 'owner', isSelf: true, status: 'active', avatar: '', avatarColor: '' },
        { botId: 'bot-other', actorId: 'bot-other', name: 'ss5 (whoissp)', actorKind: 'bot', isOwned: false, status: 'active', avatar: '', avatarColor: '' },
        { botId: 'admin-timon', actorId: 'admin-timon', name: 'Timon', actorKind: 'human', role: 'admin', status: 'active', avatar: '', avatarColor: '' },
        { botId: 'bot-mine', actorId: 'bot-mine', name: 'Cindy (Chris)', actorKind: 'bot', isOwned: true, status: 'active', avatar: '', avatarColor: '' },
        { botId: 'cindy', actorId: 'cindy', name: 'Cindy', actorKind: 'bot', assistant: true, status: 'active', avatar: '', avatarColor: '' },
        { botId: 'owner-chris', actorId: 'owner-chris', name: 'Chris', actorKind: 'human', role: 'owner', status: 'active', avatar: '', avatarColor: '' },
        { botId: 'h-alice', actorId: 'h-alice', name: 'Alice', actorKind: 'human', role: 'member', status: 'active', avatar: '', avatarColor: '' },
      ],
      messages: [
        message('seed-own', 1, { authorKind: 'user', isSelf: true, createdAt: 5000, mentions: { all: false, botIds: ['h-alice'] } }),
        message('seed-other', 2, { authorKind: 'user', isSelf: false, createdAt: 9000, mentions: { all: false, botIds: ['h-bob'] } }),
      ],
    });
    await render(data, 'ready', undefined, '');
    await type('@');
    const optionIds = () => [...node.querySelectorAll('[data-testid^="botGroup.mention."]')].map(entry => entry.getAttribute('data-testid'));
    const expectedOrder = [
      'botGroup.mention.h-bob',
      'botGroup.mention.h-alice',
      'botGroup.mention.cindy',
      'botGroup.mention.bot-mine',
      'botGroup.mention.allBots',
      'botGroup.mention.bot-other',
      'botGroup.mention.all',
      'botGroup.mention.owner-chris',
      'botGroup.mention.admin-timon',
      'botGroup.mention.self-me',
    ];
    expect(optionIds()).toEqual(expectedOrder);
    expect(byId('botGroup.mention.owner-chris')?.textContent).toContain('groupChat.settings.roles.owner');
    expect(byId('botGroup.mention.admin-timon')?.textContent).toContain('groupChat.settings.roles.admin');
    expect(byId('botGroup.mention.cindy')?.getAttribute('aria-label')).toBe('Cindy, groupChat.mention.groupBuddyTag');
    expect(byId('botGroup.mention.cindy')?.textContent).toContain('groupChat.mention.groupBuddyTag');
    expect(byId('botGroup.mention.bot-mine')?.textContent).toContain('groupChat.mention.myBuddyTag');
    expect(byId('botGroup.mention.bot-other')?.textContent).toContain('groupChat.groupSettings.teammateTag');
    expect(byId('botGroup.mention.h-bob')?.textContent).toContain('groupChat.mention.recentHint');
    expect(byId('botGroup.mention.h-alice')?.textContent).not.toContain('groupChat.settings.roles.');
    expect(byId('botGroup.mention.h-alice')?.textContent).not.toContain('groupChat.groupSettings.teammateTag');
    await type('@Bob 看看');
    await click('botGroup.composer.send');
    await type('@');
    expect(optionIds()).toEqual(expectedOrder);
    await render({ ...data, messages: [...data.messages, message('confirmed', 3, { isSelf: true, authorKind: 'user',
      createdAt: 10000, mentions: { all: false, botIds: ['h-bob'] } })] }, 'ready', undefined, '');
    expect(optionIds()).toEqual(expectedOrder);
    await render({ ...data, assistantEnabled: false }, 'ready', undefined, '');
    expect(optionIds()).not.toContain('botGroup.mention.cindy');
    await type('@Cindy');
    expect(optionIds()).toEqual(['botGroup.mention.bot-mine']);
    expect(byId('botGroup.mentionDivider')).toBeNull();
  });

  it('scopes contextual mention recommendations to the active thread vs main group', async () => {
    const data = group({ serverBacked: true, openPlan: null });
    const members = [...data.members, { ...data.members[0]!, botId: 'me', actorId: 'me', isSelf: true }];
    const main = message('main', 1, { authorKind: 'user', isSelf: true, content: '@小满', mentions: { all: false, botIds: ['xiaoman'] } });
    const topic = message('reply', 2, { authorKind: 'user', isSelf: true, threadRootId: 'root', content: '@阿布',
      mentions: { all: false, botIds: ['abu'] } });
    await render({ ...data, members, messages: [main] }, 'ready', undefined, '');
    await type('@');
    const order = () => [...node.querySelectorAll<HTMLElement>('[data-testid^="botGroup.mention."]')]
      .map(option => option.dataset.testid!.slice('botGroup.mention.'.length))
      .filter(id => ['mimi', 'abu', 'xiaoman'].includes(id));
    expect(order()).toEqual(['xiaoman', 'mimi', 'abu']);
    await render({ ...data, members, messages: [topic] }, 'ready', 'root', '');
    await type('@');
    expect(order()).toEqual(['abu', 'mimi', 'xiaoman']);
    await render({ ...data, id: 'other', members, messages: [] }, 'ready', 'root', '', 'other');
    await type('@');
    expect(order()).toEqual(['mimi', 'abu', 'xiaoman']);
    const otherAccount = members.map(member => member.isSelf ? { ...member, actorId: 'another-user' } : member);
    await render({ ...data, members: otherAccount, messages: [] }, 'ready', 'root', '');
    await type('@');
    expect(order()).toEqual(['mimi', 'abu', 'xiaoman']);
  });

  it.each(['picked', 'manual'])('removes only the %s token identity when same-name mentions coexist', async removed => {
    const data = group({ openPlan: null });
    const namesakes = [{ ...data.members[0]!, name: 'Ann' }, { ...data.members[1]!, name: 'Ann' }];
    await render(group({ openPlan: null, members: namesakes }));
    await type('  @');
    await click('botGroup.mention.mimi');
    await type('  @Ann @Ann');
    await render(group({ openPlan: null, members: namesakes.slice(1) }));
    await act(async () => h.row.onSelectionChange({ nativeEvent: { selection: {
      start: removed === 'picked' ? 2 : 6, end: removed === 'picked' ? 7 : 11,
    } } }));
    await type('  @Ann');
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({ mentions: { all: false, botIds: [removed === 'picked' ? 'abu' : 'mimi'] } }));
  });

  it('sends an ordinary request and keeps its clientId on retry', async () => {
    await render(group({ openPlan: null }));
    await type('做个官网');
    h.chat.act.mockRejectedValueOnce(new Error('[NOT_CONNECTED] offline'));
    await click('botGroup.composer.send');
    expect(h.row.value).toBe('做个官网');
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({ text: '做个官网', clientId: 'uuid-1' }));
    expect(h.chat.act.mock.calls.at(-1)![1]).not.toHaveProperty('division');
  });

  it.each(['all', 'mentioned'] as const)('keeps the running work-plan gate and uses truthful %s copy', async replyMode => {
    const data = group({
      serverBacked: true, supportsPluginCards: true, replyMode,
      openPlan: { id: 'p1', status: 'running', currentStep: 0, stepCount: 2, currentBotName: '咪咪', currentStepStatus: 'running' },
      round: { status: 'running', speakers: [{ botId: 'mimi', sessionId: 's1', activity: 'step' }], canContinue: false },
    });
    data.plans[0] = { ...data.plans[0]!, kind: 'work', status: 'running', currentStep: 0, steps: [{ ...data.plans[0]!.steps[0]!, status: 'running' }, data.plans[0]!.steps[1]!] };
    await render(data);
    expect(byId('botGroup.composer.menu')).toBeNull();
    expect(byId('botGroup.composer.more')).not.toBeNull();
    expect(byId('placeholder')?.textContent).toBe(replyMode === 'mentioned'
      ? 'groupChat.composer.placeholder' : 'groupChat.composer.placeholderPlanRunning(name=咪咪)');
    await click('botGroup.composer.stop');
    expect(h.chat.act).toHaveBeenLastCalledWith('stop');
  });
});

describe('group attachments', () => {
  it.each(['ios', 'android'] as const)('keeps a caption editable when a video exceeds the chat limit (%s)', async os => {
    h.platform.OS = os;
    h.chat.server = true;
    await render(group({ serverBacked: true, supportsAttachments: true }));
    await act(async () => {
      h.row.onFocus();
      h.row.onChangeText('keep my caption');
      h.local.setPending([{ localId: 'movie', kind: 'file', name: 'movie.mp4', size: 225 * 1024 ** 2 }]);
    });
    await click('botGroup.composer.send');
    expect(h.alert.mock.lastCall?.[0]).toBe('groupChat.errors.attachmentTooLarge');
    expect(h.row.value).toBe('keep my caption');
    expect(h.chat.act).not.toHaveBeenCalled();
    await act(async () => h.local.setPending([]));
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenCalledExactlyOnceWith('send', expect.objectContaining({ text: 'keep my caption' }));
  });

  const uploaded = (id: string, name: string, category: 'image' | 'pdf' = 'image') => ({
    id, name, path: `cindy-peer-attach://${id}`, ext: category === 'image' ? '.jpg' : '.pdf', size: 10, category,
    mimeType: category === 'image' ? 'image/jpeg' : 'application/pdf', ...(category === 'image' ? { url: `cindy-peer-attach://${id}` } : {}),
  });
  async function finishUpload(attachment: ReturnType<typeof uploaded>, uri = `file:///tmp/${attachment.name}`) {
    await act(async () => {
      h.local.setPending([]);
      h.local.options.onUploaded(attachment, { kind: attachment.category === 'image' ? 'image' : 'file', uri, name: attachment.name, size: 10 }, 'l1');
    });
  }
  async function focusComposer() { await act(async () => { h.row.onFocus(); }); }

  it.each([
    ['ios', 'paste images'],
    ['android', 'paste starts loading'],
    ['ios', 'remove uploaded attachment'],
    ['android', 'remove uploaded attachment'],
    ['ios', 'cancel pending upload'],
    ['android', 'cancel pending upload'],
    ['android', 'accept document picker'],
    ['android', 'upload completes in background'],
  ] as const)('keeps draft attachment edits intact while acknowledging visible personal mentions (%s, %s)', async (platform, action) => {
    vi.useFakeTimers();
    h.platform.OS = platform;
    h.chat.server = true; h.chat.verified = true;
    const room = `personal-mention-draft-attachment-${platform}-${action}`;
    const item = message('paste-original', 1, { authorKind: 'user', isSelf: false, content: '@我 核对' });
    h.nativeMentionLayout = { id: item.id, contentY: 150, height: 60, viewportY: 100, viewportHeight: 500, offset: 0, contentLength: 900 };
    const unread = [{ messageId: item.id, sequence: '1', authorName: 'Nana', text: item.content }];
    const receipts: string[] = [];
    h.chat.act.mockImplementation(async (_action: string, input?: { readIds?: string[] }) => {
      if (input?.readIds) receipts.push(...input.readIds);
      return { result: { mentions: receipts.length ? [] : unread, hasMore: false } };
    });
    await render(group({ id: room, serverBacked: true, supportsPersonalMask: true, supportsAttachments: true,
      messages: [item], openPlan: null, plans: [] }), 'ready', undefined, 'mac', room);
    const photo = uploaded('draft-photo', 'draft-photo.jpg');
    if (action === 'remove uploaded attachment') await finishUpload(photo);
    if (action === 'cancel pending upload' || action === 'upload completes in background') {
      await act(async () => h.local.setPending([{ localId: 'l1', kind: 'image', previewUri: 'file:///tmp/draft-photo.jpg', name: photo.name, size: photo.size }]));
      h.local.removePendingUpload.mockImplementation(() => h.local.setPending([]));
    }
    await act(async () => {
      h.inputFocused = true; h.keyboardVisible = true;
      h.row.onFocus(); h.row.onChangeText('保留草稿');
      h.scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
      (byId('botGroup.row.' + item.id) as any).nativeLayout({ nativeEvent: { layout: { y: 150, height: 80 } } });
      (byId('botGroup.original.' + item.id) as any).nativeLayout({ nativeEvent: { layout: { y: 0, height: 60 } } });
      h.scroll.onScroll({ nativeEvent: { contentOffset: { y: 0 }, contentSize: { height: 900 }, layoutMeasurement: { height: 500 } } });
    });
    await click('botGroup.mentions');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(byId('botGroup.highlight.' + item.id)).not.toBeNull();
    expect(receipts).toEqual([]);
    expect(h.inputBlur).not.toHaveBeenCalled();
    const imageUri = 'file:///cache/cindy-composer-paste-personal.png';
    if (action === 'remove uploaded attachment') {
      await click('tray.attachment.' + photo.id);
      expect(h.discarded).toContainEqual(photo);
    } else if (action === 'cancel pending upload') {
      await click('tray.pending.l1');
      expect(h.local.removePendingUpload).toHaveBeenCalledWith('l1');
    } else if (action === 'accept document picker') {
      h.local.addDocument.mockImplementation(async () => h.local.options.onPicked());
      await click('botGroup.composer.more');
      await click('botGroup.contextSheetFileRow');
      expect(h.local.addDocument).toHaveBeenCalledOnce();
    } else if (action === 'upload completes in background') {
      await finishUpload(photo);
      expect(byId('tray.attachment.' + photo.id)).not.toBeNull();
    } else if (action === 'paste starts loading') {
      await act(async () => h.row.onPasteImagesLoading(1));
    } else {
      await act(async () => h.row.onPasteImages([imageUri]));
    }
    if (action === 'paste starts loading') {
      expect(h.local.addPastedImages).not.toHaveBeenCalled();
      await act(async () => h.row.onPasteImages([imageUri]));
    }
    if (action.startsWith('paste')) expect(h.local.addPastedImages).toHaveBeenCalledWith([imageUri]);
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    expect(h.row.value).toBe('保留草稿');
    expect(receipts).toEqual([item.id]);
    expect(byId('botGroup.mentionsUnreadDot')).toBeNull();
  });

  it('opens topic attachments beside also-send and removes unavailable actions', async () => {
    h.chat.server = true;
    const data = group({ supportsAttachments: true });
    await render(data, 'ready', 'm1', '');
    await focusComposer();
    expect(byId('botGroup.thread.alsoSend')).not.toBeNull();
    await click('botGroup.composer.more');
    expect(byId('botGroup.contextSheetDivisionRow')).toBeNull();
    await click('botGroup.contextSheetPhotoRow');
    expect(h.local.addImages).toHaveBeenLastCalledWith('library');
    await click('botGroup.contextSheetCameraRow');
    expect(h.local.addImages).toHaveBeenLastCalledWith('camera');
    await click('botGroup.contextSheetFileRow');
    expect(h.local.addDocument).toHaveBeenCalledOnce();
    await act(async () => h.row.onPasteImages(['file:///cache/cindy-composer-paste-topic.png']));
    expect(h.local.addPastedImages).toHaveBeenCalledOnce();
    h.chat.online = false;
    await render(data, 'ready', 'm1', '');
    expect(byId('botGroup.composer.more')?.disabled).toBe(true);
    expect(byId('botGroup.contextSheetPhotoRow')).toBeNull();
    expect(byId('botGroup.contextSheetDivisionRow')).toBeNull();
    expect(byId('botGroup.composer.menu')).toBeNull();
    await render({ ...data, supportsAttachments: undefined }, 'ready', 'm1', '');
    expect(byId('botGroup.composer.more')?.disabled).toBe(true);
    expect(byId('botGroup.contextSheetFileRow')).toBeNull();
  });

  it('omits an empty menu when an older computer supports neither attachments nor native plugin cards', async () => {
    await render(group({ openPlan: null, supportsAttachments: false, supportsPluginCards: undefined }));
    expect(byId('botGroup.composer.more')).toBeNull();
  });

  it('keeps attachments but hides native plugin sending on older computers', async () => {
    await render(group({ openPlan: null, supportsAttachments: true, supportsPluginCards: undefined }));
    await click('botGroup.composer.more');
    expect(byId('botGroup.contextSheetPluginRow')).toBeNull();
    expect(byId('botGroup.contextSheetFileRow')).not.toBeNull();
  });

  it('offers no attachments when the computer does not support them, and ignores pasted images', async () => {
    await render(group({ openPlan: null, supportsPluginCards: true }));
    expect(byId('botGroup.composer.more')).not.toBeNull();
    expect(byId('botGroup.contextSheet')).toBeNull();
    await click('botGroup.composer.more');
    expect(byId('botGroup.contextSheetPluginRow')).not.toBeNull();
    expect(byId('botGroup.contextSheetFileRow')).toBeNull();
    expect(byId('botGroup.contextSheetPhotoRow')).toBeNull();
    await act(async () => { h.row.onPasteImages(['file:///cache/cindy-composer-paste-1.png']); });
    expect(h.local.addPastedImages).not.toHaveBeenCalled();
    expect(h.deleted).toEqual(['file:///cache/cindy-composer-paste-1.png']);
    h.chat = { pending: [], ...h.chat, online: false };
    await render(group({ openPlan: null, supportsAttachments: true }));
    expect(byId('botGroup.composer.menu')).toBeNull();
    expect(byId('botGroup.composer.more')?.disabled).toBe(true);
  });

  it('does not refocus the input when an attachment pick finishes after the composer goes offline', async () => {
    h.chat.server = true;
    const data = group({ supportsAttachments: true });
    await render(data, 'ready', 'm1', '');
    h.chat.online = false;
    await render(data, 'ready', 'm1', '');
    h.inputFocus.mockClear();
    await act(async () => {
      h.local.options.onPicked();
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    });
    expect(h.inputFocus).not.toHaveBeenCalled();
    h.chat.online = true;
    await render(data, 'ready', 'm1', '');
    h.inputFocus.mockClear();
    await act(async () => {
      h.local.options.onPicked();
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    });
    expect(h.inputFocus).toHaveBeenCalledOnce();
  });

  it.each([['bot', true], ['bot', false], ['user', true], ['user', false]] as const)('renders the original enterprise plugin after posting a %s reply to the group (authored=%s)', async (authorKind, sharedByAuthor) => {
    const api = await import('@/plugins/groupPluginShare');
    const pluginId = 'c' + '6'.repeat(24);
    const read = vi.spyOn(api, 'readGroupMarketPreviews').mockResolvedValue([{ pluginId, name: 'Meeting rooms', description: null, icon: undefined }]);
    onTestFinished(() => read.mockRestore());
    const share = { messageId: 'source', threadRootId: 'root', status: 'available' as const, authorKind,
      authorBotId: null, authorName: 'Ann', sharedByAuthor, content: 'Check\n[[cindy:org-plugin:' + pluginId + ']]',
      attachments: [], createdAt: 1000, edited: false };
    const data = group({ openPlan: null, messages: [message('posted', 1, { authorKind: 'user', isSelf: true, content: '', threadShare: share })] });
    await render(data);
    await act(async () => {
      h.scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
      (byId('botGroup.row.posted') as any).nativeLayout({ nativeEvent: { layout: { y: 150, height: 140 } } });
      (byId(sharedByAuthor ? 'botGroup.message.user' : 'botGroup.original.posted') as any).nativeLayout({ nativeEvent: { layout: { y: 0, height: 120 } } });
      h.scroll.onScroll({ nativeEvent: { contentOffset: { y: 0 }, contentSize: { height: 900 }, layoutMeasurement: { height: 500 } } });
    });
    expect(byId('botGroup.pluginCard')?.textContent).toContain('Meeting rooms');
    h.focused = false;
    await render(data);
    expect(byId('botGroup.pluginCard')?.textContent).toContain('Meeting rooms');
    const calls = read.mock.calls.length;
    read.mockImplementationOnce(() => new Promise(() => {}));
    h.focused = true;
    await render(data);
    expect(read.mock.calls.length).toBeGreaterThan(calls);
    expect(byId('botGroup.pluginCard')?.textContent).toContain('Meeting rooms');
    expect(node.textContent).not.toContain(pluginId);
  });

  it('keeps a warm public card visible when it expires while the group stays mounted', async () => {
    const { publicMarketPreviewWriter } = await import('@/plugins/usePluginMarket');
    const { GroupPluginCard } = await import('@/session/GroupPluginShare');
    const api = await import('@/plugins/groupPluginShare');
    setMobileAuthOwner('retained-native-card');
    const plugin = { pluginId: 'c' + 'w'.repeat(24), name: 'Warm card', description: null, icon: undefined };
    publicMarketPreviewWriter(h.accountGeneration, 'mac')?.(plugin);
    let complete!: (items: typeof plugin[]) => void;
    const read = vi.spyOn(api, 'readGroupMarketPreviews').mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    onTestFinished(() => { read.mockRestore(); setMobileAuthOwner(null); });
    const card = () => el(GroupPluginCard, { market: { scope: 'public', pluginId: plugin.pluginId },
      deviceId: 'mac', active: true, interactive: true, caption: '', links: [] });
    await act(async () => root.render(card()));
    expect(byId('botGroup.pluginCard')?.textContent).toContain(plugin.name);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    onTestFinished(() => clock.mockRestore());
    await act(async () => root.render(card()));
    expect(read).toHaveBeenCalledTimes(1);
    expect(byId('botGroup.pluginCard')?.textContent).toContain(plugin.name);
    await act(async () => complete([{ ...plugin, name: 'Refreshed card' }]));
    expect(byId('botGroup.pluginCard')?.textContent).toContain('Refreshed card');
  });

  it('retries a retained offline plugin link when the group becomes visible again', async () => {
    const env = await import('@/config/env');
    const endpoint = vi.spyOn(env, 'getMobileEndpointForRealm').mockReturnValue('https://share.example');
    const api = await import('@/plugins/groupPluginShare');
    setMobileAuthOwner('retained-offline-share');
    const url = 'https://share.example/s/' + 'w'.repeat(32);
    const plugin = { pluginId: 'c' + 'v'.repeat(24), name: 'Online again', description: null };
    const read = vi.spyOn(api, 'readGroupPluginPreview').mockRejectedValueOnce(Error('offline')).mockResolvedValue(plugin);
    onTestFinished(() => { endpoint.mockRestore(); read.mockRestore(); setMobileAuthOwner(null); });
    const data = group({ openPlan: null, messages: [message('offline', 1, { isSelf: false, authorKind: 'user', content: url })] });
    await render(data);
    await act(async () => {
      h.scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
      (byId('botGroup.row.offline') as any).nativeLayout({ nativeEvent: { layout: { y: 150, height: 140 } } });
      (byId('botGroup.original.offline') as any).nativeLayout({ nativeEvent: { layout: { y: 0, height: 120 } } });
      h.scroll.onScroll({ nativeEvent: { contentOffset: { y: 0 }, contentSize: { height: 900 }, layoutMeasurement: { height: 500 } } });
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(byId('botGroup.pluginCard')).toBeNull();
    h.focused = false;
    await render(data);
    h.focused = true;
    await render(data);
    expect(read).toHaveBeenCalledTimes(2);
    expect(byId('botGroup.pluginCard')?.textContent).toContain(plugin.name);
  });

  it('keeps a verified plugin on screen across visibility changes and reuses it on the next visit for the same account', async () => {
    const env = await import('@/config/env');
    const endpoint = vi.spyOn(env, 'getMobileEndpointForRealm').mockReturnValue('https://share.example');
    setMobileAuthOwner('group-plugin-viewer');
    onTestFinished(() => { endpoint.mockRestore(); setMobileAuthOwner(null); });
    const api = await import('@/plugins/groupPluginShare');
    const url = 'https://share.example/s/' + 'r'.repeat(32);
    const plugin = { pluginId: 'c' + 'r'.repeat(24), name: 'Cached tools', description: null };
    let complete!: (item: typeof plugin) => void;
    const read = vi.spyOn(api, 'readGroupPluginPreview').mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    onTestFinished(() => read.mockRestore());
    const data = group({ openPlan: null, messages: [message('link', 1, { isSelf: false, authorKind: 'user', content: 'Try it\n' + url })] });
    await render(data);
    expect(node.textContent).not.toContain(url);
    expect(byId('botGroup.pluginPlaceholder')).not.toBeNull();
    await act(async () => {
      h.scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
      (byId('botGroup.row.link') as any).nativeLayout({ nativeEvent: { layout: { y: 150, height: 140 } } });
      (byId('botGroup.original.link') as any).nativeLayout({ nativeEvent: { layout: { y: 0, height: 120 } } });
      h.scroll.onScroll({ nativeEvent: { contentOffset: { y: 0 }, contentSize: { height: 900 }, layoutMeasurement: { height: 500 } } });
    });
    expect(read).toHaveBeenCalledExactlyOnceWith(url);
    await act(async () => complete(plugin));
    expect(byId('botGroup.pluginCard')?.textContent).toContain(plugin.name);
    h.focused = false;
    await render(data);
    expect(byId('botGroup.pluginCard')?.textContent).toContain(plugin.name);
    h.focused = true;
    await render(data);
    expect(read).toHaveBeenCalledTimes(1);
    expect(byId('botGroup.pluginCard')?.textContent).toContain(plugin.name);
    await act(async () => root.render(null));
    await render(data);
    expect(byId('botGroup.pluginCard')?.textContent).toContain(plugin.name);
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => root.render(null));
    setMobileAuthOwner('another-viewer');
    await render(data);
    expect(byId('botGroup.pluginPlaceholder')).not.toBeNull();
    expect(byId('botGroup.pluginCard')).toBeNull();
    expect(node.textContent).not.toContain(url);
  });

  it('opens a native public card in the recipient market and expands a manually pasted share', async () => {
    const env = await import('@/config/env');
    const endpoint = vi.spyOn(env, 'getMobileEndpointForRealm').mockReturnValue('https://share.example');
    setMobileAuthOwner('group-plugin-recipient');
    onTestFinished(() => { endpoint.mockRestore(); setMobileAuthOwner(null); });
    const api = await import('@/plugins/groupPluginShare');
    const pluginId = 'c' + 'n'.repeat(24);
    const marketId = 'c' + 'm'.repeat(24);
    const url = 'https://share.example/s/' + 'p'.repeat(32);
    const read = vi.spyOn(api, 'readGroupMarketPreviews').mockResolvedValue([{ pluginId, marketId, name: 'Native GitHub', description: null, icon: undefined }]);
    const link = vi.spyOn(api, 'readGroupPluginPreview').mockResolvedValue({ pluginId: 'c' + 'p'.repeat(24), name: 'Shared tools', description: null });
    onTestFinished(() => { read.mockRestore(); link.mockRestore(); });
    await render(group({ openPlan: null, messages: [message('native', 1, { isSelf: false, authorKind: 'user',
      content: '试试：' + url + '，也推荐这个\n[插件] GitHub',
      pluginCard: { type: 'card', namespace: 'cindy.plugin', schemaRevision: 1, fallback: '[插件] GitHub', data: { scope: 'public', pluginId } } })] }));
    await act(async () => {
      h.scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
      (byId('botGroup.row.native') as any).nativeLayout({ nativeEvent: { layout: { y: 150, height: 220 } } });
      (byId('botGroup.original.native') as any).nativeLayout({ nativeEvent: { layout: { y: 0, height: 190 } } });
      h.scroll.onScroll({ nativeEvent: { contentOffset: { y: 0 }, contentSize: { height: 900 }, layoutMeasurement: { height: 500 } } });
    });
    expect(read).toHaveBeenCalledWith([pluginId], h.apiFetch, 'public');
    expect(link).toHaveBeenCalledExactlyOnceWith(url);
    expect(node.textContent).toContain('Shared tools');
    expect(node.textContent).toContain('也推荐这个');
    expect(node.textContent).not.toContain('[插件] GitHub');
    expect(byId('botGroup.pluginCard')?.textContent).toContain('Native GitHub');
    await click('botGroup.pluginCard');
    expect(h.push).toHaveBeenCalledWith({ pathname: '/plugins', params: { sharedPlugin: marketId } });
    await act(async () => root.render(null));
    await render(group({ openPlan: null, messages: [message('native', 1, { isSelf: false, authorKind: 'user',
      content: '[插件] GitHub', pluginCard: { type: 'card', namespace: 'cindy.plugin', schemaRevision: 1,
        fallback: '[插件] GitHub', data: { scope: 'public', pluginId } } })] }));
    expect(byId('botGroup.pluginCard')?.textContent).toContain('Native GitHub');
    expect(read).toHaveBeenCalledTimes(1);
    await click('botGroup.pluginCard');
    expect(h.push).toHaveBeenLastCalledWith({ pathname: '/plugins', params: { sharedPlugin: marketId } });
  });

  it('leaves lookalike share paths in the message without previewing them', async () => {
    const env = await import('@/config/env');
    const endpoint = vi.spyOn(env, 'getMobileEndpointForRealm').mockReturnValue('https://share.example');
    const api = await import('@/plugins/groupPluginShare');
    const read = vi.spyOn(api, 'readGroupPluginPreview').mockResolvedValue(null);
    onTestFinished(() => { endpoint.mockRestore(); read.mockRestore(); });
    const url = 'https://share.example.other/s/' + 'x'.repeat(32);
    await render(group({ openPlan: null, messages: [message('link', 1, { isSelf: false, authorKind: 'user', content: url })] }));
    const link = [...byId('botGroup.row.link')!.querySelectorAll('span')].findLast(span => span.textContent?.startsWith('share.example.other/'));
    await act(async () => { link!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
    expect(h.actionSheet).toHaveBeenCalledWith(expect.objectContaining({ title: url }), expect.any(Function));
    await act(async () => h.actionSheet.mock.lastCall![1](2));
    expect(byId('botGroup.pluginPlaceholder')).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it.each(['user', 'bot'] as const)('opens an authorized organization card from a %s and redacts the content on a later denied read', async authorKind => {
    const api = await import('@/plugins/groupPluginShare');
    const id = 'c' + '4'.repeat(24);
    const read = vi.spyOn(api, 'readGroupMarketPreviews').mockResolvedValue([{
      pluginId: id, name: 'Team calendar', description: 'Book a room', icon: undefined,
    }]);
    const publicRead = vi.spyOn(api, 'readGroupPluginPreview').mockResolvedValue(null);
    onTestFinished(() => { read.mockRestore(); publicRead.mockRestore(); });
    await render(group({ openPlan: null, messages: [message('org', 1, { isSelf: false, authorKind,
      content: 'Hello\n[[cindy:org-plugin:' + id + ']]' })] }));
    await act(async () => {
      h.scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
      (byId('botGroup.row.org') as any).nativeLayout({ nativeEvent: { layout: { y: 150, height: 140 } } });
      (byId('botGroup.original.org') as any).nativeLayout({ nativeEvent: { layout: { y: 0, height: 120 } } });
      h.scroll.onScroll({ nativeEvent: { contentOffset: { y: 0 }, contentSize: { height: 900 }, layoutMeasurement: { height: 500 } } });
    });
    expect(read).toHaveBeenCalledWith([id], h.apiFetch, 'organization');
    expect(byId('botGroup.pluginCard')?.textContent).toContain('Team calendar');
    await click('botGroup.pluginCard');
    expect(h.push).toHaveBeenCalledWith({ pathname: '/plugins', params: { sharedOrganizationPlugin: id } });
    read.mockRejectedValueOnce(Error('NETWORK_ERROR'));
    await act(async () => { h.appStateListeners.forEach(listener => listener('active')); });
    expect(byId('botGroup.pluginDenied')).toBeNull();
    await click('botGroup.pluginRetry');
    expect(byId('botGroup.pluginCard')?.textContent).toContain('Team calendar');
    read.mockRejectedValue(Error('NOT_FOUND'));
    await act(async () => { h.appStateListeners.forEach(listener => listener('active')); });
    expect(byId('botGroup.pluginDenied')).not.toBeNull();
    expect(node.textContent).not.toContain('Team calendar');
    expect(node.textContent).not.toContain('Book a room');
    expect(publicRead).not.toHaveBeenCalled();
    expect(h.linkingOpenURL).not.toHaveBeenCalled();
  });

  it('sends only an organization reference and never creates a public share for it', async () => {
    const api = await import('@/plugins/groupPluginShare');
    const id = 'c' + '1'.repeat(24);
    const plugin = { id, scope: 'organization', name: 'Team calendar', currentRelease: { icon: null } } as any;
    const query = vi.spyOn(api, 'groupPluginPage').mockResolvedValue({ items: [plugin], nextCursor: null });
    const read = vi.spyOn(api, 'readOrganizationGroupPlugin').mockResolvedValue(plugin);
    const readLink = vi.spyOn(api, 'readGroupPluginPreview');
    onTestFinished(() => { query.mockRestore(); read.mockRestore(); readLink.mockRestore(); });
    await render(group({ openPlan: null, supportsPluginCards: true }));
    await click('botGroup.composer.more');
    vi.useFakeTimers();
    try {
      await click('botGroup.contextSheetPluginRow');
      await click('botGroup.pluginScope.organization');
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    } finally { vi.useRealTimers(); }
    expect(query).toHaveBeenLastCalledWith('', null, 'organization', expect.any(Function));
    const item = [...node.querySelectorAll('button')].find(button => button.textContent === plugin.name);
    await act(async () => item!.click());
    await click('botGroup.composer.send');
    expect(read).toHaveBeenCalledWith(id, expect.any(Function));
    expect(h.chat.act).toHaveBeenCalledWith('send', expect.objectContaining({ text: '', pluginCard: expect.objectContaining({ data: { pluginId: id, scope: 'organization' } }) }));
    expect(readLink).not.toHaveBeenCalled();
  });

  it('reuses a failed plugin send only while the selected card stays identical', async () => {
    const api = await import('@/plugins/groupPluginShare');
    const id = 'c' + '1'.repeat(24);
    const query = vi.spyOn(api, 'groupPluginPage');
    onTestFinished(() => query.mockRestore());
    await render(group({ openPlan: null }), 'ready', undefined, '');
    const choose = async (name: string) => {
      query.mockResolvedValue({ items: [{ id, name, currentRelease: { icon: null } } as any], nextCursor: null });
      await click('botGroup.composer.more');
      vi.useFakeTimers();
      try {
        await click('botGroup.contextSheetPluginRow');
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      } finally { vi.useRealTimers(); }
      const item = [...node.querySelectorAll('button')].find(button => button.textContent === name);
      await act(async () => item!.click());
    };
    await choose('Calendar');
    h.chat.act.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({ clientId: 'uuid-1' }));
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({ clientId: 'uuid-1' }));
    await click('botGroup.pluginDraft');
    await choose('Team calendar');
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenCalledTimes(3);
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({
      clientId: 'uuid-2', pluginCard: expect.objectContaining({ fallback: expect.stringContaining('Team calendar') }),
    }));
  });

  it('shares a public plugin without attachments and never opens the plugin picker in a direct chat', async () => {
    const api = await import('@/plugins/groupPluginShare');
    const pluginId = 'c' + '1'.repeat(24);
    const query = vi.spyOn(api, 'groupPluginPage').mockResolvedValue({
      items: [{ id: pluginId, name: 'GitHub', currentRelease: { icon: null } } as any], nextCursor: null,
    });
    const readLink = vi.spyOn(api, 'readGroupPluginPreview');
    onTestFinished(() => { query.mockRestore(); readLink.mockRestore(); });
    await render(group({ openPlan: null }), 'ready', undefined, '');
    await click('botGroup.composer.more');
    vi.useFakeTimers();
    try {
      await click('botGroup.contextSheetPluginRow');
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    } finally { vi.useRealTimers(); }
    const item = [...node.querySelectorAll('button')].find(button => button.textContent === 'GitHub');
    expect(item).toBeTruthy();
    await act(async () => item!.click());
    expect(byId('botGroup.pluginDraft')).not.toBeNull();
    expect(readLink).not.toHaveBeenCalled();
    await click('botGroup.composer.send');
    expect(readLink).not.toHaveBeenCalled();
    expect(h.chat.act).toHaveBeenCalledWith('send', expect.objectContaining({
      text: '', pluginCard: expect.objectContaining({ data: { pluginId, scope: 'public' }, namespace: 'cindy.plugin' }),
    }));
    expect(byId('botGroup.pluginDraft')).toBeNull();
    await render(group({ openPlan: null, conversationKind: 'direct', supportsAttachments: true }));
    await click('botGroup.composer.more');
    expect(byId('botGroup.contextSheetPluginRow')).toBeNull();
  });

  it('opens the 1:1 attachment panel with 安排分工 next to it, and keeps the plan condition', async () => {
    await render(group({ openPlan: null, supportsAttachments: true }));
    expect(byId('botGroup.composer.menu')).toBeNull();
    await click('botGroup.composer.more');
    expect(byId('botGroup.contextSheet')?.getAttribute('aria-label')).toBe('groupChat.composer.more');
    for (const row of ['botGroup.contextSheetPhotos', 'botGroup.contextSheetPhotoRow', 'botGroup.contextSheetCameraRow', 'botGroup.contextSheetFileRow']) {
      expect(byId(row)).not.toBeNull();
    }
    expect(node.textContent).toContain('session.common.photosAndVideos');
    await click('botGroup.contextSheetPhotoRow');
    expect(h.local.addImages).toHaveBeenLastCalledWith('library');
    await click('botGroup.contextSheetCameraRow');
    expect(h.local.addImages).toHaveBeenLastCalledWith('camera');
    await click('botGroup.contextSheetFileRow');
    expect(h.local.addDocument).toHaveBeenCalled();
    expect(byId('botGroup.contextSheetDivisionRow')).toBeNull();
    await click('botGroup.contextSheetPhotos');
    expect(h.local.enqueueUploads).toHaveBeenCalledWith([expect.objectContaining({ kind: 'image', uri: 'ph://asset-1', sourceId: 'asset-1' })], expect.anything());
    const running = group({ supportsAttachments: true,
      openPlan: { id: 'p1', status: 'running', currentStep: 0, stepCount: 2, currentBotName: '咪咪', currentStepStatus: 'running' } });
    running.plans[0] = { ...running.plans[0]!, status: 'running', currentStep: 0 };
    await render(running);
    await click('botGroup.composer.more');
    expect(byId('botGroup.contextSheetDivisionRow')).toBeNull();
  });

  it.each([false, true])('shows a picked photo as pending, then sends the upload with the text (topic=%s)', async topic => {
    vi.useFakeTimers();
    h.chat.server = topic;
    h.local.addImages.mockImplementation(async () => {
      h.local.setPending([{ localId: 'l1', kind: 'image', previewUri: 'file:///tmp/a.jpg', name: 'a.jpg', size: 10 }]);
      h.local.options.onPicked();
    });
    await render(group({ openPlan: null, supportsAttachments: true }), 'ready', topic ? 'm1' : undefined, topic ? '' : 'mac');
    await focusComposer();
    await click('botGroup.composer.more');
    await click('botGroup.contextSheetPhotoRow');
    expect(h.local.addImages).toHaveBeenLastCalledWith('library');
    expect(byId('botGroup.contextSheet')).toBeNull();
    await act(async () => { await vi.advanceTimersToNextFrame(); });
    await act(async () => h.row.onBlur());
    expect(byId('botGroup.attachmentTray')).toBeNull();
    expect(byId('botGroup.attachmentCollapsedBadge')?.textContent).toBe('1');
    h.inputFocus.mockClear();
    await click('botGroup.attachmentCollapsedBadge');
    await act(async () => { await vi.advanceTimersToNextFrame(); });
    expect(h.inputFocus).toHaveBeenCalledOnce();
    await focusComposer();
    expect(byId('composer-row')?.getAttribute('data-card')).toBe('true');
    expect(byId('tray.pending.l1')?.textContent).toBe('a.jpg');
    const photo = uploaded('att-1', 'a.jpg');
    let finishPendingUpload!: () => void;
    h.local.wait.mockImplementationOnce(() => new Promise<{ failedCount: number }>((resolve) => {
      finishPendingUpload = () => {
        void finishUpload(photo).then(() => resolve({ failedCount: 0 }));
      };
    }));
    await act(async () => { h.row.onChangeText('看看这张'); });
    h.inputBlur.mockClear();
    h.keyboardDismiss.mockClear();
    let sendPromise!: Promise<void>;
    await act(async () => {
      sendPromise = Promise.resolve((byId('botGroup.composer.send') as HTMLButtonElement).click());
    });
    expect(h.inputBlur).toHaveBeenCalled();
    expect(h.keyboardDismiss).toHaveBeenCalled();
    expect(byId('composer-row')?.getAttribute('data-card')).toBe('true');
    expect(byId('tray.pending.l1')?.textContent).toBe('a.jpg');
    await act(async () => { finishPendingUpload(); await sendPromise; });
    expect(h.chat.act).toHaveBeenLastCalledWith('send', {
      text: '看看这张', mentions: { all: false, botIds: [] }, clientId: 'uuid-1', attachments: [photo],
    });
    expect(byId('botGroup.attachmentTray')).toBeNull();
    expect(byId('composer-row')?.getAttribute('data-card')).toBe('false');
    expect(h.local.release).toHaveBeenCalledWith(['att-1']);
    expect(h.discarded).toEqual([]);
  });

  it.each([false, true])('sends attachments without text and keeps them when the send fails (topic=%s)', async topic => {
    h.chat.server = topic;
    await render(group({ openPlan: null, supportsAttachments: true, round: { status: 'running', speakers: [], canContinue: false } }), 'ready', topic ? 'm1' : undefined, topic ? '' : 'mac');
    await focusComposer();
    if (topic) await click('botGroup.thread.alsoSend');
    const file = uploaded('att-2', 'spec.pdf', 'pdf');
    await finishUpload(file);
    await focusComposer();
    expect(byId('tray.attachment.att-2')).not.toBeNull();
    expect(byId('botGroup.composer.stop')).toBeNull();
    h.inputBlur.mockClear();
    h.keyboardDismiss.mockClear();
    h.chat.act.mockRejectedValueOnce(new Error('[NOT_CONNECTED] offline'));
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({ text: '', clientId: 'uuid-1', attachments: [file] }));
    expect(h.chat.act.mock.calls.at(-1)?.[1].alsoSendToMain).toBe(topic ? true : undefined);
    expect(h.alert.mock.lastCall?.slice(0, 1)).toEqual(['groupChat.composer.sendFailed']);
    expect(h.inputBlur).toHaveBeenCalled();
    expect(h.keyboardDismiss).toHaveBeenCalled();
    expect(byId('botGroup.attachmentTray')).toBeNull();
    expect(byId('botGroup.attachmentCollapsedBadge')?.textContent).toBe('1');
    await focusComposer();
    expect(byId('tray.attachment.att-2')).not.toBeNull();
    await act(async () => h.row.onBlur());
    expect(byId('botGroup.attachmentTray')).toBeNull();
    expect(byId('botGroup.attachmentCollapsedBadge')?.textContent).toBe('1');
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({ clientId: 'uuid-1', attachments: [file] }));
    expect(byId('tray.attachment.att-2')).toBeNull();
    expect(byId('botGroup.attachmentCollapsedBadge')).toBeNull();
  });

  it.each([false, true])('does not send while an upload failed, and reclaims a removed upload (topic=%s)', async topic => {
    h.chat.server = topic;
    await render(group({ openPlan: null, supportsAttachments: true }), 'ready', topic ? 'm1' : undefined, topic ? '' : 'mac');
    const photo = uploaded('att-3', 'b.jpg');
    await finishUpload(photo);
    await focusComposer();
    await act(async () => { h.row.onChangeText('配图'); });
    h.local.wait.mockResolvedValueOnce({ failedCount: 1 });
    await click('botGroup.composer.send');
    expect(h.chat.act).not.toHaveBeenCalled();
    expect(h.row.value).toBe('配图');
    expect(h.keyboardDismiss).toHaveBeenCalled();
    expect(byId('botGroup.attachmentCollapsedBadge')?.textContent).toBe('1');
    await focusComposer();
    await click('tray.attachment.att-3');
    expect(h.discarded).toEqual([photo]);
    expect(byId('botGroup.attachmentTray')).toBeNull();
  });

  it('does not carry topic attachments or draft into another topic or the main group', async () => {
    h.chat.server = true;
    const data = group({ supportsAttachments: true });
    await render(data, 'ready', 'm1', '');
    await focusComposer();
    await finishUpload(uploaded('topic-photo', 'photo.jpg'));
    await act(async () => h.row.onChangeText('Only for the first topic'));
    await click('botGroup.thread.alsoSend');
    await render(data, 'ready', 'm2', '');
    expect(byId('botGroup.attachmentTray')).toBeNull();
    expect(h.row.value).toBe('');
    expect(byId('botGroup.composer.send')?.disabled).toBe(true);
    await render(data, 'ready', undefined, '');
    expect(byId('botGroup.attachmentTray')).toBeNull();
    expect(h.chat.act).not.toHaveBeenCalled();
  });

  it('asks before leaving while a send waits on an upload, and sends nothing once left', async () => {
    await render(group({ openPlan: null, supportsAttachments: true }));
    await focusComposer();
    await act(async () => { h.row.onChangeText('配图'); });
    let settle!: (result: { failedCount: number; abandoned: boolean }) => void;
    h.local.wait.mockImplementationOnce(() => new Promise((resolve) => { settle = resolve; }));
    await click('botGroup.composer.send');
    expect(h.leaveGuard.at(-1)).toBe(true);
    await act(async () => settle({ failedCount: 0, abandoned: true }));
    expect(h.chat.act).not.toHaveBeenCalled();
    expect(h.leaveGuard.at(-1)).toBe(false);
  });

  it('holds the send for an open leave dialog, then sends or drops it by the answer', async () => {
    await render(group({ openPlan: null, supportsAttachments: true }));
    await focusComposer();
    await act(async () => { h.row.onChangeText('配图'); });
    let answer!: (discard: boolean) => void;
    h.leaveDecision = () => new Promise((resolve) => { answer = resolve; });
    await click('botGroup.composer.send');
    expect(h.chat.act).not.toHaveBeenCalled();
    await act(async () => answer(false));
    expect(h.chat.act).toHaveBeenCalledTimes(1);

    h.chat.act.mockClear();
    await act(async () => { h.row.onChangeText('再来一条'); });
    await click('botGroup.composer.send');
    await act(async () => answer(true));
    expect(h.chat.act).not.toHaveBeenCalled();
  });

  it('reclaims unsent uploads when the chat closes', async () => {
    await render(group({ openPlan: null, supportsAttachments: true }));
    const photo = uploaded('att-4', 'c.jpg');
    await finishUpload(photo);
    await act(async () => root.unmount());
    expect(h.discarded).toEqual([photo]);
    root = createRoot(node);
  });

  it('shows attached pictures and files in the timeline without an empty bubble', async () => {
    const data = group();
    data.messages = [
      message('a1', 1, { authorKind: 'user', content: '', attachments: [
        { id: 'x1', name: 'shot.png', category: 'image', mimeType: 'image/png', size: 5, url: 'cindy-media://blobs/abc.png', path: null },
        { id: 'x2', name: 'brief.pdf', category: 'pdf', mimeType: 'application/pdf', size: 9, url: null, path: null },
      ] }),
      message('a2', 2, { authorKind: 'user', content: '文字和图', attachments: [
        { id: 'x3', name: 'more.jpg', category: 'image', mimeType: 'image/jpeg', size: 5, url: 'cindy-media://blobs/def.jpg', path: null },
      ] }),
    ];
    await render(data);
    const users = all('botGroup.message.user');
    expect(users).toHaveLength(2);
    expect(users[0]!.querySelector('[data-testid="botGroup.message.userBubble"]')).toBeNull();
    expect(users[1]!.querySelector('[data-testid="botGroup.message.userBubble"]')?.textContent).toBe('文字和图');
    const strip = users[0]!.querySelector('[data-testid="attachmentStrip"]')!;
    expect(strip.getAttribute('data-align')).toBe('right');
    const image = strip.querySelector('[data-testid="attachment.image"]') as HTMLButtonElement;
    expect(image.getAttribute('data-uri')).toBe('cindy-media://blobs/abc.png');
    await act(async () => { image.click(); });
    expect(byId('lightbox')?.getAttribute('data-url')).toBe('cindy-media://blobs/abc.png');
    expect(byId('lightbox')?.getAttribute('data-count')).toBe('1');
    const strips = [...users[0]!.querySelectorAll('[data-testid="attachmentStrip"]')];
    expect(strips).toHaveLength(2);
    expect(strips[0]).toBe(strip);
    const file = strips[1]!.querySelector('[data-testid="attachment.file"]') as HTMLButtonElement;
    expect(file.textContent).toBe('brief.pdf');
    await act(async () => { file.click(); });
    expect(h.alert.mock.lastCall?.slice(0, 2)).toEqual(['brief.pdf', 'groupChat.files.onComputer']);
  });
});

describe('group settings', () => {
  async function openSettings(data = group()) {
    await render(data);
    await click('botGroup.settingsButton');
    expect(byId('botGroup.settings')).not.toBeNull();
  }

  it.each([['ios', 'active'], ['android', 'active'], ['ios', 'iOS confirms foreground']])(
    'acknowledges visible personal mentions while preserving the draft and keeps offscreen or covered mentions unread (%s, %s)', async (platform, state) => {
    vi.useFakeTimers();
    h.platform.OS = platform;
    if (state !== 'active') {
      h.appState = 'background';
      expect(await reconcileForegroundStateFromNative('device-link-init', { force: true })).toBe(true);
    }
    h.chat.server = true; h.chat.verified = true;
    const room = 'personal-mention-draft-' + platform + (state === 'active' ? '' : '-reconciled');
    const first = message('qa-first-' + platform, 1, { authorName: 'Nana', authorBotId: 'nana', authorKind: 'user', isSelf: false, content: '@我 第一条' });
    const second = message('qa-second-' + platform, 2, { ...first, id: 'qa-second-' + platform, sequence: 2, createdAt: 2000, content: '@我 第二条' });
    let unread = [second, first].map(item => ({ messageId: item.id, sequence: String(item.sequence), authorName: 'Nana', text: item.content }));
    const readBatches: string[][] = [];
    h.chat.act.mockImplementation(async (_action: string, input?: { readIds?: string[] }) => {
      if (input?.readIds) {
        readBatches.push(input.readIds);
        unread = unread.filter(mention => !input.readIds!.includes(mention.messageId));
      }
      return { result: { mentions: unread, hasMore: false } };
    });
    const data = group({ id: room, serverBacked: true, supportsPersonalMask: true, messages: [first, second], hasMoreBefore: false, openPlan: null, plans: [] });
    await render(data, 'ready', undefined, 'mac', room);
    await act(async () => { h.row.onFocus(); h.row.onChangeText('还没有发送的草稿'); });
    const layout = (id: string, y: number) => {
      (byId('botGroup.row.' + id) as any).nativeLayout({ nativeEvent: { layout: { y, height: 100 } } });
      (byId('botGroup.original.' + id) as any).nativeLayout({ nativeEvent: { layout: { y: 10, height: 60 } } });
    };
    await act(async () => {
      h.scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
      layout(first.id, 150);
      layout(second.id, 900);
      h.scroll.onScroll({ nativeEvent: { contentOffset: { y: 0 }, contentSize: { height: 1100 }, layoutMeasurement: { height: 500 } } });
    });
    await click('botGroup.mentionsButton');
    expect(byId('botGroup.mention.' + first.id)).not.toBeNull();
    expect(byId('botGroup.mention.' + second.id)).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(900); });
    expect(readBatches).toEqual([]);
    await click('botGroup.mask.catchup.close');
    await click('botGroup.mentionsDismiss');
    expect(byId('botGroup.mentionHint')).toBeNull();
    expect(byId('botGroup.mentionsUnreadDot')).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    await render({ ...data, messages: [...data.messages], updatedAt: data.updatedAt + 1 }, 'ready', undefined, 'mac', room);
    await act(async () => { await vi.advanceTimersByTimeAsync(299); });
    expect(readBatches).toEqual([]);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(readBatches).toEqual([[first.id]]);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    await render({ ...data, messages: [...data.messages], updatedAt: data.updatedAt + 2 }, 'ready', undefined, 'mac', room);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(readBatches).toEqual([[first.id]]);
    expect(h.row.value).toBe('还没有发送的草稿');
    await click('botGroup.mentionsButton');
    expect(byId('botGroup.mention.' + first.id)).toBeNull();
    expect(byId('botGroup.mention.' + second.id)).not.toBeNull();
    await click('botGroup.mask.catchup.close');
    await act(async () => { h.scroll.onScroll({ nativeEvent: {
      contentOffset: { y: 750 }, contentSize: { height: 1100 }, layoutMeasurement: { height: 500 },
    } }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    expect(readBatches).toEqual([[first.id], [second.id]]);
    expect(byId('botGroup.mentionsUnreadDot')).toBeNull();
  });

  it.each([
    ['ios', 'avatar'],
    ['android', 'avatar'],
    ['ios', 'suggestion'],
    ['android', 'suggestion'],
  ] as const)('acknowledges a visible mention while a %s composer inserts a mention from the %s without disturbing the draft', async (platform, source) => {
    vi.useFakeTimers();
    h.platform.OS = platform;
    h.chat.server = true; h.chat.verified = true;
    const room = `personal-mention-draft-${source}-${platform}`;
    const item = message('avatar-draft-mention', 1, { authorName: '咪咪', authorBotId: 'mimi', content: '@我 请确认' });
    h.nativeMentionLayout = { id: item.id, contentY: 260, height: 60, viewportY: 100, viewportHeight: 500, offset: 0, contentLength: 900 };
    const readIds: string[] = [];
    h.chat.act.mockImplementation(async (_action: string, input?: { readIds?: string[] }) => {
      if (input?.readIds) readIds.push(...input.readIds);
      return { result: { mentions: readIds.length ? [] : [{ messageId: item.id, sequence: '1', authorName: '咪咪', text: item.content }], hasMore: false } };
    });
    const data = group({ id: room, serverBacked: true, supportsPersonalMask: true, messages: [item], hasMoreBefore: false, openPlan: null, plans: [] });
    await render(data, 'ready', undefined, 'mac', room);
    const draft = source === 'suggestion' ? '原草稿 @咪' : '原草稿';
    const advance = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await act(async () => {
      h.inputFocused = true; h.keyboardVisible = true;
      h.row.onFocus(); h.row.onChangeText(draft);
      h.row.onSelectionChange({ nativeEvent: { selection: { start: draft.length, end: draft.length } } });
      h.scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
      (byId('botGroup.row.' + item.id) as any).nativeLayout({ nativeEvent: { layout: { y: 260, height: 80 } } });
      (byId('botGroup.original.' + item.id) as any).nativeLayout({ nativeEvent: { layout: { y: 0, height: 60 } } });
      h.scroll.onScroll({ nativeEvent: { contentOffset: { y: 0 }, contentSize: { height: 1100 }, layoutMeasurement: { height: 500 } } });
    });
    await click('botGroup.mentions');
    await act(async () => { await vi.advanceTimersToNextFrame(); });
    expect(byId('botGroup.highlight.' + item.id)).not.toBeNull();
    await advance(500);
    expect(readIds).toEqual([]);
    if (source === 'suggestion') await click('botGroup.mention.mimi');
    else await act(async () => holdAvatar('mimi'));
    expect(h.row.value).toBe('原草稿 @咪咪 ');
    expect(h.inputFocus).toHaveBeenCalledTimes(1);
    expect(h.inputBlur).not.toHaveBeenCalled();
    await advance(299);
    expect(readIds).toEqual([]);
    await advance(1);
    expect(readIds).toEqual([item.id]);
    expect(byId('botGroup.mentionsUnreadDot')).toBeNull();
  });

  it.each(['ios', 'android'])('acknowledges a visible mention while the focused %s composer removes a draft quote', async platform => {
    vi.useFakeTimers();
    h.platform.OS = platform;
    h.chat.server = true; h.chat.verified = true;
    const room = 'personal-mention-quote-draft-' + platform;
    const item = message('quote-draft-mention', 1, { authorKind: 'user', authorName: 'Nana', isSelf: false, content: '@我 请确认' });
    h.nativeMentionLayout = { id: item.id, contentY: 260, height: 60, viewportY: 100, viewportHeight: 500, offset: 0, contentLength: 900 };
    const readIds: string[] = [];
    h.chat.act.mockImplementation(async (_action: string, input?: { readIds?: string[] }) => {
      if (input?.readIds) readIds.push(...input.readIds);
      return { result: { mentions: readIds.length ? [] : [{ messageId: item.id, sequence: '1', authorName: 'Nana', text: item.content }], hasMore: false } };
    });
    await render(group({ id: room, serverBacked: true, supportsPersonalMask: true, messages: [item], hasMoreBefore: false, openPlan: null, plans: [] }), 'ready', undefined, 'mac', room);
    await openTopicMenu(item.id);
    await click(`botGroup.thread.context.${item.id}.action.quote`);
    expect(byId('botGroup.cancelReply')).not.toBeNull();
    const advance = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await advance(800);
    await act(async () => {
      h.inputFocused = true; h.keyboardVisible = true;
      h.row.onFocus(); h.row.onChangeText('保留未发送的文字');
      h.scrolls['botGroup.timeline'].onLayout({ nativeEvent: { layout: { height: 500 } } });
      (byId('botGroup.row.' + item.id) as any).nativeLayout({ nativeEvent: { layout: { y: 260, height: 80 } } });
      (byId('botGroup.original.' + item.id) as any).nativeLayout({ nativeEvent: { layout: { y: 0, height: 60 } } });
      h.scrolls['botGroup.timeline'].onScroll({ nativeEvent: { contentOffset: { y: 0 }, contentSize: { height: 900 }, layoutMeasurement: { height: 500 } } });
    });
    await click('botGroup.mentions');
    await act(async () => { await vi.advanceTimersToNextFrame(); });
    expect(byId('botGroup.highlight.' + item.id)).not.toBeNull();
    await advance(500);
    expect(readIds).toEqual([]);
    await click('botGroup.cancelReply');
    expect(byId('botGroup.cancelReply')).toBeNull();
    expect(h.row.value).toBe('保留未发送的文字');
    expect(h.inputBlur).not.toHaveBeenCalled();
    await advance(299);
    expect(readIds).toEqual([]);
    await advance(1);
    expect(readIds).toEqual([item.id]);
    expect(byId('botGroup.mentionsUnreadDot')).toBeNull();
  });

  it.each([
    ['ios', 'draft'],
    ['android', 'draft'],
    ['android', 'brief native overlay'],
  ] as const)('reveals a loaded mention and resumes automatic reading without extra timeline taps (%s, %s)', async (platform, pause) => {
    vi.useFakeTimers();
    h.platform.OS = platform;
    h.chat.server = true; h.chat.verified = true;
    const room = `personal-mention-late-${platform}-${pause}`;
    const original = message('older-original', 1, { authorKind: 'user', isSelf: false, content: '@我 旧消息' });
    const later = message('later-original', 2, { authorKind: 'user', isSelf: false, content: '@我 新消息' });
    const asMention = (item: typeof original) => ({ messageId: item.id, sequence: String(item.sequence), authorName: 'Nana', text: item.content });
    let unread = [asMention(original)];
    const receipts: string[] = [];
    h.chat.act.mockImplementation(async (_action: string, input?: { readIds?: string[] }) => {
      if (input?.readIds) {
        receipts.push(...input.readIds);
        unread = unread.filter(item => !input.readIds!.includes(item.messageId));
      }
      return { result: { mentions: unread, hasMore: false } };
    });
    let finishLoading!: () => void;
    h.chat.loadOlder = vi.fn(() => new Promise<void>(resolve => { finishLoading = resolve; }));
    h.nativeMentionLayout = { id: original.id, contentY: 140, height: 60, viewportY: 100, viewportHeight: 400, offset: 0, contentLength: 800 };
    const data = group({ id: room, serverBacked: true, supportsPersonalMask: true, messages: [],
      hasMoreBefore: true, plans: [], openPlan: null });
    await render(data, 'ready', undefined, 'mac', room);
    await click('botGroup.mentionsButton');
    await click('botGroup.mention.' + original.id);
    expect(h.chat.loadOlder).toHaveBeenCalledOnce();
    await act(async () => {
      if (pause === 'draft') { h.row.onFocus(); h.row.onChangeText('新草稿'); }
      else presentNativeActionMenu(dismiss => dismiss());
    });
    unread = [asMention(later), ...unread];
    await render({ ...data, messages: [original, later], hasMoreBefore: false, updatedAt: data.updatedAt + 1 }, 'ready', undefined, 'mac', room);
    await act(async () => {
      h.scroll.onLayout({ nativeEvent: { layout: { height: 400 } } });
      h.scroll.onScroll({ nativeEvent: { contentOffset: { y: 0 }, contentSize: { height: 800 }, layoutMeasurement: { height: 400 } } });
      finishLoading();
    });
    await act(async () => {
      for (const [item, y] of [[original, 140], [later, 240]] as const) {
        (byId('botGroup.row.' + item.id) as any).nativeLayout({ nativeEvent: { layout: { y, height: 80 } } });
        (byId('botGroup.original.' + item.id) as any).nativeLayout({ nativeEvent: { layout: { y: 0, height: 60 } } });
      }
    });
    await act(async () => { await vi.advanceTimersToNextFrame(); });
    expect(byId('botGroup.highlight.' + original.id)).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(799); });
    expect(receipts).toEqual([]);
    if (pause === 'draft') expect(h.row.value).toBe('新草稿');
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(receipts.sort()).toEqual([original.id, later.id].sort());
    expect(byId('botGroup.mentionsUnreadDot')).toBeNull();
  });

  it('keeps paging past five history pages to locate an older unread personal mention', async () => {
    vi.useFakeTimers();
    h.platform.OS = 'ios';
    h.chat.server = true; h.chat.verified = true;
    const room = 'personal-mention-deep-history';
    const original = message('deep-original', 1, { authorKind: 'user', isSelf: false, content: '@我 很早的提及' });
    const latest = message('latest-msg', 700, { authorKind: 'user', isSelf: false, content: '最新消息' });
    const mention = { messageId: original.id, sequence: String(original.sequence), authorName: 'Nana', text: original.content };
    h.chat.act.mockImplementation(async () => ({ result: { mentions: [mention], hasMore: false } }));
    let current = group({ id: room, serverBacked: true, supportsPersonalMask: true, messages: [latest], hasMoreBefore: true, plans: [], openPlan: null });
    let pagesLoaded = 0;
    h.chat.loadOlder = vi.fn(async () => {
      pagesLoaded += 1;
      const older = pagesLoaded === 6
        ? [original]
        : [message(`filler-${pagesLoaded}`, 700 - pagesLoaded * 100, { authorKind: 'user', isSelf: false, content: `历史消息 ${pagesLoaded}` })];
      current = { ...current, messages: [...older, ...current.messages], hasMoreBefore: pagesLoaded < 6, updatedAt: current.updatedAt + 1 };
      h.chat = { pending: [], ...h.chat, state: { kind: 'ready', group: current } };
      root.render(el(testThemeContext.Provider, { value: h.themeMode },
        el(BotGroupChatScreen, { drawerCoveringChat: false, deviceId: 'mac', deviceName: 'Mac', groupId: room, sessionEntry: h.sessionEntry })));
    });
    h.nativeMentionLayout = { id: original.id, contentY: 140, height: 60, viewportY: 100, viewportHeight: 400, offset: 0, contentLength: 800 };
    h.alert.mockClear();
    await render(current, 'ready', undefined, 'mac', room);
    await act(async () => {
      h.scroll.onLayout({ nativeEvent: { layout: { height: 400 } } });
      h.scroll.onScroll({ nativeEvent: { contentOffset: { y: 0 }, contentSize: { height: 800 }, layoutMeasurement: { height: 400 } } });
    });
    await click('botGroup.mentionsButton');
    await click('botGroup.mention.' + original.id);
    for (let step = 0; step < 6; step++) {
      await act(async () => { await Promise.resolve(); });
    }
    expect(h.chat.loadOlder).toHaveBeenCalledTimes(6);
    expect(h.alert).not.toHaveBeenCalled();
    await act(async () => {
      (byId('botGroup.row.' + original.id) as any).nativeLayout({ nativeEvent: { layout: { y: 140, height: 80 } } });
      (byId('botGroup.original.' + original.id) as any).nativeLayout({ nativeEvent: { layout: { y: 0, height: 60 } } });
    });
    await act(async () => { await vi.advanceTimersToNextFrame(); });
    expect(byId('botGroup.highlight.' + original.id)).not.toBeNull();
  });

  it('bounds consecutive stalled mention loads across pushes and resets the count on older history', async () => {
    const mention = { messageId: 'old-mention', sequence: '1', authorName: 'Nana', text: '@我' };
    h.chat.act.mockImplementation(async () => ({ result: { mentions: [mention], hasMore: false } }));
    let finish!: () => void;
    const loadOlder = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    Object.assign(h.chat, { server: true, verified: true, loadingOlder: false, loadOlder });
    let current = group({ id: 'mention-push', serverBacked: true, supportsPersonalMask: true,
      messages: [message('latest', 700, {})], pageOldestSequence: 700, hasMoreBefore: true, plans: [], openPlan: null });
    await render(current, 'ready', undefined, 'mac', current.id);
    await click('botGroup.mentionsButton');
    await click('botGroup.mention.old-mention');
    for (let attempt = 1; attempt <= 10; attempt++) {
      expect(loadOlder).toHaveBeenCalledTimes(attempt);
      current = attempt === 5
        ? { ...current, pageOldestSequence: 600, messages: [message('older', 600, {}), ...current.messages] }
        : { ...current, messages: [...current.messages, message('push-' + attempt, 700 + attempt, {})] };
      await render(current, 'ready', undefined, 'mac', current.id);
      await act(async () => { finish(); });
    }
    expect(loadOlder).toHaveBeenCalledTimes(10);
    expect(h.alert.mock.lastCall?.[0]).toBe('groupChat.quote.unavailable');
  });

  it('waits for an in-flight older load before paging for an unread personal mention', async () => {
    h.platform.OS = 'ios';
    h.chat.server = true; h.chat.verified = true;
    const room = 'personal-mention-inflight';
    const original = message('old-mention', 1, { authorKind: 'user', isSelf: false, content: '@我 等待翻页' });
    const latest = message('latest-msg', 700, { authorKind: 'user', isSelf: false, content: '最新消息' });
    const mention = { messageId: original.id, sequence: '1', authorName: 'Nana', text: original.content };
    h.chat.act.mockImplementation(async () => ({ result: { mentions: [mention], hasMore: false } }));
    const base = group({ id: room, serverBacked: true, supportsPersonalMask: true, messages: [latest], hasMoreBefore: true, plans: [], openPlan: null });
    h.chat.loadingOlder = true;
    h.chat.loadOlder = vi.fn(() => new Promise<void>(() => {}));
    h.alert.mockClear();
    await render(base, 'ready', undefined, 'mac', room);
    await click('botGroup.mentionsButton');
    await click('botGroup.mention.' + original.id);
    expect(h.chat.loadOlder).not.toHaveBeenCalled();
    h.chat.loadingOlder = false;
    await render({ ...base, updatedAt: base.updatedAt + 1 }, 'ready', undefined, 'mac', room);
    expect(h.chat.loadOlder).toHaveBeenCalledTimes(1);
  });

  it('stops a missing mention jump when the latest page is exhausted in a merged unread window', async () => {
    const rows = (start: number, count: number) => Array.from({ length: count }, (_, i) =>
      message('msg' + (start + i), start + i, { serverSequence: String(start + i) }));
    const mention = { messageId: 'gone', sequence: '1', authorName: 'Nana', text: '@我' };
    h.chat.act.mockImplementation(async () => ({ result: { mentions: [mention], hasMore: false } }));
    const loadOlder = vi.fn(() => new Promise<void>(() => {}));
    Object.assign(h.chat, { server: true, verified: true, loadingOlder: true, loadOlder, markRead: vi.fn(),
      threadMeta: { shares: {}, readSeq: '6' },
      loadReadingPage: vi.fn().mockResolvedValue({ messages: rows(7, 50), plans: [], next: '56' }) });
    const base = group({ id: 'merged-mention', serverBacked: true, supportsPersonalMask: true, messages: rows(37, 100), hasMoreBefore: true, pageOldestSequence: 37 });
    await render(base, 'ready', undefined, 'mac', 'merged-mention');
    expect(byId('botGroup.row.msg7')).not.toBeNull();
    expect(byId('botGroup.row.msg136')).not.toBeNull();
    await click('botGroup.mentionsButton');
    await click('botGroup.mention.gone');
    h.chat.loadingOlder = false;
    await render({ ...base, hasMoreBefore: false }, 'ready', undefined, 'mac', 'merged-mention');
    expect(loadOlder).not.toHaveBeenCalled();
    expect(h.alert.mock.lastCall?.[0]).toBe('groupChat.quote.unavailable');
  });

  it('still caps non-mention quote jumps at five history pages', async () => {
    h.platform.OS = 'ios';
    h.chat.server = true; h.chat.verified = true;
    const room = 'quote-jump-five-page-cap';
    const quoteReply = message('quote-reply', 700, {
      authorKind: 'user', isSelf: false, content: '回复旧消息',
      quote: { messageId: 'missing-quote-target', sequence: 1, authorName: 'Nana', authorKind: 'user', excerpt: '很早的引用原文', attachmentCount: 0, attachmentName: null },
    });
    const base = group({ id: room, serverBacked: true, supportsPersonalMask: true, messages: [quoteReply], hasMoreBefore: true, plans: [], openPlan: null });
    h.chat.loadingOlder = false;
    h.chat.loadOlder = vi.fn(async () => {});
    h.alert.mockClear();
    await render(base, 'ready', undefined, 'mac', room);
    await click('botGroup.quote');
    for (let step = 0; step < 6; step++) {
      await act(async () => { await Promise.resolve(); });
    }
    expect(h.chat.loadOlder).toHaveBeenCalledTimes(5);
    expect(h.alert.mock.lastCall?.slice(0, 1)).toEqual(['groupChat.quote.unavailable']);
  });

  it('dismisses a mention sheet when its group loses focus or changes without marking the mention read', async () => {
    h.chat.server = true; h.chat.verified = true;
    const item = message('qa-focus-mention', 1, { authorKind: 'user', isSelf: false, content: '@我 请核对' });
    const mention = { messageId: item.id, sequence: '1', authorName: 'Nana', text: item.content };
    const receipts: string[][] = [];
    h.chat.act.mockImplementation(async (_action: string, input?: { readIds?: string[] }) => {
      if (input?.readIds) receipts.push(input.readIds);
      return { result: { mentions: [mention], hasMore: false } };
    });
    const first = group({ id: 'qa-focus-room', serverBacked: true, supportsPersonalMask: true, messages: [item] });
    await render(first, 'ready', undefined, 'mac', first.id);
    await click('botGroup.mentionsButton');
    expect(byId('botGroup.mention.' + item.id)).not.toBeNull();
    h.focused = false;
    await render(first, 'ready', undefined, 'mac', first.id);
    expect(byId('botGroup.mention.' + item.id)).toBeNull();
    h.focused = true;
    await render(first, 'ready', undefined, 'mac', first.id);
    expect(byId('botGroup.mention.' + item.id)).toBeNull();
    expect(byId('botGroup.mentionsUnreadDot')).not.toBeNull();
    await click('botGroup.mentionsButton');
    expect(byId('botGroup.mention.' + item.id)).not.toBeNull();
    const other = group({ ...first, id: 'qa-focus-other' });
    await render(other, 'ready', undefined, 'mac', other.id);
    expect(byId('botGroup.mention.' + item.id)).toBeNull();
    expect(receipts).toEqual([]);
  });

  it.each([
    ['ios singleton', 'ios', 'hint', 240, 60, 0, 0, false],
    ['inside', 'android', 'list', 600, 60, 500, 500, false],
    ['top clipped', 'android', 'hint', 470, 80, 500, 470, false],
    ['bottom clipped', 'android', 'list', 850, 90, 500, 540, false],
    ['stale native frame after scroll', 'android', 'list', 850, 90, 500, 540, false],
    ['offscreen above', 'android', 'list', 100, 80, 500, 100, true],
    ['mount estimate waits for native frame', 'android', 'list', 100, 80, 500, 100, true],
    ['offscreen below', 'android', 'hint', 1200, 80, 500, 880, true],
    ['oversized covering viewport', 'android', 'list', 400, 600, 500, 500, false],
    ['oversized above', 'android', 'hint', 0, 450, 500, 50, true],
    ['oversized below', 'android', 'list', 1000, 600, 500, 1000, true],
  ] as const)('reveals the actual personal mention from either entrance with minimal scrolling: %s', async (
    label, platform, entrance, contentY, height, initialOffset, expectedOffset, offscreen,
  ) => {
    vi.useFakeTimers();
    h.platform.OS = platform;
    h.chat.server = true; h.chat.verified = true;
    const room = 'personal-mention-reveal-' + label;
    const item = message('qa-single-original', 1, { authorKind: 'user', isSelf: false, authorName: 'Nana', authorBotId: 'nana', content: '@我 原文' });
    h.nativeMentionLayout = { id: item.id, contentY, height, viewportY: 100, viewportHeight: 400, offset: initialOffset, contentLength: label === 'ios singleton' ? 400 : 2400, staleOnScroll: label === 'stale native frame after scroll' };
    if (offscreen) h.rowWindow = [1, 2];
    const estimatedMount = label === 'mount estimate waits for native frame';
    if (estimatedMount) {
      h.omitPinnedCells = true;
      h.scrollToItem.mockImplementationOnce(async () => {
        h.nativeMentionLayout!.staleOffset = initialOffset;
        h.nativeMentionLayout!.offset = expectedOffset;
        h.rowWindow = null;
      });
    }

    const mention = { messageId: item.id, sequence: '1', authorName: 'Nana', text: item.content };
    const receipts: string[][] = [];
    h.chat.act.mockImplementation(async (_action: string, input?: { readIds?: string[] }) => {
      if (input?.readIds) receipts.push(input.readIds);
      return { result: { mentions: receipts.length ? [] : [mention], hasMore: false } };
    });
    const data = group({ id: room, serverBacked: true, supportsPersonalMask: true, messages: [item], hasMoreBefore: false, plans: [], openPlan: null });
    await render(data, 'ready', undefined, 'mac', room);
    const contentLength = h.nativeMentionLayout.contentLength!;
    const scroll = (offset: number) => h.scroll.onScroll({ nativeEvent: {
      contentOffset: { y: offset }, contentSize: { height: contentLength }, layoutMeasurement: { height: 400 },
    } });
    const layout = () => {
      (byId('botGroup.row.' + item.id) as any).nativeLayout({ nativeEvent: { layout: { y: contentY, height: height + 20 } } });
      (byId('botGroup.original.' + item.id) as any).nativeLayout({ nativeEvent: { layout: { y: 0, height } } });
    };
    await act(async () => {
      h.row.onFocus(); h.row.onChangeText('保留草稿');
      h.scroll.onLayout({ nativeEvent: { layout: { height: 400 } } });
      scroll(initialOffset);
      if (!offscreen) layout();
    });
    expect(receipts).toEqual([]);
    expect(byId('botGroup.mentionsUnreadDot')).not.toBeNull();
    const alignItemsAtEnd = h.scroll.alignItemsAtEnd;
    if (offscreen) expect(byId('botGroup.original.' + item.id)).toBeNull();
    h.scrollTo.mockClear(); h.scrollToEnd.mockClear(); h.scrollToItem.mockClear();
    if (entrance === 'list') {
      await click('botGroup.mentionsButton');
      await click('botGroup.mention.' + item.id);
    } else await click('botGroup.mentions');
    expect(receipts).toEqual([]);
    expect(h.scroll.alignItemsAtEnd).toBe(alignItemsAtEnd);
    if (estimatedMount) {
      expect(byId('botGroup.original.' + item.id)).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(181); });
      expect(h.scrollToItem).toHaveBeenCalledTimes(1);
      await render(data, 'ready', undefined, 'mac', room);
    }
    if (offscreen) {
      expect(byId('botGroup.original.' + item.id)).not.toBeNull();
      await act(async () => layout());
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(byId('botGroup.highlight.' + item.id)).not.toBeNull();
    expect(h.scrollTo.mock.calls).toEqual(estimatedMount || initialOffset === expectedOffset ? [] : [[{ y: expectedOffset, animated: false }]]);
    expect(h.scrollToItem).toHaveBeenCalledTimes(estimatedMount ? 1 : 0);
    expect(h.scrollToEnd).not.toHaveBeenCalled();
    await act(async () => scroll(expectedOffset));
    expect(receipts).toEqual([]);
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    expect(receipts).toEqual([[item.id]]);
    expect(byId('botGroup.mentionsUnreadDot')).toBeNull();
    expect(h.row.value).toBe('保留草稿');
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(byId('botGroup.highlight.' + item.id)).toBeNull();
    expect(h.nativeMentionLayout?.offset).toBe(expectedOffset);
    expect(h.scrollTo.mock.calls).toEqual(estimatedMount || initialOffset === expectedOffset ? [] : [[{ y: expectedOffset, animated: false }]]);
    expect(h.scrollToEnd).not.toHaveBeenCalled();
  });

  it('does not acknowledge a selected original when native geometry is unavailable', async () => {
    vi.useFakeTimers();
    h.platform.OS = 'android';
    h.chat.server = true; h.chat.verified = true;
    const room = 'mention-reveal-unavailable';
    const item = message('qa-unavailable-original', 1, { authorKind: 'user', isSelf: false, content: '@我 原文' });
    h.nativeMentionLayout = { id: item.id, contentY: 100, height: 60, viewportY: 100, viewportHeight: 400, offset: 0, invalid: true };
    const mention = { messageId: item.id, sequence: '1', authorName: 'Nana', text: item.content };
    const receipts: string[][] = [];
    h.chat.act.mockImplementation(async (_action: string, input?: { readIds?: string[] }) => {
      if (input?.readIds) receipts.push(input.readIds);
      return { result: { mentions: [mention], hasMore: false } };
    });
    await render(group({ id: room, serverBacked: true, supportsPersonalMask: true, messages: [item] }), 'ready', undefined, 'mac', room);
    await act(async () => {
      h.row.onFocus(); h.row.onChangeText('保留草稿');
      h.scroll.onLayout({ nativeEvent: { layout: { height: 400 } } });
      (byId('botGroup.row.' + item.id) as any).nativeLayout({ nativeEvent: { layout: { y: 100, height: 80 } } });
      (byId('botGroup.original.' + item.id) as any).nativeLayout({ nativeEvent: { layout: { y: 0, height: 60 } } });
      h.scroll.onScroll({ nativeEvent: { contentOffset: { y: 0 }, contentSize: { height: 1000 }, layoutMeasurement: { height: 400 } } });
    });
    await click('botGroup.mentionsButton');
    await click('botGroup.mention.' + item.id);
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(receipts).toEqual([]);
    expect(byId('botGroup.highlight.' + item.id)).toBeNull();
    expect(byId('botGroup.mentionsUnreadDot')).not.toBeNull();
    expect(h.row.value).toBe('保留草稿');
  });

  it('reads the original of an old acknowledged mention by ID from group settings', async () => {
    const data = group({ hasMoreBefore: true, serverBacked: true, supportsPersonalMask: true, supportsPersonalMentionHistory: true });
    h.chat.loadOlder = vi.fn(async () => {});
    data.members[0] = { ...data.members[0], actorId: 'reader', actorKind: 'human', isSelf: true };
    h.chat.act.mockImplementation(async (_action: string, input?: { history?: boolean; originalId?: string }) => ({
      result: input?.originalId === 'seen'
        ? { original: { messageId: 'seen', authorName: 'Nana', text: 'Original was edited', deleted: false } }
        : { hasMore: false, mentions: input?.history ? [
        { messageId: 'seen', sequence: '5', authorName: 'Nana', text: 'Previously acknowledged' },
      ] : [] },
    }));
    await openSettings(data);
    expect(byId('botGroup.mentions')).toBeNull();
    await click('botGroup.settings.mentions');
    expect(node.textContent).toContain('Previously acknowledged');
    await click('botGroup.mention.seen');
    expect(h.chat.act).toHaveBeenCalledWith('mask-mentions', { originalId: 'seen' });
    expect(h.chat.loadOlder).not.toHaveBeenCalled();
    expect(byId('botGroup.mention.original')?.textContent).toContain('Original was edited');
  });

  it('searches original names by pinyin and shows the group nickname in the mobile members tab', async () => {
    const data = group({ serverBacked: true });
    data.members[0] = { ...data.members[0], actorKind: 'human', name: '小周', displayName: '周雨旎', isSelf: true };
    await openSettings(data);
    await click('botGroup.settings.tab.members');
    for (const query of ['ni', 'zhouyuni', 'ZYN', '旎']) {
      await act(async () => h.inputs['botGroup.settings.memberSearch'].onChangeText(query));
      expect(byId(`botGroup.settings.member.${data.members[0].botId}`)?.textContent ?? '', query).toContain('小周');
      expect(byId(`botGroup.settings.member.${data.members[1].botId}`), query).toBeNull();
    }
    await act(async () => h.inputs['botGroup.settings.memberSearch'].onChangeText(''));
    expect(byId(`botGroup.settings.member.${data.members[1].botId}`)).not.toBeNull();
  });

  it.each([true, false])('switches the member’s group assistant computer in settings (direct=%s)', async direct => {
    const data = group({ serverBacked: true, supportsSettingsManagement: true, revision: 5, assistantDeviceId: 'mac',
      assistantComputers: [{ id: 'mac', name: 'Mac' }, { id: 'win', name: 'Windows' }] });
    data.members[0] = { ...data.members[0], actorId: 'human', actorKind: 'human', isSelf: true, role: 'member' };
    h.chat.server = direct;
    const manage = vi.fn(async () => ({ effects: [] }));
    if (direct) h.management = { group: data, editable: false, ready: true, loading: false, reason: 'permission', act: manage, refresh: vi.fn() };
    await openSettings(data);
    await click('botGroup.settings.assistantComputer.action.win');
    expect(direct ? manage : h.chat.act).toHaveBeenCalledWith('assistantDevice', direct ? { deviceId: 'win' } : { expectedRevision: 5, deviceId: 'win' });
  });

  it('saves the inherited notification option once as a personal preference', async () => {
    const data = group({ serverBacked: true, supportsNotificationSettings: true,
      notificationMode: 'mentions', notificationModeInherited: true });
    data.members[0] = { ...data.members[0], actorId: 'human', actorKind: 'human', isSelf: true, role: 'member' };
    await openSettings(data);
    const option = 'botGroup.settings.notifications.action.mentions';
    expect(byId(option)?.getAttribute('data-state')).toBeNull();
    await click(option);
    expect(h.chat.act).toHaveBeenCalledExactlyOnceWith('notifications', { mode: 'mentions' });
    await render({ ...data, notificationModeInherited: false });
    expect(byId(option)?.getAttribute('data-state')).toBe('on');
    await click(option);
    expect(h.chat.act).toHaveBeenCalledTimes(1);
  });

  it('explains the guest task messaging restriction before granting tools from chat', async () => {
    h.translate = (key, options) => i18n.t(key, { ...options, lng: 'en' });
    const data = group({ serverBacked: true, supportsSettingsManagement: true, supportsOwnBotRemoval: true, revision: 5 });
    data.members[0] = { ...data.members[0], actorId: 'human', actorKind: 'human', isSelf: true, isOwned: true, role: 'member' };
    data.members[1] = { ...data.members[1], actorId: 'bot', actorKind: 'bot', isOwned: true, guestAccess: 'chat', accessRevision: 1 };
    h.chat.server = true;
    const manage = vi.fn(async () => ({ effects: [] }));
    h.management = { group: data, editable: false, ready: true, loading: false, reason: 'permission', act: manage, refresh: vi.fn() };
    await openSettings(data);
    await click('botGroup.settings.teammate.abu');
    h.confirm.mockResolvedValueOnce(false);
    await click('botGroup.settings.access.tools');
    const restriction = 'When other members ask, the buddy cannot send messages to other sessions';
    expect(h.confirm).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining(restriction) }));
    expect(manage).not.toHaveBeenCalled();
    expect(i18n.t('groupChat.mask.access.toolsHint', { lng: 'en' })).toContain(restriction);
  });

  it('explains the guest task messaging restriction in the member list and tools editor', async () => {
    h.translate = (key, options) => i18n.t(key, { ...options, lng: 'en' });
    const data = group({ serverBacked: true, supportsSettingsManagement: true, supportsOwnBotRemoval: true, revision: 5 });
    data.members[0] = { ...data.members[0], actorId: 'human', actorKind: 'human', isSelf: true, isOwned: true, role: 'member' };
    data.members[1] = { ...data.members[1], actorId: 'bot', actorKind: 'bot', isOwned: true, guestAccess: 'tools', accessRevision: 1 };
    data.members[2] = { ...data.members[2], actorId: 'foreign', actorKind: 'bot', isOwned: false, guestAccess: 'tools' };
    await openSettings(data);
    const restriction = 'When other members ask, the buddy cannot send messages to other sessions';
    await click('botGroup.settings.tab.members');
    for (const id of ['abu', 'xiaoman']) {
      const row = byId(`botGroup.settings.member.${id}`)!;
      expect(row.textContent).toContain(restriction);
      expect(row.getAttribute('aria-description')).toContain(restriction);
    }
    await click('botGroup.settings.tab.settings');
    await click('botGroup.settings.teammate.abu');
    expect(byId('botGroup.settings.access')?.textContent).toContain(restriction);
  });

  it.each([true, false])('withdraws own companions from their settings page (direct=%s)', async direct => {
    const data = group({ serverBacked: true, supportsSettingsManagement: true, supportsOwnBotRemoval: true, revision: 5 });
    data.members[0] = { ...data.members[0], actorId: 'human', actorKind: 'human', isSelf: true, isOwned: true, role: 'member' };
    data.members[1] = { ...data.members[1], actorId: 'bot', actorKind: 'bot', isOwned: true, role: 'member' };
    data.members[2] = { ...data.members[2], actorId: 'foreign', actorKind: 'bot', isOwned: false, role: 'member' };
    h.chat.server = direct;
    const manage = vi.fn(async () => ({ effects: [] }));
    if (direct) h.management = { group: data, editable: false, ready: true, loading: false, reason: 'permission', act: manage, refresh: vi.fn() };
    await openSettings(data);
    expect(byId('botGroup.settings.teammate.xiaoman')).toBeNull();
    await click('botGroup.settings.teammate.abu');
    h.confirm.mockResolvedValueOnce(false);
    await click('botGroup.settings.removeOwn');
    expect(manage).not.toHaveBeenCalled(); expect(h.chat.act).not.toHaveBeenCalled();
    await click('botGroup.settings.removeOwn');
    expect(direct ? manage : h.chat.act).toHaveBeenCalledWith('remove-member', direct ? { actorId: 'bot' } : { expectedRevision: 5, actorId: 'bot' });
    expect(byId('botGroup.settings.myTeammates')).not.toBeNull();
  });

  it('hides own companion withdrawal on an older host', async () => {
    const data = group({ serverBacked: true, supportsSettingsManagement: true, supportsMemberRemoval: true });
    data.members[0] = { ...data.members[0], actorId: 'human', actorKind: 'human', isSelf: true, isOwned: true, role: 'member' };
    data.members[1] = { ...data.members[1], actorId: 'bot', actorKind: 'bot', isOwned: true, role: 'member' };
    await openSettings(data);
    expect(byId('botGroup.settings.myTeammates')).toBeNull();
    await click('botGroup.settings.tab.members');
    expect(byId('botGroup.settings.memberMenu.abu.action.remove')).toBeNull();
  });

  it.each([true, false])('describes the group Cindy in the member list rather than as a teammate (direct=%s)', async direct => {
    const data = group({ serverBacked: true, supportsSettingsManagement: true, revision: 5 });
    data.members[0] = { ...data.members[0], actorId: 'human', actorKind: 'human', isSelf: true, isOwned: true, role: 'member' };
    data.members[1] = { ...data.members[1], botId: 'cindy', name: 'Cindy', actorId: 'cindy', actorKind: 'bot', assistant: true, isOwned: false, role: 'member', guestAccess: 'none' };
    data.members[2] = { ...data.members[2], botId: 'quinn-cindy', name: 'Cindy (Quinn Example)', actorId: 'quinn-cindy', actorKind: 'bot', isOwned: false, role: 'member', guestAccess: 'none' };
    h.chat.server = direct;
    if (direct) h.management = { group: data, editable: false, ready: true, loading: false, reason: 'permission', act: vi.fn(), refresh: vi.fn() };
    await openSettings(data);
    await click('botGroup.settings.tab.members');
    const cindy = byId('botGroup.settings.member.cindy')!;
    expect(cindy.textContent).toContain('groupChat.groupSettings.assistantHint');
    expect(cindy.getAttribute('aria-label')).toBe('Cindy, groupChat.groupSettings.assistantHint');
    expect(byId('botGroup.settings.member.quinn-cindy')?.getAttribute('aria-label'))
      .toBe('Cindy (Quinn Example), groupChat.groupSettings.teammateTag · groupChat.groupSettings.accessNone');
  });

  it.each([true, false])('renders and exposes guest-qualified inline access hints via accessibilityHint without changing accessibilityLabel or non-personal rows (direct=%s)', async direct => {
    const data = group({ serverBacked: true, supportsSettingsManagement: true, revision: 5 });
    data.members = [
      { botId: 'human', actorId: 'human', actorKind: 'human', name: 'Me', isSelf: true, isOwned: true, role: 'owner', status: 'active', avatar: '', avatarColor: '' },
      { botId: 'cindy', actorId: 'cindy', actorKind: 'bot', assistant: true, name: 'Cindy', isOwned: false, role: 'member', status: 'active', guestAccess: 'none', avatar: '', avatarColor: '' },
      { botId: 'own-none', actorId: 'own-none', actorKind: 'bot', name: 'OwnNone', isOwned: true, role: 'member', status: 'active', guestAccess: 'none', avatar: '', avatarColor: '' },
      { botId: 'own-chat', actorId: 'own-chat', actorKind: 'bot', name: 'OwnChat', isOwned: true, role: 'member', status: 'active', avatar: '', avatarColor: '' },
      { botId: 'own-tools', actorId: 'own-tools', actorKind: 'bot', name: 'OwnTools', isOwned: true, role: 'member', status: 'active', guestAccess: 'tools', avatar: '', avatarColor: '' },
      { botId: 'other-none', actorId: 'other-none', actorKind: 'bot', name: 'OtherNone', isOwned: false, role: 'member', status: 'active', guestAccess: 'none', avatar: '', avatarColor: '' },
      { botId: 'other-chat', actorId: 'other-chat', actorKind: 'bot', name: 'OtherChat', isOwned: false, role: 'member', status: 'active', guestAccess: 'chat', avatar: '', avatarColor: '' },
      { botId: 'other-tools', actorId: 'other-tools', actorKind: 'bot', name: 'OtherTools', isOwned: false, role: 'member', status: 'active', guestAccess: 'tools', avatar: '', avatarColor: '' },
      { botId: 'paused-bot', actorId: 'paused-bot', actorKind: 'bot', name: 'PausedBot', isOwned: true, role: 'member', status: 'paused', guestAccess: 'none', avatar: '', avatarColor: '' },
    ];
    h.chat.server = direct;
    if (direct) h.management = { group: data, editable: false, ready: true, loading: false, reason: 'permission', act: vi.fn(), refresh: vi.fn() };
    await openSettings(data);
    await click('botGroup.settings.tab.members');

    const ownNone = byId('botGroup.settings.member.own-none')!;
    expect(ownNone.textContent).toContain('groupChat.groupSettings.teammateTag · groupChat.groupSettings.accessNone');
    expect(ownNone.textContent).toContain('groupChat.groupSettings.accessNoneHint(name=OwnNone)');
    expect(ownNone.getAttribute('aria-label')).toBe('OwnNone, groupChat.groupSettings.teammateTag · groupChat.groupSettings.accessNone');
    expect(ownNone.getAttribute('aria-description')).toBe('groupChat.groupSettings.accessNoneHint(name=OwnNone)');

    const ownChat = byId('botGroup.settings.member.own-chat')!;
    expect(ownChat.textContent).toContain('groupChat.groupSettings.teammateTag · groupChat.groupSettings.accessChat');
    expect(ownChat.textContent).toContain('groupChat.groupSettings.ownedMemberAccessChatHint(name=OwnChat)');
    expect(ownChat.textContent).not.toContain('groupChat.groupSettings.accessChatHint');
    expect(ownChat.getAttribute('aria-label')).toBe('OwnChat, groupChat.groupSettings.teammateTag · groupChat.groupSettings.accessChat');
    expect(ownChat.getAttribute('aria-description')).toBe('groupChat.groupSettings.ownedMemberAccessChatHint(name=OwnChat)');

    const ownTools = byId('botGroup.settings.member.own-tools')!;
    expect(ownTools.textContent).toContain('groupChat.groupSettings.teammateTag · groupChat.groupSettings.accessTools');
    expect(ownTools.textContent).toContain('groupChat.groupSettings.ownedMemberAccessToolsHint(name=OwnTools)');
    expect(ownTools.textContent).not.toContain('groupChat.groupSettings.accessToolsHint');
    expect(ownTools.getAttribute('aria-label')).toBe('OwnTools, groupChat.groupSettings.teammateTag · groupChat.groupSettings.accessTools');
    expect(ownTools.getAttribute('aria-description')).toBe('groupChat.groupSettings.ownedMemberAccessToolsHint(name=OwnTools)');

    const otherNone = byId('botGroup.settings.member.other-none')!;
    expect(otherNone.textContent).toContain('groupChat.groupSettings.teammateTag · groupChat.groupSettings.accessNone');
    expect(otherNone.textContent).toContain('groupChat.groupSettings.memberAccessNoneHint');
    expect(otherNone.textContent).not.toContain('groupChat.groupSettings.accessNoneHint');
    expect(otherNone.getAttribute('aria-label')).toBe('OtherNone, groupChat.groupSettings.teammateTag · groupChat.groupSettings.accessNone');
    expect(otherNone.getAttribute('aria-description')).toBe('groupChat.groupSettings.memberAccessNoneHint');

    const otherChat = byId('botGroup.settings.member.other-chat')!;
    expect(otherChat.textContent).toContain('groupChat.groupSettings.teammateTag · groupChat.groupSettings.accessChat');
    expect(otherChat.textContent).toContain('groupChat.groupSettings.memberAccessChatHint');
    expect(otherChat.textContent).not.toContain('groupChat.groupSettings.accessChatHint');
    expect(otherChat.getAttribute('aria-description')).toBe('groupChat.groupSettings.memberAccessChatHint');

    const otherTools = byId('botGroup.settings.member.other-tools')!;
    expect(otherTools.textContent).toContain('groupChat.groupSettings.teammateTag · groupChat.groupSettings.accessTools');
    expect(otherTools.textContent).toContain('groupChat.groupSettings.memberAccessToolsHint');
    expect(otherTools.textContent).not.toContain('groupChat.groupSettings.accessToolsHint');
    expect(otherTools.getAttribute('aria-description')).toBe('groupChat.groupSettings.memberAccessToolsHint');

    const cindy = byId('botGroup.settings.member.cindy')!;
    expect(cindy.textContent).toContain('groupChat.groupSettings.assistantHint');
    expect(cindy.textContent).not.toContain('accessNoneHint');
    expect(cindy.textContent).not.toContain('memberAccessNoneHint');
    expect(cindy.getAttribute('aria-description')).toBeNull();

    const paused = byId('botGroup.settings.member.paused-bot')!;
    expect(paused.textContent).toContain('groupChat.groupSettings.teammateTag · groupChat.groupSettings.paused');
    expect(paused.textContent).not.toContain('accessNoneHint');
    expect(paused.textContent).not.toContain('memberAccessNoneHint');
    expect(paused.getAttribute('aria-description')).toBeNull();

    const human = byId('botGroup.settings.member.human')!;
    expect(human.textContent).toContain('groupChat.settings.roles.owner');
    expect(human.textContent).not.toContain('Access');
    expect(human.getAttribute('aria-description')).toBeNull();
  });

  it('orders server group members by role and AI identity in the Mobile Members tab', async () => {
    const data = group({ serverBacked: true, supportsSettingsManagement: true, revision: 5 });
    data.members = [
      { botId: 'h1', actorId: 'h1', actorKind: 'human', name: 'Timon', role: 'member', avatar: '', avatarColor: '', status: 'active' },
      { botId: 'other-bot', actorId: 'other-bot', actorKind: 'bot', name: 'ss5 (whoissp)', isOwned: false, role: 'member', avatar: '', avatarColor: '', status: 'active' },
      { botId: 'admin', actorId: 'admin', actorKind: 'human', name: 'Bryan', role: 'admin', isSelf: true, avatar: '', avatarColor: '', status: 'active' },
      { botId: 'my-bot', actorId: 'my-bot', actorKind: 'bot', name: '小满', isOwned: true, role: 'member', avatar: '', avatarColor: '', status: 'active' },
      { botId: 'cindy', actorId: 'cindy', actorKind: 'bot', assistant: true, name: 'Cindy', isOwned: false, role: 'member', avatar: '', avatarColor: '', status: 'active' },
      { botId: 'owner', actorId: 'owner', actorKind: 'human', name: 'Chris', role: 'owner', avatar: '', avatarColor: '', status: 'active' },
      { botId: 'h2', actorId: 'h2', actorKind: 'human', name: 'BigOrange', role: 'member', avatar: '', avatarColor: '', status: 'active' },
    ];
    await openSettings(data);
    await click('botGroup.settings.tab.members');
    const renderedIds = () => Array.from(byId('botGroup.settings.members')!.querySelectorAll('[data-testid^="botGroup.settings.member."]'))
      .map(el => el.getAttribute('data-testid')!.replace('botGroup.settings.member.', ''));
    const expected = ['owner', 'admin', 'cindy', 'my-bot', 'other-bot', 'h1', 'h2'];
    expect(renderedIds()).toEqual(expected);
    await act(async () => h.inputs['botGroup.settings.memberSearch'].onChangeText('c'));
    expect(renderedIds()).toEqual(['owner', 'cindy']);
    await act(async () => h.inputs['botGroup.settings.memberSearch'].onChangeText(''));
    expect(renderedIds()).toEqual(expected);
  });

  it.each([true, false])('keeps whole-group activity in settings with an idle permission snapshot (direct=%s)', async direct => {
    const data = group({ serverBacked: true, supportsOwnBotRemoval: true, revision: 5 });
    data.members[0] = { ...data.members[0], actorId: 'human', actorKind: 'human', isSelf: true, isOwned: true, role: 'member' };
    data.members[1] = { ...data.members[1], actorId: 'bot', actorKind: 'bot', isOwned: true, role: 'member' };
    h.chat.server = direct;
    const manage = vi.fn();
    if (direct) h.management = { group: data, editable: false, ready: true, loading: false, reason: 'permission', act: manage, refresh: vi.fn() };
    await openSettings(data);
    await click('botGroup.settings.teammate.abu');
    const running = { ...data, round: { status: 'running' as const, canContinue: false,
      speakers: [{ botId: 'abu', sessionId: null, sourceMessageId: 'thread-reply', threadRootId: 'm2', activity: 'reply' as const }] } };
    await render(running);
    h.confirm.mockResolvedValue(false);
    await click('botGroup.settings.removeOwn');
    expect(h.confirm).toHaveBeenLastCalledWith(expect.objectContaining({
      confirmLabel: 'groupChat.groupSettings.stopAndRemove',
      message: expect.stringContaining('groupChat.groupSettings.removeOwnActiveHint'),
    }));
    await render(data);
    await click('botGroup.settings.removeOwn');
    expect(h.confirm).toHaveBeenLastCalledWith(expect.objectContaining({ confirmLabel: 'groupChat.groupSettings.removeOwn' }));
    expect(direct ? manage : h.chat.act).not.toHaveBeenCalled();
  });

  it('labels list removal as removing on all devices in the quiet action and confirmation', async () => {
    h.translate = (key, options) => i18n.t(key, { ...options, lng: 'en' });
    h.chat.server = true;
    await openSettings(group({ serverBacked: true, supportsListRemoval: true }));
    expect(byId('botGroup.settings.hide')?.textContent).toBe('Remove on all devices');
    h.confirm.mockResolvedValue(false);
    await click('botGroup.settings.hide');
    expect(h.confirm).toHaveBeenLastCalledWith(expect.objectContaining({
      title: 'Remove on all devices',
      confirmLabel: 'Remove on all devices',
      message: 'Remove this chat from your list on all your devices. This does not change membership, delete history, stop ongoing work, or affect other members.',
    }));
  });

  it('allows personal removal from an archived read-only group without management rights', async () => {
    h.chat.server = true;
    await openSettings(group({ serverBacked: true, archived: true, supportsListRemoval: true, supportsSettingsManagement: false,
      members: [{ botId: 'self', actorId: 'self', name: 'Me', avatar: '', avatarColor: '', status: 'active', isSelf: true, role: 'member' }] }));
    expect(byId('botGroup.settings.delete')).toBeNull();
    expect(byId('botGroup.settings.hide')?.disabled).toBe(false);
    await click('botGroup.settings.hide');
    expect(h.chat.act).toHaveBeenCalledExactlyOnceWith('hide', undefined);
  });

  it.each([true, false])('leaves after confirmed personal hide even when settings unmounts before the reply (direct=%s)', async direct => {
    h.chat.server = direct;
    let finish!: () => void;
    h.chat.act.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ effects: [] }); }));
    await openSettings(group({ serverBacked: true, supportsListRemoval: true }));
    await click('botGroup.settings.hide');
    expect(h.chat.act).toHaveBeenLastCalledWith('hide', undefined);
    await render(null, 'missing');
    expect(byId('botGroup.settings')).toBeNull();
    expect(h.leave).not.toHaveBeenCalled();
    await act(async () => { finish(); });
    expect(h.leave).toHaveBeenCalledOnce();
  });

  it('navigates only once when a personal hide completes before the list rerenders', async () => {
    await openSettings(group({ serverBacked: true, supportsListRemoval: true }));
    await click('botGroup.settings.hide');
    expect(h.leave).toHaveBeenCalledOnce();
  });

  it.each([true, false])('leaves once for authoritative hide without a local action (direct=%s)', async direct => {
    h.chat.server = direct;
    await render(group({ serverBacked: true }));
    h.chat.listHidden = true;
    await render(null, 'missing');
    expect(h.leave).toHaveBeenCalledOnce();
    expect(h.chat.act).not.toHaveBeenCalled();
    await render(null, 'missing');
    expect(h.leave).toHaveBeenCalledOnce();
  });

  it('does not navigate twice when the authoritative event precedes the local hide receipt', async () => {
    let finish!: () => void;
    h.chat.act.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ effects: [] }); }));
    await openSettings(group({ serverBacked: true, supportsListRemoval: true }));
    await click('botGroup.settings.hide');
    h.chat.listHidden = true;
    await render(null, 'missing');
    expect(h.leave).toHaveBeenCalledOnce();
    await act(async () => { finish(); });
    expect(h.leave).toHaveBeenCalledOnce();
  });

  it('keeps a hidden background page from navigating another route and leaves when focused again', async () => {
    await render(group({ serverBacked: true }));
    h.focused = false; h.chat.listHidden = true;
    await render(null, 'missing');
    expect(h.leave).not.toHaveBeenCalled();
    h.focused = true;
    await render(null, 'missing');
    expect(h.leave).toHaveBeenCalledOnce();
  });

  it('resets lifecycle busy on reopen and keeps an old reply out of a new request', async () => {
    const data = group({ serverBacked: true, supportsDissolve: true, supportsGroupLeave: true, revision: 1,
      members: [{ botId: 'mimi', actorId: 'mimi', actorKind: 'human', name: 'Mimi', avatar: '', avatarColor: '', status: 'active', isSelf: true, isOwned: true, role: 'owner' }] });
    let finishOld!: () => void, finishNew!: () => void;
    h.chat.act.mockImplementationOnce(() => new Promise(resolve => { finishOld = () => resolve({ effects: [] }); }))
      .mockImplementationOnce(() => new Promise(resolve => { finishNew = () => resolve({ effects: [] }); }));
    await openSettings(data);
    await click('botGroup.settings.leaveAndDissolve');
    expect(byId('botGroup.settings.leaveAndDissolve')?.disabled).toBe(true);
    await act(async () => h.closeSettings!());
    await click('botGroup.settingsButton');
    expect(byId('botGroup.settings.leaveAndDissolve')?.disabled).toBe(false);
    await click('botGroup.settings.leaveAndDissolve');
    expect(h.chat.act).toHaveBeenCalledTimes(2);
    await act(async () => { finishOld(); });
    expect(byId('botGroup.settings.leaveAndDissolve')?.disabled).toBe(true);
    await act(async () => { finishNew(); });
    expect(byId('botGroup.settings.leaveAndDissolve')?.disabled).toBe(false);
  });

  it('does not navigate from an old hide acknowledgement after leaving the screen', async () => {
    let finish!: () => void;
    h.chat.act.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ effects: [] }); }));
    await openSettings(group({ serverBacked: true, supportsListRemoval: true }));
    await click('botGroup.settings.hide');
    await act(async () => root.render(el('div')));
    await act(async () => { finish(); });
    expect(h.leave).not.toHaveBeenCalled();
  });

  it('follows a remote rename on blur without saving an untouched name', async () => {
    await openSettings();
    await act(async () => { h.inputs['botGroup.settings.name'].onFocus(); });
    await render(group({ name: '电脑端的新名称' }));
    expect(h.inputs['botGroup.settings.name'].value).toBe('官网介绍页');
    await act(async () => { h.inputs['botGroup.settings.name'].onBlur(); });
    expect(h.chat.act).not.toHaveBeenCalled();
    expect(h.inputs['botGroup.settings.name'].value).toBe('电脑端的新名称');
  });

  it('keeps a failed name draft and lets the user retry it', async () => {
    await openSettings(); h.chat.act.mockRejectedValueOnce(new Error('PRECONDITION_FAILED'));
    await act(async () => { h.inputs['botGroup.settings.name'].onChangeText('保留草稿'); });
    await act(async () => { await h.inputs['botGroup.settings.name'].onSubmitEditing(); });
    expect(h.inputs['botGroup.settings.name'].value).toBe('保留草稿');
    expect(byId('botGroup.settings')?.textContent).toContain('groupChat.settings.conflict');
    await act(async () => { await h.inputs['botGroup.settings.name'].onSubmitEditing(); });
    expect(h.chat.act).toHaveBeenLastCalledWith('update', { name: '保留草稿' });
  });

  it('edits a direct server group through the chat service while chat stays direct', async () => {
    const data = group({ serverBacked: true, supportsSettingsManagement: true, supportsMemberRemoval: true, revision: 5 });
    data.members[0] = { ...data.members[0], actorId: 'mimi', isSelf: true, isOwned: true, role: 'owner' };
    h.chat.server = true;
    const manage = vi.fn(async () => ({ effects: [] }));
    h.management = { group: data, editable: true, ready: true, loading: false, reason: null, act: manage, refresh: vi.fn() };
    h.teammates = { rows: [{ key: 'new', host: { deviceId: 'pc', deviceName: 'PC' }, item: {
      ref: { collectionId: 'teammates', kind: 'bot', id: 'new-bot' }, revision: '1', display: { title: 'New bot' }, links: [],
    } }], loading: false, failed: false };
    await openSettings(data);
    expect(byId('botGroup.settings.management')).toBeNull();
    expect(byId('botGroup.settings.retry')).toBeNull();
    await click('botGroup.settings.editAbout');
    await act(async () => { h.inputs['botGroup.settings.name'].onChangeText('Managed'); });
    await act(async () => { h.inputs['botGroup.settings.topic'].onChangeText('Launch'); });
    await click('botGroup.settings.editSave');
    expect(manage).toHaveBeenCalledWith('update', { name: 'Managed', topic: 'Launch', expectedRevision: 5 });
    expect(h.chat.act).not.toHaveBeenCalled(); expect(h.chat.reload).toHaveBeenCalled();
    await click('botGroup.settings.invite.action.bots');
    await click('botGroup.settings.inviteBot.new-bot');
    expect(manage).toHaveBeenLastCalledWith('add-member', { actorId: 'new-bot' });
    expect(byId('botGroup.settings.notice')?.textContent).toContain('groupChat.groupSettings.inviteBotsAdded');
  });

  it('preserves a conflicted cloud draft and changes a member role', async () => {
    const data = group({ serverBacked: true, supportsSettingsManagement: true, revision: 5, description: 'Original' });
    data.members[0] = { ...data.members[0], isOwned: true, role: 'owner' };
    data.members[1] = { ...data.members[1], actorId: 'member-actor', actorKind: 'human', role: 'member' };
    const manage = vi.fn(async () => ({ effects: [] }));
    h.chat.server = true;
    h.management = { group: data, editable: true, ready: true, loading: false, reason: null, act: manage, refresh: vi.fn() };
    await openSettings(data);
    await click('botGroup.settings.editAbout');
    await act(async () => { h.inputs['botGroup.settings.description'].onChangeText('My draft'); });
    manage.mockRejectedValueOnce(new Error('REVISION_CONFLICT'));
    await click('botGroup.settings.editSave');
    expect(manage).toHaveBeenLastCalledWith('update', expect.objectContaining({ description: 'My draft', expectedRevision: 5 }));
    expect(h.inputs['botGroup.settings.description'].value).toBe('My draft');
    expect(byId('botGroup.settings')?.textContent).toContain('groupChat.settings.conflict');
    h.management.group = { ...data, name: 'Renamed elsewhere', description: 'Other edit', revision: 6 };
    await render(h.management.group);
    expect(h.inputs['botGroup.settings.description'].value).toBe('My draft');
    await click('botGroup.settings.editSave');
    expect(manage).toHaveBeenLastCalledWith('update', { description: 'My draft', expectedRevision: 6 });
    await click('botGroup.settings.tab.members');
    await click(`botGroup.settings.memberMenu.${data.members[1].botId}.action.role`);
    expect(manage).toHaveBeenLastCalledWith('set-member-role', { actorId: 'member-actor', role: 'admin' });
  });

  it('keeps an unsaved cloud draft open until saving succeeds or the user goes back', async () => {
    const data = group({ serverBacked: true, supportsSettingsManagement: true, revision: 5, description: 'Original' });
    data.members[0] = { ...data.members[0], isOwned: true, role: 'owner' };
    let finish!: () => void;
    const manage = vi.fn(() => new Promise(resolve => { finish = () => resolve({ effects: [] }); }));
    h.chat.server = true;
    h.management = { group: data, editable: true, ready: true, loading: false, reason: null, act: manage, refresh: vi.fn() };
    await openSettings(data);
    await click('botGroup.settings.editAbout');
    await act(async () => { h.inputs['botGroup.settings.description'].onChangeText('Unsaved draft'); });
    await act(async () => { h.closeSettings?.(); });
    expect(byId('botGroup.settings')).not.toBeNull();
    expect(byId('botGroup.settings')?.dataset.preventDismiss).toBe('true');
    expect(manage).not.toHaveBeenCalled();
    await click('botGroup.settings.editSave');
    expect(manage).toHaveBeenCalledWith('update', expect.objectContaining({ description: 'Unsaved draft', expectedRevision: 5 }));
    await act(async () => { h.closeSettings?.(); });
    expect(byId('botGroup.settings')).not.toBeNull();
    await act(async () => { finish(); });
    expect(byId('botGroup.settings')?.dataset.preventDismiss).toBe('false');
    expect(byId('botGroup.settings.editSave')).toBeNull();

    manage.mockRejectedValueOnce(new Error('NETWORK_ERROR'));
    await click('botGroup.settings.editAbout');
    await act(async () => { h.inputs['botGroup.settings.description'].onChangeText('Retained on failure'); });
    await click('botGroup.settings.editSave');
    await act(async () => { h.closeSettings?.(); });
    expect(h.inputs['botGroup.settings.description'].value).toBe('Retained on failure');
    expect(byId('botGroup.settings')?.dataset.preventDismiss).toBe('true');
    await click('botGroup.settings.back');
    await act(async () => { h.closeSettings?.(); });
    expect(byId('botGroup.settings')).toBeNull();
  });

  it('explains unavailable management and offers retry without enabling edits', async () => {
    const refresh = vi.fn();
    h.management = { editable: false, ready: false, loading: false, reason: 'unavailable', act: vi.fn(), refresh };
    h.chat.server = true; await openSettings(group({ serverBacked: true }));
    expect(byId('botGroup.settings.managementStatus')?.textContent).toBe('groupChat.settings.cloudStatus.unavailable');
    expect(byId('botGroup.settings.editAbout')).toBeNull();
    expect(byId('botGroup.settings.manage')).toBeNull();
    await click('botGroup.settings.retry'); expect(refresh).toHaveBeenCalledOnce();
    expect(byId('botGroup.settings')?.textContent).toContain('groupChat.lifecycle.unavailable');
    await click('botGroup.settings.tab.members');
    expect(byId('botGroup.settings.memberMenu.mimi')).toBeNull();
    expect(h.chat.act).not.toHaveBeenCalled();
  });

  it.each(['unavailable', 'loading'])('keeps the %s state explicit in the compact status row', async reason => {
    const refresh = vi.fn();
    h.chat.server = true;
    h.management = { editable: false, ready: false, loading: reason === 'loading', reason: reason === 'loading' ? null : reason, act: vi.fn(), refresh };
    await openSettings(group({ serverBacked: true }));
    expect(byId('botGroup.settings.managementStatus')?.textContent).toBe(`groupChat.settings.cloudStatus.${reason}`);
    if (reason === 'loading') {
      expect(byId('botGroup.settings.connecting')).not.toBeNull();
      expect(byId('botGroup.settings.retry')).toBeNull();
    } else {
      expect(byId('botGroup.settings.connecting')).toBeNull();
      await click('botGroup.settings.retry'); expect(refresh).toHaveBeenCalledOnce();
    }
  });

  it('shows no permission warning to a member', async () => {
    h.chat.server = true;
    h.management = { editable: false, ready: true, loading: false, reason: 'permission', act: vi.fn(), refresh: vi.fn() };
    await openSettings(group({ serverBacked: true }));
    expect(byId('botGroup.settings.management')).toBeNull();
    expect(byId('botGroup.settings.manage')).toBeNull();
  });

  it('renames and edits members on this computer', async () => {
    h.teammates = { rows: [{ key: 'k', host: { deviceId: 'mac', deviceName: 'Mac' }, item: {
      ref: { collectionId: 'teammates', kind: 'bot', id: 'ahua' }, revision: '1', display: { title: '阿花' }, links: [],
    } }, { key: 'k2', host: { deviceId: 'mac', deviceName: 'Mac' }, item: {
      ref: { collectionId: 'teammates', kind: 'bot', id: 'abu' }, revision: '1', display: { title: '阿布' }, links: [],
    } }], loading: false, failed: false };
    await openSettings();
    await act(async () => { h.inputs['botGroup.settings.name'].onChangeText('新名字'); });
    await act(async () => { h.inputs['botGroup.settings.name'].onBlur(); });
    expect(h.chat.act).toHaveBeenLastCalledWith('update', { name: '新名字' });
    expect(byId('botGroup.settings.memberMenu.mimi.action.organizer:mimi')).toBeNull();
    expect(byId('botGroup.settings.memberMenu.abu.action.organizer:abu')).toBeNull();
    await click('botGroup.settings.memberMenu.xiaoman.action.remove:xiaoman');
    expect(h.chat.act).toHaveBeenLastCalledWith('set-members', { botIds: ['mimi', 'abu'] });
    await click('botGroup.settings.add');
    expect(byId('botGroup.settings.addable.abu')).toBeNull();
    await click('botGroup.settings.addable.ahua');
    expect(h.chat.act).toHaveBeenLastCalledWith('set-members', { botIds: ['mimi', 'abu', 'xiaoman', 'ahua'] });
  });

  it('switches reply and speaking modes, shows the folder read-only, and reports failures', async () => {
    await openSettings();
    expect(byId('botGroup.settings.projectDir')?.textContent).toContain('site');
    expect(byId('botGroup.settings.projectDir')?.textContent).toContain('groupChat.settings.projectDirOnComputer');
    await click('botGroup.settings.replyMode.all');
    expect(h.chat.act).not.toHaveBeenCalled();
    await click('botGroup.settings.replyMode.mentioned');
    expect(h.chat.act).toHaveBeenLastCalledWith('update', { replyMode: 'mentioned' });
    h.chat.act.mockRejectedValueOnce(new Error('[INVALID_PARAMS] MEMBER_LIMIT'));
    await click('botGroup.settings.speakingMode.sequential');
    expect(h.chat.act).toHaveBeenLastCalledWith('update', { speakingMode: 'sequential' });
    expect(node.textContent).toContain('groupChat.errors.memberLimit');
  });

  it('keeps one member at least', async () => {
    const data = group();
    data.members = data.members.slice(0, 1);
    await openSettings(data);
    await click('botGroup.settings.member.mimi');
    expect(byId('botGroup.settings.memberMenu.mimi.option.remove:mimi')?.disabled).toBe(true);
  });

  it.each(['member', 'admin'] as const)('uses explicit leave for a server %s without granting archive or compatibility delete', async (role) => {
    const data = group({ serverBacked: true, supportsSettingsManagement: true, supportsGroupLeave: true, revision: 5 });
    data.members[0] = { ...data.members[0], actorId: 'human', isSelf: true, isOwned: true, role };
    await openSettings(data);
    expect(byId('botGroup.settings.manage') !== null).toBe(role === 'admin');
    expect(byId('botGroup.settings.invite.action.bots') !== null).toBe(role === 'admin');
    expect(byId('botGroup.settings.delete')).toBeNull();
    expect(byId('botGroup.settings.leave')?.disabled).toBe(false);
    await click('botGroup.settings.leave');
    expect(h.chat.act).toHaveBeenCalledWith('leave', undefined);
    expect(h.leave).toHaveBeenCalledOnce();
  });

  it.each([true, false])('uses the computer assistant switch only when writable (%s)', async supported => {
    const data = group({ serverBacked: true, supportsSettingsManagement: true, revision: 5,
      supportsGroupAssistant: true, assistantEnabled: true, supportsAssistantManagement: supported });
    data.members[0] = { ...data.members[0], isSelf: true, role: 'admin' };
    await openSettings(data);
    await click('botGroup.settings.manage');
    const toggle = byId('botGroup.settings.assistant');
    expect(toggle?.getAttribute('aria-checked')).toBe('true');
    expect(toggle?.disabled).toBe(!supported);
    await click('botGroup.settings.assistant');
    if (supported) expect(h.chat.act).toHaveBeenCalledWith('set-assistant', { assistant: false, expectedRevision: 5 });
    else expect(h.chat.act).not.toHaveBeenCalled();
  });

  it.each(['writable', 'read-only', 'failed'] as const)('switches the group Cindy directly only while the settings are writable (%s)', async mode => {
    const data = group({ serverBacked: true, supportsSettingsManagement: true, revision: 5, supportsGroupAssistant: true, assistantEnabled: true });
    data.members[0] = { ...data.members[0], actorId: 'human', actorKind: 'human', isSelf: true, isOwned: true, role: 'admin' };
    h.chat.server = true;
    const manage = vi.fn(async () => ({ effects: [] }));
    const editable = mode === 'writable';
    h.management = mode === 'failed' ? { editable: false, ready: false, loading: false, reason: 'unavailable', act: manage, refresh: vi.fn() }
      : { group: data, editable, ready: true, loading: false, reason: editable ? null : 'permission', act: manage, refresh: vi.fn() };
    await openSettings(data);
    await click('botGroup.settings.manage');
    const toggle = byId('botGroup.settings.assistant');
    expect(toggle?.getAttribute('aria-checked')).toBe('true');
    expect(toggle?.disabled).toBe(!editable);
    await click('botGroup.settings.assistant');
    if (editable) expect(manage).toHaveBeenCalledWith('set-assistant', { assistant: false, expectedRevision: 5 });
    else expect(manage).not.toHaveBeenCalled();
    expect(h.chat.act).not.toHaveBeenCalled();
  });

  it('renames through a computer without touching the description it cannot show', async () => {
    const data = group({ serverBacked: true, supportsSettingsManagement: true, revision: 5, description: 'Kept on the server' });
    data.members[0] = { ...data.members[0], actorId: 'human', isSelf: true, isOwned: true, role: 'owner' };
    await openSettings(data);
    await click('botGroup.settings.manage');
    await click('botGroup.settings.rename');
    expect(h.inputs['botGroup.settings.description']).toBeUndefined();
    await act(async () => { h.inputs['botGroup.settings.name'].onChangeText('新名字'); });
    await click('botGroup.settings.editSave');
    expect(h.chat.act).toHaveBeenLastCalledWith('update', { expectedRevision: 5, name: '新名字' });
  });

  it('keeps explicit leave disabled when the computer is offline for non-cloud-id host fixtures', async () => {
    const data = group({ serverBacked: true, supportsSettingsManagement: true, supportsGroupLeave: true, revision: 5 });
    data.members[0] = { ...data.members[0], actorId: 'human', isSelf: true, isOwned: true, role: 'member' };
    h.chat.online = false;
    await openSettings(data);
    expect(byId('botGroup.settings.delete')).toBeNull();
    expect(byId('botGroup.settings.leave')?.disabled).toBe(true);
    await click('botGroup.settings.leave');
    expect(h.chat.act).not.toHaveBeenCalled();
  });

  it('keeps cloud group leave and dissolve enabled directly via cloud even when the host computer is offline', async () => {
    const data = group({
      id: '11111111-1111-4111-8111-111111111111',
      serverBacked: true, supportsSettingsManagement: true, supportsDissolve: true, supportsGroupLeave: true, revision: 5,
      members: [
        { botId: 'me', actorId: 'me', actorKind: 'human', name: 'Me', avatar: '', avatarColor: '', status: 'active', isSelf: true, isOwned: true, role: 'owner' },
        { botId: 'mimi', actorId: 'bot-1', actorKind: 'bot', name: 'Mimi', avatar: '', avatarColor: '', status: 'active', isOwned: true, role: 'member' },
      ],
    });
    h.chat.online = false;
    h.chat.server = false;
    h.management = { group: data, editable: true, ready: true, loading: false, reason: null, act: vi.fn(async () => ({})), refresh: vi.fn() };
    await openSettings(data);
    expect(byId('botGroup.settings.leaveAndDissolve')?.disabled).toBe(false);
    expect(byId('botGroup.settings.manage')).not.toBeNull();
  });

  it.each(['admin', 'owner'] as const)('lets a direct %s archive in manage and only the owner dissolve from main settings', async role => {
    const data = group({ serverBacked: true, supportsSettingsManagement: true, supportsDissolve: true, supportsGroupLeave: true, revision: 5 });
    data.members[0] = { ...data.members[0], actorId: 'self-human', actorKind: 'human', isSelf: true, isOwned: true, role };
    data.members[1] = { ...data.members[1], actorId: 'other-human', actorKind: 'human', isSelf: false, role: role === 'owner' ? 'admin' : 'owner' };
    h.chat.server = true;
    h.management = { group: data, editable: true, ready: true, loading: false, reason: null, act: vi.fn(async () => ({})), refresh: vi.fn() };
    await openSettings(data);
    expect(byId('botGroup.settings.dissolve') !== null).toBe(role === 'owner');
    await click('botGroup.settings.manage');
    expect(byId('botGroup.settings.dissolve')).toBeNull();
    await click('botGroup.settings.archive');
    expect(h.confirm).toHaveBeenLastCalledWith(expect.objectContaining({ destructive: true, confirmLabel: 'groupChat.groupSettings.archive' }));
    expect(h.management.act).toHaveBeenCalledExactlyOnceWith('archive', { archived: true });
    expect(h.chat.act).not.toHaveBeenCalled();
  });

  it('lets an owner with other human members transfer ownership and leave in one step', async () => {
    const data = group({
      serverBacked: true, supportsSettingsManagement: true, supportsDissolve: true, supportsGroupLeave: true, revision: 5,
      members: [
        { botId: 'me', actorId: 'me', actorKind: 'human', name: 'Me', avatar: '', avatarColor: '', status: 'active', isSelf: true, isOwned: true, role: 'owner' },
        { botId: 'member-1', actorId: 'member-1', actorKind: 'human', name: 'Early Member', avatar: '', avatarColor: '', status: 'active', role: 'member' },
        { botId: 'admin-1', actorId: 'admin-1', actorKind: 'human', name: 'Admin Person', avatar: '', avatarColor: '', status: 'active', role: 'admin' },
      ],
    });
    h.chat.server = true;
    h.management = { group: data, editable: true, ready: true, loading: false, reason: null, act: vi.fn(async () => ({})), refresh: vi.fn() };
    await openSettings(data);
    expect(byId('botGroup.settings.leave')?.disabled).toBe(false);
    await click('botGroup.settings.leave');
    expect(byId('botGroup.settings.transferCandidate.admin-1')?.getAttribute('aria-checked')).toBe('true');
    await click('botGroup.settings.transferLeaveConfirm');
    expect(h.chat.act).toHaveBeenCalledWith('leave', { transferToActorId: 'admin-1' });
    expect(h.leave).toHaveBeenCalledOnce();
  });

  it('lets a sole human owner with own companions leave and dissolve directly from main settings', async () => {
    const data = group({
      serverBacked: true, supportsSettingsManagement: true, supportsDissolve: true, supportsGroupLeave: true, revision: 9,
      members: [
        { botId: 'me', actorId: 'me', actorKind: 'human', name: 'Me', avatar: '', avatarColor: '', status: 'active', isSelf: true, isOwned: true, role: 'owner' },
        { botId: 'mimi', actorId: 'bot-1', actorKind: 'bot', name: 'Mimi', avatar: '', avatarColor: '', status: 'active', isOwned: true, role: 'member' },
      ],
    });
    h.chat.server = true;
    h.management = { group: data, editable: true, ready: true, loading: false, reason: null, act: vi.fn(async () => ({})), refresh: vi.fn() };
    await openSettings(data);
    expect(byId('botGroup.settings.leave')).toBeNull();
    expect(byId('botGroup.settings.dissolve')).toBeNull();
    expect(byId('botGroup.settings.leaveAndDissolve')?.disabled).toBe(false);
    await click('botGroup.settings.leaveAndDissolve');
    expect(h.chat.act).toHaveBeenCalledWith('dissolve', { expectedRevision: 9 });
    expect(h.leave).toHaveBeenCalledOnce();
  });

  it('searches the host roster when adding a server group member', async () => {
    const data = group({ serverBacked: true, supportsSettingsManagement: true, revision: 5 });
    data.members[0] = { ...data.members[0], actorId: 'mimi', isSelf: true, isOwned: true, role: 'owner' };
    await openSettings(data);
    await click('botGroup.settings.invite.action.bots');
    await act(async () => { h.inputs['botGroup.settings.inviteSearch'].onChangeText('Beyond first page'); });
    expect(h.teammateQuery).toBe('Beyond first page');
    h.teammates.rows = [{ key: 'beyond', host: { deviceId: 'pc', deviceName: 'PC' }, item: {
      ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-201' }, revision: '1', display: { title: 'Beyond first page' }, links: [],
    } }];
    await render(data);
    await click('botGroup.settings.inviteBot.bot-201');
    expect(h.chat.act).toHaveBeenLastCalledWith('add-member', { botId: 'bot-201', expectedRevision: 5 });
  });

  it('adds a companion from another computer through the host without duplicating existing actors', async () => {
    const data = group({ serverBacked: true, supportsSettingsManagement: true, revision: 5 });
    data.members[0] = { ...data.members[0], actorId: 'mimi', isSelf: true, isOwned: true, role: 'owner' };
    data.members[1] = { ...data.members[1], actorId: 'actor-existing' };
    h.cloudRows = [
      { id: 'actor-linux', externalId: 'linux-bot', name: 'Linux', avatar: null, homeDeviceId: 'linux' },
      { id: 'actor-existing', externalId: 'existing-remote', name: 'Already joined', avatar: null, homeDeviceId: 'linux' },
      { id: 'actor-hidden', externalId: 'hidden-local', name: 'Hidden local', avatar: null, homeDeviceId: 'mac' },
    ];
    await openSettings(data); await click('botGroup.settings.invite.action.bots');
    expect(byId('botGroup.settings.inviteBot.existing-remote')).toBeNull();
    expect(byId('botGroup.settings.inviteBot.hidden-local')).toBeNull();
    await click('botGroup.settings.inviteBot.linux-bot');
    expect(h.chat.act).toHaveBeenLastCalledWith('add-member', { botId: 'linux-bot', expectedRevision: 5 });
  });

  it('deletes after the system confirmation, then leaves once the sheet has closed', async () => {
    h.confirm.mockResolvedValueOnce(false);
    await openSettings();
    await click('botGroup.settings.delete');
    expect(h.chat.act).not.toHaveBeenCalled();
    await click('botGroup.settings.delete');
    expect(h.confirm).toHaveBeenLastCalledWith(expect.objectContaining({ destructive: true, confirmLabel: 'groupChat.settings.delete' }));
    expect(h.chat.act).toHaveBeenLastCalledWith('delete', {});
    expect(byId('botGroup.settings')).toBeNull();
    expect(h.leave).toHaveBeenCalledOnce();
    await render(null, 'missing');
    expect(h.leave).toHaveBeenCalledOnce();
  });

  it('still leaves when the group reads as gone before the delete returns', async () => {
    let finish!: () => void;
    h.chat.act.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ effects: [] }); }));
    await openSettings();
    await click('botGroup.settings.delete');
    await render(null, 'missing');
    expect(byId('botGroup.settings')).toBeNull();
    expect(h.leave).not.toHaveBeenCalled();
    await act(async () => { finish(); });
    expect(h.leave).toHaveBeenCalledOnce();
  });
});

describe('offline computer', () => {
  it('keeps the back action on an uncached direct server group while the chat service is unreachable', async () => {
    h.chat = { ...h.chat, server: true, online: false, hostOffline: false };
    await render(null, 'loading');
    expect(byId('botGroup.offline')?.textContent).toContain('groupChat.server.offline');
    expect(byId('spinner')).toBeNull();
    await click('botGroup.leave');
    expect(h.leave).toHaveBeenCalledOnce();
  });

  it('says the computer is offline when confirmed offline, and stays optimistic for phone-side outages', async () => {
    vi.useFakeTimers();
    h.chat = { pending: [], ...h.chat, online: false, hostOffline: false };
    await render(null, 'loading');
    expect(byId('botGroup.offline')).toBeNull();
    expect(byId('spinner')).not.toBeNull();
    await render();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(byId('botGroup.offlineNote')).toBeNull();

    h.chat = { pending: [], ...h.chat, online: false, hostOffline: true };
    await render(null, 'loading');
    expect(byId('botGroup.offline')?.textContent).toContain('devices.resources.hostOffline');
    expect(byId('spinner')).toBeNull();
    await render();
    expect(byId('botGroup.offlineNote')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(byId('botGroup.offlineNote')).not.toBeNull();
    expect(byId('botGroup.plan.start')?.disabled).toBe(true);
    expect(byId('botGroup.continue')?.disabled).toBe(true);
    expect(h.row.editable).toBe(false);
    vi.useRealTimers();
  });
});


describe('direct server group presentation', () => {
  it.each([true, false])('aligns attachments with their message author (server=%s)', async (server) => {
    h.chat = { pending: [], ...h.chat, server, ...(server ? { media: vi.fn() } : {}) };
    const attachment = { id: 'media', name: 'brief.pdf', mimeType: 'application/pdf', size: 10, category: 'pdf' as const, url: null, path: null };
    await render(group({ messages: [
      message('mine', 1, { authorKind: 'user', isSelf: true, attachments: [attachment] }),
      message('other', 2, { authorKind: 'user', isSelf: false, authorName: 'Other member', attachments: [attachment] }),
      message('bot', 3, { authorBotId: 'mimi', authorName: '咪咪', attachments: [attachment] }),
    ], plans: [], openPlan: null }));
    expect(all('botGroup.message.user')).toHaveLength(1);
    expect(all('botGroup.message.bot')).toHaveLength(2);
    expect(all('attachmentStrip').map(strip => strip.getAttribute('data-align'))).toEqual(['right', 'left', 'left']);
  });
  it('uses server failure copy, keeps other humans incoming and loads older history', async () => {
    h.chat = { pending: [], ...h.chat, server: true, online: false, loadOlder: vi.fn(async () => {}) };
    await render(null, 'error');
    expect(byId('botGroup.loadFailed')?.textContent).toContain('groupChat.server.loadFailed');
    expect(node.textContent).not.toContain('devices.resources.hostOffline');
    h.chat.online = true;
    await render(group({ messages: [message('other', 1, { authorKind: 'user', authorName: 'Other member', isSelf: false, content: 'hello' })], plans: [], openPlan: null, hasMoreBefore: true }));
    expect(all('botGroup.message.user')).toHaveLength(0);
    expect(node.textContent).toContain('Other member');
    expect(h.scroll.maintainVisibleContentPosition).toBe(false);
    h.chat.loadingOlder = true;
    await render(group({ messages: [message('other', 1, { authorKind: 'user', authorName: 'Other member', isSelf: false, content: 'hello' })], plans: [], openPlan: null, hasMoreBefore: true }));
    expect(h.scroll.maintainVisibleContentPosition).toEqual({ data: true, size: true });
    h.chat.loadingOlder = false;
    await render(group({ messages: [message('other', 1, { authorKind: 'user', authorName: 'Other member', isSelf: false, content: 'hello' })], plans: [], openPlan: null, hasMoreBefore: true }));
    await click('botGroup.loadOlder'); expect(h.chat.loadOlder).toHaveBeenCalledOnce();
    await click('botGroup.settingsButton');
    expect(byId('botGroup.settings.delete')?.disabled).toBe(true);
    expect(byId('botGroup.settings.replyMode.mentioned')?.disabled).toBe(true);
  });
  it('stays optimistic on direct server groups while keeping queued copy on pending rows', async () => {
    vi.useFakeTimers();
    const pendingRow = {
      accountId: 'acc',
      createdAt: 1,
      item: { clientId: 'c1', text: 'queued hi', createdAt: 1 },
      state: 'queued' as const,
      chat: { roomId: 'g1', after: 2, input: { text: 'queued hi', mentions: [] } },
    };
    h.chat = { pending: [], ...h.chat, server: true, online: false, hostOffline: false, canQueue: true };
    await render();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(byId('botGroup.offlineNote')).toBeNull();
    expect(h.row.editable).toBe(true);
    h.chat = { ...h.chat, pending: [pendingRow] };
    await render();
    expect(byId('botGroup.offlineNote')).toBeNull();
    expect(byId('botGroup.pending.c1')?.textContent).toContain('message.queue.queued');
    vi.useRealTimers();
  });
  it.each(['ios', 'android'])('suspends previews on blur/background and restores the viewport (%s)', async platform => {
    h.platform.OS = platform;
    const attachment = (id: string) => ({ id, name: `${id}.png`, category: 'file' as const, mimeType: '', size: 0, url: null, path: null });
    const media = vi.fn(async (id: string) => ({ ...attachment(id), category: 'image' as const, url: `https://media.example.invalid/${id}` }));
    h.chat = { pending: [], ...h.chat, server: true, media };
    const data = (count: number) => group({ messages: Array.from({ length: count }, (_, n) => message(`m${n}`, n + 1,
      { authorKind: 'user', isSelf: false, attachments: [attachment(`image-${n}`)] })), plans: [], openPlan: null });
    const show = async (count: number) => {
      await render(data(count));
      await act(async () => {
        h.scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
        for (const strip of node.querySelectorAll('[data-testid="attachmentStrip"]')) {
          let row = strip as HTMLElement & { nativeLayout?: (event: unknown) => void };
          while (!row.getAttribute('data-testid')?.startsWith('botGroup.row.')) row = row.parentElement as typeof row;
          row.nativeLayout!({ nativeEvent: { layout: { y: 0, height: 100 } } });
        }
      });
    };
    await show(1); expect(media).toHaveBeenCalledTimes(1);
    h.focused = false;
    await show(2); expect(media).toHaveBeenCalledTimes(1);
    h.focused = true;
    await show(2); expect(media).toHaveBeenCalledTimes(2);
    await act(async () => { h.appState = 'background'; h.appStateListeners.forEach(listener => listener(h.appState)); });
    await show(3); expect(media).toHaveBeenCalledTimes(2);
    await act(async () => { h.appState = 'active'; h.appStateListeners.forEach(listener => listener(h.appState)); });
    expect(media).toHaveBeenCalledTimes(3);
    expect(byId('attachment.image')?.getAttribute('data-uri')).toBe('https://media.example.invalid/image-0');
  });

  it.each([undefined, 'thread-root'])('gates server thumbnails by the viewport and opens the original on tap (thread=%s)', async (threadRootId) => {
    const attachment = { id: 'media', name: 'picture.png', mimeType: 'image/png', size: 10, category: 'image' as const, url: 'https://media.example.invalid/one-use', path: null };
    const thumbnail = { ...attachment, mimeType: 'image/webp', url: 'https://media.example.invalid/thumbnail', thumbnail: true as const };
    h.chat = { pending: [], ...h.chat, server: true,
      media: vi.fn(async (_id: string, _signal?: AbortSignal, options?: { thumbnail?: boolean }) => options?.thumbnail ? thumbnail : attachment) };
    await render(group({ messages: [message('picture', 1, { threadRootId, authorKind: 'user', isSelf: false, attachments: [{ ...attachment, url: null, category: 'file' }] })], plans: [], openPlan: null }), 'ready', threadRootId, threadRootId ? '' : 'mac');
    expect(h.chat.media).not.toHaveBeenCalled();
    const row = byId('botGroup.row.picture') as HTMLElement & { nativeLayout?: (event: unknown) => void };
    await act(async () => {
      row.nativeLayout!({ nativeEvent: { layout: { y: 800, height: 200 } } });
      h.scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
    });
    expect(h.chat.media).not.toHaveBeenCalled();
    await act(async () => h.scroll.onScroll({ nativeEvent: {
      contentOffset: { y: 700 }, contentSize: { height: 1000 }, layoutMeasurement: { height: 500 },
    } }));
    expect(h.chat.media).toHaveBeenCalledExactlyOnceWith('media', expect.any(AbortSignal), { thumbnail: true });
    expect(byId('attachment.image')?.getAttribute('data-uri')).toBe(thumbnail.url);
    await click('attachment.image'); expect(h.chat.media).toHaveBeenCalledTimes(2);
    expect(h.chat.media).toHaveBeenLastCalledWith('media', expect.any(AbortSignal));
    expect(byId('lightbox')?.getAttribute('data-url')).toBe(attachment.url);
    expect(byId('attachment.image')?.getAttribute('data-uri')).toBe(thumbnail.url);
  });
});


it('acknowledges the measured group tail when iOS confirms foreground', async () => {
  h.appState = 'background';
  h.chat.server = true;
  h.chat.markRead = vi.fn(async () => {});
  await render(group({ messages: [message('incoming', 12, { authorKind: 'user', isSelf: false })], plans: [], openPlan: null }));
  await act(async () => {
    h.scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
    h.scroll.onContentSizeChange(400, 400);
  });
  expect(h.chat.markRead).not.toHaveBeenCalled();
  await act(async () => {
    expect(await reconcileForegroundStateFromNative('device-link-init', { force: true })).toBe(true);
  });
  expect(h.chat.markRead).toHaveBeenLastCalledWith(['incoming']);
  await act(async () => { h.appStateListeners.forEach(listener => listener('background')); });
  h.chat.markRead.mockClear();
  await act(async () => { h.scroll.onContentSizeChange(400, 400); });
  expect(h.chat.markRead).not.toHaveBeenCalled();
});

it('pauses tail reads and restarts mention dwell when only the reconciled iOS scene becomes inactive', async () => {
  vi.useFakeTimers();
  h.appState = 'background';
  expect(await reconcileForegroundStateFromNative('device-link-init', { force: true })).toBe(true);
  h.chat.server = true; h.chat.verified = true;
  h.chat.markRead = vi.fn(async () => {});
  const incoming = message('scene-mention', 1, { authorKind: 'user', isSelf: false, content: '@我' });
  const readIds: string[] = [];
  h.chat.act.mockImplementation(async (_action: string, input?: { readIds?: string[] }) => {
    if (input?.readIds) readIds.push(...input.readIds);
    const mentions = readIds.length ? [] : [{ messageId: incoming.id, sequence: '1', authorName: 'Nana', text: incoming.content }];
    return { result: { mentions, hasMore: false } };
  });
  const room = 'scene-visibility';
  await render(group({ id: room, serverBacked: true, supportsPersonalMask: true, messages: [incoming],
    hasMoreBefore: false, plans: [], openPlan: null }), 'ready', undefined, 'mac', room);
  const advance = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  await advance(RECONCILED_WATCHDOG_INTERVAL_MS - 400);
  await act(async () => {
    h.scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
    (byId('botGroup.row.scene-mention') as any).nativeLayout({ nativeEvent: { layout: { y: 150, height: 100 } } });
    (byId('botGroup.original.scene-mention') as any).nativeLayout({ nativeEvent: { layout: { y: 10, height: 60 } } });
  });
  h.windowSceneState = 'foregroundInactive';
  await advance(400);
  h.chat.markRead.mockClear();
  await act(async () => { h.scroll.onContentSizeChange(400, 400); });
  await advance(800);
  expect.soft(h.chat.markRead).not.toHaveBeenCalled();
  expect(readIds).toEqual([]);
  h.windowSceneState = 'foregroundActive';
  await advance(RECONCILED_WATCHDOG_INTERVAL_MS - 800);
  expect(h.chat.markRead).toHaveBeenLastCalledWith([incoming.id]);
  await advance(799);
  expect(readIds).toEqual([]);
  await advance(1);
  expect(readIds).toEqual([incoming.id]);
});

it.each([true, false])('acknowledges other humans at the measured visible tail (direct: %s)', async server => {
  h.chat.server = server;
  h.chat.markRead = vi.fn(async () => {});
  await render(group({ messages: [message('incoming-human', 12, { authorKind: 'user', isSelf: false, content: 'hello' }),
    message('mine', 13, { authorKind: 'user', isSelf: true, content: 'reply' })], plans: [], openPlan: null }));
  expect(h.markRead).not.toHaveBeenCalled();
  expect(h.chat.markRead).not.toHaveBeenCalled();
  await act(async () => {
    h.scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
    h.scroll.onContentSizeChange(400, 400);
  });
  expect(h.chat.markRead).toHaveBeenLastCalledWith(['incoming-human']);
  if (server) expect(h.markRead).not.toHaveBeenCalled();
  else expect(h.markRead).toHaveBeenCalled();
});

it('renders component body as readable text without changing the message', async () => {
  const content = 'Before\n\n```cindy-ui\n' + JSON.stringify({ seq: 1, version: 1, op: 'create', id: 'body', kind: 'text', props: { text: 'Readable answer' } }) + '\n```\n\nAfter';
  const reply = message('rich-body', 1, { authorBotId: 'mimi', authorName: '咪咪', content });
  await render(group({ messages: [reply] }));
  const body = byId('botGroup.message.bot')!;
  expect(body.textContent).toContain('Readable answer');
  expect(body.textContent).toContain('Before');
  expect(body.textContent).toContain('After');
  expect(body.textContent).not.toContain('"op":"create"');
  expect(reply.content).toBe(content);
});

it.each(['jump', 'send'])('releases execution process space on outer %s without unmounting work', async action => {
  h.speakerDisclosure = true;
  const active = group({ round: { status: 'running', canContinue: false, speakers: [
    { botId: 'abu', sessionId: 's-abu', activity: 'reply', executionStatus: 'running' },
  ] } });
  await render(active);
  await act(async () => {
    h.scrolls['botGroup.timeline'].onLayout({ nativeEvent: { layout: { height: 700 } } });
    h.scrolls['botGroup.timeline'].onContentSizeChange(390, 1000);
    h.scrolls['botGroup.timeline'].onScroll({ nativeEvent: {
      contentOffset: { y: 300 }, contentSize: { height: 1000 }, layoutMeasurement: { height: 700 },
    } });
  });
  await click('fixture.processCollapse');
  const footer = () => byId('botGroup.timeline')!.querySelector('[style*="height: 300px"]');
  expect(footer()).not.toBeNull();
  if (action === 'jump') {
    await act(async () => h.scrolls['botGroup.timeline'].onContentSizeChange(390, 1000));
    await click('botGroup.jumpToLatest');
  } else {
    await act(async () => h.row.onChangeText('Continue this round'));
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenCalledWith('send', expect.objectContaining({ text: 'Continue this round' }));
  }
  expect(footer()).toBeNull();
  expect(byId('speaker.abu.reply')).not.toBeNull();
  expect(byId('botGroup.work.details')).toBeNull();
});

it.each(['drag', 'momentum'])('keeps keyboard resize from interrupting %s', async phase => {
  await render(group());
  const event = { nativeEvent: { contentOffset: { y: 1200 }, contentSize: { height: 2000 }, layoutMeasurement: { height: 800 } } };
  await act(async () => {
    h.scroll.onLayout({ nativeEvent: { layout: { height: 800 } } });
    h.scroll.onContentSizeChange(390, 2000);
    h.scroll.onScroll(event);
    h.scroll.onScrollBeginDrag();
    if (phase === 'momentum') {
      h.scroll.onScrollEndDrag(event);
      h.scroll.onMomentumScrollBegin();
    }
  });
  h.scrollToEnd.mockClear();
  await act(async () => {
    h.scroll.onLayout({ nativeEvent: { layout: { height: 850 } } });
    h.scroll.onContentSizeChange(390, 2010);
  });
  expect(h.scrollToEnd).not.toHaveBeenCalled();
  await act(async () => {
    h.scroll[phase === 'drag' ? 'onScrollEndDrag' : 'onMomentumScrollEnd'](event);
    h.scroll.onContentSizeChange(390, 2020);
  });
  expect(h.scrollToEnd).toHaveBeenCalledWith({ animated: false });
});

it.each(['onScrollEndDrag', 'onMomentumScrollEnd'] as const)(
  'consumes final timeline metrics from %s before ending process navigation', async end => {
    h.speakerDisclosure = true;
    await render(group({ round: { status: 'running', canContinue: false, speakers: [
      { botId: 'abu', sessionId: 's-abu', activity: 'reply', executionStatus: 'running' },
    ] } }));
    const height = 2000, viewport = 800, tail = height - viewport;
    const event = (y: number) => ({ nativeEvent: { contentOffset: { y }, contentSize: { height }, layoutMeasurement: { height: viewport } } });
    await act(async () => {
      h.scrolls['botGroup.timeline'].onLayout({ nativeEvent: { layout: { height: viewport } } });
      h.scrolls['botGroup.timeline'].onContentSizeChange(390, height);
      h.scrolls['botGroup.timeline'].onScroll(event(tail - 10));
    });
    await click('fixture.processCollapse');
    const footer = () => byId('botGroup.timeline')!.querySelector('[style*="height: 290px"]');
    expect(footer()).not.toBeNull();
    await act(async () => {
      const callbacks = h.scrolls['botGroup.timeline'];
      callbacks[end === 'onScrollEndDrag' ? 'onScrollBeginDrag' : 'onMomentumScrollBegin']();
      callbacks.onScroll(event(tail - 10));
      callbacks[end](event(tail));
      callbacks.onScroll(event(tail));
    });
    expect(footer()).toBeNull();
    expect(byId('botGroup.jumpToLatest')).toBeNull();
    h.scrollToEnd.mockClear();
    await act(async () => h.scrolls['botGroup.timeline'].onContentSizeChange(390, height + 500));
    expect(h.scrollToEnd).toHaveBeenCalledWith({ animated: false });
  },
);

it('releases execution process space across idle and the next round without outer navigation', async () => {
  h.speakerDisclosure = true;
  const active = group({ round: { status: 'running', canContinue: false, speakers: [
    { botId: 'abu', sessionId: 's-abu', activity: 'reply', executionStatus: 'running' },
  ] } });
  await render(active);
  await act(async () => {
    h.scrolls['botGroup.timeline'].onLayout({ nativeEvent: { layout: { height: 700 } } });
    h.scrolls['botGroup.timeline'].onContentSizeChange(390, 1000);
    h.scrolls['botGroup.timeline'].onScroll({ nativeEvent: {
      contentOffset: { y: 300 }, contentSize: { height: 1000 }, layoutMeasurement: { height: 700 },
    } });
  });
  await click('fixture.processCollapse');
  const footer = () => byId('botGroup.timeline')!.querySelector('[style*="height: 300px"]');
  expect(footer()).not.toBeNull();
  await render(group());
  expect(byId('botGroup.work')).toBeNull();
  expect(footer()).toBeNull();
  await render({ ...active, round: { ...active.round, speakers: [
    { botId: 'mimi', sessionId: 's-next', activity: 'reply', executionStatus: 'running' },
  ] } });
  expect(footer()).toBeNull();
  expect(byId('speaker.mimi.reply')).not.toBeNull();
  expect(h.chat.act).not.toHaveBeenCalled();
});

it.each([false, true])('keeps one group stop for concurrent work and clears header and strip on the idle snapshot (newest first: %s)', async newestFirst => {
  const active = group({ round: { status: 'running', canContinue: false, speakers: [
    { botId: 'abu', sessionId: 's-abu', activity: 'reply', executionStatus: 'running' },
    { botId: 'mimi', sessionId: 's-mimi', activity: 'reply', executionStatus: 'stopping', stopping: true },
  ] } });
  active.round.speakers[0]!.timelineAt = newestFirst ? 2000 : 1000;
  active.round.speakers[1]!.timelineAt = newestFirst ? 1000 : 2000;
  await render(active);
  expect(byId(newestFirst ? 'speaker.abu.reply' : 'speaker.mimi.reply')!.contains(byId('botGroup.work.stop'))).toBe(true);
  expect(node.textContent).toContain('groupChat.list.running');
  expect(all('botGroup.work.stop')).toHaveLength(1);
  expect(byId('botGroup.work.stop')!.disabled).toBe(false);
  let finish!: () => void;
  h.chat.act.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  await click('botGroup.work.stop');
  expect(byId('botGroup.work.stop')!.disabled).toBe(true);
  expect(byId('botGroup.composer.stop')!.disabled).toBe(true);
  await click('botGroup.composer.stop');
  expect(h.chat.act).toHaveBeenCalledTimes(1);
  expect(h.chat.act).toHaveBeenCalledWith('stop');
  await act(async () => finish());
  expect(byId('botGroup.work')).not.toBeNull();
  await render(group());
  expect(byId('botGroup.work')).toBeNull();
  expect(node.textContent).not.toContain('groupChat.list.running');
  expect(byId('botGroup.composer.stop')).toBeNull();
});

it('keeps active status and reports a failed stop so the user can retry', async () => {
  const active = group({ round: { status: 'running', canContinue: false, speakers: [
    { botId: 'abu', sessionId: 's-abu', activity: 'reply' },
  ] } });
  await render(active);
  h.chat.act.mockRejectedValueOnce(new Error('offline'));
  await click('botGroup.work.stop');
  expect(h.alert).toHaveBeenCalled();
  expect(byId('botGroup.work.stop')!.disabled).toBe(false);
  expect(node.textContent).toContain('groupChat.list.running');
});

it.each(['background', 'refocused'])('ignores an old direct stop while %s without clearing a new attempt', async page => {
  const active = group({ round: { status: 'running', canContinue: false, speakers: [
    { botId: 'abu', sessionId: 's-abu', activity: 'reply' },
  ] } });
  h.chat.server = true;
  let reject!: (error: Error) => void;
  let finish!: () => void;
  h.chat.act.mockImplementationOnce(() => new Promise((_, no) => { reject = no; }))
    .mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  await render(active, 'ready', undefined, '');
  await click('botGroup.work.stop');
  h.focused = false; await render(active, 'ready', undefined, '');
  if (page === 'refocused') {
    h.focused = true; await render(active, 'ready', undefined, '');
    expect(byId('botGroup.work.stop')!.disabled).toBe(false);
    await click('botGroup.work.stop');
  }
  await act(async () => reject(new Error('OWNER_CHANGED')));
  expect(h.alert).not.toHaveBeenCalled();
  if (page === 'background') {
    h.focused = true; await render(active, 'ready', undefined, '');
    expect(byId('botGroup.work.stop')!.disabled).toBe(false);
    await click('botGroup.work.stop');
  }
  expect(byId('botGroup.work.stop')!.disabled).toBe(true);
  expect(byId('botGroup.composer.stop')!.disabled).toBe(true);
  await click('botGroup.composer.stop');
  expect(h.chat.act).toHaveBeenCalledTimes(2);
  await act(async () => finish());
  expect(byId('botGroup.work.stop')!.disabled).toBe(false);
});

it('retains the bridge stop lock across blur until its request settles', async () => {
  const active = group({ round: { status: 'running', canContinue: false, speakers: [
    { botId: 'abu', sessionId: 's-abu', activity: 'reply' },
  ] } });
  let finish!: () => void;
  h.chat.act.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  await render(active);
  await click('botGroup.work.stop');
  h.focused = false; await render(active);
  h.focused = true; await render(active);
  expect(byId('botGroup.work.stop')!.disabled).toBe(true);
  await click('botGroup.composer.stop');
  expect(h.chat.act).toHaveBeenCalledTimes(1);
  await act(async () => finish());
  expect(byId('botGroup.work.stop')!.disabled).toBe(false);
});


it.each([
  [undefined, undefined], ['thread-root', undefined], [undefined, 'original-mac'], ['thread-root', 'original-mac'],
])('keeps group process above the final answer on its execution host (thread=%s, host=%s)', async (threadRootId, deviceId) => {
  const process = { groupId: 'g1', executionId: 'execution', sessionId: 'lane', clientId: 'source', deviceId };
  const data = group({ plans: [], openPlan: null, members: [{ ...group().members[0], isOwned: true, homeDeviceId: 'owner-mac' }],
    messages: [message('result', 2, { authorBotId: 'mimi', content: 'Final answer', process, threadRootId })] });
  h.processRead.mockResolvedValue([{ clientId: 'source', role: 'user', content: 'Help' },
    { clientId: 'note', role: 'assistant', content: 'Progress note', agentMeta: { assistantPhase: 'commentary' } },
    { clientId: 'seal', role: 'assistant', content: 'Final answer', agentMeta: { turnCompleted: true } }]);
  h.chat.server = true;
  await render(data, 'ready', threadRootId, '');
  expect(h.processRead).toHaveBeenCalledWith(deviceId ?? 'owner-mac', 'local-db:messages:around-client-id', ['lane', 'source', { radius: 80 }], { background: true, preSend: expect.any(Function) });
  expect(node.textContent).toContain('Progress note');
  const record = [...node.querySelectorAll('section')].find(section => section.textContent?.includes('Progress note'))!;
  expect(record.textContent).not.toContain('Final answer');
  expect(node.textContent!.indexOf('Progress note')).toBeLessThan(node.textContent!.indexOf('Final answer'));
  h.processRead.mockClear();
  await render({ ...data, members: [{ ...data.members[0], isOwned: false }] }, 'ready', threadRootId, '');
  expect(node.textContent).not.toContain('Progress note');
  expect(h.processRead).not.toHaveBeenCalled();
  await render({ ...data, messages: [{ ...data.messages[0], process: { ...process, groupId: 'another-group' } }] }, 'ready', threadRootId, '');
  expect(h.processRead).not.toHaveBeenCalled();
});

describe('mobile group threads', () => {
  const rootId = '11111111-1111-4111-8111-111111111111';
  const rootMessage = () => message(rootId, 1, { authorKind: 'user', isSelf: false, content: 'Original question', replyCount: 0 });
  const threadGroup = (overrides: Partial<BotGroupRemoteChatData> = {}) => group({
    messages: [rootMessage()], plans: [], openPlan: null, serverBacked: true, ...overrides,
  });

  describe('adding selected text', () => {
    const answerId = '22222222-2222-4222-8222-222222222222';
    const answer = '周六 8:10 有票，@阿布 去订 @';
    const conversation = () => threadGroup({ messages: [
      rootMessage(), message(answerId, 2, { authorBotId: 'mimi', authorName: '咪咪', content: answer }),
    ] });
    const quoted = (text: string) => ({ authorName: '咪咪', text });
    const sends = () => h.chat.act.mock.calls.filter(([name]: [string]) => name === 'send').map(([, input]: [string, any]) => input);
    async function addSelected(text: string) {
      h.menuText = null;
      await openTopicMenu(answerId);
      await click(`botGroup.thread.context.${answerId}.action.selectText`);
      const start = answer.indexOf(text);
      await act(async () => {
        h.menuText.onTextLayout({ nativeEvent: { lines: [answer] } });
        h.menuText.onMenuAction({ nativeEvent: { target: 1, start, end: start + text.length } });
      });
    }

    it('adds fragments above the typed draft, drops one, and sends the rest without calling anyone it names', async () => {
      await render(conversation(), 'ready', undefined, '');
      await act(async () => { h.row.onFocus(); h.row.onChangeText('就这班'); });
      await addSelected('周六 8:10 有票');
      expect(byId('botGroup.selectText.sheet')).toBeNull();
      await addSelected('@阿布 去订 @');
      expect(all('botGroup.composer.selectionQuote').map(item => item.textContent)).toEqual(['咪咪: 周六 8:10 有票', '咪咪: @阿布 去订 @']);
      expect(h.row.value).toBe('就这班');
      await click('botGroup.composer.removeSelectionQuote');
      await click('botGroup.composer.send');
      expect(sends()).toEqual([expect.objectContaining({
        text: formatBotGroupSelectionQuotes([quoted('@阿布 去订 @')], '就这班'), mentions: { all: false, botIds: [] },
      })]);
      expect(all('botGroup.composer.selectionQuote')).toHaveLength(0);
    });

    it('sends a fragment on its own and gives it back when sending fails', async () => {
      await render(conversation(), 'ready', undefined, '');
      h.chat.act.mockRejectedValueOnce(new Error('offline'));
      await addSelected('周六 8:10 有票');
      await click('botGroup.composer.send');
      expect(sends()[0]).toMatchObject({ text: formatBotGroupSelectionQuotes([quoted('周六 8:10 有票')], '') });
      expect(all('botGroup.composer.selectionQuote')).toHaveLength(1);
    });

    it('offers no add action when the conversation cannot be written to', async () => {
      await render({ ...conversation(), archived: true }, 'ready', undefined, '');
      h.menuText = null;
      await openTopicMenu(answerId);
      await click(`botGroup.thread.context.${answerId}.action.selectText`);
      expect(byId('botGroup.selectText.sheet')).not.toBeNull();
      expect(h.menuText).toBeNull();
    });

    it.each([true, false])('shows a sent fragment word for word above the reply (own message: %s)', async isSelf => {
      const content = formatBotGroupSelectionQuotes([quoted('<div>**原样**</div>')], '收到');
      await render(threadGroup({ messages: [message(rootId, 1, { authorKind: 'user', isSelf, authorName: 'Ann', content })] }), 'ready', undefined, '');
      expect(byId('botGroup.message.selectionQuote')?.textContent).toBe('咪咪: <div>**原样**</div>');
      expect(byId(`botGroup.message.press.${rootId}`)?.textContent).toContain('收到');
    });

    it('folds a long sent fragment until the reader expands it and leaves short ones alone', async () => {
      const long = Array.from({ length: 12 }, (_, line) => `第 ${line + 1} 行`).join('\n');
      const content = formatBotGroupSelectionQuotes([quoted(long), quoted('短的')], '收到');
      await render(threadGroup({ messages: [message(rootId, 1, { authorKind: 'user', isSelf: true, authorName: 'Ann', content })] }), 'ready', undefined, '');
      const fragments = () => all('botGroup.message.selectionQuote').map(item => item.textContent);
      expect(fragments()).toEqual([`咪咪: ${long.split('\n').slice(0, 6).join('\n')}…`, '咪咪: 短的']);
      expect(all('botGroup.message.selectionQuoteToggle')).toHaveLength(1);
      await click('botGroup.message.selectionQuoteToggle');
      expect(fragments()).toEqual([`咪咪: ${long}`, '咪咪: 短的']);
      await click('botGroup.message.selectionQuoteToggle');
      expect(fragments()[0]).toMatch(/第 6 行…$/);
    });

    it('copies and opens select-text with the visible fragment text instead of its stored markup', async () => {
      const clipboard = vi.mocked((await import('expo-clipboard')).setStringAsync);
      const content = formatBotGroupSelectionQuotes([quoted('@阿布 去订 @')], '就这班');
      await render(threadGroup({ messages: [message(rootId, 1, { authorKind: 'user', isSelf: true, authorName: 'Ann', content })] }), 'ready', undefined, '');
      await openTopicMenu(rootId);
      await click(`botGroup.thread.context.${rootId}.action.copy`);
      expect(clipboard).toHaveBeenCalledWith('咪咪: @阿布 去订 @\n\n就这班');
      await openTopicMenu(rootId);
      await click(`botGroup.thread.context.${rootId}.action.selectText`);
      const sheetText = byId('botGroup.selectText.sheet')!.textContent ?? '';
      expect(sheetText).toContain('咪咪: @阿布 去订 @');
      expect(sheetText).not.toContain('> 咪咪');
    });
  });

  it.each(['user', 'bot'] as const)('shows copy feedback inside the long-press menu for a %s message and closes when copied', async authorKind => {
    const clipboard = vi.mocked((await import('expo-clipboard')).setStringAsync);
    let finish!: () => void;
    clipboard.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = () => resolve(true); }));
    await render(threadGroup({ messages: [message(rootId, 1, { authorKind, isSelf: authorKind === 'user', content: 'Copy this message' })] }), 'ready', undefined, '');
    await openTopicMenu(rootId);
    const id = `botGroup.thread.context.${rootId}.action.copy`;
    await click(id);
    expect(byId(id)!.disabled).toBe(true);
    expect(byId(id)!.getAttribute('aria-label')).toBe('message.renderer.copyStateCopying');
    await click(id);
    expect(clipboard).toHaveBeenCalledExactlyOnceWith('Copy this message');
    await act(async () => finish());
    expect(byId('botGroup.messageMenu')).toBeNull();
  });

  it('does not report success when clipboard writing fails and lets the user retry', async () => {
    const clipboard = vi.mocked((await import('expo-clipboard')).setStringAsync);
    clipboard.mockRejectedValueOnce(new Error('Clipboard unavailable'));
    await render(threadGroup(), 'ready', undefined, '');
    await openTopicMenu(rootId);
    const id = `botGroup.thread.context.${rootId}.action.copy`;
    await click(id);
    expect(byId(id)!.getAttribute('aria-label')).toBe('message.renderer.copyStateFailed');
    expect(byId(id)!.disabled).toBe(false);
    await click(id);
    expect(clipboard).toHaveBeenCalledTimes(2);
    expect(byId('botGroup.messageMenu')).toBeNull();
  });

  it.each(['user', 'bot'] as const)('opens a thread from an attachment-only %s message using the long-press menu', async authorKind => {
    h.chat.server = true;
    await render(threadGroup({ messages: [message(rootId, 1, { authorKind, isSelf: authorKind === 'user', content: '',
      attachments: [{ id: 'media', name: 'brief.pdf', category: 'pdf', mimeType: 'application/pdf', size: 9, url: null, path: null }],
    })] }), 'ready', undefined, '');
    await openTopicMenu(rootId);
    await click(`botGroup.thread.context.${rootId}.action.thread`);
    expect(h.push).toHaveBeenLastCalledWith({ pathname: '/companions/groups/[groupId]', params: { groupId: 'g1', threadRootId: rootId } });
  });

  it.each(['user', 'bot'] as const)('keeps a %s attachment outside the context menu while showing the topic entry and long-press actions', async authorKind => {
    h.chat.server = true;
    await render(threadGroup({ messages: [message(rootId, 1, { authorKind, isSelf: authorKind === 'user', content: 'See attachment', replyCount: 2,
      attachments: [{ id: 'media', name: 'brief.pdf', category: 'pdf', mimeType: 'application/pdf', size: 9, url: null, path: null }],
    })] }), 'ready', undefined, '');
    const attachment = byId('attachment.file')!;
    expect(attachment).not.toBeNull();
    expect(attachment.closest('[data-testid^="botGroup.thread.context."]')).toBeNull();
    expect(byId(`botGroup.thread.${rootId}`)).not.toBeNull();
    expect(byId(`botGroup.thread.context.${rootId}.action.copy`)).toBeNull();
    await openTopicMenu(rootId);
    await click(`botGroup.thread.context.${rootId}.action.quote`);
    expect(byId('botGroup.cancelReply')).not.toBeNull();
    await openTopicMenu(rootId);
    await click(`botGroup.thread.context.${rootId}.action.thread`);
    expect(h.push).toHaveBeenLastCalledWith({ pathname: '/companions/groups/[groupId]', params: { groupId: 'g1', threadRootId: rootId } });
  });

  it('keeps my thread root and reply in normal user bubbles, preserving raw text and incoming authors', async () => {
    h.chat.server = true;
    await render(threadGroup({ messages: [
      { ...rootMessage(), isSelf: true },
      message('mine', 2, { threadRootId: rootId, authorKind: 'user', isSelf: true, content: '**literal**' }),
      message('other', 3, { threadRootId: rootId, authorKind: 'user', isSelf: false, authorName: 'Other member', content: 'Incoming' }),
    ] }), 'ready', rootId, '');
    for (const id of [rootId, 'mine']) {
      expect(byId(`botGroup.row.${id}`)?.querySelector('[data-testid="botGroup.message.userBubble"]')).not.toBeNull();
      expect(byId(`botGroup.row.${id}`)?.querySelector('[data-testid="botGroup.message.bot"]')).toBeNull();
    }
    expect(byId('botGroup.row.mine')?.textContent).toContain('**literal**');
    expect(byId('botGroup.row.other')?.textContent).toContain('Other member');
    expect(byId('botGroup.row.other')?.querySelector('[data-testid="botGroup.message.userBubble"]')).toBeNull();
  });

  it.each([true, false])('opens the source mention from a share without mistaking the sharer for its namesake (authored=%s)', async sharedByAuthor => {
    h.chat.server = true;
    const share = { messageId: 'source', threadRootId: rootId, status: 'available' as const, authorKind: 'user' as const,
      authorBotId: 'self', authorName: 'Ann', sharedByAuthor, content: '@Ann 看看原回复',
      mentions: { all: false, botIds: ['abu'] }, attachments: [], createdAt: 1000, edited: false };
    const posted = message('posted', 2, { authorKind: 'user', isSelf: true, content: '',
      mentions: { all: false, botIds: ['self'] }, threadShare: share });
    const members = [{ ...group().members[0]!, botId: 'self', name: 'Ann', actorKind: 'human' as const, role: 'member' as const },
      { ...group().members[1]!, name: 'Ann', nickname: 'Ann', displayName: 'Target' }];
    const data = threadGroup({ serverBacked: true, members, messages: [posted] });
    await render(data, 'ready', undefined, '');
    const mention = [...node.querySelectorAll('span')].find(span => span.textContent === '@Ann' && span.getAttribute('data-style'))!;
    expect(mention).toBeDefined();
    const { palettes } = await import('@/theme/tokens');
    expect(JSON.parse(mention.getAttribute('data-style')!).color).toBe(palettes.light.groupMentionText);
    await act(async () => {
      const touch = new Event('touchstart', { bubbles: true });
      Object.defineProperties(touch, { pageX: { value: 108 }, pageY: { value: 246 } });
      mention.dispatchEvent(touch); mention.click();
    });
    expect(byId('botGroup.mention.identity')?.textContent).toContain('Target');
    await click('botGroup.mention.identity.close');
    h.themeMode = 'dark';
    await render(data, 'ready', undefined, '');
    const darkMention = [...node.querySelectorAll('span')].find(span => span.textContent === '@Ann' && span.getAttribute('data-style'))!;
    expect(JSON.parse(darkMention.getAttribute('data-style')!).color).toBe(palettes.dark.groupMentionText);
    await act(async () => darkMention.click());
    expect(byId('botGroup.mention.identity')?.textContent).toContain('Target');
    await click('botGroup.mention.identity.close');
    await render({ ...data, messages: [{ ...posted, threadShare: { ...share, mentions: undefined } }] }, 'ready', undefined, '');
    const legacyMention = [...node.querySelectorAll('span')].find(span => span.textContent === '@Ann' && span.getAttribute('data-style'))!;
    await act(async () => legacyMention.click());
    expect(byId('botGroup.mention.identity')).toBeNull();
  });

  it('renders my resolved own post as a user message with topic origin context and the same thread summary as every thread share', async () => {
    h.chat.server = true;
    const share = { messageId: 'source', threadRootId: rootId, status: 'available' as const, authorKind: 'user' as const,
      authorBotId: 'self', authorName: 'Me', sharedByAuthor: true, content: '**My reply**', attachments: [], createdAt: 1000, edited: true };
    const posted = message('posted', 2, { authorKind: 'user', isSelf: true, content: 'UNTRUSTED FALLBACK', threadShare: share });
    await render(threadGroup({ messages: [posted] }), 'ready', undefined, '');
    expect(byId('botGroup.thread.shareOrigin')?.textContent).toContain('groupChat.thread.repliedToTopic');
    expect(byId('botGroup.message.userBubble')?.textContent).toContain('**My reply**');
    expect(byId('botGroup.thread.share')).toBeNull();
    expect(node.textContent).not.toContain('UNTRUSTED FALLBACK');
    expect(node.textContent).toContain('groupChat.thread.edited');
    expect(byId('botGroup.thread.open.posted')).toBeNull();
    expect(byId('botGroup.thread.posted')?.textContent).toContain('count=1');
    await click('botGroup.thread.posted');
    expect(h.push).toHaveBeenLastCalledWith({ pathname: '/companions/groups/[groupId]', params: { groupId: 'g1', threadRootId: rootId, messageId: 'source' } });
    for (const threadShare of [{ ...share, sharedByAuthor: false, authorName: 'Other' }, { ...share, status: 'unavailable' as const }]) {
      await render(threadGroup({ messages: [{ ...posted, threadShare }] }), 'ready', undefined, '');
      expect(byId('botGroup.message.userBubble')).toBeNull();
      expect(byId('botGroup.thread.share')).not.toBeNull();
      await openTopicMenu('posted');
      expect(byId('botGroup.thread.context.posted.action.copy')?.disabled).toBe(threadShare.status !== 'available');
      await click('botGroup.messageMenu.backdrop');
      expect(byId('botGroup.thread.open.posted')).toBeNull();
      expect(byId('botGroup.thread.posted')).not.toBeNull();
      expect(node.textContent).not.toContain('UNTRUSTED FALLBACK');
      if (threadShare.status === 'unavailable') expect(node.textContent).not.toContain('**My reply**');
      else expect(node.textContent).toContain('Other');
    }
  });

  it('localizes the unresolved source retry and reloads the group', async () => {
    const { ensureLocaleResources, i18n, SUPPORTED_LOCALES } = await import('@/i18n');
    h.chat.server = true;
    await render(threadGroup({ messages: [message('posted-loading', 2, { threadShare: {
      messageId: 'source', threadRootId: rootId, status: 'loading', authorKind: 'user', authorBotId: null,
      authorName: '', sharedByAuthor: false, content: '', attachments: [], createdAt: null, edited: false,
    } })] }), 'ready', undefined, '');
    const retry = byId('botGroup.thread.share')!.querySelector('button')!;
    expect(retry).not.toBeNull();
    for (const lng of SUPPORTED_LOCALES) {
      ensureLocaleResources(lng);
      expect(i18n.getResource(lng, 'common', retry.textContent!)).toBeTruthy();
      expect(i18n.getFixedT(lng)(retry.textContent!)).not.toBe(retry.textContent);
    }
    await act(async () => retry.click());
    expect(h.chat.reload).toHaveBeenCalled();
  });

  it('opens a direct thread independently of quote reply; unknown summaries do not invent counts', async () => {
    h.chat.server = true;
    const data = threadGroup();
    await render(data, 'ready', undefined, '');
    expect(byId(`botGroup.thread.${rootId}`)).toBeNull();
    await openTopicMenu(rootId);
    expect(byId(`botGroup.thread.context.${rootId}.action.thread`)?.textContent).toBe('groupChat.thread.create');
    await click(`botGroup.thread.context.${rootId}.action.quote`);
    expect(h.push).not.toHaveBeenCalled();
    await act(async () => h.row.onChangeText('Quote in main'));
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({ quote: { messageId: rootId } }));
    await openTopicMenu(rootId);
    await click(`botGroup.thread.context.${rootId}.action.thread`);
    expect(h.push).toHaveBeenLastCalledWith({ pathname: '/companions/groups/[groupId]', params: { groupId: 'g1', threadRootId: rootId } });
    data.messages[0]!.replyCount = undefined;
    await render({ ...data }, 'ready', undefined, '');
    expect(byId(`botGroup.thread.${rootId}`)).toBeNull();
    await openTopicMenu(rootId);
    expect(byId(`botGroup.thread.context.${rootId}.action.thread`)?.textContent).toBe('groupChat.thread.open');
  });

  it('shows the root before scoped replies and sends through the same thread hook without quote or group tools', async () => {
    h.chat.server = true;
    const reply = message('reply', 2, { threadRootId: rootId, authorKind: 'bot', content: 'Thread reply' });
    await render(threadGroup({ messages: [reply, rootMessage(), message('other', 3, { content: 'Unrelated main message' })] }), 'ready', rootId, '');
    expect(h.hookCalls).toHaveBeenLastCalledWith(expect.objectContaining({ deviceId: '' }), 'g1', rootId, undefined);
    expect(node.textContent).toContain('Original question');
    expect(node.textContent).toContain('Thread reply');
    expect(node.textContent).not.toContain('Unrelated main message');
    expect(node.textContent!.indexOf('Original question')).toBeLessThan(node.textContent!.indexOf('Thread reply'));
    expect(byId(`botGroup.thread.context.${rootId}.action.quote`)).toBeNull();
    expect(byId('botGroup.composer.more')).toBeNull();
    await act(async () => h.row.onChangeText('Continue here'));
    await click('botGroup.composer.send');
    const payload = h.chat.act.mock.calls.at(-1)?.[1];
    expect(payload.text).toBe('Continue here'); expect(payload.quote).toBeUndefined(); expect(payload.division).toBeUndefined();
  });

  it.each(['standard', 'topic'] as const)('quotes a consecutive message in a %s thread without opening another topic', async chatMode => {
    h.chat.server = true;
    const answer = { threadRootId: rootId, authorKind: 'bot' as const, authorName: '咪咪', authorBotId: 'mimi' };
    await render(threadGroup({ chatMode, messages: [rootMessage(), message('reply1', 2, { ...answer, content: 'First reply' }),
      message('reply2', 3, { ...answer, content: 'Second reply' })] }), 'ready', rootId, '');
    await openTopicMenu('reply2');
    await click('botGroup.thread.context.reply2.action.quote');
    expect(h.row.value).toBe('@咪咪 ');
    await act(async () => h.row.onChangeText('@小满 Continue'));
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({
      text: '@小满 Continue', mentions: { all: false, botIds: ['xiaoman'] },
      quote: expect.objectContaining({ messageId: 'reply2', excerpt: 'Second reply' }),
    }));
    expect(h.push).not.toHaveBeenCalled();
    expect(byId('botGroup.cancelReply')).toBeNull();
  });

  it('marks only displayed replies at the visible thread tail, never its root', async () => {
    h.chat.server = true;
    h.chat.markRead = vi.fn(async () => {});
    const data = threadGroup({ messages: [rootMessage(), message('reply', 2, {
      threadRootId: rootId, authorKind: 'user', isSelf: false, content: 'Incoming reply',
    })] });
    await render(data, 'ready', rootId, '');
    await act(async () => {
      h.scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
      h.scroll.onContentSizeChange(390, 1500);
    });
    expect(h.chat.markRead).not.toHaveBeenCalled();
    await act(async () => h.scroll.onScroll({ nativeEvent: {
      contentOffset: { y: 1000 }, contentSize: { height: 1500 }, layoutMeasurement: { height: 500 },
    } }));
    expect(h.chat.markRead).toHaveBeenLastCalledWith(['reply']);
    expect(h.markRead).not.toHaveBeenCalled();
  });

  it.each(['typescript', 'mermaid'])('enables %s block actions only after expanding the complete thread root', async language => {
    h.chat.server = true;
    const source = language === 'mermaid' ? `flowchart LR\nA["${'a'.repeat(650)}"] --> B`
      : `const value = "${'a'.repeat(650)}";\nconsole.log(value);`;
    const content = `\`\`\`${language}\n${source}\n\`\`\``;
    await render(threadGroup({ messages: [{ ...rootMessage(), authorKind: 'bot', authorBotId: 'mimi', content }] }), 'ready', rootId, '');
    expect(byId('message.markdownCodeCopyButton')).toBeNull();
    expect(byId('botGroup.openDiagram')).toBeNull();
    await click('botGroup.thread.expandRoot');
    if (language === 'mermaid') {
      await click('botGroup.openDiagram');
      expect(byId('diagramModal')?.getAttribute('data-source')).toBe(source);
      await click('diagramModal.close');
    } else {
      await click('message.markdownCodeCopyButton');
      expect((await import('expo-clipboard')).setStringAsync).toHaveBeenCalledWith(source);
    }
    await click('botGroup.thread.expandRoot');
    expect(byId('message.markdownCodeCopyButton')).toBeNull();
    expect(byId('botGroup.openDiagram')).toBeNull();
  });

  it('keeps an empty thread writable, expands long roots, and disables replies when the root is unavailable', async () => {
    h.chat.server = true;
    const long = { ...rootMessage(), content: 'Long question '.repeat(80) + 'END OF QUESTION' };
    await render(threadGroup({ messages: [long] }), 'ready', rootId, '');
    expect(byId('botGroup.thread.empty')).not.toBeNull();
    expect(node.textContent).not.toContain('END OF QUESTION');
    await click('botGroup.thread.expandRoot');
    expect(node.textContent).toContain('END OF QUESTION');
    await act(async () => h.row.onChangeText('First reply'));
    expect(byId('botGroup.composer.send')?.disabled).toBe(false);
    await render(threadGroup({ messages: [] }), 'ready', rootId, '');
    expect(byId('botGroup.thread.rootUnavailable')).not.toBeNull();
    expect(byId('botGroup.composer.send')?.disabled).toBe(true);
  });

  it.each(['archived', 'dissolvedAt'] as const)('keeps %s thread history read-only with distinct lifecycle copy', async field => {
    h.chat.server = true;
    await render(threadGroup({ [field]: field === 'archived' ? true : '2026-10-27T00:00:00Z' }), 'ready', rootId, '');
    expect(node.textContent).toContain(field === 'archived' ? 'groupChat.thread.archived' : 'groupChat.lifecycle.dissolved');
    expect(node.textContent).toContain('Original question');
    await act(async () => h.row.onChangeText('Cannot send'));
    expect(byId('botGroup.composer.send')?.disabled).toBe(true);
  });

  it('rejects a remote topic before mounting the data hook and returns to the same computer', async () => {
    await render(threadGroup(), 'ready', rootId, 'mac');
    expect(h.hookCalls).not.toHaveBeenCalled();
    expect(node.textContent).not.toContain('Original question');
    expect(byId('botGroup.thread.unsupported')).not.toBeNull();
    const expected = { pathname: '/companions/groups/[groupId]', params: { groupId: 'g1', deviceId: 'mac', deviceName: 'Mac' } };
    await click('botGroup.back'); expect(h.replace).toHaveBeenLastCalledWith(expected);
    await act(async () => { expect(h.hardwareBack?.()).toBe(true); });
    expect(h.replace).toHaveBeenLastCalledWith(expected);
    await click('botGroup.thread.back'); expect(h.replace).toHaveBeenLastCalledWith(expected);
    expect(h.replace).toHaveBeenCalledTimes(3);
    await render(threadGroup(), 'ready', undefined, 'mac');
    expect(byId(`botGroup.thread.${rootId}`)).toBeNull();
    await openTopicMenu(rootId);
    expect(byId(`botGroup.thread.context.${rootId}.action.quote`)).not.toBeNull();
    const { formatBotTimelineClock } = await import('@cindy/maker-shared/botTimeline');
    expect(byId(`botGroup.row.${rootId}`)?.textContent)
      .toContain(formatBotTimelineClock(rootMessage().createdAt, 'zh-CN'));
    expect(byId(`botGroup.thread.context.${rootId}`)?.textContent)
      .not.toContain(new Date(rootMessage().createdAt).toLocaleString('zh-CN'));
  });

  it.each(['root', 'shared'] as const)('restores the retained group viewport without scrolling or marking it read after opening a %s topic entry', async entry => {
    h.chat.server = true;
    h.chat.markRead = vi.fn(async () => {});
    const anchorId = entry === 'root' ? rootId : 'posted';
    const data = entry === 'root' ? threadGroup() : threadGroup({ messages: [message('posted', 2, {
      threadShare: { messageId: 'source', threadRootId: rootId, status: 'available', authorKind: 'user',
        authorBotId: 'self', authorName: 'Me', sharedByAuthor: true, content: 'Shared reply', attachments: [], createdAt: 1000, edited: false },
    })] });
    await render(data, 'ready', undefined, '');
    const layout = async (y: number) => act(async () => {
      (byId(`botGroup.row.${anchorId}`) as unknown as HTMLElement & { nativeLayout: (event: unknown) => void })
        .nativeLayout({ nativeEvent: { layout: { y, height: 200 } } });
    });
    await layout(300);
    await act(async () => {
      h.scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
      h.scroll.onContentSizeChange(390, 1500);
      h.scroll.onScroll({ nativeEvent: { contentOffset: { y: 250 }, contentSize: { height: 1500 }, layoutMeasurement: { height: 500 } } });
    });
    if (entry === 'root') {
      await openTopicMenu(rootId);
      await click(`botGroup.thread.context.${rootId}.action.thread`);
    } else {
      await click('botGroup.thread.posted');
    }
    expect(h.push).toHaveBeenLastCalledWith({ pathname: '/companions/groups/[groupId]', params: {
      groupId: 'g1', threadRootId: rootId, ...(entry === 'shared' ? { messageId: 'source' } : {}),
    } });
    h.scrollToEnd.mockClear(); h.chat.markRead.mockClear();
    h.focused = false;
    await render(data, 'ready', undefined, '');
    await act(async () => h.scroll.onContentSizeChange(390, 1700));
    await layout(320);
    expect(h.scrollToEnd).not.toHaveBeenCalled();
    expect(h.chat.markRead).not.toHaveBeenCalled();
    h.focused = true;
    await render(data, 'ready', undefined, '');
    expect(h.scrollTo).toHaveBeenLastCalledWith({ y: 270, animated: false });
    expect(h.chat.markRead).not.toHaveBeenCalled();
  });

  it.each([true, false])('opens the group topic from the reply summary without an inline reminder (unread: %s)', async unread => {
    h.chat.server = true;
    const replyAt = new Date().setHours(15, 15, 0, 0);
    const root = { ...rootMessage(), replyCount: 17, threadUnread: unread ? { count: 2, mentioned: true } : undefined, threadPreview: {
      replies: [{ id: 'reply', authorKind: 'user' as const, authorBotId: 'other', authorName: 'Other', isSelf: false,
        text: 'Follow-up', attachments: [], createdAt: replyAt }],
    } };
    await render(threadGroup({ messages: [root] }), 'ready', undefined, '');
    const summary = byId(`botGroup.thread.${rootId}`);
    expect(summary?.textContent).toContain('count=17');
    expect(summary?.textContent).not.toContain('groupChat.thread.newReplies');
    expect(summary?.textContent).not.toContain('groupChat.thread.mentioned');
    expect(summary?.textContent).not.toContain('lastMinutes');
    expect(summary?.textContent).not.toContain('lastHours');
    expect(summary?.textContent).not.toContain('15:15');
    expect(byId(`botGroup.thread.${rootId}.unread`)).toBeNull();
    await click(`botGroup.thread.${rootId}`); expect(h.push).toHaveBeenCalledOnce();
    await openTopicMenu(rootId);
    await click(`botGroup.thread.context.${rootId}.action.quote`);
    expect(h.push).toHaveBeenCalledOnce(); expect(byId('botGroup.cancelReply')).not.toBeNull();
  });

  it('places the NEW label before a single rule at the first unread thread reply', async () => {
    h.chat.server = true;
    h.chat.threadMeta = { shares: {}, readSeq: '2' };
    const replies = ['Earlier reply', 'Unread reply'].map((content, i) =>
      message('reply-' + i, i + 2, { content, threadRootId: rootId, isSelf: false }));
    await render(threadGroup({ messages: [rootMessage(), ...replies] }), 'ready', rootId, '');
    const divider = byId('botGroup.newMessagesDivider');
    expect(divider?.children).toHaveLength(2);
    expect(divider?.children[0]?.textContent).toBe('groupChat.newMessagesBoundary');
  });

  it('supports optimistic emoji reactions, tab retention, abortable reactor loads, read-only inspection, and select-text sheet', async () => {
    resetOptimisticReactionsForTest();
    setMobileAuthOwner('quick-picker-owner');
    onTestFinished(() => setMobileAuthOwner(null));
    h.chat.server = true;
    const react = vi.fn(async () => {});
    const reactorSignals: Array<{ emoji: string; signal?: AbortSignal }> = [];
    const reactors = vi.fn(async (_messageId: string, emoji: string, signal?: AbortSignal) => {
      reactorSignals.push({ emoji, signal });
      return [{ actorId: 'a1', name: 'Alex', isSelf: false, formerMember: false }];
    });
    h.chat.react = react;
    h.chat.reactors = reactors;
    const reactedMessage = message(rootId, 1, {
      authorKind: 'user',
      isSelf: false,
      content: 'Select part of this message',
      reactions: [
        { emoji: '👍', count: 2, me: false },
        { emoji: '❤️', count: 2, me: true },
        { emoji: '😂', count: 1, me: false },
        { emoji: '🎉', count: 1, me: false },
        { emoji: '🔥', count: 1, me: false },
      ],
    });
    await render(threadGroup({ messages: [reactedMessage] }), 'ready', undefined, '');

    expect(byId(`botGroup.reaction.${rootId}.👍`)?.textContent).toBe('👍2');
    expect(byId(`botGroup.reactions.more.${rootId}`)?.textContent).toBe('+2');

    let resolveReact!: () => void;
    react.mockImplementationOnce(() => new Promise<void>(resolve => { resolveReact = resolve; }));
    await click(`botGroup.reaction.${rootId}.👍`);
    expect(byId(`botGroup.reaction.${rootId}.👍`)?.textContent).toBe('👍3');
    expect(react).toHaveBeenLastCalledWith(rootId, '👍', true);
    await act(async () => resolveReact());

    react.mockRejectedValueOnce(new Error('NETWORK_FAIL'));
    await click(`botGroup.reaction.${rootId}.❤️`);
    expect(h.alert.mock.lastCall?.slice(0, 1)).toEqual(['groupChat.reaction.failed']);
    expect(byId(`botGroup.reaction.${rootId}.❤️`)?.textContent).toBe('❤️2');

    await click(`botGroup.reactions.more.${rootId}`);
    expect(byId('botGroup.reactions.detailsSheet')).not.toBeNull();
    expect(reactors).toHaveBeenCalledWith(rootId, '👍', expect.any(AbortSignal));
    expect(byId('botGroup.reactions.detailsSheet')?.textContent).toContain('Alex');
    const firstSignal = reactorSignals[0]!.signal!;
    expect(firstSignal.aborted).toBe(false);
    await click('botGroup.reactions.tab.❤️');
    expect(firstSignal.aborted).toBe(true);
    const secondSignal = reactorSignals[1]!.signal!;
    expect(secondSignal.aborted).toBe(false);
    await click('botGroup.reactions.detailsToggle');
    expect(byId('botGroup.reactions.tab.❤️')?.textContent).toBe('❤️1');
    expect(reactorSignals.map(entry => entry.emoji)).toEqual(['👍', '❤️']);
    await click('botGroup.reactions.detailsSheet.close');
    expect(secondSignal.aborted).toBe(true);

    await openTopicMenu(rootId);
    expect(byId('botGroup.messageMenu.quickReactions')).not.toBeNull();
    await click('botGroup.messageMenu.react.more');
    expect(byId('botGroup.reactions.pickerSheet')).not.toBeNull();
    await click('botGroup.reactions.pick.🚀');
    expect(react).toHaveBeenLastCalledWith(rootId, '🚀', true);
    expect(byId('botGroup.reactions.pickerSheet')).toBeNull();

    await openTopicMenu(rootId);
    const quickBar = byId('botGroup.messageMenu.quickReactions')!;
    const shortcuts = [...quickBar.querySelectorAll('[data-testid^="botGroup.messageMenu.react."]')]
      .map(button => button.getAttribute('data-testid')!.split('.').pop()).filter(id => id !== 'more');
    expect(shortcuts).toEqual(['🚀', '👍', '❤️', '😂', '🎉', '👀']);
    await click(`botGroup.thread.context.${rootId}.action.selectText`);
    expect(byId('botGroup.selectText.sheet')?.textContent).toContain('Select part of this message');
    await click('botGroup.selectText.sheet.close');

    react.mockClear();
    const readOnlyMsg = message(rootId, 1, {
      authorKind: 'user',
      isSelf: false,
      content: 'Archived message',
      reactions: [{ emoji: '👍', count: 2, me: false }],
    });
    await render(threadGroup({ archived: true, messages: [readOnlyMsg] }), 'ready', undefined, '');
    await click(`botGroup.reaction.${rootId}.👍`);
    expect(react).not.toHaveBeenCalled();
    await longPress(`botGroup.reaction.${rootId}.👍`);
    expect(byId('botGroup.reactions.detailsSheet')).not.toBeNull();
    await click('botGroup.reactions.detailsSheet.close');
  });

  it('omits former-member tags and shows remaining count only when capped at one page', async () => {
    resetOptimisticReactionsForTest();
    setMobileAuthOwner('reaction-roster-owner');
    onTestFinished(() => setMobileAuthOwner(null));
    h.chat.server = true;
    const page = Array.from({ length: 100 }, (_, i) => ({
      actorId: `a-${i}`,
      name: i === 0 ? 'Maya' : i === 1 ? 'Elena' : `Member ${i}`,
      isSelf: i === 0,
      formerMember: i === 1,
    }));
    h.chat.reactors = vi.fn(async (_messageId: string, emoji: string) => (
      emoji === '🎉' ? page.slice(0, 2) : page
    ));
    const msg = message(rootId, 1, {
      authorKind: 'user',
      isSelf: false,
      content: 'Many reactions',
      reactions: [
        { emoji: '👍', count: 128, me: true },
        { emoji: '❤️', count: 100, me: false },
        { emoji: '🎉', count: 5, me: false },
      ],
    });
    await render(threadGroup({ messages: [msg] }), 'ready', undefined, '');

    await longPress(`botGroup.reaction.${rootId}.👍`);
    const sheetText = byId('botGroup.reactions.detailsSheet')?.textContent ?? '';
    expect(sheetText).toContain('Maya');
    expect(sheetText).toContain('groupChat.reactions.you');
    expect(sheetText).toContain('Elena');
    expect(sheetText).not.toContain('groupChat.reactions.formerMember');
    expect(byId('botGroup.reactions.remaining')?.textContent).toBe('groupChat.reactions.remaining(count=28)');

    await click('botGroup.reactions.tab.❤️');
    expect(byId('botGroup.reactions.remaining')).toBeNull();

    await click('botGroup.reactions.tab.🎉');
    expect(byId('botGroup.reactions.remaining')).toBeNull();
    await click('botGroup.reactions.detailsSheet.close');
  });

  it.each(['ios', 'android'])('exposes follow/unfollow in the %s header independently of sending', async platform => {
    h.platform.OS = platform;
    h.chat.server = true; h.chat.followThread = vi.fn(async () => true);
    h.chat.threadMeta = { threads: [], shares: {}, following: false, readSeq: '9007199254740993' };
    await render(threadGroup(), 'ready', rootId, '');
    const follow = () => node.querySelector<HTMLButtonElement>('button[aria-label="groupChat.thread.follow"], button[aria-label="groupChat.thread.following"]')!;
    expect(follow()).not.toBeNull();
    await act(async () => follow().click()); expect(h.chat.followThread).toHaveBeenCalledWith(true);
    await act(async () => h.row.onFocus());
    await click('botGroup.thread.alsoSend'); await act(async () => h.row.onChangeText('Both destinations'));
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({ text: 'Both destinations', alsoSendToMain: true }));
    expect(h.chat.followThread).toHaveBeenCalledTimes(1);
    h.chat.threadMeta.following = true;
    await render(threadGroup(), 'ready', rootId, '');
    await act(async () => follow().click()); expect(h.chat.followThread).toHaveBeenLastCalledWith(false);
  });

  it('shows a picked reaction at once, toggles it from its chip and takes back a failed save', async () => {
    resetOptimisticReactionsForTest();
    const saves: Array<{ args: unknown[]; settle(error?: Error): void }> = [];
    h.chat.server = true; h.chat.reload = vi.fn();
    h.chat.react = vi.fn((...args: unknown[]) => new Promise<void>((resolve, reject) => {
      saves.push({ args, settle: error => (error ? reject(error) : resolve()) });
    }));
    await render(threadGroup({ messages: [message(rootId, 1, { authorKind: 'user', isSelf: false, content: 'Nice work', reactions: [] })] }), 'ready', undefined, '');
    const byTestId = (id: string) => [...node.querySelectorAll<HTMLButtonElement>('[data-testid]')].find(e => e.getAttribute('data-testid') === id) ?? null;
    const tap = async (id: string) => { const target = byTestId(id); expect(target).not.toBeNull(); await act(async () => { target!.click(); }); };
    const chip = () => byTestId(`botGroup.reaction.${rootId}.🎉`);
    expect(chip()).toBeNull();
    await openTopicMenu(rootId);
    await tap('botGroup.messageMenu.react.🎉');
    expect(chip()?.textContent).toContain('1');
    expect(saves.map(save => save.args)).toEqual([[rootId, '🎉', true]]);
    await tap(`botGroup.reaction.${rootId}.🎉`);
    expect(chip()).toBeNull();
    await act(async () => saves[0]!.settle());
    expect(saves.map(save => save.args)).toEqual([[rootId, '🎉', true], [rootId, '🎉', false]]);
    await openTopicMenu(rootId);
    await tap('botGroup.messageMenu.react.🎉');
    await act(async () => saves[1]!.settle());
    expect(chip()?.textContent).toContain('1');
    await act(async () => saves[2]!.settle(new Error('NETWORK_ERROR')));
    expect(chip()).toBeNull();
    expect(h.alert.mock.lastCall?.slice(0, 1)).toEqual(['groupChat.reaction.failed']);
    expect(h.chat.reload).toHaveBeenCalled();
  });

  it('shows a Thread follow at once and returns to the saved state when the save fails', async () => {
    let fail!: (error: Error) => void;
    h.chat.server = true; h.chat.followThread = vi.fn(() => new Promise<boolean>((_resolve, reject) => { fail = reject; }));
    h.chat.threadMeta = { threads: [], shares: {}, following: false, readSeq: '1' };
    await render(threadGroup(), 'ready', rootId, '');
    const follow = () => node.querySelector<HTMLButtonElement>('button[aria-label="groupChat.thread.follow"], button[aria-label="groupChat.thread.following"]')!;
    await act(async () => follow().click());
    expect(follow().getAttribute('aria-label')).toBe('groupChat.thread.following');
    await act(async () => fail(new Error('NETWORK_ERROR')));
    expect(follow().getAttribute('aria-label')).toBe('groupChat.thread.follow');
  });

  it('uses a real self receipt for the posted footer and leaves someone else’s post independently shareable', async () => {
    h.chat.server = true; h.chat.shareToMain = vi.fn(async () => {});
    h.chat.threadMeta = { shares: { reply: { messageId: 'other-share', bySelf: false } }, threads: [] };
    const data = threadGroup({ messages: [rootMessage(), message('reply', 2, { threadRootId: rootId, isSelf: true, content: 'Canonical reply' })] });
    await render(data, 'ready', rootId, '');
    await openTopicMenu('reply');
    await click('botGroup.thread.context.reply.action.share'); expect(h.chat.shareToMain).toHaveBeenCalledWith('reply');
    h.chat.pending = [{ item: { clientId: 'send-both', text: 'Canonical reply' }, chat: { messageId: 'reply', input: { threadRootId: rootId }, shareToMain: { state: 'sent', messageId: 'my-share' } } }];
    await render(data, 'ready', rootId, '');
    expect(byId('botGroup.thread.shared.reply')?.textContent).toContain('groupChat.thread.postedSelf');
    await openTopicMenu('reply');
    expect(byId('botGroup.thread.context.reply.action.share')?.textContent).toBe('groupChat.thread.showInGroup');
    await click('botGroup.thread.shared.reply');
    expect(h.replace).toHaveBeenLastCalledWith({ pathname: '/companions/groups/[groupId]', params: { groupId: 'g1', messageId: 'my-share' } });
    expect(all('botGroup.row.reply')).toHaveLength(1);
  });

  const shareOutbox = async () => {
    const store = createDurableOutbox({ getAllKeys: async () => [], getItem: async () => null, setItem: vi.fn(), removeItem: vi.fn() });
    await store.activate('me'); h.chat.server = true;
    return store;
  };

  it('keeps an existing reply mounted while it is shared to the group', async () => {
    const store = await shareOutbox();
    const reply = message('reply', 2, { threadRootId: rootId, isSelf: false, content: 'Old reply' });
    const data = threadGroup({ messages: [rootMessage(), reply] });
    h.chat.shareToMain = (id: string) => enqueueChatShare(store, 'me', data.id, data.messages.find(m => m.id === id)!);
    await render(data, 'ready', rootId, '');
    const row = byId('botGroup.row.reply'), original = byId('botGroup.row.' + rootId);
    expect(row?.textContent).toContain(reply.content);
    const checkRows = async () => {
      h.chat.pending = store.getSnapshot(); await render(data, 'ready', rootId, '');
      expect(byId('botGroup.row.reply')).toBe(row);
      expect(byId('botGroup.row.' + rootId)).toBe(original);
    };
    await openTopicMenu('reply'); await click('botGroup.thread.context.reply.action.share');
    const share = store.getSnapshot()[0]!; expect(share?.chat?.messageId).toBe(reply.id);
    await checkRows();
    await store.update(share, { chat: { ...share.chat!, shareToMain: { state: 'sent', messageId: 'my-share' } } });
    await checkRows();
    await settleChatOutbox(store, data.id, new Set([reply.id]), new Set([reply.id]));
    expect(store.getSnapshot()).toHaveLength(0); await checkRows();
  });

  it('keeps a restored share row mounted when its source reply loads', async () => {
    const store = await shareOutbox();
    const reply = message('reply', 2, { threadRootId: rootId, isSelf: false, content: 'Old reply' });
    const data = threadGroup({ messages: [rootMessage()] });
    await enqueueChatShare(store, 'me', data.id, reply);
    h.chat.pending = store.getSnapshot(); await render(data, 'ready', rootId, '');
    const row = byId('botGroup.row.local:thread-share:reply');
    expect(row?.textContent).toContain(reply.content);
    await render({ ...data, messages: [rootMessage(), reply] }, 'ready', rootId, '');
    expect(byId('botGroup.row.reply')).toBe(row);
  });

  describe('first thread entry position', () => {
    const replies = (count = 12) => Array.from({ length: count }, (_, i) => message('reply-' + (i + 2), i + 2,
      { threadRootId: rootId, serverSequence: String(i + 2), isSelf: false, content: 'Reply ' + (i + 2) }));
    const data = (count?: number) => threadGroup({ hasMoreBefore: false, messages: [{ ...rootMessage(), serverSequence: '1', replyCount: count ?? 12 }, ...replies(count)] });
    const entry = () => h.scroll.initialScrollIndex as { index: number; viewOffset: number } | undefined;
    const contextOffset = async () => {
      await render(data(), 'ready', rootId, '');
      return entry()!.viewOffset;
    };

    it.each([['6', 6, 'reply-7'], ['13', undefined, null]] as const)('opens readSeq=%s at the first unread reply with context or at the latest reply', async (readSeq, index, dividerRow) => {
      h.chat.server = true;
      h.chat.threadMeta = { shares: {}, readSeq };
      await render(data(), 'ready', rootId, '');
      if (index === undefined) {
        expect(entry()).toBeUndefined();
        expect(h.scroll.initialScrollAtEnd).toBe(true);
        expect(byId('botGroup.newMessagesDivider')).toBeNull();
        h.scrollToEnd.mockClear();
        await act(async () => h.scroll.onContentSizeChange(390, 2400));
        expect(h.scrollToEnd).toHaveBeenCalledWith({ animated: false });
        return;
      }
      expect(entry()).toEqual({ index, viewOffset: expect.any(Number) });
      expect(h.scroll.initialScrollAtEnd).toBe(false);
      expect(byId(`botGroup.row.${dividerRow}`)?.querySelector('[data-testid="botGroup.newMessagesDivider"]')).not.toBeNull();
      h.scrollToEnd.mockClear();
      await act(async () => { h.scroll.onLayout({ nativeEvent: { layout: { height: 600 } } }); h.scroll.onContentSizeChange(390, 2400); });
      expect(h.scrollToEnd).not.toHaveBeenCalled();
    });

    it.each([true, false])('replaces the cached thread entry and divider once with the verified read position (online: %s)', async online => {
      Object.assign(h.chat, { server: true, online, verified: false, threadMeta: { shares: {}, readSeq: '3' } });
      await render(data(6), 'ready', rootId, '');
      expect(entry()).toMatchObject({ index: 3 });
      expect(byId('botGroup.row.reply-4')?.querySelector('[data-testid="botGroup.newMessagesDivider"]')).toBeTruthy();

      Object.assign(h.chat, { online: true, verified: true, threadMeta: { shares: {}, readSeq: '6' } });
      await render(data(6), 'ready', rootId, '');
      expect(entry()).toMatchObject({ index: 6 });
      expect(byId('botGroup.row.reply-7')?.querySelector('[data-testid="botGroup.newMessagesDivider"]')).toBeTruthy();

      h.chat.threadMeta = { shares: {}, readSeq: '7' };
      await render(data(6), 'ready', rootId, '');
      expect(entry()).toMatchObject({ index: 6 });
      expect(byId('botGroup.row.reply-7')?.querySelector('[data-testid="botGroup.newMessagesDivider"]')).toBeTruthy();
    });

    it('opens at the latest reply and clears the cached divider when verification finds no unread replies', async () => {
      Object.assign(h.chat, { server: true, verified: false, threadMeta: { shares: {}, readSeq: '3' } });
      await render(data(), 'ready', rootId, '');
      expect(entry()).toMatchObject({ index: 3 });
      Object.assign(h.chat, { verified: true, threadMeta: { shares: {}, readSeq: '13' } });
      await render(data(), 'ready', rootId, '');
      expect(entry()).toBeUndefined();
      expect(h.scroll.initialScrollAtEnd).toBe(true);
      expect(byId('botGroup.newMessagesDivider')).toBeNull();
    });

    it('corrects only the divider when the reader has dragged before verification', async () => {
      Object.assign(h.chat, { server: true, verified: false, threadMeta: { shares: {}, readSeq: '3' } });
      await render(data(), 'ready', rootId, '');
      const timeline = byId('botGroup.timeline');
      await act(async () => h.scroll.onScrollBeginDrag());
      h.scrollTo.mockClear();
      h.scrollToEnd.mockClear();
      Object.assign(h.chat, { verified: true, threadMeta: { shares: {}, readSeq: '6' } });
      await render(data(), 'ready', rootId, '');
      expect(entry()).toMatchObject({ index: 3 });
      expect(byId('botGroup.timeline')).toBe(timeline);
      expect(h.scrollTo).not.toHaveBeenCalled();
      expect(h.scrollToEnd).not.toHaveBeenCalled();
      expect(byId('botGroup.row.reply-7')?.querySelector('[data-testid="botGroup.newMessagesDivider"]')).toBeTruthy();
    });

    it('waits for a verified read sequence and resets it on an account change', async () => {
      Object.assign(h.chat, { server: true, verified: false, threadMeta: { shares: {}, readSeq: '3' } });
      await render(data(), 'ready', rootId, '');
      Object.assign(h.chat, { verified: true, threadMeta: { shares: {} } });
      await render(data(), 'ready', rootId, '');
      h.chat.threadMeta = { shares: {}, readSeq: '6' };
      await render(data(), 'ready', rootId, '');
      expect(entry()).toMatchObject({ index: 6 });
      h.accountGeneration++;
      h.chat.threadMeta = { shares: {}, readSeq: '9' };
      await render(data(), 'ready', rootId, '');
      expect(entry()).toMatchObject({ index: 9 });
    });

    it('stays at the first new reply when the cached topic was still scrolling to its end', async () => {
      const markRead = vi.fn();
      Object.assign(h.chat, { server: true, verified: false, markRead, threadMeta: { shares: {}, readSeq: '13' } });
      await render(data(), 'ready', rootId, '');
      await act(async () => { h.scroll.onLayout({ nativeEvent: { layout: { height: 600 } } }); h.scroll.onContentSizeChange(390, 2400); });
      expect(h.scrollToEnd).toHaveBeenCalled();
      h.chat.verified = true;
      await render(data(40), 'ready', rootId, '');
      expect(entry()).toMatchObject({ index: 13 });
      h.scrollToEnd.mockClear();
      await act(async () => {
        h.scroll.onLoad();
        h.scroll.onScroll({ nativeEvent: { contentOffset: { y: 2300 }, contentSize: { height: 8000 }, layoutMeasurement: { height: 600 } } });
        h.scroll.onContentSizeChange(390, 8015);
      });
      expect(h.scrollToEnd).not.toHaveBeenCalled();
      expect(markRead).not.toHaveBeenCalled();
    });

    it('opens at the first unread capability notice when the unread replies are only notices', async () => {
      h.chat.server = true;
      h.chat.threadMeta = { shares: {}, readSeq: '6' };
      const current = data();
      await render({ ...current, messages: current.messages.map(item => Number(item.serverSequence) > 6
        ? { ...item, kind: 'notice', authorKind: 'bot', capabilityNoticeCode: 'ATTACHMENTS_UNAVAILABLE' } : item) } as typeof current, 'ready', rootId, '');
      expect(entry()).toMatchObject({ index: 6 });
      expect(h.scroll.initialScrollAtEnd).toBe(false);
      expect(byId('botGroup.row.reply-7')?.querySelector('[data-testid="botGroup.newMessagesDivider"]')).not.toBeNull();
    });

    it('leaves a little context above the first unread reply beyond the header inset', async () => {
      h.chat.server = true;
      h.chat.threadMeta = { shares: {}, readSeq: '6' };
      const offset = await contextOffset();
      h.chat.verified = true;
      h.chat.threadMeta = { shares: {}, readSeq: '1' };
      await render(group({ serverBacked: true, hasMoreBefore: false, messages: [message('m1', 1, { serverSequence: '1' }), message('m2', 2, { serverSequence: '2', isSelf: false })] }), 'ready', undefined, '');
      expect(h.scroll.initialScrollIndex).toMatchObject({ index: 1 });
      expect(offset - h.scroll.initialScrollIndex.viewOffset).toBe(64);
      expect(offset).toBeGreaterThan(0);
    });

    it.each(['drag', 'jump'] as const)('keeps the first unread reply in place while earlier rows are measured until the reader takes over by %s', async (release) => {
      h.chat.server = true;
      h.chat.threadMeta = { shares: {}, readSeq: '6' };
      h.nativeMentionLayout = { id: 'reply-7', contentY: 0, height: 60, viewportY: 0, viewportHeight: 600, offset: 0, contentLength: 4000 };
      await render(data(), 'ready', rootId, '');
      const { viewOffset } = entry()!;
      const place = async (y: number) => {
        (byId('botGroup.row.reply-7') as any).nativeLayout({ nativeEvent: { layout: { y, height: 100 } } });
        h.scroll.onContentSizeChange(390, 4000);
      };
      h.scrollTo.mockClear();
      await act(async () => { h.scroll.onLayout({ nativeEvent: { layout: { height: 600 } } }); await place(1800); });
      expect(h.scrollTo).not.toHaveBeenCalled();
      await act(async () => h.scroll.onLoad());
      expect(h.scrollTo).toHaveBeenLastCalledWith({ y: 1800 - viewOffset, animated: false });
      await act(async () => place(1500));
      expect(h.scrollTo).toHaveBeenLastCalledWith({ y: 1500 - viewOffset, animated: false });
      if (release === 'drag') await act(async () => h.scroll.onScrollBeginDrag());
      else {
        await act(async () => h.scroll.onScroll({ nativeEvent: { contentOffset: { y: 1500 - viewOffset }, contentSize: { height: 4000 }, layoutMeasurement: { height: 600 } } }));
        await click('botGroup.jumpToLatest');
      }
      h.scrollTo.mockClear();
      await act(async () => place(1200));
      expect(h.scrollTo).not.toHaveBeenCalled();
    });

    it('stops at the first reply when every reply is unread and keeps the entry when the read position advances', async () => {
      h.chat.server = true;
      h.chat.threadMeta = { shares: {}, readSeq: '1' };
      await render(data(), 'ready', rootId, '');
      expect(entry()).toMatchObject({ index: 1 });
      expect(byId('botGroup.newMessagesDivider')).toBeNull();
      h.chat.threadMeta = { shares: {}, readSeq: '13' };
      h.scrollToEnd.mockClear();
      await render(data(), 'ready', rootId, '');
      await act(async () => h.scroll.onContentSizeChange(390, 2400));
      expect(entry()).toMatchObject({ index: 1 });
      expect(h.scroll.initialScrollAtEnd).toBe(false);
      expect(h.scrollToEnd).not.toHaveBeenCalled();
    });

    it('opens at the latest reply without a read boundary and moves to the first unread once the boundary arrives before interaction', async () => {
      h.chat.server = true;
      h.chat.threadMeta = undefined;
      await render(data(), 'ready', rootId, '');
      expect(entry()).toBeUndefined();
      expect(h.scroll.initialScrollAtEnd).toBe(true);
      h.chat.threadMeta = { shares: {}, readSeq: '6' };
      await render(data(), 'ready', rootId, '');
      expect(entry()).toMatchObject({ index: 6 });
      expect(h.scroll.initialScrollAtEnd).toBe(false);
      h.chat.threadMeta = { shares: {}, readSeq: '13' };
      await render(data(), 'ready', rootId, '');
      expect(entry()).toMatchObject({ index: 6 });
      expect(byId('botGroup.row.reply-7')?.querySelector('[data-testid="botGroup.newMessagesDivider"]')).not.toBeNull();
    });

    it('keeps a mentioned or searched reply as the entry anchor instead of the unread position', async () => {
      h.chat.server = true;
      h.chat.threadMeta = { shares: {}, readSeq: '6' };
      h.chat.loadOlder = vi.fn(async () => {});
      h.chat = { ...h.chat, state: { kind: 'ready', group: threadGroup({ hasMoreBefore: true, pageOldestSequence: 8, messages: [rootMessage(), ...replies().slice(6)] }) } };
      h.rowWindow = [0, 3];
      await act(async () => root.render(el(BotGroupChatScreen, { groupId: 'g1', deviceId: '', deviceName: '', threadRootId: rootId, messageId: 'reply-11' })));
      expect(entry()).toBeUndefined();
      expect(h.scroll.initialScrollAtEnd).toBe(false);
      expect(h.scrollToItem).toHaveBeenCalledWith(expect.objectContaining({ item: expect.objectContaining({ kind: 'message', value: expect.objectContaining({ id: 'reply-11' }) }), animated: false }));
      h.rowWindow = null;
      h.scrollToEnd.mockClear();
      await act(async () => root.render(el(BotGroupChatScreen, { groupId: 'g1', deviceId: '', deviceName: '', threadRootId: rootId, messageId: 'reply-11' })));
      await act(async () => h.scroll.onContentSizeChange(390, 2400));
      expect(h.scrollToEnd).not.toHaveBeenCalled();
      h.scrollTo.mockClear();
      await act(async () => (byId('botGroup.row.reply-11') as any).nativeLayout({ nativeEvent: { layout: { y: 1000, height: 100 } } }));
      expect(h.scrollTo).toHaveBeenCalledWith(expect.objectContaining({ animated: false }));
      expect(byId('botGroup.highlight.reply-11')).not.toBeNull();
      expect(h.chat.loadOlder).not.toHaveBeenCalled();
      expect(entry()).toBeUndefined();
    });

    it('finds the first unread across a page boundary, without reloading the same page', async () => {
      h.chat.server = true;
      h.chat.verified = true;
      h.chat.threadMeta = { shares: {}, readSeq: '3' };
      h.chat.loadOlder = vi.fn(async () => {});
      const latest = threadGroup({ hasMoreBefore: true, pageOldestSequence: 8, messages: [rootMessage(), ...replies().slice(6)] });
      await render(latest, 'ready', rootId, '');
      await render(latest, 'ready', rootId, '');
      expect(h.chat.loadOlder).toHaveBeenCalledTimes(1);
      await render(data(), 'ready', rootId, '');
      expect(entry()).toMatchObject({ index: 3 });
      expect(byId('botGroup.row.reply-4')?.querySelector('[data-testid="botGroup.newMessagesDivider"]')).not.toBeNull();
      expect(h.chat.loadOlder).toHaveBeenCalledTimes(1);
    });

    it('bounds entry backfill', async () => {
      h.chat.server = true;
      h.chat.verified = true;
      h.chat.threadMeta = { shares: {}, readSeq: '1' };
      h.chat.loadOlder = vi.fn(async () => {});
      const page = (first: number) => threadGroup({ hasMoreBefore: true, pageOldestSequence: first, messages: [rootMessage(), ...replies().slice(first - 2)] });
      for (let first = 12; first >= 12 - CHAT_LOAD_MAX_BACKFILL_PAGES; first--) {
        await render(page(first), 'ready', rootId, '');
        h.chat.loadingOlder = true;
        await render(page(first), 'ready', rootId, '');
        h.chat.loadingOlder = false;
        expect(entry()).toMatchObject({ index: 1 });
      }
      expect(h.chat.loadOlder).toHaveBeenCalledTimes(CHAT_LOAD_MAX_BACKFILL_PAGES);
    });

    const pageFrom = (first: number) => threadGroup({ hasMoreBefore: true, pageOldestSequence: first, messages: [rootMessage(), ...replies().slice(first - 2)] });
    const earlierPage = () => pageFrom(8);
    const flush = async () => { for (let i = 0; i < 4; i++) await act(async () => {}); };
    const pendingOlder = () => {
      type Options = { commit?: () => boolean; stale?: () => void };
      const calls: Array<{ options?: Options; fail: () => void; discard: () => void; apply: () => boolean | undefined }> = [];
      h.chat.loadOlder = vi.fn((options?: Options) => new Promise<void>((resolve, reject) => {
        calls.push({ options, fail: () => reject(new Error('CHAT_READ_FAILED')), discard: () => { options?.stale?.(); resolve(); }, apply: () => { const committed = options?.commit?.(); resolve(); return committed; } });
      }));
      return calls;
    };
    const liveUpdate = (page: BotGroupRemoteChatData) => ({ ...page, messages: [...page.messages,
      message('reply-14', 14, { threadRootId: rootId, serverSequence: '14', isSelf: false, content: 'Live reply' })] });

    const withRichAnswer = (page: BotGroupRemoteChatData, id: string) => {
      const content = '```cindy-ui\n' + JSON.stringify({ seq: 1, version: 1, op: 'create', id: 'submit', kind: 'button', props: { label: 'Reply', send: 'Visible rich reply' } }) + '\n```';
      return { ...page, messages: page.messages.map(item => item.id === id ? { ...item, authorBotId: 'mimi', content } : item) };
    };
    const clampAtTail = async () => {
      h.listAtEnd = true;
      await act(async () => {
        h.scroll.onLayout({ nativeEvent: { layout: { height: 600 } } });
        h.scroll.onContentSizeChange(390, 450);
        h.scroll.onLoad();
      });
      await act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => resolve())); });
    };
    const scrollToTail = (height: number) => act(async () => h.scroll.onScroll({ nativeEvent: {
      contentOffset: { y: Math.max(0, height - 600) }, contentSize: { height }, layoutMeasurement: { height: 600 },
    } }));
    const startReceipts = (readSeq: string) => {
      h.chat.server = true;
      h.chat.verified = true;
      h.chat.threadMeta = { shares: {}, readSeq };
      h.chat.markRead = vi.fn(async () => {});
      return pendingOlder();
    };

    it('defers read receipts at a clamped tail through retries and page changes until entry backfill succeeds', async () => {
      const calls = startReceipts('3');
      await render(pageFrom(13), 'ready', rootId, '');
      expect(calls).toHaveLength(1);
      await clampAtTail();
      await act(async () => calls[0]!.discard());
      await flush();
      expect(calls).toHaveLength(2);
      await clampAtTail();
      await render(pageFrom(12), 'ready', rootId, '');
      await clampAtTail();
      await act(async () => { expect(calls[1]!.apply()).toBe(true); });
      await flush();
      expect(calls).toHaveLength(3);
      await clampAtTail();
      await scrollToTail(450);
      expect(h.chat.markRead).not.toHaveBeenCalled();
      await render(data(), 'ready', rootId, '');
      await act(async () => { expect(calls[2]!.apply()).toBe(false); });
      h.listAtEnd = false;
      await act(async () => {
        h.scroll.onLayout({ nativeEvent: { layout: { height: 600 } } });
        h.scroll.onContentSizeChange(390, 2400);
        h.scroll.onLoad();
      });
      expect(entry()).toMatchObject({ index: 3 });
      expect(h.chat.markRead).not.toHaveBeenCalled();
      await scrollToTail(2400);
      expect(h.chat.markRead).toHaveBeenLastCalledWith(replies().map(reply => reply.id));
    });

    it('defers read receipts before a cached thread page is verified', async () => {
      const calls = startReceipts('3');
      h.chat.verified = false;
      await render(pageFrom(13), 'ready', rootId, '');
      await clampAtTail();
      expect(calls).toHaveLength(0);
      expect(h.chat.markRead).not.toHaveBeenCalled();
      h.chat.verified = true;
      await render(pageFrom(13), 'ready', rootId, '');
      await clampAtTail();
      expect(calls).toHaveLength(1);
      expect(h.chat.markRead).not.toHaveBeenCalled();
    });

    it('does not advance a fully visible cached thread before its read position is verified', async () => {
      const calls = startReceipts('3');
      h.chat.verified = false;
      await render(data(6), 'ready', rootId, '');
      await clampAtTail();
      expect(h.chat.markRead).not.toHaveBeenCalled();
      Object.assign(h.chat, { verified: true, threadMeta: { shares: {}, readSeq: '6' } });
      await render(data(6), 'ready', rootId, '');
      await clampAtTail();
      expect(entry()).toMatchObject({ index: 6 });
      expect(h.chat.markRead).toHaveBeenLastCalledWith(replies(6).map(reply => reply.id));
      expect(calls).toHaveLength(0);
    });

    it('acknowledges a measured cached tail when verification reuses the same page without another layout', async () => {
      startReceipts('3');
      Object.assign(h.chat, { verified: false, state: { kind: 'ready', group: data(6) } });
      const show = () => act(async () => root.render(el(BotGroupChatScreen, {
        groupId: 'g1', deviceId: '', deviceName: '', threadRootId: rootId,
      })));
      await show();
      await clampAtTail();
      expect(h.chat.markRead).not.toHaveBeenCalled();
      h.chat.verified = true;
      await show();
      await act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => resolve())); });
      expect(h.chat.markRead).toHaveBeenCalledWith(replies(6).map(reply => reply.id));
    });

    describe('when a fully visible thread changes without a size or scroll event', () => {
      const frames = () => act(async () => {
        for (let i = 0; i < 12; i++) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      });
      const ids = (last: number) => replies(last).map(reply => reply.id);
      const openAtTail = async (verified: boolean) => {
        startReceipts('3');
        h.chat.verified = verified;
        h.nativeRows = { height: 70 };
        await render(data(6), 'ready', rootId, '');
        await clampAtTail();
        await frames();
      };

      it('acknowledges the tail when verification publishes an equal page', async () => {
        await openAtTail(false);
        expect(h.chat.markRead).not.toHaveBeenCalled();
        const before = entry();
        h.chat.verified = true;
        await render(data(6), 'ready', rootId, '');
        await frames();
        expect(entry()).toEqual(before);
        expect(h.chat.markRead).toHaveBeenLastCalledWith(ids(6));
      });

      it('acknowledges an appended reply that still fits', async () => {
        await openAtTail(true);
        expect(h.chat.markRead).toHaveBeenLastCalledWith(ids(6));
        await render(data(7), 'ready', rootId, '');
        await frames();
        expect(h.chat.markRead).toHaveBeenLastCalledWith(ids(7));
      });

      it('waits for rows to settle and resumes from a later row layout', async () => {
        await openAtTail(true);
        h.chat.markRead.mockClear();
        h.nativeRows = { height: 70, gapBefore: 'reply-8' };
        await render(data(7), 'ready', rootId, '');
        await frames();
        expect(h.chat.markRead).not.toHaveBeenCalled();
        h.nativeRows = { height: 70 };
        await act(async () => (byId('botGroup.row.reply-8') as any).nativeLayout({ nativeEvent: { layout: { y: 490, height: 70 } } }));
        await frames();
        expect(h.chat.markRead).toHaveBeenLastCalledWith(ids(7));
      });

      it('does not acknowledge an appended reply below the viewport', async () => {
        await openAtTail(true);
        h.chat.markRead.mockClear();
        await render(data(10), 'ready', rootId, '');
        await frames();
        expect(h.chat.markRead).not.toHaveBeenCalled();
      });

      it('does not acknowledge after the reader scrolls up', async () => {
        await openAtTail(true);
        await act(async () => h.scroll.onScroll({ nativeEvent: {
          contentOffset: { y: 100 }, contentSize: { height: 1400 }, layoutMeasurement: { height: 600 },
        } }));
        h.chat.markRead.mockClear();
        await render(data(7), 'ready', rootId, '');
        await frames();
        expect(h.chat.markRead).not.toHaveBeenCalled();
      });

      it('acknowledges a reply received in the background only after returning', async () => {
        await openAtTail(true);
        h.chat.markRead.mockClear();
        await act(async () => { h.appState = 'background'; h.appStateListeners.forEach(listener => listener(h.appState)); });
        await render(data(7), 'ready', rootId, '');
        await frames();
        expect(h.chat.markRead).not.toHaveBeenCalled();
        await act(async () => { h.appState = 'active'; h.appStateListeners.forEach(listener => listener(h.appState)); });
        await frames();
        expect(h.chat.markRead).toHaveBeenLastCalledWith(ids(7));
      });

      it('does not reuse the measured tail for another thread', async () => {
        await openAtTail(true);
        h.chat.markRead.mockClear();
        const other = 'other-root';
        await render(threadGroup({ messages: [message(other, 20, { serverSequence: '20' }),
          message('other-reply', 21, { threadRootId: other, serverSequence: '21', isSelf: false })] }), 'ready', other, '');
        await frames();
        expect(h.chat.markRead).not.toHaveBeenCalled();
      });
    });

    it('skips stale backfill when the verified first unread is already in the cached page', async () => {
      const calls = startReceipts('3');
      h.chat.verified = false;
      await render(pageFrom(8), 'ready', rootId, '');
      expect(calls).toHaveLength(0);
      Object.assign(h.chat, { verified: true, threadMeta: { shares: {}, readSeq: '10' } });
      await render(pageFrom(8), 'ready', rootId, '');
      expect(calls).toHaveLength(0);
      expect(entry()).toMatchObject({ index: 4 });
      expect(byId('botGroup.row.reply-11')?.querySelector('[data-testid="botGroup.newMessagesDivider"]')).toBeTruthy();
    });

    it('marks the visible tail immediately when no entry backfill is needed', async () => {
      const calls = startReceipts('12');
      await render(pageFrom(13), 'ready', rootId, '');
      await clampAtTail();
      expect(calls).toHaveLength(0);
      expect(h.chat.markRead).toHaveBeenLastCalledWith(['reply-13']);
    });

    it('marks the visible tail after entry backfill reaches its page limit', async () => {
      const calls = startReceipts('1');
      const last = 13 - CHAT_LOAD_MAX_BACKFILL_PAGES;
      await render(pageFrom(13), 'ready', rootId, '');
      for (let first = 12; first >= last; first--) {
        await clampAtTail();
        await render(pageFrom(first), 'ready', rootId, '');
        await act(async () => { expect(calls.at(-1)!.apply()).toBe(true); });
        await flush();
      }
      expect(calls).toHaveLength(CHAT_LOAD_MAX_BACKFILL_PAGES);
      expect(h.chat.markRead).not.toHaveBeenCalled();
      await clampAtTail();
      expect(h.chat.markRead).toHaveBeenLastCalledWith(replies().slice(last - 2).map(reply => reply.id));
    });

    it.each(['failure', 'retry limit'] as const)('waits for the next visible tail before marking read after entry backfill ends by %s', async reason => {
      const calls = startReceipts('3');
      await render(pageFrom(13), 'ready', rootId, '');
      await clampAtTail();
      if (reason === 'failure') await act(async () => calls[0]!.fail());
      else for (let attempt = 0; attempt < 3; attempt++) {
        await act(async () => calls[attempt]!.discard());
        await flush();
      }
      await render(pageFrom(13), 'ready', rootId, '');
      await clampAtTail();
      expect(calls).toHaveLength(reason === 'failure' ? 1 : 3);
      expect(h.chat.markRead).not.toHaveBeenCalled();
      await scrollToTail(450);
      expect(h.chat.markRead).toHaveBeenLastCalledWith(['reply-13']);
    });

    it.each(['composer', 'rich answer', 'jump to latest', 'drag'] as const)('resumes read receipts after %s cancels entry backfill', async action => {
      const calls = startReceipts('3');
      await render(withRichAnswer(pageFrom(13), 'reply-13'), 'ready', rootId, '');
      await clampAtTail();
      expect(calls).toHaveLength(1);
      expect(h.chat.markRead).not.toHaveBeenCalled();
      if (action === 'composer') {
        await act(async () => h.row.onChangeText('My reply'));
        await click('botGroup.composer.send');
      } else if (action === 'rich answer') await click('rich-group-send');
      else if (action === 'jump to latest') {
        await act(async () => h.scroll.onScroll({ nativeEvent: {
          contentOffset: { y: 100 }, contentSize: { height: 1400 }, layoutMeasurement: { height: 600 },
        } }));
        expect(h.chat.markRead).not.toHaveBeenCalled();
        await click('botGroup.jumpToLatest');
      } else await act(async () => h.scroll.onScrollBeginDrag());
      await act(async () => h.scroll.onContentSizeChange(390, 450));
      expect(h.chat.markRead).toHaveBeenLastCalledWith(['reply-13']);
      await act(async () => { expect(calls[0]!.apply()).toBe(false); });
      expect(calls).toHaveLength(1);
    });

    it('retries entry backfill after a live update discards the fetched page and then finds the earlier first unread', async () => {
      h.chat.server = true;
      h.chat.verified = true;
      h.chat.threadMeta = { shares: {}, readSeq: '3' };
      const calls = pendingOlder();
      await render(earlierPage(), 'ready', rootId, '');
      expect(calls).toHaveLength(1);
      await render(liveUpdate(earlierPage()), 'ready', rootId, '');
      await act(async () => calls[0]!.discard());
      await flush();
      expect(calls).toHaveLength(2);
      expect(entry()).toMatchObject({ index: 1 });
      await act(async () => { expect(calls[1]!.apply()).toBe(true); });
      await render(liveUpdate(data()), 'ready', rootId, '');
      await flush();
      expect(calls).toHaveLength(2);
      expect(entry()).toMatchObject({ index: 3 });
      expect(byId('botGroup.row.reply-4')?.querySelector('[data-testid="botGroup.newMessagesDivider"]')).not.toBeNull();
    });

    it('stops retrying entry backfill after a bounded number of discarded pages', async () => {
      h.chat.server = true;
      h.chat.verified = true;
      h.chat.threadMeta = { shares: {}, readSeq: '3' };
      const calls = pendingOlder();
      await render(earlierPage(), 'ready', rootId, '');
      for (let attempt = 0; attempt < 5 && calls[attempt]; attempt++) {
        await render(liveUpdate(earlierPage()), 'ready', rootId, '');
        await act(async () => calls[attempt]!.discard());
        await flush();
      }
      expect(calls).toHaveLength(3);
      await render(liveUpdate(earlierPage()), 'ready', rootId, '');
      await flush();
      expect(calls).toHaveLength(3);
      expect(entry()).toMatchObject({ index: 1 });
    });

    it('keeps a page cursor published during a pending entry backfill available until that request finishes', async () => {
      h.chat.server = true;
      h.chat.verified = true;
      h.chat.threadMeta = { shares: {}, readSeq: '3' };
      const calls = pendingOlder();
      await render(earlierPage(), 'ready', rootId, '');
      expect(calls).toHaveLength(1);
      await render(liveUpdate(pageFrom(6)), 'ready', rootId, '');
      await flush();
      expect(calls).toHaveLength(1);
      await act(async () => calls[0]!.discard());
      await flush();
      expect(calls).toHaveLength(2);
      await act(async () => { expect(calls[1]!.apply()).toBe(true); });
      await render(liveUpdate(data()), 'ready', rootId, '');
      await flush();
      expect(calls).toHaveLength(2);
      expect(entry()).toMatchObject({ index: 3 });
      expect(byId('botGroup.row.reply-4')?.querySelector('[data-testid="botGroup.newMessagesDivider"]')).not.toBeNull();
    });

    it('replaces a discarded last backfill page with the current cursor without exceeding the page budget', async () => {
      h.chat.server = true;
      h.chat.verified = true;
      h.chat.threadMeta = { shares: {}, readSeq: '1' };
      const calls = pendingOlder();
      const last = 13 - CHAT_LOAD_MAX_BACKFILL_PAGES;
      for (let first = 12; first >= last; first--) {
        await render(pageFrom(first), 'ready', rootId, '');
        expect(calls).toHaveLength(13 - first);
        if (first > last) await act(async () => { expect(calls.at(-1)!.apply()).toBe(true); });
      }
      await render(liveUpdate(pageFrom(last - 1)), 'ready', rootId, '');
      expect(calls).toHaveLength(CHAT_LOAD_MAX_BACKFILL_PAGES);
      await act(async () => calls.at(-1)!.discard());
      await flush();
      expect(calls).toHaveLength(CHAT_LOAD_MAX_BACKFILL_PAGES + 1);
      await act(async () => { expect(calls.at(-1)!.apply()).toBe(true); });
      await render(liveUpdate(pageFrom(last - 2)), 'ready', rootId, '');
      await flush();
      expect(calls).toHaveLength(CHAT_LOAD_MAX_BACKFILL_PAGES + 1);
    });

    it.each(['composer', 'rich answer'] as const)('stays at the latest reply when sending from the %s during entry backfill', async source => {
      h.chat.server = true;
      h.chat.verified = true;
      h.chat.threadMeta = { shares: {}, readSeq: '3' };
      const calls = pendingOlder();
      await render(withRichAnswer(earlierPage(), 'reply-9'), 'ready', rootId, '');
      expect(calls).toHaveLength(1);
      expect(entry()).toMatchObject({ index: 1 });
      const timeline = byId('botGroup.timeline');
      if (source === 'composer') {
        await act(async () => h.row.onChangeText('My reply'));
        await click('botGroup.composer.send');
      } else await click('rich-group-send');
      expect(h.chat.act).toHaveBeenCalledWith('send', expect.objectContaining({ text: source === 'composer' ? 'My reply' : 'Visible rich reply' }));
      await act(async () => { expect(calls[0]!.apply()).toBe(false); });
      h.scrollToEnd.mockClear();
      const latest = withRichAnswer(data(), 'reply-9');
      await render({ ...latest, messages: [...latest.messages,
        message('own-reply', 14, { threadRootId: rootId, serverSequence: '14', authorKind: 'user', isSelf: true, content: 'My reply' })] }, 'ready', rootId, '');
      await act(async () => h.scroll.onContentSizeChange(390, 2400));
      expect(byId('botGroup.row.own-reply')).not.toBeNull();
      expect(byId('botGroup.timeline')).toBe(timeline);
      expect(h.scrollToEnd).toHaveBeenCalledWith({ animated: false });
      expect(calls).toHaveLength(1);
    });

    it('drops an entry backfill page that arrives after the reader starts dragging and keeps manual paging anchored', async () => {
      h.chat.server = true;
      h.chat.verified = true;
      h.chat.threadMeta = { shares: {}, readSeq: '3' };
      const calls = pendingOlder();
      await render(earlierPage(), 'ready', rootId, '');
      expect(calls).toHaveLength(1);
      h.chat.loadingOlder = true;
      await render(earlierPage(), 'ready', rootId, '');
      const timeline = byId('botGroup.timeline');
      const layout = (id: string, y: number) => (byId(`botGroup.row.${id}`) as any).nativeLayout({ nativeEvent: { layout: { y, height: 100 } } });
      await act(async () => {
        layout(rootId, 0); layout('reply-8', 200); layout('reply-9', 300);
        h.scroll.onLayout({ nativeEvent: { layout: { height: 600 } } }); h.scroll.onContentSizeChange(390, 1600); h.scroll.onLoad();
      });
      const event = { nativeEvent: { contentOffset: { y: 120 }, contentSize: { height: 1600 }, layoutMeasurement: { height: 600 } } };
      await act(async () => { h.scroll.onScrollBeginDrag(); h.scroll.onScroll(event); });
      expect(calls).toHaveLength(1);
      h.chat.loadingOlder = false;
      await act(async () => { expect(calls[0]!.apply()).toBe(false); });
      await render(earlierPage(), 'ready', rootId, '');
      await flush();
      expect(calls).toHaveLength(1);
      expect(byId('botGroup.timeline')).toBe(timeline);
      await act(async () => h.scroll.onScroll(event));
      expect(calls).toHaveLength(2);
      expect(calls[1]!.options).toBeUndefined();
      h.scrollTo.mockClear();
      await render(data(), 'ready', rootId, '');
      await act(async () => { layout('reply-8', 800); calls[1]!.apply(); });
      expect(h.scrollTo).toHaveBeenLastCalledWith({ y: 720, animated: false });
      expect(byId('botGroup.timeline')).toBe(timeline);
    });

    it('reapplies the entry position when backfill prepends only read replies before the same first unread', async () => {
      h.chat.server = true;
      h.chat.verified = true;
      h.chat.threadMeta = { shares: {}, readSeq: '6' };
      h.chat.loadOlder = vi.fn(async () => {});
      const readOnlyPage = threadGroup({ hasMoreBefore: true, pageOldestSequence: 4, messages: [rootMessage(), ...replies().slice(2, 5), ...replies().slice(6)] });
      await render(earlierPage(), 'ready', rootId, '');
      expect(entry()).toMatchObject({ index: 1 });
      expect(h.chat.loadOlder).toHaveBeenCalledTimes(1);
      const timeline = byId('botGroup.timeline');
      await render(readOnlyPage, 'ready', rootId, '');
      expect(byId('botGroup.timeline')).not.toBe(timeline);
      expect(entry()).toMatchObject({ index: 4 });
      expect(byId('botGroup.row.reply-8')?.querySelector('[data-testid="botGroup.newMessagesDivider"]')).not.toBeNull();
      expect(h.chat.loadOlder).toHaveBeenCalledTimes(1);
      const settled = byId('botGroup.timeline');
      await render(liveUpdate(readOnlyPage), 'ready', rootId, '');
      expect(byId('botGroup.timeline')).toBe(settled);
    });

    it('does not remount the list for a prepend after the reader has interacted', async () => {
      h.chat.server = true;
      h.chat.verified = true;
      h.chat.threadMeta = { shares: {}, readSeq: '6' };
      h.chat.loadOlder = vi.fn(async () => {});
      await render(earlierPage(), 'ready', rootId, '');
      const timeline = byId('botGroup.timeline');
      await act(async () => { h.scroll.onScrollBeginDrag(); });
      await render(threadGroup({ hasMoreBefore: true, pageOldestSequence: 4, messages: [rootMessage(), ...replies().slice(2, 5), ...replies().slice(6)] }), 'ready', rootId, '');
      expect(byId('botGroup.timeline')).toBe(timeline);
      expect(h.chat.loadOlder).toHaveBeenCalledTimes(1);
    });

    it('keeps the older-reply paging anchor and live updates after entering at the first unread reply', async () => {
      h.chat.server = true;
      h.chat.threadMeta = { shares: {}, readSeq: '6' };
      let finish!: () => void;
      h.chat.loadOlder = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
      const initial = threadGroup({ hasMoreBefore: true, messages: [{ ...rootMessage(), serverSequence: '1', replyCount: 12 }, ...replies().slice(3)] });
      await render(initial, 'ready', rootId, '');
      expect(entry()).toMatchObject({ index: 3 });
      const layout = (id: string, y: number) => (byId(`botGroup.row.${id}`) as any).nativeLayout({ nativeEvent: { layout: { y, height: 100 } } });
      await act(async () => {
        layout(rootId, 0); layout('reply-5', 200); layout('reply-6', 300); layout('reply-7', 400);
        h.scroll.onLayout({ nativeEvent: { layout: { height: 600 } } }); h.scroll.onContentSizeChange(390, 1600); h.scroll.onLoad();
      });
      const event = { nativeEvent: { contentOffset: { y: 120 }, contentSize: { height: 1600 }, layoutMeasurement: { height: 600 } } };
      await act(async () => { h.scroll.onScrollBeginDrag(); h.scroll.onScroll(event); });
      expect(h.chat.loadOlder).toHaveBeenCalledTimes(1);
      h.scrollTo.mockClear();
      await render({ ...initial, messages: [initial.messages[0]!, ...replies()] }, 'ready', rootId, '');
      await act(async () => { layout('reply-5', 500); finish(); });
      expect(h.scrollTo).toHaveBeenLastCalledWith({ y: 420, animated: false });
      expect(entry()).toMatchObject({ index: 6 });
      h.scrollToEnd.mockClear();
      await render({ ...initial, messages: [initial.messages[0]!, ...replies(), message('reply-14', 14, { threadRootId: rootId, serverSequence: '14', isSelf: false, content: 'Live reply' })] }, 'ready', rootId, '');
      await act(async () => h.scroll.onContentSizeChange(390, 1800));
      expect(byId('botGroup.row.reply-14')).not.toBeNull();
      expect(h.scrollToEnd).not.toHaveBeenCalled();
      expect(entry()).toMatchObject({ index: 6 });
    });

    describe('older-reply paging while the reader keeps scrolling', () => {
      const scrollEvent = (y: number, height = 1600) => ({ nativeEvent: { contentOffset: { y }, contentSize: { height }, layoutMeasurement: { height: 600 } } });
      const layout = (id: string, y: number, height = 100) => (byId(`botGroup.row.${id}`) as any).nativeLayout({ nativeEvent: { layout: { y, height } } });
      const prependBy = 300;
      const initial = () => threadGroup({ hasMoreBefore: true, messages: [{ ...rootMessage(), serverSequence: '1', replyCount: 12 }, ...replies().slice(3)] });
      const withQuote = () => { const page = initial(); return { ...page, messages: page.messages.map(item => item.id === 'reply-6'
        ? { ...item, quote: { messageId: 'reply-5', authorName: '小满', authorKind: 'bot' as const, excerpt: 'Reply 5', attachmentCount: 0, attachmentName: null, sequence: 5 } } : item) }; };
      const prepended = () => ({ ...initial(), messages: [initial().messages[0]!, ...replies()] });
      const offsets = () => h.scrollTo.mock.calls.map(([args]) => args.y);

      async function startPagingAt(offset: number, page = initial) {
        h.chat.server = true;
        h.chat.threadMeta = { shares: {}, readSeq: '6' };
        let finish!: () => void;
        let fail!: (error: Error) => void;
        h.chat.loadOlder = vi.fn(() => new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; }));
        await render(page(), 'ready', rootId, '');
        await act(async () => {
          layout(rootId, 0); layout('reply-5', 200); layout('reply-6', 300); layout('reply-7', 400);
          h.scroll.onLayout({ nativeEvent: { layout: { height: 600 } } }); h.scroll.onContentSizeChange(390, 1600); h.scroll.onLoad();
          h.scroll.onScrollBeginDrag(); h.scroll.onScroll(scrollEvent(offset)); h.scroll.onScrollEndDrag(scrollEvent(offset));
        });
        expect(h.chat.loadOlder).toHaveBeenCalledTimes(1);
        h.scrollTo.mockClear();
        return { finish, fail };
      }

      it('keeps the reading position when the reader does not scroll again', async () => {
        const { finish } = await startPagingAt(120);
        await render(prepended(), 'ready', rootId, '');
        await act(async () => { layout('reply-5', 200 + prependBy); finish(); });
        expect(offsets()).toEqual([120 + prependBy]);
      });

      it('keeps the position the reader moved to while the older page was loading', async () => {
        const { finish } = await startPagingAt(120);
        await act(async () => { h.scroll.onScrollBeginDrag(); h.scroll.onScroll(scrollEvent(150)); h.scroll.onScrollEndDrag(scrollEvent(150)); });
        expect(h.chat.loadOlder).toHaveBeenCalledTimes(1);
        await render(prepended(), 'ready', rootId, '');
        await act(async () => { layout('reply-5', 200 + prependBy); finish(); });
        expect(offsets()).toEqual([150 + prependBy]);
      });

      it('follows several upward drags and a drag back downward while the older page is loading', async () => {
        const { finish } = await startPagingAt(120);
        await act(async () => { h.scroll.onScrollBeginDrag(); h.scroll.onScroll(scrollEvent(90)); h.scroll.onScrollEndDrag(scrollEvent(90)); });
        await act(async () => { h.scroll.onScrollBeginDrag(); h.scroll.onScroll(scrollEvent(40)); h.scroll.onScrollEndDrag(scrollEvent(40)); });
        await act(async () => { h.scroll.onScrollBeginDrag(); h.scroll.onScroll(scrollEvent(210)); h.scroll.onScrollEndDrag(scrollEvent(210)); });
        await render(prepended(), 'ready', rootId, '');
        await act(async () => { layout('reply-5', 200 + prependBy); finish(); });
        expect(offsets()).toEqual([210 + prependBy]);
      });

      it('does not pull the list while the reader is dragging', async () => {
        const { finish } = await startPagingAt(120);
        await act(async () => { h.scroll.onScrollBeginDrag(); h.scroll.onScroll(scrollEvent(150)); });
        await render(prepended(), 'ready', rootId, '');
        await act(async () => { layout('reply-5', 200 + prependBy); finish(); });
        expect(h.scrollTo).not.toHaveBeenCalled();
        await act(async () => { h.scroll.onScrollEndDrag(scrollEvent(150)); });
        await act(async () => { layout('reply-5', 200 + prependBy); });
        expect(h.scrollTo).not.toHaveBeenCalled();
      });

      it('does not pull the list while the reader is coasting after a flick that started the page', async () => {
        const { finish } = await startPagingAt(120);
        await act(async () => { h.scroll.onMomentumScrollBegin(); h.scroll.onScroll(scrollEvent(60)); });
        await render(prepended(), 'ready', rootId, '');
        await act(async () => { layout('reply-5', 200 + prependBy); finish(); });
        expect(h.scrollTo).not.toHaveBeenCalled();
        await act(async () => { h.scroll.onMomentumScrollEnd(scrollEvent(40)); });
        await act(async () => { layout('reply-5', 200 + prependBy); });
        expect(h.scrollTo).not.toHaveBeenCalled();
      });

      it('compensates once the reader lets go after dragging during the page load', async () => {
        const { finish } = await startPagingAt(120);
        await act(async () => { h.scroll.onScrollBeginDrag(); h.scroll.onScroll(scrollEvent(150)); });
        await act(async () => { h.scroll.onScrollEndDrag(scrollEvent(150)); });
        await render(prepended(), 'ready', rootId, '');
        await act(async () => { layout('reply-5', 200 + prependBy); finish(); });
        expect(offsets()).toEqual([150 + prependBy]);
      });

      it('compensates once when the anchor row reports the same layout again', async () => {
        const { finish } = await startPagingAt(120);
        await render(prepended(), 'ready', rootId, '');
        await act(async () => { layout('reply-5', 200 + prependBy); finish(); });
        await act(async () => { layout('reply-5', 200 + prependBy); layout('reply-5', 200 + prependBy); });
        await act(async () => { layout('reply-5', 520); });
        expect(offsets()).toEqual([120 + prependBy]);
      });

      it('drops the stale anchor when the older page fails and uses the position at retry', async () => {
        const { fail } = await startPagingAt(120);
        await act(async () => { fail(new Error('CHAT_READ_FAILED')); });
        await act(async () => { h.scroll.onScrollBeginDrag(); h.scroll.onScroll(scrollEvent(80)); h.scroll.onScrollEndDrag(scrollEvent(80)); });
        h.scrollTo.mockClear();
        await click('botGroup.thread.retryOlder');
        expect(h.chat.loadOlder).toHaveBeenCalledTimes(2);
        await act(async () => { h.scroll.onScrollBeginDrag(); h.scroll.onScroll(scrollEvent(30)); h.scroll.onScrollEndDrag(scrollEvent(30)); });
        await render(prepended(), 'ready', rootId, '');
        await act(async () => { layout('reply-5', 200 + prependBy); });
        expect(offsets()).toEqual([30 + prependBy]);
      });

      it('compensates by the anchor row alone when a live reply and a taller image arrive with the older page', async () => {
        const { finish } = await startPagingAt(120);
        const page = prepended();
        const withLive = { ...page, messages: [...page.messages,
          message('reply-14', 14, { threadRootId: rootId, serverSequence: '14', isSelf: false, content: 'Live reply' })] };
        await render(withLive, 'ready', rootId, '');
        await act(async () => { layout('reply-6', 300 + prependBy); layout('reply-6', 300 + prependBy + 80); });
        expect(h.scrollTo).not.toHaveBeenCalled();
        await act(async () => { layout('reply-5', 200 + prependBy); finish(); });
        expect(offsets()).toEqual([120 + prependBy]);
        h.scrollToEnd.mockClear();
        await act(async () => { layout('reply-14', 1300); h.scroll.onContentSizeChange(390, 2000); });
        expect(offsets()).toEqual([120 + prependBy]);
        expect(h.scrollToEnd).not.toHaveBeenCalled();
      });

      it('measures the prepend from the anchor row while a streaming reply above it grows', async () => {
        const { finish } = await startPagingAt(120);
        await act(async () => { layout(rootId, 0, 180); });
        await render(prepended(), 'ready', rootId, '');
        await act(async () => { layout(rootId, 0, 180); });
        expect(h.scrollTo).not.toHaveBeenCalled();
        await act(async () => { layout('reply-5', 200 + prependBy + 80); finish(); });
        expect(offsets()).toEqual([120 + prependBy + 80]);
      });

      it.each(['reported', 'not reported yet', 'not made'])('counts the sidebar rewrap once when an older page lands with its correction %s', async correction => {
        h.paneEdge = 0;
        const { finish } = await startPagingAt(120);
        h.nativeMentionLayout = { id: 'reply-5', contentY: 0, height: 400, viewportY: 100, viewportHeight: 600, offset: 120, contentLength: 1600,
          start: correction === 'not made' ? undefined : 1 };
        await act(async () => { layout(rootId, 0, 130); layout('reply-5', 230); });
        h.syncLayout = () => { layout(rootId, 0, 190); layout('reply-5', 290); };
        h.paneEdge = 280;
        await render(initial(), 'ready', rootId, '');
        h.syncLayout = () => {};
        expect(h.nativeMentionLayout.offset).toBe(correction === 'not made' ? 120 : 180);
        if (correction === 'reported') await act(async () => { h.scroll.onScroll(scrollEvent(180)); });
        h.scrollTo.mockClear();
        await render(prepended(), 'ready', rootId, '');
        await act(async () => { layout('reply-5', 290 + prependBy); finish(); });
        expect(offsets()).toEqual([510]);
      });

      it('leaves the reading row to the page when one older reply lands in the same commit as the sidebar', async () => {
        h.paneEdge = 0;
        const { finish } = await startPagingAt(120);
        await act(async () => { h.scroll.onScrollBeginDrag(); h.scroll.onScroll(scrollEvent(310)); h.scroll.onScrollEndDrag(scrollEvent(310)); });
        const headerInset = 84;
        const rowsAt = (messages: { id: string }[], first: number) => ({ ids: messages.map(item => item.id),
          tops: messages.map((_, index) => index && first - headerInset + (index - 1) * 100) });
        h.nativeMentionLayout = { id: 'reply-5', contentY: 0, height: 100, viewportY: 100, viewportHeight: 600, offset: 310, contentLength: 1600, start: 2,
          rows: rowsAt(initial().messages, 200) };
        const page = initial();
        const landed = { ...page, messages: [page.messages[0]!, replies()[2]!, ...page.messages.slice(1)] };
        h.syncLayout = () => { Object.assign(h.nativeMentionLayout!, { contentLength: 1760, rows: rowsAt(landed.messages, 260) }); };
        h.paneEdge = 280;
        await render(landed, 'ready', rootId, '');
        h.syncLayout = () => {};
        expect(h.nativeMentionLayout.offset).toBe(310);
        await act(async () => { layout('reply-5', 360); finish(); });
        expect(offsets()).toEqual([470]);
      });

      it('compensates each older page once in turn', async () => {
        const { finish } = await startPagingAt(120);
        const onePage = prepended();
        await render(onePage, 'ready', rootId, '');
        await act(async () => { layout('reply-5', 200 + prependBy); finish(); });
        expect(offsets()).toEqual([120 + prependBy]);
        await act(async () => { layout('reply-6', 300 + prependBy); layout('reply-7', 400 + prependBy); });
        let finishSecond!: () => void;
        h.chat.loadOlder = vi.fn(() => new Promise<void>(resolve => { finishSecond = resolve; }));
        await render(onePage, 'ready', rootId, '');
        h.scrollTo.mockClear();
        await act(async () => { h.scroll.onScrollBeginDrag(); h.scroll.onScroll(scrollEvent(200)); h.scroll.onScrollEndDrag(scrollEvent(200)); });
        expect(h.chat.loadOlder).toHaveBeenCalledTimes(1);
        const twoPages = { ...onePage, hasMoreBefore: false, messages: [onePage.messages[0]!,
          message('reply-0', 0, { threadRootId: rootId, serverSequence: '0', isSelf: false, content: 'Older still' }), ...onePage.messages.slice(1)] };
        await render(twoPages, 'ready', rootId, '');
        await act(async () => { layout('reply-5', 200 + prependBy + 250); finishSecond(); });
        expect(offsets()).toEqual([200 + 250]);
        await act(async () => { layout('reply-5', 200 + prependBy + 250); });
        expect(offsets()).toEqual([200 + 250]);
      });

      it('does not compensate for the previous topic after the reader leaves it', async () => {
        const { finish } = await startPagingAt(120);
        const otherRoot = '33333333-3333-4333-8333-333333333333';
        await render(threadGroup({ hasMoreBefore: true, messages: [{ ...rootMessage(), id: otherRoot, sequence: 50, serverSequence: '50' },
          message('other-reply', 51, { threadRootId: otherRoot, serverSequence: '51', isSelf: false })] }), 'ready', otherRoot, '');
        h.scrollTo.mockClear();
        await render(prepended(), 'ready', rootId, '');
        await act(async () => { layout('reply-5', 200 + prependBy); finish(); });
        expect(h.scrollTo).not.toHaveBeenCalled();
      });

      it('does not compensate for the previous group after the reader leaves it', async () => {
        const { finish } = await startPagingAt(120);
        await render(group({ id: 'g2', hasMoreBefore: false, messages: [message('g2-m1', 1, { authorKind: 'user', content: 'Other group' })], openPlan: null, plans: [] }), 'ready', undefined, '', 'g2');
        h.scrollTo.mockClear();
        await render(prepended(), 'ready', rootId, '');
        await act(async () => { layout('reply-5', 200 + prependBy); finish(); });
        expect(h.scrollTo).not.toHaveBeenCalled();
      });

      it('lets a jump to the latest reply win over the pending older page', async () => {
        const { finish } = await startPagingAt(120);
        await click('botGroup.jumpToLatest');
        h.scrollTo.mockClear();
        await render(prepended(), 'ready', rootId, '');
        await act(async () => { layout('reply-5', 200 + prependBy); finish(); });
        expect(h.scrollTo).not.toHaveBeenCalled();
      });

      it('lets a tapped quote win over the pending older page', async () => {
        const { finish } = await startPagingAt(120, withQuote);
        expect(all('botGroup.quote')).toHaveLength(1);
        await act(async () => (all('botGroup.quote')[0] as HTMLElement).click());
        h.scrollTo.mockClear();
        await render(prepended(), 'ready', rootId, '');
        await act(async () => { layout('reply-5', 200 + prependBy); finish(); });
        expect(h.scrollTo).not.toHaveBeenCalled();
      });

      it('ignores the older page request that settles after the screen unmounts', async () => {
        const { finish } = await startPagingAt(120);
        await act(async () => { root.unmount(); });
        h.scrollTo.mockClear();
        await expect(act(async () => { finish(); })).resolves.toBeUndefined();
        expect(h.scrollTo).not.toHaveBeenCalled();
      });

      it('leaves the main group timeline paging untouched', async () => {
        h.chat.server = true;
        h.chat.loadOlder = vi.fn(async () => {});
        const main = () => group({ serverBacked: true, openPlan: null, plans: [], messages: [
          message('m1', 1, { authorKind: 'user', content: 'Question' }), message('m2', 2, { authorBotId: 'mimi', authorName: '咪咪', content: 'Answer' })] });
        await render(main(), 'ready', undefined, '');
        const mainLayout = (id: string, y: number) => (byId(`botGroup.row.${id}`) as any).nativeLayout({ nativeEvent: { layout: { y, height: 100 } } });
        await act(async () => { mainLayout('m1', 0); mainLayout('m2', 100); h.scroll.onLayout({ nativeEvent: { layout: { height: 600 } } }); h.scroll.onContentSizeChange(390, 200); });
        h.scrollTo.mockClear();
        await act(async () => { h.scroll.onScrollBeginDrag(); h.scroll.onScroll(scrollEvent(50, 200)); });
        await act(async () => { h.scroll.onScrollEndDrag(scrollEvent(50, 200)); });
        await render({ ...main(), messages: [message('m0', 0, { authorKind: 'user', content: 'Older' }), ...main().messages] }, 'ready', undefined, '');
        await act(async () => { mainLayout('m1', 100); });
        expect(h.scrollTo).not.toHaveBeenCalled();
      });
    });
  });

  it('does not auto-page during a thread jump until the user drags again', async () => {
    h.chat.server = true;
    h.chat.loadOlder = vi.fn(async () => {});
    h.chat.loadingOlder = true;
    const data = threadGroup({ hasMoreBefore: true, messages: [rootMessage(),
      message('visible', 2, { threadRootId: rootId, serverSequence: '10', isSelf: false }),
    ] });
    await render(data, 'ready', rootId, '');
    const event = { nativeEvent: { contentOffset: { y: 100 }, contentSize: { height: 1200 }, layoutMeasurement: { height: 500 } } };
    await act(async () => { h.scroll.onScrollBeginDrag(); h.scroll.onScroll(event); });
    await act(async () => h.scroll.onScrollEndDrag(event));
    h.chat.loadingOlder = false;
    await render(data, 'ready', rootId, '');
    await click('botGroup.jumpToLatest');
    await act(async () => h.scroll.onScroll(event));
    expect(h.chat.loadOlder).not.toHaveBeenCalled();
    h.scrollToEnd.mockClear();
    await act(async () => h.scroll.onContentSizeChange(390, 1400));
    expect(h.scrollToEnd).toHaveBeenCalledWith({ animated: false });
    await act(async () => { h.scroll.onScrollBeginDrag(); h.scroll.onScroll(event); });
    expect(h.chat.loadOlder).toHaveBeenCalledTimes(1);
  });

  it('loads old replies on upward browsing once and preserves the visible reply, not the changed tail height', async () => {
    h.chat.server = true; let finish!: () => void;
    h.chat.loadOlder = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const current = message('visible', 2, { threadRootId: rootId, serverSequence: '10', isSelf: false });
    const data = threadGroup({ hasMoreBefore: true, messages: [rootMessage(), current] });
    await render(data, 'ready', rootId, '');
    const layout = (id: string, y: number) => (byId(`botGroup.row.${id}`) as any).nativeLayout({ nativeEvent: { layout: { y, height: 100 } } });
    await act(async () => { layout(rootId, 0); layout('visible', 200); h.scroll.onContentSizeChange(390, 1200); h.scroll.onScrollBeginDrag(); });
    const event = { nativeEvent: { contentOffset: { y: 100 }, contentSize: { height: 1200 }, layoutMeasurement: { height: 500 } } };
    await act(async () => { h.scroll.onScroll(event); h.scroll.onScroll(event); });
    expect(h.chat.loadOlder).toHaveBeenCalledTimes(1); expect(byId('botGroup.thread.loadOlder')).toBeNull();
    h.scrollTo.mockClear(); await act(async () => h.scroll.onContentSizeChange(390, 1400)); expect(h.scrollTo).not.toHaveBeenCalled();
    await render({ ...data, messages: [rootMessage(), message('older', 1, { threadRootId: rootId, serverSequence: '5' }), current] }, 'ready', rootId, '');
    await act(async () => { layout('visible', 500); finish(); });
    expect(h.scrollTo).toHaveBeenLastCalledWith({ y: 400, animated: false });
  });

  it('locates an earlier send in the main group from a blocked thread without sending anything', async () => {
    h.chat.server = true;
    h.chat.pendingAction = vi.fn(async () => {});
    h.chat.pending = [{ item: { clientId: 'reply' }, createdAt: 20, state: 'queued',
      chat: { after: 1, input: { text: 'Later', threadRootId: rootId, mentions: { all: false, botIds: [] } } } }];
    h.chat.pendingBlocker = { clientId: 'first' };
    await render(threadGroup(), 'ready', rootId, '');
    expect(byId('botGroup.pending.reply')!.textContent).toContain('message.queue.waitingForPrevious');
    await click('botGroup.pending.locate.reply');
    expect(h.replace).toHaveBeenCalledWith({ pathname: '/companions/groups/[groupId]', params: { groupId: 'g1', messageId: 'local:first' } });
    expect(h.chat.pendingAction).not.toHaveBeenCalled();
  });

  it('keeps failed second stages attached to their replies and retries only the selected stage', async () => {
    h.chat.server = true; h.chat.pendingAction = vi.fn(async () => {});
    h.chat.pending = [{ item: { clientId: 'both-failed', text: 'Already replied' }, chat: { messageId: 'reply', input: { threadRootId: rootId }, shareToMain: { state: 'failed' } } }];
    await render(threadGroup({ messages: [rootMessage(), message('reply', 2, { threadRootId: rootId, content: 'Already replied' })] }), 'ready', rootId, '');
    const panel = byId('botGroup.thread.delivery.both-failed')!;
    await act(async () => Array.from(panel.querySelectorAll('button')).find(button => button.textContent === 'groupChat.thread.retryShare')!.click());
    expect(h.chat.pendingAction).toHaveBeenCalledWith('both-failed', 'retry'); expect(h.chat.act).not.toHaveBeenCalled();
  });

  it.each(['cancel', 'share'] as const)('preserves the thread draft and destination after image share: %s', async exit => {
    h.chat.server = true;
    await render(threadGroup({ messages: [rootMessage(), message('reply', 2, { threadRootId: rootId, content: 'Only this reply' })] }), 'ready', rootId, '');
    await act(async () => h.row.onChangeText('Keep my draft'));
    await act(async () => h.row.onFocus());
    await click('botGroup.thread.alsoSend');
    await openTopicMenu('reply');
    await click('botGroup.thread.context.reply.action.image');
    expect(byId('session.shareImage.checkbox.reply')).not.toBeNull();
    expect(byId('botGroup.thread.more.reply')).toBeNull();
    await click('session.shareImage.selectAll');
    expect(shareSelectionStore.getSelectedIds()).toEqual([rootId, 'reply']);
    await click('session.shareImage.selectAll');
    expect(shareSelectionStore.getSelectedIds()).toEqual(['reply']);
    await click(`session.shareImage.checkbox.${rootId}`);
    expect(shareSelectionStore.count()).toBe(2);
    await click(`session.shareImage.checkbox.${rootId}`);
    let finishShare!: () => void;
    if (exit === 'share') h.sharedImage.mockImplementationOnce(() => new Promise<void>(resolve => { finishShare = resolve; }));
    await click(`session.shareImage.${exit}`);
    if (exit === 'share') {
      expect(h.exported.at(-1)).toMatchObject([{ clientId: 'reply', body: 'Only this reply' }]);
      expect(h.exported.at(-1)).toHaveLength(1);
      expect(h.sharedImage).toHaveBeenCalledWith('file:///export.png', { mimeType: 'image/png' });
      expect(byId('session.shareImage.bar')).toBeNull();
      expect(byId('session.shareImage.selectAll')).toBeNull();
      await act(async () => finishShare());
    } else expect(h.sharedImage).not.toHaveBeenCalled();
    expect(h.row.value).toBe('Keep my draft');
    expect(byId('botGroup.composerContainer')?.style.display).not.toBe('none');
    expect(h.chat.act).not.toHaveBeenCalled();
    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({ text: 'Keep my draft', alsoSendToMain: true }));
  });

  it('exports forwarded topic replies with the original speaker and bubble side', async () => {
    h.chat.server = true;
    const me = { botId: 'me', name: 'Me', avatar: '', avatarColor: '', isSelf: true, actorKind: 'human' as const, status: 'active' as const };
    const reply = { messageId: 'source', threadRootId: rootId, status: 'available' as const, authorKind: 'bot' as const,
      authorBotId: 'mimi', authorName: '咪咪', sharedByAuthor: false, content: 'Buddy reply', attachments: [], edited: false, createdAt: 1 };
    await render(threadGroup({ members: [...group().members, me], messages: [
      message('my-forward', 1, { authorKind: 'user', authorBotId: 'me', authorName: 'Me', isSelf: true, threadShare: reply }),
      message('their-forward', 2, { authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', threadShare: {
        ...reply, messageId: 'my-reply', authorKind: 'user', authorBotId: 'me', authorName: 'Me', content: 'My reply' } }),
    ] }), 'ready', undefined, '');
    await openTopicMenu('my-forward');
    await click('botGroup.thread.context.my-forward.action.image');
    await click('session.shareImage.selectAll');
    await click('session.shareImage.share');
    expect(h.exported.at(-1)).toMatchObject([
      { body: 'Buddy reply', kind: 'assistant', author: { name: '咪咪', isBuddy: true } },
      { body: 'My reply', kind: 'user', author: { name: 'Me', isBuddy: false } },
    ]);
  });

  it('keeps other members’ protocol samples as code and renders buddy answers', async () => {
    h.chat.server = true;
    const { buildConversationShareSvgLayout } = await import('@/session/conversationShareSvgLayout');
    const fence = '```';
    const operation = JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'sample', kind: 'text', props: { text: 'Visible card' } });
    const content = [fence + 'cindy-ui', operation, fence].join('\n');
    await render(threadGroup({ messages: [
      message('human', 1, { authorKind: 'user', authorBotId: 'other', authorName: 'Alice', isSelf: false, content }),
      message('buddy', 2, { authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content }),
    ] }), 'ready', undefined, '');
    await openTopicMenu('human');
    await click('botGroup.thread.context.human.action.image');
    await click('session.shareImage.selectAll');
    await click('session.shareImage.share');
    const theme = palettes.light;
    const colors = { ...theme, background: theme.surface, codeSurface: theme.chatCodeSurface,
      inlineCode: theme.chatInlineCodeText, syntax: {} };
    const [human, buddy] = h.exported.at(-1);
    const renderExport = (row: ConversationShareMessage) => {
      const layout = buildConversationShareSvgLayout({ messages: [row], allShareableIds: [row.clientId], colors, width: 390 });
      expect(layout.avatars[0]?.x).toBe(16);
      return layout.bubbles.flatMap(bubble => bubble.textBlocks.flatMap(block => block.lines)).join('');
    };
    expect(renderExport(human)).toContain('"op":"create"');
    expect(renderExport(buddy)).toBe('咪咪Visible card');
  });

  it('restores selection when the system share sheet cannot open', async () => {
    h.chat.server = true;
    h.sharedImage.mockRejectedValueOnce(new Error('share unavailable'));
    await render(threadGroup({ messages: [rootMessage(), message('reply', 2, { threadRootId: rootId, content: 'Reply' })] }), 'ready', rootId, '');
    await act(async () => h.row.onChangeText('Keep my draft'));
    await openTopicMenu('reply');
    await click('botGroup.thread.context.reply.action.image');
    await click('session.shareImage.share');
    expect(byId('session.shareImage.bar')).not.toBeNull();
    expect(shareSelectionStore.getSelectedIds()).toEqual(['reply']);
    expect(h.alert.mock.lastCall?.slice(0, 2)).toEqual(['session.screen.shareFailedTitle', 'session.screen.shareImageFailed']);
    await click('session.shareImage.cancel');
    expect(h.row.value).toBe('Keep my draft');
    expect(h.chat.act).not.toHaveBeenCalled();
  });

  it('keeps the task link when returning from a topic opened directly from a task', async () => {
    h.chat.server = true;
    h.sessionEntry = 'drillDown';
    await render(threadGroup(), 'ready', rootId, '');
    await click('botGroup.back');
    expect(h.replace).toHaveBeenLastCalledWith({ pathname: '/companions/groups/[groupId]', params: {
      groupId: 'g1', messageId: rootId, sessionEntry: 'drillDown',
    } });
  });

  it('returns to the retained group only when it is the previous route; cold notifications locate their own root', async () => {
    h.chat.server = true;
    await render(threadGroup(), 'ready', rootId, '');
    await click('botGroup.back');
    expect(h.replace).toHaveBeenLastCalledWith({ pathname: '/companions/groups/[groupId]', params: { groupId: 'g1', messageId: rootId } });
    h.navigation = { index: 1, routes: [{ params: { groupId: 'g1' } }, { params: { groupId: 'g1', threadRootId: rootId } }] };
    await render(threadGroup(), 'ready', rootId, '');
    await click('botGroup.back');
    expect(h.leave).toHaveBeenLastCalledWith(expect.anything(), { pathname: '/companions/groups/[groupId]', params: { groupId: 'g1', messageId: rootId } });
    await act(async () => { h.hardwareBack?.(); }); expect(h.leave).toHaveBeenCalledTimes(2);
  });
});

vi.mock('@/session/SheetModal', () => ({ SheetModal: ({ visible, children }: any) => visible ? children : null }));

it('lets Android Back pop a source-group link and keeps the header back on the originating task', async () => {
  h.platform.OS = 'android';
  h.sessionEntry = 'drillDown';
  await render(null, 'missing');
  expect(h.hardwareBack).toBeNull();
  await click('botGroup.leave');
  expect(h.leave).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ back: h.back }));
});

it('returns to Home with Android Back from a task-list group', async () => {
  h.platform.OS = 'android';
  await render(null, 'missing');
  await act(async () => { expect(h.hardwareBack?.()).toBe(true); });
  expect(h.leave).toHaveBeenCalledExactlyOnceWith();
});

vi.mock('@/session/PdfDocumentPreview', () => ({ PdfDocumentPreview: () => null }));

vi.mock('@/session/ModelDocumentPreview', () => ({ ModelDocumentPreview: () => null }));

vi.mock('@/session/BotGroupTextAttachmentPreview', () => ({ BotGroupTextAttachmentPreview: () => null, botGroupTextAttachmentPreviewKind: () => null }));
vi.mock('@/session/NativeVideoPlayer', () => ({ NativeVideoPlayer: () => null }));
vi.mock('@/session/mediaPlayerWebView', () => ({ RemoteMediaPlayerWebView: () => null }));

it('keeps the final answer separate from the empty historical process explanation', async () => {
  const process = { groupId: 'g1', executionId: 'empty', sessionId: 'lane', clientId: 'source' };
  h.processRead.mockResolvedValue([{ clientId: 'source', role: 'user', content: 'Help' },
    { clientId: 'seal', role: 'assistant', content: 'Final answer', agentMeta: { turnCompleted: true } }]);
  h.chat.server = true;
  await render(group({ plans: [], openPlan: null,
    members: [{ ...group().members[0], isOwned: true, homeDeviceId: 'owner-mac' }],
    messages: [message('result', 2, { authorBotId: 'mimi', content: 'Final answer', process })],
  }), 'ready', undefined, '');
  expect(h.processRead).toHaveBeenCalled();
  expect(node.textContent).toContain('Final answer');
  const record = node.querySelector('section');
  expect(record).not.toBeNull();
  expect(record!.textContent).toContain('chat.teammateProcess.empty');
  expect(record!.textContent).not.toContain('chat.teammateProcess.unavailable');
  expect(record!.textContent).not.toContain('Final answer');
});

it.each([undefined, 'thread-root'])('sends a rich answer independently of the composer in %s', async threadRootId => {
  h.chat.server = true;
  const content = '```cindy-ui\n' + JSON.stringify({ seq: 1, version: 1, op: 'create', id: 'submit', kind: 'button', props: { label: 'Reply', send: 'Visible rich reply' } }) + '\n```';
  const data = group({ openPlan: null, plans: [], messages: [message('rich-screen', 1, { authorBotId: 'mimi', content, threadRootId })] });
  await render(data, 'ready', threadRootId, '');
  await act(async () => h.row.onChangeText('Keep composer draft'));
  expect(h.chat.act).not.toHaveBeenCalled();
  await click('rich-group-send');
  expect(h.chat.act).toHaveBeenCalledWith('send', { text: 'Visible rich reply', clientId: 'uuid-1', mentions: { all: false, botIds: ['mimi'] }, skipRootAuthorInference: true });
  expect(h.row.value).toBe('Keep composer draft');
  await render({ ...data, archived: true }, 'ready', threadRootId, '');
  expect(byId('rich-group-send')!.disabled).toBe(true);
});

it('disables card replies in a locked thread and restores them after unlock', async () => {
  const threadRootId = 'thread-root';
  h.chat.server = true;
  const content = '```cindy-ui\n' + JSON.stringify({ seq: 1, version: 1, op: 'create', id: 'submit', kind: 'button', props: { label: 'Reply', send: 'Visible rich reply' } }) + '\n```';
  const thread = (locked: boolean) => group({
    openPlan: null, plans: [], serverBacked: true, supportsTopicLock: true,
    messages: [
      message(threadRootId, 1, { locked, content: 'Root', replyCount: 1 }),
      message('rich-screen', 2, { authorBotId: 'mimi', content, threadRootId }),
    ],
  });
  await render(thread(true), 'ready', threadRootId, '');
  expect(byId('botGroup.topicRootLocked')).not.toBeNull();
  await click('rich-group-send');
  expect(h.chat.act).not.toHaveBeenCalledWith('send', expect.anything());
  expect(byId('rich-group-send')!.disabled).toBe(true);

  await render(thread(false), 'ready', threadRootId, '');
  expect(byId('rich-group-send')!.disabled).toBe(false);
  await click('rich-group-send');
  expect(h.chat.act).toHaveBeenCalledWith('send', expect.objectContaining({
    text: 'Visible rich reply', mentions: { all: false, botIds: ['mimi'] }, skipRootAuthorInference: true,
  }));
});

it('sends a mobile rich answer without a mention when its author has left the group', async () => {
  h.chat.server = true;
  const content = '```cindy-ui\n' + JSON.stringify({ seq: 1, version: 1, op: 'create', id: 'submit', kind: 'button', props: { label: 'Reply', send: 'Visible rich reply' } }) + '\n```';
  const data = group({ openPlan: null, plans: [], members: group().members.filter(member => member.botId !== 'mimi'),
    messages: [message('rich-departed', 1, { authorBotId: 'mimi', content })] });
  await render(data, 'ready', undefined, '');
  await act(async () => h.row.onChangeText('Keep composer draft'));
  await click('rich-group-send');
  expect(h.chat.act).toHaveBeenCalledWith('send', { text: 'Visible rich reply', clientId: expect.any(String), mentions: { all: false, botIds: [] }, skipRootAuthorInference: true });
  expect(h.row.value).toBe('Keep composer draft');
});

it('sends a mobile rich answer without a group mention in a direct chat', async () => {
  h.chat.server = true;
  const content = '```cindy-ui\n' + JSON.stringify({ seq: 1, version: 1, op: 'create', id: 'submit', kind: 'button', props: { label: 'Reply', send: 'Visible rich reply' } }) + '\n```';
  const data = group({ openPlan: null, plans: [], conversationKind: 'direct',
    messages: [message('rich-direct', 1, { authorBotId: 'mimi', content })] });
  await render(data, 'ready', undefined, '');
  await click('rich-group-send');
  expect(h.chat.act).toHaveBeenCalledWith('send', { text: 'Visible rich reply', clientId: expect.any(String), mentions: { all: false, botIds: [] }, skipRootAuthorInference: true });
});

it('sends a mobile rich answer without a mention when its author is a disabled group assistant', async () => {
  h.chat.server = true;
  const content = '```cindy-ui\n' + JSON.stringify({ seq: 1, version: 1, op: 'create', id: 'submit', kind: 'button', props: { label: 'Reply', send: 'Visible rich reply' } }) + '\n```';
  const assistant = { botId: 'cindy', actorId: 'cindy', actorKind: 'bot' as const, assistant: true, name: 'Cindy', avatar: '', avatarColor: '', status: 'active' as const, isOwned: false };
  const data = group({ openPlan: null, plans: [], supportsGroupAssistant: true, assistantEnabled: false, members: [...group().members, assistant],
    messages: [message('rich-disabled-assistant', 1, { authorBotId: 'cindy', authorName: 'Cindy', content })] });
  await render(data, 'ready', undefined, '');
  await click('rich-group-send');
  expect(h.chat.act).toHaveBeenCalledWith('send', { text: 'Visible rich reply', clientId: expect.any(String), mentions: { all: false, botIds: [] }, skipRootAuthorInference: true });
});

it('keeps a shared rich thread answer readable without inheriting the main group sender', async () => {
  h.chat.server = true;
  const content = '```cindy-ui\n' + JSON.stringify({ seq: 1, version: 1, op: 'create', id: 'submit', kind: 'button', props: { label: 'Reply', send: 'Visible rich reply' } }) + '\n```';
  await render(group({ openPlan: null, plans: [], messages: [message('rich-share', 1, { authorKind: 'user', isSelf: false, threadShare: {
    messageId: 'rich-original', threadRootId: 'thread-root', status: 'available', authorKind: 'bot', authorBotId: 'mimi',
    authorName: 'Mimi', sharedByAuthor: false, content, attachments: [], createdAt: 1000, edited: false,
  } })] }), 'ready', undefined, '');
  expect(byId('rich-group-send')!.disabled).toBe(true);
  expect(h.chat.act).not.toHaveBeenCalled();
});

it('locates unmounted rows and forgets their old content coordinates', async () => {
  const first = message('first', 1, { content: 'First reply' });
  const target = message('target', 2, { content: 'Target reply' });
  const data = group({ messages: [first, target], plans: [], openPlan: null, hasMoreBefore: false });
  h.chat = { ...h.chat, state: { kind: 'ready', group: data } };
  h.rowWindow = [0, 1];
  const props = { groupId: 'g1', deviceId: 'mac', deviceName: 'Mac', messageId: 'target' };
  await act(async () => root.render(el(BotGroupChatScreen, props)));
  expect(byId('botGroup.row.target')).toBeNull();
  expect(h.scrollToItem).toHaveBeenCalledWith(expect.objectContaining({ item: expect.objectContaining({ kind: 'message', value: target }), animated: false }));
  await act(async () => (byId('botGroup.row.first') as any).nativeLayout({ nativeEvent: { layout: { y: 100, height: 100 } } }));
  h.rowWindow = [1, 2];
  h.chat = { ...h.chat, state: { kind: 'ready', group: { ...data } } };
  await act(async () => root.render(el(BotGroupChatScreen, props)));
  expect(byId('botGroup.row.first')).toBeNull();
  await act(async () => (byId('botGroup.row.target') as any).nativeLayout({ nativeEvent: { layout: { y: 1000, height: 100 } } }));
  expect(h.scrollTo).toHaveBeenCalledWith(expect.objectContaining({ animated: false }));
  expect(byId('botGroup.highlight.target')).not.toBeNull();
  h.scrollToItem.mockClear(); h.scrollTo.mockClear();
  await act(async () => root.render(el(BotGroupChatScreen, { ...props, messageId: 'first' })));
  expect(h.scrollToItem).toHaveBeenCalledWith(expect.objectContaining({ item: expect.objectContaining({ kind: 'message', value: first }), animated: false }));
  expect(h.scrollTo).not.toHaveBeenCalled();
});

describe('dragging during quote navigation', () => {
  const id = '22222222-2222-4222-8222-222222222222';
  const original = message(id, 201, { serverSequence: '201', content: 'Original' });
  const reply = message('reply', 202, { serverSequence: '202', authorKind: 'user', content: 'Reply',
    quote: { messageId: id, authorName: 'Mimi', authorKind: 'bot', excerpt: 'Original', attachmentCount: 0, attachmentName: null, sequence: 201 } });
  const layout = () => (byId('botGroup.row.' + id) as unknown as { nativeLayout: (event: unknown) => void })
    .nativeLayout({ nativeEvent: { layout: { y: 900, height: 80 } } });

  it.each(['latest', 'reading'])('drops same-frame retries and late layout on the %s list until the quote is tapped again', async list => {
    const messages = [original, reply];
    if (list === 'reading') {
      Object.assign(h.chat, { server: true, verified: true, threadMeta: { shares: {}, readSeq: '200' },
        loadReadingPage: vi.fn().mockResolvedValue({ messages, plans: [], next: '202' }) });
      await render(group({ serverBacked: true, messages: [message('latest', 1101, { serverSequence: '1101' })] }), 'ready', undefined, '');
      expect(h.scroll.initialScrollIndex).toMatchObject({ index: 0 });
    } else await render(group({ messages, hasMoreBefore: false }));
    await click('botGroup.quote');
    expect(h.scrollToItem).toHaveBeenCalledWith(expect.objectContaining({ item: expect.objectContaining({ value: original }) }));
    h.scrollToItem.mockClear();
    h.scrollTo.mockClear();
    await act(async () => {
      h.scroll.onScrollBeginDrag();
      h.scroll.onContentSizeChange(390, 2400);
      layout();
    });
    expect(h.scrollToItem).not.toHaveBeenCalled();
    expect(h.scrollTo).not.toHaveBeenCalled();
    expect(byId('botGroup.highlight.' + id)).toBeNull();
    await click('botGroup.quote');
    expect(h.scrollTo).toHaveBeenCalledOnce();
    expect(byId('botGroup.highlight.' + id)).not.toBeNull();
  });

  it.each(['cancel', 'retry'])('ignores a late history failure after a drag and %s', async action => {
    const pending = Promise.withResolvers<void>();
    const retry = Promise.withResolvers<void>();
    h.chat.loadOlder = vi.fn(() => retry.promise).mockReturnValueOnce(pending.promise);
    await render(group({ messages: [reply], hasMoreBefore: true }));
    await click('botGroup.quote');
    expect(h.chat.loadOlder).toHaveBeenCalledOnce();
    await act(async () => h.scroll.onScrollBeginDrag());
    if (action === 'retry') await click('botGroup.quote');
    h.scrollTo.mockClear();
    h.scrollToItem.mockClear();
    await act(async () => pending.reject(new Error('old page failed')));
    expect(h.alert).not.toHaveBeenCalled();
    expect(h.scrollToItem).not.toHaveBeenCalled();
    expect(h.scrollTo).not.toHaveBeenCalled();
    expect(h.chat.loadOlder).toHaveBeenCalledTimes(action === 'retry' ? 2 : 1);
    if (action === 'retry') {
      await render(group({ messages: [original, reply], hasMoreBefore: false }));
      await act(async () => retry.resolve());
      await act(async () => layout());
      expect(h.scrollTo).toHaveBeenCalledOnce();
      expect(byId('botGroup.highlight.' + id)).not.toBeNull();
    }
  });
});

it('restarts the locate highlight animation when locating the same message twice', async () => {
  vi.useFakeTimers();
  h.reduceMotion = false;
  const { Animated } = await import('react-native');
  const timing = vi.spyOn(Animated, 'timing');
  const originalId = '22222222-2222-4222-8222-222222222222';
  const quote = { messageId: originalId, authorName: '咪咪', authorKind: 'bot' as const, excerpt: '原文', attachmentCount: 0, attachmentName: null, sequence: 1 };
  const data = group({
    hasMoreBefore: false,
    messages: [
      message(originalId, 1, { authorBotId: 'mimi', authorName: '咪咪', content: '原文内容' }),
      message('q-repeat', 2, { authorKind: 'user', content: '再次定位', quote }),
    ],
  });
  await render(parseBotGroupChatData(data)!);
  await act(async () => {
    (byId('botGroup.row.' + originalId) as any).nativeLayout({ nativeEvent: { layout: { y: 120, height: 80 } } });
  });
  timing.mockClear();
  await click('botGroup.quote');
  expect(byId('botGroup.highlight.' + originalId)).not.toBeNull();
  expect(timing).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ toValue: 1, duration: 200 }));
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(timing).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ toValue: 0, duration: 640 }));
  timing.mockClear();
  await click('botGroup.quote');
  expect(byId('botGroup.highlight.' + originalId)).not.toBeNull();
  expect(timing).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ toValue: 1, duration: 200 }));
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(byId('botGroup.highlight.' + originalId)).not.toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(byId('botGroup.highlight.' + originalId)).toBeNull();
  timing.mockRestore();
});

describe('quote locate cancellation', () => {
  const quote = (messageId: string) => ({
    messageId, authorName: '咪咪', authorKind: 'bot' as const, excerpt: '原文',
    attachmentCount: 0, attachmentName: null, sequence: 1,
  });
  const layout = async (id: string, y: number) => act(async () => {
    (byId('botGroup.row.' + id) as any).nativeLayout({ nativeEvent: { layout: { y, height: 80 } } });
  });

  it('cancels a delayed quote locate when the reader drags before the target arrives', async () => {
    const targetId = '11111111-1111-4111-8111-111111111101';
    const data = group({
      hasMoreBefore: true,
      messages: [message('dragged-delayed-quote', 10, { authorKind: 'user', content: '旧引用', quote: quote(targetId) })],
    });
    let finish = () => {};
    h.chat.loadOlder = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    await render(parseBotGroupChatData(data)!);
    await click('botGroup.quote');
    expect(h.chat.loadOlder).toHaveBeenCalledOnce();
    await act(async () => h.scroll.onScrollBeginDrag());
    h.scrollTo.mockClear();
    h.scrollToItem.mockClear();
    await act(async () => { finish(); });
    const loaded = parseBotGroupChatData({
      ...data,
      hasMoreBefore: false,
      messages: [
        message(targetId, 1, { authorBotId: 'mimi', authorName: '咪咪', content: '旧引用原文' }),
        ...data.messages,
      ],
    })!;
    await render(loaded);
    await act(async () => { finish(); });
    await act(async () => h.scroll.onContentSizeChange(390, 1600));
    await layout(targetId, 158);
    expect(h.scrollTo).not.toHaveBeenCalled();
    expect(h.scrollToItem).not.toHaveBeenCalled();
    expect(byId('botGroup.highlight.' + targetId)).toBeNull();
    expect(h.alert).not.toHaveBeenCalled();
    expect(h.chat.loadOlder).toHaveBeenCalledOnce();
  });

  it('cancels a scheduled quote jump when the reader drags before a loaded target lays out', async () => {
    const targetId = '11111111-1111-4111-8111-111111111102';
    const target = message(targetId, 1, { authorBotId: 'mimi', authorName: '咪咪', content: '已加载原文' });
    const data = group({
      hasMoreBefore: false,
      messages: [
        target,
        message('dragged-loaded-quote', 2, { authorKind: 'user', content: '已加载引用', quote: quote(targetId) }),
      ],
    });
    await render(parseBotGroupChatData(data)!);
    await click('botGroup.quote');
    expect(h.scrollToItem).toHaveBeenCalledWith({
      item: expect.objectContaining({ kind: 'message', value: expect.objectContaining({ id: targetId }) }),
      animated: false,
      viewOffset: 84,
    });
    h.scrollTo.mockClear();
    h.scrollToItem.mockClear();
    await act(async () => h.scroll.onScrollBeginDrag());
    await act(async () => h.scroll.onContentSizeChange(390, 1600));
    await layout(targetId, 158);
    expect(h.scrollTo).not.toHaveBeenCalled();
    expect(h.scrollToItem).not.toHaveBeenCalled();
    expect(byId('botGroup.highlight.' + targetId)).toBeNull();
  });

  it('locates the same quote again after a drag cancels the first attempt', async () => {
    const targetId = '11111111-1111-4111-8111-111111111103';
    const data = group({
      hasMoreBefore: false,
      messages: [
        message(targetId, 1, { authorBotId: 'mimi', authorName: '咪咪', content: '重试原文' }),
        message('retried-quote', 2, { authorKind: 'user', content: '重试引用', quote: quote(targetId) }),
      ],
    });
    await render(parseBotGroupChatData(data)!);
    await click('botGroup.quote');
    expect(h.scrollToItem).toHaveBeenCalledOnce();
    await act(async () => h.scroll.onScrollBeginDrag());
    await act(async () => h.scroll.onContentSizeChange(390, 1600));
    expect(h.scrollTo).not.toHaveBeenCalled();
    expect(byId('botGroup.highlight.' + targetId)).toBeNull();
    h.scrollTo.mockClear();
    h.scrollToItem.mockClear();
    await click('botGroup.quote');
    expect(h.scrollToItem).toHaveBeenCalledWith({
      item: expect.objectContaining({ kind: 'message', value: expect.objectContaining({ id: targetId }) }),
      animated: false,
      viewOffset: 84,
    });
    await layout(targetId, 158);
    expect(h.scrollTo).toHaveBeenCalledExactlyOnceWith({ y: 74, animated: false });
    expect(byId('botGroup.highlight.' + targetId)).not.toBeNull();
  });

  it('locates a delayed quote normally when the reader does not drag', async () => {
    const targetId = '11111111-1111-4111-8111-111111111104';
    const data = group({
      hasMoreBefore: true,
      messages: [message('control-delayed-quote', 10, { authorKind: 'user', content: '对照引用', quote: quote(targetId) })],
    });
    let finish = () => {};
    h.chat.loadOlder = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    await render(parseBotGroupChatData(data)!);
    await click('botGroup.quote');
    expect(h.chat.loadOlder).toHaveBeenCalledOnce();
    const loaded = parseBotGroupChatData({
      ...data,
      hasMoreBefore: false,
      messages: [
        message(targetId, 1, { authorBotId: 'mimi', authorName: '咪咪', content: '对照原文' }),
        ...data.messages,
      ],
    })!;
    await render(loaded);
    await act(async () => { finish(); });
    expect(h.scrollToItem).toHaveBeenCalledWith({
      item: expect.objectContaining({ kind: 'message', value: expect.objectContaining({ id: targetId }) }),
      animated: false,
      viewOffset: 84,
    });
    await layout(targetId, 158);
    expect(h.scrollTo).toHaveBeenCalledExactlyOnceWith({ y: 74, animated: false });
    expect(byId('botGroup.highlight.' + targetId)).not.toBeNull();
    expect(h.alert).not.toHaveBeenCalled();
    expect(h.chat.loadOlder).toHaveBeenCalledOnce();
  });

  it.each(['a layout first', 'b layout first'] as const)('locates only the second quote when the reader taps two quotes (%s)', async order => {
    const targetA = '11111111-1111-4111-8111-111111111105';
    const targetB = '11111111-1111-4111-8111-111111111106';
    const data = group({
      hasMoreBefore: false,
      messages: [
        message(targetA, 1, { authorBotId: 'mimi', authorName: '咪咪', content: 'A 原文' }),
        message(targetB, 2, { authorBotId: 'abu', authorName: '阿布', content: 'B 原文' }),
        message('concurrent-quote-a', 10, { authorKind: 'user', content: 'A 引用', quote: quote(targetA) }),
        message('concurrent-quote-b', 11, { authorKind: 'user', content: 'B 引用', quote: quote(targetB) }),
      ],
    });
    await render(parseBotGroupChatData(data)!);
    expect(all('botGroup.quote')).toHaveLength(2);
    await act(async () => { (all('botGroup.quote')[0] as HTMLElement).click(); });
    await act(async () => { (all('botGroup.quote')[1] as HTMLElement).click(); });
    h.scrollTo.mockClear();
    if (order === 'a layout first') {
      await layout(targetA, 158);
      expect(h.scrollTo).not.toHaveBeenCalled();
      await layout(targetB, 258);
    } else {
      await layout(targetB, 258);
      await layout(targetA, 158);
    }
    expect(h.scrollTo).toHaveBeenCalledExactlyOnceWith({ y: 174, animated: false });
    expect(byId('botGroup.highlight.' + targetB)).not.toBeNull();
    expect(byId('botGroup.highlight.' + targetA)).toBeNull();
  });

  it('cancels a delayed personal mention locate when the reader drags', async () => {
    vi.useFakeTimers();
    h.chat.server = true;
    h.chat.verified = true;
    const item = message('dragged-mention-target', 1, {
      authorKind: 'user', authorName: 'Nana', isSelf: false, content: '@我 拖一下',
    });
    const mention = { messageId: item.id, sequence: '1', authorName: 'Nana', text: item.content };
    h.chat.act.mockImplementation(async (_action: string, input?: { readIds?: string[] }) => ({
      result: { mentions: input?.readIds ? [] : [mention], hasMore: false },
    }));
    h.nativeMentionLayout = {
      id: item.id, contentY: 140, height: 60, viewportY: 100, viewportHeight: 400, offset: 0, contentLength: 800,
    };
    let finish = () => {};
    h.chat.loadOlder = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const data = group({
      id: 'dragged-mention-group', serverBacked: true, supportsPersonalMask: true,
      messages: [], hasMoreBefore: true, plans: [], openPlan: null,
    });
    await render(data, 'ready', undefined, 'mac', data.id);
    await click('botGroup.mentionsButton');
    await click('botGroup.mention.' + item.id);
    expect(h.chat.loadOlder).toHaveBeenCalledOnce();
    await act(async () => h.scroll.onScrollBeginDrag());
    h.scrollTo.mockClear();
    h.scrollToItem.mockClear();
    await act(async () => {
      h.scroll.onLayout({ nativeEvent: { layout: { height: 400 } } });
      h.scroll.onScroll({ nativeEvent: {
        contentOffset: { y: 0 }, contentSize: { height: 800 }, layoutMeasurement: { height: 400 },
      } });
      finish();
    });
    const loaded = group({
      ...data, messages: [item], hasMoreBefore: false, updatedAt: data.updatedAt + 1,
    });
    await render(loaded, 'ready', undefined, 'mac', data.id);
    await act(async () => {
      h.scroll.onContentSizeChange(390, 800);
      (byId('botGroup.row.' + item.id) as any).nativeLayout({ nativeEvent: { layout: { y: 158, height: 80 } } });
      (byId('botGroup.original.' + item.id) as any).nativeLayout({ nativeEvent: { layout: { y: 0, height: 60 } } });
      await vi.advanceTimersByTimeAsync(180);
    });
    expect(h.scrollTo).not.toHaveBeenCalled();
    expect(h.scrollToItem).not.toHaveBeenCalled();
    expect(byId('botGroup.highlight.' + item.id)).toBeNull();
    expect(h.chat.loadOlder).toHaveBeenCalledOnce();
  });
});

it('reuses history date dividers across unrelated UI renders and invalidates for messages', async () => {
  const timeline = await import('@cindy/maker-shared/botTimeline');
  const grouping = vi.spyOn(timeline, 'collectBotGroupTimelineMarks');
  const data = group();
  await render(data);
  const before = grouping.mock.calls.length;
  for (let i = 0; i < 10; i++) await render(data);
  expect(grouping.mock.calls.length - before).toBe(0);
  await render({ ...data, messages: [...data.messages, message('fresh', 99, { content: 'Fresh reply' })] });
  expect(grouping.mock.calls.length).toBeGreaterThan(before);
  expect(node.textContent).toContain('Fresh reply');
  grouping.mockRestore();
});

it('keeps message text mounted through initial viewport updates', async () => {
  const data = group({ messages: [message('first', 1, { content: 'Existing reply' })] });
  await render(data);
  const before = h.textRender.mock.calls.length;
  expect(before).toBeGreaterThan(0);
  await act(async () => h.scrolls['botGroup.timeline'].onLayout({ nativeEvent: { layout: { height: 700 } } }));
  await act(async () => h.scrolls['botGroup.timeline'].onContentSizeChange(390, 1500));
  expect(h.textRender.mock.calls.length).toBe(before);
  await render({ ...data, messages: [...data.messages, message('next', 2, { content: 'New reply' })] });
  expect(node.textContent).toContain('New reply');
  expect(h.textRender.mock.calls.length).toBeGreaterThan(before);
});

it('isolates pending stop receipts when the group changes', async () => {
  const running = { status: 'running' as const, canContinue: false, speakers: [{ botId: 'abu', sessionId: 's', activity: 'reply' as const }] };
  let refuse!: (error: Error) => void;
  await render(group({ round: running }));
  h.chat.act.mockImplementationOnce(() => new Promise((_, reject) => { refuse = reject; }));
  await click('botGroup.work.stop');
  await render(group({ id: 'another', round: running }), 'ready', undefined, 'mac', 'another');
  expect(byId('botGroup.work.stop')!.disabled).toBe(false);
  await render(group({ round: running }));
  let finish!: () => void;
  h.chat.act.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  await click('botGroup.work.stop');
  await act(async () => refuse(new Error('old stop failed')));
  expect(h.alert).not.toHaveBeenCalled();
  expect(byId('botGroup.work.stop')!.disabled).toBe(true);
  expect(byId('botGroup.composer.stop')!.disabled).toBe(true);
  await act(async () => finish());
  expect(byId('botGroup.work.stop')!.disabled).toBe(false);
});

it.each([false, true])('never offers all stop even when a legacy host reports it (%s)', async supportsScopedStop => {
  await render(group({ supportsScopedStop, canStopAll: true,
    round: { status: 'running', canContinue: false, othersActive: true, speakers: [{ botId: 'abu', sessionId: 's', activity: 'reply' }] } }));
  expect(byId('botGroup.work.stopMenu.action.all')).toBeNull();
  await click('botGroup.work.stop');
  expect(h.chat.act).toHaveBeenCalledWith('stop');
});

it.each(['pending', 'failed'] as const)('keeps a paused discussion independent of its organizer: %s', async status => {
  const data = group();
  data.plans[0] = { ...data.plans[0]!, kind: 'talk', status: 'waiting', currentStep: 0, canManage: true, organizerBotId: 'organizer-not-in-queue', organizerName: 'Organizer outside discussion',
    steps: data.plans[0]!.steps.map((step, index) => ({ ...step, status: index === 0 ? (status === 'failed' ? 'failed' : 'done') : 'pending' })) };
  await render(data);
  expect(byId('botGroup.message.plan')?.textContent).not.toContain('Organizer outside discussion');
  expect(byId('botGroup.message.plan')?.textContent).not.toContain('groupChat.followUp.failedStep');
  expect(byId('botGroup.organizerTag')).toBeNull();
  expect(byId('botGroup.followUp.end')?.textContent).toBe('groupChat.timeline.endTalk');
  await click(`botGroup.followUp.${status === 'failed' ? 'retry' : 'continue'}`);
  expect(h.chat.act).toHaveBeenLastCalledWith(status === 'failed' ? 'plan-retry' : 'plan-continue', { planId: 'p1' });
});

it('keeps direct-server work between its neighboring messages when elapsed timing arrives', async () => {
  const data = group({ plans: [], openPlan: null, serverBacked: true,
    messages: [message('before', 1, { createdAt: 10_000 }), message('after', 2, { createdAt: 50_000 })],
    round: { status: 'running', canContinue: false, speakers: [{ botId: 'abu', executionId: 'run', sessionId: null,
      activity: 'reply', timelineAt: 40_000, executionStatus: 'needs_input' }] } });
  await render(data);
  const work = byId('speaker.abu.reply')!;
  const order = () => Array.from(node.querySelectorAll('[data-testid]')).map(row => row.getAttribute('data-testid'));
  expect(order().indexOf('botGroup.row.before')).toBeLessThan(order().indexOf('speaker.abu.reply'));
  expect(order().indexOf('speaker.abu.reply')).toBeLessThan(order().indexOf('botGroup.row.after'));
  await render({ ...data, round: { ...data.round,
    speakers: [{ ...data.round.speakers[0]!, executionStatus: 'running', startedAt: 60_000 }] } });
  expect(byId('speaker.abu.reply')).toBe(work);
  expect(order().indexOf('speaker.abu.reply')).toBeLessThan(order().indexOf('botGroup.row.after'));
});

it('shows the real step start and handoff time and keeps missing timing absent', async () => {
  vi.useFakeTimers(); vi.setSystemTime(40_000);
  await i18n.changeLanguage('zh-CN');
  const data = group();
  data.plans[0] = { ...data.plans[0]!, status: 'running', currentStep: 1, updatedAt: 0,
    steps: data.plans[0]!.steps.map((step, index) => ({ ...step, status: index === 0 ? 'done' : 'running', ...(index === 0 ? { resultMessageId: 'result' } : {}) })) };
  data.messages.push(message('result', 20, { authorBotId: 'mimi', planId: 'p1', createdAt: 25_000 }));
  data.round = { status: 'running', canContinue: false, speakers: [{ botId: 'abu', sessionId: null, activity: 'step', startedAt: 35_000 }] };
  await render(data);
  const card = byId('botGroup.plan')!;
  expect(card.textContent).toContain('5 秒');
  expect(card.textContent).toContain(new Date(25_000).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }));
  await act(async () => vi.advanceTimersByTime(1000));
  expect(card.textContent).toContain('6 秒');
  const identified = { ...data,
    plans: data.plans.map(plan => ({ ...plan, steps: plan.steps.map(step => step.position === 1 ? { ...step, executionId: 'current-execution' } : step) })),
    round: { ...data.round, speakers: [{ botId: 'abu', sessionId: null, activity: 'step' as const, executionId: 'old-execution', startedAt: 1_000 },
      { ...data.round.speakers[0], executionId: 'current-execution' }] } };
  await render(identified);
  expect(card.textContent).toContain('6 秒');
  expect(card.textContent).not.toContain('40 秒');
  await render({ ...identified,
    round: { ...identified.round, speakers: identified.round.speakers.map((speaker, index) => index === 1 ? { ...speaker, startedAt: undefined } : speaker) },
    plans: identified.plans.map(plan => ({ ...plan, updatedAt: 35_000 })) });
  expect(card.textContent).not.toContain('6 秒');
  await render({ ...identified,
    plans: identified.plans.map(plan => ({ ...plan, steps: plan.steps.map(step => step.position === 1
      ? { ...step, executionStatus: 'queued' as const } : step) })) });
  expect(card.textContent).toContain('groupChat.plan.stepQueued');
  expect(card.textContent).not.toContain('6 秒');
  expect(card.textContent).not.toContain('groupChat.plan.stepRunning');
  vi.useRealTimers();
});

it.each([20, 40])('interleaves concurrent work and keeps another requester read-only (request at %s)', async timelineAt => {
  await render(group({ serverBacked: true, members: group().members.map(member => ({ ...member, assistant: true })), messages: [
    message('early', 1, { createdAt: 10 }), message('later', 2, { createdAt: 30 }),
  ], round: { status: 'running', canContinue: false, speakers: [
    { botId: 'mimi', sessionId: null, executionId: 'my-work', activity: 'reply', timelineAt: 20, isSelfRequested: true },
    { botId: 'abu', sessionId: null, executionId: 'their-work', activity: 'reply', timelineAt, isSelfRequested: false },
  ] } }));
  const work = [byId('speaker.mimi.reply')!, byId('speaker.abu.reply')!];
  const later = byId('botGroup.row.later')!;
  expect(work).toHaveLength(2);
  expect(work[0]!.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect((timelineAt > 30 ? later.compareDocumentPosition(work[1]!) : work[1]!.compareDocumentPosition(later)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(work[0]!.querySelector('[data-testid="botGroup.work.stop"]')).not.toBeNull();
  expect(work[1]!.querySelector('[data-testid="botGroup.work.stop"]')).toBeNull();
});

it('distinguishes a local upload from a receipt outside the chat page', async () => {
  const { buildOutboxItem } = await import('@/session/sessionOutbox');
  const { beginOutboxUpload } = await import('@/session/outboxUploadProgress');
  const { outboxUploadAdoptionKey } = await import('@/session/inFlightUploadAdoption');
  h.chat.server = true;
  h.chat.pendingAction = vi.fn(async () => {});
  const item = buildOutboxItem({ sessionId: 'room', clientId: 'video', text: 'caption',
    permissionModeAtSend: 'default', readyAttachments: [],
    claimedUploads: [{ localId: 'movie', kind: 'file', name: 'movie.mp4', failed: false }] });
  const row = { accountId: 'a', deviceId: 'd', item, createdAt: 10, state: 'queued',
    uploads: [{ slot: 0, name: 'movie.mp4', kind: 'file', mimeType: 'video/mp4', size: 42 }],
    chat: { after: 1, input: { text: 'caption', mentions: { all: false, botIds: [] } } } };
  h.chat.pending = [row];
  h.chat.online = true;
  vi.useFakeTimers();
  noteLocalSend(item.clientId);
  const data = group({ serverBacked: true, messages: [] });
  await render(data, 'ready', undefined, '');
  const status = () => byId('botGroup.pending.video')!.textContent;
  expect(status()).toContain('message.queue.awaitingUpload');
  expect(status()).toContain('message.queue.cancelSend');
  const key = outboxUploadAdoptionKey(row, 0);
  let upload!: ReturnType<typeof beginOutboxUpload>;
  await act(async () => {
    upload = beginOutboxUpload(key);
    upload.onProgress(21, 42);
  });
  expect(status()).toContain('21 B / 42 B');
  await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
  expect(status()).toContain('21 B / 42 B');
  h.chat.pendingBlocker = { clientId: 'previous' };
  await render(data, 'ready', undefined, '');
  expect.soft(status()).toContain('21 B / 42 B');
  expect(status()).toContain('message.queue.waitingForPrevious');
  h.chat.pendingBlocker = undefined;
  await act(async () => upload.finish());
  expect(status()).toContain('message.queue.cancelSend');
  h.chat.pending = [{ ...row, state: 'failed', error: 'ATTACHMENT_TOO_LARGE' }];
  await render(data, 'ready', undefined, '');
  expect(status()).toContain('groupChat.errors.attachmentTooLarge');
  expect(status()).not.toContain('message.queue.retry');
  h.chat.pending = [{ ...row, state: 'confirming', enqueueStarted: true, chat: { ...row.chat, messageId: 'receipt' } }];
  await render(data, 'ready', undefined, '');
  expect(status()).toContain('message.queue.sent');
  expect(status()).not.toContain('message.queue.cancelSend');
  await click('botGroup.pending.dismiss.video');
  expect(h.chat.pendingAction).toHaveBeenCalledExactlyOnceWith('video', 'dismiss-receipt');
  const receipt = message('receipt', 1, { isSelf: true, content: 'caption' });
  await render(group({ serverBacked: true, messages: [receipt] }), 'ready', undefined, '');
  expect(byId('botGroup.pending.video')).toBeNull();
  expect(byId('botGroup.row.receipt')).not.toBeNull();
  h.chat.pending = [];
  await render(group({ id: 'other', serverBacked: true, messages: [] }), 'ready', undefined, '', 'other');
  await render(group({ serverBacked: true, messages: [receipt] }), 'ready', undefined, '');
  expect(byId('botGroup.pending.video')).toBeNull();
  expect(byId('botGroup.row.receipt')).not.toBeNull();
});

it.each(['ready', 'uploading'] as const)('protects the caption when cancelling a %s attachment and copying fails', async stage => {
  const clipboard = vi.mocked((await import('expo-clipboard')).setStringAsync);
  h.chat.server = true;
  h.chat.pendingAction = vi.fn(async () => {});
  const file = { id: 'uploaded', name: 'clip.mp4', mimeType: 'video/mp4', size: 42, category: 'file' };
  h.chat.pending = [{ item: { clientId: 'clip', attachmentSlots: [stage === 'ready' ? file : null] },
    uploads: stage === 'ready' ? [] : [{ ...file, slot: 0, kind: 'file' }], createdAt: 10, state: 'queued',
    chat: { after: 1, input: { text: 'keep my caption', attachments: stage === 'ready' ? [file] : [],
      mentions: { all: false, botIds: [] } } } }];
  await render(group({ serverBacked: true, messages: [] }), 'ready', undefined, '');
  const cancel = () => act(async () => byId('botGroup.pending.clip')!.querySelector('button')!.click());
  await cancel();
  expect(h.chat.pendingAction).not.toHaveBeenCalled();
  const buttons = h.alert.mock.calls.at(-1)![2];
  expect(buttons[2].text).toContain('message.queue.copyAndCancel');
  clipboard.mockResolvedValueOnce(false);
  await act(async () => buttons[2].onPress());
  expect(clipboard).toHaveBeenCalledWith('keep my caption');
  expect(h.chat.pendingAction).not.toHaveBeenCalled();
  await cancel();
  clipboard.mockResolvedValueOnce(true);
  await act(async () => h.alert.mock.calls.at(-1)![2][2].onPress());
  expect(h.chat.pendingAction).toHaveBeenCalledExactlyOnceWith('clip', 'cancel');
});

it('distinguishes a lost receipt from a refusal and locates the send that blocks later messages', async () => {
  h.chat.server = true;
  h.chat.pendingAction = vi.fn(async () => {});
  const first = { item: { clientId: 'first' }, createdAt: 10, state: 'failed', enqueueStarted: true,
    chat: { after: 1, input: { text: 'Earlier', mentions: { all: false, botIds: [] } } } };
  const next = { ...first, item: { clientId: 'next' }, state: 'queued', enqueueStarted: false };
  h.chat.pending = [first, next];
  h.chat.pendingBlocker = { clientId: 'first' };
  const data = group({ serverBacked: true, messages: [] });
  await render(data, 'ready', undefined, '');
  const status = () => byId('botGroup.pending.first')!.textContent;
  expect(status()).toContain('message.queue.deliveryUnconfirmed');
  expect(status()).not.toContain('message.queue.notSent');
  expect(status()).not.toContain('message.queue.cancelSend');
  expect(status()).toContain('message.queue.retry');
  expect(byId('botGroup.pending.next')!.textContent).toContain('message.queue.waitingForPrevious');
  await click('botGroup.pending.locate.next');
  expect(h.scrollToItem).toHaveBeenCalledWith(expect.objectContaining({ item: expect.objectContaining({ value: expect.objectContaining({ id: 'local:first' }) }) }));
  expect(h.chat.pendingAction).not.toHaveBeenCalled();
  await act(async () => byId('botGroup.pending.first')!.querySelector('button')!.click());
  expect(h.chat.pendingAction).toHaveBeenCalledWith('first', 'retry');
  h.chat.pending = [{ ...first, enqueueStarted: false }, next];
  await render(data, 'ready', undefined, '');
  expect(status()).toContain('message.queue.notSent');
  expect(status()).toContain('message.queue.cancelSend');
});

it('links a waiting send to the original topic without rendering its private pending text', async () => {
  h.chat.server = true;
  h.retainListCells = true;
  h.chat.pending = [{ item: { clientId: 'next' }, createdAt: 20, state: 'queued',
    chat: { after: 1, input: { text: 'Later', mentions: { all: false, botIds: [] } } } }];
  h.chat.pendingBlocker = { clientId: 'first', threadRootId: 'topic' };
  const data = group({ serverBacked: true, messages: [] });
  await render(data, 'ready', undefined, '');
  expect(byId('botGroup.pending.first')).toBeNull();
  await click('botGroup.pending.locate.next');
  expect(h.push).toHaveBeenCalledWith({ pathname: '/companions/groups/[groupId]', params: { groupId: 'g1', threadRootId: 'topic', messageId: 'local:first' } });
  h.chat.pendingBlocker = undefined;
  await render(data, 'ready', undefined, '');
  expect(byId('botGroup.pending.locate.next')).toBeNull();
  expect(byId('botGroup.pending.next')!.textContent).toContain('message.queue.queued');
});

it('anchors receipt-backed work before the next pending send', async () => {
  h.chat.pending = [10, 30].map(at => ({
    item: { clientId: `send-${at}` }, createdAt: at, state: 'sent',
    chat: { after: at, messageId: `server-${at}`, input: { text: `request-${at}`, mentions: { all: false, botIds: [] } } },
  }));
  await render(group({ serverBacked: true, messages: [], round: { status: 'running', canContinue: false, speakers: [
    { botId: 'mimi', sessionId: null, activity: 'reply', executionId: 'own', sourceMessageId: 'server-10', threadRootId: null, isSelfRequested: true },
  ] } }));
  const work = byId('speaker.mimi.reply')!;
  expect(work.compareDocumentPosition(byId('botGroup.row.local:send-30')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('resolves separated work anchors once per host on mount and notification', async () => {
  const data = group({ serverBacked: true, messages: [message('a', 1, {}), message('b', 2, {})], round: {
    status: 'running', canContinue: false, speakers: [
      { botId: 'mimi', sessionId: null, executionId: 'a-work', activity: 'reply', sourceMessageId: 'a', threadRootId: null, isSelfRequested: true },
      { botId: 'abu', sessionId: null, executionId: 'b-work', activity: 'reply', sourceMessageId: 'b', threadRootId: null, isSelfRequested: true },
    ],
  } });
  data.members = data.members.map(member => ({ ...member, isOwned: true, homeDeviceId: 'studio' }));
  h.processRead.mockResolvedValue(null);
  await render(data);
  const reads = () => h.processRead.mock.calls.filter(call => call[1] === 'maker:remote-resources:get').length;
  expect(reads()).toBe(1);
  const changed = h.resourceChanged.mock.calls.at(-1)![0] as (host: string, payload: any) => void;
  await act(async () => changed('studio', { collectionId: 'bot-groups', resourceRefs: [{ id: 'g1' }] }));
  expect(reads()).toBe(2);
  h.focused = false;
  await render(data);
  expect(h.processUnsubscribe).toHaveBeenCalledWith(expect.stringMatching(/^group-work:g1:focus:/), 'studio', ['sessions']);
});

it.each(['public Cindy', 'planning'] as const)('can stop my remote %s with an unowned displayed companion', async kind => {
  const raw = group({ serverBacked: true, messages: [], plans: [], openPlan: null,
    members: [{ ...group().members[0]!, isOwned: false, ...(kind === 'public Cindy' ? { assistant: true } : {}) }],
    round: { status: 'running', canStop: true, canContinue: false, speakers: [
      { botId: 'mimi', sessionId: null, isSelfRequested: true,
        ...(kind === 'public Cindy' ? { activity: 'reply' as const, executionId: 'my-request' } : { activity: 'planning' as const }) },
    ] },
  });
  await render(parseBotGroupChatData(raw));
  expect(byId('botGroup.composer.stop')).not.toBeNull();
  await click('botGroup.composer.stop');
  expect(h.chat.act).toHaveBeenLastCalledWith('stop');
});

it('keeps legacy server work read-only even when the host reports aggregate stop permission', async () => {
  await render(group({ serverBacked: true, supportsOwnedStop: undefined, round: { status: 'running', canStop: true, canContinue: false, speakers: [
    { botId: 'mimi', sessionId: null, executionId: 'legacy', activity: 'reply' },
  ] } }));
  expect(byId('speaker.mimi.reply')).not.toBeNull();
  expect(byId('botGroup.work.stop')).toBeNull();
  expect(byId('botGroup.composer.stop')).toBeNull();
});

it.each([undefined, 'topic-a'])('keeps group stopping when only topic work exists (page=%s)', async threadRootId => {
  h.chat.server = true;
  const active = group({ serverBacked: true, supportsScopedStop: true, canStopAll: true, round: { status: 'running', canContinue: false, canStop: true,
    othersActive: true, speakers: [
      { botId: 'abu', sessionId: 's-abu', activity: 'reply', sourceMessageId: 'source-a', threadRootId: 'topic-a', executionStatus: 'running', isSelfRequested: true },
      { botId: 'mimi', sessionId: 's-mimi', activity: 'reply', sourceMessageId: 'source-b', threadRootId: 'topic-b', executionStatus: 'running' },
    ] } });
  await render(active, 'ready', threadRootId, '');
  if (!threadRootId) {
    expect(byId('botGroup.work')).toBeNull();
    await click('botGroup.composer.stop');
    expect(h.chat.act).toHaveBeenLastCalledWith('stop');
  } else {
    expect(byId('speaker.abu.reply')).not.toBeNull();
    expect(byId('speaker.mimi.reply')).toBeNull();
    await click('botGroup.work.stop');
    expect(h.chat.act).toHaveBeenLastCalledWith('stop');
    expect(byId('botGroup.work.stopMenu.action.all')).toBeNull();
  }
});

describe('main group timeline unread divider', () => {
  const inReadingTimeline = (testId: string) =>
    [...node.querySelectorAll('[data-testid="botGroup.timeline"]')].at(-1)?.querySelector(`[data-testid="${testId}"]`) ?? null;

  it('keeps the verified latest messages when the first unread page fails transiently, then opens the unread page on retry', async () => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const loadForward = vi.fn()
      .mockRejectedValueOnce(new Error('REQUEST_TIMEOUT'))
      .mockResolvedValueOnce({ messages: rows(201, 50), plans: [], next: '250' });
    const markRead = vi.fn();
    Object.assign(h.chat, { server: true, verified: true, loadReadingPage: loadForward, markRead, threadMeta: { shares: {}, readSeq: '200' } });
    await render(group({ serverBacked: true, messages: rows(1101, 20), hasMoreBefore: true, pageOldestSequence: 1101 }), 'ready', undefined, '');
    expect(loadForward).toHaveBeenCalledWith('200');
    expect(inReadingTimeline('botGroup.row.msg1120')).not.toBeNull();
    expect(inReadingTimeline('botGroup.row.msg1101')).not.toBeNull();
    expect(byId('botGroup.unreadRetry')).not.toBeNull();
    expect(markRead).not.toHaveBeenCalled();
    expect(loadForward).toHaveBeenCalledTimes(1);
    await click('botGroup.unreadRetry');
    expect(loadForward).toHaveBeenLastCalledWith('200');
    expect(inReadingTimeline('botGroup.row.msg201')).not.toBeNull();
    expect(inReadingTimeline('botGroup.row.msg1120')).toBeNull();
    expect(byId('botGroup.unreadRetry')).toBeNull();
  });

  it('hides the fallback when a later retry fails with a non-transient error', async () => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const loadForward = vi.fn()
      .mockRejectedValueOnce(new Error('REQUEST_TIMEOUT'))
      .mockRejectedValueOnce(new Error('INVALID_PARAMS'));
    Object.assign(h.chat, { server: true, verified: true, loadReadingPage: loadForward, markRead: vi.fn(), threadMeta: { shares: {}, readSeq: '200' } });
    await render(group({ serverBacked: true, messages: rows(1101, 20), hasMoreBefore: true, pageOldestSequence: 1101 }), 'ready', undefined, '');
    expect(inReadingTimeline('botGroup.row.msg1120')).not.toBeNull();
    await click('botGroup.unreadRetry');
    expect(loadForward).toHaveBeenCalledTimes(2);
    expect(inReadingTimeline('botGroup.row.msg1120')).toBeNull();
    expect(byId('botGroup.unreadRetry')).not.toBeNull();
  });

  it('shows the fallback at the latest message without an unread divider, and locates the unread page after dragging in the fallback', async () => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const loadForward = vi.fn()
      .mockRejectedValueOnce(new Error('REQUEST_TIMEOUT'))
      .mockResolvedValueOnce({ messages: rows(201, 50), plans: [], next: '250' });
    Object.assign(h.chat, { server: true, verified: true, loadReadingPage: loadForward, markRead: vi.fn(), threadMeta: { shares: {}, readSeq: '200' } });
    await render(group({ serverBacked: true, messages: rows(1101, 20), hasMoreBefore: true, pageOldestSequence: 1101 }), 'ready', undefined, '');
    expect(inReadingTimeline('botGroup.row.msg1120')).not.toBeNull();
    expect(inReadingTimeline('botGroup.newMessagesDivider')).toBeNull();
    expect(h.scroll.initialScrollAtEnd).toBe(true);
    expect(h.scroll.initialScrollIndex).toBeUndefined();
    const event = { nativeEvent: { contentOffset: { y: 0 }, contentSize: { height: 600 }, layoutMeasurement: { height: 600 } } };
    await act(async () => {
      h.scroll.onScrollBeginDrag();
      h.scroll.onScroll(event);
      h.scroll.onScrollEndDrag(event);
    });
    await click('botGroup.unreadRetry');
    expect(loadForward).toHaveBeenCalledTimes(2);
    expect(inReadingTimeline('botGroup.row.msg201')).not.toBeNull();
    expect(h.scroll.initialScrollIndex).toMatchObject({ index: 0 });
  });

  it.each([['the end', 3600, 5200], ['the middle', 1500, 2150]])('stays at %s of the fallback when the sidebar rewraps its last reply', async (_name, offset, expected) => {
    vi.useFakeTimers();
    h.paneEdge = 0;
    const last = message('msg1101', 1101, { authorBotId: 'mimi', serverSequence: '1101', content: '阅读位置'.repeat(400) });
    const loadForward = vi.fn().mockRejectedValue(new Error('REQUEST_TIMEOUT'));
    Object.assign(h.chat, { server: true, verified: true, loadReadingPage: loadForward, markRead: vi.fn(), threadMeta: { shares: {}, readSeq: '200' } });
    const page = group({ serverBacked: true, messages: [last], hasMoreBefore: true, pageOldestSequence: 1101 });
    h.nativeMentionLayout = { id: last.id, contentY: 0, height: 3980, viewportY: 100, viewportHeight: 500, offset: 3600, contentLength: 4100, start: 0 };
    await render(page, 'ready', undefined, '');
    expect(inReadingTimeline('botGroup.row.msg1101')).not.toBeNull();
    const event = { nativeEvent: { contentOffset: { y: offset }, contentSize: { height: 4100 }, layoutMeasurement: { height: 500 } } };
    await act(async () => {
      h.scroll.onScrollBeginDrag();
      h.nativeMentionLayout!.offset = offset;
      h.scroll.onScroll(event);
      h.scroll.onScrollEndDrag(event);
      await vi.advanceTimersByTimeAsync(300);
    });
    h.syncLayout = () => { Object.assign(h.nativeMentionLayout!, { contentLength: 5700, height: 5580 }); };
    h.paneEdge = 280;
    await render(page, 'ready', undefined, '');
    await act(async () => {
      h.scroll.onItemSizeChanged({ itemKey: last.id });
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(Math.abs(h.nativeMentionLayout.offset - expected)).toBeLessThan(60);
  });

  it('keeps the fallback when the first unread page fails with INTERNAL', async () => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const loadForward = vi.fn().mockRejectedValueOnce(new Error('INTERNAL'));
    Object.assign(h.chat, { server: true, verified: true, loadReadingPage: loadForward, markRead: vi.fn(), threadMeta: { shares: {}, readSeq: '200' } });
    await render(group({ serverBacked: true, messages: rows(1101, 20), hasMoreBefore: true, pageOldestSequence: 1101 }), 'ready', undefined, '');
    expect(loadForward).toHaveBeenCalledTimes(1);
    expect(inReadingTimeline('botGroup.row.msg1120')).not.toBeNull();
    expect(byId('botGroup.unreadRetry')).not.toBeNull();
  });

  it('hides the fallback when the first unread page fails with a non-transient status 0 ApiError', async () => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const loadForward = vi.fn().mockRejectedValueOnce(new ApiError('RELAY_CREDENTIAL_INVALID', 0, 'credential unavailable'));
    Object.assign(h.chat, { server: true, verified: true, loadReadingPage: loadForward, markRead: vi.fn(), threadMeta: { shares: {}, readSeq: '200' } });
    await render(group({ serverBacked: true, messages: rows(1101, 20), hasMoreBefore: true, pageOldestSequence: 1101 }), 'ready', undefined, '');
    expect(loadForward).toHaveBeenCalledTimes(1);
    expect(inReadingTimeline('botGroup.row.msg1120')).toBeNull();
    expect(byId('botGroup.unreadRetry')).not.toBeNull();
  });

  it('keeps the fallback when the first unread page fails with HTTP 408', async () => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const loadForward = vi.fn().mockRejectedValueOnce(new ApiError('HTTP_408', 408, 'Request timeout'));
    Object.assign(h.chat, { server: true, verified: true, loadReadingPage: loadForward, markRead: vi.fn(), threadMeta: { shares: {}, readSeq: '200' } });
    await render(group({ serverBacked: true, messages: rows(1101, 20), hasMoreBefore: true, pageOldestSequence: 1101 }), 'ready', undefined, '');
    expect(loadForward).toHaveBeenCalledTimes(1);
    expect(inReadingTimeline('botGroup.row.msg1120')).not.toBeNull();
    expect(byId('botGroup.unreadRetry')).not.toBeNull();
  });

  it('reports a failed load-older request from the fallback', async () => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const loadForward = vi.fn().mockRejectedValueOnce(new Error('REQUEST_TIMEOUT'));
    const loadOlder = vi.fn().mockRejectedValueOnce(new Error('REQUEST_TIMEOUT'));
    Object.assign(h.chat, { server: true, verified: true, loadReadingPage: loadForward, loadOlder, markRead: vi.fn(), threadMeta: { shares: {}, readSeq: '200' } });
    await render(group({ serverBacked: true, messages: rows(1101, 20), hasMoreBefore: true, pageOldestSequence: 1101 }), 'ready', undefined, '');
    expect(inReadingTimeline('botGroup.row.msg1120')).not.toBeNull();
    await click('botGroup.loadOlder');
    expect(loadOlder).toHaveBeenCalledTimes(1);
    expect(h.alert.mock.lastCall?.slice(0, 1)).toEqual(['groupChat.errors.requestTimeout']);
  });

  it('shows a running thread from the latest snapshot while reading an earlier unread window', async () => {
    const history = Array.from({ length: 50 }, (_, i) => message('old' + i, 201 + i, { serverSequence: String(201 + i) }));
    Object.assign(h.chat, { server: true, verified: true, threadMeta: { shares: {}, readSeq: '200' },
      loadReadingPage: vi.fn().mockResolvedValue({ messages: history, plans: [], next: '250' }) });
    await render(group({
      serverBacked: true, hasMoreBefore: true,
      messages: [message('new-topic', 1101, { serverSequence: '1101', isSelf: true, content: 'Latest topic' })],
      round: { status: 'running', canContinue: false, speakers: [
        { botId: 'abu', sessionId: null, activity: 'reply', executionStatus: 'running', threadRootId: 'new-topic' },
      ] },
    }), 'ready', undefined, '');
    expect(inReadingTimeline('botGroup.row.old0')).not.toBeNull();
    expect(inReadingTimeline('botGroup.row.new-topic')).toBeNull();
    await click('botGroup.threadsButton');
    expect(byId('botGroup.threadIndex.row.new-topic')?.querySelector('i[data-testid="spinner"]')).toBeTruthy();
  });

  it('starts at unread and keeps the latest page after a delayed forward read completes', async () => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const nextPage = { messages: rows(251, 50), plans: [], next: '300' };
    let complete!: (value: typeof nextPage) => void;
    const loadForward = vi.fn().mockResolvedValueOnce({ messages: rows(201, 50), plans: [], next: '250' })
      .mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const markRead = vi.fn();
    Object.assign(h.chat, { server: true, verified: true, loadReadingPage: loadForward, markRead, threadMeta: { shares: {}, readSeq: '200' } });
    await render(group({ serverBacked: true, messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(loadForward).toHaveBeenCalledWith('200');
    expect(byId('botGroup.newMessagesDivider')).not.toBeNull();
    expect(h.scroll.initialScrollIndex).toMatchObject({ index: 0 });
    expect(inReadingTimeline('botGroup.row.msg1200')).toBeNull();
    await act(async () => h.scroll.onScroll({ nativeEvent: { contentOffset: { y: 1800 },
      contentSize: { height: 2400 }, layoutMeasurement: { height: 600 } } }));
    expect(loadForward).toHaveBeenLastCalledWith('250');
    expect(markRead).not.toHaveBeenCalled();
    await click('botGroup.jumpToLatest');
    expect(byId('botGroup.row.msg1200')).not.toBeNull();
    await act(async () => complete(nextPage));
    expect(byId('botGroup.row.msg251')).toBeNull();
    expect(loadForward).toHaveBeenCalledTimes(2);
  });

  it('stays at the first unread when the cached latest page was still scrolling to its end', async () => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const markRead = vi.fn();
    Object.assign(h.chat, { server: true, verified: false, markRead, threadMeta: { shares: {}, readSeq: '6' },
      loadReadingPage: vi.fn().mockResolvedValue({ messages: rows(7, 50), plans: [], next: '56' }) });
    await render(group({ serverBacked: true, messages: rows(37, 100), hasMoreBefore: false }), 'ready', undefined, '');
    await act(async () => {
      h.scroll.onLayout({ nativeEvent: { layout: { height: 800 } } });
      h.scroll.onContentSizeChange(390, 18000);
    });
    expect(h.scrollToEnd).toHaveBeenCalled();

    h.chat.verified = true;
    await render(group({ serverBacked: true, messages: rows(37, 100), hasMoreBefore: true, pageOldestSequence: 37 }), 'ready', undefined, '');
    expect(byId('botGroup.row.msg7')).not.toBeNull();
    expect(byId('botGroup.row.msg136')).not.toBeNull();
    h.scrollToEnd.mockClear();
    const scroll = (y: number) => h.scroll.onScroll({ nativeEvent: { contentOffset: { y },
      contentSize: { height: 23600 }, layoutMeasurement: { height: 800 } } });
    await act(async () => {
      h.scroll.onLoad();
      scroll(56);
      h.scroll.onContentSizeChange(390, 23615);
    });
    expect(h.scrollToEnd).not.toHaveBeenCalled();
    expect(markRead).not.toHaveBeenCalled();
  });

  it.each([['topic', 'same'], ['standard', 'same'], ['standard', 'rebuilt']] as const)('returns from a topic to the unread message on screen after the cached latest page was measured first (%s mode, %s history)', async (chatMode, history) => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i), replyCount: 1 }));
    const markRead = vi.fn();
    Object.assign(h.chat, { server: true, verified: false, markRead, threadMeta: { shares: {}, readSeq: '6' },
      loadReadingPage: vi.fn().mockResolvedValue({ messages: rows(7, 50), plans: [], next: '56' }) });
    const place = async (id: string, y: number) => act(async () => {
      (byId('botGroup.row.' + id) as unknown as HTMLElement & { nativeLayout: (event: unknown) => void })
        .nativeLayout({ nativeEvent: { layout: { y, height: 200 } } });
    });
    await render(group({ chatMode, serverBacked: true, messages: rows(209, 100), hasMoreBefore: false }), 'ready', undefined, '');
    await place('msg214', 113);

    h.chat.verified = true;
    const latest = group({ chatMode, serverBacked: true, messages: rows(209, 100), hasMoreBefore: true, pageOldestSequence: 209 });
    await render(latest, 'ready', undefined, '');
    expect(byId('botGroup.row.msg7')).not.toBeNull();
    await place('msg7', 140);
    await act(async () => {
      h.scroll.onLoad();
      h.scroll.onLayout({ nativeEvent: { layout: { height: 800 } } });
      h.scroll.onContentSizeChange(390, 20000);
      h.scroll.onScroll({ nativeEvent: { contentOffset: { y: 86 }, contentSize: { height: 20000 }, layoutMeasurement: { height: 800 } } });
    });
    if (chatMode === 'topic') await act(async () => {
      byId('botGroup.row.msg7')?.querySelector<HTMLButtonElement>('[data-testid="botGroup.topicCard.replyBar"]')?.click();
    });
    else await click('botGroup.thread.msg7');
    expect(h.push).toHaveBeenCalled();
    h.scrollTo.mockClear(); h.scrollToEnd.mockClear();
    h.focused = false;
    await render(latest, 'ready', undefined, '');
    h.focused = true;
    await render(history === 'rebuilt' ? { ...latest, historyRevision: 'next' } : latest, 'ready', undefined, '');
    if (history === 'rebuilt') await place('msg7', 140);
    expect(byId('botGroup.row.msg7')).not.toBeNull();
    expect(h.scrollTo).toHaveBeenLastCalledWith({ y: 86, animated: false });
    expect(h.scrollToEnd).not.toHaveBeenCalled();
    expect(markRead).not.toHaveBeenCalled();
  });

  describe('entering with a cached page and returning from a topic', () => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i), replyCount: 1 }));
    const cached = () => group({ serverBacked: true, messages: rows(12, 12), hasMoreBefore: false });
    const verified = (overrides: Partial<BotGroupRemoteChatData> = {}) =>
      group({ serverBacked: true, messages: rows(12, 12), hasMoreBefore: true, pageOldestSequence: 12, ...overrides });
    const show = (data: BotGroupRemoteChatData) => render(data, 'ready', undefined, '');
    const scrollTo = async (y: number, height: number) => act(async () => h.scroll.onScroll({ nativeEvent: {
      contentOffset: { y }, contentSize: { height }, layoutMeasurement: { height: 800 } } }));
    const drag = async (y: number, height: number) => act(async () => {
      const event = { nativeEvent: { contentOffset: { y }, contentSize: { height }, layoutMeasurement: { height: 800 } } };
      h.scroll.onScrollBeginDrag();
      h.scroll.onScroll(event);
      h.scroll.onScrollEndDrag(event);
    });
    const settle = async (height: number) => act(async () => {
      h.scroll.onLoad();
      h.scroll.onLayout({ nativeEvent: { layout: { height: 800 } } });
      h.scroll.onContentSizeChange(390, height);
    });
    const verify = (readSeq: string) => Object.assign(h.chat, { verified: true, threadMeta: { shares: {}, readSeq } });
    const openTopicAndLeave = async (data: BotGroupRemoteChatData) => {
      if (data.chatMode === 'topic') await act(async () => {
        byId('botGroup.row.msg7')?.querySelector<HTMLButtonElement>('[data-testid="botGroup.topicCard.replyBar"]')?.click();
      });
      else await click('botGroup.thread.msg7');
      expect(h.push).toHaveBeenCalled();
      h.scrollTo.mockClear(); h.scrollToEnd.mockClear();
      h.focused = false;
      await show(data);
      h.focused = true;
    };
    let markRead: ReturnType<typeof vi.fn>;
    beforeEach(() => {
      markRead = vi.fn();
      Object.assign(h.chat, { server: true, verified: false, markRead, threadMeta: { shares: {}, readSeq: '6' },
        loadReadingPage: vi.fn().mockResolvedValue({ messages: rows(7, 8), plans: [], next: '14' }) });
    });

    it('stays at the first new unread when verification extends an all-read cached page', async () => {
      h.chat.threadMeta = { shares: {}, readSeq: '23' };
      await show(cached());
      await settle(18000);
      expect(h.scrollToEnd).toHaveBeenCalled();
      verify('23');
      await show(verified({ messages: rows(18, 12), pageOldestSequence: 18 }));
      expect(h.scroll.initialScrollIndex).toMatchObject({ index: 6 });
      h.scrollToEnd.mockClear();
      await settle(18000);
      await scrollTo(6400, 18000);
      await act(async () => h.scroll.onContentSizeChange(390, 18015));
      expect(h.scrollToEnd).not.toHaveBeenCalled();
      expect(markRead).not.toHaveBeenCalled();
    });

    it('keeps unread messages unread when the reader touches the cached latest page before verification', async () => {
      await show(cached());
      await settle(18000);
      await scrollTo(17200, 18000);
      await drag(17180, 18000);
      verify('6');
      await show(verified());
      expect(h.scroll.initialScrollIndex).toMatchObject({ index: 0 });
      expect(byId('botGroup.row.msg7')).not.toBeNull();
      h.scrollToEnd.mockClear();
      await settle(23600);
      await scrollTo(56, 23600);
      await act(async () => h.scroll.onContentSizeChange(390, 23615));
      expect(h.scrollToEnd).not.toHaveBeenCalled();
      expect(markRead).not.toHaveBeenCalled();
    });

    it('does not move a reader who scrolled up before verification when the unread messages are on the same page', async () => {
      h.chat.threadMeta = { shares: {}, readSeq: '23' };
      await show(cached());
      await settle(18000);
      await scrollTo(17200, 18000);
      await drag(9000, 18000);
      const row = byId('botGroup.row.msg18');
      verify('23');
      h.scrollTo.mockClear(); h.scrollToEnd.mockClear();
      await show(verified({ messages: rows(13, 12), pageOldestSequence: 13 }));
      await act(async () => h.scroll.onContentSizeChange(390, 18200));
      expect(byId('botGroup.row.msg18')).toBe(row);
      expect(h.scrollTo).not.toHaveBeenCalled();
      expect(h.scrollToEnd).not.toHaveBeenCalled();
      expect(markRead).not.toHaveBeenCalled();
    });

    const send = async (value: string) => {
      await act(async () => {
        h.row.onFocus();
        h.row.onChangeText(value);
        h.row.onSelectionChange({ nativeEvent: { selection: { start: value.length, end: value.length } } });
      });
      await click('botGroup.composer.send');
    };

    it.each(['before', 'after'] as const)('follows the latest page when a message sent before verification is accepted %s it', async order => {
      let accept = () => {};
      h.chat.act = vi.fn(() => new Promise(resolve => { accept = () => resolve({}); }));
      await show(cached());
      await settle(18000);
      await send('early reply');
      expect(h.chat.act).toHaveBeenCalledWith('send', expect.objectContaining({ text: 'early reply' }));
      if (order === 'before') await act(async () => accept());
      verify('6');
      await show(verified());
      if (order === 'after') await act(async () => accept());
      await show(verified());
      expect(byId('botGroup.row.msg7')).toBeNull();
      expect(h.scroll.initialScrollAtEnd).toBe(true);
      h.scrollToEnd.mockClear();
      await settle(18000);
      expect(h.scrollToEnd).toHaveBeenCalled();
      await scrollTo(17200, 18000);
      expect(markRead).toHaveBeenCalled();
    });

    it.each(['before', 'after'] as const)('opens at the first unread when a message sent before verification fails %s it', async order => {
      let fail = () => {};
      h.chat.act = vi.fn(() => new Promise((_resolve, reject) => { fail = () => reject(new Error('CHAT_SEND_FAILED')); }));
      await show(cached());
      await settle(18000);
      await send('early reply');
      if (order === 'before') await act(async () => fail());
      verify('6');
      await show(verified());
      if (order === 'after') await act(async () => fail());
      expect(h.scroll.initialScrollIndex).toMatchObject({ index: 0 });
      expect(byId('botGroup.row.msg7')).not.toBeNull();
      h.scrollToEnd.mockClear();
      await settle(23600);
      await scrollTo(56, 23600);
      await act(async () => h.scroll.onContentSizeChange(390, 23615));
      expect(h.scrollToEnd).not.toHaveBeenCalled();
      expect(markRead).not.toHaveBeenCalled();
    });

    it('opens the latest page when another device finished reading before verification', async () => {
      await show(cached());
      verify('23');
      await show(verified());
      expect(h.chat.loadReadingPage).not.toHaveBeenCalled();
      expect(byId('botGroup.newMessagesDivider')).toBeNull();
      await settle(18000);
      expect(h.scrollToEnd).toHaveBeenCalled();
    });

    it.each(['scroll', 'button', 'send'] as const)('still marks the group read after the reader reaches the latest message by %s', async way => {
      h.chat.act = vi.fn(async () => ({}));
      await show(cached());
      await settle(18000);
      verify('6');
      await show(verified());
      await settle(23600);
      await scrollTo(56, 23600);
      expect(markRead).not.toHaveBeenCalled();
      if (way === 'scroll') await drag(22800, 23600);
      else if (way === 'button') {
        h.scrollToEnd.mockClear();
        await click('botGroup.jumpToLatest');
        expect(h.scrollToEnd).toHaveBeenCalled();
      } else {
        await send('reply');
        expect(h.scroll.initialScrollAtEnd).toBe(true);
      }
      await scrollTo(22800, 23600);
      expect(markRead).toHaveBeenCalled();
      expect(markRead.mock.lastCall?.[0]).toContain('msg23');
    });

    it.each(['standard', 'topic'] as const)('stays where the list is when the message on screen was deleted during a topic (%s mode)', async chatMode => {
      await show(cached());
      verify('6');
      await show(verified({ chatMode }));
      await settle(23600);
      await scrollTo(86, 23600);
      await openTopicAndLeave(verified({ chatMode }));
      await show(verified({ chatMode, messageUpdates: [message('msg7', 7, { serverSequence: '7', deleted: true, content: '', replyCount: 1 })] }));
      expect(byId('botGroup.row.msg8')).not.toBeNull();
      expect(h.scrollTo).not.toHaveBeenCalled();
      expect(h.scrollToEnd).not.toHaveBeenCalled();
      expect(h.alert).not.toHaveBeenCalled();
      expect(markRead).not.toHaveBeenCalled();
    });

    it('returns to a message on the cached latest page when verification moved the unread window during a topic', async () => {
      const old = group({ serverBacked: true, messages: rows(40, 12), hasMoreBefore: false });
      const fresh = verified({ messages: rows(40, 12), pageOldestSequence: 40 });
      const place = async () => act(async () => {
        (byId('botGroup.row.msg45') as unknown as HTMLElement & { nativeLayout: (event: unknown) => void })
          .nativeLayout({ nativeEvent: { layout: { y: 17300, height: 200 } } });
      });
      await show(old);
      await settle(18000);
      await place();
      await scrollTo(17200, 18000);
      await click('botGroup.thread.msg45');
      h.focused = false;
      await show(old);
      verify('6');
      await show(fresh);
      h.scrollTo.mockClear();
      h.focused = true;
      await show(fresh);
      await place();
      expect(byId('botGroup.row.msg45')).not.toBeNull();
      expect(h.scrollTo).toHaveBeenLastCalledWith({ y: 17200, animated: false });
      expect(markRead).not.toHaveBeenCalled();
    });

    it('stays with a sent message instead of returning to the earlier position once the rebuilt history arrives', async () => {
      h.chat.act = vi.fn(async () => ({}));
      await show(cached());
      verify('6');
      await show(verified());
      await settle(23600);
      await scrollTo(86, 23600);
      await openTopicAndLeave(verified());
      h.chat.loadReadingPage = vi.fn(() => new Promise(() => {}));
      const rebuilt = verified({ historyRevision: 'next', messages: rows(1, 12), pageOldestSequence: 7 });
      await show(rebuilt);
      h.scrollTo.mockClear();
      await send('reply');
      await show(rebuilt);
      await act(async () => {
        (byId('botGroup.row.msg7') as unknown as HTMLElement & { nativeLayout: (event: unknown) => void })
          .nativeLayout({ nativeEvent: { layout: { y: 1300, height: 200 } } });
      });
      expect(h.scrollTo).not.toHaveBeenCalled();
      expect(h.scroll.initialScrollAtEnd).toBe(true);
    });

    it('keeps the reader where they scrolled when a message sent before verification is accepted later', async () => {
      let accept = () => {};
      h.chat.act = vi.fn(() => new Promise(resolve => { accept = () => resolve({}); }));
      await show(cached());
      await settle(18000);
      await send('early reply');
      verify('6');
      await show(verified());
      await settle(23600);
      await drag(9000, 23600);
      h.scrollToEnd.mockClear();
      await act(async () => accept());
      await show(verified());
      await act(async () => h.scroll.onContentSizeChange(390, 23615));
      expect(byId('botGroup.row.msg7')).not.toBeNull();
      expect(h.scrollToEnd).not.toHaveBeenCalled();
      expect(markRead).not.toHaveBeenCalled();
    });

    it('does not follow the bottom after a same-page message sent before verification fails', async () => {
      h.chat.act = vi.fn(async () => { throw new Error('CHAT_SEND_FAILED'); });
      h.chat.threadMeta = { shares: {}, readSeq: '17' };
      await show(cached());
      await settle(18000);
      await scrollTo(8000, 18000);
      await send('early reply');
      verify('17');
      await show(verified({ readSequence: '17' }));
      h.scrollToEnd.mockClear();
      await act(async () => h.scroll.onContentSizeChange(390, 18015));
      expect(h.scrollToEnd).not.toHaveBeenCalled();
      expect(markRead).not.toHaveBeenCalled();
    });

    it.each(['gone', 'deleted placeholder'] as const)('opens the latest page without marking read when the rebuilt reading page meets it and the target is %s', async state => {
      await show(cached());
      verify('6');
      await show(verified());
      await settle(23600);
      await scrollTo(86, 23600);
      await openTopicAndLeave(verified());
      const rebuilt = verified({ historyRevision: 'next', messages: rows(12, 12), pageOldestSequence: 12 });
      const page = state === 'gone' ? rows(8, 8) : rows(7, 9).map(row => row.id === 'msg7' ? { ...row, deleted: true } : row);
      h.chat.loadReadingPage = vi.fn().mockResolvedValue({ messages: page, plans: [], next: '15' });
      h.chat.loadOlder = vi.fn(async () => {});
      await show(rebuilt);
      await show(rebuilt);
      expect(byId('botGroup.row.msg23')).not.toBeNull();
      expect(byId('botGroup.row.msg8')).toBeNull();
      expect(h.scroll.initialScrollAtEnd).toBe(true);
      expect(h.alert).not.toHaveBeenCalled();
      await settle(18000);
      await scrollTo(17200, 18000);
      expect(markRead).not.toHaveBeenCalled();
      await drag(17200, 18000);
      expect(markRead).toHaveBeenCalled();
    });

    it('waits for the reader before marking read when the message on screen is gone and the history was rebuilt during a topic', async () => {
      await show(cached());
      verify('6');
      await show(verified());
      await settle(23600);
      await scrollTo(86, 23600);
      await openTopicAndLeave(verified());
      const rebuilt = verified({ historyRevision: 'next', messages: rows(40, 12), pageOldestSequence: 40 });
      h.chat.loadReadingPage = vi.fn().mockResolvedValue({ messages: rows(8, 8), plans: [], next: '15' });
      h.chat.loadOlder = vi.fn(async () => {});
      await show(rebuilt);
      await show(rebuilt);
      expect(byId('botGroup.row.msg51')).not.toBeNull();
      expect(h.scroll.initialScrollAtEnd).toBe(true);
      expect(h.alert).not.toHaveBeenCalled();
      await settle(18000);
      await scrollTo(17200, 18000);
      expect(markRead).not.toHaveBeenCalled();
      await drag(17200, 18000);
      expect(markRead).toHaveBeenCalled();
    });
  });

  it.each([['group-latest', 'msg1200', '1200'], ['group-reading', 'msg201', '200']])('attributes a list crash to %s', async (boundary, rowId, readSeq) => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { serverSequence: String(start + i) }));
    Object.assign(h.chat, { server: true, verified: true, markRead: vi.fn(), threadMeta: { shares: {}, readSeq },
      loadReadingPage: vi.fn().mockResolvedValue({ messages: rows(201, 50), plans: [], next: '250' }) });
    h.listFailure = { rowId, error: new Error('Maximum update depth exceeded.') };
    await expect(render(group({ serverBacked: true, messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, ''))
      .rejects.toThrow('Maximum update depth exceeded.');
    expect(consumeRenderErrorBoundary(h.listFailure.error)).toBe(boundary);
  });

  it('pre-warms the latest page in the background and reveals it without remounting on jump to bottom', async () => {
    vi.useFakeTimers();
    try {
      const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
        message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
      const loadForward = vi.fn().mockResolvedValueOnce({ messages: rows(201, 50), plans: [], next: '250' });
      const markRead = vi.fn();
      const threadMeta = { shares: {}, readSeq: '200' };
      Object.assign(h.chat, { server: true, verified: true, loadReadingPage: loadForward, markRead, threadMeta });
      await render(group({ serverBacked: true, messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '');
      expect(byId('botGroup.row.msg1200')).toBeNull();
      await act(async () => { vi.advanceTimersByTime(40); });
      const warmedRow = byId('botGroup.row.msg1200');
      expect(warmedRow).not.toBeNull();
      const timelines = [...node.querySelectorAll('[data-testid="botGroup.timeline"]')];
      expect(timelines).toHaveLength(2);
      const latestScroll = h.scrolls['botGroup.timeline'];
      expect(latestScroll).toBeDefined();
      expect(markRead).not.toHaveBeenCalled();
      const rendersBeforeJump = h.textRender.mock.calls.length;
      await click('botGroup.jumpToLatest');
      expect(byId('botGroup.row.msg1200')).toBe(warmedRow);
      expect(h.textRender.mock.calls.length).toBe(rendersBeforeJump);
      await act(async () => { vi.advanceTimersByTime(150); });
      expect(byId('botGroup.row.msg201')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stays on latest after a historyRevision rebuild once the user jumped to latest', async () => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const loadForward = vi.fn().mockResolvedValue({ messages: rows(201, 50), plans: [], next: '250' });
    const threadMeta = { shares: {}, readSeq: '200' };
    Object.assign(h.chat, { server: true, verified: true, loadReadingPage: loadForward, threadMeta });
    await render(group({ serverBacked: true, historyRevision: 'rev-1', messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(loadForward).toHaveBeenCalledTimes(1);
    await click('botGroup.jumpToLatest');
    expect(byId('botGroup.row.msg1200')).not.toBeNull();

    await render(group({ serverBacked: true, historyRevision: 'rev-2', messages: rows(1151, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(loadForward).toHaveBeenCalledTimes(1);
    expect(byId('botGroup.row.msg1250')).not.toBeNull();
    expect(byId('botGroup.row.msg201')).toBeNull();
  });

  it('keeps the reading-pane spinner while online verification is in flight, falls back to cached latest when offline, and recovers cleanly after a rejected prefetch', async () => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const loadForward = vi.fn()
      .mockRejectedValueOnce(new Error('offline network error'))
      .mockResolvedValueOnce({ messages: rows(201, 50), plans: [], next: '250' });
    const markRead = vi.fn();
    Object.assign(h.chat, {
      server: true,
      online: true,
      verified: false,
      loadReadingPage: loadForward,
      markRead,
      threadMeta: { shares: {}, readSeq: '200' },
    });
    await render(group({ serverBacked: true, messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(byId('botGroup.row.msg1200')).toBeNull();
    expect(loadForward).toHaveBeenCalledTimes(1);
    expect(loadForward).toHaveBeenCalledWith('200');
    expect(markRead).not.toHaveBeenCalled();

    Object.assign(h.chat, { online: false, verified: false });
    await render(group({ serverBacked: true, messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(byId('botGroup.row.msg1200')).not.toBeNull();
    expect(markRead).not.toHaveBeenCalled();

    Object.assign(h.chat, { online: true, verified: false });
    await render(group({ serverBacked: true, messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(byId('botGroup.row.msg1200')).not.toBeNull();

    Object.assign(h.chat, { online: true, verified: true });
    await render(group({ serverBacked: true, messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(loadForward).toHaveBeenCalledTimes(2);
    expect(inReadingTimeline('botGroup.row.msg201')).not.toBeNull();
  });

  it('pins stayAtLatest when sending a message from the offline cached fallback so reconnecting does not jump back to ancient unread', async () => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const loadForward = vi.fn().mockResolvedValue({ messages: rows(201, 50), plans: [], next: '250' });
    const actSpy = vi.fn(async () => ({}));
    Object.assign(h.chat, {
      server: true,
      online: false,
      canQueue: true,
      verified: false,
      act: actSpy,
      loadReadingPage: loadForward,
      threadMeta: { shares: {}, readSeq: '200' },
    });
    await render(group({ serverBacked: true, messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(byId('botGroup.row.msg1200')).not.toBeNull();

    await act(async () => {
      h.row.onFocus();
      h.row.onChangeText('offline reply');
      h.row.onSelectionChange({ nativeEvent: { selection: { start: 13, end: 13 } } });
    });
    await click('botGroup.composer.send');
    expect(actSpy).toHaveBeenCalledWith('send', expect.objectContaining({ text: 'offline reply' }));

    Object.assign(h.chat, { online: true, verified: true });
    await render(group({ serverBacked: true, messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(loadForward).not.toHaveBeenCalled();
    expect(byId('botGroup.row.msg1200')).not.toBeNull();
    expect(byId('botGroup.row.msg201')).toBeNull();
  });

  it('does not lock stayAtLatest on an ordinary caught-up entry, so a long-background historyRevision rebuild still opens unread messages', async () => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const loadForward = vi.fn().mockResolvedValue({ messages: rows(1201, 50), plans: [], next: '1250' });
    const threadMeta = { shares: {}, readSeq: '1200' };
    Object.assign(h.chat, { server: true, verified: true, loadReadingPage: loadForward, threadMeta });
    await render(group({ serverBacked: true, historyRevision: 'rev-1', messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(loadForward).not.toHaveBeenCalled();
    expect(byId('botGroup.row.msg1200')).not.toBeNull();

    await render(group({ serverBacked: true, historyRevision: 'rev-2', messages: rows(2101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(loadForward).toHaveBeenCalledWith('1200');
    expect(inReadingTimeline('botGroup.row.msg1201')).not.toBeNull();
  });

  it('stays on latest after reconnecting when a verified caught-up group queued a send offline', async () => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const loadForward = vi.fn().mockResolvedValue({ messages: rows(1201, 50), plans: [], next: '1250' });
    const threadMeta = { shares: {}, readSeq: '1200' };
    const actSpy = vi.fn(async () => ({ effects: [] }));
    Object.assign(h.chat, { server: true, verified: true, online: false, canQueue: true, act: actSpy, loadReadingPage: loadForward, threadMeta });
    await render(group({ serverBacked: true, historyRevision: 'rev-1', messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(loadForward).not.toHaveBeenCalled();
    expect(byId('botGroup.row.msg1200')).not.toBeNull();

    await act(async () => {
      h.row.onFocus();
      h.row.onChangeText('sent message');
      h.row.onSelectionChange({ nativeEvent: { selection: { start: 12, end: 12 } } });
    });
    await click('botGroup.composer.send');
    expect(actSpy).toHaveBeenCalledWith('send', expect.objectContaining({ text: 'sent message' }));

    h.chat.online = true;
    await render(group({ serverBacked: true, historyRevision: 'rev-2', messages: rows(2101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(loadForward).not.toHaveBeenCalled();
    expect(byId('botGroup.row.msg2200')).not.toBeNull();
  });

  it('stays on latest for the immediate historyRevision refresh after sending in a caught-up main group', async () => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const loadForward = vi.fn().mockResolvedValue({ messages: rows(1201, 50), plans: [], next: '1250' });
    const threadMeta = { shares: {}, readSeq: '1200' };
    const actSpy = vi.fn(async () => ({ effects: [] }));
    Object.assign(h.chat, { server: true, verified: true, act: actSpy, loadReadingPage: loadForward, threadMeta });
    await render(group({ serverBacked: true, historyRevision: 'rev-1', messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(loadForward).not.toHaveBeenCalled();
    expect(byId('botGroup.row.msg1200')).not.toBeNull();

    await act(async () => {
      h.row.onFocus();
      h.row.onChangeText('sent message');
      h.row.onSelectionChange({ nativeEvent: { selection: { start: 12, end: 12 } } });
    });
    await click('botGroup.composer.send');
    expect(actSpy).toHaveBeenCalledWith('send', expect.objectContaining({ text: 'sent message' }));

    await render(group({ serverBacked: true, historyRevision: 'rev-2', messages: rows(1201, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(loadForward).not.toHaveBeenCalled();
    expect(byId('botGroup.row.msg1300')).not.toBeNull();
  });

  it('opens the unread window again when a sent message is followed by a long-background historyRevision rebuild', async () => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const loadForward = vi.fn().mockResolvedValue({ messages: rows(1201, 50), plans: [], next: '1250' });
    const threadMeta = { shares: {}, readSeq: '1200' };
    const actSpy = vi.fn(async () => ({ effects: [] }));
    Object.assign(h.chat, { server: true, verified: true, act: actSpy, loadReadingPage: loadForward, threadMeta });
    await render(group({ serverBacked: true, historyRevision: 'rev-1', messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(loadForward).not.toHaveBeenCalled();

    await act(async () => {
      h.row.onFocus();
      h.row.onChangeText('sent message');
      h.row.onSelectionChange({ nativeEvent: { selection: { start: 12, end: 12 } } });
    });
    await click('botGroup.composer.send');
    expect(actSpy).toHaveBeenCalledWith('send', expect.objectContaining({ text: 'sent message' }));

    await act(async () => {
      h.appState = 'background';
      h.appStateListeners.forEach(listener => listener('background'));
    });
    await act(async () => {
      h.appState = 'active';
      h.appStateListeners.forEach(listener => listener('active'));
    });
    await render(group({ serverBacked: true, historyRevision: 'rev-2', messages: rows(2101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(loadForward).toHaveBeenCalledWith('1200');
    expect(inReadingTimeline('botGroup.row.msg1201')).not.toBeNull();
  });

  it.each([
    ['goes to the background', 'background'],
    ['loses focus', 'blur'],
    ['is covered by the session drawer', 'drawer'],
    ['goes offline', 'offline'],
  ] as const)('opens the unread window when a pending send resolves after the app %s', async (_, interruption) => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const loadForward = vi.fn().mockResolvedValue({ messages: rows(1201, 50), plans: [], next: '1250' });
    const threadMeta = { shares: {}, readSeq: '1200' };
    let finish = () => {};
    const actSpy = vi.fn(() => new Promise(resolve => { finish = () => resolve({ effects: [] }); }));
    Object.assign(h.chat, { server: true, verified: true, act: actSpy, loadReadingPage: loadForward, threadMeta });
    await render(group({ serverBacked: true, historyRevision: 'rev-1', messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(loadForward).not.toHaveBeenCalled();

    await act(async () => {
      h.row.onFocus();
      h.row.onChangeText('sent message');
      h.row.onSelectionChange({ nativeEvent: { selection: { start: 12, end: 12 } } });
    });
    await click('botGroup.composer.send');
    expect(actSpy).toHaveBeenCalledWith('send', expect.objectContaining({ text: 'sent message' }));

    if (interruption === 'background') {
      await act(async () => {
        h.appState = 'background';
        h.appStateListeners.forEach(listener => listener('background'));
      });
    } else if (interruption === 'offline') {
      Object.assign(h.chat, { online: false, verified: false });
      await render(group({ serverBacked: true, historyRevision: 'rev-1', messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    } else if (interruption === 'blur') {
      h.focused = false;
      await render(group({ serverBacked: true, historyRevision: 'rev-1', messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    } else {
      await render(group({ serverBacked: true, historyRevision: 'rev-1', messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '', 'g1', true);
    }
    await act(async () => { finish(); });
    if (interruption === 'background') {
      await act(async () => {
        h.appState = 'active';
        h.appStateListeners.forEach(listener => listener('active'));
      });
    } else if (interruption === 'offline') {
      Object.assign(h.chat, { online: true, verified: true });
    } else if (interruption === 'blur') {
      h.focused = true;
      await render(group({ serverBacked: true, historyRevision: 'rev-1', messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    } else {
      await render(group({ serverBacked: true, historyRevision: 'rev-1', messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '', 'g1', false);
    }
    await render(group({ serverBacked: true, historyRevision: 'rev-2', messages: rows(2101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(loadForward).toHaveBeenCalledWith('1200');
    expect(inReadingTimeline('botGroup.row.msg1201')).not.toBeNull();
  });

  it.each([
    ['session drawer covers the chat', 'drawer'],
    ['session drawer covers the chat on the same render as the rebuild', 'drawer-same-render'],
    ['group settings sheet covers the chat', 'settings'],
  ] as const)('opens the unread window when the %s after sending', async (_, coverMode) => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const loadForward = vi.fn().mockResolvedValue({ messages: rows(1201, 50), plans: [], next: '1250' });
    const threadMeta = { shares: {}, readSeq: '1200' };
    const actSpy = vi.fn(async () => ({ effects: [] }));
    Object.assign(h.chat, { server: true, verified: true, act: actSpy, loadReadingPage: loadForward, threadMeta });
    await render(group({ serverBacked: true, historyRevision: 'rev-1', messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(loadForward).not.toHaveBeenCalled();

    await act(async () => {
      h.row.onFocus();
      h.row.onChangeText('sent message');
      h.row.onSelectionChange({ nativeEvent: { selection: { start: 12, end: 12 } } });
    });
    await click('botGroup.composer.send');
    expect(actSpy).toHaveBeenCalledWith('send', expect.objectContaining({ text: 'sent message' }));

    if (coverMode === 'drawer') {
      await render(group({ serverBacked: true, historyRevision: 'rev-1', messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '', 'g1', true);
      await render(group({ serverBacked: true, historyRevision: 'rev-1', messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '', 'g1', false);
      await render(group({ serverBacked: true, historyRevision: 'rev-2', messages: rows(2101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    } else if (coverMode === 'drawer-same-render') {
      await render(group({ serverBacked: true, historyRevision: 'rev-2', messages: rows(2101, 100), hasMoreBefore: true }), 'ready', undefined, '', 'g1', true);
      await render(group({ serverBacked: true, historyRevision: 'rev-2', messages: rows(2101, 100), hasMoreBefore: true }), 'ready', undefined, '', 'g1', false);
    } else {
      await click('botGroup.settingsButton');
      await render(group({ serverBacked: true, historyRevision: 'rev-2', messages: rows(2101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    }
    expect(loadForward).toHaveBeenCalledWith('1200');
    expect(inReadingTimeline('botGroup.row.msg1201')).not.toBeNull();
  });

  it('opens the unread window when the session drawer covers and uncovers the chat while a send is still pending', async () => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const loadForward = vi.fn().mockResolvedValue({ messages: rows(1201, 50), plans: [], next: '1250' });
    const threadMeta = { shares: {}, readSeq: '1200' };
    let finish = () => {};
    const actSpy = vi.fn(() => new Promise(resolve => { finish = () => resolve({ effects: [] }); }));
    Object.assign(h.chat, { server: true, verified: true, act: actSpy, loadReadingPage: loadForward, threadMeta });
    await render(group({ serverBacked: true, historyRevision: 'rev-1', messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(loadForward).not.toHaveBeenCalled();

    await act(async () => {
      h.row.onFocus();
      h.row.onChangeText('sent message');
      h.row.onSelectionChange({ nativeEvent: { selection: { start: 12, end: 12 } } });
    });
    await click('botGroup.composer.send');
    expect(actSpy).toHaveBeenCalledWith('send', expect.objectContaining({ text: 'sent message' }));

    await render(group({ serverBacked: true, historyRevision: 'rev-1', messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '', 'g1', true);
    await render(group({ serverBacked: true, historyRevision: 'rev-1', messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '', 'g1', false);
    await act(async () => { finish(); });
    await render(group({ serverBacked: true, historyRevision: 'rev-2', messages: rows(2101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(loadForward).toHaveBeenCalledWith('1200');
    expect(inReadingTimeline('botGroup.row.msg1201')).not.toBeNull();
  });

  it('opens the unread window when a foreground disconnect and reconnect rebuild the history after sending', async () => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const loadForward = vi.fn().mockResolvedValue({ messages: rows(1201, 50), plans: [], next: '1250' });
    const threadMeta = { shares: {}, readSeq: '1200' };
    const actSpy = vi.fn(async () => ({ effects: [] }));
    Object.assign(h.chat, { server: true, verified: true, act: actSpy, loadReadingPage: loadForward, threadMeta });
    await render(group({ serverBacked: true, historyRevision: 'rev-1', messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(loadForward).not.toHaveBeenCalled();

    await act(async () => {
      h.row.onFocus();
      h.row.onChangeText('sent message');
      h.row.onSelectionChange({ nativeEvent: { selection: { start: 12, end: 12 } } });
    });
    await click('botGroup.composer.send');
    expect(actSpy).toHaveBeenCalledWith('send', expect.objectContaining({ text: 'sent message' }));

    Object.assign(h.chat, { online: false, verified: false });
    await render(group({ serverBacked: true, historyRevision: 'rev-1', messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    Object.assign(h.chat, { online: true, verified: true });
    await render(group({ serverBacked: true, historyRevision: 'rev-2', messages: rows(2101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(loadForward).toHaveBeenCalledWith('1200');
    expect(inReadingTimeline('botGroup.row.msg1201')).not.toBeNull();
  });

  it('opens the unread window when a historyRevision rebuild follows the reader scrolling away from the bottom after sending', async () => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const loadForward = vi.fn().mockResolvedValue({ messages: rows(1201, 50), plans: [], next: '1250' });
    const threadMeta = { shares: {}, readSeq: '1200' };
    const actSpy = vi.fn(async () => ({ effects: [] }));
    Object.assign(h.chat, { server: true, verified: true, act: actSpy, loadReadingPage: loadForward, threadMeta });
    await render(group({ serverBacked: true, historyRevision: 'rev-1', messages: rows(1101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(loadForward).not.toHaveBeenCalled();

    await act(async () => {
      h.row.onFocus();
      h.row.onChangeText('sent message');
      h.row.onSelectionChange({ nativeEvent: { selection: { start: 12, end: 12 } } });
    });
    await click('botGroup.composer.send');
    expect(actSpy).toHaveBeenCalledWith('send', expect.objectContaining({ text: 'sent message' }));

    await act(async () => h.scroll.onScrollBeginDrag());
    await act(async () => h.scroll.onScroll({
      nativeEvent: {
        contentOffset: { y: 0 },
        contentSize: { height: 2000 },
        layoutMeasurement: { height: 500 },
      },
    }));
    await render(group({ serverBacked: true, historyRevision: 'rev-2', messages: rows(2101, 100), hasMoreBefore: true }), 'ready', undefined, '');
    expect(loadForward).toHaveBeenCalledWith('1200');
    expect(inReadingTimeline('botGroup.row.msg1201')).not.toBeNull();
  });

  it('keeps paging unread history when an older message edit is prepended to the latest group', async () => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const loadForward = vi.fn()
      .mockResolvedValueOnce({ messages: rows(201, 50), plans: [], next: '250' })
      .mockResolvedValueOnce({ messages: rows(251, 50), plans: [], next: '300' });
    const threadMeta = { shares: {}, readSeq: '200' };
    Object.assign(h.chat, { server: true, verified: true, loadReadingPage: loadForward, threadMeta });
    const tail = rows(1101, 100);
    await render(group({ serverBacked: true, messages: tail, hasMoreBefore: true }), 'ready', undefined, '');
    expect(inReadingTimeline('botGroup.row.msg201')).not.toBeNull();
    expect(inReadingTimeline('botGroup.row.msg1101')).toBeNull();

    const edited201 = message('msg201', 201, { content: 'Edited 201', serverSequence: '201' });
    await render(group({ serverBacked: true, messages: [edited201, ...tail], hasMoreBefore: true }), 'ready', undefined, '');
    expect(inReadingTimeline('botGroup.row.msg1101')).toBeNull();
    expect(byId('botGroup.jumpToLatest')).not.toBeNull();

    await act(async () => h.scroll.onScroll({
      nativeEvent: {
        contentOffset: { y: 1800 },
        contentSize: { height: 2400 },
        layoutMeasurement: { height: 600 },
      },
    }));
    expect(loadForward).toHaveBeenLastCalledWith('250');
    expect(inReadingTimeline('botGroup.row.msg251')).not.toBeNull();
    expect(inReadingTimeline('botGroup.row.msg1101')).toBeNull();
  });

  it('patches edited, reacted, and deleted messages inside the unread reading window from live messageUpdates', async () => {
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const readingRows = rows(201, 50);
    readingRows[2] = message('msg203', 203, {
      content: 'Reply to 202',
      serverSequence: '203',
      quote: { messageId: 'msg202', authorName: 'A', authorKind: 'user', excerpt: 'Seq 202', attachmentCount: 0, attachmentName: null, sequence: 202 },
    });
    const loadForward = vi.fn().mockResolvedValueOnce({ messages: readingRows, plans: [], next: '250' });
    const threadMeta = { shares: {}, readSeq: '200' };
    Object.assign(h.chat, { server: true, verified: true, loadReadingPage: loadForward, threadMeta });
    const tail = rows(1101, 100);
    await render(group({ serverBacked: true, messages: tail, hasMoreBefore: true, pageOldestSequence: 1101 }), 'ready', undefined, '');
    expect(inReadingTimeline('botGroup.row.msg201')?.textContent).toContain('Seq 201');
    expect(inReadingTimeline('botGroup.row.msg202')).not.toBeNull();

    const edited201 = message('msg201', 201, {
      content: 'Edited 201 live',
      serverSequence: '201',
      reactions: [{ emoji: '👍', count: 2, me: true }],
    });
    const deleted202 = message('msg202', 202, {
      content: '',
      serverSequence: '202',
      deleted: true,
    });
    await render(group({
      serverBacked: true,
      messages: tail,
      messageUpdates: [edited201, deleted202],
      hasMoreBefore: true,
      pageOldestSequence: 1101,
    }), 'ready', undefined, '');

    expect(inReadingTimeline('botGroup.row.msg201')?.textContent).toContain('Edited 201 live');
    expect(inReadingTimeline('botGroup.row.msg201')?.textContent).toContain('👍');
    expect(inReadingTimeline('botGroup.row.msg202')).toBeNull();
    expect(inReadingTimeline('botGroup.row.msg203')?.textContent).toContain('groupChat.quote.deleted');
    expect(inReadingTimeline('botGroup.row.msg1101')).toBeNull();
    expect(byId('botGroup.jumpToLatest')).not.toBeNull();
  });

  it('drops deleted or outdated topic reply previews while patching the unread reading window', async () => {
    const reply = (id: string, text: string) => ({ id, authorKind: 'user' as const, authorBotId: 'u-leo', authorName: 'Leo', isSelf: false, text, attachments: [], createdAt: 5_000 });
    const preview = { replies: [reply('r-first', 'First reply'), reply('r-old', 'Older reply'), reply('r-new', 'Newest reply')] };
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { authorKind: 'user', authorBotId: 'u-ada', authorName: 'Ada', content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const readingRows = rows(201, 50);
    readingRows[0] = { ...readingRows[0]!, replyCount: 3, threadPreview: preview };
    readingRows[1] = { ...readingRows[1]!, replyCount: 1, threadPreview: { replies: [reply('r-other', 'Another topic')] } };
    readingRows[2] = { ...readingRows[2]!, replyCount: 2, threadPreview: { replies: [reply('r-x', 'Fresh reply')] } };
    readingRows[3] = { ...readingRows[3]!, replyCount: 2, threadPreview: { replies: [reply('r-y', 'Doomed reply')] } };
    const loadForward = vi.fn().mockResolvedValueOnce({ messages: readingRows, plans: [], next: '250' });
    Object.assign(h.chat, { server: true, verified: true, loadReadingPage: loadForward, threadMeta: { shares: {}, readSeq: '200' } });
    const tail = rows(1101, 100);
    const data = (messageUpdates: BotGroupRemoteChatData['messages']) => group({
      serverBacked: true, supportsTopicMode: true, chatMode: 'topic', topicPostPermission: 'all',
      messages: tail, messageUpdates, hasMoreBefore: true, pageOldestSequence: 1101,
    });
    const row = (id: string) => inReadingTimeline('botGroup.row.' + id);
    const texts = (id: string) => [...row(id)?.querySelectorAll('[data-testid="botGroup.topicCard.latestReply"]') ?? []].map(line => Array.from(line.querySelectorAll('[data-testid$=".author"], [data-testid$=".summary"]'), child => child.textContent).join(' '));
    await render(data([]), 'ready', undefined, '');
    expect(texts('msg201')).toEqual(['Leo Older reply', 'Leo Newest reply']);
    expect(texts('msg202')).toEqual(['Leo Another topic']);

    await render(data([{ ...readingRows[1]!, threadPreview: undefined }]), 'ready', undefined, '');
    expect(texts('msg202')).toEqual([]);
    expect(row('msg202')?.textContent).not.toContain('Another topic');
    await render(data([{ ...readingRows[0]!, reactions: [{ emoji: '👍', count: 1, me: true }] }]), 'ready', undefined, '');
    expect(texts('msg201')).toEqual(['Leo Older reply', 'Leo Newest reply']);

    await render(data([message('r-new', 0, { threadRootId: 'msg201', deleted: true })]), 'ready', undefined, '');
    expect(texts('msg201')).toEqual(['Leo First reply', 'Leo Older reply']);
    expect(texts('msg202')).toEqual([]);
    expect(row('msg201')?.textContent).not.toContain('Newest reply');

    await render(data(['r-first', 'r-old'].map(id => message(id, 0, { threadRootId: 'msg201', deleted: true }))), 'ready', undefined, '');
    expect(texts('msg201')).toEqual([]);
    expect(row('msg201')?.textContent).not.toContain('First reply');
    expect(row('msg201')?.textContent).not.toContain('Older reply');
    expect(row('msg201')?.textContent).toContain('groupChat.thread.replyCount(count=3)');

    expect(texts('msg203')).toEqual(['Leo Fresh reply']);
    expect(texts('msg204')).toEqual(['Leo Doomed reply']);
    await render(data([{ ...readingRows[2]!, replyCount: 3, threadPreview: undefined }, { ...readingRows[3]!, replyCount: 1, threadPreview: undefined }]), 'ready', undefined, '');
    expect(texts('msg203')).toEqual([]);
    expect(row('msg203')?.textContent).toContain('groupChat.thread.replyCount(count=3)');
    expect(texts('msg204')).toEqual([]);
    expect(row('msg204')?.textContent).not.toContain('Doomed reply');
    expect(row('msg204')?.textContent).toContain('groupChat.thread.replyCount(count=1)');
  });

  it('drops deleted or outdated reply previews from topic posts after the group returns to standard mode', async () => {
    const reply = (id: string, text: string) => ({ id, authorKind: 'user' as const, authorBotId: 'u-leo', authorName: 'Leo', isSelf: false, text, attachments: [], createdAt: 5_000 });
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { authorKind: 'user', authorBotId: 'u-ada', authorName: 'Ada', content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const readingRows = rows(201, 50);
    readingRows[0] = { ...readingRows[0]!, entryMode: 'topic', replyCount: 2, threadPreview: { replies: [reply('r-old', 'Older reply'), reply('r-new', 'Newest reply')] } };
    readingRows[1] = { ...readingRows[1]!, entryMode: 'topic', replyCount: 1, threadPreview: { replies: [reply('r-other', 'Another topic')] } };
    const loadForward = vi.fn().mockResolvedValueOnce({ messages: readingRows, plans: [], next: '250' });
    Object.assign(h.chat, { server: true, verified: true, loadReadingPage: loadForward, threadMeta: { shares: {}, readSeq: '200' } });
    const data = (messageUpdates: BotGroupRemoteChatData['messages']) => group({
      serverBacked: true, supportsTopicMode: true, chatMode: 'standard',
      messages: rows(1101, 100), messageUpdates, hasMoreBefore: true, pageOldestSequence: 1101,
    });
    const row = (id: string) => inReadingTimeline('botGroup.row.' + id);
    const summaries = (id: string) => Array.from(row(id)?.querySelectorAll('[data-testid="botGroup.topicCard.latestReply.summary"]') ?? [], line => line.textContent);
    await render(data([]), 'ready', undefined, '');
    expect(summaries('msg201')).toEqual(['Older reply', 'Newest reply']);
    expect(summaries('msg202')).toEqual(['Another topic']);

    await render(data([message('r-new', 0, { threadRootId: 'msg201', deleted: true }), { ...readingRows[1]!, threadPreview: undefined }]), 'ready', undefined, '');
    expect(summaries('msg201')).toEqual(['Older reply']);
    expect(row('msg201')?.textContent).not.toContain('Newest reply');
    expect(summaries('msg202')).toEqual([]);
  });

  it('drops the stale topic reply preview when a deleted reply refreshes the root without a preview', async () => {
    const reply = (id: string, authorBotId: string, authorName: string, text: string) => ({ id, authorKind: 'user' as const, authorBotId, authorName, isSelf: false, text, attachments: [], createdAt: 5_000 });
    const rows = (start: number, n: number) => Array.from({ length: n }, (_, i) =>
      message('msg' + (start + i), start + i, { authorKind: 'user', authorBotId: 'u-ada', authorName: 'Ada', content: 'Seq ' + (start + i), serverSequence: String(start + i) }));
    const readingRows = rows(201, 50);
    const deletedReply = reply('r-2', 'u-bob', 'Bob', 'Deleted latest reply');
    readingRows[0] = { ...readingRows[0]!, replyCount: 2, threadPreview: { replies: [deletedReply], responders: [deletedReply] } };
    const loadForward = vi.fn().mockResolvedValueOnce({ messages: readingRows, plans: [], next: '250' });
    Object.assign(h.chat, { server: true, verified: true, loadReadingPage: loadForward, threadMeta: { shares: {}, readSeq: '200' } });
    const data = (messageUpdates: BotGroupRemoteChatData['messages']) => group({
      serverBacked: true, messages: rows(1101, 100), messageUpdates, hasMoreBefore: true, pageOldestSequence: 1101,
    });
    const entry = () => byId('botGroup.thread.msg201');
    const avatars = () => entry()?.firstElementChild?.children.length ?? 0;
    await render(data([]), 'ready', undefined, '');
    expect(avatars()).toBe(1);
    expect(entry()?.getAttribute('aria-description')).toContain('Deleted latest reply');

    await render(data([{ ...readingRows[0]!, replyCount: 1, threadPreview: undefined }]), 'ready', undefined, '');
    expect(avatars()).toBe(0);
    expect(entry()?.getAttribute('aria-description')).toBeNull();
  });

  it('shows the unread divider before the first unread main message on server groups and suppresses it for live arrivals after an already-read entry', async () => {
    const messages = [
      message('m1', 1, { serverSequence: '1', authorBotId: 'mimi', authorName: '咪咪', content: 'Already read', createdAt: 1_000 }),
      message('m2', 2, { serverSequence: '2', authorBotId: 'mimi', authorName: '咪咪', content: 'First unread', createdAt: 2_000 }),
    ];
    h.chat.server = true;
    h.chat.verified = true;
    h.chat.threadMeta = { shares: {}, readSeq: '1' };
    await render(group({ serverBacked: true, messages }), 'ready', undefined, '');
    const divider = byId('botGroup.newMessagesDivider');
    expect(divider).not.toBeNull();
    expect(divider?.textContent).toBe('groupChat.newMessagesBoundary');
    expect(divider?.children).toHaveLength(3);
    expect(divider?.children[1]?.textContent).toBe('groupChat.newMessagesBoundary');

    expect(h.scroll.initialScrollIndex).toMatchObject({ index: 1 });
    await act(async () => {
      h.scroll.onLayout({ nativeEvent: { layout: { height: 600 } } });
      h.scroll.onContentSizeChange(400, 2400);
    });
    expect(h.scrollToEnd).not.toHaveBeenCalled();

    h.chat.threadMeta = { shares: {}, readSeq: '2' };
    await render(group({ serverBacked: true, messages }), 'ready', undefined, '');
    expect(byId('botGroup.newMessagesDivider')).not.toBeNull();

    h.chat.threadMeta = { shares: {}, readSeq: '2' };
    await render(group({ id: 'g2', serverBacked: true, messages }), 'ready', undefined, '', 'g2');
    expect(byId('botGroup.newMessagesDivider')).toBeNull();
    await render(group({
      id: 'g2',
      serverBacked: true,
      messages: [...messages, message('m3', 3, { serverSequence: '3', authorBotId: 'mimi', authorName: '咪咪', content: 'Live reply', createdAt: 3_000 })],
    }), 'ready', undefined, '', 'g2');
    expect(byId('botGroup.newMessagesDivider')).toBeNull();
  });

  it.each([true, false])('does not mark messages already read on another device as NEW when reopening from cache (online: %s)', async online => {
    const data = group({ serverBacked: true, messages: [
      message('m1', 1, { serverSequence: '1', content: 'Earlier' }),
      message('m2', 2, { serverSequence: '2', content: 'Read elsewhere' }),
    ] });
    h.chat.server = true;
    h.chat.online = online;
    h.chat.verified = false;
    h.chat.threadMeta = { shares: {}, readSeq: '1' };
    await render(data, 'ready', undefined, '');
    h.chat.online = true;
    h.chat.verified = true;
    h.chat.threadMeta = { shares: {}, readSeq: '2' };
    await render(data, 'ready', undefined, '');
    expect(byId('botGroup.newMessagesDivider')).toBeNull();
  });

  it.each(['ios', 'android'])('calibrates an offline unread divider once from the first verified detail on %s', async platform => {
    h.platform.OS = platform;
    const data = group({ serverBacked: true, messages: [
      message('m1', 1, { serverSequence: '1', content: 'Earlier' }),
      message('m2', 2, { serverSequence: '2', content: 'Read elsewhere' }),
      message('m3', 3, { serverSequence: '3', content: 'Still unread' }),
    ] });
    Object.assign(h.chat, { server: true, online: false, verified: false, threadMeta: { shares: {}, readSeq: '1' } });
    const dividerRow = () => byId('botGroup.newMessagesDivider')?.parentElement?.textContent;
    await render(data, 'ready', undefined, '');
    expect(dividerRow()).toContain('Read elsewhere');
    h.chat.online = true;
    await render(data, 'ready', undefined, '');
    expect(dividerRow()).toContain('Read elsewhere');
    Object.assign(h.chat, { verified: true, threadMeta: { shares: {}, readSeq: '2' } });
    await render(data, 'ready', undefined, '');
    expect(dividerRow()).toContain('Still unread');
    expect(dividerRow()).not.toContain('Read elsewhere');
    h.chat.threadMeta = { shares: {}, readSeq: '3' };
    await render(data, 'ready', undefined, '');
    expect(dividerRow()).toContain('Still unread');
    h.chat.online = false;
    await render(data, 'ready', undefined, '');
    h.chat.online = true;
    await render(data, 'ready', undefined, '');
    expect(dividerRow()).toContain('Still unread');
    await render({ ...data, id: 'g2' }, 'ready', undefined, '', 'g2');
    expect(byId('botGroup.newMessagesDivider')).toBeNull();
    h.accountGeneration++;
    Object.assign(h.chat, { online: false, verified: false, threadMeta: { shares: {}, readSeq: '1' } });
    await render({ ...data, id: 'g2' }, 'ready', undefined, '', 'g2');
    expect(dividerRow()).toContain('Read elsewhere');
    Object.assign(h.chat, { online: true, verified: true, threadMeta: { shares: {}, readSeq: '3' } });
    await render({ ...data, id: 'g2' }, 'ready', undefined, '', 'g2');
    expect(byId('botGroup.newMessagesDivider')).toBeNull();
  });

  it('reveals an unread message in older history even when the entry page contains only my messages', async () => {
    h.chat.server = true;
    h.chat.verified = true;
    h.chat.threadMeta = { shares: {}, readSeq: '1' };
    const mine = message('mine', 3, { authorKind: 'user', isSelf: true });
    await render(group({ serverBacked: true, hasMoreBefore: true, messages: [mine] }), 'ready', undefined, '');
    expect(byId('botGroup.newMessagesDivider')).toBeNull();
    h.chat.threadMeta = { shares: {}, readSeq: '3' };
    await render(group({ serverBacked: true, messages: [
      message('read', 1, { content: 'Already read' }), message('unread', 2, { content: 'Earlier unread' }), mine,
    ] }), 'ready', undefined, '');
    expect(byId('botGroup.newMessagesDivider')).not.toBeNull();
  });

  it('waits for the saved host read position before acknowledging a cold-opened group', async () => {
    let restore!: (at: number) => void;
    h.localReadAt.mockImplementationOnce(() => new Promise(resolve => { restore = resolve; }));
    const messages = [message('read', 1, { createdAt: 1000 }), message('unread', 2, { createdAt: 2000 })];
    await render(group({ messages }));
    expect(byId('botGroup.timeline')).toBeNull();
    expect(h.markRead).not.toHaveBeenCalled();
    await act(async () => restore(1000));
    expect(byId('botGroup.newMessagesDivider')).not.toBeNull();
    expect(h.scroll.initialScrollIndex).toMatchObject({ index: 1 });
    await act(async () => {
      h.scroll.onLoad();
      h.scroll.onScroll({ nativeEvent: {
        contentOffset: { y: 0 }, contentSize: { height: 300 }, layoutMeasurement: { height: 700 },
      } });
    });
    expect(h.markRead).toHaveBeenCalledWith('owner', 'mac', 'g1', 2000);
  });

  it('uses local cached readAt for host-backed groups and hides the divider when the first message is unread', async () => {
    h.localReadAt.mockResolvedValue(1_000);
    await render(group({
      messages: [
        message('m1', 1, { authorKind: 'user', content: 'Mine', createdAt: 1_000 }),
        message('m2', 2, { authorBotId: 'mimi', authorName: '咪咪', content: 'Unread', createdAt: 2_000 }),
      ],
    }), 'ready', undefined, 'mac', 'g-local');
    expect(byId('botGroup.newMessagesDivider')).not.toBeNull();

    h.localReadAt.mockResolvedValue(0);
    await render(group({
      id: 'g-first-unread',
      messages: [message('m1', 1, { authorBotId: 'mimi', authorName: '咪咪', content: 'Only unread', createdAt: 2_000 })],
    }), 'ready', undefined, 'mac', 'g-first-unread');
    expect(byId('botGroup.newMessagesDivider')).toBeNull();
  });
});

it('refreshes a running topic before its first reply without leaking main group activity into other rows', async () => {
  h.chat.server = true;
  const topic = {
    rootId: 'first', rootText: 'First reply', rootAuthorName: 'Jo', rootAuthorBotId: null,
    replyCount: 0, participated: true, unread: { count: 0, mentioned: false }, lastReply: null,
  };
  const reply = { ...topic, replyCount: 1, lastReply: { authorName: 'Jo', text: 'release.pdf', createdAt: 100 } };
  const listThreads = vi.fn().mockResolvedValueOnce({ threads: [], hasMore: false, nextBefore: null })
    .mockResolvedValue({ threads: [reply], hasMore: false, nextBefore: null });
  h.chat.listThreads = listThreads;
  const speaker = { botId: 'abu', sessionId: null, activity: 'reply', executionStatus: 'running' } as const;
  const show = (finished: boolean) => render(group({
    serverBacked: true, supportsGroupThreadIndex: true,
    messages: [message('first', 1, { isSelf: true, authorKind: 'user', authorName: 'Jo', content: 'First reply', replyCount: finished ? 1 : 0 })],
    threads: [
      ...(finished ? [reply] : []),
      { ...topic, rootId: 'other', rootText: 'Other topic' },
    ],
    round: { status: 'running', canContinue: false, speakers: [
      { ...speaker, threadRootId: null },
      ...(finished ? [] : [{ ...speaker, threadRootId: 'first' }]),
    ] },
  }), 'ready', undefined, '');
  await show(false);
  await click('botGroup.threadsButton');
  expect(byId('botGroup.threadIndex.row.first')?.querySelector('i[data-testid="spinner"]')).toBeTruthy();
  expect(byId('botGroup.threadIndex.row.other')?.querySelector('i[data-testid="spinner"]')).toBeNull();
  expect(byId('botGroup.threadIndex.sheet')?.textContent).toContain('groupChat.task.live.running');
  expect(listThreads).toHaveBeenCalledTimes(1);
  vi.useFakeTimers();
  await show(true);
  expect(byId('botGroup.threadIndex.row.first')?.querySelector('i[data-testid="spinner"]')).toBeNull();
  expect(listThreads).toHaveBeenCalledTimes(1);
  expect(byId('botGroup.threadIndex.sheet')?.textContent).toContain('Jo · release.pdf');
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  expect(listThreads).toHaveBeenCalledTimes(2);
  expect(all('botGroup.threadIndex.row.first')).toHaveLength(1);
  expect(byId('botGroup.threadIndex.sheet')?.textContent).toContain('Jo · release.pdf');
});

it('opens the in-group thread index sheet, filters tabs and search, and jumps to the mention message', async () => {
  h.chat.server = true;
  const threads = [
    {
      rootId: 'root-mention',
      rootText: 'Release checklist',
      rootAuthorName: 'Alice',
      rootAuthorBotId: 'alice',
      rootCreatedAt: 1_000,
      replyCount: 3,
      following: false,
      participated: false,
      mentionedMe: true,
      lastReply: { messageId: 'm-tail', authorName: 'Bob', text: 'Updated notes', createdAt: 3_000 },
      lastMention: { messageId: 'm-mention', authorName: 'Alice', text: '@Me please verify', createdAt: 2_500 },
      responders: [{ id: 'alice', authorName: 'Alice', authorBotId: 'alice' }],
      unread: { count: 2, mentioned: true },
    },
    {
      rootId: 'root-other',
      rootText: 'Random chatter',
      rootAuthorName: 'Bob',
      rootAuthorBotId: 'bob',
      rootCreatedAt: 500,
      replyCount: 1,
      following: false,
      participated: false,
      mentionedMe: false,
      lastReply: { messageId: 'o-1', authorName: 'Bob', text: 'Unrelated', createdAt: 1_500 },
      responders: [{ id: 'bob', authorName: 'Bob', authorBotId: 'bob' }],
      refs: [
        { kind: 'issue' as const, provider: 'github' as const, host: 'github.com', owner: 'makecindy', repo: 'cindy', number: 13022, url: 'https://github.com/makecindy/cindy/issues/13022' },
        { kind: 'pr' as const, provider: 'github' as const, host: 'github.com', owner: 'makecindy', repo: 'cindy', number: 13080, url: 'https://github.com/makecindy/cindy/pull/13080' },
      ],
      unread: { count: 0, mentioned: false },
    },
  ];
  await render(group({ serverBacked: true, threads }), 'ready', undefined, '');
  expect(byId('botGroup.threadsButton')).not.toBeNull();
  expect(byId('botGroup.threadsUnreadDot')).not.toBeNull();
  expect(byId('botGroup.threadHint')).not.toBeNull();

  await click('botGroup.threadsButton');
  expect(byId('botGroup.threadIndex.sheet')).not.toBeNull();
  expect(byId('botGroup.threadIndex.row.root-mention')).not.toBeNull();
  expect(byId('botGroup.threadIndex.row.root-other')).toBeNull();

  expect(byId('botGroup.threadIndex.sheet')?.textContent).toContain('Alice · @Me please verify');
  expect(byId('botGroup.threadIndex.sheet')?.textContent).not.toContain('Bob · Updated notes');
  await click('botGroup.threadIndex.filter.all');
  expect(byId('botGroup.threadIndex.sheet')?.textContent).toContain('Bob · Updated notes');
  expect(byId('botGroup.threadIndex.row.root-other')).not.toBeNull();
  expect(byId('botGroup.threadIndex.ref.issue.root-other')).not.toBeNull();
  expect(byId('botGroup.threadIndex.ref.pr.root-other')).not.toBeNull();
  await act(async () => h.inputs['botGroup.threadIndex.search'].onChangeText('chatter'));
  expect(byId('botGroup.threadIndex.row.root-other')).not.toBeNull();
  expect(byId('botGroup.threadIndex.row.root-mention')).toBeNull();
  await act(async () => h.inputs['botGroup.threadIndex.search'].onChangeText(''));

  expect(byId('botGroup.threadIndex.filter.mentions')).toBeNull();

  await click('botGroup.threadIndex.filter.mine');
  expect(byId('botGroup.threadIndex.row.root-mention')).not.toBeNull();
  expect(byId('botGroup.threadIndex.row.root-other')).toBeNull();
  await click('botGroup.threadIndex.row.root-mention');
  expect(h.push).toHaveBeenLastCalledWith({
    pathname: '/companions/groups/[groupId]',
    params: { groupId: 'g1', threadRootId: 'root-mention', messageId: 'm-mention' },
  });
});

it('paginates server-indexed threads in BotGroupThreadListSheet with Load more and retry', async () => {
  const listThreads = vi.fn()
    .mockResolvedValueOnce({
      threads: [{
        rootId: 'root-p1', rootAuthorName: 'Alice', rootAuthorBotId: 'alice',
        rootText: 'First server thread', rootCreatedAt: Date.now() - 60_000,
        replyCount: 2, following: false, participated: true,
        unread: { count: 0, mentioned: false },
        lastReply: { authorName: 'Me', text: 'Page 1 reply', createdAt: Date.now() - 30_000 },
      }],
      hasMore: true,
      nextBefore: '120',
    })
    .mockRejectedValueOnce(new Error('RATE_LIMITED'))
    .mockResolvedValueOnce({
      threads: [{
        rootId: 'root-p2', rootAuthorName: 'Bob', rootAuthorBotId: 'bob',
        rootText: 'Second server thread', rootCreatedAt: Date.now() - 10 * 86_400_000,
        replyCount: 5, following: true, participated: false,
        unread: { count: 0, mentioned: false },
        lastReply: { authorName: 'Bob', text: 'Page 2 reply', createdAt: Date.now() - 9 * 86_400_000 },
      }],
      hasMore: false,
      nextBefore: null,
    });
  const backfillThreads = vi.fn();
  h.chat.server = true;
  h.chat.listThreads = listThreads;
  h.chat.backfillThreads = backfillThreads;
  await render(group({ serverBacked: true, supportsGroupThreadIndex: true, threads: [] }), 'ready', undefined, '');

  await click('botGroup.threadsButton');
  expect(backfillThreads).not.toHaveBeenCalled();
  expect(byId('botGroup.threadIndex.row.root-p1')).not.toBeNull();
  expect(byId('botGroup.threadIndex.loadMore')).not.toBeNull();

  await click('botGroup.threadIndex.loadMore');
  expect(byId('botGroup.threadIndex.loadMoreRetry')).not.toBeNull();

  await click('botGroup.threadIndex.loadMoreRetry');
  expect(byId('botGroup.threadIndex.row.root-p2')).not.toBeNull();
  expect(byId('botGroup.threadIndex.loadMore')).toBeNull();
  expect(listThreads).toHaveBeenLastCalledWith({ scope: 'mine', before: '120', limit: 20 }, expect.anything());
});

it('refreshes server-indexed thread PR refs on mobile when a live reply is edited in place', async () => {
  const now = Date.now();
  const pr10 = { kind: 'pr' as const, provider: 'github' as const, host: 'github.com', owner: 'makecindy', repo: 'cindy', number: 10, url: 'https://github.com/makecindy/cindy/pull/10' };
  const pr20 = { kind: 'pr' as const, provider: 'github' as const, host: 'github.com', owner: 'makecindy', repo: 'cindy', number: 20, url: 'https://github.com/makecindy/cindy/pull/20' };
  const makeSummary = (pr: typeof pr10, text: string) => ({
    rootId: 'root-pr-edit',
    rootAuthorName: 'Alice',
    rootAuthorBotId: 'alice',
    rootText: 'Release thread',
    rootCreatedAt: now - 60_000,
    replyCount: 1,
    following: false,
    participated: true,
    unread: { count: 0, mentioned: false },
    refs: [pr],
    lastReplySeq: '10',
    lastReply: { authorName: 'Bob', text, createdAt: now - 5_000 },
  });
  const listThreads = vi.fn()
    .mockResolvedValueOnce({ threads: [makeSummary(pr10, 'See #10')], hasMore: false, nextBefore: null })
    .mockResolvedValueOnce({ threads: [makeSummary(pr20, 'See #20')], hasMore: false, nextBefore: null });
  h.chat.server = true;
  h.chat.listThreads = listThreads;
  await render(group({
    serverBacked: true,
    supportsGroupThreadIndex: true,
    threads: [makeSummary(pr10, 'See #10')],
  }), 'ready', undefined, '');

  await click('botGroup.threadsButton');
  expect(byId('botGroup.threadIndex.ref.pr.root-pr-edit')?.textContent).toContain('#10');

  vi.useFakeTimers();
  try {
    h.chat.state = {
      kind: 'ready',
      group: group({
        serverBacked: true,
        supportsGroupThreadIndex: true,
        threads: [makeSummary(pr20, 'See #20')],
      }),
    };
    await act(async () => {
      root.render(el(testThemeContext.Provider, { value: h.themeMode },
        el(BotGroupChatScreen, { deviceId: '', deviceName: '', groupId: 'g1' })));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(listThreads).toHaveBeenCalledTimes(2);
    expect(byId('botGroup.threadIndex.ref.pr.root-pr-edit')?.textContent).toContain('#20');
  } finally {
    vi.useRealTimers();
  }
});

it('pauses mobile thread-index 429 retries while backgrounded and resumes with one coalesced refresh on foreground', async () => {
  vi.useFakeTimers();
  try {
    const now = Date.now();
    const makeSummary = (replyCount: number, text: string) => ({
      rootId: 'root-bg-retry',
      rootAuthorName: 'Alice',
      rootAuthorBotId: 'alice',
      rootText: text,
      rootCreatedAt: now - 60_000,
      replyCount,
      following: false,
      participated: true,
      unread: { count: 0, mentioned: false },
      lastReplySeq: String(10 + replyCount),
      lastReply: { authorName: 'Bob', text: `Reply ${replyCount}`, createdAt: now - 5_000 + replyCount * 1000 },
    });
    const listThreads = vi.fn()
      .mockResolvedValueOnce({ threads: [makeSummary(1, 'Initial topic')], hasMore: false, nextBefore: null })
      .mockImplementationOnce(() => Promise.reject(Object.assign(new Error('RATE_LIMITED'), { status: 429, retryAt: Date.now() + 5_000 })))
      .mockResolvedValueOnce({ threads: [makeSummary(3, 'Foreground updated topic')], hasMore: false, nextBefore: null });
    h.chat.server = true;
    h.chat.listThreads = listThreads;
    h.appState = 'active';
    await render(group({
      serverBacked: true,
      supportsGroupThreadIndex: true,
      threads: [makeSummary(1, 'Initial topic')],
    }), 'ready', undefined, '');

    await click('botGroup.threadsButton');
    expect(listThreads).toHaveBeenCalledTimes(1);

    h.chat.state = {
      kind: 'ready',
      group: group({
        serverBacked: true,
        supportsGroupThreadIndex: true,
        threads: [makeSummary(2, 'Initial topic')],
      }),
    };
    await act(async () => {
      root.render(el(testThemeContext.Provider, { value: h.themeMode },
        el(BotGroupChatScreen, { deviceId: '', deviceName: '', groupId: 'g1' })));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(listThreads).toHaveBeenCalledTimes(2);

    await act(async () => {
      h.appState = 'background';
      for (const listener of h.appStateListeners) listener('background');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    h.chat.state = {
      kind: 'ready',
      group: group({
        serverBacked: true,
        supportsGroupThreadIndex: true,
        threads: [makeSummary(3, 'Foreground updated topic')],
      }),
    };
    await act(async () => {
      root.render(el(testThemeContext.Provider, { value: h.themeMode },
        el(BotGroupChatScreen, { deviceId: '', deviceName: '', groupId: 'g1' })));
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(listThreads).toHaveBeenCalledTimes(2);

    await act(async () => {
      h.appState = 'active';
      for (const listener of h.appStateListeners) listener('active');
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(listThreads).toHaveBeenCalledTimes(3);
    expect(byId('botGroup.threadIndex.row.root-bg-retry')?.textContent).toContain('Foreground updated topic');
  } finally {
    h.appState = 'active';
    vi.useRealTimers();
  }
});

it('reconciles cross-device read clears and unfollows on mobile page-2 threads via threadReadSignature', async () => {
  const now = Date.now();
  const headRow = {
    rootId: 'root-m-p1',
    rootAuthorName: 'Alice',
    rootAuthorBotId: 'alice',
    rootText: 'Mobile page 1',
    rootCreatedAt: now - 60_000,
    replyCount: 1,
    following: true,
    participated: true,
    unread: { count: 0, mentioned: false },
    lastReplySeq: '100',
    lastReply: { authorName: 'Alice', text: 'Head reply', createdAt: now - 1_000 },
  };
  const page2Row = {
    rootId: 'root-m-p2',
    rootAuthorName: 'Bob',
    rootAuthorBotId: 'bob',
    rootText: 'Mobile page 2 unread',
    rootCreatedAt: now - 120_000,
    replyCount: 2,
    following: true,
    participated: true,
    mentionedMe: true,
    unread: { count: 2, mentioned: true, latest: 50 },
    lastReplySeq: '50',
    lastReply: { authorName: 'Bob', text: 'Old reply', createdAt: now - 30_000 },
  };
  const page2FollowOnlyRow = {
    rootId: 'root-m-p2-follow',
    rootAuthorName: 'Carol',
    rootAuthorBotId: 'carol',
    rootText: 'Mobile page 2 followed-only',
    rootCreatedAt: now - 130_000,
    replyCount: 2,
    following: true,
    participated: false,
    mentionedMe: false,
    unread: { count: 1, mentioned: false, latest: 45 },
    lastReplySeq: '45',
    lastReply: { authorName: 'Carol', text: 'Followed reply', createdAt: now - 40_000 },
  };
  const listThreads = vi.fn().mockImplementation((options?: { before?: string }) => {
    if (options?.before === '100') return Promise.resolve({ threads: [page2Row, page2FollowOnlyRow], hasMore: false, nextBefore: null });
    return Promise.resolve({ threads: [headRow], hasMore: true, nextBefore: '100' });
  });
  h.chat.server = true;
  h.chat.listThreads = listThreads;
  await render(group({
    serverBacked: true,
    supportsGroupThreadIndex: true,
    threadReadSignature: 'root-m-p2:40:1|root-m-p2-follow:40:1',
    threads: [headRow],
  }), 'ready', undefined, '');

  await click('botGroup.threadsButton');
  await click('botGroup.threadIndex.loadMore');
  expect(byId('botGroup.threadIndex.row.root-m-p2')).not.toBeNull();
  expect(byId('botGroup.threadIndex.row.root-m-p2-follow')).not.toBeNull();
  expect(byId('botGroup.threadIndex.row.root-m-p2')?.querySelector('[aria-label="groupChat.thread.newReplies(count=2)"]')?.textContent).toBe('2');

  vi.useFakeTimers();
  try {
    h.chat.state = {
      kind: 'ready',
      group: group({
        serverBacked: true,
        supportsGroupThreadIndex: true,
        threadReadSignature: 'root-m-p2:50:1|root-m-p2-follow:40:0',
        threads: [headRow],
      }),
    };
    await act(async () => {
      root.render(el(testThemeContext.Provider, { value: h.themeMode },
        el(BotGroupChatScreen, { deviceId: '', deviceName: '', groupId: 'g1' })));
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(byId('botGroup.threadIndex.row.root-m-p2')).not.toBeNull();
    expect(byId('botGroup.threadIndex.row.root-m-p2-follow')).toBeNull();
    expect(byId('botGroup.threadIndex.sheet')?.querySelector('[aria-label^="groupChat.thread.newReplies"]')).toBeNull();

    const newFollowRow = {
      rootId: 'root-m-new-follow',
      rootAuthorName: 'Dave',
      rootAuthorBotId: 'dave',
      rootText: 'Mobile newly followed historical',
      rootCreatedAt: now - 110_000,
      replyCount: 2,
      following: true,
      participated: false,
      mentionedMe: false,
      unread: { count: 0, mentioned: false },
      lastReplySeq: '70',
      lastReply: { authorName: 'Dave', text: 'History reply', createdAt: now - 20_000 },
    };
    listThreads.mockImplementation((options?: { before?: string }) => {
      if (options?.before === '100') return Promise.resolve({ threads: [newFollowRow, page2Row], hasMore: false, nextBefore: null });
      return Promise.resolve({ threads: [headRow], hasMore: true, nextBefore: '100' });
    });
    h.chat.state = {
      kind: 'ready',
      group: group({
        serverBacked: true,
        supportsGroupThreadIndex: true,
        threadReadSignature: 'root-m-p2:50:1|root-m-p2-follow:40:0|root-m-new-follow:70:1',
        threads: [headRow],
      }),
    };
    await act(async () => {
      root.render(el(testThemeContext.Provider, { value: h.themeMode },
        el(BotGroupChatScreen, { deviceId: '', deviceName: '', groupId: 'g1' })));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(byId('botGroup.threadIndex.loadMore')).not.toBeNull();
    await click('botGroup.threadIndex.loadMore');
    expect(byId('botGroup.threadIndex.row.root-m-new-follow')).not.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('resets active mobile search pagination on live updates so newly matching historical threads load', async () => {
  const now = Date.now();
  const makeRow = (rootId: string, rootText: string, lastReplySeq: string, lastText = 'reply') => ({
    rootId,
    rootAuthorName: 'Alice',
    rootAuthorBotId: 'alice',
    rootText,
    rootCreatedAt: now - 10_000,
    replyCount: 1,
    following: true,
    participated: true,
    mentionedMe: false,
    unread: { count: 0, mentioned: false },
    lastReplySeq,
    lastReply: { authorName: 'Alice', text: lastText, createdAt: now - 1_000 },
  });
  const headRow = makeRow('root-ms-head', 'Mobile release head', '100', 'v1');
  const oldRow = makeRow('root-ms-old', 'Mobile release old', '50', 'old');
  const editedRow = makeRow('root-ms-edited', 'Mobile release edited', '70', 'edited match');

  let includeEdited = false;
  const listThreads = vi.fn().mockImplementation((options?: { before?: string; query?: string }) => {
    if (options?.query === 'release') {
      if (options.before === '100') {
        return Promise.resolve({
          threads: includeEdited ? [editedRow, oldRow] : [oldRow],
          hasMore: false,
          nextBefore: null,
        });
      }
      return Promise.resolve({ threads: [headRow], hasMore: true, nextBefore: '100' });
    }
    return Promise.resolve({ threads: [headRow], hasMore: false, nextBefore: null });
  });
  h.chat.server = true;
  h.chat.listThreads = listThreads;
  await render(group({
    serverBacked: true,
    supportsGroupThreadIndex: true,
    threads: [headRow],
  }), 'ready', undefined, '');

  await click('botGroup.threadsButton');
  expect(byId('botGroup.threadIndex.row.root-ms-head')).not.toBeNull();

  vi.useFakeTimers();
  try {
    await act(async () => {
      h.inputs['botGroup.threadIndex.search'].onChangeText('release');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    await click('botGroup.threadIndex.loadMore');
    expect(byId('botGroup.threadIndex.row.root-ms-old')).not.toBeNull();
    expect(byId('botGroup.threadIndex.loadMore')).toBeNull();

    includeEdited = true;
    h.chat.state = {
      kind: 'ready',
      group: group({
        serverBacked: true,
        supportsGroupThreadIndex: true,
        threads: [makeRow('root-ms-head', 'Mobile release head', '100', 'v2')],
      }),
    };
    await act(async () => {
      root.render(el(testThemeContext.Provider, { value: h.themeMode },
        el(BotGroupChatScreen, { deviceId: '', deviceName: '', groupId: 'g1' })));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(byId('botGroup.threadIndex.loadMore')).not.toBeNull();
    await click('botGroup.threadIndex.loadMore');
    expect(byId('botGroup.threadIndex.row.root-ms-edited')).not.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('preserves earlier unread mobile thread mentions and caps automatic 429 live retries', async () => {
  const now = Date.now();
  const serverRow = {
    rootId: 'root-mob-mention',
    rootAuthorName: 'Alice',
    rootAuthorBotId: 'alice',
    rootText: 'Mobile unfollowed multi-mention',
    rootCreatedAt: now - 10_000,
    replyCount: 3,
    following: false,
    participated: false,
    mentionedMe: true,
    lastMention: { messageId: 'm-mob-latest', authorName: 'Alice', text: '@Me latest', createdAt: now - 2_000 },
    unread: { count: 1, mentioned: true, latest: 50 },
    lastReplySeq: '50',
    lastReply: { authorName: 'Alice', text: '@Me latest', createdAt: now - 2_000 },
  };
  const liveRow = { ...serverRow, unread: { count: 0, mentioned: false } };

  let rateLimitMode = false;
  const listThreads = vi.fn().mockImplementation(() => {
    if (rateLimitMode) {
      return Promise.reject(Object.assign(new Error('RATE_LIMITED'), { status: 429, retryAt: Date.now() + 60_000 }));
    }
    return Promise.resolve({ threads: [serverRow], hasMore: false, nextBefore: null });
  });
  h.chat.server = true;
  h.chat.listThreads = listThreads;
  h.appState = 'active';
  await render(group({
    serverBacked: true,
    supportsGroupThreadIndex: true,
    threadReadSignature: '#m-mob-latest',
    threads: [liveRow],
  }), 'ready', undefined, '');

  await click('botGroup.threadsButton');
  expect(byId('botGroup.threadIndex.row.root-mob-mention')).not.toBeNull();
  expect(byId('botGroup.threadIndex.sheet')?.textContent).toContain('groupChat.thread.mentioned');
  expect(byId('botGroup.threadIndex.row.root-mob-mention')?.querySelector('[aria-label="groupChat.thread.newReplies(count=1)"]')?.textContent).toBe('1');
  expect(byId('botGroup.threadIndex.sheet')?.textContent).not.toContain('@Me latest');

  vi.useFakeTimers();
  try {
    rateLimitMode = true;
    const callsBefore429 = listThreads.mock.calls.length;
    h.chat.state = {
      kind: 'ready',
      group: group({
        serverBacked: true,
        supportsGroupThreadIndex: true,
        threadReadSignature: '#m-mob-latest',
        threads: [{ ...liveRow, replyCount: 4 }],
      }),
    };
    await act(async () => {
      root.render(el(testThemeContext.Provider, { value: h.themeMode },
        el(BotGroupChatScreen, { deviceId: '', deviceName: '', groupId: 'g1' })));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
    }
    expect(listThreads.mock.calls.length).toBe(callsBefore429 + 3);

    rateLimitMode = false;
    h.chat.state = {
      kind: 'ready',
      group: group({
        serverBacked: true,
        supportsGroupThreadIndex: true,
        threadReadSignature: '#m-mob-latest',
        threads: [{ ...liveRow, replyCount: 5 }],
      }),
    };
    await act(async () => {
      root.render(el(testThemeContext.Provider, { value: h.themeMode },
        el(BotGroupChatScreen, { deviceId: '', deviceName: '', groupId: 'g1' })));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(listThreads.mock.calls.length).toBe(callsBefore429 + 4);
  } finally {
    vi.useRealTimers();
  }
});

it('navigates to fresher live lastMention while server thread-index refresh is rate-limited', async () => {
  const now = Date.now();
  const olderMentionServerRow = {
    rootId: 'root-live-mention',
    rootAuthorName: 'Alice',
    rootAuthorBotId: 'alice',
    rootText: 'Topic with new live mention',
    rootCreatedAt: now - 60_000,
    replyCount: 2,
    following: true,
    participated: true,
    mentionedMe: true,
    lastMention: { messageId: 'm-50', authorName: 'Alice', text: '@Me older', createdAt: now - 20_000 },
    unread: { count: 0, mentioned: false },
    lastReplySeq: '50',
    lastReply: { authorName: 'Alice', text: '@Me older', createdAt: now - 20_000 },
  };
  const firstMentionServerRow = {
    rootId: 'root-first-mention',
    rootAuthorName: 'Bob',
    rootAuthorBotId: 'bob',
    rootText: 'Topic getting first mention',
    rootCreatedAt: now - 50_000,
    replyCount: 1,
    following: true,
    participated: true,
    mentionedMe: false,
    unread: { count: 0, mentioned: false },
    lastReplySeq: '40',
    lastReply: { authorName: 'Bob', text: 'earlier reply', createdAt: now - 30_000 },
  };
  const listThreads = vi.fn()
    .mockResolvedValueOnce({ threads: [olderMentionServerRow, firstMentionServerRow], hasMore: false, nextBefore: null })
    .mockImplementation(() => Promise.reject(Object.assign(new Error('RATE_LIMITED'), { status: 429, retryAt: Date.now() + 60_000 })));
  h.chat.server = true;
  h.chat.listThreads = listThreads;
  h.appState = 'active';
  await render(group({
    serverBacked: true,
    supportsGroupThreadIndex: true,
    threads: [olderMentionServerRow, firstMentionServerRow],
  }), 'ready', undefined, '');

  await click('botGroup.threadsButton');
  expect(byId('botGroup.threadIndex.row.root-live-mention')).not.toBeNull();

  h.chat.state = {
    kind: 'ready',
    group: group({
      serverBacked: true,
      supportsGroupThreadIndex: true,
      threads: [
        {
          ...olderMentionServerRow,
          replyCount: 3,
          unread: { count: 1, mentioned: true, latest: 60 },
          lastMention: { messageId: 'm-60', authorName: 'Carol', text: '@Me newest', createdAt: now - 1_000 },
          lastReplySeq: '60',
          lastReply: { authorName: 'Carol', text: '@Me newest', createdAt: now - 1_000 },
        },
        {
          ...firstMentionServerRow,
          replyCount: 2,
          mentionedMe: true,
          unread: { count: 1, mentioned: true, latest: 61 },
          lastMention: { messageId: 'm-61', authorName: 'Dave', text: '@Me first time', createdAt: now - 500 },
          lastReplySeq: '61',
          lastReply: { authorName: 'Dave', text: '@Me first time', createdAt: now - 500 },
        },
      ],
    }),
  };
  await act(async () => {
    root.render(el(testThemeContext.Provider, { value: h.themeMode },
      el(BotGroupChatScreen, { deviceId: '', deviceName: '', groupId: 'g1' })));
  });

  await click('botGroup.threadIndex.row.root-live-mention');
  expect(h.push).toHaveBeenLastCalledWith({
    pathname: '/companions/groups/[groupId]',
    params: { groupId: 'g1', threadRootId: 'root-live-mention', messageId: 'm-60' },
  });

  await click('botGroup.threadsButton');
  await click('botGroup.threadIndex.row.root-first-mention');
  expect(h.push).toHaveBeenLastCalledWith({
    pathname: '/companions/groups/[groupId]',
    params: { groupId: 'g1', threadRootId: 'root-first-mention', messageId: 'm-61' },
  });
});

it('prioritizes inline @mention and http(s) link long-press over the whole-message context menu', async () => {
  h.actionSheet.mockReset();
  h.linkingOpenURL.mockReset();
  h.alert.mockReset();
  const data = group({
    serverBacked: true,
    messages: [
      message('bot-with-links', 1, {
        authorKind: 'bot',
        authorBotId: 'mimi',
        authorName: '咪咪',
        content: '请 @咪咪 看一下 [Cindy 官网](https://cindy.xd.com/docs) 的说明',
        mentions: { all: false, botIds: ['mimi'] },
      }),
      message('self-with-mention', 2, {
        authorKind: 'user',
        isSelf: true,
        content: '@咪咪 好的收到',
        mentions: { all: false, botIds: ['mimi'] },
      }),
    ],
  });
  data.members[0] = { ...data.members[0]!, actorKind: 'bot', ownerName: '王悦', isOwned: false, nickname: '咪咪', displayName: 'Cindy', status: 'active' };
  await render(data);

  const botRow = byId('botGroup.row.bot-with-links')!;
  const botMention = [...botRow.querySelectorAll('span')].find(span => span.textContent === '@咪咪')!;
  expect(botMention).toBeDefined();
  await act(async () => {
    botMention.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  });
  expect(byId('botGroup.mention.identity')).not.toBeNull();
  expect(byId('botGroup.messageMenu')).toBeNull();
  await click('botGroup.mention.identity.close');

  const linkSpan = [...botRow.querySelectorAll('span')].find(span => span.textContent === 'Cindy 官网')!;
  expect(linkSpan).toBeDefined();
  await act(async () => {
    linkSpan.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  });
  expect(h.actionSheet).toHaveBeenCalledTimes(1);
  expect(h.actionSheet.mock.calls[0]?.[0]).toMatchObject({
    title: 'https://cindy.xd.com/docs',
    cancelButtonIndex: 2,
  });
  expect(byId('botGroup.messageMenu')).toBeNull();
  const onSelect = h.actionSheet.mock.calls[0]?.[1] as (index: number) => void;
  await act(async () => onSelect(0));
  expect(h.linkingOpenURL).toHaveBeenCalledWith('https://cindy.xd.com/docs');

  const selfRow = byId('botGroup.row.self-with-mention')!;
  const selfMention = [...selfRow.querySelectorAll('span')].find(span => span.textContent === '@咪咪')!;
  expect(selfMention).toBeDefined();
  await act(async () => {
    selfMention.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  });
  expect(byId('botGroup.mention.identity')).not.toBeNull();
  expect(byId('botGroup.messageMenu')).toBeNull();
  await click('botGroup.mention.identity.close');

  const pressTarget = byId('botGroup.message.press.bot-with-links')!;
  await act(async () => {
    pressTarget.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  });
  expect(byId('botGroup.messageMenu')).not.toBeNull();
  expect(byId('botGroup.thread.context.bot-with-links.action.copy')).not.toBeNull();
});

it.each([
  ['android', 'dismiss'],
  ['android', 'cancel'],
  ['android', 'copy'],
  ['ios', 'cancel'],
  ['android', 'attachment-no-location'],
  ['android', 'attachment-loading'],
  ['android', 'attachment-unavailable'],
  ['android', 'member-profile'],
  ['ios', 'member-profile'],
] as const)('pauses running and new personal mention dwell during native %s presentations (%s)', async (platform, outcome) => {
  vi.useFakeTimers();
  h.platform.OS = platform;
  h.chat.server = true; h.chat.verified = true;
  const room = `native-link-mention-${platform}-${outcome}`;
  const attachment = outcome.startsWith('attachment-');
  const profile = outcome === 'member-profile';
  const first = message('first-link-mention', 1, {
    authorKind: 'bot', authorName: 'Nana', authorBotId: 'nana', isSelf: false,
    content: profile ? '@我 @咪咪' : '@我 [查看详情](https://example.com/mention)',
    ...(profile ? { mentions: { all: false, botIds: ['mimi'] } } : {}),
    ...(attachment ? { attachments: [{
      id: 'file-original', name: 'brief.pdf', category: 'pdf', mimeType: 'application/pdf',
      size: 9, url: null, path: null,
      ...(outcome === 'attachment-loading' ? { state: 'loading' as const } :
        outcome === 'attachment-unavailable' ? { state: 'unavailable' as const } : {}),
    }] } : {}),
  });
  const second = message('later-link-mention', 2, { authorKind: 'user', authorName: 'Nana', authorBotId: 'nana', isSelf: false, content: '@我 新提醒' });
  const mention = (item: typeof first) => ({ messageId: item.id, sequence: String(item.sequence), authorName: 'Nana', text: item.content });
  let unread = [mention(first)];
  const readIds: string[] = [];
  h.chat.act.mockImplementation(async (_action: string, input?: { readIds?: string[] }) => {
    if (input?.readIds) {
      readIds.push(...input.readIds);
      unread = unread.filter(item => !input.readIds!.includes(item.messageId));
    }
    return { result: { mentions: unread, hasMore: false } };
  });
  const data = group({ id: room, serverBacked: true, supportsPersonalMask: true, messages: [first], hasMoreBefore: false, openPlan: null, plans: [] });
  const layout = (id: string, y: number) => {
    (byId('botGroup.row.' + id) as any).nativeLayout({ nativeEvent: { layout: { y, height: 100 } } });
    (byId('botGroup.original.' + id) as any).nativeLayout({ nativeEvent: { layout: { y: 10, height: 60 } } });
  };
  const advance = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  await render(data, 'ready', undefined, 'mac', room);
  await act(async () => {
    h.scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
    layout(first.id, 150);
    h.scroll.onScroll({ nativeEvent: { contentOffset: { y: 0 }, contentSize: { height: 1100 }, layoutMeasurement: { height: 500 } } });
  });
  await advance(500);
  expect(readIds).toEqual([]);

  if (attachment) {
    h.holdInformationalAlert = true;
    await click('attachment.file');
  } else if (profile) {
    const inlineName = [...byId('botGroup.row.' + first.id)!.querySelectorAll('span')].find(span => span.textContent === '@咪咪')!;
    await act(async () => { inlineName.click(); });
    expect(byId('botGroup.mention.identity')).not.toBeNull();
  } else {
    const link = [...byId('botGroup.row.' + first.id)!.querySelectorAll('span')].find(span => span.textContent === '查看详情')!;
    await act(async () => link.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
  }
  const dismiss = () => {
    if (attachment) {
      h.informationalAlertDismissals.pop()?.();
    } else if (profile) {
      byId('botGroup.mention.identity.close')!.click();
    } else if (platform === 'ios') {
      h.actionSheet.mock.lastCall![1](2);
    } else if (outcome === 'dismiss') {
      h.alert.mock.lastCall![3].onDismiss();
    } else {
      h.alert.mock.lastCall![2][outcome === 'copy' ? 1 : 2].onPress();
    }
  };
  try {
    expect(hasActiveNativeModal()).toBe(true);
    unread = [mention(second), ...unread];
    await render({ ...data, messages: [first, second], updatedAt: data.updatedAt + 1 }, 'ready', undefined, 'mac', room);
    await act(async () => layout(second.id, 250));
    expect(byId('botGroup.mentionHint')?.textContent).toContain('· 2');
    await advance(1500);
    expect(readIds).toEqual([]);
    expect(byId('botGroup.mentionsUnreadDot')).not.toBeNull();
  } finally {
    await act(async () => dismiss());
  }
  expect(hasActiveNativeModal()).toBe(false);
  await advance(799);
  expect(readIds).toEqual([]);
  await advance(1);
  expect(readIds.slice().sort()).toEqual([first.id, second.id].sort());
  expect(byId('botGroup.mentionsUnreadDot')).toBeNull();
});

it('releases native action presentation if opening the menu throws', () => {
  expect(() => presentNativeActionMenu(() => { throw new Error('presentation failed'); })).toThrow('presentation failed');
  expect(hasActiveNativeModal()).toBe(false);
});

it('keeps time group dividers outside ShareMessageCheckbox so share checkboxes align with message avatars', async () => {
  h.chat.server = true;
  await render(group({
    serverBacked: true,
    messages: [
      message('m-time-1', 1, { authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '第一条消息', createdAt: 1_700_000_000_000 }),
      message('m-time-2', 2, { authorKind: 'bot', authorBotId: 'abu', authorName: '阿布', content: '第二条消息', createdAt: 1_700_000_060_000 }),
      message('m-time-3', 3, { authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '第三条消息', createdAt: 1_700_000_120_000 }),
    ],
  }), 'ready', undefined, '');
  await openTopicMenu('m-time-1');
  await click('botGroup.thread.context.m-time-1.action.image');
  const outerRow = byId('botGroup.row.m-time-1')!;
  const shareRow = byId('session.shareImage.row.m-time-1')!;
  expect(shareRow).not.toBeNull();
  expect(outerRow.textContent!.length).toBeGreaterThan(shareRow.textContent!.length);
  expect(shareRow.textContent).toContain('第一条消息');
});

it('keeps thread share card body non-clickable and opens the original reply via the thread entry', async () => {
  h.chat.server = true;
  h.push.mockReset();
  const rootId = 'topic-root-1';
  const share = {
    messageId: 'source-msg-1',
    threadRootId: rootId,
    status: 'available' as const,
    authorKind: 'user' as const,
    authorBotId: 'other',
    authorName: '黄小文',
    sharedByAuthor: false,
    content: '原话题里的那条消息',
    attachments: [],
    createdAt: 1000,
    edited: false,
  };
  await render(group({
    serverBacked: true,
    messages: [
      message(rootId, 1, { content: '话题根消息' }),
      message('shared-card', 2, { authorKind: 'user', isSelf: false, authorName: '小文', content: '', threadShare: share }),
    ],
  }), 'ready', undefined, '');
  await click('botGroup.thread.share');
  expect(h.push).not.toHaveBeenCalled();
  await click('botGroup.thread.shared-card');
  expect(h.push).toHaveBeenCalledWith({
    pathname: '/companions/groups/[groupId]',
    params: { groupId: 'g1', threadRootId: rootId, messageId: 'source-msg-1' },
  });
});

it.each([true, false])('locates the original message when tapping shareOrigin rail (isSelf=%s)', async isSelf => {
  h.chat.server = true;
  h.push.mockReset();
  const rootId = 'topic-root-2';
  const share = {
    messageId: 'source-msg-2',
    threadRootId: rootId,
    status: 'available' as const,
    authorKind: 'user' as const,
    authorBotId: isSelf ? 'self' : 'other',
    authorName: isSelf ? '我' : '黄小文',
    sharedByAuthor: true,
    content: '贴回主群的回复',
    attachments: [],
    createdAt: 1000,
    edited: false,
  };
  await render(group({
    serverBacked: true,
    messages: [
      message(rootId, 1, { authorName: '发起人', content: '原话题首条' }),
      message('authored-share', 2, { authorKind: 'user', isSelf, authorName: share.authorName, content: '', threadShare: share }),
    ],
  }), 'ready', undefined, '');
  await click('botGroup.thread.shareOrigin');
  expect(h.push).toHaveBeenCalledWith({
    pathname: '/companions/groups/[groupId]',
    params: { groupId: 'g1', threadRootId: rootId, messageId: 'source-msg-2' },
  });
});

it('quotes a resolved thread-share message as simple author + plain text', async () => {
  h.chat.server = true;
  const rootId = 'topic-root-quote';
  const share = {
    messageId: 'source-msg-quote',
    threadRootId: rootId,
    status: 'available' as const,
    authorKind: 'user' as const,
    authorBotId: 'other',
    authorName: '黄小文',
    sharedByAuthor: false,
    content: '这是同步到主群的话题回复正文',
    attachments: [],
    createdAt: 1000,
    edited: false,
  };
  await render(group({
    serverBacked: true,
    messages: [
      message(rootId, 1, { authorName: '发起人', content: '原话题首条' }),
      message('shared-quotable', 2, { authorKind: 'user', isSelf: false, authorName: '小文', content: '↪ FALLBACK', threadShare: share }),
    ],
  }), 'ready', undefined, '');
  await openTopicMenu('shared-quotable');
  await click('botGroup.thread.context.shared-quotable.action.quote');
  const draftQuote = byId('botGroup.quote')!;
  expect(draftQuote.textContent).toContain('黄小文');
  expect(draftQuote.textContent).toContain('这是同步到主群的话题回复正文');
  expect(draftQuote.textContent).not.toContain('FALLBACK');
});

it('enforces >= 44pt touch targets across reaction pills, quick reactions, and thread summaries', async () => {
  h.chat.server = true;
  h.chat.react = vi.fn(async () => {});
  const effectiveTarget = (id: string) => {
    const elNode = byId(id);
    expect(elNode).not.toBeNull();
    const style = JSON.parse(elNode!.getAttribute('data-style') || '{}');
    const rawSlop = elNode!.getAttribute('data-hitslop');
    const slop = rawSlop ? JSON.parse(rawSlop) : 0;
    const top = typeof slop === 'number' ? slop : (slop?.top ?? 0);
    const bottom = typeof slop === 'number' ? slop : (slop?.bottom ?? 0);
    const left = typeof slop === 'number' ? slop : (slop?.left ?? 0);
    const right = typeof slop === 'number' ? slop : (slop?.right ?? 0);
    const height = (style.height ?? style.minHeight ?? 0) + top + bottom;
    const width = (style.width ?? style.minWidth ?? 0) + left + right;
    return { height, width };
  };
  await render(group({
    serverBacked: true,
    messages: [
      message('m1', 1, {
        content: 'hello',
        replyCount: 2,
        reactions: [
          { emoji: '👍', count: 2, me: true },
          { emoji: '❤️', count: 1, me: false },
          { emoji: '🎉', count: 1, me: false },
          { emoji: '🔥', count: 1, me: false },
          { emoji: '👀', count: 1, me: false },
        ],
      }),
      message('m2', 2, {
        authorKind: 'user',
        isSelf: false,
        content: 'shared',
        threadShare: {
          messageId: 'reply-1',
          threadRootId: 'm1',
          status: 'available',
          authorKind: 'user',
          authorBotId: 'other',
          authorName: '小文',
          sharedByAuthor: false,
          content: '同步回主群的内容',
          attachments: [],
          createdAt: 2,
          edited: false,
        },
      }),
    ],
  }), 'ready', undefined, '');

  expect(effectiveTarget('botGroup.reaction.m1.👍')).toEqual({ height: 44, width: 44 });
  expect(effectiveTarget('botGroup.reactions.more.m1')).toEqual({ height: 44, width: 44 });
  expect(effectiveTarget('botGroup.thread.m1').height).toBeGreaterThanOrEqual(44);
  expect(effectiveTarget('botGroup.thread.m2').height).toBeGreaterThanOrEqual(44);

  await openTopicMenu('m1');
  expect(effectiveTarget('botGroup.messageMenu.react.👍')).toEqual({ height: 44, width: 44 });
  expect(effectiveTarget('botGroup.messageMenu.react.more')).toEqual({ height: 44, width: 44 });
});

it.each([false, true])('draws teammate task cards with their state and pull request link (topic mode: %s)', async topicMode => {
  h.chat.server = topicMode;
  const data = topicMode ? group({ serverBacked: true, supportsTopicMode: true, chatMode: 'topic', topicPostPermission: 'all' }) : group();
  const liveTask = { taskId: 't1', deviceId: null, title: '修登录', state: 'waiting' as const, requesterName: '小满', botName: '阿布',
    summary: '等你确认改法', prUrl: 'https://github.com/makecindy/cindy/pull/14252' };
  const liveTasks = [liveTask, { ...liveTask, taskId: 't2', title: '补回归用例', prUrl: undefined }];
  await render({ ...data, messages: [...data.messages, message('m10', 10, { authorBotId: 'abu', authorName: '阿布', content: '', liveTasks })] });
  const card = byId('botGroup.liveTask')!;
  expect(card.textContent).toContain('修登录');
  expect(card.textContent).toContain('等你确认改法');
  expect(card.textContent).not.toContain('[');
  expect(all('botGroup.liveTask').map(task => task.textContent)).toEqual([
    expect.stringContaining('修登录'), expect.stringContaining('补回归用例'),
  ]);
  await act(async () => (byId('botGroup.liveTask.pr') as HTMLElement).click());
  expect(h.linkingOpenURL).toHaveBeenCalledWith('https://github.com/makecindy/cindy/pull/14252');
});

it('keeps default BotGroupQuote plain for companion DM while group timeline quotes render as quiet compact hairlines above prose', async () => {
  await act(async () => root.render(el(testThemeContext.Provider, { value: 'light' },
    el(BotGroupQuote, {
      display: { state: 'live', authorName: 'Cindy', excerpt: '私聊引用原文', attachmentCount: 0, attachmentName: null },
      onPress: () => {},
    }),
  )));
  const plainQuote = byId('botGroup.quote')!;
  const plainStyle = JSON.parse(plainQuote.getAttribute('data-style') || '{}');
  expect(plainStyle.backgroundColor).toBeUndefined();
  const plainAuthor = [...plainQuote.querySelectorAll('span[data-style]')].find(s => s.textContent === 'Cindy')!;
  expect(JSON.parse(plainAuthor.getAttribute('data-style')!).color).toBe(palettes.light.textSecondary);

  await render(group({
    serverBacked: true,
    messages: [
      message('m1', 1, { authorName: 'Cindy', content: '群聊原文' }),
      message('m2', 2, {
        authorKind: 'user',
        isSelf: true,
        content: '收到',
        quote: { messageId: 'm1', authorName: 'Cindy', authorKind: 'bot', excerpt: '群聊原文', attachmentCount: 0, attachmentName: null, sequence: 1 },
      }),
      message('m3', 3, {
        authorBotId: 'mimi',
        authorName: '咪咪',
        content: '我来跟进',
        quote: { messageId: 'm2', authorName: '我', authorKind: 'user', excerpt: '收到', attachmentCount: 0, attachmentName: null, sequence: 2 },
      }),
    ],
  }), 'ready', undefined, '');
  const quotes = [...node.querySelectorAll('[data-testid="botGroup.quote"]')];
  expect(quotes).toHaveLength(2);
  for (const groupQuote of quotes) {
    const groupStyle = JSON.parse(groupQuote.getAttribute('data-style') || '{}');
    expect(groupStyle.backgroundColor).toBeUndefined();
    expect(groupStyle.flexDirection).toBe('row');
    const slop = JSON.parse(groupQuote.getAttribute('data-hitslop') || '{}');
    expect((groupStyle.minHeight ?? 0) + (slop.top ?? 0) + (slop.bottom ?? 0)).toBeGreaterThanOrEqual(44);
  }
  const [selfQuote, botQuote] = quotes;
  const selfAuthor = [...selfQuote.querySelectorAll('span[data-style]')].find(s => s.textContent === 'Cindy')!;
  const selfExcerpt = [...selfQuote.querySelectorAll('span[data-style]')].find(s => s.textContent === '群聊原文')!;
  expect(JSON.parse(selfAuthor.getAttribute('data-style')!).color).toBe(palettes.light.textSecondary);
  expect(JSON.parse(selfExcerpt.getAttribute('data-style')!).color).toBe(palettes.light.textTertiary);

  const selfBubble = byId('botGroup.message.userBubble')!;
  expect(selfBubble.textContent!.indexOf('群聊原文')).toBeLessThan(selfBubble.textContent!.indexOf('收到'));
  const botRow = byId('botGroup.row.m3')!;
  expect(botRow.textContent!.indexOf('收到')).toBeLessThan(botRow.textContent!.indexOf('我来跟进'));
  expect(botQuote.textContent).toContain('我');
});

it.each([
  ['zh-CN', '打开 cindy.xd.com', '在本设备打开', '复制链接', '取消'],
  ['en', 'Open cindy.xd.com', 'Open on This Device', 'Copy Link', 'Cancel'],
] as const)('resolves real %s i18n labels in the link long-press action sheet for hosted and hostless URLs', async (lng, openHost, openFallback, copyLink, cancel) => {
  h.chat.server = true;
  h.platform.OS = 'ios';
  const translated: Array<{ key: string; options?: Record<string, unknown> }> = [];
  h.translate = (key, options) => {
    translated.push({ key, options });
    return i18n.t(key, { ...options, lng });
  };
  await render(group({
    serverBacked: true,
    messages: [
      message('bot-link-i18n', 1, {
        authorKind: 'bot',
        authorBotId: 'mimi',
        authorName: '咪咪',
        content: '访问 [Cindy 官网](https://cindy.xd.com/docs) 或 [空主机](http://:80)',
      }),
    ],
  }));

  const row = byId('botGroup.row.bot-link-i18n')!;
  const hostedSpan = [...row.querySelectorAll('span')].find(span => span.textContent === 'Cindy 官网')!;
  const hostlessSpan = [...row.querySelectorAll('span')].find(span => span.textContent === '空主机')!;
  expect(hostedSpan).toBeDefined();
  expect(hostlessSpan).toBeDefined();

  translated.length = 0;
  await act(async () => {
    hostedSpan.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  });
  expect(h.actionSheet).toHaveBeenCalledTimes(1);
  expect(h.actionSheet.mock.calls[0]?.[0]).toMatchObject({
    title: 'https://cindy.xd.com/docs',
    options: [openHost, copyLink, cancel],
    cancelButtonIndex: 2,
  });
  await act(async () => h.actionSheet.mock.calls[0]?.[1](2));

  await act(async () => {
    hostlessSpan.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  });
  expect(h.actionSheet).toHaveBeenCalledTimes(2);
  expect(h.actionSheet.mock.calls[1]?.[0]).toMatchObject({
    title: 'http://:80',
    options: [openFallback, copyLink, cancel],
    cancelButtonIndex: 2,
  });
  await act(async () => h.actionSheet.mock.calls[1]?.[1](2));

  for (const { key, options } of translated) {
    expect(i18n.exists(key, { ...options, lng }), `${lng} missing key ${key}`).toBe(true);
  }
});

it('waits for a verified read before alerting or paging backwards when locating a pushed message', async () => {
  const pushedId = '22222222-2222-4222-8222-222222222222';
  const missingId = '33333333-3333-4333-8333-333333333333';
  const loadOlder = vi.fn(async () => {});
  const cached = group({
    serverBacked: true,
    hasMoreBefore: true,
    messages: [message('m1', 1, { serverSequence: '1', content: 'Cached message' })],
  });
  h.chat = {
    ...h.chat,
    server: true,
    verified: false,
    loadOlder,
    state: { kind: 'ready', group: cached },
  };
  await act(async () => root.render(el(testThemeContext.Provider, { value: h.themeMode },
    el(BotGroupChatScreen, { deviceId: '', deviceName: '', groupId: 'g1', messageId: pushedId, notificationResponse: 'id:push-1' }))));

  expect(h.alert).not.toHaveBeenCalled();
  expect(loadOlder).not.toHaveBeenCalled();
  expect(h.hookCalls).toHaveBeenLastCalledWith(expect.objectContaining({ deviceId: '' }), 'g1', undefined, 'id:push-1');

  const fresh = group({
    serverBacked: true,
    hasMoreBefore: false,
    messages: [
      message('m1', 1, { serverSequence: '1', content: 'Cached message' }),
      message(pushedId, 2, { serverSequence: '2', content: 'Just pushed' }),
    ],
  });
  h.chat = { ...h.chat, verified: true, state: { kind: 'ready', group: fresh } };
  await act(async () => root.render(el(testThemeContext.Provider, { value: h.themeMode },
    el(BotGroupChatScreen, { deviceId: '', deviceName: '', groupId: 'g1', messageId: pushedId, notificationResponse: 'id:push-1' }))));

  expect(h.alert).not.toHaveBeenCalled();
  expect(loadOlder).not.toHaveBeenCalled();
  expect(h.scrollToItem).toHaveBeenCalled();

  h.alert.mockClear();
  await act(async () => root.render(el(testThemeContext.Provider, { value: h.themeMode },
    el(BotGroupChatScreen, { deviceId: '', deviceName: '', groupId: 'g1', messageId: missingId, notificationResponse: 'id:push-2' }))));
  expect(h.alert.mock.lastCall?.slice(0, 1)).toEqual(['groupChat.quote.unavailable']);
});

it.each(['foreground', 'background'])('updates a quiet group after midnight (%s)', async state => {
  vi.useFakeTimers();
  const sentAt = new Date(2026, 11, 3, 23, 59, 55).getTime();
  vi.setSystemTime(sentAt + 2_000);
  try {
    h.chat.server = true;
    h.translate = (key, options) => i18n.t(key, { ...options, lng: 'zh-CN' });
    await render(group({ serverBacked: true, messages: [
      message('late', 1, { authorKind: 'user', isSelf: true, createdAt: sentAt }),
      message('same-minute', 2, { authorKind: 'user', isSelf: true, createdAt: sentAt + 2_000 }),
    ] }), 'ready', undefined, '');
    const time = () => byId('botGroup.selfInlineTime')?.textContent;
    expect(time()).toBe('23:59');
    expect(node.querySelectorAll('[data-testid="botGroup.selfInlineTime"]')).toHaveLength(1);

    if (state === 'background') {
      await act(async () => { h.appState = 'background'; h.appStateListeners.forEach(listener => listener(h.appState)); });
      vi.setSystemTime(sentAt + 5_000);
      await act(async () => { h.appState = 'active'; h.appStateListeners.forEach(listener => listener(h.appState)); });
    } else {
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    }

    expect(time()).toBe('昨天 23:59');
    expect(byId('botGroup.dateDivider')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('renders active-day date dividers, folds sparse 1-message days inline, and merges same-speaker messages within 5 minutes', async () => {
  vi.useFakeTimers();
  const todayBase = new Date(2026, 11, 3, 9, 25, 0).getTime();
  const yesterday = new Date(2026, 11, 2, 18, 10, 0).getTime();
  const twoDaysAgo = new Date(2026, 11, 1, 14, 20, 0).getTime();
  const threeDaysAgo = new Date(2026, 10, 30, 10, 0, 0).getTime();
  vi.setSystemTime(todayBase + 40 * 60_000);
  try {
    h.chat.server = true;
    h.translate = (key, options) => i18n.t(key, { ...options, lng: 'zh-CN' });
    const { formatBotTimelineClock, formatBotTimelineInlineTime } = await import('@cindy/maker-shared/botTimeline');
    await render(group({
      serverBacked: true,
      members: [
        { botId: 'u-xl', actorId: 'u-xl', actorKind: 'human', name: 'xl huang', avatar: '', avatarColor: '', status: 'active', external: true },
        { botId: 'u-gu', actorId: 'u-gu', actorKind: 'human', name: '古代鑫', avatar: '', avatarColor: '', status: 'active', external: true },
        { botId: 'u-join', actorId: 'u-join', actorKind: 'human', name: 'join', avatar: '', avatarColor: '', status: 'active', external: true },
      ],
      messages: [
        message('d-join', 1, { kind: 'notice', authorKind: 'system', noticeCode: 'member-joined', authorName: '新成员', content: '新成员加入了群聊', createdAt: threeDaysAgo }),
        message('d-self-sparse', 2, { authorKind: 'user', isSelf: true, authorName: '我', content: '前天自己发的一句', createdAt: twoDaysAgo }),
        message('d-prev', 3, { authorKind: 'user', isSelf: false, authorBotId: 'u-xl', authorName: 'xl huang', content: '昨天的一条消息', createdAt: yesterday }),
        message('d-1', 4, { authorKind: 'user', isSelf: false, authorBotId: 'u-xl', authorName: 'xl huang', content: '9:25 的消息', createdAt: todayBase }),
        message('d-2', 5, { authorKind: 'user', isSelf: false, authorBotId: 'u-gu', authorName: '古代鑫', content: '9:33 的消息', createdAt: todayBase + 8 * 60_000 }),
        message('d-2b', 6, { authorKind: 'user', isSelf: false, authorBotId: 'u-gu', authorName: '古代鑫', content: '9:34 同一人连发', createdAt: todayBase + 9 * 60_000 }),
        message('d-2c', 7, { authorKind: 'user', isSelf: false, authorBotId: 'u-gu', authorName: '古代鑫', content: '9:41 超过五分钟再发', createdAt: todayBase + 16 * 60_000 }),
        message('d-3', 8, { authorKind: 'user', isSelf: false, authorBotId: 'u-join', authorName: 'join', content: '9:45 的消息', createdAt: todayBase + 20 * 60_000 }),
        message('d-invalid', 9, { authorKind: 'user', isSelf: false, authorBotId: 'u-join', authorName: 'join', content: '无时间消息', createdAt: 0 }),
      ],
    }), 'ready', undefined, '');

    const dividers = Array.from(node.querySelectorAll('[data-testid="botGroup.dateDivider"]'));
    expect(dividers.map(el => el.textContent)).toEqual(['今天']);

    expect(byId('botGroup.row.d-self-sparse')?.querySelector('[data-testid="botGroup.selfInlineTime"]')?.textContent)
      .toBe(formatBotTimelineInlineTime(twoDaysAgo, 'zh-CN', todayBase + 40 * 60_000, { today: '今天', yesterday: '昨天' }));
    expect(byId('botGroup.row.d-prev')?.textContent)
      .toContain(formatBotTimelineInlineTime(yesterday, 'zh-CN', todayBase + 40 * 60_000, { today: '今天', yesterday: '昨天' }));

    expect(byId('botGroup.row.d-1')?.querySelector('[data-testid="botGroup.dateDivider"]')?.textContent).toBe('今天');
    expect(byId('botGroup.row.d-2')?.querySelector('[data-testid="botGroup.dateDivider"]')).toBeNull();
    expect(byId('botGroup.row.d-3')?.querySelector('[data-testid="botGroup.dateDivider"]')).toBeNull();

    expect(byId('botGroup.row.d-2')?.textContent).toContain(formatBotTimelineClock(todayBase + 8 * 60_000, 'zh-CN'));
    expect(byId('botGroup.row.d-3')?.textContent).toContain(formatBotTimelineClock(todayBase + 20 * 60_000, 'zh-CN'));

    expect(byId('botGroup.row.d-2b')?.textContent).not.toContain('古代鑫');
    expect(byId('botGroup.row.d-2c')?.textContent).toContain('古代鑫');

    expect(byId('botGroup.row.d-invalid')?.textContent).not.toContain('Invalid Date');
  } finally {
    vi.useRealTimers();
  }
});

it('renders Scheme C inline failure note on the thread summary row for own failures, hides peer failures, and supports the failure locate pill', async () => {
  h.chat.server = true;
  await render(group({
    serverBacked: true,
    members: [
      { botId: 'self-user', actorId: 'self-user', actorKind: 'human', name: 'Me', avatar: '', avatarColor: '', status: 'active', isSelf: true },
      { botId: 'peer-user', actorId: 'peer-user', actorKind: 'human', name: 'Peer', avatar: '', avatarColor: '', status: 'active', isSelf: false },
      { botId: 'my-bot', name: 'Cindy', avatar: '', avatarColor: '', status: 'active', isOwned: true },
      { botId: 'peer-bot', name: 'PeerBot', avatar: '', avatarColor: '', status: 'active', isOwned: false },
    ],
    messages: [
      message('m-self', 1, { authorKind: 'user', isSelf: true, authorName: 'Me', content: '@Cindy hello', replyCount: 2, threadPreview: { replies: [{ id: 'r1', authorKind: 'bot', authorBotId: 'my-bot', authorName: 'Cindy', text: 'hi', attachments: [], createdAt: 2_010 }] }, createdAt: 2_000 }),
      message('execution-failure:exec-peer:1', 2, { kind: 'notice', authorKind: 'system', authorName: 'PeerBot', noticeCode: 'member-failed', runtimeFailureCode: 'AUTH_REQUIRED', createdAt: 2_100 }),
      message('m-peer', 2, { authorKind: 'user', isSelf: false, authorBotId: 'peer-user', authorName: 'Peer', content: '@PeerBot hi', createdAt: 2_100 }),
    ],
    executionFailures: [
      { executionId: 'exec-own', epoch: 1, sourceMessageId: 'm-self', botId: 'my-bot', botName: 'Cindy', code: 'AUTH_REQUIRED', planId: null, updatedAt: 2_050 },
      { executionId: 'exec-peer', epoch: 1, sourceMessageId: 'm-peer', botId: 'peer-bot', botName: 'PeerBot', code: 'AUTH_REQUIRED', planId: null, requesterId: 'peer-user', updatedAt: 2_150 },
    ],
    lastMessage: { authorKind: 'user', authorName: 'Me', preview: '@Cindy hello', createdAt: 2_000 },
  }), 'ready', undefined, '');

  expect(all('botGroup.notice')).toHaveLength(0);
  expect(byId('botGroup.row.m-peer')?.querySelector('[data-testid="botGroup.inlineFailure"]')).toBeNull();
  expect(node.textContent).not.toContain('name=PeerBot');

  const row = byId('botGroup.row.m-self');
  const sharedRow = row?.querySelector('[data-testid="botGroup.threadFailureRow"]');
  expect(sharedRow?.querySelector('[data-testid="botGroup.thread.m-self"]')).not.toBeNull();
  const inlineButton = sharedRow?.querySelector('[data-testid="botGroup.inlineFailure"]') as HTMLButtonElement | null;
  expect(inlineButton).not.toBeNull();
  expect(inlineButton?.textContent).toContain('groupChat.notice.runtimeFailure.AUTH_REQUIRED.summary(name=Cindy)');

  await act(async () => { inlineButton!.click(); });
  const inlineSheet = byId('botGroup.inlineFailureSheet');
  expect(inlineSheet).not.toBeNull();
  expect(inlineSheet?.textContent).toContain('groupChat.notice.runtimeFailure.AUTH_REQUIRED.advice');
  expect(byId('botGroup.failureHint')).toBeNull();
});

it('opens role-specific model recovery for same-name responders and neutral advice for historical notices', async () => {
  h.chat.server = true;
  const members = [
    { botId: 'group-cindy', assistant: true },
    { botId: 'invited-cindy', isOwned: true },
  ].map(member => ({ ...member, name: 'Cindy', actorKind: 'bot' as const, avatar: '', avatarColor: '', status: 'active' as const }));
  await render(group({
    serverBacked: true, members,
    messages: [
      message('ask', 1, { authorKind: 'user', isSelf: true, content: '@Cindy' }),
      message('history', 2, { kind: 'notice', authorKind: 'system', authorBotId: null, authorName: 'Cindy',
        noticeCode: 'member-failed', runtimeFailureCode: 'MODEL_UNAVAILABLE' }),
    ],
    executionFailures: members.map(member => ({ executionId: member.botId, epoch: 1, sourceMessageId: 'ask',
      botId: member.botId, botName: member.name, code: 'MODEL_UNAVAILABLE', planId: null })),
  }), 'ready', undefined, '');
  expect(byId('botGroup.notice')?.textContent).toContain('modelUnavailableRecovery.unknown');
  await act(async () => { (byId('botGroup.inlineFailure') as HTMLButtonElement).click(); });
  const notices = byId('botGroup.inlineFailureSheet')!.querySelectorAll('[data-testid="botGroup.notice"]');
  expect(Array.from(notices, notice => notice.textContent)).toEqual([
    expect.stringContaining('modelUnavailableRecovery.assistant'), expect.stringContaining('runtimeFailure.MODEL_UNAVAILABLE.advice'),
  ]);
  const toggle = (notice: Element) => Array.from(notice.querySelectorAll('button')).find(button => button.textContent === 'session.tail.showErrorDetails')!;
  await act(async () => { toggle(notices[0]!).click(); toggle(notices[1]!).click(); });
  expect(notices[0]?.textContent).toContain('modelUnavailableRecovery.assistant.details');
  expect(notices[0]?.textContent).not.toContain('runtimeFailureSetupHint');
  expect(notices[1]?.textContent).toContain('runtimeFailureSetupHint');
});

it('summarizes multiple inline failures under one source message without rendering any floating failure pill', async () => {
  h.chat.server = true;
  await render(group({
    serverBacked: true,
    members: [
      { botId: 'self-user', actorId: 'self-user', actorKind: 'human', name: 'Me', avatar: '', avatarColor: '', status: 'active', isSelf: true },
      { botId: 'b1', name: 'Cindy', avatar: '', avatarColor: '', status: 'active', isOwned: true },
      { botId: 'b2', name: 'Dash', avatar: '', avatarColor: '', status: 'active', isOwned: true },
    ],
    messages: [
      message('m1', 1, { authorKind: 'user', isSelf: true, authorName: 'Me', content: '@Cindy @Dash check', createdAt: 2_000 }),
    ],
    executionFailures: [
      { executionId: 'e1', epoch: 1, sourceMessageId: 'm1', botId: 'b1', botName: 'Cindy', code: 'AUTH_REQUIRED', planId: null, updatedAt: 2_010 },
      { executionId: 'e2', epoch: 1, sourceMessageId: 'm1', botId: 'b2', botName: 'Dash', code: 'RATE_LIMITED', planId: null, updatedAt: 2_020 },
    ],
    lastMessage: { authorKind: 'user', authorName: 'Me', preview: '@Cindy @Dash check', createdAt: 2_000 },
  }), 'ready', undefined, '');

  const inlineButton = byId('botGroup.inlineFailure') as HTMLButtonElement | null;
  expect(inlineButton?.textContent).toContain('groupChat.failureHint.inlineMany');
  expect(byId('botGroup.failureHint')).toBeNull();
});

describe('Topic Mode interactive UI flows', () => {
  it.each([
    ['zh-CN', 0, null],
    ['zh-CN', 1, '1 条回复'],
    ['zh-CN', 2, '2 条回复'],
    ['en', 0, null],
    ['en', 1, '1 reply'],
    ['en', 2, '2 replies'],
  ] as const)('shows the localized topic reply count in %s with count %i', async (lng, replyCount, countLabel) => {
    const translate = i18n.getFixedT(lng);
    h.translate = (key, options) => translate(key, options);
    h.chat.server = true;
    await render(group({
      serverBacked: true, chatMode: 'topic', supportsTopicMode: true,
      messages: [message('root', 1, { authorKind: 'user', authorName: 'Ada', content: 'Release notes', replyCount })],
    }), 'ready', undefined, '');

    const bar = byId('botGroup.topicCard.replyBar');
    const reply = translate('groupChat.topicCard.replyTopic');
    expect(bar?.textContent).toBe(countLabel ?? reply);
    expect(bar?.getAttribute('aria-label')).toBe(countLabel ? translate('groupChat.thread.open') : reply);
    expect(bar?.getAttribute('aria-valuetext')).toBe(countLabel);
    if (countLabel) {
      const style = byId('botGroup.topicCard.replyHeader')!.style;
      expect(style.flexWrap).toBe('wrap');
      expect(parseFloat(style.columnGap)).toBeGreaterThan(0);
    }
    await click('botGroup.topicCard.replyBar');
    expect(h.push).toHaveBeenLastCalledWith({ pathname: '/companions/groups/[groupId]', params: { groupId: 'g1', threadRootId: 'root' } });
  });

  it('renders optional topic titles and sends normalized title from composer', async () => {
    h.chat.server = true;
    await render(group({
      serverBacked: true,
      chatMode: 'topic',
      topicPostPermission: 'all',
      supportsTopicMode: true,
      supportsMessageDelete: true,
      members: [
        { botId: 'u-self', actorId: 'u-self', actorKind: 'human', role: 'member', isSelf: true, name: '我', avatar: '', avatarColor: '', status: 'active' },
        { botId: 'u-ada', actorId: 'u-ada', actorKind: 'human', role: 'owner', name: 'Ada', avatar: '', avatarColor: '', status: 'active' },
      ],
      messages: [
        message('tm-1', 1, { authorKind: 'user', authorBotId: 'u-ada', authorName: 'Ada', title: 'v1.8 发版清单', content: '请汇总阻塞项' }),
        message('tm-2', 2, { authorKind: 'user', isSelf: true, authorBotId: 'u-self', authorName: '我', title: '我的测试议题', content: '附带对比截图' }),
      ],
    }), 'ready', undefined, '');

    const titles = all('botGroup.message.title').map(el => el.textContent);
    expect(titles).toEqual(['v1.8 发版清单', '我的测试议题']);
    expect(all('botGroup.topicCard')).toHaveLength(2);
    expect(all('botGroup.topicCard.replyBar')).toHaveLength(2);

    expect(byId('botGroup.composer.newTopic')).not.toBeNull();
    expect(byId('botGroup.composer.titleInput')).toBeNull();
    await click('botGroup.composer.newTopic');
    expect(byId('botGroup.composer.titleInput')).not.toBeNull();
    await act(async () => {
      h.inputs['botGroup.composer.titleInput'].onChangeText('  v1.8\n回归  ');
      h.row.onChangeText('建议加指数退避');
    });
    await click('botGroup.composer.titleClear');
    expect(byId('botGroup.composer.titleInput')).toBeNull();
    await click('botGroup.composer.newTopic');
    const editable = h.chat.state.group;
    await render({ ...editable, topicPostPermission: 'managers' }, 'ready', undefined, '');
    expect(byId('botGroup.topicManagersOnly')).not.toBeNull();
    expect(byId('botGroup.composer.send')).toBeNull();
    await render(editable, 'ready', undefined, '');
    await click('botGroup.composer.send');

    expect(h.chat.act).toHaveBeenCalledWith('send', expect.objectContaining({
      title: 'v1.8 回归',
      text: '建议加指数退避',
    }));
    expect(byId('botGroup.composer.titleInput')).toBeNull();
    expect(byId('botGroup.composer.newTopic')).not.toBeNull();
  });

  it('dismisses the keyboard when posting a new topic collapses the Android composer', async () => {
    h.platform.OS = 'android';
    h.chat.server = true;
    await render(group({
      serverBacked: true,
      chatMode: 'topic',
      topicPostPermission: 'all',
      supportsTopicMode: true,
      messages: [],
      plans: [],
      round: { status: 'idle', speakers: [], canContinue: false },
    }), 'ready', undefined, '');

    await click('botGroup.composer.newTopic');
    await act(async () => {
      h.row.onFocus();
      h.row.onChangeText('New topic body');
      h.inputs['botGroup.composer.titleInput'].onChangeText('New topic title');
    });
    h.inputBlur.mockClear();
    h.keyboardDismiss.mockClear();
    await click('botGroup.composer.send');

    expect(h.chat.act).toHaveBeenCalledWith('send', expect.objectContaining({
      title: 'New topic title',
      text: 'New topic body',
    }));
    expect(byId('botGroup.composer.titleInput')).toBeNull();
    expect(h.inputBlur).toHaveBeenCalled();
    expect(h.keyboardDismiss).toHaveBeenCalled();
  });

  it.each(['reopened topic', 'standard chat', 'another screen', 'topic search'])('does not blur the %s editor when the previous topic send finishes', async (editor) => {
    h.platform.OS = 'android';
    h.chat.server = true;
    let finishSend: () => void = () => {};
    h.chat.act.mockImplementationOnce(() => new Promise<void>((resolve) => {
      finishSend = resolve;
    }));
    const data = group({
      serverBacked: true,
      chatMode: 'topic',
      topicPostPermission: 'all',
      supportsTopicMode: true,
      messages: [],
      plans: [],
      round: { status: 'idle', speakers: [], canContinue: false },
    });
    await render(data, 'ready', undefined, '');

    await click('botGroup.composer.newTopic');
    await act(async () => {
      h.row.onFocus();
      h.row.onChangeText('First topic body');
      h.inputs['botGroup.composer.titleInput'].onChangeText('First topic title');
    });
    h.inputBlur.mockClear();
    h.keyboardDismiss.mockClear();
    await click('botGroup.composer.send');

    expect(byId('botGroup.composer.titleInput')).toBeNull();
    expect(h.inputBlur).toHaveBeenCalled();
    expect(h.keyboardDismiss).toHaveBeenCalled();

    h.inputBlur.mockClear();
    h.keyboardDismiss.mockClear();
    if (editor === 'topic search') {
      await click('botGroup.threadsButton');
      await act(async () => {
        h.inputs['botGroup.threadIndex.search'].onChangeText('query');
      });
      h.keyboardDismiss.mockClear();
    } else if (editor === 'another screen') {
      h.focused = false;
      await render(data, 'ready', undefined, '');
    } else {
      if (editor === 'reopened topic') {
        await click('botGroup.composer.newTopic');
      } else {
        await render({ ...data, chatMode: 'standard' }, 'ready', undefined, '');
      }
      await act(async () => {
        h.row.onFocus();
      });
    }
    await act(async () => {
      finishSend();
    });

    if (editor === 'reopened topic') expect(byId('botGroup.composer.titleInput')).not.toBeNull();
    else expect(byId('botGroup.composer.titleInput')).toBeNull();
    expect(h.inputBlur).not.toHaveBeenCalled();
    expect(h.keyboardDismiss).not.toHaveBeenCalled();
  });

  it('shows read-only managers-only notice to ordinary members in topic mode', async () => {
    h.chat.server = true;
    await render(group({
      serverBacked: true,
      chatMode: 'topic',
      topicPostPermission: 'managers',
      supportsTopicMode: true,
      members: [
        { botId: 'u-self', actorId: 'u-self', actorKind: 'human', role: 'member', isSelf: true, name: '我', avatar: '', avatarColor: '', status: 'active' },
        { botId: 'u-ada', actorId: 'u-ada', actorKind: 'human', role: 'owner', name: 'Ada', avatar: '', avatarColor: '', status: 'active' },
      ],
      messages: [
        message('tm-1', 1, { authorKind: 'user', authorBotId: 'u-ada', authorName: 'Ada', title: '公告话题', content: '仅管理员可发新话题' }),
      ],
    }), 'ready', undefined, '');

    expect(byId('botGroup.topicManagersOnly')).not.toBeNull();
    expect(byId('botGroup.composer')).toBeNull();
    expect(byId('botGroup.composer.newTopic')).toBeNull();
  });

  it('hides alsoSend and share in topic threads, supports confirmed delete, and locks deleted roots', async () => {
    h.chat.server = true;
    const baseData = group({
      serverBacked: true,
      chatMode: 'topic',
      topicPostPermission: 'all',
      supportsTopicMode: true,
      supportsMessageDelete: true,
      members: [
        { botId: 'u-self', actorId: 'u-self', actorKind: 'human', role: 'admin', isSelf: true, name: '我', avatar: '', avatarColor: '', status: 'active' },
        { botId: 'u-member', actorId: 'u-member', actorKind: 'human', role: 'member', name: 'Leo', avatar: '', avatarColor: '', status: 'active' },
      ],
      messages: [
        message('root-1', 1, { authorKind: 'user', isSelf: true, authorBotId: 'u-self', authorName: '我', title: '话题根', content: '根内容', canDelete: true }),
        message('reply-1', 2, { authorKind: 'user', authorBotId: 'u-member', authorName: 'Leo', threadRootId: 'root-1', content: '成员回复', canDelete: true }),
      ],
    });
    await render({ ...baseData, messages: [message('root-1', 1, { deleted: true, replyCount: 1 })] }, 'ready', undefined, '');
    await click('botGroup.topicCard.deleted');
    expect(h.push).toHaveBeenCalledWith(expect.objectContaining({ params: expect.objectContaining({ threadRootId: 'root-1' }) }));
    await render(baseData, 'ready', 'root-1', '');

    expect(byId('botGroup.thread.alsoSend')).toBeNull();
    await openTopicMenu('reply-1');
    expect(byId('botGroup.thread.context.reply-1.action.share')).toBeNull();
    expect(byId('botGroup.thread.context.reply-1.action.delete')).not.toBeNull();
    await click('botGroup.thread.context.reply-1.action.delete');
    expect(h.confirm).toHaveBeenCalledWith(expect.objectContaining({
      destructive: true,
      title: 'groupChat.thread.deleteMessageTitle',
    }));
    expect(h.chat.act).toHaveBeenCalledWith('deleteMessage', { messageId: 'reply-1' });

    await render({
      ...baseData,
      messages: [
        message('root-1', 1, { authorKind: 'user', isSelf: true, authorBotId: 'u-self', authorName: '我', content: '', deleted: true }),
        baseData.messages[1],
      ],
    }, 'ready', 'root-1', '');
    expect(byId('botGroup.topicRootDeleted')).not.toBeNull();
    expect(byId('botGroup.composer')).toBeNull();
  });

  it('confirms atomic replyMode downgrade when enabling topic mode from settings and shows post permission in topic mode', async () => {
    h.chat.server = true;
    const act = vi.fn(async () => ({ ok: true }));
    const standardGroup = group({
      serverBacked: true,
      chatMode: 'standard',
      replyMode: 'all',
      supportsTopicMode: true,
      supportsBotReplyInThread: true, revision: 1,
      members: [
        { botId: 'u-self', actorId: 'u-self', actorKind: 'human', role: 'admin', isSelf: true, name: '我', avatar: '', avatarColor: '', status: 'active' },
      ],
    });
    h.management = { group: standardGroup, editable: true, loading: false, reason: 'editable', act, refresh: vi.fn() };
    await render(standardGroup, 'ready', undefined, '');
    await click('botGroup.settingsButton');
    expect(byId('botGroup.settings')).not.toBeNull();
    await click('botGroup.settings.manage');

    expect(byId('botGroup.settings.topicPostPermission')).toBeNull();
    await click('botGroup.settings.botReplyInThread');
    expect(act).toHaveBeenCalledWith('update', { botReplyInThread: true });
    await click('botGroup.settings.topicMode');
    expect(h.confirm).toHaveBeenCalledWith(expect.objectContaining({
      title: 'groupChat.settings.topicModeSwitchTitle',
      confirmLabel: 'groupChat.settings.topicModeSwitchConfirm',
    }));
    expect(act).toHaveBeenCalledWith('update', { chatMode: 'topic', replyMode: 'mentioned' });

    const topicGroup = { ...standardGroup, chatMode: 'topic' as const, replyMode: 'mentioned' as const, topicPostPermission: 'managers' as const };
    h.management = { group: topicGroup, editable: true, loading: false, reason: 'editable', act, refresh: vi.fn() };
    await render(topicGroup, 'ready', undefined, '');
    expect(byId('botGroup.settings.topicPostPermission')).not.toBeNull();
    expect(byId('botGroup.settings.botReplyInThread')).toBeNull();
  });

  it('renders legacy boundary divider, locked topic read-only unlock bar, and slowmode controls on Mobile', async () => {
    h.chat.server = true;
    const mixedGroup = group({
      serverBacked: true,
      chatMode: 'topic',
      chatModeChangedSeq: '2',
      supportsTopicMode: true,
      supportsSlowmode: true,
      supportsTopicLock: true,
      slowmodeSeconds: 30,
      topicPostSlowmodeSeconds: 300,
      members: [
        { botId: 'u-self', actorId: 'u-self', actorKind: 'human', role: 'admin', isSelf: true, name: '我', avatar: '', avatarColor: '', status: 'active' },
        { botId: 'u-peer', actorId: 'u-peer', actorKind: 'human', role: 'member', name: 'Leo', avatar: '', avatarColor: '', status: 'active' },
      ],
      messages: [
        message('old-1', 1, { serverSequence: '1', authorKind: 'user', authorBotId: 'u-peer', authorName: 'Leo', content: '切换前普通消息' }),
        message('root-locked', 2, { serverSequence: '2', authorKind: 'user', authorBotId: 'u-peer', authorName: 'Leo', title: '已结案话题', content: '锁定内容', locked: true, canLock: true, replyCount: 1 }),
        message('reply-1', 3, { serverSequence: '3', authorKind: 'user', authorBotId: 'u-peer', authorName: 'Leo', threadRootId: 'root-locked', content: '已有回复' }),
      ],
    });
    await render(mixedGroup, 'ready', undefined, '');

    expect(byId('botGroup.chatModeDivider')).not.toBeNull();
    expect(byId('botGroup.topicCard.lockedBadge')).not.toBeNull();
    expect(all('botGroup.topicCard')).toHaveLength(1);

    await render(mixedGroup, 'ready', 'root-locked', '');
    expect(byId('botGroup.topicRootLocked')).not.toBeNull();
    expect(byId('botGroup.composerContainer')?.style.display).toBe('none');
    expect(h.row.editable).toBe(false);
    await click('botGroup.topicRootLocked.unlock');
    expect(h.chat.act).toHaveBeenCalledWith('lockTopic', { messageId: 'root-locked', locked: false });

    const unlockedGroup = {
      ...mixedGroup,
      messages: mixedGroup.messages.map(item => (item.id === 'root-locked' ? { ...item, locked: false } : item)),
    };
    await render(unlockedGroup, 'ready', 'root-locked', '');
    expect(byId('botGroup.topicRootLocked')).toBeNull();
    expect(byId('botGroup.composerContainer')?.style.display).not.toBe('none');
    await act(async () => { h.row.onFocus(); h.row.onChangeText('未发完的话题草稿'); });
    await openTopicMenu('reply-1');
    await click('botGroup.thread.context.reply-1.action.quote');
    expect(byId('botGroup.cancelReply')).not.toBeNull();
    await click('botGroup.composer.more');
    expect(byId('botGroup.contextSheet')).not.toBeNull();

    await render(mixedGroup, 'ready', 'root-locked', '');
    expect(byId('botGroup.topicRootLocked')).not.toBeNull();
    expect(byId('botGroup.composerContainer')?.style.display).toBe('none');
    expect(byId('botGroup.cancelReply')).toBeNull();
    expect(byId('botGroup.contextSheet')).toBeNull();

    await render(unlockedGroup, 'ready', 'root-locked', '');
    expect(byId('botGroup.topicRootLocked')).toBeNull();
    expect(byId('botGroup.composerContainer')?.style.display).not.toBe('none');
    expect(h.row.value).toBe('@Leo 未发完的话题草稿');
    expect(byId('botGroup.cancelReply')).not.toBeNull();

    const memberGroup = {
      ...mixedGroup,
      members: [
        { botId: 'u-self', actorId: 'u-self', actorKind: 'human' as const, role: 'member' as const, isSelf: true, name: '我', avatar: '', avatarColor: '', status: 'active' as const },
        { botId: 'u-peer', actorId: 'u-peer', actorKind: 'human' as const, role: 'owner' as const, name: 'Leo', avatar: '', avatarColor: '', status: 'active' as const },
      ],
    };
    await render(memberGroup, 'ready', undefined, '');
    expect(byId('botGroup.composer.slowmode')).not.toBeNull();
  });

  describe('topic lock through a paired computer', () => {
    const hostTopicGroup = ({ management = true, canLock = true, locked = false, archived = false } = {}) => parseBotGroupChatData({
      ...group({ messages: [] }),
      serverBacked: true,
      chatMode: 'topic',
      supportsTopicMode: true,
      supportsTopicLock: true,
      ...(management ? { supportsTopicLockManagement: true } : {}),
      ...(archived ? { archived: true } : {}),
      members: [
        { botId: 'u-self', actorId: 'u-self', actorKind: 'human', role: canLock ? 'owner' : 'member', isSelf: true, name: '我', avatar: '', avatarColor: '', status: 'active' },
        { botId: 'u-peer', actorId: 'u-peer', actorKind: 'human', role: canLock ? 'member' : 'owner', name: 'Leo', avatar: '', avatarColor: '', status: 'active' },
      ],
      messages: [
        { id: 'host-root', sequence: 1, serverSequence: '1', kind: 'message', authorKind: 'user', authorBotId: 'u-peer', authorName: 'Leo', title: '待锁定的话题', content: '话题正文',
          mentions: { all: false, botIds: [] }, noticeCode: null, planId: null, files: [], attachments: [], createdAt: 1, replyCount: 1,
          ...(canLock ? { canLock: true } : {}), ...(locked ? { locked: true } : {}) },
        { id: 'host-reply', sequence: 2, serverSequence: '2', kind: 'message', authorKind: 'user', authorBotId: 'u-self', isSelf: true, authorName: '我', threadRootId: 'host-root', content: '已有回复',
          mentions: { all: false, botIds: [] }, noticeCode: null, planId: null, files: [], attachments: [], createdAt: 2 },
      ],
    })!;
    const lockAction = () => byId('botGroup.thread.context.host-root.action.lockTopic');

    it('locks a topic from the long-press menu, keeps it retryable after a refusal and offers unlock after the receipt', async () => {
      h.chat.act.mockRejectedValueOnce(Object.assign(new Error('TOPIC_LOCK_FORBIDDEN'), { code: 'INVALID_PARAMS' }));
      await render(hostTopicGroup(), 'ready', undefined, 'mac');
      await openTopicMenu('host-root');
      expect(lockAction()?.textContent).toContain('groupChat.thread.lockTopic');
      await act(async () => { lockAction()!.click(); });
      await act(async () => {});
      expect(h.chat.act).toHaveBeenLastCalledWith('lockTopic', { messageId: 'host-root', locked: true });
      expect(h.alert.mock.lastCall?.slice(0, 1)).toEqual(['groupChat.errors.topicLockForbidden']);
      expect(byId('botGroup.topicCard.lockedBadge')).toBeNull();

      await openTopicMenu('host-root');
      await act(async () => { lockAction()!.click(); });
      await act(async () => {});
      expect(h.chat.act).toHaveBeenCalledTimes(2);
      expect(h.chat.act).toHaveBeenLastCalledWith('lockTopic', { messageId: 'host-root', locked: true });
      const alerts = h.alert.mock.calls.length;

      await render(hostTopicGroup({ locked: true }), 'ready', undefined, 'mac');
      expect(byId('botGroup.topicCard.lockedBadge')).not.toBeNull();
      await openTopicMenu('host-root');
      expect(lockAction()?.textContent).toContain('groupChat.thread.unlockTopic');
      await act(async () => { lockAction()!.click(); });
      await act(async () => {});
      expect(h.chat.act).toHaveBeenLastCalledWith('lockTopic', { messageId: 'host-root', locked: false });
      expect(h.alert.mock.calls.length).toBe(alerts);
    });

    it.each([
      ['an older computer without the declaration', { management: false }],
      ['a member the computer did not allow to lock', { canLock: false }],
      ['an archived group', { archived: true }],
    ])('hides topic lock for %s', async (_case, options) => {
      const data = hostTopicGroup(options);
      expect(data.supportsTopicLock).toBe(true);
      await render(data, 'ready', undefined, 'mac');
      await openTopicMenu('host-root');
      expect(lockAction()).toBeNull();
      expect(h.chat.act).not.toHaveBeenCalledWith('lockTopic', expect.anything());
    });
  });

  describe('topic rename in thread detail and long-press menu', () => {
    const renameGroup = ({ canRename = true, title = '临时合同名' as string | null } = {}) => group({
      serverBacked: true,
      chatMode: 'topic',
      supportsTopicMode: true,
      supportsTopicRename: true,
      members: [
        { botId: 'u-self', actorId: 'u-self', actorKind: 'human', role: canRename ? 'admin' : 'member', isSelf: true, name: '我', avatar: '', avatarColor: '', status: 'active' },
        { botId: 'u-peer', actorId: 'u-peer', actorKind: 'human', role: 'owner', name: 'Leo', avatar: '', avatarColor: '', status: 'active' },
      ],
      messages: [
        message('topic-root', 1, { serverSequence: '1', authorKind: 'user', authorBotId: 'u-peer', authorName: 'Leo', ...(title ? { title } : {}), content: '合同正文', replyCount: 1, ...(canRename ? { canRenameTopic: true } : {}) }),
        message('topic-reply', 2, { serverSequence: '2', authorKind: 'user', authorBotId: 'u-self', isSelf: true, authorName: '我', threadRootId: 'topic-root', content: '补充条款' }),
      ],
    });

    it('renames a topic from the iOS native thread detail more menu and rejects empty input', async () => {
      h.chat.server = true;
      await render(renameGroup(), 'ready', 'topic-root', '');
      expect(byId('nativeToolbar.menu.ellipsis')).not.toBeNull();
      await click('nativeToolbar.action.pencil');

      const input = byId('botGroup.renameTopic.input') as unknown as HTMLInputElement;
      expect(input).not.toBeNull();
      expect(input.value).toBe('临时合同名');
      expect((byId('botGroup.renameTopic.save') as HTMLButtonElement).disabled).toBe(true);

      await act(async () => { h.inputs['botGroup.renameTopic.input'].onChangeText('   '); });
      expect((byId('botGroup.renameTopic.save') as HTMLButtonElement).disabled).toBe(true);
      expect(byId('botGroup.renameTopic.error')?.textContent).toBe('groupChat.thread.renameTopicEmpty');

      await act(async () => { h.inputs['botGroup.renameTopic.input'].onChangeText('  2026-正式销售合同  '); });
      await click('botGroup.renameTopic.save');
      expect(h.chat.act).toHaveBeenCalledWith('renameTopic', { messageId: 'topic-root', title: '2026-正式销售合同' });
    });

    it('renames a topic from the Android thread detail more sheet', async () => {
      h.platform.OS = 'android';
      h.chat.server = true;
      await render(renameGroup({ title: null }), 'ready', 'topic-root', '');
      expect(byId('botGroup.thread.moreButton')).not.toBeNull();
      await click('botGroup.thread.moreButton');
      await click('botGroup.thread.more.renameTopic');

      await act(async () => { h.inputs['botGroup.renameTopic.input'].onChangeText('历史无标题补名'); });
      await click('botGroup.renameTopic.save');
      expect(h.chat.act).toHaveBeenCalledWith('renameTopic', { messageId: 'topic-root', title: '历史无标题补名' });
    });

    it('edits a full Unicode title on Android without dropping the suffix or retaining a cancelled draft', async () => {
      h.platform.OS = 'android';
      h.chat.server = true;
      const original = '🚀'.repeat(80);
      await render(renameGroup({ title: original }), 'ready', 'topic-root', '');
      const open = async () => {
        await click('botGroup.thread.moreButton');
        await click('botGroup.thread.more.renameTopic');
      };
      await open();
      const input = () => h.inputs['botGroup.renameTopic.input'];
      expect(input().maxLength).toBeUndefined();
      await act(async () => { input().onChangeText('  a  b '); });
      expect(input().value).toBe('  a  b ');
      await click('botGroup.renameTopic.cancel');
      await open();
      expect(input().value).toBe(original);
      await act(async () => {
        input().onSelectionChange({ nativeEvent: { selection: { start: 80, end: 82 } } });
        input().onChangeText('🚀'.repeat(40) + '中文' + '🚀'.repeat(39));
      });
      const expected = '🚀'.repeat(40) + '中' + '🚀'.repeat(39);
      expect(input().value).toBe(expected);
      expect(byId('botGroup.renameTopic.modal')?.textContent).toContain('80/80');
      await click('botGroup.renameTopic.save');
      expect(h.chat.act).toHaveBeenCalledWith('renameTopic', { messageId: 'topic-root', title: expected });
    });

    it('hides the thread detail more menu and long-press rename option when unauthorized', async () => {
      h.chat.server = true;
      await render(renameGroup({ canRename: false, title: null }), 'ready', 'topic-root', '');
      expect(byId('nativeToolbar.menu.ellipsis')).toBeNull();
      expect(byId('botGroup.thread.moreButton')).toBeNull();
      await render(renameGroup({ canRename: false, title: null }), 'ready', undefined, '');
      await openTopicMenu('topic-root');
      expect(byId('botGroup.thread.context.topic-root.action.renameTopic')).toBeNull();
    });
  });

  it('shows self tag and @mention/unread badges on topic cards in topic mode', async () => {
    h.chat.server = true;
    h.chat.verified = true;
    const room = 'mobile-topic-card-badges';
    const selfTopic = message('topic-self', 1, {
      authorKind: 'user',
      isSelf: true,
      authorName: '我',
      authorBotId: 'u-self',
      title: 'My Topic',
      content: 'Topic body',
      replyCount: 2,
      threadUnread: { count: 2, mentioned: true, latest: 5 },
    });
    const peerTopic = message('topic-peer', 2, {
      authorKind: 'user',
      isSelf: false,
      authorName: 'Peer',
      authorBotId: 'u-peer',
      content: 'Peer topic',
      replyCount: 0,
    });
    const data = group({
      id: room,
      serverBacked: true,
      supportsPersonalMask: true,
      chatMode: 'topic',
      topicPostPermission: 'all',
      messages: [selfTopic, peerTopic],
      hasMoreBefore: false,
      plans: [],
      openPlan: null,
    });
    await render(data, 'ready', undefined, '', room);
    expect(byId('botGroup.topicCard.selfTag')?.textContent).toBe('groupChat.mask.catchup.me');
    expect(byId('botGroup.topicCard.unreadMention')?.textContent).toContain('groupChat.thread.mentioned');
    expect(byId('botGroup.topicCard.unreadCount')?.textContent).toContain('groupChat.thread.newReplies');
  });

  it('shows the latest two topic replies with author and summary inside the reply bar and opens the topic from them', async () => {
    h.chat.server = true;
    const { formatBotTimelineClock } = await import('@cindy/maker-shared/botTimeline');
    const replyTime = Date.now();
    const reply = (id: string, authorName: string, text: string, attachments: Array<{ name: string; category: 'image' | 'file' }> = []) => ({
      id, authorKind: 'user' as const, authorBotId: 'u-' + authorName.toLowerCase(), authorName, isSelf: false, text, attachments, createdAt: replyTime });
    const topic = (id: string, sequence: number, overrides: Partial<BotGroupRemoteChatData['messages'][number]>) =>
      message(id, sequence, { serverSequence: String(sequence), authorKind: 'user', authorBotId: 'u-ada', authorName: 'Ada', content: 'Body ' + id, ...overrides });
    const initialReplies = [reply('r-0', 'Ada', 'Oldest hidden'), reply('r-1', 'Leo', 'Earlier reply'), reply('r-2', 'Ada', 'Line one\n\n   line two')];
    const topics = (replies = initialReplies, count = 3) => [
      topic('t-text', 1, { replyCount: count, threadUnread: { count: 1, mentioned: true }, threadPreview: { replies } }),
      topic('t-image', 2, { replyCount: 2, threadPreview: { replies: [reply('r-3', 'Ada', ' \n '), reply('r-4', 'Leo', '  ', [{ name: 'shot.png', category: 'image' }])] } }),
      topic('t-blank', 3, { replyCount: 1, threadPreview: { replies: [reply('r-5', 'Leo', ' \n ')] } }),
      topic('t-none', 4, { replyCount: 0, threadPreview: { replies: [reply('r-6', 'Leo', 'Stale reply')] } }),
      topic('t-locked', 5, { locked: true, replyCount: 1, threadPreview: { replies: [reply('r-7', 'Leo', 'Closed note')] } }),
      topic('t-plain', 6, { replyCount: 3 }),
      topic('t-deleted', 7, { deleted: true, content: '', replyCount: 1, threadPreview: { replies: [reply('r-8', 'Leo', 'Under tombstone')] } }),
    ];
    const data = (messages: BotGroupRemoteChatData['messages'], chatMode: 'topic' | 'standard' = 'topic') => group({
      serverBacked: true, supportsTopicMode: true, chatMode, topicPostPermission: 'all', hasMoreBefore: false, plans: [], openPlan: null,
      members: [
        { botId: 'u-self', actorId: 'u-self', actorKind: 'human', role: 'member', isSelf: true, name: '我', avatar: '', avatarColor: '', status: 'active' },
        { botId: 'u-ada', actorId: 'u-ada', actorKind: 'human', role: 'owner', name: 'Ada', avatar: '', avatarColor: '', status: 'active' },
        { botId: 'u-leo', actorId: 'u-leo', actorKind: 'human', role: 'member', name: 'Leo', avatar: '', avatarColor: '', status: 'active' },
      ],
      messages,
    });
    const bar = (id: string) => byId('botGroup.row.' + id)?.querySelector<HTMLButtonElement>('[data-testid="botGroup.topicCard.replyBar"]') ?? null;
    const lines = (id: string) => [...bar(id)?.querySelectorAll<HTMLElement>('[data-testid="botGroup.topicCard.latestReply"]') ?? []];
    const texts = (id: string) => lines(id).map(line => Array.from(line.querySelectorAll('[data-testid$=".author"], [data-testid$=".summary"]'), child => child.textContent).join(' '));

    await render(data(topics()), 'ready', undefined, '');
    expect(texts('t-text')).toEqual(['Leo Earlier reply', 'Ada Line one line two']);
    expect(bar('t-text')?.textContent).not.toContain('Oldest hidden');
    expect(bar('t-text')?.getAttribute('aria-label')).toBe('groupChat.thread.open');
    expect(bar('t-text')?.getAttribute('aria-description')).toBe('Leo: Earlier reply · Ada: Line one line two');
    expect(bar('t-text')?.textContent?.split('groupChat.thread.replyCount').length).toBe(2);
    expect(bar('t-text')?.textContent).not.toContain('groupChat.topicCard.replyTopic');
    expect(bar('t-text')?.querySelectorAll('[data-testid="botGroup.topicCard.latestReply.avatar"]')).toHaveLength(2);
    expect(lines('t-text').map(line => line.lastElementChild?.getAttribute('data-testid'))).toEqual(['botGroup.topicCard.latestReply.time', 'botGroup.topicCard.latestReply.time']);
    expect(lines('t-text').map(line => line.querySelector('[data-testid="botGroup.topicCard.latestReply.time"]')?.textContent)).toEqual([formatBotTimelineClock(replyTime, 'zh-CN'), formatBotTimelineClock(replyTime, 'zh-CN')]);
    const style = (element: Element | null | undefined) => JSON.parse(element?.getAttribute('data-style') ?? '{}');
    expect(style(bar('t-text'))).toMatchObject({ borderRadius: expect.any(Number), backgroundColor: expect.any(String) });
    expect(style(bar('t-text'))).not.toHaveProperty('borderTopWidth');
    expect(style(lines('t-text')[0]!.querySelector('[data-testid="botGroup.topicCard.latestReply.summary"]'))).toMatchObject({ flex: 1, minWidth: 0 });
    expect(style(lines('t-text')[0]!.querySelector('[data-testid="botGroup.topicCard.latestReply.author"]'))).toMatchObject({ flexShrink: 1, maxWidth: '40%', fontWeight: expect.anything() });
    expect(style(lines('t-text')[0]!.querySelector('[data-testid="botGroup.topicCard.latestReply.time"]'))).toMatchObject({ flexShrink: 0, maxWidth: '30%' });
    expect(bar('t-text')?.querySelector('[data-testid="botGroup.topicCard.unreadMention"]')).not.toBeNull();
    expect(bar('t-text')?.querySelector('[data-testid="botGroup.topicCard.unreadCount"]')?.textContent).toBe('groupChat.thread.newReplies(count=1)');
    expect(bar('t-text')?.textContent).toContain('groupChat.thread.replyCount(count=3)');
    expect(texts('t-image')).toEqual(['Leo groupChat.thread.rootKind.image']);
    expect(bar('t-image')?.textContent).not.toContain('shot.png');
    expect(texts('t-blank')).toEqual([]);
    expect(bar('t-blank')?.getAttribute('aria-description')).toBeNull();
    expect(bar('t-blank')?.getAttribute('aria-valuetext')).toBe('groupChat.thread.replyCount(count=1)');
    expect(bar('t-blank')?.querySelector('[data-testid="botGroup.topicCard.replyCount"]')?.textContent).toBe('groupChat.thread.replyCount(count=1)');
    expect(texts('t-none')).toEqual([]);
    expect(bar('t-none')?.getAttribute('aria-label')).toBe('groupChat.topicCard.replyTopic');
    expect(bar('t-none')?.textContent).toBe('groupChat.topicCard.replyTopic');
    expect(JSON.parse(bar('t-none')?.getAttribute('data-style') ?? '{}')).toMatchObject({ borderTopWidth: expect.any(Number) });
    expect(bar('t-none')?.querySelector('[data-testid="botGroup.topicCard.replyCount"]')).toBeNull();
    expect(texts('t-locked')).toEqual(['Leo Closed note']);
    expect(bar('t-locked')?.textContent).not.toContain('groupChat.topicCard.viewTopic');
    expect(bar('t-locked')?.getAttribute('aria-label')).toBe('groupChat.thread.open');
    expect(byId('botGroup.row.t-locked')?.querySelector('[data-testid="botGroup.topicCard.lockedBadge"]')).not.toBeNull();
    expect(texts('t-plain')).toEqual([]);
    expect(bar('t-plain')?.textContent).toContain('groupChat.thread.replyCount(count=3)');
    expect(byId('botGroup.row.t-deleted')?.querySelector('[data-testid="botGroup.topicCard.deleted"]')).not.toBeNull();
    expect(byId('botGroup.row.t-deleted')?.textContent).not.toContain('Under tombstone');

    await act(async () => { lines('t-text')[0]!.click(); });
    expect(h.push).toHaveBeenLastCalledWith(expect.objectContaining({ params: expect.objectContaining({ threadRootId: 't-text' }) }));
    await act(async () => { bar('t-plain')!.querySelector<HTMLElement>('[data-testid="botGroup.topicCard.replyCount"]')!.click(); });
    expect(h.push).toHaveBeenLastCalledWith(expect.objectContaining({ params: expect.objectContaining({ threadRootId: 't-plain' }) }));

    await render(data(topics([...initialReplies, reply('r-9', 'Leo', 'Newest answer')], 4)), 'ready', undefined, '');
    expect(texts('t-text')).toEqual(['Ada Line one line two', 'Leo Newest answer']);
    expect(bar('t-text')?.getAttribute('aria-description')).toBe('Ada: Line one line two · Leo: Newest answer');
    expect(bar('t-text')?.textContent).toContain('groupChat.thread.replyCount(count=4)');

    await render(data(topics([initialReplies[1]!], 1)), 'ready', undefined, '');
    expect(texts('t-text')).toEqual(['Leo Earlier reply']);
    expect(bar('t-text')?.textContent).not.toContain('Line one');
    expect(bar('t-text')?.textContent).not.toContain('Newest answer');

    await render(data(topics(), 'standard'), 'ready', undefined, '');
    expect(all('botGroup.topicCard')).toHaveLength(0);
    expect(all('botGroup.topicCard.latestReply')).toHaveLength(0);
  });

  it('keeps the @mention floating hint persistent in topic mode until explicitly dismissed', async () => {
    vi.useFakeTimers();
    h.chat.server = true;
    h.chat.verified = true;
    const room = 'mobile-topic-mention-persist';
    const selfTopic = message('topic-self', 1, {
      authorKind: 'user',
      isSelf: true,
      authorName: '我',
      authorBotId: 'u-self',
      title: 'My Topic',
      content: 'Topic body',
      replyCount: 2,
      threadUnread: { count: 2, mentioned: true, latest: 5 },
    });
    const mention = { messageId: 'm-reply', threadRootId: selfTopic.id, sequence: '5', authorName: 'Peer', text: '@我 请看回复' };
    h.chat.act.mockImplementation(async (action: string) => {
      if (action === 'mask-mentions') return { result: { mentions: [mention], hasMore: false } };
      return { ok: true };
    });
    const data = group({
      id: room,
      serverBacked: true,
      supportsPersonalMask: true,
      chatMode: 'topic',
      topicPostPermission: 'all',
      messages: [selfTopic],
      hasMoreBefore: false,
      plans: [],
      openPlan: null,
    });
    await render(data, 'ready', undefined, 'mac', room);
    expect(byId('botGroup.mentionHint')).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(byId('botGroup.mentionHint')).not.toBeNull();
    await click('botGroup.mentionsDismiss');
    expect(byId('botGroup.mentionHint')).toBeNull();
  });
});

it.each(['work', 'talk'] as const)('shows the old day inline on a system-authored historical %s plan', async kind => {
  vi.useFakeTimers();
  const yesterday = new Date(2026, 11, 21, 18, 10).getTime();
  vi.setSystemTime(new Date(2026, 11, 22, 9, 0));
  try {
    h.chat.server = true;
    h.translate = (key, options) => i18n.t(key, { ...options, lng: 'zh-CN' });
    const data = group();
    await render(group({ serverBacked: true, openPlan: null, plans: [
      { ...data.plans[0]!, kind, status: 'done' },
    ], messages: [
      message('joining', 1, { kind: 'notice', authorKind: 'system', noticeCode: 'member-joined',
        authorName: 'Earlier joined', createdAt: yesterday - 60_000 }),
      message('old-plan', 2, { kind: 'plan', authorKind: 'system', planId: 'p1',
        content: 'Saved system plan', createdAt: yesterday }),
      message('today-message', 3, { authorKind: 'user', isSelf: true, content: 'New day', createdAt: Date.now() - 60_000 }),
    ] }), 'ready', undefined, '');
    expect(byId('botGroup.row.old-plan')?.querySelector('[data-testid="botGroup.plan"]')).not.toBeNull();
    expect(byId('botGroup.row.old-plan')?.textContent).toContain('昨天');
    expect(byId('botGroup.row.joining')?.textContent).not.toContain('昨天');
    expect(byId('botGroup.dateDivider')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('starts the busy-day divider at its first system-authored plan, not the later ordinary messages', async () => {
  vi.useFakeTimers();
  const today = new Date(2026, 11, 22, 9, 0).getTime();
  vi.setSystemTime(today + 15 * 60_000);
  try {
    h.chat.server = true;
    h.translate = (key, options) => i18n.t(key, { ...options, lng: 'zh-CN' });
    const data = group();
    await render(group({ serverBacked: true, openPlan: null, plans: [
      { ...data.plans[0]!, kind: 'work', status: 'done' },
    ], messages: [
      message('today-notice', 1, { kind: 'notice', authorKind: 'system', noticeCode: 'member-joined',
        authorName: 'System', createdAt: today }),
      message('first-plan', 2, { kind: 'plan', authorKind: 'system', planId: 'p1', createdAt: today + 60_000 }),
      message('today-msg1', 3, { authorKind: 'user', isSelf: true, content: 'First', createdAt: today + 120_000 }),
      message('today-msg2', 4, { authorKind: 'user', isSelf: true, content: 'Second', createdAt: today + 180_000 }),
    ] }), 'ready', undefined, '');
    const at = (id: string) => byId('botGroup.row.' + id)?.querySelector('[data-testid="botGroup.dateDivider"]');
    expect(at('first-plan')?.textContent).toBe('今天');
    expect(at('today-notice')).toBeNull();
    expect(at('today-msg1')).toBeNull();
    expect(all('botGroup.dateDivider')).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

describe('group composer send with pending edits', () => {
  const idleGroup = () => group({ messages: [], plans: [], round: { status: 'idle', speakers: [], canContinue: false } });

  it.each([
    ['android', 'button'],
    ['ios', 'button'],
    ['ios', 'hardware'],
  ] as const)('uses text received before retry on %s with %s submit', async (platform, submit) => {
    h.platform.OS = platform;
    h.chat.act.mockRejectedValueOnce(new Error('Local enqueue failed'));
    await render(idleGroup());
    await act(async () => h.row.onChangeText('Original draft'));
    await click('botGroup.composer.send');
    expect(h.row.value).toBe('Original draft');
    await act(async () => {
      h.row.onChangeText('  Edited draft  ');
      if (submit === 'hardware') {
        h.row.onHardwareSubmit();
        h.row.onHardwareSubmit();
      } else {
        byId('botGroup.composer.send')!.click();
        byId('botGroup.composer.send')!.click();
      }
    });
    expect(h.chat.act).toHaveBeenCalledTimes(2);
    expect(h.chat.act).toHaveBeenNthCalledWith(1, 'send', expect.objectContaining({ text: 'Original draft', clientId: 'uuid-1' }));
    expect(h.chat.act).toHaveBeenNthCalledWith(2, 'send', expect.objectContaining({ text: 'Edited draft', clientId: 'uuid-2' }));
    expect(h.row.value).toBe('');
  });

  it.each([
    ['empty', '  '],
    ['too long', 'x'.repeat(groupChatContract.BOT_GROUP_MESSAGE_MAX_CHARS + 1)],
  ])('keeps a newly %s draft without sending the previous text', async (_kind, value) => {
    await render(idleGroup());
    await act(async () => h.row.onChangeText('Previous text'));
    await act(async () => {
      h.row.onChangeText(value);
      byId('botGroup.composer.send')!.click();
    });
    expect(h.chat.act).not.toHaveBeenCalled();
    expect(h.row.value).toBe(value);
    expect(byId('botGroup.composer.send')?.disabled).toBe(true);
  });

  it('keeps the picked mention identity when editing and submitting before the render', async () => {
    const data = idleGroup();
    await render({
      ...data,
      members: data.members.slice(0, 2).map(member => ({ ...member, name: 'Ann' })),
      messages: [message('picked-author', 1, { authorBotId: 'abu', authorName: 'Ann', content: 'Earlier reply' })],
    });
    await act(async () => h.row.onChangeText('Original draft'));
    await act(async () => {
      holdAvatar('abu');
      byId('botGroup.composer.send')!.click();
    });
    expect(h.chat.act).toHaveBeenCalledOnce();
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({
      text: 'Original draft @Ann', mentions: { all: false, botIds: ['abu'] },
    }));
  });
});

describe('group composer sends a single current topic snapshot', () => {
  it.each([
    { edit: 'paste beyond 80 code points', title: '🚀'.repeat(81), body: 'Updated body', expectedTitle: '🚀'.repeat(80), expectedId: 'uuid-2' },
    { edit: 'change title and body', title: '  Replacement\n title  ', body: 'Replacement body', expectedTitle: 'Replacement title', expectedId: 'uuid-2' },
    { edit: 'clear title and change body', title: '', body: 'Replacement body', expectedTitle: undefined, expectedId: 'uuid-2' },
    { edit: 'change only title', title: 'Replacement title', body: 'Original topic body', expectedTitle: 'Replacement title', expectedId: 'uuid-2' },
    { edit: 'normalize to the same title and body', title: '  Original\n topic title  ', body: '  Original topic body  ', expectedTitle: 'Original topic title', expectedId: 'uuid-1' },
  ])('does not pair a previous title with received input after $edit', async ({ title, body, expectedTitle, expectedId }) => {
    h.chat.server = true;
    h.chat.act.mockRejectedValueOnce(new Error('Local enqueue failed'));
    await render(group({
      serverBacked: true, chatMode: 'topic', topicPostPermission: 'all', supportsTopicMode: true,
      messages: [], plans: [], round: { status: 'idle', speakers: [], canContinue: false },
    }), 'ready', undefined, '');
    await click('botGroup.composer.newTopic');
    const titleInput = 'botGroup.composer.titleInput';
    expect(h.inputs[titleInput].maxLength).toBeUndefined();
    await act(async () => {
      h.inputs[titleInput].onChangeText('Original topic title');
      h.row.onChangeText('Original topic body');
    });
    await click('botGroup.composer.send');
    expect(h.row.value).toBe('Original topic body');
    expect(h.inputs[titleInput].value).toBe('Original topic title');
    await act(async () => {
      h.inputs[titleInput].onChangeText(title);
      h.row.onChangeText(body);
      byId('botGroup.composer.send')!.click();
    });
    expect(h.chat.act).toHaveBeenCalledTimes(2);
    expect(h.chat.act).toHaveBeenNthCalledWith(1, 'send', expect.objectContaining({
      text: 'Original topic body', title: 'Original topic title', clientId: 'uuid-1',
    }));
    const sent = h.chat.act.mock.lastCall?.[1];
    expect(sent).toMatchObject({ text: body.trim(), clientId: expectedId });
    if (expectedTitle === undefined) expect(sent).not.toHaveProperty('title');
    else expect(sent).toHaveProperty('title', expectedTitle);
  });
});

describe('group tail read receipts when content changes without a size or scroll event', () => {
  const replies = (count: number) => Array.from({ length: count }, (_, i) => message('reply-' + (i + 1), i + 1, {
    authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: 'Reply ' + (i + 1),
  }));
  const data = (count: number, overrides: Partial<BotGroupRemoteChatData> = {}) => group({
    plans: [], openPlan: null, messages: replies(count), ...overrides,
  });
  const frames = () => act(async () => {
    for (let i = 0; i < 12; i++) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  });
  const openAtTail = async (verified: boolean, overrides: Partial<BotGroupRemoteChatData> = {}) => {
    h.chat.server = true;
    h.chat.verified = verified;
    h.chat.threadMeta = { shares: {}, readSeq: '6' };
    h.chat.markRead = vi.fn(async () => {});
    h.nativeRows = { height: 70 };
    await render(data(6, overrides), 'ready', undefined, '');
    await act(async () => {
      h.scroll.onLayout({ nativeEvent: { layout: { height: 600 } } });
      h.scroll.onContentSizeChange(390, 450);
      h.scroll.onLoad();
    });
    await frames();
  };

  it.each([['group', {}], ['direct', { conversationKind: 'direct' as const }]] as const)('acknowledges an appended message that still fits in a %s timeline', async (_name, overrides) => {
    await openAtTail(true, overrides);
    expect(h.chat.markRead).toHaveBeenLastCalledWith(replies(6).map(reply => reply.id));
    h.chat.markRead.mockClear();
    await render(data(7, overrides), 'ready', undefined, '');
    await frames();
    expect(h.chat.markRead).toHaveBeenLastCalledWith(replies(7).map(reply => reply.id));
  });

  it('acknowledges the tail when verification publishes an equal page in the main group timeline', async () => {
    await openAtTail(false);
    expect(h.chat.markRead).not.toHaveBeenCalled();
    h.chat.verified = true;
    await render(data(6), 'ready', undefined, '');
    await frames();
    expect(h.chat.markRead).toHaveBeenLastCalledWith(replies(6).map(reply => reply.id));
  });

  it('does not acknowledge an appended main-group message below the viewport', async () => {
    await openAtTail(true);
    h.chat.markRead.mockClear();
    await render(data(10), 'ready', undefined, '');
    await frames();
    expect(h.chat.markRead).not.toHaveBeenCalled();
  });
});

describe('group composer draft persistence', () => {
  const remount = async () => {
    await act(async () => {
      root.unmount();
    });
    node = document.createElement('div');
    root = createRoot(node);
  };

  const setAccount = (accountId: string | null) => {
    h.userId = accountId ?? '';
    h.accountGeneration += 1;
    setMobileAuthOwner(accountId);
  };

  const typeDraft = async (value: string) => {
    await act(async () => {
      h.row.onFocus();
      h.row.onChangeText(value);
      h.row.onSelectionChange({ nativeEvent: { selection: { start: value.length, end: value.length } } });
    });
  };

  beforeEach(() => {
    setAccount('owner-a');
  });

  afterEach(() => {
    __resetIncomingShareForTest();
    setMobileAuthOwner(null);
  });

  it('restores hosted group draft text, reply quote, and tracked mention across unmount and clears after send', async () => {
    const originalId = '11111111-1111-4111-8111-111111111111';
    const members = [
      { botId: 'mimi', name: 'Ann', avatar: '🐱', avatarColor: 'red', status: 'active' as const, isOwned: true },
      { botId: 'abu', name: 'Ann', avatar: '🦉', avatarColor: 'blue', status: 'active' as const, isOwned: true },
    ];
    const hosted = group({
      id: 'g-hosted',
      serverBacked: true,
      openPlan: null,
      members,
      messages: [
        message(originalId, 1, { authorName: 'Ann', authorBotId: 'abu', content: '请核对接口字段' }),
      ],
    });
    await render(hosted, 'ready', undefined, 'mac-1', 'g-hosted');
    await openTopicMenu(originalId);
    await click(`botGroup.thread.context.${originalId}.action.quote`);
    expect(h.row.value).toBe('@Ann ');
    await typeDraft('@Ann 先看这里');

    await remount();
    await render(hosted, 'ready', undefined, 'mac-1', 'g-hosted');

    expect(h.row.value).toBe('@Ann 先看这里');
    expect(byId('botGroup.cancelReply')).not.toBeNull();
    expect(byId('botGroup.quote')?.textContent).toContain('请核对接口字段');

    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({
      text: '@Ann 先看这里',
      mentions: { all: false, botIds: ['abu'] },
      quote: { messageId: originalId },
    }));
    expect(h.row.value).toBe('');
    expect(byId('botGroup.cancelReply')).toBeNull();

    await remount();
    await render(hosted, 'ready', undefined, 'mac-1', 'g-hosted');
    expect(h.row.value).toBe('');
    expect(byId('botGroup.cancelReply')).toBeNull();
  });

  it('restores direct topic-mode title/body and thread drafts across unmount without cross-room leakage', async () => {
    h.chat.server = true;
    const rootId = '22222222-2222-4222-8222-222222222222';
    const otherRootId = '33333333-3333-4333-8333-333333333333';
    const topicGroup = group({
      id: 'g-direct',
      serverBacked: true,
      chatMode: 'topic',
      topicPostPermission: 'all',
      supportsTopicMode: true,
      openPlan: null,
      messages: [
        message(rootId, 1, { authorKind: 'user', authorBotId: 'u-self', authorName: '我', title: '话题一', content: '首帖' }),
        message(otherRootId, 2, { authorKind: 'user', authorBotId: 'u-self', authorName: '我', title: '话题二', content: '另一个首帖' }),
      ],
    });
    const otherGroup = group({
      id: 'g-other',
      serverBacked: true,
      chatMode: 'topic',
      topicPostPermission: 'all',
      supportsTopicMode: true,
      openPlan: null,
      messages: [],
    });

    await render(topicGroup, 'ready', undefined, '', 'g-direct');
    await click('botGroup.composer.newTopic');
    await act(async () => {
      h.inputs['botGroup.composer.titleInput'].onChangeText('发布前核对');
      h.row.onChangeText('补充灰度回滚步骤');
    });

    await remount();
    await render(topicGroup, 'ready', rootId, '', 'g-direct');
    expect(h.row.value).toBe('');
    await typeDraft('话题一草稿');

    await remount();
    await render(topicGroup, 'ready', otherRootId, '', 'g-direct');
    expect(h.row.value).toBe('');

    await remount();
    await render(otherGroup, 'ready', undefined, '', 'g-other');
    expect(byId('botGroup.composer.titleInput')).toBeNull();
    expect(byId('botGroup.composer.newTopic')).not.toBeNull();

    await remount();
    await render(topicGroup, 'ready', undefined, '', 'g-direct');
    expect(byId('botGroup.composer.titleInput')).not.toBeNull();
    expect(h.inputs['botGroup.composer.titleInput'].value).toBe('发布前核对');
    expect(h.row.value).toBe('补充灰度回滚步骤');

    await remount();
    await render(topicGroup, 'ready', rootId, '', 'g-direct');
    expect(h.row.value).toBe('话题一草稿');
  });

  it('isolates drafts across computers and accounts and clears when emptied manually', async () => {
    const sharedGroup = group({ id: 'g-shared', openPlan: null });
    await render(sharedGroup, 'ready', undefined, 'mac-1', 'g-shared');
    await typeDraft('Mac 1 账号 A 草稿');

    await remount();
    await render(sharedGroup, 'ready', undefined, 'mac-2', 'g-shared');
    expect(h.row.value).toBe('');

    await remount();
    setAccount('owner-b');
    await render(sharedGroup, 'ready', undefined, 'mac-1', 'g-shared');
    expect(h.row.value).toBe('');

    await remount();
    setAccount('owner-a');
    await render(sharedGroup, 'ready', undefined, 'mac-1', 'g-shared');
    expect(h.row.value).toBe('Mac 1 账号 A 草稿');

    await typeDraft('');
    await remount();
    await render(sharedGroup, 'ready', undefined, 'mac-1', 'g-shared');
    expect(h.row.value).toBe('');
  });

  it('hydrates drafts from AsyncStorage after a cold restart and clears persisted drafts on logout', async () => {
    h.chat.server = true;
    const originalId = '44444444-4444-4444-8444-444444444444';
    const topicGroup = group({
      id: 'g-cold-topic',
      serverBacked: true,
      chatMode: 'topic',
      topicPostPermission: 'all',
      supportsTopicMode: true,
      openPlan: null,
      messages: [
        message(originalId, 1, { authorName: '咪咪', authorBotId: 'mimi', content: '冷启动引用原文' }),
      ],
    });
    const standardGroup = group({
      id: 'g-cold-standard',
      serverBacked: true,
      openPlan: null,
      messages: [
        message(originalId, 1, { authorName: '咪咪', authorBotId: 'mimi', content: '冷启动引用原文' }),
      ],
    });

    await render(topicGroup, 'ready', undefined, '', 'g-cold-topic');
    await click('botGroup.composer.newTopic');
    await act(async () => {
      h.inputs['botGroup.composer.titleInput'].onChangeText('重启后保留标题');
      h.row.onChangeText('重启后保留话题正文');
    });
    await remount();

    await render(standardGroup, 'ready', undefined, 'mac-1', 'g-cold-standard');
    await openTopicMenu(originalId);
    await click(`botGroup.thread.context.${originalId}.action.quote`);
    await typeDraft('@咪咪 重启后保留正文');
    await remount();

    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();

    await render(topicGroup, 'ready', undefined, '', 'g-cold-topic');
    await act(async () => { await Promise.resolve(); });
    expect(byId('botGroup.composer.titleInput')).not.toBeNull();
    expect(h.inputs['botGroup.composer.titleInput'].value).toBe('重启后保留标题');
    expect(h.row.value).toBe('重启后保留话题正文');
    await remount();

    await render(standardGroup, 'ready', undefined, 'mac-1', 'g-cold-standard');
    await act(async () => { await Promise.resolve(); });
    expect(h.row.value).toBe('@咪咪 重启后保留正文');
    expect(byId('botGroup.cancelReply')).not.toBeNull();
    expect(byId('botGroup.quote')?.textContent).toContain('冷启动引用原文');

    await remount();
    const ownerAKey = getMobileAuthOwner().accountKey;
    setAccount(null);
    await clearPersistedBotGroupDrafts(ownerAKey);
    setAccount('owner-a');
    await render(topicGroup, 'ready', undefined, '', 'g-cold-topic');
    await act(async () => { await Promise.resolve(); });
    expect(byId('botGroup.composer.titleInput')).toBeNull();
    expect(byId('botGroup.composer.newTopic')).not.toBeNull();
    await remount();

    await render(standardGroup, 'ready', undefined, 'mac-1', 'g-cold-standard');
    await act(async () => { await Promise.resolve(); });
    expect(h.row.value).toBe('');
    expect(byId('botGroup.cancelReply')).toBeNull();
  });

  it('retains draft after send failure and clears draft if unmounted while send succeeds', async () => {
    const hosted = group({ id: 'g-inflight', serverBacked: true, openPlan: null });
    h.chat.act.mockRejectedValueOnce(new Error('NETWORK_ERROR'));
    await render(hosted, 'ready', undefined, 'mac-1', 'g-inflight');
    await typeDraft('发送失败保留草稿');
    await click('botGroup.composer.send');
    expect(h.row.value).toBe('发送失败保留草稿');

    await remount();
    await render(hosted, 'ready', undefined, 'mac-1', 'g-inflight');
    expect(h.row.value).toBe('发送失败保留草稿');

    let resolveSend!: () => void;
    h.chat.act.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveSend = resolve; }));
    await click('botGroup.composer.send');
    await remount();
    await act(async () => { resolveSend(); });
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();

    await render(hosted, 'ready', undefined, 'mac-1', 'g-inflight');
    await act(async () => { await Promise.resolve(); });
    expect(h.row.value).toBe('');
  });

  it('waits for disk-only draft hydration before consuming an incoming share so saved title and body are merged', async () => {
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    h.chat.server = true;
    const topicGroup = group({
      id: 'g-share-race',
      serverBacked: true,
      chatMode: 'topic',
      topicPostPermission: 'all',
      supportsTopicMode: true,
      openPlan: null,
      messages: [],
    });
    await render(topicGroup, 'ready', undefined, '', 'g-share-race');
    await click('botGroup.composer.newTopic');
    await act(async () => {
      h.inputs['botGroup.composer.titleInput'].onChangeText('已有标题');
      h.row.onChangeText('已有正文');
    });
    await remount();
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();

    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    const realGetItem = vi.mocked(AsyncStorage.getItem).getMockImplementation()!;
    vi.mocked(AsyncStorage.getItem).mockImplementation(async (key: string) => {
      if (key.includes('g-share-race')) await readGate;
      return h.storage.get(key) ?? null;
    });
    onTestFinished(() => { vi.mocked(AsyncStorage.getItem).mockImplementation(realGetItem); });

    const ack = vi.fn();
    const batch = stageIncomingShareBatch([{ value: '分享过来的段落', shareType: 'text' } as any], ack, 'share-race-1')!;
    selectIncomingShareDestination(batch.id, incomingShareGroupDestination('', 'g-share-race'));

    await render(topicGroup, 'ready', undefined, '', 'g-share-race');
    expect(ack).not.toHaveBeenCalled();

    await act(async () => {
      releaseRead();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ack).toHaveBeenCalledTimes(1);
    expect(byId('botGroup.composer.titleInput')).not.toBeNull();
    expect(h.inputs['botGroup.composer.titleInput'].value).toBe('已有标题');
    expect(h.row.value).toBe('已有正文\n\n分享过来的段落');
  });

  it('persists new draft text typed during a slow send even if the user leaves before completion', async () => {
    const hosted = group({ id: 'g-slow-next', serverBacked: true, openPlan: null });
    let resolveSend!: () => void;
    h.chat.act.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveSend = resolve; }));

    await render(hosted, 'ready', undefined, 'mac-1', 'g-slow-next');
    await typeDraft('第一条消息');
    await click('botGroup.composer.send');
    expect(h.row.value).toBe('');

    await typeDraft('第二条草稿');
    await remount();

    await act(async () => { resolveSend(); });
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();

    await render(hosted, 'ready', undefined, 'mac-1', 'g-slow-next');
    await act(async () => { await Promise.resolve(); });
    expect(h.row.value).toBe('第二条草稿');
  });

  it('does not show an in-flight submission as editable draft on remount, and restores it if the send fails', async () => {
    const originalId = '55555555-5555-4555-8555-555555555555';
    const hosted = group({
      id: 'g-remount-send',
      serverBacked: true,
      openPlan: null,
      messages: [
        message(originalId, 1, { authorName: '咪咪', authorBotId: 'mimi', content: '在途引用原文' }),
      ],
    });

    let resolveFirst!: () => void;
    h.chat.act.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveFirst = resolve; }));
    await render(hosted, 'ready', undefined, 'mac-1', 'g-remount-send');
    await openTopicMenu(originalId);
    await click(`botGroup.thread.context.${originalId}.action.quote`);
    await typeDraft('@咪咪 慢发送成功');
    await click('botGroup.composer.send');

    await remount();
    await render(hosted, 'ready', undefined, 'mac-1', 'g-remount-send');
    expect(h.row.value).toBe('');
    expect(byId('botGroup.cancelReply')).toBeNull();

    await act(async () => { resolveFirst(); });
    expect(h.row.value).toBe('');
    expect(byId('botGroup.cancelReply')).toBeNull();

    let rejectSecond!: (error: Error) => void;
    h.chat.act.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectSecond = reject; }));
    await openTopicMenu(originalId);
    await click(`botGroup.thread.context.${originalId}.action.quote`);
    await typeDraft('@咪咪 慢发送失败');
    await click('botGroup.composer.send');

    await remount();
    await render(hosted, 'ready', undefined, 'mac-1', 'g-remount-send');
    expect(h.row.value).toBe('');
    expect(byId('botGroup.cancelReply')).toBeNull();

    await act(async () => { rejectSecond(new Error('NETWORK_ERROR')); });
    expect(h.row.value).toBe('@咪咪 慢发送失败');
    expect(byId('botGroup.cancelReply')).not.toBeNull();
  });

  it('snapshots the reply quote at submit time so changing quote while uploads wait does not hijack or clear the next draft quote', async () => {
    const quoteAId = '66666666-6666-4666-8666-666666666666';
    const quoteBId = '77777777-7777-4777-8777-777777777777';
    const hosted = group({
      id: 'g-quote-upload-race',
      serverBacked: true,
      supportsAttachments: true,
      openPlan: null,
      messages: [
        message(quoteAId, 1, { authorName: '咪咪', authorBotId: 'mimi', content: '引用目标 A' }),
        message(quoteBId, 2, { authorName: '阿布', authorBotId: 'abu', content: '引用目标 B' }),
      ],
    });

    let finishUploadWait!: (result: { failedCount: number; abandoned?: boolean }) => void;
    h.local.wait.mockImplementationOnce(() => new Promise((resolve) => { finishUploadWait = resolve; }));

    await render(hosted, 'ready', undefined, 'mac-1', 'g-quote-upload-race');
    await openTopicMenu(quoteAId);
    await click(`botGroup.thread.context.${quoteAId}.action.quote`);
    await typeDraft('@咪咪 第一条配图消息');
    await click('botGroup.composer.send');
    expect(h.chat.act).not.toHaveBeenCalled();

    await openTopicMenu(quoteBId);
    await click(`botGroup.thread.context.${quoteBId}.action.quote`);
    expect(byId('botGroup.quote')?.textContent).toContain('引用目标 B');

    await act(async () => {
      finishUploadWait({ failedCount: 0 });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({
      text: '@咪咪 第一条配图消息',
      quote: { messageId: quoteAId },
    }));
    expect(byId('botGroup.cancelReply')).not.toBeNull();
    expect(byId('botGroup.quote')?.textContent).toContain('引用目标 B');

    await remount();
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();
    await render(hosted, 'ready', undefined, 'mac-1', 'g-quote-upload-race');
    await act(async () => { await Promise.resolve(); });
    expect(byId('botGroup.cancelReply')).not.toBeNull();
    expect(byId('botGroup.quote')?.textContent).toContain('引用目标 B');
  });

  it('merges a reply quote selected before disk-only draft hydration finishes without losing saved text or title', async () => {
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const originalId = '88888888-8888-4888-8888-888888888888';
    const hosted = group({
      id: 'g-reply-before-hydrate',
      serverBacked: true,
      openPlan: null,
      messages: [
        message(originalId, 1, { authorName: '咪咪', authorBotId: 'mimi', content: '水合前被引用消息' }),
      ],
    });

    await render(hosted, 'ready', undefined, 'mac-1', 'g-reply-before-hydrate');
    await typeDraft('磁盘已保存正文');
    await remount();
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();

    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    const realGetItem = vi.mocked(AsyncStorage.getItem).getMockImplementation()!;
    vi.mocked(AsyncStorage.getItem).mockImplementation(async (key: string) => {
      if (key.includes('g-reply-before-hydrate')) await readGate;
      return h.storage.get(key) ?? null;
    });
    onTestFinished(() => { vi.mocked(AsyncStorage.getItem).mockImplementation(realGetItem); });

    await render(hosted, 'ready', undefined, 'mac-1', 'g-reply-before-hydrate');
    await openTopicMenu(originalId);
    await click(`botGroup.thread.context.${originalId}.action.quote`);

    await act(async () => {
      releaseRead();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(h.row.value).toBe('@咪咪 磁盘已保存正文');
    expect(byId('botGroup.cancelReply')).not.toBeNull();
    expect(byId('botGroup.quote')?.textContent).toContain('水合前被引用消息');

    await remount();
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();
    vi.mocked(AsyncStorage.getItem).mockImplementation(realGetItem);
    await render(hosted, 'ready', undefined, 'mac-1', 'g-reply-before-hydrate');
    await act(async () => { await Promise.resolve(); });
    expect(h.row.value).toBe('@咪咪 磁盘已保存正文');
    expect(byId('botGroup.quote')?.textContent).toContain('水合前被引用消息');
  });

  it('recovers a pending submission after process termination while waiting for uploads, and clears it if discarded', async () => {
    const originalId = '99999999-9999-4999-8999-999999999999';
    const hosted = group({
      id: 'g-durable-pending',
      serverBacked: true,
      supportsAttachments: true,
      openPlan: null,
      messages: [
        message(originalId, 1, { authorName: '咪咪', authorBotId: 'mimi', content: '断电恢复引用' }),
      ],
    });

    h.local.wait.mockImplementationOnce(() => new Promise(() => {}));
    await render(hosted, 'ready', undefined, 'mac-1', 'g-durable-pending');
    await openTopicMenu(originalId);
    await click(`botGroup.thread.context.${originalId}.action.quote`);
    await typeDraft('@咪咪 等待上传期间断电保护');
    await click('botGroup.composer.send');
    expect(h.row.value).toBe('');
    expect(h.chat.act).not.toHaveBeenCalled();

    await flushBotGroupDraftWrites();
    await act(async () => { root.unmount(); });
    resetBotGroupDraftStoreForTest();
    node = document.createElement('div');
    root = createRoot(node);

    await render(hosted, 'ready', undefined, 'mac-1', 'g-durable-pending');
    await act(async () => { await Promise.resolve(); });
    expect(h.row.value).toBe('@咪咪 等待上传期间断电保护');
    expect(byId('botGroup.cancelReply')).not.toBeNull();
    expect(byId('botGroup.quote')?.textContent).toContain('断电恢复引用');

    let settleDiscard!: (result: { failedCount: number; abandoned: boolean }) => void;
    h.local.wait.mockImplementationOnce(() => new Promise((resolve) => { settleDiscard = resolve; }));
    await click('botGroup.composer.send');
    await act(async () => { settleDiscard({ failedCount: 0, abandoned: true }); });
    await flushBotGroupDraftWrites();
    await remount();
    resetBotGroupDraftStoreForTest();

    await render(hosted, 'ready', undefined, 'mac-1', 'g-durable-pending');
    await act(async () => { await Promise.resolve(); });
    expect(h.row.value).toBe('');
    expect(byId('botGroup.cancelReply')).toBeNull();
  });

  it('preserves an unaccepted pending submission alongside a newer next draft across restarts and surfaces it after the newer draft is sent', async () => {
    const quoteAId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const hosted = group({
      id: 'g-pending-plus-next',
      serverBacked: true,
      supportsAttachments: true,
      openPlan: null,
      messages: [
        message(quoteAId, 1, { authorName: '咪咪', authorBotId: 'mimi', content: 'A 的引用原文' }),
      ],
    });

    h.local.wait.mockImplementationOnce(() => new Promise(() => {}));
    await render(hosted, 'ready', undefined, 'mac-1', 'g-pending-plus-next');
    await openTopicMenu(quoteAId);
    await click(`botGroup.thread.context.${quoteAId}.action.quote`);
    await typeDraft('@咪咪 提交 A 等待上传');
    await click('botGroup.composer.send');
    expect(h.row.value).toBe('');
    expect(h.chat.act).not.toHaveBeenCalled();

    await typeDraft('下一条草稿 B');
    await flushBotGroupDraftWrites();
    await act(async () => { root.unmount(); });
    resetBotGroupDraftStoreForTest();
    node = document.createElement('div');
    root = createRoot(node);

    await render(hosted, 'ready', undefined, 'mac-1', 'g-pending-plus-next');
    await act(async () => { await Promise.resolve(); });
    expect(h.row.value).toBe('下一条草稿 B');

    await flushBotGroupDraftWrites();
    await remount();
    resetBotGroupDraftStoreForTest();
    await render(hosted, 'ready', undefined, 'mac-1', 'g-pending-plus-next');
    await act(async () => { await Promise.resolve(); });
    expect(h.row.value).toBe('下一条草稿 B');

    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({
      text: '下一条草稿 B',
    }));
    expect(h.row.value).toBe('@咪咪 提交 A 等待上传');
    expect(byId('botGroup.cancelReply')).not.toBeNull();
    expect(byId('botGroup.quote')?.textContent).toContain('A 的引用原文');
  });

  it('preserves untouched disk-only topic body and selection quotes when only the title is edited before hydration completes', async () => {
    h.chat.server = true;
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const topicGroup = group({
      id: 'g-title-before-hydrate',
      serverBacked: true,
      chatMode: 'topic',
      topicPostPermission: 'all',
      supportsTopicMode: true,
      openPlan: null,
      messages: [],
    });

    saveBotGroupComposerDraft(
      { deviceId: '', groupId: 'g-title-before-hydrate', topicId: '' },
      {
        title: '旧话题标题',
        text: '磁盘已有正文内容',
        selectionQuotes: [{ authorName: '咪咪', text: '磁盘已选片段' }],
      },
      { immediate: true },
    );
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();

    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    const realGetItem = vi.mocked(AsyncStorage.getItem).getMockImplementation()!;
    vi.mocked(AsyncStorage.getItem).mockImplementation(async (key: string) => {
      if (key.includes('g-title-before-hydrate')) await readGate;
      return h.storage.get(key) ?? null;
    });
    onTestFinished(() => { vi.mocked(AsyncStorage.getItem).mockImplementation(realGetItem); });

    await render(topicGroup, 'ready', undefined, '', 'g-title-before-hydrate');
    await click('botGroup.composer.newTopic');
    await act(async () => {
      h.inputs['botGroup.composer.titleInput'].onChangeText('水合前改的新标题');
    });

    await act(async () => {
      releaseRead();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(h.inputs['botGroup.composer.titleInput'].value).toBe('水合前改的新标题');
    expect(h.row.value).toBe('磁盘已有正文内容');
    expect(all('botGroup.composer.selectionQuote').map(item => item.textContent)).toEqual(['咪咪: 磁盘已选片段']);

    await remount();
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();
    vi.mocked(AsyncStorage.getItem).mockImplementation(realGetItem);
    await render(topicGroup, 'ready', undefined, '', 'g-title-before-hydrate');
    await act(async () => { await Promise.resolve(); });
    expect(h.inputs['botGroup.composer.titleInput'].value).toBe('水合前改的新标题');
    expect(h.row.value).toBe('磁盘已有正文内容');
    expect(all('botGroup.composer.selectionQuote').map(item => item.textContent)).toEqual(['咪咪: 磁盘已选片段']);
  });

  it('replays a pre-hydration human reply switch (null authorBotId) to strip a previously auto-added bot mention', async () => {
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const botMsgId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const humanMsgId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const hosted = group({
      id: 'g-null-author-before-hydrate',
      serverBacked: true,
      openPlan: null,
      messages: [
        message(botMsgId, 1, { authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '机器人消息' }),
        message(humanMsgId, 2, { authorKind: 'user', authorBotId: null, authorName: '队友', isSelf: false, content: '人类消息' }),
      ],
    });

    await render(hosted, 'ready', undefined, 'mac-1', 'g-null-author-before-hydrate');
    await openTopicMenu(botMsgId);
    await click(`botGroup.thread.context.${botMsgId}.action.quote`);
    expect(h.row.value).toBe('@咪咪 ');
    await typeDraft('@咪咪 请看下这段');

    await remount();
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();

    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    const realGetItem = vi.mocked(AsyncStorage.getItem).getMockImplementation()!;
    vi.mocked(AsyncStorage.getItem).mockImplementation(async (key: string) => {
      if (key.includes('g-null-author-before-hydrate')) await readGate;
      return h.storage.get(key) ?? null;
    });
    onTestFinished(() => { vi.mocked(AsyncStorage.getItem).mockImplementation(realGetItem); });

    await render(hosted, 'ready', undefined, 'mac-1', 'g-null-author-before-hydrate');
    await openTopicMenu(humanMsgId);
    await click(`botGroup.thread.context.${humanMsgId}.action.quote`);

    await act(async () => {
      releaseRead();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(h.row.value).toBe('请看下这段');
    expect(byId('botGroup.quote')?.textContent).toContain('人类消息');

    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({
      text: '请看下这段',
      mentions: { all: false, botIds: [] },
      quote: { messageId: humanMsgId },
    }));
  });

  it('defers avatar mentions triggered before disk-only draft hydration completes so saved body and tracked mentions are preserved', async () => {
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const msgId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const hosted = group({
      id: 'g-avatar-before-hydrate',
      serverBacked: true,
      openPlan: null,
      messages: [
        message(msgId, 1, { authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '成员消息' }),
      ],
    });

    saveBotGroupComposerDraft(
      { deviceId: 'mac-1', groupId: 'g-avatar-before-hydrate', topicId: '' },
      {
        text: '@阿布 磁盘原有正文',
        trackedMentions: [{ botId: 'abu', label: '阿布', start: 0 }],
      },
      { immediate: true },
    );
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();

    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    const realGetItem = vi.mocked(AsyncStorage.getItem).getMockImplementation()!;
    vi.mocked(AsyncStorage.getItem).mockImplementation(async (key: string) => {
      if (key.includes('g-avatar-before-hydrate')) await readGate;
      return h.storage.get(key) ?? null;
    });
    onTestFinished(() => { vi.mocked(AsyncStorage.getItem).mockImplementation(realGetItem); });

    await render(hosted, 'ready', undefined, 'mac-1', 'g-avatar-before-hydrate');
    await act(async () => { holdAvatar('mimi'); });

    await act(async () => {
      releaseRead();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(h.row.value).toBe('@阿布 磁盘原有正文 @咪咪 ');

    await remount();
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();
    vi.mocked(AsyncStorage.getItem).mockImplementation(realGetItem);
    await render(hosted, 'ready', undefined, 'mac-1', 'g-avatar-before-hydrate');
    await act(async () => { await Promise.resolve(); });
    expect(h.row.value).toBe('@阿布 磁盘原有正文 @咪咪 ');
  });

  it('preserves a failed submission in recovered drafts when a newer draft blocks direct rollback after unmount', async () => {
    const hosted = group({
      id: 'g-fail-blocked-by-next',
      serverBacked: true,
      openPlan: null,
      messages: [],
    });

    let rejectA!: (error: Error) => void;
    h.chat.act.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectA = reject; }));

    await render(hosted, 'ready', undefined, 'mac-1', 'g-fail-blocked-by-next');
    await typeDraft('提交 A 稍后失败');
    await click('botGroup.composer.send');
    expect(h.row.value).toBe('');

    await typeDraft('新草稿 B 阻止直接回滚');
    await remount();

    await act(async () => { rejectA(new Error('NETWORK_ERROR')); });
    await flushBotGroupDraftWrites();

    await render(hosted, 'ready', undefined, 'mac-1', 'g-fail-blocked-by-next');
    expect(h.row.value).toBe('新草稿 B 阻止直接回滚');

    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({
      text: '新草稿 B 阻止直接回滚',
    }));
    expect(h.row.value).toBe('提交 A 稍后失败');
  });

  it('retains multiple concurrent in-flight submissions across remounts so process termination recovers both', async () => {
    const hosted = group({
      id: 'g-multi-inflight',
      serverBacked: true,
      openPlan: null,
      messages: [],
    });

    h.chat.act.mockImplementationOnce(() => new Promise<void>(() => {}));
    await render(hosted, 'ready', undefined, 'mac-1', 'g-multi-inflight');
    await typeDraft('并发在途 A');
    await click('botGroup.composer.send');
    expect(h.row.value).toBe('');

    await remount();
    h.chat.act.mockImplementationOnce(() => new Promise<void>(() => {}));
    await render(hosted, 'ready', undefined, 'mac-1', 'g-multi-inflight');
    await typeDraft('并发在途 B');
    await click('botGroup.composer.send');
    expect(h.row.value).toBe('');

    await flushBotGroupDraftWrites();
    await act(async () => { root.unmount(); });
    resetBotGroupDraftStoreForTest();
    node = document.createElement('div');
    root = createRoot(node);

    await render(hosted, 'ready', undefined, 'mac-1', 'g-multi-inflight');
    await act(async () => { await Promise.resolve(); });
    expect(h.row.value).toBe('并发在途 A');

    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({
      text: '并发在途 A',
    }));
    expect(h.row.value).toBe('并发在途 B');
  });

  it('persists and reuses the original send clientId across cold-start recovery until the user edits the content', async () => {
    const hosted = group({
      id: 'g-idempotent-recover',
      serverBacked: true,
      openPlan: null,
      messages: [],
    });

    h.chat.act.mockImplementationOnce(() => new Promise<void>(() => {}));
    await render(hosted, 'ready', undefined, 'mac-1', 'g-idempotent-recover');
    await typeDraft('幂等保护消息');
    await click('botGroup.composer.send');
    const firstClientId = (h.chat.act.mock.calls.at(-1)?.[1] as { clientId?: string } | undefined)?.clientId;
    expect(typeof firstClientId).toBe('string');
    expect(firstClientId).toBeTruthy();

    await flushBotGroupDraftWrites();
    await act(async () => { root.unmount(); });
    resetBotGroupDraftStoreForTest();
    node = document.createElement('div');
    root = createRoot(node);

    await render(hosted, 'ready', undefined, 'mac-1', 'g-idempotent-recover');
    await act(async () => { await Promise.resolve(); });
    expect(h.row.value).toBe('幂等保护消息');

    h.chat.act.mockImplementationOnce(() => new Promise<void>(() => {}));
    await click('botGroup.composer.send');
    const retryClientId = (h.chat.act.mock.calls.at(-1)?.[1] as { clientId?: string } | undefined)?.clientId;
    expect(retryClientId).toBe(firstClientId);

    await flushBotGroupDraftWrites();
    await act(async () => { root.unmount(); });
    resetBotGroupDraftStoreForTest();
    node = document.createElement('div');
    root = createRoot(node);

    await render(hosted, 'ready', undefined, 'mac-1', 'g-idempotent-recover');
    await act(async () => { await Promise.resolve(); });
    await typeDraft('幂等保护消息（已改写）');
    await click('botGroup.composer.send');
    const editedClientId = (h.chat.act.mock.calls.at(-1)?.[1] as { clientId?: string } | undefined)?.clientId;
    expect(editedClientId).toBeTruthy();
    expect(editedClientId).not.toBe(firstClientId);
  });

  it('gates attachment-only submission until disk-only draft hydration completes so saved body, title, and quotes are preserved', async () => {
    h.chat.server = true;
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const topicGroup = group({
      id: 'g-send-before-hydrate',
      serverBacked: true,
      supportsAttachments: true,
      chatMode: 'topic',
      topicPostPermission: 'all',
      supportsTopicMode: true,
      openPlan: null,
      messages: [],
    });

    saveBotGroupComposerDraft(
      { deviceId: '', groupId: 'g-send-before-hydrate', topicId: '' },
      {
        title: '磁盘待发标题',
        text: '磁盘待发正文',
        selectionQuotes: [{ authorName: '咪咪', text: '磁盘选段' }],
      },
      { immediate: true },
    );
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();

    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    const realGetItem = vi.mocked(AsyncStorage.getItem).getMockImplementation()!;
    vi.mocked(AsyncStorage.getItem).mockImplementation(async (key: string) => {
      if (key.includes('g-send-before-hydrate')) await readGate;
      return h.storage.get(key) ?? null;
    });
    onTestFinished(() => { vi.mocked(AsyncStorage.getItem).mockImplementation(realGetItem); });

    await render(topicGroup, 'ready', undefined, '', 'g-send-before-hydrate');
    await click('botGroup.composer.newTopic');
    const photo = {
      id: 'att-pre-hydrate',
      name: 'photo.jpg',
      path: 'cindy-peer-attach://att-pre-hydrate',
      ext: '.jpg',
      size: 10,
      category: 'image' as const,
      mimeType: 'image/jpeg',
      url: 'cindy-peer-attach://att-pre-hydrate',
    };
    await act(async () => {
      h.local.setPending([]);
      h.local.options.onUploaded(
        photo,
        { kind: 'image', uri: 'file:///tmp/photo.jpg', name: photo.name, size: 10 },
        'l-pre',
      );
    });

    await click('botGroup.composer.send');
    expect(h.chat.act).not.toHaveBeenCalled();

    await act(async () => {
      releaseRead();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(h.inputs['botGroup.composer.titleInput'].value).toBe('磁盘待发标题');
    expect(h.row.value).toBe('磁盘待发正文');
    expect(all('botGroup.composer.selectionQuote').map(item => item.textContent)).toEqual(['咪咪: 磁盘选段']);

    await click('botGroup.composer.send');
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({
      title: '磁盘待发标题',
      text: expect.stringContaining('磁盘待发正文'),
      attachments: [photo],
    }));
  });

  it('keeps an in-flight send clientId out of the next editable draft so an identical follow-up message gets a fresh clientId', async () => {
    const hosted = group({
      id: 'g-identical-followup',
      serverBacked: true,
      openPlan: null,
      messages: [],
    });

    let resolveFirst!: () => void;
    h.chat.act.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveFirst = resolve; }));

    await render(hosted, 'ready', undefined, 'mac-1', 'g-identical-followup');
    await typeDraft('收到');
    await click('botGroup.composer.send');
    const firstClientId = (h.chat.act.mock.calls.at(-1)?.[1] as { clientId?: string } | undefined)?.clientId;
    expect(firstClientId).toBeTruthy();

    await typeDraft('收到');
    await remount();
    await render(hosted, 'ready', undefined, 'mac-1', 'g-identical-followup');
    expect(h.row.value).toBe('收到');

    await act(async () => { resolveFirst(); });
    await click('botGroup.composer.send');
    const secondClientId = (h.chat.act.mock.calls.at(-1)?.[1] as { clientId?: string } | undefined)?.clientId;
    expect(secondClientId).toBeTruthy();
    expect(secondClientId).not.toBe(firstClientId);
  });

  it('does not leak a failed quoted submission reply quote into a newer unquoted draft', async () => {
    const quoteAId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const hosted = group({
      id: 'g-quote-no-leak',
      serverBacked: true,
      openPlan: null,
      messages: [
        message(quoteAId, 1, { authorName: '咪咪', authorBotId: 'mimi', content: 'A 的旧引用目标' }),
      ],
    });

    let rejectA!: (error: Error) => void;
    h.chat.act.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectA = reject; }));

    await render(hosted, 'ready', undefined, 'mac-1', 'g-quote-no-leak');
    await openTopicMenu(quoteAId);
    await click(`botGroup.thread.context.${quoteAId}.action.quote`);
    await typeDraft('@咪咪 带引用的 A');
    await click('botGroup.composer.send');

    await remount();
    await render(hosted, 'ready', undefined, 'mac-1', 'g-quote-no-leak');
    await typeDraft('不带引用的新草稿 B');
    expect(byId('botGroup.cancelReply')).toBeNull();

    await act(async () => { rejectA(new Error('NETWORK_ERROR')); });
    await flushBotGroupDraftWrites();
    await remount();
    await render(hosted, 'ready', undefined, 'mac-1', 'g-quote-no-leak');
    expect(h.row.value).toBe('不带引用的新草稿 B');
    expect(byId('botGroup.cancelReply')).toBeNull();

    await click('botGroup.composer.send');
    const sentPayload = h.chat.act.mock.calls.at(-1)?.[1] as { text?: string; quote?: unknown } | undefined;
    expect(sentPayload?.text).toBe('不带引用的新草稿 B');
    expect(sentPayload?.quote).toBeUndefined();

    expect(h.row.value).toBe('@咪咪 带引用的 A');
    expect(byId('botGroup.cancelReply')).not.toBeNull();
    expect(byId('botGroup.quote')?.textContent).toContain('A 的旧引用目标');
  });

  it('holds uploaded attachments before awaiting pending submission attempt persistence so leaving during persistence does not discard them', async () => {
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const hosted = group({
      id: 'g-hold-before-persist',
      serverBacked: true,
      supportsAttachments: true,
      openPlan: null,
      messages: [],
    });

    await render(hosted, 'ready', undefined, 'mac-1', 'g-hold-before-persist');
    const photo = {
      id: 'att-hold-persist',
      name: 'photo.jpg',
      path: 'cindy-peer-attach://att-hold-persist',
      ext: '.jpg',
      size: 10,
      category: 'image' as const,
      mimeType: 'image/jpeg',
      url: 'cindy-peer-attach://att-hold-persist',
    };
    await act(async () => {
      h.local.setPending([]);
      h.local.options.onUploaded(
        photo,
        { kind: 'image', uri: 'file:///tmp/photo.jpg', name: photo.name, size: 10 },
        'l-hold',
      );
    });
    await typeDraft('配图消息');

    let releaseAttemptPersist!: () => void;
    const attemptPersistGate = new Promise<void>((resolve) => { releaseAttemptPersist = resolve; });
    const realSetItem = vi.mocked(AsyncStorage.setItem).getMockImplementation()!;
    vi.mocked(AsyncStorage.setItem).mockImplementation(async (key: string, value: string) => {
      if (key.includes('g-hold-before-persist') && value.includes('sendAttempt')) {
        await attemptPersistGate;
      }
      h.storage.set(key, value);
    });
    onTestFinished(() => {
      releaseAttemptPersist?.();
      vi.mocked(AsyncStorage.setItem).mockImplementation(realSetItem);
    });

    const sendButton = byId('botGroup.composer.send')!;
    act(() => { sendButton.click(); });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.chat.act).not.toHaveBeenCalled();

    await remount();
    expect(h.discarded).toEqual([]);

    await act(async () => {
      releaseAttemptPersist();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({
      text: '配图消息',
      attachments: [photo],
    }));
    expect(h.discarded).toEqual([]);
  });

  it('retains pre-hydration selection quote and avatar mention edits even when the composer unmounts before disk hydration finishes', async () => {
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const msgId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const msgContent = '这里有一段未水合选段需要引用';
    const hosted = group({
      id: 'g-prehydrate-unmount',
      serverBacked: true,
      openPlan: null,
      messages: [
        message(msgId, 1, { authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: msgContent }),
      ],
    });

    saveBotGroupComposerDraft(
      { deviceId: 'mac-1', groupId: 'g-prehydrate-unmount', topicId: '' },
      { text: '磁盘原有正文' },
      { immediate: true },
    );
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();

    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    const realGetItem = vi.mocked(AsyncStorage.getItem).getMockImplementation()!;
    vi.mocked(AsyncStorage.getItem).mockImplementation(async (key: string) => {
      if (key.includes('g-prehydrate-unmount')) await readGate;
      return h.storage.get(key) ?? null;
    });
    onTestFinished(() => {
      releaseRead?.();
      vi.mocked(AsyncStorage.getItem).mockImplementation(realGetItem);
    });

    await render(hosted, 'ready', undefined, 'mac-1', 'g-prehydrate-unmount');
    h.menuText = null;
    await openTopicMenu(msgId);
    await click(`botGroup.thread.context.${msgId}.action.selectText`);
    const fragment = '未水合选段';
    const start = msgContent.indexOf(fragment);
    await act(async () => {
      h.menuText.onTextLayout({ nativeEvent: { lines: [msgContent] } });
      h.menuText.onMenuAction({ nativeEvent: { target: 1, start, end: start + fragment.length } });
    });
    await act(async () => { holdAvatar('mimi'); });

    await remount();

    await act(async () => {
      releaseRead();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();
    vi.mocked(AsyncStorage.getItem).mockImplementation(realGetItem);

    await render(hosted, 'ready', undefined, 'mac-1', 'g-prehydrate-unmount');
    await act(async () => { await Promise.resolve(); });
    expect(h.row.value).toBe('磁盘原有正文 @咪咪 ');
    expect(all('botGroup.composer.selectionQuote').map(item => item.textContent)).toEqual(['咪咪: 未水合选段']);
  });

  it('restores a cached draft when store hydration finishes between composer render and its hydration effect', async () => {
    h.chat.server = true;
    const { useLayoutEffect } = await import('react');
    const topicGroup = group({
      id: 'g-hydrate-race',
      serverBacked: true,
      chatMode: 'topic',
      topicPostPermission: 'all',
      supportsTopicMode: true,
      openPlan: null,
      messages: [message('m1', 1, { authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '你好' })],
    });
    const scope = { deviceId: '', groupId: 'g-hydrate-race', topicId: '' };

    const HydrateBeforePassiveEffect = () => {
      useLayoutEffect(() => {
        expect(isBotGroupDraftHydrated(scope)).toBe(false);
        saveBotGroupComposerDraft(
          scope,
          {
            text: '已保存正文',
            title: '已保存标题',
            selectionQuotes: [{ authorName: '咪咪', text: '选段引用' }],
          },
          { immediate: true },
        );
        expect(isBotGroupDraftHydrated(scope)).toBe(true);
      }, []);
      return null;
    };

    h.chat = {
      pending: [],
      ...h.chat,
      state: { kind: 'ready', group: topicGroup },
    };
    const screen = el(BotGroupChatScreen, {
      drawerCoveringChat: false,
      deviceId: '',
      deviceName: '',
      groupId: 'g-hydrate-race',
      sessionEntry: h.sessionEntry,
    });
    await act(async () => {
      root.render(el(testThemeContext.Provider, { value: h.themeMode }, screen, el(HydrateBeforePassiveEffect)));
    });
    await flushBotGroupDraftWrites();

    expect(h.row?.value).toBe('已保存正文');
    expect(h.inputs['botGroup.composer.titleInput']?.value).toBe('已保存标题');
    expect(all('botGroup.composer.selectionQuote').map(item => item.textContent)).toEqual(['咪咪: 选段引用']);
  });

  it('applies queued pre-hydration avatar mention transforms to the composer even when text is typed before hydration finishes', async () => {
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const hosted = group({
      id: 'g-queued-text-edit',
      serverBacked: true,
      openPlan: null,
      messages: [message('m1', 1, { authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '你好' })],
    });
    const scope = { deviceId: 'mac-1', groupId: 'g-queued-text-edit', topicId: '' };

    saveBotGroupComposerDraft(scope, { text: '磁盘原文' }, { immediate: true });
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();

    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    const realGetItem = vi.mocked(AsyncStorage.getItem).getMockImplementation()!;
    vi.mocked(AsyncStorage.getItem).mockImplementation(async (key: string) => {
      if (key.includes('g-queued-text-edit')) await readGate;
      return h.storage.get(key) ?? null;
    });
    onTestFinished(() => {
      releaseRead?.();
      vi.mocked(AsyncStorage.getItem).mockImplementation(realGetItem);
    });

    await render(hosted, 'ready', undefined, 'mac-1', 'g-queued-text-edit');

    await act(async () => { holdAvatar('mimi'); });
    await act(async () => { h.row.onChangeText('手动输入'); });

    await act(async () => {
      releaseRead();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(h.row.value).toBe('手动输入 @咪咪 ');

    await remount();
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();
    vi.mocked(AsyncStorage.getItem).mockImplementation(realGetItem);

    await render(hosted, 'ready', undefined, 'mac-1', 'g-queued-text-edit');
    await act(async () => { await Promise.resolve(); });
    expect(h.row.value).toBe('手动输入 @咪咪 ');
  });

  it('keeps composer unhydrated on transient disk read failure so title edits and incoming shares do not overwrite unread disk draft', async () => {
    h.chat.server = true;
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const topicGroup = group({
      id: 'g-read-error-guard',
      serverBacked: true,
      chatMode: 'topic',
      topicPostPermission: 'all',
      supportsTopicMode: true,
      openPlan: null,
      messages: [message('m1', 1, { authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '你好' })],
    });
    const scope = { deviceId: '', groupId: 'g-read-error-guard', topicId: '' };

    saveBotGroupComposerDraft(
      scope,
      {
        text: '未读磁盘正文',
        title: '未读磁盘标题',
        selectionQuotes: [{ authorName: '咪咪', text: '未读选段' }],
      },
      { immediate: true },
    );
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const realGetItem = vi.mocked(AsyncStorage.getItem).getMockImplementation()!;
    let failRead = true;
    vi.mocked(AsyncStorage.getItem).mockImplementation(async (key: string) => {
      if (failRead && key.includes('g-read-error-guard')) {
        throw new Error('transient disk read error');
      }
      return h.storage.get(key) ?? null;
    });
    onTestFinished(() => {
      warnSpy.mockRestore();
      vi.mocked(AsyncStorage.getItem).mockImplementation(realGetItem);
      __resetIncomingShareForTest();
    });

    await render(topicGroup, 'ready', undefined, '', 'g-read-error-guard');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(isBotGroupDraftHydrated(scope)).toBe(false);

    const ack = vi.fn();
    const batch = stageIncomingShareBatch([{ value: '系统分享追加内容', shareType: 'text' } as any], ack, 'share-read-error-1')!;
    selectIncomingShareDestination(batch.id, incomingShareGroupDestination('', 'g-read-error-guard'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ack).not.toHaveBeenCalled();

    await click('botGroup.composer.newTopic');
    await act(async () => {
      h.inputs['botGroup.composer.titleInput'].onChangeText('临时新标题');
    });
    await flushBotGroupDraftWrites();
    expect(isBotGroupDraftHydrated(scope)).toBe(false);
    expect(ack).not.toHaveBeenCalled();
    expect(h.row.value).toBe('');

    const diskRawWhileFailing = [...h.storage.entries()].find(([k]) => k.includes('g-read-error-guard'))?.[1];
    expect(diskRawWhileFailing).toContain('未读磁盘正文');
    expect(diskRawWhileFailing).toContain('未读选段');

    failRead = false;
    await act(async () => {
      h.inputs['botGroup.composer.titleInput'].onChangeText('恢复后标题');
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(isBotGroupDraftHydrated(scope)).toBe(true);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(h.row.value).toBe('未读磁盘正文\n\n系统分享追加内容');
    expect(h.inputs['botGroup.composer.titleInput'].value).toBe('恢复后标题');
    expect(all('botGroup.composer.selectionQuote').map(item => item.textContent)).toEqual(['咪咪: 未读选段']);
  });

  it('cancels send and restores composer draft when persisting sendAttempt fails before transport', async () => {
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const hosted = group({
      id: 'g-attempt-persist-fail',
      serverBacked: true,
      openPlan: null,
      messages: [message('m1', 1, { authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '你好' })],
    });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const realSetItem = vi.mocked(AsyncStorage.setItem).getMockImplementation()!;
    let failAttemptWrite = true;
    vi.mocked(AsyncStorage.setItem).mockImplementation(async (key: string, value: string) => {
      if (failAttemptWrite && key.includes('g-attempt-persist-fail') && value.includes('"sendAttempt"')) {
        throw new Error('disk full');
      }
      h.storage.set(key, value);
    });
    onTestFinished(() => {
      warnSpy.mockRestore();
      vi.mocked(AsyncStorage.setItem).mockImplementation(realSetItem);
    });

    await render(hosted, 'ready', undefined, 'mac-1', 'g-attempt-persist-fail');
    await act(async () => {
      h.row.onChangeText('关键幂等消息');
    });

    await click('botGroup.composer.send');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(h.chat.act).not.toHaveBeenCalledWith('send', expect.anything());
    expect(h.row.value).toBe('关键幂等消息');

    failAttemptWrite = false;
    await click('botGroup.composer.send');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(h.chat.act).toHaveBeenCalledTimes(1);
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({
      text: '关键幂等消息',
    }));
  });

  it('applies a promoted failed submission even when the reopened composer was dirtied and cleared back to empty', async () => {
    const hosted = group({
      id: 'g-dirty-empty-promotion',
      serverBacked: true,
      openPlan: null,
      messages: [message('m1', 1, { authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '你好' })],
    });
    let rejectSendA!: (error: Error) => void;
    h.chat.act = vi.fn(() => new Promise<never>((_, reject) => { rejectSendA = reject; }));

    await render(hosted, 'ready', undefined, 'mac-1', 'g-dirty-empty-promotion');
    await act(async () => {
      h.row.onChangeText('待恢复提交 A');
    });
    await click('botGroup.composer.send');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await remount();
    await render(hosted, 'ready', undefined, 'mac-1', 'g-dirty-empty-promotion');
    await act(async () => {
      h.row.onChangeText('临时输入');
    });
    await act(async () => {
      h.row.onChangeText('');
    });
    await flushBotGroupDraftWrites();
    expect(h.row.value).toBe('');

    await act(async () => {
      rejectSendA(new Error('network timeout'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(h.row.value).toBe('待恢复提交 A');

    await remount();
    await flushBotGroupDraftWrites();
    await render(hosted, 'ready', undefined, 'mac-1', 'g-dirty-empty-promotion');
    await act(async () => { await Promise.resolve(); });
    expect(h.row.value).toBe('待恢复提交 A');
  });

  it('preserves the recovered sendAttempt clientId in the initial pending submission snapshot before the attach barrier finishes', async () => {
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const hosted = group({
      id: 'g-preserve-prior-attempt',
      serverBacked: true,
      openPlan: null,
      messages: [message('m1', 1, { authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '你好' })],
    });
    const scope = { deviceId: 'mac-1', groupId: 'g-preserve-prior-attempt', topicId: '' };

    saveBotGroupComposerDraft(
      scope,
      {
        text: '已接受待重发消息',
        sendAttempt: {
          text: '已接受待重发消息',
          division: false,
          attachmentIds: [],
          clientId: 'cid-original-accepted',
        },
      },
      { immediate: true },
    );
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();

    let releaseSecondWrite!: () => void;
    const secondWriteGate = new Promise<void>((resolve) => { releaseSecondWrite = resolve; });
    const realSetItem = vi.mocked(AsyncStorage.setItem).getMockImplementation()!;
    let pendingWriteCount = 0;
    vi.mocked(AsyncStorage.setItem).mockImplementation(async (key: string, value: string) => {
      if (key.includes('g-preserve-prior-attempt') && value.includes('"pendingSubmissions"')) {
        pendingWriteCount += 1;
        if (pendingWriteCount === 2) {
          await secondWriteGate;
        }
      }
      h.storage.set(key, value);
    });
    onTestFinished(() => {
      releaseSecondWrite?.();
      vi.mocked(AsyncStorage.setItem).mockImplementation(realSetItem);
    });

    await render(hosted, 'ready', undefined, 'mac-1', 'g-preserve-prior-attempt');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.row.value).toBe('已接受待重发消息');

    await click('botGroup.composer.send');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(pendingWriteCount).toBeGreaterThanOrEqual(1);

    resetBotGroupDraftStoreForTest();
    const recovered = await readBotGroupDraft(scope);
    expect(recovered).toMatchObject({
      text: '已接受待重发消息',
      sendAttempt: { clientId: 'cid-original-accepted' },
    });

    releaseSecondWrite();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  });

  it('preserves a failed submission in recovered drafts when the reopened composer holds an attachment and restores it after the attachment-only send completes', async () => {
    const hosted = group({
      id: 'g-attachment-blocks-recovery',
      serverBacked: true,
      supportsAttachments: true,
      openPlan: null,
      messages: [message('m1', 1, { authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '你好' })],
    });
    let rejectSendA!: (error: Error) => void;
    let sendCall = 0;
    h.chat.act = vi.fn(() => {
      sendCall += 1;
      if (sendCall === 1) {
        return new Promise<never>((_, reject) => { rejectSendA = reject; });
      }
      return Promise.resolve({ effects: [] });
    });

    await render(hosted, 'ready', undefined, 'mac-1', 'g-attachment-blocks-recovery');
    await act(async () => {
      h.row.onChangeText('失败待恢复提交 A');
    });
    await click('botGroup.composer.send');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await remount();
    await render(hosted, 'ready', undefined, 'mac-1', 'g-attachment-blocks-recovery');

    const photo = {
      id: 'att-block-recovery',
      name: 'b.jpg',
      path: 'cindy-peer-attach://att-block-recovery',
      ext: '.jpg',
      size: 10,
      category: 'image' as const,
      mimeType: 'image/jpeg',
      url: 'cindy-peer-attach://att-block-recovery',
    };
    await act(async () => {
      h.local.setPending([]);
      h.local.options.onUploaded(
        photo,
        { kind: 'image', uri: 'file:///tmp/b.jpg', name: photo.name, size: 10 },
        'l-block-recovery',
      );
    });

    await act(async () => {
      rejectSendA(new Error('network failed'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(h.row.value).toBe('');

    await click('botGroup.composer.send');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(h.chat.act).toHaveBeenCalledTimes(2);
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({
      text: '',
      attachments: [photo],
    }));
    expect(h.row.value).toBe('失败待恢复提交 A');
  });

  it('surfaces a queued recovered submission immediately in the mounted composer when the user manually clears the newer draft', async () => {
    const hosted = group({
      id: 'g-manual-clear-promotes-a',
      serverBacked: true,
      openPlan: null,
      messages: [message('m1', 1, { authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '你好' })],
    });
    let rejectSendA!: (error: Error) => void;
    h.chat.act = vi.fn(() => new Promise<never>((_, reject) => { rejectSendA = reject; }));

    await render(hosted, 'ready', undefined, 'mac-1', 'g-manual-clear-promotes-a');
    await act(async () => {
      h.row.onChangeText('队列中的失败提交 A');
    });
    await click('botGroup.composer.send');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await remount();
    await render(hosted, 'ready', undefined, 'mac-1', 'g-manual-clear-promotes-a');
    await act(async () => {
      h.row.onChangeText('新草稿 B');
    });

    await act(async () => {
      rejectSendA(new Error('network timeout'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.row.value).toBe('新草稿 B');

    await act(async () => {
      h.row.onChangeText('');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.row.value).toBe('队列中的失败提交 A');
  });

  it('does not duplicate a mounted text-plus-attachment send into recoveredSubmissions after a failed attempt and successful retry', async () => {
    const hosted = group({
      id: 'g-mounted-attach-retry',
      serverBacked: true,
      supportsAttachments: true,
      openPlan: null,
      messages: [message('m1', 1, { authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '你好' })],
    });
    const scope = { deviceId: 'mac-1', groupId: 'g-mounted-attach-retry', topicId: '' };
    let sendCall = 0;
    h.chat.act = vi.fn(() => {
      sendCall += 1;
      if (sendCall === 1) return Promise.reject(new Error('temporary network error'));
      return Promise.resolve({ effects: [] });
    });

    await render(hosted, 'ready', undefined, 'mac-1', 'g-mounted-attach-retry');
    const photo = {
      id: 'att-mounted-retry',
      name: 'retry.jpg',
      path: 'cindy-peer-attach://att-mounted-retry',
      ext: '.jpg',
      size: 10,
      category: 'image' as const,
      mimeType: 'image/jpeg',
      url: 'cindy-peer-attach://att-mounted-retry',
    };
    await act(async () => {
      h.local.setPending([]);
      h.local.options.onUploaded(
        photo,
        { kind: 'image', uri: 'file:///tmp/retry.jpg', name: photo.name, size: 10 },
        'l-mounted-retry',
      );
    });
    await act(async () => {
      h.row.onChangeText('图文一起发送');
    });

    await click('botGroup.composer.send');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.row.value).toBe('图文一起发送');

    await click('botGroup.composer.send');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(h.chat.act).toHaveBeenCalledTimes(2);
    const firstClientId = (h.chat.act.mock.calls[0]?.[1] as { clientId?: string } | undefined)?.clientId;
    const secondClientId = (h.chat.act.mock.calls[1]?.[1] as { clientId?: string } | undefined)?.clientId;
    expect(firstClientId).toBeTruthy();
    expect(secondClientId).toBe(firstClientId);
    expect(h.row.value).toBe('');
    expect(readBotGroupDraftSync(scope)).toBeUndefined();
  });

  it('accepts a promoted failed submission when only the also-send-to-main checkbox was toggled in an empty thread composer', async () => {
    h.chat.server = true;
    const threadRootId = '11111111-1111-4111-8111-111111111111';
    const hosted = group({
      id: 'g-also-send-recovery',
      serverBacked: true,
      openPlan: null,
      messages: [message(threadRootId, 1, { authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '主消息' })],
    });
    let rejectSendA!: (error: Error) => void;
    h.chat.act = vi.fn(() => new Promise<never>((_, reject) => { rejectSendA = reject; }));

    await render(hosted, 'ready', threadRootId, '', 'g-also-send-recovery');
    await act(async () => {
      h.row.onChangeText('话题待恢复消息 A');
    });
    await click('botGroup.composer.send');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await remount();
    await render(hosted, 'ready', threadRootId, '', 'g-also-send-recovery');
    await act(async () => h.row.onFocus());
    await click('botGroup.thread.alsoSend');
    expect(h.row.value).toBe('');

    await act(async () => {
      rejectSendA(new Error('network timeout'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(h.row.value).toBe('话题待恢复消息 A');

    await remount();
    await flushBotGroupDraftWrites();
    await render(hosted, 'ready', threadRootId, '', 'g-also-send-recovery');
    await act(async () => { await Promise.resolve(); });
    expect(h.row.value).toBe('话题待恢复消息 A');
  });

  it('resets the persisted sendAttempt before saving when toggling alsoSendToMain so a restart does not reuse the old clientId', async () => {
    h.chat.server = true;
    const threadRootId = '22222222-2222-4222-8222-222222222222';
    const hosted = group({
      id: 'g-also-send-resets-attempt',
      serverBacked: true,
      openPlan: null,
      messages: [message(threadRootId, 1, { authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '主消息' })],
    });
    const scope = { deviceId: '', groupId: 'g-also-send-resets-attempt', topicId: threadRootId };
    saveBotGroupComposerDraft(scope, {
      text: '需要同步到主群的话题草稿',
      alsoSendToMain: false,
      sendAttempt: {
        clientId: 'cid-prior-cross-post',
        text: '需要同步到主群的话题草稿',
        division: false,
        attachmentIds: [],
      },
    }, { immediate: true });
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();

    await render(hosted, 'ready', threadRootId, '', 'g-also-send-resets-attempt');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.row.value).toBe('需要同步到主群的话题草稿');

    await act(async () => h.row.onFocus());
    await click('botGroup.thread.alsoSend');
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();
    const persistedAfterBackgroundFlush = await readBotGroupDraft(scope);
    expect(persistedAfterBackgroundFlush?.alsoSendToMain).toBe(true);
    expect(persistedAfterBackgroundFlush?.sendAttempt).toBeUndefined();

    await remount();
    resetBotGroupDraftStoreForTest();

    await render(hosted, 'ready', threadRootId, '', 'g-also-send-resets-attempt');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.row.value).toBe('需要同步到主群的话题草稿');

    h.chat.act = vi.fn().mockResolvedValue({ effects: [] });
    await click('botGroup.composer.send');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(h.chat.act).toHaveBeenCalledTimes(1);
    const payload = h.chat.act.mock.calls[0]?.[1] as { clientId?: string; alsoSendToMain?: boolean } | undefined;
    expect(payload?.alsoSendToMain).toBe(true);
    expect(payload?.clientId).toBeTruthy();
    expect(payload?.clientId).not.toBe('cid-prior-cross-post');
  });

  it('promotes a queued failed submission right after sending a quoted message without rejecting it on the stale sent quote', async () => {
    const quoteBId = '33333333-3333-4333-8333-333333333333';
    const hosted = group({
      id: 'g-quote-settle-promotes-a',
      serverBacked: true,
      openPlan: null,
      messages: [
        message(quoteBId, 1, { authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '引用目标 B' }),
      ],
    });
    let rejectSendA!: (error: Error) => void;
    let sendCall = 0;
    h.chat.act = vi.fn(() => {
      sendCall += 1;
      if (sendCall === 1) return new Promise<never>((_, reject) => { rejectSendA = reject; });
      return Promise.resolve({ effects: [] });
    });

    await render(hosted, 'ready', undefined, 'mac-1', 'g-quote-settle-promotes-a');
    await act(async () => {
      h.row.onChangeText('待恢复的失败草稿 A');
    });
    await click('botGroup.composer.send');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await remount();
    await render(hosted, 'ready', undefined, 'mac-1', 'g-quote-settle-promotes-a');
    await openTopicMenu(quoteBId);
    await click(`botGroup.thread.context.${quoteBId}.action.quote`);
    await act(async () => {
      h.row.onChangeText('带引用的新消息 B');
    });

    await act(async () => {
      rejectSendA(new Error('network timeout'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.row.value).toBe('带引用的新消息 B');

    await click('botGroup.composer.send');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(h.chat.act).toHaveBeenCalledTimes(2);
    expect(h.chat.act).toHaveBeenLastCalledWith('send', expect.objectContaining({
      text: '带引用的新消息 B',
      quote: { messageId: quoteBId },
    }));
    expect(h.row.value).toBe('待恢复的失败草稿 A');
    expect(byId('botGroup.cancelReply')).toBeNull();
  });

  it('promotes a queued failed submission immediately when manually clearing a reply quote in an otherwise empty composer', async () => {
    const humanMsgId = '44444444-4444-4444-8444-444444444444';
    const hosted = group({
      id: 'g-manual-clear-quote-promotes-a',
      serverBacked: true,
      openPlan: null,
      messages: [
        message(humanMsgId, 1, { authorKind: 'user', authorBotId: null, authorName: '我', content: '人类消息' }),
      ],
    });
    let rejectSendA!: (error: Error) => void;
    h.chat.act = vi.fn(() => new Promise<never>((_, reject) => { rejectSendA = reject; }));

    await render(hosted, 'ready', undefined, 'mac-1', 'g-manual-clear-quote-promotes-a');
    await act(async () => {
      h.row.onChangeText('待恢复失败提交 A');
    });
    await click('botGroup.composer.send');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await remount();
    await render(hosted, 'ready', undefined, 'mac-1', 'g-manual-clear-quote-promotes-a');
    await openTopicMenu(humanMsgId);
    await click(`botGroup.thread.context.${humanMsgId}.action.quote`);
    expect(h.row.value).toBe('');
    expect(byId('botGroup.cancelReply')).not.toBeNull();

    await act(async () => {
      rejectSendA(new Error('network timeout'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.row.value).toBe('');
    expect(byId('botGroup.cancelReply')).not.toBeNull();

    await click('botGroup.cancelReply');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(byId('botGroup.cancelReply')).toBeNull();
    expect(h.row.value).toBe('待恢复失败提交 A');
  });

  it('restores a plugin card draft across unmount, preserves its clientId across failure recovery, and clears it after send succeeds', async () => {
    const api = await import('@/plugins/groupPluginShare');
    const pluginId = 'c' + '9'.repeat(24);
    const pluginItem = { id: pluginId, scope: 'public', name: 'Draft Plugin Card', currentRelease: { icon: null } } as any;
    const query = vi.spyOn(api, 'groupPluginPage').mockResolvedValue({ items: [pluginItem], nextCursor: null });
    onTestFinished(() => { query.mockRestore(); });

    const hosted = group({
      id: 'g-plugin-card-draft-lifecycle',
      serverBacked: true,
      supportsPluginCards: true,
      openPlan: null,
      messages: [message('m1', 1, { authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '你好' })],
    });
    const scope = { deviceId: 'mac-1', groupId: 'g-plugin-card-draft-lifecycle', topicId: '' };

    await render(hosted, 'ready', undefined, 'mac-1', 'g-plugin-card-draft-lifecycle');
    await click('botGroup.composer.more');
    vi.useFakeTimers();
    try {
      await click('botGroup.contextSheetPluginRow');
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    } finally {
      vi.useRealTimers();
    }
    const item = [...node.querySelectorAll('button')].find(button => button.textContent === pluginItem.name);
    await act(async () => item!.click());
    expect(byId('botGroup.pluginDraft')?.textContent).toContain('Draft Plugin Card');

    await remount();
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();

    let sendAttempt = 0;
    h.chat.act = vi.fn(() => {
      sendAttempt += 1;
      if (sendAttempt === 1) return Promise.reject(new Error('network error'));
      return Promise.resolve({ effects: [] });
    });

    await render(hosted, 'ready', undefined, 'mac-1', 'g-plugin-card-draft-lifecycle');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(byId('botGroup.pluginDraft')?.textContent).toContain('Draft Plugin Card');

    await click('botGroup.composer.send');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(byId('botGroup.pluginDraft')?.textContent).toContain('Draft Plugin Card');

    await remount();
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();

    await render(hosted, 'ready', undefined, 'mac-1', 'g-plugin-card-draft-lifecycle');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(byId('botGroup.pluginDraft')?.textContent).toContain('Draft Plugin Card');

    await click('botGroup.composer.send');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(h.chat.act).toHaveBeenCalledTimes(2);
    const firstPayload = h.chat.act.mock.calls[0]?.[1] as { clientId?: string; pluginCard?: { data?: { pluginId?: string } } } | undefined;
    const secondPayload = h.chat.act.mock.calls[1]?.[1] as { clientId?: string; pluginCard?: { data?: { pluginId?: string } } } | undefined;
    expect(firstPayload?.pluginCard?.data?.pluginId).toBe(pluginId);
    expect(secondPayload?.pluginCard?.data?.pluginId).toBe(pluginId);
    expect(firstPayload?.clientId).toBeTruthy();
    expect(secondPayload?.clientId).toBe(firstPayload?.clientId);
    expect(byId('botGroup.pluginDraft')).toBeNull();
    await flushBotGroupDraftWrites();
    expect(readBotGroupDraftSync(scope)).toBeUndefined();
    resetBotGroupDraftStoreForTest();
    expect(await readBotGroupDraft(scope)).toBeUndefined();
  });

  it('guards still-mounted failed rollback when a second same-scope composer has edited a newer draft', async () => {
    const hosted = group({
      id: 'g-dual-mounted-rollback',
      serverBacked: true,
      openPlan: null,
      messages: [message('m1', 1, { authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '你好' })],
    });
    const scope = { deviceId: 'mac-1', groupId: 'g-dual-mounted-rollback', topicId: '' };
    let rejectSendA!: (error: Error) => void;
    h.chat.act = vi.fn(() => new Promise<never>((_, reject) => { rejectSendA = reject; }));

    await render(hosted, 'ready', undefined, 'mac-1', 'g-dual-mounted-rollback');
    await act(async () => {
      h.row.onChangeText('旧实例待发 A');
    });
    await click('botGroup.composer.send');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const node2 = document.createElement('div');
    const root2 = createRoot(node2);
    try {
      const screen2 = el(BotGroupChatScreen, {
        drawerCoveringChat: false,
        deviceId: 'mac-1',
        deviceName: 'Mac',
        groupId: 'g-dual-mounted-rollback',
        sessionEntry: h.sessionEntry,
      });
      await act(async () => root2.render(el(testThemeContext.Provider, { value: h.themeMode }, screen2)));
      await act(async () => {
        h.row.onChangeText('新实例草稿 B');
      });

      await act(async () => {
        rejectSendA(new Error('network error'));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      await flushBotGroupDraftWrites();
      expect(readBotGroupDraftSync(scope)?.text).toBe('新实例草稿 B');
      resetBotGroupDraftStoreForTest();
      expect((await readBotGroupDraft(scope))?.text).toBe('新实例草稿 B');

      saveBotGroupComposerDraft(scope, { text: '' }, { immediate: true });
      await flushBotGroupDraftWrites();
      expect(readBotGroupDraftSync(scope)?.text).toBe('旧实例待发 A');
    } finally {
      await act(async () => root2.unmount());
    }
  });

  it('guards unmount flush when a second same-scope composer has already sent or replaced the draft', async () => {
    const hosted = group({
      id: 'g-dual-mounted-unmount',
      serverBacked: true,
      openPlan: null,
      messages: [message('m1', 1, { authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '你好' })],
    });
    const scope = { deviceId: 'mac-1', groupId: 'g-dual-mounted-unmount', topicId: '' };

    await render(hosted, 'ready', undefined, 'mac-1', 'g-dual-mounted-unmount');
    await act(async () => {
      h.row.onChangeText('旧实例旧草稿 A');
    });

    const node2 = document.createElement('div');
    const root2 = createRoot(node2);
    try {
      h.chat.act = vi.fn().mockResolvedValue({ effects: [] });
      const screen2 = el(BotGroupChatScreen, {
        drawerCoveringChat: false,
        deviceId: 'mac-1',
        deviceName: 'Mac',
        groupId: 'g-dual-mounted-unmount',
        sessionEntry: h.sessionEntry,
      });
      await act(async () => root2.render(el(testThemeContext.Provider, { value: h.themeMode }, screen2)));
      const sendBtn2 = node2.querySelector('[data-testid="botGroup.composer.send"]') as HTMLButtonElement | null;
      expect(sendBtn2).not.toBeNull();
      await act(async () => {
        sendBtn2!.click();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(readBotGroupDraftSync(scope)).toBeUndefined();

      await remount();
      await flushBotGroupDraftWrites();
      expect(readBotGroupDraftSync(scope)).toBeUndefined();
      resetBotGroupDraftStoreForTest();
      expect(await readBotGroupDraft(scope)).toBeUndefined();
    } finally {
      await act(async () => root2.unmount());
    }
  });

  it('restores a failed in-flight message when the user typed and deleted text in the same composer, and retains it after unmount', async () => {
    const hosted = group({
      id: 'g-inflight-type-clear-fail',
      serverBacked: true,
      openPlan: null,
      messages: [message('m1', 1, { authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '你好' })],
    });
    const scope = { deviceId: 'mac-1', groupId: 'g-inflight-type-clear-fail', topicId: '' };
    let rejectSendA!: (error: Error) => void;
    h.chat.act = vi.fn(() => new Promise<never>((_, reject) => { rejectSendA = reject; }));

    await render(hosted, 'ready', undefined, 'mac-1', 'g-inflight-type-clear-fail');
    await act(async () => {
      h.row.onChangeText('发送中原消息 A');
    });
    await click('botGroup.composer.send');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      h.row.onChangeText('临时输入');
    });
    await act(async () => {
      h.row.onChangeText('');
    });
    expect(h.row.value).toBe('');

    await act(async () => {
      rejectSendA(new Error('network error'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.row.value).toBe('发送中原消息 A');

    await remount();
    await flushBotGroupDraftWrites();
    expect(readBotGroupDraftSync(scope)?.text).toBe('发送中原消息 A');
    resetBotGroupDraftStoreForTest();

    await render(hosted, 'ready', undefined, 'mac-1', 'g-inflight-type-clear-fail');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.row.value).toBe('发送中原消息 A');
  });

  it('keeps both newly typed draft text and the failed in-flight message when send fails while mounted', async () => {
    const hosted = group({
      id: 'g-inflight-keep-new-and-failed',
      serverBacked: true,
      openPlan: null,
      messages: [message('m1', 1, { authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '你好' })],
    });
    const scope = { deviceId: 'mac-1', groupId: 'g-inflight-keep-new-and-failed', topicId: '' };
    let rejectSendA!: (error: Error) => void;
    let sendCall = 0;
    h.chat.act = vi.fn(() => {
      sendCall += 1;
      if (sendCall === 1) return new Promise<never>((_, reject) => { rejectSendA = reject; });
      return Promise.resolve({ effects: [] });
    });

    await render(hosted, 'ready', undefined, 'mac-1', 'g-inflight-keep-new-and-failed');
    await act(async () => {
      h.row.onChangeText('待发原消息 A');
    });
    await click('botGroup.composer.send');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      h.row.onChangeText('继续输入的新字 B');
    });

    await act(async () => {
      rejectSendA(new Error('network error'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.row.value).toBe('继续输入的新字 B');

    await remount();
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();
    await render(hosted, 'ready', undefined, 'mac-1', 'g-inflight-keep-new-and-failed');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.row.value).toBe('继续输入的新字 B');

    await click('botGroup.composer.send');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.row.value).toBe('待发原消息 A');
    expect(readBotGroupDraftSync(scope)?.text).toBe('待发原消息 A');
  });
});

describe('group entry and send motion stability', () => {
  it('opens a main group with no unread messages using initialScrollAtEnd', async () => {
    h.chat = { ...h.chat, server: true, verified: true, threadMeta: { shares: {}, readSeq: '7' } };
    await render(group({ serverBacked: true }), 'ready', undefined, '');
    expect(h.scroll.initialScrollAtEnd).toBe(true);
    expect(h.scroll.initialScrollIndex).toBeUndefined();
  });

  it('delays the transient queued status row on a fresh online send and reveals it only if still pending', async () => {
    vi.useFakeTimers();
    const sentClientIds: string[] = [];
    h.chat = {
      ...h.chat,
      server: true,
      online: true,
      verified: true,
      pending: [],
      act: vi.fn(async (_action: string, input?: Record<string, unknown>) => {
        if (typeof input?.clientId === 'string') sentClientIds.push(input.clientId);
        return {};
      }),
    };
    const base = group({ serverBacked: true });
    await render(base, 'ready', undefined, '');
    await act(async () => {
      h.row.onChangeText('smooth hello');
    });
    await click('botGroup.composer.send');
    expect(sentClientIds).toHaveLength(1);
    const clientId = sentClientIds[0]!;
    h.chat = {
      ...h.chat,
      pending: [{
        accountId: 'acc',
        createdAt: Date.now(),
        item: { clientId, text: 'smooth hello', createdAt: Date.now() },
        state: 'queued' as const,
        chat: { roomId: 'g1', after: 8, input: { text: 'smooth hello', mentions: { all: false, botIds: [] } } },
      }],
    };
    await render(base, 'ready', undefined, '');
    expect(byId(`botGroup.row.local:${clientId}`)).not.toBeNull();
    expect(byId(`botGroup.pending.${clientId}`)).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_990); });
    expect(byId(`botGroup.pending.${clientId}`)).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    expect(byId(`botGroup.pending.${clientId}`)?.textContent).toContain('message.queue.queued');
  });

  it('preserves the local row identity when an outbox send settles directly into the canonical server message', async () => {
    const clientId = 'fast-settle-1';
    const base = group({ serverBacked: true });
    h.chat = {
      ...h.chat,
      server: true,
      online: true,
      verified: true,
      pending: [{
        accountId: 'acc',
        createdAt: Date.now(),
        item: { clientId, text: 'instant confirm', createdAt: Date.now() },
        state: 'sending' as const,
        enqueueStarted: true,
        chat: { roomId: 'g1', after: 8, input: { text: 'instant confirm', mentions: { all: false, botIds: [] } } },
      }],
    };
    await render(base, 'ready', undefined, '');
    expect(h.scroll.keyExtractor({ kind: 'message', value: { id: `local:${clientId}` } }, 0)).toBe(`local:${clientId}`);

    rememberLocalMessageIdentity('srv-fast-1', clientId);
    h.chat = { ...h.chat, pending: [] };
    await render({
      ...base,
      messages: [
        ...base.messages,
        message('srv-fast-1', 8, { authorKind: 'user', isSelf: true, content: 'instant confirm', serverSequence: '8' }),
      ],
    }, 'ready', undefined, '');
    expect(h.scroll.keyExtractor({ kind: 'message', value: { id: 'srv-fast-1' } }, 0)).toBe(`local:${clientId}`);
    expect(byId('botGroup.row.srv-fast-1')).not.toBeNull();
  });

  it('clears the native input before blurring on iOS send and never dismisses an immediate refocus when onSend resolves', async () => {
    h.platform.OS = 'ios';
    h.chat.server = true;
    h.chat.online = true;
    let finishSend: () => void = () => {};
    h.chat.act.mockImplementationOnce(() => new Promise<void>((resolve) => {
      finishSend = resolve;
    }));
    await render(group({ serverBacked: true }), 'ready', undefined, '');
    await act(async () => {
      h.row.onFocus();
      h.row.onChangeText('Hi');
    });
    h.inputClear.mockClear();
    h.inputBlur.mockClear();
    h.keyboardDismiss.mockClear();

    await click('botGroup.composer.send');

    expect(h.inputClear).toHaveBeenCalledTimes(1);
    expect(h.inputBlur).toHaveBeenCalledTimes(1);
    expect(h.keyboardDismiss).toHaveBeenCalledTimes(1);
    expect(h.inputClear.mock.invocationCallOrder[0]).toBeLessThan(h.inputBlur.mock.invocationCallOrder[0]!);
    expect(h.row.value).toBe('');

    await act(async () => {
      h.row.onChangeText('hi');
      h.row.onBlur();
    });
    expect(h.row.value).toBe('');

    h.inputBlur.mockClear();
    h.keyboardDismiss.mockClear();
    await act(async () => {
      h.row.onFocus();
    });
    expect(byId('composer-row')?.getAttribute('data-card')).toBe('true');

    await act(async () => {
      finishSend();
    });

    expect(h.inputBlur).not.toHaveBeenCalled();
    expect(h.keyboardDismiss).not.toHaveBeenCalled();
    expect(byId('composer-row')?.getAttribute('data-card')).toBe('true');

    await act(async () => {
      h.row.onChangeText('next');
    });
    expect(h.row.value).toBe('next');
  });

  it('cancels pending iOS pill-open focus timers on focus and send', async () => {
    vi.useFakeTimers();
    h.platform.OS = 'ios';
    h.reduceMotion = false;
    h.chat.server = true;
    h.chat.online = true;
    await render(group({ serverBacked: true }), 'ready', undefined, '');

    await act(async () => {
      h.row.onCollapsedPress?.();
    });
    expect(byId('composer-row')?.getAttribute('data-card')).toBe('true');

    await act(async () => {
      h.row.onFocus();
      h.row.onChangeText('quick');
    });
    h.inputFocus.mockClear();
    await click('botGroup.composer.send');

    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    expect(h.inputFocus).not.toHaveBeenCalled();
    expect(byId('composer-row')?.getAttribute('data-card')).toBe('false');
  });

  it('keeps the entry fade running when rows arrive mid-fade after onLoad', async () => {
    vi.useFakeTimers();
    const { Animated } = await import('react-native');
    const stop = vi.fn();
    let finishFade: ((result: { finished: boolean }) => void) | undefined;
    const timing = vi.spyOn(Animated, 'timing').mockImplementationOnce((_value, _config) => ({
      start: (cb?: (result: { finished: boolean }) => void) => {
        finishFade = cb;
      },
      stop,
      reset: vi.fn(),
    }));
    try {
      h.reduceMotion = false;
      h.chat = { ...h.chat, server: true, verified: true, threadMeta: { shares: {}, readSeq: '7' } };
      const initial = group({ serverBacked: true });
      await render(initial, 'ready', undefined, '');

      await act(async () => {
        h.scroll.onLoad();
        vi.advanceTimersByTime(20);
      });
      expect(timing).toHaveBeenCalledTimes(1);
      expect(stop).not.toHaveBeenCalled();

      await render({
        ...initial,
        messages: [
          ...initial.messages,
          message('m-new', 8, { authorKind: 'user', isSelf: false, content: 'arrived mid-fade', serverSequence: '8' }),
        ],
      }, 'ready', undefined, '');
      expect(stop).not.toHaveBeenCalled();
      expect(byId('botGroup.row.m-new')).not.toBeNull();

      finishFade?.({ finished: true });
    } finally {
      timing.mockRestore();
    }
  });
});
