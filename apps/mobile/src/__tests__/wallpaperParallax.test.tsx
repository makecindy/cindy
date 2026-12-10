// @vitest-environment jsdom
import Module from 'node:module';
import { act, render } from '@testing-library/react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ParallaxWallpaperScene } from '@cindy/maker-shared/parallax-wallpaper';
import { palettes } from '@/theme/tokens';
import type { MobileParallaxSceneAsset, WallpaperChoice } from '@/theme/wallpaper';

const mockState = vi.hoisted(() => ({
  looping: true,
  focused: true,
  sensorAvailable: true,
  sensorValue: { qw: 1, qx: 0, qy: 0, qz: 0, yaw: 0, pitch: 0, roll: 0, interfaceOrientation: 0 },
  unregister: vi.fn(),
  reactions: [] as Array<{ prepare: () => unknown; react: (value: unknown) => void }>,
  styleFns: [] as Array<() => Record<string, unknown>>,
}));

vi.mock('@/theme/ThemeProvider', () => ({
  useTheme: () => ({ mode: 'dark' as const, colors: palettes.dark }),
}));
vi.mock('@/hooks/useLoopingAnimation', () => ({
  useLoopingAnimation: (enabled: boolean) => enabled && mockState.looping,
}));
vi.mock('expo-router/react-navigation', () => ({
  useIsFocused: () => mockState.focused,
}));
vi.mock('@/platform/AdaptiveWindowContext', () => ({
  useAdaptiveWindow: () => ({ width: 390, height: 844, insets: { top: 0 } }),
}));
vi.mock('react-native-reanimated', () => {
  const AnimatedImage = ({ style, source }: any) => {
    const flattened = Object.assign({}, ...[style].flat(2));
    return (
      <div
        data-parallax-layer
        data-src={typeof source === 'object' ? source.uri : String(source)}
        data-transform={JSON.stringify(flattened.transform ?? [])}
      />
    );
  };
  return {
    default: { Image: AnimatedImage },
    SensorType: { ROTATION: 5 },
    IOSReferenceFrame: { XArbitraryZVertical: 0 },
    useAnimatedSensor: () => ({
      sensor: {
        get value() {
          return mockState.sensorValue;
        },
      },
      unregister: mockState.unregister,
      isAvailable: mockState.sensorAvailable,
      config: {},
    }),
    useSharedValue: (initial: unknown) => {
      const box = { value: initial };
      return box;
    },
    useAnimatedReaction: (prepare: () => unknown, react: (value: unknown) => void) => {
      mockState.reactions.push({ prepare, react });
    },
    useAnimatedStyle: (fn: () => Record<string, unknown>) => {
      mockState.styleFns.push(fn);
      return fn();
    },
  };
});
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  StyleSheet: { absoluteFill: {} },
  Image: () => <div data-poster />,
  View: ({ children, onLayout, testID }: any) => {
    if (onLayout) {
      queueMicrotask(() => onLayout({ nativeEvent: { layout: { width: 390, height: 844 } } }));
    }
    return <div data-testid={testID}>{children}</div>;
  },
}));

const load = Module.prototype.require;
beforeAll(() => {
  vi.spyOn(Module.prototype, 'require').mockImplementation(function (this: NodeJS.Module, id: string) {
    if (id === 'react-native-safe-area-context') {
      return { SafeAreaListener: ({ children }: any) => <div>{children}</div> };
    }
    if (id === 'expo-blur') {
      return { BlurTargetView: 'div', BlurView: () => <div data-blur /> };
    }
    if (id === './WallpaperParallax') {
      return { WallpaperParallax };
    }
    if (/\.(?:webp|jpg|png|mp4)$/.test(id)) {
      return id;
    }
    return load.call(this, id);
  });
});
afterAll(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  mockState.looping = true;
  mockState.focused = true;
  mockState.sensorAvailable = true;
  mockState.sensorValue = { qw: 1, qx: 0, qy: 0, qz: 0, yaw: 0, pitch: 0, roll: 0, interfaceOrientation: 0 };
  mockState.unregister.mockReset();
  mockState.reactions.length = 0;
  mockState.styleFns.length = 0;
});

import { WallpaperParallax } from '@/theme/WallpaperParallax';
import { WallpaperBackdrop } from '@/theme/WallpaperBackdrop';
import { wallpaperSources, type SceneId } from '@/theme/wallpaper';
import * as parallaxCdnCache from '@/theme/parallaxCdnCache';

const scene: ParallaxWallpaperScene = {
  version: 1,
  width: 1920,
  height: 1080,
  focus: 0.5,
  focalLength: 1400,
  baseZoom: 1.08,
  camera: {
    maxOffsetX: 30,
    maxOffsetY: 18,
    maxTiltDeg: 0.6,
    dollyZ: 0,
    breatheAmplitude: 0,
    breathePeriodSec: 14,
  },
  layers: [
    { file: 'L1.webp', z: 2400 },
    { file: 'L2.webp', z: 700 },
  ],
};

const sceneAsset: MobileParallaxSceneAsset = {
  scene,
  layers: [
    { source: { uri: 'file:///scene/L1.webp' }, z: 2400 },
    { source: { uri: 'file:///scene/L2.webp' }, z: 700 },
  ],
};

