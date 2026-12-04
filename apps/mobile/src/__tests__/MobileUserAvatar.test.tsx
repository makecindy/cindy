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
}));

vi.mock('react-native', async () => {
  const { createElement: h } = await import('react');
  const View = ({ children, style, testID }: { children?: ReactNode; style?: unknown; testID?: string }) =>
    h('div', { 'data-testid': testID, 'data-style': JSON.stringify(style) }, children);
  return {
    AppState: {
      addEventListener: (_event: string, listener: (state: string) => void) => {
        env.appStateListeners.add(listener);
        return { remove: () => env.appStateListeners.delete(listener) };
      },
    },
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
    Text: ({ children }: { children?: ReactNode }) => h('span', { 'data-testid': 'avatar.initial' }, children),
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
});
