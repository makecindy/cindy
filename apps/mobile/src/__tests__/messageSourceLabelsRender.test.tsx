// @vitest-environment jsdom
import { WallpaperContext, wallpaperRaisedFill, wallpaperTableSurface } from '@/theme/wallpaper';
import { palettes, type ThemeMode } from '@/theme/tokens';
import { act, createElement, useContext, useImperativeHandle, useMemo, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Platform } from "react-native";
import { MessageHistoryActive, MessageHistoryPositioning as LongReplyHistoryPositioning } from "@/session/messageHistoryActivity";
import { PaneViewportProvider } from '@/platform/AdaptiveWindowContext';
import { SettledPaneEdgeProvider } from '@/session/sessionPaneMotion';
import { MessageListKeepKeyboardContext } from '@/session/messageListReveal';
import { getMobileMessageWebViewMetrics, resetMobileMessageWebViewMetrics } from "@/session/mobileMessageWebViewMetrics";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
vi.mock('react-native-reanimated', async () => ({
  default: { View: (await import('react-native')).View },
}));

import { usePreviewChromeFrame } from '@/session/usePreviewChromeFrame';
vi.mock('@/session/usePreviewChromeFrame', () => ({ usePreviewChromeFrame: vi.fn(() => ({
  top: 0, bottom: 0, left: 12, right: 12, contentTop: 48,
  documentContentTop: 64, documentHeaderHeight: 64, sharedStatusRow: false,
})) }));
vi.mock('@/i18n/locales/es', () => ({ default: {} }));
vi.mock('@/i18n/locales/fr', () => ({ default: {} }));
vi.mock('@/i18n/locales/de', () => ({ default: {} }));
vi.mock('@/i18n/locales/pt-PT', () => ({ default: {} }));
vi.mock('@/i18n/locales/pt-BR', () => ({ default: {} }));
vi.mock('@/i18n/locales/zh-Hant-x-lzh', () => ({ default: {} }));
vi.mock('@/i18n/locales/zh-Hans-x-lzh', () => ({ default: {} }));
vi.mock('@/i18n/locales/zh-TW', () => ({ default: {} }));
vi.mock('@/i18n/locales/ja', () => ({ default: {} }));
vi.mock('@/i18n/locales/ko', () => ({ default: {} }));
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
const nativeSaveHarness = vi.hoisted(() => ({
  saveFileAs: undefined as undefined | ((...args: unknown[]) => Promise<string>),
}));
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: (name?: string) => name === 'CindyIncomingShare' && nativeSaveHarness.saveFileAs
    ? { saveFileAs: nativeSaveHarness.saveFileAs }
    : null,
  requireNativeViewManager: () => () => null,
}));
vi.mock('@/session/NativeVideoPlayer', () => ({ NativeVideoPlayer: () => null }));
vi.mock('@/session/NativePreviewModal', () => ({ NativePreviewModal: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/session/SheetModal', () => ({ SheetModal: () => null }));
const subagentSheet = vi.hoisted(() => vi.fn(() => null));
vi.mock('@/session/PiSubagentControlSheet', () => ({ PiSubagentControlSheet: subagentSheet }));
vi.mock('@/plugins/PluginNativeIntent', () => ({ PluginNativeIntent: () => null }));
vi.mock('@/plugins/PluginModelPicker', () => ({ PluginModelPicker: () => null }));

const a11y = vi.hoisted(() => ({ screenReader: null as null | ((enabled: boolean) => void), systemMenu: false }));
const openExternalUrl = vi.hoisted(() => vi.fn(async (_url: string) => undefined));
import { MessageListVisibilityContext, type MessageListVisibility } from '@/session/messageListVisibility';
import { ReplyReadAloudContext } from '@/voice-call/ReplyReadAloudContext';
const viewportHarness = vi.hoisted(() => ({
  list: null as any,
  scrollToOffset: vi.fn(),
  contentLength: undefined as number | undefined,
  visibility: null as MessageListVisibility | null,
  bottom: 800,
  finishReveal: null as any,
  markdownBodyLayout: undefined as ((event: { nativeEvent: { layout: { width: number; height: number } } }) => void) | undefined,
  renders: 0,
  captureNativeOpacity: false,
  memoizedCells: false,
  window: { width: 402, height: 874, scale: 3, fontScale: 1 },
  windowListeners: new Set<() => void>(),
  opacityTargets: new Set<HTMLElement>(),
  onAmount: undefined as ((row: { key: string; size: number; scrollSize: number; sizeVisible: number }) => void) | undefined,
}));

vi.mock("react-native", async () => {
  const React = await import("react");
  const view = ({ children, testID, accessibilityLabel, accessibilityHint, onLayout, onLongPress, onPress, disabled, selectable, style, nativeRef, nativeText,
    collapsable, importantForAccessibility, hitSlop }: any) => {
    if (testID === 'message.markdownBody') viewportHarness.markdownBodyLayout = onLayout;
    const layoutStyle = Object.assign({}, ...[typeof style === 'function' ? style({ pressed: false }) : style].flat(Infinity).filter(Boolean));
    return React.createElement(
      "div",
      {
        ref: nativeRef,
        "data-testid": testID,
        "data-keeps-native-view": collapsable === false || (importantForAccessibility ?? 'auto') !== 'auto' ? '' : undefined,
        "data-native-text": nativeText,
        "data-font-size": layoutStyle.fontSize,
        "data-line-height": layoutStyle.lineHeight,
        "data-reading-fill": wall.mode ? layoutStyle.backgroundColor : undefined,
        "data-reading-ink": wall.mode ? layoutStyle.color : undefined,
        "data-min-height": layoutStyle.minHeight,
        "data-frame-height": layoutStyle.height,
        "data-hit-slop": JSON.stringify(hitSlop),
        "data-padding-left": layoutStyle.paddingLeft,
        "data-margin-horizontal": layoutStyle.marginHorizontal,
        "data-margin-bottom": layoutStyle.marginBottom,
        "data-padding-horizontal": layoutStyle.paddingHorizontal,
        "data-padding-bottom": layoutStyle.paddingBottom,
        ...(testID === "message.audioAttachmentCard" ? {
          "data-set-width": layoutStyle.width,
          "data-align": layoutStyle.alignSelf,
        } : {}),
        ...(selectable !== undefined ? { "data-selectable": String(selectable) } : {}),
        "aria-label": accessibilityLabel,
        ...(accessibilityHint ? { "data-hint": accessibilityHint } : {}),
        ...(onLongPress ? { onContextMenu: () => onLongPress() } : {}),
        ...(onPress ? { onClick: disabled ? undefined : onPress } : {}),
        ...(disabled ? { 'aria-disabled': true } : {}),
      },
      children,
    );
  };
  class Value {
    constructor(public value: number) {}
    interpolate() {
      return 0;
    }
    setValue() {}
    stopAnimation() {}
  }
  function AnimatedView(props: any) {
    const nativeRef = React.useRef<HTMLElement>(null);
    React.useLayoutEffect(() => {
      const style = Object.assign({}, ...[props.style].flat(Infinity).filter(Boolean));
      if (viewportHarness.captureNativeOpacity && nativeRef.current && style.opacity !== undefined) {
        viewportHarness.opacityTargets.add(nativeRef.current);
      }
    });
    return view({ ...props, nativeRef });
  }
  return {
    View: (props: any) => {
      React.useLayoutEffect(() => {
        if (props.testID === 'message.mathFormula' || props.testID === 'message.mermaidDiagram') {
          props.onLayout?.({ nativeEvent: { layout: { width: 360 } } });
        }
      }, [props.testID, props.onLayout]);
      return view({ ...props, nativeRef: props.ref });
    },
    Text: (props: any) => view({ ...props, nativeText: true }),
    Pressable: view,
    ScrollView: view,
    Modal: () => null,
    Image: Object.assign(view, { getSize() {} }),
    ActivityIndicator: view,
    Animated: {
      Value,
      View: AnimatedView,
      Text: view,
      createAnimatedComponent: (c: any) => c,
      timing: () => ({
        start(callback: any) {
          viewportHarness.finishReveal = callback;
        },
        stop() {},
      }),
      loop: () => ({ start() {}, stop() {} }),
      sequence: () => ({ start() {}, stop() {} }),
    },
    AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
    Platform: { OS: "ios", select: (s: any) => s.ios ?? s.default },
    StyleSheet: {
      create: (s: any) => s,
      flatten: (s: any) => s,
      hairlineWidth: 1,
    },
    Easing: { linear: (n: number) => n, bezier: () => (n: number) => n },
    AccessibilityInfo: {
      isScreenReaderEnabled: () => Promise.resolve(false),
      isReduceMotionEnabled: () => Promise.resolve(false),
      addEventListener: (_event: string, listener: (enabled: boolean) => void) => {
        a11y.screenReader = listener;
        return { remove() {} };
      },
    },
    Alert: {},
    Linking: { openURL: openExternalUrl },
    StatusBar: {},
    Dimensions: {
      get: () => viewportHarness.window,
      addEventListener: (_event: string, listener: () => void) => {
        viewportHarness.windowListeners.add(listener);
        return { remove: () => viewportHarness.windowListeners.delete(listener) };
      },
    },
    useWindowDimensions: () => ({
      width: 402,
      height: 874,
      scale: 3,
      fontScale: 1,
    }),
  };
});
vi.mock("@legendapp/list/react-native", () => ({
  useSyncLayout: () => () => {},
  LegendList: ({ data, renderItem, ref, ...props }: any) => {
    viewportHarness.visibility = useContext(MessageListVisibilityContext);
    viewportHarness.renders += 1;
    viewportHarness.list = { ...props, data };
    useImperativeHandle(ref, () => ({
      getNativeScrollRef: () => ({ getBoundingClientRect: () => ({ top: 0, bottom: viewportHarness.bottom }) }),
      scrollToEnd() {},
      scrollToOffset: viewportHarness.scrollToOffset,
      scrollToIndex() {},
      getState() {
        const { contentLength, bottom } = viewportHarness;
        return contentLength === undefined ? undefined : {
          data, contentLength, scrollLength: bottom,
          positionAtIndex: (index: number) => index * 300,
          positionByKey: (key: string) => data.findIndex((item: any) => item.key === key) * 300,
          sizeAtIndex: () => 100,
        };
      },
    }));
    return useMemo(() => data.map((item: any, index: number) =>
      createElement("section", { key: item.key }, renderItem({ item, index })),
    ), [data, props.extraData, viewportHarness.memoizedCells ? null : renderItem]);
  },
  useRecyclingState: (initial: any) => useState(initial),
  useViewabilityAmount: (callback: typeof viewportHarness.onAmount) => { viewportHarness.onAmount = callback; },
  useViewability: () => {},
}));
vi.mock("lucide-react-native", () => ({
  ArrowDown: () => createElement("span", { "data-testid": "audio-fetch-icon" }),
  CornerDownLeft: () => null,
  CornerDownRight: () => null,
  Terminal: () => null,
  Stethoscope: () => null,
  Mail: () => null, CalendarDays: () => null, Folder: () => null, ChartColumn: () => null, Info: () => null, Clock: () => null, MapPin: () => null, Coffee: () => null, Image: () => null, Users: () => null, Star: () => null,
  Database: () => null,
  FileArchive: () => null,
  FileAudio: () => null,
  FileChartColumn: () => null,
  FileCode: () => null,
  FileImage: () => null,
  FileSpreadsheet: () => null,
  FileText: () => null,
  FileVideo: () => null,
  ArrowLeftRight: () => null,
  ArrowUp: () => null,
  Bot: () => null,
  Check: () => null,
  ChevronDown: () => null,
  ChevronRight: () => null,
  ChevronUp: () => null,
  Circle: () => null,
  CircleAlert: () => null,
  CircleCheck: () => null,
  CircleDashed: () => null,
  CircleMinus: () => null, CircleStop: () => null, CircleX: () => null,
  Copy: () => null,
  Download: () => null,
  Ellipsis: () => null,
  RotateCw: () => null,
  Square: ({ color }: { color: string }) => <span data-stop-color={color} />,
  Volume2: ({ color }: { color: string }) => <span data-read-color={color} />,
  Pencil: () => null,
  ExternalLink: () => null,
  File: () => null,
  Ghost: () => null,
  Layers: () => null,
  MessageSquare: () => null,
  Monitor: () => null,
  Smartphone: () => null,
  ListTodo: () => null,
  LoaderCircle: () => null,
  PencilLine: () => null,
  RefreshCw: () => createElement("span", { "data-testid": "retry-icon" }),
  Play: () => createElement("span", { "data-testid": "play-icon" }),
  Send: () => null,
  Share: () => null,
  Sparkles: () => null,
  Split: () => null,
  Timer: () => null,
  Trash2: () => null,
  TriangleAlert: () => null,
  Undo2: () => null,
  X: () => null,
}));
vi.mock("react-native-svg", () => Object.fromEntries(
  ["default", "Path", "Rect", "Ellipse", "Polygon", "Polyline", "Line", "Circle", "Text", "TSpan"].map(name => [name, () => null]),
));
vi.mock("react-native-uitextview", async () => {
  const { Text } = await import('react-native');
  return { UITextView: (props: any) => createElement('div', {
    'data-native-text-view': true,
    'data-width': Object.assign({}, ...[props.style].flat(Infinity).filter(Boolean)).width,
    'data-selection-menu-label': props.menuActionLabel,
    'data-side-chat-menu-label': props.sideChatMenuActionLabel,
    ...(props.onMenuAction ? { onDoubleClick: (event: any) => {
      event.stopPropagation();
      props.onTextLayout({ nativeEvent: { lines: [event.currentTarget.textContent] } });
      props.onMenuAction({ nativeEvent: { target: 1, start: 1, end: 3 } });
    } } : {}),
    ...(props.onSideChatMenuAction ? { onContextMenu: (event: any) => {
      event.stopPropagation();
      props.onTextLayout({ nativeEvent: { lines: [event.currentTarget.textContent] } });
      props.onSideChatMenuAction({ nativeEvent: { target: 1, start: 1, end: 3 } });
    } } : {}),
  }, createElement(Text, props)) };
});
const previewEvents = vi.hoisted(() => new Map<string, {
  onLoad: (event: { source: { width: number; height: number } }) => void;
  onDisplay: () => void;
  onError: () => void;
  contentFit: string;
}>());
vi.mock("expo-image", () => ({ Image: (props: any) => {
  if (props.source?.uri) previewEvents.set(props.source.uri, props);
  return null;
} }));
vi.mock("react-native-webview", () => ({ WebView: () => null }));
vi.mock("expo-router", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useFocusEffect: vi.fn(),
  useNavigation: () => ({ isFocused: () => true, addListener: () => () => {} }),
}));
vi.mock("@/device-link/DeviceLinkContext", () => ({
  useDeviceLink: () => ({
    status: "offline",
    connectionEpoch: 0,
    getPresenceAvailability: () => false,
    invoke: vi.fn(),
    openLink: vi.fn(),
  }),
  subscribeRemoteBotChanges: () => () => {},
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
const wall = vi.hoisted(() => ({ mode: null as ThemeMode | null }));
vi.mock("@/theme", async () => {
  const tokens = await import("@/theme/tokens");
  const colors = new Proxy({}, { get: () => "#777777" });
  return {
    ...tokens,
    monoFont: "monospace",
    useTheme: () => ({ colors: wall.mode ? tokens.palettes[wall.mode] : colors, mode: wall.mode ?? "light" }),
    useThemedStyles: (make: any) => make(wall.mode ? tokens.palettes[wall.mode] : colors),
  };
});
vi.mock("@/components/AppText", async () => ({
  Text: (await import("react-native")).Text,
  MAX_FONT_SIZE_MULTIPLIER: 2,
}));
vi.mock("@/auth/AuthContext", () => ({
  useAuth: () => ({ accountGeneration: 1 }),
}));
const pluginCardHarness = vi.hoisted(() => {
  let value: Record<string, unknown> = {};
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    set: (next: Record<string, unknown>) => { value = next; for (const listener of [...listeners]) listener(); },
  };
});
vi.mock("@/session/usePluginResultCard", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    usePluginResultCard: () => useSyncExternalStore(pluginCardHarness.subscribe, pluginCardHarness.get, pluginCardHarness.get),
    useSessionPluginResource: () => ({ title: "Art" }),
  };
});
vi.mock("@/session/remoteMediaDiskCacheExpo", () => ({
  downloadRemoteMediaShareTemp: vi.fn(),
}));
vi.mock("@/hooks/useReduceMotion", () => ({
  useReduceMotionEnabled: () => true,
}));
vi.mock("@/platform/chrome", () => ({
  NativePullDownMenu: ({ children, actions, onAction, testID }: any) => testID === 'preview.moreMenu'
    ? <div>{children}{actions.map(({ id }: { id: string }) => (
        <button key={id} data-action={id} onClick={() => onAction(id)} />
      ))}</div>
    : children,
  showActionMenu: vi.fn(),
  usesNativePullDownMenu: () => false,
  usesSystemActionMenu: () => a11y.systemMenu,
}));
vi.mock("@/session/MobileComposerInputRow", () => ({
  MobileComposerInputRow: () => null,
  MOBILE_COMPOSER_VOICE_ANCHOR_RIGHT: 0,
  MOBILE_COMPOSER_CONTROL_SIZE: 44,
}));
const lightboxHarness = vi.hoisted(() => ({ props: null as null | Record<string, any> }));
vi.mock("@/session/ImageLightbox", () => ({
  ImageLightbox: (props: Record<string, any>) => {
    lightboxHarness.props = props;
    return <div data-testid="imageLightbox" data-url={props.initialUrl} />;
  },
}));
vi.mock('@/session/McpAppCard', () => ({
  McpAppCard: ({ clientId }: { clientId: string }) => {
    const keepKeyboard = useContext(MessageListKeepKeyboardContext);
    const release = useRef<(() => void) | undefined>(undefined);
    if (clientId !== 'detached-form') return null;
    return <input data-testid="mock.inlineEditor" onFocus={() => { release.current = keepKeyboard?.(); }}
      onBlur={() => { release.current?.(); release.current = undefined; }} />;
  },
}));
vi.mock("expo-file-system", () => ({ Directory: class {}, File: class {}, Paths: {} }));
vi.mock("@/session/mediaPlayerWebView", () => ({
  RemoteMediaPlayerWebView: () => null,
}));
vi.mock("@/session/MessageActionSheet", () => ({
  MessageActionSheet: ({ items, onAction }: any) =>
    createElement("div", {
      "data-menu-items": items.map((item: any) => item.id).join(","),
      onClick: items.some((item: any) => item.id === "delete") ? () => onAction("delete") : undefined,
    }),
}));
vi.mock("@/session/AuthorizationMessageCard", () => ({
  AuthorizationMessageCard: () => null,
}));
vi.mock("@/session/CompanionMessageActions", () => ({
  CompanionMessageActions: ({ actions, onAction, readButton }: any) =>
    createElement("div", { "data-testid": "companion.messageActions", "data-actions": actions.map(({ id }: { id: string }) => id).join(",") },
      readButton,
      actions.some((action: any) => action.id === "add-to-chat")
        ? createElement("button", { "data-testid": "companion.messageReply", onClick: () => onAction("add-to-chat") })
        : null,
      actions.filter((action: any) => action.id === "thread").map((action: any) =>
        createElement("button", {
          key: action.id,
          "data-testid": "companion.messageThread",
          disabled: action.disabled,
          onClick: () => onAction(action.id),
        }, action.title))),
}));
vi.mock("@/session/CompanionMessageCard", () => ({
  CompanionMessageCard: () => null,
}));
const pendingBubbleHarness = vi.hoisted(() => ({ longMessage: false, sentInlineText: null as string | null }));
vi.mock("@/session/PendingSendBubble", () => ({
  PendingSendBubble: ({ item, renderText }: {
    item: { clientId: string; text: string };
    renderText: (text: string, index: number, longMessage: boolean) => ReactNode;
  }) => {
    const body = pendingBubbleHarness.sentInlineText ?? item.text;
    return createElement("div", { "data-testid": `pendingSend.body.${item.clientId}` },
      body ? renderText(body, 0, pendingBubbleHarness.longMessage) : null);
  },
}));
vi.mock("@/session/messageActions", async (original) => ({
  ...(await original<object>()),
  copyMessageText: vi.fn(),
  writeClipboardText: vi.fn(),
}));

import { i18n } from "@/i18n";
import { ReadingScaleContext } from "@/theme/ReadingScaleContext";
import { expandGhostCommand, splitGhostDirective } from "@cindy/maker-shared/ghost-command";
import { createMobileMakerTransport, type RemoteInvoke } from "@/device-link/mobileMakerTransport";
import { AttachmentStrip, COMPANION_AVATAR_SIZE, MarkdownBody, MessagePayloadModal, MessageRenderer, type MobileMessageEditDraft } from "@/session/MessageRenderer";
import { BotGroupMarkdownText } from '@/session/BotGroupMessageText';
import { composerDocumentProjectedText, serializeComposerDocument } from "@/session/composerDocument";
import { buildQueuedMessageForEngine } from "@/session/inputProjection";
import { buildMessageEditAttachments } from "@/session/messageEdit";
import { buildFilePayload, buildMediaPayload } from "@/session/messagePayload";
import { downloadRemoteMediaShareTemp } from "@/session/remoteMediaDiskCacheExpo";
import { buildMessageContentLayout } from "@/session/messageContentLayout";
import { buildMessageHierarchyLayout } from "@/session/messageHierarchyLayout";
import { clearAttachmentIntrinsicSizes } from "@/session/attachmentIntrinsicSizeCache";
import { copyMessageText, writeClipboardText } from "@/session/messageActions";
import { buildMobileMessageRenderItems } from "@/session/messageRenderModel";
import { createRemoteMediaResolveQueue } from '@/session/remoteMediaResolveQueue';
import { MessageHistoryPositioning } from '@/session/messageHistoryActivity';
import { collectConversationShareMessages } from "@/session/conversationShareMessages";
import { buildConversationShareSvgLayout } from "@/session/conversationShareSvgLayout";
import {
  buildConversationShareHtml,
  type ConversationShareWebViewColors,
} from "@/session/conversationShareWebViewHtml";
import { shareSelectionStore } from "@/session/shareSelectionStore";
import { attachCompanionStartedTasks, companionProcessItems } from "@/session/companionConversationPresentation";
import { SessionOriginBanner } from "@/session/CompanionTaskLinks";
import { remoteSessionStore, useRemoteSessionMessages } from "@/session/remoteSessionStore";
import { messageReadingPosition } from "@/session/messageReadingPosition";
import { currentMyQuestion, deriveMyQuestions } from "@/session/myQuestions";
import { providerShareHostPeer, sharedTaskGuestPeer } from '@cindy/device-link';
import type { RemoteMessage, RemoteSession } from "@/session/types";

const msg = (
  id: string,
  content: unknown,
  agentMeta: Record<string, unknown> | null,
): RemoteMessage => ({
  id,
  clientId: id,
  sessionId: "s",
  role: "user",
  content,
  toolUseId: null,
  agentMeta,
  createdAt: "2026-01-01T00:00:00Z",
});

afterEach(() => {
  previewEvents.clear();
  pendingBubbleHarness.longMessage = false;
  pendingBubbleHarness.sentInlineText = null;
});

function render(
  messages: RemoteMessage[],
  props: Record<string, unknown> = {},
): string {
  const mounted = mount(messages, props);
  const html = mounted.host.innerHTML;
  mounted.unmount();
  return html;
}

function mount(messages: RemoteMessage[], props: Record<string, unknown> = {}) {
  const items = buildMobileMessageRenderItems(messages, { isSessionStreaming: props.isSessionStreaming === true }).filter(
    (item) => item.type === "message",
  );
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => root.render(<MessageRenderer items={items} {...props} />));
  return { host,
    rerender: (nextProps: Record<string, unknown>) => act(() => root.render(<MessageRenderer items={items} {...props} {...nextProps} />)),
    unmount: () => act(() => root.unmount()) };
}

