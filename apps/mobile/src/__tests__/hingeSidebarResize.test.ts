import { describe, expect, it } from 'vitest';
import { sessionPaneLayout } from '@/session/sessionPaneLayout';
import type { WindowGeometry } from '@/platform/windowGeometry';

function geometry(patch: Partial<WindowGeometry> = {}): WindowGeometry {
  return {
    width: 900,
    height: 700,
    insets: { top: 0, left: 0, right: 0, bottom: 0 },
    regularWidth: true,
    regularHeight: true,
    barEdge: 'none',
    regions: [],
    reservedRegionsSupported: true,
    ...patch,
  };
}

function verticalHinge(x: number, thickness: number, height = 700) {
  return { kind: 'division' as const, x, y: 0, width: thickness, height };
}

function handleLeft(layout: ReturnType<typeof sessionPaneLayout>) {
  return layout.detail.x - layout.sidebarGap;
}

describe('hinge-safe landscape sidebar resize', () => {
  it('keeps a continuous wide screen adjustable and does not lower the 760dp split', () => {
    const tablet = sessionPaneLayout(geometry({ width: 1024, height: 768 }));
    expect(tablet.persistent).toBe(true);
    expect(tablet.resizeBounds).toEqual({ min: 300, max: 420 });
    expect(tablet.sidebarWidth).toBe(400);
    expect(tablet.sidebarGap).toBe(0);

    const wide = sessionPaneLayout(geometry({
      width: 900, height: 700, insets: { top: 0, left: 0, right: 60, bottom: 20 },
    }), 360);
    expect(wide.sidebarWidth).toBe(360);
    expect(wide.detail.width).toBeGreaterThanOrEqual(400);
    expect(wide.resizeBounds).toEqual({ min: 300, max: 420 });

    expect(sessionPaneLayout(geometry({ width: 760, height: 480 })).persistent).toBe(true);
    expect(sessionPaneLayout(geometry({ width: 759, height: 480 })).persistent).toBe(false);
    expect(sessionPaneLayout(geometry({ width: 760, height: 479 })).persistent).toBe(false);
    expect(sessionPaneLayout(geometry({ width: 700, height: 600 })).persistent).toBe(false);
    expect(sessionPaneLayout(geometry({ width: 660, height: 600 })).persistent).toBe(false);
  });

  it('resizes a vertical division only on the list side of the hinge', () => {
    const folded = geometry({ regions: [verticalHinge(360, 32)] });
    const rested = sessionPaneLayout(folded);
    expect(rested.persistent).toBe(true);
    expect(rested.resizeBounds).toEqual({ min: 300, max: 360 });
    expect(rested.sidebarWidth).toBe(360);
    expect(rested.detail.x).toBe(392);
    expect(rested.sidebarGap).toBe(32);
    expect(handleLeft(rested)).toBe(360);

    const narrowed = sessionPaneLayout(folded, 240);
    expect(narrowed.sidebarWidth).toBe(300);
    expect(narrowed.detail.x).toBe(392);
    expect(narrowed.detail.width).toBe(rested.detail.width);
    expect(narrowed.sidebarGap).toBe(92);
    expect(handleLeft(narrowed)).toBe(300);

    const widened = sessionPaneLayout(folded, 900);
    expect(widened.sidebarWidth).toBe(360);
    expect(widened.detail.x).toBe(392);
  });

  it('keeps a wide left pane parked on the hinge until the user narrows it', () => {
    const folded = geometry({ width: 1200, height: 800, regions: [verticalHinge(500, 20, 800)] });
    const rested = sessionPaneLayout(folded);
    expect(rested.resizeBounds).toEqual({ min: 300, max: 500 });
    expect(rested.sidebarWidth).toBe(500);
    expect(rested.detail.x).toBe(520);
    const narrowed = sessionPaneLayout(folded, 420);
    expect(narrowed.sidebarWidth).toBe(420);
    expect(narrowed.detail.x).toBe(520);
    expect(handleLeft(narrowed)).toBe(420);
  });

  it('locks a vertical division when the drag cannot be proved safe', () => {
    const hinge = [verticalHinge(360, 32)];
    const untrusted = sessionPaneLayout(geometry({ regions: hinge, reservedRegionsSupported: false }), 320);
    expect(untrusted.resizeBounds).toBeNull();
    expect(untrusted.sidebarWidth).toBe(360);
    expect(untrusted.detail.x).toBe(392);

    const noSlack = sessionPaneLayout(geometry({ regions: [verticalHinge(300, 20)] }), 240);
    expect(noSlack.persistent).toBe(true);
    expect(noSlack.resizeBounds).toBeNull();
    expect(noSlack.sidebarWidth).toBe(300);

    const narrowList = sessionPaneLayout(geometry({ regions: [verticalHinge(280, 20)] }), 240);
    expect(narrowList.persistent).toBe(true);
    expect(narrowList.resizeBounds).toBeNull();
    expect(narrowList.sidebarWidth).toBe(280);

    const outside = sessionPaneLayout(geometry({ regions: [verticalHinge(950, 20)] }));
    expect(outside.persistent).toBe(true);
    expect(outside.resizeBounds).toEqual({ min: 300, max: 420 });
    expect(outside.sidebarWidth).toBe(400);
    expect(outside.sidebarGap).toBe(0);
  });

  it('holds the fold thresholds and does not round past a fractional hinge', () => {
    const atList = sessionPaneLayout(geometry({ regions: [verticalHinge(240, 16)] }));
    expect(atList.persistent).toBe(true);
    expect(atList.resizeBounds).toBeNull();
    expect(atList.sidebarWidth).toBe(240);

    expect(sessionPaneLayout(geometry({ regions: [verticalHinge(239, 16)] })).persistent).toBe(false);

    const justMovable = sessionPaneLayout(geometry({ regions: [verticalHinge(301, 20)] }));
    expect(justMovable.resizeBounds).toEqual({ min: 300, max: 301 });
    expect(justMovable.sidebarWidth).toBe(301);
    expect(sessionPaneLayout(geometry({ regions: [verticalHinge(301, 20)] }), 200).sidebarWidth).toBe(300);

    const shortDetail = sessionPaneLayout(geometry({ width: 734, regions: [verticalHinge(400, 16)] }));
    expect(shortDetail.persistent).toBe(false);
    const enoughDetail = sessionPaneLayout(geometry({ width: 736, regions: [verticalHinge(400, 16)] }));
    expect(enoughDetail.persistent).toBe(true);
    expect(enoughDetail.resizeBounds).toEqual({ min: 300, max: 400 });
    expect(enoughDetail.detail.x).toBe(416);

    const fractional = sessionPaneLayout(geometry({ regions: [verticalHinge(360.6, 0)] }), 360.6);
    expect(fractional.resizeBounds).toEqual({ min: 300, max: 360 });
    expect(fractional.sidebarWidth).toBe(360);
    expect(fractional.sidebarWidth).toBeLessThanOrEqual(360.6);
    expect(fractional.detail.x).toBeGreaterThanOrEqual(360.6);
    expect(handleLeft(fractional)).toBeLessThanOrEqual(360.6);
  });

  it('reclamps one preference across half-open, flat and closed postures', () => {
    const preferred = 380;
    const half = sessionPaneLayout(geometry({ regions: [verticalHinge(360, 24)] }), preferred);
    const flat = sessionPaneLayout(geometry(), preferred);
    const closed = sessionPaneLayout(geometry({
      width: 390, height: 800, regularWidth: false, regions: [],
    }), preferred);
    expect(half.resizeBounds).toEqual({ min: 300, max: 360 });
    expect(half.sidebarWidth).toBe(360);
    expect(half.detail.x).toBe(384);
    expect(flat.persistent).toBe(true);
    expect(flat.sidebarWidth).toBe(380);
    expect(flat.resizeBounds).toEqual({ min: 300, max: 420 });
    expect(closed.persistent).toBe(false);
    expect(closed.sidebarWidth).toBe(0);
    expect(closed.resizeBounds).toBeNull();
  });

  it('leaves a horizontal hinge and a narrow split window locked', () => {
    const tabletop = sessionPaneLayout(geometry({
      regions: [{ kind: 'division', x: 0, y: 300, width: 900, height: 30 }],
    }), 360);
    expect(tabletop.persistent).toBe(false);
    expect(tabletop.resizeBounds).toBeNull();
    expect(tabletop.sidebarWidth).toBe(0);

    const split = sessionPaneLayout(geometry({
      width: 430,
      height: 800,
      regularWidth: false,
      insets: { top: 0, left: 0, right: 24, bottom: 20 },
    }), 400);
    expect(split.persistent).toBe(false);
    expect(split.sidebarWidth).toBe(0);
    expect(split.resizeBounds).toBeNull();
  });
});
