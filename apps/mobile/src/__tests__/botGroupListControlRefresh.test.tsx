// @vitest-environment jsdom
import { act, createContext, createElement as el, forwardRef, useContext, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotGroupMessageView, BotGroupPlanView, BotGroupRemoteChatData } from '@cindy/maker-shared/botGroupChat';
import { ProcessDisclosureViewport } from '@/session/useProcessDisclosureViewport';

const h = vi.hoisted(() => ({
  window: { width: 390, height: 844, fontScale: 1, scale: 3 },
  insets: { top: 59, bottom: 34, left: 0, right: 0 },
  focused: true,
  accountGeneration: 1,
  chat: null as any,
  alert: vi.fn(),
  confirm: vi.fn(),
  leave: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  clipboardCopy: vi.fn(async () => {}),
  renderItemCalls: 0,
  renderItemKeys: [] as string[],
  lastExtraData: undefined as unknown,
  extraDataByList: new Map<string, unknown>(),
}));

vi.stubGlobal('nativeFabricUIManager', {});
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock('react-native', () => {
  const flatten = (style: unknown): Record<string, unknown> =>
    Array.isArray(style) ? Object.assign({}, ...style.map(flatten)) : ((style ?? {}) as Record<string, unknown>);

  const View = forwardRef<any, any>(({ children, testID, accessibilityLabel, style, onLayout, pointerEvents, accessibilityElementsHidden, ...rest }, ref) => {
    const firedRef = useRef(false);
    useImperativeHandle(ref, () => ({
      measure: (cb: any) => cb?.(0, 0, 390, 120, 0, 0),
      measureInWindow: (cb: any) => cb?.(0, 0, 390, 120),
      measureLayout: (_rel: any, cb: any) => cb?.(0, 0, 390, 120),
    }));
    useEffect(() => {
      if (onLayout && !firedRef.current) {
        firedRef.current = true;
        onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 120 } } });
      }
    }, [onLayout]);
    return el('div', {
      'data-testid': testID,
      'aria-label': accessibilityLabel,
      'data-pointer-events': pointerEvents,
      'aria-hidden': accessibilityElementsHidden ? 'true' : undefined,
      'data-hidden-pane': accessibilityElementsHidden ? 'true' : 'false',
      ...((rest as any).id ? { id: (rest as any).id } : {}),
    }, children);
  });

  const ScrollView = forwardRef<any, any>(({ children, testID, onLayout, onContentSizeChange, style, contentContainerStyle, ...rest }, ref) => {
    const firedRef = useRef(false);
    useImperativeHandle(ref, () => ({
      scrollTo: vi.fn(),
      scrollToEnd: vi.fn(),
      getScrollableNode: () => ({}),
      measure: (cb: any) => cb?.(0, 0, 390, 844, 0, 0),
    }));
    useEffect(() => {
      if (!firedRef.current) {
        firedRef.current = true;
        onLayout?.({ nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 844 } } });
        onContentSizeChange?.(390, 1600);
      }
    }, [onLayout, onContentSizeChange]);
    return el('div', { 'data-testid': testID ?? 'scrollView' }, children);
  });

  const Text = forwardRef<any, any>(({ children, testID, accessibilityLabel, onPress, onLongPress }, ref) =>
    el('span', {
      ref,
      'data-testid': testID,
      'aria-label': accessibilityLabel,
      onClick: onPress,
      onContextMenu: onLongPress ? (e: any) => { e.preventDefault?.(); onLongPress(); } : undefined,
    }, children));

  const Pressable = forwardRef<any, any>(({ children, onPress, onLongPress, disabled, testID, accessibilityLabel, accessibilityRole, accessibilityState }, ref) =>
    el(onPress ? 'button' : 'div', {
      ref,
      'data-testid': testID,
      'aria-label': accessibilityLabel,
      'aria-busy': accessibilityState?.busy ? 'true' : undefined,
      'aria-disabled': disabled || accessibilityState?.disabled ? 'true' : undefined,
      role: accessibilityRole,
      disabled: onPress ? Boolean(disabled) : undefined,
      onClick: disabled ? undefined : onPress,
      onContextMenu: onLongPress && !disabled ? (e: any) => { e.preventDefault?.(); onLongPress(); } : undefined,
    }, typeof children === 'function' ? children({ pressed: false }) : children));

  class AnimatedValue {
    constructor(public value: number) {}
    setValue(v: number) { this.value = v; }
    interpolate() { return this; }
    stopAnimation() {}
  }

  return {
    View,
    ScrollView,
    Text,
    Pressable,
    KeyboardAvoidingView: ({ children }: any) => el('div', null, children),
    Modal: ({ visible, children }: any) => (visible ? el('div', { 'data-testid': 'modal' }, children) : null),
    RefreshControl: View,
    Image: Object.assign(View, { getSize() {} }),
    ActivityIndicator: ({ testID }: any) => el('i', { 'data-testid': testID ?? 'spinner' }),
    StyleSheet: { create: (v: unknown) => v, flatten, hairlineWidth: 1 },
    Platform: { OS: 'ios', select: (v: any) => v.ios ?? v.default },
    I18nManager: { isRTL: false },
    PixelRatio: { get: () => 3, roundToNearestPixel: (n: number) => n },
    Dimensions: { get: () => h.window, addEventListener: () => ({ remove() {} }) },
    useWindowDimensions: () => h.window,
    Alert: {
      alert: (...args: any[]) => {
        h.alert(...args);
        const [, , buttons, options] = args;
        if (buttons?.length === 1 && options?.onDismiss) buttons[0].onPress?.();
      },
    },
    ActionSheetIOS: { showActionSheetWithOptions: vi.fn() },
    Linking: { openURL: vi.fn(async () => {}) },
    AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    BackHandler: { addEventListener: () => ({ remove() {} }) },
    Keyboard: { dismiss: vi.fn(), isVisible: () => false },
    AccessibilityInfo: { isScreenReaderEnabled: () => Promise.resolve(false), addEventListener: () => ({ remove() {} }) },
    PanResponder: { create: () => ({ panHandlers: {} }) },
    UIManager: {},
    LayoutAnimation: { configureNext() {} },
    unstable_batchedUpdates: (fn: () => void) => fn(),
    Animated: {
      Value: AnimatedValue,
      View,
      ScrollView,
      Text,
      createAnimatedComponent: (c: any) => c,
      event: () => () => {},
      timing: () => ({ start(cb?: any) { cb?.({ finished: true }); }, stop() {} }),
      loop: () => ({ start() {}, stop() {} }),
      sequence: () => ({ start() {}, stop() {} }),
    },
    Easing: { inOut: (fn: any) => fn, ease: (n: number) => n, bezier: () => (n: number) => n },
  };
});

