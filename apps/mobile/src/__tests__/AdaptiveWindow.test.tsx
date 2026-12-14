// @vitest-environment jsdom
import { act, createElement, useContext, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AdaptiveWindowProvider } from '@/platform/AdaptiveWindow';
import { Platform, StyleSheet } from 'react-native';
import { ModalContentArea } from '@/platform/ModalContentArea';
import { sessionPaneLayout } from '@/session/sessionPaneLayout';
import { GeometryContext } from '@/platform/AdaptiveWindowContext';
import type { WindowGeometry } from '@/platform/windowGeometry';

const fixture = vi.hoisted(() => ({
  size: { width: 700, height: 900 },
  insets: { top: 24, bottom: 24, left: 0, right: 0 },
  dialogLayout: undefined as undefined | ((event: { nativeEvent: { layout: { width: number; height: number } } }) => void),
  emit: null as null | ((event: { nativeEvent: Partial<WindowGeometry> }) => void),
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'android', isPad: false, Version: '26.0' },
  Dimensions: { get: () => ({ width: 1180, height: 820 }) },
  View: ({ children, style, onLayout, pointerEvents }: {
    children?: ReactNode; style?: React.CSSProperties; onLayout?: typeof fixture.dialogLayout; pointerEvents?: string;
  }) => {
    if (onLayout && pointerEvents === 'none' && style === StyleSheet.absoluteFill) fixture.dialogLayout = onLayout;
    return <div style={style}>{children}</div>;
  },
  ScrollView: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
  useWindowDimensions: () => fixture.size,
}));
vi.mock('@/session/useMobileKeyboardState', () => ({ useMobileKeyboardState: (enabled: boolean) => ({ height: enabled ? 300 : 0 }) }));
vi.mock('@/theme', () => ({ spacing: { lg: 16 } }));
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
  fixture.dialogLayout = undefined;
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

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
  expect(latest.windowControls?.width).toBe(72);
  emit(full);
  expect(latest.windowControls).toBeUndefined();
});

function renderModal(width: number, height: number) {
  fixture.size = { width, height };
  act(() => root.render(<AdaptiveWindowProvider><ModalContentArea><input /></ModalContentArea></AdaptiveWindowProvider>));
}

function resizeDialog(width: number, height: number) {
  act(() => fixture.dialogLayout?.({ nativeEvent: { layout: { width, height } } }));
}

function modalBounds() {
  const style = host.querySelector('section')!.parentElement!.style;
  const top = parseFloat(style.top);
  return { top, bottom: top + parseFloat(style.height) };
}

it('keeps an Android tablet rename dialog inside the IME-resized modal without subtracting twice', () => {
  renderModal(1024, 760);
  const input = host.querySelector('input')!;
  input.value = 'draft';
  const full = modalBounds();
  expect(full.bottom).toBeGreaterThan(400);
  resizeDialog(1024, 760);
  expect(modalBounds()).toEqual(full);
  resizeDialog(1024, 400);
  resizeDialog(1024, 400);
  resizeDialog(1024, 0);
  const resized = modalBounds();
  expect(resized.bottom).toBeLessThanOrEqual(400);
  expect(resized.bottom).toBeGreaterThan(resized.top);
  renderModal(1024, 400);
  expect(modalBounds().bottom).toBeGreaterThan(320);
  renderModal(1024, 760);
  resizeDialog(1024, 760);
  expect(modalBounds()).toEqual(full);
  expect(host.querySelector('input')).toBe(input);
  expect(input.value).toBe('draft');
});

it('moves a tablet modal above a covered horizontal hinge and ignores the old width on rotation', () => {
  renderModal(700, 900);
  emit({ ...fixture.size, regions: [fold], reservedRegionsSupported: true });
  expect(modalBounds().top).toBeGreaterThan(450);
  resizeDialog(700, 430);
  expect(modalBounds().bottom).toBeLessThanOrEqual(430);
  renderModal(900, 700);
  expect(modalBounds().bottom).toBeGreaterThan(430);
  resizeDialog(900, 380);
  expect(modalBounds().bottom).toBeLessThanOrEqual(380);
});

it('preserves compact Android and iOS keyboard handling for modal content', () => {
  renderModal(390, 844);
  expect(modalBounds().bottom).toBe(820);
  expect(fixture.dialogLayout).toBeUndefined();
  Object.assign(Platform, { OS: 'ios', isPad: true });
  renderModal(1024, 760);
  expect(modalBounds().bottom).toBeLessThanOrEqual(460);
  expect(fixture.dialogLayout).toBeUndefined();
});
