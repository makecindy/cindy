// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GeometryContext } from '@/platform/geometryContext';
import type { WindowGeometry } from '@/platform/windowGeometry';
import { composerGeometry, type ComposerMorphOrigin } from '@/session/composerGeometry';
import {
  __resetComposerGeometryForTest,
  rememberComposerGeometry,
  useComposerDock,
} from '@/session/composerMorph';
import { ComposerMorphSource } from '@/session/ComposerMorphSource.ios';
import { HomeNewTaskButton } from '@/session/HomeNewTaskButton';

const native = vi.hoisted(() => ({
  platform: { OS: 'ios' },
  window: { width: 466, height: 678, scale: 3, fontScale: 1 },
  safe: { top: 54, right: 0, bottom: 34, left: 0 },
  persistent: false,
  onGeometry: null as ((event: { nativeEvent: ComposerMorphOrigin }) => void) | null,
  lastActionDisabled: null as boolean | null,
}));

vi.mock('react-native', () => ({
  Platform: native.platform,
  useWindowDimensions: () => native.window,
  View: ({ children }: { children?: ReactNode }) => children ?? null,
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => native.safe,
}));
vi.mock('expo', () => ({
  requireOptionalNativeModule: () => ({}),
  requireNativeView: () => function NativeMorphSource(props: {
    actionDisabled: boolean;
    onGeometry: (event: { nativeEvent: ComposerMorphOrigin }) => void;
    children?: ReactNode;
  }) {
    native.lastActionDisabled = props.actionDisabled;
    native.onGeometry = props.onGeometry;
    return props.children ?? null;
  },
}));
vi.mock('@/platform/haptics', () => ({ playHaptic: vi.fn() }));
vi.mock('lucide-react-native', () => ({ SquarePen: () => null }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/theme', () => ({
  iconSize: { xxl: 24 },
  iconStroke: { regular: 2 },
  useTheme: () => ({ colors: { textPrimary: '#000', ctaText: '#fff' } }),
}));
vi.mock('@/session/HomeHeaderGlassButton', () => ({
  HomeHeaderGlassButton: ({ children }: { children?: ReactNode }) => children ?? null,
}));
vi.mock('@/session/useLiquidGlassAvailable', () => ({ useLiquidGlassAvailable: () => true }));
vi.mock('@/session/ResidentHomeList', () => ({
  useSessionPaneLayout: () => ({ persistent: native.persistent }),
}));
vi.mock('@/session/ComposerMorphSource', async () => {
  const ios = await import('@/session/ComposerMorphSource.ios');
  return { ComposerMorphSource: ios.ComposerMorphSource };
});

let dockResult: ReturnType<typeof useComposerDock>;
let root: Root;
let container: HTMLDivElement;

function DockHarness({ adaptive }: { adaptive?: WindowGeometry | null }) {
  return (
    <GeometryContext.Provider value={adaptive ?? null}>
      <DockProbe />
    </GeometryContext.Provider>
  );
}
function DockProbe() {
  dockResult = useComposerDock();
  return null;
}

