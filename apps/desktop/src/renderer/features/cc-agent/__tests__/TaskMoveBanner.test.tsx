// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer, type TaskMigrationView } from '@cindy/device-link';
import type { Session } from '@/lib/ccAgent.types';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { TaskMoveBanner, taskMoveBannerKind, useTaskMigrationStatus } from '../TaskMoveBanner';
import { requestTaskMove } from '../sidebar/taskMoveClient';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && ('name' in options || 'list' in options || 'percent' in options || 'label' in options)
        ? `${key}(${['name', 'percent', 'list', 'label', 'reason']
            .filter((field) => field in options)
            .map((field) => String(options[field]))
            .join('|')})`
        : key,
  }),
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({ remoteProjectsStore: {} }));
vi.mock('../sidebar/TaskMoveDialog', () => ({
  TaskMoveDialog: (props: { initialDeviceId?: string; onDismiss(): void }) => (
    <div role="dialog" aria-label={`move dialog ${props.initialDeviceId}`}>
      <button type="button" onClick={props.onDismiss}>
        close dialog
      </button>
    </div>
  ),
}));

type LinkStatus = 'stopped' | 'connecting' | 'online';
type Listener = (event: { status: LinkStatus }) => void;
const listeners = new Set<Listener>();
const getState = vi.fn();
const taskMigration = vi.fn();
const listDevices = vi.fn();
const session = { id: 'task', status: 'active' } as Session;
const complete: TaskMigrationView = { supported: true, deviceId: 'self', stage: 'complete' };
const move = (patch: Partial<TaskMigrationView>): TaskMigrationView => ({
  supported: true,
  deviceId: 'self',
  moving: true,
  targetDeviceId: 'B',
  targetSessionId: 'moved-task',
  targetDeviceName: 'Studio',
  ...patch,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function push(status: LinkStatus) {
  await act(async () => {
    for (const listener of listeners) listener({ status });
  });
}

async function advance(ms = 10_000) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  listeners.clear();
  window.localStorage.clear();
  getState.mockReset().mockResolvedValue({ linkStatus: 'online' });
  taskMigration.mockReset().mockResolvedValue(complete);
  listDevices.mockReset().mockResolvedValue({ devices: [{ deviceId: 'B', isSelf: true }] });
  setDataOwnerGeneration('owner');
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      deviceLink: {
        getState,
        taskMigration,
        listDevices,
        onStatusChanged: (listener: Listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      },
    },
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it.each(['stopped', 'connecting'] as const)(
  'does not query task-copy while the relay is %s',
  async (linkStatus) => {
    getState.mockResolvedValue({ linkStatus });
    const { result } = renderHook(() => useTaskMigrationStatus(session));
    await advance(30_000);
    expect(taskMigration).not.toHaveBeenCalled();
    expect(result.current.status).toBeNull();

    await push('online');
    expect(taskMigration).toHaveBeenCalledExactlyOnceWith(null, {
      action: 'status',
      sessionId: 'task',
    });
    expect(result.current.status).toEqual(complete);
    await advance();
    expect(taskMigration).toHaveBeenCalledTimes(2);
  },
);

it.each([
  { pushed: 'online', snapshot: 'stopped', calls: 2 },
  { pushed: 'stopped', snapshot: 'online', calls: 0 },
] as const)(
  'keeps a $pushed push authoritative over a late $snapshot snapshot',
  async ({ pushed, snapshot, calls }) => {
    const initial = deferred<{ linkStatus: LinkStatus }>();
    getState.mockReturnValue(initial.promise);
    renderHook(() => useTaskMigrationStatus(session));
    await push(pushed);
    await act(async () => {
      initial.resolve({ linkStatus: snapshot });
    });
    await advance();
    expect(taskMigration).toHaveBeenCalledTimes(calls);
  },
);

it('resumes after reconnect without waiting for an obsolete request or accepting its result', async () => {
  const old = deferred<TaskMigrationView>();
  taskMigration.mockReturnValueOnce(old.promise);
  const { result, unmount } = renderHook(() => useTaskMigrationStatus(session));
  await advance(0);
  expect(taskMigration).toHaveBeenCalledTimes(1);
  await push('connecting');
  await advance(30_000);
  expect(taskMigration).toHaveBeenCalledTimes(1);
  await push('online');
  expect(taskMigration).toHaveBeenCalledTimes(2);
  expect(result.current.status).toEqual(complete);
  await act(async () => {
    old.resolve({ ...complete, stage: 'preparing' });
  });
  await push('online');
  expect(result.current.status).toEqual(complete);
  await advance();
  expect(taskMigration).toHaveBeenCalledTimes(3);
  unmount();
  await push('online');
  await advance(30_000);
  expect(taskMigration).toHaveBeenCalledTimes(3);
  expect(listeners.size).toBe(0);
});

it('retries a failed connection snapshot and preserves recovery from a transient query error', async () => {
  getState.mockRejectedValueOnce(new Error('snapshot unavailable'));
  taskMigration.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] MIGRATION_FAILED'));
  const { result } = renderHook(() => useTaskMigrationStatus(session));
  await advance(0);
  expect(taskMigration).not.toHaveBeenCalled();
  await advance();
  expect(taskMigration).toHaveBeenCalledTimes(1);
  expect(result.current.status).toBeNull();
  await advance();
  expect(result.current.status).toEqual(complete);
});

it('pauses only the disconnected remote task while another target keeps polling', async () => {
  const remote = (id: string, connection: 'connected' | 'disconnected'): Session => ({
    ...session,
    id,
    deviceLinkDeviceId: id,
    deviceLinkConnectionStatus: connection,
  });
  const first = renderHook(({ task }) => useTaskMigrationStatus(task), {
    initialProps: { task: remote('A', 'connected') },
  });
  const second = renderHook(() => useTaskMigrationStatus(remote('B', 'connected')));
  await advance(0);
  first.rerender({ task: remote('A', 'disconnected') });
  expect(first.result.current.status).toEqual(complete);
  taskMigration.mockClear();
  await advance();
  expect(taskMigration).toHaveBeenCalledExactlyOnceWith('B', { action: 'status', sessionId: 'B' });
  expect(second.result.current.status).toEqual(complete);
  first.rerender({ task: remote('A', 'connected') });
  await advance(0);
  expect(taskMigration).toHaveBeenLastCalledWith('A', { action: 'status', sessionId: 'A' });
  expect(first.result.current.status).toEqual(complete);
});

it.each([
  { remoteHostId: 'ssh-host' },
  { deviceLinkDeviceId: sharedTaskHostPeer('shared-task', 'host') },
])('keeps unsupported tasks out of the observer: %j', async (fields) => {
  renderHook(() => useTaskMigrationStatus({ ...session, ...fields }));
  await advance(30_000);
  expect(taskMigration).not.toHaveBeenCalled();
  expect(getState).not.toHaveBeenCalled();
  expect(listeners.size).toBe(0);
});

it('does not let a previous task response overwrite the newly selected task', async () => {
  const old = deferred<TaskMigrationView>();
  taskMigration.mockReturnValueOnce(old.promise);
  const { result, rerender } = renderHook(({ task }) => useTaskMigrationStatus(task), {
    initialProps: { task: session },
  });
  await advance(0);
  rerender({ task: { ...session, id: 'next' } });
  await advance(0);
  await act(async () => {
    old.resolve({ ...complete, stage: 'preparing' });
  });
  expect(result.current.status).toEqual(complete);
  taskMigration.mockClear();
  await advance();
  expect(taskMigration).toHaveBeenCalledExactlyOnceWith(null, {
    action: 'status',
    sessionId: 'next',
  });
  taskMigration.mockReturnValue(new Promise(() => {}));
  rerender({ task: { ...session, id: 'another' } });
  expect(result.current.status).toBeNull();
});

it('does not dispatch a queued poll after the data owner changes', async () => {
  renderHook(() => useTaskMigrationStatus(session));
  await advance(0);
  setDataOwnerGeneration('different-owner');
  await advance(30_000);
  expect(taskMigration).toHaveBeenCalledTimes(1);
});

it('polls quickly while a move is under way and reads again when the pushed state changes', async () => {
  taskMigration.mockResolvedValue(move({ stage: 'transferring', running: true }));
  const { rerender } = renderHook(({ task }) => useTaskMigrationStatus(task), {
    initialProps: { task: session },
  });
  await advance(0);
  await advance(2_000);
  expect(taskMigration).toHaveBeenCalledTimes(2);
  taskMigration.mockResolvedValue(move({ stage: 'complete' }));
  rerender({
    task: { ...session, taskMove: { state: 'moved', deviceId: 'B', sessionId: 'moved-task' } },
  });
  await advance(0);
  expect(taskMigration).toHaveBeenCalledTimes(3);
});

it.each(['movedBindings', 'pausedBindings'] as const)(
  'polls through recovered finalization and stops when %s marks it complete, even if empty',
  async (bindingField) => {
    const finalizing = move({ stage: 'complete', running: false });
    const finished = { ...finalizing, [bindingField]: [] };
    taskMigration.mockResolvedValueOnce(finalizing).mockResolvedValue(finished);
    const { result } = renderHook(() => useTaskMigrationStatus(session));
    await advance(0);
    expect(result.current.status).toEqual(finalizing);
    await advance(2_000);
    expect(taskMigration).toHaveBeenCalledTimes(1);
    await advance(8_000);
    expect(result.current.status).toEqual(finished);
    expect(taskMigration).toHaveBeenCalledTimes(2);

    await advance(30_000);
    expect(taskMigration).toHaveBeenCalledTimes(2);
    await push('connecting');
    await push('online');
    expect(taskMigration).toHaveBeenCalledTimes(3);
  },
);

it.each<[string, Partial<Session>, TaskMigrationView | null, ReturnType<typeof taskMoveBannerKind>]>([
  ['a plain copy record', {}, complete, null],
  ['nothing', {}, null, null],
  ['a pushed fence before details', { taskMove: { state: 'moving', deviceId: 'B', sessionId: 'x' } }, null, 'moving'],
  ['a pushed move', { taskMove: { state: 'moved', deviceId: 'B', sessionId: 'x' } }, null, 'moved'],
  ['a waiting move', {}, move({ stage: 'preparing', waitingForTurn: true }), 'waiting'],
  ['a running move', {}, move({ stage: 'transferring', running: true }), 'moving'],
  ['an unconfirmed move', {}, move({ stage: 'transferring', confirming: true }), 'confirming'],
  ['a refused move', {}, move({ stage: 'transferring', error: 'MIGRATION_PEER_REJECTED' }), 'interrupted'],
  ['a full destination', {}, move({ stage: 'transferring', error: 'MIGRATION_NO_SPACE' }), 'interrupted'],
  ['a lost receipt', {}, move({ stage: 'transferring', error: 'MIGRATION_OUTCOME_UNKNOWN' }), 'confirming'],
  ['an interrupted move', {}, move({ stage: 'preparing' }), 'interrupted'],
  ['a completed move', {}, move({ stage: 'complete' }), 'moved'],
  ['a failed move', {}, move({ stage: 'cancelled', error: 'MIGRATION_NO_SPACE' }), 'failed'],
  ['a move the user cancelled', {}, move({ stage: 'cancelled' }), null],
])('shows the banner for %s', (_label, fields, status, kind) => {
  expect(taskMoveBannerKind({ ...session, ...fields }, status)).toBe(kind);
});

const mountBanner = (task: Session = session) =>
  render(
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route path="/" element={<TaskMoveBanner session={task} />} />
        <Route path="/cc-agent/:id" element={<p>opened moved task</p>} />
      </Routes>
    </MemoryRouter>,
  );

it('shows a move started from the task menu at once, not at the next idle poll', async () => {
  mountBanner();
  await advance(0);
  expect(screen.queryByRole('status')).toBeNull();
  taskMigration.mockResolvedValue(move({ stage: 'preparing', waitingForTurn: true }));
  await act(() => requestTaskMove({}, { action: 'start', sessionId: 'other', targetDeviceId: 'B' }));
  await advance(0);
  expect(screen.queryByRole('status')).toBeNull();
  await act(() => requestTaskMove({}, { action: 'start', sessionId: 'task', targetDeviceId: 'B' }));
  await advance(0);
  expect(screen.getByRole('status').textContent).toContain('taskMove.banner.waiting(Studio)');
});

it.each([
  ['queue', 'taskMove.banner.waitingQueue(Studio)'],
  ['directory', 'taskMove.banner.waitingDirectory(Studio)'],
] as const)('says what a waiting move is waiting for: %s', async (waitingFor, text) => {
  taskMigration.mockResolvedValue(move({ stage: 'preparing', waitingForTurn: true, waitingFor }));
  mountBanner();
  await advance(0);
  expect(screen.getByRole('status').textContent).toContain(text);
});

it('does not ask the user to act on a dropped connection it is already handling', async () => {
  taskMigration.mockResolvedValue(
    move({ stage: 'transferring', confirming: true, error: 'MIGRATION_TIMEOUT' }),
  );
  mountBanner();
  await advance(0);
  expect(screen.getByRole('alert').textContent).toContain('taskMove.banner.confirming(Studio)');
  expect(screen.getByRole('alert').textContent).not.toContain('taskMigration.errors');
});

it('lets the user keep a waiting task here', async () => {
  taskMigration.mockResolvedValue(move({ stage: 'preparing', waitingForTurn: true }));
  mountBanner();
  await advance(0);
  expect(screen.getByRole('status').textContent).toContain('taskMove.banner.waiting(Studio)');
  taskMigration.mockResolvedValue(move({ stage: 'cancelled', error: 'MIGRATION_KEPT_HERE' }));
  fireEvent.click(screen.getByRole('button', { name: 'taskMove.banner.keepHere' }));
  await advance(0);
  expect(taskMigration).toHaveBeenCalledWith(null, { action: 'cancel', sessionId: 'task' });
  expect(screen.getByRole('alert').textContent).toContain(
    'taskMigration.errors.MIGRATION_KEPT_HERE',
  );
  expect(screen.queryByRole('button', { name: 'taskMove.banner.retry' })).toBeNull();
});

it('shows why a move stopped after the turn and lets the user retry or keep it here', async () => {
  taskMigration.mockResolvedValue(move({ stage: 'preparing', waitingForTurn: true }));
  mountBanner();
  await advance(0);
  taskMigration.mockResolvedValue(move({ stage: 'preparing', error: 'MIGRATION_HOST_NOT_READY' }));
  await advance(2_000);
  const banner = screen.getByRole('status');
  expect(banner.textContent).toContain('taskMove.banner.interrupted(Studio)');
  expect(banner.textContent).toContain('taskMigration.errors.MIGRATION_HOST_NOT_READY');
  expect(screen.getByRole('button', { name: 'taskMove.banner.keepHere' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'taskMove.banner.retry' }));
  await advance(0);
  expect(taskMigration).toHaveBeenCalledWith(null, { action: 'retry', sessionId: 'task' });
});

it('shows progress while moving and offers cancel only while it can still stop', async () => {
  taskMigration.mockResolvedValue(
    move({
      stage: 'transferring',
      running: true,
      cancellable: true,
      progress: { phase: 'sending', sentBytes: 50, totalBytes: 200, bytesPerSecond: 10 },
    }),
  );
  mountBanner();
  await advance(0);
  expect(screen.getByRole('status').textContent).toContain(
    'taskMove.banner.movingProgress(Studio|25)',
  );
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('25');
  fireEvent.click(screen.getByRole('button', { name: 'taskMove.banner.cancel' }));
  await advance(0);
  expect(taskMigration).toHaveBeenCalledWith(null, { action: 'cancel', sessionId: 'task' });
});

it('points a moved task to where it continues, with what went along and what was paused here', async () => {
  taskMigration.mockResolvedValue(
    move({
      stage: 'complete',
      movedBindings: [
        { kind: 'schedule', name: 'Nightly', moves: true },
        { kind: 'goal', moves: true },
      ],
      pausedBindings: [
        { kind: 'schedule', name: 'Hook', reason: 'webhook' },
        { kind: 'schedule', name: 'Group report' },
        { kind: 'schedule', name: 'Daily', reason: 'failed' },
        { kind: 'share' },
        { kind: 'share' },
      ],
    }),
  );
  mountBanner({ ...session, taskMove: { state: 'moved', deviceId: 'B', deviceName: 'Studio', sessionId: 'moved-task' } });
  await advance(0);
  const banner = screen.getByRole('status');
  expect(banner.textContent).toContain('taskMove.banner.moved(Studio)');
  expect(banner.textContent).toContain(
    'taskMove.banner.movedBindings(Studio|taskMove.bindings.scheduleNamed(Nightly)taskMove.banner.listSeparatortaskMove.bindings.goal)',
  );
  expect(banner.textContent).toContain(
    'taskMove.banner.pausedBindings(Studio|taskMove.bindings.withReason(taskMove.bindings.scheduleNamed(Hook)|taskMove.bindingReasons.webhook)taskMove.banner.listSeparatortaskMove.bindings.scheduleNamed(Group report)taskMove.banner.listSeparatortaskMove.bindings.withReason(taskMove.bindings.scheduleNamed(Daily)|taskMove.bindingReasons.failed)taskMove.banner.listSeparatortaskMove.bindings.share)',
  );
  fireEvent.click(screen.getByRole('button', { name: 'taskMove.banner.open(Studio)' }));
  await advance(0);
  expect(screen.getByText('opened moved task')).toBeTruthy();
});

it('offers to try a failed move again on the same computer, or to dismiss it for good', async () => {
  taskMigration.mockResolvedValue(move({ stage: 'cancelled', error: 'MIGRATION_NO_SPACE' }));
  mountBanner();
  await advance(0);
  expect(screen.getByRole('alert').textContent).toContain(
    'taskMove.banner.failed(Studio|taskMigration.errors.MIGRATION_NO_SPACE)',
  );
  fireEvent.click(screen.getByRole('button', { name: 'taskMove.banner.retry' }));
  expect(screen.getByRole('dialog', { name: 'move dialog B' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'close dialog' }));
  fireEvent.click(screen.getByRole('button', { name: 'taskMove.banner.dismiss' }));
  expect(screen.queryByRole('alert')).toBeNull();
  cleanup();
  mountBanner();
  await advance(0);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('asks the target again, or keeps the task here, when a move could not be confirmed', async () => {
  taskMigration.mockResolvedValue(
    move({ stage: 'transferring', confirming: true, error: 'MIGRATION_TARGET_UNREACHABLE' }),
  );
  mountBanner();
  await advance(0);
  const banner = screen.getByRole('alert');
  expect(banner.textContent).toContain('taskMove.banner.confirming(Studio)');
  expect(banner.textContent).toContain('taskMigration.errors.MIGRATION_TARGET_UNREACHABLE');
  fireEvent.click(screen.getByRole('button', { name: 'taskMove.banner.retry' }));
  await advance(0);
  expect(taskMigration).toHaveBeenCalledWith(null, { action: 'retry', sessionId: 'task' });
  fireEvent.click(screen.getByRole('button', { name: 'taskMove.banner.keepHere' }));
  await advance(0);
  expect(taskMigration).toHaveBeenCalledWith(null, { action: 'cancel', sessionId: 'task' });
});
