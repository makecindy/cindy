// @vitest-environment jsdom

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  local: new Map<string, { isRunning: boolean; turnStartedAt: number; pendingRequestKeys: string[] }>(),
  remotePhase: null as string | null,
  openedDevice: undefined as string | undefined,
  failedRuns: [] as string[],
  successRuns: [] as string[],
  workerSignals: [] as string[],
  projectionListeners: new Set<() => void>(),
  listeners: new Set<() => void>(),
  patchListeners: new Set<(id: string, patch: object) => void>(),
}));

function notify() {
  for (const listener of mocks.listeners) listener();
}

function subscribe(listener: () => void) {
  mocks.listeners.add(listener);
  return () => mocks.listeners.delete(listener);
}

vi.mock('../makerChatStore', () => ({
  makerChatStore: { subscribeAll: subscribe, getRunningSnapshot: () => mocks.local },
}));
vi.mock('@/features/device-link/remoteSessionActivityStore', () => ({
  subscribeRemoteSessionActivity: subscribe,
  getRemoteSessionActivity: () => (mocks.remotePhase ? { phase: mocks.remotePhase } : undefined),
}));

vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  useStickyRemoteSessionDeviceId: (id?: string) => (id ? mocks.openedDevice : undefined),
  remoteProjectsStore: {
    subscribe,
    subscribePatches: () => () => {},
    getSessionScheduleInfo: () => undefined,
  },
}));
vi.mock('@/features/cc-agent/hooks/useAutomationScheduleSessionIndex', () => ({
  subscribePublishedAutomationScheduleSessionIndex: subscribe,
  getPublishedAutomationScheduleSessionIndex: () =>
    new Map([['task', { unreadRunIds: mocks.successRuns, unreadFailedRunIds: mocks.failedRuns }]]),
}));
vi.mock('@/features/cc-agent/hooks/workerProjectionStore', () => ({
  subscribeAllWorkerProjections: (listener: () => void) => {
    mocks.projectionListeners.add(listener);
    return () => mocks.projectionListeners.delete(listener);
  },
}));
vi.mock('@/features/cc-agent/lib/orcaLeadWorkerAttention', () => ({
  listOrcaLeadWorkerSignals: () => mocks.workerSignals,
}));
vi.mock('../sessionAttentionStore', () => ({
  subscribeSessionAttention: subscribe,
}));
vi.mock('../sessionsStore', () => ({
  sessionsStore: {
    subscribe,
    subscribePatches: (listener: (id: string, patch: object) => void) => {
      mocks.patchListeners.add(listener);
      return () => mocks.patchListeners.delete(listener);
    },
  },
}));

import { useSessionRowHighlight } from '@/features/cc-agent/sidebar/useSessionRowHighlight';
import {
  forgetReminderSeen,
  markReminderSeen,
  useReminderViewed,
  useRemindersSeen,
  useSessionReminderTone,
} from '../sessionReminderSeen';
import { REMINDER_VIEWING_STORAGE_KEY } from '../reminderViewing';
import {
  STRONG_REMINDER_STORAGE_KEY,
  noteSessionCompletedAway,
  setStrongReminderEnabled,
} from '../strongReminder';

const task = { id: 'task' };
const remoteTask = { id: 'task', deviceLinkDeviceId: 'device' };
let windowFocused = true;

function setWindowFocused(next: boolean): void {
  windowFocused = next;
  act(() => {
    window.dispatchEvent(new Event(next ? 'focus' : 'blur'));
  });
}

function viewInOtherWindow(
  session: { id: string; deviceLinkDeviceId?: string } | null,
  kind: string | null = null,
  windowId = 'detached',
): void {
  act(() => {
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: REMINDER_VIEWING_STORAGE_KEY,
        newValue: JSON.stringify({ windowId, session, kind }),
      }),
    );
  });
}

function setLocalActivity(turnStartedAt: number, pendingRequestKeys: string[]): void {
  act(() => {
    mocks.local.set('task', { isRunning: true, turnStartedAt, pendingRequestKeys });
    for (const listener of mocks.listeners) listener();
  });
}

