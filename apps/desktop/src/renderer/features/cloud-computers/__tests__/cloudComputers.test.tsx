// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：
 *   1. CloudComputerSlotProvider（云主机卡片状态、续费条、展开详情仅含系统/配置/SSH 无软件清单、
 *      疑似登录失效提示与 4 步 CloudComputerReconnectDialog、关机一键开机；设备卡片共享「⋯」菜单里的
 *      云操作行：「展开 / 收起详情」只在已打开的详情里提供，卡片上点它不会有反应，没有可用项时不出空组）；
 *   2. DeviceUpdateDialog（全设备远程更新弹窗：探测版本、切换空闲自动更新与更新时段、Host 说明）。
 * - Bug/规则依据：2026-12-02 Dash 确认的「1/2 全设备通用，3/4 云主机专属，界面不展示预装软件清单」；
 *   PR #15210 评审 P2（卡片「⋯」里的「展开详情」只切换状态、详情没打开时看不到任何变化）。
 * - 最小失败输入（菜单行）：一台运行中的云电脑，按卡片位置取菜单行，不应含 cloudComputer.details.expand。
 * - tier：unit（jsdom + 内存 electronAPI mock，无真实网络或计时器阻塞）。
 */
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import type { DeviceMenuPlace } from '@/components/settings/MyDevicesPanel';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { CloudComputerSlotProvider } from '../CloudComputerSlotProvider';
import { useCloudComputers } from '../useCloudComputers';
import { DeviceUpdateDialog } from '../../device-link/DeviceUpdateDialog';
import { peerUpdateStore } from '../../remote-connection-v2/peerAppUpdate';
import type { CloudComputerMachine } from '../../../../shared/cloudComputer';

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

vi.mock('@/contexts/AuthContext', () => ({
  useOptionalAuthUser: () => ({ id: 'member-1', membershipKind: 'org', orgId: 'org-1' }),
  useOptionalDataOwnerGeneration: () => 1,
}));

const COMPUTER_ID = '11111111-2222-4333-8444-555555555555';

function makeMachine(overrides: Partial<CloudComputerMachine> = {}): CloudComputerMachine {
  return {
    id: 'req-1',
    computerId: COMPUTER_ID,
    deviceId: 'dev-cloud-1',
    name: '研发云主机',
    runtime: 'desktop',
    region: 'sg',
    location: { id: 'sg', name: 'Singapore', nameZh: '新加坡' },
    specs: {
      cpu: 4,
      ramGb: 8,
      diskGb: 80,
      transferGb: 2000,
      publicIpv4: true,
      billingPolicy: 'monthly-prepaid',
    },
    monthlyPrice: 99,
    priceCurrency: 'CNY',
    status: 'linked',
    power: { state: 'running', revision: 1, failed: false, companyFunded: false },
    billing: {
      autoRenew: true,
      ceiling: 99,
      revision: 1,
      termEnd: '2026-12-31T00:00:00.000Z',
      renewalPrice: 99,
      lastStatus: 'succeeded',
      lastCompanyPaid: false,
    },
    reconnect: { expiresAt: null },
    ...overrides,
  };
}

