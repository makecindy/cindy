// @vitest-environment jsdom
import React, { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { MobileComposerInputRow } from '@/session/MobileComposerInputRow';
import type { ComposerVoiceShortcutEvent } from '@/session/composerKeyboardVoice';
import type { SharedValue } from 'react-native-reanimated';
import { darkColors } from '@/theme/tokens';

const nativeLayout = vi.hoisted(() => new WeakMap<Element, (height: number) => void>());

const scrollViewProps = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const platform = vi.hoisted(() => ({ OS: 'ios' as 'ios' | 'android' }));
const keyboardScope = vi.hoisted(() => ({ available: false, submit: null as (() => void) | null }));
vi.mock('@/session/ComposerKeyboardScope', () => {
  function Scope({ children, onHardwareSubmit }: { children: ReactNode; onHardwareSubmit(): void }) {
    keyboardScope.submit = onHardwareSubmit;
    return <div data-keyboard-scope="">{children}</div>;
  }
  return { get ComposerKeyboardScope() { return keyboardScope.available ? Scope : null; } };
});
const glass = vi.hoisted(() => ({ available: false }));
const keyboardListeners = vi.hoisted(() => new Map<string, Set<(event?: unknown) => void>>());
const attachTextInputHandle = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
const keyboardVoice = vi.hoisted(() => ({ shortcut: null as ((event: { nativeEvent: ComposerVoiceShortcutEvent }) => void) | null }));
vi.mock('expo', () => ({
  requireOptionalNativeModule: (name: string) => name === 'CindyComposerKeyboard' ? {} : null,
  requireNativeView: () => function VoiceShortcuts({ children, shortcutEnabled, onVoiceShortcut }: {
    children: ReactNode;
    shortcutEnabled: boolean;
    onVoiceShortcut: NonNullable<typeof keyboardVoice.shortcut>;
  }) {
    keyboardVoice.shortcut = onVoiceShortcut;
    return <div data-voice-enabled={shortcutEnabled}>{children}</div>;
  },
}));
vi.mock('@/session/ComposerFrame', async () => {
  const actual = await vi.importActual<typeof import('@/session/ComposerFrame')>('@/session/ComposerFrame');
  return { ...actual, get nativeComposerFrameAvailable() { return glass.available; } };
});
vi.mock('expo-constants', () => ({ default: { executionEnvironment: 'bare' }, ExecutionEnvironment: { StoreClient: 'storeClient' } }));
vi.mock('react-native', async () => {
  const React = await import('react');
  const flatten = (style: unknown): Record<string, unknown> => Array.isArray(style)
    ? Object.assign({}, ...style.map(flatten)) : style && typeof style === 'object' ? style as Record<string, unknown> : {};
  const View = ({ children, testID, style, onLayout, renderToHardwareTextureAndroid, collapsable, pointerEvents }: { children?: ReactNode; testID?: string;
    style?: unknown; onLayout?: (event: unknown) => void; renderToHardwareTextureAndroid?: boolean; collapsable?: boolean; pointerEvents?: string }) =>
    React.createElement('div', { 'data-testid': testID, 'data-pointer-events': pointerEvents, style: flatten(style),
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
    StyleSheet: { hairlineWidth: 1, absoluteFill: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 }, flatten }, Animated: {}, Easing: {} };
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
    Text: ({ children, testID, numberOfLines, style }: { children?: ReactNode; testID?: string; numberOfLines?: number; style?: unknown }) => {
      const flat = Object.assign({}, ...[style].flat(Infinity).filter(Boolean)) as Record<string, unknown>;
      return React.createElement('span', { 'data-testid': testID, 'data-lines': numberOfLines,
        'data-bg': (flat.backgroundColor as string | undefined) ?? 'none', style: flat }, children);
    },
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
    const measured = container.querySelector('[data-testid="tray"]')!.parentElement!;
    act(() => nativeLayout.get(measured)!(72));
    expect(onTrayHeight).toHaveBeenLastCalledWith(72);
    render(false);
    (scrollViewProps.current as typeof props).onContentSizeChange();
    expect(scrollToEnd).toHaveBeenCalledTimes(2);
    expect(onTrayHeight).toHaveBeenLastCalledWith(0);
  } finally { act(() => root.unmount()); }
});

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
    const layer = os === 'android' ? preview?.parentElement as HTMLElement | null : null;
    if (os === 'android') {
      expect(layer?.getAttribute('data-collapsable')).toBe('false');
      expect(layer?.getAttribute('data-hw-layer')).toBe('true');
      expect(layer?.contains(container.querySelector('[data-native-input]'))).toBe(true);
    } else {
      expect(container.querySelector('[data-hw-layer]')).toBeNull();
    }
    const frameStyle = ((layer ?? preview)?.parentElement as HTMLElement | null)?.style;
    expect(frameStyle?.overflow).toBe(withGlass ? '' : 'hidden');
    expect(frameStyle?.borderRadius === '').toBe(withGlass);
    if (withGlass) {
      expect(previewStyle()).toBe('transparent');
      expect(inputStyle().color).toBe('transparent');
    } else {
      expect(previewStyle()).toBe(darkColors.chatCodeSurface);
      expect(inputStyle().color).toBe(darkColors.textPrimary);
      render(false, { backgroundColor: darkColors.surfaceElevated });
      expect(previewStyle()).toBe(darkColors.surfaceElevated);
    }
    expect(inputStyle().opacity).toBeUndefined();
    expect(textInputProps.current.editable).not.toBe(false);
    expect(textInputProps.current.pointerEvents).toBeUndefined();
    expect(textInputProps.current.importantForAccessibility).toBeUndefined();
    expect(textInputProps.current.accessibilityElementsHidden).toBeUndefined();
    render(true);
    expect(container.querySelector('[data-testid="input.collapsedPreview"]')).toBeNull();
    if (layer) {
      expect(container.contains(layer) && layer.getAttribute('data-hw-layer')).toBe('false');
      expect(layer.contains(container.querySelector('[data-native-input]'))).toBe(true);
    }
    expect(container.querySelector('[data-native-input]')).toBe(nativeInput);
    expect(inputStyle().color).toBe(darkColors.textPrimary);
    expect(inputStyle().opacity).toBeUndefined();
  } finally {
    act(() => root.unmount());
    platform.OS = 'ios';
    glass.available = false;
  }
});