vi.mock('@legendapp/list/react-native', async () => {
  const { createRequire } = await import('node:module');
  const nativeEntry = createRequire(import.meta.url).resolve('@legendapp/list/react-native').replace('react-native.web.js', 'react-native.mjs');
  const actual = await vi.importActual<any>(nativeEntry);
  const RealLegendList = actual.LegendList;
  const InstrumentedLegendList = forwardRef<any, any>((props, ref) => {
    h.lastExtraData = props.extraData;
    const origRenderItem = props.renderItem;
    const wrappedRenderItem = (info: any) => {
      h.renderItemCalls += 1;
      const item = info?.item;
      if (item?.kind === 'message') h.renderItemKeys.push(item.value.id);
      else if (item?.kind === 'work') h.renderItemKeys.push(`work:${item.value.key}`);
      return origRenderItem(info);
    };
    return el(RealLegendList, { ...props, ref, renderItem: wrappedRenderItem });
  });
  return { ...actual, LegendList: InstrumentedLegendList };
});

vi.mock('@/session/NativeResidentHistory', async original => ({
  ...await original<typeof import('@/session/NativeResidentHistory')>(),
  get sessionPanesCanSlide() { return false; },
}));
vi.mock('react-native-webview', () => ({ WebView: () => null }));
vi.mock('@/session/ConversationShareSvg', () => ({ ConversationShareSvg: () => null }));
vi.mock('@/session/ConversationShareWebView', () => ({ cleanupConversationSharePngTemps: async () => {}, writeConversationSharePngTemp: async () => '', deleteConversationSharePngTemp: async () => {} }));
vi.mock('expo-sharing', () => ({ shareAsync: vi.fn(async () => {}) }));
vi.mock('expo-clipboard', () => ({ setStringAsync: h.clipboardCopy }));
vi.mock('expo-glass-effect', () => ({ GlassView: ({ children }: any) => el('div', null, children), isLiquidGlassAvailable: () => false }));
vi.mock('expo-blur', () => ({ BlurView: () => null }));
vi.mock('react-native-uitextview', () => ({
  UITextView: ({ children, testID, onPress }: any) => el('span', { 'data-testid': testID, onClick: onPress }, children),
}));
vi.mock('@/session/SelectionMenuText', () => ({
  SelectionMenuText: ({ children, testID, onPress }: any) => el('span', { 'data-testid': testID, onClick: onPress }, children),
}));
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: (name: string) => name === 'CindyBackgroundWork'
    ? { getForegroundState: async () => ({ appState: 'active', windowSceneState: 'foregroundActive' }) } : null,
}));
vi.mock('expo-file-system', () => ({ Directory: class {}, File: class {}, Paths: { cache: 'file:///test-cache' } }));
vi.mock('expo-file-system/legacy', () => ({ deleteAsync: async () => {} }));
vi.mock('expo-web-browser', () => ({ openBrowserAsync: vi.fn(async () => ({})) }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'uuid-test' }));
vi.mock('expo-constants', () => ({ default: { executionEnvironment: 'bare' }, ExecutionEnvironment: { StoreClient: 'storeClient' } }));
vi.mock('@/components/ChatReplyIcon', () => ({ ChatReplyIcon: () => null }));
vi.mock('@/components/PaperPlaneIcon', () => ({ PaperPlaneIcon: () => null }));
vi.mock('expo-router', () => {
  const router = { back: h.back, replace: h.replace, push: h.push };
  return {
    useIsFocused: () => h.focused,
    Stack: { Screen: () => null, Toolbar: Object.assign(({ children }: any) => children, { View: ({ children }: any) => children, Button: () => null, Menu: () => null, MenuAction: () => null }) },
    useRouter: () => router,
    useNavigation: () => ({ getState: () => ({ index: 0, routes: [{ params: {} }] }) }),
    useFocusEffect: (effect: () => void) => useEffect(() => (h.focused ? effect() : undefined), [effect, h.focused]),
  };
});
vi.mock('expo-router/react-navigation', () => ({ useHeaderHeight: () => 72 }));
vi.mock('react-native-safe-area-context', () => ({
  SafeAreaInsetsContext: createContext(h.insets),
  SafeAreaView: ({ children, testID }: any) => el('main', { 'data-testid': testID }, children),
  useSafeAreaInsets: () => h.insets,
}));
vi.mock('@/session/SessionHeaderNativeControls', () => ({ SessionHeaderNativeBlur: () => null }));
vi.mock('react-i18next', async (importOriginal) => {
  const t = (key: string, options?: Record<string, unknown>) =>
    options ? `${key}(${Object.entries(options).map(([k, v]) => `${k}=${String(v)}`).join(',')})` : key;
  return { ...await importOriginal<typeof import('react-i18next')>(), useTranslation: () => ({ t, i18n: { language: 'zh-CN' } }) };
});
vi.mock('lucide-react-native', () => Object.fromEntries(
  ['Puzzle', 'Copy', 'Share', 'ArrowUpRight', 'CornerDownRight', 'Circle', 'CircleDot', 'GitPullRequest', 'Bell', 'BellRing', 'ChevronLeft', 'MessagesSquare', 'MessageSquare', 'Search', 'Settings2', 'Plus', 'Square', 'Users', 'X', 'Check', 'CircleAlert', 'CircleCheck', 'CircleDashed', 'FileText', 'Info', 'Sparkles', 'Folder', 'Camera', 'Image',
    'Minus', 'ChevronUp', 'CircleMinus', 'Layers', 'ListChecks', 'ListTodo', 'Ellipsis', 'MoreHorizontal', 'Pencil', 'ChevronRight', 'ChevronDown', 'AtSign', 'Reply', 'SlidersHorizontal', 'UserPlus', 'SmilePlus', 'EyeOff', 'Trash2', 'Lock', 'Unlock']
    .map((name) => [name, () => null]),
));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useThemedStyles: (make: any) => make(tokens.palettes.light), useTheme: () => ({ mode: 'light', colors: tokens.palettes.light }), monoFont: 'mono' };
});
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({
    invoke: vi.fn(), subscribe: vi.fn(async () => {}), unsubscribe: vi.fn(async () => {}),
    openLink: vi.fn(async () => {}), onRemoteResourceChanged: () => () => {}, getPresenceAvailability: () => true,
  }),
}));
vi.mock('@/auth/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'owner' }, accountGeneration: h.accountGeneration, getAccessToken: async () => 'token', apiFetch: async () => ({}) }),
}));
vi.mock('@/utils/backGuard', () => ({ goBackGuarded: h.leave }));
vi.mock('@/utils/useTaskListBack', () => ({ useTaskListBack: () => h.leave }));
vi.mock('@/platform/chrome/AnchoredPullDownMenu', () => ({ AnchoredPullDownMenu: ({ children }: any) => el('div', null, children) }));
vi.mock('@/device-link/remoteResourceCache', () => ({
  markRemoteResourceRead: vi.fn(), peekRemoteResourceReadAt: () => undefined, readRemoteResourceReadAt: async () => null, hideCachedChatRooms: vi.fn(async () => undefined),
}));
vi.mock('@/device-link/remoteResourceAvailability', () => ({ readRemoteCollectionCache: () => [] }));
vi.mock('@/platform/chrome', async () => ({ showConfirm: h.confirm, ...(await import('@/platform/chrome/NativeSwitch')) }));
vi.mock('@/platform/chrome/NativeSwitch', () => ({
  NativeSwitch: ({ testID, value, disabled, onValueChange }: any) =>
    el('button', { 'data-testid': testID, role: 'switch', 'aria-checked': value, disabled, onClick: () => onValueChange(!value) }),
}));
vi.mock('@/platform/chrome/NativePullDownMenu', () => ({
  usesNativePullDownMenu: () => true,
  NativePullDownMenu: ({ children, testID }: any) => el('div', { 'data-testid': testID }, children),
}));
vi.mock('@/components/AppText', () => ({
  MAX_FONT_SIZE_MULTIPLIER: 1.5,
  Text: ({ children, testID, onPress }: any) => el('span', { 'data-testid': testID, onClick: onPress }, children),
  TextInput: ({ testID, value }: any) => el('input', { 'data-testid': testID, value: value ?? '', readOnly: true }),
}));
vi.mock('@/session/useConfirmLeaveWhileUploading', () => ({ useConfirmLeaveWhileUploading: () => async () => false }));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowActionButton: ({ action }: any) => el('button', {
    'data-testid': action.testID,
    'aria-label': action.accessibilityLabel ?? action.label,
    'aria-busy': action.busy ? 'true' : undefined,
    disabled: Boolean(action.disabled || action.busy || !action.onPress),
    onClick: action.onPress,
  }, action.label),
  MainWindowActionGroup: ({ cancelAction, primaryActions, testID }: any) => el('div', { 'data-testid': testID },
    cancelAction ? el('button', {
      'data-testid': cancelAction.testID,
      'aria-busy': cancelAction.busy ? 'true' : undefined,
      disabled: Boolean(cancelAction.disabled || cancelAction.busy || !cancelAction.onPress),
      onClick: cancelAction.onPress,
    }, cancelAction.label) : null,
    ...(primaryActions ?? []).map((action: any, idx: number) => el('button', {
      key: action.testID ?? idx,
      'data-testid': action.testID,
      'aria-busy': action.busy ? 'true' : undefined,
      disabled: Boolean(action.disabled || action.busy || !action.onPress),
      onClick: action.onPress,
    }, action.label)),
  ),
  MainWindowOptionButton: ({ label, onPress, disabled, testID }: any) => el('button', { 'data-testid': testID, disabled, onClick: onPress }, label),
  MainWindowRowButton: ({ children, disabled, onPress, testID }: any) => el('button', { 'data-testid': testID, disabled, onClick: onPress }, children),
  MainWindowEmptyState: ({ title, copy, children, testID }: any) => el('section', { 'data-testid': testID }, title, copy, children),
}));
vi.mock('@/session/HomeHeaderGlassButton', () => ({
  HomeHeaderGlassButton: ({ onPress, testID, disabled, children }: any) => el('button', { 'data-testid': testID, disabled, onClick: onPress }, children),
}));
vi.mock('@/session/CompanionSheet', () => ({
  CompanionSheet: ({ visible, children, testID, onClose }: any) =>
    visible ? el('div', { 'data-testid': testID }, el('button', { 'data-testid': `${testID}.close`, onClick: onClose }, 'Close'), children) : null,
}));
vi.mock('@/session/BotGroupMentionPopover', () => ({ BotGroupMentionPopover: () => null }));
vi.mock('@/session/BotGroupAvatars', () => {
  const identity = (botId: string, fallbackName = '', member?: { name: string }) => ({ botId, name: fallbackName || member?.name || botId });
  return {
    BOT_GROUP_MESSAGE_AVATAR_SIZE: 28, BOT_GROUP_STEP_AVATAR_SIZE: 24, BOT_GROUP_INLINE_AVATAR_SIZE: 20, BOT_GROUP_ROW_AVATAR_SIZE: 32, BOT_GROUP_MENTION_AVATAR_SIZE: 48,
    BotGroupAvatar: () => null, BotGroupDuoAvatar: () => null, useBotGroupIdentities: () => identity,
  };
});
vi.mock('@/session/TeammateProcess', () => ({ useTeammateElapsedTitle: () => 'Working', TeammateWorkSegment: () => null, TeammateProcessLink: () => null, TeammateProcess: () => null }));
vi.mock('@/session/InteractionPanel', () => ({ InteractionPanel: () => null }));
vi.mock('@/session/BotGroupSpeakerRow', () => ({
  BotGroupSpeakerRow: ({ identity, activity }: any) => {
    useContext(ProcessDisclosureViewport);
    return el('div', { 'data-testid': `speaker.${identity.botId}.${activity}` }, identity.name);
  },
}));
vi.mock('react-native-reanimated', async () => {
  const { useRef: r } = await import('react');
  return {
    default: { View: ({ children }: any) => el('div', null, children) },
    useSharedValue: (v: unknown) => r({ value: v }).current,
    useAnimatedRef: () => r(null),
    useDerivedValue: (c: () => unknown) => ({ get value() { return c(); } }),
    useAnimatedStyle: () => ({}),
    useAnimatedReaction: () => {},
    measure: () => null,
    withSpring: (v: unknown) => v,
    withTiming: (v: unknown) => v,
    withSequence: (...v: unknown[]) => v.at(-1),
    Easing: { out: (fn: any) => fn, in: (fn: any) => fn, cubic: (t: number) => t },
    interpolate: (v: number) => v,
    Extrapolation: { CLAMP: 'clamp' },
    runOnUI: (fn: any) => fn,
    runOnJS: (fn: any) => fn,
  };
});
vi.mock('@/platform/gestureHandler', () => {
  const gesture = () => { const chain: any = new Proxy({}, { get: () => () => chain }); return chain; };
  return { Gesture: { Pan: gesture, Native: gesture, Manual: gesture }, GestureDetector: ({ children }: any) => children, GestureHandlerRootView: ({ children }: any) => el('div', null, children) };
});
vi.mock('@/session/useMobileKeyboardState', () => ({ useMobileKeyboardState: () => ({ visible: false, height: 0, transition: { current: null } }) }));
vi.mock('@/session/ComposerDockKeyboardFollow', () => ({ DockKeyboardBottomSpacer: () => null }));
vi.mock('@/session/composerPullThrough', async () => {
  const { useMemo: m } = await import('react');
  const { ScrollView } = await import('react-native');
  return {
    useComposerPullThroughBridge: () => m(() => ({ armed: { value: false }, event: { value: null }, grabberRef: { current: null } }), []),
    ComposerPullThroughScrollView: ({ bridge, ...props }: any) => el(ScrollView, props),
  };
});
vi.mock('@/session/MobileComposerInputRow', () => ({
  MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT: 28,
  MOBILE_COMPOSER_INPUT_MAX_HEIGHT: 160,
  ComposerResizeGrabber: () => null,
  MobileComposerInputRow: () => el('div', { 'data-testid': 'composer-row' }),
  ComposerToolbarLeftGroup: ({ children }: any) => el('div', null, children),
  ComposerToolbarSpacer: () => null,
}));
vi.mock('@/session/useMobileLocalAttachments', () => ({
  useMobileLocalAttachments: () => ({
    pendingUploads: [], pastePlaceholderCount: 0, getUploadedAttachmentId: () => undefined,
    addImages: vi.fn(), addDocument: vi.fn(), addPastedImages: vi.fn(), beginPastePlaceholders: vi.fn(),
    failPastePlaceholders: vi.fn(), settlePastePlaceholders: vi.fn(), enqueueUploads: vi.fn(), removePendingUpload: vi.fn(), retryPendingUpload: vi.fn(),
    waitForPendingUploads: vi.fn(), releaseUploadedSources: vi.fn(), getPendingUploadCount: () => 0, insertUploadedAttachment: (c: any[]) => c,
  }),
}));
vi.mock('@/session/mobileAttachmentUpload', () => ({ discardMobileUploadedAttachment: vi.fn() }));
vi.mock('@/session/useContextSheetMediaAssets', () => ({ resolveContextSheetMediaAssetForUpload: vi.fn() }));
vi.mock('@/session/useRecentPhotosPrefetch', () => ({ useRecentPhotosPrefetch: vi.fn() }));
vi.mock('@/session/ContextSheet', () => ({ ContextSheetChoiceRow: () => null, ContextSheetTextField: () => null, ContextSheet: () => null, ContextSheetGroup: () => null, ContextSheetRow: () => null }));
vi.mock('@/session/ContextSheetMediaViews', () => ({ RecentPhotosStrip: () => null }));
vi.mock('@/session/ComposerAttachmentTray', () => ({ ComposerAttachmentTray: () => null, ComposerAttachmentCollapsedBadge: () => null }));
vi.mock('@/session/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/session/SvgFenceBlock', () => ({ SvgFenceBlock: () => null }));
vi.mock('@/session/MessageRenderer', async () => {
  const { createContext: c } = await import('react');
  return {
    MessageHeavyContentVisibilityContext: c(true),
    MarkdownBody: ({ text }: any) => el('div', null, text),
    WorkToolActivityRow: () => null,
    MessagePayloadModal: ({ payload, onClose }: any) => payload
      ? el('div', { 'data-testid': 'diagramModal', 'data-source': payload.body },
        el('button', { 'data-testid': 'diagramModal.close', onClick: onClose }, '关闭'))
      : null,
    AttachmentStrip: () => null,
  };
});
vi.mock('@/session/useBotGroupRemoteMedia', () => ({ useBotGroupRemoteMedia: () => async (m: any) => ({ url: m.url, previewable: true, mimeType: 'image/png' }) }));
vi.mock('@/session/useHostTeammates', () => ({ useHostTeammates: () => ({ rows: [], loading: false, failed: false }) }));
vi.mock('@/session/useBotGroupChat', () => ({ useBotGroupChat: () => h.chat }));
vi.mock('@/session/useBotGroupSettingsManagement', () => ({
  useBotGroupSettingsManagement: (source: unknown) => ({ shown: source, editable: false, loading: false, reason: 'unavailable', act: vi.fn(), refresh: vi.fn() }),
  useCloudGroupCandidates: () => ({ rows: [], loading: false, failed: false }),
}));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true, getCachedReduceMotionEnabled: () => true }));
vi.mock('@/session/listDisclosureTransition', () => ({ DisclosureItem: ({ children, testID }: any) => el('div', { 'data-testid': testID }, children) }));
vi.mock('@/session/FileBrowserSegmentedControl', () => ({ FileBrowserSegmentedControl: () => null }));
vi.mock('@/session/useTeammateNavigation', () => ({ useTeammateNavigation: () => ({ openTeammate: vi.fn() }) }));
vi.mock('@/session/groupAvatarPicker', () => ({ pickGroupAvatar: () => vi.fn() }));
vi.mock('@/session/CompanionPresenceRing', () => ({ CompanionPresenceRing: () => null }));
vi.mock('@/session/ThinkingDots', () => ({ ThinkingDots: () => null }));
vi.mock('@/session/CompanionMessageCard', () => ({ CompanionTaskCard: () => null }));
vi.mock('@/session/SheetModal', () => ({ SheetModal: ({ visible, children }: any) => (visible ? children : null) }));
vi.mock('@/session/PdfDocumentPreview', () => ({ PdfDocumentPreview: () => null }));
vi.mock('@/session/ModelDocumentPreview', () => ({ ModelDocumentPreview: () => null }));
vi.mock('@/session/BotGroupTextAttachmentPreview', () => ({ BotGroupTextAttachmentPreview: () => null, botGroupTextAttachmentPreviewKind: () => null }));
vi.mock('@/session/NativeVideoPlayer', () => ({ NativeVideoPlayer: () => null }));
vi.mock('@/session/mediaPlayerWebView', () => ({ RemoteMediaPlayerWebView: () => null }));

