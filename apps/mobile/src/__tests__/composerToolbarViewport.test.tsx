// @vitest-environment jsdom
import React, { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { MobileComposerInputRow } from '@/session/MobileComposerInputRow';
import type { SharedValue } from 'react-native-reanimated';
import { darkColors } from '@/theme/tokens';

const nativeLayout = vi.hoisted(() => new WeakMap<Element, (height: number) => void>());

const scrollViewProps = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const platform = vi.hoisted(() => ({ OS: 'ios' as 'ios' | 'android' }));
const glass = vi.hoisted(() => ({ available: false }));
const keyboardListeners = vi.hoisted(() => new Map<string, Set<(event?: unknown) => void>>());
const attachTextInputHandle = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
vi.mock('@/session/ComposerFrame', async () => {
  const actual = await vi.importActual<typeof import('@/session/ComposerFrame')>('@/session/ComposerFrame');
  return { ...actual, get nativeComposerFrameAvailable() { return glass.available; } };
});
vi.mock('expo-constants', () => ({ default: { executionEnvironment: 'bare' }, ExecutionEnvironment: { StoreClient: 'storeClient' } }));
vi.mock('react-native', async () => {
  const React = await import('react');
  const flatten = (style: unknown): Record<string, unknown> => Array.isArray(style)
    ? Object.assign({}, ...style.map(flatten)) : style && typeof style === 'object' ? style as Record<string, unknown> : {};
  const View = ({ children, testID, style, onLayout, renderToHardwareTextureAndroid, collapsable }: { children?: ReactNode; testID?: string;
    style?: unknown; onLayout?: (event: unknown) => void; renderToHardwareTextureAndroid?: boolean; collapsable?: boolean }) =>
    React.createElement('div', { 'data-testid': testID, style: flatten(style),
      'data-hw-layer': renderToHardwareTextureAndroid === undefined ? undefined : String(renderToHardwareTextureAndroid),
      'data-collapsable': collapsable === undefined ? undefined : String(collapsable), ref: (node: HTMLDivElement | null) => {
      if (node && onLayout) nativeLayout.set(node, height => onLayout({ nativeEvent: { layout: { height } } }));
    } }, children);
  const ScrollView = ({ children, testID, scrollEnabled, ...props }: { children?: ReactNode; testID?: string; scrollEnabled?: boolean }) => {
    scrollViewProps.current = props;
    return React.createElement('div', { 'data-testid': testID, 'data-scroll': String(scrollEnabled) }, children);
  };
  const Pressable = ({ children, testID, onPress, accessible, importantForAccessibility, focusable }: {
    children?: ReactNode; testID?: string; onPress?: () => void; accessible?: boolean; importantForAccessibility?: string; focusable?: boolean;
  }) => React.createElement('div', { 'data-testid': testID, onClick: onPress,
    'data-accessible': accessible === undefined ? undefined : String(accessible), 'data-a11y': importantForAccessibility,
    'data-focusable': focusable === undefined ? undefined : String(focusable) }, children);
  const Keyboard = {
    addListener(event: string, listener: (payload?: unknown) => void) {
      let set = keyboardListeners.get(event);
      if (!set) {
        set = new Set();
        keyboardListeners.set(event, set);
      }
      set.add(listener);
      return { remove: () => { set?.delete(listener); } };
    },
  };
  return { View, ScrollView, Pressable, Keyboard, Platform: { get OS() { return platform.OS; } },
    StyleSheet: { hairlineWidth: 1, absoluteFill: {}, flatten }, Animated: {}, Easing: {} };
});
const textInputProps = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('@/components/AppText', async () => {
  const React = await import('react');
  return {
    TextInput: React.forwardRef((props: Record<string, unknown>, ref: React.ForwardedRef<unknown>) => {
      textInputProps.current = props;
      React.useEffect(() => {
        if (!attachTextInputHandle.current) return undefined;
        const handle = attachTextInputHandle.current;
        if (typeof ref === 'function') ref(handle);
        else if (ref) (ref as { current: unknown }).current = handle;
        return () => {
          if (typeof ref === 'function') ref(null);
          else if (ref) (ref as { current: unknown }).current = null;
        };
      }, [ref]);
      return React.createElement('i', { 'data-native-input': '' });
    }),
    Text: ({ children, testID, numberOfLines, style }: { children?: ReactNode; testID?: string; numberOfLines?: number; style?: unknown }) =>
      React.createElement('span', { 'data-testid': testID, 'data-lines': numberOfLines,
        'data-bg': (Object.assign({}, ...[style].flat(Infinity).filter(Boolean)) as { backgroundColor?: string }).backgroundColor ?? 'none' }, children),
  };
});
vi.mock('@/platform/gestureHandler', () => ({ GestureDetector: ({ children }: { children: ReactNode }) => children }));
vi.mock('expo-paste-input', () => ({ TextInputWrapper: ({ children }: { children: ReactNode }) => children }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (value: string) => value }) }));
vi.mock('lucide-react-native', () => ({ Mic: () => null }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
vi.mock('@/session/voicePillWidthMotion', () => ({ useVoicePillWidthStyle: () => ({}) }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ mode: 'dark', colors: tokens.darkColors }),
    useThemedStyles: (make: (colors: typeof tokens.darkColors) => unknown) => make(tokens.darkColors) };
});
vi.mock('react-native-reanimated', async () => {
  const { View } = await import('react-native');
  const { useRef } = await import('react');
  return { default: { View }, useSharedValue: (value: unknown) => useRef({ value }).current,
    useAnimatedStyle: (calculate: () => unknown) => calculate() };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
it('keeps send/voice/grabber outside the scrolling body and retains the editor across collapse', () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const send = vi.fn();
  const gesture = {} as NonNullable<React.ComponentProps<typeof MobileComposerInputRow>['bodyScrollGesture']>;
  const render = (cardActive: boolean) => act(() => root.render(<MobileComposerInputRow
    accessibilityLabel="Message" inputTestID="input" placeholder="Message" placeholderTextColor="inherit"
    value={'Long text\n'.repeat(300)} onChangeText={() => {}} cardActive={cardActive}
    bodyScrollGesture={gesture} inputElement={<textarea defaultValue={'Long text\n'.repeat(300)} />}
    accessoryAbove={<div data-testid="attachment">Image</div>}
    toolbar={<button onClick={send}>Send</button>} resizeHandle={<div data-testid="grabber" />}
    voicePlacement={{ inline: false, floating: true }} floatingVoiceButton={() => <button>Voice</button>}
    testID="composer"
  />));
  try {
    render(true);
    const body = container.querySelector('[data-testid="composer.bodyScroll"]')!;
    const editor = container.querySelector('textarea');
    expect(body.contains(editor)).toBe(true);
    expect(body.querySelector('[data-testid="attachment"]')).not.toBeNull();
    for (const selector of ['button', '[data-testid="grabber"]']) expect(body.querySelector(selector)).toBeNull();
    const button = container.querySelector<HTMLButtonElement>('[data-testid="composer.toolbar"] button')!;
    act(() => button.click());
    expect(send).toHaveBeenCalledOnce();
    render(false);
    expect(container.querySelector('textarea')).toBe(editor);
    expect(body.getAttribute('data-scroll')).toBe('false');
    render(true);
    expect(container.querySelector('textarea')).toBe(editor);
    expect(body.getAttribute('data-scroll')).toBe('true');
  } finally { act(() => root.unmount()); }
});

// PR #6291: removing the last attachment left its measured height behind. The
// existing viewport test covers tree placement, not measurements during a drag.
it("releases attachment height after deletion and remeasures before the next drag", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const progress = { value: 0 } as SharedValue<number>;
  const render = (hasImage: boolean, inputHeight = 40) =>
    act(() =>
      root.render(
        <MobileComposerInputRow
          accessibilityLabel="Message"
          inputTestID="input"
          placeholder="Message"
          placeholderTextColor="inherit"
          value=""
          onChangeText={() => {}}
          cardActive
          collapseProgress={progress}
          inputFrameHeight={inputHeight}
          inputElement={<textarea />}
          accessoryAbove={
            <>{hasImage ? <div data-testid="attachment">Image</div> : null}</>
          }
          testID="composer"
        />,
      ),
    );
  try {
    render(true);
    const measured = container.querySelector(
      '[data-testid="attachment"]',
    )!.parentElement!;
    const folding = measured.parentElement!;
    act(() => nativeLayout.get(measured)!(80));
    progress.value = 0.5;
    render(true, 120);
    expect(folding.style.height).toBe("40px");
    expect(
      container.querySelector("textarea")!.parentElement!.style.height,
    ).toBe("120px");
    progress.value = 0;
    render(false);
    expect(folding.style.height).toBe("auto");
    act(() => nativeLayout.get(measured)!(0));
    progress.value = 0.5;
    render(false);
    expect(folding.style.height).toBe("0px");
    progress.value = 0;
    render(true);
    act(() => nativeLayout.get(measured)!(100));
    progress.value = 0.5;
    render(true);
    expect(folding.style.height).toBe("50px");
  } finally {
    act(() => root.unmount());
  }
});

