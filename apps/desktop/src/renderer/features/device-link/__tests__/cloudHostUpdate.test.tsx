// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CloudHostUpdateStatusResult } from '../../../../shared/cloudComputer';
import { peerUpdateStore } from '../../remote-connection-v2/peerAppUpdate';
import { DeviceUpdateDialog } from '../DeviceUpdateDialog';
import {
  CLOUD_HOST_UPDATE_ACCEPTED_WAIT_MS,
  CLOUD_HOST_UPDATE_POLL_MS,
  describeCloudHostUpdate,
  isAtLeastVersion,
  useCloudHostUpdate,
} from '../cloudHostUpdate';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
    i18n: { language: 'zh-CN' },
  }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const COMPUTER_ID = '11111111-2222-4333-8444-555555555555';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function statusResult(overrides: Partial<CloudHostUpdateStatusResult> = {}): CloudHostUpdateStatusResult {
  return {
    supported: true,
    available: true,
    reason: null,
    latest: { version: '0.1.160' },
    operation: null,
    ...overrides,
  };
}

function operation(
  status: NonNullable<CloudHostUpdateStatusResult['operation']>['status'],
  extra: Partial<NonNullable<CloudHostUpdateStatusResult['operation']>> = {},
): NonNullable<CloudHostUpdateStatusResult['operation']> {
  return {
    id: 'op-1',
    status,
    fromVersion: '0.1.146',
    toVersion: '0.1.160',
    message: null,
    requestedAt: '2026-12-07T01:00:00.000Z',
    finishedAt: status === 'queued' || status === 'running' ? null : '2026-12-07T01:02:00.000Z',
    ...extra,
  };
}

function installApi(api: {
  status: (computerId: string) => Promise<CloudHostUpdateStatusResult>;
  update?: (request: { computerId: string; operationId: string; force: boolean }) => Promise<unknown>;
}) {
  const statusSpy = vi.fn(api.status);
  const updateSpy = vi.fn(api.update ?? (async () => ({ id: 'op-new', status: 'queued' })));
  const command = vi.fn(async () => ({
    peerUpdate: {
      ok: true,
      result: { version: 1, state: 'unsupported', currentVersion: '0.1.146', runtimeKind: 'host', platform: 'linux' },
    },
  }));
  (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
    selfHostedRelay: { command },
    deviceLink: {
      cloudComputerHostUpdateStatus: statusSpy,
      cloudComputerHostUpdate: updateSpy,
    },
  };
  return { statusSpy, updateSpy };
}

function renderCloudHostDialog() {
  return render(
    <DeviceUpdateDialog
      open
      target={{
        deviceId: 'dev-host-1',
        deviceName: 'Seoul Host',
        appVersion: '0.1.146',
        platform: 'linux',
        cloudComputerId: COMPUTER_ID,
      }}
      onOpenChange={() => {}}
    />,
  );
}