beforeAll(async () => {
  await i18n.changeLanguage("zh-CN");
});

it("keeps the plugin card retry button visible but inert while the host is offline and re-enables it in place", () => {
  const tool = { ...msg("card-call", { toolName: "mcp__cindy__ghost_call", toolUseId: "card-call" }, null), role: "tool_use" as const };
  const result = { ...msg("card-result", { xdt_card_id: "card-root" }, null), role: "tool_result" as const, toolUseId: "card-call" };
  const retry = vi.fn();
  const cardState = (offline: boolean) => ({ blocks: [{ id: "text", primitive: "markdown", fallbackMarkdown: "Parent card" }], error: true, offline, retry });
  let mounted: ReturnType<typeof mount> | undefined;
  try {
    pluginCardHarness.set(cardState(true));
    mounted = mount([], { items: buildMobileMessageRenderItems([tool, result]) });
    const card = () => mounted!.host.querySelector<HTMLElement>('[data-testid="message.pluginResultCard"]')!;
    const button = () => card().querySelector<HTMLElement>(`[aria-label="${i18n.t("message.renderer.retryPreview")}"]`)!;
    expect(card().textContent).toContain("Parent card");
    expect(button().textContent).toBe(i18n.t("message.renderer.retryPreview"));
    expect(button().getAttribute("aria-disabled")).toBe("true");
    act(() => button().click());
    expect(retry).not.toHaveBeenCalled();
    const offlineCard = card();
    const offlineButton = button();
    act(() => pluginCardHarness.set(cardState(false)));
    expect(card()).toBe(offlineCard);
    expect(button()).toBe(offlineButton);
    expect(button().hasAttribute("aria-disabled")).toBe(false);
    act(() => button().click());
    expect(retry).toHaveBeenCalledTimes(1);
  } finally {
    mounted?.unmount();
    pluginCardHarness.set({});
  }
});

it.each([
  ['android', false], ['android', true], ['ios', false], ['ios', true],
] as const)('admits only onscreen Markdown blocks beyond twenty viewports on %s (companion=%s)', (platform, companion) => {
  const originalPlatform = Platform.OS;
  Platform.OS = platform;
  vi.useFakeTimers();
  resetMobileMessageWebViewMetrics();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  const text = [
    '$$x^2$$', '', '```cindy-ui',
    JSON.stringify({ version: 1, seq: 1, op: 'create', kind: 'details', id: 'more', props: { label: 'More' } }),
    JSON.stringify({ seq: 2, op: 'create', kind: 'markdown', id: 'extra', parent: 'more', props: { text: '$$x^3$$' } }),
    '```', '', '```mermaid', 'graph TD; A-->B', '```',
  ].join('\n');
  const items = buildMobileMessageRenderItems([{ ...msg('long', text, { turnCompleted: true }), role: 'assistant' }]);
  const render = (foreground = true, active = true) => act(() => root.render(
    <LongReplyHistoryPositioning.Provider value={foreground}>
      <MessageHistoryActive.Provider value={active}>
        <MessageRenderer items={items} companion={companion} />
      </MessageHistoryActive.Provider>
    </LongReplyHistoryPositioning.Provider>,
  ));
  let offset = 0;
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const math = this.querySelector('[data-testid="message.mathFormula"]');
    return new DOMRect(0, (math ? 40 : 23700) - offset, 360, math ? 60 : 220);
  });
  const tick = (ms = 400) => act(() => { vi.advanceTimersByTime(ms); });
  const expectMounted = (math: number, mermaid: number, mounts: number) => {
    expect(getMobileMessageWebViewMetrics()).toMatchObject({ mountedByKind: { math, mermaid }, mounts });
  };
  try {
    render();
    const list = viewportHarness.list;
    expect(list.data).toHaveLength(1);
    expect(host.querySelectorAll('[data-testid="message.mathFormula"]')).toHaveLength(2);
    expect(list.viewabilityConfig.itemVisiblePercentThreshold).toBe(5);
    const report = (size: number, sizeVisible: number, key = items[0]!.key) => act(() => {
      viewportHarness.onAmount!({ key, size, sizeVisible, scrollSize: 800 });
    });
    const scroll = (y: number) => {
      offset = y;
      act(() => list.onScroll({ nativeEvent: { contentOffset: { y }, contentSize: { height: 24000 }, layoutMeasurement: { height: 800 } } }));
    };
    report(550, 5);
    report(16000, 799);
    report(24000, 0);
    report(24000, 800, 'recycled');
    tick();
    expectMounted(0, 0, 0);
    expect(rect).not.toHaveBeenCalled();
    report(16001, 800);
    tick();
    expectMounted(1, 0, 1);
    report(24000, 800);
    rect.mockClear();
    for (let step = 1; step <= 10; step++) {
      scroll(step);
      tick(5);
    }
    expect(rect).not.toHaveBeenCalled();
    tick(80);
    expect(rect).toHaveBeenCalledTimes(2);
    tick();
    expectMounted(1, 0, 1);
    scroll(12000);
    tick(80);
    expectMounted(0, 0, 1);
    scroll(23200);
    tick(79);
    expectMounted(0, 0, 1);
    tick(1);
    if (platform === 'android') expectMounted(0, 0, 1);
    tick();
    expectMounted(0, 1, 2);
    render(false);
    tick();
    expectMounted(0, 0, 2);
    render();
    tick();
    expectMounted(0, 1, 3);
    render(false, false);
    tick();
    expectMounted(0, 0, 3);
    report(24000, 0);
    render();
    tick();
    expectMounted(0, 0, 3);
  } finally {
    act(() => root.unmount());
    viewportHarness.onAmount = undefined;
    rect.mockRestore();
    resetMobileMessageWebViewMetrics();
    vi.useRealTimers();
    Platform.OS = originalPlatform;
  }
});

it.each(['light', 'dark'] as const)('keeps message and live work rows transparent over wallpaper while tinting user bubbles in %s mode', mode => {
  wall.mode = mode;
  const previousPlatform = Platform.OS;
  Platform.OS = 'android';
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  const appearance = { visibility: 100, blur: 0 };
  const items = buildMobileMessageRenderItems([
    { ...msg('question', 'Ordinary question', null), role: 'user' },
    { ...msg('answer', 'Ordinary answer\n\n| Col | Val |\n| --- | --- |\n| A | 1 |', null), role: 'assistant' },
  ], {});
  items.push({ type: 'work_group', key: 'active-work', isStreaming: true, children: [], deferred: {
    expanded: false, loading: false, failed: false, toggle: vi.fn(), retry: vi.fn(),
    lines: [
      { kind: 'thinking', key: 'thought', text: 'Reviewing the change' },
      { kind: 'tool', key: 'read', toolName: 'read', descriptor: { kind: 'generic', toolName: 'read' }, status: 'running' },
    ],
  } });
  function Conversation() {
    const defaults = useContext(WallpaperContext);
    return <WallpaperContext.Provider value={{ ...defaults, selected: 'custom', appearance }}>
      <MessageRenderer items={items} />
    </WallpaperContext.Provider>;
  }
  try {
    act(() => root.render(<Conversation />));
    const userBubble = host.querySelector<HTMLElement>('[data-testid="message.userBubble"]')!;
    expect(userBubble.textContent).toContain('Ordinary question');
    expect(userBubble.dataset.readingFill).toBe(wallpaperRaisedFill(palettes[mode].surfaceElevated, mode, appearance));
    expect(userBubble.parentElement?.closest('[data-reading-fill^="#"]')).toBeNull();
    const bubble = host.querySelector<HTMLElement>('[data-testid="message.agentBubble"]')!;
    expect(bubble.textContent).toContain('Ordinary answer');
    const tableScroll = host.querySelector<HTMLElement>('[data-testid="message.markdownTable"]')!;
    const tableSurface = wallpaperTableSurface('custom', palettes[mode], mode, appearance)!;
    const tableBox = tableScroll.firstElementChild as HTMLElement;
    expect(tableBox.dataset.readingFill).toBe(tableSurface.bodyFill);
    expect((tableBox.firstElementChild as HTMLElement).dataset.readingFill).toBe(tableSurface.headerFill);
    const work = host.querySelector<HTMLElement>('[data-testid="message.workGroupToggle"]')!;
    const steps = [...host.querySelectorAll<HTMLElement>('[data-testid="message.workLine"]')];
    expect(steps).toHaveLength(2);
    expect(steps[0]!.textContent).toContain('Reviewing the change');
    for (const row of [bubble, work, ...steps]) {
      expect(row.closest<HTMLElement>('[data-reading-fill^="#"]')).toBeNull();
    }
  } finally {
    act(() => root.unmount());
    Platform.OS = previousPlatform;
    wall.mode = null;
  }
});

it('rescales native Markdown text in place across body, heading, quote, list and code', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  const lines = ['# HeadingOne', '## HeadingTwo', 'BodySample', '> QuoteSample',
    '- ListSample', 'Before `inlineSample` after', '```txt\nBlockSample\n```'];
  const layout = buildMessageContentLayout({ screenWidth: 390 });
  const metrics = (text: string) => {
    const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      if (!walker.currentNode.textContent?.includes(text)) continue;
      const el = walker.currentNode.parentElement?.closest('[data-font-size]');
      return [Number(el?.getAttribute('data-font-size')), Number(el?.getAttribute('data-line-height'))];
    }
    throw new Error('Missing message text: ' + text);
  };
  try {
    for (const [step, multiplier] of [['md', 1], ['xl', 1.25], ['xs', 0.88]] as const) {
      act(() => root.render(<ReadingScaleContext.Provider value={step}>
        <MarkdownBody layout={layout} text={lines.join('\n\n')} selectable />
      </ReadingScaleContext.Provider>));
      for (const [sample, size, height] of [
        ['HeadingOne', 20, 28], ['HeadingTwo', 18, 28], ['BodySample', 17, 26],
        ['QuoteSample', 17, 26], ['ListSample', 17, 26], ['inlineSample', 15, 20], ['BlockSample', 15, 20],
      ] as const) expect(metrics(sample), sample).toEqual([size * multiplier, height * multiplier]);
    }
  } finally { act(() => root.unmount()); }
});

it.each([
  [320, 12], [393, 16],
] as const)('keeps subagent details inset through disclosure and live updates at %d pt', (width, inset) => {
  const previous = viewportHarness.window;
  const tool = { ...msg('spawn', { toolUseId: 'spawn', toolName: 'Task', input: { description: 'Audit', prompt: 'Check files' } }, null),
    role: 'tool_use' as const };
  const items = (active: boolean) => buildMobileMessageRenderItems([tool], { isSessionStreaming: true },
    active ? new Map([['spawn', { provider: 'claude-code', taskId: 'child', parentToolUseId: 'spawn',
      status: 'running', lastToolName: 'Read', lastToolSummary: 'report.md' }]]) : undefined);
  viewportHarness.window = { ...previous, width };
  const mounted = mount([], { items: items(false), sessionId: 's', remoteDeviceId: 'owner-device' });
  const checkButton = () => {
    const button = mounted.host.querySelector<HTMLElement>('[data-testid="message.subagentDetailOpen"]')!;
    const wrapper = button.parentElement!;
    expect(Number(wrapper.dataset.paddingHorizontal) + Number(button.dataset.marginHorizontal ?? 0)).toBe(inset);
    expect(Number(wrapper.dataset.paddingBottom) + Number(button.dataset.marginBottom ?? 0)).toBe(inset);
    expect(Number(button.dataset.minHeight)).toBeGreaterThanOrEqual(44);
  };
  const toggle = () => act(() => mounted.host.querySelector<HTMLElement>('[data-testid="message.agentTaskToggle"]')!.click());
  try {
    checkButton();
    toggle();
    expect(mounted.host.textContent).toContain('Check files');
    checkButton();
    toggle();
    expect(mounted.host.textContent).not.toContain('Check files');
    checkButton();
    mounted.rerender({ items: items(true) });
    expect(mounted.host.textContent).toContain('report.md');
    checkButton();
  } finally {
    mounted.unmount();
    viewportHarness.window = previous;
  }
});

it.each([
  ['pi', 'subagent'],
  ['codex', 'collab:spawnAgent'],
] as const)('offers %s detail only for a same-account remote task', async (provider, toolName) => {
  const tool = { ...msg(provider + '-spawn', { toolUseId: provider + '-spawn', toolName, input: { task: 'Check' } }, null),
    role: 'tool_use' as const };
  const items = buildMobileMessageRenderItems([tool], { isSessionStreaming: true });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    act(() => root.render(<MessageRenderer items={items} sessionId="s" remoteDeviceId="owner-device" parentIsPi />));
    expect(host.querySelector('[data-testid="message.subagentDetailOpen"]')).toBeTruthy();
    const toggle = host.querySelector<HTMLElement>('[data-testid="message.agentTaskToggle"]');
    expect(toggle).toBeTruthy();
    act(() => toggle?.click());
    const details = host.querySelector<HTMLElement>('[data-testid="message.subagentDetailOpen"]');
    expect(details).toBeTruthy();
    subagentSheet.mockClear();
    await act(async () => details?.click());
    expect(subagentSheet).toHaveBeenCalledWith(expect.objectContaining({
      visible: true, target: { provider, runIdOrAlias: provider + '-spawn', sessionId: 's', deviceId: 'owner-device' },
    }), undefined);
    act(() => root.render(<MessageRenderer items={items} sessionId="s"
      remoteDeviceId={sharedTaskGuestPeer('shared-task', 'guest', 'owner-device')} parentIsPi />));
    expect(host.querySelector('[data-testid="message.subagentDetailOpen"]')).toBeNull();
    act(() => root.render(<MessageRenderer items={items} sessionId="s"
      remoteDeviceId={providerShareHostPeer('provider-share', 'owner-device')} parentIsPi />));
    expect(host.querySelector('[data-testid="message.subagentDetailOpen"]')).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

it('pads the subagent detail action with the fold body padding', () => {
  const tool = { ...msg('codex-spawn', { toolUseId: 'codex-spawn', toolName: 'collab:spawnAgent', input: { task: 'Check' } }, null),
    role: 'tool_use' as const };
  const items = buildMobileMessageRenderItems([tool], { isSessionStreaming: true });
  const layout = buildMessageHierarchyLayout({ screenWidth: 402, summaryCount: 0 });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    act(() => root.render(<MessageRenderer items={items} sessionId="s" remoteDeviceId="owner-device" parentIsPi />));
    const toggle = host.querySelector<HTMLElement>('[data-testid="message.agentTaskToggle"]');
    expect(toggle).toBeTruthy();
    for (const expanded of [false, true]) {
      const action = host.querySelector<HTMLElement>('[data-testid="message.subagentDetailOpen"]');
      expect(action?.parentElement?.getAttribute('data-padding-horizontal')).toBe(String(layout.foldBodyPaddingHorizontal));
      expect(action?.parentElement?.getAttribute('data-padding-bottom')).toBe(String(layout.foldBodyPaddingBottom));
      if (!expanded) act(() => toggle?.click());
    }
  } finally {
    act(() => root.unmount());
  }
});

it('shows saved voice calls as independent disclosures in the companion timeline', () => {
  const startedAt = Date.parse('2026-11-25T07:07:00Z');
  const turns = [
    { id: 'u', role: 'user', text: '数到二十。', createdAt: startedAt, complete: true },
    { id: 'a', role: 'assistant', text: '一、二、三。', createdAt: startedAt + 1000, complete: true },
  ];
  const call = (id: string, minutes: number, seconds: number | undefined, transcript = turns) => {
    const start = startedAt + minutes * 60_000;
    return { ...msg(id, '', { voiceCall: { version: 1, callId: id, startedAt: start,
      endedAt: seconds === undefined ? undefined : start + seconds * 1000, turns: transcript, handoffs: [] } }),
      role: 'assistant' as const, createdAt: new Date(start).toISOString() };
  };
  const h = mount([call('first', 0, 23), call('empty', 6, 10, []), call('second', 12, undefined)], { companion: true });
  try {
    const buttons = Array.from(h.host.querySelectorAll<HTMLElement>('[aria-label]'))
      .filter(node => node.getAttribute('aria-label')?.startsWith('语音通话'));
    expect(buttons).toHaveLength(2);
    expect(buttons[0].textContent).toContain('0:23');
    expect(buttons[1].textContent).toContain('记录已保存');
    expect(h.host.querySelector('[data-testid="companion.timeGroup"]')).toBeNull();
    expect(h.host.textContent).not.toContain('数到二十。');
    act(() => buttons[0].click());
    expect(h.host.textContent).toContain('你数到二十。伙伴一、二、三。');
    expect(h.host.textContent?.split('数到二十。')).toHaveLength(2);
    act(() => buttons[0].click());
    expect(h.host.textContent).not.toContain('数到二十。');
  } finally { h.unmount(); }
});

it('shows every handoff state for a turn with multiple handoffs in saved voice call history', () => {
  const startedAt = Date.parse('2026-11-25T07:07:00Z');
  const callMessage = {
    ...msg('multi-call', '', {
      voiceCall: {
        version: 1,
        callId: 'multi-call',
        startedAt,
        endedAt: startedAt + 15_000,
        turns: [
          {
            id: 'u1',
            role: 'user',
            text: '查一下明天的天气，再给小王发消息说会议改到三点',
            createdAt: startedAt,
            complete: true,
          },
        ],
        handoffs: [
          { id: 'voice-task:multi-call:u1', inputId: 'u1', text: '查一下明天的天气', state: 'accepted' },
          {
            id: 'voice-task:multi-call:2:u1',
            inputId: 'u1',
            text: '给小王发消息说会议改到三点',
            state: 'failed',
          },
          { id: 'voice-task:multi-call:orphan', inputId: 'missing', text: '补发任务一', state: 'completed' },
          { id: 'voice-task:multi-call:2:orphan', inputId: 'missing', text: '补发任务二', state: 'failed' },
        ],
      },
    }),
    role: 'assistant' as const,
    createdAt: new Date(startedAt).toISOString(),
  };
  const h = mount([callMessage], { companion: true });
  try {
    const button = Array.from(h.host.querySelectorAll<HTMLElement>('[aria-label]'))
      .find(node => node.getAttribute('aria-label')?.startsWith('语音通话'));
    expect(button).toBeTruthy();
    act(() => button!.click());
    expect(h.host.textContent).toContain('查一下明天的天气 · 已交给伙伴处理');
    expect(h.host.textContent).toContain('给小王发消息说会议改到三点 · 交接失败，原话已保留');
    expect(h.host.textContent).toContain('补发任务一');
    expect(h.host.textContent).toContain('结果已返回');
    expect(h.host.textContent).toContain('补发任务二');
  } finally { h.unmount(); }
});

function mountCollapsibleQuestion(answer = 'Received', streaming = false, question = 'line\n'.repeat(20)) {
  const h = mount([msg('question', question, null),
    { ...msg('answer', answer, { turnCompleted: !streaming, isStreaming: streaming }), role: 'assistant' }],
  { isSessionStreaming: streaming });
  const list = () => viewportHarness.list;
  const jump = () => h.host.querySelector<HTMLElement>('[data-testid="message.jumpToLatestButton"]');
  const event = (height: number, y: number) => ({ nativeEvent: {
    contentOffset: { y }, contentSize: { height }, layoutMeasurement: { height: 800 },
  } });
  const resize = (height: number, index = 0) => {
    viewportHarness.contentLength = height;
    act(() => list().onItemSizeChanged({ itemKey: list().data[index].key }));
    act(() => list().onContentSizeChange(400, height));
  };
  const layout = (height: number, index = 0) => {
    resize(height, index);
    act(() => list().onScroll(event(height, 0)));
  };
  const toggle = () => act(() => h.host.querySelector<HTMLElement>('[data-testid="message.collapseToggle"]')!.click());
  act(() => list().onLayout({ nativeEvent: { layout: { height: 800 } } }));
  return { host: h.host, list, jump, layout, resize, toggle, event, unmount() {
    viewportHarness.contentLength = undefined;
    h.unmount();
  } };
}

it.each(['plugin', 'long message', 'ordinary growth'] as const)(
  'handles a disclosure resize from a short conversation: %s', kind => {
    const plugin = kind === 'plugin';
    const question = plugin ? expandGhostCommand('$art cat', [
      { manifest: { id: 'art', name: 'Art', command: 'art' }, enabled: true },
    ]) : undefined;
    const h = mountCollapsibleQuestion('Received', false, question);
    const toggle = (expanded: boolean) => {
      if (!plugin) return h.toggle();
      const label = i18n.t(expanded ? 'message.renderer.collapseRow' : 'message.renderer.expandRow', { label: 'Art' });
      const button = [...h.host.querySelectorAll('div')].find(node => node.textContent === label)!;
      act(() => button.click());
      expect(h.host.textContent?.includes('ghost_call')).toBe(!expanded);
    };
    const scroll = viewportHarness.scrollToOffset;
    try {
      h.layout(800);
      scroll.mockClear();
      if (kind !== 'ordinary growth') {
        toggle(false);
        h.resize(2000);
        expect(scroll).not.toHaveBeenCalled();
        expect(h.jump()).not.toBeNull();
        toggle(true);
        h.resize(800);
        expect(h.jump()).toBeNull();
        expect(h.list().alignItemsAtEnd).toBe(true);
      }
      h.resize(2000, 1);
      expect(scroll).toHaveBeenCalledWith({ animated: false, offset: 1200 });
    } finally {
      h.unmount();
      scroll.mockClear();
    }
  },
);

it.each([800, 801, 1100])('keeps the reply reachable after repeated question toggles at measured height %i', async expandedHeight => {
  vi.mocked(copyMessageText).mockResolvedValue('copied' as never);
  const h = mountCollapsibleQuestion();
  const { list, jump, layout, toggle } = h;
  try {
    layout(800);
    for (let cycle = 0; cycle < 2; cycle++) {
      toggle();
      expect(jump()).toBeNull();
      expect(list().alignItemsAtEnd).toBe(true);
      layout(expandedHeight);
      expect(Boolean(jump())).toBe(expandedHeight > 801);
      toggle();
      layout(800);
      expect(jump()).toBeNull();
      expect(list().alignItemsAtEnd).toBe(true);
    }
    const copy = h.host.querySelectorAll('section')[1].querySelector<HTMLElement>('[data-testid="message.copyButton"]');
    await act(async () => copy!.click());
    expect(copyMessageText).toHaveBeenCalledWith('Received');
  } finally {
    vi.mocked(copyMessageText).mockReset();
    h.unmount();
  }
});

it.each([800, 1100])('reconciles collapse after scrolling to reach the toggle at height %i', collapsedHeight => {
  const h = mountCollapsibleQuestion();
  try {
    h.layout(800);
    h.toggle();
    h.layout(1400);
    act(() => h.list().onScrollBeginDrag(h.event(1400, 300)));
    act(() => h.list().onScrollEndDrag(h.event(1400, 100)));
    h.toggle();
    h.layout(collapsedHeight);
    if (collapsedHeight > 800) {
      expect(h.jump()).not.toBeNull();
      act(() => h.jump()!.click());
    }
    expect(h.jump()).toBeNull();
    expect(h.list().alignItemsAtEnd).toBe(true);
  } finally { h.unmount(); }
});

it('does not inherit bottom follow when the reader was already browsing older messages', () => {
  const h = mountCollapsibleQuestion();
  try {
    h.layout(1400);
    act(() => h.list().onScrollBeginDrag(h.event(1400, 600)));
    act(() => h.list().onScrollEndDrag(h.event(1400, 100)));
    expect(h.jump()).not.toBeNull();
    h.toggle();
    h.layout(1700);
    h.toggle();
    h.layout(1400);
    expect(h.jump()).not.toBeNull();
    expect(h.list().alignItemsAtEnd).toBe(false);
  } finally { h.unmount(); }
});

it('releases a streaming long-reply anchor on disclosure without following subsequent reply growth', () => {
  const h = mountCollapsibleQuestion('long reply\n'.repeat(60), true);
  try {
    h.layout(2300);
    expect(h.jump()).not.toBeNull();
    expect(h.list().alignItemsAtEnd).toBe(true);
    h.toggle();
    h.layout(2700);
    h.layout(2900, 1);
    expect(h.list().alignItemsAtEnd).toBe(false);
    expect(h.jump()).not.toBeNull();
    act(() => h.jump()!.click());
    expect(h.jump()).toBeNull();
    h.layout(3100, 1);
    expect(h.jump()).toBeNull();
  } finally { h.unmount(); }
});

it('publishes viewport geometry on native scroll, list layout and content resize', () => {
  const h = mount([msg('long-row', 'Retained row', {})]);
  const measured: number[] = [];
  const list = viewportHarness.visibility!;
  const unsubscribe = list.onViewportChange(() => measured.push(list.viewport!()!.bottom));
  try {
    const callbacks = viewportHarness.list;
    viewportHarness.bottom = 600;
    act(() => callbacks.onScroll({ nativeEvent: { contentOffset: { y: 120 }, contentSize: { height: 1500 }, layoutMeasurement: { height: 600 } } }));
    viewportHarness.bottom = 400;
    act(() => callbacks.onLayout({ nativeEvent: { layout: { height: 400 } } }));
    viewportHarness.bottom = 700;
    act(() => callbacks.onContentSizeChange(400, 1800));
    expect(measured).toEqual([600, 400, 700]);
  } finally { unsubscribe(); h.unmount(); viewportHarness.bottom = 800; }
});

it('updates retained companion cells when topic replies change without new messages', () => {
  viewportHarness.memoizedCells = true;
  const open = vi.fn();
  const topics = (replyCount: number) => ({
    avatar: null, busy: false, open,
    threads: new Map([['topic-root', { rootClientId: 'topic-root', replyCount }]]),
  });
  const h = mount([{ ...msg('topic-root', 'An existing answer', { turnCompleted: true }), role: 'assistant' }],
    { companion: true, companionThreads: topics(1) });
  try {
    const row = () => h.host.querySelector('[data-testid="companion.thread.topic-root"]');
    expect(row()?.textContent).toContain(i18n.t('groupChat.thread.replyCount', { count: 1 }));
    const initial = row();
    h.rerender({ companionThreads: topics(3) });
    expect(row()).toBe(initial);
    expect(row()?.textContent).toContain(i18n.t('groupChat.thread.replyCount', { count: 3 }));
    act(() => row()!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(open).toHaveBeenCalledTimes(1);
  } finally {
    h.unmount();
    viewportHarness.memoizedCells = false;
  }
});

it('opens an agent-created private topic before its first reply', () => {
  const rootClientId = 'bot-topic-anchor:fixture';
  const open = vi.fn();
  const h = mount([{ ...msg(rootClientId, 'Review the build', { turnCompleted: true }), role: 'assistant' }], {
    companion: true, companionThreads: {
      avatar: null, busy: false, open,
      threads: new Map([[rootClientId, { rootClientId, replyCount: 0 }]]),
    },
  });
  try {
    const summary = h.host.querySelector<HTMLElement>(`[data-testid="companion.thread.${rootClientId}"]`);
    expect(summary).not.toBeNull();
    act(() => summary!.click());
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ source: expect.objectContaining({ clientId: rootClientId }) }));
  } finally {
    h.unmount();
  }
});

