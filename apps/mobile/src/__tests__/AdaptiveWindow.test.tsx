// @vitest-environment jsdom
import { act, createElement, useContext } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AdaptiveWindowProvider } from '@/platform/AdaptiveWindow';
import { Platform } from 'react-native';
import { sessionPaneLayout } from '@/session/sessionPaneLayout';
import { GeometryContext } from '@/platform/AdaptiveWindowContext';
import { floatingTopRow, type WindowGeometry } from '@/platform/windowGeometry';

const fixture = vi.hoisted(() => ({
  size: { width: 700, height: 900 },
  insets: { top: 24, bottom: 24, left: 0, right: 0 },
  emit: null as null | ((event: { nativeEvent: Partial<WindowGeometry> }) => void),
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'android', isPad: false, Version: '26.0' },
  Dimensions: { get: () => ({ width: 1180, height: 820 }) },
  View: ({ children }: any) => createElement('div', {}, children),
  StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
  useWindowDimensions: () => fixture.size,
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => fixture.insets }));
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: (name: string) => ['CindyWindowLayout', 'XdtIosActionSheet'].includes(name) ? { windowLayoutAvailable: true } : null,
  requireNativeViewManager: () => ({ onGeometryChange }: any) => { fixture.emit = onGeometryChange; return null; },
}));

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let latest: WindowGeometry;
function Consumer() { latest = useContext(GeometryContext)!; return null; }
function render() { act(() => root.render(<AdaptiveWindowProvider><Consumer /></AdaptiveWindowProvider>)); }
function emit(snapshot: Partial<WindowGeometry>) { act(() => fixture.emit!({ nativeEvent: snapshot })); }
const fold = { kind: 'division' as const, x: 0, y: 450, width: 700, height: 0 };
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  Object.assign(Platform, { OS: 'android', isPad: false });
  fixture.size = { width: 700, height: 900 };
  fixture.insets = { top: 24, bottom: 24, left: 0, right: 0 };
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllEnvs();
});

it('uses the native back gesture inset only for the current Android window', () => {
  render();
  expect(latest.systemGestureLeft).toBeUndefined();
  emit({ ...fixture.size, systemGestureLeft: 28 });
  expect(latest.systemGestureLeft).toBe(28);
  emit({ ...fixture.size, systemGestureLeft: 0 });
  expect(latest.systemGestureLeft).toBe(0);
  fixture.size = { width: 390, height: 800 };
  render();
  expect(latest.systemGestureLeft).toBeUndefined();
});

it('keeps responsive fallback until a native snapshot arrives and clears the fold when flat', () => {
  render();
  expect(latest).toMatchObject({ regions: [], reservedRegionsSupported: false });
  emit({ ...fixture.size, regions: [fold], reservedRegionsSupported: true });
  expect(latest).toMatchObject({ regions: [fold], insets: fixture.insets, barEdge: 'none' });
  fixture.insets = { top: 0, bottom: 32, left: 24, right: 0 };
  render();
  expect(latest.insets).toEqual(fixture.insets);
  emit({ ...fixture.size, regions: [], reservedRegionsSupported: true });
  expect(latest.regions).toEqual([]);
});

it.each([
  ['android', 659.9, 480, 0],
  ['android', 660, 479.9, 0],
  ['android', 660, 480, 260],
  ['android', 699.9, 650, 299],
  ['android', 700, 650, 300],
  ['android', 700.9, 650, 300],
  ['android', 701.9, 650, 301],
  ['android', 759.9, 650, 359],
  ['ios', 660, 650, 0],
  ['ios', 759.9, 650, 0],
  ['ios', 760, 480, 360],
])('uses the safe %s viewport at %d × %d', (platform, width, height, sidebar) => {
  vi.stubEnv('EXPO_OS', platform);
  Object.assign(Platform, { OS: platform });
  fixture.insets = { left: 17, right: 23, top: 24, bottom: 24 };
  fixture.size = { width: width + 40, height: height + 48 };
  render();
  const layout = sessionPaneLayout(latest, 420);
  expect(layout.sidebarWidth).toBe(sidebar);
  expect(layout.persistent).toBe(sidebar > 0);
  expect(layout.detail.x).toBe(17 + sidebar);
  expect(layout.detail.width).toBeCloseTo(width - sidebar);
  if (sidebar) expect(layout.detail.width).toBeGreaterThanOrEqual(400);
  if (sidebar <= 240) expect(layout.resizeBounds).toBeNull();
  else expect(layout.resizeBounds).toEqual({ min: 240, max: sidebar });
});

