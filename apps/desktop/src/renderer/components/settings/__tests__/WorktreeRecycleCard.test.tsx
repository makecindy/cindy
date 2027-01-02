// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { WorktreeRecycleCard } from '../WorktreeRecycleCard';
import { toast } from '@/lib/toast';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useRecentWorkdirs } from '@/hooks/useRecentWorkdirs';
import { formatPrecreatedWorktreePreservedMessage } from '../../../../shared/remotePrecreatedWorktreeLedger';
import type { WorktreeStorageOverviewResponse } from '../../../../shared/worktreeWorkspaceClutter';
import type { PendingRemotePrecreatedWorktree } from '../../../../shared/remotePrecreatedWorktreeLedger';
import { trustRepository } from '@/lib/__tests__/repositoryTrustFixture';

const confirmMock = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
const useOptionalConfirmDialogMock = vi.hoisted(() =>
  vi.fn<() => { confirm: typeof confirmMock } | null>(() => null),
);

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/hooks/useRecentWorkdirs', () => ({ useRecentWorkdirs: vi.fn(() => ({ entries: [], isLoading: false, error: null, refresh: vi.fn() })) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useOptionalConfirmDialog: () => useOptionalConfirmDialogMock(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  useOptionalConfirmDialogMock.mockReturnValue(null);
});
afterEach(cleanup);
it('collapses paused recycle failures into a summary row, expands details on demand, and sends a generation-bound retry', async () => {
  const row = { id: 'resource', generation: 'g1', name: 'fixture', path: '/fixture', state: 'paused', reason: 'integrity', failures: 3 };
  const list = vi.fn().mockResolvedValue([row]);
  const control = vi.fn().mockResolvedValue(undefined);
  const openPath = vi.fn().mockResolvedValue({ success: true });
  Object.defineProperty(window, 'electronAPI', { value: { worktreeRecycle: { list, control }, openPath }, configurable: true });
  render(<WorktreeRecycleCard />);
  await screen.findByText('settings.worktreeRecycle.attentionTitle');
  expect(screen.queryByText('fixture')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'settings.worktreeRecycle.showDetails' }));
  await screen.findByText('settings.worktreeRecycle.reason.integrity', { exact: false });
  fireEvent.click(screen.getByRole('button', { name: 'settings.worktreeRecycle.openDirectory' }));
  expect(openPath).toHaveBeenCalledWith('/fixture');
  fireEvent.click(screen.getByRole('button', { name: 'settings.worktreeRecycle.retry' }));
  await waitFor(() => expect(control).toHaveBeenCalledWith({ id: 'resource', generation: 'g1', action: 'retry' }));
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
});

it('clears a paused row and its summary on a maintenance broadcast without refocusing', async () => {
  const row = { id: 'resource', generation: 'g1', name: 'fixture', path: '/fixture', state: 'paused', reason: 'integrity', failures: 3 };
  const list = vi.fn().mockResolvedValueOnce([row]).mockResolvedValue([]);
  const unsubscribe = vi.fn();
  let changed: ((payload: { sessionId: string }) => void) | undefined;
  Object.defineProperty(window, 'electronAPI', {
    value: {
      worktreeRecycle: { list, control: vi.fn() },
      onWorktreeChanged: (callback: NonNullable<typeof changed>) => {
        changed = callback;
        return unsubscribe;
      },
    },
    configurable: true,
  });
  const view = render(<WorktreeRecycleCard />);
  await screen.findByText('settings.worktreeRecycle.attentionSummary');
  fireEvent.click(screen.getByRole('button', { name: 'settings.worktreeRecycle.showDetails' }));
  expect(screen.getByText('fixture')).toBeTruthy();
  expect(list).toHaveBeenCalledTimes(1);

  await act(async () => { changed?.({ sessionId: '' }); });
  expect(screen.queryByText('fixture')).toBeNull();
  expect(screen.queryByText('settings.worktreeRecycle.attentionSummary')).toBeNull();
  expect(list).toHaveBeenCalledTimes(2);
  view.unmount();
  expect(unsubscribe).toHaveBeenCalledTimes(1);
});

it.each(['retry', 'keep', 'retryAll'])('keeps %s disabled until the post-control read replaces stale rows', async (action) => {
  const row = { id: 'resource', generation: 'g1', name: 'fixture', path: '/fixture', state: 'paused', reason: 'integrity', failures: 3 };
  const pending = Promise.withResolvers<never[]>();
  const list = vi.fn().mockResolvedValueOnce([row]).mockReturnValue(pending.promise);
  const onWorktreeChanged = vi.fn((_callback: (payload: { sessionId: string }) => void) => vi.fn());
  const control = vi.fn(async () => { onWorktreeChanged.mock.calls[0][0]({ sessionId: '' }); });
  Object.defineProperty(window, 'electronAPI', {
    value: { worktreeRecycle: { list, control }, onWorktreeChanged },
    configurable: true,
  });
  render(<WorktreeRecycleCard />);
  fireEvent.click(await screen.findByRole('button', { name: 'settings.worktreeRecycle.showDetails' }));
  const button = screen.getByRole('button', { name: `settings.worktreeRecycle.${action}` });
  await act(async () => { fireEvent.click(button); });
  expect(list).toHaveBeenCalledTimes(2);
  expect(button.hasAttribute('disabled')).toBe(true);
  fireEvent.click(button);
  expect(control).toHaveBeenCalledTimes(1);
  await act(async () => { pending.resolve([]); });
  expect(screen.queryByText('fixture')).toBeNull();
  expect(list).toHaveBeenCalledTimes(2);
});

