// @vitest-environment jsdom
import { act, fireEvent, render, renderHook, waitFor } from '@testing-library/react';
import { toast } from '../../lib/toast';
import { createElement } from 'react';
import { ChatEmbeddingCell } from '../../components/settings/ChatEmbeddingCell';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  chatEmbeddingFailureKey,
  refreshChatEmbeddingFromMain,
  setChatEmbeddingSettingsOwner,
} from '../../lib/chatEmbeddingStore';
import {
  __testing as dataOwnerGenerationTesting,
  setDataOwnerGeneration,
} from '../../contexts/dataOwnerGeneration';
import { useChatEmbedding } from '../useChatEmbedding';

type Settings = {
  enabled: boolean;
  isCustomized?: boolean;
  defaultEnabled?: boolean;
};

describe('useChatEmbedding', () => {
  beforeEach(() => {
    dataOwnerGenerationTesting.reset();
    localStorage.clear();
    setChatEmbeddingSettingsOwner('__test-reset__', 1, false);
    setChatEmbeddingSettingsOwner(null, 2, false);
    localStorage.clear();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('shows a saved enabled preference with the unavailable hint and lets the user turn it off', async () => {
    setChatEmbeddingSettingsOwner('owner-a', 3, false);
    const saved = { enabled: false, defaultEnabled: false, isCustomized: true, configuredEnabled: true, available: false };
    const maker = {
      chatEmbeddingGet: vi.fn().mockResolvedValue(saved),
      chatEmbeddingSet: vi.fn().mockResolvedValue({ ...saved, configuredEnabled: false }),
      onProvidersChanged: vi.fn(() => () => undefined),
      onChatEmbeddingChanged: vi.fn(() => () => undefined),
    };
    (window as unknown as { electronAPI: { maker: typeof maker } }).electronAPI = { maker };
    const page = render(createElement(ChatEmbeddingCell));
    const toggle = page.getByRole('switch') as HTMLButtonElement;
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
    expect(page.getByText('settings.chatEmbedding.cell.runtimeUnavailable')).toBeTruthy();
    expect(toggle.disabled).toBe(false);
    fireEvent.click(toggle);
    await waitFor(() => expect(maker.chatEmbeddingSet).toHaveBeenCalledWith(false, { dataOwnerId: 'owner-a', ownerGeneration: 3 }));
    const restoreDefault = page.getByRole('button') as HTMLButtonElement;
    await waitFor(() => expect(restoreDefault.disabled).toBe(false));
    expect(toggle.disabled).toBe(true);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    page.unmount();
  });

  it.each([
    ['CHAT_EMBEDDING_LEGACY_OPT_OUT_UNCLAIMED', 'ipcError.CHAT_EMBEDDING_LEGACY_OPT_OUT_UNCLAIMED'],
    ['INTERNAL', 'settings.defaults.restoreFailed'],
  ])('shows the reset feedback for %s and keeps the saved switch state', async (code, key) => {
    const errorToast = vi.spyOn(toast, 'error');
    const stamp = { dataOwnerId: 'owner-reset', ownerGeneration: 7 };
    setChatEmbeddingSettingsOwner(stamp.dataOwnerId, stamp.ownerGeneration, false);
    const saved = { enabled: false, defaultEnabled: false, isCustomized: true, configuredEnabled: false, available: false };
    const maker = {
      chatEmbeddingGet: vi.fn().mockResolvedValue(saved),
      chatEmbeddingReset: vi.fn().mockRejectedValue(new Error(`Error invoking remote method: Error: [${code}] reset refused`)),
      onProvidersChanged: () => () => undefined,
      onChatEmbeddingChanged: () => () => undefined,
    };
    (window as unknown as { electronAPI: { maker: typeof maker } }).electronAPI = { maker };
    const page = render(createElement(ChatEmbeddingCell));
    try {
      fireEvent.click(await page.findByRole('button'));
      await waitFor(() => expect(errorToast).toHaveBeenCalledWith(key));
      expect(maker.chatEmbeddingReset).toHaveBeenCalledWith(stamp);
      expect(maker.chatEmbeddingGet).toHaveBeenCalledTimes(2);
      expect((page.getByRole('switch') as HTMLButtonElement).disabled).toBe(true);
      expect(page.getByRole('switch').getAttribute('aria-checked')).toBe('false');
      expect((page.getByRole('button') as HTMLButtonElement).disabled).toBe(false);
    } finally {
      page.unmount();
      errorToast.mockRestore();
    }
  });

  it('subscribes before loading and ignores a stale availability snapshot', async () => {
    let resolveInitial!: (settings: Settings) => void;
    const listeners = new Set<() => void>();
    const chatEmbeddingGet = vi
      .fn<() => Promise<Settings>>()
      .mockReturnValueOnce(
        new Promise<Settings>((resolve) => {
          resolveInitial = resolve;
        }),
      )
      .mockResolvedValueOnce({ enabled: false, isCustomized: true, defaultEnabled: true });
    const maker = {
      chatEmbeddingGet,
      onProvidersChanged: vi.fn((listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }),
      onChatEmbeddingChanged: vi.fn(() => () => undefined),
    };
    (window as unknown as { electronAPI: { maker: typeof maker } }).electronAPI = { maker };

    const hook = renderHook(() => useChatEmbedding());
    expect(maker.onProvidersChanged.mock.invocationCallOrder[0]).toBeLessThan(
      chatEmbeddingGet.mock.invocationCallOrder[0],
    );
    act(() => {
      for (const listener of listeners) listener();
    });
    await waitFor(() => {
      expect(hook.result.current.enabled).toBe(false);
      expect(hook.result.current.isCustomized).toBe(true);
    });

    await act(async () => {
      resolveInitial({ enabled: true, isCustomized: false, defaultEnabled: true });
      await Promise.resolve();
    });
    expect(hook.result.current.enabled).toBe(false);
    expect(hook.result.current.isCustomized).toBe(true);

    hook.unmount();
    expect(listeners.size).toBe(0);
  });

  it('drops a delayed response from the previous data owner', async () => {
    let resolveOwnerA!: (settings: Settings) => void;
    const chatEmbeddingGet = vi
      .fn<() => Promise<Settings>>()
      .mockReturnValueOnce(
        new Promise<Settings>((resolve) => {
          resolveOwnerA = resolve;
        }),
      )
      .mockResolvedValueOnce({ enabled: false, isCustomized: false, defaultEnabled: false });
    const maker = {
      chatEmbeddingGet,
      onProvidersChanged: vi.fn(() => () => undefined),
      onChatEmbeddingChanged: vi.fn(() => () => undefined),
    };
    (window as unknown as { electronAPI: { maker: typeof maker } }).electronAPI = { maker };

    setChatEmbeddingSettingsOwner('owner-a', 3, true);
    const hook = renderHook(() => useChatEmbedding());
    expect(hook.result.current.enabled).toBe(true);

    act(() => {
      setChatEmbeddingSettingsOwner('owner-b', 4, false);
    });
    await act(async () => {
      await refreshChatEmbeddingFromMain();
    });
    expect(hook.result.current.enabled).toBe(false);

    await act(async () => {
      resolveOwnerA({ enabled: true, isCustomized: true, defaultEnabled: true });
      await Promise.resolve();
    });
    expect(hook.result.current).toMatchObject({
      enabled: false,
      isCustomized: false,
      defaultEnabled: false,
    });
  });

  it('does not let a provider refresh overwrite an optimistic mutation', async () => {
    let resolveRefresh!: (settings: Settings) => void;
    const listeners = new Set<() => void>();
    const chatEmbeddingGet = vi
      .fn<() => Promise<Settings>>()
      .mockResolvedValueOnce({ enabled: false, isCustomized: false, defaultEnabled: false })
      .mockReturnValueOnce(
        new Promise<Settings>((resolve) => {
          resolveRefresh = resolve;
        }),
      );
    const maker = {
      chatEmbeddingGet,
      onProvidersChanged: vi.fn((listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }),
      onChatEmbeddingChanged: vi.fn(() => () => undefined),
    };
    (window as unknown as { electronAPI: { maker: typeof maker } }).electronAPI = { maker };

    setChatEmbeddingSettingsOwner('owner-personal', 5, false);
    const hook = renderHook(() => useChatEmbedding());
    await waitFor(() => expect(chatEmbeddingGet).toHaveBeenCalledTimes(1));

    let token!: ReturnType<typeof hook.result.current.beginMutation>;
    act(() => {
      token = hook.result.current.beginMutation(true);
      for (const listener of listeners) listener();
    });
    expect(hook.result.current.enabled).toBe(true);

    await act(async () => {
      resolveRefresh({ enabled: false, isCustomized: false, defaultEnabled: false });
      await Promise.resolve();
    });
    expect(hook.result.current.enabled).toBe(true);

    act(() => {
      expect(
        hook.result.current.completeMutation(token, {
          enabled: true,
          isCustomized: true,
          defaultEnabled: false,
        }),
      ).toBe(true);
    });
    expect(hook.result.current).toMatchObject({ enabled: true, isCustomized: true });
  });

  it('replays a provider refresh that was deferred by a failed mutation', async () => {
    let resolveProviderRefresh!: (settings: Settings) => void;
    const listeners = new Set<() => void>();
    const chatEmbeddingGet = vi
      .fn<() => Promise<Settings>>()
      .mockResolvedValueOnce({ enabled: false, isCustomized: false, defaultEnabled: false })
      .mockReturnValueOnce(
        new Promise<Settings>((resolve) => {
          resolveProviderRefresh = resolve;
        }),
      )
      .mockResolvedValueOnce({ enabled: true, isCustomized: false, defaultEnabled: true });
    const maker = {
      chatEmbeddingGet,
      onProvidersChanged: vi.fn((listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }),
      onChatEmbeddingChanged: vi.fn(() => () => undefined),
    };
    (window as unknown as { electronAPI: { maker: typeof maker } }).electronAPI = { maker };

    setChatEmbeddingSettingsOwner('owner-org', 6, true);
    const hook = renderHook(() => useChatEmbedding());
    await waitFor(() => expect(chatEmbeddingGet).toHaveBeenCalledTimes(1));

    let token!: ReturnType<typeof hook.result.current.beginMutation>;
    act(() => {
      token = hook.result.current.beginMutation(false);
      for (const listener of listeners) listener();
    });
    await act(async () => {
      resolveProviderRefresh({ enabled: true, isCustomized: false, defaultEnabled: true });
      await Promise.resolve();
    });

    act(() => {
      expect(hook.result.current.rollbackMutation(token)).toBe(true);
    });
    await waitFor(() => {
      expect(chatEmbeddingGet).toHaveBeenCalledTimes(3);
      expect(hook.result.current).toMatchObject({
        enabled: true,
        isCustomized: false,
        defaultEnabled: true,
      });
    });
  });

  it('reconciles a cross-window storage update skipped during a mutation', async () => {
    const chatEmbeddingGet = vi
      .fn<() => Promise<Settings>>()
      .mockResolvedValueOnce({ enabled: false, isCustomized: false, defaultEnabled: false })
      .mockResolvedValueOnce({ enabled: false, isCustomized: true, defaultEnabled: true });
    const maker = {
      chatEmbeddingGet,
      onProvidersChanged: vi.fn(() => () => undefined),
      onChatEmbeddingChanged: vi.fn(() => () => undefined),
    };
    (window as unknown as { electronAPI: { maker: typeof maker } }).electronAPI = { maker };

    setChatEmbeddingSettingsOwner('owner-cross-window', 7, true);
    const hook = renderHook(() => useChatEmbedding());
    await waitFor(() => expect(chatEmbeddingGet).toHaveBeenCalledTimes(1));

    let token!: ReturnType<typeof hook.result.current.beginMutation>;
    act(() => {
      token = hook.result.current.beginMutation(true);
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'chatEmbedding.settings.owner-cross-window',
        }),
      );
      expect(
        hook.result.current.completeMutation(token, {
          enabled: true,
          isCustomized: true,
          defaultEnabled: true,
        }),
      ).toBe(true);
    });

    await waitFor(() => {
      expect(chatEmbeddingGet).toHaveBeenCalledTimes(2);
      expect(hook.result.current).toMatchObject({ enabled: false, isCustomized: true });
    });
  });

  it('refreshes only for a settings-changed push stamped to the active owner', async () => {
    let onSettingsChanged!: (stamp: {
      dataOwnerId: string | null;
      ownerGeneration: number;
    }) => void;
    const chatEmbeddingGet = vi
      .fn<() => Promise<Settings>>()
      .mockResolvedValueOnce({ enabled: false, isCustomized: true, defaultEnabled: true })
      .mockResolvedValueOnce({ enabled: true, isCustomized: true, defaultEnabled: true });
    const maker = {
      chatEmbeddingGet,
      onProvidersChanged: vi.fn(() => () => undefined),
      onChatEmbeddingChanged: vi.fn((listener: typeof onSettingsChanged) => {
        onSettingsChanged = listener;
        return () => undefined;
      }),
    };
    (window as unknown as { electronAPI: { maker: typeof maker } }).electronAPI = { maker };

    setDataOwnerGeneration('owner-push', 8);
    setChatEmbeddingSettingsOwner('owner-push', 8, true);
    const hook = renderHook(() => useChatEmbedding());
    await waitFor(() => expect(chatEmbeddingGet).toHaveBeenCalledTimes(1));

    act(() => {
      onSettingsChanged({ dataOwnerId: 'other-owner', ownerGeneration: 8 });
    });
    expect(chatEmbeddingGet).toHaveBeenCalledTimes(1);

    act(() => {
      onSettingsChanged({ dataOwnerId: 'owner-push', ownerGeneration: 8 });
    });
    await waitFor(() => {
      expect(chatEmbeddingGet).toHaveBeenCalledTimes(2);
      expect(hook.result.current.enabled).toBe(true);
    });
  });

  it('maps IPC failures to localized chat embedding messages', () => {
    expect(
      chatEmbeddingFailureKey(
        new Error('Error invoking remote method: Error: [UNSUPPORTED_CAPABILITY] raw detail'),
      ),
    ).toBe('settings.chatEmbedding.toast.unavailable');
    expect(chatEmbeddingFailureKey(new Error('[INTERNAL] raw detail'))).toBe(
      'settings.chatEmbedding.toast.toggleFailed',
    );
  });
});