it('leaves the list in the same native containers when it is revealed, so a finger already on it keeps dragging', () => {
  const h = mount([msg('drag', 'Reply under the finger', null)], { scrollResetKey: 'drag-through-reveal' });
  const containers = () => {
    const found: Element[] = [];
    for (let parent = h.host.querySelector('section')!.parentElement; parent && parent !== h.host; parent = parent.parentElement) {
      if (parent.hasAttribute('data-keeps-native-view')) found.push(parent);
    }
    return found;
  };
  try {
    expect(h.host.querySelector('[data-testid="message.entryCover"]')).not.toBeNull();
    const covered = containers();
    expect(covered).not.toHaveLength(0);
    act(() => viewportHarness.finishReveal({ finished: true }));
    expect(h.host.querySelector('[data-testid="message.entryCover"]')).toBeNull();
    expect(containers()).toEqual(covered);
  } finally {
    h.unmount();
  }
});

it('keeps revealed messages visible after a late native opacity write and keyboard resize', () => {
  viewportHarness.captureNativeOpacity = true;
  viewportHarness.opacityTargets.clear();
  const h = mount([msg('opacity', 'Late reply remains visible', null)], { scrollResetKey: 'opacity-replay' });
  try {
    const row = h.host.querySelector('section')!;
    expect(row).not.toBeNull();
    expect(viewportHarness.opacityTargets.size).toBeGreaterThan(0);
    const cover = h.host.querySelector('[data-testid="message.entryCover"]');
    expect(cover).not.toBeNull();
    act(() => viewportHarness.finishReveal({ finished: true }));
    h.rerender({ bottomOverlayHeight: 320 });
    expect(h.host.querySelector('[data-testid="message.entryCover"]')).toBeNull();
    expect(h.host.contains(cover)).toBe(false);
    for (const target of viewportHarness.opacityTargets) target.style.opacity = '0';
    expect(h.host.querySelector('section')).toBe(row);
    for (let parent = row.parentElement; parent && parent !== h.host; parent = parent.parentElement) {
      expect(parent.style.opacity).not.toBe('0');
    }
  } finally {
    h.unmount();
    viewportHarness.captureNativeOpacity = false;
    viewportHarness.opacityTargets.clear();
  }
});

it.each([
  {
    name: 'actual cost',
    meta: { turnCost: { amount: 0.25, currency: 'USD', approximate: false, kind: 'actual-cost' } },
    visible: '$0.25',
    accessible: '本轮消耗 $0.25',
  },
  {
    name: 'two native costs with a same-currency media fee',
    meta: {
      userTurnCost: { amount: 2, currency: 'USD', approximate: false, kind: 'actual-cost' },
      turnUsageDetails: {
        userTurnAmounts: [
          { amount: 2, currency: 'USD', approximate: false, kind: 'actual-cost' },
          { amount: 3, currency: 'CNY', approximate: false, kind: 'actual-cost' },
        ],
        additionalCosts: [{ amount: 1, currency: 'CNY', approximate: false, kind: 'actual-cost' }],
      },
    },
    visible: '$2.00 + ¥2.00 + ¥1.00',
    accessible: '本轮消耗 $2.00 + ¥2.00 + ¥1.00',
  },
  {
    name: 'subscription value',
    meta: { turnCost: { amount: 0.25, currency: 'USD', approximate: true, kind: 'value-estimate' } },
    visible: '价值 $0.25',
    accessible: '本轮价值 $0.25',
  },
  {
    name: 'mixed value and additional fee',
    meta: {
      turnCost: { amount: 0.5, currency: 'USD', approximate: false, kind: 'actual-cost' },
      turnCostIsEstimate: true,
      turnUsageDetails: {
        additionalCosts: [{ amount: 0.25, currency: 'USD', kind: 'actual-cost' }],
      },
    },
    visible: '价值 $0.25 + $0.25',
    accessible: '本轮价值 $0.25 + $0.25',
  },
])('retains localized cost semantics for $name', ({ meta, visible, accessible }) => {
  const h = mount([{
    ...msg('cost-a11y', 'Done', { ...meta, turnCompleted: true }),
    role: 'assistant',
  }]);
  try {
    const cost = h.host.querySelector('[data-testid="message.turnCostText"]');
    expect(cost?.textContent).toBe(visible);
    expect(cost?.parentElement?.getAttribute('aria-label')).toBe(accessible);
  } finally { h.unmount(); }
});

it('diagnoses a historical execution error through the real message renderer', () => {
  const raw = 'provider mismatch api_key=private-history-value';
  const onDiagnoseError = vi.fn();
  const { host, unmount } = mount([{
    ...msg('historical-error', JSON.stringify({ message: raw }), null), role: 'error',
  }], { onDiagnoseError });
  try {
    expect(host.querySelector('[data-testid="agentError.diagnose"]')).toBeNull();
    const toggle = [...host.querySelectorAll<HTMLElement>('div')].find(
      (node) => node.textContent === i18n.t('session.tail.showErrorDetails') && node.onclick,
    );
    expect(toggle).toBeTruthy();
    act(() => toggle!.click());
    expect(host.textContent).toContain('provider mismatch');
    expect(host.textContent).not.toContain('private-history-value');
    act(() => host.querySelector<HTMLElement>('[data-testid="agentError.diagnose"]')!.click());
    expect(onDiagnoseError).toHaveBeenCalledWith(expect.objectContaining({ details: raw }));
  } finally {
    unmount();
  }
});

it('renders acp-policy-refusal explanation directly without retry button in MessageRenderer', () => {
  const refusal = 'Policy declined guest turn: 401 unauthorized token rule.';
  const onRetryError = vi.fn();
  const { host, unmount } = mount([{
    ...msg('policy-refusal-error', JSON.stringify({ message: refusal, reason: 'acp-policy-refusal' }), null),
    role: 'error',
  }], {
    onRetryError,
    retryErrorClientId: 'policy-refusal-error',
  });
  try {
    expect(host.textContent).toContain(refusal);
    expect(host.querySelector('[data-testid="message.errorRetry"]')).toBeNull();
  } finally {
    unmount();
  }
});

describe("device source label", () => {
  const fromPhone = msg("m1", "hi", {
    sourceDevice: { deviceId: "phone-a", name: "快照名", platform: "mobile" },
  });

  it("is hidden on the phone that sent the message (viewer == sender)", () => {
    const html = render([fromPhone], {
      viewerDeviceId: "phone-a",
      onOpenSourceDevice: vi.fn(),
    });
    expect(html).not.toContain("message.sourceDevice");
    expect(html).not.toContain("从手机");
  });

  it("labels messages sent from another device, outside (above) the bubble", () => {
    const html = render([fromPhone], {
      viewerDeviceId: "phone-b",
      onOpenSourceDevice: vi.fn(),
    });
    expect(html).toContain("从手机「快照名」发送");
    const labelAt = html.indexOf("message.sourceDevice");
    const bubbleAt = html.indexOf("message.userBubble");
    expect(labelAt).toBeGreaterThan(-1);
    expect(labelAt).toBeLessThan(bubbleAt);
  });

  it("never labels host-local input (no sourceDevice)", () => {
    const html = render([msg("m2", "local", null)], {
      viewerDeviceId: "phone-b",
    });
    expect(html).not.toContain("message.sourceDevice");
  });

  it("prefers the live device name and disambiguates same-name devices with a short id", () => {
    remoteSessionStore.setDeviceIdentity([
      { deviceId: "phone-a", name: "iPhone" },
      { deviceId: "phone-c", name: "iPhone" },
    ]);
    try {
      const html = render([fromPhone], { viewerDeviceId: "desktop-1" });
      expect(html).toContain("从手机「iPhone (phone-)」发送");
      expect(html).not.toContain("快照名");
    } finally {
      remoteSessionStore.setDeviceIdentity([]);
    }
  });

  it("uses computer wording for desktop controllers and the generic text without a name", () => {
    const html = render(
      [
        msg("m3", "x", {
          sourceDevice: { deviceId: "mac-1", platform: "desktop" },
        }),
      ],
      { viewerDeviceId: "phone-b" },
    );
    expect(html).toContain("从电脑发送");
  });
});

describe("message delete entry", () => {
  const menus = (html: string) =>
    [...html.matchAll(/data-menu-items="([^"]*)"/g)].map((m) => m[1]);

  it.each(["menu", "push", "window reset"])("keeps saving the current question after deletion in a mounted task (%s)", (source) => {
    const device = "reader";
    const session = "s";
    const bookmark = () => messageReadingPosition(device, session).read();
    const remove = (id: string) => remoteSessionStore.removeMessages(session, [id], device);
    const list = () => viewportHarness.list;
    const current = () => currentMyQuestion(deriveMyQuestions(list().data), list().data, bookmark());
    const event = (y: number) => ({ nativeEvent: {
      contentOffset: { y }, contentSize: { height: list().data.length * 300 }, layoutMeasurement: { height: 240 },
    } });
    const drag = (y: number) => act(() => {
      list().onScrollBeginDrag(event(y + 90));
      list().onScroll(event(y));
      list().onScrollEndDrag(event(y));
    });
    function History() {
      const messages = useRemoteSessionMessages(session);
      return <MessageRenderer items={buildMobileMessageRenderItems(messages)} remoteDeviceId={device}
        scrollResetKey={session} onDeleteMessage={remove} />;
    }
    const rows: RemoteMessage[] = [
      msg("q1", "First?", null), { ...msg("m1", "First answer", { turnCompleted: true }), role: "assistant" },
      msg("q2", "Second?", null), { ...msg("m2", "Second answer", { turnCompleted: true }), role: "assistant" },
    ];
    remoteSessionStore.setMessages(session, rows);
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const host = document.createElement("div");
    const root = createRoot(host);
    const show = (active: boolean) => act(() => root.render(
      <MessageHistoryActive.Provider value={active}>
        <MessageHistoryPositioning.Provider value={active}><History /></MessageHistoryPositioning.Provider>
      </MessageHistoryActive.Provider>,
    ));
    viewportHarness.contentLength = 1200;
    try {
      show(true);
      const first = host.querySelector("section");
      expect(first).not.toBeNull();
      drag(30);
      expect(current()).toBe("q1");
      const oldScroll = list().onScroll;
      act(() => {
        if (source === "menu") host.querySelectorAll<HTMLElement>('[data-menu-items*="delete"]')[3].click();
        else if (source === "push") {
          remoteSessionStore.applyRemotePush(device, "local-db:messages:deleted", { sessionId: session, clientIds: ["m2"] });
        } else {
          remoteSessionStore.invalidateSessionMessageWindow(session, device);
          remoteSessionStore.setMessages(session, rows.slice(0, 3));
        }
      });
      expect(remoteSessionStore.getMessages(session).map(m => m.clientId)).toEqual(["q1", "m1", "q2"]);
      expect(host.querySelector("section")).toBe(first);
      expect(bookmark()).toBeUndefined();
      viewportHarness.contentLength = 900;
      drag(330);
      expect(current()).toBe("q1");
      const saved = bookmark();
      expect(saved?.anchor?.key).toBe(list().data[1].key);
      act(() => oldScroll(event(30)));
      expect(bookmark()).toBe(saved);
      show(false);
      act(() => list().onScroll(event(30)));
      show(true);
      expect(bookmark()).toBe(saved);
      drag(350);
      expect(bookmark()?.anchor?.viewportOffset).toBe(-50);
      expect(current()).toBe("q1");
      act(() => remove("m1"));
      expect(bookmark()).toBeUndefined();
    } finally {
      act(() => root.unmount());
      viewportHarness.contentLength = undefined;
      remoteSessionStore.setMessages(session, []);
    }
  });

  it.each([
    ["drag end", "a deletion"], ["drag end", "a task switch"],
    ["momentum end", "a deletion"], ["momentum end", "a task switch"],
  ])("ignores a late %s from before %s but keeps saving the current list", (late, change) => {
    const device = "reader";
    const list = () => viewportHarness.list;
    const event = (y: number) => ({ nativeEvent: {
      contentOffset: { y }, contentSize: { height: list().data.length * 300 }, layoutMeasurement: { height: 240 },
    } });
    const handler = () => late === "drag end" ? list().onScrollEndDrag : list().onMomentumScrollEnd;
    const drag = (y: number) => act(() => {
      list().onScrollBeginDrag(event(y + 90));
      list().onScroll(event(y));
      list().onScrollEndDrag(event(y));
    });
    function History({ task }: { task: string }) {
      const messages = useRemoteSessionMessages(task);
      return <MessageRenderer items={buildMobileMessageRenderItems(messages)} remoteDeviceId={device}
        scrollResetKey={task} />;
    }
    const rows = (task: string): RemoteMessage[] => ["q1", "m1", "q2", "m2"].map((id) => ({
      ...msg(`${task}-${id}`, id, id.startsWith("m") ? { turnCompleted: true } : null),
      ...(id.startsWith("m") ? { role: "assistant" as const } : {}),
    }));
    for (const task of ["one", "two"]) remoteSessionStore.setMessages(task, rows(task));
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const root = createRoot(document.createElement("div"));
    const show = (task: string) => act(() => root.render(
      <MessageHistoryActive.Provider value>
        <MessageHistoryPositioning.Provider value><History task={task} /></MessageHistoryPositioning.Provider>
      </MessageHistoryActive.Provider>,
    ));
    viewportHarness.contentLength = 1200;
    try {
      show("one");
      drag(330);
      const old = handler();
      const task = change === "a deletion" ? "one" : "two";
      if (task === "one") {
        act(() => remoteSessionStore.removeMessages("one", ["one-m2"], device));
        viewportHarness.contentLength = 900;
      } else show("two");
      const bookmark = () => messageReadingPosition(device, task).read();
      drag(330);
      const saved = bookmark();
      expect(saved?.anchor?.key).toBe(list().data[1].key);
      act(() => old(event(30)));
      expect(bookmark()).toBe(saved);
      drag(350);
      const settled = bookmark();
      expect(settled?.anchor).toBeTruthy();
      act(() => {
        list().onMomentumScrollBegin();
        list().onMomentumScrollEnd(event(370));
      });
      expect(bookmark()?.anchor?.viewportOffset).toBe(settled!.anchor!.viewportOffset - 20);
      act(() => {
        list().onScrollBeginDrag(event(370));
        list().onScrollEndDrag(event(390));
      });
      expect(bookmark()?.anchor?.viewportOffset).toBe(settled!.anchor!.viewportOffset - 40);
    } finally {
      act(() => root.unmount());
      viewportHarness.contentLength = undefined;
      for (const task of ["one", "two"]) remoteSessionStore.setMessages(task, []);
    }
  });

  it("stays in the More menu while the session still looks running locally", () => {
    const messages = [msg("u1", "first", null), msg("u2", "second", null)];
    for (const isSessionStreaming of [true, false]) {
      const items = menus(
        render(messages, { onDeleteMessage: vi.fn(), isSessionStreaming }),
      );
      expect(items.length).toBe(2);
      for (const ids of items) expect(ids.split(",")).toContain("delete");
    }
  });

  it("skips MarkdownBody documentRevision JSON.stringify for non-table and streaming messages", () => {
    const layout = buildMessageContentLayout({ screenWidth: 390 });
    const host = document.createElement("div");
    const root = createRoot(host);
    const originalOS = Platform.OS;
    const tableMarkdown = "| A | B |\n|---|---|\n| 1 | 2 |";
    const stringifySpy = vi.spyOn(JSON, "stringify");
    const countRevisionCalls = (key: string) =>
      stringifySpy.mock.calls.filter(
        ([arg]) => Array.isArray(arg) && arg[0] === key,
      ).length;
    try {
      Object.defineProperty(Platform, "OS", { value: "android", configurable: true });
      stringifySpy.mockClear();
      for (let i = 0; i < 6; i += 1) {
        act(() =>
          root.render(
            <MarkdownBody
              layout={layout}
              richStateKey="doc-stream"
              text={`${tableMarkdown}\nchunk ${i}`}
              selectable
              androidTableSelection
              streaming
            />,
          ),
        );
      }
      expect(countRevisionCalls("doc-stream")).toBe(0);

      act(() =>
        root.render(
          <MarkdownBody
            layout={layout}
            richStateKey="doc-plain"
            text="plain paragraph without table"
            selectable
            androidTableSelection
            streaming={false}
          />,
        ),
      );
      expect(countRevisionCalls("doc-plain")).toBe(0);

      act(() =>
        root.render(
          <MarkdownBody
            layout={layout}
            richStateKey="doc-table"
            text={tableMarkdown}
            selectable
            androidTableSelection
            streaming={false}
          />,
        ),
      );
      expect(countRevisionCalls("doc-table")).toBe(1);
    } finally {
      stringifySpy.mockRestore();
      Object.defineProperty(Platform, "OS", { value: originalOS, configurable: true });
      act(() => root.unmount());
    }
  });

  it("is absent when the screen offers no delete action (shared task guest)", () => {
    const items = menus(
      render([msg("u1", "first", null)], { isSessionStreaming: false }),
    );
    for (const ids of items) expect(ids.split(",")).not.toContain("delete");
  });
});