it('waits for the queued retry refresh when a maintenance read is already running', async () => {
  const row = { id: 'resource', generation: 'g1', name: 'fixture', path: '/fixture', state: 'paused', reason: 'integrity', failures: 3 };
  const maintenance = Promise.withResolvers<typeof row[]>();
  const retry = Promise.withResolvers<never[]>();
  const list = vi.fn().mockResolvedValueOnce([row]).mockReturnValueOnce(maintenance.promise).mockReturnValue(retry.promise);
  const onWorktreeChanged = vi.fn((_callback: (payload: { sessionId: string }) => void) => vi.fn());
  const control = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(window, 'electronAPI', {
    value: { worktreeRecycle: { list, control }, onWorktreeChanged },
    configurable: true,
  });
  render(<WorktreeRecycleCard />);
  fireEvent.click(await screen.findByRole('button', { name: 'settings.worktreeRecycle.showDetails' }));
  const button = screen.getByRole('button', { name: 'settings.worktreeRecycle.retry' });
  await act(async () => {
    onWorktreeChanged.mock.calls[0][0]({ sessionId: '' });
    fireEvent.click(button);
  });
  expect(list).toHaveBeenCalledTimes(2);
  await act(async () => { maintenance.resolve([row]); });
  expect(list).toHaveBeenCalledTimes(3);
  expect(button.hasAttribute('disabled')).toBe(true);
  await act(async () => { retry.resolve([]); });
  expect(screen.queryByText('fixture')).toBeNull();
});

it('coalesces worktree changes during a read without reloading the remote ledger', async () => {
  const initial = Promise.withResolvers<never[]>();
  const list = vi.fn().mockReturnValueOnce(initial.promise).mockResolvedValue([]);
  const ledgerList = vi.fn().mockResolvedValue({ records: [], storageReadable: true });
  const onWorktreeChanged = vi.fn((_callback: (payload: { sessionId: string }) => void) => vi.fn());
  Object.defineProperty(window, 'electronAPI', {
    value: { worktreeRecycle: { list, control: vi.fn() }, remotePrecreatedWorktreeLedger: { list: ledgerList }, onWorktreeChanged },
    configurable: true,
  });
  render(<WorktreeRecycleCard />);
  const changed = onWorktreeChanged.mock.calls[0][0];
  await act(async () => {
    changed({ sessionId: 'session' });
    changed({ sessionId: '' });
    expect(list).toHaveBeenCalledTimes(1);
    initial.resolve([]);
  });
  expect(list).toHaveBeenCalledTimes(2);
  expect(ledgerList).toHaveBeenCalledTimes(1);
});

it('hides passive background recycle states (retrying / reference-wait), surfaces waiting changed rows, and supports batch retryAll', async () => {
  const list = vi.fn()
    .mockResolvedValueOnce([
      { id: 'bg-1', generation: 'g1', name: 'happy-hawking', path: '/bg-1', state: 'retrying', reason: 'pending', failures: 0 },
      { id: 'bg-2', generation: 'g1', name: 'sincere-leakey', path: '/bg-2', state: 'waiting', reason: 'in-use', failures: 0 },
      { id: 'bg-3', generation: 'g1', name: 'calm-noether', path: '/bg-3', state: 'waiting', reason: 'pi-subagent-reference', failures: 0 },
    ]);
  const control = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(window, 'electronAPI', { value: { worktreeRecycle: { list, control } }, configurable: true });
  const view = render(<WorktreeRecycleCard />);
  await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
  expect(screen.queryByText('settings.worktreeRecycle.attentionTitle')).toBeNull();
  expect(screen.queryByText('happy-hawking')).toBeNull();
  expect(screen.queryByText('calm-noether')).toBeNull();
  view.unmount();

  const actionableList = vi.fn().mockResolvedValue([
    { id: 'p1', generation: 'g1', name: 'sturdy-lovelace', path: '/p1', state: 'paused', reason: 'failed', failures: 3 },
    { id: 'w1', generation: 'g2', name: 'witty-hertz', path: '/w1', state: 'waiting', reason: 'changed', failures: 0 },
    { id: 'bg-in-use', generation: 'g3', name: 'busy-curie', path: '/bg-in-use', state: 'waiting', reason: 'in-use', failures: 0 },
  ]);
  Object.defineProperty(window, 'electronAPI', { value: { worktreeRecycle: { list: actionableList, control } }, configurable: true });
  render(<WorktreeRecycleCard />);
  await screen.findByText('settings.worktreeRecycle.attentionTitle');
  fireEvent.click(screen.getByRole('button', { name: 'settings.worktreeRecycle.showDetails' }));
  await screen.findByText('witty-hertz');
  expect(screen.getByText('settings.worktreeRecycle.reason.changed', { exact: false })).toBeTruthy();
  expect(screen.queryByText('busy-curie')).toBeNull();
  const retryAllBtn = screen.getByRole('button', { name: 'settings.worktreeRecycle.retryAll' });
  fireEvent.click(retryAllBtn);
  await waitFor(() => expect(control).toHaveBeenCalledTimes(2));
  expect(control).toHaveBeenNthCalledWith(1, { id: 'p1', generation: 'g1', action: 'retry' });
  expect(control).toHaveBeenNthCalledWith(2, { id: 'w1', generation: 'g2', action: 'retry' });
  await waitFor(() => expect(actionableList).toHaveBeenCalledTimes(2));
});

