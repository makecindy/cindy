// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BotGroupMessageContextOverlay, type BotGroupMessageOverlayTarget } from '@/session/BotGroupMessageGestures';
import { spacing } from '@/theme/tokens';

const fixture = vi.hoisted(() => ({
  window: { width: 390, height: 844, scale: 1, fontScale: 1 },
  pane: { x: 0, width: 390 },
  insets: { top: 0, bottom: 0, left: 0, right: 0 },
}));

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const flatten = (style: unknown): Record<string, unknown> => Array.isArray(style)
    ? Object.assign({}, ...style.map(flatten))
    : style !== null && typeof style === 'object' ? style as Record<string, unknown> : {};
  type NativeProps = { children?: ReactNode; style?: unknown; testID?: string; accessibilityLabel?: string; disabled?: boolean };
  const native = (tag: 'div' | 'button') => ({ children, style, testID, accessibilityLabel, disabled }: NativeProps) => {
    const resolved = flatten(style);
    return createElement(tag, {
      'data-testid': testID, 'data-padding-top': resolved.paddingTop, 'data-max-height': resolved.maxHeight,
      'aria-label': accessibilityLabel, disabled,
    }, children);
  };
  return {
    View: native('div'), Pressable: native('button'), ScrollView: native('div'),
    Modal: ({ children, visible }: { children?: ReactNode; visible?: boolean }) => visible ? createElement('section', null, children) : null,
    StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {}, hairlineWidth: 1 },
    Platform: { OS: 'android' }, useWindowDimensions: () => fixture.window,
  };
});
vi.mock('react-native-reanimated', async () => {
  const { createElement, useRef } = await import('react');
  return {
    default: { View: ({ children }: { children?: ReactNode }) => createElement('div', null, children) }, Easing: { in: () => undefined, out: () => undefined, cubic: () => undefined }, Extrapolation: { CLAMP: 'clamp' },
    interpolate: () => 0, runOnJS: (fn: unknown) => fn, useAnimatedStyle: (fn: () => unknown) => fn(),
    useSharedValue: (value: number) => useRef({ value }).current, withTiming: (value: number) => value,
  };
});
vi.mock('expo-glass-effect', () => ({ GlassView: () => null }));
vi.mock('lucide-react-native', () => Object.fromEntries([
  'ArrowUpRight', 'Check', 'Copy', 'CornerDownRight', 'FileText', 'Lock', 'MessageSquare',
  'Plus', 'Reply', 'Share', 'Trash2', 'Unlock',
].map(name => [name, () => null])));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => fixture.insets }));
vi.mock('@cindy/maker-shared/botGroupChat', () => ({ botGroupSelectionQuoteDisplayText: (text: string) => text, stripBotGroupAttachmentLinks: (text: string) => text }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children?: ReactNode }) => createElement('span', null, children) }));
vi.mock('@/components/ChatReplyIcon', () => ({ ChatReplyIcon: () => null }));
vi.mock('@/hooks/useReduceMotion', () => ({ getCachedReduceMotionEnabled: () => true, useReduceMotionEnabled: () => true }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({ usePaneViewport: () => fixture.pane }));
vi.mock('@/platform/gestureHandler', () => ({ Gesture: {}, GestureDetector: () => null }));
vi.mock('@/platform/haptics', () => ({ playHaptic: () => undefined }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors, mode: 'light' }),
    useThemedStyles: (make: (colors: typeof tokens.lightColors) => unknown) => make(tokens.lightColors) };
});
vi.mock('@/session/BlurBackdrop', () => ({ BlurBackdrop: () => null }));
vi.mock('@/session/botGroupMessageGestureContext', async () => {
  const { createContext } = await import('react');
  return { BotGroupChildLongPressContext: createContext(null), BotGroupMessageLongPressTriggerContext: createContext(null), BotGroupSwipeSuppressionContext: createContext(null) };
});
vi.mock('@/session/horizontalSwipeClaim', async () => {
  const { createContext } = await import('react');
  return { HorizontalSwipeClaimContext: createContext(null) };
});
vi.mock('@/chat/optimisticReactions', () => ({ useQuickGroupReactions: () => ['a', 'b', 'c', 'd', 'e'] }));
vi.mock('@/session/nativeModalPresentation', () => ({ useNativeSheetPresentation: () => ({ markDismissed: () => undefined }) }));
vi.mock('@/session/CompanionSheet', () => ({ CompanionSheet: () => null }));
vi.mock('@/session/MarkdownSelectableText', () => ({ MarkdownSelectableText: () => null }));
vi.mock('@/session/selectionQuote', async () => {
  const { createContext } = await import('react');
  return { SelectionQuoteContext: createContext(null) };
});
vi.mock('@/session/messageActions', () => ({ copyMessageText: vi.fn() }));
vi.mock('@/session/useLiquidGlassAvailable', () => ({ useLiquidGlassAvailable: () => false }));

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => act(() => root.unmount()));