function Probe({
  session = task,
  kind,
  focusedPane,
}: {
  session?: { id: string; deviceLinkDeviceId?: string };
  kind: string;
  focusedPane: boolean;
}) {
  return <output>{useSessionReminderTone(session, kind, focusedPane) ?? 'none'}</output>;
}

function RowProbe({ kind }: { kind: 'awaiting' | 'error' }) {
  const props = useSessionRowHighlight('task', kind, false, [task]);
  return <output>{props['data-session-reminder'] ?? 'none'}</output>;
}

function SeenProbe({ kind, sessions }: { kind: string; sessions: { id: string }[] }) {
  return <output>{String(useRemindersSeen(sessions, kind))}</output>;
}

function ActiveRowProbe({ session }: { session: { id: string; deviceLinkDeviceId?: string } }) {
  useReminderViewed(session, 'error', true);
  return null;
}

beforeEach(() => {
  windowFocused = true;
  vi.spyOn(document, 'hasFocus').mockImplementation(() => windowFocused);
  localStorage.clear();
  mocks.local.clear();
  mocks.remotePhase = null;
  mocks.openedDevice = undefined;
  mocks.failedRuns = [];
  mocks.successRuns = [];
  mocks.workerSignals = [];
  setStrongReminderEnabled(true);
});

afterEach(() => {
  cleanup();
  viewInOtherWindow(null);
  for (const session of [task, remoteTask, { id: 'other' }]) forgetReminderSeen(session);
  setStrongReminderEnabled(false);
  vi.restoreAllMocks();
});

