import { describe, expect, it } from 'vitest';
import { keyboardControlRegion, controlRegion, floatingTopRow, sharedStatusRowDrawerTop, sharedStatusRowTrailingReserve, windowDivision, type WindowGeometry } from '@/platform/windowGeometry';
import { sessionNavigationTitleMaxWidth } from '@/platform/chrome/navigationTitleWidth';
import { navigationChrome } from '@/theme/tokens';
import { foldDesktopLayout } from '@/remote-desktop/foldDesktopLayout';
import { sessionPaneLayout } from '@/session/sessionPaneLayout';

const window = (patch: Partial<WindowGeometry> = {}): WindowGeometry => ({
  width: 900, height: 700, insets: { top: 0, left: 0, right: 60, bottom: 20 },
  regularWidth: true, regularHeight: true, barEdge: 'right', regions: [], reservedRegionsSupported: true, ...patch,
});
describe('adaptive window regions', () => {
  it('splits at zero-thickness Android folds without inventing a hinge gap', () => {
    const g = window({ width: 700, height: 900, insets: { top: 24, bottom: 24, left: 0, right: 0 },
      regions: [{ kind: 'division', x: 340, y: 0, width: 0, height: 900 }] });
    const panes = sessionPaneLayout(g);
    expect(panes.persistent).toBe(true);
    expect(panes.sidebarWidth).toBe(340);
    expect(panes.sidebarGap).toBe(0);
    expect(panes.detail).toEqual({ x: 340, y: 24, width: 360, height: 852 });
    const tabletop = { ...g, regions: [{ kind: 'division' as const, x: 0, y: 450, width: 700, height: 0 }] };
    expect(foldDesktopLayout(tabletop, 0, 240, false)?.media).toEqual({ x: 0, y: 24, width: 700, height: 426 });
    expect(controlRegion(tabletop)).toEqual({ x: 0, y: 450, width: 700, height: 426 });
  });
  it('rejects empty points, negative dimensions and folds that do not cross the window', () => {
    for (const region of [
      { x: 300, y: 300, width: 0, height: 0 },
      { x: 300, y: 0, width: -1, height: 700 },
      { x: 0, y: 300, width: 900, height: -1 },
      { x: 300, y: 800, width: 0, height: 700 },
      { x: 1000, y: 300, width: 900, height: 0 },
    ]) expect(windowDivision(window({ regions: [{ ...region, kind: 'division' }] }))).toBeNull();
  });
  it('reserves independent safe edges and room for both navigation and content', () => {
    const p = sessionPaneLayout(window());
    expect(p.persistent).toBe(true);
    expect(p.detail.x).toBe(p.sidebarWidth);
    expect(p.detail.x + p.detail.width).toBe(840);
  });
  it('clamps manual column widths and reserves at least 400pt for the conversation', () => {
    for (const [requested, expected] of [[100, 300], [360, 360], [900, 420]]) {
      const p = sessionPaneLayout(window(), requested);
      expect(p.sidebarWidth).toBe(expected);
      expect(p.detail.x + p.detail.width).toBe(840);
      expect(p.detail.width).toBeGreaterThanOrEqual(400);
    }
    expect(sessionPaneLayout(window({ width: 820 }), 420).sidebarWidth).toBe(360);
    expect(sessionPaneLayout(window({ width: 430 }), 420).sidebarWidth).toBe(0);
  });
  it('keeps an actual reserved fold fixed even with a manual width', () => {
    const p = sessionPaneLayout(window({ regions: [{ kind: 'division', x: 360, y: 0, width: 32, height: 700 }] }), 240);
    expect(p.sidebarWidth).toBe(360);
    expect(p.detail.x).toBe(392);
    expect(p.resizeBounds).toBeNull();
  });
  it('collapses in either side of Split View, regardless of phone/tablet identity', () => {
    for (const insets of [{ top: 0, left: 60, right: 0, bottom: 20 }, { top: 0, left: 0, right: 60, bottom: 20 }]) {
      const p = sessionPaneLayout(window({ width: 430, insets }));
      expect(p.persistent).toBe(false);
      expect(p.detail.width).toBe(370);
    }
  });
  it('aligns two panes to an off-centre fold instead of assuming equal halves', () => {
    const p = sessionPaneLayout(window({ regions: [{ kind: 'division', x: 360, y: 0, width: 32, height: 700 }] }));
    expect(p.persistent).toBe(true);
    expect(p.sidebarWidth).toBe(360);
    expect(p.detail.x).toBe(392);
    expect(p.detail.width).toBe(448);
  });
  it('uses the lower region for controls and leaves the hinge untouchable', () => {
    const g = window({ regions: [{ kind: 'division', x: 0, y: 300, width: 900, height: 30 }] });
    expect(windowDivision(g)?.first.height).toBe(300);
    expect(controlRegion(g)).toEqual({ x: 0, y: 330, width: 840, height: 350 });
    expect(sessionPaneLayout(g).persistent).toBe(false);
  });
  it('moves a floating group away from an active camera without reserving the whole screen', () => {
    const area = controlRegion(window({ regions: [{ kind: 'occlusion', x: 390, y: 0, width: 60, height: 40 }] }));
    expect(area).toEqual({ x: 0, y: 40, width: 840, height: 640 });
  });
  it('ignores a fold outside this window and restores ordinary geometry when flat', () => {
    const g = window({ regions: [{ kind: 'division', x: 950, y: 0, width: 20, height: 700 }] });
    expect(windowDivision(g)).toBeNull();
    expect(controlRegion(window())).toEqual({ x: 0, y: 0, width: 840, height: 680 });
  });
});


