// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  canStartFloatingVoiceDrag,
  clampFloatingVoicePoint,
  computeFloatingVoiceBounds,
  FLOATING_VOICE_DRAG_THRESHOLD_PX,
  FLOATING_VOICE_EDGE_MARGIN_PX,
  FLOATING_VOICE_HANDLE_DRAG_THRESHOLD_PX,
  FLOATING_VOICE_TOP_CHROME_INSET_PX,
  isVoiceSettingsOverlayRoute,
  resolveDefaultFloatingAnchor,
  resolveDefaultFloatingVoicePoint,
  resolveFloatingPopoverSide,
} from '../floatingVoiceGeometry';

describe('floatingVoiceGeometry', () => {
  it('identifies settings overlay routes and selects non-obstructing default anchors', () => {
    expect(isVoiceSettingsOverlayRoute('/settings')).toBe(true);
    expect(isVoiceSettingsOverlayRoute('/cloud-settings')).toBe(true);
    expect(isVoiceSettingsOverlayRoute('/device-settings')).toBe(true);
    expect(isVoiceSettingsOverlayRoute('/cc-agent/task-1')).toBe(false);
    expect(isVoiceSettingsOverlayRoute('/bots/bot-1/session/s-1')).toBe(false);

    expect(resolveDefaultFloatingAnchor('/settings')).toBe('bottom-right');
    expect(resolveDefaultFloatingAnchor('/cloud-settings')).toBe('bottom-right');
    expect(resolveDefaultFloatingAnchor('/device-settings')).toBe('bottom-right');
    expect(resolveDefaultFloatingAnchor('/cc-agent/task-2')).toBe('top-center');
    expect(resolveDefaultFloatingAnchor('/')).toBe('top-center');
  });

  it('places Settings default at bottom-right clear of the top-left exit button and sidebar', () => {
    const point = resolveDefaultFloatingVoicePoint(
      'bottom-right',
      { width: 1280, height: 800 },
      { width: 520, height: 64 },
    );
    expect(point).toEqual({ x: 744, y: 720 });
    // Strictly to the right of the 260px SettingsSidebar and well below top chrome.
    expect(point.x).toBeGreaterThan(260);
    expect(point.y).toBeGreaterThan(FLOATING_VOICE_TOP_CHROME_INSET_PX);
  });

  it('places non-settings default at top-center below the 46px titlebar', () => {
    const point = resolveDefaultFloatingVoicePoint(
      'top-center',
      { width: 1280, height: 800 },
      { width: 520, height: 64 },
    );
    expect(point).toEqual({ x: 380, y: FLOATING_VOICE_TOP_CHROME_INSET_PX });
  });

  it('clamps dragged coordinates inside the viewport and below the Electron titlebar strip', () => {
    const viewport = { width: 1280, height: 800 };
    const size = { width: 520, height: 64 };
    const bounds = computeFloatingVoiceBounds(viewport, size);
    expect(bounds).toEqual({
      minX: FLOATING_VOICE_EDGE_MARGIN_PX,
      maxX: 1280 - 520 - FLOATING_VOICE_EDGE_MARGIN_PX,
      minY: FLOATING_VOICE_TOP_CHROME_INSET_PX,
      maxY: 800 - 64 - FLOATING_VOICE_EDGE_MARGIN_PX,
    });

    // Attempting to drag into macOS traffic lights / 46px titlebar clamps cleanly to safe top.
    expect(clampFloatingVoicePoint({ x: -200, y: 0 }, viewport, size)).toEqual({
      x: FLOATING_VOICE_EDGE_MARGIN_PX,
      y: FLOATING_VOICE_TOP_CHROME_INSET_PX,
    });

    // Attempting to drag past bottom-right corner clamps cleanly within edge margin.
    expect(clampFloatingVoicePoint({ x: 9999, y: 9999 }, viewport, size)).toEqual({
      x: 1280 - 520 - FLOATING_VOICE_EDGE_MARGIN_PX,
      y: 800 - 64 - FLOATING_VOICE_EDGE_MARGIN_PX,
    });
  });

  it('handles narrow secondary windows (360x420) and ultra-short viewports without NaN or overflow', () => {
    const secondary = resolveDefaultFloatingVoicePoint(
      'bottom-right',
      { width: 360, height: 420 },
      { width: 0, height: 0 },
    );
    expect(secondary.x).toBe(FLOATING_VOICE_EDGE_MARGIN_PX);
    expect(secondary.y).toBeGreaterThanOrEqual(FLOATING_VOICE_TOP_CHROME_INSET_PX);
    expect(secondary.y).toBeLessThanOrEqual(420 - 64 - FLOATING_VOICE_EDGE_MARGIN_PX);

    // Ultra-short degenerate window degrades minY cleanly so the panel stays reachable.
    const tinyBounds = computeFloatingVoiceBounds(
      { width: 360, height: 90 },
      { width: 336, height: 64 },
    );
    expect(tinyBounds.minY).toBeLessThanOrEqual(tinyBounds.maxY);
    expect(tinyBounds.minY).toBeGreaterThanOrEqual(0);
  });

  it('flips transcript popover direction based on vertical viewport half', () => {
    const viewport = { width: 1280, height: 800 };
    const size = { width: 520, height: 64 };
    expect(resolveFloatingPopoverSide({ x: 380, y: 54 }, viewport, size)).toBe('bottom');
    expect(resolveFloatingPopoverSide({ x: 744, y: 720 }, viewport, size)).toBe('top');
  });

  it('distinguishes drag handle, bar surface, and interactive action buttons', () => {
    const root = document.createElement('div');
    root.className = 'companion-voice-floating-slot';
    root.innerHTML = `
      <div class="companion-voice-bar">
        <button type="button" data-voice-drag-handle><svg></svg></button>
        <button type="button" class="companion-voice-identity"><span>Status</span></button>
        <button type="button" class="custom-extra-button">Extra</button>
        <div class="companion-voice-actions">
          <button type="button" aria-label="Mute">Mute</button>
        </div>
      </div>
      <p class="companion-voice-error"><span>Error</span></p>
    `;

    expect(canStartFloatingVoiceDrag(root.querySelector('[data-voice-drag-handle] svg'))).toEqual({
      allowed: true,
      thresholdPx: FLOATING_VOICE_HANDLE_DRAG_THRESHOLD_PX,
    });
    expect(canStartFloatingVoiceDrag(root.querySelector('.companion-voice-identity span'))).toEqual({
      allowed: true,
      thresholdPx: FLOATING_VOICE_DRAG_THRESHOLD_PX,
    });
    expect(canStartFloatingVoiceDrag(root.querySelector('.companion-voice-bar'))).toEqual({
      allowed: true,
      thresholdPx: FLOATING_VOICE_DRAG_THRESHOLD_PX,
    });
    expect(canStartFloatingVoiceDrag(root.querySelector('.companion-voice-actions button'))).toEqual({
      allowed: false,
      thresholdPx: FLOATING_VOICE_DRAG_THRESHOLD_PX,
    });
    expect(canStartFloatingVoiceDrag(root.querySelector('.custom-extra-button'))).toEqual({
      allowed: false,
      thresholdPx: FLOATING_VOICE_DRAG_THRESHOLD_PX,
    });
    expect(canStartFloatingVoiceDrag(root.querySelector('.companion-voice-error span'))).toEqual({
      allowed: false,
      thresholdPx: FLOATING_VOICE_DRAG_THRESHOLD_PX,
    });
  });
});
