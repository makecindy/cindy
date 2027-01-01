// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { act } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveGuestAdoption, type GuestAdoptionCoreDeps } from '../../../../main/guestAdoptionCore';
import { GUEST_ADOPTION_FAILED, type GuestAdoptionProgress } from '../../../../shared/guestAdoption';

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() }),
}));

const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: toastMock }));

const windowKind = vi.hoisted(() => ({ secondary: false }));
vi.mock('@/lib/secondaryWindow', () => ({ isSecondaryWindow: () => windowKind.secondary }));

const authState = vi.hoisted(() => ({
  current: {
    user: { id: 'user-1', name: 'Fixture', membershipKind: 'personal' },
    dataOwnerId: 'user-1',
    dataOwnerGeneration: 1,
    mode: 'cloud',
    logout: vi.fn().mockResolvedValue(undefined),
    exitLocalMode: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => authState.current }));

import { LocalDbGate } from '../LocalDbGate';

const OFFER = { counts: { tasks: 3, projects: 2, schedules: 0, memory: 0, partners: 0, customProviders: 1, nativeSubscriptions: 0 } };
const EVERYTHING = { tasks: true, projects: true, schedules: false, memory: false, partners: false, customProviders: true, nativeSubscriptions: false };

type EnsureReady = ElectronAPI['localDb']['ensureReady'];

function stubElectronApi() {
  let progress: ((event: GuestAdoptionProgress) => void) | undefined;
  const api = {
    localDb: {
      ensureReady: vi.fn<EnsureReady>(),
      onGuestAdoptionProgress: vi.fn((callback: (event: GuestAdoptionProgress) => void) => {
        progress = callback;
        return () => { progress = undefined; };
      }),
    },
    appReadyForBot: vi.fn().mockResolvedValue(undefined),
    getUpdateStatus: vi.fn().mockResolvedValue({ status: 'idle' }),
    onUpdateStatus: vi.fn(() => () => {}),
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = api;
  return { api, emit: (event: Partial<GuestAdoptionProgress>) => act(() => progress?.({
    dataOwnerId: 'user-1', ownerGeneration: 1, phase: 'copying', fraction: 0, resumed: false, ...event,
  })) };
}

function renderGate() {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route element={<LocalDbGate />}>
          <Route index element={<div data-testid="main-content" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('LocalDbGate guest adoption', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    windowKind.secondary = false;
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('asks first, sends the chosen items, shows live progress and announces completion', async () => {
    const { api, emit } = stubElectronApi();
    const adoption = deferred<{ ready: true }>();
    api.localDb.ensureReady
      .mockResolvedValueOnce({ ready: false, guestAdoption: OFFER })
      .mockReturnValueOnce(adoption.promise);
    renderGate();
    await flushAsync();

    expect(screen.queryByTestId('main-content')).toBeNull();
    expect(screen.getAllByRole('checkbox')).toHaveLength(3);
    expect(screen.queryByText('localDbGate.guestAdoption.items.schedules')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'localDbGate.guestAdoption.accept' }));
    await flushAsync();
    expect(api.localDb.ensureReady).toHaveBeenLastCalledWith('user-1', undefined, { accept: true, selection: EVERYTHING });
    expect(screen.getByText('localDbGate.guestAdoption.adoptingTitle')).toBeTruthy();

    emit({ dataOwnerId: 'other-owner', fraction: 0.9 });
    emit({ phase: 'files', fraction: 0.42 });
    const bar = screen.getByRole('progressbar');
    expect(bar.getAttribute('aria-valuenow')).toBe('42');
    expect(screen.getByText('localDbGate.guestAdoption.phase.files')).toBeTruthy();

    await act(async () => { adoption.resolve({ ready: true }); });
    await flushAsync();
    expect(screen.getByTestId('main-content')).toBeTruthy();
    expect(toastMock.success).toHaveBeenCalledWith('localDbGate.guestAdoption.done');
  });

  it.each([
    ['checkout', 'reselect'],
    ['hook', 'reselect'],
    ['hook', 'decline'],
  ] as const)('lets the user decide again after an unavailable %s (%s)', async (blocker, action) => {
    const { api } = stubElectronApi();
    const offer = { ...OFFER.counts, projects: 0, schedules: 1, partners: 1, customProviders: 0 };
    let record: string | null = null;
    let adopted = false;
    const refusal = { status: 'failed', error: `${blocker} unavailable`, reason: 'unmigrated-checkout' } as const;
    const adoptDatabase = vi.fn<GuestAdoptionCoreDeps['adoptDatabase']>(async (_owner, options) => {
      if (options.selection?.schedules) return refusal;
      options.confirmSelection?.();
      adopted = true;
      return { status: 'adopted', sourceDb: 'guest', targetDb: 'owner' };
    });
    const deps: GuestAdoptionCoreDeps = {
      guestOwnerId: 'guest', ownerDbPath: (id) => id, fileExists: (id) => id === 'guest' || adopted,
      readRecord: () => record, writeRecord: (_id, next) => { record = next; },
      readGuestDataOwner: () => ({ status: 'unclaimed' }), readDbSummary: () => offer, isDbEmpty: () => !adopted,
      isDatabaseAdopted: () => adopted, hasPendingDatabasePublication: () => false, isOwnerDbOpen: () => false,
      countMemoryFiles: () => 0, inspectNativeSubscriptions: () => 0,
      transferNativeSubscriptions: () => true, keepNativeSubscriptionsWithGuest: vi.fn(),
      copyOwnerFiles: async () => [{
        source: '/guest',
        target: '/owner',
        ...(blocker === 'checkout' ? { linkedCheckouts: ['/guest/linked'] } : {}),
      }],
      discardCopiedOwnerFiles: vi.fn(async () => {}), forgetCopiedOwnerFiles: vi.fn(async () => {}),
      adoptDatabase, recoverDatabasePublication: async () => true, now: () => 1,
    };
    api.localDb.ensureReady.mockImplementation(async (id, _recovery, request) => {
      try {
        const result = await resolveGuestAdoption(deps, id, request);
        if (result.kind === 'decision-required') return { ready: false, guestAdoption: result.offer };
        return { ready: true };
      } catch {
        return { ready: false, error: { code: GUEST_ADOPTION_FAILED, message: 'fixture failure' } };
      }
    });
    renderGate();
    await flushAsync();
    fireEvent.click(screen.getByRole('button', { name: 'localDbGate.guestAdoption.accept' }));
    await flushAsync();

    expect(screen.getByText('localDbGate.guestAdoption.reselectCheckout')).toBeTruthy();
    expect(adopted).toBe(false);
    const accept = screen.getByRole<HTMLButtonElement>('button', { name: 'localDbGate.guestAdoption.accept' });
    expect(accept.disabled).toBe(true);
    if (action === 'reselect') {
      fireEvent.click(screen.getByRole('checkbox', { name: /items.schedules/ }));
      expect(accept.disabled).toBe(false);
      fireEvent.click(accept);
      await flushAsync();
      expect(adoptDatabase).toHaveBeenLastCalledWith('user-1', expect.objectContaining({
        selection: expect.objectContaining({ tasks: true, schedules: false, partners: true }),
      }));
      expect(adopted).toBe(true);
    } else {
      fireEvent.click(screen.getByRole('button', { name: 'localDbGate.guestAdoption.decline' }));
      await flushAsync();
      expect(adoptDatabase).toHaveBeenCalledTimes(1);
      expect(adopted).toBe(false);
    }
    expect(screen.getByTestId('main-content')).toBeTruthy();
  });

  it('requires a visible change even when a previously selected item no longer has content', async () => {
    const { api } = stubElectronApi();
    api.localDb.ensureReady.mockResolvedValueOnce({
      ready: false,
      guestAdoption: {
        counts: { ...OFFER.counts, projects: 0 },
        reselection: { reason: 'unmigrated-checkout', selection: EVERYTHING },
      },
    });
    renderGate();
    await flushAsync();
    const accept = screen.getByRole<HTMLButtonElement>('button', { name: 'localDbGate.guestAdoption.accept' });
    const tasks = screen.getByRole('checkbox', { name: /items.tasks/ });
    expect(accept.disabled).toBe(true);
    fireEvent.click(tasks);
    expect(accept.disabled).toBe(false);
    fireEvent.click(tasks);
    expect(accept.disabled).toBe(true);
    fireEvent.click(accept);
    expect(api.localDb.ensureReady).toHaveBeenCalledTimes(1);
  });

  it('turns off the accept button when nothing is checked', async () => {
    const { api } = stubElectronApi();
    api.localDb.ensureReady.mockResolvedValueOnce({ ready: false, guestAdoption: OFFER });
    renderGate();
    await flushAsync();
    for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
    expect((screen.getByRole('button', { name: 'localDbGate.guestAdoption.accept' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps an unproven database publication on the existing recovery screen', async () => {
    const { api } = stubElectronApi();
    api.localDb.ensureReady
      .mockResolvedValueOnce({ ready: false, guestAdoption: OFFER })
      .mockResolvedValueOnce({ ready: false, error: {
        code: 'DB_INIT_FAILED',
        message: 'unfinished local database publication could not be recovered',
      } });
    renderGate();
    await flushAsync();
    fireEvent.click(screen.getByRole('button', { name: 'localDbGate.guestAdoption.accept' }));
    await flushAsync();
    expect(screen.queryByText('localDbGate.guestAdoption.reselectCheckout')).toBeNull();
    expect(screen.queryByRole('button', { name: 'localDbGate.guestAdoption.accept' })).toBeNull();
    expect(screen.getByRole('button', { name: 'localDbFatal.initFailed.retry' })).toBeTruthy();
  });

  it('declining copies nothing and opens the account without a toast', async () => {
    const { api } = stubElectronApi();
    api.localDb.ensureReady
      .mockResolvedValueOnce({ ready: false, guestAdoption: OFFER })
      .mockResolvedValueOnce({ ready: true });
    renderGate();
    await flushAsync();
    fireEvent.click(screen.getByRole('button', { name: 'localDbGate.guestAdoption.decline' }));
    await flushAsync();
    expect(api.localDb.ensureReady).toHaveBeenLastCalledWith('user-1', undefined, { accept: false });
    expect(screen.getByTestId('main-content')).toBeTruthy();
    expect(toastMock.success).not.toHaveBeenCalled();
  });

  it('shows a resumed carry, then lets the user retry or skip after a failure', async () => {
    const { api, emit } = stubElectronApi();
    const resumed = deferred<Awaited<ReturnType<EnsureReady>>>();
    api.localDb.ensureReady
      .mockReturnValueOnce(resumed.promise)
      .mockResolvedValueOnce({ ready: false, error: { code: 'GUEST_ADOPTION_FAILED', message: 'fixture failure' } })
      .mockResolvedValueOnce({ ready: true });
    renderGate();
    emit({ resumed: true, fraction: 0.91, phase: 'finishing' });
    expect(screen.getByText('localDbGate.guestAdoption.resumingTitle')).toBeTruthy();

    await act(async () => { resumed.resolve({ ready: false, error: { code: 'GUEST_ADOPTION_FAILED', message: 'fixture failure' } }); });
    await flushAsync();
    expect(screen.getByText('localDbGate.guestAdoption.failedTitle')).toBeTruthy();
    expect(screen.queryByText('localDbGate.guestAdoption.reselectCheckout')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'localDbGate.guestAdoption.retry' }));
    await flushAsync();
    expect(api.localDb.ensureReady).toHaveBeenNthCalledWith(2, 'user-1');
    expect(screen.getByText('localDbGate.guestAdoption.failedTitle')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'localDbGate.guestAdoption.skip' }));
    await flushAsync();
    expect(api.localDb.ensureReady).toHaveBeenLastCalledWith('user-1', undefined, { accept: false });
    expect(screen.getByTestId('main-content')).toBeTruthy();
    expect(toastMock.success).not.toHaveBeenCalled();
  });

  it('keeps other windows waiting while the main window decides', async () => {
    windowKind.secondary = true;
    const { api } = stubElectronApi();
    api.localDb.ensureReady
      .mockResolvedValueOnce({ ready: false, guestAdoption: OFFER })
      .mockResolvedValueOnce({ ready: true });
    renderGate();
    await flushAsync();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByTestId('main-content')).toBeNull();
    expect(api.localDb.onGuestAdoptionProgress).not.toHaveBeenCalled();

    await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
    await flushAsync();
    expect(api.localDb.ensureReady).toHaveBeenCalledTimes(2);
    expect(api.localDb.ensureReady).toHaveBeenLastCalledWith('user-1', undefined, { observe: true });
    expect(screen.getByTestId('main-content')).toBeTruthy();
  });

  it('lets other windows only watch a failed carry instead of restarting it', async () => {
    windowKind.secondary = true;
    const { api } = stubElectronApi();
    const waiting = { ready: false as const, error: { code: 'GUEST_ADOPTION_DECISION_REQUIRED' as const, message: 'fixture' } };
    api.localDb.ensureReady
      .mockResolvedValueOnce(waiting)
      .mockResolvedValueOnce(waiting)
      .mockResolvedValueOnce({ ready: true });
    renderGate();
    await flushAsync();
    expect(screen.queryByText('localDbGate.guestAdoption.failedTitle')).toBeNull();
    expect(screen.queryByTestId('main-content')).toBeNull();

    for (let round = 0; round < 2; round += 1) {
      await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
      await flushAsync();
    }
    expect(api.localDb.ensureReady).toHaveBeenCalledTimes(3);
    for (const call of api.localDb.ensureReady.mock.calls) {
      expect(call).toEqual(['user-1', undefined, { observe: true }]);
    }
    expect(screen.getByTestId('main-content')).toBeTruthy();
  });

  it('preserves a skip decision across transient IPC retries instead of resuming adoption', async () => {
    const { api } = stubElectronApi();
    api.localDb.ensureReady
      .mockResolvedValueOnce({ ready: false, error: { code: 'GUEST_ADOPTION_FAILED', message: 'fixture failure' } })
      .mockRejectedValueOnce(new Error('transient ipc failure'))
      .mockResolvedValueOnce({ ready: true });
    renderGate();
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: 'localDbGate.guestAdoption.skip' }));
    await flushAsync();
    expect(api.localDb.ensureReady).toHaveBeenNthCalledWith(2, 'user-1', undefined, { accept: false });

    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    await flushAsync();
    expect(api.localDb.ensureReady).toHaveBeenNthCalledWith(3, 'user-1', undefined, { accept: false });
    expect(screen.getByTestId('main-content')).toBeTruthy();
    expect(toastMock.success).not.toHaveBeenCalled();
  });

  it('keeps a submitted skip when startup returns a failure so the in-place retry cannot resume the carry', async () => {
    const { api } = stubElectronApi();
    api.localDb.ensureReady
      .mockResolvedValueOnce({ ready: false, error: { code: 'GUEST_ADOPTION_FAILED', message: 'fixture failure' } })
      .mockResolvedValueOnce({ ready: false, error: { code: 'DB_SCHEMA_LOCKED', message: 'lease busy' } })
      .mockResolvedValueOnce({ ready: true });
    renderGate();
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: 'localDbGate.guestAdoption.skip' }));
    await flushAsync();
    expect(api.localDb.ensureReady).toHaveBeenNthCalledWith(2, 'user-1', undefined, { accept: false });

    fireEvent.click(screen.getByRole('button', { name: 'localDbFatal.schemaLease.retry' }));
    await flushAsync();
    expect(api.localDb.ensureReady).toHaveBeenNthCalledWith(3, 'user-1', undefined, { accept: false });
    expect(screen.getByTestId('main-content')).toBeTruthy();
  });

  it('preserves an accept selection across transient retries and clears it when the owner generation changes', async () => {
    const { api } = stubElectronApi();
    api.localDb.ensureReady
      .mockResolvedValueOnce({ ready: false, guestAdoption: OFFER })
      .mockRejectedValueOnce(new Error('transient ipc failure'))
      .mockResolvedValueOnce({ ready: true });
    renderGate();
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: 'localDbGate.guestAdoption.accept' }));
    await flushAsync();
    expect(api.localDb.ensureReady).toHaveBeenNthCalledWith(2, 'user-1', undefined, { accept: true, selection: EVERYTHING });

    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    await flushAsync();
    expect(api.localDb.ensureReady).toHaveBeenNthCalledWith(3, 'user-1', undefined, { accept: true, selection: EVERYTHING });
    expect(screen.getByTestId('main-content')).toBeTruthy();

    cleanup();
    authState.current = { ...authState.current, dataOwnerGeneration: 1 };
    const switched = stubElectronApi();
    switched.api.localDb.ensureReady
      .mockResolvedValueOnce({ ready: false, error: { code: 'GUEST_ADOPTION_FAILED', message: 'fixture failure' } })
      .mockRejectedValueOnce(new Error('transient ipc failure'))
      .mockResolvedValueOnce({ ready: true });
    const view = renderGate();
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: 'localDbGate.guestAdoption.skip' }));
    await flushAsync();
    expect(switched.api.localDb.ensureReady).toHaveBeenNthCalledWith(2, 'user-1', undefined, { accept: false });

    authState.current = { ...authState.current, dataOwnerGeneration: 2 };
    view.rerender(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route element={<LocalDbGate />}>
            <Route index element={<div data-testid="main-content" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    await flushAsync();
    expect(switched.api.localDb.ensureReady).toHaveBeenNthCalledWith(3, 'user-1');
    expect(screen.getByTestId('main-content')).toBeTruthy();
  });

  it('re-inspects on retry after an inspect failure and lets skip enter the app cleanly', async () => {
    const { api } = stubElectronApi();
    api.localDb.ensureReady
      .mockResolvedValueOnce({ ready: false, error: { code: 'GUEST_ADOPTION_FAILED', message: 'fixture inspect failure' } })
      .mockResolvedValueOnce({ ready: false, guestAdoption: OFFER })
      .mockResolvedValueOnce({ ready: true });
    renderGate();
    await flushAsync();

    expect(screen.getByText('localDbGate.guestAdoption.failedTitle')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'localDbGate.guestAdoption.retry' }));
    await flushAsync();
    expect(api.localDb.ensureReady).toHaveBeenNthCalledWith(2, 'user-1');
    expect(screen.getByRole('button', { name: 'localDbGate.guestAdoption.accept' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'localDbGate.guestAdoption.decline' }));
    await flushAsync();
    expect(api.localDb.ensureReady).toHaveBeenNthCalledWith(3, 'user-1', undefined, { accept: false });
    expect(screen.getByTestId('main-content')).toBeTruthy();
    expect(toastMock.success).not.toHaveBeenCalled();
  });
});
