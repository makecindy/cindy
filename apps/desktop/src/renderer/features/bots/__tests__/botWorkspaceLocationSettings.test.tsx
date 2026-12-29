// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  restart?: () => Promise<{ relaunching: boolean; restartAttempt?: string }>;
  restartOutcome?: (attempt: string) => Promise<{ outcome: 'accepted' | 'refused' }>;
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
    restart: vi.fn(overrides.restart ?? (async (): Promise<{ relaunching: boolean; restartAttempt?: string }> => ({ relaunching: true }))),
    restartOutcome: vi.fn(overrides.restartOutcome ?? (async (): Promise<{ outcome: 'accepted' | 'refused' }> => ({ outcome: 'accepted' }))),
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
  it('keeps the card on a failed read and only offers workspace actions after a successful retry', async () => {
    const { api } = installApi();
    api.getStatus.mockRejectedValueOnce(new Error('private workspace details'));
    render(<BotWorkspaceLocationSettings botId="bot-1" />);

    const failure = await screen.findByRole('alert');
    expect(screen.getByRole('heading', { name: 'bots.homeFolder.workspaceLocation.title' })).toBeTruthy();
    expect(failure.textContent).toContain('bots.remoteSettings.loadFailed');
    expect(failure.textContent).not.toContain('private workspace details');
    const retry = within(failure).getByRole('button', { name: 'bots.retry' });
    expect(screen.getAllByRole('button')).toEqual([retry]);
    expect(api.getStatus).toHaveBeenCalledTimes(1);

    fireEvent.click(retry);
    expect(await screen.findByText('bots.homeFolder.workspaceLocation.status.default')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'bots.homeFolder.workspaceLocation.moveAction' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.getStatus.mock.calls).toEqual([['bot-1'], ['bot-1']]);
    expect(api.chooseTarget).not.toHaveBeenCalled();
    expect(api.schedule).not.toHaveBeenCalled();
  });

  it('ignores a late retry when another buddy cannot load its workspace', async () => {
    const { api } = installApi();
    const retry = Promise.withResolvers<WorkspaceMigrationStatus>();
    api.getStatus
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockImplementationOnce(() => retry.promise)
      .mockRejectedValueOnce(new Error('account changed'));
    const view = render(<BotWorkspaceLocationSettings botId="bot-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'bots.retry' }));
    expect(screen.queryByRole('button')).toBeNull();
    view.rerender(<BotWorkspaceLocationSettings botId="bot-2" />);
    await screen.findByRole('alert');

    await act(async () => {
      retry.resolve({
        botId: 'bot-1',
        source: '/old/workspace',
        workspaceAvailable: true,
        phase: 'none',
        canSchedule: true,
      });
    });
    expect(api.getStatus.mock.calls).toEqual([['bot-1'], ['bot-1'], ['bot-2']]);
    expect(screen.getAllByRole('button')).toEqual([screen.getByRole('button', { name: 'bots.retry' })]);
  });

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

  describe('a restart whose stop the Host refuses', () => {
    const pendingStatus: WorkspaceMigrationStatus = {
      botId: 'bot-1',
      source: 'C:\\Cindy\\bots\\bot-1\\workspace',
      workspaceAvailable: true,
      phase: 'pending',
      target: 'D:\\CindyWorkspaces\\bot-1-workspace',
      canSchedule: true,
    };
    const restartButton = () =>
      screen.getByRole('button', { name: 'bots.homeFolder.workspaceLocation.restartNow' }) as HTMLButtonElement;

    it('retries only the status read if refreshing a pending move after refusal fails', async () => {
      const { api } = installApi({
        status: pendingStatus,
        restart: async () => ({ relaunching: true, restartAttempt: 'attempt-1' }),
        restartOutcome: async () => ({ outcome: 'refused' }),
      });
      render(<BotWorkspaceLocationSettings botId="bot-1" />);
      await screen.findByTestId('workspace-migration-pending');
      api.getStatus.mockRejectedValueOnce(new Error('unavailable'));
      fireEvent.click(restartButton());

      const retry = await screen.findByRole('button', { name: 'bots.retry' });
      expect(screen.queryByTestId('workspace-migration-pending')).toBeNull();
      expect(screen.getAllByRole('button')).toEqual([retry]);
      fireEvent.click(retry);

      expect(await screen.findByTestId('workspace-migration-pending')).toBeTruthy();
      expect(restartButton().disabled).toBe(false);
      expect(api.restart).toHaveBeenCalledTimes(1);
      expect(api.cancel).not.toHaveBeenCalled();
      expect(api.schedule).not.toHaveBeenCalled();
    });

    it('stops waiting only after an explicit refusal, keeps the move pending and lets the user retry once', async () => {
      const refusal = Promise.withResolvers<{ outcome: 'accepted' | 'refused' }>();
      const { api } = installApi({ status: pendingStatus });
      api.restart
        .mockResolvedValueOnce({ relaunching: true, restartAttempt: 'attempt-1' })
        .mockResolvedValueOnce({ relaunching: true, restartAttempt: 'attempt-2' });
      api.restartOutcome
        .mockRejectedValueOnce(new Error('Error invoking remote method: Error: [RESULT_UNKNOWN] answer never arrived'))
        .mockImplementationOnce(() => refusal.promise)
        .mockResolvedValueOnce({ outcome: 'accepted' });
      render(<BotWorkspaceLocationSettings botId="bot-1" />);
      fireEvent.click(await screen.findByRole('button', { name: 'bots.homeFolder.workspaceLocation.restartNow' }));

      await waitFor(() => expect(api.restartOutcome).toHaveBeenCalledTimes(2));
      expect(api.restartOutcome.mock.calls).toEqual([['attempt-1'], ['attempt-1']]);
      expect(restartButton().disabled).toBe(true);
      fireEvent.click(restartButton());
      expect(api.restart).toHaveBeenCalledTimes(1);
      expect(toastMocks.error).not.toHaveBeenCalled();

      const statusReads = api.getStatus.mock.calls.length;
      refusal.resolve({ outcome: 'refused' });
      await waitFor(() =>
        expect(toastMocks.error).toHaveBeenCalledWith('bots.homeFolder.workspaceLocation.restartRefused'),
      );
      await waitFor(() => expect(restartButton().disabled).toBe(false));
      expect(api.getStatus.mock.calls.length).toBeGreaterThan(statusReads);
      expect(screen.getByTestId('workspace-migration-pending')).toBeTruthy();
      expect(api.cancel).not.toHaveBeenCalled();

      fireEvent.click(restartButton());
      await waitFor(() => expect(api.restartOutcome).toHaveBeenLastCalledWith('attempt-2'));
      expect(api.restart).toHaveBeenCalledTimes(2);
      await waitFor(() => expect(restartButton().disabled).toBe(true));
      expect(toastMocks.error).toHaveBeenCalledTimes(1);
    });

    it('reports a refused stop after scheduling with restart now and keeps the move pending', async () => {
      const { api } = installApi({
        schedule: async () => ({
          relaunching: true,
          restartAttempt: 'attempt-1',
          status: { ...pendingStatus },
        }),
        restartOutcome: async () => ({ outcome: 'refused' }),
      });
      render(<BotWorkspaceLocationSettings botId="bot-1" />);
      fireEvent.click(
        await screen.findByRole('button', { name: /bots\.homeFolder\.workspaceLocation\.moveAction/ }),
      );
      await screen.findByTestId('workspace-migration-preview');
      api.getStatus.mockResolvedValue({ ...pendingStatus });
      fireEvent.click(screen.getByRole('button', { name: 'bots.homeFolder.workspaceLocation.restartAndMove' }));

      await waitFor(() =>
        expect(toastMocks.error).toHaveBeenCalledWith('bots.homeFolder.workspaceLocation.restartRefused'),
      );
      expect(api.schedule).toHaveBeenCalledTimes(1);
      expect(api.restartOutcome).toHaveBeenCalledWith('attempt-1');
      expect(await screen.findByTestId('workspace-migration-pending')).toBeTruthy();
      await waitFor(() => expect(restartButton().disabled).toBe(false));
      expect(toastMocks.success).not.toHaveBeenCalled();
    });

    it('stays busy without asking again when the outcome cannot be confirmed', async () => {
      const { api } = installApi({
        status: pendingStatus,
        restart: async () => ({ relaunching: true, restartAttempt: 'attempt-1' }),
        restartOutcome: async () => {
          throw new Error('Error invoking remote method: Error: [PRECONDITION_FAILED] Workspace maintenance context changed or unavailable');
        },
      });
      render(<BotWorkspaceLocationSettings botId="bot-1" />);
      fireEvent.click(await screen.findByRole('button', { name: 'bots.homeFolder.workspaceLocation.restartNow' }));

      await waitFor(() => expect(api.restartOutcome).toHaveBeenCalledTimes(1));
      await Promise.resolve();
      expect(restartButton().disabled).toBe(true);
      fireEvent.click(restartButton());
      expect(api.restart).toHaveBeenCalledTimes(1);
      expect(api.restartOutcome).toHaveBeenCalledTimes(1);
      expect(toastMocks.error).not.toHaveBeenCalled();
    });

    it('stops waiting and rereads the move when the account generation changes under the query, without claiming a refusal', async () => {
      const { api } = installApi({
        status: pendingStatus,
        restart: async () => ({ relaunching: true, restartAttempt: 'attempt-1' }),
        restartOutcome: async () => {
          throw new Error('Error invoking remote method: Error: [OWNER_CHANGED] The active account changed; try again');
        },
      });
      render(<BotWorkspaceLocationSettings botId="bot-1" />);
      fireEvent.click(await screen.findByRole('button', { name: 'bots.homeFolder.workspaceLocation.restartNow' }));
      const statusReads = api.getStatus.mock.calls.length;

      await waitFor(() => expect(api.restartOutcome).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(restartButton().disabled).toBe(false));
      expect(api.getStatus.mock.calls.length).toBeGreaterThan(statusReads);
      expect(screen.getByTestId('workspace-migration-pending')).toBeTruthy();
      expect(api.restartOutcome).toHaveBeenCalledTimes(1);
      expect(toastMocks.error).not.toHaveBeenCalled();
      expect(api.cancel).not.toHaveBeenCalled();
    });

    it('treats a lost schedule reply as a plain failure that never waits on a restart', async () => {
      const { api } = installApi({
        schedule: async () => {
          throw new Error('Error invoking remote method: Error: [RESULT_UNKNOWN] The Host took the request; its answer never arrived');
        },
      });
      render(<BotWorkspaceLocationSettings botId="bot-1" />);
      fireEvent.click(
        await screen.findByRole('button', { name: /bots\.homeFolder\.workspaceLocation\.moveAction/ }),
      );
      await screen.findByTestId('workspace-migration-preview');
      const restartAndMove = screen.getByRole('button', { name: 'bots.homeFolder.workspaceLocation.restartAndMove' }) as HTMLButtonElement;
      fireEvent.click(restartAndMove);
      await waitFor(() => expect(api.schedule).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(restartAndMove.disabled).toBe(false));
      expect(api.restartOutcome).not.toHaveBeenCalled();
      expect(api.restart).not.toHaveBeenCalled();
    });

    it('drops a late refusal after the page moves to another teammate', async () => {
      const refusal = Promise.withResolvers<{ outcome: 'accepted' | 'refused' }>();
      const { api } = installApi({
        status: pendingStatus,
        restart: async () => ({ relaunching: true, restartAttempt: 'attempt-1' }),
        restartOutcome: () => refusal.promise,
      });
      const view = render(<BotWorkspaceLocationSettings botId="bot-1" />);
      fireEvent.click(await screen.findByRole('button', { name: 'bots.homeFolder.workspaceLocation.restartNow' }));
      await waitFor(() => expect(api.restartOutcome).toHaveBeenCalledTimes(1));
      view.rerender(<BotWorkspaceLocationSettings botId="bot-2" />);
      refusal.resolve({ outcome: 'refused' });
      await Promise.resolve();
      await Promise.resolve();
      expect(toastMocks.error).not.toHaveBeenCalled();
    });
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
