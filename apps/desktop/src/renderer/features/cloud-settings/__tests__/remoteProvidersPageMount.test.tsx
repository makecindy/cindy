// @vitest-environment jsdom

// 测试价值
// - 生产入口与可观察结果：云设置页的「模型供应商」在开发构建里挂新的远程供应商页，按设备号挂载，
//   设备号变了整页重新挂载；其他构建仍挂原来的远程供应商页。
// - Bug 依据：新页的数据来源在页面生命周期内固定，换设备不重挂会把上一台的来源用在下一台上；新页只读，
//   提前进入正式构建会让用户失去现有的改动能力。
// - 现有覆盖缺口：页面切换只在 CloudSettingsView 的挂载分支里，没有测试覆盖。
// - 最小失败输入与 tier：同一设置页先后读到两台设备；开发与非开发构建各一次；unit。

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
vi.mock('../remoteProvidersPageFlag', () => ({ remoteProvidersPageEnabled: vi.fn(() => true) }));
vi.mock('../RemoteProvidersPage', () => ({ RemoteProvidersPage: probe('remote') }));
vi.mock('../CloudProvidersSettings', () => ({ CloudProvidersSettings: probe('previous') }));

import { CloudSettingsPanel } from '../CloudSettingsView';
import { createTrialCloudSettingsClient } from '../trialClient';
import { remoteProvidersPageEnabled } from '../remoteProvidersPageFlag';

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
  vi.mocked(remoteProvidersPageEnabled).mockReturnValue(true);
});

describe('cloud settings providers page', () => {
  it('mounts the remote page again for another device', async () => {
    const device = { current: 'device-a' };
    renderProviders(device);
    await screen.findByText('remote device-a');
    device.current = 'device-b';
    // Coming back to the window reads the instance again.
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

  it('keeps the previous page outside development builds', async () => {
    vi.mocked(remoteProvidersPageEnabled).mockReturnValue(false);
    renderProviders({ current: 'device-a' });
    await screen.findByText('previous device-a');
    expect(mounts.some((entry) => entry.startsWith('remote'))).toBe(false);
  });
});

describe('remote providers page switch', () => {
  it('is on in development builds only', async () => {
    const { remoteProvidersPageEnabled: enabled } =
      await vi.importActual<typeof import('../remoteProvidersPageFlag')>('../remoteProvidersPageFlag');
    vi.stubEnv('DEV', true);
    expect(enabled()).toBe(true);
    vi.stubEnv('DEV', false);
    expect(enabled()).toBe(false);
    vi.unstubAllEnvs();
  });
});
