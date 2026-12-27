import { describe, expect, it } from 'vitest';
import {
  ASK_SHEET_GRABBER_HEIGHT,
  ASK_SHEET_GRABBER_TOUCH_HEIGHT,
  applyAskSheetDrag,
  applyCollapsedAskBarDrag,
  askSheetGrabberTouchPadding,
  normalizeAskSheetBounds,
  settleAskSheetDrag,
  settleCollapsedAskBarDrag,
  shouldCollapseFromScrollOverscroll,
  shouldTakeAskSheetPanResponder,
} from '@/session/askSheetDragModel';

describe('askSheetDragModel', () => {
  const bounds = { half: 350, full: 720 };

  it('reserves a 44 pt touch area around the grabber', () => {
    expect(ASK_SHEET_GRABBER_TOUCH_HEIGHT).toBeGreaterThanOrEqual(44);
    expect(askSheetGrabberTouchPadding()).toEqual({ top: 14, bottom: 14 });
    const padding = askSheetGrabberTouchPadding();
    expect(ASK_SHEET_GRABBER_HEIGHT + padding.top + padding.bottom).toBe(ASK_SHEET_GRABBER_TOUCH_HEIGHT);
  });

  it('hands a drag that starts on the grabber button to the drag zone only past the pan offsets', () => {
    expect(shouldTakeAskSheetPanResponder).toBeTypeOf('function');
    expect(shouldTakeAskSheetPanResponder(0, 0)).toBe(false);
    expect(shouldTakeAskSheetPanResponder(6, -3)).toBe(false);
    expect(shouldTakeAskSheetPanResponder(-6, 4)).toBe(true);
    expect(shouldTakeAskSheetPanResponder(8, -40)).toBe(true);
    expect(shouldTakeAskSheetPanResponder(14, -40)).toBe(false);
    expect(shouldTakeAskSheetPanResponder(-30, 12)).toBe(false);
  });

  it('normalizes bounds so full is never smaller than half', () => {
    expect(normalizeAskSheetBounds({ half: 360, full: 280 })).toEqual({ half: 360, full: 360 });
    expect(normalizeAskSheetBounds({ half: 20, full: 500 })).toEqual({ half: 56, full: 500 });
  });

  it('clamps live drag height cleanly between min and full bounds', () => {
    expect(applyAskSheetDrag({ startHeight: 350, translationY: -120, maxHeight: 720 })).toBe(470);
    expect(applyAskSheetDrag({ startHeight: 350, translationY: -500, maxHeight: 720 })).toBe(720);
    expect(applyAskSheetDrag({ startHeight: 350, translationY: 320, maxHeight: 720 })).toBe(56);
  });

  it('collapses from half when pulled down past threshold or flung down', () => {
    expect(settleAskSheetDrag({
      startSnap: 'half',
      startHeight: 350,
      draggedHeight: 220,
      velocityY: 100,
      bounds,
    })).toBe('collapse');
    expect(settleAskSheetDrag({
      startSnap: 'half',
      startHeight: 350,
      draggedHeight: 320,
      velocityY: 640,
      bounds,
    })).toBe('collapse');
  });

  it('supports zero-deadzone collapse when short content is shorter than half bound', () => {
    expect(settleAskSheetDrag({
      startSnap: 'half',
      startHeight: 240,
      draggedHeight: 165,
      velocityY: 80,
      bounds,
    })).toBe('collapse');
    expect(settleAskSheetDrag({
      startSnap: 'half',
      startHeight: 240,
      draggedHeight: 210,
      velocityY: 40,
      bounds,
    })).toBe('half');
  });

  it('expands to full when dragged past midpoint or flung upward', () => {
    expect(settleAskSheetDrag({
      startSnap: 'half',
      startHeight: 350,
      draggedHeight: 560,
      velocityY: -100,
      bounds,
    })).toBe('full');
    expect(settleAskSheetDrag({
      startSnap: 'half',
      startHeight: 350,
      draggedHeight: 380,
      velocityY: -650,
      bounds,
    })).toBe('full');
  });

  it('steps down from full to half on moderate downward fling, or collapses directly on fast fling', () => {
    expect(settleAskSheetDrag({
      startSnap: 'full',
      startHeight: 720,
      draggedHeight: 580,
      velocityY: 700,
      bounds,
    })).toBe('half');
    expect(settleAskSheetDrag({
      startSnap: 'full',
      startHeight: 720,
      draggedHeight: 580,
      velocityY: 1350,
      bounds,
    })).toBe('collapse');
    expect(settleAskSheetDrag({
      startSnap: 'full',
      startHeight: 720,
      draggedHeight: 300,
      velocityY: 600,
      bounds,
    })).toBe('collapse');
  });

  it('expands collapsed peek bar to half or full when pulled up and ignores small jitter', () => {
    expect(applyCollapsedAskBarDrag(14)).toBe(0);
    expect(applyCollapsedAskBarDrag(-30)).toBe(-30);
    expect(applyCollapsedAskBarDrag(-120)).toBe(-56);
    expect(settleCollapsedAskBarDrag({ translationY: -12, velocityY: -100, bounds })).toBe('collapse');
    expect(settleCollapsedAskBarDrag({ translationY: -48, velocityY: -100, bounds })).toBe('half');
    expect(settleCollapsedAskBarDrag({ translationY: -280, velocityY: -150, bounds })).toBe('full');
    expect(settleCollapsedAskBarDrag({ translationY: -20, velocityY: -1200, bounds })).toBe('full');
  });

  it('steps down or collapses when top overscroll pull passes threshold', () => {
    expect(shouldCollapseFromScrollOverscroll({ contentOffsetY: -20, startSnap: 'half' })).toBeNull();
    expect(shouldCollapseFromScrollOverscroll({ contentOffsetY: -50, startSnap: 'full' })).toBe('half');
    expect(shouldCollapseFromScrollOverscroll({ contentOffsetY: -50, startSnap: 'half' })).toBe('collapse');
  });
});