it('keeps typed text visible when the card body overflows and reports a hidden tray as zero height', () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const scrollToEnd = vi.fn();
  const outerRef = React.createRef<unknown>();
  const onTrayHeight = vi.fn();
  const gesture = {} as NonNullable<React.ComponentProps<typeof MobileComposerInputRow>['bodyScrollGesture']>;
  const render = (cardActive: boolean) => act(() => root.render(<MobileComposerInputRow
    accessibilityLabel="Message" inputTestID="input" placeholder="Message" placeholderTextColor="inherit" value="Long text"
    onChangeText={() => {}} cardActive={cardActive} bodyScrollGesture={gesture} bodyScrollRef={outerRef as never}
    accessoryAbove={<div data-testid="tray">Image</div>} onAccessoryAboveHeightChange={onTrayHeight} testID="composer"
  />));
  try {
    render(true);
    const props = scrollViewProps.current as {
      ref: (node: unknown) => void; onContentSizeChange: () => void; onLayout: () => void;
    };
    const node = { scrollToEnd };
    act(() => props.ref(node));
    expect(outerRef.current).toBe(node);
    props.onContentSizeChange();
    props.onLayout();
    expect(scrollToEnd).toHaveBeenCalledTimes(2);
    expect(scrollToEnd).toHaveBeenLastCalledWith({ animated: false });
    expect(onTrayHeight).not.toHaveBeenCalled();
    // 托盘量到非零高度时必须原样上报，页面据此缩小文字区上限。
    const measured = container.querySelector('[data-testid="tray"]')!.parentElement!;
    act(() => nativeLayout.get(measured)!(72));
    expect(onTrayHeight).toHaveBeenLastCalledWith(72);
    render(false);
    (scrollViewProps.current as typeof props).onContentSizeChange();
    expect(scrollToEnd).toHaveBeenCalledTimes(2);
    expect(onTrayHeight).toHaveBeenLastCalledWith(0);
  } finally { act(() => root.unmount()); }
});

