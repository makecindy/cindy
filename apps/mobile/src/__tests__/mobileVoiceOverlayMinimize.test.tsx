// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VoiceSendPreview } from '@/session/VoiceSendPreview';
import { MobileVoiceOverlayHost } from '@/session/MobileVoiceOverlayHost';
import { MinimizedVoiceToolbar, MinimizedVoiceTranscript } from '@/session/MinimizedVoiceComposer';
import { dismissMobileVoiceOverlay, getMobileVoiceOverlaySnapshot, presentMobileVoiceOverlay, updateMobileVoiceOverlay } from '@/session/mobileVoiceOverlayStore';
import type { MinimizedVoiceOverlay } from '@/session/useMinimizedVoiceOverlay';

vi.mock('react-native', () => {
  const view = ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    createElement('div', { 'data-testid': testID }, children);
  const button = ({ children, onPress, disabled, testID }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    testID?: string;
  }) => createElement('button', { disabled, onClick: onPress, 'data-testid': testID }, children);
  return {
    ActivityIndicator: view,
    Animated: { View: view, Value: class { setValue() {} interpolate() {} } },
    AppState: { addEventListener: () => ({ remove: () => {} }) },
    BackHandler: { addEventListener: () => ({ remove: () => {} }) },
    Pressable: button,
    ScrollView: view,
    StyleSheet: { create: (styles: object) => styles, absoluteFill: {}, hairlineWidth: 0.5 },
    View: view,
    useWindowDimensions: () => ({ width: 390 }),
  };
});
vi.mock('lucide-react-native', () => ({
  Clock3: () => null, ArrowUp: () => null, ChevronDown: () => null, ChevronUp: () => null,
  Mic: () => null, Pencil: () => null, X: () => null,
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 34 }) }));
vi.mock('react-native-svg', () => ({
  default: () => null, Defs: () => null, Ellipse: () => null, LinearGradient: () => null,
  Rect: () => null, Stop: () => null,
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children: ReactNode }) => createElement('span', null, children),
}));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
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
  MOBILE_COMPOSER_DRAFT_TEXT_STYLE: { fontSize: 16 },
  MOBILE_COMPOSER_INPUT_LINE_HEIGHT: 22,
  VoiceMicWaveCaret: () => createElement('span', null, '|'),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup());
  dismissMobileVoiceOverlay();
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

it('only shows a send preview when there are words to display', () => {
  const ui = mount(<VoiceSendPreview text="" />);
  expect(ui.find('voice.pendingSend')).toBeNull();
  ui.render(<VoiceSendPreview text="稍后到达的转写" />);
  expect(ui.find('voice.pendingSend')?.textContent).toBe('稍后到达的转写');
});

describe('MobileVoiceOverlayHost', () => {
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

  it.each(['minimize', 'minimizeBackdrop'])('offers %s while listening without a transcript bubble', action => {
    const onAction = vi.fn();
    const ui = mount(<MobileVoiceOverlayHost />);
    act(() => {
      presentMobileVoiceOverlay({ sessionId: 'tap', tapMode: true, minimizeSupported: true, strings, onAction });
      updateMobileVoiceOverlay('tap', { settled: '', pending: '', level: 0, phase: 'listening' });
    });
    expect(ui.find('mobileVoiceOverlay.bubble')).toBeNull();
    expect(ui.find('mobileVoiceOverlay.minimize')?.textContent).toBe('Collapse');
    ui.click(`mobileVoiceOverlay.${action}`);
    expect(onAction).toHaveBeenCalledExactlyOnceWith('minimize');
    expect(getMobileVoiceOverlaySnapshot()).toBeNull();
    expect(ui.find('mobileVoiceOverlay.root')).toBeNull();
  });

  it.each([[false, true], [true, false]])('hides collapse when tapMode=%s and capability=%s', (tapMode, minimizeSupported) => {
    const onAction = vi.fn();
    const ui = mount(<MobileVoiceOverlayHost />);
    act(() => {
      presentMobileVoiceOverlay({ sessionId: 'voice', tapMode, minimizeSupported, strings, onAction });
    });
    expect(ui.find('mobileVoiceOverlay.minimize')).toBeNull();
    expect(ui.find('mobileVoiceOverlay.minimizeBackdrop')).toBeNull();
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
