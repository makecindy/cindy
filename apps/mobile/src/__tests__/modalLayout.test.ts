import { describe, expect, it } from 'vitest';
import { modalLayout } from '@/platform/modalLayout';
import type { WindowGeometry } from '@/platform/windowGeometry';

const window: WindowGeometry = { width: 956, height: 670, regularWidth: true, regularHeight: true,
  insets: { top: 24, right: 84, bottom: 34, left: 0 }, barEdge: 'right',
  regions: [], reservedRegionsSupported: true };
describe('custom modal bounds', () => {
  it('floats with margins and a bounded width instead of a partial-width bottom sheet', () => {
    const { floating, region } = modalLayout(window);
    expect(floating).toBe(true);
    expect(region.width).toBe(560);
    expect(region.x - window.insets.left).toBe(window.width - window.insets.right - region.x - region.width);
    expect(region.y).toBeGreaterThan(window.insets.top);
    expect(region.y + region.height).toBeLessThan(window.height - window.insets.bottom);
  });
  it('keeps the whole panel above the keyboard in a short landscape window', () => {
    const { region } = modalLayout({ ...window, height: 466 }, 260);
    expect(region.y + region.height).toBeLessThanOrEqual(206);
    expect(region.height).toBeGreaterThan(0);
  });
  it('stays within one fold region', () => {
    const { region } = modalLayout({ ...window, regions: [{kind: 'division', x: 460, y: 0, width: 20, height: 670}] });
    expect(region.x).toBeGreaterThanOrEqual(480);
    expect(region.x + region.width).toBeLessThanOrEqual(872);
  });
  const narrowTrailing: WindowGeometry = { ...window, width: 760, insets: { top: 24, left: 4, right: 8, bottom: 34 },
    regions: [{ kind: 'division', x: 700, y: 0, width: 24, height: 670 }] };
  it('finds a usable leading fold pane without changing ordinary trailing placement', () => {
    expect(modalLayout(narrowTrailing).region).toMatchObject({ x: 738, width: 0 });
    const preferred = modalLayout(narrowTrailing, 0, 240).region;
    expect(preferred).toMatchObject({ x: 72, width: 560 });
    expect(preferred.x + preferred.width).toBeLessThan(700);

    const adequateTrailing: WindowGeometry = { ...narrowTrailing, width: 1280,
      regions: [{ kind: 'division', x: 960, y: 0, width: 24, height: 670 }] };
    expect(modalLayout(adequateTrailing, 0, 240)).toEqual(modalLayout(adequateTrailing));
  });
  it('clips the alternative to safe insets, occlusions and the keyboard', () => {
    const occluded: WindowGeometry = { ...narrowTrailing, regions: [
      ...narrowTrailing.regions, { kind: 'occlusion', x: 0, y: 0, width: 240, height: 670 },
    ] };
    const { region } = modalLayout(occluded, 240, 240);
    expect(region.x).toBeGreaterThanOrEqual(260);
    expect(region.x + region.width).toBeLessThanOrEqual(680);
    expect(region.y + region.height).toBeLessThanOrEqual(430);
    expect(region.height).toBeGreaterThan(140);
  });
  it('does not choose a wider but unusably short or occluded fold pane', () => {
    const blocked: WindowGeometry = { ...narrowTrailing, regions: [
      ...narrowTrailing.regions, { kind: 'occlusion', x: 4, y: 77, width: 696, height: 594 },
    ] };
    expect(modalLayout(blocked, 0, 240)).toEqual(modalLayout(blocked));
  });
  it('does not change no-hinge geometry or horizontal hinge keyboard fallback', () => {
    const horizontal: WindowGeometry = { ...narrowTrailing,
      regions: [{ kind: 'division', x: 0, y: 310, width: 760, height: 22 }] };
    expect(modalLayout(horizontal, 250, 240)).toEqual(modalLayout(horizontal, 250));
    expect(modalLayout(window, 350, 240)).toEqual(modalLayout(window, 350));
  });
  it('retains bottom sheet presentation on compact portrait phones', () => {
    expect(modalLayout({ ...window, width: 390, height: 844, barEdge: 'none' }).floating).toBe(false);
  });
});