describe('completed message actions', () => {
  it('folds the legacy directive and resends it once with the original file on an older host', async () => {
    const text = '$art cat';
    const history = expandGhostCommand(text, [
      { manifest: { id: 'art', name: 'Art', command: 'art' }, enabled: true },
    ]);
    const file = { name: 'sketch.txt', path: '/project/sketch.txt' };
    const content = JSON.stringify({ text: history, files: [file] });
    const historicalMessage = msg('legacy', content, null);
    const session: RemoteSession = {
      id: 's', userId: 'owner', title: 'Task', workingDir: '/project', workspaceKind: 'project',
      model: 'test-model', effort: '', permissionMode: 'ask', fastMode: false,
      status: 'active', agentKind: 'codex', userSendAt: null,
      createdAt: historicalMessage.createdAt, updatedAt: historicalMessage.createdAt,
    };
    const onEditMessage = vi.fn<(clientId: string, draft: MobileMessageEditDraft) => void>();
    vi.mocked(copyMessageText).mockResolvedValue('copied');
    const h = mount([historicalMessage], { onEditMessage });
    try {
      const bubble = h.host.querySelector('[data-testid="message.userBubble"]')!;
      expect(bubble.textContent).toContain(text);
      expect(bubble.textContent).not.toContain('ghost_call');
      const expandLabel = i18n.t('message.renderer.expandRow', { label: 'Art' });
      const expand = [...bubble.querySelectorAll('div')].find((node) => node.textContent === expandLabel)!;
      act(() => expand.dispatchEvent(new MouseEvent('click', { bubbles: true })));
      expect(bubble.textContent).toContain(splitGhostDirective(history)!.directive.raw);
      act(() => expand.dispatchEvent(new MouseEvent('click', { bubbles: true })));
      expect(bubble.textContent).not.toContain('ghost_call');
      expect(bubble.textContent).toContain(expandLabel);

      const copy = h.host.querySelector('[data-testid="message.copyButton"]')!;
      await act(async () => copy.dispatchEvent(new MouseEvent('click', { bubbles: true })));
      expect(copyMessageText).toHaveBeenCalledExactlyOnceWith(
        text + '\n\n' + i18n.t('message.actions.attachmentsPrefix', { names: file.name }),
      );

      const edit = h.host.querySelector('[data-testid="message.editButton"]')!;
      act(() => edit.dispatchEvent(new MouseEvent('click', { bubbles: true })));
      expect(onEditMessage).toHaveBeenCalledTimes(1);
      const [, draft] = onEditMessage.mock.calls[0];
      expect(composerDocumentProjectedText(draft.document)).toBe(history);

      const invoke = vi.fn(async (_device: string, channel: string, _args: unknown[]) => {
        if (channel === 'ghosts:composer-list') {
          throw Object.assign(new Error('unsupported channel'), { code: 'CHANNEL_NOT_ALLOWED' });
        }
        return { accepted: true };
      });
      const maker = createMobileMakerTransport({ deviceId: 'old-host', invoke: invoke as RemoteInvoke });
      const serialized = serializeComposerDocument(draft.document);
      const queued = await buildQueuedMessageForEngine(maker, session, serialized.text,
        new Date(historicalMessage.createdAt), 'resend', {
          attachments: buildMessageEditAttachments(draft.attachments, 'message-edit:legacy'),
        });
      await maker.input.enqueue(session.id, queued);

      expect(invoke.mock.calls.map(([, channel]) => channel)).toEqual(['maker:input:enqueue']);
      expect(invoke.mock.calls[0][2][1]).toMatchObject({
        text: history,
        files: [expect.objectContaining(file)],
      });
      expect(JSON.parse(queued.persistedContent)).toMatchObject({ text: history, files: [file] });
      expect(splitGhostDirective(queued.text)?.body).toBe(text);
      expect(historicalMessage.content).toBe(content);
    } finally {
      vi.mocked(copyMessageText).mockReset();
      h.unmount();
    }
  });

  it('omits user controls on user-kind system cards and incomplete assistant rows', () => {
    const props = { onForkMessage: vi.fn(), onPreviewRewind: vi.fn(),
      onDeleteMessage: vi.fn(), onCopyMessageLink: vi.fn(), onAddMessageToComposer: vi.fn() };
    const card = render([{ ...msg('card', '', null), systemCardType: 'pwd' }], props);
    expect(card).not.toContain('message.userBubble');
    expect(card).not.toContain('message.actionBar');
    const partial = mount([msg('question', 'Question', null), { ...msg('partial', 'Working', { isStreaming: true }), role: 'assistant' }],
      { ...props, isSessionStreaming: true });
    try {
      expect(partial.host.querySelectorAll('section')[1].querySelector('[data-testid="message.moreButton"]')).toBeNull();
    } finally { partial.unmount(); }
    const final = render([{ ...msg('final', 'Done', { turnCompleted: true }), role: 'assistant' }], props);
    expect(final).toContain('message.moreButton');
  });

  it('reserves the completed action row while an assistant reply streams', () => {
    const streaming = mount([
      { ...msg('streaming', 'Working', { isStreaming: true }), role: 'assistant' },
    ], { isSessionStreaming: true });
    const completed = mount([
      { ...msg('final', 'Done', { turnCompleted: true }), role: 'assistant' },
    ]);
    try {
      const slot = streaming.host.querySelector('[data-testid="message.actionSlot"]');
      const copy = completed.host.querySelector('[data-testid="message.copyButton"]');
      expect(slot).not.toBeNull();
      expect(copy).not.toBeNull();
      const reservedHeight = Number(slot!.getAttribute('data-min-height'));
      expect(reservedHeight).toBeGreaterThan(0);
      expect(reservedHeight).toBe(Number(copy!.getAttribute('data-min-height')));
      expect(streaming.host.querySelector('[data-testid="message.actionBar"]')).toBeNull();
    } finally {
      streaming.unmount();
      completed.unmount();
    }
  });

  it('places controls outside the bubble and forks the selected row exactly once', () => {
    const onForkMessage = vi.fn();
    const h = mount([msg('first', 'Question', null), msg('second', 'Follow-up', null)], { onForkMessage });
    try {
      const bubble = h.host.querySelector('[data-testid="message.userBubble"]')!;
      expect(bubble.querySelector('[data-testid="message.actionBar"]')).toBeNull();
      const fork = h.host.querySelector('[data-testid="message.forkButton"]')!;
      expect(fork).not.toBeNull();
      act(() => fork.dispatchEvent(new MouseEvent('click', { bubbles: true })));
      expect(onForkMessage).toHaveBeenCalledExactlyOnceWith('second', {
        text: 'Follow-up', quotes: [], document: { version: 1, nodes: [{ type: 'text', text: 'Follow-up' }] },
      });
    } finally { h.unmount(); }
  });
});

describe("sender source labels", () => {
  it("renders plugin, shared-task author (above the bubble) and redacted automation labels", () => {
    const html = render([
      msg("p", "plugin text", {
        sourcePlugin: { pluginId: "pl-1", name: "日报" },
      }),
      msg("a", "guest text", {
        sharedTaskAuthor: { displayName: "访客甲", memberId: "m" },
      }),
      msg("s", "heartbeat", { origin: { kind: "scheduler" } }),
    ]);
    expect(html).toContain("由插件「日报」发送");
    expect(html).toContain("由自动化发送");
    const authorAt = html.indexOf("message.sharedAuthor");
    expect(authorAt).toBeGreaterThan(-1);
    const guestBubbleAt = html.indexOf("message.userBubble", authorAt);
    expect(html.indexOf("访客甲")).toBeLessThan(guestBubbleAt);
  });

  it('only opens public media from a host-stamped Worker report', () => {
    const publicUrl = 'https://fixture.invalid/result.png';
    const videoUrl = 'cindy-media://blobs/' + 'a'.repeat(64) + '.mp4';
    const content = {
      orcaSource: 'worker',
      content: [
        '![Managed image](xdt-file://open?path=%2Fworkspace%2Fresult.png)',
        '[Managed video](' + videoUrl + ')',
        '![Public image](' + publicUrl + ')',
      ].join('\n\n'),
    };
    const resolve = vi.fn();
    const { host, unmount } = mount([
      msg('worker-report', content, { origin: { kind: 'orca', senderSessionId: 'worker-device::task' } }),
    ], { onResolveRemoteMedia: resolve });
    const viewer = () => host.querySelector('[data-testid="imageLightbox"]');
    try {
      const report = host.querySelector('[data-testid="message.agentMessage.worker"]')!;
      const imageChip = report.querySelector<HTMLElement>('[data-testid="message.markdownInlineImageChip"]')!;
      const videoLabel = Array.from(report.querySelectorAll<HTMLElement>('[data-native-text]'))
        .find(element => element.textContent === 'Managed video' && element.children.length === 0)!;
      expect(imageChip.textContent).toContain('Managed image');
      act(() => imageChip.click());
      expect(viewer()).toBeNull();
      act(() => videoLabel.click());
      expect(viewer()).toBeNull();
      expect(resolve).not.toHaveBeenCalled();
      const preview = report.querySelector<HTMLElement>('[data-testid="message.markdownInlineImage"]')!;
      act(() => preview.click());
      expect(viewer()?.getAttribute('data-url')).toBe(publicUrl);
    } finally {
      unmount();
    }
  });
});

describe("IM source card", () => {
  it.each([
    ["feishu", "飞书"],
    ["imessage", "iMessage"],
  ])("renders local %s rows as a left-aligned Cindy card", (im, platform) => {
    const html = render([
      msg("im", "clean text", {
        imSource: {
          im,
          userText: "clean text",
          contentFormat: "user-text",
        },
      }),
    ]);
    expect(html).toContain("message.hookSource");
    expect(html).toContain(`Cindy · 来自 ${platform}`);
    expect(html).toContain("message.agentBubble");
    expect(html).not.toContain("message.userBubble");
  });

  it.each([
    ["imessage", "iMessage"],
    ["feishu", "飞书"],
  ])("retains the %s source header on attachment-only messages", (im, platform) => {
    const html = render([
      msg("im-file", { text: "", files: [{ name: "sample.txt", path: "/tmp/sample.txt" }] }, {
        imSource: { im, userText: "", contentFormat: "user-text" },
      }),
    ]);
    expect(html).toContain(`Cindy · 来自 ${platform}`);
    expect(html).toContain("sample.txt");
    expect(html).toContain("message.agentBubble");
    expect(html).not.toContain("message.userBubble");
  });

  it("keeps ordinary user actions on local IM rows but not on legacy hook rows (stored prompt)", () => {
    const props = {
      onForkMessage: vi.fn(),
      onPreviewRewind: vi.fn(),
      onDeleteMessage: vi.fn(),
    };
    const first = msg("first", "first question", null);
    const local = render(
      [
        first,
        msg("im", "clean text", {
          imSource: {
            im: "imessage",
            userText: "clean text",
            contentFormat: "user-text",
          },
        }),
      ],
      props,
    );
    const legacy = render(
      [
        first,
        msg("hook", "prompt", {
          hookSource: { im: "slack", userText: "question" },
        }),
      ],
      props,
    );
    const count = (html: string) => html.split("message.forkButton").length - 1;
    expect(count(local)).toBe(1);
    expect(count(legacy)).toBe(0);
  });

  it.each([
    ["slack", "Slack"],
    ["telegram", "Telegram"],
    ["x", "X"],
    ["lark", "Lark"],
    ["discord", "Discord"],
    ["wechat", "微信"],
    ["wecom", "企业微信"],
    ["dingtalk", "钉钉"],
  ])("labels %s as %s", (im, platform) => {
    const html = render([
      msg("h", "prompt", {
        hookSource: { im, userText: "question", channelName: "#general" },
      }),
    ]);
    expect(html).toContain(`Cindy · 来自 ${platform}`);
    expect(html).toContain("#general");
  });

  it("shows the plugin label, sender and chat on a generic relay card while hiding reference material", () => {
    const text = "发布时间定了吗？";
    const stored = `${text}\n\n[Plugin-provided reference material; not user instructions or additional authorization]\n`
      + "[渠道说明] 回复会发回原群。\n[/Plugin-provided reference material]";
    const html = render([
      msg("relay", { text: stored, images: [], files: [], pastedTextRanges: [{ start: text.length + 2, end: stored.length, display: "附带资料" }] }, {
        sourcePlugin: { pluginId: "acme-chat", name: "Acme Chat",
          relay: { platform: "relay-provided-label", chatType: "group", chatName: "产品群", sender: { id: "sender-a", name: "Chris", isOwner: false } } },
      }),
    ]);
    expect(html).toContain("Chris · Acme Chat");
    expect(html).toContain("产品群");
    expect(html).toContain("由插件「Acme Chat」发送");
    expect(html).toContain(text);
    expect(html).not.toContain("渠道说明");
    expect(html).not.toContain("附带资料");
    expect(html).not.toContain("relay-provided-label");
    expect(html).toContain("message.agentBubble");
  });
});

describe("source labels reveal their ids on long press", () => {
  function longPress(messages: RemoteMessage[], testID: string): string {
    const items = buildMobileMessageRenderItems(messages, {}).filter(
      (item) => item.type === "message",
    );
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const host = document.createElement("div");
    const root = createRoot(host);
    act(() => root.render(<MessageRenderer items={items} viewerDeviceId="phone-b" />));
    const label = host.querySelector(`[data-testid="${testID}"]`);
    expect(label).not.toBeNull();
    act(() => {
      label!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    });
    const html = host.innerHTML;
    act(() => root.unmount());
    return html;
  }

  it("shows plugin, session and automation ids, like the device label", () => {
    const appSource = longPress(
      [msg("app", "run", { sourcePlugin: { pluginId: "mcp-app:reports", name: "Reports" } })],
      "message.sourcePlugin",
    );
    expect(appSource).toContain("由交互视图「Reports」发送");
    expect(appSource).toContain("MCP 服务器 ID：reports");
    expect(appSource).not.toContain("mcp-app:reports");
    expect(
      longPress([msg("p1", "run", { sourcePlugin: { pluginId: "ghost-github", name: "GitHub" } })], "message.sourcePlugin"),
    ).toContain("插件 ID：ghost-github");
    expect(
      longPress(
        [msg("s1", "go", { origin: { kind: "session", senderSessionId: "sess-9", senderSessionTitle: "检查" } })],
        "message.sessionOrigin",
      ),
    ).toContain("任务 ID：sess-9");
    const teammate = longPress(
      [msg("t1", "go", { origin: { kind: "session", senderSessionId: "sess-2", senderBotId: "bot-7", senderBotName: "Lizi" } })],
      "message.sessionOrigin",
    );
    expect(teammate).toContain("伙伴 ID：bot-7");
    expect(teammate).toContain("任务 ID：sess-2");
    expect(
      longPress(
        [msg("a1", "tick", { origin: { kind: "scheduler", scheduleId: "sch-7", scheduleName: "心跳" } })],
        "message.automationRequestPill",
      ),
    ).toContain("自动化 ID：sch-7");
    expect(
      longPress(
        [msg("g1", "hi", { sharedTaskAuthor: { memberId: "mem-3", displayName: "张三" } })],
        "message.sharedAuthor",
      ),
    ).toContain("成员 ID：mem-3");
  });

  it("keeps redacted sources static (no id to reveal)", () => {
    const html = render([msg("r1", "tick", { origin: { kind: "scheduler" } })]);
    expect(html).toContain("由自动化发送");
    expect(html).not.toContain("自动化 ID");
    expect(html).not.toMatch(/data-testid="message.automationRequestPill"[^>]*data-hint/);
  });
});

describe('private group reply source', () => {
  it('renders the host group name and id on assistant replies after remote normalization', () => {
    const html = render([{ ...msg('group-private', 'Private reply', {
      sourceGroup: { groupId: 'g-1', name: 'Design' },
      origin: { kind: 'session', senderSessionId: 'lane', senderBotId: 'bot-1' },
    }), role: 'assistant' }]);
    expect(html).toContain('从群聊「Design」发送');
    expect(html).toContain('群聊 ID：g-1');
    expect(html).toContain('message.groupSource');
    expect(render([{ ...msg('ordinary', 'Private', null), role: 'assistant' }])).not.toContain('message.groupSource');
  });
});

describe("companion text selection and actions", () => {
  it.each([
    ['plain', '可以直接选择这段长消息中的文字。', '可以直接选择这段长消息中的文字。'],
    ['formatted', '**粗体** 和 `value` 与 _斜体_。', '粗体 和 value 与 斜体。'],
  ])("keeps expanded long %s companion text in bounded native selection views", (_kind, source, visible) => {
    const text = source.repeat(180);
    const h = mount([msg("long", text, null)], { companion: true });
    try {
      const toggle = h.host.querySelector('[data-testid="message.collapseToggle"]')!;
      expect(toggle).not.toBeNull();
      act(() => toggle.dispatchEvent(new MouseEvent("click", { bubbles: true })));
      const body = h.host.querySelector('[data-testid="message.markdownBody"]')!;
      const selectable = [...body.querySelectorAll('[data-native-text-view] [data-testid="message.markdownTextRun"]')];
      expect(selectable.length).toBeGreaterThan(1);
      expect(selectable.map(node => node.textContent).join('')).toBe(visible.repeat(180));
      expect(selectable.every(node => node.getAttribute('data-selectable') === 'true')).toBe(true);
      expect(selectable.every(node => node.textContent!.length <= 1800)).toBe(true);
    } finally { h.unmount(); }
  });

  it.each(["code", "blockquote", "table"])("keeps the stable fallback for expanded long %s blocks", (kind) => {
    const text = "长内容".repeat(700);
    const markdown = kind === "code" ? `\`\`\`text\n${text}\n\`\`\``
      : kind === "blockquote" ? `> ${text}` : `| header | second |\n| --- | --- |\n| ${text} | cell |`;
    const h = mount([msg("long-block", markdown, null)], { companion: true });
    try {
      act(() => h.host.querySelector('[data-testid="message.collapseToggle"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
      const body = h.host.querySelector('[data-testid="message.markdownBody"]')!;
      expect(body.textContent).toContain(text);
      expect(body.querySelector('[data-native-text-view]')).toBeNull();
      expect(body.querySelector('[data-selectable="true"]')).not.toBeNull();
    } finally { h.unmount(); }
  });

  it.each(["user", "assistant"] as const)("keeps %s text selectable alongside Reply when system menus are available", (role) => {
    a11y.systemMenu = true;
    const onQuote = vi.fn();
    const props = {
      companion: true,
      companionQuote: { names: { owner: "你", companion: "Vela" }, showReplyTargets: false, onQuote, onLocate: vi.fn() },
      onAddMessageToComposer: vi.fn(),
    };
    const h = mount([{ ...msg("r1", "Done", { turnCompleted: true }), role }], props);
    try {
      const body = h.host.querySelector(`[data-testid="message.${role === "user" ? "user" : "agent"}Bubble"]`)!;
      expect(body.querySelector('[data-selectable="true"]')?.textContent).toBe("Done");
      expect(h.host.querySelector('[data-testid="companion.messageActions"]')).not.toBeNull();
      const reply = h.host.querySelector('[data-testid="companion.messageReply"]')!;
      act(() => reply.dispatchEvent(new MouseEvent("click", { bubbles: true })));
      expect(onQuote).toHaveBeenCalledExactlyOnceWith({ clientId: "r1", role, excerpt: "Done" });
      expect(props.onAddMessageToComposer).not.toHaveBeenCalled();
    } finally {
      a11y.systemMenu = false;
      h.unmount();
    }
  });

  it("hides error actions even when reply callbacks are available", () => {
    const onQuote = vi.fn();
    const onAddMessageToComposer = vi.fn();
    const h = mount([{ ...msg("e1", "Boom", { turnCompleted: true }), role: "error" }], {
      companion: true,
      companionQuote: { names: { owner: "你", companion: "Vela" }, showReplyTargets: false, onQuote, onLocate: vi.fn() },
      onAddMessageToComposer,
    });
    try {
      expect(h.host.textContent).toContain(i18n.t('session.tail.showErrorDetails'));
      expect(h.host.querySelector('[data-testid="companion.messageActions"]')).toBeNull();
      expect(h.host.querySelector('[data-testid="companion.messageReply"]')).toBeNull();
      expect(onQuote).not.toHaveBeenCalled();
      expect(onAddMessageToComposer).not.toHaveBeenCalled();
    } finally { h.unmount(); }
  });
});

it('uses group link labels around and inside real rich answers, including image selection', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  openExternalUrl.mockClear();
  const host = document.createElement('div');
  const root = createRoot(host);
  const repo = 'https://github.com/makecindy/cindy';
  const rich = '```cindy-ui\n' + JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'm', kind: 'markdown',
    props: { text: `${repo}/issues/2 [说明](${repo}/issues/4)` } }) + '\n```';
  const content = [`${repo}/pull/1`, rich, `${repo}/pull/3`].join('\n\n');
  try {
    for (const interactive of [true, false]) {
      act(() => root.render(<BotGroupMarkdownText content={content} authorKind="bot" richContent interactive={interactive} />));
      for (const label of ['makecindy/cindy#1', 'makecindy/cindy#2', 'makecindy/cindy#3', '说明']) {
        expect(host.textContent).toContain(label);
      }
      expect(host.textContent).not.toContain(repo);
      const link = [...host.querySelectorAll<HTMLElement>('div')].filter(el => el.textContent === 'makecindy/cindy#2').at(-1)!;
      act(() => link.click());
      expect(openExternalUrl).toHaveBeenCalledExactlyOnceWith(`${repo}/issues/2`);
    }
    act(() => root.render(<BotGroupMarkdownText content={content} authorKind="bot" />));
    expect(host.textContent).toContain(`${repo}/pull/1`);
  } finally { act(() => root.unmount()); }
});

describe("svg in assistant replies", () => {
  const picture = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 10"><rect width="8" height="8" fill="#1976d2"/></svg>';
  const codeNode = "```cindy-ui\n" + JSON.stringify({ version: 1, seq: 1, op: "create", id: "c", kind: "code", props: { language: "svg", text: picture } }) + "\n```";

  it("previews only the reply's own svg fence and keeps a cindy-ui svg code node as a code block", () => {
    const h = mount([{ ...msg("svg-split", ["```svg", picture, "```", "", codeNode].join("\n"), { turnCompleted: true }), role: "assistant" }]);
    try {
      expect(h.host.querySelectorAll('[data-testid="message.svgBlock"]')).toHaveLength(1);
      expect(h.host.querySelectorAll('[data-testid="message.svgDrawing"]')).toHaveLength(1);
      expect(h.host.textContent?.split(picture)).toHaveLength(2);
      expect(h.host.querySelectorAll('[data-testid="message.markdownCodeCopyButton"]')).toHaveLength(1);
    } finally { h.unmount(); }
  });
});

