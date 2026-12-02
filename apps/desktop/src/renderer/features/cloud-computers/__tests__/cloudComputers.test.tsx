// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：
 *   1. CloudComputerSlotProvider（云主机卡片状态、续费条、展开详情仅含系统/配置/SSH 无软件清单、
 *      疑似登录失效提示与 4 步 CloudComputerReconnectDialog、关机一键开机、重连等待/过渡态 Spinner 与主题色 token）；
 *   2. DeviceUpdateDialog（全设备远程更新弹窗：探测版本、切换空闲自动更新与更新时段、Host 说明、
 *      检查/更新中 Spinner 尺寸与 HTML 容器旋转、忙碌提示与主题色 token）。
 * - Bug/规则依据：
 *   - 2026-12-02 Dash 确认的「1/2 全设备通用，3/4 云主机专属，界面不展示预装软件清单」；
 *   - 2026-12-02 PR #14610 实机回归：`<Spinner size="xs" />` 产出非法 `width="xs"` 导致 SVG 回退超大撑爆横幅、
 *     `<RefreshCw className="animate-spin" />` 违反 DESIGN.md §14.4（SVG 禁止直接动画）、
 *     以及 `--border-subtle`/`--surface-secondary`/`--surface-primary`/`--status-warning` 未注册导致白框与透明底。
 * - 现有覆盖缺口：原有 2 条用例只验证文案和交互调用，未断言重连等待/过渡/更新中 Spinner SVG 数值尺寸、
 *   无 raw SVG `animate-spin`，以及渲染 DOM 所引用颜色 token 在 Light/Dark 注册表中真实存在。
 * - 最小失败输入：active reconnect window + stopped/starting/powerFailed 状态云主机、`CloudComputerReconnectDialog`
 *   等待与错误态、`DeviceUpdateDialog` checking/available(busy)/downloading 态。
 * - tier：unit（jsdom + 内存 electronAPI mock，无真实网络或计时器阻塞）。
 * - 实测耗时：~2.1s（`pnpm --dir apps/desktop exec vitest run src/renderer/features/cloud-computers/__tests__/cloudComputers.test.tsx`）。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { colorRegistry } from '../../../themes/color-registry';
