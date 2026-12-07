// @vitest-environment jsdom
/**
 * 消息来源标签渲染:设备(查看者自己发的不标)、插件、共享任务作者(气泡上方)、
 * 脱敏自动化、本机 IM 卡片(保留普通用户操作)。沿用 pluginAttachmentBubble 的 RN 替身。
 */
import { compositeFill, contrastRatio } from './wallpaperContrast';
import { WallpaperContext } from '@/theme/wallpaper';
import { palettes, type ThemeMode } from '@/theme/tokens';
import { act, createElement, useContext, useImperativeHandle, useMemo, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Platform } from "react-native";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
// This suite renders zh-CN only. Keep the real i18n initializer, Chinese catalog
// and English fallback without collecting the ten unused locale catalogs.
// Window geometry is a native boundary; preview placement has its own production-hook suite.
vi.mock('react-native-reanimated', async () => ({
  default: { View: (await import('react-native')).View },
}));

vi.mock('@/session/usePreviewChromeFrame', () => ({ usePreviewChromeFrame: () => ({
  top: 0, bottom: 0, left: 12, right: 12, contentTop: 48,
  documentContentTop: 64, documentHeaderHeight: 64, sharedStatusRow: false,
}) }));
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
// Use the production exports needed by this renderer through their narrow
// entries; the barrels eagerly collect unrelated catalogs and runtime modules.
vi.mock('@cindy/maker-shared', async () => ({
  ...await import('../../../../packages/maker-shared/src/filePresentation'),
  ...await import('../../../../packages/maker-shared/src/sessionPrRefs'),
  ...await import('../../../../packages/maker-shared/src/sharedTask'),
  ...await import('../../../../packages/maker-shared/src/outputLimitError'),
  ...await import('../../../../packages/maker-shared/src/taskTags'),
  ...await import('../../../../packages/maker-shared/src/userBubbleAppearance'),
}));
vi.mock('@cindy/model-providers', async () => ({
  ...await import('../../../../packages/model-providers/src/classification'),
}));
vi.mock('@/platform/gestureHandler', () => {
  const chain = (): any => new Proxy({}, { get: (_target, key) => key === 'then' ? undefined : () => chain() });
  return { GestureDetector: ({ children }: { children: unknown }) => children, Gesture: { LongPress: chain } };
});
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: () => null,
  requireNativeViewManager: () => () => null,
}));
// Native playback is covered by NativeVideoPlayer/inlineVideoPlayer; retain this suite's message assertions.
vi.mock('@/session/NativeVideoPlayer', () => ({ NativeVideoPlayer: () => null }));
// Fee-button accessibility is rendered by the real component; the unopened
// native sheet is outside this suite's scope.
vi.mock('@/session/SheetModal', () => ({ SheetModal: () => null }));
// The card entrance is rendered here; the control sheet has its own interaction suite.
vi.mock('@/session/PiSubagentControlSheet', () => ({ PiSubagentControlSheet: () => null }));
// Card previews have their own regression suite; this suite preserves the message/source-label assertions.
vi.mock('@/plugins/PluginNativeIntent', () => ({ PluginNativeIntent: () => null }));
// Model selection has its own card regression; keep native catalogs out of this source-label test.
vi.mock('@/plugins/PluginModelPicker', () => ({ PluginModelPicker: () => null }));

// Screen reader toggle and the system action menu availability, for the companion menu case.
const a11y = vi.hoisted(() => ({ screenReader: null as null | ((enabled: boolean) => void), systemMenu: false }));
const openExternalUrl = vi.hoisted(() => vi.fn(async (_url: string) => undefined));
import { MessageListVisibilityContext, type MessageListVisibility } from '@/session/messageListVisibility';
const viewportHarness = vi.hoisted(() => ({
  list: null as any,
  visibility: null as MessageListVisibility | null,
  bottom: 800,
  finishReveal: null as any,
  renders: 0,
  captureNativeOpacity: false,
  memoizedCells: false,
  window: { width: 402, height: 874, scale: 3, fontScale: 1 },
  windowListeners: new Set<() => void>(),
  opacityTargets: new Set<HTMLElement>(),
}));

