// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useModelImageInputOverride } from './useModelImageInputOverride';

vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));

it('reports a committed override as successful after its view becomes stale', async () => {
  let resolveWrite!: (value: { value: boolean | null; mixed: boolean }) => void;
  const setOverride = vi.fn(() => new Promise<{ value: boolean | null; mixed: boolean }>(resolve => {
    resolveWrite = resolve;
  }));
  const previous = window.electronAPI;
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      onAuthStateChange: () => () => {},
      maker: {
        getModelImageInputOverride: vi.fn(async () => ({ value: null, mixed: false })),
        setModelImageInputOverride: setOverride,
        onProvidersChanged: () => () => {},
      },
    },
  });
  try {
    const { result, unmount } = renderHook(() => useModelImageInputOverride({
      providerId: 'custom-provider',
      agent: 'pi',
      modelId: 'model-1',
      relatedTargets: [],
    }));
    let committed!: Promise<boolean>;
    act(() => { committed = result.current.setValue(true); });
    expect(setOverride).toHaveBeenCalledOnce();
    // Switching models/unmounting invalidates the view request while IPC is in flight.
    unmount();
    resolveWrite({ value: true, mixed: false });
    await expect(committed).resolves.toBe(true);
  } finally {
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous });
  }
});

it('keeps a committed override successful when the requested post-save refresh fails', async () => {
  let resolveWrite!: (value: { value: boolean | null; mixed: boolean }) => void;
  let notifyProvidersChanged!: () => void;
  const setOverride = vi.fn(() => new Promise<{ value: boolean | null; mixed: boolean }>(resolve => {
    resolveWrite = resolve;
  }));
  const readOverride = vi.fn()
    .mockResolvedValueOnce({ value: null, mixed: false })
    .mockRejectedValueOnce(new Error('catalog refresh failed'));
  const previous = window.electronAPI;
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      onAuthStateChange: () => () => {},
      maker: {
        getModelImageInputOverride: readOverride,
        setModelImageInputOverride: setOverride,
        onProvidersChanged: (listener: () => void) => {
          notifyProvidersChanged = listener;
          return () => {};
        },
      },
    },
  });
  try {
    const { result } = renderHook(() => useModelImageInputOverride({
      providerId: 'custom-provider',
      agent: 'pi',
      modelId: 'model-1',
      relatedTargets: [],
    }));
    let committed!: Promise<boolean>;
    act(() => { committed = result.current.setValue(true); });
    expect(setOverride).toHaveBeenCalledOnce();
    await act(async () => { await Promise.resolve(); });
    // A catalog notification requests a view refresh while the write is in flight.
    act(() => { notifyProvidersChanged(); });
    resolveWrite({ value: true, mixed: false });
    await expect(committed).resolves.toBe(true);
    expect(readOverride).toHaveBeenCalledTimes(2);
    expect(result.current.value).toBe(true);
  } finally {
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous });
  }
});