describe('CloudComputerSlotProvider & DeviceUpdateDialog', () => {
  afterEach(() => {
    cleanup();
    peerUpdateStore.resetForTest();
    vi.restoreAllMocks();
  });

  it('keeps a reboot pending until a post-write read confirms a newer power revision', async () => {
    const machine = makeMachine();
    const list = (revision: number, failed = false) => ({
      supported: true,
      maxComputers: 2,
      machines: [makeMachine({ power: { ...machine.power!, revision, failed } })],
    });
    let resolveOldRead!: (value: ReturnType<typeof list>) => void;
    const oldRead = new Promise<ReturnType<typeof list>>((resolve) => { resolveOldRead = resolve; });
    const cloudComputerList = vi.fn()
      .mockResolvedValueOnce(list(1))
      .mockReturnValueOnce(oldRead)
      .mockResolvedValueOnce(list(1))
      .mockResolvedValueOnce(list(2, true));
    const cloudComputerPower = vi.fn().mockResolvedValue({ id: 'operation-id', status: 'accepted' });
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      deviceLink: { cloudComputerList, cloudComputerPower },
    };
    const { result } = renderHook(() => useCloudComputers({ enabled: true }));
    await waitFor(() => expect(result.current.machines[0]?.power?.revision).toBe(1));
    act(() => { void result.current.refresh(); });
    await act(async () => { expect(await result.current.runPower(machine, 'reboot')).toEqual({ ok: true }); });
    expect(cloudComputerList).toHaveBeenCalledTimes(2);
    expect(result.current.pendingPower[COMPUTER_ID]).toBe('reboot');
    await act(async () => { resolveOldRead(list(2)); });
    expect(cloudComputerList).toHaveBeenCalledTimes(3);
    expect(result.current.pendingPower[COMPUTER_ID]).toBe('reboot');
    await act(async () => { await result.current.refresh(); });
    expect(result.current.pendingPower[COMPUTER_ID]).toBeUndefined();
    expect(result.current.machines[0]?.power?.failed).toBe(true);
  });

  it.each(['power', 'reconnect'] as const)('reconciles an unknown %s receipt with a fresh read and no replay', async (action) => {
    const machine = makeMachine();
    const cloudComputerList = vi.fn().mockResolvedValue({ supported: true, maxComputers: 2, machines: [machine] });
    const cloudComputerPower = vi.fn().mockRejectedValue(new Error('[RESULT_UNKNOWN] Receipt lost'));
    const cloudComputerReconnect = vi.fn().mockRejectedValue(new Error('[RESULT_UNKNOWN] Receipt lost'));
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      deviceLink: { cloudComputerList, cloudComputerPower, cloudComputerReconnect },
    };
    const { result } = renderHook(() => useCloudComputers({ enabled: true }));
    await waitFor(() => expect(result.current.machines).toHaveLength(1));
    await act(async () => {
      const outcome = action === 'power'
        ? await result.current.runPower(machine, 'reboot')
        : await result.current.requestReconnect(machine);
      expect(outcome).toEqual({ ok: false, code: 'RESULT_UNKNOWN' });
    });
    expect(cloudComputerList).toHaveBeenCalledTimes(2);
    expect(cloudComputerPower).toHaveBeenCalledTimes(action === 'power' ? 1 : 0);
    expect(cloudComputerReconnect).toHaveBeenCalledTimes(action === 'reconnect' ? 1 : 0);
  });

  it.each([
    { ipcCode: 'ACCOUNT_REAUTH_REQUIRED', powerCode: 'ACCOUNT_REAUTH_REQUIRED', reconnectCode: 'ACCOUNT_REAUTH_REQUIRED', rereads: 0 },
    { ipcCode: 'PRECONDITION_FAILED', powerCode: 'PRECONDITION_FAILED', reconnectCode: 'PRECONDITION_FAILED', rereads: 0 },
    { ipcCode: 'CLOUD_COMPUTER_STATE_CHANGED', powerCode: 'STATE_CHANGED', reconnectCode: 'UNAVAILABLE', rereads: 3 },
  ])('distinguishes $ipcCode from an unknown write receipt', async ({ ipcCode, powerCode, reconnectCode, rereads }) => {
    const machine = makeMachine();
    const cloudComputerList = vi.fn().mockResolvedValue({ supported: true, maxComputers: 2, machines: [machine] });
    const cloudComputerPower = vi.fn().mockRejectedValue(new Error(`[${ipcCode}] Write rejected`));
    const cloudComputerReconnect = vi.fn().mockRejectedValue(new Error(`[${ipcCode}] Write rejected`));
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      deviceLink: { cloudComputerList, cloudComputerPower, cloudComputerReconnect },
    };
    const { result } = renderHook(() => useCloudComputers({ enabled: true }));
    await waitFor(() => expect(result.current.machines).toHaveLength(1));
    for (const attempt of [1, 2]) {
      await act(async () => {
        expect(await result.current.runPower(machine, 'reboot')).toEqual({ ok: false, code: powerCode });
      });
      expect(cloudComputerPower).toHaveBeenCalledTimes(attempt);
    }
    await act(async () => {
      expect(await result.current.requestReconnect(machine)).toEqual({ ok: false, code: reconnectCode });
    });
    expect(cloudComputerReconnect).toHaveBeenCalledTimes(1);
    expect(cloudComputerList).toHaveBeenCalledTimes(1 + rereads);
    const [firstId, secondId] = cloudComputerPower.mock.calls.map(([request]) => request.operationId);
    expect(firstId).toEqual(expect.any(String));
    if (powerCode === 'STATE_CHANGED') expect(secondId).not.toBe(firstId);
    else expect(secondId).toBe(firstId);
  });

  it('offers a retry when the first cloud host list read fails with no cached machines', async () => {
    const cloudComputerList = vi.fn()
      .mockRejectedValueOnce(new Error('Network disconnected'))
      .mockResolvedValueOnce({ supported: true, maxComputers: 2, machines: [makeMachine()] });
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      deviceLink: { cloudComputerList },
    };
    render(
      <MemoryRouter>
        <CloudComputerSlotProvider enabled entry={null} directory={[]} onlineDeviceIds={new Set()}>
          {({ slot }) => <>{slot?.listError}{slot?.standaloneCards?.map((card) => card.name)}</>}
        </CloudComputerSlotProvider>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'commonUi.retry' }));
    expect(await screen.findByText('研发云主机')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'commonUi.retry' })).toBeNull();
    expect(cloudComputerList).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      power: 'running',
      place: 'card',
      rows: ['cloudComputer.menu.stop', 'cloudComputer.menu.reboot', 'cloudComputer.menu.reconnect'],
    },
    {
      power: 'running',
      place: 'details',
      rows: [
        'cloudComputer.menu.stop',
        'cloudComputer.menu.reboot',
        'cloudComputer.menu.reconnect',
        'cloudComputer.details.expand',
      ],
    },
    // Starting up with no console entry: nothing a card's menu could offer, so no empty group.
    { power: 'starting', place: 'card', rows: null },
  ] as const)('gives the shared device menu $place rows for a $power cloud computer', async ({ power, place, rows }) => {
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      deviceLink: {
        cloudComputerList: vi.fn(async () => ({
          supported: true,
          maxComputers: 2,
          machines: [makeMachine({ power: { state: power, revision: 1, failed: false, companyFunded: false } })],
        })),
        cloudComputerPower: vi.fn(),
      },
    };
    const deviceView = { deviceId: 'dev-cloud-1', name: '研发云主机' } as unknown as DeviceLinkDeviceView;

    render(
      <MemoryRouter>
        <CloudComputerSlotProvider enabled entry={null} directory={['dev-cloud-1']} onlineDeviceIds={new Set()}>
          {({ slot }) => {
            const items = slot?.menuItems?.(deviceView, place as DeviceMenuPlace);
            return slot?.titleBadge?.('dev-cloud-1') ? (
              <>
                <output data-testid="menu-rows">{items === null ? 'none' : 'rows'}</output>
                <DropdownMenu open>
                  <DropdownMenuTrigger>menu</DropdownMenuTrigger>
                  <DropdownMenuContent>{items}</DropdownMenuContent>
                </DropdownMenu>
              </>
            ) : null;
          }}
        </CloudComputerSlotProvider>
      </MemoryRouter>,
    );

    const marker = await screen.findByTestId('menu-rows');
    if (rows === null) {
      expect(marker.textContent).toBe('none');
      return;
    }
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(rows);
  });

  it('renders lost-auth reconnect banner, opens 4-step reconnect dialog, and keeps details free of software list', async () => {
    let reconnectExpiresAt: string | null = null;
    const cloudComputerList = vi.fn(async () => ({
      supported: true,
      maxComputers: 2,
      machines: [makeMachine({ reconnect: { expiresAt: reconnectExpiresAt } })],
    }));
    const cloudComputerReconnect = vi.fn(async () => {
      reconnectExpiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
      return { expiresAt: reconnectExpiresAt };
    }).mockRejectedValueOnce(new Error('[ACCOUNT_REAUTH_REQUIRED] Sign in again'));

    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      deviceLink: {
        cloudComputerList,
        cloudComputerReconnect,
        cloudComputerPower: vi.fn(),
      },
    };

    const deviceView = {
      deviceId: 'dev-cloud-1',
      name: '研发云主机',
      selfName: '研发云主机',
      platform: 'linux',
      app: 'cindy',
      appVersion: '0.2.1',
      online: false,
      busy: false,
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
      lastSeenAt: null,
      deviceInfo: null,
    } as unknown as DeviceLinkDeviceView;

    render(
      <MemoryRouter>
        <CloudComputerSlotProvider
          enabled
          entry={null}
          directory={['dev-cloud-1']}
          onlineDeviceIds={new Set()}
        >
          {({ slot }) =>
            slot ? (
              <div>
                <div>{slot.titleBadge?.('dev-cloud-1')}</div>
                <div>{slot.extras(deviceView)}</div>
                <div>{slot.footer?.(deviceView)}</div>
              </div>
            ) : null
          }
        </CloudComputerSlotProvider>
      </MemoryRouter>,
    );

    // Lost-auth banner appears when server says running + reconnectable while Device Link is offline.
    expect(await screen.findByText('cloudComputer.banner.likelyLostAuth')).toBeTruthy();
    expect(screen.getByText('cloudComputer.badge')).toBeTruthy();

    // Details show only System, Specs, SSH (never preinstalled software list).
    fireEvent.click(screen.getByRole('button', { name: /cloudComputer\.details\.expand/ }));
    expect(screen.getByText('cloudComputer.details.systemLabel')).toBeTruthy();
    expect(screen.getByText('cloudComputer.details.specsLabel')).toBeTruthy();
    expect(screen.getByText('cloudComputer.details.sshLabel')).toBeTruthy();
    expect(screen.queryByText(/Docker|Node\.js|uv|mise/i)).toBeNull();

    // Open 4-step reconnect dialog and start reconnect.
    fireEvent.click(screen.getByRole('button', { name: /cloudComputer\.menu\.reconnect/ }));
    expect(await screen.findByText(/cloudComputer\.reconnect\.title/)).toBeTruthy();
    expect(screen.getByText('cloudComputer.reconnect.steps.windowTitle')).toBeTruthy();
    expect(screen.getByText('cloudComputer.reconnect.steps.checkinTitle')).toBeTruthy();
    expect(screen.getByText('cloudComputer.reconnect.steps.verifyTitle')).toBeTruthy();
    expect(screen.getByText('cloudComputer.reconnect.steps.restoreTitle')).toBeTruthy();

    const startReconnect = screen.getByRole('button', { name: 'cloudComputer.reconnect.startAction' });
    fireEvent.click(startReconnect);
    expect(await screen.findByText('logic.confirm.sessionExpiredDescription')).toBeTruthy();
    expect(cloudComputerReconnect).toHaveBeenCalledTimes(1);
    fireEvent.click(startReconnect);
    await waitFor(() => {
      expect(cloudComputerReconnect).toHaveBeenNthCalledWith(2, COMPUTER_ID);
    });
    expect(await screen.findByRole('button', { name: 'cloudComputer.reconnect.runInBackground' })).toBeTruthy();
  });

  it('probes peer update status and updates auto-update policy inside DeviceUpdateDialog', async () => {
    let autoRelaunchOnIdle = false;
    const command = vi.fn(async (input: { type: string; deviceId?: string; request: Record<string, unknown> }) => {
      if (input.request.action === 'set-policy') {
        autoRelaunchOnIdle = Boolean(input.request.autoRelaunchOnIdle);
      }
      return {
        peerUpdate: {
          ok: true,
          result: {
            version: 1,
            state: 'available',
            currentVersion: '0.2.0',
            targetVersion: '0.2.1',
            busy: false,
            platform: 'darwin',
            runtimeKind: 'desktop',
            autoRelaunchOnIdle,
            autoUpdateWindow: null,
            unattendedInstallSupported: true,
            canManageAutoUpdate: true,
            timeZone: 'Asia/Shanghai',
          },
        },
      };
    });

    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      selfHostedRelay: { command },
    };

    render(
      <DeviceUpdateDialog
        open
        target={{ deviceId: 'mac-mini', deviceName: 'Office Mac', appVersion: '0.2.0', platform: 'darwin' }}
        onOpenChange={() => {}}
      />,
    );

    // Checking spinners must emit numeric px SVG dimensions (never string tokens like "xs" that blow up to 300px).
    for (const svg of document.querySelectorAll('svg')) {
      expect(Number(svg.getAttribute('width'))).toBeGreaterThan(0);
      expect(Number(svg.getAttribute('height'))).toBeGreaterThan(0);
    }

    const toggle = await screen.findByRole('switch', { name: 'settings.about.autoUpdateLabel' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(command).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'peer-app-update',
          deviceId: 'mac-mini',
          request: { action: 'set-policy', autoRelaunchOnIdle: true },
        }),
      );
    });
    expect(await screen.findByText('settings.about.autoUpdateWindowLabel')).toBeTruthy();
  });

  it('displays exact running task count and resumability guidance in DeviceUpdateDialog', async () => {
    const command = vi.fn(async () => ({
      peerUpdate: {
        ok: true,
        result: {
          version: 1,
          state: 'available',
          currentVersion: '0.2.0',
          targetVersion: '0.2.1',
          busy: true,
          activeTaskCount: 3,
          hasNonResumableBackgroundWork: false,
          platform: 'darwin',
          runtimeKind: 'desktop',
        },
      },
    }));

    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      selfHostedRelay: { command },
    };

    const { rerender } = render(
      <DeviceUpdateDialog
        open={false}
        target={null}
        onOpenChange={() => {}}
      />,
    );

    // Transitioning null -> target -> null exercises React hook ordering across dialog open/close.
    rerender(
      <DeviceUpdateDialog
        open
        target={{ deviceId: 'mac-busy', deviceName: 'Busy Mac', appVersion: '0.2.0', platform: 'darwin' }}
        onOpenChange={() => {}}
      />,
    );

    const notice = await screen.findByTestId('update-dialog-activity-notice');
    expect(notice.textContent).toContain('settings.devices.updateDialog.activityTasksOnly:{"count":3}');

    rerender(
      <DeviceUpdateDialog
        open={false}
        target={null}
        onOpenChange={() => {}}
      />,
    );
  });

  it('falls back to generic busyHint when activeTaskCount is 0 and hasNonResumableBackgroundWork is false', async () => {
    const command = vi.fn().mockResolvedValue({
      peerUpdate: {
        ok: true,
        result: {
          version: 1,
          state: 'available',
          currentVersion: '0.2.0',
          targetVersion: '0.2.2',
          busy: true,
          activeTaskCount: 0,
          hasNonResumableBackgroundWork: false,
          platform: 'darwin',
          runtimeKind: 'desktop',
        },
      },
    });
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      selfHostedRelay: { command },
    };

    render(
      <DeviceUpdateDialog
        open
        target={{ deviceId: 'mac-race', deviceName: 'Race Mac', appVersion: '0.2.0', platform: 'darwin' }}
        onOpenChange={() => {}}
      />,
    );

    const notice = await screen.findByTestId('update-dialog-activity-notice');
    expect(notice.textContent).toContain('settings.devices.updateDialog.busyHint');
    expect(notice.textContent).not.toContain('activityBackgroundOnly');
  });

  it('hydrates cached cloud computers immediately on reopen without flashing loading or empty', async () => {
    let resolveSecond!: (value: { supported: boolean; maxComputers: number; machines: CloudComputerMachine[] }) => void;
    const secondRead = new Promise<{ supported: boolean; maxComputers: number; machines: CloudComputerMachine[] }>((resolve) => {
      resolveSecond = resolve;
    });
    const cloudComputerList = vi.fn()
      .mockResolvedValueOnce({ supported: true, maxComputers: 2, machines: [makeMachine({ name: '新加坡云主机' })] })
      .mockReturnValueOnce(secondRead);
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      deviceLink: { cloudComputerList },
    };

    const first = renderHook(() => useCloudComputers({ enabled: true }));
    await waitFor(() => expect(first.result.current.machines[0]?.name).toBe('新加坡云主机'));
    first.unmount();

    // Reopening the modal mounts a fresh hook against the same bridge: frame 0 already has cached machines & loading=false.
    const second = renderHook(() => useCloudComputers({ enabled: true }));
    expect(second.result.current.loading).toBe(false);
    expect(second.result.current.machines[0]?.name).toBe('新加坡云主机');

    await act(async () => {
      resolveSecond({ supported: true, maxComputers: 2, machines: [makeMachine({ name: '新加坡云主机 v2' })] });
      await secondRead;
    });
    expect(second.result.current.machines[0]?.name).toBe('新加坡云主机 v2');
    second.unmount();
  });
});