// Unit regression: text longer than the collapsed pill showed its last line with the line above cut in half.
// Render the real row. Collapsed, the preview reads from the start on one line. On the row's own opaque surface
// it carries that surface, covering everything the native input draws (glyphs, emoji, spell-check marks), and the
// native input gets no hiding style at all; only with a transparent glass row (iOS) are the native glyphs hidden
// with transparent text. Opened, the preview is gone and the input is untouched. View opacity is never used:
// Android's alpha 0 marks the node invisible to TalkBack, iOS below 0.01 stops taps.
it.each([
  ['android', false],
  ['ios', false],
  ['ios', true],
] as const)('shows collapsed overflow text from its start on one line and restores the native text when opened (%s, glass %s)', (os, withGlass) => {
  platform.OS = os;
  glass.available = withGlass;
  const container = document.createElement('div');
  const root = createRoot(container);
  const text = 'please check this draft keeps the mention and wraps over several lines';
  const inputStyle = () => Object.assign({}, ...[textInputProps.current.style].flat(Infinity).filter(Boolean)) as { color?: string; opacity?: number };
  const previewStyle = () => container.querySelector('[data-testid="input.collapsedPreview"]')?.getAttribute('data-bg');
  const render = (cardActive: boolean, rowStyle?: object) => act(() => root.render(<MobileComposerInputRow
    accessibilityLabel="Message" inputTestID="input" placeholder="Message" placeholderTextColor="inherit" value={text}
    onChangeText={() => {}} cardActive={cardActive} collapsedOverflowText={text} testID="composer" rowStyle={rowStyle}
  />));
  try {
    render(false);
    const nativeInput = container.querySelector('[data-native-input]');
    const preview = container.querySelector('[data-testid="input.collapsedPreview"]');
    expect(preview?.textContent).toBe(text);
    expect(preview?.getAttribute('data-lines')).toBe('1');
    // Android draws the native input and the cover into one never-flattened offscreen layer, so the frame's
    // anti-aliased clip blends a single opaque image and no native pixel shows on the capsule's curved edge.
    // iOS keeps its children directly in the frame.
    const layer = os === 'android' ? preview?.parentElement as HTMLElement | null : null;
    if (os === 'android') {
      expect(layer?.getAttribute('data-collapsable')).toBe('false');
      expect(layer?.getAttribute('data-hw-layer')).toBe('true');
      expect(layer?.contains(container.querySelector('[data-native-input]'))).toBe(true);
    } else {
      expect(container.querySelector('[data-hw-layer]')).toBeNull();
    }
    // Under the opaque cover the frame clips to a capsule, clear of the pill's ends and border; a glass frame
    // (no cover) is left unclipped.
    const frameStyle = ((layer ?? preview)?.parentElement as HTMLElement | null)?.style;
    expect(frameStyle?.overflow).toBe(withGlass ? '' : 'hidden');
    expect(frameStyle?.borderRadius === '').toBe(withGlass);
    if (withGlass) {
      expect(previewStyle()).toBe('transparent');
      expect(inputStyle().color).toBe('transparent');
    } else {
      expect(previewStyle()).toBe(darkColors.chatCodeSurface);
      expect(inputStyle().color).toBe(darkColors.textPrimary);
      // A caller's own row surface is the one the preview carries.
      render(false, { backgroundColor: darkColors.surfaceElevated });
      expect(previewStyle()).toBe(darkColors.surfaceElevated);
    }
    expect(inputStyle().opacity).toBeUndefined();
    // The native input stays the tappable, focusable element and the screen reader's node.
    expect(textInputProps.current.editable).not.toBe(false);
    expect(textInputProps.current.pointerEvents).toBeUndefined();
    expect(textInputProps.current.importantForAccessibility).toBeUndefined();
    expect(textInputProps.current.accessibilityElementsHidden).toBeUndefined();
    render(true);
    expect(container.querySelector('[data-testid="input.collapsedPreview"]')).toBeNull();
    if (layer) {
      // Opened: the layer is off, and the native input never changed parents.
      expect(container.contains(layer) && layer.getAttribute('data-hw-layer')).toBe('false');
      expect(layer.contains(container.querySelector('[data-native-input]'))).toBe(true);
    }
    // The native input is the same element throughout: never remounted by the preview or the layer.
    expect(container.querySelector('[data-native-input]')).toBe(nativeInput);
    expect(inputStyle().color).toBe(darkColors.textPrimary);
    expect(inputStyle().opacity).toBeUndefined();
  } finally {
    act(() => root.unmount());
    platform.OS = 'ios';
    glass.available = false;
  }
});

