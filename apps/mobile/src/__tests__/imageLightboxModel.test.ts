import { describe, expect, it } from 'vitest';
import {
  LIGHTBOX_DOUBLE_TAP_SCALE,
  LIGHTBOX_MAX_SCALE,
  LIGHTBOX_MIN_SCALE,
  LIGHTBOX_TAP_MAX_DISTANCE,
  bakeLightboxOrigin,
  canShareLightboxImage,
  compensateLightboxOrigin,
  clampLightboxTranslation,
  dragLightboxVisualPan,
  isLightboxZoomed,
  lightboxBackgroundOpacity,
  lightboxContainedSize,
  lightboxDoubleTapTranslate,
  lightboxImageLayers,
  lightboxInitialIndex,
  lightboxPageIndex,
  lightboxPageLabel,
  lightboxPanOverflow,
  lightboxPanRelease,
  lightboxPinchAnchor,
  lightboxPinchOrigin,
  lightboxPinchSettle,
  lightboxPinchTranslation,
  lightboxRubberBand,
  lightboxRubberBandInverse,
  nextDoubleTapScale,
  reclampLightboxPan,
  rubberBandLightboxScale,
  rubberBandLightboxTranslation,
  rubberBandLightboxVisualPan,
  shouldDismissLightbox,
  unrubberLightboxScale,
  unrubberLightboxTranslation,
  unrubberLightboxVisualPan,
} from '@/session/imageLightboxModel';

