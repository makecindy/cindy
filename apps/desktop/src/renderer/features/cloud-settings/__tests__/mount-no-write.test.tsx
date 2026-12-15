// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudSettingsPanel } from '../CloudSettingsView';
import { createTrialCloudSettingsClient } from '../trialClient';
import {
  CLOUD_SETTINGS_ALL_SECTIONS,
  CLOUD_SETTINGS_VISIBILITY,
  type CloudSettingsVisibility,
} from '../cloudSettingsVisibility';
import { TAB_LABEL_KEY } from '@/lib/tabLabels';

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) =>
      options?.defaultValue === '' ? `text ${key}` : key,
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: vi.fn(() => ({ mode: 'cloud' })) }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', async (original) => ({
  ...(await original<typeof import('@/features/device-link/useDeviceLinkDeviceList')>()),
  useDeviceLinkDeviceList: vi.fn(() => []),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }),
}));
vi.mock('@/hooks/useDeviceProviders', () => ({
  useDeviceProviders: () => ({ providers: [], loading: false, error: null, unsupported: false }),
}));
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);
afterEach(cleanup);

async function openEveryCategory(
  client: ReturnType<typeof createTrialCloudSettingsClient>,
  visibility: CloudSettingsVisibility,
) {
  render(
    <CloudSettingsPanel
      name="Cloud trial"
      client={client}
      online
      trial
      onBack={vi.fn()}
      visibility={visibility}
    />,
  );
  for (const tab of visibility.tabs) {
    fireEvent.click(await screen.findByRole('tab', { name: TAB_LABEL_KEY[tab] }));
    await waitFor(() => expect(screen.queryByText('cloudSettings.loading')).toBeNull());
    await act(async () => {});
  }
}

describe('opening cloud settings', () => {
  it.each([
    ['every supported category', CLOUD_SETTINGS_ALL_SECTIONS],
    ['the released page', CLOUD_SETTINGS_VISIBILITY],
  ] as const)('writes nothing when %s is opened, and nothing after a remount', async (_name, visibility) => {
    const invoke = vi.fn(async () => {
      throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] not offered');
    });
    const deviceLink = new Proxy(
      { invoke },
      {
        get: (target, key) =>
          key in target
            ? target[key as keyof typeof target]
            : String(key).startsWith('on')
              ? () => () => undefined
              : async () => {
                  throw new Error('UNAVAILABLE');
                },
      },
    );
    Object.assign(window, { electronAPI: { deviceLink } });
    const client = createTrialCloudSettingsClient();
    const save = vi.spyOn(client, 'save');
    await openEveryCategory(client, visibility);
    fireEvent.click(screen.getByRole('tab', { name: TAB_LABEL_KEY.personalization }));
    await screen.findByText('settings.memory.title');
    await act(async () => {});
    expect(save).not.toHaveBeenCalled();
    cleanup();
    await openEveryCategory(client, visibility);
    expect(save).not.toHaveBeenCalled();
  }, 15_000);
});

describe('remote model access', () => {
  const smartSwitch = () => screen.findByRole('switch', { name: 'settings.subagentModels.smartRouting.aria' });
  const modelClient = async (runtimeKind?: 'desktop' | 'host') => {
    const client = createTrialCloudSettingsClient();
    const cap = { ...await client.connect(), runtimeKind };
    vi.spyOn(client, 'connect').mockResolvedValue(cap);
    const [sub, aux] = await client.read(['subagentModel', 'auxiliaryModel']);
    await client.save(sub!, { codexSmartSubagentRouting: true });
    await client.save(aux!, { models: ['cat:demo:pi:sample'] });
    return { client, cap, save: vi.spyOn(client, 'save') };
  };

  it('keeps both model values and search targets without edit or reset actions on a desktop', async () => {
    const { client, save } = await modelClient('desktop');
    render(<CloudSettingsPanel name="Desk" client={client} online initialTab="personalization" onBack={vi.fn()} />);
    const toggle = await smartSwitch();
    expect(toggle.matches(':disabled')).toBe(true);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.getAllByText('projectSettings.readAccess')).toHaveLength(2);
    expect(document.getElementById('settings-search-settings-subagentModels-smartRouting-label')).toBeTruthy();
    expect(screen.getByText('cat:demo:pi:sample')).toBeTruthy();
    for (const id of ['subagents', 'auxiliary-models']) {
      const section = document.getElementById('settings-search-target-personalization-' + id)!;
      expect(section.querySelector('button:enabled, [role="combobox"], [data-settings-search-action]')).toBeNull();
    }
    fireEvent.click(toggle);
    fireEvent.keyDown(toggle, { key: ' ' });
    fireEvent.keyUp(toggle, { key: ' ' });
    await act(async () => {});
    expect(save).not.toHaveBeenCalled();
  });

  it.each([
    ['cloud', false, 'desktop'],
    ['device', true, 'desktop'],
    ['device', false, 'host'],
    ['device', false, undefined],
  ] as const)('preserves editing for %s, trial=%s, runtime=%s', async (target, trial, kind) => {
    const { client, save } = await modelClient(kind);
    render(<CloudSettingsPanel name="Other" target={target} trial={trial} client={client}
      online initialTab="personalization" onBack={vi.fn()} />);
    const toggle = await smartSwitch();
    expect(screen.queryByText('projectSettings.readAccess')).toBeNull();
    fireEvent.click(toggle);
    await waitFor(() => expect(save.mock.calls[0]?.[1]).toEqual({ codexSmartSubagentRouting: false }));
    const auxiliary = document.getElementById('settings-search-target-personalization-auxiliary-models')!;
    fireEvent.click(auxiliary.querySelector('[data-settings-search-action^="Restore"]')!);
    await waitFor(() => expect(save.mock.calls[1]?.[2]).toEqual(['models']));
  });

  it('updates model access from the next handshake after losing a connection', async () => {
    const { client, cap } = await modelClient('desktop');
    const read = vi.spyOn(client, 'read');
    render(<CloudSettingsPanel name="Desk" client={client} online initialTab="personalization" onBack={vi.fn()} />);
    expect((await smartSwitch()).matches(':disabled')).toBe(true);
    read.mockRejectedValueOnce(Error('CLOUD_SETTINGS_SCOPE_CHANGED'));
    const next = { ...cap, runtimeKind: undefined };
    vi.spyOn(client, 'reconnect').mockImplementation(async () => {
      vi.mocked(client.connect).mockResolvedValue(next);
      return next;
    });
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => expect(screen.queryAllByText('projectSettings.readAccess')).toHaveLength(0));
    expect((await smartSwitch()).matches(':disabled')).toBe(false);
  });
});