// Unit regression (review of #13301): over the preview the hidden native input still took the tap, so the
// cursor landed at an unseen spot in the last line. The first tap must only open and focus the input,
// keeping its selection, and the layer must stay invisible to screen readers. Short or empty text and an
// opened composer keep tapping the input directly; the iOS pill entry still wins where it exists.
it.each(['ios', 'android'] as const)('opens and focuses on the first tap over a preview, keeping the selection (%s)', (os) => {
  platform.OS = os;
  const container = document.createElement('div');
  const root = createRoot(container);
  const focus = vi.fn();
  const inputRef = { current: { focus } };
  const text = 'please check this draft keeps the mention and wraps over several lines';
  const render = (props: { cardActive?: boolean; value?: string; overflow?: string; onCollapsedPress?: () => void; editable?: boolean }) =>
    act(() => root.render(<MobileComposerInputRow
      accessibilityLabel="Message" inputTestID="input" placeholder="Message" placeholderTextColor="inherit" editable={props.editable}
      value={props.value ?? text} onChangeText={() => {}} cardActive={props.cardActive ?? false} inputRef={inputRef}
      collapsedOverflowText={props.overflow} onCollapsedPress={props.onCollapsedPress} testID="composer"
    />));
  const layer = () => container.querySelector<HTMLElement>('[data-testid="composer.collapsedOpen"]');
  try {
    render({ overflow: text });
    expect(layer()?.getAttribute('data-accessible')).toBe('false');
    expect(layer()?.getAttribute('data-a11y')).toBe('no-hide-descendants');
    // Not a label-less stop for keyboard or switch focus either; the input is the only focusable node.
    expect(layer()?.getAttribute('data-focusable')).toBe('false');
    act(() => layer()!.click());
    expect(focus).toHaveBeenCalledTimes(1);
    expect(textInputProps.current.selection).toBeUndefined();
    // An input that cannot be edited (offline, no members) is not focused, so the card does not open.
    render({ overflow: text, editable: false });
    act(() => layer()!.click());
    expect(focus).toHaveBeenCalledTimes(1);

    // Once open, taps reach the input, which positions the cursor itself.
    render({ cardActive: true, overflow: text });
    expect(layer()).toBeNull();
    // Text that fits, or no text, is tapped directly as before.
    render({ value: 'short' });
    expect(layer()).toBeNull();
    render({ value: '' });
    expect(layer()).toBeNull();

    const openPill = vi.fn();
    render({ overflow: text, onCollapsedPress: openPill });
    act(() => layer()!.click());
    expect(openPill).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    platform.OS = 'ios';
  }
});

