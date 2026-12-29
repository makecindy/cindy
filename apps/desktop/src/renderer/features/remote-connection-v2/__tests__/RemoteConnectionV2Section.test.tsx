// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useDeviceLinkSettings, type DeviceLinkSettings } from '@/hooks/useDeviceLinkSettings';
import type { SelfHostedRelayController } from '@/components/settings/RelayServicePanel';
import type { PeerLinksState } from '../usePeerLinks';
import { RemoteConnectionV2Section } from '../RemoteConnectionV2Section';

const stableI18n = { t: (key: string) => key, i18n: { language: 'zh-CN' } };
vi.mock('react-i18next', () => ({
  useTranslation: () => stableI18n,
}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../useRecentPresence', () => ({ useRecentPresence: () => [] }));
vi.mock('@/components/settings/useDeleteDeviceDialog', () => ({
  useDeleteDeviceDialog: () => ({ requestDelete: vi.fn(), dialog: null }),
}));

const relay = { state: { mode: 'official' } } as unknown as SelfHostedRelayController;
const deepLink = { devicesOpen: true, focusDeviceId: null, focusRequestKey: null, toggleDevices: vi.fn() };
const peerLinks: PeerLinksState = {
  links: [{ deviceId: 'peer-1', encrypted: true, path: 'direct', rttMs: 12, open: true, sentAgoMs: null, receivedAgoMs: null }],
  agentNetRoutes: [],
  relayProtocol: 'agent-net',
  relayTransport: 'udp',
  relayRttMs: 14,
  takenAt: 1,
};

function makeDevice(deviceId: string, name: string, overrides: Partial<DeviceLinkDeviceView> = {}): DeviceLinkDeviceView {
  return {
    deviceId,
    name,
    platform: 'darwin',
    appVersion: '0.1.202',
    lastSeenAt: '2026-12-24T00:00:00.000Z',
    online: true,
    busy: false,
    remoteControlEnabled: true,
    controlEnabled: true,
    isSelf: false,
    ...overrides,
  };
}

function makeSettings(overrides: Partial<DeviceLinkSettings> = {}): DeviceLinkSettings {
  const noop = vi.fn(async () => undefined);
  return {
    stateKnown: true,
    enabled: true,
    linkStatus: 'online',
    connectionIssue: null,
    standby: false,
    devices: null,
    controlledBy: [],
    revokedControllers: [],
    disabledControlDeviceIds: [],
    listError: null,
    listDenied: false,
    refreshing: false,
    refresh: noop,
    setEnabled: noop,
    rename: vi.fn(async () => undefined),
    remove: vi.fn(async () => true),
    disconnect: vi.fn(async () => undefined),
    disconnectAll: noop,
    revoke: vi.fn(async () => undefined),
    restore: vi.fn(async () => undefined),
    setDeviceControlEnabled: vi.fn(async () => undefined),
    rejoining: false,
    rejoin: noop,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function LiveTopologyHarness() {
  const s = useDeviceLinkSettings(true, true);
  return <RemoteConnectionV2Section s={s} relay={relay} deepLink={deepLink} peerLinks={peerLinks} />;
}

beforeEach(() => {
  setDataOwnerGeneration('acct-a', 1);
});

afterEach(() => {
  cleanup();
  setDataOwnerGeneration(null);
  vi.unstubAllGlobals();
});

describe('RemoteConnectionV2Section load and error states', () => {
  it('shows loading initially, reports read failure with retry (no double-click), handles second failure and recovery, and ignores stale account responses', async () => {
    const first = deferred<{ devices: DeviceLinkDeviceView[] }>();
    const second = deferred<{ devices: DeviceLinkDeviceView[] }>();
    const third = deferred<{ devices: DeviceLinkDeviceView[] }>();
    const acctBFirst = deferred<{ devices: DeviceLinkDeviceView[] }>();
    const lateAcctAFail = deferred<{ devices: DeviceLinkDeviceView[] }>();
    const queue = [first, second, third, lateAcctAFail, acctBFirst];
    const listDevices = vi.fn(() => queue.shift()!.promise);
    let fireStatusChanged: ((p: { status: string }) => void) | undefined;
    const noopUnsub = () => () => undefined;

    vi.stubGlobal('electronAPI', {
      deviceLink: {
        getState: vi.fn(async () => ({
          remoteControlEnabled: true,
          linkStatus: 'online',
          connectionIssue: null,
          standby: false,
          controlledBy: [],
          revokedControllers: [],
          disabledControlDeviceIds: [],
        })),
        listDevices,
        onStatusChanged: (cb: (p: { status: string }) => void) => {
          fireStatusChanged = cb;
          return () => { fireStatusChanged = undefined; };
        },
        onConnectionIssue: noopUnsub,
        onOwnershipChanged: noopUnsub,
        onControlEnabledChanged: noopUnsub,
        onControlledState: noopUnsub,
        onAccessRevoked: noopUnsub,
        onPresenceChanged: noopUnsub,
        onPeerLinkReset: noopUnsub,
        onPeerLinkReopened: noopUnsub,
        onControlTargetChanged: noopUnsub,
        onRemotePush: noopUnsub,
      },
    });

    render(<LiveTopologyHarness />);
    await waitFor(() => expect(listDevices).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('ccAgent.common.loading'));
    expect(screen.queryByText('settings.remoteControl.v2.empty')).toBeNull();
    expect(screen.queryByText('settings.remoteControl.v2.stats.online')).toBeNull();

    await act(async () => {
      first.reject(new Error('timeout'));
    });

    expect(screen.getByRole('alert').textContent).toContain('settings.devices.error.listFailed');
    expect(screen.queryByText('settings.remoteControl.v2.empty')).toBeNull();
    expect(screen.queryByText('settings.remoteControl.v2.stats.online')).toBeNull();

    const retryBtn = screen.getByRole('button', { name: 'commonUi.retry' }) as HTMLButtonElement;
    expect(retryBtn.disabled).toBe(false);
    fireEvent.click(retryBtn);
    await waitFor(() => expect(listDevices).toHaveBeenCalledTimes(2));
    expect(retryBtn.disabled).toBe(true);
    fireEvent.click(retryBtn);
    expect(listDevices).toHaveBeenCalledTimes(2);

    await act(async () => {
      second.reject(new Error('still failing'));
    });
    expect(screen.getByRole('alert').textContent).toContain('settings.devices.error.listFailed');
    expect((screen.getByRole('button', { name: 'commonUi.retry' }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'commonUi.retry' }));
    await waitFor(() => expect(listDevices).toHaveBeenCalledTimes(3));
    await act(async () => {
      third.resolve({
        devices: [
          makeDevice('self-a', 'Local Mac', { isSelf: true }),
          makeDevice('peer-1', 'Studio Mac'),
        ],
      });
    });

    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('settings.remoteControl.v2.empty')).toBeNull();
    expect(screen.getByText('Studio Mac')).toBeTruthy();

    act(() => {
      fireStatusChanged?.({ status: 'online' });
    });
    await waitFor(() => expect(listDevices).toHaveBeenCalledTimes(4));

    act(() => {
      setDataOwnerGeneration('acct-b', 2);
    });
    await waitFor(() => expect(listDevices).toHaveBeenCalledTimes(5));
    expect(screen.queryByText('Studio Mac')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();

    await act(async () => {
      lateAcctAFail.reject(new Error('late error from acct-a'));
    });
    expect(screen.queryByRole('alert')).toBeNull();

    await act(async () => {
      acctBFirst.resolve({
        devices: [
          makeDevice('self-b', 'Office PC', { isSelf: true }),
          makeDevice('peer-b', 'Lab Linux'),
        ],
      });
    });
    expect(screen.getByText('Lab Linux')).toBeTruthy();
    expect(screen.queryByText('Studio Mac')).toBeNull();
  });

  it('keeps the existing topology visible and shows the error banner above it when refresh fails with cached devices', async () => {
    const refresh = vi.fn(async () => undefined);
    render(
      <RemoteConnectionV2Section
        s={makeSettings({
          devices: [
            makeDevice('self-1', 'Local Mac', { isSelf: true }),
            makeDevice('peer-1', 'Studio Mac'),
          ],
          listError: 'settings.devices.error.listFailed',
          refresh,
        })}
        relay={relay}
        deepLink={deepLink}
        peerLinks={peerLinks}
      />,
    );

    expect(screen.getByRole('alert').textContent).toContain('settings.devices.error.listFailed');
    expect(screen.getByText('Studio Mac')).toBeTruthy();
    expect(screen.queryByText('settings.remoteControl.v2.empty')).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'commonUi.retry' }));
    });
    expect(refresh).toHaveBeenCalledWith(true);
  });

  it('keeps the empty state when devices loaded cleanly with no peer devices', () => {
    render(
      <RemoteConnectionV2Section
        s={makeSettings({
          devices: [makeDevice('self-1', 'Local Mac', { isSelf: true })],
          listError: null,
        })}
        relay={relay}
        deepLink={deepLink}
        peerLinks={peerLinks}
      />,
    );

    expect(screen.getByText('settings.remoteControl.v2.empty')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not spin forever or claim empty when linkStatus is stopped and devices are unloaded', () => {
    render(
      <RemoteConnectionV2Section
        s={makeSettings({
          devices: null,
          listError: null,
          linkStatus: 'stopped',
        })}
        relay={relay}
        deepLink={deepLink}
        peerLinks={peerLinks}
      />,
    );

    expect(screen.queryByText('settings.remoteControl.v2.empty')).toBeNull();
    expect(screen.queryByText('ccAgent.common.loading')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
