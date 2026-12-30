// @vitest-environment jsdom

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  STRONG_REMINDER_FLASH_MS,
  STRONG_REMINDER_STORAGE_KEY,
  noteSessionCompletedAway,
  observeReminderFlash,
  setStrongReminderEnabled,
  useSessionReminderTone,
} from '../strongReminder';

let windowFocused = true;

function setWindowFocused(next: boolean): void {
  windowFocused = next;
  act(() => {
    window.dispatchEvent(new Event(next ? 'focus' : 'blur'));
  });
}

function Probe({ kind, focusedPane }: { kind: string; focusedPane: boolean }) {
  return <output>{useSessionReminderTone('task', kind, focusedPane) ?? 'none'}</output>;
}

beforeEach(() => {
  windowFocused = true;
  vi.spyOn(document, 'hasFocus').mockImplementation(() => windowFocused);
  localStorage.clear();
  setStrongReminderEnabled(true);
});

afterEach(() => {
  cleanup();
  setStrongReminderEnabled(false);
  vi.restoreAllMocks();
});

describe('observeReminderFlash', () => {
  it('does not flash a state that already existed when it is first seen', () => {
    expect(observeReminderFlash('row', 'done', 1_000)).toBeNull();
  });

  it('continues one flash across remounts and stops when the window ends', () => {
    observeReminderFlash('row', 'running', 0);
    expect(observeReminderFlash('row', 'done', 1_000)).toBe(0);
    expect(observeReminderFlash('row', 'done', 1_400)).toBe(400);
    expect(observeReminderFlash('row', 'done', 1_000 + STRONG_REMINDER_FLASH_MS)).toBeNull();
  });

  it('never flashes while a task is running', () => {
    observeReminderFlash('row', 'time', 0);
    expect(observeReminderFlash('row', 'running', 1_000)).toBeNull();
  });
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
});