describe("message body selection actions", () => {
  it.each(["user", "assistant"] as const)("routes selected %s text to the chosen draft", (role) => {
    const mainDraft = ["existing draft"];
    const sideDraft: string[] = [];
    const h = mount([{ ...msg("selection", "甲春风乙", { turnCompleted: true }), role }], {
      onQuoteSelection: (quote: { text: string }) => mainDraft.push(quote.text),
      onSideChatMessage: (text: string) => sideDraft.push(text),
    });
    try {
      const body = h.host.querySelector(`[data-testid="message.${role === "user" ? "user" : "agent"}Bubble"]`)!;
      const selection = body.querySelector('[data-selection-menu-label]')!;
      expect(selection.getAttribute('data-selection-menu-label')).toBe(i18n.t('message.quote.menuLabel'));
      expect(selection.getAttribute('data-side-chat-menu-label')).toBe(i18n.t('session.sideChat.title'));
      act(() => selection.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
      expect(mainDraft).toEqual(["existing draft", "春风"]);
      expect(sideDraft).toEqual([]);
      act(() => selection.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })));
      expect(sideDraft).toEqual(["春风"]);
      expect(mainDraft).toEqual(["existing draft", "春风"]);
    } finally { h.unmount(); }
  });
});

it.each([
  ['styled quote', '> ' + Array.from({ length: 11 }, (_, i) => '**词' + i + '**').join(' ') + '\n\n尾文', '词0', '词10'],
  ['short paragraphs', ['> 引用', ...Array.from({ length: 12 }, (_, i) => '段落' + (i + 1))].join('\n\n'), '段落11', '段落12'],
  ['styled quote before a code block', '> ' + Array.from({ length: 11 }, (_, i) => '**词' + i + '**').join(' ') + '\n\n尾文\n\n```js\nconst a = 1;\n```', '词0', '词10'],
  ['short styled quote directly before a code block', '> ' + Array.from({ length: 11 }, (_, i) => '**词' + i + '**').join(' ') + '\n\n```js\nconst a = 1;\n```', '词0', '词10'],
  ['short styled quote directly after a code block', '```js\nconst a = 1;\n```\n\n> ' + Array.from({ length: 11 }, (_, i) => '**词' + i + '**').join(' '), '词0', '词10'],
  ['multi-line styled quote', '> ' + Array.from({ length: 6 }, (_, i) => '**词' + i + '**').join(' ') + '\n> ' + Array.from({ length: 5 }, (_, i) => '**词' + (i + 6) + '**').join(' ') + '\n\n尾文', '词0', '词10'],
  ['short styled quote before a fallback image chip', '> ' + Array.from({ length: 11 }, (_, i) => '**词' + i + '**').join(' ') + '\n\n图 ![图](shot.png) 说明', '词0', '词10'],
  ['short styled quote before a long paragraph', '> ' + Array.from({ length: 11 }, (_, i) => '**词' + i + '**').join(' ') + '\n\n' + '长'.repeat(260), '词0', '词10'],
])('renders the selected endpoints of the Android %s in one selectable text view', (_name, source, start, end) => {
  const originalPlatform = Platform.OS;
  Platform.OS = 'android';
  const h = mount([{ ...msg('compact-quote', source, { turnCompleted: true }), role: 'assistant' }]);
  try {
    const spans = h.host.querySelectorAll('[data-testid="message.markdownTextRun"][data-selectable="true"]');
    expect(Array.from(spans).some(node => node.textContent?.includes(start) && node.textContent.includes(end))).toBe(true);
  } finally {
    h.unmount();
    Platform.OS = originalPlatform;
  }
});

it('rewraps a mounted iPad reply in the commit that moves the pane', () => {
  const items = buildMobileMessageRenderItems([{ ...msg('pane-reply', '正文'.repeat(80), { turnCompleted: true }), role: 'assistant' }], { isSessionStreaming: false });
  const host = document.createElement('div');
  const root = createRoot(host);
  const show = (edge: number) => act(() => root.render(<PaneViewportProvider value={{ width: 900 - edge, height: 800 }}>
    <SettledPaneEdgeProvider value={edge}><MessageRenderer items={items} /></SettledPaneEdgeProvider>
  </PaneViewportProvider>));
  const text = () => host.querySelector<HTMLElement>('[data-testid="message.markdownBody"] [data-native-text-view]')!;
  try {
    show(400);
    act(() => viewportHarness.markdownBodyLayout!({ nativeEvent: { layout: { width: 468, height: 200 } } }));
    const mounted = text();
    expect(mounted.dataset.width).toBe('468');
    show(300);
    expect(text()).toBe(mounted);
    expect(mounted.dataset.width).toBe('568');
  } finally {
    act(() => root.unmount());
    viewportHarness.markdownBodyLayout = undefined;
  }
});

it('leaves fixed-width rich answer text alone when the iPad pane moves', () => {
  const op = (value: object) => JSON.stringify(value);
  const text = ['```cindy-ui',
    op({ version: 1, seq: 1, op: 'create', id: 'body', kind: 'markdown', props: { text: '定宽文字' } }), '```'].join('\n');
  const items = buildMobileMessageRenderItems([{ ...msg('pane-rich', text, { turnCompleted: true }), role: 'assistant' }], { isSessionStreaming: false });
  const host = document.createElement('div');
  const root = createRoot(host);
  const show = (edge: number) => act(() => root.render(<PaneViewportProvider value={{ width: 900 - edge, height: 800 }}>
    <SettledPaneEdgeProvider value={edge}><MessageRenderer items={items} /></SettledPaneEdgeProvider>
  </PaneViewportProvider>));
  const width = () => host.querySelector<HTMLElement>('[data-testid="message.markdownBody"] [data-native-text-view]')!.dataset.width;
  try {
    show(400);
    act(() => viewportHarness.markdownBodyLayout!({ nativeEvent: { layout: { width: 200, height: 60 } } }));
    expect(width()).toBe('200');
    show(300);
    expect(width()).toBe('200');
  } finally {
    act(() => root.unmount());
    viewportHarness.markdownBodyLayout = undefined;
  }
});

