import { describe, expect, it } from 'vitest';
import { keyboardControlRegion, controlRegion, floatingTopRow, hasReservedRegions, sharedStatusRowDrawerTop, sharedStatusRowTrailingReserve, windowDivision, type ReservedRegion, type WindowGeometry } from '@/platform/windowGeometry';
import { sessionNavigationTitleMaxWidth } from '@/platform/chrome/navigationTitleWidth';
import { navigationChrome } from '@/theme/tokens';
import { modalLayout } from '@/platform/modalLayout';
import { foldDesktopLayout } from '@/remote-desktop/foldDesktopLayout';
import { sessionPaneLayout } from '@/session/sessionPaneLayout';

const window = (patch: Partial<WindowGeometry> = {}): WindowGeometry => ({
  width: 900, height: 700, insets: { top: 0, left: 0, right: 60, bottom: 20 },
  regularWidth: true, regularHeight: true, barEdge: 'right', regions: [], reservedRegionsSupported: true, ...patch,
});
describe('adaptive window regions', () => {
  // Android FoldingFeature reports a crease as a zero-width/height line.
  // Existing Duo cases only cover positive-area hinges. Exercise the production
  // pane/control layouts so Android cannot silently fall back to one pane.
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
  // Unit: Duo resize request (2026-10-23). Existing tests cover fixed panes only;
  // dragging beyond either edge must not squeeze the list or message composer away.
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

// Unit: proposal 2026-11-29 for #6994 (ios-native-design.md §8, pending maintainer confirmation). Android flexible displays opened
// flat report a non-separating crease. Existing cases only cover separating divisions, so the
// panes ignored the crease and used the 400dp default column. Minimal failing input: an 832dp
// flat window with a crease at 416dp (old result 400). Half-fold divisions keep the cases above.
describe('flat Android crease', () => {
  const crease = (x: number, width = 0): ReservedRegion => ({ kind: 'crease', x, y: 0, width, height: 750 });
  const flat = (patch: Partial<WindowGeometry> = {}) => window({ width: 832, height: 750, barEdge: 'none',
    insets: { top: 24, bottom: 24, left: 0, right: 0 }, regions: [crease(416)], ...patch });
  it('places the default task-list edge on the crease without a gap', () => {
    for (const [g, edge] of [
      [flat(), 416],
      // Narrower than the ordinary 760dp column threshold: the crease still splits.
      [flat({ width: 700, regions: [crease(350)] }), 350],
      // A crease reported with thickness splits at its centre line.
      [flat({ width: 884, regions: [crease(440, 4)] }), 442],
    ] as const) {
      const p = sessionPaneLayout(g);
      expect(p.persistent).toBe(true);
      expect(p.sidebarWidth).toBe(edge);
      expect(p.sidebarGap).toBe(0);
      expect(p.detail).toEqual({ x: edge, y: 24, width: g.width - edge, height: 702 });
    }
  });
  it('keeps the dragged width and the crease position within reach', () => {
    const wide = flat({ width: 884, regions: [crease(442)] });
    for (const [requested, expected] of [[360, 360], [100, 300], [900, 442]]) {
      const p = sessionPaneLayout(wide, requested);
      expect(p.sidebarWidth).toBe(expected);
      expect(p.detail.x).toBe(expected);
    }
    expect(sessionPaneLayout(flat(), 900).sidebarWidth).toBe(420);
  });
  it('returns to the ordinary layout when a side is too narrow or the crease is horizontal', () => {
    // Too narrow a list side: the ordinary 400dp default column.
    expect(sessionPaneLayout(flat({ regions: [crease(200)] })).sidebarWidth).toBe(400);
    // Too narrow a conversation side, below the ordinary threshold: one pane.
    expect(sessionPaneLayout(flat({ width: 600, regions: [crease(300)] })).persistent).toBe(false);
    // Rotated inner display: the crease runs across; no stacked panes.
    const rotated = flat({ width: 750, height: 832, regions: [{ kind: 'crease', x: 0, y: 416, width: 750, height: 0 }] });
    expect(sessionPaneLayout(rotated)).toMatchObject({ persistent: false, sidebarWidth: 0 });
  });
  // Control: a crease must not become a reservation. These entries already ignore
  // unknown kinds; the case pins that controls, sheets and the remote desktop cross it.
  it('reserves nothing for controls, modals, the top row and the remote desktop', () => {
    const rotated = (regions: ReservedRegion[]) => flat({ width: 750, height: 832, regions });
    for (const [withCrease, without] of [
      [flat(), flat({ regions: [] })],
      [rotated([{ kind: 'crease', x: 0, y: 416, width: 750, height: 0 }]), rotated([])],
    ]) {
      expect(hasReservedRegions(withCrease)).toBe(false);
      expect(windowDivision(withCrease)).toBeNull();
      expect(controlRegion(withCrease)).toEqual(controlRegion(without));
      expect(keyboardControlRegion(withCrease, 300)).toEqual(keyboardControlRegion(without, 300));
      expect(modalLayout(withCrease, 300)).toEqual(modalLayout(without, 300));
      expect(floatingTopRow(withCrease, 44)).toEqual(floatingTopRow(without, 44));
      expect(foldDesktopLayout(withCrease, 0, 240, false)).toBeNull();
    }
  });
});


describe('folded desktop keyboard geometry', () => {
  const folded = window({ width: 600, barEdge: 'none', regions: [{ kind: 'division', x: 0, y: 300, width: 600, height: 30 }] });
  // Unit: 2026-10-23 product correction. A landscape half-fold must use the
  // ordinary full-width desktop, even though the window reports a division.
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
  // Unit: 2026-10-23 Duo feedback replaces the old upper-screen fallback.
  // With 100pt remaining below the hinge, the 60pt keyboard toolbar must stay
  // above the system keyboard in that lower screen, leaving video unchanged.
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

// Regression: #7008. Duo portrait's top bar shares the status row, so the task-list drawer header
// sat 72pt too low under safeArea.top; measured on the Duo simulator (safe top 82, bar height 82).
describe('task-list drawer top when the system bar shares the status row', () => {
  it('lands the header on the shared row for Duo and leaves ordinary bars alone', () => {
    expect(sharedStatusRowDrawerTop(82, 82)).toBe(10);
    expect(sharedStatusRowDrawerTop(40, 82)).toBe(0);
    expect(sharedStatusRowDrawerTop(103, 59)).toBeUndefined();
    expect(sharedStatusRowDrawerTop(0, 82)).toBeUndefined();
  });
});

// Regression: Duo file preview (2026-10-29). Its floating close/title/menu row sat under the whole
// status area in portrait, and against the top screen edge (clipped) beside the landscape rail.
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

// Regression: Duo portrait home (2026-11-03). The native bar moved its trailing items left of the
// status area (wider with a Live Activity), but the title view kept the full-bar width and the
// device name ran under the remote-desktop / display pill.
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
  // Unit regression for the A. title: existing cases omit full-width top occlusions.
  // A 402pt phone with a bar below its 62pt status area must keep its title width.
  it('does not subtract the status area from a native bar below it or before measurement', () => {
    const phone = portrait(0, { width: 402, regularWidth: false,
      insets: { top: 62, left: 0, right: 0, bottom: 34 },
      regions: [{ kind: 'occlusion', x: 0, y: 0, width: 402, height: 62 }] });
    expect(sharedStatusRowTrailingReserve(phone, 116)).toBe(0);
    expect(sharedStatusRowTrailingReserve(portrait(520), 0)).toBe(0);
  });
  // Regression: Duo portrait task page (2026-11-16). Only Home subtracted the status area; the
  // task title kept its 240pt budget and ran under the remote-desktop / files / more capsule once
  // a Live Activity widened the status area. Measured on the iPhone Duo simulator (iOS 27.1):
  // bar 669pt, status area from 443pt with a Live Activity and from 535pt without.
  // Minimal failing input: status area at 443pt with the task-list button shown.
  it('keeps the task title between its toolbars and the status area as that area resizes', () => {
    const duo = (statusX: number) => window({ width: 669, height: 951, barEdge: 'none',
      insets: { top: 82, left: 0, right: 0, bottom: 34 },
      regions: [{ kind: 'occlusion', x: statusX, y: 0, width: 669 - statusX, height: 82 }] });
    const title = (statusX: number, detailsOnly = false) => sessionNavigationTitleMaxWidth({ barWidth: 669,
      additionalListButton: false, detailsOnly, statusRowReserve: sharedStatusRowTrailingReserve(duo(statusX), 82) });
    // The single leading task-list button ends 64pt in; the capsule is three 44pt targets ending at the status area.
    const gap = (statusX: number, actions = 3) => statusX - 64 - navigationChrome.target * actions;
    expect(title(443)).toBeGreaterThan(navigationChrome.target * 2);
    expect(title(443)).toBeLessThanOrEqual(gap(443));
    expect(title(535)).toBeGreaterThan(title(443));
    expect(title(535)).toBeLessThanOrEqual(gap(535));
    expect(title(443, true)).toBeLessThanOrEqual(gap(443, 1));
    // An ordinary phone bar sits below the status area and keeps its previous budget.
    expect(sessionNavigationTitleMaxWidth({ barWidth: 402, additionalListButton: false, detailsOnly: false })).toBe(170);
  });

});
