// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import React, { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mounts: string[] = [];

function probe(page: string) {
  return function Probe({ deviceId }: { deviceId: string }) {
    useEffect(() => {
      mounts.push(`${page} mount ${deviceId}`);
      return () => void mounts.push(`${page} unmount ${deviceId}`);
    }, []);
    return <p>{`${page} ${deviceId}`}</p>;
  };
}

vi.mock('react-i18next', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey,
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' } }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: vi.fn(() => ({ mode: 'cloud' })) }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({ useDeviceLinkDeviceList: () => ({ devices: [] }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }) }));
vi.mock('../RemoteProvidersPage', () => ({ RemoteProvidersPage: probe('remote') }));
vi.mock('../CloudProvidersSettings', () => ({ CloudProvidersSettings: probe('previous') }));

import { CloudSettingsPanel } from '../CloudSettingsView';
import { createTrialCloudSettingsClient } from '../trialClient';

vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

function renderProviders(device: { current: string }) {
  Object.assign(window, { electronAPI: {} });
  const client = createTrialCloudSettingsClient();
  const connect = client.connect.bind(client);
  client.connect = async () => ({ ...(await connect()), deviceId: device.current, providerAuthorization: 1 });
  render(
    <CloudSettingsPanel name="Cloud" client={client} online onBack={vi.fn()} initialTab="providers" ignoreCisPause />,
  );
}

beforeEach(() => {
  mounts.length = 0;
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe('cloud settings providers page', () => {
  it('mounts the remote page again for another device', async () => {
    const device = { current: 'device-a' };
    renderProviders(device);
    await screen.findByText('remote device-a');
    device.current = 'device-b';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await screen.findByText('remote device-b');
    await waitFor(() =>
      expect(mounts.filter((entry) => entry.startsWith('remote'))).toEqual(
        expect.arrayContaining(['remote unmount device-a', 'remote mount device-b']),
      ),
    );
    expect(mounts.indexOf('remote unmount device-a')).toBeLessThan(mounts.indexOf('remote mount device-b'));
    expect(mounts.some((entry) => entry.startsWith('previous'))).toBe(false);
  });

  it('mounts the remote page outside development builds too', async () => {
    vi.stubEnv('DEV', false);
    renderProviders({ current: 'device-a' });
    await screen.findByText('remote device-a');
    expect(mounts.some((entry) => entry.startsWith('previous'))).toBe(false);
  });
});