it('opens a single-line preview without remounting the rich editor or changing its selection', () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const open = vi.fn();
  const draft = 'First line\nSecond line\nLast line';
  const render = (cardActive: boolean) => act(() => root.render(<MobileComposerInputRow
    accessibilityLabel="Message" inputTestID="input" placeholder="Message" placeholderTextColor="inherit"
    value={draft} onChangeText={() => {}} inputElement={<textarea defaultValue={draft} />}
    cardActive={cardActive} collapsedOverflowText={draft.replace(/\n/g, ' ')} onCollapsedPress={open} testID="composer"
  />));
  try {
    render(true);
    const editor = container.querySelector('textarea')!;
    editor.setSelectionRange(2, 5);
    render(false);
    const preview = container.querySelector('[data-testid="input.collapsedPreview"]');
    expect(preview?.textContent).toBe('First line Second line Last line');
    expect(preview?.getAttribute('data-lines')).toBe('1');
    const opener = container.querySelector<HTMLElement>('[data-testid="composer.collapsedOpen"]')!;
    expect(opener.getAttribute('data-accessible')).toBe('true');
    act(() => opener.click());
    expect(open).toHaveBeenCalledTimes(1);
    render(true);
    expect(container.querySelector('[data-testid="input.collapsedPreview"]')).toBeNull();
    expect(container.querySelector('textarea')).toBe(editor);
    expect(editor.value).toBe(draft);
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([2, 5]);
  } finally {
    act(() => root.unmount());
  }
});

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
    expect(layer()?.getAttribute('data-focusable')).toBe('false');
    act(() => layer()!.click());
    expect(focus).toHaveBeenCalledTimes(1);
    expect(textInputProps.current.selection).toBeUndefined();
    render({ overflow: text, editable: false });
    act(() => layer()!.click());
    expect(focus).toHaveBeenCalledTimes(1);

    render({ cardActive: true, overflow: text });
    expect(layer()).toBeNull();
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
    inputRef.current?.setNativeProps?.({ selection: { start: 1, end: 1 } });
    expect(setNativeProps).toHaveBeenCalledWith({ selection: { start: 1, end: 1 } });

    act(() => {
      (textInputProps.current.onFocus as (e: unknown) => void)?.({});
      for (const listener of [...(keyboardListeners.get('keyboardDidShow') ?? [])]) {
        listener({ endCoordinates: { height: 336 } });
      }
      for (const listener of [...(keyboardListeners.get('keyboardDidHide') ?? [])]) {
        listener();
      }
    });

    act(() => {
      inputRef.current?.focus?.();
    });
    expect(rawBlur).toHaveBeenCalledTimes(1);
    expect(rawFocus).not.toHaveBeenCalled();

    act(() => {
      (textInputProps.current.onBlur as (e: unknown) => void)?.({});
    });
    expect(onBlur).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(rawFocus).toHaveBeenCalledTimes(1);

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