describe('Mobile WallpaperParallax gyroscope renderer', () => {
  it('drives depth-ordered transforms from gyroscope rotation and unregisters on unmount', () => {
    const view = render(<WallpaperParallax sceneAsset={sceneAsset} width={1500} height={844} />);
    expect(view.container.querySelectorAll('[data-parallax-layer]')).toHaveLength(2);
    expect(mockState.reactions).toHaveLength(1);
    expect(mockState.styleFns).toHaveLength(2);

    const { prepare, react } = mockState.reactions[0];
    act(() => {
      mockState.sensorValue = { ...mockState.sensorValue, roll: 0.05, pitch: 0.6 };
      react(prepare());
      mockState.sensorValue = { ...mockState.sensorValue, roll: 0.4, pitch: 0.6 };
      react(prepare());
    });

    const farTransform = mockState.styleFns[0]().transform as Array<Record<string, number>>;
    const nearTransform = mockState.styleFns[1]().transform as Array<Record<string, number>>;
    const farX = farTransform.find((entry) => 'translateX' in entry)!.translateX;
    const nearX = nearTransform.find((entry) => 'translateX' in entry)!.translateX;
    expect(farX).toBeLessThan(0);
    expect(nearX).toBeLessThan(farX * 2);

    view.unmount();
    expect(mockState.unregister).toHaveBeenCalledOnce();
  });

  it('pauses sensor and renders nothing when looping animation or focus is disabled', () => {
    mockState.looping = false;
    const view = render(<WallpaperParallax sceneAsset={sceneAsset} width={1500} height={844} />);
    expect(view.container.querySelectorAll('[data-parallax-layer]')).toHaveLength(0);
    view.unmount();
  });

  it('mounts WallpaperParallax inside WallpaperBackdrop for dynamic custom parallax scenes', async () => {
    const choice: WallpaperChoice = {
      selected: 'custom',
      dynamic: true,
      custom: {
        id: '11111111-1111-4111-8111-111111111111',
        width: 1920,
        height: 1080,
        video: null,
        parallax: true,
        imageUri: 'file:///scene/poster.jpg',
        videoUri: null,
        parallaxScene: sceneAsset,
      },
      appearance: { visibility: 50, blur: 0 },
    };
    const view = render(<WallpaperBackdrop choice={choice} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(view.container.querySelector('[data-testid="wallpaper.parallax"]')).not.toBeNull();
    expect(view.container.querySelectorAll('[data-parallax-layer]')).toHaveLength(2);
    view.unmount();
  });

  it('scales gyro parallax travel with intensity and downloads built-in parallax scenes via CDN', async () => {
    for (const id of Object.keys(wallpaperSources) as SceneId[]) {
      expect(wallpaperSources[id].parallax).toBeUndefined();
      expect(parallaxCdnCache.hasBuiltinMobileParallax(id)).toBe(true);
    }

    const base = render(
      <WallpaperParallax sceneAsset={sceneAsset} width={1500} height={844} intensity={1} />,
    );
    act(() => {
      const { prepare, react } = mockState.reactions[0];
      mockState.sensorValue = { ...mockState.sensorValue, roll: 0.05, pitch: 0.6 };
      react(prepare());
      mockState.sensorValue = { ...mockState.sensorValue, roll: 0.4, pitch: 0.6 };
      react(prepare());
    });
    const baseNear = (mockState.styleFns[1]().transform as Array<Record<string, number>>).find(
      (entry) => 'translateX' in entry,
    )!.translateX;
    base.unmount();

    mockState.reactions.length = 0;
    mockState.styleFns.length = 0;
    const boosted = render(
      <WallpaperParallax sceneAsset={sceneAsset} width={1500} height={844} intensity={2} />,
    );
    act(() => {
      const { prepare, react } = mockState.reactions[0];
      mockState.sensorValue = { ...mockState.sensorValue, roll: 0.05, pitch: 0.6 };
      react(prepare());
      mockState.sensorValue = { ...mockState.sensorValue, roll: 0.4, pitch: 0.6 };
      react(prepare());
    });
    const boostedNear = (mockState.styleFns[1]().transform as Array<Record<string, number>>).find(
      (entry) => 'translateX' in entry,
    )!.translateX;
    expect(boostedNear).toBeCloseTo(baseNear * 2, 1);
    boosted.unmount();

    const zero = render(
      <WallpaperParallax sceneAsset={sceneAsset} width={1500} height={844} intensity={0} />,
    );
    expect(zero.container.querySelectorAll('[data-parallax-layer]')).toHaveLength(0);
    zero.unmount();

    const ensureSpy = vi
      .spyOn(parallaxCdnCache, 'ensureMobileParallaxScene')
      .mockResolvedValueOnce(sceneAsset);
    const builtinView = render(
      <WallpaperBackdrop
        choice={{
          selected: 'cindy-scarlet-stroll',
          dynamic: false,
          motion: 'parallax',
          custom: null,
          appearance: { visibility: 60, blur: 0, parallaxIntensity: 150 },
        }}
      />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ensureSpy).toHaveBeenCalledWith('cindy-scarlet-stroll');
    expect(builtinView.container.querySelector('[data-testid="wallpaper.parallax"]')).not.toBeNull();
    expect(builtinView.container.querySelectorAll('[data-parallax-layer]')).toHaveLength(2);
    builtinView.unmount();
    ensureSpy.mockRestore();
  });
});