import { BotGroupChatScreen } from '@/session/BotGroupChatScreen';

const MEMBERS = [
  { botId: 'mimi', name: '咪咪', role: 'owner' as const, online: true, isOwned: true, actorKind: 'bot' as const, status: 'active' as const, avatar: '', avatarColor: '' },
  { botId: 'abu', name: '阿布', role: 'member' as const, online: true, isOwned: true, actorKind: 'bot' as const, status: 'active' as const, avatar: '', avatarColor: '' },
];

function makeMessage(id: string, sequence: number, overrides: Partial<BotGroupMessageView> = {}): BotGroupMessageView {
  return {
    id,
    sequence,
    serverSequence: String(sequence),
    kind: 'message',
    authorKind: 'bot',
    authorBotId: 'mimi',
    authorName: '咪咪',
    isSelf: false,
    createdAt: 1_700_000_000_000 + sequence * 1000,
    content: `msg-${id}`,
    mentions: { all: false, botIds: [] },
    noticeCode: null,
    planId: null,
    files: [],
    attachments: [],
    ...overrides,
  };
}

function makeGroup(overrides: Partial<BotGroupRemoteChatData> = {}): BotGroupRemoteChatData {
  return {
    id: 'g1',
    name: 'Test Group',
    chatMode: 'standard',
    conversationKind: 'group',
    replyMode: 'all',
    speakingMode: 'sequential',
    organizerBotId: 'mimi',
    projectDir: null,
    projectDirName: null,
    lastMessage: null,
    speakingBotIds: [],
    planningBotId: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    assistantEnabled: false,
    independentReplies: false,
    serverBacked: true,
    archived: false,
    dissolvedAt: null,
    historyRevision: 'rev-1',
    hasMoreBefore: false,
    members: MEMBERS,
    messages: [
      makeMessage('m1', 1, { authorKind: 'user', authorBotId: null, authorName: 'Me', isSelf: true, content: 'Hello' }),
      makeMessage('m2', 2, { content: 'First reply' }),
      makeMessage('re-1', 3, { kind: 'round-end', authorKind: 'system', authorBotId: null, authorName: '', content: '' }),
    ],
    plans: [],
    openPlan: null,
    round: { status: 'idle', canContinue: true, speakers: [] },
    ...overrides,
  };
}