afterEach(() => {
  cleanup();
  peerUpdateStore.resetForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('describeCloudHostUpdate', () => {
  it('compares versions by major.minor.patch and never treats unknown versions as current', () => {
    expect(isAtLeastVersion('0.1.160', '0.1.160')).toBe(true);
    expect(isAtLeastVersion('0.2.0', '0.1.160')).toBe(true);
    expect(isAtLeastVersion('0.1.99', '0.1.160')).toBe(false);
    expect(isAtLeastVersion(null, '0.1.160')).toBe(false);
    expect(isAtLeastVersion('dev', '0.1.160')).toBe(false);
  });

  it('maps service answers to what the dialog shows', () => {
    expect(describeCloudHostUpdate('loading', '0.1.146')).toEqual({ kind: 'loading' });
    expect(describeCloudHostUpdate('error', '0.1.146')).toEqual({ kind: 'error' });
    expect(describeCloudHostUpdate(statusResult({ supported: false }), '0.1.146')).toEqual({ kind: 'unsupported' });
    expect(
      describeCloudHostUpdate(statusResult({ available: false, reason: 'disabled', latest: null }), '0.1.146'),
    ).toEqual({ kind: 'unsupported' });
    expect(
      describeCloudHostUpdate(statusResult({ available: false, reason: 'not_running' }), '0.1.146'),
    ).toEqual({ kind: 'unavailable', reason: 'not_running' });
    expect(describeCloudHostUpdate(statusResult({ latest: null }), '0.1.146')).toEqual({
      kind: 'unavailable',
      reason: null,
    });
    expect(
      describeCloudHostUpdate(statusResult({ available: false, operation: operation('running') }), '0.1.146'),
    ).toEqual({ kind: 'in-progress', targetVersion: '0.1.160' });
    expect(describeCloudHostUpdate(statusResult(), '0.1.146')).toEqual({
      kind: 'ready',
      latestVersion: '0.1.160',
      upToDate: false,
      outcome: null,
    });
    expect(describeCloudHostUpdate(statusResult(), '0.1.160')).toMatchObject({ kind: 'ready', upToDate: true });
  });

  it('keeps a finished update visible when started here or recent, and counts a fresh update as current', () => {
    const now = Date.parse('2026-12-07T01:10:00.000Z');
    const updated = statusResult({ operation: operation('updated') });
    expect(describeCloudHostUpdate(updated, '0.1.146', new Set(), now)).toEqual({
      kind: 'ready',
      latestVersion: '0.1.160',
      upToDate: true,
      outcome: { status: 'updated', targetVersion: '0.1.160' },
    });
    const later = Date.parse('2026-12-07T03:00:00.000Z');
    expect(describeCloudHostUpdate(updated, '0.1.146', new Set(), later)).toMatchObject({
      upToDate: false,
      outcome: null,
    });
    expect(describeCloudHostUpdate(updated, '0.1.146', new Set(['op-1']), later)).toMatchObject({
      outcome: { status: 'updated' },
    });
  });
});

describe('useCloudHostUpdate', () => {
  it('reads again every few seconds while the update is in progress and stops once it ends', async () => {
    vi.useFakeTimers();
    const answers = [
      statusResult({ operation: operation('queued') }),
      statusResult({ operation: operation('running') }),
      statusResult({ operation: operation('updated') }),
    ];
    const { statusSpy } = installApi({ status: async () => answers.shift() ?? statusResult() });

    const { result } = renderHook(() => useCloudHostUpdate({ open: true, computerId: COMPUTER_ID }));
    await act(async () => {});
    expect(statusSpy).toHaveBeenCalledTimes(1);
    expect(result.current.status).toMatchObject({ operation: { status: 'queued' } });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLOUD_HOST_UPDATE_POLL_MS);
    });
    expect(statusSpy).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLOUD_HOST_UPDATE_POLL_MS);
    });
    expect(statusSpy).toHaveBeenCalledTimes(3);
    expect(result.current.status).toMatchObject({ operation: { status: 'updated' } });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLOUD_HOST_UPDATE_POLL_MS * 3);
    });
    expect(statusSpy).toHaveBeenCalledTimes(3);
  });

  it('keeps following an update through a failed read and reads it again', async () => {
    vi.useFakeTimers();
    const answers: Array<CloudHostUpdateStatusResult | Error> = [
      statusResult({ operation: operation('queued') }),
      new Error('[NETWORK_ERROR] offline'),
      statusResult({ operation: operation('running') }),
      statusResult({ operation: operation('updated') }),
    ];
    const { statusSpy } = installApi({
      status: async () => {
        const next = answers.shift() ?? statusResult();
        if (next instanceof Error) throw next;
        return next;
      },
    });
    const { result } = renderHook(() => useCloudHostUpdate({ open: true, computerId: COMPUTER_ID }));
    await act(async () => {});
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLOUD_HOST_UPDATE_POLL_MS);
    });
    expect(statusSpy).toHaveBeenCalledTimes(2);
    expect(result.current.status).toMatchObject({ operation: { status: 'queued' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLOUD_HOST_UPDATE_POLL_MS);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLOUD_HOST_UPDATE_POLL_MS);
    });
    expect(statusSpy).toHaveBeenCalledTimes(4);
    expect(result.current.status).toMatchObject({ operation: { status: 'updated' } });
  });

  it('keeps an accepted update in progress until the service reports it, for a minute at most', async () => {
    vi.useFakeTimers();
    let reported: CloudHostUpdateStatusResult = statusResult();
    const { statusSpy } = installApi({
      status: async () => reported,
      update: async () => ({ id: 'op-new', status: 'queued' }),
    });
    const { result } = renderHook(() => useCloudHostUpdate({ open: true, computerId: COMPUTER_ID }));
    await act(async () => {});
    await act(async () => {
      await result.current.request(false);
    });
    expect(statusSpy).toHaveBeenCalledTimes(2);
    expect(result.current.status).toMatchObject({ operation: { id: 'op-new', status: 'queued' } });

    reported = statusResult({ operation: operation('running', { id: 'op-new' }) });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLOUD_HOST_UPDATE_POLL_MS);
    });
    expect(result.current.status).toMatchObject({ operation: { id: 'op-new', status: 'running' } });

    reported = statusResult();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLOUD_HOST_UPDATE_POLL_MS);
    });
    expect(result.current.status).toMatchObject({ operation: null });
  });

  it('gives an accepted update up once the service has not shown it for a minute', async () => {
    vi.useFakeTimers();
    installApi({ status: async () => statusResult(), update: async () => ({ id: 'op-new', status: 'queued' }) });
    const { result } = renderHook(() => useCloudHostUpdate({ open: true, computerId: COMPUTER_ID }));
    await act(async () => {});
    await act(async () => {
      await result.current.request(false);
    });
    expect(result.current.status).toMatchObject({ operation: { id: 'op-new' } });
    for (let elapsed = 0; elapsed <= CLOUD_HOST_UPDATE_ACCEPTED_WAIT_MS; elapsed += CLOUD_HOST_UPDATE_POLL_MS) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CLOUD_HOST_UPDATE_POLL_MS);
      });
    }
    expect(result.current.status).toMatchObject({ operation: null });
  });

  it('stops asking while the window is hidden and reads at once when it is shown again', async () => {
    vi.useFakeTimers();
    const { statusSpy } = installApi({ status: async () => statusResult({ operation: operation('running') }) });
    let hiddenChange: ((hidden: boolean) => void) | undefined;
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI.onWindowHiddenChange = (
      listener: (hidden: boolean) => void,
    ) => {
      hiddenChange = listener;
      return () => {};
    };
    renderHook(() => useCloudHostUpdate({ open: true, computerId: COMPUTER_ID }));
    await act(async () => {});
    expect(statusSpy).toHaveBeenCalledTimes(1);

    act(() => hiddenChange?.(true));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLOUD_HOST_UPDATE_POLL_MS * 4);
    });
    expect(statusSpy).toHaveBeenCalledTimes(1);

    await act(async () => hiddenChange?.(false));
    expect(statusSpy).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLOUD_HOST_UPDATE_POLL_MS);
    });
    expect(statusSpy).toHaveBeenCalledTimes(3);
  });

  it('treats a Host without the channel as unsupported, and other read errors as a failure', async () => {
    installApi({
      status: async () => {
        throw new Error('[UNSUPPORTED_CAPABILITY] no such channel');
      },
    });
    const unsupported = renderHook(() => useCloudHostUpdate({ open: true, computerId: COMPUTER_ID }));
    await waitFor(() => expect(unsupported.result.current.status).toMatchObject({ supported: false }));

    installApi({
      status: async () => {
        throw new Error('[NETWORK_ERROR] offline');
      },
    });
    const failed = renderHook(() => useCloudHostUpdate({ open: true, computerId: COMPUTER_ID }));
    await waitFor(() => expect(failed.result.current.status).toBe('error'));
  });
});

