// @vitest-environment jsdom

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginUpdateAttentionHold } from '../../../../../shared/pluginUpdateAttention';
import {
  __testing as attentionTesting,
  ignorePluginUpdateAttention,
  usePluginUpdateAttention,
} from '../pluginUpdateAttentionStore';

const authState = vi.hoisted(() => ({
  mode: 'local' as 'signed-out' | 'local' | 'cloud',
  dataOwnerId: 'owner-a' as string | null,
  dataOwnerGeneration: 1,
}));
const windowFlags = vi.hoisted(() => ({
  secondary: false,
  sidebar: false,
}));

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => authState }));
vi.mock('@/lib/secondaryWindow', () => ({ isSecondaryWindow: () => windowFlags.secondary }));
vi.mock('@/lib/sidebarWindow', () => ({ isSidebarWindow: () => windowFlags.sidebar }));

const holdA: PluginUpdateAttentionHold = {
  source: 'server',
  pluginId: 'plugin-a',
  releaseKey: 'release-2',
  contentKey: 'release-2',
};

const holdB: PluginUpdateAttentionHold = {
  source: 'server',
  pluginId: 'plugin-b',
  releaseKey: 'release-1',
  contentKey: 'release-1',
};

function AttentionProbe({ enabled = true }: { enabled?: boolean }) {
  const active = usePluginUpdateAttention(enabled);
  return <output data-testid="attention">{active ? 'on' : 'off'}</output>;
}

