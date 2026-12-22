// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MobileVoiceOverlayHost } from '@/session/MobileVoiceOverlayHost';
import {
  chooseMobileVoiceOverlayAction,
  dismissMobileVoiceOverlay,
  presentMobileVoiceOverlay,
  updateMobileVoiceOverlay,
} from '@/session/mobileVoiceOverlayStore';

const announce = vi.hoisted(() => vi.fn());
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
    AccessibilityInfo: { announceForAccessibility: announce },
    ActivityIndicator: view,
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
  ArrowUp: () => null, ChevronDown: () => null, Pencil: () => null, X: () => null,
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 34 }) }));
vi.mock('react-native-svg', () => ({
  default: () => null, Defs: () => null, Ellipse: () => null, LinearGradient: () => null,
  Rect: () => null, Stop: () => null,
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    createElement('span', { 'data-testid': testID }, children),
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

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup());
  dismissMobileVoiceOverlay();
  vi.useRealTimers();
  announce.mockClear();
});

function mount(component: ReactNode) {
  const element = document.createElement('div');
  const root = createRoot(element);
  cleanups.push(() => act(() => root.unmount()));
  act(() => root.render(component));
  return { find: (id: string) => element.querySelector<HTMLElement>(`[data-testid="${id}"]`) };
}

const strings = {
  releaseToSend: 'Release to send',
  releaseToCancel: 'Release to cancel',
  releaseToEdit: 'Release to edit',
  secondsLeft: '{count}s left',
  tapToSend: 'Tap send',
  tapLimitReached: '{count}s limit reached',
  cancel: 'Cancel',
  edit: 'Edit',
  send: 'Send',
  listening: 'Listening',
  preparing: 'Preparing',
  minimize: 'Collapse',
};

const present = (id: string, tapMode: boolean, limitSeconds: number) => act(() => {
  presentMobileVoiceOverlay({ sessionId: id, tapMode, limitSeconds, strings, onAction: vi.fn() });
});

describe('MobileVoiceOverlayHost announcements', () => {
  it('announces listening once the overlay starts listening', () => {
    vi.useFakeTimers();
    mount(<MobileVoiceOverlayHost />);
    present('tap', true, 180);
    expect(announce).not.toHaveBeenCalled();
    act(() => {
      updateMobileVoiceOverlay('tap', { settled: '', pending: '', level: 0.2, phase: 'listening' });
    });
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledWith('Listening');
  });

  it('keeps interim partials, level ticks and hint changes out of the announcement', () => {
    vi.useFakeTimers();
    const ui = mount(<MobileVoiceOverlayHost />);
    present('hold', false, 12);
    act(() => {
      updateMobileVoiceOverlay('hold', { settled: '已定', pending: '', level: 0.3, phase: 'listening' });
    });
    for (const pending of ['待', '待定', '待定文字']) {
      act(() => {
        updateMobileVoiceOverlay('hold', { settled: '已定', pending, level: 0.5, phase: 'listening' });
      });
    }
    act(() => vi.advanceTimersByTime(4000));
    expect(ui.find('mobileVoiceOverlay.text')?.textContent).toBe('已定待定文字');
    expect(ui.find('mobileVoiceOverlay.hint')?.textContent).toBe('8s left');
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledWith('Listening');
  });

  it('announces again for the next recording', () => {
    vi.useFakeTimers();
    mount(<MobileVoiceOverlayHost />);
    present('first', true, 180);
    act(() => {
      updateMobileVoiceOverlay('first', { settled: '', pending: '', level: 0.2, phase: 'listening' });
    });
    expect(announce).toHaveBeenCalledTimes(1);
    act(() => {
      dismissMobileVoiceOverlay();
      presentMobileVoiceOverlay({ sessionId: 'second', tapMode: true, limitSeconds: 180, strings, onAction: vi.fn() });
    });
    expect(announce).toHaveBeenCalledTimes(1);
    act(() => {
      updateMobileVoiceOverlay('second', { settled: '', pending: '', level: 0.2, phase: 'listening' });
    });
    expect(announce).toHaveBeenCalledTimes(2);
    expect(announce).toHaveBeenLastCalledWith('Listening');
  });
});

it('announces a new recording even when the same presentation identifier is reused', () => {
  vi.useFakeTimers();
  mount(<MobileVoiceOverlayHost />);
  const frame = { settled: '', pending: '', level: 0.2, phase: 'listening' as const };
  present('same', true, 180);
  act(() => updateMobileVoiceOverlay('same', frame));
  expect(announce.mock.calls).toEqual([['Listening']]);
  act(() => {
    updateMobileVoiceOverlay('same', { ...frame, phase: 'finishing' });
    dismissMobileVoiceOverlay('same');
    presentMobileVoiceOverlay({ sessionId: 'same', tapMode: true, limitSeconds: 180, strings, onAction: vi.fn() });
    updateMobileVoiceOverlay('same', frame);
  });
  expect(announce.mock.calls).toEqual([['Listening'], ['Listening']]);
});

it('does not mix the announcement state of independently interleaved recordings', () => {
  vi.useFakeTimers();
  mount(<MobileVoiceOverlayHost />);
  const first = {};
  const second = {};
  const frame = { settled: '', pending: '', level: 0.2, phase: 'listening' as const };
  const show = (sessionId: string, recordingKey: object, listening: string) => act(() => {
    dismissMobileVoiceOverlay();
    presentMobileVoiceOverlay({
      sessionId, recordingKey, tapMode: true, limitSeconds: 180,
      strings: { ...strings, listening }, onAction: vi.fn(),
    });
    updateMobileVoiceOverlay(sessionId, frame);
  });

  show('first-presentation', first, 'First');
  show('second-presentation', second, 'Second');
  show('first-resumed', first, 'First');
  expect(announce.mock.calls).toEqual([['First'], ['Second']]);
});

it('never announces a listening-shaped frame after sending has begun to close the overlay', () => {
  vi.useFakeTimers();
  mount(<MobileVoiceOverlayHost />);
  present('closing', true, 180);
  act(() => {
    chooseMobileVoiceOverlayAction('closing', 'send');
    updateMobileVoiceOverlay('closing', { settled: 'final words', pending: '', level: 0, phase: 'listening' });
  });
  expect(announce).not.toHaveBeenCalled();
});

it('uses the current recording deadline even before a delayed overlay timer is delivered', () => {
  vi.useFakeTimers();
  mount(<MobileVoiceOverlayHost />);
  present('delayed-timer', true, 2);
  vi.setSystemTime(Date.now() + 2100);
  act(() => updateMobileVoiceOverlay('delayed-timer', { settled: '', pending: '', level: 0.2, phase: 'listening' }));
  expect(announce).not.toHaveBeenCalled();
});

it('does not revive an observed held recording if the wall clock goes backwards', () => {
  vi.useFakeTimers();
  mount(<MobileVoiceOverlayHost />);
  const recordingKey = {};
  const startedAt = Date.now();
  const show = (sessionId: string) => presentMobileVoiceOverlay({
    sessionId, recordingKey, tapMode: true, limitSeconds: 2, startedAt, strings, onAction: vi.fn(),
  });
  act(() => show('first'));
  act(() => chooseMobileVoiceOverlayAction('first', 'limitReached'));
  vi.setSystemTime(startedAt - 2000);
  act(() => {
    dismissMobileVoiceOverlay('first');
    show('reopened');
    updateMobileVoiceOverlay('reopened', { settled: 'stopped', pending: '', level: 0, phase: 'listening' });
  });
  expect(announce).not.toHaveBeenCalled();
});
