// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { createRequire } from 'node:module';
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const LIST_MODULE = require.resolve('@legendapp/list/react-native').replace('react-native.web.js', 'react-native.mjs');

type HostProps = { style?: unknown; children?: React.ReactNode };

function flatten(style: unknown): Record<string, unknown> {
  return Array.isArray(style) ? Object.assign({}, ...style.map(flatten)) : (style ?? {}) as Record<string, unknown>;
}

async function mountList(os: 'android' | 'ios') {
  class Value {
    current = 0;
    setValue(next: number) { this.current = next; }
  }
  const Host = React.forwardRef<HTMLDivElement, HostProps>(({ style, children }, ref) => {
    const { height } = flatten(style);
    return React.createElement('div', {
      ref, 'data-height': height instanceof Value ? 'animated' : typeof height === 'number' ? height : undefined,
    }, children);
  });
  // reset-modules: the list library reads Platform.OS once at module load
  vi.resetModules();
  vi.doMock('react', () => React);
  vi.doMock('react-native', () => ({
    Animated: { Value, View: Host, ScrollView: Host, event: () => () => {} },
    Dimensions: { get: () => ({ width: 400, height: 800 }) },
    I18nManager: { isRTL: false },
    PixelRatio: { get: () => 2, roundToNearestPixel: (value: number) => value },
    Platform: { OS: os },
    RefreshControl: Host,
    StyleSheet: { create: <T,>(styles: T) => styles, flatten },
    Text: Host,
    View: Host,
    unstable_batchedUpdates: (run: () => void) => run(),
  }));
  const { LegendList, useSyncLayout } = await import(LIST_MODULE) as {
    LegendList: React.ComponentType<Record<string, unknown>>;
    useSyncLayout(): () => void;
  };
  let syncLayout = () => {};
  const Row = () => {
    syncLayout = useSyncLayout();
    return null;
  };
  const list = (rows: number) => <LegendList
    data={Array.from({ length: rows }, (_, index) => ({ id: String(index) }))}
    keyExtractor={(item: { id: string }) => item.id}
    getFixedItemSize={() => 100}
    renderItem={() => <Row />}
    recycleItems={false}
  />;
  const view = render(list(3));
  await act(async () => { vi.advanceTimersByTime(100); });
  return {
    heights: () => [...view.container.querySelectorAll('[data-height]')].map(node => node.getAttribute('data-height')),
    resize: (rows: number) => act(async () => { view.rerender(list(rows)); }),
    syncLayout: () => act(async () => syncLayout()),
  };
}

beforeEach(() => { vi.useFakeTimers(); });

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('list content height', () => {
  it.each(['android', 'ios'] as const)('moves with the rows while an %s list reflows, then returns to the upstream path', async os => {
    const list = await mountList(os);
    expect(list.heights()).toContain('animated');
    await list.syncLayout();
    expect(list.heights()).toContain('300');
    await list.resize(5);
    expect(list.heights()).toContain('500');
    expect(list.heights()).not.toContain('animated');
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(list.heights()).toContain('animated');
  });

  it('restarts the hold when the panes move again, and stops with the list', async () => {
    const list = await mountList('android');
    await list.syncLayout();
    await act(async () => { vi.advanceTimersByTime(400); });
    await list.syncLayout();
    await act(async () => { vi.advanceTimersByTime(400); });
    expect(list.heights()).toContain('300');
    await act(async () => { vi.advanceTimersByTime(100); });
    expect(list.heights()).toContain('animated');
    await list.syncLayout();
    cleanup();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['android', 'ios'] as const)('keeps the upstream path on %s when nothing asks for a reflow', async os => {
    const list = await mountList(os);
    await list.resize(5);
    expect(list.heights()).toContain('animated');
  });
});