describe('pluginUpdateAttentionStore', () => {
  let holds: PluginUpdateAttentionHold[];
  let listeners: Set<() => void>;
  let listUpdateAttention: ReturnType<typeof vi.fn<() => Promise<PluginUpdateAttentionHold[]>>>;
  let onUpdateConsentHoldsChanged: ReturnType<typeof vi.fn<(cb: () => void) => () => void>>;

  beforeEach(() => {
    localStorage.clear();
    attentionTesting.reset();
    authState.mode = 'local';
    authState.dataOwnerId = 'owner-a';
    authState.dataOwnerGeneration = 1;
    windowFlags.secondary = false;
    windowFlags.sidebar = false;
    holds = [holdA];
    listeners = new Set();
    listUpdateAttention = vi.fn(async () => holds);
    onUpdateConsentHoldsChanged = vi.fn((cb: () => void) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    });
    vi.stubGlobal('electronAPI', {
      pluginMarket: {
        listUpdateAttention,
        onUpdateConsentHoldsChanged,
      },
    });
  });

  afterEach(() => {
    cleanup();
    attentionTesting.reset();
    vi.unstubAllGlobals();
  });

  it('persists ignored batches per account across restarts and re-shows on new holds', async () => {
    const first = render(<AttentionProbe />);
    await waitFor(() => expect(screen.getByTestId('attention').textContent).toBe('on'));

    act(() => {
      ignorePluginUpdateAttention('local', 'owner-a', 1);
    });
    expect(screen.getByTestId('attention').textContent).toBe('off');

    first.unmount();
    attentionTesting.reset();

    render(<AttentionProbe />);
    await waitFor(() => expect(listUpdateAttention).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('attention').textContent).toBe('off');

    holds = [holdA, holdB];
    await act(async () => {
      listeners.forEach((listener) => listener());
    });
    await waitFor(() => expect(screen.getByTestId('attention').textContent).toBe('on'));
  });

  it('isolates ignored batches across accounts and hides stale holds during owner transitions', async () => {
    let resolveNext!: (value: PluginUpdateAttentionHold[]) => void;
    const view = render(<AttentionProbe />);
    await waitFor(() => expect(screen.getByTestId('attention').textContent).toBe('on'));

    act(() => {
      ignorePluginUpdateAttention('local', 'owner-a', 1);
    });
    expect(screen.getByTestId('attention').textContent).toBe('off');

    listUpdateAttention.mockImplementationOnce(() => new Promise((resolve) => {
      resolveNext = resolve;
    }));
    authState.mode = 'cloud';
    authState.dataOwnerId = 'owner-b';
    authState.dataOwnerGeneration = 2;
    view.rerender(<AttentionProbe />);
    expect(screen.getByTestId('attention').textContent).toBe('off');

    await act(async () => {
      resolveNext([holdA]);
    });
    expect(screen.getByTestId('attention').textContent).toBe('on');
  });

  it('skips IPC reads and subscriptions in secondary windows, sidebar windows, and disabled callers', () => {
    windowFlags.secondary = true;
    const secondary = render(<AttentionProbe />);
    expect(screen.getByTestId('attention').textContent).toBe('off');
    expect(listUpdateAttention).not.toHaveBeenCalled();
    expect(onUpdateConsentHoldsChanged).not.toHaveBeenCalled();
    secondary.unmount();

    windowFlags.secondary = false;
    windowFlags.sidebar = true;
    const sidebar = render(<AttentionProbe />);
    expect(screen.getByTestId('attention').textContent).toBe('off');
    expect(listUpdateAttention).not.toHaveBeenCalled();
    expect(onUpdateConsentHoldsChanged).not.toHaveBeenCalled();
    sidebar.unmount();

    windowFlags.sidebar = false;
    render(<AttentionProbe enabled={false} />);
    expect(screen.getByTestId('attention').textContent).toBe('off');
    expect(listUpdateAttention).not.toHaveBeenCalled();
    expect(onUpdateConsentHoldsChanged).not.toHaveBeenCalled();
  });

  it('preserves previously ignored holds omitted from the current projection while still alerting on new releases', async () => {
    render(<AttentionProbe />);
    await waitFor(() => expect(screen.getByTestId('attention').textContent).toBe('on'));

    act(() => {
      ignorePluginUpdateAttention('local', 'owner-a', 1);
    });
    expect(screen.getByTestId('attention').textContent).toBe('off');

    holds = [holdB];
    await act(async () => {
      listeners.forEach((listener) => listener());
    });
    await waitFor(() => expect(screen.getByTestId('attention').textContent).toBe('on'));

    act(() => {
      ignorePluginUpdateAttention('local', 'owner-a', 1);
    });
    expect(screen.getByTestId('attention').textContent).toBe('off');

    holds = [holdA, holdB];
    await act(async () => {
      listeners.forEach((listener) => listener());
    });
    await waitFor(() => expect(listUpdateAttention).toHaveBeenCalledTimes(3));
    expect(screen.getByTestId('attention').textContent).toBe('off');

    holds = [{ ...holdA, releaseKey: 'release-3', contentKey: 'release-3' }, holdB];
    await act(async () => {
      listeners.forEach((listener) => listener());
    });
    await waitFor(() => expect(screen.getByTestId('attention').textContent).toBe('on'));
  });

  it.each([
    ['busy', { busy: true }],
    ['offline', { sourceUnavailable: true }],
    ['busy and offline', { busy: true, sourceUnavailable: true }],
  ] as const)('ignores a %s custom update until its package content changes', async (_, flags) => {
    const customHold = { ...holdA, source: 'custom' as const, pluginId: 'custom:market/plugin', contentKey: 'package-a' };
    holds = [{ ...customHold, ...flags }];
    render(<AttentionProbe />);
    await waitFor(() => expect(listUpdateAttention).toHaveBeenCalledOnce());
    expect(screen.getByTestId('attention').textContent).toBe('off');

    act(() => ignorePluginUpdateAttention('local', 'owner-a', 1));

    holds = [customHold];
    await act(async () => listeners.forEach(listener => listener()));
    expect(screen.getByTestId('attention').textContent).toBe('off');

    holds = [{ ...customHold, contentKey: 'package-b' }];
    await act(async () => listeners.forEach(listener => listener()));
    expect(screen.getByTestId('attention').textContent).toBe('on');
  });

  it('reads on explicit secondary-window dismissal and refreshes the primary on a storage change', async () => {
    setDataOwnerGeneration('owner-a', 1);
    windowFlags.secondary = true;
    const secondary = render(<AttentionProbe />);
    expect(listUpdateAttention).not.toHaveBeenCalled();
    await act(async () => ignorePluginUpdateAttention('local', 'owner-a', 1));
    expect(listUpdateAttention).toHaveBeenCalledOnce();
    expect(onUpdateConsentHoldsChanged).not.toHaveBeenCalled();
    const key = localStorage.key(0)!;
    const batch = localStorage.getItem(key)!;
    expect(batch).toContain(holdA.contentKey);
    secondary.unmount();
    localStorage.clear();
    windowFlags.secondary = false;
    render(<AttentionProbe />);
    await waitFor(() => expect(screen.getByTestId('attention').textContent).toBe('on'));
    act(() => {
      localStorage.setItem(key, batch);
      window.dispatchEvent(new StorageEvent('storage', { key, newValue: batch, storageArea: localStorage }));
    });
    expect(screen.getByTestId('attention').textContent).toBe('off');
    expect(listUpdateAttention).toHaveBeenCalledTimes(2);
  });

  it('falls back to in-memory ignore when localStorage rejects writes while reads still succeed', async () => {
    render(<AttentionProbe />);
    await waitFor(() => expect(screen.getByTestId('attention').textContent).toBe('on'));
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota exceeded', 'QuotaExceededError');
    });
    try {
      act(() => {
        ignorePluginUpdateAttention('local', 'owner-a', 1);
      });
      expect(screen.getByTestId('attention').textContent).toBe('off');
    } finally {
      setItem.mockRestore();
    }
  });

  it('falls back to in-memory ignore when localStorage rejects both reads and writes', async () => {
    render(<AttentionProbe />);
    await waitFor(() => expect(screen.getByTestId('attention').textContent).toBe('on'));
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage disabled');
    });
    try {
      act(() => {
        ignorePluginUpdateAttention('local', 'owner-a', 1);
      });
      expect(screen.getByTestId('attention').textContent).toBe('off');
    } finally {
      setItem.mockRestore();
      getItem.mockRestore();
    }
  });
});
