// @vitest-environment jsdom

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  local: new Map<string, { isRunning: boolean; turnStartedAt: number; pendingRequestKeys: string[] }>(),
  remotePhase: null as string | null,
  failedRuns: [] as string[],
  successRuns: [] as string[],
  attention: new Map<string, string>(),
  workers: [] as {
    sessionId: string;
    executionDevice?: { deviceId: string; remoteSessionId: string };
  }[],
  remoteQuestionLeads: new Set<string>(),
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
  listRetainedWorkerProjections: () => [['task', { workers: mocks.workers }]],
}));
vi.mock('@/features/cc-agent/lib/orcaLeadWorkerAttention', () => ({
  getRemoteOrcaQuestionLeadRows: () => mocks.remoteQuestionLeads,
}));
vi.mock('../sessionAttentionStore', () => ({
  subscribeSessionAttention: subscribe,
  getSessionAttentionKinds: () => mocks.attention,
}));
vi.mock('../sessionsStore', () => ({
  sessionsStore: {
    subscribePatches: (listener: (id: string, patch: object) => void) => {
      mocks.patchListeners.add(listener);
      return () => mocks.patchListeners.delete(listener);
    },
  },
}));

import { sessionRowKey } from '@/features/cc-agent/sidebar/sessionRowKey';
import { useSessionRowHighlight } from '@/features/cc-agent/sidebar/useSessionRowHighlight';
import {
  forgetReminderSeen,
  markReminderSeen,
  useRemindersSeen,
  useSessionReminderTone,
} from '../sessionReminderSeen';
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

function setLocalActivity(turnStartedAt: number, pendingRequestKeys: string[]): void {
  act(() => {
    mocks.local.set('task', { isRunning: true, turnStartedAt, pendingRequestKeys });
    for (const listener of mocks.listeners) listener();
  });
}

function Probe({ kind, focusedPane }: { kind: string; focusedPane: boolean }) {
  return <output>{useSessionReminderTone(task, kind, focusedPane) ?? 'none'}</output>;
}

function RowProbe({ kind }: { kind: 'awaiting' | 'error' }) {
  const props = useSessionRowHighlight('task', kind, false, [task]);
  return <output>{props['data-session-reminder'] ?? 'none'}</output>;
}

function SeenProbe({ kind, sessions }: { kind: string; sessions: { id: string }[] }) {
  return <output>{String(useRemindersSeen(sessions, kind))}</output>;
}

beforeEach(() => {
  windowFocused = true;
  vi.spyOn(document, 'hasFocus').mockImplementation(() => windowFocused);
  localStorage.clear();
  mocks.local.clear();
  mocks.remotePhase = null;
  mocks.failedRuns = [];
  mocks.successRuns = [];
  mocks.attention.clear();
  mocks.workers = [];
  mocks.remoteQuestionLeads.clear();
  setStrongReminderEnabled(true);
});

afterEach(() => {
  cleanup();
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
    act(() => noteSessionCompletedAway('task'));
    expect(view.container.textContent).toBe('done');
    setWindowFocused(true);
    expect(view.container.textContent).toBe('none');
    setWindowFocused(false);
    expect(view.container.textContent).toBe('none');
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
      mocks.workers = [{ sessionId: 'worker' }];
      mocks.local.set('worker', { isRunning: true, turnStartedAt: 1, pendingRequestKeys: ['ask:9'] });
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
    mocks.workers = [{ sessionId: 'worker' }, { sessionId: 'busy' }];
    mocks.attention.set('worker', 'error');
    act(() => markReminderSeen(task, 'error'));
    const view = render(<RowProbe kind="error" />);
    act(() => {
      mocks.local.set('busy', { isRunning: true, turnStartedAt: 5, pendingRequestKeys: [] });
      notify();
    });
    expect(view.container.textContent).toBe('none');
    act(() => {
      mocks.attention.delete('worker');
      notify();
    });
    expect(view.container.textContent).toBe('none');
    act(() => {
      mocks.attention.set('worker', 'error');
      notify();
    });
    expect(view.container.textContent).toBe('flash');
  });

  it('reminds a lead again when a worker on another device asks a second question', () => {
    mocks.workers = [
      { sessionId: 'worker', executionDevice: { deviceId: 'device', remoteSessionId: 'chat' } },
    ];
    mocks.remotePhase = 'needs-interaction';
    act(() => markReminderSeen(task, 'awaiting'));
    const view = render(<RowProbe kind="awaiting" />);
    act(() => {
      mocks.remotePhase = 'running';
      notify();
    });
    expect(view.container.textContent).toBe('none');
    act(() => {
      mocks.remotePhase = 'needs-interaction';
      notify();
    });
    expect(view.container.textContent).toBe('flash');
  });

  it('reminds a remote lead again when its worker asks a second question', () => {
    const row = sessionRowKey(remoteTask);
    mocks.remoteQuestionLeads.add(row);
    act(() => markReminderSeen(remoteTask, 'awaiting'));
    const view = render(<SeenProbe kind="awaiting" sessions={[remoteTask]} />);
    act(() => {
      mocks.remoteQuestionLeads.delete(row);
      notify();
    });
    expect(view.container.textContent).toBe('true');
    act(() => {
      mocks.remoteQuestionLeads.add(row);
      notify();
    });
    expect(view.container.textContent).toBe('false');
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

  it('keeps a group reminding until every failed task was viewed', () => {
    const view = render(<SeenProbe kind="error" sessions={[task, { id: 'other' }]} />);
    act(() => markReminderSeen(task, 'error'));
    expect(view.container.textContent).toBe('false');
    act(() => markReminderSeen({ id: 'other' }, 'error'));
    expect(view.container.textContent).toBe('true');
  });
});