function resize([width, height]: readonly [number, number]) {
  fixture.window = { width, height, scale: 1, fontScale: 1 };
  fixture.pane = { x: 0, width };
}

function place() {
  const menu = container.querySelector('[data-testid="botGroup.thread.context.fixture-message"]')!;
  const stack = menu.parentElement!.parentElement!;
  const scroll = container.querySelector('[data-testid="botGroup.messageMenu.actions"]')!;
  const top = Number(stack.getAttribute('data-padding-top'));
  const maxHeight = Number(scroll.getAttribute('data-max-height'));
  const quickHeight = container.querySelector('[data-testid="botGroup.messageMenu.quickReactions"]') ? 56 : 0;
  const actions = Array.from(menu.querySelectorAll<HTMLButtonElement>('button[data-testid*=".action."]'), button => ({
    id: button.getAttribute('data-testid'), label: button.getAttribute('aria-label'), disabled: button.disabled,
  }));
  return { top, maxHeight, quickHeight, actions };
}

describe('group message menu window layout', () => {
  it.each([
    { name: 'phone rotation', before: [390, 844], after: [844, 350], y: 380, height: 44, rows: 7, reacts: true, top: 32, max: 230 },
    { name: 'short split window', before: [520, 840], after: [520, 260], y: 250, height: 44, rows: 4, reacts: true, top: 32, max: 140 },
    { name: 'folded window height', before: [900, 900], after: [900, 360], y: 390, height: 44, rows: 7, reacts: true, top: 32, max: 240 },
    { name: 'very short window', before: [300, 400], after: [230, 150], y: 140, height: 44, rows: 5, reacts: true, top: 32, max: 30 },
    { name: 'stable upper constrained anchor', before: [390, 640], after: [390, 640], y: 210, height: 400, rows: 7, reacts: true, top: 32, max: 114 },
    { name: 'stable lower constrained anchor', before: [390, 844], after: [390, 844], y: 160, height: 420, rows: 7, reacts: true, top: 588, max: 168 },
    { name: 'distant retained anchor', before: [390, 844], after: [844, 390], y: 700, height: 44, rows: 7, reacts: true, top: 32, max: 270 },
    { name: 'ordinary action-only menu', before: [390, 844], after: [390, 844], y: 300, height: 48, rows: 3, reacts: false, top: 356, max: 456 },
  ] as const)('keeps actions within the current safe window after $name', ({ before, after, y, height, rows, reacts, top, max }) => {
    const handlers = Array.from({ length: 5 }, () => vi.fn());
    const target: BotGroupMessageOverlayTarget = {
      message: { id: 'fixture-message', sequence: 1, kind: 'message', authorKind: 'user', authorBotId: null,
        authorName: 'Fixture', content: 'Synthetic note', mentions: { all: false, botIds: [] },
        noticeCode: null, planId: null, files: [], attachments: [], createdAt: 1000 },
      align: 'left', anchorRect: { x: 16, y, width: before[0] - 32, height },
      canReact: reacts, readOnly: false, online: true,
      onQuote: rows > 2 ? handlers[0] : undefined,
      onThread: rows > 3 ? handlers[1] : undefined,
      onShareImage: rows > 4 ? handlers[2] : undefined,
      onToggleLock: rows > 5 ? handlers[3] : undefined,
      onDelete: rows > 6 ? handlers[4] : undefined,
    };
    const onReact = vi.fn(), onClose = vi.fn(), onSelectText = vi.fn(), onOpenEmojiPicker = vi.fn();
    const render = (window: readonly [number, number]) => {
      resize(window);
      act(() => root.render(createElement(BotGroupMessageContextOverlay, {
        target, reactions: [], onReact, onClose, onSelectText, onOpenEmojiPicker,
      })));
    };
    render(before);
    const overlay = container.querySelector('[data-testid="botGroup.messageMenu"]');
    const initial = place();
    expect(initial.actions).toHaveLength(rows);

    render(after);
    const current = place();
    expect(container.querySelector('[data-testid="botGroup.messageMenu"]')).toBe(overlay);
    expect(current.actions).toEqual(initial.actions);
    const bottom = after[1] - Math.max(fixture.insets.bottom, spacing.xl) - spacing.sm;
    expect(current.top).toBe(top);
    expect(current.maxHeight).toBe(max);
    expect(current.top + current.quickHeight + current.maxHeight).toBeLessThanOrEqual(bottom);

    render(before);
    expect(place()).toEqual(initial);
    for (const handler of [...handlers, onReact, onClose, onSelectText, onOpenEmojiPicker]) {
      expect(handler).not.toHaveBeenCalled();
    }
  });
});
