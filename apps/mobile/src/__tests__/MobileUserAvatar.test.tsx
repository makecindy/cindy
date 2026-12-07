// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MobileUserAvatar } from '@/components/MobileUserAvatar';
import { localNetworkStore } from '@/device-link/localNetworkStatus';

const env = vi.hoisted(() => ({
  appStateListeners: new Set<(state: string) => void>(),
  lastImageProps: null as Record<string, unknown> | null,
  imageMounts: 0,
  platform: { OS: 'ios' as 'ios' | 'android' | 'web', Version: '26.0' as string | number },
}));

vi.mock('react-native', async () => {
  const { createElement: h } = await import('react');
  const View = ({
    children,
    shouldRasterizeIOS,
    style,
    testID,
  }: {
    children?: ReactNode;
    shouldRasterizeIOS?: boolean;
    style?: unknown;
    testID?: string;
  }) => h('div', {
    'data-testid': testID,
    'data-rasterize': shouldRasterizeIOS ? 'true' : undefined,
    'data-style': JSON.stringify(style),
  }, children);
  return {
    AppState: {
      addEventListener: (_event: string, listener: (state: string) => void) => {
        env.appStateListeners.add(listener);
        return { remove: () => env.appStateListeners.delete(listener) };
      },
    },
    Platform: env.platform,
    StyleSheet: {
      create: <T,>(styles: T): T => styles,
      hairlineWidth: 1,
    },
    View,
  };
});

vi.mock('expo-image', async () => {
  const { createElement: h, useEffect } = await import('react');
  return {
    Image: (props: Record<string, unknown>) => {
      env.lastImageProps = props;
      useEffect(() => {
        env.imageMounts += 1;
      }, []);
      const source = props.source as { uri?: string } | undefined;
      return h('img', {
        src: source?.uri,
        'data-cache-policy': props.cachePolicy,
        'data-content-fit': props.contentFit,
        'data-recycling-key': props.recyclingKey,
      });
    },
  };
});

vi.mock('@/components/AppText', async () => {
  const { createElement: h } = await import('react');
  return {
    Text: ({ children, style }: { children?: ReactNode; style?: unknown }) =>
      h('span', { 'data-testid': 'avatar.initial', 'data-style': JSON.stringify(style) }, children),
  };
});

vi.mock('@/theme', async () => {
  const { lightColors } = await import('@/theme/tokens');
  return {
    useThemedStyles: (make: (colors: typeof lightColors) => unknown) => make(lightColors),
  };
});

function mount() {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const node = document.createElement('div');
  const root = createRoot(node);
  return { node, root, unmount: () => act(async () => root.unmount()) };
}

