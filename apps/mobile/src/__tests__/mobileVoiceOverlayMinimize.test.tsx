// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MobileVoiceOverlayHost } from '@/session/MobileVoiceOverlayHost';
import { MinimizedVoiceToolbar, MinimizedVoiceTranscript } from '@/session/MinimizedVoiceComposer';
import { dismissMobileVoiceOverlay, getMobileVoiceOverlaySnapshot, presentMobileVoiceOverlay, updateMobileVoiceOverlay } from '@/session/mobileVoiceOverlayStore';
import type { MinimizedVoiceOverlay } from '@/session/useMinimizedVoiceOverlay';
import { publishVoiceRecordingLevel } from '@/session/voiceRecordingLevel';

type Swipe = { dx: number; dy: number; x0?: number; y0: number };
type PanConfig = {
  onMoveShouldSetPanResponderCapture(event: null, gesture: Swipe): boolean;
  onPanResponderGrant(): void;
};
type LayoutEvent = { nativeEvent: { layout: { height: number; width?: number; x?: number; y?: number } } };
const native = vi.hoisted(() => ({
  pan: null as PanConfig | null,
  layouts: new Map<string, (event: LayoutEvent) => void>(),
  barScales: [] as Array<{ value: number }>,
  reduceMotion: true,
  bubbleRenders: 0,
  panelRenders: 0,
}));

vi.mock('react-native', () => {
  const layout = (testID?: string, onLayout?: (event: LayoutEvent) => void) => {
    if (testID && onLayout) native.layouts.set(testID, onLayout);
  };
  const view = ({ children, onLayout, testID, style }: {
    children?: ReactNode;
    onLayout?: (event: LayoutEvent) => void;
    testID?: string;
    style?: unknown;
  }) => {
    layout(testID, onLayout);
    if (testID === 'mobileVoiceOverlay.bubble') native.bubbleRenders++;
    if (testID === 'mobileVoiceOverlay.panel') native.panelRenders++;
    const dynamic = Array.isArray(style) ? style.at(-1) : undefined;
    const height = typeof dynamic?.opacity === 'number' ? dynamic.height : undefined;
    return createElement('div', { 'data-testid': testID, 'data-bar-height': height }, children);
  };
  const button = ({ accessibilityLabel, children, onLayout, onPress, disabled, testID }: {
    accessibilityLabel?: string;
    children?: ReactNode;
    onLayout?: (event: LayoutEvent) => void;
    onPress?: () => void;
    disabled?: boolean;
    testID?: string;
  }) => {
    layout(testID, onLayout);
    return createElement('button', { 'aria-label': accessibilityLabel, disabled, onClick: onPress, 'data-testid': testID }, children);
  };
  class AnimatedValue {
    constructor(public value: number) { native.barScales.push(this); }
    setValue(value: number) { this.value = value; }
  }
  return {
    ActivityIndicator: view,
    Animated: { View: view, Value: AnimatedValue },
    AppState: { addEventListener: () => ({ remove: () => {} }) },
    BackHandler: { addEventListener: () => ({ remove: () => {} }) },
    Easing: { bezier: () => (value: number) => value },
    PanResponder: { create: (config: PanConfig) => { native.pan = config; return { panHandlers: {} }; } },
    Platform: { OS: 'ios' },
    Pressable: button,
    ScrollView: view,
    StyleSheet: { create: (styles: object) => styles, absoluteFill: {}, hairlineWidth: 0.5 },
    View: view,
    useWindowDimensions: () => ({ height: 844, width: 390 }),
  };
});
vi.mock('lucide-react-native', () => ({
  ArrowUp: () => null, ChevronDown: () => null, ChevronUp: () => null,
  Mic: () => null, Pencil: () => null, X: () => null,
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 34 }) }));
vi.mock('react-native-svg', () => ({
  default: () => null, Defs: () => null, Ellipse: () => null, LinearGradient: () => null,
  Rect: () => null, Stop: () => null,
}));
vi.mock('@/components/PaperPlaneIcon', () => ({ PaperPlaneIcon: () => null }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children: ReactNode }) => createElement('span', null, children),
}));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => native.reduceMotion }));
vi.mock('@/platform/haptics', () => ({ playHaptic: vi.fn() }));
vi.mock('@/theme', async () => {
  const { lightColors } = await import('@/theme/tokens');
  return {
    useTheme: () => ({ colors: lightColors, mode: 'light' }),
    useThemedStyles: (styles: (colors: typeof lightColors) => object) => styles(lightColors),
  };
});
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/session/MobileComposerInputRow', () => ({
  ComposerToolbarSpacer: () => null,
  MOBILE_COMPOSER_CONTROL_SIZE: 34,
  MOBILE_COMPOSER_DRAFT_TEXT_STYLE: { fontSize: 16 },
  MOBILE_COMPOSER_INPUT_LINE_HEIGHT: 22,
  VoiceMicWaveCaret: () => createElement('span', null, '|'),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup());
  dismissMobileVoiceOverlay();
  native.layouts.clear();
  native.barScales.length = 0;
  native.reduceMotion = true;
  native.bubbleRenders = native.panelRenders = 0;
  vi.useRealTimers();
});