it('keeps a separating fold fixed and falls back to ordinary panes on a flat Android screen', () => {
  vi.stubEnv('EXPO_OS', 'android');
  render();
  emit({ ...fixture.size, regions: [{ kind: 'division', x: 340, y: 0, width: 12, height: 900 }] });
  expect(sessionPaneLayout(latest)).toMatchObject({ sidebarWidth: 340, sidebarGap: 12, resizeBounds: null });
  emit({ ...fixture.size, regions: [] });
  expect(sessionPaneLayout(latest)).toMatchObject({ sidebarWidth: 280, sidebarGap: 0, resizeBounds: { min: 240, max: 300 } });
  expect(sessionPaneLayout({ ...latest, regularWidth: false }).persistent).toBe(false);
  fixture.size = { width: 390, height: 800 };
  render();
  expect(sessionPaneLayout(latest).persistent).toBe(false);
});

it('drops stale bounds during window resize and accepts the next local-dp snapshot', () => {
  render();
  emit({ ...fixture.size, regions: [fold], reservedRegionsSupported: true });
  fixture.size = { width: 900, height: 700 };
  render();
  expect(latest).toMatchObject({ ...fixture.size, regions: [] });
  const rotated = { ...fold, x: 450, y: 0, width: 0, height: 700 };
  emit({ ...fixture.size, regions: [rotated], reservedRegionsSupported: true });
  expect(latest.regions).toEqual([rotated]);
});

it.each(['dimensions-first', 'geometry-first'])('keeps the iOS layout snapshot coherent (%s)', (order) => {
  (Platform as any).OS = 'ios';
  render();
  const portrait: WindowGeometry = { width: 669, height: 951,
    insets: { top: 10, left: 0, right: 0, bottom: 0 }, regularWidth: true, regularHeight: true,
    barEdge: 'none', regions: [], reservedRegionsSupported: true };
  emit(portrait);
  const landscape: WindowGeometry = { ...portrait, width: 951, height: 669,
    insets: { top: 0, left: 0, right: 84, bottom: 0 }, barEdge: 'right',
    regions: [{ kind: 'division', x: 455.5, y: 0, width: 40, height: 669 }] };
  if (order === 'dimensions-first') {
    fixture.size = { width: 951, height: 669 };
    render();
    expect(latest).toEqual(portrait);
    expect(sessionPaneLayout(latest).persistent).toBe(false);
    emit(landscape);
  } else {
    emit(landscape);
    expect(latest).toEqual(landscape);
    fixture.size = { width: 951, height: 669 };
    render();
  }
  expect(latest).toEqual(landscape);
  expect(sessionPaneLayout(latest).sidebarWidth).toBe(455.5);
  fixture.insets = { top: 44, bottom: 34, left: 0, right: 0 };
  render();
  expect(latest).toEqual(landscape);
  emit(portrait);
  expect(latest).toEqual(portrait);
});

it('adds window controls only on a resized iPad and clears them on return to full screen', () => {
  Object.assign(Platform, { OS: 'ios', isPad: true });
  render();
  expect(latest.windowControls).toBeDefined();
  const full = { ...latest, windowControls: undefined, width: 1180, height: 820 };
  emit(full);
  expect(latest.windowControls).toBeUndefined();
  emit({ ...full, width: 1180, height: 500 });
  expect(latest.windowControls?.height).toBe(56);
  emit({ ...full, width: 540 });
  expect(latest.windowControls?.width).toBe(126);
  emit(full);
  expect(latest.windowControls).toBeUndefined();
});

it('keeps the leading action clear of expanded iPad controls before and after native reports', () => {
  Object.assign(Platform, { OS: 'ios', isPad: true });
  render();
  const expanded = { kind: 'occlusion' as const, x: 10, y: 10, width: 116, height: 44 };
  const collapsed = { ...expanded, x: 21, y: 21, width: 41, height: 22 };
  for (const regions of [[], [collapsed], [expanded], [collapsed]]) {
    emit({ ...fixture.size, regions, reservedRegionsSupported: true });
    const wide = floatingTopRow(latest, 44);
    expect(wide.left).toBe(134);
    expect(wide.top).toBe(fixture.insets.top);
    const sidebar = floatingTopRow({ ...latest, width: 400 }, 44);
    expect(sidebar.top).toBeGreaterThanOrEqual(expanded.y + expanded.height);
    expect(sidebar.left).toBe(12);
  }
  emit({ ...fixture.size, regions: [{ ...expanded, width: 150, height: 60 }], reservedRegionsSupported: true });
  expect(floatingTopRow(latest, 44).left).toBe(168);
  expect(floatingTopRow({ ...latest, width: 400 }, 44).top).toBe(70);
});
