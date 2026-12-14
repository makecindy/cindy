// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  WorkspaceMigrationChooseTargetResult,
  WorkspaceMigrationScheduleResult,
  WorkspaceMigrationStatus,
} from '../../../../shared/workspaceMigration';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}));

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}));
vi.mock('@/lib/toast', () => ({ toast: toastMocks }));

import { BotWorkspaceLocationSettings } from '../BotWorkspaceLocationSettings';

function installApi(overrides: {
  status?: WorkspaceMigrationStatus;
  chooseTarget?: () => Promise<WorkspaceMigrationChooseTargetResult>;
  schedule?: () => Promise<WorkspaceMigrationScheduleResult>;
  cancel?: () => Promise<WorkspaceMigrationStatus>;
  restart?: () => Promise<{ relaunching: boolean }>;
} = {}) {
  const defaultStatus: WorkspaceMigrationStatus = {
    botId: 'bot-1',
    source: 'C:\\Users\\Alice\\AppData\\Roaming\\Cindy\\owners\\o1\\bots\\bot-1\\workspace',
    workspaceAvailable: true,
    phase: 'none',
    canSchedule: true,
  };
  const status = overrides.status ?? defaultStatus;
  const api = {
    getStatus: vi.fn(async () => status),
    chooseTarget: vi.fn(
      overrides.chooseTarget ??
        (async () => ({
          selected: true as const,
          preview: {
            grantId: 'grant-1',
            source: status.source,
            target: 'D:\\CindyWorkspaces\\bot-1-workspace',
            bytes: String(12 * 1024 * 1024),
            files: 18,
            links: 1,
          },
        })),
    ),
    schedule: vi.fn(
      overrides.schedule ??
        (async () => ({
          relaunching: false,
          status: {
            ...status,
            phase: 'pending' as const,
            target: 'D:\\CindyWorkspaces\\bot-1-workspace',
          },
        })),
    ),
    cancel: vi.fn(
      overrides.cancel ??
        (async () => ({
          ...status,
          phase: 'cancelled' as const,
        })),
    ),
    restart: vi.fn(overrides.restart ?? (async () => ({ relaunching: true }))),
    getStartupProgress: vi.fn(async () => null),
    onStartupProgress: vi.fn(() => vi.fn()),
  };
  const openPath = vi.fn(async () => ({ success: true }));
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    platform: 'win32',
    openPath,
    localDb: {
      bots: {
        workspaceMigration: api,
      },
    },
  };
  return { api, openPath };
}

