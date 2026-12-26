// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string, options?: Record<string, string>) => (options?.engine ? `${key}:${options.engine}` : key),
  }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ mode: 'cloud' }) }));
const toastError = vi.hoisted(() => vi.fn());
vi.mock('@/lib/toast', () => ({ toast: { error: toastError } }));

import { resetPluginEnginesStoreForTests } from '@/hooks/usePluginEngines';
import type { PluginEngineView } from '../../../../shared/pluginEngines';
import { PluginEngineRemoteUseCards, usePluginRemoteUseEngines } from '../PluginEngineRemoteUse';

const engine = (key: string, name: string, remoteUse?: PluginEngineView['remoteUse']): PluginEngineView => ({
  key,
  providerId: `acp-plugin:${key}`,
  ghostId: key.split(':')[0]!,
  harnessId: key.split(':')[1]!,
  name,
  availability: { state: 'available' },
  models: [],
  permissionModes: [{ id: 'ask', displayName: 'Ask' }],
  defaultPermissionMode: 'ask',
  ...(remoteUse ? { remoteUse } : {}),
});

function Cards({ ghostId, onManageShare }: { ghostId: string; onManageShare?: (engine: PluginEngineView) => void }) {
  return <PluginEngineRemoteUseCards engines={usePluginRemoteUseEngines(ghostId)} onManageShare={onManageShare} surfaceClassName="" />;
}

function Location() {
  const { pathname, search } = useLocation();
  return <output>{pathname + search}</output>;
}

async function renderCards(input: {
  ghostId?: string;
  engines: PluginEngineView[];
  remoteControlEnabled?: boolean;
  setPluginEngineRemoteUse?: ReturnType<typeof vi.fn>;
  onManageShare?: (engine: PluginEngineView) => void;
}) {
  const setPluginEngineRemoteUse = input.setPluginEngineRemoteUse
    ?? vi.fn(async (_key: string, enabled: boolean) => ({ supported: true, enabled }));
  vi.stubGlobal('electronAPI', {
    maker: {
      listPluginEngines: vi.fn(async () => input.engines),
      onPluginEnginesChanged: vi.fn(() => () => {}),
      setPluginEngineRemoteUse,
    },
    deviceLink: { getState: vi.fn(async () => ({ remoteControlEnabled: input.remoteControlEnabled ?? true })) },
  });
  render(<MemoryRouter><Cards ghostId={input.ghostId ?? 'dsh-plugin'} onManageShare={input.onManageShare} /><Location /></MemoryRouter>);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  return { setPluginEngineRemoteUse };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetPluginEnginesStoreForTests();
  toastError.mockReset();
});