it.each([
  { rich: false, voice: false }, { rich: true, voice: false },
  { rich: false, voice: true }, { rich: true, voice: true },
])('routes hardware Return without remounting the editor (rich=$rich, voice=$voice)', ({ rich, voice }) => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const submit = vi.fn();
  const onVoice = vi.fn();
  keyboardScope.available = true;
  const render = (editable: boolean, enabled: boolean, voiceEnabled = true) => act(() => root.render(<MobileComposerInputRow
    accessibilityLabel="Message" inputTestID="input" placeholder="Message" placeholderTextColor="inherit"
    editable={editable} value="Hello" onChangeText={() => {}} onHardwareSubmit={enabled ? submit : undefined}
    onKeyboardVoice={voice ? onVoice : undefined} keyboardVoiceEnabled={voiceEnabled}
    inputElement={rich ? <textarea /> : undefined}
  />));
  try {
    render(true, false);
    const input = container.querySelector(rich ? 'textarea' : '[data-native-input]');
    expect(input?.closest('[data-keyboard-scope]')).toBeTruthy();
    if (voice) {
      expect(input?.closest('[data-voice-enabled="true"]')).toBeTruthy();
      keyboardVoice.shortcut!({ nativeEvent: { phase: 'down' } });
      expect(onVoice).toHaveBeenCalledExactlyOnceWith({ phase: 'down' });
    }
    keyboardScope.submit!();
    render(false, true);
    if (voice) expect(input?.closest('[data-voice-enabled="false"]')).toBeTruthy();
    keyboardScope.submit!();
    expect(submit).not.toHaveBeenCalled();
    render(true, true);
    keyboardScope.submit!();
    expect(submit).toHaveBeenCalledOnce();
    render(true, true, false);
    if (voice) expect(input?.closest('[data-voice-enabled="false"]')).toBeTruthy();
    keyboardScope.submit!();
    expect(submit).toHaveBeenCalledTimes(2);
    render(true, false);
    keyboardScope.submit!();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(container.contains(input)).toBe(true);
  } finally {
    act(() => root.unmount());
    keyboardScope.available = false;
    keyboardScope.submit = null;
    keyboardVoice.shortcut = null;
  }
});

it.each(['ios', 'android'] as const)('centers the collapsed empty placeholder overlay vertically without stretching the single-line Text box (%s)', (os) => {
  platform.OS = os;
  const container = document.createElement('div');
  const root = createRoot(container);
  const hint = '今天做点什么，或按住说话';
  const render = (props: { cardActive?: boolean; value?: string; inputElement?: ReactNode }) =>
    act(() => root.render(<MobileComposerInputRow
      accessibilityLabel="输入首条消息" inputTestID="newSession.firstMessageInput" placeholder={hint}
      placeholderTextColor={darkColors.textPlaceholder} value={props.value ?? ''} onChangeText={() => {}}
      cardActive={props.cardActive ?? false} inputFrameHeight={34} inputElement={props.inputElement} testID="newSession.actions"
    />));
  const findHintSpan = () => [...container.querySelectorAll('span')].find(node => node.textContent === hint) ?? null;
  try {
    render({});
    expect(textInputProps.current.placeholder).toBe('');
    expect(textInputProps.current.accessibilityHint).toBe(hint);
    const span = findHintSpan()!;
    expect(span).not.toBeNull();
    expect(span.getAttribute('data-lines')).toBe('1');
    expect(span.style.position).not.toBe('absolute');
    expect(span.style.top).toBe('');
    expect(span.style.bottom).toBe('');
    expect(span.style.minHeight).toBe('28px');
    expect(span.style.paddingTop).toBe('3px');
    expect(span.style.paddingBottom).toBe('3px');
    expect(span.style.minWidth).toBe('0px');
    const overlay = span.parentElement as HTMLElement;
    expect(overlay.getAttribute('data-pointer-events')).toBe('none');
    expect(overlay.style.position).toBe('absolute');
    expect([overlay.style.top, overlay.style.right, overlay.style.bottom, overlay.style.left]).toEqual(['0px', '0px', '0px', '0px']);
    expect(overlay.style.flexDirection).toBe('row');
    expect(overlay.style.alignItems).toBe('center');

    render({ cardActive: true });
    expect(findHintSpan()).toBeNull();
    expect(textInputProps.current.placeholder).toBe(hint);

    render({ value: 'draft' });
    expect(findHintSpan()).toBeNull();

    render({ inputElement: <textarea /> });
    expect(findHintSpan()).toBeNull();
  } finally {
    act(() => root.unmount());
    platform.OS = 'ios';
  }
});