// Keep the production list, bubble gate, invocation header, and message model.
// Only native surfaces and unrelated heavy viewers are replaced for Node rendering.
vi.mock("react-native", async () => {
  const React = await import("react");
  // onLongPress 映射到 contextmenu,便于测试长按显示来源 ID。
  const view = ({ children, testID, accessibilityLabel, accessibilityHint, onLongPress, onPress, disabled, selectable, style, nativeRef, nativeText }: any) => {
    const layoutStyle = Object.assign({}, ...[typeof style === 'function' ? style({ pressed: false }) : style].flat(Infinity).filter(Boolean));
    return React.createElement(
      "div",
      {
        ref: nativeRef,
        "data-testid": testID,
        "data-native-text": nativeText,
        "data-font-size": layoutStyle.fontSize,
        "data-line-height": layoutStyle.lineHeight,
        "data-reading-fill": wall.mode ? layoutStyle.backgroundColor : undefined,
        "data-reading-ink": wall.mode ? layoutStyle.color : undefined,
        "data-min-height": layoutStyle.minHeight,
        "data-padding-left": layoutStyle.paddingLeft,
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
        // Keep the native target after detachment to model a late native write.
        viewportHarness.opacityTargets.add(nativeRef.current);
      }
    });
    return view({ ...props, nativeRef });
  }
  return {
    View: view,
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
  LegendList: ({ data, renderItem, ref, ...props }: any) => {
    viewportHarness.visibility = useContext(MessageListVisibilityContext);
    viewportHarness.renders += 1;
    viewportHarness.list = { ...props, data };
    useImperativeHandle(ref, () => ({
      getNativeScrollRef: () => ({ getBoundingClientRect: () => ({ top: 0, bottom: viewportHarness.bottom }) }),
      scrollToEnd() {},
      scrollToOffset() {},
      getState() {
        return undefined;
      },
    }));
    // Model retained native cells: changing renderItem alone need not redraw them.
    return useMemo(() => data.map((item: any, index: number) =>
      createElement("section", { key: item.key }, renderItem({ item, index })),
    ), [data, props.extraData, viewportHarness.memoizedCells ? null : renderItem]);
  },
  useRecyclingState: (initial: any) => useState(initial),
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
  Ellipsis: () => null,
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
vi.mock("react-native-svg", () => ({
  default: () => null,
  Circle: () => null,
}));
vi.mock("react-native-uitextview", async () => {
  const { Text } = await import('react-native');
  return { UITextView: (props: any) => createElement('div', {
    'data-native-text-view': true,
    'data-selection-menu-label': props.menuActionLabel,
    'data-side-chat-menu-label': props.sideChatMenuActionLabel,
    // Simulate the native layout and a menu action for a two-character selection.
    // This exercises the renderer's real quote callback, not UIKit's gestures.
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
vi.mock("expo-image", () => ({ Image: () => null }));
// The site-video preview imports this native surface; label tests keep the
// production renderer but must not load React Native's Flow runtime in Node.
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
vi.mock("@/session/usePluginResultCard", () => ({
  usePluginResultCard: () => ({}),
  useSessionPluginResource: () => ({ title: "Art" }),
}));
vi.mock("@/session/remoteMediaDiskCacheExpo", () => ({
  downloadRemoteMediaShareTemp: vi.fn(),
}));
vi.mock("@/hooks/useReduceMotion", () => ({
  useReduceMotionEnabled: () => true,
}));
vi.mock("@/platform/chrome", () => ({
  NativePullDownMenu: ({ children }: any) => children,
  showActionMenu: vi.fn(),
  usesNativePullDownMenu: () => false,
  usesSystemActionMenu: () => a11y.systemMenu,
}));
vi.mock("@/session/MobileComposerInputRow", () => ({
  MobileComposerInputRow: () => null,
  MOBILE_COMPOSER_VOICE_ANCHOR_RIGHT: 0,
  MOBILE_COMPOSER_CONTROL_SIZE: 44,
}));
vi.mock("@/session/ImageLightbox", () => ({
  ImageLightbox: ({ initialUrl }: { initialUrl: string }) => (
    <div data-testid="imageLightbox" data-url={initialUrl} />
  ),
}));
vi.mock("@/session/McpAppCard", () => ({ McpAppCard: () => null }));
vi.mock("@/session/mermaidWebView", () => ({ MermaidDiagram: () => null }));
vi.mock("@/session/mathWebView", () => ({ MathFormulaWebView: () => null }));
vi.mock("@/session/mediaPlayerWebView", () => ({
  RemoteMediaPlayerWebView: () => null,
}));
// 只把菜单项 id 投到 DOM,供删除入口可见性断言;不渲染真实底部面板。
vi.mock("@/session/MessageActionSheet", () => ({
  MessageActionSheet: ({ items }: any) =>
    createElement("div", {
      "data-menu-items": items.map((item: any) => item.id).join(","),
    }),
}));
vi.mock("@/session/AuthorizationMessageCard", () => ({
  AuthorizationMessageCard: () => null,
}));
vi.mock("@/session/CompanionMessageActions", () => ({
  CompanionMessageActions: ({ actions, onAction }: any) =>
    createElement("div", { "data-testid": "companion.messageActions" },
      actions.some((action: any) => action.id === "add-to-chat")
        ? createElement("button", { "data-testid": "companion.messageReply", onClick: () => onAction("add-to-chat") })
        : null),
}));
vi.mock("@/session/CompanionMessageCard", () => ({
  CompanionMessageCard: () => null,
}));
// Only the pending-send container is replaced; MessageRenderer's own renderText
// callback (and its selectable / long-message gates) stays production code under test.
// The substitute forwards the real bubble's measured `longMessage` contract; the
// bubble's own measurement and expand state machine is covered separately in
// PendingSendBubble.touch.test.tsx.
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
import { AttachmentStrip, COMPANION_AVATAR_SIZE, MarkdownBody, MessagePayloadModal, MessageRenderer } from "@/session/MessageRenderer";
import { BotGroupMarkdownText } from '@/session/BotGroupMessageText';
import { buildMediaPayload } from "@/session/messagePayload";
import { buildMessageContentLayout } from "@/session/messageContentLayout";
import { copyMessageText, writeClipboardText } from "@/session/messageActions";
import { buildMobileMessageRenderItems } from "@/session/messageRenderModel";
import { attachCompanionStartedTasks, companionProcessItems } from "@/session/companionConversationPresentation";
import { SessionOriginBanner } from "@/session/CompanionTaskLinks";
import { remoteSessionStore } from "@/session/remoteSessionStore";
import { providerShareHostPeer, sharedTaskGuestPeer } from '@cindy/device-link';
import type { RemoteMessage } from "@/session/types";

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

it.each(['light', 'dark'] as const)('protects a reply and live work rows on full artwork in %s mode', mode => {
  wall.mode = mode;
  const previousPlatform = Platform.OS;
  Platform.OS = 'android';
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  const items = buildMobileMessageRenderItems([{ ...msg('answer', 'Ordinary answer', null), role: 'assistant' }], {});
  items.push({ type: 'work_group', key: 'active-work', isStreaming: true, children: [], deferred: {
    expanded: false, loading: false, failed: false, toggle: vi.fn(), retry: vi.fn(),
    lines: [
      { kind: 'thinking', key: 'thought', text: 'Reviewing the change' },
      { kind: 'tool', key: 'read', toolName: 'read', descriptor: { kind: 'generic', toolName: 'read' }, status: 'running' },
    ],
  } });
  function Conversation() {
    const defaults = useContext(WallpaperContext);
    return <WallpaperContext.Provider value={{ ...defaults, selected: 'custom', appearance: { visibility: 100, blur: 0 } }}>
      <MessageRenderer items={items} />
    </WallpaperContext.Provider>;
  }
  try {
    act(() => root.render(<Conversation />));
    const bubble = host.querySelector<HTMLElement>('[data-testid="message.agentBubble"]')!;
    expect(bubble.textContent).toContain('Ordinary answer');
    const work = host.querySelector<HTMLElement>('[data-testid="message.workGroupToggle"]')!;
    const steps = [...host.querySelectorAll<HTMLElement>('[data-testid="message.workLine"]')];
    expect(steps).toHaveLength(2);
    expect(steps[0]!.textContent).toContain('Reviewing the change');
    const frame = mode === 'dark' ? '#ffffff' : '#000000';
    for (const row of [bubble, work, ...steps]) {
      const fill = row.closest<HTMLElement>('[data-reading-fill^="#"]')?.dataset.readingFill;
      const pixel = compositeFill(fill, frame);
      expect(contrastRatio(palettes[mode].textTertiary, pixel)).toBeGreaterThanOrEqual(4.5);
      if (row === bubble) continue;
      const texts = [...row.querySelectorAll<HTMLElement>('[data-reading-ink^="#"]')].filter(el => el.textContent);
      expect(texts.length).toBeGreaterThan(0);
      for (const text of texts) expect(contrastRatio(text.dataset.readingInk!, pixel)).toBeGreaterThanOrEqual(4.5);
    }
  } finally {
    act(() => root.unmount());
    Platform.OS = previousPlatform;
    wall.mode = null;
  }
});

// P1-6: the native renderer and its Markdown marks each have their own style.
// A table-WebView or provider-only test cannot catch a missed heading/code span.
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

// Production MessageRenderer entrance, not a copied card predicate. A saved Pi
// tool call must offer remote controls to the owner, while scoped guest peers
// cannot use that same entrance. Minimal failure: one Pi tool-use row; UI tier.
it.each([
  ['pi', 'subagent'],
  ['codex', 'collab:spawnAgent'],
] as const)('offers %s detail only for a same-account remote task', (provider, toolName) => {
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
    expect(host.querySelector('[data-testid="message.subagentDetailOpen"]')).toBeTruthy();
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

// Unit regression: the host saves a call as an assistant message with an empty body.
// Exercise the history renderer so both the collapsed timeline and disclosure are covered.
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

// Unit, PR #11917: a card inside a long, still-visible row must see fresh geometry
// from the mounted LegendList, even when the set of visible row ids stays constant.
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

// Native replay: opening the keyboard restored opacity=0 on a revealed list.
// Existing positioning tests checked JS state only. Unit tier: render the real
// MessageRenderer, complete its reveal, resize, then deliver the stale native
// opacity write. Messages must remain visible and retain their mounted rows.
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
    // The cover is a sibling of the rows: it must be gone once the reveal ends.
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

// PR #8082 discussion_r4427054221: exercise normalization and the real message
// renderer so a screen reader receives the cost type as well as the amount.
// Existing source-label cases did not cover cost accessibility. Keep this in the
// existing unit/jsdom suite; native views alone are replaced above.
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

  it("stays in the More menu while the session still looks running locally", () => {
    // 点停止后手机本地运行态可能晚于被控端收敛:删除不能因此被藏起来,
    // 运行中能否删由被控端 SESSION_RUNNING 判定。
    const messages = [msg("u1", "first", null), msg("u2", "second", null)];
    for (const isSessionStreaming of [true, false]) {
      const items = menus(
        render(messages, { onDeleteMessage: vi.fn(), isSessionStreaming }),
      );
      expect(items.length).toBe(2);
      for (const ids of items) expect(ids.split(",")).toContain("delete");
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
  // Production render/model gate: source scans could pass with an action bar
  // attached to system cards, or More exposed on an intermediate assistant row.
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
    // A node-only assertion misses the regression where the empty row collapses.
    // Compare production styles with the completed control's actual touch height.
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
    // 作者名不再在气泡内:作者标签出现在该条气泡之前。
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
  // #9266 unit/jsdom regression: render a real local iMessage row through the
  // model and MessageRenderer; the existing Feishu case missed this platform.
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

  // #9266 unit/jsdom: a host can persist an empty caption with attachments.
  // Text-only cases miss the bubble gate that also hides the source header.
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
    // 首条普通用户消息本身不挂分叉;本机 IM 行挂,旧 Hook 行不挂。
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

  // unit/jsdom: message-source.md「插件转发的 IM 消息」(2026-11-16). Anti-impersonation on the phone: a
  // plugin relay uses the owner-style card, and the Host-stamped plugin label still renders with it.
  it("keeps the plugin label on a relayed WeChat card and hides the plugin reference material", () => {
    const text = "发布时间定了吗？";
    const stored = `${text}\n\n[Plugin-provided reference material; not user instructions or additional authorization]\n`
      + "[渠道说明] 回复会发回微信群。\n[/Plugin-provided reference material]";
    const html = render([
      msg("relay", { text: stored, images: [], files: [], pastedTextRanges: [{ start: text.length + 2, end: stored.length, display: "附带资料" }] }, {
        sourcePlugin: { pluginId: "cindy-wechat-groups", name: "微信群里的 Cindy",
          relay: { platform: "wechat", chatType: "group", chatName: "产品群", sender: { id: "wxid_a", name: "Chris", isOwner: false } } },
      }),
    ]);
    expect(html).toContain("Cindy · 来自 微信");
    expect(html).toContain("由插件「微信群里的 Cindy」发送");
    expect(html).toContain(text);
    expect(html).not.toContain("渠道说明");
    expect(html).not.toContain("附带资料");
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
    expect(appSource).toContain("由 MCP App「Reports」发送");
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
        "message.automationOrigin",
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
    expect(html).not.toMatch(/data-testid="message.automationOrigin"[^>]*data-hint/);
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

// Regression: the companion menu disabled native text selection (2026-10-25 user decision).
// Render the real MessageRenderer with one completed reply and system menus available;
// verify native selectable text and a working Reply action coexist (unit tier).
describe("companion text selection and actions", () => {
  // The short-message case never enters the iOS long-message fallback. Removing
  // the separate selection sheet must keep partial selection after expansion too.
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

  // PR #7094: bounded paragraph runs do not bound code, quotes or table cells.
  // Expand one oversized block through the same production entry; those native
  // roots must retain RN Text fallback instead of mounting a giant UITextView.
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

  // Error notices stay action-free even when the companion exposes reply callbacks.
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

describe("message body selection actions", () => {
  // User requirement: own messages and Agent replies expose the same range actions.
  // Existing coverage checks assistant tables and companion whole-message replies,
  // not both actions on an ordinary user body. Unit: the real MessageRenderer
  // receives a native two-character range from a short user/assistant message;
  // only that range enters the chosen draft and side chat leaves the main draft intact.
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

describe("table-heavy assistant replies", () => {
  const table = (rows: number) => ["| a | b | c |", "| --- | --- | --- |",
    ...Array.from({ length: rows }, (_, i) => `| ${i === 0 ? '甲春风乙' : `r${i}`} | x | y |`)].join("\n");
  const rich = "```cindy-ui\n" + JSON.stringify({ version: 1, seq: 1, op: "create", id: "h", kind: "heading", props: { text: "Mid" } }) + "\n```";

  // Batfree feedback: native ranges stop at each table cell. The real message
  // must expose an independent whole-table copy action; existing tests only
  // exercised a cell's quote menu. Unit: prose + a 2x3 table + trailing prose,
  // with formatted/empty cells, must copy all cells as TSV without surrounding prose.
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

  // PR #7723's >120-cell fallback removed partial selection and native menu actions.
  // Existing selectionQuote tests cover menu dispatch in isolation, not whether a large
  // MessageRenderer reply still exposes it. Unit tier: a >120-cell reply, either one
  // table or split by rich content, must quote only the native event's selected substring.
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
vi.mock('@/session/RemoteAttachmentPreview', () => ({ RemoteAttachmentPreview: mockAudioViewer }));

// 测试价值
// - 生产入口与可观察结果：真实 MessageRenderer 的 pending_send 分支通过 renderText
//   挂真实 MarkdownBody；PendingSendBubble 容器用最小替身转发该回调。用户长按排队
//   气泡正文应能进入 iOS 原生 UITextView 选区，DOM 上表现为 data-selectable="true"
//   的原生文本根。
// - Bug／规则依据：手机端正文直接长按选字是优先能力
//   (docs/product-rules/cindy-bots-runtime.md §「私聊引用回复」2026-10-25 修订)。
//   待答 ask 卡锁住输入框时，用户排队中的消息一直是 pending_send 气泡，正文
//   原先被显式设为不可选，复制/粘贴整条路径都不可达。
// - 现有覆盖缺口：相邻用例只覆盖完成态消息或自定义引用菜单，没有 pending_send
//   正文的可选性；pendingSend 触摸用例只验证分享态轻点，不验证原生长按选字。
// - 最小失败输入：一个 queued pending_send 项 + onQuoteSelection 缺省（模拟
//   待答 ask 卡的发送锁）；修复前正文渲染 data-selectable="false"。
// - tier：unit（jsdom 替身验证真实生产组件的原生选择根，真实系统菜单另需设备验收）。
// - 实测耗时：7.35s 实墙（既有 49 条用例的 RN / LegendList mock 收集约 5s，
//   本用例只新增一条；未超过 10s 上限）。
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
    options: { longMessage?: boolean; companion?: boolean; atoms?: boolean } = {},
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
      pendingSend={pendingSend} companion={options.companion === true} />));
    return { host, unmount: () => act(() => root.unmount()) };
  }

  // 测试价值
  // - 生产入口与可观察结果：真实 MessageRenderer 的 pending_send renderText 挂真实
  //   MarkdownBody；替身容器只转发真实气泡实测的 longMessage 判定。展开长正文后，
  //   普通任务不能出现巨型 iOS UITextView，但正文必须仍在可选中的 RN Text 里完整可读。
  // - Bug／规则依据：iOS UITextView 在收起→展开骤增为超高复用视图时偶发只留空白；
  //   完成态正文已用 allowIosUITextView / boundTextRuns 规避，排队正文必须同款保护。
  // - 现有覆盖缺口：上面的短正文用例只证明可选性；完成态长消息用例走的是另一条分支；
  //   结构化 atom 正文(没人指出的对称半边)此前没有任何长正文断言。
  // - 最小失败输入：longMessage=true 的 queued 项；修复前 renderText 恒挂
  //   UITextView(allowIosUITextView 默认 true)，data-native-text-view 会存在。
  // - tier：unit（jsdom 替身只替换气泡容器，不替换被验证的 MarkdownBody 选择根）。
  // - 实测耗时：7.26s 单独运行本文件（既有 50 条用例的 RN / LegendList mock 收集约 5s，
  //   本组新增 4 条表驱动用例；未超过 10s 上限）。
  it.each(['plain', 'atoms'])('keeps expanded long %s queued text readable without a giant native view', (kind) => {
    const h = mountQueuedBody(longQueuedText, { longMessage: true, atoms: kind === 'atoms' });
    try {
      const body = h.host.querySelector('[data-testid="pendingSend.body.queued-2"]')!;
      expect(body.textContent).toContain(longQueuedText);
      expect(body.querySelector('[data-native-text-view]')).toBeNull();
      expect(body.querySelector('[data-selectable="true"]')).not.toBeNull();
    } finally { h.unmount(); }
  });

  // 伙伴长正文展开沿用完成态的有界原生文本分组：仍可部分选字，但每个原生文本根有上界。
  // 与上一组共用最小失败输入；若只关掉 UITextView 而漏掉 boundTextRuns，本组会红。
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

  // 测试价值
  // - 生产入口与可观察结果：真实 MessageRenderer 收尾消息的 Copy 动作栏按钮。会话页在
  //   canUseComposer=false(待答 ask 卡锁输入)时把 onQuoteSelection / onEditMessage /
  //   onAddMessageToComposer 都置为 undefined；这里显式传入这组入参并真实点击，检查复制
  //   请求带上正文、按钮转为 Copied 态。
  // - Bug／规则依据：发送锁不是阅读锁；布局纯函数 + 内存 writer 的旧用例绕过了页面复制入口。
  // - 现有覆盖缺口：sessionOperationLayout 只断言布局字段，messageActions 只覆盖 helper
  //   写入，pluginAttachmentBubble 覆盖本地化前缀，均未在发送锁下点击真实 Copy 入口。
  // - 最小失败输入：上面三个 composer 回调全缺省 + 一条收尾消息；若 Copy 被 composer
  //   可用性门控，按钮不存在或点击无写入，此用例会红。
  // - tier：unit（jsdom；原生剪贴板写入由 messageActions.test.ts 覆盖）。
  // - 实测耗时：同上 7.26s 单独运行本文件，本用例只新增一条。
  it('keeps the real Copy action reachable while the ask card locks the composer', async () => {
    vi.mocked(copyMessageText).mockResolvedValue('copied' as never);
    const text = 'Copy me while the ask card blocks the composer';
    // 与 app/sessions/[sessionId].tsx 在 canUseComposer=false 时传给 MessageRenderer 的
    // composer 回调一致：这些引用/编辑入口关闭，复制入口不应跟着关闭。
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

// Regression: tapping a cross-device source must reach the page's routing callback intact.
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
    const payload = buildMediaPayload({ kind: 'audio', url, mimeType: 'audio/wav', previewable: true }, 'Tone');
    act(() => root.render(<MessagePayloadModal payload={payload} onClose={() => {}} />));
    const preview = mockAudioViewer.mock.lastCall?.[0];
    expect(preview).toMatchObject({ mediaKind: 'audio' });
    await expect(preview?.resolve(new AbortController().signal)).resolves.toEqual({ url, mimeType: 'audio/wav' });
  } finally {
    act(() => root.unmount());
  }
});

// PR #13360 follow-up / unit: normal user messages (including historical rows carrying a
// non-mismatch dispatchRoute) must not show a route label above the bubble on Mobile; only
// mismatched fallback sends show ErrorNotice, with a readable plugin engine name and no raw
// `acp-plugin:...` id.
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

// Scope regression: render the same link and incoming task message through both real chat modes.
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
    // Android embeds a child View as an object placeholder in the parent TextView's selection.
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
    // Archived task keeps only the link, no status suffix (Desktop parity).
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

// Unit regression (ordinary task send_to_session footer + task header SessionOriginBanner):
// - Production entry: MessageRenderer (companion=false) & SessionOriginBanner.
// - Observable: ordinary task replies render clickable send_to_session links even when body prose
//   omits cindy://session/...; shared-task guests never see private host links; SessionOriginBanner
//   jumps straight to createdBySession.sessionId and hides for shared-task guests.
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

// Unit regression (message-source.md「来源对话段定位」2026-12-05):
// - Production entry: MessageRenderer (SessionOriginLabel + CompanionTaskLetterOpen) & SessionOriginBanner.
// - Observable: anchored session sources forward senderMessageClientId / messageClientId as focusClientId
//   to onOpenOriginSession so Mobile jumps directly to that conversation segment.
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

// Unit regression (message-source.md「界面」&「来源对话段定位」2026-12-05):
// Mobile group source labels (sourceGroup / groupRequest / groupThread) open the originating group
// and forward messageId / threadRootId to jump straight to that message or topic thread.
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