describe('MobileUserAvatar', () => {
  beforeEach(() => {
    env.appStateListeners.clear();
    env.lastImageProps = null;
    env.imageMounts = 0;
    env.platform.OS = 'ios';
    env.platform.Version = '26.0';
    localNetworkStore.update({ type: 'WIFI', isConnected: true, isInternetReachable: true });
  });

  afterEach(() => {
    localNetworkStore.update({ type: 'WIFI', isConnected: true, isInternetReachable: true });
  });

  it('uses expo-image with memory-disk caching and falls back cleanly to monogram on error or blank url', async () => {
    const onPhotoVisibleChange = vi.fn();
    const { node, root, unmount } = mount();
    try {
      await act(async () => {
        root.render(
          <MobileUserAvatar
            imageUrl="https://cdn.example.com/avatar.png"
            name="Dash"
            transparentSurface
            onPhotoVisibleChange={onPhotoVisibleChange}
            testID="avatar"
          />,
        );
      });
      const img = node.querySelector('img');
      expect(img?.getAttribute('src')).toBe('https://cdn.example.com/avatar.png');
      expect(img?.getAttribute('data-cache-policy')).toBe('memory-disk');
      expect(img?.getAttribute('data-content-fit')).toBe('cover');
      expect(img?.getAttribute('data-recycling-key')).toBe('https://cdn.example.com/avatar.png');
      expect(node.querySelector('[data-testid="avatar.initial"]')).toBeNull();
      expect(onPhotoVisibleChange).toHaveBeenLastCalledWith(true);
      // Happy path registers zero AppState listeners.
      expect(env.appStateListeners.size).toBe(0);

      // Simulate image load failure (offline cold start / cache miss / expired URL):
      // never leave an empty ring — show the monogram initial with transparent glass surface.
      await act(async () => {
        (env.lastImageProps?.onError as (() => void) | undefined)?.();
      });
      expect(node.querySelector('img')).toBeNull();
      expect(node.querySelector('[data-testid="avatar.initial"]')?.textContent).toBe('D');
      expect(node.querySelector('[data-testid="avatar"]')?.getAttribute('data-style')).toContain('"backgroundColor":"transparent"');
      expect(onPhotoVisibleChange).toHaveBeenLastCalledWith(false);

      // Whitespace-only URL immediately renders the initial without mounting ExpoImage.
      await act(async () => {
        root.render(<MobileUserAvatar imageUrl="   " name="Cindy" testID="avatar" />);
      });
      expect(node.querySelector('img')).toBeNull();
      expect(node.querySelector('[data-testid="avatar.initial"]')?.textContent).toBe('C');
    } finally {
      await unmount();
    }
  });

  it('retries a failed avatar once on connection/network/foreground recovery with a bounded cap and resets on URL change', async () => {
    const { node, root, unmount } = mount();
    try {
      localNetworkStore.update({ type: 'NONE', isConnected: false, isInternetReachable: false });
      await act(async () => {
        root.render(
          <MobileUserAvatar
            imageUrl="https://cdn.example.com/flaky.png"
            name="Dash"
            retryOnline={false}
          />,
        );
      });
      expect(env.imageMounts).toBe(1);

      // First failure falls back to initial and attaches the AppState recovery listener.
      await act(async () => { (env.lastImageProps?.onError as (() => void) | undefined)?.(); });
      expect(node.querySelector('img')).toBeNull();
      expect(env.appStateListeners.size).toBe(1);

      // Recovery 1: connection turns online (`retryOnline: false -> true`) retries cleanly.
      await act(async () => {
        root.render(
          <MobileUserAvatar
            imageUrl="https://cdn.example.com/flaky.png"
            name="Dash"
            retryOnline
          />,
        );
      });
      expect(node.querySelector('img')).not.toBeNull();
      expect(env.imageMounts).toBe(2);

      // Fail again, then recover via local network becoming available (retry 2).
      await act(async () => { (env.lastImageProps?.onError as (() => void) | undefined)?.(); });
      expect(node.querySelector('img')).toBeNull();
      await act(async () => {
        localNetworkStore.update({ type: 'WIFI', isConnected: true, isInternetReachable: true });
      });
      expect(node.querySelector('img')).not.toBeNull();
      expect(env.imageMounts).toBe(3);

      // Fail a third time: auto-retry budget (2) is exhausted, so foregrounding must not loop forever.
      await act(async () => { (env.lastImageProps?.onError as (() => void) | undefined)?.(); });
      expect(node.querySelector('img')).toBeNull();
      expect(env.appStateListeners.size).toBe(0);
      await act(async () => {
        for (const listener of env.appStateListeners) listener('active');
      });
      expect(node.querySelector('img')).toBeNull();
      expect(env.imageMounts).toBe(3);

      // Changing the avatar URL resets the failure & retry budget.
      await act(async () => {
        root.render(
          <MobileUserAvatar
            imageUrl="https://cdn.example.com/updated.png"
            name="Dash"
            retryOnline
          />,
        );
      });
      expect(node.querySelector('img')?.getAttribute('src')).toBe('https://cdn.example.com/updated.png');
      expect(env.imageMounts).toBe(4);
    } finally {
      await unmount();
    }
  });

  it('retries when AppState returns to active after a failure and resets retry budget after a successful load', async () => {
    const { node, root, unmount } = mount();
    try {
      await act(async () => {
        root.render(<MobileUserAvatar imageUrl="https://cdn.example.com/recover.png" name="Dash" />);
      });
      await act(async () => { (env.lastImageProps?.onError as (() => void) | undefined)?.(); });
      expect(node.querySelector('img')).toBeNull();
      expect(env.appStateListeners.size).toBe(1);

      await act(async () => {
        for (const listener of env.appStateListeners) listener('active');
      });
      expect(node.querySelector('img')).not.toBeNull();
      expect(env.imageMounts).toBe(2);
      // Successful load resets retry budget without remounting ExpoImage (no flicker).
      await act(async () => { (env.lastImageProps?.onLoad as (() => void) | undefined)?.(); });
      expect(env.imageMounts).toBe(2);
      expect(env.appStateListeners.size).toBe(0);
    } finally {
      await unmount();
    }
  });

  // 测试价值
  // - 生产入口与可观察结果：经 MobileUserAvatar 验证请求进行中收到网络/连接恢复信号、随后才触发 onError 时仍能自动重挂载图片，且多次信号合并受有界重试上限约束、URL 同帧切换不误触发额外重试。
  // - Bug／规则依据：PR #15577 review thread PRRT_kwDOTgdRUs6_vTPr（网络或 retryOnline 先恢复、旧请求后报错导致卡死在首字母）。
  // - 现有覆盖缺口：原有测试仅覆盖先 onError 再恢复的顺序，未覆盖先恢复后 onError 的交错时序与同帧 URL 切换边界。
  // - 最小失败输入与 tier：offline 挂载 → online 恢复 → 触发旧请求 onError；unit (jsdom)。
  it('remembers recovery edges that arrive while a load is in flight and applies them when that attempt later fails', async () => {
    const { node, root, unmount } = mount();
    try {
      localNetworkStore.update({ type: 'NONE', isConnected: false, isInternetReachable: false });
      await act(async () => {
        root.render(
          <MobileUserAvatar
            imageUrl="https://cdn.example.com/slow-fail.png"
            name="Dash"
            retryOnline={false}
          />,
        );
      });
      expect(env.imageMounts).toBe(1);

      // Both network availability and retryOnline recover BEFORE the in-flight request rejects.
      // They coalesce into a single bounded retry rather than burning the whole budget.
      await act(async () => {
        localNetworkStore.update({ type: 'WIFI', isConnected: true, isInternetReachable: true });
        root.render(
          <MobileUserAvatar
            imageUrl="https://cdn.example.com/slow-fail.png"
            name="Dash"
            retryOnline
          />,
        );
      });
      expect(env.imageMounts).toBe(1);

      // The in-flight attempt now fails: it consumes the pending recovery signal and retries immediately.
      await act(async () => {
        (env.lastImageProps?.onError as (() => void) | undefined)?.();
      });
      expect(node.querySelector('img')).not.toBeNull();
      expect(env.imageMounts).toBe(2);

      // Retry 1 receives another retryOnline rising edge while in flight, then fails → retry 2.
      await act(async () => {
        root.render(
          <MobileUserAvatar
            imageUrl="https://cdn.example.com/slow-fail.png"
            name="Dash"
            retryOnline={false}
          />,
        );
      });
      await act(async () => {
        root.render(
          <MobileUserAvatar
            imageUrl="https://cdn.example.com/slow-fail.png"
            name="Dash"
            retryOnline
          />,
        );
      });
      await act(async () => {
        (env.lastImageProps?.onError as (() => void) | undefined)?.();
      });
      expect(node.querySelector('img')).not.toBeNull();
      expect(env.imageMounts).toBe(3);

      // Retry 2 exhausts MAX_AUTO_RETRIES (2): even if another recovery arrives in flight, failing falls back to initials.
      await act(async () => {
        localNetworkStore.update({ type: 'NONE', isConnected: false, isInternetReachable: false });
      });
      await act(async () => {
        localNetworkStore.update({ type: 'WIFI', isConnected: true, isInternetReachable: true });
      });
      await act(async () => {
        (env.lastImageProps?.onError as (() => void) | undefined)?.();
      });
      expect(node.querySelector('img')).toBeNull();
      expect(node.querySelector('[data-testid="avatar.initial"]')?.textContent).toBe('D');
      expect(env.imageMounts).toBe(3);

      // Switching to a new URL in the same render as retryOnline false -> true must NOT pre-arm
      // a pending retry for the brand-new URL (a genuinely broken new URL falls back immediately).
      await act(async () => {
        root.render(
          <MobileUserAvatar
            imageUrl="https://cdn.example.com/slow-fail.png"
            name="Dash"
            retryOnline={false}
          />,
        );
      });
      await act(async () => {
        root.render(
          <MobileUserAvatar
            imageUrl="https://cdn.example.com/fresh-404.png"
            name="Dash"
            retryOnline
          />,
        );
      });
      expect(env.imageMounts).toBe(4);
      await act(async () => {
        (env.lastImageProps?.onError as (() => void) | undefined)?.();
      });
      expect(node.querySelector('img')).toBeNull();
      expect(env.imageMounts).toBe(4);
    } finally {
      await unmount();
    }
  });

  // 测试价值
  // - 生产入口与可观察结果：经 MobileUserAvatar 验证切换 URL、ABA 切回原 URL 或重试重挂载后，旧 ExpoImage 实例迟到的 onError/onLoad 不会误改当前头像显示状态。
  // - Bug／规则依据：PR #15577 review thread PRRT_kwDOTgdRUs6_z-Y0（旧图片回调污染新头像状态）。
  // - 现有覆盖缺口：原有测试每次只在最新一次挂载实例上触发回调，未模拟跨 URL 或跨重试代次的迟到回调。
  // - 最小失败输入与 tier：挂载 URL A 后切换 URL B，再调用旧 A 的 onError/onLoad；unit (jsdom)。
  it('ignores late onError and onLoad callbacks from superseded image instances across URL changes, ABA switches, and retries', async () => {
    const onPhotoVisibleChange = vi.fn();
    const { node, root, unmount } = mount();
    try {
      await act(async () => {
        root.render(
          <MobileUserAvatar
            imageUrl="https://cdn.example.com/avatar-a.png"
            name="Dash"
            onPhotoVisibleChange={onPhotoVisibleChange}
          />,
        );
      });
      const staleAOnError = env.lastImageProps?.onError as (() => void) | undefined;
      const staleAOnLoad = env.lastImageProps?.onLoad as (() => void) | undefined;
      expect(staleAOnError).toBeTypeOf('function');
      expect(staleAOnLoad).toBeTypeOf('function');

      // Switch to avatar B: a late onError from A must NOT mark B as failed.
      await act(async () => {
        root.render(
          <MobileUserAvatar
            imageUrl="https://cdn.example.com/avatar-b.png"
            name="Dash"
            onPhotoVisibleChange={onPhotoVisibleChange}
          />,
        );
      });
      await act(async () => {
        staleAOnError?.();
      });
      expect(node.querySelector('img')?.getAttribute('src')).toBe('https://cdn.example.com/avatar-b.png');
      expect(node.querySelector('[data-testid="avatar.initial"]')).toBeNull();

      // If B genuinely fails, a late onLoad from A must NOT clear B's failure fallback.
      const bOnError = env.lastImageProps?.onError as (() => void) | undefined;
      await act(async () => {
        bOnError?.();
      });
      expect(node.querySelector('img')).toBeNull();
      await act(async () => {
        staleAOnLoad?.();
      });
      expect(node.querySelector('img')).toBeNull();
      expect(node.querySelector('[data-testid="avatar.initial"]')?.textContent).toBe('D');

      // Switch back to avatar A (ABA): the original generation's late onError must NOT fail the new A mount.
      await act(async () => {
        root.render(
          <MobileUserAvatar
            imageUrl="https://cdn.example.com/avatar-a.png"
            name="Dash"
            onPhotoVisibleChange={onPhotoVisibleChange}
          />,
        );
      });
      expect(node.querySelector('img')?.getAttribute('src')).toBe('https://cdn.example.com/avatar-a.png');
      await act(async () => {
        staleAOnError?.();
      });
      expect(node.querySelector('img')?.getAttribute('src')).toBe('https://cdn.example.com/avatar-a.png');

      // Same URL retry: late onError from the previous attempt must NOT fail the freshly retried mount.
      const secondAOnError = env.lastImageProps?.onError as (() => void) | undefined;
      await act(async () => {
        secondAOnError?.();
      });
      expect(node.querySelector('img')).toBeNull();
      await act(async () => {
        for (const listener of env.appStateListeners) listener('active');
      });
      expect(node.querySelector('img')?.getAttribute('src')).toBe('https://cdn.example.com/avatar-a.png');
      await act(async () => {
        secondAOnError?.();
      });
      expect(node.querySelector('img')?.getAttribute('src')).toBe('https://cdn.example.com/avatar-a.png');
    } finally {
      await unmount();
    }
  });

  // 依据：离线与重连中头像采用无外框纯黑白表现（2026-12-07），需同时兼容 iOS CoreAnimation 隔离、Android 10+ 混合模式、Android < 10 降级与首字母回退。
  // 覆盖缺口：此前缺少 monochrome 层渲染与旧版 Android 降级回归，若在 API < 29 仍挂实色饱和度层会把照片盖成纯灰块。
  // 最小失败输入：monochrome=true 分别在 iOS 照片、Android API 28 照片及加载失败回退首字母态渲染。
  // tier: unit
  it('renders isolated monochrome saturation on iOS/Android 10+, degrades without opaque tint on Android < 10, and mutes monograms', async () => {
    const { node, root, unmount } = mount();
    try {
      await act(async () => {
        root.render(
          <MobileUserAvatar
            imageUrl="https://cdn.example.com/avatar.png"
            name="Dash"
            monochrome
            testID="avatar"
          />,
        );
      });
      const container = node.querySelector('[data-testid="avatar"]');
      expect(container?.getAttribute('data-rasterize')).toBe('true');
      expect(container?.getAttribute('data-style')).toContain('"isolation":"isolate"');
      const desaturate = node.querySelector('[data-testid="avatar.monochromeDesaturate"]');
      expect(desaturate?.getAttribute('data-style')).toContain('"mixBlendMode":"saturation"');
      expect(node.querySelector('[data-testid="avatar.monochromeVeil"]')).not.toBeNull();

      // Photo failure switches to monogram veil + muted initial ink and releases rasterization/saturation overlay.
      await act(async () => {
        (env.lastImageProps?.onError as (() => void) | undefined)?.();
      });
      expect(node.querySelector('[data-testid="avatar.monochromeDesaturate"]')).toBeNull();
      expect(container?.getAttribute('data-rasterize')).toBeNull();
      expect(node.querySelector('[data-testid="avatar.monochromeVeil"]')).not.toBeNull();
      expect(node.querySelector('[data-testid="avatar.initial"]')?.getAttribute('data-style')).toContain('#858581');

      // Android API 28 lacks BlendMode.SATURATION: omit the opaque gray overlay and fall back to image opacity.
      env.platform.OS = 'android';
      env.platform.Version = 28;
      await act(async () => {
        root.render(
          <MobileUserAvatar
            imageUrl="https://cdn.example.com/android-old.png"
            name="Dash"
            monochrome
            testID="avatar"
          />,
        );
      });
      expect(node.querySelector('[data-testid="avatar.monochromeDesaturate"]')).toBeNull();
      expect(node.querySelector('[data-testid="avatar.monochromeVeil"]')).not.toBeNull();
      expect(JSON.stringify(env.lastImageProps?.style)).toContain('"opacity":0.48');

      // Restoring connected state (monochrome=false) removes all monochrome overlays cleanly.
      env.platform.OS = 'ios';
      env.platform.Version = '26.0';
      await act(async () => {
        root.render(
          <MobileUserAvatar
            imageUrl="https://cdn.example.com/android-old.png"
            name="Dash"
            monochrome={false}
            testID="avatar"
          />,
        );
      });
      expect(node.querySelector('[data-testid="avatar.monochromeDesaturate"]')).toBeNull();
      expect(node.querySelector('[data-testid="avatar.monochromeVeil"]')).toBeNull();
      expect(container?.getAttribute('data-rasterize')).toBeNull();
    } finally {
      await unmount();
    }
  });
});
