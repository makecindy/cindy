// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  exitLocalMode: vi.fn(),
  logout: vi.fn(),
  warn: vi.fn(),
  confirm: vi.fn(),
  runningSnapshot: new Map<string, { isRunning: boolean }>(),
  getRunningSnapshot: vi.fn(),
  listSchedules: vi.fn(),
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    dataOwnerId: 'local-v1',
    dataOwnerGeneration: 1,
    mode: 'local',
    exitLocalMode: mocks.exitLocalMode,
    logout: mocks.logout,
  }),
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: mocks.warn,
    error: vi.fn(),
  }),
}));

vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    getRunningSnapshot: () => mocks.getRunningSnapshot(),
  },
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useOptionalConfirmDialog: () => ({ confirm: mocks.confirm }),
}));

vi.mock('@/components/error/LocalDbFatalScreen', () => ({
  LocalDbFatalScreen: ({ onBackToLogin }: { onBackToLogin?: () => void }) => (
    <button type="button" onClick={onBackToLogin}>
      back to login
    </button>
  ),
}));

import { LocalDbGate } from '../LocalDbGate';

describe('LocalDbGate fatal recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.runningSnapshot.clear();
    mocks.getRunningSnapshot.mockImplementation(() => mocks.runningSnapshot);
    mocks.listSchedules.mockResolvedValue([]);
    mocks.confirm.mockResolvedValue(true);
    mocks.exitLocalMode.mockRejectedValue(new Error('owner teardown failed'));
    mocks.logout.mockResolvedValue(undefined);
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      localDb: {
        ensureReady: vi.fn().mockResolvedValue({
          ready: false,
          error: { code: 'DB_INIT_FAILED', message: 'broken database' },
        }),
      },
      maker: {
        schedule: {
          list: mocks.listSchedules,
        },
      },
      appReadyForBot: vi.fn().mockResolvedValue(undefined),
    };
  });

  afterEach(() => {
    cleanup();
  });

  it('navigates back to login even when leaving local mode rejects', async () => {
    render(
      <MemoryRouter initialEntries={['/app']}>
        <Routes>
          <Route path="/app" element={<LocalDbGate />}>
            <Route index element={<div>main</div>} />
          </Route>
          <Route path="/login" element={<div>login page</div>} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'back to login' }));

    await waitFor(() => expect(screen.getByText('login page')).toBeTruthy());
    expect(mocks.exitLocalMode).toHaveBeenCalledOnce();
    expect(mocks.warn).toHaveBeenCalledWith(
      'failed to leave the current session from local-db fatal screen',
      expect.any(Error),
    );
  });

  it('prompts before leaving local mode on runtime corruption while a task is running and guards duplicate clicks', async () => {
    let report!: (stamp: { dataOwnerId: string | null; ownerGeneration: number }) => void;
    let resolveConfirm!: (value: boolean) => void;
    mocks.runningSnapshot.set('session-1', { isRunning: true });
    mocks.exitLocalMode.mockResolvedValue(undefined);
    mocks.confirm.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { resolveConfirm = resolve; }),
    );
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      localDb: {
        ensureReady: vi.fn().mockResolvedValue({ ready: true }),
        onRuntimeCorruption: (callback: (stamp: { dataOwnerId: string | null; ownerGeneration: number }) => void) => {
          report = callback;
          return () => {};
        },
      },
      appReadyForBot: vi.fn().mockResolvedValue(undefined),
    };

    render(
      <MemoryRouter initialEntries={['/app']}>
        <Routes>
          <Route path="/app" element={<LocalDbGate />}>
            <Route index element={<div>main</div>} />
          </Route>
          <Route path="/login" element={<div>login page</div>} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText('main')).toBeTruthy();
    act(() => report({ dataOwnerId: 'local-v1', ownerGeneration: 1 }));
    const button = await screen.findByRole('button', { name: 'back to login' });

    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ blocking: true }));

    await act(async () => {
      resolveConfirm(false);
    });
    expect(mocks.exitLocalMode).not.toHaveBeenCalled();
    expect(screen.queryByText('login page')).toBeNull();

    mocks.confirm.mockResolvedValueOnce(true);
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByText('login page')).toBeTruthy());
    expect(mocks.exitLocalMode).toHaveBeenCalledOnce();
  });

  it('leaves local mode immediately even when maker.schedule.list never resolves', async () => {
    mocks.exitLocalMode.mockResolvedValue(undefined);
    mocks.listSchedules.mockImplementation(() => new Promise(() => {}));

    render(
      <MemoryRouter initialEntries={['/app']}>
        <Routes>
          <Route path="/app" element={<LocalDbGate />}>
            <Route index element={<div>main</div>} />
          </Route>
          <Route path="/login" element={<div>login page</div>} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'back to login' }));

    await waitFor(() => expect(screen.getByText('login page')).toBeTruthy(), { timeout: 300 });
    expect(mocks.exitLocalMode).toHaveBeenCalledOnce();
    expect(mocks.listSchedules).not.toHaveBeenCalled();
  });

  it('still leaves local mode when checking running tasks throws', async () => {
    mocks.exitLocalMode.mockResolvedValue(undefined);
    mocks.getRunningSnapshot.mockImplementation(() => {
      throw new Error('store unavailable');
    });

    render(
      <MemoryRouter initialEntries={['/app']}>
        <Routes>
          <Route path="/app" element={<LocalDbGate />}>
            <Route index element={<div>main</div>} />
          </Route>
          <Route path="/login" element={<div>login page</div>} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'back to login' }));

    await waitFor(() => expect(screen.getByText('login page')).toBeTruthy(), { timeout: 300 });
    expect(mocks.exitLocalMode).toHaveBeenCalledOnce();
    expect(mocks.warn).toHaveBeenCalledWith(
      'failed to check running tasks from local-db fatal screen',
      expect.any(Error),
    );
  });
});
