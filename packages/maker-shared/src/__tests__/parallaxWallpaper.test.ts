import { describe, expect, it } from 'vitest';
import {
  clampParallaxIntensity,
  computeDepthFactor,
  computeParallaxLayerTransform,
  computeSafeLayerScale,
  createAdaptiveTiltState,
  dampParallaxInput,
  extractParallaxSceneWebpUrls,
  parseParallaxWallpaperScene,
  stepAdaptiveTilt,
} from '../parallaxWallpaper';

describe('parallaxWallpaper shared core', () => {
  it('parses both canonical camelCase and banana3 snake_case scene configs', () => {
    const parsed = parseParallaxWallpaperScene(
      {
        width: 1920,
        height: 1080,
        focal_length: 1400,
        base_zoom: 1.12,
        camera: {
          amp_x: 36,
          amp_y: 14,
          dolly_z: 40,
          yaw_deg: -1.2,
          breathe_amplitude: 0.2,
          breathe_period_sec: 12,
        },
        layers: [
          { file: 'layers/L1.webp', z: 2400, blur_sigma: 0.8 },
          {
            file: 'layers/L2.png',
            z: 960,
            motion: {
              bob_y: 6,
              bob_y_freq: 2,
              rot_deg: 0.8,
              rot_pivot: [0.5, 0.7],
              alpha_pulse: 0.15,
            },
          },
        ],
      },
      { fileMode: 'relative' },
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.focalLength).toBe(1400);
    expect(parsed!.baseZoom).toBe(1.12);
    expect(parsed!.camera.maxOffsetX).toBe(36);
    expect(parsed!.camera.maxTiltDeg).toBe(1.2);
    expect(parsed!.layers).toHaveLength(2);
    expect(parsed!.layers[0].blur).toBe(0.8);
    expect(parsed!.layers[1].motion).toMatchObject({
      bobY: 6,
      rotDeg: 0.8,
      rotPivot: [0.5, 0.7],
      alphaPulse: 0.15,
    });
  });

  it('rejects path traversal, remote URLs, empty layer lists, and excess layers', () => {
    const badInputs = [
      null,
      { layers: [] },
      { layers: [{ file: '../secret.webp', z: 1000 }] },
      { layers: [{ file: '/etc/passwd.webp', z: 1000 }] },
      { layers: [{ file: 'https://example.com/a.webp', z: 1000 }] },
      { layers: [{ file: 'L1.svg', z: 1000 }] },
      { layers: [{ file: 'L1.webp', z: 0 }] },
      {
        layers: Array.from({ length: 9 }, (_, index) => ({
          file: `L${index + 1}.webp`,
          z: 1000 + index * 100,
        })),
      },
    ];
    for (const candidate of badInputs) {
      expect(parseParallaxWallpaperScene(candidate, { fileMode: 'relative' })).toBeNull();
    }
    const cindyUrl = `cindy-media://client-wallpaper/${'a'.repeat(64)}.webp`;
    expect(
      parseParallaxWallpaperScene({ layers: [{ file: cindyUrl, z: 1200 }] }, { fileMode: 'relative' }),
    ).toBeNull();
    const stored = parseParallaxWallpaperScene(
      { poster: cindyUrl, layers: [{ file: cindyUrl, z: 1200 }] },
      { fileMode: 'cindy-media' },
    );
    expect(stored).not.toBeNull();
    expect(extractParallaxSceneWebpUrls(stored!)).toEqual([cindyUrl]);
  });

  it('shifts foreground layers further than distant layers and guarantees safe overscan', () => {
    const scene = parseParallaxWallpaperScene(
      {
        width: 1920,
        height: 1080,
        focalLength: 1400,
        baseZoom: 1.05,
        camera: { maxOffsetX: 30, maxOffsetY: 18, breatheAmplitude: 0, dollyZ: 0 },
        layers: [
          { file: 'L1.webp', z: 2600 },
          { file: 'L2.webp', z: 700 },
        ],
      },
      { fileMode: 'relative' },
    )!;
    const far = computeParallaxLayerTransform(scene, scene.layers[0], { x: 1, y: 0.5 }, 0, 1920, 1080);
    const near = computeParallaxLayerTransform(scene, scene.layers[1], { x: 1, y: 0.5 }, 0, 1920, 1080);
    expect(Math.abs(near.translateX)).toBeGreaterThan(Math.abs(far.translateX) * 2);
    expect(Math.abs(near.translateY)).toBeGreaterThan(Math.abs(far.translateY) * 2);
    expect(computeDepthFactor(1400, 700)).toBeGreaterThan(computeDepthFactor(1400, 2600));
    expect(computeSafeLayerScale(scene, scene.layers[1])).toBeGreaterThan(scene.baseZoom);
    const halfOverscanX = ((near.scale - 1) * 1920) / 2;
    expect(halfOverscanX).toBeGreaterThan(Math.abs(near.translateX));

    const zero = computeParallaxLayerTransform(scene, scene.layers[1], { x: 1, y: 1 }, 2, 1920, 1080, 0);
    expect(zero.translateX).toBeCloseTo(0, 6);
    expect(zero.translateY).toBeCloseTo(0, 6);
    expect(zero.scale).toBe(1);

    const boosted = computeParallaxLayerTransform(scene, scene.layers[1], { x: 1, y: 0.5 }, 0, 1920, 1080, 2);
    expect(Math.abs(boosted.translateX)).toBeCloseTo(Math.abs(near.translateX) * 2, 4);
    expect(boosted.scale).toBeGreaterThan(near.scale);
    expect(((boosted.scale - 1) * 1920) / 2).toBeGreaterThan(Math.abs(boosted.translateX));
    expect(clampParallaxIntensity(-1)).toBe(0);
    expect(clampParallaxIntensity(5)).toBe(2);
    expect(clampParallaxIntensity(Number.NaN)).toBe(1);
  });

  it('damps pointer input smoothly and tracks adaptive gyroscope resting posture', () => {
    const damped = dampParallaxInput({ x: 0, y: 0 }, { x: 1, y: -1 }, 0.05, 8);
    expect(damped.x).toBeGreaterThan(0.2);
    expect(damped.x).toBeLessThan(0.5);
    expect(damped.y).toBeLessThan(-0.2);

    let state = createAdaptiveTiltState();
    const init = stepAdaptiveTilt({ rollRad: 0.1, pitchRad: 0.7 }, state, 0.016);
    state = init.state;
    expect(init.input).toEqual({ x: 0, y: 0 });

    const tilted = stepAdaptiveTilt({ rollRad: 0.4, pitchRad: 0.7 }, state, 0.05);
    expect(tilted.input.x).toBeGreaterThan(0.15);
    expect(Math.abs(tilted.input.y)).toBeLessThan(0.05);

    let settled = tilted.state;
    for (let i = 0; i < 160; i++) {
      settled = stepAdaptiveTilt({ rollRad: 0.4, pitchRad: 0.7 }, settled, 0.1).state;
    }
    expect(Math.abs(settled.x)).toBeLessThan(0.08);
  });
});