function duoGeometry(width: number, height: number, bottom: number): WindowGeometry {
  return {
    width,
    height,
    insets: { top: 48, right: 0, bottom, left: 0 },
    regularWidth: width >= 600,
    regularHeight: height >= 600,
    barEdge: width > height ? 'right' : 'none',
    regions: [],
    reservedRegionsSupported: true,
  };
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  native.platform.OS = 'ios';
  native.window = { width: 466, height: 678, scale: 3, fontScale: 1 };
  native.safe = { top: 54, right: 0, bottom: 34, left: 0 };
  native.persistent = false;
  native.onGeometry = null;
  native.lastActionDisabled = null;
  __resetComposerGeometryForTest();
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('composerMorph and HomeNewTaskButton geometry guardrails', () => {
  it('ignores poisoned mid-rotation geometry without clobbering a previously valid origin', () => {
    const valid: ComposerMorphOrigin = {
      id: 'portrait',
      x: 598,
      y: 868,
      width: 55,
      height: 55,
      windowWidth: 669,
      windowHeight: 951,
    };
    const poisoned: ComposerMorphOrigin = {
      id: 'rotated',
      x: 598,
      y: 606,
      width: 55,
      height: 55,
      windowWidth: 669,
      windowHeight: 951,
    };
    rememberComposerGeometry(valid);
    rememberComposerGeometry(poisoned);
    act(() => root.render(<DockHarness adaptive={duoGeometry(669, 951, 20)} />));
    expect(dockResult.restingBottom).toBe(28);
    expect(dockResult.pillHeight).toBe(55);
  });

  it('prefers AdaptiveWindow geometry over stale useWindowDimensions and safe-area hooks', () => {
    const outerOrigin: ComposerMorphOrigin = {
      id: 'outer',
      x: 395,
      y: 581,
      width: 55,
      height: 55,
      windowWidth: 466,
      windowHeight: 678,
    };
    rememberComposerGeometry(outerOrigin);
    act(() => root.render(<DockHarness adaptive={duoGeometry(669, 951, 20)} />));
    expect(dockResult.restingBottom).toBe(20 + composerGeometry.restingGap);
    expect(dockResult.pillHeight).toBe(composerGeometry.pillHeight);
  });

  it('does not record native morph geometry when reportGeometry is false', () => {
    const origin: ComposerMorphOrigin = {
      id: 'source',
      x: 598,
      y: 864,
      width: 55,
      height: 59,
      windowWidth: 669,
      windowHeight: 951,
    };
    act(() => {
      root.render(
        <ComposerMorphSource disabled={false} reportGeometry={false} onAction={() => {}}>
          <div />
        </ComposerMorphSource>,
      );
    });
    act(() => native.onGeometry?.({ nativeEvent: origin }));
    act(() => root.render(<DockHarness adaptive={duoGeometry(669, 951, 20)} />));
    expect(dockResult.pillHeight).toBe(composerGeometry.pillHeight);

    act(() => {
      root.render(
        <ComposerMorphSource disabled={false} reportGeometry onAction={() => {}}>
          <div />
        </ComposerMorphSource>,
      );
    });
    act(() => native.onGeometry?.({ nativeEvent: origin }));
    act(() => root.render(<DockHarness adaptive={duoGeometry(669, 951, 20)} />));
    expect(dockResult.pillHeight).toBe(59);
    expect(dockResult.restingBottom).toBe(28);
  });

  it('only reports HomeNewTaskButton geometry when morph is enabled outside persistent split panes', () => {
    const sampleOrigin: ComposerMorphOrigin = {
      id: 'home-fab',
      x: 598,
      y: 864,
      width: 55,
      height: 59,
      windowWidth: 669,
      windowHeight: 951,
    };

    act(() => root.render(<HomeNewTaskButton bottomInset={0} onPress={() => {}} />));
    act(() => native.onGeometry?.({ nativeEvent: sampleOrigin }));
    act(() => root.render(<DockHarness adaptive={duoGeometry(669, 951, 20)} />));
    expect(dockResult.pillHeight).toBe(composerGeometry.pillHeight);

    native.persistent = true;
    act(() => root.render(<HomeNewTaskButton bottomInset={20} morph onPress={() => {}} />));
    expect(native.lastActionDisabled).toBe(true);
    act(() => native.onGeometry?.({ nativeEvent: sampleOrigin }));
    act(() => root.render(<DockHarness adaptive={duoGeometry(669, 951, 20)} />));
    expect(dockResult.pillHeight).toBe(composerGeometry.pillHeight);

    native.persistent = false;
    act(() => root.render(<HomeNewTaskButton bottomInset={20} morph onPress={() => {}} />));
    expect(native.lastActionDisabled).toBe(false);
    act(() => native.onGeometry?.({ nativeEvent: sampleOrigin }));
    act(() => root.render(<DockHarness adaptive={duoGeometry(669, 951, 20)} />));
    expect(dockResult.pillHeight).toBe(59);
  });
});
