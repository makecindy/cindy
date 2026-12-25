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
      expect(env.appStateListeners.size).toBe(0);

      await act(async () => {
        (env.lastImageProps?.onError as (() => void) | undefined)?.();
      });
      expect(node.querySelector('img')).toBeNull();
      expect(node.querySelector('[data-testid="avatar.initial"]')?.textContent).toBe('D');
      expect(node.querySelector('[data-testid="avatar"]')?.getAttribute('data-style')).toContain('"backgroundColor":"transparent"');
      expect(onPhotoVisibleChange).toHaveBeenLastCalledWith(false);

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

      await act(async () => { (env.lastImageProps?.onError as (() => void) | undefined)?.(); });
      expect(node.querySelector('img')).toBeNull();
      expect(env.appStateListeners.size).toBe(1);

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

      await act(async () => { (env.lastImageProps?.onError as (() => void) | undefined)?.(); });
      expect(node.querySelector('img')).toBeNull();
      await act(async () => {
        localNetworkStore.update({ type: 'WIFI', isConnected: true, isInternetReachable: true });
      });
      expect(node.querySelector('img')).not.toBeNull();
      expect(env.imageMounts).toBe(3);

      await act(async () => { (env.lastImageProps?.onError as (() => void) | undefined)?.(); });
      expect(node.querySelector('img')).toBeNull();
      expect(env.appStateListeners.size).toBe(0);
      await act(async () => {
        for (const listener of env.appStateListeners) listener('active');
      });
      expect(node.querySelector('img')).toBeNull();
      expect(env.imageMounts).toBe(3);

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
      await act(async () => { (env.lastImageProps?.onLoad as (() => void) | undefined)?.(); });
      expect(env.imageMounts).toBe(2);
      expect(env.appStateListeners.size).toBe(0);
    } finally {
      await unmount();
    }
  });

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

      await act(async () => {
        (env.lastImageProps?.onError as (() => void) | undefined)?.();
      });
      expect(node.querySelector('img')).not.toBeNull();
      expect(env.imageMounts).toBe(2);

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

      await act(async () => {
        (env.lastImageProps?.onError as (() => void) | undefined)?.();
      });
      expect(node.querySelector('[data-testid="avatar.monochromeDesaturate"]')).toBeNull();
      expect(container?.getAttribute('data-rasterize')).toBeNull();
      expect(node.querySelector('[data-testid="avatar.monochromeVeil"]')).not.toBeNull();
      expect(node.querySelector('[data-testid="avatar.initial"]')?.getAttribute('data-style')).toContain('#858581');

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
