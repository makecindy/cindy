import { describe, expect, it } from 'vitest';
import {
  composerBottomContentPadding,
  composerGeometry,
  composerPillHeight,
  composerRestingBottom,
  isPlausibleComposerOrigin,
  maxComposerRestingBottom,
} from '@/session/composerGeometry';

const source = { id: 'entry', x: 326, y: 776, width: 56, height: 56, windowWidth: 402, windowHeight: 874 };
describe('shared composer bottom edge', () => {
  it('uses the actual source button edge, including a different safe area', () => {
    expect(composerRestingBottom(source, 402, 874, 34)).toBe(42);
    expect(874 - composerRestingBottom(source, 402, 874, 0)).toBe(source.y + source.height);
  });
  it('does not reuse portrait coordinates after folding or rotating', () => {
    expect(composerRestingBottom(source, 874, 402, 21)).toBe(29);
    expect(composerRestingBottom({ ...source, y: 900 }, 402, 874, 34)).toBe(42);
  });
  it('rejects transient mid-rotation, mid-unfold, and shorter-container origins that sit far above the bottom edge', () => {
    const duoRotated = { id: 'rot', x: 598, y: 606, width: 55, height: 55, windowWidth: 669, windowHeight: 951 };
    const duoUnfolded = { id: 'unfold', x: 395, y: 595, width: 55, height: 55, windowWidth: 669, windowHeight: 951 };
    const shorterContainer = { id: 'short', x: 331, y: 709, width: 55, height: 55, windowWidth: 402, windowHeight: 874 };
    expect(isPlausibleComposerOrigin(duoRotated, 669, 951, 20)).toBe(false);
    expect(composerRestingBottom(duoRotated, 669, 951, 20)).toBe(28);
    expect(composerPillHeight(duoRotated, 669, 951, 20)).toBe(composerGeometry.pillHeight);
    expect(isPlausibleComposerOrigin(duoUnfolded, 669, 951, 20)).toBe(false);
    expect(composerRestingBottom(duoUnfolded, 669, 951, 20)).toBe(28);
    expect(isPlausibleComposerOrigin(shorterContainer, 402, 874, 34)).toBe(false);
    expect(composerRestingBottom(shorterContainer, 402, 874, 34)).toBe(42);
  });
  it('rejects non-finite or implausibly sized origins while honoring larger real bottom safe areas', () => {
    expect(isPlausibleComposerOrigin({ ...source, height: 10 }, 402, 874, 34)).toBe(false);
    expect(isPlausibleComposerOrigin({ ...source, height: 180 }, 402, 874, 34)).toBe(false);
    expect(isPlausibleComposerOrigin({ ...source, y: -4 }, 402, 874, 34)).toBe(false);
    expect(isPlausibleComposerOrigin({ ...source, windowWidth: Number.NaN }, 402, 874, 34)).toBe(false);
    const tallSafeOrigin = { id: 'tall', x: 331, y: 761, width: 55, height: 55, windowWidth: 402, windowHeight: 874 };
    expect(maxComposerRestingBottom(50)).toBe(70);
    expect(isPlausibleComposerOrigin(tallSafeOrigin, 402, 874, 50)).toBe(true);
    expect(composerRestingBottom(tallSafeOrigin, 402, 874, 50)).toBe(58);
  });
  it('accounts for keyboard lift and existing composer padding exactly once', () => {
    const keyboard = 320, safeArea = 34, innerPadding = 4, gap = 8;
    const layerBottom = keyboard - safeArea;
    const content = composerBottomContentPadding(keyboard + gap, layerBottom, innerPadding);
    expect(layerBottom + content + innerPadding).toBe(keyboard + gap);
    const resting = composerBottomContentPadding(42, 0, innerPadding);
    expect(resting + innerPadding).toBe(42);
  });
  it('sizes the compact pill to the button only for the same window', () => {
    expect(composerPillHeight(source, 402, 874)).toBe(56);
    expect(composerPillHeight(source, 874, 402)).toBe(composerGeometry.pillHeight);
    expect(composerPillHeight(null, 402, 874)).toBe(composerGeometry.pillHeight);
  });
  it('never makes negative padding when a reserved region already lifts the composer', () => {
    expect(composerBottomContentPadding(42, 80, 4)).toBe(0);
  });
});