describe('remote use of a plugin’s task engines', () => {
  it('writes the switch for this plugin’s engine only and shows the stored state', async () => {
    const { setPluginEngineRemoteUse } = await renderCards({
      engines: [
        engine('dsh-plugin:dsh', 'DeepSeek Harness', { supported: true, enabled: false }),
        engine('other-plugin:other', 'Other engine', { supported: true, enabled: true }),
      ],
    });
    const toggle = await screen.findByRole('switch');
    expect(screen.getAllByRole('switch')).toHaveLength(1);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByText('settings.ghosts.detail.engineRemoteUse.description')).toBeTruthy();

    fireEvent.click(toggle);
    expect(setPluginEngineRemoteUse).toHaveBeenCalledWith('dsh-plugin:dsh', true);
    await waitFor(() => expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true'));
  });

  it.each([
    ['the plugin does not offer the mode', { supported: false, enabled: false }, true, 'settings.ghosts.detail.engineRemoteUse.unsupported'],
    ['a Cindy main process from before the switch existed', undefined, true, 'settings.ghosts.detail.engineRemoteUse.unsupported'],
    ['this computer does not allow remote control', { supported: true, enabled: true }, false, 'settings.ghosts.detail.engineRemoteUse.remoteControlOff'],
  ] as const)('keeps the switch visible but unusable when %s', async (_label, remoteUse, remoteControlEnabled, reason) => {
    const { setPluginEngineRemoteUse } = await renderCards({
      engines: [engine('dsh-plugin:dsh', 'DeepSeek Harness', remoteUse)],
      remoteControlEnabled,
    });
    const toggle = await screen.findByRole('switch');
    expect((toggle as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(reason, { exact: false })).toBeTruthy();
    fireEvent.click(toggle);
    expect(setPluginEngineRemoteUse).not.toHaveBeenCalled();
  });

  it('links a blocked plugin to the local control permission', async () => {
    await renderCards({
      engines: [engine('dsh-plugin:dsh', 'DeepSeek Harness', { supported: true, enabled: false })],
      remoteControlEnabled: false,
    });
    fireEvent.click(await screen.findByRole('button', { name: 'providerShare.entry.openRemoteControl' }));
    expect(screen.getByRole('status').textContent).toBe('/settings?tab=remote-control&section=remoteControl.allowControl');
  });

  it('shows the stored switch but locks it while the provider is turned off in the provider settings', async () => {
    const { setPluginEngineRemoteUse } = await renderCards({
      engines: [{
        ...engine('dsh-plugin:dsh', 'DeepSeek Harness', { supported: true, enabled: true }),
        suspended: true as const,
        availability: { state: 'unavailable' as const, reason: 'suspended' },
      }],
    });
    const toggle = await screen.findByRole('switch');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect((toggle as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('settings.ghosts.detail.engineRemoteUse.providerDisabled', { exact: false })).toBeTruthy();
    expect(screen.queryByText('settings.ghosts.detail.engineRemoteUse.description')).toBeNull();
    fireEvent.click(toggle);
    expect(setPluginEngineRemoteUse).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.detail.engineRemoteUse.openProviders' }));
    expect(screen.getByRole('status').textContent).toBe('/settings?tab=providers&pluginEngine=dsh-plugin%3Adsh');
  });

  it('restores the switch and says why when the plugin turned out not to support it', async () => {
    const setPluginEngineRemoteUse = vi.fn(async () => {
      throw new Error("Error invoking remote method: [PLUGIN_ENGINE_REMOTE_USE_UNSUPPORTED] This plugin engine can only run tasks on this computer");
    });
    await renderCards({
      engines: [engine('dsh-plugin:dsh', 'DeepSeek Harness', { supported: true, enabled: false })],
      setPluginEngineRemoteUse,
    });
    fireEvent.click(await screen.findByRole('switch'));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('chat.remoteError.PLUGIN_ENGINE_REMOTE_USE_UNSUPPORTED'));
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
  });

  it('shows nothing for a plugin that provides no engine', async () => {
    await renderCards({ ghostId: 'no-engines', engines: [engine('dsh-plugin:dsh', 'DeepSeek Harness', { supported: true, enabled: true })] });
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('omits remote-use cards for pure host-routed harnesses while keeping standalone engines', async () => {
    await renderCards({
      ghostId: 'grok-acp',
      engines: [{
        ...engine('grok-acp:grok', 'Grok Harness', { supported: true, enabled: false, shareSupported: true }),
        hostModelRoutingDeclared: true,
      }],
    });
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('shows the Remote & sharing button only when shareSupported is true and routes clicks to onManageShare', async () => {
    const onManageShare = vi.fn();
    await renderCards({
      engines: [engine('dsh-plugin:dsh', 'DeepSeek Harness', { supported: true, enabled: true })],
      onManageShare,
    });
    expect(screen.queryByTestId('provider-share-entry')).toBeNull();
    cleanup();
    resetPluginEnginesStoreForTests();

    const shareable = engine('dsh-plugin:dsh', 'DeepSeek Harness', { supported: true, shareSupported: true, enabled: true });
    await renderCards({ engines: [shareable], onManageShare });
    expect(screen.getByText('settings.ghosts.detail.engineRemoteUse.descriptionShareable')).toBeTruthy();
    fireEvent.click(screen.getByTestId('provider-share-entry'));
    expect(onManageShare).toHaveBeenCalledWith(shareable);
  });
});