beforeEach(() => {
  toastMocks.success.mockReset();
  toastMocks.error.mockReset();
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('BotWorkspaceLocationSettings', () => {
  it('previews a chosen folder and schedules workspace migration for the next restart', async () => {
    const request = Promise.withResolvers<WorkspaceMigrationScheduleResult>();
    const { api } = installApi({ schedule: () => request.promise });
    render(<BotWorkspaceLocationSettings botId="bot-1" />);

    const moveButton = await screen.findByRole('button', {
      name: /bots\.homeFolder\.workspaceLocation\.moveAction/,
    });
    fireEvent.click(moveButton);

    const preview = await screen.findByTestId('workspace-migration-preview');
    expect(
      within(preview).getByText('bots.homeFolder.workspaceLocation.previewClaudeSkillsNotice'),
    ).toBeTruthy();
    const targetPath = 'D:\\CindyWorkspaces\\bot-1-workspace';
    const target = within(preview).getByRole('group', {
      name: 'bots.homeFolder.workspaceLocation.targetPathLabel',
    });
    expect(within(preview).getByText(/previewSummary:.*"size":"12.0 MB"/)).toBeTruthy();
    expect(preview.textContent).not.toContain(targetPath);
    expect(screen.queryByText('bots.homeFolder.workspaceLocation.title')).toBeNull();
    const pathButton = within(target).getByRole('button', {
      name: 'bots.homeFolder.workspaceLocation.fullPath',
    });
    expect(pathButton.getAttribute('title')).toBe(targetPath);
    fireEvent.click(pathButton);
    expect(await screen.findByText(targetPath)).toBeTruthy();
    expect(pathButton.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(pathButton, { key: 'Escape' });

    const scheduleButton = screen.getByRole('button', {
      name: 'bots.homeFolder.workspaceLocation.scheduleNextRestart',
    });
    const restartButton = screen.getByRole('button', {
      name: 'bots.homeFolder.workspaceLocation.restartAndMove',
    });
    fireEvent.click(scheduleButton);
    expect(scheduleButton.getAttribute('aria-busy')).toBe('true');
    expect(restartButton.getAttribute('aria-busy')).toBeNull();
    expect((restartButton as HTMLButtonElement).disabled).toBe(true);

    await waitFor(() =>
      expect(api.schedule).toHaveBeenCalledWith({
        botId: 'bot-1',
        grantId: 'grant-1',
        restartNow: false,
      }),
    );
    request.resolve({
      relaunching: false,
      status: { ...(await api.getStatus()), phase: 'pending', target: targetPath },
    });
    expect(await screen.findByTestId('workspace-migration-pending')).toBeTruthy();
    expect(toastMocks.success).toHaveBeenCalledWith(
      'bots.homeFolder.workspaceLocation.scheduledToast',
    );
  });

  it('shows localized error notice when target folder validation fails', async () => {
    installApi({
      chooseTarget: async () => ({
        selected: true,
        errorCode: 'INSUFFICIENT_SPACE',
        candidateTarget: 'D:\\full\\bot-1-workspace',
      }),
    });
    render(<BotWorkspaceLocationSettings botId="bot-1" />);

    fireEvent.click(
      await screen.findByRole('button', {
        name: /bots\.homeFolder\.workspaceLocation\.moveAction/,
      }),
    );

    expect(
      await screen.findByText('bots.homeFolder.workspaceLocation.errors.insufficientSpace'),
    ).toBeTruthy();
  });

  it('allows cancelling or restarting a pending migration', async () => {
    const { api } = installApi({
      status: {
        botId: 'bot-1',
        source: 'C:\\Cindy\\bots\\bot-1\\workspace',
        workspaceAvailable: true,
        phase: 'pending',
        target: 'D:\\CindyWorkspaces\\bot-1-workspace',
        canSchedule: true,
      },
    });
    render(<BotWorkspaceLocationSettings botId="bot-1" />);

    fireEvent.click(
      await screen.findByRole('button', {
        name: 'bots.homeFolder.workspaceLocation.restartNow',
      }),
    );
    await waitFor(() => expect(api.restart).toHaveBeenCalledWith('bot-1'));
  });

  describe('cancelling a pending migration', () => {
    const source = 'C:\\Cindy\\bots\\bot-1\\workspace';
    const external = 'D:\\CindyWorkspaces\\bot-1-workspace';
    const anotherExternal = 'E:\\CindyWorkspaces\\bot-1-workspace';

    it.each([
      {
        move: 'a return to the default location',
        target: source,
        currentTarget: external,
        availableAfterCancel: true,
        badge: 'moved',
      },
      {
        move: 'a first move from the default location',
        target: external,
        currentTarget: undefined,
        availableAfterCancel: true,
        badge: 'default',
      },
      {
        move: 'a move between external locations',
        target: anotherExternal,
        currentTarget: external,
        availableAfterCancel: true,
        badge: 'moved',
      },
      {
        move: 'a return whose current target became unavailable',
        target: source,
        currentTarget: external,
        availableAfterCancel: false,
        badge: 'default',
      },
    ])('shows the $badge badge after cancelling $move', async ({
      target, currentTarget, availableAfterCancel, badge,
    }) => {
      const pending: WorkspaceMigrationStatus = {
        botId: 'bot-1',
        source,
        target,
        currentTarget,
        workspaceAvailable: true,
        phase: 'pending',
        canSchedule: true,
      };
      const cancelled: WorkspaceMigrationStatus = {
        ...pending,
        phase: 'cancelled',
        workspaceAvailable: availableAfterCancel,
      };
      const { api, openPath } = installApi({
        status: pending,
        cancel: async () => cancelled,
      });
      const { unmount } = render(<BotWorkspaceLocationSettings botId="bot-1" />);

      const pendingCard = await screen.findByTestId('workspace-migration-pending');
      fireEvent.click(within(pendingCard).getByRole('button', {
        name: 'bots.homeFolder.workspaceLocation.cancel',
      }));

      expect(await screen.findByText(`bots.homeFolder.workspaceLocation.status.${badge}`)).toBeTruthy();
      expect(api.cancel).toHaveBeenCalledWith('bot-1');
      expect(screen.queryByTestId('workspace-migration-pending')).toBeNull();
      const pathButton = screen.getByRole('button', {
        name: 'bots.homeFolder.workspaceLocation.fullPath',
      });
      expect(pathButton.getAttribute('title')).toBe(currentTarget ?? source);

      unmount();
      api.getStatus.mockResolvedValue(cancelled);
      render(<BotWorkspaceLocationSettings botId="bot-1" />);
      expect(await screen.findByText(`bots.homeFolder.workspaceLocation.status.${badge}`)).toBeTruthy();
      expect(screen.queryByTestId('workspace-migration-pending')).toBeNull();
      if (availableAfterCancel) {
        fireEvent.click(screen.getByRole('button', {
          name: 'bots.homeFolder.workspaceLocation.openTarget',
        }));
        expect(openPath).toHaveBeenCalledWith(currentTarget ?? source);
      } else {
        expect(screen.getByText('bots.homeFolder.workspaceLocation.unavailableTitle')).toBeTruthy();
      }
    });
  });

  it('shows moved target open button and alerts when a moved target is unavailable', async () => {
    const { api, openPath } = installApi({
      status: {
        botId: 'bot-1',
        source: 'C:\\Cindy\\bots\\bot-1\\workspace',
        workspaceAvailable: true,
        phase: 'completed',
        target: 'D:\\CindyWorkspaces\\bot-1-workspace',
        currentTarget: 'D:\\CindyWorkspaces\\bot-1-workspace',
        canSchedule: true,
      },
    });
    render(<BotWorkspaceLocationSettings botId="bot-1" />);

    const openBtn = await screen.findByRole('button', {
      name: /bots\.homeFolder\.workspaceLocation\.openTarget/,
    });
    fireEvent.click(openBtn);
    await waitFor(() =>
      expect(openPath).toHaveBeenCalledWith('D:\\CindyWorkspaces\\bot-1-workspace'),
    );
    expect(
      screen.getByRole('button', { name: 'bots.homeFolder.workspaceLocation.moveAction' }),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', { name: 'bots.homeFolder.workspaceLocation.moveBackAction' }),
    );
    await screen.findByTestId('workspace-migration-preview');
    expect(api.chooseTarget).toHaveBeenCalledWith('bot-1', true);

    cleanup();
    installApi({
      status: {
        botId: 'bot-1',
        source: 'C:\\Cindy\\bots\\bot-1\\workspace',
        workspaceAvailable: false,
        phase: 'completed',
        target: 'D:\\OfflineDrive\\bot-1-workspace',
        currentTarget: 'D:\\OfflineDrive\\bot-1-workspace',
        canSchedule: true,
      },
    });
    render(<BotWorkspaceLocationSettings botId="bot-1" />);
    expect(
      await screen.findByText('bots.homeFolder.workspaceLocation.unavailableTitle'),
    ).toBeTruthy();
  });
});