import '../../../themes/colors';
import { CloudComputerReconnectDialog } from '../CloudComputerReconnectDialog';
import { CloudComputerSlotProvider } from '../CloudComputerSlotProvider';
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
    });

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

    fireEvent.click(screen.getByRole('button', { name: 'cloudComputer.reconnect.startAction' }));
    await waitFor(() => {
      expect(cloudComputerReconnect).toHaveBeenCalledWith(COMPUTER_ID);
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

  function collectUnregisteredColorTokens(root: ParentNode): string[] {
    const missing = new Set<string>();
    const colorClassVarRe = /(?:^|[\s:])(?:bg|border|border-[trblxy]|text)-\[var\(--([a-z0-9-]+)\)\]/g;
    for (const el of root.querySelectorAll('*')) {
      const cls = typeof el.className === 'string' ? el.className : '';
      for (const match of cls.matchAll(colorClassVarRe)) {
        const token = match[1];
        if (
          colorRegistry.resolveDefault(token, 'light') === null
          || colorRegistry.resolveDefault(token, 'dark') === null
        ) {
          missing.add(`--${token}`);
        }
      }
    }
    return [...missing].sort();
  }

  function assertValidSpinnerSvgs(root: ParentNode, minCount: number): void {
    const spinnerSvgs = [...root.querySelectorAll('.animate-spinner svg')];
    expect(spinnerSvgs.length).toBeGreaterThanOrEqual(minCount);
    for (const svg of spinnerSvgs) {
      const width = Number(svg.getAttribute('width'));
      const height = Number(svg.getAttribute('height'));
      expect(Number.isFinite(width) && width > 0 && width <= 16).toBe(true);
      expect(Number.isFinite(height) && height > 0 && height <= 16).toBe(true);
    }
    for (const svg of root.querySelectorAll('svg')) {
      const cls = svg.getAttribute('class') ?? '';
      expect(cls).not.toMatch(/\banimate-spin\b/);
    }
  }

  it('uses numeric Spinner sizes and registered theme tokens across cloud computer banners and reconnect dialog', async () => {
    const futureExpiry = new Date(Date.now() + 10 * 60_000).toISOString();
    const machines: CloudComputerMachine[] = [
      makeMachine({
        id: 'req-reconnecting',
        computerId: '11111111-2222-4333-8444-555555555501',
        deviceId: 'dev-reconnecting',
        reconnect: { expiresAt: futureExpiry },
      }),
      makeMachine({
        id: 'req-starting',
        computerId: '11111111-2222-4333-8444-555555555502',
        deviceId: 'dev-starting',
        power: { state: 'starting', revision: 1, failed: false, companyFunded: false },
      }),
      makeMachine({
        id: 'req-stopped',
        computerId: '11111111-2222-4333-8444-555555555503',
        deviceId: 'dev-stopped',
        power: { state: 'stopped', revision: 1, failed: false, companyFunded: false },
      }),
      makeMachine({
        id: 'req-failed',
        computerId: '11111111-2222-4333-8444-555555555504',
        deviceId: 'dev-failed',
        power: { state: 'running', revision: 1, failed: true, companyFunded: false },
      }),
    ];

    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      deviceLink: {
        cloudComputerList: vi.fn(async () => ({ supported: true, maxComputers: 4, machines })),
        cloudComputerReconnect: vi.fn(async () => ({ expiresAt: futureExpiry })),
        cloudComputerPower: vi.fn(),
      },
    };

    const makeDeviceView = (deviceId: string) =>
      ({
        deviceId,
        name: deviceId,
        selfName: deviceId,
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
      }) as unknown as DeviceLinkDeviceView;

    render(
      <MemoryRouter>
        <CloudComputerSlotProvider
          enabled
          entry={null}
          directory={machines.map((m) => m.deviceId!)}
          onlineDeviceIds={new Set()}
        >
          {({ slot }) =>
            slot ? (
              <div>
                {machines.map((m) => {
                  const view = makeDeviceView(m.deviceId!);
                  return (
                    <section key={m.id}>
                      {slot.extras(view)}
                      {slot.footer?.(view)}
                    </section>
                  );
                })}
              </div>
            ) : null
          }
        </CloudComputerSlotProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText('cloudComputer.banner.reconnecting')).toBeTruthy();
    expect(screen.getByText('cloudComputer.banner.stopped')).toBeTruthy();
    expect(screen.getByText('cloudComputer.banner.likelyLostAuth')).toBeTruthy();
    expect(screen.getByText('cloudComputer.banner.powerFailed')).toBeTruthy();

    // Expand one details block and open the active-waiting reconnect dialog.
    fireEvent.click(screen.getAllByRole('button', { name: /cloudComputer\.details\.expand/ })[0]!);
    fireEvent.click(screen.getByRole('button', { name: 'cloudComputer.banner.viewProgress' }));
    expect(await screen.findByRole('button', { name: 'cloudComputer.reconnect.runInBackground' })).toBeTruthy();

    // Expect spinners in transitioning row, reconnecting banner, and dialog active step.
    assertValidSpinnerSvgs(document.body, 3);
    expect(collectUnregisteredColorTokens(document.body)).toEqual([]);

    // Also render reconnect dialog error banner and verify its color tokens.
    cleanup();
    const failReconnect = vi.fn(async () => ({ ok: false as const, code: 'FAILED' as const }));
    render(
      <CloudComputerReconnectDialog
        open
        machine={makeMachine()}
        displayName="研发云主机"
        deviceOnline={false}
        onOpenChange={() => {}}
        onStartReconnect={failReconnect}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'cloudComputer.reconnect.startAction' }));
    expect(await screen.findByText('cloudComputer.reconnect.errorFailed')).toBeTruthy();
    expect(collectUnregisteredColorTokens(document.body)).toEqual([]);
  });

  it('uses numeric Spinners, compositor-wrapped refresh icon, and registered theme tokens across DeviceUpdateDialog states', async () => {
    let resolveProbe!: (value: unknown) => void;
    const command = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveProbe = resolve;
        }),
    );

    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      selfHostedRelay: { command },
    };

    render(
      <DeviceUpdateDialog
        open
        target={{ deviceId: 'mac-checking', deviceName: 'Mac Checking', appVersion: '0.2.0', platform: 'darwin' }}
        onOpenChange={() => {}}
      />,
    );

    expect(await screen.findByText('settings.devices.updateDialog.statusChecking')).toBeTruthy();
    // Checking state renders 3 spinners: status badge, RefreshCw recheck button, and policy loading line.
    assertValidSpinnerSvgs(document.body, 3);
    expect(collectUnregisteredColorTokens(document.body)).toEqual([]);

    // Resolve into available + busy + auto-update enabled (shows busy warning box and update window divider).
    resolveProbe({
      peerUpdate: {
        ok: true,
        result: {
          version: 1,
          state: 'available',
          currentVersion: '0.2.0',
          targetVersion: '0.2.1',
          busy: true,
          platform: 'darwin',
          runtimeKind: 'desktop',
          autoRelaunchOnIdle: true,
          autoUpdateWindow: null,
          unattendedInstallSupported: true,
          canManageAutoUpdate: true,
          timeZone: 'Asia/Shanghai',
        },
      },
    });
    expect(await screen.findByText('settings.devices.updateDialog.busyHint')).toBeTruthy();
    expect(screen.getByText('settings.about.autoUpdateWindowLabel')).toBeTruthy();
    expect(collectUnregisteredColorTokens(document.body)).toEqual([]);

    // Verify updating (downloading) accent badge spinner as well.
    cleanup();
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      selfHostedRelay: {
        command: vi.fn(async () => ({
          peerUpdate: {
            ok: true,
            result: {
              version: 1,
              state: 'downloading',
              currentVersion: '0.2.0',
              targetVersion: '0.2.1',
              busy: false,
              platform: 'darwin',
              runtimeKind: 'desktop',
              autoRelaunchOnIdle: false,
              autoUpdateWindow: null,
              unattendedInstallSupported: true,
              canManageAutoUpdate: true,
            },
          },
        })),
      },
    };
    render(
      <DeviceUpdateDialog
        open
        target={{ deviceId: 'mac-updating', deviceName: 'Mac Updating', appVersion: '0.2.0', platform: 'darwin' }}
        onOpenChange={() => {}}
      />,
    );
    expect(await screen.findByText('settings.devices.updateDialog.statusDownloading')).toBeTruthy();
    assertValidSpinnerSvgs(document.body, 1);
    expect(collectUnregisteredColorTokens(document.body)).toEqual([]);
  });
});
