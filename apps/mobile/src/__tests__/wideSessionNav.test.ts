import { describe, expect, it } from 'vitest';
import { buildWideSessionNavLayout } from '@/session/wideSessionNav';

describe('quick-switch panel sizing', () => {
  it.each([600, 744, 852, 1366])('offers switching at width %i without replacing back', (windowWidth) => {
    for (const platform of ['ios', 'android']) {
      const layout = buildWideSessionNavLayout({ windowWidth, windowHeight: 852, platform });
      expect(layout.enabled).toBe(true);
      expect(layout.drawerWidth).toBeLessThanOrEqual(windowWidth - 96);
      expect(layout.drawerWidth).toBeGreaterThan(0);
      expect(layout.resizeBounds).toEqual({ min: 240, max: 420 });
    }
  });
  it('uses compact defaults on foldable widths and full width on large tablets', () => {
    for (const windowWidth of [600, 744, 800, 900]) {
      expect(buildWideSessionNavLayout({ windowWidth }).drawerWidth).toBe(280);
    }
    expect(buildWideSessionNavLayout({ windowWidth: 1366 }).drawerWidth).toBe(400);
  });
  it('follows the shared width the user dragged, clamped to leave a tappable scrim', () => {
    expect(buildWideSessionNavLayout({ windowWidth: 744, preferredWidth: 520 }).drawerWidth).toBe(420);
    expect(buildWideSessionNavLayout({ windowWidth: 744, preferredWidth: 900 }).drawerWidth).toBe(420);
    expect(buildWideSessionNavLayout({ windowWidth: 744, preferredWidth: 200 }).drawerWidth).toBe(240);
    expect(buildWideSessionNavLayout({ windowWidth: 744, preferredWidth: null }).drawerWidth).toBe(280);
    expect(buildWideSessionNavLayout({ windowWidth: 744, preferredWidth: Number.NaN }).drawerWidth).toBe(280);
  });
  it('keeps the settled drawer clear of a top trailing status area', () => {
    expect(buildWideSessionNavLayout({ windowWidth: 669, trailingReserve: 320, preferredWidth: 420 }).drawerWidth).toBe(349);
    expect(buildWideSessionNavLayout({ windowWidth: 669, trailingReserve: 140 }).resizeBounds).toEqual({ min: 240, max: 420 });
    expect(buildWideSessionNavLayout({ windowWidth: 669, trailingReserve: 140, preferredWidth: 600 }).drawerWidth).toBe(420);
    expect(buildWideSessionNavLayout({ windowWidth: 669, trailingReserve: 40 }).resizeBounds).toEqual({ min: 240, max: 420 });
    expect(buildWideSessionNavLayout({ windowWidth: 669, trailingReserve: 0 }).resizeBounds).toEqual({ min: 240, max: 420 });
  });
  it.each([undefined, Number.NaN, -1, 0, 280, 393, 599])('does not open before a valid layout (%s)', (windowWidth) => {
    const layout = buildWideSessionNavLayout({ windowWidth });
    expect(layout.enabled).toBe(false);
    expect(layout.resizeBounds).toBeNull();
  });
});
