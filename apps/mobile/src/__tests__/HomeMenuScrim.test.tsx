import { createContext, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Animated } from 'react-native';
import { expect, it, vi } from 'vitest';
import { GeometryContext } from '@/platform/AdaptiveWindowContext';
import type { ReservedRegion, WindowGeometry } from '@/platform/windowGeometry';
import { HomeGlassMenuPanel, HomeMenuScrim } from '@/session/HomeGlassMenuPanel';
import { spacing } from '@/theme/tokens';

const runtime = vi.hoisted(() => ({ os: 'android', backdrop: {} as Record<string, number> }));
vi.mock('react-native', () => {
  const Box = ({ children }: { children?: ReactNode }) => children;
  return {
    Animated: { View: Box, Value: class {} },
    Modal: Box, ScrollView: Box, View: Box,
    Platform: { get OS() { return runtime.os; } },
    StyleSheet: { create: (styles: unknown) => styles },
    Pressable: ({ testID, style, children }: { testID: string; style: object[]; children: ReactNode }) => {
      if (testID === 'backdrop') runtime.backdrop = Object.assign({}, ...style);
      return children;
    },
  };
});
vi.mock('react-native-safe-area-context', () => ({ SafeAreaInsetsContext: createContext(null) }));
vi.mock('expo-glass-effect', () => ({ GlassView: () => null }));
vi.mock('@/session/BlurBackdrop', () => ({ BlurBackdrop: () => null }));
vi.mock('@/session/useLiquidGlassAvailable', () => ({ useLiquidGlassAvailable: () => false }));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: {} }),
  useThemedStyles: (styles: (colors: object) => unknown) => styles({}),
}));

const hinge = (x: number): ReservedRegion => ({ kind: 'division', x, y: 0, width: 24, height: 600 });

function menu(width: number, regions: ReservedRegion[], os = 'android') {
  runtime.os = os;
  runtime.backdrop = {};
  const geometry: WindowGeometry = {
    width, height: 600, insets: { top: 24, bottom: 16, left: 8, right: 12 },
    regularWidth: width >= 600, regularHeight: true, barEdge: 'none', regions, reservedRegionsSupported: true,
  };
  renderToStaticMarkup(
    <GeometryContext.Provider value={geometry}>
      <HomeMenuScrim backdropTestID="backdrop" onClose={vi.fn()} onShow={vi.fn()}
        progress={new Animated.Value(1)} topOffset={80} visible>
        <HomeGlassMenuPanel testID="home.deviceMenu">Devices</HomeGlassMenuPanel>
      </HomeMenuScrim>
    </GeometryContext.Provider>,
  );
  const { paddingLeft, paddingRight, paddingTop } = runtime.backdrop;
  return { left: paddingLeft, right: width - paddingRight, top: paddingTop };
}

it('moves the device menu off a trailing sliver while keeping both margins inside the hinge', () => {
  expect(menu(760, [hinge(700)])).toEqual({ left: 8 + spacing.lg, right: 700 - spacing.lg, top: 80 });
});

it('uses the wider safe pane even if neither fits the full menu, after accounting for cutouts', () => {
  const cutout: ReservedRegion = { kind: 'occlusion', x: 0, y: 0, width: 40, height: 600 };
  expect(menu(490, [hinge(285), cutout])).toEqual({ left: 40 + spacing.lg, right: 285 - spacing.lg, top: 80 });
  expect(menu(490, [hinge(285), { ...cutout, width: 150 }]).left).toBe(309 + spacing.lg);
});

it('retains the trailing pane if it fits the menu or the other pane lacks vertical space', () => {
  expect(menu(1060, [hinge(712)]).left).toBe(736 + spacing.lg);
  expect(menu(760, [hinge(640), { kind: 'occlusion', x: 0, y: 0, width: 640, height: 560 }]).left).toBe(664 + spacing.lg);
});

it('keeps ordinary phones, tabletop folds and iOS placement unchanged', () => {
  expect(menu(390, [])).toEqual({ left: 8 + spacing.lg, right: 378 - spacing.lg, top: 80 });
  expect(menu(760, [{ kind: 'division', x: 0, y: 300, width: 760, height: 24 }]).top).toBe(324);
  expect(menu(760, [hinge(640)], 'ios').left).toBe(664 + spacing.lg);
});