it('routes programmatic inputRef.current.focus() through iOS keyboard focus recovery on plain TextInput', () => {
  vi.useFakeTimers();
  platform.OS = 'ios';
  keyboardListeners.clear();
  const rawFocus = vi.fn();
  const rawBlur = vi.fn();
  const setNativeProps = vi.fn();
  attachTextInputHandle.current = { focus: rawFocus, blur: rawBlur, setNativeProps };
  const inputRef: { current: { focus?(): void; blur?(): void; setNativeProps?(props: object): void } | null } = { current: null };
  const onFocus = vi.fn();
  const onBlur = vi.fn();
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    act(() => root.render(<MobileComposerInputRow
      accessibilityLabel="Message" inputTestID="input" placeholder="Message" placeholderTextColor="inherit"
      value="hello" onChangeText={() => {}} cardActive inputRef={inputRef} onFocus={onFocus} onBlur={onBlur} testID="composer"
    />));
    expect(inputRef.current).not.toBeNull();
    // Other TextInput methods forward cleanly through the wrapper proxy.
    inputRef.current?.setNativeProps?.({ selection: { start: 1, end: 1 } });
    expect(setNativeProps).toHaveBeenCalledWith({ selection: { start: 1, end: 1 } });

    // Input focuses, software keyboard appears, then hides without resigning focus (e.g. Alert.alert).
    act(() => {
      (textInputProps.current.onFocus as (e: unknown) => void)?.({});
      for (const listener of [...(keyboardListeners.get('keyboardDidShow') ?? [])]) {
        listener({ endCoordinates: { height: 336 } });
      }
      for (const listener of [...(keyboardListeners.get('keyboardDidHide') ?? [])]) {
        listener();
      }
    });

    // Programmatic focus (e.g. replyToAuthor / mentionMember -> focusFromTimeline) must cycle blur -> focus.
    act(() => {
      inputRef.current?.focus?.();
    });
    expect(rawBlur).toHaveBeenCalledTimes(1);
    expect(rawFocus).not.toHaveBeenCalled();

    // Native blur arrives -> suppressed so composer stays open -> next-frame rawFocus().
    act(() => {
      (textInputProps.current.onBlur as (e: unknown) => void)?.({});
    });
    expect(onBlur).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(rawFocus).toHaveBeenCalledTimes(1);

    // Focus completes recovery; explicit inputRef.current.blur() resets and calls rawBlur.
    act(() => {
      (textInputProps.current.onFocus as (e: unknown) => void)?.({});
      inputRef.current?.blur?.();
    });
    expect(rawBlur).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    attachTextInputHandle.current = null;
    keyboardListeners.clear();
    platform.OS = 'ios';
    vi.useRealTimers();
  }
});
