// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SelfHostedRelayCommand,
  SelfHostedRelayCommandResult,
  SelfHostedRelayDeployJobView,
  SelfHostedRelayDeploymentView,
  SelfHostedRelayState,
} from '../../../../shared/selfHostedRelay';
import { RelayServicePanel, type SelfHostedRelayController } from '../RelayServicePanel';

const confirmMock = vi.hoisted(() => vi.fn(async () => true));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useOptionalConfirmDialog: () => ({ confirm: confirmMock }),
}));

const DEPLOY = 'settings.remoteControl.relay.deploy';
const ROUTE = 'settings.remoteControl.relay.route';
const SERVER = 'settings.remoteControl.relay.server';
const MANAGE = 'settings.remoteControl.relay.manage';

const baseDeployment: SelfHostedRelayDeploymentView = {
  relayId: '11111111-1111-4111-8111-111111111111',
  sshHostId: 'demo-server',
  address: '203.0.113.10',
  baseUrl: 'https://203.0.113.10',
  name: 'Office Relay',
  relayVersion: '0.2.0',
  deployedAt: '2026-12-01T00:00:00.000Z',
  active: false,
  upgradeAvailable: false,
};

function makeState(overrides: {
  deployments?: SelfHostedRelayDeploymentView[];
  deployJob?: SelfHostedRelayDeployJobView | null;
  unsupported?: true;
} = {}): SelfHostedRelayState {
  return {
    available: true,
    ...(overrides.unsupported ? { unsupported: true } : {}),
    mode: 'official',
    relay: null,
    issue: null,
    host: {
      enabled: false,
      running: false,
      error: null,
      port: 47820,
      listenAll: false,
      externalUrl: null,
      suggestedUrls: [],
    },
    deployments: overrides.deployments ?? [baseDeployment],
    deployJob: overrides.deployJob ?? null,
    bundledRelayVersion: '0.3.0',
    joinLink: null,
    pendingRequests: [],
    join: { status: 'idle' },
  };
}

function makeController(state: SelfHostedRelayState) {
  const run = vi.fn(async (_command: SelfHostedRelayCommand) => true);
  const checkServer = vi.fn(async () => ({
    sshHostId: 'demo-server',
    ok: true as const,
    system: 'Debian · x86_64',
    plan: 'direct' as const,
    existing: 'mine' as const,
  }));
  const controller: SelfHostedRelayController = {
    state,
    error: null,
    errorDetail: undefined,
    busy: false,
    run,
    checkServer,
    clearError: vi.fn(),
  };
  return { controller, run, checkServer };
}

beforeEach(() => {
  confirmMock.mockReset();
  confirmMock.mockResolvedValue(true);
  Object.assign(window, {
    electronAPI: {
      remoteSsh: {
        list: vi.fn(async () => ({
          hosts: [
            {
              config: {
                id: 'demo-server',
                displayName: 'demo-server',
                hostname: '203.0.113.10',
                user: 'root',
              },
            },
          ],
        })),
      },
      selfHostedRelay: {
        command: vi.fn(async (): Promise<SelfHostedRelayCommandResult> => ({ state: makeState() })),
        onChanged: vi.fn(() => () => {}),
      },
    },
  });
});

afterEach(() => {
  cleanup();
  delete (window as Partial<Window>).electronAPI;
});