describe('folded desktop keyboard geometry', () => {
  const folded = window({ width: 600, barEdge: 'none', regions: [{ kind: 'division', x: 0, y: 300, width: 600, height: 30 }] });
  it('never splits a landscape desktop into video and trackpad', () => {
    for (const region of [
      { kind: 'division' as const, x: 430, y: 0, width: 30, height: 700 },
      { kind: 'division' as const, x: 0, y: 300, width: 900, height: 30 },
    ]) {
      expect(foldDesktopLayout(window({ regions: [region] }), 0, 240, false)).toBeNull();
      expect(foldDesktopLayout(window({ regions: [region] }), 200, 180, true)).toBeNull();
    }
  });
  it('keeps video above the hinge and controls below it', () => {
    const layout = foldDesktopLayout(folded, 0, 240, false)!;
    expect(layout.media).toEqual({ x: 0, y: 0, width: 540, height: 300 });
    expect(layout.controls).toEqual({ x: 0, y: 330, width: 540, height: 350 });
  });
  it('keeps an input sheet in the upper region when the keyboard covers the lower half', () => {
    expect(keyboardControlRegion(folded, 350)).toEqual({ x: 0, y: 0, width: 540, height: 300 });
  });
  it('keeps the keyboard toolbar below the hinge even with less than 140pt remaining', () => {
    const layout = foldDesktopLayout(folded, 270, 60, true)!;
    expect(layout.controls).toEqual({ x: 0, y: 330, width: 540, height: 100 });
    expect(layout.media).toEqual({ x: 0, y: 0, width: 540, height: 300 });
  });
  it('keeps controls above a bottom camera occlusion', () => {
    const layout = foldDesktopLayout(window({ ...folded, regions: [
      ...folded.regions, { kind: 'occlusion', x: 0, y: 600, width: 900, height: 100 },
    ] }), 0, 240, false)!;
    expect(layout.controls.y + layout.controls.height).toBe(600);
  });
  it('returns to ordinary layout after unfolding without a synthetic half-screen split', () => {
    expect(foldDesktopLayout(window(), 0, 240, false)).toBeNull();
  });
});

describe('task-list drawer top when the system bar shares the status row', () => {
  it('lands the header on the shared row for Duo and leaves ordinary bars alone', () => {
    expect(sharedStatusRowDrawerTop(82, 82)).toBe(10);
    expect(sharedStatusRowDrawerTop(40, 82)).toBe(0);
    expect(sharedStatusRowDrawerTop(103, 59)).toBeUndefined();
    expect(sharedStatusRowDrawerTop(0, 82)).toBeUndefined();
  });
});

describe('floating top row beside window controls', () => {
  const controls = { kind: 'occlusion' as const, x: 0, y: 0, width: 96, height: 56 };
  const ordinary = { top: 20, left: 0, right: 0, bottom: 20 };
  const pad = (patch: Partial<WindowGeometry> = {}) => window({ insets: ordinary, barEdge: 'none',
    regions: [controls], ...patch });
  it('clears the leading target once and preserves already safe rows', () => {
    expect(floatingTopRow(pad({ regions: [controls, controls] }), 44)).toEqual({
      top: 20, left: 104, right: 12, sharedStatusRow: false,
    });
    for (const insets of [{ ...ordinary, top: 56 }, { ...ordinary, left: 84 }]) {
      expect(floatingTopRow(pad({ insets }), 44)).toEqual(floatingTopRow(pad({ insets, regions: [] }), 44));
    }
  });
  it('fits between both corners or clears both below the taller one', () => {
    for (const width of [320, 451, 452, 820]) {
      const regions = [controls, { ...controls, x: width - 120, width: 120, height: 70 }];
      const row = floatingTopRow(pad({ width, regions }), 44);
      expect(row).toEqual(width >= 452
        ? { top: 20, left: 104, right: 128, sharedStatusRow: false }
        : { top: 78, left: 12, right: 12, sharedStatusRow: false });
      expect(floatingTopRow(pad({ width, regions: regions.reverse() }), 44)).toEqual(row);
    }
  });
  it('ignores divisions, malformed or unrelated rectangles and leaves vertical bars alone', () => {
    const regions = [{ ...controls, kind: 'division' as const }, { ...controls, width: NaN },
      { ...controls, x: 56 }, { ...controls, y: 64 }, { ...controls, width: 900 }];
    expect(floatingTopRow(pad({ regions }), 44)).toEqual(floatingTopRow(pad({ regions: [] }), 44));
    for (const barEdge of ['left', 'right'] as const) {
      expect(floatingTopRow(pad({ barEdge }), 44)).toEqual(floatingTopRow(pad({ barEdge, regions: [] }), 44));
    }
  });
});

