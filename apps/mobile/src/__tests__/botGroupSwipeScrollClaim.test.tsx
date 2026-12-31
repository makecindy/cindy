// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type Handlers = Record<string, (...args: any[]) => any>;
type FakeGesture = { kind: string; enabled: boolean; handlers: Handlers; blocks: FakeGesture[] };

const harness = vi.hoisted(() => ({ created: [] as FakeGesture[], scroll: {} as Record<string, any>, styles: [] as Array<{ tag: string; style: unknown }> }));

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
    GestureDetector: ({ gesture, children }: { gesture: any; children: ReactNode }) =>
      React.createElement('div', { 'data-gesture': gesture.__fake.kind, 'data-enabled': String(gesture.__fake.enabled) }, children),
  };
});
vi.mock('react-native', async () => {
  const React = await import('react');
  const host = (tag: string) => ({ children, testID, onLayout, onContentSizeChange, horizontal, style }: any) => {
    harness.styles.push({ tag, style });
    if (horizontal) harness.scroll = { onLayout, onContentSizeChange, style };
    return React.createElement(tag, { 'data-testid': testID }, children);
  };
  return {
    View: host('div'), ScrollView: host('section'), Pressable: host('button'), Modal: host('div'),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1, absoluteFill: {} },
    Platform: { OS: 'android', select: (options: any) => options.android ?? options.default },
    useWindowDimensions: () => ({ width: 320, height: 640 }),
  };
});
vi.mock('react-native-reanimated', async () => {
  const React = await import('react');
  return {
    default: { View: ({ children }: { children?: ReactNode }) => React.createElement('div', {}, children) },
    Easing: { out: () => undefined, in: () => undefined, cubic: undefined },
    Extrapolation: { CLAMP: 'clamp' },
    interpolate: () => 0,
    runOnJS: (fn: (...args: any[]) => unknown) => fn,
    useAnimatedStyle: () => ({}),
    useSharedValue: <T,>(initial: T) => React.useRef({ value: initial }).current,
    withTiming: (value: unknown) => value,
  };
});
vi.mock('expo-glass-effect', () => ({ GlassView: () => null }));
vi.mock('lucide-react-native', () => {
  const Icon = () => null;
  return { ArrowUpRight: Icon, Check: Icon, Copy: Icon, CornerDownRight: Icon, FileText: Icon, Lock: Icon, MessageSquare: Icon, Plus: Icon, Reply: Icon, Share: Icon, Trash2: Icon, Unlock: Icon };
});
vi.mock('react-i18next', async importOriginal => ({ ...await importOriginal<typeof import('react-i18next')>(), useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('@cindy/maker-shared/botGroupChat', () => ({ botGroupSelectionQuoteDisplayText: (text: string) => text, stripBotGroupAttachmentLinks: (text: string) => text }));
vi.mock('@/components/AppText', () => ({ Text: () => null }));
vi.mock('@/components/ChatReplyIcon', () => ({ ChatReplyIcon: () => null }));
vi.mock('@/hooks/useReduceMotion', () => ({ getCachedReduceMotionEnabled: () => true, useReduceMotionEnabled: () => true }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({ usePaneViewport: () => null }));
vi.mock('@/platform/haptics', () => ({ playHaptic: () => undefined }));
vi.mock('@/theme', () => ({
  fontWeight: {}, iconSize: { md: 20 }, iconStroke: { medium: 2 }, lineHeight: {}, motionDuration: { fast: 100 }, radius: {}, spacing: {}, typeScale: {},
  useTheme: () => ({ colors: {}, mode: 'light' }), useThemedStyles: (make: (colors: object) => unknown) => make({}),
}));
vi.mock('@/session/BlurBackdrop', () => ({ BlurBackdrop: () => null }));
vi.mock('@/chat/optimisticReactions', () => ({ useQuickGroupReactions: () => [] }));
vi.mock('@/session/nativeModalPresentation', () => ({ useNativeSheetPresentation: () => ({}) }));
vi.mock('@/session/CompanionSheet', () => ({ CompanionSheet: () => null }));
vi.mock('@/session/MarkdownSelectableText', () => ({ MarkdownSelectableText: () => null }));
vi.mock('@/session/messageActions', () => ({ copyMessageText: async () => 'copied' }));
vi.mock('@/session/useLiquidGlassAvailable', () => ({ useLiquidGlassAvailable: () => false }));

import { Platform } from 'react-native';
import { BotGroupSwipeToReply } from '@/session/BotGroupMessageGestures';
import { HorizontalSwipeScrollBlock, hasHorizontalOverflow } from '@/session/horizontalSwipeClaim';

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  harness.created.length = 0;
  harness.scroll = {};
  harness.styles.length = 0;
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(() => act(() => root.unmount()));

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

function renderMessageWithTable(contentWidth: number) {
  const onReply = vi.fn();
  act(() => root.render(
    <BotGroupSwipeToReply enabled onReply={onReply}>
      <div>
        <span>正文</span>
        <HorizontalSwipeScrollBlock scrollTestID="wide-table"><span>表格</span></HorizontalSwipeScrollBlock>
      </div>
    </BotGroupSwipeToReply>,
  ));
  act(() => harness.scroll.onLayout({ nativeEvent: { layout: { width: 280, height: 80 } } }));
  act(() => harness.scroll.onContentSizeChange(contentWidth, 80));
  return onReply;
}

it('a wide table hands horizontal swipes to its own scroll view instead of swipe-to-quote', () => {
  renderMessageWithTable(640);
  const native = latest('native');
  expect(native.enabled).toBe(true);
  expect(native.blocks).toEqual([latest('pan')]);
});

it('attaches the table gesture to the scroll view itself so the native scroll keeps working', () => {
  renderMessageWithTable(640);
  const detector = host.querySelector('[data-gesture="native"]');
  expect(detector?.children).toHaveLength(1);
  expect(detector?.firstElementChild?.getAttribute('data-testid')).toBe('wide-table');
});

it('a left swipe on the message body beside a wide table still quotes', () => {
  const onReply = renderMessageWithTable(640);
  leftSwipeOnBody();
  expect(onReply).toHaveBeenCalledOnce();
});

it('a table that fits its viewport leaves the left swipe free to quote', () => {
  const onReply = renderMessageWithTable(280);
  expect(latest('native').enabled).toBe(false);
  leftSwipeOnBody();
  expect(onReply).toHaveBeenCalledOnce();
});

it('a table starts keeping horizontal swipes once its content grows wider than its viewport', () => {
  renderMessageWithTable(280);
  act(() => harness.scroll.onContentSizeChange(640, 80));
  expect(latest('native').enabled).toBe(true);
  expect(latest('native').blocks).toEqual([latest('pan')]);
});

it('a message without swipe-to-quote adds no gesture to its tables', () => {
  act(() => root.render(
    <BotGroupSwipeToReply enabled={false}>
      <HorizontalSwipeScrollBlock><span>表格</span></HorizontalSwipeScrollBlock>
    </BotGroupSwipeToReply>,
  ));
  expect(harness.created).toEqual([]);
  expect(host.querySelector('[data-gesture]')).toBeNull();
});

it('outside a group message a table adds no gesture and skips overflow measuring', () => {
  const onScrollLayout = vi.fn();
  act(() => root.render(<HorizontalSwipeScrollBlock onScrollLayout={onScrollLayout}><span>表格</span></HorizontalSwipeScrollBlock>));
  expect(harness.created).toEqual([]);
  expect(host.querySelector('[data-gesture]')).toBeNull();
  expect(harness.scroll.onContentSizeChange).toBeUndefined();
  expect(harness.scroll.onLayout).toBe(onScrollLayout);
});

it('treats only content wider than the viewport by more than a pixel as overflow', () => {
  expect(hasHorizontalOverflow(0, 500)).toBe(false);
  expect(hasHorizontalOverflow(300, 300.5)).toBe(false);
  expect(hasHorizontalOverflow(300, 302)).toBe(true);
});

it('pins both wrapper and horizontal scroll view to full width on android', () => {
  const previousOs = Platform.OS;
  Platform.OS = 'android';
  try {
    act(() => root.render(
      <HorizontalSwipeScrollBlock
        scrollStyle={{ maxWidth: '100%' }}
        scrollTestID="wide-table"
        style={{ maxWidth: '100%' }}
      >
        <span>表格</span>
      </HorizontalSwipeScrollBlock>,
    ));
    const outerEntry = harness.styles.find(entry => entry.tag === 'div');
    const scrollEntry = harness.styles.find(entry => entry.tag === 'section');
    expect(outerEntry?.style).toEqual([
      { alignSelf: 'stretch', maxWidth: '100%', width: '100%' },
      { maxWidth: '100%' },
    ]);
    expect(scrollEntry?.style).toEqual([
      { alignSelf: 'stretch', maxWidth: '100%', width: '100%' },
      { maxWidth: '100%' },
    ]);
  } finally {
    Platform.OS = previousOs;
  }
});

it('leaves horizontal scroll styles untouched outside android', () => {
  const previousOs = Platform.OS;
  Platform.OS = 'ios';
  try {
    const outerStyle = { maxWidth: '100%' as const };
    const scrollStyle = { maxWidth: '100%' as const };
    act(() => root.render(
      <HorizontalSwipeScrollBlock scrollStyle={scrollStyle} scrollTestID="wide-table" style={outerStyle}>
        <span>表格</span>
      </HorizontalSwipeScrollBlock>,
    ));
    const outerEntry = harness.styles.find(entry => entry.tag === 'div');
    const scrollEntry = harness.styles.find(entry => entry.tag === 'section');
    expect(outerEntry?.style).toBe(outerStyle);
    expect(scrollEntry?.style).toBe(scrollStyle);
  } finally {
    Platform.OS = previousOs;
  }
});

it('keeps child mounted when transitioning from standby to enabled swipe-to-reply', () => {
  const onReply = vi.fn();
  act(() => root.render(
    <BotGroupSwipeToReply enabled={false} standby>
      <span data-testid="bubble">正在发送</span>
    </BotGroupSwipeToReply>,
  ));
  const before = host.querySelector('[data-testid="bubble"]');
  expect(before).not.toBeNull();
  expect(latest('pan').enabled).toBe(false);
  act(() => root.render(
    <BotGroupSwipeToReply enabled standby={false} onReply={onReply}>
      <span data-testid="bubble">正在发送</span>
    </BotGroupSwipeToReply>,
  ));
  expect(host.querySelector('[data-testid="bubble"]')).toBe(before);
  expect(latest('pan').enabled).toBe(true);
});