function makeChat(groupData: BotGroupRemoteChatData, overrides: Record<string, unknown> = {}) {
  return {
    state: { kind: 'ready' as const, group: groupData },
    server: true,
    online: true,
    verified: true,
    loadingOlder: false,
    pending: [],
    pendingBlocker: undefined,
    threadMeta: undefined,
    listHidden: false,
    act: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ effects: [] })),
    send: vi.fn(async () => {}),
    reload: vi.fn(),
    loadOlder: undefined,
    loadReadingPage: undefined,
    media: undefined,
    react: undefined,
    reactors: undefined,
    shareToMain: undefined,
    pendingAction: undefined,
    ...overrides,
  };
}

describe('BotGroupChatScreen real LegendList control refresh', () => {
  let host: HTMLDivElement;
  let root: Root;

  const byId = (id: string) => host.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement | HTMLElement | null;
  const allById = (id: string) => Array.from(host.querySelectorAll(`[data-testid="${id}"]`)) as Array<HTMLButtonElement | HTMLElement>;
  const click = async (elOrId: string | HTMLElement) => {
    const target = typeof elOrId === 'string' ? byId(elOrId) : elOrId;
    expect(target).not.toBeNull();
    await act(async () => {
      target!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
  };
  const renderScreen = async (props: Partial<Parameters<typeof BotGroupChatScreen>[0]> = {}) => {
    await act(async () => {
      root.render(el(BotGroupChatScreen, { deviceId: '', deviceName: '', groupId: 'g1', ...props }));
    });
  };

  beforeEach(() => {
    h.focused = true;
    h.accountGeneration = 1;
    h.alert.mockReset();
    h.confirm.mockReset();
    h.clipboardCopy.mockReset();
    h.renderItemCalls = 0;
    h.renderItemKeys = [];
    h.lastExtraData = undefined;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    host.remove();
    vi.useRealTimers();
  });

  it('expands and collapses long thread root body, button label, code copy, and mermaid diagram actions together', async () => {
    const codeSource = `const token = "${'x'.repeat(620)}";\nconsole.log(token);`;
    const mermaidSource = 'flowchart LR\nA["Start"] --> B["End"]';
    const fullContent = `\`\`\`typescript\n${codeSource}\n\`\`\`\n\n\`\`\`mermaid\n${mermaidSource}\n\`\`\`\n\nEND_OF_LONG_ROOT`;
    const rootMsg = makeMessage('root-1', 1, { content: fullContent, replyCount: 1 });
    const replyMsg = makeMessage('reply-1', 2, { threadRootId: 'root-1', content: 'A thread reply' });
    h.chat = makeChat(makeGroup({ messages: [rootMsg, replyMsg], round: { status: 'idle', canContinue: false, speakers: [] } }));

    await renderScreen({ threadRootId: 'root-1' });

    expect(host.textContent).not.toContain('END_OF_LONG_ROOT');
    expect(byId('botGroup.thread.expandRoot')?.textContent).toBe('groupChat.thread.expandRoot');
    expect(byId('message.markdownCodeCopyButton')).toBeNull();
    expect(byId('botGroup.openDiagram')).toBeNull();

    h.renderItemCalls = 0;
    await click('botGroup.thread.expandRoot');

    expect(host.textContent).toContain('END_OF_LONG_ROOT');
    expect(byId('botGroup.thread.expandRoot')?.textContent).toBe('groupChat.thread.collapseRoot');
    expect(byId('message.markdownCodeCopyButton')).not.toBeNull();
    expect(byId('botGroup.openDiagram')).not.toBeNull();
    expect(h.renderItemCalls).toBe(2);

    await click('message.markdownCodeCopyButton');
    expect(h.clipboardCopy).toHaveBeenCalledWith(codeSource);

    await click('botGroup.openDiagram');
    expect(byId('diagramModal')?.getAttribute('data-source')).toBe(mermaidSource);
    await click('diagramModal.close');

    await click('botGroup.thread.expandRoot');
    expect(host.textContent).not.toContain('END_OF_LONG_ROOT');
    expect(byId('botGroup.thread.expandRoot')?.textContent).toBe('groupChat.thread.expandRoot');
    expect(byId('message.markdownCodeCopyButton')).toBeNull();
    expect(byId('botGroup.openDiagram')).toBeNull();
  });

  it('disables continue while in-flight, blocks duplicate calls, and allows retry after async rejection, immediate rejection, and sync throw', async () => {
    const first = Promise.withResolvers<unknown>();
    h.chat = makeChat(makeGroup());
    h.chat.act.mockReturnValueOnce(first.promise);

    await renderScreen();
    const btn = () => byId('botGroup.continue') as HTMLButtonElement | null;
    expect(btn()?.disabled).toBe(false);

    await act(async () => {
      btn()!.click();
      btn()!.click();
    });
    expect(h.chat.act).toHaveBeenCalledTimes(1);
    expect(btn()?.disabled).toBe(true);
    expect(btn()?.getAttribute('aria-busy')).toBe('true');

    await act(async () => { btn()!.click(); });
    expect(h.chat.act).toHaveBeenCalledTimes(1);

    await act(async () => { first.reject(new Error('async-fail')); });
    expect(h.alert).toHaveBeenCalledTimes(1);
    expect(btn()?.disabled).toBe(false);
    expect(btn()?.getAttribute('aria-busy')).toBeNull();

    h.chat.act.mockImplementationOnce(() => Promise.reject(new Error('immediate-fail')));
    await click('botGroup.continue');
    expect(h.chat.act).toHaveBeenCalledTimes(2);
    expect(h.alert).toHaveBeenCalledTimes(2);
    expect(btn()?.disabled).toBe(false);

    h.chat.act.mockImplementationOnce(() => { throw new Error('sync-fail'); });
    await click('botGroup.continue');
    expect(h.chat.act).toHaveBeenCalledTimes(3);
    expect(h.alert).toHaveBeenCalledTimes(3);
    expect(btn()?.disabled).toBe(false);

    h.chat.act.mockResolvedValueOnce({ effects: [] });
    await click('botGroup.continue');
    expect(h.chat.act).toHaveBeenCalledTimes(4);
    expect(btn()?.disabled).toBe(false);
  });

  it('isolates in-flight continue locks and errors across group switch (A -> B) and blur/refocus', async () => {
    const reqA = Promise.withResolvers<unknown>();
    const reqB = Promise.withResolvers<unknown>();
    const groupA = makeGroup({ id: 'gA' });
    const groupB = makeGroup({ id: 'gB' });
    h.chat = makeChat(groupA);
    h.chat.act.mockReturnValueOnce(reqA.promise);

    await renderScreen({ groupId: 'gA' });
    await click('botGroup.continue');
    expect((byId('botGroup.continue') as HTMLButtonElement).disabled).toBe(true);

    h.chat = makeChat(groupB);
    h.chat.act.mockReturnValueOnce(reqB.promise);
    await renderScreen({ groupId: 'gB' });
    expect((byId('botGroup.continue') as HTMLButtonElement).disabled).toBe(false);

    await click('botGroup.continue');
    expect(h.chat.act).toHaveBeenCalledTimes(1);
    expect((byId('botGroup.continue') as HTMLButtonElement).disabled).toBe(true);

    await act(async () => { reqA.reject(new Error('late-A-error')); });
    expect(h.alert).not.toHaveBeenCalled();
    expect((byId('botGroup.continue') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { byId('botGroup.continue')!.click(); });
    expect(h.chat.act).toHaveBeenCalledTimes(1);

    const reqB2 = Promise.withResolvers<unknown>();
    await act(async () => { reqB.resolve({ effects: [] }); });
    expect((byId('botGroup.continue') as HTMLButtonElement).disabled).toBe(false);

    const groupC = makeGroup({ id: 'gC' });
    const reqC = Promise.withResolvers<unknown>();
    h.chat.act.mockReturnValueOnce(reqB2.promise);
    await click('botGroup.continue');
    h.chat = makeChat(groupC);
    h.chat.act.mockReturnValueOnce(reqC.promise);
    await renderScreen({ groupId: 'gC' });
    await click('botGroup.continue');
    expect((byId('botGroup.continue') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { reqB2.resolve({ effects: [] }); });
    expect((byId('botGroup.continue') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { reqC.resolve({ effects: [] }); });
    expect((byId('botGroup.continue') as HTMLButtonElement).disabled).toBe(false);

    const beforeBlur = Promise.withResolvers<unknown>();
    const afterRefocus = Promise.withResolvers<unknown>();
    h.chat.act.mockReturnValueOnce(beforeBlur.promise).mockReturnValueOnce(afterRefocus.promise);
    await click('botGroup.continue');
    expect((byId('botGroup.continue') as HTMLButtonElement).disabled).toBe(true);

    h.focused = false;
    await renderScreen({ groupId: 'gC' });
    h.focused = true;
    await renderScreen({ groupId: 'gC' });
    expect((byId('botGroup.continue') as HTMLButtonElement).disabled).toBe(false);

    await click('botGroup.continue');
    expect((byId('botGroup.continue') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { beforeBlur.reject(new Error('late-before-blur')); });
    expect(h.alert).not.toHaveBeenCalled();
    expect((byId('botGroup.continue') as HTMLButtonElement).disabled).toBe(true);
    const reqIdleA = Promise.withResolvers<unknown>();
    h.chat = makeChat(makeGroup({ id: 'gIdleA' }));
    h.chat.act.mockReturnValueOnce(reqIdleA.promise);
    await renderScreen({ groupId: 'gIdleA' });
    await click('botGroup.continue');
    h.chat = makeChat(makeGroup({ id: 'gIdleB' }));
    await renderScreen({ groupId: 'gIdleB' });
    await act(async () => { reqIdleA.reject(new Error('late-idle-A')); });
    expect(h.alert).not.toHaveBeenCalled();
    expect((byId('botGroup.continue') as HTMLButtonElement).disabled).toBe(false);

    const bridgeReq = Promise.withResolvers<unknown>();
    h.chat = makeChat(makeGroup({ id: 'gBridge' }), { server: false });
    h.chat.act.mockReturnValueOnce(bridgeReq.promise);
    await renderScreen({ groupId: 'gBridge', deviceId: 'mac', deviceName: 'Mac' });
    await click('botGroup.continue');
    expect((byId('botGroup.continue') as HTMLButtonElement).disabled).toBe(true);
    h.focused = false;
    await renderScreen({ groupId: 'gBridge', deviceId: 'mac', deviceName: 'Mac' });
    h.focused = true;
    await renderScreen({ groupId: 'gBridge', deviceId: 'mac', deviceName: 'Mac' });
    expect((byId('botGroup.continue') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { bridgeReq.resolve({ effects: [] }); });
    expect((byId('botGroup.continue') as HTMLButtonElement).disabled).toBe(false);

    const unmountReq = Promise.withResolvers<unknown>();
    h.chat.act.mockReturnValueOnce(unmountReq.promise);
    await click('botGroup.continue');
    await act(async () => { root.unmount(); });
    await act(async () => { unmountReq.reject(new Error('late-after-unmount')); });
    expect(h.alert).not.toHaveBeenCalled();
    root = createRoot(host);
  });

  it('dims only the clicked plan card when two actionable plan cards are mounted simultaneously', async () => {
    const talkPlan: BotGroupPlanView = {
      id: 'plan-talk',
      kind: 'talk',
      status: 'running',
      organizerBotId: 'mimi',
      organizerName: '咪咪',
      canManage: true,
      currentStep: 0,
      revision: 1,
      workDir: null,
      branch: null,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      steps: [
        { position: 0, botId: 'mimi', botName: '咪咪', task: 'Discuss', status: 'running', executionStatus: 'queued', executionId: 'exec-1', canStop: true, resultMessageId: null },
        { position: 1, botId: 'abu', botName: '阿布', task: 'Follow up', status: 'pending', resultMessageId: null },
      ],
    };
    const workPlan: BotGroupPlanView = {
      id: 'plan-work',
      kind: 'work',
      status: 'proposed',
      organizerBotId: 'mimi',
      organizerName: '咪咪',
      canManage: true,
      currentStep: 0,
      revision: 2,
      workDir: null,
      branch: null,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      steps: [
        { position: 0, botId: 'abu', botName: '阿布', task: 'Implement', status: 'pending', resultMessageId: null },
      ],
    };
    const data = makeGroup({
      plans: [talkPlan, workPlan],
      openPlan: { id: 'plan-work', status: 'proposed', kind: 'work', currentStep: 0, stepCount: 1, currentBotName: '阿布', currentStepStatus: 'pending' },
      messages: [
        makeMessage('m-plan-talk', 1, { kind: 'plan', planId: 'plan-talk', content: '' }),
        makeMessage('m-plan-work', 2, { kind: 'plan', planId: 'plan-work', content: '' }),
      ],
      round: { status: 'idle', canContinue: false, speakers: [] },
    });
    const reqWork = Promise.withResolvers<unknown>();
    const reqTalk = Promise.withResolvers<unknown>();
    h.chat = makeChat(data);
    h.chat.act.mockReturnValueOnce(reqWork.promise).mockReturnValueOnce(reqTalk.promise);

    await renderScreen();
    const skipBtn = () => byId('botGroup.plan.skipTurn') as HTMLButtonElement;
    const startBtn = () => byId('botGroup.plan.start') as HTMLButtonElement;
    const dismissBtn = () => byId('botGroup.plan.dismiss') as HTMLButtonElement;

    expect(skipBtn().disabled).toBe(false);
    expect(startBtn().disabled).toBe(false);
    expect(dismissBtn().disabled).toBe(false);

    await click('botGroup.plan.start');
    expect(startBtn().disabled).toBe(true);
    expect(startBtn().getAttribute('aria-busy')).toBe('true');
    expect(dismissBtn().disabled).toBe(true);
    expect(skipBtn().disabled).toBe(false);

    await act(async () => { reqWork.resolve({ effects: [] }); });
    expect(startBtn().disabled).toBe(false);
    expect(dismissBtn().disabled).toBe(false);

    await click('botGroup.plan.skipTurn');
    expect(skipBtn().disabled).toBe(true);
    expect(skipBtn().textContent).toBe('groupChat.plan.skippingTurn');
    expect(startBtn().disabled).toBe(false);
    expect(dismissBtn().disabled).toBe(false);

    await act(async () => { reqTalk.resolve({ effects: [] }); });
    expect(skipBtn().disabled).toBe(false);
    expect(skipBtn().textContent).toBe('groupChat.plan.skipTurn');
  });

  it('keeps button state accurate when latest and reading panes coexist and switch', async () => {
    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => { rafQueue.push(cb); return rafQueue.length; }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;
    try {
      const olderMessages = [
        makeMessage('m1', 1, { content: 'Old 1' }),
        makeMessage('m2', 2, { content: 'Old 2' }),
        makeMessage('re-old', 3, { kind: 'round-end', authorKind: 'system', authorBotId: null, authorName: '', content: '' }),
      ];
      const latestMessages = [
        makeMessage('m50', 50, { content: 'Latest 50' }),
        makeMessage('m51', 51, { content: 'Latest 51' }),
        makeMessage('re-latest', 52, { kind: 'round-end', authorKind: 'system', authorBotId: null, authorName: '', content: '' }),
      ];
      const data = makeGroup({
        readSequence: '1',
        hasMoreBefore: true,
        pageOldestSequence: 50,
        messages: latestMessages,
        round: { status: 'idle', canContinue: true, speakers: [] },
      });
      const continueReq = Promise.withResolvers<unknown>();
      h.chat = makeChat(data, {
        threadMeta: { shares: {}, readSeq: '1' },
        loadReadingPage: vi.fn(async () => ({
          messages: olderMessages,
          plans: [],
          next: '3',
        })),
      });
      h.chat.act.mockReturnValueOnce(continueReq.promise);

      await renderScreen();
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      while (rafQueue.length > 0) {
        const next = rafQueue.shift()!;
        await act(async () => { next(performance.now()); });
      }

      const readingButtons = allById('botGroup.continue') as HTMLButtonElement[];
      expect(readingButtons.length).toBe(2);
      expect(readingButtons.every(b => !b.disabled)).toBe(true);

      const visibleContinue = readingButtons.find(b => !b.closest('[data-hidden-pane="true"]'))!;
      expect(visibleContinue).toBeDefined();
      await click(visibleContinue);

      const allAfterClick = allById('botGroup.continue') as HTMLButtonElement[];
      expect(allAfterClick.every(b => b.disabled && b.getAttribute('aria-busy') === 'true')).toBe(true);

      const jumpBtn = byId('botGroup.newMessages') ?? byId('botGroup.jumpToLatest');
      expect(jumpBtn).not.toBeNull();
      await click(jumpBtn!);

      const visibleLatestContinue = (allById('botGroup.continue') as HTMLButtonElement[])
        .find(b => !b.closest('[data-hidden-pane="true"]'))!;
      expect(visibleLatestContinue).toBeDefined();
      expect(visibleLatestContinue.disabled).toBe(true);
      expect(visibleLatestContinue.getAttribute('aria-busy')).toBe('true');

      await act(async () => { continueReq.resolve({ effects: [] }); });
      const visibleAfterResolve = (allById('botGroup.continue') as HTMLButtonElement[])
        .find(b => !b.closest('[data-hidden-pane="true"]'))!;
      expect(visibleAfterResolve.disabled).toBe(false);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
    }
  });

  it('redraws only the mounted window on click and adds zero extra redraws during streaming updates', async () => {
    const messages = Array.from({ length: 12 }, (_, idx) =>
      makeMessage(`m${idx + 1}`, idx + 1, { content: `Message ${idx + 1}` }));
    messages.push(makeMessage('re-end', 13, { kind: 'round-end', authorKind: 'system', authorBotId: null, authorName: '', content: '' }));
    const data = makeGroup({ messages, round: { status: 'idle', canContinue: true, speakers: [] } });
    const pendingContinue = Promise.withResolvers<unknown>();
    const chat = makeChat(data);
    chat.act.mockReturnValueOnce(pendingContinue.promise);
    h.chat = chat;

    await renderScreen();
    const initialExtraData = h.lastExtraData;

    const streamingData1: BotGroupRemoteChatData = {
      ...data,
      round: {
        status: 'running',
        canContinue: false,
        speakers: [{ botId: 'mimi', sessionId: 's1', activity: 'reply', executionStatus: 'running', threadRootId: null }],
      },
    };
    h.chat = { ...chat, state: { kind: 'ready' as const, group: streamingData1 } };
    await renderScreen();
    expect(h.lastExtraData).toBe(initialExtraData);

    const streamingData2: BotGroupRemoteChatData = {
      ...streamingData1,
      round: {
        status: 'running',
        canContinue: false,
        speakers: [{ botId: 'mimi', sessionId: 's1', activity: 'reply', executionStatus: 'running', threadRootId: null }],
      },
    };
    h.renderItemCalls = 0;
    h.chat = { ...chat, state: { kind: 'ready' as const, group: streamingData2 } };
    await renderScreen();
    expect(h.lastExtraData).toBe(initialExtraData);

    h.chat = { ...chat, state: { kind: 'ready' as const, group: data } };
    await renderScreen();
    const mountedRows = host.querySelectorAll('[data-testid="botGroup.message.bot"], [data-testid="botGroup.roundEnd"]').length;
    expect(mountedRows).toBeGreaterThan(0);
    h.renderItemCalls = 0;
    await click('botGroup.continue');
    expect(h.lastExtraData).not.toBe(initialExtraData);
    expect(h.renderItemCalls).toBe(mountedRows);
    expect(h.renderItemCalls).toBeLessThanOrEqual(messages.length);
    await act(async () => { pendingContinue.resolve({ effects: [] }); });
  });

  it('bounds click redraws to the virtualized window in a 200-message long group chat without stalling', async () => {
    vi.useFakeTimers();
    const longMessages = Array.from({ length: 199 }, (_, idx) =>
      makeMessage(`lm-${idx + 1}`, idx + 1, { content: `Long chat line ${idx + 1}` }));
    longMessages.push(makeMessage('re-long', 200, { kind: 'round-end', authorKind: 'system', authorBotId: null, authorName: '', content: '' }));
    const longGroup = makeGroup({ id: 'g-long', messages: longMessages, round: { status: 'idle', canContinue: true, speakers: [] } });
    const pendingLong = Promise.withResolvers<unknown>();
    h.chat = makeChat(longGroup);
    h.chat.act.mockReturnValueOnce(pendingLong.promise);

    await renderScreen({ groupId: 'g-long' });
    await act(async () => { vi.advanceTimersByTime(100); });
    vi.useRealTimers();
    const continueBtn = byId('botGroup.continue') as HTMLButtonElement | null;
    expect(continueBtn).not.toBeNull();
    const mountedBefore = host.querySelectorAll('[data-testid="botGroup.message.bot"], [data-testid="botGroup.roundEnd"]').length;
    expect(mountedBefore).toBeGreaterThan(0);
    expect(mountedBefore).toBeLessThan(30);

    h.renderItemCalls = 0;
    h.renderItemKeys = [];
    const startedAt = performance.now();
    await click('botGroup.continue');
    const clickMs = performance.now() - startedAt;
    const mountedAfter = host.querySelectorAll('[data-testid="botGroup.message.bot"], [data-testid="botGroup.roundEnd"]').length;

    expect((byId('botGroup.continue') as HTMLButtonElement).disabled).toBe(true);
    expect(mountedAfter).toBe(mountedBefore);
    expect(h.renderItemCalls).toBe(mountedAfter);
    expect(new Set(h.renderItemKeys).size).toBe(mountedAfter);
    expect(h.renderItemCalls).toBeLessThan(30);
    expect(clickMs).toBeLessThan(500);
    await act(async () => { pendingLong.resolve({ effects: [] }); });
  });

  it('disables mounted continue button immediately when going offline and re-enables it on reconnect without new messages', async () => {
    vi.useFakeTimers();
    const group = makeGroup({ id: 'g-online' });
    const chat = makeChat(group, { online: true });
    h.chat = chat;

    await renderScreen({ groupId: 'g-online' });
    const btn = () => byId('botGroup.continue') as HTMLButtonElement | null;
    expect(btn()?.disabled).toBe(false);

    h.chat = { ...chat, online: false };
    await renderScreen({ groupId: 'g-online' });
    expect(btn()?.disabled).toBe(true);
    await act(async () => { btn()!.click(); });
    expect(chat.act).not.toHaveBeenCalled();

    h.chat = { ...chat, online: true };
    await renderScreen({ groupId: 'g-online' });
    expect(btn()?.disabled).toBe(false);
    await click('botGroup.continue');
    expect(chat.act).toHaveBeenCalledTimes(1);
    expect(chat.act).toHaveBeenCalledWith('continue');
    await act(async () => { vi.advanceTimersByTime(150); });
  });

  it('shows thread shared-to-main notice when threadMeta.shares arrives late and avoids redraws on equal-content new shares objects', async () => {
    vi.useFakeTimers();
    const rootMsg = makeMessage('root-1', 1, { content: 'Root', replyCount: 2 });
    const reply1 = makeMessage('reply-1', 2, { threadRootId: 'root-1', content: 'First thread reply' });
    const reply2 = makeMessage('reply-2', 3, { threadRootId: 'root-1', content: 'Second thread reply' });
    const group = makeGroup({
      id: 'g-shares',
      messages: [rootMsg, reply1, reply2],
      round: { status: 'idle', canContinue: false, speakers: [] },
    });
    const chat = makeChat(group, { threadMeta: { shares: {} } });
    h.chat = chat;

    await renderScreen({ groupId: 'g-shares', threadRootId: 'root-1' });
    expect(byId('botGroup.thread.shared.reply-1')).toBeNull();

    const extraBeforeShare = h.lastExtraData;
    h.renderItemCalls = 0;
    h.chat = { ...chat, threadMeta: { shares: {} } };
    await renderScreen({ groupId: 'g-shares', threadRootId: 'root-1' });
    expect(h.lastExtraData).toBe(extraBeforeShare);
    expect(h.renderItemCalls).toBe(0);

    h.chat = { ...chat, threadMeta: { shares: { 'reply-1': { messageId: 'main-99', bySelf: true } } } };
    await renderScreen({ groupId: 'g-shares', threadRootId: 'root-1' });
    const notice = byId('botGroup.thread.shared.reply-1') as HTMLButtonElement | null;
    expect(notice).not.toBeNull();
    expect(notice?.disabled).toBe(false);
    expect(notice?.textContent).toBe('groupChat.thread.postedSelf');

    const extraAfterShare = h.lastExtraData;
    h.renderItemCalls = 0;
    h.chat = { ...chat, threadMeta: { shares: { 'reply-1': { messageId: 'main-99', bySelf: true } } } };
    await renderScreen({ groupId: 'g-shares', threadRootId: 'root-1' });
    expect(h.lastExtraData).toBe(extraAfterShare);
    expect(h.renderItemCalls).toBe(0);

    h.chat = {
      ...chat,
      threadMeta: {
        shares: {
          'reply-1': { messageId: 'main-99', bySelf: true },
          'reply-2': { messageId: 'main-100', bySelf: false },
        },
      },
    };
    await renderScreen({ groupId: 'g-shares', threadRootId: 'root-1' });
    expect(byId('botGroup.thread.shared.reply-2')?.textContent).toBe('groupChat.thread.postedOther');

    const extraTwoShares = h.lastExtraData;
    h.renderItemCalls = 0;
    h.chat = {
      ...chat,
      threadMeta: {
        shares: {
          'reply-2': { messageId: 'main-100', bySelf: false },
          'reply-1': { messageId: 'main-99', bySelf: true },
        },
      },
    };
    await renderScreen({ groupId: 'g-shares', threadRootId: 'root-1' });
    expect(h.lastExtraData).toBe(extraTwoShares);
    expect(h.renderItemCalls).toBe(0);
    await act(async () => { vi.advanceTimersByTime(150); });
  });

  it('adds zero extra redraws during streaming updates when online and sharedReplies content are unchanged', async () => {
    vi.useFakeTimers();
    const group = makeGroup({ id: 'g-stream-stable' });
    const chat = makeChat(group, {
      online: true,
      threadMeta: { shares: { m2: { messageId: 'main-5', bySelf: false } } },
    });
    h.chat = chat;

    await renderScreen({ groupId: 'g-stream-stable' });
    const stableExtra = h.lastExtraData;

    const sameShares = { m2: { messageId: 'main-5', bySelf: false } };
    const streaming1: BotGroupRemoteChatData = {
      ...group,
      round: {
        status: 'running',
        canContinue: false,
        speakers: [{ botId: 'mimi', sessionId: 's1', activity: 'reply', executionStatus: 'running', threadRootId: null }],
      },
    };
    h.chat = {
      ...chat,
      state: { kind: 'ready' as const, group: streaming1 },
      threadMeta: { shares: sameShares },
    };
    await renderScreen({ groupId: 'g-stream-stable' });
    expect(h.lastExtraData).toBe(stableExtra);

    const streaming2: BotGroupRemoteChatData = {
      ...streaming1,
      round: {
        status: 'running',
        canContinue: false,
        speakers: [{ botId: 'mimi', sessionId: 's1', activity: 'reply', executionStatus: 'running', threadRootId: null }],
      },
    };
    h.renderItemCalls = 0;
    h.chat = {
      ...chat,
      state: { kind: 'ready' as const, group: streaming2 },
      threadMeta: { shares: sameShares },
    };
    await renderScreen({ groupId: 'g-stream-stable' });
    const callsWithSameShares = h.renderItemCalls;
    expect(h.lastExtraData).toBe(stableExtra);

    const streaming3: BotGroupRemoteChatData = {
      ...streaming2,
      round: {
        status: 'running',
        canContinue: false,
        speakers: [{ botId: 'mimi', sessionId: 's1', activity: 'reply', executionStatus: 'running', threadRootId: null }],
      },
    };
    h.renderItemCalls = 0;
    h.chat = {
      ...chat,
      state: { kind: 'ready' as const, group: streaming3 },
      threadMeta: { shares: { m2: { messageId: 'main-5', bySelf: false } } },
    };
    await renderScreen({ groupId: 'g-stream-stable' });
    expect(h.lastExtraData).toBe(stableExtra);
    expect(h.renderItemCalls).toBe(callsWithSameShares);
    await act(async () => { vi.advanceTimersByTime(150); });
  });
});
