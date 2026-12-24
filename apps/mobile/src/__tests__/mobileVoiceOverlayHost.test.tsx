// @vitest-environment jsdom
import { act, createElement, Profiler, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MobileVoiceOverlayHost } from '@/session/MobileVoiceOverlayHost';
import { dismissMobileVoiceOverlay, presentMobileVoiceOverlay, updateMobileVoiceOverlay } from '@/session/mobileVoiceOverlayStore';

const svgRenders = vi.hoisted(() => ({ count: 0 }));

vi.mock('react-native', () => {
  const view = ({ children, style, testID }: {
    children?: ReactNode;
    style?: { height?: number } | ({ height?: number } | null)[] | null;
    testID?: string;
  }) => {
    const entries = Array.isArray(style) ? style : [style];
    let height: number | undefined;
    for (const entry of entries) {
      if (entry && typeof entry.height === 'number') height = entry.height;
    }
    const props: Record<string, unknown> = { 'data-testid': testID };
    if (height !== undefined) props['data-height'] = String(height);
    return createElement('div', props, children);
  };
  const button = ({ children, onPress, disabled, testID }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    testID?: string;
  }) => createElement('button', { disabled, onClick: onPress, 'data-testid': testID }, children);
  return {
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
vi.mock('react-native-svg', () => {
  const Svg = ({ children, height }: { children?: ReactNode; height?: number | string }) => {
    svgRenders.count += 1;
    return createElement('div', { 'data-svg-height': String(height) }, children);
  };
  return {
    default: Svg, Defs: () => null, Ellipse: () => null, LinearGradient: () => null,
    Rect: () => null, Stop: () => null,
  };
});
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children: ReactNode }) => createElement('span', null, children),
}));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => false }));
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
  svgRenders.count = 0;
});

function mountHost() {
  let commits = 0;
  const element = document.createElement('div');
  const root = createRoot(element);
  cleanups.push(() => act(() => root.unmount()));
  act(() => root.render(
    <Profiler id="mobileVoiceOverlayHost" onRender={() => { commits += 1; }}>
      <MobileVoiceOverlayHost />
    </Profiler>,
  ));
  return {
    commits: () => commits,
    find: (id: string) => element.querySelector<HTMLElement>(`[data-testid="${id}"]`),
    queryAll: (selector: string) => Array.from(element.querySelectorAll<HTMLElement>(selector)),
  };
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

function presentTapSession(): void {
  presentMobileVoiceOverlay({
    sessionId: 'tap',
    tapMode: true,
    minimizeSupported: true,
    limitSeconds: 180,
    strings,
    onAction: () => {},
  });
  updateMobileVoiceOverlay('tap', { settled: '', pending: '', level: 0, phase: 'listening' });
}

describe('MobileVoiceOverlayHost', () => {
  it('commits the waveform once per level tick', async () => {
    const ui = mountHost();
    act(() => presentTapSession());
    const commitsBefore = ui.commits();
    await act(async () => {
      updateMobileVoiceOverlay('tap', { settled: '', pending: '', level: 0.4, phase: 'listening' });
    });
    expect(ui.commits() - commitsBefore).toBe(1);
  });

  it('shows the newest level in the last waveform bar after a tick', async () => {
    const ui = mountHost();
    act(() => presentTapSession());
    await act(async () => {
      updateMobileVoiceOverlay('tap', { settled: '', pending: '', level: 0.4, phase: 'listening' });
    });
    const heights = ui.queryAll('[data-testid="mobileVoiceOverlay.send"] [data-height]');
    const lastBar = heights[heights.length - 1];
    expect(lastBar).toBeDefined();
    expect(Number(lastBar?.dataset.height)).toBe(4 + 24 * Math.max(0.06, Math.min(1, 0.4)));
  });

  it('keeps the fade and arc SVG subtrees from re-rendering on a level tick', async () => {
    const ui = mountHost();
    act(() => presentTapSession());
    const rendersBefore = svgRenders.count;
    await act(async () => {
      updateMobileVoiceOverlay('tap', { settled: '', pending: '', level: 0.4, phase: 'listening' });
    });
    expect(svgRenders.count).toBe(rendersBefore);
  });

  it('samples the level already present when the surface first mounts', () => {
    const ui = mountHost();
    act(() => {
      presentMobileVoiceOverlay({
        sessionId: 'tap',
        tapMode: true,
        minimizeSupported: true,
        limitSeconds: 180,
        strings,
        onAction: () => {},
      });
      updateMobileVoiceOverlay('tap', { settled: '', pending: '', level: 1, phase: 'listening' });
    });
    const heights = ui.queryAll('[data-testid="mobileVoiceOverlay.send"] [data-height]');
    const lastBar = heights[heights.length - 1];
    expect(lastBar).toBeDefined();
    expect(Number(lastBar?.dataset.height)).toBe(4 + 24);
  });

  it('resets the waveform when a new session replaces the previous one', async () => {
    const ui = mountHost();
    act(() => presentTapSession());
    await act(async () => {
      updateMobileVoiceOverlay('tap', { settled: '', pending: '', level: 0.4, phase: 'listening' });
    });
    const lastBarHeight = () => {
      const heights = ui.queryAll('[data-testid="mobileVoiceOverlay.send"] [data-height]');
      return Number(heights[heights.length - 1]?.dataset.height);
    };
    expect(lastBarHeight()).toBe(4 + 24 * 0.4);
    act(() => {
      dismissMobileVoiceOverlay();
      presentMobileVoiceOverlay({
        sessionId: 'next',
        tapMode: true,
        minimizeSupported: true,
        limitSeconds: 180,
        strings,
        onAction: () => {},
      });
      updateMobileVoiceOverlay('next', { settled: '', pending: '', level: 0, phase: 'listening' });
    });
    expect(lastBarHeight()).toBe(4 + 24 * 0.06);
  });
});
