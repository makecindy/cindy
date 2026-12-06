// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => ({ cachePath: vi.fn() }));

vi.mock('expo-image', () => ({
  Image: Object.assign((props: Record<string, unknown>) =>
    createElement('img', {
      src: (props.source as { uri?: string } | undefined)?.uri,
      'data-cache-key': (props.source as { cacheKey?: string } | undefined)?.cacheKey,
      'data-cache-policy': props.cachePolicy,
    }), { getCachePathAsync: captured.cachePath }),
}));
vi.mock('react-native', () => ({
  View: ({ children }: { children?: unknown }) => createElement('div', null, children as any),
  StyleSheet: { create: <T,>(s: T): T => s },
}));
vi.mock('lucide-react-native', () => ({ Puzzle: () => createElement('span', { 'data-testid': 'fallback' }) }));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: { surfaceChip: '#eee', textSecondary: '#666' } }),
  iconSize: { lg: 20, xxl: 32 },
  radius: { container: 12 },
}));

import { PluginMarketIcon, pluginMarketIconCacheKey } from '@/plugins/PluginMarketIcon';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('PluginMarketIcon disk caching', () => {
  let root: Root | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => root!.unmount());
      root = null;
    }
    captured.cachePath.mockReset();
  });

  it('keys expo-image memory-disk cache by content sha256 across signed URL rotations', async () => {
    const sha256 = 'a'.repeat(64);
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const item = {
      icon: {
        mimeType: 'image/png',
        sha256,
        sizeBytes: 1024,
        url: 'https://cdn.example.test/icon.png?sig=v1',
        expiresAt: future,
      },
    };
    const host = document.createElement('div');
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(PluginMarketIcon, { item, variant: 'row' }));
    });
    const img = host.querySelector('img');
    expect(img?.getAttribute('src')).toBe(item.icon.url);
    expect(img?.getAttribute('data-cache-key')).toBe(pluginMarketIconCacheKey(item, 'row'));
    expect(img?.getAttribute('data-cache-key')).toBe(`plugin-market-icon:row:${sha256}`);
    expect(img?.getAttribute('data-cache-policy')).toBe('memory-disk');
  });

  it('uses the native fallback on a miss and renders a cached image without an unexpired link', async () => {
    const host = document.createElement('div');
    root = createRoot(host);
    await act(async () => root!.render(createElement(PluginMarketIcon, { item: { icon: null }, variant: 'row' })));
    expect(host.querySelector('[data-testid="fallback"]')).not.toBeNull();
    const item = { icon: {
      mimeType: 'image/png', sha256: 'a'.repeat(64), sizeBytes: 1024,
      url: 'https://cdn.example.test/expired.png', expiresAt: '2000-01-01T00:00:00.000Z',
    } };
    captured.cachePath.mockResolvedValue('/cache/icon.png');
    await act(async () => root!.render(createElement(PluginMarketIcon, { item, variant: 'row' })));
    expect(captured.cachePath).toHaveBeenCalledWith(pluginMarketIconCacheKey(item, 'row'));
    expect(host.querySelector('img')?.getAttribute('src')).toBe('file:///cache/icon.png');
  });
});