describe('DeviceUpdateDialog for a cloud Host', () => {
  it('keeps the usual Host dialog when the service has no Host update', async () => {
    const { statusSpy } = installApi({
      status: async () => ({ supported: false, available: false, reason: null, latest: null, operation: null }),
    });
    renderCloudHostDialog();

    expect(await screen.findByText('settings.devices.updateDialog.hostNote')).toBeTruthy();
    expect(statusSpy).toHaveBeenCalledWith(COMPUTER_ID);
    expect(screen.queryByText(/settings\.devices\.updateDialog\.installNow/)).toBeNull();
    expect(screen.queryByText(/cloudHost\./)).toBeNull();
  });

  it('keeps the usual Host dialog when the feature is switched off', async () => {
    installApi({ status: async () => statusResult({ available: false, reason: 'disabled', latest: null }) });
    renderCloudHostDialog();
    expect(await screen.findByText('settings.devices.updateDialog.hostNote')).toBeTruthy();
    expect(screen.queryByText(/settings\.devices\.updateDialog\.installNow/)).toBeNull();
  });

  it('shows one line for why the Host cannot update now, without a button', async () => {
    installApi({ status: async () => statusResult({ available: false, reason: 'not_running' }) });
    renderCloudHostDialog();
    expect(await screen.findByText('settings.devices.updateDialog.cloudHost.reasonNotRunning')).toBeTruthy();
    expect(screen.getByText('settings.devices.updateDialog.cloudHost.statusBlocked')).toBeTruthy();
    expect(screen.queryByText(/settings\.devices\.updateDialog\.installNow/)).toBeNull();
    expect(screen.queryByText('settings.devices.updateDialog.hostNote')).toBeNull();
  });

  it('says a computer past its paid term has to be renewed first', async () => {
    installApi({ status: async () => statusResult({ available: false, reason: 'expired' }) });
    renderCloudHostDialog();
    expect(await screen.findByText('settings.devices.updateDialog.cloudHost.reasonExpired')).toBeTruthy();
    expect(screen.queryByText(/settings\.devices\.updateDialog\.installNow/)).toBeNull();
  });

  it('says a Host too old to take updates online needs one reinstall, instead of calling the computer unsupported', async () => {
    installApi({ status: async () => statusResult({ available: false, reason: 'host_outdated' }) });
    renderCloudHostDialog();
    expect(await screen.findByText('settings.devices.updateDialog.cloudHost.reasonHostOutdated')).toBeTruthy();
    expect(screen.queryByText('settings.devices.updateDialog.cloudHost.reasonUnsupported')).toBeNull();
    expect(screen.queryByText(/settings\.devices\.updateDialog\.installNow/)).toBeNull();
  });

  it('asks the service to update after confirming, with a fresh operation id', async () => {
    let current = statusResult();
    const { updateSpy } = installApi({
      status: async () => current,
      update: async (request) => {
        current = statusResult({ operation: operation('queued', { id: request.operationId }) });
        return { id: request.operationId, status: 'queued' };
      },
    });
    renderCloudHostDialog();

    expect(
      await screen.findByText(
        'settings.devices.updateDialog.cloudHost.availableNote:{"current":"0.1.146","target":"0.1.160"}',
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByText('settings.devices.updateDialog.installNow:{"version":"0.1.160"}'));
    expect(
      await screen.findByText(
        'settings.devices.updateDialog.cloudHost.confirmDescription:{"from":"0.1.146","to":"0.1.160"}',
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByText('settings.remoteControl.v2.peerUpdate.confirm.action'));

    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    const request = updateSpy.mock.calls[0][0];
    expect(request).toMatchObject({ computerId: COMPUTER_ID, force: false });
    expect(request.operationId).toMatch(UUID_RE);
    expect(await screen.findByText('settings.devices.updateDialog.cloudHost.statusUpdating')).toBeTruthy();
    expect(
      screen.getByText('settings.devices.updateDialog.cloudHost.updatingNote:{"version":"0.1.160"}'),
    ).toBeTruthy();
    expect(screen.queryByText(/settings\.devices\.updateDialog\.installNow/)).toBeNull();
  });

  it('offers to update anyway after a busy result, sending force=true', async () => {
    const { updateSpy } = installApi({
      status: async () => statusResult({ operation: operation('busy', { finishedAt: new Date().toISOString() }) }),
    });
    renderCloudHostDialog();

    const outcome = await screen.findByTestId('cloud-host-update-outcome');
    expect(outcome.textContent).toContain('settings.devices.updateDialog.cloudHost.outcomeBusy');
    fireEvent.click(screen.getByText('settings.devices.updateDialog.cloudHost.forceUpdate'));
    expect(
      await screen.findByText('settings.devices.updateDialog.cloudHost.forceConfirmDescription'),
    ).toBeTruthy();
    const confirmButtons = screen.getAllByText('settings.devices.updateDialog.cloudHost.forceUpdate');
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);

    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    expect(updateSpy.mock.calls[0][0]).toMatchObject({ computerId: COMPUTER_ID, force: true });
  });

  it('shows the result of a recent update and no button once the Host is current', async () => {
    installApi({
      status: async () =>
        statusResult({ operation: operation('updated', { finishedAt: new Date().toISOString() }) }),
    });
    renderCloudHostDialog();

    const outcome = await screen.findByTestId('cloud-host-update-outcome');
    expect(outcome.textContent).toContain('settings.devices.updateDialog.cloudHost.outcomeUpdated:{"version":"0.1.160"}');
    expect(screen.getByText('settings.devices.updateDialog.statusUpToDate')).toBeTruthy();
    expect(screen.queryByText(/settings\.devices\.updateDialog\.installNow/)).toBeNull();
    expect(screen.queryByText('settings.devices.updateDialog.cloudHost.forceUpdate')).toBeNull();
  });
});