describe('imageLightboxModel', () => {
  it('rubber-bands pinch scale past both ends instead of hard-stopping', () => {
    expect(rubberBandLightboxScale(2)).toBe(2);
    const under = rubberBandLightboxScale(0.5);
    expect(under).toBeLessThan(LIGHTBOX_MIN_SCALE);
    expect(under).toBeGreaterThan(0.5);
    expect(rubberBandLightboxScale(0.3)).toBeLessThan(under);
    expect(rubberBandLightboxScale(0)).toBeGreaterThan(LIGHTBOX_MIN_SCALE * 0.5);
    const over = rubberBandLightboxScale(LIGHTBOX_MAX_SCALE + 2);
    expect(over).toBeGreaterThan(LIGHTBOX_MAX_SCALE);
    expect(over).toBeLessThan(LIGHTBOX_MAX_SCALE + 2);
    expect(rubberBandLightboxScale(99)).toBeLessThan(LIGHTBOX_MAX_SCALE * 1.5);
    for (const raw of [0.2, 0.7, 1, 2.5, 4, 5, 9]) {
      expect(unrubberLightboxScale(rubberBandLightboxScale(raw))).toBeCloseTo(raw, 6);
    }
  });

  it('rubber band grows monotonically with diminishing returns and inverts cleanly', () => {
    expect(lightboxRubberBand(0, 400)).toBe(0);
    expect(lightboxRubberBand(-10, 400)).toBe(0);
    expect(lightboxRubberBand(10, 0)).toBe(0);
    const a = lightboxRubberBand(100, 400);
    const b = lightboxRubberBand(200, 400);
    expect(a).toBeGreaterThan(0);
    expect(a).toBeLessThan(100);
    expect(b - a).toBeGreaterThan(0);
    expect(b - a).toBeLessThan(a);
    expect(lightboxRubberBand(1e9, 400)).toBeLessThan(400);
    expect(lightboxRubberBandInverse(a, 400)).toBeCloseTo(100, 6);
    expect(Number.isFinite(lightboxRubberBandInverse(400, 400))).toBe(true);
  });

  it('lets the pan run past the image edge with resistance, including locked axes', () => {
    expect(rubberBandLightboxTranslation(150, 400, 2, 400)).toBe(150);
    const past = rubberBandLightboxTranslation(300, 400, 2, 400);
    expect(past).toBeGreaterThan(200);
    expect(past).toBeLessThan(300);
    expect(rubberBandLightboxTranslation(-300, 400, 2, 400)).toBeCloseTo(-past, 9);
    const locked = rubberBandLightboxTranslation(80, 800, 2.5, 225);
    expect(locked).toBeGreaterThan(0);
    expect(locked).toBeLessThan(80);
    expect(unrubberLightboxTranslation(past, 400, 2, 400)).toBeCloseTo(300, 6);
    expect(unrubberLightboxTranslation(-locked, 800, 2.5, 225)).toBeCloseTo(-80, 6);
  });

  it('drags incrementally: dragging out and back returns to the same spot', () => {
    let pos = { x: 180, y: 0 };
    for (let i = 0; i < 10; i += 1) {
      pos = dragLightboxVisualPan(pos.x, pos.y, 20, 0, 0, 0, 400, 800, 2, 400, 800);
    }
    expect(pos.x).toBeGreaterThan(200);
    expect(pos.x).toBeLessThan(380);
    for (let i = 0; i < 10; i += 1) {
      pos = dragLightboxVisualPan(pos.x, pos.y, -20, 0, 0, 0, 400, 800, 2, 400, 800);
    }
    expect(pos.x).toBeCloseTo(180, 6);
  });

  it('decides how a released pan settles on each axis', () => {
    expect(lightboxPanRelease(260, 0, 400, 2, 400)).toEqual({ kind: 'settle', to: 200 });
    expect(lightboxPanRelease(-260, 900, 400, 2, 400)).toEqual({ kind: 'settle', to: -200 });
    expect(lightboxPanRelease(30, 0, 800, 2.5, 225)).toEqual({ kind: 'settle', to: 0 });
    expect(lightboxPanRelease(100, 1200, 400, 2, 400)).toEqual({ kind: 'fling', min: -200, max: 200 });
    expect(lightboxPanRelease(100, 20, 400, 2, 400)).toEqual({ kind: 'none' });
  });

  it('settles a pinch back into range around the last focal point', () => {
    const base = { containerWidth: 400, containerHeight: 800, displayedWidth: 400, displayedHeight: 800 };
    expect(lightboxPinchSettle({ ...base, scale: 0.7, translateX: 40, translateY: -30, focalX: 0, focalY: 0 }))
      .toEqual({ scale: LIGHTBOX_MIN_SCALE, x: 0, y: 0 });
    expect(lightboxPinchSettle({ ...base, scale: 2.1, translateX: -77.3, translateY: 12.9, focalX: 37, focalY: -90 }))
      .toEqual({ scale: 2.1, x: -77.3, y: 12.9 });
    expect(lightboxPinchSettle({ ...base, scale: 2, translateX: 260, translateY: 0, focalX: 0, focalY: 0 }))
      .toEqual({ scale: 2, x: 200, y: 0 });
    const settled = lightboxPinchSettle({ ...base, scale: 5, translateX: -100, translateY: 300, focalX: 50, focalY: 100 });
    expect(settled.scale).toBe(LIGHTBOX_MAX_SCALE);
    const pointX = (50 - -100) / 5;
    const pointY = (100 - 300) / 5;
    expect(pointX * settled.scale + settled.x).toBeCloseTo(50, 9);
    expect(pointY * settled.scale + settled.y).toBeCloseTo(100, 9);
  });

  it('clamps translation to the zoomed overflow and locks it at 1x', () => {
    expect(clampLightboxTranslation(50, 400, 1)).toBe(0);
    expect(clampLightboxTranslation(150, 400, 2)).toBe(150);
    expect(clampLightboxTranslation(250, 400, 2)).toBe(200);
    expect(clampLightboxTranslation(-250, 400, 2)).toBe(-200);
  });

  it('clamps translation against the contained image size, not the letterbox', () => {
    expect(lightboxContainedSize(400, 800, 800, 400)).toEqual({ width: 400, height: 200 });
    expect(lightboxPanOverflow(800, 200, 2)).toBe(0);
    expect(clampLightboxTranslation(80, 800, 2, 200)).toBe(0);
    expect(lightboxContainedSize(400, 800, 400, 800)).toEqual({ width: 400, height: 800 });
    expect(clampLightboxTranslation(250, 400, 2, 400)).toBe(200);
    expect(lightboxContainedSize(400, 800, 0, 0)).toEqual({ width: 400, height: 800 });
  });

  it('reclamps leftover pan when contain size shrinks after natural size arrives', () => {
    expect(clampLightboxTranslation(80, 800, 2, 800)).toBe(80);
    expect(reclampLightboxPan(0, 80, 400, 800, 2, 400, 200)).toEqual({ x: 0, y: 0 });
    expect(reclampLightboxPan(250, 0, 400, 800, 2, 400, 800)).toEqual({ x: 200, y: 0 });
  });

  it('distinguishes reclamping the double-tap target from an in-flight intermediate', () => {
    expect(reclampLightboxPan(80, 0, 400, 800, 2, 400, 800)).toEqual({ x: 80, y: 0 });
    expect(reclampLightboxPan(150, 0, 400, 800, 2, 400, 800)).toEqual({ x: 150, y: 0 });
  });

  it('bakes pinch origin into translation so resetting origin does not jump', () => {
    expect(lightboxPinchOrigin(300, 400)).toBe(100);
    expect(bakeLightboxOrigin(40, 100, 2)).toBe(-60);
    expect(bakeLightboxOrigin(-60, 0, 2)).toBe(-60);
  });

  it('anchors a second pinch on the image point under the fingers', () => {
    expect(lightboxPinchAnchor(300, 400, 0, 1)).toBe(100);
    const anchor = lightboxPinchAnchor(200, 400, -195, 2.5);
    expect(anchor).toBeCloseTo(78, 9);
    const translate = compensateLightboxOrigin(-195, anchor, 2.5);
    for (const s of [2.5, 3, 4.2]) {
      expect(translate + anchor + s * (anchor - anchor)).toBeCloseTo(0, 9);
    }
    expect(translate + anchor + 2.5 * (10 - anchor)).toBeCloseTo(-195 + 2.5 * 10, 9);
  });

  it('keeps the pinch anchor under the fingers even when the pinch starts out of bounds', () => {
    const anchor = lightboxPinchAnchor(200, 400, 300, 2);
    expect(anchor).toBe(-150);
    const screenOfAnchor = (raw: number) => raw + anchor;
    const first = lightboxPinchTranslation(300, anchor, 2, 2, 0, 400, 400);
    expect(bakeLightboxOrigin(first, anchor, 2)).toBeCloseTo(300, 9);
    const at4 = lightboxPinchTranslation(300, anchor, 2, 4, 0, 400, 400);
    expect(screenOfAnchor(at4)).toBeCloseTo(0, 9);
    expect(screenOfAnchor(lightboxPinchTranslation(300, anchor, 2, 4, -25, 400, 400))).toBeCloseTo(-25, 9);
    const outward = screenOfAnchor(lightboxPinchTranslation(300, anchor, 2, 4, 25, 400, 400));
    expect(outward).toBeGreaterThan(0);
    expect(outward).toBeLessThan(25);
    const at3 = lightboxPinchTranslation(300, anchor, 2, 2.2, 0, 400, 400);
    const visual = bakeLightboxOrigin(at3, anchor, 2.2);
    expect(visual).toBeLessThanOrEqual(300 + 150 * 0.2 + 1e-9);
    expect(visual).toBeGreaterThan(lightboxPanOverflow(400, 400, 2.2));
  });

  it('compensates translation when applying a pinch origin onto an existing scale', () => {
    expect(compensateLightboxOrigin(-150, 100, LIGHTBOX_DOUBLE_TAP_SCALE)).toBe(0);
    expect(bakeLightboxOrigin(0, 100, LIGHTBOX_DOUBLE_TAP_SCALE)).toBe(-150);
    expect(compensateLightboxOrigin(0, 100, 1)).toBe(0);
  });

  it('rubber-bands the baked visual pan then compensates when origin is nonzero', () => {
    expect(rubberBandLightboxVisualPan(150, 0, 0, 0, 400, 800, 2, 400, 800)).toEqual({ x: 150, y: 0 });
    const next = rubberBandLightboxVisualPan(-200, 0, 100, 0, 400, 800, 2, 400, 800);
    const visual = bakeLightboxOrigin(next.x, 100, 2);
    expect(visual).toBeCloseTo(rubberBandLightboxTranslation(-300, 400, 2, 400), 9);
    expect(visual).toBeGreaterThan(-300);
    expect(visual).toBeLessThan(-200);
    expect(rubberBandLightboxVisualPan(250, 0, 100, 0, 400, 800, 2, 400, 800)).toEqual({ x: 250, y: 0 });
    expect(unrubberLightboxVisualPan(next.x, next.y, 100, 0, 400, 800, 2, 400, 800).x).toBeCloseTo(-200, 6);
  });

  it('double-tap zooms into the tap point and resets when returning to 1x', () => {
    expect(isLightboxZoomed(1)).toBe(false);
    expect(isLightboxZoomed(1.005)).toBe(false);
    expect(isLightboxZoomed(2.5)).toBe(true);
    expect(lightboxDoubleTapTranslate(300, 400, LIGHTBOX_DOUBLE_TAP_SCALE)).toBe(-150);
    expect(lightboxDoubleTapTranslate(300, 400, 1)).toBe(0);
  });

  it('dismisses on distance or fling velocity', () => {
    expect(shouldDismissLightbox(121, 0)).toBe(true);
    expect(shouldDismissLightbox(-121, 0)).toBe(true);
    expect(shouldDismissLightbox(20, 900)).toBe(true);
    expect(shouldDismissLightbox(20, 100)).toBe(false);
  });

  it('keeps single-tap slop tight enough that a pan is not a tap', () => {
    expect(LIGHTBOX_TAP_MAX_DISTANCE).toBeGreaterThan(0);
    expect(LIGHTBOX_TAP_MAX_DISTANCE).toBeLessThan(40);
  });

  it('never dismisses while zoomed, even past distance or fling', () => {
    expect(shouldDismissLightbox(200, 0, LIGHTBOX_DOUBLE_TAP_SCALE)).toBe(false);
    expect(shouldDismissLightbox(20, 900, 2)).toBe(false);
    expect(shouldDismissLightbox(200, 900, LIGHTBOX_MIN_SCALE)).toBe(true);
    expect(shouldDismissLightbox(200, 0, 1.005)).toBe(true);
  });

  it('fades the backdrop with drag progress', () => {
    expect(lightboxBackgroundOpacity(0, 800)).toBe(1);
    expect(lightboxBackgroundOpacity(200, 800)).toBeCloseTo(1 - 0.5 * 0.7);
    expect(lightboxBackgroundOpacity(4000, 800)).toBeCloseTo(0.3);
    expect(lightboxBackgroundOpacity(100, 0)).toBe(1);
  });

  it('double tap toggles between 1x and the zoom-in scale', () => {
    expect(nextDoubleTapScale(1)).toBe(LIGHTBOX_DOUBLE_TAP_SCALE);
    expect(nextDoubleTapScale(LIGHTBOX_DOUBLE_TAP_SCALE)).toBe(LIGHTBOX_MIN_SCALE);
    expect(nextDoubleTapScale(3.7)).toBe(LIGHTBOX_MIN_SCALE);
  });

  it('maps paging offset to a bounded index', () => {
    expect(lightboxPageIndex(0, 400, 3)).toBe(0);
    expect(lightboxPageIndex(410, 400, 3)).toBe(1);
    expect(lightboxPageIndex(9999, 400, 3)).toBe(2);
    expect(lightboxPageIndex(100, 0, 3)).toBe(0);
  });

  it('locates the initial page by url with a safe fallback', () => {
    expect(lightboxInitialIndex(['a', 'b', 'c'], 'b')).toBe(1);
    expect(lightboxInitialIndex(['a'], 'missing')).toBe(0);
    expect(lightboxInitialIndex(['a', 'b', 'c'], ' b ')).toBe(1);
    expect(lightboxInitialIndex(['a', ' b ', 'c'], 'b')).toBe(1);
  });

  it('hides the page label for single images', () => {
    expect(lightboxPageLabel(0, 1)).toBeNull();
    expect(lightboxPageLabel(1, 5)).toBe('2 / 5');
  });

  describe('lightboxImageLayers', () => {
    it('keeps the thumbnail while the original is still fetching', () => {
      expect(lightboxImageLayers({ fullUri: null, previewUri: 'file:///thumb.webp', fullLoaded: false }))
        .toEqual({ showPreview: true, showSpinner: false, showFailure: false });
    });

    it('keeps the thumbnail after the original url arrives but before it paints', () => {
      expect(lightboxImageLayers({
        fullUri: 'https://oss.example/full.png',
        previewUri: 'file:///thumb.webp',
        fullLoaded: false,
      })).toEqual({ showPreview: true, showSpinner: false, showFailure: false });
    });

    it('drops both layers only once the original has actually loaded', () => {
      expect(lightboxImageLayers({
        fullUri: 'https://oss.example/full.png',
        previewUri: 'file:///thumb.webp',
        fullLoaded: true,
      })).toEqual({ showPreview: false, showSpinner: false, showFailure: false });
    });

    it('falls back to a spinner when no thumbnail is available', () => {
      expect(lightboxImageLayers({ fullUri: null, previewUri: null, fullLoaded: false }))
        .toEqual({ showPreview: false, showSpinner: true, showFailure: false });
      expect(lightboxImageLayers({
        fullUri: 'https://oss.example/full.png',
        previewUri: null,
        fullLoaded: false,
      })).toEqual({ showPreview: false, showSpinner: true, showFailure: false });
    });

    it('ends in a failure state instead of spinning forever when the original cannot be retried', () => {
      expect(lightboxImageLayers({
        fullUri: 'https://cdn.example/broken.png',
        previewUri: null,
        fullLoaded: false,
        fullFailedTerminally: true,
      })).toEqual({ showPreview: false, showSpinner: false, showFailure: true });
    });

    it('prefers a usable thumbnail over the failure text', () => {
      expect(lightboxImageLayers({
        fullUri: 'https://oss.example/full.png',
        previewUri: 'file:///thumb.webp',
        fullLoaded: false,
        fullFailedTerminally: true,
      })).toEqual({ showPreview: true, showSpinner: false, showFailure: false });
    });

    it('keeps spinning while a retryable original is still self-healing', () => {
      expect(lightboxImageLayers({
        fullUri: 'https://oss.example/stale.png',
        previewUri: null,
        fullLoaded: false,
        fullFailedTerminally: false,
      })).toEqual({ showPreview: false, showSpinner: true, showFailure: false });
    });

    it('restores the spinner when the thumbnail itself failed to load', () => {
      expect(lightboxImageLayers({
        fullUri: null,
        previewUri: 'file:///thumb.webp',
        fullLoaded: false,
        previewFailed: true,
      })).toEqual({ showPreview: false, showSpinner: true, showFailure: false });
      expect(lightboxImageLayers({
        fullUri: 'https://oss.example/full.png',
        previewUri: 'file:///thumb.webp',
        fullLoaded: false,
        previewFailed: true,
      })).toEqual({ showPreview: false, showSpinner: true, showFailure: false });
      expect(lightboxImageLayers({
        fullUri: 'https://oss.example/full.png',
        previewUri: 'file:///thumb.webp',
        fullLoaded: true,
        previewFailed: true,
      })).toEqual({ showPreview: false, showSpinner: false, showFailure: false });
    });

    it('never trusts fullLoaded without a full uri', () => {
      expect(lightboxImageLayers({ fullUri: null, previewUri: 'file:///thumb.webp', fullLoaded: true }))
        .toEqual({ showPreview: true, showSpinner: false, showFailure: false });
      expect(lightboxImageLayers({ fullUri: null, previewUri: null, fullLoaded: true }))
        .toEqual({ showPreview: false, showSpinner: true, showFailure: false });
    });
  });

  it('allows sharing only for file and http(s) uris', () => {
    expect(canShareLightboxImage('file:///cache/a.png')).toBe(true);
    expect(canShareLightboxImage('https://oss.example/a.png')).toBe(true);
    expect(canShareLightboxImage('data:image/png;base64,xxx')).toBe(false);
    expect(canShareLightboxImage(null)).toBe(false);
  });
});
