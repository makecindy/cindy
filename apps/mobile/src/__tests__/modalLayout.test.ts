import { describe, expect, it } from 'vitest';
import { modalLayout } from '@/platform/modalLayout';
import { bottomSheetRegion, type WindowGeometry } from '@/platform/windowGeometry';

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
  it('retains bottom sheet presentation on compact portrait phones', () => {
    expect(modalLayout({ ...window, width: 390, height: 844, barEdge: 'none' }).floating).toBe(false);
  });
  it('rests a bottom sheet on the screen edge when only the camera cutout is reserved', () => {
    const phone: WindowGeometry = { ...window, width: 420, height: 912, barEdge: 'none',
      insets: { top: 68, right: 0, bottom: 34, left: 0 },
      regions: [{ kind: 'occlusion', x: 147, y: 20, width: 126, height: 37 }] };
    const sheet = bottomSheetRegion(phone, modalLayout(phone).region);
    expect(sheet).toEqual({ x: 0, y: 68, width: 420, height: 844 });
    const typing = bottomSheetRegion(phone, modalLayout(phone, 348).region);
    expect(typing.y + typing.height).toBe(564);
    const folded: WindowGeometry = { ...phone, regions: [{ kind: 'occlusion', x: 0, y: 860, width: 420, height: 20 }] };
    expect(bottomSheetRegion(folded, modalLayout(folded).region).height).toBe(792);
  });
});