function mount(component: ReactNode) {
  const element = document.createElement('div');
  const root = createRoot(element);
  cleanups.push(() => act(() => root.unmount()));
  const render = (child: ReactNode) => act(() => root.render(child));
  render(component);
  return {
    render,
    find: (id: string) => element.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`),
    click: (id: string) => act(() => element.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)?.click()),
  };
}

const strings = {
  releaseToSend: 'Release to send',
  releaseToCancel: 'Release to cancel',
  releaseToEdit: 'Release to edit',
  tapToSend: 'Tap send',
  cancel: 'Cancel',
  edit: 'Edit',
  send: 'Send',
  listening: 'Listening',
  preparing: 'Preparing',
  minimize: 'Collapse',
};

describe('MobileVoiceOverlayHost', () => {
  it.each([false, true])('updates the waveform without rendering the transcript and controls for each level (reduce motion: %s)', reduced => {
    native.reduceMotion = reduced;
    const ui = mount(<MobileVoiceOverlayHost />);
    const onAction = vi.fn();
    const values = () => Array.from(ui.find('mobileVoiceOverlay.send')!.querySelectorAll('[data-bar-height]'),
      bar => Number(bar.getAttribute('data-bar-height')));
    const update = (level: number, pending = 'hello') =>
      updateMobileVoiceOverlay('voice', { settled: '', pending, level, phase: 'listening' });
    act(() => {
      presentMobileVoiceOverlay({ sessionId: 'voice', tapMode: true, minimizeSupported: true, strings, onAction });
      update(0.25);
    });
    const counts = () => [native.bubbleRenders, native.panelRenders];
    const initial = counts();
    expect(values()).toHaveLength(25);
    expect(values().at(-1)).toBe(10);
    for (const level of [0.5, 0.75]) act(() => update(level));
    expect(values().slice(-2)).toEqual(reduced ? [22, 22] : [16, 22]);
    expect(counts()).toEqual(initial);
    act(() => update(0.75, 'hello again'));
    expect(ui.find('mobileVoiceOverlay.bubble')?.textContent).toBe('hello again');
    expect(values().slice(-2)).toEqual(reduced ? [22, 22] : [16, 22]);
    ui.click('mobileVoiceOverlay.edit');
    expect(onAction).toHaveBeenCalledExactlyOnceWith('edit');
  });

  it('starts a new wave when recordings change between renders at the same level', () => {
    native.reduceMotion = false;
    const ui = mount(<MobileVoiceOverlayHost />);
    const start = (sessionId: string) => {
      presentMobileVoiceOverlay({ sessionId, tapMode: false, strings, onAction: vi.fn() });
      updateMobileVoiceOverlay(sessionId, { settled: '', pending: '', level: 0.75, phase: 'listening' });
    };
    act(() => start('first'));
    act(() => {
      dismissMobileVoiceOverlay('first');
      start('second');
    });
    const bars = ui.find('mobileVoiceOverlay.send')!.querySelectorAll('[data-bar-height]');
    expect(Number(bars[23].getAttribute('data-bar-height'))).toBeCloseTo(5.44);
    expect(Number(bars[24].getAttribute('data-bar-height'))).toBe(22);
  });

  it('shows the controls immediately and waits for the first transcript before showing a bubble', () => {
    const ui = mount(<MobileVoiceOverlayHost />);
    act(() => {
      presentMobileVoiceOverlay({ sessionId: 'voice', tapMode: false, minimizeSupported: false, strings, onAction: vi.fn() });
    });
    expect(ui.find('mobileVoiceOverlay.panel')).not.toBeNull();
    expect(ui.find('mobileVoiceOverlay.bubble')).toBeNull();
    expect(ui.find('mobileVoiceOverlay.root')?.textContent).not.toContain(strings.preparing);
    act(() => {
      updateMobileVoiceOverlay('voice', { settled: '', pending: '你好', level: 0.2, phase: 'preparing' });
    });
    expect(ui.find('mobileVoiceOverlay.bubble')?.textContent).toBe('你好');
  });

  it.each(['minimize', 'minimizeBackdrop'])('collapses from %s before any words arrive, with an arrow and no visible label', action => {
    const onAction = vi.fn();
    const ui = mount(<MobileVoiceOverlayHost />);
    act(() => {
      presentMobileVoiceOverlay({ sessionId: 'tap', tapMode: true, minimizeSupported: true, strings, onAction });
      updateMobileVoiceOverlay('tap', { settled: '', pending: '', level: 0, phase: 'listening' });
    });
    expect(ui.find('mobileVoiceOverlay.bubble')).toBeNull();
    expect(ui.find('mobileVoiceOverlay.minimize')?.textContent).toBe('');
    expect(ui.find('mobileVoiceOverlay.minimize')?.getAttribute('aria-label')).toBe('Collapse');
    ui.click(`mobileVoiceOverlay.${action}`);
    expect(onAction).toHaveBeenCalledExactlyOnceWith('minimize');
    expect(getMobileVoiceOverlaySnapshot()).toBeNull();
    expect(ui.find('mobileVoiceOverlay.root')).toBeNull();
  });

  function openWithBubble(bubbleHeight: number) {
    const onAction = vi.fn();
    const ui = mount(<MobileVoiceOverlayHost />);
    act(() => {
      presentMobileVoiceOverlay({ sessionId: 'tap', tapMode: true, minimizeSupported: true, strings, onAction });
      updateMobileVoiceOverlay('tap', { settled: '你好', pending: '', level: 0, phase: 'listening' });
    });
    act(() => {
      native.layouts.get('mobileVoiceOverlay.panel')!({ nativeEvent: { layout: { height: 200 } } });
      native.layouts.get('mobileVoiceOverlay.bubble')!({
        nativeEvent: { layout: { x: 16, y: 844 - 200 - 6 - bubbleHeight, width: 358, height: bubbleHeight } },
      });
    });
    const swipe = (gesture: Swipe) => act(() => {
      if (native.pan!.onMoveShouldSetPanResponderCapture(null, { x0: 200, ...gesture })) native.pan!.onPanResponderGrant();
    });
    return { onAction, swipe, ui };
  }

  it.each(['bubble', 'minimizeBackdrop'])('collapses when %s is tapped (the backdrop covers the area beside the bubble)', target => {
    const { onAction, ui } = openWithBubble(60);
    ui.click(`mobileVoiceOverlay.${target}`);
    expect(onAction).toHaveBeenCalledExactlyOnceWith('minimize');
  });

  it.each([
    ['up over the conversation', 60, { dx: 0, dy: -30, y0: 300 }, true],
    ['sideways over the conversation', 60, { dx: 30, dy: 0, y0: 300 }, true],
    ['across a short transcript', 60, { dx: 0, dy: 30, y0: 610 }, true],
    ['down over the buttons', 60, { dx: 4, dy: 30, y0: 700 }, true],
    ['up over the buttons', 60, { dx: 0, dy: -30, y0: 700 }, false],
    ['inside a transcript that scrolls', 240, { dx: 0, dy: 30, x0: 200, y0: 500 }, false],
    ['above a transcript that scrolls', 240, { dx: 0, dy: 30, x0: 200, y0: 300 }, true],
    ['beside a transcript that scrolls', 240, { dx: 0, dy: 30, x0: 6, y0: 500 }, true],
    ['in the gap under a transcript that scrolls', 240, { dx: 0, dy: -30, x0: 200, y0: 640 }, true],
    ['by less than a deliberate swipe', 60, { dx: 0, dy: 12, y0: 300 }, false],
  ] as const)('handles a swipe %s', (_name, bubbleHeight, gesture, collapses) => {
    const { onAction, swipe } = openWithBubble(bubbleHeight);
    swipe(gesture);
    expect(onAction.mock.calls).toEqual(collapses ? [['minimize']] : []);
  });

  it('keeps the transcript mounted when collapsing becomes unavailable while sending', () => {
    const ui = mount(<MobileVoiceOverlayHost />);
    act(() => {
      presentMobileVoiceOverlay({ sessionId: 'tap', tapMode: true, minimizeSupported: true, strings, onAction: vi.fn() });
      updateMobileVoiceOverlay('tap', { settled: '你好', pending: '', level: 0, phase: 'listening' });
    });
    const before = ui.find('mobileVoiceOverlay.bubble');
    ui.click('mobileVoiceOverlay.send');
    expect(ui.find('mobileVoiceOverlay.minimizeBackdrop')).toBeNull();
    expect(before).not.toBeNull();
    expect(ui.find('mobileVoiceOverlay.bubble')).toBe(before);
  });

  it.each([[false, true], [true, false]])('hides collapse when tapMode=%s and capability=%s', (tapMode, minimizeSupported) => {
    const onAction = vi.fn();
    const ui = mount(<MobileVoiceOverlayHost />);
    act(() => {
      presentMobileVoiceOverlay({ sessionId: 'voice', tapMode, minimizeSupported, strings, onAction });
    });
    expect(ui.find('mobileVoiceOverlay.minimize')).toBeNull();
    expect(ui.find('mobileVoiceOverlay.minimizeBackdrop')).toBeNull();
    expect(native.pan!.onMoveShouldSetPanResponderCapture(null, { dx: 0, dy: 60, x0: 200, y0: 300 })).toBe(false);
  });

  it.each([true, false])('keeps recording for hours until the user acts (tapMode=%s)', tapMode => {
    vi.useFakeTimers();
    const onAction = vi.fn();
    const ui = mount(<MobileVoiceOverlayHost />);
    act(() => {
      presentMobileVoiceOverlay({ sessionId: 'long', tapMode, minimizeSupported: tapMode, strings, onAction });
    });
    act(() => vi.advanceTimersByTime(3 * 60 * 60 * 1000));
    expect(onAction).not.toHaveBeenCalled();
    expect(ui.find('mobileVoiceOverlay.root')?.textContent)
      .toContain(tapMode ? strings.tapToSend : strings.releaseToSend);
  });

  it('hides collapse while sending', () => {
    const onAction = vi.fn();
    const ui = mount(<MobileVoiceOverlayHost />);
    act(() => {
      presentMobileVoiceOverlay({ sessionId: 'tap', tapMode: true, minimizeSupported: true, strings, onAction });
    });
    ui.click('mobileVoiceOverlay.send');
    expect(onAction).toHaveBeenCalledExactlyOnceWith('send');
    expect(ui.find('mobileVoiceOverlay.minimize')).toBeNull();
  });
});

it('renders the original draft around the pending transcript and retains time from the recording start', () => {
  vi.useFakeTimers();
  const recording: MinimizedVoiceOverlay = {
    startedAtMs: Date.now() - 14_000, settled: '', pending: '',
    expand: vi.fn(), cancel: vi.fn(), stop: vi.fn(), interrupt: vi.fn(), edit: vi.fn(), send: vi.fn(),
  };
  const ui = mount(<>
    <MinimizedVoiceTranscript recording={recording} draft="" snapshot={null} />
    <MinimizedVoiceToolbar recording={recording} draft="" />
  </>);
  expect(ui.find('minimizedVoice.edit')?.textContent).toBe('|composer.holdToTalk.listeningInComposer');
  expect(ui.find('minimizedVoice.send')?.disabled).toBe(true);
  expect(ui.find('minimizedVoice.stop')?.textContent).toBe('0:14');

  const next = { ...recording, settled: '已定', pending: '待定' };
  ui.render(<>
    <MinimizedVoiceTranscript recording={next} draft="开头结尾"
      snapshot={{ initialDraft: '开头结尾', initialSelection: { start: 2, end: 2 } }} />
    <MinimizedVoiceToolbar recording={next} draft="开头结尾" />
  </>);
  expect(ui.find('minimizedVoice.edit')?.textContent).toBe('开头已定待定|结尾');
  expect(ui.find('minimizedVoice.send')?.disabled).toBe(false);
  act(() => vi.advanceTimersByTime(1400));
  expect(ui.find('minimizedVoice.stop')?.textContent).toBe('0:15');
  for (const action of ['expand', 'cancel', 'stop', 'edit', 'send'] as const) {
    ui.click(`minimizedVoice.${action}`);
    expect(recording[action]).toHaveBeenCalledOnce();
  }
});

it('moves the three recording bars with the live voice level and rests them in silence', () => {
  const recording: MinimizedVoiceOverlay = {
    startedAtMs: Date.now(), settled: '', pending: '',
    expand: vi.fn(), cancel: vi.fn(), stop: vi.fn(), interrupt: vi.fn(), edit: vi.fn(), send: vi.fn(),
  };
  mount(<MinimizedVoiceToolbar recording={recording} draft="" />);
  const scales = () => native.barScales.map(bar => bar.value);
  const resting = scales()[0]!;
  expect(scales()).toEqual([resting, resting, resting]);
  act(() => publishVoiceRecordingLevel(1));
  expect(scales()).toEqual([resting, resting, 1]);
  act(() => publishVoiceRecordingLevel(0.5));
  const [first, second, third] = scales();
  expect(first).toBe(resting);
  expect(second).toBe(1);
  expect(third).toBeGreaterThan(resting);
  expect(third).toBeLessThan(1);
  act(() => { for (let index = 0; index < 3; index += 1) publishVoiceRecordingLevel(0); });
  expect(scales()).toEqual([resting, resting, resting]);
});

it('hides expand for a recording that started inline while keeping cancel, stop and send', () => {
  const recording: MinimizedVoiceOverlay = {
    startedAtMs: Date.now(), settled: '第一句。第二句', pending: '识别中', expandable: false,
    expand: vi.fn(), cancel: vi.fn(), stop: vi.fn(), interrupt: vi.fn(), edit: vi.fn(), send: vi.fn(),
  };
  const ui = mount(<>
    <MinimizedVoiceTranscript recording={recording} draft="" snapshot={null} />
    <MinimizedVoiceToolbar recording={recording} draft="" />
  </>);
  expect(ui.find('minimizedVoice.expand')).toBeNull();
  expect(ui.find('minimizedVoice.edit')?.textContent).toContain('第一句。第二句识别中|');
  expect(ui.find('minimizedVoice.send')?.disabled).toBe(false);
  ui.click('minimizedVoice.cancel');
  expect(recording.cancel).toHaveBeenCalledOnce();
  ui.click('minimizedVoice.send');
  expect(recording.send).toHaveBeenCalledOnce();
  expect(recording.expand).not.toHaveBeenCalled();
});
