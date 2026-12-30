// @vitest-environment jsdom

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  local: new Map<string, { isRunning: boolean; turnStartedAt: number; pendingRequestKeys: string[] }>(),
  remotePhase: null as string | null,
  listeners: new Set<() => void>(),
}));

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

function SeenProbe({ kind, sessions }: { kind: string; sessions: { id: string }[] }) {
  return <output>{String(useRemindersSeen(sessions, kind))}</output>;
}

beforeEach(() => {
  windowFocused = true;
  vi.spyOn(document, 'hasFocus').mockImplementation(() => windowFocused);
  localStorage.clear();
  mocks.local.clear();
  mocks.remotePhase = null;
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
