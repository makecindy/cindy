// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MobileVoiceOverlayHost } from '@/session/MobileVoiceOverlayHost';
import {
  dismissMobileVoiceOverlay,
  presentMobileVoiceOverlay,
  updateMobileVoiceOverlay,
} from '@/session/mobileVoiceOverlayStore';

const dimensions = vi.hoisted(() => ({ width: 800, height: 390 }));

function flattenStyle(style: unknown): Record<string, unknown> {
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.map(flattenStyle));
  }
  if (style && typeof style === 'object') {
    return style as Record<string, unknown>;
  }
  return {};
}

vi.mock('react-native', () => {
  const view = ({ children, style, testID }: { children?: ReactNode; style?: unknown; testID?: string }) =>
    createElement('div', {
      'data-style': JSON.stringify(flattenStyle(style)),
      'data-testid': testID,
    }, children);
  return {
    ActivityIndicator: view,
    AppState: { addEventListener: () => ({ remove: () => {} }) },
    BackHandler: { addEventListener: () => ({ remove: () => {} }) },
    PanResponder: { create: () => ({ panHandlers: {} }) },
    Pressable: view,
    ScrollView: view,
    StyleSheet: { create: (styles: object) => styles, absoluteFill: {}, hairlineWidth: 0.5 },
    View: view,
    useWindowDimensions: () => dimensions,
  };
});
vi.mock('lucide-react-native', () => ({
  ArrowUp: () => null, ChevronDown: () => null, Pencil: () => null, X: () => null,
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 21 }) }));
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

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup());
  dismissMobileVoiceOverlay();
});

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
};

describe('MobileVoiceOverlayHost layout', () => {
  it('centers the transcript bubble on wide screens instead of pinning it to the left edge', () => {
    const element = document.createElement('div');
    const root = createRoot(element);
    cleanups.push(() => act(() => root.unmount()));
    act(() => { root.render(<MobileVoiceOverlayHost />); });
    act(() => {
      presentMobileVoiceOverlay({ sessionId: 'wide', tapMode: true, minimizeSupported: false, strings, onAction: vi.fn() });
      updateMobileVoiceOverlay('wide', { settled: '一段转写', pending: '', level: 0, phase: 'listening' });
    });
    const bubble = element.querySelector('[data-testid="mobileVoiceOverlay.bubble"]');
    expect(bubble).not.toBeNull();
    const style = JSON.parse(bubble!.getAttribute('data-style')!) as {
      alignSelf?: string;
      width?: number;
      maxWidth?: number;
      marginHorizontal?: number;
    };
    expect(style.maxWidth).toBe(640);
    expect(style.alignSelf).toBe('center');
    expect(style.width).toBe(640);
  });
});
