import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WindowGeometry } from '@/platform/windowGeometry';
import { sessionPaneLayout } from '../session/sessionPaneLayout';
import { taskListResizeBounds } from '../session/taskListWidth';

const portrait = (width = 680): WindowGeometry => ({
  width,
  height: 1000,
  regularWidth: true,
  regularHeight: true,
  barEdge: 'none',
  insets: { left: 0, right: 0, top: 28, bottom: 20 },
  regions: [],
  reservedRegionsSupported: true,
});

afterEach(() => vi.unstubAllEnvs());

describe('Android portrait task pane divider', () => {
  it.each([660, 680, 700, 740])('keeps a usable drag range at %s dp without shrinking the right pane below 400 dp', (width) => {
    vi.stubEnv('EXPO_OS', 'android');
    const window = portrait(width);
    const initial = sessionPaneLayout(window);
    expect(initial.persistent).toBe(true);
    expect(initial.sidebarWidth).toBe(width - 400);
    expect(initial.resizeBounds).toEqual({ min: 240, max: width - 400 });
    const resized = sessionPaneLayout(window, 247);
    expect(resized.sidebarWidth).toBe(247);
    expect(resized.detail.width).toBe(width - 247);
    expect(sessionPaneLayout(window, 600).detail.width).toBe(400);
  });

  it('uses the safe width before computing the bounds', () => {
    vi.stubEnv('EXPO_OS', 'android');
    const window = portrait(700);
    window.insets = { ...window.insets, left: 24, right: 16 };
    const resized = sessionPaneLayout(window, 244);
    expect(resized.resizeBounds).toEqual({ min: 240, max: 260 });
    expect(resized.detail).toMatchObject({ x: 268, width: 416 });
  });

  it('retains phone, landscape, iOS and floating-drawer limits', () => {
    vi.stubEnv('EXPO_OS', 'android');
    expect(sessionPaneLayout(portrait(659), 245).persistent).toBe(false);
    expect(sessionPaneLayout({ ...portrait(1000), height: 690 }, 245).sidebarWidth).toBe(300);
    expect(taskListResizeBounds(260)).toEqual({ min: 260, max: 260 });
    expect(taskListResizeBounds(380)).toEqual({ min: 300, max: 380 });
    vi.stubEnv('EXPO_OS', 'ios');
    expect(sessionPaneLayout(portrait(820), 245).sidebarWidth).toBe(300);
  });

  it('never moves the hinge or mounts a drag target over a real vertical fold', () => {
    vi.stubEnv('EXPO_OS', 'android');
    const window = portrait(820);
    window.regions = [{ kind: 'division', x: 330, y: 0, width: 20, height: 1000 }];
    const layout = sessionPaneLayout(window, 245);
    expect(layout).toMatchObject({ persistent: true, sidebarWidth: 330, sidebarGap: 20, resizeBounds: null });
    expect(layout.detail).toMatchObject({ x: 350, width: 470 });
  });
});