describe('retained directories', () => {
  it('keeps retry available but disables repeated keep when expanded', async () => {
    Object.defineProperty(window, 'electronAPI', { value: { worktreeRecycle: {
      list: vi.fn().mockResolvedValue([{ id: 'resource', generation: 'g1', name: 'fixture', path: '/fixture', state: 'kept', reason: 'kept', failures: 0 }]),
      control: vi.fn(),
    } }, configurable: true });
    render(<WorktreeRecycleCard />);
    await screen.findByText('settings.worktreeRecycle.attentionKeptSummary');
    fireEvent.click(screen.getByRole('button', { name: 'settings.worktreeRecycle.showDetails' }));
    await screen.findByText('fixture');
    expect((screen.getByRole('button', { name: 'settings.worktreeRecycle.keep' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'settings.worktreeRecycle.retry' }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('submodule decisions', () => {
  const row = { id: 'resource', generation: 'g1', name: 'fixture', path: '/fixture', state: 'paused', reason: 'submodule-unpushed', failures: 1 };
  const openDeleteDecision = async (confirmed: boolean) => {
    confirmMock.mockResolvedValue(confirmed);
    useOptionalConfirmDialogMock.mockReturnValue({ confirm: confirmMock });
    const control = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, 'electronAPI', { value: { worktreeRecycle: {
      list: vi.fn().mockResolvedValue([row]), control,
    } }, configurable: true });
    render(<WorktreeRecycleCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'settings.worktreeRecycle.showDetails' }));
    expect(screen.queryByRole('button', { name: 'settings.worktreeRecycle.retry' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.worktreeRecycle.delete' }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({ confirmVariant: 'destructive' })));
    return control;
  };

  it('deletes the directory only after confirmation', async () => {
    const control = await openDeleteDecision(true);
    await waitFor(() => expect(control).toHaveBeenCalledWith({ id: 'resource', generation: 'g1', action: 'discard' }));
  });

  it('leaves the directory alone when the confirmation is cancelled', async () => {
    const control = await openDeleteDecision(false);
    await act(async () => {});
    expect(control).not.toHaveBeenCalled();
  });
});

describe('remote pending worktrees', () => {
  it('displays remote pending records, reports specific retry failure reasons, and unblocks after confirmation', async () => {
    let records: PendingRemotePrecreatedWorktree[] = [{
      dataOwnerId: 'owner-1',
      deviceId: 'dev-mbp-16',
      sessionId: 'abcdef1234567890',
      recoveryKey: 'recovery-key-123456',
      createdAt: Date.now(),
      phase: 'reserved',
      lastFailureKind: 'preserved',
      lastFailureReason: 'dirty',
      lastFailureAt: Date.now(),
    }];
    const ledgerList = vi.fn(async () => ({ records: [...records], storageReadable: true }));
    const ledgerRegister = vi.fn(async (record: PendingRemotePrecreatedWorktree) => {
      records = [record];
      return { persisted: true };
    });
    const ledgerForget = vi.fn(async () => {
      records = [];
      return { persisted: true };
    });
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === 'local-db:sessions:get') throw new Error('[NOT_FOUND] Session 不存在');
      if (channel === 'worktree:discard-precreated') {
        throw new Error(`[PRECONDITION_FAILED] ${formatPrecreatedWorktreePreservedMessage('dirty')}`);
      }
      throw new Error(`unexpected ${channel}`);
    });
    confirmMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    useOptionalConfirmDialogMock.mockReturnValue({ confirm: confirmMock });

    Object.defineProperty(window, 'electronAPI', {
      value: {
        worktreeRecycle: { list: vi.fn().mockResolvedValue([]), control: vi.fn() },
        remotePrecreatedWorktreeLedger: { list: ledgerList, register: ledgerRegister, forget: ledgerForget },
        deviceLink: {
          listDevices: vi.fn().mockResolvedValue({ devices: [{ deviceId: 'dev-mbp-16', name: 'MacBook Pro 16' }] }),
          invoke,
        },
      },
      configurable: true,
    });

    render(<WorktreeRecycleCard />);
    await screen.findByText('settings.worktreeRecycle.attentionTitle');
    fireEvent.click(screen.getByRole('button', { name: 'settings.worktreeRecycle.showDetails' }));
    await screen.findByText('MacBook Pro 16');
    expect(screen.getByText('settings.worktreeRecycle.remote.preserveReason.dirty', { exact: false })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'settings.worktreeRecycle.retry' }));
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('ccAgent.draft.remoteWorktreeCleanup.preservedDirty');
    });

    fireEvent.click(screen.getByRole('button', { name: 'settings.worktreeRecycle.remote.keepUnblock' }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(ledgerForget).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'settings.worktreeRecycle.remote.keepUnblock' }));
    await waitFor(() => expect(ledgerForget).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(screen.queryByText('settings.worktreeRecycle.attentionTitle')).toBeNull();
    });
    expect(toast.success).toHaveBeenCalledWith('settings.worktreeRecycle.remote.keepSuccess');
  });

  it('skips blocked device lookups on focus and restores names on recovery without refocusing', async () => {
    let statusChanged: ((payload: { status: 'stopped' | 'connecting' | 'online' }) => void) | undefined;
    const records: PendingRemotePrecreatedWorktree[] = [{
      dataOwnerId: 'owner-1',
      deviceId: 'dev-mbp-16',
      sessionId: 'abcdef1234567890',
      recoveryKey: 'recovery-key-123456',
      createdAt: Date.now(),
      phase: 'reserved',
      lastFailureKind: 'preserved',
      lastFailureReason: 'dirty',
      lastFailureAt: Date.now(),
    }];
    const ledgerList = vi.fn(async () => ({ records, storageReadable: true }));
    const reconnectState = Promise.withResolvers<{ linkStatus: 'connecting' }>();
    const getState = vi
      .fn()
      .mockResolvedValueOnce({ linkStatus: 'stopped' })
      .mockResolvedValueOnce({ linkStatus: 'online' })
      .mockReturnValueOnce(reconnectState.promise)
      .mockResolvedValue({ linkStatus: 'online' });
    const listDevices = vi
      .fn()
      .mockRejectedValueOnce(new Error('[PERMISSION_DENIED] Device Link requires a Cindy account.'))
      .mockResolvedValue({ devices: [{ deviceId: 'dev-mbp-16', name: 'MacBook Pro 16' }] });

    Object.defineProperty(window, 'electronAPI', {
      value: {
        worktreeRecycle: { list: vi.fn().mockResolvedValue([]), control: vi.fn() },
        remotePrecreatedWorktreeLedger: { list: ledgerList, register: vi.fn(), forget: vi.fn() },
        deviceLink: {
          getState,
          listDevices,
          onStatusChanged: (cb: (payload: { status: 'stopped' | 'connecting' | 'online' }) => void) => {
            statusChanged = cb;
            return () => { statusChanged = undefined; };
          },
          invoke: vi.fn(),
        },
      },
      configurable: true,
    });

    render(<WorktreeRecycleCard />);
    await screen.findByText('settings.worktreeRecycle.attentionTitle');
    expect(listDevices).not.toHaveBeenCalled();

    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(ledgerList).toHaveBeenCalledTimes(2));
    expect(listDevices).not.toHaveBeenCalled();

    await act(async () => statusChanged?.({ status: 'online' }));
    expect(listDevices).toHaveBeenCalledTimes(1);

    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(ledgerList).toHaveBeenCalledTimes(4));
    expect(listDevices).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'settings.worktreeRecycle.showDetails' }));
    await act(async () => statusChanged?.({ status: 'connecting' }));
    expect(getState).toHaveBeenCalledTimes(3);
    await act(async () => {
      statusChanged?.({ status: 'online' });
      statusChanged?.({ status: 'online' });
      reconnectState.resolve({ linkStatus: 'connecting' });
    });
    await screen.findByText('MacBook Pro 16');
    expect(listDevices).toHaveBeenCalledTimes(2);
    expect(ledgerList).toHaveBeenCalledTimes(6);

    onTestFinished(() => setDataOwnerGeneration(null));
    listDevices.mockResolvedValueOnce({ devices: [{ deviceId: 'dev-mbp-16', name: 'New device name' }] });
    await act(async () => setDataOwnerGeneration('owner-1', 1));
    await screen.findByText('New device name');
    expect(listDevices).toHaveBeenCalledTimes(3);
  });
});

