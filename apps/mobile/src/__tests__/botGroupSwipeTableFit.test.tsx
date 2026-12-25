// @vitest-environment jsdom
import { act, createElement, useMemo } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { palettes } from '@/theme/tokens';

type FakeGesture = { kind: string; enabled: boolean; handlers: Record<string, (...args: any[]) => any>; blocks: FakeGesture[] };
const harness = vi.hoisted(() => ({ created: [] as FakeGesture[], scrolls: [] as Record<string, any>[] }));
const viewport = vi.hoisted(() => ({ size: { width: 360, height: 800, fontScale: 1, scale: 3 }, listeners: new Set<() => void>() }));

vi.mock('@/platform/gestureHandler', async () => {
  const React = await import('react');
  const make = (kind: string) => {
    const gesture: FakeGesture = { kind, enabled: true, handlers: {}, blocks: [] };
    harness.created.push(gesture);
    const chain: any = new Proxy({}, { get: (_target, key: string) => {
      if (key === '__fake') return gesture;
      return (value: any) => {
        if (key === 'enabled') gesture.enabled = value;
        if (key === 'blocksExternalGesture') gesture.blocks.push(value.__fake);
        if (key.startsWith('on')) gesture.handlers[key] = value;
        return chain;
      };
    } });
    return chain;
  };
  return {
    Gesture: { Pan: () => make('pan'), Native: () => make('native') },
    GestureDetector: ({ gesture, children }: { gesture: any; children: any }) =>
      React.createElement('div', { 'data-gesture': gesture.__fake.kind, 'data-enabled': String(gesture.__fake.enabled) }, children),
  };
});

