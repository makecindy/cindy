// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PluginUpdateAttentionHold } from '../../../../shared/pluginUpdateAttention';

const navigate = vi.hoisted(() => vi.fn());
const listUpdateAttention = vi.hoisted(() => vi.fn<() => Promise<PluginUpdateAttentionHold[]>>());
const authState = vi.hoisted(() => ({ dataOwnerId: 'owner-1', dataOwnerGeneration: 1 }));
const secondaryWindow = vi.hoisted(() => ({ value: false }));
const sidebarWindow = vi.hoisted(() => ({ value: false }));
const consentListeners = vi.hoisted(() => new Set<() => void>());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => navigate,
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => authState,
}));

vi.mock('@/lib/secondaryWindow', () => ({ isSecondaryWindow: () => secondaryWindow.value }));
vi.mock('@/lib/sidebarWindow', () => ({ isSidebarWindow: () => sidebarWindow.value }));

import { PluginUpdateAttentionBanner } from '../PluginUpdateAttentionBanner';
import { setPluginInstalledTabVisible } from '@/features/plugin/lib/pluginInstalledTab';

const firstHold: PluginUpdateAttentionHold = {
  source: 'server',
  pluginId: 'plugin-a',
  releaseKey: 'release-2',
  contentKey: 'release-2',
};

const secondHold: PluginUpdateAttentionHold = {
  source: 'server',
  pluginId: 'plugin-a',
  releaseKey: 'release-3',
  contentKey: 'release-3',
};

describe('PluginUpdateAttentionBanner', () => {
  beforeEach(() => {
    authState.dataOwnerId = 'owner-1';
    authState.dataOwnerGeneration = 1;
    secondaryWindow.value = false;
    sidebarWindow.value = false;
    consentListeners.clear();
    listUpdateAttention.mockReset();
    listUpdateAttention.mockResolvedValue([firstHold]);
    window.electronAPI = {
      pluginMarket: {
        listUpdateAttention,
        onUpdateConsentHoldsChanged: (listener: () => void) => {
          consentListeners.add(listener);
          return () => {
            consentListeners.delete(listener);
          };
        },
      },
    } as unknown as typeof window.electronAPI;
  });

  afterEach(() => {
    cleanup();
    navigate.mockReset();
    setPluginInstalledTabVisible(false);
  });

  it('opens the installed plugin page without opening a confirmation dialog', async () => {
    render(<PluginUpdateAttentionBanner />);
    const view = await screen.findByRole('button', { name: 'settings.ghosts.page.updateAttentionView' });
    fireEvent.click(view);
    expect(navigate).toHaveBeenCalledWith('/plugins', { state: { pluginCatalogTab: 'installed' } });
  });

  it('keeps the action and close control when the message is truncated', async () => {
    render(<PluginUpdateAttentionBanner />);
    const message = await screen.findByText('settings.ghosts.page.updateAttention');
    expect(message.className).toContain('truncate');
    expect(screen.getByRole('button', { name: 'settings.ghosts.page.updateAttentionView' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'settings.ghosts.page.updateAttentionDismiss' })).toBeTruthy();
  });

  it('stays hidden for the same batch after dismiss and reappears when the batch changes', async () => {
    render(<PluginUpdateAttentionBanner />);
    const dismiss = await screen.findByRole('button', { name: 'settings.ghosts.page.updateAttentionDismiss' });
    fireEvent.click(dismiss);
    expect(screen.queryByRole('status')).toBeNull();

    await act(async () => {
      consentListeners.forEach((listener) => listener());
    });
    expect(screen.queryByRole('status')).toBeNull();

    listUpdateAttention.mockResolvedValue([secondHold]);
    await act(async () => {
      consentListeners.forEach((listener) => listener());
    });
    expect(await screen.findByRole('status')).toBeTruthy();
  });

  it('hides immediately on owner generation change and ignores stale in-flight responses', async () => {
    let resolveStale!: (value: PluginUpdateAttentionHold[]) => void;
    const stalePromise = new Promise<PluginUpdateAttentionHold[]>((resolve) => {
      resolveStale = resolve;
    });
    listUpdateAttention
      .mockResolvedValueOnce([firstHold])
      .mockReturnValueOnce(stalePromise)
      .mockResolvedValueOnce([]);

    const { rerender } = render(<PluginUpdateAttentionBanner />);
    expect(await screen.findByRole('status')).toBeTruthy();

    await act(async () => {
      consentListeners.forEach((listener) => listener());
    });

    authState.dataOwnerGeneration = 2;
    rerender(<PluginUpdateAttentionBanner />);
    expect(screen.queryByRole('status')).toBeNull();

    await act(async () => {
      resolveStale([firstHold]);
      await stalePromise;
    });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('hides on the installed tab and in secondary windows', async () => {
    setPluginInstalledTabVisible(true);
    const { rerender } = render(<PluginUpdateAttentionBanner />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole('status')).toBeNull();

    act(() => {
      setPluginInstalledTabVisible(false);
    });
    expect(await screen.findByRole('status')).toBeTruthy();

    secondaryWindow.value = true;
    rerender(<PluginUpdateAttentionBanner />);
    expect(screen.queryByRole('status')).toBeNull();
    expect(consentListeners.size).toBe(0);
  });

  it('skips attention IPC reads and subscriptions in secondary and sidebar windows', () => {
    secondaryWindow.value = true;
    render(<PluginUpdateAttentionBanner />);
    expect(listUpdateAttention).not.toHaveBeenCalled();
    expect(consentListeners.size).toBe(0);

    cleanup();
    secondaryWindow.value = false;
    sidebarWindow.value = true;
    render(<PluginUpdateAttentionBanner />);
    expect(listUpdateAttention).not.toHaveBeenCalled();
    expect(consentListeners.size).toBe(0);
  });
});