describe('worktree storage governance (P2)', () => {
  it('reads storage again after a repository is trusted', async () => {
    const empty = { repos: [], totalIdleBytes: 0, safeReclaimableBytes: 0, isMacOs: false };
    const overview = vi.fn().mockResolvedValueOnce({ ...empty, unavailableCount: 1 }).mockResolvedValue(empty);
    Object.defineProperty(window, 'electronAPI', {
      value: { worktreeRecycle: { list: vi.fn().mockResolvedValue([]) }, worktreeStorageOverview: overview },
      configurable: true,
    });
    const view = render(<WorktreeRecycleCard />);
    await screen.findByText('settings.worktreeStorage.overviewIncomplete');
    await act(() => trustRepository());
    await screen.findByText('settings.worktreeStorage.overviewEmpty');
    view.unmount();
    await trustRepository();
    expect(overview).toHaveBeenCalledTimes(2);
  });

  it.each([undefined, 0, 1])('distinguishes an empty scan from an incomplete scan (unavailableCount: %s)', async (unavailableCount) => {
    const overview = vi.fn().mockResolvedValue({
      repos: [], totalIdleBytes: 0, safeReclaimableBytes: 0, isMacOs: false, unavailableCount,
    });
    Object.defineProperty(window, 'electronAPI', {
      value: { worktreeRecycle: { list: vi.fn().mockResolvedValue([]) }, worktreeStorageOverview: overview },
      configurable: true,
    });

    render(<WorktreeRecycleCard />);
    const empty = 'settings.worktreeStorage.overviewEmpty';
    const incomplete = 'settings.worktreeStorage.overviewIncomplete';
    await screen.findByText(unavailableCount ? incomplete : empty);
    expect(screen.queryByText(unavailableCount ? empty : incomplete)).toBeNull();
    expect(screen.queryByTestId('settings-clean-all-safe-btn')).toBeNull();
  });

  it.each([
    { state: 'empty', incomplete: false },
    { state: 'active', incomplete: false },
    { state: 'pending', incomplete: true },
    { state: 'legacy', incomplete: true },
  ])('shows the $state result after retrying an incomplete project scan', async ({ state, incomplete }) => {
    const project = '/projects/cleanup';
    const recentWorkdirs = vi.mocked(useRecentWorkdirs);
    recentWorkdirs.mockReturnValue({
      entries: [{ path: project, exists: true } as ReturnType<typeof useRecentWorkdirs>['entries'][number]],
      isLoading: false,
      error: null,
      refresh: vi.fn(),
    });
    onTestFinished(() => { recentWorkdirs.mockReset(); });
    const empty = { repos: [], totalIdleBytes: 0, safeReclaimableBytes: 0, isMacOs: false };
    const rescan = state === 'empty' ? empty : {
      ...empty,
      ...(state === 'pending' ? { probesPending: true } : {}),
      repos: [{
        baseRepo: project, name: 'confirmed project', idleCount: 0, safeCount: 0, activeCount: 1, safePaths: [],
        totalIdleBytes: 0, safeReclaimableBytes: 0,
        ...(state === 'legacy' ? {} : { candidateCount: 1, measuredCount: 0 }),
      }],
    };
    const overview = vi.fn().mockResolvedValueOnce({ ...empty, unavailableCount: 1 }).mockResolvedValueOnce(rescan);
    const cleanIdle = vi.fn();
    Object.defineProperty(window, 'electronAPI', {
      value: {
        worktreeRecycle: { list: vi.fn().mockResolvedValue([]) },
        worktreeStorageOverview: vi.fn(),
        worktreeStorageOverviewV3: overview,
        worktreeCleanupIdle: cleanIdle,
      },
      configurable: true,
    });

    render(<WorktreeRecycleCard />);
    await screen.findByText('settings.worktreeStorage.overviewIncomplete');
    expect(overview).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('settings-clean-all-safe-btn')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.worktreeStorage.rescan' }));
    await waitFor(() => expect(overview).toHaveBeenCalledTimes(2));
    expect(overview).toHaveBeenLastCalledWith(
      true, false, overview.mock.calls[0][2], project, expect.objectContaining({ forceRefresh: true }),
    );
    if (state !== 'empty') await screen.findByText('confirmed project');
    const emptyKey = 'settings.worktreeStorage.overviewEmpty';
    const incompleteKey = 'settings.worktreeStorage.overviewIncomplete';
    await screen.findByText(incomplete ? incompleteKey : emptyKey);
    expect(screen.queryByText(incomplete ? emptyKey : incompleteKey)).toBeNull();
    expect(screen.queryByTestId('settings-clean-all-safe-btn')).toBeNull();
    expect(cleanIdle).not.toHaveBeenCalled();
  });

  it.each(['active', 'empty'] as const)('does not report the whole project as idle-free when its last batch is %s', async (lastBatch) => {
    const project = '/projects/batched';
    const otherProject = '/projects/other';
    const recentWorkdirs = vi.mocked(useRecentWorkdirs);
    let paths = [project, otherProject];
    recentWorkdirs.mockImplementation(() => ({
      entries: paths.map(path => ({ path, exists: true }) as ReturnType<typeof useRecentWorkdirs>['entries'][number]),
      isLoading: false,
      error: null,
      refresh: vi.fn(),
    }));
    onTestFinished(() => { recentWorkdirs.mockReset(); });
    const none = { repos: [], totalIdleBytes: 0, safeReclaimableBytes: 0, isMacOs: false };
    const inUse = (baseRepo: string) => ({
      ...none,
      repos: [{
        baseRepo, name: 'in use', idleCount: 0, safeCount: 0, activeCount: 1, safePaths: [],
        totalIdleBytes: 0, safeReclaimableBytes: 0, candidateCount: 1, measuredCount: 0,
      }],
    });
    const firstBatch = {
      ...none,
      unavailableCount: 1,
      repos: [{
        baseRepo: project, name: 'first batch', idleCount: 1, safeCount: 1, activeCount: 0,
        safePaths: [project + '/.cindy-worktrees/idle'], totalIdleBytes: 10, safeReclaimableBytes: 10,
        candidateCount: 1, measuredCount: 1, nextCursor: 'second-batch',
      }],
    };
    const overview = vi.fn();
    const cleanIdle = vi.fn();
    Object.defineProperty(window, 'electronAPI', {
      value: {
        worktreeRecycle: { list: vi.fn().mockResolvedValue([]) },
        worktreeStorageOverview: vi.fn(),
        worktreeStorageOverviewV3: (manual: boolean, cancel?: boolean, ...params: unknown[]) =>
          cancel ? Promise.resolve(none) : overview(manual, ...params),
        worktreeCleanupIdle: cleanIdle,
      },
      configurable: true,
    });
    const emptyKey = 'settings.worktreeStorage.overviewEmpty';
    const incompleteKey = 'settings.worktreeStorage.overviewIncomplete';
    const nextBatch = () => screen.getByRole('button', { name: 'ccAgent.worktreeStorage.nextBatch' });
    const expectIncomplete = async (calls: number) => {
      await waitFor(() => expect(overview).toHaveBeenCalledTimes(calls));
      await waitFor(() => expect(screen.queryByText('settings.worktreeStorage.overviewSummary')).toBeNull());
      expect(screen.getByText(incompleteKey)).toBeTruthy();
      expect(screen.queryByText(emptyKey)).toBeNull();
      expect(screen.queryByTestId('settings-clean-all-safe-btn')).toBeNull();
    };

    overview.mockResolvedValueOnce(firstBatch);
    const view = render(<WorktreeRecycleCard />);
    await screen.findByText('first batch');

    overview.mockRejectedValueOnce(new Error('scan refused'));
    await act(async () => { fireEvent.click(nextBatch()); });
    expect(overview).toHaveBeenCalledTimes(2);
    expect(screen.getByText('first batch')).toBeTruthy();
    expect(screen.getByText('settings.worktreeStorage.overviewSummary')).toBeTruthy();

    const pending = Promise.withResolvers<WorktreeStorageOverviewResponse>();
    overview.mockReturnValueOnce(pending.promise);
    fireEvent.click(nextBatch());
    await waitFor(() => expect(overview).toHaveBeenCalledTimes(3));
    expect(screen.getByText('first batch')).toBeTruthy();
    const last = lastBatch === 'active' ? inUse(project) : none;
    await act(async () => pending.resolve(last));
    await expectIncomplete(3);
    expect(overview).toHaveBeenLastCalledWith(false, expect.any(String), project, { cursor: 'second-batch', forceRefresh: false });

    overview.mockResolvedValueOnce(last);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'settings.worktreeStorage.rescan' })); });
    await expectIncomplete(4);
    expect(overview).toHaveBeenLastCalledWith(true, expect.any(String), project, { cursor: 'second-batch', forceRefresh: true });

    overview.mockResolvedValueOnce(inUse(otherProject));
    paths = [otherProject];
    view.rerender(<WorktreeRecycleCard />);
    await screen.findByText(emptyKey);
    expect(screen.queryByText(incompleteKey)).toBeNull();
    expect(overview).toHaveBeenLastCalledWith(false, expect.any(String), otherProject, { cursor: undefined, forceRefresh: false });

    const reopened = Promise.withResolvers<WorktreeStorageOverviewResponse>();
    overview.mockReturnValueOnce(reopened.promise);
    paths = [project];
    view.rerender(<WorktreeRecycleCard />);
    await screen.findByText('first batch');
    await waitFor(() => expect(overview).toHaveBeenCalledTimes(6));
    expect(overview).toHaveBeenLastCalledWith(false, expect.any(String), project, { cursor: undefined, forceRefresh: false });
    await act(async () => reopened.resolve(inUse(project)));
    await screen.findByText(emptyKey);
    expect(screen.queryByText(incompleteKey)).toBeNull();
    expect(cleanIdle).not.toHaveBeenCalled();
  });

  it('keeps the retry hint for a deferred V3 project scan with unchecked worktrees', async () => {
    const project = '/projects/deferred';
    const recentWorkdirs = vi.mocked(useRecentWorkdirs);
    recentWorkdirs.mockReturnValue({
      entries: [{ path: project, exists: true } as ReturnType<typeof useRecentWorkdirs>['entries'][number]],
      isLoading: false,
      error: null,
      refresh: vi.fn(),
    });
    onTestFinished(() => { recentWorkdirs.mockReset(); });
    const overview = vi.fn().mockResolvedValue({
      repos: [{
        baseRepo: project, name: 'deferred', idleCount: 0, safeCount: 0, activeCount: 0, safePaths: [],
        totalIdleBytes: 0, safeReclaimableBytes: 0, candidateCount: 3, measuredCount: 0,
        nextCursor: 'deferred-cursor', retryLater: true,
      }],
      totalIdleBytes: 0, safeReclaimableBytes: 0, isMacOs: false, unavailableCount: 3,
    });
    const cleanIdle = vi.fn();
    Object.defineProperty(window, 'electronAPI', {
      value: {
        worktreeRecycle: { list: vi.fn().mockResolvedValue([]) },
        worktreeStorageOverview: vi.fn(),
        worktreeStorageOverviewV3: overview,
        worktreeCleanupIdle: cleanIdle,
      },
      configurable: true,
    });

    render(<WorktreeRecycleCard />);
    await screen.findByText('settings.worktreeStorage.overviewIncomplete');
    expect(screen.getByRole('status').textContent).toBe('ccAgent.worktreeStorage.retryScanLater');
    expect(screen.getByRole('button', { name: 'settings.worktreeStorage.rescan' })).toHaveProperty('disabled', false);
    expect(screen.queryByText('settings.worktreeStorage.overviewEmpty')).toBeNull();
    expect(screen.queryByTestId('settings-clean-all-safe-btn')).toBeNull();
    expect(cleanIdle).not.toHaveBeenCalled();
  });

  it('ignores the previous account overview before showing the new account’s empty project scan', async () => {
    const project = '/projects/shared';
    const recentWorkdirs = vi.mocked(useRecentWorkdirs);
    recentWorkdirs.mockReturnValue({
      entries: [{ path: project, exists: true } as ReturnType<typeof useRecentWorkdirs>['entries'][number]],
      isLoading: false,
      error: null,
      refresh: vi.fn(),
    });
    onTestFinished(() => { recentWorkdirs.mockReset(); });
    const previous = Promise.withResolvers<WorktreeStorageOverviewResponse>();
    const current = Promise.withResolvers<WorktreeStorageOverviewResponse>();
    const empty = { repos: [], totalIdleBytes: 0, safeReclaimableBytes: 0, isMacOs: false };
    const overview = vi.fn().mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise);
    const cleanIdle = vi.fn();
    Object.defineProperty(window, 'electronAPI', {
      value: {
        worktreeRecycle: { list: vi.fn().mockResolvedValue([]) },
        worktreeStorageOverview: vi.fn(),
        worktreeStorageOverviewV3: (manual: boolean, cancel?: boolean, ...params: unknown[]) =>
          cancel ? Promise.resolve(empty) : overview(manual, cancel, ...params),
        worktreeCleanupIdle: cleanIdle,
      },
      configurable: true,
    });

    setDataOwnerGeneration('cleanup-first', 1);
    onTestFinished(() => setDataOwnerGeneration(null));
    render(<WorktreeRecycleCard />);
    await waitFor(() => expect(overview).toHaveBeenCalledTimes(1));
    await act(async () => setDataOwnerGeneration('cleanup-second', 2));
    await act(async () => previous.resolve({
      ...empty,
      repos: [{
        baseRepo: project, name: 'previous-account', idleCount: 1, safeCount: 1, activeCount: 0,
        safePaths: [project + '/old'], totalIdleBytes: 10, safeReclaimableBytes: 10,
      }],
    }));
    await waitFor(() => expect(overview).toHaveBeenCalledTimes(2));
    expect(overview.mock.calls[1][2]).not.toBe(overview.mock.calls[0][2]);
    expect(screen.getByText('settings.worktreeStorage.overviewNotScanned')).toBeTruthy();
    expect(screen.queryByText('previous-account')).toBeNull();
    expect(screen.queryByTestId('settings-clean-all-safe-btn')).toBeNull();
    await act(async () => current.resolve(empty));
    await screen.findByText('settings.worktreeStorage.overviewEmpty');
    expect(cleanIdle).not.toHaveBeenCalled();
  });

  it.each(['empty', 'idle', 'first'] as const)('marks the overview incomplete when a project scan rejects (%s) and recovers on the next scan', async (state) => {
    const project = '/projects/rejected-' + state;
    const recentWorkdirs = vi.mocked(useRecentWorkdirs);
    recentWorkdirs.mockReturnValue({
      entries: [{ path: project, exists: true } as ReturnType<typeof useRecentWorkdirs>['entries'][number]],
      isLoading: false,
      error: null,
      refresh: vi.fn(),
    });
    onTestFinished(() => { recentWorkdirs.mockReset(); });
    const empty = { repos: [], totalIdleBytes: 0, safeReclaimableBytes: 0, isMacOs: false };
    const idle = {
      ...empty, totalIdleBytes: 10, safeReclaimableBytes: 10,
      repos: [{
        baseRepo: project, name: 'outdated project', idleCount: 1, safeCount: 1, activeCount: 0,
        safePaths: [project + '/old'], totalIdleBytes: 10, safeReclaimableBytes: 10, candidateCount: 1, measuredCount: 1,
      }],
    };
    const overview = vi.fn();
    if (state !== 'first') overview.mockResolvedValueOnce(state === 'idle' ? idle : empty);
    overview.mockRejectedValueOnce(new Error('scan rejected')).mockResolvedValue(empty);
    Object.defineProperty(window, 'electronAPI', {
      value: {
        worktreeRecycle: { list: vi.fn().mockResolvedValue([]) },
        worktreeStorageOverview: vi.fn(),
        worktreeStorageOverviewV3: overview,
        worktreeCleanupIdle: vi.fn(),
      },
      configurable: true,
    });
    const emptyKey = 'settings.worktreeStorage.overviewEmpty';
    const incompleteKey = 'settings.worktreeStorage.overviewIncomplete';
    const rescan = () => fireEvent.click(screen.getByRole('button', { name: 'settings.worktreeStorage.rescan' }));

    render(<WorktreeRecycleCard />);
    if (state !== 'first') {
      await screen.findByText(state === 'idle' ? 'outdated project' : emptyKey);
      rescan();
    }
    await screen.findByText(incompleteKey);
    expect(screen.queryByText(emptyKey)).toBeNull();
    expect(screen.queryByText('outdated project')).toBeNull();
    expect(screen.queryByTestId('settings-clean-all-safe-btn')).toBeNull();
    rescan();
    await screen.findByText(emptyKey);
    expect(screen.queryByText(incompleteKey)).toBeNull();
  });

  it('ignores a scan rejection from the previously selected account', async () => {
    const project = '/projects/late-rejection';
    const recentWorkdirs = vi.mocked(useRecentWorkdirs);
    recentWorkdirs.mockReturnValue({
      entries: [{ path: project, exists: true } as ReturnType<typeof useRecentWorkdirs>['entries'][number]],
      isLoading: false,
      error: null,
      refresh: vi.fn(),
    });
    onTestFinished(() => { recentWorkdirs.mockReset(); });
    const previous = Promise.withResolvers<WorktreeStorageOverviewResponse>();
    const current = Promise.withResolvers<WorktreeStorageOverviewResponse>();
    const empty = { repos: [], totalIdleBytes: 0, safeReclaimableBytes: 0, isMacOs: false };
    const overview = vi.fn().mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise);
    Object.defineProperty(window, 'electronAPI', {
      value: {
        worktreeRecycle: { list: vi.fn().mockResolvedValue([]) },
        worktreeStorageOverview: vi.fn(),
        worktreeStorageOverviewV3: (manual: boolean, cancel?: boolean, ...params: unknown[]) =>
          cancel ? Promise.resolve(empty) : overview(manual, cancel, ...params),
      },
      configurable: true,
    });
    setDataOwnerGeneration('rejected-first', 1);
    onTestFinished(() => setDataOwnerGeneration(null));
    render(<WorktreeRecycleCard />);
    await waitFor(() => expect(overview).toHaveBeenCalledTimes(1));
    await act(async () => setDataOwnerGeneration('rejected-second', 2));
    await act(async () => previous.reject(new Error('late rejection')));
    await waitFor(() => expect(overview).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('settings.worktreeStorage.overviewIncomplete')).toBeNull();
    await act(async () => current.resolve(empty));
    await screen.findByText('settings.worktreeStorage.overviewEmpty');
  });

  it.each(['active', 'empty'] as const)('keeps the batch when the next one is refused but drops it when a rescan is refused (last batch: %s)', async (lastBatch) => {
    const project = '/projects/batch-failures-' + lastBatch;
    const recentWorkdirs = vi.mocked(useRecentWorkdirs);
    recentWorkdirs.mockReturnValue({
      entries: [{ path: project, exists: true } as ReturnType<typeof useRecentWorkdirs>['entries'][number]],
      isLoading: false,
      error: null,
      refresh: vi.fn(),
    });
    onTestFinished(() => { recentWorkdirs.mockReset(); });
    const none = { repos: [], totalIdleBytes: 0, safeReclaimableBytes: 0, isMacOs: false };
    const batch = (name: string, idle: number, nextCursor?: string) => ({
      ...none, totalIdleBytes: idle * 10, safeReclaimableBytes: idle * 10,
      ...(nextCursor ? { unavailableCount: 1 } : {}),
      repos: [{
        baseRepo: project, name, idleCount: idle, safeCount: idle, activeCount: 1 - idle,
        safePaths: idle ? [project + '/' + name] : [], totalIdleBytes: idle * 10, safeReclaimableBytes: idle * 10,
        candidateCount: 1, measuredCount: 1, ...(nextCursor ? { nextCursor } : {}),
      }],
    });
    const overview = vi.fn().mockResolvedValueOnce(batch('first batch', 1, 'second-batch'));
    const cleanIdle = vi.fn();
    Object.defineProperty(window, 'electronAPI', {
      value: {
        worktreeRecycle: { list: vi.fn().mockResolvedValue([]) },
        worktreeStorageOverview: vi.fn(),
        worktreeStorageOverviewV3: (manual: boolean, cancel?: boolean, ...params: unknown[]) =>
          cancel ? Promise.resolve(none) : overview(manual, ...params),
        worktreeCleanupIdle: cleanIdle,
      },
      configurable: true,
    });
    const incompleteKey = 'settings.worktreeStorage.overviewIncomplete';
    const click = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
    const nextBatch = () => click('ccAgent.worktreeStorage.nextBatch');
    const rescan = () => click('settings.worktreeStorage.rescan');
    const expectOnlyIncomplete = () => {
      expect(screen.getByText(incompleteKey)).toBeTruthy();
      expect(screen.queryByText('settings.worktreeStorage.overviewEmpty')).toBeNull();
      expect(screen.queryByText('settings.worktreeStorage.overviewSummary')).toBeNull();
      expect(screen.queryByText('first batch')).toBeNull();
      expect(screen.queryByText('last batch')).toBeNull();
      expect(screen.queryByTestId('settings-clean-all-safe-btn')).toBeNull();
    };

    render(<WorktreeRecycleCard />);
    await screen.findByText('first batch');
    overview.mockRejectedValueOnce(new Error('next batch refused'));
    await nextBatch();
    expect(screen.getByText('first batch')).toBeTruthy();
    expect(screen.getByText(incompleteKey)).toBeTruthy();
    expect(screen.getByTestId('settings-clean-all-safe-btn')).toBeTruthy();

    overview.mockRejectedValueOnce(new Error('rescan refused'));
    await rescan();
    expectOnlyIncomplete();
    overview.mockResolvedValueOnce(batch('first batch', 1, 'second-batch'));
    await rescan();
    expect(screen.getByText('first batch')).toBeTruthy();

    const last = lastBatch === 'active' ? batch('last batch', 0) : none;
    overview.mockResolvedValueOnce(last);
    await nextBatch();
    expect(screen.queryByText('first batch')).toBeNull();
    expect(screen.getByText(incompleteKey)).toBeTruthy();
    overview.mockRejectedValueOnce(new Error('last batch rescan refused'));
    await rescan();
    expectOnlyIncomplete();
    expect(overview).toHaveBeenLastCalledWith(true, expect.any(String), project, { cursor: 'second-batch', forceRefresh: true });
    overview.mockResolvedValueOnce(last);
    await rescan();
    expect(screen.queryAllByText('last batch')).toHaveLength(lastBatch === 'active' ? 1 : 0);
    expect(screen.getByText(incompleteKey)).toBeTruthy();
    expect(screen.queryByText('settings.worktreeStorage.overviewEmpty')).toBeNull();
    expect(cleanIdle).not.toHaveBeenCalled();
  });

  it('keeps the visible overview bounded to explicit reads and cancels its demand on unmount', async () => {
    vi.useFakeTimers();
    const recentWorkdirs = vi.mocked(useRecentWorkdirs);
    recentWorkdirs.mockReturnValue({ entries: [{ path: '/projects/cindy', exists: true } as ReturnType<typeof useRecentWorkdirs>['entries'][number]], isLoading: false, error: null, refresh: vi.fn() });
    onTestFinished(() => { recentWorkdirs.mockReset(); });
    onTestFinished(() => { vi.useRealTimers(); });
    const initial = { repos: [], totalIdleBytes: 0, safeReclaimableBytes: 0, isMacOs: false };
    const measured = {
      ...initial, totalIdleBytes: 4096, safeReclaimableBytes: 4096,
      repos: [{ baseRepo: '/projects/cindy', name: 'cindy', idleCount: 1, safeCount: 1, activeCount: 0,
        totalIdleBytes: 4096, safeReclaimableBytes: 4096, safePaths: ['/projects/cindy/.cindy-worktrees/old'],
        measuredCount: 1, candidateCount: 1300 }],
    };
    const overview = vi.fn(async (manual: boolean) => manual ? measured : initial);
    Object.defineProperty(window, 'electronAPI', {
      value: {
        worktreeRecycle: { list: vi.fn().mockResolvedValue([]) },
        worktreeStorageOverview: vi.fn(),
        worktreeStorageOverviewV3: overview,
      },
      configurable: true,
    });
    const view = render(<WorktreeRecycleCard />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(overview).toHaveBeenCalledExactlyOnceWith(false, false, expect.any(String), '/projects/cindy', expect.objectContaining({ forceRefresh: false }));
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(overview).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'settings.worktreeStorage.rescan' })); });
    expect(overview).toHaveBeenLastCalledWith(true, false, expect.any(String), '/projects/cindy', expect.objectContaining({ forceRefresh: true }));
    expect(screen.getByText('ccAgent.worktreeStorage.measurementProgress')).toBeTruthy();
    view.unmount();
    expect(overview).toHaveBeenLastCalledWith(false, true, expect.any(String));
  });

  it('loads and saves auto-cleanup policy and cleans safe idle worktrees across projects', async () => {
    const getPolicy = vi.fn().mockResolvedValue({
      enabled: false,
      idleDays: 14,
      deleteMergedBranches: true,
      customized: false,
    });
    const setPolicy = vi.fn(async (patch: Record<string, unknown>) => ({
      enabled: true,
      idleDays: 14,
      deleteMergedBranches: true,
      customized: true,
      ...patch,
    }));
    const safePaths = Array.from({ length: 201 }, (_, index) => `/projects/cindy/.cindy-worktrees/old-task-${index}`);
    const overview = vi
      .fn()
      .mockResolvedValueOnce({
        repos: [
          {
            baseRepo: '/projects/cindy',
            name: 'cindy',
            idleCount: safePaths.length,
            safeCount: safePaths.length,
            activeCount: 0,
            totalIdleBytes: 200 * 1024 * 1024,
            safeReclaimableBytes: 120 * 1024 * 1024,
            safePaths,
          },
        ],
        totalIdleBytes: 200 * 1024 * 1024,
        safeReclaimableBytes: 120 * 1024 * 1024,
        unavailableCount: 1,
        isMacOs: false,
      })
      .mockResolvedValueOnce({
        repos: [],
        totalIdleBytes: 0,
        safeReclaimableBytes: 0,
        isMacOs: false,
      });
    const cleanIdle = vi.fn().mockResolvedValue({
      removedCount: 1,
      reclaimedBytes: 120 * 1024 * 1024,
      results: [{ path: '/projects/cindy/.cindy-worktrees/old-task', name: 'old-task', ok: true, reclaimedBytes: 120 * 1024 * 1024 }],
    });

    Object.defineProperty(window, 'electronAPI', {
      value: {
        worktreeRecycle: { list: vi.fn().mockResolvedValue([]), control: vi.fn() },
        worktreeGetAutoCleanupPolicy: getPolicy,
        worktreeSetAutoCleanupPolicy: setPolicy,
        worktreeStorageOverview: overview,
        worktreeCleanupIdle: cleanIdle,
      },
      configurable: true,
    });

    render(<WorktreeRecycleCard />);
    await screen.findByText('cindy');
    expect(screen.getByText('settings.worktreeStorage.overviewSummary')).toBeTruthy();
    expect(screen.getByText('settings.worktreeStorage.overviewIncomplete')).toBeTruthy();

    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(getPolicy).toHaveBeenCalledTimes(2));
    expect(overview).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('settings-worktree-auto-clean-switch'));
    await waitFor(() => expect(setPolicy).toHaveBeenCalledWith({ enabled: true }));

    fireEvent.click(screen.getByTestId('settings-clean-all-safe-btn'));
    await waitFor(() =>
      expect(cleanIdle.mock.calls).toEqual([
        [{ baseRepo: '/projects/cindy', paths: safePaths.slice(0, 200), allowUnpushed: false, deleteMergedBranches: true }],
        [{ baseRepo: '/projects/cindy', paths: safePaths.slice(200), allowUnpushed: false, deleteMergedBranches: true }],
      ]),
    );
    await waitFor(() => expect(overview).toHaveBeenCalledTimes(2));
    await screen.findByText('settings.worktreeStorage.overviewEmpty');
    expect(screen.queryByText('settings.worktreeStorage.overviewIncomplete')).toBeNull();
    expect(toast.success).toHaveBeenCalledWith('settings.worktreeStorage.cleanedToast');
  });
});