describe('floating top row beside the Duo status area', () => {
  const portrait = (patch: Partial<WindowGeometry> = {}) => window({ width: 662, height: 942, barEdge: 'none',
    insets: { top: 82, left: 0, right: 0, bottom: 20 },
    regions: [{ kind: 'occlusion', x: 520, y: 0, width: 142, height: 82 }], ...patch });
  it('shares the status row in portrait, ending before the status area', () => {
    expect(floatingTopRow(portrait(), 44)).toEqual({ top: 26, left: 12, right: 150, sharedStatusRow: true });
  });
  it('keeps the row below the status area for ordinary bars, other reservations and narrow rows', () => {
    const below = { top: 82, left: 12, right: 12, sharedStatusRow: false };
    expect(floatingTopRow(portrait({ regions: [] }), 44)).toEqual(below);
    expect(floatingTopRow(portrait({ reservedRegionsSupported: false }), 44)).toEqual(below);
    expect(floatingTopRow(portrait({ regions: [...portrait().regions, { kind: 'occlusion', x: 280, y: 20, width: 100, height: 40 }] }), 44)).toEqual(below);
    expect(floatingTopRow(portrait({ width: 300, regularWidth: false, regions: [{ kind: 'occlusion', x: 160, y: 0, width: 140, height: 82 }] }), 44)).toMatchObject({ sharedStatusRow: false });
  });
  it('keeps a margin from the top edge beside a vertical system bar', () => {
    expect(floatingTopRow(window(), 44)).toEqual({ top: 12, left: 12, right: 72, sharedStatusRow: false });
  });
});

describe('native bar trailing reserve beside the Duo status area', () => {
  const portrait = (statusX: number, patch: Partial<WindowGeometry> = {}) => window({ width: 662, height: 942, barEdge: 'none',
    insets: { top: 82, left: 0, right: 0, bottom: 20 },
    regions: [{ kind: 'occlusion', x: statusX, y: 0, width: 662 - statusX, height: 82 }], ...patch });
  it('follows the reported status area plus the bar item spacing', () => {
    expect(sharedStatusRowTrailingReserve(portrait(520), 82)).toBe(158);
    expect(sharedStatusRowTrailingReserve(portrait(440), 82)).toBe(238);
  });
  it('reserves nothing for ordinary bars, a centered island or a vertical rail', () => {
    expect(sharedStatusRowTrailingReserve(portrait(520, { regions: [] }), 82)).toBe(0);
    expect(sharedStatusRowTrailingReserve(portrait(520, { reservedRegionsSupported: false }), 82)).toBe(0);
    expect(sharedStatusRowTrailingReserve(portrait(520, { regions: [{ kind: 'occlusion', x: 270, y: 0, width: 120, height: 37 }] }), 82)).toBe(0);
    expect(sharedStatusRowTrailingReserve(window(), 44)).toBe(0);
  });
  it('does not subtract the status area from a native bar below it or before measurement', () => {
    const phone = portrait(0, { width: 402, regularWidth: false,
      insets: { top: 62, left: 0, right: 0, bottom: 34 },
      regions: [{ kind: 'occlusion', x: 0, y: 0, width: 402, height: 62 }] });
    expect(sharedStatusRowTrailingReserve(phone, 116)).toBe(0);
    expect(sharedStatusRowTrailingReserve(portrait(520), 0)).toBe(0);
  });
  it('keeps the task title between its toolbars and the status area as that area resizes', () => {
    const duo = (statusX: number) => window({ width: 669, height: 951, barEdge: 'none',
      insets: { top: 82, left: 0, right: 0, bottom: 34 },
      regions: [{ kind: 'occlusion', x: statusX, y: 0, width: 669 - statusX, height: 82 }] });
    const title = (statusX: number, detailsOnly = false) => sessionNavigationTitleMaxWidth({ barWidth: 669,
      additionalListButton: false, detailsOnly, statusRowReserve: sharedStatusRowTrailingReserve(duo(statusX), 82) });
    const gap = (statusX: number, actions = 3) => statusX - 64 - navigationChrome.target * actions;
    expect(title(443)).toBeGreaterThan(navigationChrome.target * 2);
    expect(title(443)).toBeLessThanOrEqual(gap(443));
    expect(title(535)).toBeGreaterThan(title(443));
    expect(title(535)).toBeLessThanOrEqual(gap(535));
    expect(title(443, true)).toBeLessThanOrEqual(gap(443, 1));
    expect(sessionNavigationTitleMaxWidth({ barWidth: 402, additionalListButton: false, detailsOnly: false })).toBe(170);
  });

});