describe('RelayServicePanel deploy failure handling', () => {
  it('offers safe cancel instead of destructive abandon when in-place update fails before configure', async () => {
    const failedJob: SelfHostedRelayDeployJobView = {
      action: 'deploy',
      step: 'runtime',
      status: 'failed',
      error: 'DOWNLOAD_FAILED',
      startedAt: 1_000,
      finishedAt: 5_000,
      serverChanged: true,
      relayId: baseDeployment.relayId,
      target: {
        sshHostId: baseDeployment.sshHostId,
        address: baseDeployment.address,
        name: baseDeployment.name,
        baseUrl: baseDeployment.baseUrl,
      },
      logs: [{ at: 1_000, step: 'check' }, { at: 2_000, step: 'runtime' }],
    };
    const { controller, run } = makeController(makeState({ deployJob: failedJob }));

    render(<RelayServicePanel controller={controller} />);
    await act(async () => {});

    expect(screen.getByRole('button', { name: `${ROUTE}.useNamed:{"name":"Office Relay"}` })).toBeTruthy();
    expect(screen.getByRole('button', { name: `${MANAGE}.exportBootstrap` })).toBeTruthy();
    expect(screen.getByRole('button', { name: `${MANAGE}.remove` })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: `${ROUTE}.resume` }));
    await act(async () => {});

    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain(`${DEPLOY}.failed.update`);
    expect(screen.queryByRole('button', { name: `${DEPLOY}.abandon` })).toBeNull();

    const cancelButtons = screen.getAllByRole('button', { name: `${DEPLOY}.cancel` });
    fireEvent.click(cancelButtons.at(-1)!);
    await act(async () => {});

    expect(run).toHaveBeenCalledWith({ type: 'dismiss-deploy-job' });
    expect(run).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'uninstall-deployment' }));
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it('shows persistent update-incomplete warning and retry without destructive abandon after configure failure', async () => {
    const { controller, run } = makeController(
      makeState({
        deployments: [{ ...baseDeployment, updateIncomplete: true }],
        deployJob: null,
      }),
    );

    render(<RelayServicePanel controller={controller} />);
    await act(async () => {});

    expect(screen.getByText(`${DEPLOY}.updateIncompleteHint`)).toBeTruthy();
    expect(screen.getByRole('button', { name: `${ROUTE}.useNamed:{"name":"Office Relay"}` })).toBeTruthy();
    expect(screen.getByRole('button', { name: `${MANAGE}.exportBootstrap` })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: `${DEPLOY}.retryUpdate` }));
    await act(async () => {});

    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.queryByRole('button', { name: `${DEPLOY}.abandon` })).toBeNull();
    expect(run).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'uninstall-deployment' }));

    fireEvent.click(screen.getByRole('button', { name: `${DEPLOY}.cancel` }));
    await act(async () => {});

    fireEvent.click(screen.getByRole('button', { name: `${MANAGE}.remove` }));
    await act(async () => {});

    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: `${SERVER}.removeTitle`,
        description: `${SERVER}.removeDescription`,
        confirmText: `${SERVER}.remove`,
      }),
    );
    expect(run).toHaveBeenCalledWith({
      type: 'uninstall-deployment',
      relayId: baseDeployment.relayId,
      removeData: true,
    });
  });

  it('shows updateIncompleteHint inside the failed dialog without abandon when configure fails', async () => {
    const failedJob: SelfHostedRelayDeployJobView = {
      action: 'deploy',
      step: 'certificate',
      status: 'failed',
      error: 'CERTIFICATE_FAILED',
      startedAt: 1_000,
      finishedAt: 8_000,
      serverChanged: true,
      relayId: baseDeployment.relayId,
      target: {
        sshHostId: baseDeployment.sshHostId,
        address: baseDeployment.address,
        name: baseDeployment.name,
        baseUrl: baseDeployment.baseUrl,
      },
      logs: [
        { at: 1_000, step: 'check' },
        { at: 2_000, step: 'configure' },
        { at: 4_000, step: 'certificate' },
      ],
    };
    const { controller, run } = makeController(
      makeState({
        deployments: [{ ...baseDeployment, updateIncomplete: true }],
        deployJob: failedJob,
      }),
    );

    render(<RelayServicePanel controller={controller} />);
    await act(async () => {});

    expect(screen.queryByRole('button', { name: `${DEPLOY}.cancel` })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: `${ROUTE}.resume` }));
    await act(async () => {});

    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain(`${DEPLOY}.failed.update`);
    expect(dialog.textContent).toContain(`${DEPLOY}.updateIncompleteHint`);
    expect(screen.queryByRole('button', { name: `${DEPLOY}.abandon` })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: `${DEPLOY}.cancel` }));
    await act(async () => {});

    expect(run).toHaveBeenCalledWith({ type: 'dismiss-deploy-job' });
    expect(run).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'uninstall-deployment' }));
  });

  it('keeps destructive abandon with confirmation for a first-time incomplete deployment', async () => {
    const firstTimeIncomplete: SelfHostedRelayDeploymentView = {
      ...baseDeployment,
      relayVersion: '',
    };
    const failedJob: SelfHostedRelayDeployJobView = {
      action: 'deploy',
      step: 'runtime',
      status: 'failed',
      error: 'DOWNLOAD_FAILED',
      startedAt: 1_000,
      finishedAt: 5_000,
      serverChanged: true,
      relayId: firstTimeIncomplete.relayId,
      target: {
        sshHostId: firstTimeIncomplete.sshHostId,
        address: firstTimeIncomplete.address,
        name: firstTimeIncomplete.name,
        baseUrl: firstTimeIncomplete.baseUrl,
      },
      logs: [{ at: 1_000, step: 'check' }, { at: 2_000, step: 'runtime' }],
    };
    const { controller, run } = makeController(
      makeState({
        deployments: [firstTimeIncomplete],
        deployJob: failedJob,
      }),
    );

    render(<RelayServicePanel controller={controller} />);
    await act(async () => {});

    fireEvent.click(screen.getByRole('button', { name: `${ROUTE}.resume` }));
    await act(async () => {});

    fireEvent.click(screen.getByRole('button', { name: `${DEPLOY}.abandon` }));
    await act(async () => {});

    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: `${DEPLOY}.abandonTitle`,
        description: `${DEPLOY}.abandonDescription`,
        confirmText: `${DEPLOY}.abandon`,
      }),
    );
    expect(run).toHaveBeenCalledWith({
      type: 'uninstall-deployment',
      relayId: firstTimeIncomplete.relayId,
      removeData: true,
    });
  });

  it('shows an unsupported notice and hides relay controls in background service mode', async () => {
    const { controller } = makeController(makeState({ unsupported: true }));
    render(<RelayServicePanel controller={controller} />);
    await act(async () => {});
    expect(screen.getByRole('status').textContent).toBe('hostClient.selfHostedRelay');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('does not poll deployment-status when unsupported even with a legacy active deployment', async () => {
    vi.useFakeTimers();
    const counts = new Map<string, number>();
    const deferreds: Array<{ resolve: (value: SelfHostedRelayCommandResult) => void }> = [];
    const commandMock = vi.fn((command: SelfHostedRelayCommand) => {
      counts.set(command.type, (counts.get(command.type) ?? 0) + 1);
      if (command.type === 'deployment-status') {
        return new Promise<SelfHostedRelayCommandResult>((resolve) => {
          deferreds.push({ resolve });
        });
      }
      return Promise.resolve({ state: makeState() });
    });
    Object.assign(window, {
      electronAPI: {
        ...window.electronAPI,
        selfHostedRelay: {
          command: commandMock,
          onChanged: vi.fn(() => () => {}),
        },
      },
    });
    const activeDeployment: SelfHostedRelayDeploymentView = {
      ...baseDeployment,
      active: true,
    };

    try {
      const { controller: unsupportedCtrl } = makeController(
        makeState({ deployments: [activeDeployment], unsupported: true }),
      );
      const view = render(<RelayServicePanel controller={unsupportedCtrl} />);
      await act(async () => {});
      expect(screen.getByRole('status').textContent).toBe('hostClient.selfHostedRelay');
      expect(counts.get('deployment-status') ?? 0).toBe(0);

      await act(async () => {
        vi.advanceTimersByTime(120_000);
      });
      expect(counts.get('deployment-status') ?? 0).toBe(0);
      const { controller: supportedCtrl } = makeController(
        makeState({ deployments: [activeDeployment] }),
      );
      view.rerender(<RelayServicePanel controller={supportedCtrl} />);
      await act(async () => {});
      expect(counts.get('deployment-status')).toBe(1);
      view.rerender(<RelayServicePanel controller={unsupportedCtrl} />);
      await act(async () => {
        deferreds[0]?.resolve({
          state: makeState(),
          deploymentStatus: { online: true },
        });
      });
      await act(async () => {
        vi.advanceTimersByTime(120_000);
      });
      expect(counts.get('deployment-status')).toBe(1);
      view.rerender(<RelayServicePanel controller={supportedCtrl} />);
      await act(async () => {});
      expect(counts.get('deployment-status')).toBe(2);
      const { controller: noActiveCtrl } = makeController(
        makeState({ deployments: [{ ...activeDeployment, active: false }] }),
      );
      view.rerender(<RelayServicePanel controller={noActiveCtrl} />);
      await act(async () => {
        vi.advanceTimersByTime(120_000);
      });
      expect(counts.get('deployment-status')).toBe(2);
      view.rerender(<RelayServicePanel controller={supportedCtrl} />);
      await act(async () => {});
      expect(counts.get('deployment-status')).toBe(3);
      view.unmount();
      await act(async () => {
        deferreds[2]?.resolve({
          state: makeState(),
          deploymentStatus: { online: false },
        });
        vi.advanceTimersByTime(120_000);
      });
      expect(counts.get('deployment-status')).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