describe('useSessionReminderTone', () => {
  it('outlines an unfocused pane until it is viewed', () => {
    const view = render(<Probe kind="running" focusedPane={false} />);
    expect(view.container.textContent).toBe('none');
    view.rerender(<Probe kind="awaiting" focusedPane={false} />);
    expect(view.container.textContent).toBe('awaiting');
    view.rerender(<Probe kind="awaiting" focusedPane />);
    expect(view.container.textContent).toBe('none');
    view.rerender(<Probe kind="awaiting" focusedPane={false} />);
    expect(view.container.textContent).toBe('none');
  });

  it('reminds again when a new question follows another run', () => {
    const view = render(<Probe kind="awaiting" focusedPane />);
    view.rerender(<Probe kind="running" focusedPane={false} />);
    view.rerender(<Probe kind="awaiting" focusedPane={false} />);
    expect(view.container.textContent).toBe('awaiting');
  });

  it('outlines the open task when it completes in a background window', () => {
    const view = render(<Probe kind="time" focusedPane />);
    setWindowFocused(false);
    act(() => noteSessionCompletedAway(task));
    expect(view.container.textContent).toBe('done');
    setWindowFocused(true);
    expect(view.container.textContent).toBe('none');
    setWindowFocused(false);
    expect(view.container.textContent).toBe('none');
  });

  it('dismisses a reminder viewed in another window with the status shown here', () => {
    setWindowFocused(false);
    const view = render(<Probe kind="error" focusedPane={false} />);
    expect(view.container.textContent).toBe('error');
    viewInOtherWindow(remoteTask, 'time');
    expect(view.container.textContent).toBe('error');
    viewInOtherWindow(task, 'time');
    expect(view.container.textContent).toBe('none');
    viewInOtherWindow(null);
    expect(view.container.textContent).toBe('none');
    setLocalActivity(2, []);
    expect(view.container.textContent).toBe('error');
  });

  it('dismisses a completion and an unmounted reminder viewed in another window', () => {
    setWindowFocused(false);
    act(() => noteSessionCompletedAway(task));
    viewInOtherWindow(task, 'awaiting');
    viewInOtherWindow(null, null, 'closed-earlier');
    viewInOtherWindow(null);
    const done = render(<Probe kind="time" focusedPane />);
    expect(done.container.textContent).toBe('none');
    const awaiting = render(<Probe kind="awaiting" focusedPane={false} />);
    expect(awaiting.container.textContent).toBe('none');
  });

  it('follows new requests while another window is viewing and reminds only for later ones', () => {
    setWindowFocused(false);
    setLocalActivity(1, ['plugin:1']);
    viewInOtherWindow(task, 'awaiting');
    setLocalActivity(1, ['plugin:2']);
    viewInOtherWindow(null);
    const view = render(<Probe kind="awaiting" focusedPane={false} />);
    expect(view.container.textContent).toBe('none');
    setLocalActivity(1, ['plugin:3']);
    expect(view.container.textContent).toBe('awaiting');
  });

  it('reminds when a run that another window saw starting fails after it left', () => {
    setWindowFocused(false);
    viewInOtherWindow(task, 'error');
    setLocalActivity(2, []);
    viewInOtherWindow(task, 'running');
    viewInOtherWindow(null);
    const view = render(<Probe kind="error" focusedPane={false} />);
    expect(view.container.textContent).toBe('error');
  });

  it('announces the viewed task only while this window has focus', () => {
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const announced = () =>
      write.mock.calls
        .filter(([key]) => key === REMINDER_VIEWING_STORAGE_KEY)
        .map(([, value]) => JSON.parse(value).session?.id ?? null);
    render(<Probe kind="error" focusedPane />);
    setWindowFocused(false);
    expect(announced()).toEqual(['task', null]);
    expect(localStorage.getItem(REMINDER_VIEWING_STORAGE_KEY)).toBeNull();
  });

  it('keeps a background completion on the device where it happened', () => {
    mocks.openedDevice = 'device';
    setWindowFocused(false);
    act(() => noteSessionCompletedAway(task));
    const remote = render(<Probe session={remoteTask} kind="time" focusedPane />);
    expect(remote.container.textContent).toBe('none');
    setWindowFocused(true);
    remote.unmount();
    mocks.openedDevice = undefined;
    setWindowFocused(false);
    const local = render(<Probe kind="time" focusedPane />);
    expect(local.container.textContent).toBe('done');
  });

  it('stays silent and drops pending reminders when turned off', () => {
    const view = render(<Probe kind="error" focusedPane={false} />);
    expect(view.container.textContent).toBe('error');
    act(() => setStrongReminderEnabled(false));
    expect(view.container.textContent).toBe('none');
    expect(localStorage.getItem(STRONG_REMINDER_STORAGE_KEY)).toBe('false');
  });

  it('keeps a viewed reminder dismissed after the pane is mounted again', () => {
    setLocalActivity(1, ['ask:1']);
    const first = render(<Probe kind="awaiting" focusedPane />);
    first.unmount();
    const second = render(<Probe kind="awaiting" focusedPane={false} />);
    expect(second.container.textContent).toBe('none');
  });

  it('reminds again for a new question asked while the pane was unmounted', () => {
    setLocalActivity(1, ['ask:1']);
    const first = render(<Probe kind="awaiting" focusedPane />);
    first.unmount();
    setLocalActivity(1, ['ask:2']);
    const second = render(<Probe kind="awaiting" focusedPane={false} />);
    expect(second.container.textContent).toBe('awaiting');
  });
});

