// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { withPadWindowControls, type WindowGeometry } from '@/platform/windowGeometry';
import { usePreviewChromeFrame } from '@/session/usePreviewChromeFrame';

const state = vi.hoisted(() => ({ window: {} as WindowGeometry, platform: 'ios' }));
vi.mock('react-native', () => ({ Platform: { get OS() { return state.platform; } } }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({ useAdaptiveWindow: () => state.window }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => state.window.insets }));

it('moves document chrome and content together when Duo rotates into its vertical bar', () => {
  state.platform = 'ios';
  state.window = { width: 662, height: 942, insets: { top: 82, left: 0, right: 0, bottom: 20 },
    regularWidth: true, regularHeight: true, barEdge: 'none', reservedRegionsSupported: true,
    regions: [{ kind: 'occlusion', x: 520, y: 0, width: 142, height: 82 }] };
  const { result, rerender } = renderHook(usePreviewChromeFrame);
  expect(result.current).toMatchObject({ top: 26, right: 150, bottomRight: 12, sharedStatusRow: true,
    documentHeaderHeight: 44, documentContentTop: 82 });
  state.window = { ...state.window, width: 942, height: 662, barEdge: 'right',
    insets: { top: 0, left: 0, right: 60, bottom: 20 }, regions: [] };
  rerender();
  expect(result.current).toMatchObject({ top: 12, right: 72, bottomRight: 72, sharedStatusRow: false,
    documentHeaderHeight: 44, documentContentTop: 60 });
});

describe.each(['ios', 'android'])('ordinary %s document chrome', platform => {
  it('retains the 64pt header below the safe area', () => {
    state.platform = platform;
    state.window = { width: 390, height: 844, insets: { top: 59, left: 0, right: 0, bottom: 34 },
      regularWidth: false, regularHeight: true, barEdge: 'none', reservedRegionsSupported: false, regions: [] };
    const { result } = renderHook(usePreviewChromeFrame);
    expect(result.current).toMatchObject({ top: 59, right: 12, bottomRight: 12, documentHeaderHeight: 64, documentContentTop: 123 });
  });
});

it('clears the window controls horizontally, moving the entire header down in a narrow window', () => {
  state.platform = 'ios';
  const screen = { width: 1180, height: 820 };
  const geometry: WindowGeometry = { width: 663, height: 665, insets: { top: 24, left: 0, right: 0, bottom: 20 },
    regularWidth: true, regularHeight: true, barEdge: 'none', reservedRegionsSupported: false, regions: [] };
  state.window = withPadWindowControls(geometry, screen);
  const { result, rerender } = renderHook(usePreviewChromeFrame);
  expect(result.current).toMatchObject({ top: 24, left: 134, right: 12, documentContentTop: 88 });
  state.window = withPadWindowControls({ ...geometry, width: 375, regularWidth: false }, screen);
  rerender();
  expect(result.current).toMatchObject({ top: 56, left: 12, right: 12, documentContentTop: 120 });
  state.window = withPadWindowControls({ ...geometry, ...screen }, screen);
  rerender();
  expect(result.current).toMatchObject({ top: 24, left: 12, right: 12, documentContentTop: 88 });
});

const folded = (width: number, x: number): WindowGeometry => ({
  width, height: 660, insets: { top: 20, left: 4, right: 10, bottom: 26 },
  regularWidth: width >= 600, regularHeight: true, barEdge: 'none', reservedRegionsSupported: true,
  regions: [{ kind: 'division', x, y: 0, width: 24, height: 660 }],
});

it('fits the Android HTML browser chrome inside the larger pane across resizes', () => {
  state.platform = 'android';
  state.window = folded(760, 697);
  const { result, rerender } = renderHook(() => usePreviewChromeFrame(true));
  expect(result.current).toMatchObject({
    top: 20, bottom: 26, left: 12, right: 12, bottomRight: 12, contentTop: 68,
    fileHtmlPane: { marginLeft: 4, marginRight: 63 },
  });
  state.window = folded(720, 65);
  rerender();
  expect(result.current).toMatchObject({
    left: 12, right: 12, bottomRight: 12, fileHtmlPane: { marginLeft: 89, marginRight: 10 },
  });
  state.window = { ...folded(390, 0), regions: [], regularWidth: false };
  rerender();
  expect(result.current.fileHtmlPane).toBeUndefined();
  expect(result.current).toMatchObject({ left: 16, right: 22, bottomRight: 22 });
});

it('does not push HTML tools into a pane which cannot hold all four browser buttons', () => {
  state.platform = 'android';
  state.window = folded(477, 227);
  const { result, rerender } = renderHook(() => usePreviewChromeFrame(true));
  expect(result.current.fileHtmlPane).toBeUndefined();
  state.window = folded(478, 228);
  rerender();
  expect(result.current.fileHtmlPane).toEqual({ marginLeft: 4, marginRight: 250 });
});

it('keeps normal previews, horizontal folds and iOS on their existing frame', () => {
  state.platform = 'android';
  state.window = folded(760, 697);
  const { result, rerender } = renderHook((html: boolean) => usePreviewChromeFrame(html), { initialProps: false });
  expect(result.current.fileHtmlPane).toBeUndefined();
  state.window = { ...state.window, regions: [{ kind: 'division', x: 0, y: 320, width: 760, height: 24 }] };
  rerender(true);
  expect(result.current.fileHtmlPane).toBeUndefined();
  state.platform = 'ios';
  state.window = folded(760, 697);
  rerender(true);
  expect(result.current.fileHtmlPane).toBeUndefined();
  expect(result.current).toMatchObject({ left: 16, right: 22, bottomRight: 22 });
});