vi.mock('react-native', async () => {
  const React = await import('react');
  const flat = (style: unknown): Record<string, unknown> =>
    Object.assign({}, ...[style].flat(Infinity).filter(Boolean));
  const host = (tag: string) => ({ children, style, horizontal, onLayout, onContentSizeChange, testID, selectable, onPress, onTouchStart, accessibilityRole }: any) => {
    if (horizontal) harness.scrolls.push({ onLayout, onContentSizeChange });
    return React.createElement(tag, { 'data-style': JSON.stringify(flat(style)),
      'data-horizontal': horizontal, 'data-testid': testID, 'data-selectable': selectable, 'data-role': accessibilityRole, onClick: onPress, onTouchStart }, children);
  };
  return {
    View: host('div'),
    ScrollView: host('section'),
    Text: host('span'),
    Pressable: ({ children, onPress, onLongPress, disabled, testID, style, accessibilityRole }: any) => React.createElement('button', {
      onClick: onPress, onContextMenu: onLongPress, disabled, 'data-testid': testID,
      'data-role': accessibilityRole, 'data-style': JSON.stringify(flat(typeof style === 'function' ? style({ pressed: false }) : style)),
    }, children),
    Switch: () => null,
    Modal: ({ children }: any) => React.createElement('div', {}, children),
    Alert: { alert: () => undefined },
    AppState: { addEventListener: () => ({ remove() {} }) },
    ActivityIndicator: () => null,
    Linking: { openURL: vi.fn(async () => undefined) },
    Dimensions: { get: () => viewport.size, addEventListener: (_: string, listener: () => void) => { viewport.listeners.add(listener); return { remove: () => viewport.listeners.delete(listener) }; } },
    useWindowDimensions: () => React.useSyncExternalStore(listener => { viewport.listeners.add(listener); return () => viewport.listeners.delete(listener); }, () => viewport.size),
    StyleSheet: { create: (s: any) => s, flatten: flat, hairlineWidth: 1, absoluteFill: {} },
    Platform: { OS: 'android', select: (s: any) => s.android ?? s.default },
  };
});
vi.mock('react-native-reanimated', async () => {
  const React = await import('react');
  return {
    default: { View: ({ children }: any) => React.createElement('div', {}, children) },
    Easing: { out: () => undefined, in: () => undefined, cubic: undefined },
    Extrapolation: { CLAMP: 'clamp' },
    interpolate: () => 0,
    runOnJS: (fn: (...args: any[]) => unknown) => fn,
    useAnimatedStyle: () => ({}),
    useSharedValue: (initial: any) => React.useRef({ value: initial }).current,
    withTiming: (value: unknown) => value,
  };
});
vi.mock('expo-glass-effect', () => ({ GlassView: () => null }));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => null }));
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text, MAX_FONT_SIZE_MULTIPLIER: 1.5, TextInput: ({ value, onChangeText, accessibilityLabel }: any) => createElement('input', { value, 'aria-label': accessibilityLabel, onChange: (event: any) => onChangeText(event.target.value) }) }));
vi.mock('react-native-uitextview', async () => {
  const React = await import('react');
  const { StyleSheet } = await import('react-native');
  return { UITextView: ({ children, uiTextView, selectable, style, onPress, onTouchStart, accessibilityRole }: any) => React.createElement('span', {
    'data-uitextview': uiTextView ? 'root' : 'span', 'data-selectable': selectable,
    'data-style': JSON.stringify(StyleSheet.flatten(style) ?? {}), 'data-role': accessibilityRole, onClick: onPress, onTouchStart,
  }, children) };
});
vi.mock('@/session/SelectionMenuText', async () => ({ SelectionMenuText: (await import('react-native')).Text }));
vi.mock('@/session/ShareMessageCheckbox', () => ({ useCancelShareSelectionRowTap: () => null }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async () => null, setItem: async () => undefined } }));
vi.mock('lucide-react-native', () => {
  const Icon = () => null;
  return {
    ArrowUpRight: Icon, Check: Icon, Copy: Icon, CornerDownRight: Icon, FileText: Icon, Lock: Icon,
    MessageSquare: Icon, Pencil: Icon, Plus: Icon, Reply: Icon, Share: Icon, Trash2: Icon, Unlock: Icon,
    CircleAlert: Icon, createLucideIcon: () => Icon,
  };
});
vi.mock('react-native-svg', () => Object.fromEntries(['default', 'Path', 'Rect', 'Ellipse', 'Polygon', 'Polyline', 'Line', 'Circle', 'Text'].map(name => [name, () => null])));
vi.mock('@/session/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/session/PreviewChrome', () => ({ PreviewHeader: () => null, PreviewFooter: ({ children }: any) => createElement('footer', {}, children), PreviewIconButton: () => null }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ user: { id: 'group-test' } }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('@cindy/maker-shared/botGroupChat', async importOriginal => ({ ...await importOriginal<any>(), stripBotGroupAttachmentLinks: (text: string) => text }));
vi.mock('@cindy/maker-shared/botGroupPresentation', () => ({ botGroupBodyParts: (content: string) => [{ kind: 'markdown', content }] }));
vi.mock('@/session/CompanionSheet', () => ({ CompanionSheet: () => null }));
vi.mock('@/session/BlurBackdrop', () => ({ BlurBackdrop: () => null }));
vi.mock('@/chat/optimisticReactions', () => ({ useQuickGroupReactions: () => [] }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({ usePaneViewport: () => null }));
vi.mock('@/platform/haptics', () => ({ playHaptic: () => undefined }));
vi.mock('@/hooks/useReduceMotion', () => ({ getCachedReduceMotionEnabled: () => true, useReduceMotionEnabled: () => true }));
vi.mock('@/session/MarkdownSelectableText', async () => {
  const React = await import('react');
  const { Text } = await import('react-native');
  return { MarkdownSelectableText: ({ children }: any) => React.createElement(Text, {}, children), MarkdownSelectableSpan: ({ children }: any) => React.createElement(Text, {}, children) };
});
vi.mock('@/session/mermaidWebView', () => ({ MermaidDiagramWebView: () => null }));
vi.mock('@/session/mathWebView', () => ({ MathFormulaWebView: () => null }));
vi.mock('@/session/SvgFenceBlock', () => ({ SvgFenceBlock: () => null }));
vi.mock('@/session/HighlightedCodeText', () => ({ HighlightedCodeText: () => null }));
vi.mock('@/session/MarkdownBlockCopyButton', () => ({ MarkdownBlockCopyButton: () => null }));
vi.mock('@/session/GroupExternalLinkSpan', () => ({ GroupExternalLinkSpan: () => null }));
vi.mock('@/session/botGroupMentions', () => ({ botGroupMentionMember: () => undefined, splitMobileBotGroupMentionSegments: () => [], botGroupMentionTone: () => 'plain' }));
vi.mock('@/session/chatFilePathContext', () => ({ ChatFilePathContext: { Provider: ({ children }: any) => children, _currentValue: null } }));
vi.mock('@/session/SessionQuickSendContext', () => ({ SessionQuickSendProvider: ({ children }: any) => children, useSessionQuickSend: () => null }));
vi.mock('@/session/messageListVisibility', async () => ({ MessageListVisibilityContext: (await import('react')).createContext(true), useMessageListItemVisible: () => true, useMessageListVisible: () => true }));
vi.mock('@/session/nativeModalPresentation', () => ({ useNativeSheetPresentation: () => ({}) }));
vi.mock('@/session/messageActions', () => ({ copyMessageText: async () => 'copied' }));
vi.mock('@/session/useLiquidGlassAvailable', () => ({ useLiquidGlassAvailable: () => false }));
vi.mock('@/theme', async () => ({
  ...await import('@/theme/tokens'), monoFont: 'Menlo',
  useThemedStyles: (make: (colors: any) => any) => useMemo(() => make(palettes.light), [make]),
  useTheme: () => ({ colors: palettes.light, mode: 'light' }),
}));
vi.mock('@/theme/wallpaper', () => ({ useWallpaper: () => ({ selected: 'none', appearance: 'light' }), wallpaperTableSurface: () => null }));
vi.mock('@/session/MessageRenderer', async () => {
  const { createContext } = await import('react');
  return { MessageHeavyContentVisibilityContext: createContext(true), MarkdownBody: () => null };
});
vi.mock('@/session/RemoteMediaContext', () => ({ MarkdownRemoteMediaContext: null }));

import { BotGroupSwipeToReply } from '@/session/BotGroupMessageGestures';
import { BotGroupMarkdownText } from '@/session/BotGroupMessageText';

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  harness.created.length = 0;
  harness.scrolls.length = 0;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

function latest(kind: string): FakeGesture {
  const found = harness.created.filter(gesture => gesture.kind === kind).at(-1);
  if (!found) throw new Error(`no ${kind} gesture`);
  return found;
}

function leftSwipeOnBody() {
  const pan = latest('pan');
  pan.handlers.onStart?.({});
  pan.handlers.onUpdate?.({ translationX: -72 });
  pan.handlers.onFinalize?.({}, true);
}

function tableContentWidth() {
  const scroll = host.querySelector('section[data-horizontal="true"]')!;
  const table = scroll.firstElementChild as HTMLElement;
  const tableStyle = JSON.parse(table.getAttribute('data-style')!);
  const header = table.firstElementChild as HTMLElement;
  const columns = [...header.children].reduce((total, cell) => total + Number(JSON.parse(cell.getAttribute('data-style')!).width), 0);
  return columns + tableStyle.borderWidth * 2;
}

async function renderGroupTable(content: string, onReply = vi.fn()) {
  await act(async () => root.render(
    <BotGroupSwipeToReply enabled onReply={onReply}>
      <BotGroupMarkdownText content={content} authorKind="bot" richContent />
    </BotGroupSwipeToReply>,
  ));
  const scroll = harness.scrolls.at(-1)!;
  await act(async () => { scroll.onLayout?.({ nativeEvent: { layout: { width: 280, height: 80 } } }); });
  await act(async () => { scroll.onContentSizeChange?.(tableContentWidth(), 80); });
  return onReply;
}

it('a short markdown table that fits a swipeable group message leaves left swipe free to quote', async () => {
  const onReply = await renderGroupTable('| A | B |\n| --- | --- |\n| 1 | 2 |');
  expect(latest('native').enabled).toBe(false);
  expect(tableContentWidth()).toBeLessThanOrEqual(281);
  leftSwipeOnBody();
  expect(onReply).toHaveBeenCalledOnce();
});

it('a genuinely wide markdown table keeps horizontal swipes blocked from quote', async () => {
  await renderGroupTable('| A | B | C | D |\n| --- | --- | --- | --- |\n| 1 | 2 | 3 | 4 |');
  expect(tableContentWidth()).toBeGreaterThan(281);
  expect(latest('native').enabled).toBe(true);
  expect(latest('native').blocks).toEqual([latest('pan')]);
});