describe('useRemindersSeen', () => {
  it('shares a viewed error with other surfaces until the task runs again', () => {
    const view = render(<SeenProbe kind="error" sessions={[task]} />);
    act(() => markReminderSeen(task, 'error'));
    expect(view.container.textContent).toBe('true');
    setLocalActivity(2, []);
    expect(view.container.textContent).toBe('false');
    expect(mocks.listeners.size).toBe(0);
  });

  it.each([
    ['a new question from a worker', () => {
      mocks.workerSignals = ['worker:ask:9'];
      notify();
    }],
    ['another scheduled run that failed before starting', () => {
      mocks.failedRuns = ['run-2'];
      notify();
    }],
    ['another scheduled run that finished', () => {
      mocks.successRuns = ['run-2'];
      notify();
    }],
    ['a plugin page that runs again', () => {
      for (const listener of mocks.patchListeners) listener('task', { pluginPageActivityPhase: 'running' });
    }],
  ])('flashes the row again for %s', (_name, happen) => {
    mocks.failedRuns = ['run-1'];
    act(() => markReminderSeen(task, 'error'));
    const view = render(<RowProbe kind="error" />);
    expect(view.container.textContent).toBe('none');
    act(() => {
      mocks.failedRuns = [];
      notify();
    });
    expect(view.container.textContent).toBe('none');
    act(happen);
    expect(view.container.textContent).toBe('flash');
  });

  it('reminds a lead again when a viewed worker failure is retried and fails again', () => {
    mocks.workerSignals = ['worker:error', 'other:question'];
    act(() => markReminderSeen(task, 'error'));
    const view = render(<RowProbe kind="error" />);
    act(() => {
      mocks.workerSignals = ['other:question'];
      notify();
    });
    expect(view.container.textContent).toBe('none');
    act(() => {
      mocks.workerSignals = ['worker:error', 'other:question'];
      notify();
    });
    expect(view.container.textContent).toBe('flash');
  });

  it('reminds a lead again when another worker asks before the first question is answered', () => {
    mocks.workerSignals = ['worker-a:question'];
    act(() => markReminderSeen(remoteTask, 'awaiting'));
    const view = render(<SeenProbe kind="awaiting" sessions={[remoteTask]} />);
    act(() => {
      mocks.workerSignals = ['worker-a:question', 'worker-b:question'];
      for (const listener of mocks.projectionListeners) listener();
    });
    expect(view.container.textContent).toBe('false');
    expect(mocks.projectionListeners.size).toBe(0);
  });

  it('flashes again for the next queued request but not when one of two requests is answered', () => {
    setLocalActivity(1, ['ask:1', 'plugin:1']);
    act(() => markReminderSeen(task, 'awaiting'));
    const view = render(<RowProbe kind="awaiting" />);
    setLocalActivity(1, ['plugin:1']);
    expect(view.container.textContent).toBe('none');
    setLocalActivity(1, ['plugin:2']);
    expect(view.container.textContent).toBe('flash');
  });

  it('separates remote tasks and drops them when the remote task runs again', () => {
    const local = render(<SeenProbe kind="error" sessions={[task]} />);
    const remote = render(<SeenProbe kind="error" sessions={[remoteTask]} />);
    act(() => markReminderSeen(remoteTask, 'error'));
    expect([local.container.textContent, remote.container.textContent]).toEqual(['false', 'true']);
    act(() => {
      mocks.remotePhase = 'running';
      for (const listener of mocks.listeners) listener();
    });
    expect(remote.container.textContent).toBe('false');
  });

  it('records only the copy on the opened device when two rows share a task id', () => {
    mocks.openedDevice = 'device';
    render(<><ActiveRowProbe session={task} /><ActiveRowProbe session={remoteTask} /></>);
    const local = render(<SeenProbe kind="error" sessions={[task]} />);
    const remote = render(<SeenProbe kind="error" sessions={[remoteTask]} />);
    expect([local.container.textContent, remote.container.textContent]).toEqual(['false', 'true']);
  });

  it('reminds again when a remote task viewed mid-run starts its next turn', () => {
    mocks.remotePhase = 'running';
    act(() => markReminderSeen(remoteTask, 'awaiting'));
    const view = render(<SeenProbe kind="awaiting" sessions={[remoteTask]} />);
    act(() => {
      mocks.remotePhase = 'completed';
      notify();
    });
    expect(view.container.textContent).toBe('true');
    act(() => {
      mocks.remotePhase = 'running';
      notify();
    });
    expect(view.container.textContent).toBe('false');
  });

  it('keeps a group reminding until every failed task was viewed', () => {
    const view = render(<SeenProbe kind="error" sessions={[task, { id: 'other' }]} />);
    act(() => markReminderSeen(task, 'error'));
    expect(view.container.textContent).toBe('false');
    act(() => markReminderSeen({ id: 'other' }, 'error'));
    expect(view.container.textContent).toBe('true');
  });
});