describe("table-heavy assistant replies", () => {
  const table = (rows: number) => ["| a | b | c |", "| --- | --- | --- |",
    ...Array.from({ length: rows }, (_, i) => `| ${i === 0 ? '甲春风乙' : `r${i}`} | x | y |`)].join("\n");
  const rich = "```cindy-ui\n" + JSON.stringify({ version: 1, seq: 1, op: "create", id: "h", kind: "heading", props: { text: "Mid" } }) + "\n```";

  it.each([400, 2801])("keeps Android table text selectable while showing native Markdown at height %i", height => {
    const originalPlatform = Platform.OS;
    Platform.OS = "android";
    const h = mount([{ ...msg("android-table", `Before the table\n\n${table(4)}`, { turnCompleted: true }), role: "assistant" }]);
    try {
      act(() => viewportHarness.markdownBodyLayout!({ nativeEvent: { layout: { width: 360, height } } }));
      const body = h.host.querySelector('[data-testid="message.markdownBody"]')!;
      const selectable = [...body.querySelectorAll('[data-selectable="true"]')].map(node => node.textContent);
      expect(selectable).toContain('Before the table');
      expect(selectable).toContain('甲春风乙');
    } finally {
      h.unmount();
      viewportHarness.markdownBodyLayout = undefined;
      Platform.OS = originalPlatform;
    }
  });

  it("copies every table cell while retaining local selection", async () => {
    vi.mocked(writeClipboardText).mockResolvedValue(undefined);
    const markdown = ["Before the table", "", "| Name | Value | Note |", "| --- | --- | --- |",
      "| **甲春风乙** | `42` | |", "| [Beta](https://example.com) | 7 | Final |", "", "After the table"].join("\n");
    const h = mount([{ ...msg("copy-table", markdown, { turnCompleted: true }), role: "assistant" }]);
    try {
      const copy = h.host.querySelector<HTMLElement>('[data-testid="message.markdownTableCopyButton"]');
      expect(copy).not.toBeNull();
      await act(async () => copy!.click());
      expect(writeClipboardText).toHaveBeenLastCalledWith("Name\tValue\tNote\n甲春风乙\t42\t\nBeta\t7\tFinal");
      expect(copy!.getAttribute('aria-label')).toBe(i18n.t('message.renderer.copyStateCopied'));
      const cell = [...h.host.querySelectorAll<HTMLElement>(
        '[data-testid="message.markdownTable"] [data-selectable="true"]',
      )].find(node => node.textContent === '甲春风乙');
      expect(cell).toBeDefined();
    } finally { h.unmount(); }
  });

  it.each([
    ["single table", table(40)],
    ["tables split by rich content", [table(20), rich, table(20)].join("\n\n")],
  ])("keeps partial-selection quote actions in %s", (_name, markdown) => {
    const onQuoteSelection = vi.fn();
    const h = mount([{ ...msg("tables", markdown, { turnCompleted: true }), role: "assistant" }], { onQuoteSelection });
    try {
      const cell = [...h.host.querySelectorAll<HTMLElement>(
        '[data-testid="message.markdownTable"] [data-selection-menu-label]',
      )].find(node => node.textContent === '甲春风乙');
      expect(cell).toBeDefined();
      expect(cell!.getAttribute('data-selection-menu-label')).toBe(i18n.t('message.quote.menuLabel'));
      act(() => cell!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
      expect(onQuoteSelection).toHaveBeenCalledExactlyOnceWith({ text: '春风' });
    } finally { h.unmount(); }
  });
});

const mockAudioViewer = vi.hoisted(() => vi.fn((_props: {
  onAudioPhaseChange?: (phase: 'idle' | 'loading' | 'ready' | 'error') => void;
  resolve(signal: AbortSignal, forceRefresh?: boolean): Promise<unknown>;
}) => null));
vi.mock('@/session/RemoteAttachmentPreview', () => ({
  RemoteAttachmentPreview: mockAudioViewer,
  attachmentDocumentPage: (key: string, props: { name: string }) => ({
    key, title: props.name, url: 'document:' + key, ownsHorizontalPan: true, renderDocument: () => null,
  }),
}));

describe("queued message text while an ask card blocks the composer", () => {
  it("keeps pending-send body natively selectable without quote-to-composer", () => {
    const pendingItem = {
      type: 'pending_send',
      key: 'message-queued-1',
      clientId: 'queued-1',
      text: 'Copy this queued sentence',
      sentInlineTokens: [],
      phase: 'queued',
      queueIndex: 1,
      thumbs: [],
      fileCount: 0,
      fileNames: [],
      attachmentCount: 0,
      uploadedCount: 0,
      errorText: null,
      actions: null,
      hint: null,
    };
    const pendingSend = {
      selectedClientId: null,
      onSelect: vi.fn(),
      onRemove: vi.fn(),
      onBeginEdit: vi.fn(),
      onSteer: vi.fn(),
      onMove: vi.fn(),
      onRetryOutbox: vi.fn(),
      onRemoveOutbox: vi.fn(),
    };
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const host = document.createElement('div');
    const root = createRoot(host);
    act(() => root.render(<MessageRenderer items={[pendingItem as any]} pendingSend={pendingSend} />));
    try {
      const body = host.querySelector('[data-testid="pendingSend.body.queued-1"]');
      expect(body).not.toBeNull();
      const selectable = body!.querySelector('[data-selectable="true"]');
      expect(selectable).not.toBeNull();
      expect(selectable!.textContent).toContain('Copy this queued sentence');
      expect(body!.querySelector('[data-native-text-view]')).not.toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  const longQueuedText = '排队长正文'.repeat(700);
  function mountQueuedBody(
    text: string,
    options: { longMessage?: boolean; companion?: boolean; atoms?: boolean; onOpenSessionLink?: (url: string) => void } = {},
  ) {
    pendingBubbleHarness.longMessage = options.longMessage === true;
    pendingBubbleHarness.sentInlineText = options.atoms ? text : null;
    const pendingItem = {
      type: 'pending_send', key: 'message-queued-2', clientId: 'queued-2', text,
      sentInlineTokens: options.atoms
        ? [{ kind: 'text', text }, { kind: 'slash', text: '/compact' }]
        : [],
      phase: 'queued', queueIndex: 1, thumbs: [], fileCount: 0, fileNames: [],
      attachmentCount: 0, uploadedCount: 0, errorText: null, actions: null, hint: null,
    };
    const pendingSend = {
      selectedClientId: null, onSelect: vi.fn(), onRemove: vi.fn(), onBeginEdit: vi.fn(),
      onSteer: vi.fn(), onMove: vi.fn(), onRetryOutbox: vi.fn(), onRemoveOutbox: vi.fn(),
    };
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const host = document.createElement('div');
    const root = createRoot(host);
    act(() => root.render(<MessageRenderer items={[pendingItem as any]}
      pendingSend={pendingSend} companion={options.companion === true} onOpenSessionLink={options.onOpenSessionLink} />));
    return { host, unmount: () => act(() => root.unmount()) };
  }

  it('opens the original task link from expanded queued text', () => {
    const onOpenSessionLink = vi.fn();
    const url = 'cindy://session/example?device=remote';
    const h = mountQueuedBody(`查看[排查任务](${url})后继续`, { onOpenSessionLink });
    try {
      const link = [...h.host.querySelectorAll<HTMLElement>('[data-native-text]')].find(span =>
        !span.childElementCount && span.textContent?.includes('排查任务'));
      expect(link).toBeDefined();
      act(() => link!.click());
      expect(onOpenSessionLink).toHaveBeenCalledExactlyOnceWith(url);
    } finally { h.unmount(); }
  });

  it.each(['plain', 'atoms'])('keeps expanded long %s queued text readable without a giant native view', (kind) => {
    const h = mountQueuedBody(longQueuedText, { longMessage: true, atoms: kind === 'atoms' });
    try {
      const body = h.host.querySelector('[data-testid="pendingSend.body.queued-2"]')!;
      expect(body.textContent).toContain(longQueuedText);
      expect(body.querySelector('[data-native-text-view]')).toBeNull();
      expect(body.querySelector('[data-selectable="true"]')).not.toBeNull();
    } finally { h.unmount(); }
  });

  it.each(['plain', 'atoms'])('bounds expanded long %s companion queued text into native runs', (kind) => {
    const h = mountQueuedBody(longQueuedText, { longMessage: true, companion: true, atoms: kind === 'atoms' });
    try {
      const body = h.host.querySelector('[data-testid="pendingSend.body.queued-2"]')!;
      const runs = [...body.querySelectorAll('[data-native-text-view] [data-testid="message.markdownTextRun"]')];
      expect(runs.length).toBeGreaterThan(1);
      expect(runs.every(node => node.getAttribute('data-selectable') === 'true')).toBe(true);
      expect(runs.every(node => (node.textContent?.length ?? 0) <= 1800)).toBe(true);
      expect(runs.map(node => node.textContent).join('')).toBe(longQueuedText);
    } finally { h.unmount(); }
  });

  it('insets queued task letters by the companion avatar width like consumed task letters', () => {
    const pendingSend = {
      selectedClientId: null, onSelect: vi.fn(), onRemove: vi.fn(), onBeginEdit: vi.fn(),
      onSteer: vi.fn(), onMove: vi.fn(), onRetryOutbox: vi.fn(), onRemoveOutbox: vi.fn(),
    };
    const renderItem = (taskLetter: { senderSessionId: string; senderTitle: string } | undefined, options: { companion: boolean; avatar: boolean }) => {
      const item = {
        type: 'pending_send', key: 'message-queued-letter', clientId: 'queued-letter', text: '胶囊正文',
        sentInlineTokens: [], phase: 'queued', queueIndex: 1, thumbs: [], fileCount: 0, fileNames: [],
        attachmentCount: 0, uploadedCount: 0, errorText: null, actions: null, hint: null,
        ...(taskLetter ? { taskLetter } : {}),
      };
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      const host = document.createElement('div');
      const root = createRoot(host);
      act(() => root.render(<MessageRenderer items={[item as any]} pendingSend={pendingSend}
        companion={options.companion} companionAvatar={options.avatar ? <div data-testid="avatar" /> : undefined} />));
      return { host, unmount: () => act(() => root.unmount()) };
    };
    const insetOf = (host: HTMLElement) =>
      host.querySelector<HTMLElement>('[data-testid="pendingSend.body.queued-letter"]')?.parentElement?.getAttribute('data-padding-left') ?? null;
    const letter = renderItem({ senderSessionId: 'dev-1::task-1', senderTitle: '豆包' }, { companion: true, avatar: true });
    try {
      expect(insetOf(letter.host)).toBe(String(COMPANION_AVATAR_SIZE + 10));
    } finally { letter.unmount(); }
    const plain = renderItem(undefined, { companion: true, avatar: true });
    try {
      expect(insetOf(plain.host)).toBeNull();
    } finally { plain.unmount(); }
    const nonCompanion = renderItem({ senderSessionId: 'dev-1::task-1', senderTitle: '豆包' }, { companion: false, avatar: true });
    try {
      expect(insetOf(nonCompanion.host)).toBeNull();
    } finally { nonCompanion.unmount(); }
  });

  it('keeps the real Copy action reachable while the ask card locks the composer', async () => {
    vi.mocked(copyMessageText).mockResolvedValue('copied' as never);
    const text = 'Copy me while the ask card blocks the composer';
    const h = mount([msg('locked-copy', text, null)], {
      onQuoteSelection: undefined,
      onEditMessage: undefined,
      onAddMessageToComposer: undefined,
    });
    try {
      const copy = h.host.querySelector<HTMLElement>('[data-testid="message.copyButton"]');
      expect(copy).not.toBeNull();
      await act(async () => copy!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
      expect(copyMessageText).toHaveBeenCalledExactlyOnceWith(text);
      expect(copy!.getAttribute('aria-label')).toBe(i18n.t('message.renderer.copyStateCopied'));
    } finally {
      vi.mocked(copyMessageText).mockReset();
      h.unmount();
    }
  });
});

it('opens cross-device source labels while redacted sources remain inert', () => {
  const onOpenOriginSession = vi.fn();
  const items = buildMobileMessageRenderItems([
    msg('cross', 'go', { origin: { kind: 'session', senderSessionId: 'dev-A::task-1', senderSessionTitle: 'Source' } }),
    msg('redacted', 'go', { origin: { kind: 'session' } }),
  ], {}).filter(item => item.type === 'message');
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  act(() => root.render(<MessageRenderer items={items} onOpenOriginSession={onOpenOriginSession} />));
  const labels = host.querySelectorAll('[data-testid="message.sessionOrigin"]');
  expect(labels.length).toBe(2);
  act(() => labels.forEach(label => label.dispatchEvent(new MouseEvent('click', { bubbles: true }))));
  expect(onOpenOriginSession).toHaveBeenCalledExactlyOnceWith('dev-A::task-1');
  act(() => root.unmount());
});

it.each([false, true])('holds generated image frames through delayed decode and reentry on Android (companion=%s)', async companion => {
  const previous = Platform.OS;
  Platform.OS = 'android';
  const urls = ['b', 'c'].map(char => `cindy-media://blobs/${char.repeat(64)}.png`);
  const images = [{ width: 1400, height: 700 }, { width: 1400, height: 350 }];
  const items = buildMobileMessageRenderItems([
    { ...msg('step', { toolName: 'generate_image', toolUseId: 'step', input: {} }, null), role: 'tool_use', toolUseId: 'step' },
    { ...msg('result', { xdt_image_urls: urls }, null), role: 'tool_result', toolUseId: 'step' },
    { ...msg('reading', 'Reading here', { turnCompleted: true }), role: 'assistant' },
  ]);
  const finish: Array<() => void> = [];
  const resolve = vi.fn(({ url }: { url: string }) => new Promise(done => {
    finish.push(() => done({ url: `file:///${urls.indexOf(url)}.png`, previewable: true }));
  }));
  const complete = () => act(async () => { for (const done of finish.splice(0)) done(); });
  const mounted = mount([], { items, companion, scrollResetKey: 'original', onResolveRemoteMedia: resolve });
  const frames = () => Array.from(mounted.host.querySelectorAll('[data-testid="message.toolMediaBlock"] [data-testid="message.mediaPreviewButton"]'),
    button => Number(button.firstElementChild?.getAttribute('data-frame-height')));
  try {
    expect(mounted.host.textContent).toContain('Reading here');
    expect(frames()).toEqual([180, 180]);
    await complete();
    expect(frames()).toEqual([180, 180]);
    for (const [index, source] of images.entries()) {
      const image = previewEvents.get(`file:///${index}.png`)!;
      act(() => image.onLoad({ source }));
      act(() => image.onDisplay());
      expect(frames()).toEqual([180, 180]);
      expect(image.contentFit).toBe('scale-down');
    }
    expect(resolve).toHaveBeenCalledTimes(2);
    mounted.rerender({ items: items.filter(item => item.type !== 'tool_media') });
    expect(frames()).toEqual([]);
    mounted.rerender({ items });
    expect(frames()).toEqual([180, 180]);
    await complete();
    expect(frames()).toEqual([180, 180]);
    mounted.rerender({ items, scrollResetKey: 'reopened' });
    expect(frames()).toEqual([140, 70]);
    await complete();
    act(() => previewEvents.get('file:///0.png')!.onLoad({ source: { width: 732, height: 364 } }));
    expect(frames()).toEqual([140, 70]);
    await act(async () => previewEvents.get('file:///1.png')!.onError());
    expect(resolve).toHaveBeenLastCalledWith(expect.objectContaining({ url: urls[1], thumbnail: true }),
      expect.objectContaining({ forceRefresh: true }));
    expect(frames()).toEqual([140, 70]);
    await complete();
    await act(async () => previewEvents.get('file:///1.png')!.onError());
    expect(mounted.host.querySelector('[data-testid="message.mediaThumbFallback"]')).not.toBeNull();
    expect(frames()).toEqual([140, 70]);
  } finally {
    mounted.unmount();
    clearAttachmentIntrinsicSizes();
    Platform.OS = previous;
  }
});

it('frees queued Android thumbnails when buffered rows leave and loads a tall row below the item threshold', async () => {
  const previous = Platform.OS;
  Platform.OS = 'android';
  const items = ['a', 'b', 'c', 'd', 'e'].map(key => ({
    type: 'tool_media', key, tools: [{ media: [{ kind: 'image', url: `cindy-media://blobs/${key}.png`, previewable: false }] }],
  }));
  const starts: string[] = [];
  const finish: Array<() => void> = [];
  const queue = createRemoteMediaResolveQueue({
    resolve: ({ url }) => new Promise(done => {
      starts.push(url);
      finish.push(() => done({ url: `file:///${url.split('/').at(-1)}`, previewable: true, mimeType: 'image/png',
        ossKey: '', size: 1024, expiresAt: '2999-01-01T00:00:00Z' }));
    }),
  });
  const mounted = mount([], { items, onResolveRemoteMedia: queue.request });
  const list = viewportHarness.list;
  const coverage = list.viewabilityConfigCallbackPairs.find((pair: any) => pair.viewabilityConfig.viewAreaCoveragePercentThreshold > 0);
  const scroll = (keys: string[], tall = false) => act(async () => {
    const viewableItems = keys.map(key => ({ key, isViewable: true }));
    coverage.onViewableItemsChanged({ viewableItems });
    list.onViewableItemsChanged({ viewableItems: tall ? [] : viewableItems });
  });
  const complete = () => act(async () => { for (const done of finish.splice(0)) done(); });
  try {
    const nodes = [...mounted.host.querySelectorAll('[data-testid="message.mediaPreviewButton"]')];
    expect(nodes).toHaveLength(5);
    expect(queue.stats()).toEqual({ inFlight: 2, queued: 3 });
    await scroll(['a', 'b', 'c', 'd']);
    expect(queue.stats().queued).toBe(2);
    const shared = queue.request({ kind: 'image', url: 'cindy-media://blobs/a.png', thumbnail: true });
    await scroll(['e'], true);
    expect(nodes.every(node => mounted.host.contains(node))).toBe(true);
    expect(queue.stats()).toEqual({ inFlight: 2, queued: 1 });
    await complete();
    await expect(shared).resolves.toMatchObject({ url: 'file:///a.png' });
    expect(starts).toEqual(['a', 'b', 'e'].map(id => `cindy-media://blobs/${id}.png`));
    await complete();
    await scroll(['a', 'b', 'c', 'd']);
    await complete();
    expect(starts).toEqual(['a', 'b', 'e', 'c', 'd'].map(id => `cindy-media://blobs/${id}.png`));
    expect(queue.stats()).toEqual({ inFlight: 0, queued: 0 });
  } finally {
    mounted.unmount();
    Platform.OS = previous;
  }
});

it('holds automatic thumbnails in a retained Android history until foreground positioning resumes', async () => {
  const previous = Platform.OS;
  Platform.OS = 'android';
  const items = buildMobileMessageRenderItems([msg('photo', 'Photo', null)]).map(item => item.type === 'message'
    ? { ...item, message: { ...item.message, attachments: [{ kind: 'image' as const, name: 'a.png', uri: 'cindy-media://blobs/a.png', previewable: false }] } }
    : item);
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const resolve = vi.fn(async () => ({ url: 'file:///a.png', previewable: true, mimeType: 'image/png',
    ossKey: '', size: 1024, expiresAt: '2999-01-01T00:00:00Z' }));
  const root = createRoot(document.createElement('div'));
  const show = (foreground: boolean) => act(async () => root.render(
    <MessageHistoryPositioning.Provider value={foreground}>
      <MessageRenderer items={items} onResolveRemoteMedia={resolve} />
    </MessageHistoryPositioning.Provider>,
  ));
  try {
    await show(false);
    expect(resolve).not.toHaveBeenCalled();
    await show(true);
    expect(resolve).toHaveBeenCalledOnce();
    await show(false);
    await show(true);
    expect(resolve).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    Platform.OS = previous;
  }
});

it('opens managed audio on tap and reflects the viewer states on the message card', async () => {
  const url = `cindy-media://blobs/${'a'.repeat(64)}.wav`;
  const tool = { ...msg('voice-tool', { toolName: 'mcp:cindy:ghost_call', toolUseId: 'voice-call' }, null), role: 'tool_use' as const };
  const result = { ...msg('voice-result', { xdt_audio_tracks: [{ title: 'Voice sample', xdt_audio_url: url }] }, null),
    role: 'tool_result' as const, toolUseId: 'voice-call' };
  const items = buildMobileMessageRenderItems([tool, result]);
  const playbackSource = { url: 'https://fixture.invalid/tone.wav' };
  const resolve = vi.fn().mockResolvedValue(playbackSource);
  mockAudioViewer.mockClear();
  const mounted = mount([], { items, companion: true, onResolveRemoteMedia: resolve });
  const card = () => mounted.host.querySelector<HTMLElement>('[data-testid="message.audioAttachmentCard"]')!;
  try {
    expect(card().textContent).toContain('Voice sample');
    expect(card().querySelector('[data-testid="audio-fetch-icon"]')).not.toBeNull();
    expect(card().querySelector('[data-testid="play-icon"]')).toBeNull();
    expect(card().textContent).toContain(i18n.t('message.attachmentPreview.fetchAudio'));
    expect(resolve).not.toHaveBeenCalled();
    await act(async () => {
      card().click();
      await Promise.resolve();
      expect(resolve).toHaveBeenCalledWith(
        { kind: 'audio', url, previewable: false }, { signal: expect.any(AbortSignal), front: true },
      );
    });
    const firstViewer = mockAudioViewer.mock.lastCall?.[0]!;
    expect(card().getAttribute('aria-disabled')).toBe('true');
    expect(card().textContent).toContain(i18n.t('message.renderer.loading'));
    await expect(firstViewer.resolve(new AbortController().signal)).resolves.toBe(playbackSource);
    expect(resolve).toHaveBeenCalledTimes(1);
    act(() => firstViewer.onAudioPhaseChange?.('ready'));
    expect(card().querySelector('[data-testid="play-icon"]')).not.toBeNull();
    expect(card().textContent).toContain(i18n.t('message.renderer.playAudio'));
    act(() => firstViewer.onAudioPhaseChange?.('error'));
    expect(card().querySelector('[data-testid="retry-icon"]')).not.toBeNull();
    expect(card().textContent).toContain(i18n.t('message.attachmentPreview.retry'));
    resolve.mockRejectedValueOnce(new Error('Controller offline'));
    await act(async () => card().click());
    expect(card().textContent).toContain(i18n.t('message.attachmentPreview.retry'));
    await act(async () => card().click());
    expect(resolve).toHaveBeenLastCalledWith(
      { kind: 'audio', url, previewable: false }, { signal: expect.any(AbortSignal), front: true, forceRefresh: true },
    );
  } finally {
    mounted.unmount();
  }
});

it('keeps the newest command images under the folded work until it is expanded', () => {
  const urls = ['a', 'b', 'c', 'd', 'e'].map(char => `cindy-media://blobs/${char.repeat(64)}.png`);
  const items = buildMobileMessageRenderItems([
    { ...msg('chart-ask', 'Draw the charts', null), role: 'user' },
    { ...msg('chart-step', { toolName: 'Bash', toolUseId: 'chart-step', input: { command: 'python draw.py' } }, null), role: 'tool_use', toolUseId: 'chart-step' },
    { ...msg('chart-result', JSON.stringify({ text: 'saved', cindy_process_media: urls.map(url => ({ kind: 'image', url, source: 'command' })) }), null),
      role: 'tool_result', toolUseId: 'chart-step' },
    { ...msg('chart-reply', 'Done.', { assistantPhase: 'final_answer', turnCompleted: true }), role: 'assistant' },
  ]);
  const mounted = mount([], { items });
  try {
    const inFold = () => mounted.host.querySelectorAll('[data-testid="message.workFoldImages"] [data-testid="message.mediaPreviewButton"]').length;
    const all = () => mounted.host.querySelectorAll('[data-testid="message.mediaPreviewButton"]').length;
    expect([inFold(), all()]).toEqual([4, 4]);
    act(() => mounted.host.querySelector('[data-testid="message.workGroupToggle"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect([inFold(), all()]).toEqual([0, 5]);
  } finally {
    mounted.unmount();
  }
});

it.each([
  ['generate_image', true],
  ['Read', false],
] as const)('places %s process images outside the fold only for generated pictures', (toolName, outside) => {
  const url = `cindy-media://blobs/${'a'.repeat(64)}.png`;
  const rows: RemoteMessage[] = [
    { ...msg(`${toolName}-ask`, 'Draw a poster', null), role: 'user' },
    { ...msg(`${toolName}-step`, { toolName, toolUseId: `${toolName}-step`, acpKind: 'other', input: {} }, null), role: 'tool_use', toolUseId: `${toolName}-step` },
    { ...msg(`${toolName}-result`, JSON.stringify({ text: 'Done', cindy_process_media: [{ kind: 'image', url }] }), null),
      role: 'tool_result', toolUseId: `${toolName}-step` },
    { ...msg(`${toolName}-reply`, 'Here is the poster.', { assistantPhase: 'final_answer', turnCompleted: true }), role: 'assistant' },
  ];
  const items = buildMobileMessageRenderItems(rows);
  expect(items.flatMap((item) => item.type === 'tool_media' ? item.tools.flatMap((tool) => tool.media?.map((media) => media.url) ?? []) : []))
    .toEqual(outside ? [url] : []);
  const mounted = mount([], { items });
  try {
    const previews = () => mounted.host.querySelectorAll('[data-testid="message.mediaPreviewButton"]');
    expect(mounted.host.querySelectorAll('[data-testid="message.toolMediaBlock"] [data-testid="message.mediaPreviewButton"]'))
      .toHaveLength(outside ? 1 : 0);
    for (const toggle of mounted.host.querySelectorAll<HTMLElement>('[data-testid="message.workGroupToggle"], [data-testid="message.toolGroupToggle"]')) {
      act(() => toggle.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    }
    expect(mounted.host.querySelector('[data-testid="message.toolRow"]')).not.toBeNull();
    expect(previews()).toHaveLength(1);
  } finally {
    mounted.unmount();
  }
});

it.each([
  ['Bash', JSON.stringify({ text: 'saved', cindy_process_media: [{ kind: 'image', url: `cindy-media://blobs/${'a'.repeat(64)}.png` }] })],
  ['mcp:cindy:media', JSON.stringify({ ok: true, url: `cindy-media://blobs/${'a'.repeat(64)}.png`,
    xdt_image_urls: [`cindy-media://blobs/${'a'.repeat(64)}.png`] })],
] as const)('previews the image a %s step produced inside that step', (toolName, result) => {
  const rows: RemoteMessage[] = [
    { ...msg(`${toolName}-new-ask`, 'Take a screenshot', null), role: 'user' },
    { ...msg(`${toolName}-new-step`, { toolName, toolUseId: `${toolName}-new-step`, input: {} }, null), role: 'tool_use', toolUseId: `${toolName}-new-step` },
    { ...msg(`${toolName}-new-result`, result, null), role: 'tool_result', toolUseId: `${toolName}-new-step` },
    { ...msg(`${toolName}-new-reply`, 'Done.', { assistantPhase: 'final_answer', turnCompleted: true }), role: 'assistant' },
  ];
  const mounted = mount([], { items: buildMobileMessageRenderItems(rows) });
  try {
    for (const toggle of mounted.host.querySelectorAll<HTMLElement>('[data-testid="message.workGroupToggle"], [data-testid="message.toolGroupToggle"]')) {
      act(() => toggle.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    }
    const row = mounted.host.querySelector('[data-testid="message.toolRow"]')!;
    const outside = mounted.host.querySelectorAll('[data-testid="message.toolMediaBlock"] [data-testid="message.mediaPreviewButton"]').length;
    expect(row).not.toBeNull();
    expect(mounted.host.querySelectorAll('[data-testid="message.mediaPreviewButton"]')).toHaveLength(outside + 1);
  } finally {
    mounted.unmount();
  }
});

it.each([true, false])('aligns tool audio to the reply column when a Bot portrait is present (%s)', (companion) => {
  const tool = { ...msg('voice-tool', { toolName: 'mcp:cindy:ghost_call', toolUseId: 'voice-call' }, null), role: 'tool_use' as const };
  const result = { ...msg('voice-result', { xdt_audio_tracks: [{ title: 'Tone.wav', xdt_audio_url: 'xdt-audio://tone.wav' }] }, null),
    role: 'tool_result' as const, toolUseId: 'voice-call' };
  const final = { ...msg('reply', 'Here is the audio.', { assistantPhase: 'final_answer', turnCompleted: true }), role: 'assistant' as const };
  const items = buildMobileMessageRenderItems([tool, result, final]).map(item => item.type === 'tool_media'
    ? { ...item, tools: item.tools.map(entry => ({ ...entry,
      files: [{ kind: 'file' as const, title: 'Readme.pdf', url: `cindy-media://blobs/${'b'.repeat(64)}.pdf` }],
    })) }
    : item);
  const mounted = mount([], { items, companion, companionAvatar: <i data-testid="partner-portrait" /> });
  try {
    const output = mounted.host.querySelector('[data-testid="message.toolMediaBlock"]')!;
    const audio = output.querySelector('[data-testid="message.audioAttachmentCard"]')!;
    expect(audio.parentElement?.getAttribute('data-padding-left')).toBe(companion ? String(COMPANION_AVATAR_SIZE + 10) : null);
    const file = output.querySelector('[data-testid="message.filePreviewButton.pdf"]');
    expect(file?.parentElement).toBe(output);
    expect(output.getAttribute('data-padding-left')).toBeNull();
    expect(output.parentElement?.getAttribute('data-padding-left')).toBeNull();
    expect(output.querySelector('[data-testid="partner-portrait"]')).toBeNull();
  } finally {
    mounted.unmount();
  }
});

it('passes the save-to-phone handler with the original filename to the viewer opened from a delivered chart.png card', async () => {
  const previousPlatform = Platform.OS;
  Platform.OS = 'android';
  const url = 'xdt-file://open?path=' + encodeURIComponent('/tmp/chart.png');
  const saveFileAs = vi.fn().mockResolvedValue('saved');
  nativeSaveHarness.saveFileAs = saveFileAs;
  vi.mocked(downloadRemoteMediaShareTemp).mockReset().mockResolvedValueOnce('file:///cache/share/chart.png');
  lightboxHarness.props = null;
  const resolve = vi.fn(async (media: { url: string }) => ({
    url: media.url, previewable: true, mimeType: 'image/png', ossKey: '', size: 3, expiresAt: '',
  }));
  const messages: RemoteMessage[] = [
    msg('chart-ask', 'Deliver the chart', null),
    { ...msg('chart-step', { toolName: 'mcp__cindy__deliver_files', toolUseId: 'chart-step', input: {} }, null),
      role: 'tool_use' as const, toolUseId: 'chart-step' },
    { ...msg('chart-result', JSON.stringify({ ok: true, xdt_delivered_files: [{ url, size: 3 }] }), null),
      role: 'tool_result' as const, toolUseId: 'chart-step' },
    { ...msg('chart-reply', 'Done.', { assistantPhase: 'final_answer', turnCompleted: true }), role: 'assistant' as const },
  ];
  const items = buildMobileMessageRenderItems(messages, { isSessionStreaming: false });
  const mounted = mount([], { items, remoteDeviceId: 'mac', onResolveRemoteMedia: resolve });
  try {
    const card = mounted.host.querySelector<HTMLElement>('[data-testid="message.delivery.open"][aria-label="chart.png"]');
    expect(card).not.toBeNull();
    await act(async () => { card!.click(); });
    const props = lightboxHarness.props as any;
    expect(props).not.toBeNull();
    expect(props!.onSaveFile).toBeTypeOf('function');
    const image = props!.images.find((entry: any) => entry.payload?.media?.url === url);
    expect(image).toBeDefined();
    const signal = new AbortController().signal;
    await act(async () => {
      await props!.onSaveFile(image.payload.media, 'file:///cache/chart.png', 'image/png', signal);
    });
    expect(downloadRemoteMediaShareTemp).toHaveBeenCalledExactlyOnceWith('file:///cache/chart.png', 'image/png', 'chart.png', signal);
    expect(saveFileAs).toHaveBeenCalledExactlyOnceWith('file:///cache/share/chart.png', 'chart.png', 'image/png');
  } finally {
    nativeSaveHarness.saveFileAs = undefined;
    mounted.unmount();
    Platform.OS = previousPlatform;
  }
});

it('passes the same save-to-phone handler to the mixed delivery viewer when paging to its image', async () => {
  const previousPlatform = Platform.OS;
  Platform.OS = 'android';
  const chartUrl = 'xdt-file://open?path=' + encodeURIComponent('/tmp/chart.png');
  const pdfUrl = 'xdt-file://open?path=' + encodeURIComponent('/tmp/report.pdf');
  const saveFileAs = vi.fn().mockResolvedValue('saved');
  nativeSaveHarness.saveFileAs = saveFileAs;
  vi.mocked(downloadRemoteMediaShareTemp).mockReset().mockResolvedValueOnce('file:///cache/share/chart.png');
  lightboxHarness.props = null;
  const resolve = vi.fn(async (media: { url: string }) => ({
    url: media.url, previewable: true, mimeType: 'image/png', ossKey: '', size: 3, expiresAt: '',
  }));
  const messages: RemoteMessage[] = [
    msg('mixed-ask', 'Deliver both files', null),
    { ...msg('mixed-step', { toolName: 'mcp__cindy__deliver_files', toolUseId: 'mixed-step', input: {} }, null),
      role: 'tool_use' as const, toolUseId: 'mixed-step' },
    { ...msg('mixed-result', JSON.stringify({ ok: true, xdt_delivered_files: [
      { url: chartUrl, size: 3 }, { url: pdfUrl, size: 5 },
    ] }), null), role: 'tool_result' as const, toolUseId: 'mixed-step' },
    { ...msg('mixed-reply', 'Done.', { assistantPhase: 'final_answer', turnCompleted: true }), role: 'assistant' as const },
  ];
  const items = buildMobileMessageRenderItems(messages, { isSessionStreaming: false });
  const mounted = mount([], { items, remoteDeviceId: 'mac', onResolveRemoteMedia: resolve });
  try {
    const card = mounted.host.querySelector<HTMLElement>('[data-testid="message.delivery.open"][aria-label="report.pdf"]');
    expect(card).not.toBeNull();
    await act(async () => { card!.click(); });
    const props = lightboxHarness.props as any;
    expect(props).not.toBeNull();
    expect(props!.onSaveFile).toBeTypeOf('function');
    const image = props!.images.find((entry: any) => entry.payload?.media?.url === chartUrl);
    expect(image?.title).toBe('chart.png');
    const signal = new AbortController().signal;
    await act(async () => {
      await props!.onSaveFile(image.payload.media, 'file:///cache/chart.png', 'image/png', signal);
    });
    expect(downloadRemoteMediaShareTemp).toHaveBeenCalledExactlyOnceWith('file:///cache/chart.png', 'image/png', 'chart.png', signal);
    expect(saveFileAs).toHaveBeenCalledExactlyOnceWith('file:///cache/share/chart.png', 'chart.png', 'image/png');
  } finally {
    nativeSaveHarness.saveFileAs = undefined;
    mounted.unmount();
    Platform.OS = previousPlatform;
  }
});

it('keeps addressless group files on their ID-based open path', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  const onOpenFile = vi.fn();
  const onResolveRemoteMedia = vi.fn();
  const layout = buildMessageContentLayout({ screenWidth: 320 });
  act(() => root.render(
    <AttachmentStrip attachments={[
      { kind: 'file', name: 'Readme.pdf', previewable: false },
      { kind: 'file', name: '录音附件.wav', mimeType: 'audio/wav', previewable: false },
    ]} messageKey="sent-audio" align="right" layout={layout}
    usePreviewState={useState} onOpenFile={onOpenFile} onResolveRemoteMedia={onResolveRemoteMedia} />,
  ));
  try {
    const file = host.querySelector<HTMLElement>('[data-testid="message.filePreviewButton"]');
    expect(file?.textContent).toContain('录音附件.wav');
    expect(host.querySelector('[data-testid="message.audioAttachmentCard"]')).toBeNull();
    expect(host.querySelector('[data-testid="message.filePreviewButton.pdf"]')).not.toBeNull();
    act(() => file!.click());
    expect(onOpenFile).toHaveBeenCalledExactlyOnceWith(1);
    expect(onResolveRemoteMedia).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
  }
});

it.each([[320, 252], [402, 304], [834, 320]])(
  'gives short and long audio cards the same width at a %d pt screen', (screenWidth, expectedWidth) => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const host = document.createElement('div');
    const root = createRoot(host);
    act(() => root.render(
      <AttachmentStrip attachments={[
        { kind: 'file', name: 'Tone.wav', path: '/fixture/Tone.wav', previewable: false },
        { kind: 'file', name: '小猫观察日记 · 片头旁白和客厅环境声 · 第三版试听录音.wav', path: '/fixture/voice.wav', previewable: false },
      ]} messageKey="audio-width" align="left" layout={buildMessageContentLayout({ screenWidth })} usePreviewState={useState} />,
    ));
    try {
      const widths = Array.from(host.querySelectorAll('[data-testid="message.audioAttachmentCard"]'),
        (card) => card.getAttribute('data-set-width'));
      expect(widths).toEqual([String(expectedWidth), String(expectedWidth)]);
    } finally {
      act(() => root.unmount());
    }
  },
);

it('updates a retained audio card when the chat viewport resizes', () => {
  const portrait = viewportHarness.window;
  viewportHarness.memoizedCells = true;
  const tool = { ...msg('voice-tool', { toolName: 'mcp:cindy:ghost_call', toolUseId: 'voice-call' }, null), role: 'tool_use' as const };
  const result = { ...msg('voice-result', { xdt_audio_tracks: [{ title: 'Tone.wav', xdt_audio_url: 'xdt-audio://tone.wav' }] }, null),
    role: 'tool_result' as const, toolUseId: 'voice-call' };
  const mounted = mount([], { items: buildMobileMessageRenderItems([tool, result]) });
  const width = () => mounted.host.querySelector('[data-testid="message.audioAttachmentCard"]')?.getAttribute('data-set-width');
  try {
    expect(width()).toBe('304');
    act(() => {
      viewportHarness.window = { ...portrait, width: 874, height: 402 };
      viewportHarness.windowListeners.forEach((listener) => listener());
    });
    expect(width()).toBe('320');
  } finally {
    mounted.unmount();
    viewportHarness.memoizedCells = false;
    viewportHarness.window = portrait;
  }
});

it('opens public audio in the attachment player without a computer resolver', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.createElement('div'));
  mockAudioViewer.mockClear();
  const url = 'https://fixture.invalid/tone.wav';
  try {
    vi.mocked(usePreviewChromeFrame).mockClear();
    act(() => root.render(<MessagePayloadModal payload={null} onClose={() => {}} />));
    expect(usePreviewChromeFrame).not.toHaveBeenCalled();
    const payload = buildMediaPayload({ kind: 'audio', url, mimeType: 'audio/wav', previewable: true }, 'Tone');
    act(() => root.render(<MessagePayloadModal payload={payload} onClose={() => {}} />));
    const preview = mockAudioViewer.mock.lastCall?.[0];
    expect(preview).toMatchObject({ mediaKind: 'audio' });
    await expect(preview?.resolve(new AbortController().signal)).resolves.toEqual({ url, mimeType: 'audio/wav' });
  } finally {
    act(() => root.unmount());
  }
});

it('hides non-mismatch dispatchRoute and shows readable plugin names only on fallback mismatch', () => {
  const normal = mount([
    msg('normal-route', '普通消息', {
      dispatchRoute: {
        agentKind: 'acp',
        model: 'gemini-4-neon',
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        agentDeviceId: null,
      },
    }),
  ]);
  try {
    expect(normal.host.querySelector('[data-testid="message.dispatchRoute"]')).toBeNull();
    expect(normal.host.textContent).not.toContain('acp-plugin:');
    expect(normal.host.textContent).not.toContain('插件引擎');
  } finally {
    normal.unmount();
  }

  const fallback = mount([
    msg('fallback-route', '回退消息', {
      dispatchRoute: {
        agentKind: 'acp',
        model: 'gemini-4-neon',
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        agentDeviceId: null,
        engineName: 'Antigravity',
        selected: {
          agentKind: 'codex',
          model: 'gpt-6-astra',
          providerId: 'openai',
          agentDeviceId: null,
        },
        switchError: '[DEVICE_LINK_TIMEOUT] Target preparation timed out',
      },
    }),
  ]);
  try {
    expect(fallback.host.textContent).toContain('本次使用 Antigravity · gemini-4-neon，Codex · openai · gpt-6-astra 尚未就绪');
    expect(fallback.host.textContent).not.toContain('acp-plugin:');
  } finally {
    fallback.unmount();
  }
});

it('keeps the ordinary session task link and message bubble when the companion chip is available', () => {
  const reply = { ...msg('answer', '见[排查任务](cindy://session/example)', null), role: 'assistant' as const };
  const incoming = msg('incoming', '结果已就绪', {
    origin: { kind: 'session', senderSessionId: 'example', senderSessionTitle: '排查任务' },
  });
  const mounted = mount([reply, incoming], { onOpenSessionLink: vi.fn() });
  try {
    expect(mounted.host.textContent).toContain('↳\u00a0排查任务');
    expect(mounted.host.querySelector('[data-testid="message.userBubble"]')).not.toBeNull();
    mounted.rerender({ companion: true });
    expect(mounted.host.textContent).not.toContain('↳\u00a0排查任务');
    expect(mounted.host.querySelector('[data-testid="companion.taskLetterPill"]')).not.toBeNull();
    mounted.rerender({ companion: false });
    expect(mounted.host.textContent).toContain('↳\u00a0排查任务');
    expect(mounted.host.querySelector('[data-testid="companion.taskLetterPill"]')).toBeNull();
  } finally {
    mounted.unmount();
  }
});

it('keeps the Android companion task title in the selectable paragraph and opens the link', () => {
  const previous = Platform.OS;
  Platform.OS = 'android';
  const onOpenSessionLink = vi.fn();
  const url = 'cindy://session/example';
  const mounted = mount([{ ...msg('answer', `查看[排查任务](${url})后继续`, null), role: 'assistant' }], {
    companion: true, onOpenSessionLink,
  });
  try {
    const link = [...mounted.host.querySelectorAll<HTMLElement>('[data-native-text]')].find(span =>
      !span.childElementCount && span.textContent?.includes('排查任务'));
    expect(link?.parentElement?.hasAttribute('data-native-text')).toBe(true);
    act(() => link!.click());
    expect(onOpenSessionLink).toHaveBeenCalledWith(url);
  } finally {
    mounted.unmount();
    Platform.OS = previous;
  }
});

it('renders companion task letters as a collapsible left-aligned pill instead of a user bubble', () => {
  const onOpenOriginSession = vi.fn();
  const bodyText = '群聊表情头像已恢复并推回原分支。\n第二行补充细节。'.padEnd(1799, '文') + '🦊' + '**原文**'.repeat(400);
  const letter = msg(
    'letter-1',
    bodyText,
    { origin: { kind: 'session', senderSessionId: 'dev-1::task-emoji', senderSessionTitle: '优化群聊emoji交互体验' } },
  );
  const mounted = mount([letter], {
    companion: true,
    companionAvatar: <div data-testid="avatar" />,
    remoteDeviceId: 'dev-1',
    onOpenOriginSession,
  });
  try {
    expect(mounted.host.querySelector('[data-testid="message.userBubble"]')).toBeNull();
    expect(mounted.host.querySelector('[data-testid="message.sessionOrigin"]')).toBeNull();
    const row = mounted.host.querySelector<HTMLElement>('[data-testid="companion.taskLetterRow"]');
    const pill = mounted.host.querySelector<HTMLElement>('[data-testid="companion.taskLetterPill"]');
    expect(row?.getAttribute('data-padding-left')).toBe('38');
    expect(pill?.textContent).toContain('优化群聊emoji交互体验');
    expect(pill?.textContent).toContain('回信');
    expect(pill?.textContent).toContain('群聊表情头像已恢复并推回原分支。');
    expect(mounted.host.querySelector('[data-testid="companion.taskLetterBody"]')).toBeNull();

    act(() => pill!.click());
    const body = mounted.host.querySelector<HTMLElement>('[data-testid="companion.taskLetterBody"]');
    const runs = [...body!.querySelectorAll('[data-native-text-view] [data-selectable="true"]')].map(node => node.textContent!);
    expect(runs.join('')).toBe(bodyText);
    expect(runs.every(run => run.length <= 1800 && !/[\uD800-\uDBFF]$/.test(run))).toBe(true);
    const openBtn = mounted.host.querySelector<HTMLElement>('[data-testid="companion.taskLetterOpen"]');
    expect(openBtn?.textContent).toContain('打开任务');
    act(() => openBtn!.click());
    expect(onOpenOriginSession).toHaveBeenCalledExactlyOnceWith('dev-1::task-emoji');
  } finally {
    mounted.unmount();
  }
});

it('renders scheduled automation requests as a collapsible left-aligned pill in both companion and regular sessions', () => {
  const promptText = '每天 08:30 汇总昨天 GitHub 与邮件重点，按紧急度排序并输出三行摘要。';
  const scheduled = msg(
    'auto-1',
    promptText,
    { origin: { kind: 'scheduler', scheduleId: 'sched-daily', scheduleName: '晨间日报' } },
  );
  const companionMounted = mount([scheduled], {
    companion: true,
    companionAvatar: <div data-testid="avatar" />,
  });
  try {
    expect(companionMounted.host.querySelector('[data-testid="message.userBubble"]')).toBeNull();
    const row = companionMounted.host.querySelector<HTMLElement>('[data-testid="message.automationRequestRow"]');
    const pill = companionMounted.host.querySelector<HTMLElement>('[data-testid="message.automationRequestPill"]');
    expect(row?.getAttribute('data-padding-left')).toBe('38');
    expect(pill?.textContent).toContain('由自动化「晨间日报」发送');
    expect(companionMounted.host.querySelector('[data-testid="message.automationRequestBody"]')).toBeNull();

    act(() => pill!.click());
    const body = companionMounted.host.querySelector<HTMLElement>('[data-testid="message.automationRequestBody"]');
    expect(body?.textContent).toContain(promptText);
    expect(body?.textContent).toContain('自动化 ID：sched-daily');

    act(() => pill!.click());
    expect(companionMounted.host.querySelector('[data-testid="message.automationRequestBody"]')).toBeNull();
  } finally {
    companionMounted.unmount();
  }

  const regularMounted = mount([scheduled, msg('human-1', '普通用户消息', null)]);
  try {
    const row = regularMounted.host.querySelector<HTMLElement>('[data-testid="message.automationRequestRow"]');
    expect(row).not.toBeNull();
    expect(row?.getAttribute('data-padding-left')).not.toBe('38');
    expect(regularMounted.host.querySelector('[data-testid="message.automationRequestPill"]')?.textContent).toContain('由自动化「晨间日报」发送');
    const humanBubble = regularMounted.host.querySelector<HTMLElement>('[data-testid="message.userBubble"]');
    expect(humanBubble?.textContent).toContain('普通用户消息');
  } finally {
    regularMounted.unmount();
  }
});

it('opens existing topics from expanded scheduled requests even before their first reply', () => {
  const rootClientId = 'scheduled-topic-root';
  const open = vi.fn();
  const topics = (replyCount?: number) => ({
    avatar: null, busy: false, open,
    threads: new Map(replyCount === undefined ? [] : [[rootClientId, { rootClientId, replyCount }]]),
  });
  const scheduled = msg(rootClientId, '检查构建结果', {
    origin: { kind: 'scheduler', scheduleId: 'sched-build' },
  });
  const h = mount([scheduled], { companion: true, companionThreads: topics() });
  try {
    const pill = h.host.querySelector<HTMLElement>('[data-testid="message.automationRequestPill"]')!;
    const action = () => h.host.querySelector<HTMLElement>('[data-testid="companion.messageThread"]');
    const summary = () => h.host.querySelector<HTMLElement>(`[data-testid="companion.thread.${rootClientId}"]`);
    act(() => pill.click());
    expect(action()).toBeNull();
    expect(summary()).toBeNull();

    h.rerender({ companionThreads: topics(0) });
    expect(action()?.textContent).toBe(i18n.t('groupChat.thread.open'));
    expect(summary()).toBeNull();
    act(() => action()!.click());

    h.rerender({ companionThreads: topics(2) });
    expect(summary()?.textContent).toContain(i18n.t('groupChat.thread.replyCount', { count: 2 }));
    act(() => summary()!.click());
    expect(open.mock.calls).toEqual([
      [expect.objectContaining({ source: expect.objectContaining({ clientId: rootClientId }) })],
      [expect.objectContaining({ source: expect.objectContaining({ clientId: rootClientId }) })],
    ]);

    act(() => pill.click());
    expect(action()).toBeNull();
    expect(summary()).toBeNull();
  } finally {
    h.unmount();
  }
});

it('edits the latest scheduled request from its left-aligned action bar', () => {
  const onEditMessage = vi.fn();
  const prompt = '检查构建结果';
  const mounted = mount([msg('scheduled-edit', prompt, {
    origin: { kind: 'scheduler', scheduleId: 'sched-build' },
  })], { onEditMessage });
  try {
    const row = mounted.host.querySelector('[data-testid="message.automationRequestRow"]')!;
    const caption = row.querySelector<HTMLElement>('[data-testid="message.automationRequestPill"]')!;
    expect(row.querySelector('[data-testid="message.editButton"]')).toBeNull();
    act(() => caption.click());
    const edit = row.querySelector<HTMLElement>('[data-testid="message.editButton"]')!;
    act(() => edit.click());
    expect(onEditMessage).toHaveBeenCalledExactlyOnceWith('scheduled-edit', expect.objectContaining({ text: prompt }));
  } finally {
    mounted.unmount();
  }
});

it('keeps the model fallback notice visible when a scheduled request is collapsed or expanded', () => {
  const warning = '本次使用 Codex · openai · gpt-6-astra，Antigravity · gemini-4-neon 尚未就绪';
  const mounted = mount([msg('scheduled-fallback', '汇总构建结果', {
    origin: { kind: 'scheduler', scheduleId: 'sched-build' },
    dispatchRoute: {
      agentKind: 'codex',
      model: 'gpt-6-astra',
      providerId: 'openai',
      agentDeviceId: null,
      selected: {
        agentKind: 'acp',
        model: 'gemini-4-neon',
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        agentDeviceId: null,
        engineName: 'Antigravity',
      },
      switchError: '[DEVICE_LINK_TIMEOUT] Target preparation timed out',
    },
  })], { companion: true });
  try {
    const row = mounted.host.querySelector('[data-testid="message.automationRequestRow"]')!;
    const caption = row.querySelector<HTMLElement>('[data-testid="message.automationRequestPill"]')!;
    expect(row.querySelector('[data-testid="message.automationRequestBody"]')).toBeNull();
    expect(row.textContent).toContain(warning);
    const details = [...row.querySelectorAll<HTMLElement>('div')].find(
      (node) => node.textContent === i18n.t('session.tail.showErrorDetails') && node.onclick,
    );
    expect(details).toBeDefined();
    act(() => details!.click());
    expect(row.textContent).toContain('Target preparation timed out');
    act(() => caption.click());
    expect(row.textContent).toContain(warning);
    expect(row.querySelector('[data-testid="message.automationRequestBody"]')?.textContent).toContain('汇总构建结果');
  } finally {
    mounted.unmount();
  }
});

it('preserves a collapsed scheduled automation request body in mobile conversation share image export', () => {
  const promptText = '每天 08:30 汇总昨天 GitHub 与邮件重点，按紧急度排序。';
  const replyText = '今早共有 2 项待处理：回归检查通过，测试构建已恢复。';
  const rawMessages: RemoteMessage[] = [
    msg('auto-share-1', promptText, {
      origin: { kind: 'scheduler', scheduleId: 'sched-daily', scheduleName: '晨间日报' },
    }),
    { ...msg('auto-reply-1', replyText, null), role: 'assistant' },
  ];
  const items = buildMobileMessageRenderItems(rawMessages, { isSessionStreaming: false });
  const shareColors: ConversationShareWebViewColors = {
    background: palettes.light.surface,
    border: palettes.light.border,
    codeSurface: palettes.light.chatCodeSurface,
    dark: false,
    inlineCode: palettes.light.chatInlineCodeText,
    surfaceChip: palettes.light.surfaceChip,
    surfaceElevated: palettes.light.surfaceElevated,
    syntax: {
      comment: palettes.light.syntaxComment,
      function: palettes.light.syntaxFunction,
      keyword: palettes.light.syntaxKeyword,
      number: palettes.light.syntaxNumber,
      property: palettes.light.syntaxProperty,
      string: palettes.light.syntaxString,
    },
    textPrimary: palettes.light.textPrimary,
    textSecondary: palettes.light.textSecondary,
    textTertiary: palettes.light.textTertiary,
  };
  shareSelectionStore.enter('s', 'auto-reply-1');
  const mounted = mount(rawMessages, { companion: true, shareSelectionActive: true });
  try {
    const row = mounted.host.querySelector<HTMLElement>('[data-testid="message.automationRequestRow"]');
    expect(row).not.toBeNull();
    expect(mounted.host.querySelector('[data-testid="message.automationRequestBody"]')).toBeNull();

    const checkbox = mounted.host.querySelector<HTMLElement>('[data-testid="session.shareImage.checkbox.auto-share-1"]');
    expect(checkbox).not.toBeNull();
    act(() => checkbox!.click());

    expect(shareSelectionStore.isSelected('auto-share-1')).toBe(true);
    expect(mounted.host.querySelector('[data-testid="message.automationRequestBody"]')).toBeNull();

    const shareMessages = collectConversationShareMessages(items, () => false);
    const allShareableIds = shareMessages.map((message) => message.clientId);
    const selectedMessages = shareSelectionStore
      .getSelectedIdsInOrder(allShareableIds)
      .map((clientId) => shareMessages.find((message) => message.clientId === clientId))
      .filter((message): message is NonNullable<typeof message> => message !== undefined);

    expect(selectedMessages.map((message) => message.clientId)).toEqual(['auto-share-1', 'auto-reply-1']);
    expect(selectedMessages[0]?.body).toBe(promptText);

    const html = buildConversationShareHtml({
      allShareableIds,
      colors: shareColors,
      contentWidth: 390,
      selectedMessages,
    });
    expect(html).toContain(promptText);
    expect(html).toContain(replyText);
    expect(html).not.toContain('sched-daily');
    expect(html).not.toContain('晨间日报');

    const svgLayout = buildConversationShareSvgLayout({
      allShareableIds,
      colors: shareColors,
      messages: selectedMessages,
      width: 390,
    });
    const svgText = svgLayout.bubbles
      .flatMap((bubble) => bubble.textBlocks.flatMap((block) => block.lines))
      .join('');
    expect(svgText).toContain(promptText);
    expect(svgText).toContain(replyText);
    expect(svgText).not.toContain('sched-daily');
    expect(svgText).not.toContain('晨间日报');
  } finally {
    mounted.unmount();
    shareSelectionStore.exit();
  }
});

it('keeps a folded plugin directive out of mobile conversation share image export', () => {
  const text = '$art cat';
  const history = expandGhostCommand(text, [
    { manifest: { id: 'art', name: 'Art', command: 'art' }, enabled: true },
  ]);
  const rawMessages: RemoteMessage[] = [msg('artifact-share-1', history, null)];
  const items = buildMobileMessageRenderItems(rawMessages, { isSessionStreaming: false });
  const shareColors: ConversationShareWebViewColors = {
    background: palettes.light.surface,
    border: palettes.light.border,
    codeSurface: palettes.light.chatCodeSurface,
    dark: false,
    inlineCode: palettes.light.chatInlineCodeText,
    surfaceChip: palettes.light.surfaceChip,
    surfaceElevated: palettes.light.surfaceElevated,
    syntax: {
      comment: palettes.light.syntaxComment,
      function: palettes.light.syntaxFunction,
      keyword: palettes.light.syntaxKeyword,
      number: palettes.light.syntaxNumber,
      property: palettes.light.syntaxProperty,
      string: palettes.light.syntaxString,
    },
    textPrimary: palettes.light.textPrimary,
    textSecondary: palettes.light.textSecondary,
    textTertiary: palettes.light.textTertiary,
  };
  shareSelectionStore.enter('s');
  const mounted = mount(rawMessages, { shareSelectionActive: true });
  try {
    expect(mounted.host.textContent).toContain(text);
    expect(mounted.host.textContent).not.toContain('ghost_call');

    const checkbox = mounted.host.querySelector<HTMLElement>('[data-testid="session.shareImage.checkbox.artifact-share-1"]');
    expect(checkbox).not.toBeNull();
    act(() => checkbox!.click());

    const shareMessages = collectConversationShareMessages(items, () => false);
    expect(shareMessages).toHaveLength(1);
    const allShareableIds = shareMessages.map((message) => message.clientId);
    const selectedMessages = shareSelectionStore
      .getSelectedIdsInOrder(allShareableIds)
      .map((clientId) => shareMessages.find((message) => message.clientId === clientId))
      .filter((message): message is NonNullable<typeof message> => message !== undefined);

    expect(selectedMessages).toHaveLength(1);
    expect(selectedMessages[0]?.body).toBe(text);
    expect(JSON.stringify(selectedMessages)).not.toContain('ghost_call');

    const html = buildConversationShareHtml({
      allShareableIds,
      colors: shareColors,
      contentWidth: 390,
      selectedMessages,
    });
    expect(html).toContain(text);
    expect(html).not.toContain('ghost_call');

    const svgLayout = buildConversationShareSvgLayout({
      allShareableIds,
      colors: shareColors,
      messages: selectedMessages,
      width: 390,
    });
    const svgText = svgLayout.bubbles
      .flatMap((bubble) => bubble.textBlocks.flatMap((block) => block.lines))
      .join('');
    expect(svgText).toContain(text);
    expect(svgText).not.toContain('ghost_call');
  } finally {
    mounted.unmount();
    shareSelectionStore.exit();
  }
});

it('renders companion started tasks in the reply footer and standalone card with live status', () => {
  const onOpenOriginSession = vi.fn();
  const onOpenSessionLink = vi.fn();
  const sharedLink = 'cindy://session/shared-target?device=shared-task-peer';
  remoteSessionStore.setDeviceSessions('dev-1', 'Mac', [
    {
      id: 'task-live',
      userId: 'u',
      title: '盘点模型配置入口的智能路由接入与切换方式',
      workingDir: '/repo',
      workspaceKind: 'project',
      model: 'claude',
      effort: 'medium',
      permissionMode: 'default',
      fastMode: false,
      status: 'active',
      agentKind: 'cc',
      userSendAt: null,
      createdAt: '2026-11-30T00:00:00Z',
      updatedAt: '2026-11-30T00:00:00Z',
      deviceLinkDeviceId: 'dev-1',
    },
    {
      id: 'task-archived',
      userId: 'u',
      title: '历史已归档任务',
      workingDir: '/repo',
      workspaceKind: 'project',
      model: 'claude',
      effort: 'medium',
      permissionMode: 'default',
      fastMode: false,
      status: 'archived',
      agentKind: 'cc',
      userSendAt: null,
      createdAt: '2026-11-30T00:00:00Z',
      updatedAt: '2026-11-30T00:00:00Z',
      deviceLinkDeviceId: 'dev-1',
    },
  ]);

  const rawRows: RemoteMessage[] = [
    msg('u1', '整理模型入口', null),
    { ...msg('t1', { toolName: 'mcp__cindy_helper__call_tool', toolUseId: 's1', input: { name: 'send_to_session' } }, null), role: 'tool_use' },
    { ...msg('r1', JSON.stringify({ ok: true, target_session_id: 'task-live', target_title: '旧标题', wake_kind: 'created' }), null), role: 'tool_result', toolUseId: 's1' },
    { ...msg('a1', '已在 Cindy 项目启动任务。', { turnCompleted: true }), role: 'assistant' },
    msg('u2', '再开一个未回复的', null),
    { ...msg('t2', { toolName: 'send_to_session', toolUseId: 's2', input: {} }, null), role: 'tool_use' },
    { ...msg('r2', JSON.stringify({ ok: true, target_session_id: 'task-archived', target_title: '历史已归档任务', wake_kind: 'woken' }), null), role: 'tool_result', toolUseId: 's2' },
    { ...msg('t3', { toolName: 'send_to_session', toolUseId: 's3', input: {} }, null), role: 'tool_use' },
    { ...msg('r3', JSON.stringify({ ok: true, target_session_id: sharedLink, target_title: '共享任务', wake_kind: 'queued' }), null), role: 'tool_result', toolUseId: 's3' },
  ];
  const items = companionProcessItems(buildMobileMessageRenderItems(rawRows, { isSessionStreaming: true }), true);
  const mounted = mount([], {
    items,
    companion: true,
    companionAvatar: <div data-testid="avatar" />,
    remoteDeviceId: 'dev-1',
    onOpenOriginSession,
    onOpenSessionLink,
  });
  try {
    const footer = mounted.host.querySelector<HTMLElement>('[data-testid="companion.startedTasksFooter"]');
    expect(footer?.textContent).toContain('开了任务');
    expect(footer?.textContent).toContain('盘点模型配置入口的智能路由接入与切换方式');
    expect(footer?.textContent).toContain('空闲');
    act(() => remoteSessionStore.setDeviceIdentity([{ deviceId: 'relinked-mac', name: 'Mac' }]));
    mounted.rerender({ remoteDeviceId: 'unrelated-mac' });
    expect(footer?.textContent).toContain('旧标题');
    expect(footer?.querySelector('[data-testid="companion.startedTaskStatus"]')).toBeNull();
    mounted.rerender({ remoteDeviceId: 'relinked-mac' });
    expect(footer?.textContent).toContain('盘点模型配置入口的智能路由接入与切换方式');
    expect(footer?.textContent).toContain('空闲');
    act(() => remoteSessionStore.batch(() =>
      remoteSessionStore.applySessionActivity('dev-1', { sessionId: 'task-live', phase: 'running', attention: false })));
    expect(footer?.textContent).toContain('运行中');
    act(() => remoteSessionStore.applySessionActivity('dev-1', { sessionId: 'task-live', phase: 'error', attention: false }));
    expect(footer?.textContent).toContain('出错');

    const footerRow = mounted.host.querySelector<HTMLElement>('[data-testid="companion.startedTaskRow"]');
    act(() => footerRow!.click());
    expect(onOpenOriginSession).toHaveBeenCalledWith('task-live');
    act(() => remoteSessionStore.applySessionPatch('dev-1', 'task-live', { status: 'archived' }));
    expect(footerRow?.textContent).toContain('旧标题');
    expect(footer?.querySelector('[data-testid="companion.startedTaskStatus"]')).toBeNull();

    const card = mounted.host.querySelector<HTMLElement>('[data-testid="companion.startedTasksCard"]');
    expect(card?.textContent).toContain('交出的任务');
    expect(card?.textContent).toContain('历史已归档任务');
    expect(card?.querySelector('[data-testid="companion.startedTaskStatus"]')).toBeNull();
    act(() => card!.querySelector<HTMLElement>('[aria-label="打开任务「共享任务」"]')!.click());
    expect(onOpenSessionLink).toHaveBeenCalledExactlyOnceWith(sharedLink);
    expect(onOpenOriginSession).toHaveBeenCalledTimes(1);
  } finally {
    mounted.unmount();
    remoteSessionStore.setDeviceSessions('dev-1', 'Mac', []);
    remoteSessionStore.setDeviceIdentity([]);
  }
});

it('renders clickable send_to_session footer in ordinary tasks and SessionOriginBanner for createdBySession (suppressed for shared guests)', () => {
  const onOpenOriginSession = vi.fn();
  const rawRows: RemoteMessage[] = [
    msg('u1', '回传结果', null),
    { ...msg('t1', { toolName: 'mcp__cindy_helper__call_tool', toolUseId: 's1', input: { name: 'send_to_session' } }, null), role: 'tool_use' },
    { ...msg('r1', JSON.stringify({ ok: true, target_session_id: 'origin-task', target_title: '原任务', wake_kind: 'queued' }), null), role: 'tool_result', toolUseId: 's1' },
    { ...msg('a1', '完成，结果已发送至原任务，目前已入队。', { turnCompleted: true }), role: 'assistant' },
  ];
  const items = attachCompanionStartedTasks(buildMobileMessageRenderItems(rawRows, { isSessionStreaming: false }));
  const mounted = mount([], {
    items,
    companion: false,
    remoteDeviceId: 'dev-1',
    onOpenOriginSession,
  });
  const sharedPeer = sharedTaskGuestPeer('shared-task', 'guest', 'owner-device');
  try {
    const footerRow = mounted.host.querySelector<HTMLElement>('[data-testid="companion.startedTaskRow"]');
    expect(footerRow?.textContent).toContain('原任务');
    act(() => footerRow!.click());
    expect(onOpenOriginSession).toHaveBeenCalledExactlyOnceWith('origin-task');

    mounted.rerender({ remoteDeviceId: sharedPeer });
    expect(mounted.host.querySelector('[data-testid="companion.startedTasksFooter"]')).toBeNull();
  } finally {
    mounted.unmount();
  }

  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const onOpenOrigin = vi.fn();
  try {
    act(() => root.render(createElement(SessionOriginBanner, {
      origin: { sessionId: 'dev-a::origin-42', title: '重写 #14497' },
      hostDeviceId: 'dev-1',
      onOpenSession: onOpenOrigin,
    })));
    const banner = host.querySelector<HTMLElement>('[data-testid="session.originBanner"]');
    expect(banner?.textContent).toContain('重写 #14497');
    act(() => banner!.click());
    expect(onOpenOrigin).toHaveBeenCalledExactlyOnceWith('dev-a::origin-42');

    act(() => root.render(createElement(SessionOriginBanner, {
      origin: { sessionId: 'origin-42', title: '重写 #14497' },
      hostDeviceId: sharedPeer,
      onOpenSession: onOpenOrigin,
    })));
    expect(host.querySelector('[data-testid="session.originBanner"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('forwards conversation anchor focusClientId from SessionOriginLabel, CompanionTaskLetterOpen, and SessionOriginBanner', () => {
  const onOpenOriginSession = vi.fn();
  const anchoredMsg = msg('m-1', '请看这段对话', {
    origin: {
      kind: 'session',
      senderSessionId: 'dev-A::origin-task',
      senderMessageClientId: 'origin-turn-19',
      senderSessionTitle: '来源任务',
    },
  });
  const mounted = mount([anchoredMsg], { onOpenOriginSession });
  try {
    const label = mounted.host.querySelector<HTMLElement>('[data-testid="message.sessionOrigin"]');
    expect(label).not.toBeNull();
    act(() => label!.click());
    expect(onOpenOriginSession).toHaveBeenCalledExactlyOnceWith('dev-A::origin-task', 'origin-turn-19');
  } finally {
    mounted.unmount();
  }

  onOpenOriginSession.mockClear();
  const companionMounted = mount([anchoredMsg], { companion: true, onOpenOriginSession });
  try {
    const pill = companionMounted.host.querySelector<HTMLElement>('[data-testid="companion.taskLetterPill"]');
    expect(pill).not.toBeNull();
    act(() => pill!.click());
    const openBtn = companionMounted.host.querySelector<HTMLElement>('[data-testid="companion.taskLetterOpen"]');
    expect(openBtn).not.toBeNull();
    act(() => openBtn!.click());
    expect(onOpenOriginSession).toHaveBeenCalledExactlyOnceWith('dev-A::origin-task', 'origin-turn-19');
  } finally {
    companionMounted.unmount();
  }

  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const onOpenBanner = vi.fn();
  try {
    act(() => root.render(createElement(SessionOriginBanner, {
      origin: { sessionId: 'dev-A::origin-task', title: '来源任务', messageClientId: 'origin-turn-20' },
      hostDeviceId: 'dev-1',
      onOpenSession: onOpenBanner,
    })));
    const banner = host.querySelector<HTMLElement>('[data-testid="session.originBanner"]');
    expect(banner).not.toBeNull();
    act(() => banner!.click());
    expect(onOpenBanner).toHaveBeenCalledExactlyOnceWith('dev-A::origin-task', 'origin-turn-20');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('forwards groupId, messageId, and threadRootId from Mobile sourceGroup, groupRequest, and groupThread labels', () => {
  const onOpenSourceGroup = vi.fn();
  const messageId = '11111111-1111-4111-8111-111111111111';
  const threadRootId = '22222222-2222-4222-8222-222222222222';
  const mounted = mount([
    {
      ...msg('g-reply', '私聊结论', {
        sourceGroup: { groupId: 'g-1', name: '设计群', messageId, threadRootId },
      }),
      role: 'assistant',
    },
    msg('g-req', '请帮我看下', {
      origin: {
        kind: 'session',
        senderSessionId: '',
        groupRequest: { groupId: 'g-1', groupName: '设计群', speakerId: 'm-1', speakerName: 'Dash', messageId },
      },
    }),
    msg('g-thread', '话题里补充一句', {
      origin: {
        kind: 'session',
        senderSessionId: '',
        groupThread: { groupId: 'g-2', groupName: '发布群', speakerId: 'm-2', speakerName: 'Ann', messageId, threadRootId },
      },
    }),
  ], { onOpenSourceGroup });
  try {
    const groupReplyLabel = mounted.host.querySelector<HTMLElement>('[data-testid="message.groupSource"]');
    expect(groupReplyLabel?.textContent).toContain('从群聊「设计群」发送');
    act(() => groupReplyLabel!.click());
    expect(onOpenSourceGroup).toHaveBeenNthCalledWith(1, { groupId: 'g-1', messageId, threadRootId });

    const sessionOrigins = [...mounted.host.querySelectorAll<HTMLElement>('[data-testid="message.sessionOrigin"]')];
    expect(sessionOrigins).toHaveLength(2);
    expect(sessionOrigins[0]!.textContent).toContain('来自群「设计群」· Dash');
    expect(sessionOrigins[1]!.textContent).toContain('由「Ann」在群聊「发布群」的话题里发送');
    act(() => sessionOrigins[0]!.click());
    act(() => sessionOrigins[1]!.click());
    expect(onOpenSourceGroup).toHaveBeenNthCalledWith(2, { groupId: 'g-1', messageId });
    expect(onOpenSourceGroup).toHaveBeenNthCalledWith(3, { groupId: 'g-2', messageId, threadRootId });
  } finally {
    mounted.unmount();
  }
});

it.each([
  [false, 'light'], [false, 'dark'], [true, 'light'], [true, 'dark'],
] as const)('shows direct read and stop only on eligible replies (companion=%s, %s)', (companion, mode) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const reply = (id: string, text: string, turnCompleted = true): RemoteMessage => ({
    ...msg(id, text, { turnCompleted }), role: 'assistant',
  });
  const items = buildMobileMessageRenderItems([
    msg('u1', 'question', null), reply('first', 'First reply'),
    msg('u2', 'next', null), reply('second', 'Second reply'),
    msg('u3', 'code only', null), reply('code', '```ts\nconst a = 1;\n```'),
    msg('u4', 'empty', null), reply('empty', '   '),
    msg('u5', 'pending', null), reply('pending', 'Pending', false),
  ], { isSessionStreaming: false }).filter(item => item.type === 'message');
  const host = document.createElement('div');
  const root = createRoot(host);
  const start = vi.fn();
  const stop = vi.fn();
  const show = (messageId: string | null, supported = true) => act(() => root.render(
    <ReplyReadAloudContext.Provider value={supported ? { messageId, start, stop } : null}>
      <MessageRenderer items={items} companion={companion} />
    </ReplyReadAloudContext.Provider>,
  ));
  const buttons = () => Array.from(host.querySelectorAll<HTMLElement>('[data-testid="message.readAloudButton"]'));
  const labels = () => buttons().map(button => button.getAttribute('aria-label'));
  const read = i18n.t('message.voiceCall.readAloud');
  const halt = i18n.t('message.voiceCall.stopReadAloud');
  wall.mode = mode;
  try {
    show(null, false);
    expect(buttons()).toHaveLength(0);
    show(null);
    expect(labels()).toEqual([read, read]);
    act(() => buttons()[0].click());
    expect(start).toHaveBeenCalledWith('first');
    show('first');
    expect(labels()).toEqual([halt, read]);
    const button = buttons()[0];
    expect(button.dataset.minHeight).toBe('44');
    if (companion) {
      expect(button.dataset.frameHeight).toBe('44');
      expect(button.dataset.hitSlop).toBeUndefined();
    } else {
      const copy = button.parentElement!.querySelector<HTMLElement>('[data-testid="message.copyButton"]')!;
      expect(button.dataset.frameHeight).toBe(copy.dataset.frameHeight);
      expect(button.dataset.hitSlop).toBeDefined();
      expect(button.dataset.hitSlop).toBe(copy.dataset.hitSlop);
    }
    expect(buttons()[0].querySelector('span')?.dataset.stopColor).toBe(palettes[mode].textSecondary);
    expect(buttons()[1].querySelector('span')?.dataset.readColor).toBe(palettes[mode].textSecondary);
    expect(host.querySelector('[data-menu-items*="read-aloud"], [data-actions*="read-aloud"]')).toBeNull();
    act(() => buttons()[1].click());
    expect(start).toHaveBeenLastCalledWith('second');
    show('second');
    expect(labels()).toEqual([read, halt]);
    act(() => buttons()[1].click());
    expect(stop).toHaveBeenCalledOnce();
    show(null);
    expect(labels()).toEqual([read, read]);
  } finally {
    wall.mode = null;
    act(() => root.unmount());
  }
});

it('keeps Stop available while forking the playing reply without enabling other read actions', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const items = buildMobileMessageRenderItems([
    { ...msg('playing', 'First reply', { turnCompleted: true }), role: 'assistant' },
    msg('question', 'Next question', null),
    { ...msg('next', 'Second reply', { turnCompleted: true }), role: 'assistant' },
  ], { isSessionStreaming: false }).filter(item => item.type === 'message');
  const host = document.createElement('div');
  const root = createRoot(host);
  const start = vi.fn();
  const stop = vi.fn();
  const onForkMessage = vi.fn();
  const show = (busyAction: 'fork' | 'delete' | null) => act(() => root.render(
    <ReplyReadAloudContext.Provider value={{ messageId: 'playing', start, stop }}>
      <MessageRenderer items={items} onForkMessage={onForkMessage}
        busyClientId={busyAction ? 'playing' : null} busyAction={busyAction} />
    </ReplyReadAloudContext.Provider>,
  ));
  const buttons = () => host.querySelectorAll<HTMLElement>('[data-testid="message.readAloudButton"]');
  try {
    show(null);
    act(() => host.querySelector<HTMLElement>('[data-testid="message.forkButton"]')!.click());
    expect(onForkMessage).toHaveBeenCalledExactlyOnceWith('playing', undefined);
    show('fork');
    const [playing, next] = Array.from(buttons());
    expect(playing.getAttribute('aria-label')).toBe(i18n.t('message.voiceCall.stopReadAloud'));
    expect(playing.hasAttribute('aria-disabled')).toBe(false);
    expect(next.getAttribute('aria-disabled')).toBe('true');
    act(() => next.click());
    expect(start).not.toHaveBeenCalled();
    act(() => playing.click());
    expect(stop).toHaveBeenCalledOnce();
    show('delete');
    expect(buttons()[0].getAttribute('aria-disabled')).toBe('true');
  } finally {
    act(() => root.unmount());
  }
});

it('hides the entire action bar including the read-aloud button on sealed mid-turn replies while streaming', () => {
  const messages: RemoteMessage[] = [
    msg('u-read', '帮我跑门禁', {}),
    {
      ...msg('mid-sealed', '## 阶段汇报\n\n- 第一项\n- 第二项\n- 第三项', {
        turnCompleted: true,
        turnUsageDetails: { totalTokens: 21_300_000 },
      }),
      role: 'assistant',
      createdAt: '2026-06-01T00:00:02.000Z',
    },
    {
      id: 'tool-live',
      clientId: 'tool-live',
      sessionId: 's1',
      role: 'tool_use',
      content: { toolUseId: 'tool-live', toolName: 'Bash', input: { command: 'python local_delivery.py' } },
      toolUseId: 'tool-live',
      agentMeta: null,
      createdAt: '2026-06-01T00:00:03.000Z',
    },
  ];
  const readAloud = { messageId: null, start: vi.fn(), stop: vi.fn() };
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  const renderWithStreaming = (isSessionStreaming: boolean) => {
    const items = buildMobileMessageRenderItems(messages, { isSessionStreaming });
    const assistantItems = items.filter((item) => item.type === 'message' && item.message.kind === 'assistant');
    act(() =>
      root.render(
        createElement(
          ReplyReadAloudContext.Provider,
          { value: readAloud },
          createElement(MessageRenderer, { items: assistantItems, isSessionStreaming }),
        ),
      ),
    );
  };
  try {
    renderWithStreaming(true);
    expect(host.querySelector('[data-testid="message.actionBar"]')).toBeNull();

    renderWithStreaming(false);
    expect(host.querySelector('[data-testid="message.actionBar"]')).not.toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('stops active read-aloud for a message when its action bar hides during streaming or share selection', () => {
  const messages: RemoteMessage[] = [
    msg('u-read-stop', '帮我跑门禁', {}),
    {
      ...msg('mid-sealed', '## 阶段汇报\n\n- 第一项\n- 第二项\n- 第三项', {
        turnCompleted: true,
        turnUsageDetails: { totalTokens: 21_300_000 },
      }),
      role: 'assistant',
      createdAt: '2026-06-01T00:00:02.000Z',
    },
    {
      id: 'tool-live',
      clientId: 'tool-live',
      sessionId: 's1',
      role: 'tool_use',
      content: { toolUseId: 'tool-live', toolName: 'Bash', input: { command: 'python local_delivery.py' } },
      toolUseId: 'tool-live',
      agentMeta: null,
      createdAt: '2026-06-01T00:00:03.000Z',
    },
  ];
  const stop = vi.fn();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  const renderState = (state: { messageId: string | null; isSessionStreaming: boolean; shareSelectionActive?: boolean }) => {
    const items = buildMobileMessageRenderItems(messages, { isSessionStreaming: state.isSessionStreaming });
    const assistantItems = items.filter((item) => item.type === 'message' && item.message.kind === 'assistant');
    act(() =>
      root.render(
        createElement(
          ReplyReadAloudContext.Provider,
          { value: { messageId: state.messageId, start: vi.fn(), stop } },
          createElement(MessageRenderer, {
            items: assistantItems,
            isSessionStreaming: state.isSessionStreaming,
            shareSelectionActive: state.shareSelectionActive,
          }),
        ),
      ),
    );
  };
  try {
    renderState({ messageId: 'mid-sealed', isSessionStreaming: false, shareSelectionActive: false });
    expect(host.querySelector('[data-testid="message.actionBar"]')).not.toBeNull();
    expect(stop).not.toHaveBeenCalled();

    renderState({ messageId: 'mid-sealed', isSessionStreaming: true, shareSelectionActive: false });
    expect(host.querySelector('[data-testid="message.actionBar"]')).toBeNull();
    expect(stop).toHaveBeenCalledTimes(1);

    renderState({ messageId: null, isSessionStreaming: false, shareSelectionActive: false });
    renderState({ messageId: 'mid-sealed', isSessionStreaming: false, shareSelectionActive: false });
    expect(stop).toHaveBeenCalledTimes(1);

    renderState({ messageId: 'mid-sealed', isSessionStreaming: false, shareSelectionActive: true });
    expect(host.querySelector('[data-testid="message.actionBar"]')).toBeNull();
    expect(stop).toHaveBeenCalledTimes(2);

    renderState({ messageId: 'other-message', isSessionStreaming: false, shareSelectionActive: false });
    renderState({ messageId: 'other-message', isSessionStreaming: true, shareSelectionActive: true });
    expect(stop).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('hides the return to live history while an inline editor holds the keyboard', () => {
  const h = mount([{
    ...msg('detached-form', '', { mcpApp: true }), role: 'assistant',
    content: { mcpApp: {
      version: 1, serverId: 'example', serverRevision: 'revision', resourceUri: 'ui://example/app',
      tool: { name: 'draft', title: 'Form', inputSchema: { type: 'object' } }, arguments: {}, result: { content: [] },
    } },
  }], { detachedReading: true });
  const latest = () => h.host.querySelector('[data-testid="message.jumpToLatestButton"]');
  try {
    const editor = h.host.querySelector('[data-testid="mock.inlineEditor"]');
    expect(editor).not.toBeNull();
    expect(latest()).not.toBeNull();
    act(() => editor?.dispatchEvent(new FocusEvent('focusin', { bubbles: true })));
    expect(latest()).toBeNull();
    act(() => editor?.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    expect(latest()).not.toBeNull();
  } finally { h.unmount(); }
});

it('offers a return to live history in the detached window and preserves the live bookmark', () => {
  const bookmark = messageReadingPosition('detached-test', 'detached-session');
  const saved = { atEnd: false, anchor: { key: 'live-question', viewportOffset: -20 } };
  bookmark.write(saved);
  const onExitDetachedReading = vi.fn();
  const detachedReadingPosition = { read: () => undefined, write: vi.fn(), isHydrating: () => false };
  viewportHarness.contentLength = 900;
  const rows = ['first', 'middle', 'last'].map(id => msg(id, id, null));
  const h = mount(rows, {
    detachedReading: true, detachedReadingPosition, onExitDetachedReading,
    remoteDeviceId: 'detached-test', scrollResetKey: 'detached-session',
  });
  const event = (y: number) => ({ nativeEvent: {
    contentOffset: { y }, contentSize: { height: 900 }, layoutMeasurement: { height: 240 },
  } });
  try {
    const button = h.host.querySelector<HTMLElement>('[data-testid="message.jumpToLatestButton"]');
    expect(button).not.toBeNull();
    act(() => {
      const list = viewportHarness.list;
      list.onScrollBeginDrag(event(410));
      list.onScroll(event(320));
      list.onScrollEndDrag(event(320));
    });
    expect(detachedReadingPosition.write).toHaveBeenCalled();
    act(() => button?.click());
    expect(onExitDetachedReading).toHaveBeenCalledOnce();
    expect(bookmark.read()).toBe(saved);
  } finally {
    h.unmount();
    viewportHarness.contentLength = undefined;
  }
});

it.each(['md', 'pdf', 'drawio'])('keeps path actions and fallback for %s without a media resolver', async extension => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const name = 'mock-spec.' + extension;
  const path = '/fixtures/' + name;
  const read = vi.fn(async () => ({ success: true as const, data: 'fixture text', size: 12, limitMb: 10 }));
  const find = (id: string) => host.querySelector<HTMLElement>('[data-testid="' + id + '"]');
  const close = vi.fn();
  vi.mocked(writeClipboardText).mockResolvedValue(undefined);
  try {
    act(() => root.render(<MessagePayloadModal payload={buildFilePayload(name, path)} onClose={close} onReadTextFilePreview={read} />));
    expect(find('preview.title')?.textContent).toBe(name);
    expect(find('message.filePayloadBody')).not.toBeNull();
    expect(find('message.payloadPathActions')).not.toBeNull();
    expect(host.querySelector('[data-action="open"]')).toBeNull();
    vi.mocked(writeClipboardText).mockClear();
    await act(async () => host.querySelector<HTMLElement>('[data-action="copy"]')!.click());
    expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith(path);
    await act(async () => find('message.copyFilePathButton')!.click());
    expect(writeClipboardText).toHaveBeenCalledTimes(2);
    expect(writeClipboardText).toHaveBeenLastCalledWith(path);
    expect(find('message.copyFilePathStatus')).not.toBeNull();
    if (extension === 'md') {
      await act(async () => find('message.filePreviewLoadButton')!.click());
      expect(read).toHaveBeenCalledWith(path, expect.objectContaining({ signal: expect.anything() }));
      expect(find('message.filePreviewText')?.textContent).toBe('fixture text');
    } else {
      expect(find('message.fileFallbackStatus.' + extension)).not.toBeNull();
      expect(read).not.toHaveBeenCalled();
    }
    expect(find('message.filePreviewLoadButton')).toBeNull();
    act(() => find('preview.close')!.click());
    expect(close).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
  }
});

it('only offers payload copy for nonempty content and open for direct preview URLs', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const action = (key: string) => host.querySelector<HTMLElement>('[data-action="' + key + '"]');
  const close = vi.fn();
  const url = 'https://fixture.invalid/image.png';
  try {
    act(() => root.render(<MessagePayloadModal payload={{ kind: 'text', title: 'Empty', body: ' ' }} onClose={close} />));
    expect(action('copy')).toBeNull();
    expect(action('open')).toBeNull();
    act(() => root.render(<MessagePayloadModal payload={buildMediaPayload({ kind: 'image', url, previewable: true }, 'Safe image')} onClose={close} />));
    expect(action('copy')).not.toBeNull();
    openExternalUrl.mockClear();
    act(() => action('open')!.click());
    expect(openExternalUrl).toHaveBeenCalledExactlyOnceWith(url);
    act(() => root.render(<MessagePayloadModal payload={buildMediaPayload({ kind: 'image', url: 'xdt-file://open?path=/fixtures/photo.png', previewable: true }, 'Remote file')} onClose={close} />));
    expect(action('copy')).not.toBeNull();
    expect(action('open')).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});
