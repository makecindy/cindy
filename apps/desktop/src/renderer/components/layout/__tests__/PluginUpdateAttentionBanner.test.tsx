// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const navigate = vi.hoisted(() => vi.fn());
const listUpdateAttention = vi.hoisted(() => vi.fn(async () => [{
  source: 'server' as const,
  pluginId: 'plugin-a',
  releaseKey: 'release-2',
  contentKey: 'release-2',
}]));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => navigate,
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ dataOwnerId: 'owner', dataOwnerGeneration: 1 }),
}));

vi.mock('@/lib/secondaryWindow', () => ({ isSecondaryWindow: () => false }));
vi.mock('@/lib/sidebarWindow', () => ({ isSidebarWindow: () => false }));

import { PluginUpdateAttentionBanner } from '../PluginUpdateAttentionBanner';
import { setPluginInstalledTabVisible } from '@/features/plugin/lib/pluginInstalledTab';

describe('PluginUpdateAttentionBanner', () => {
  beforeEach(() => {
    window.electronAPI = {
      pluginMarket: {
        listUpdateAttention,
        onUpdateConsentHoldsChanged: () => () => undefined,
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
});
