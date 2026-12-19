// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { LIVE_TASK_PRIORITY } from '@cindy/maker-shared/live-task-priority';
import type { Session } from '@/lib/ccAgent.types';
import { applyRemoteSessionActivity, clearRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { TaskInbox, type TaskInboxProps } from '../TaskInbox';

vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'test', dataOwnerGeneration: 1 }) }));
vi.mock('@/features/scheduler/lib/scheduleSessionBinding', () => ({ useActiveFollowUpSessions: () => new Set() }));
vi.mock('../SessionEntryList', () => ({ SessionEntryRows: () => null }));

afterEach(() => {
  cleanup();
  clearRemoteSessionActivity();
});

function task(id: string, fields: Partial<Session> = {}) {
  return { id, title: id, status: 'active', ...fields } as Session;
}

function inbox(sessions: Session[], unread: string[] = [], priority: Partial<TaskInboxProps['priorityContext']> = {}) {
  const attentionSessionIds = new Set(unread);
  const runningSessionIds = priority.runningSessionIds ?? new Set<string>();
  return (
    <TaskInbox sessions={sessions} priorityContext={{ attentionSessionIds, runningSessionIds, ...priority }}
      runningSessionIds={runningSessionIds} attachedSessionIds={new Set()} notifications={attentionSessionIds}
      onSessionClick={vi.fn()} onAction={vi.fn()} onRename={vi.fn()} onTogglePin={vi.fn()} onScheduleAction={vi.fn()} />
  );
}

const tab = (section: string) => screen.getByTestId('inbox-tab-' + section);
const hasDot = (section: string) => !!tab(section).querySelector('.inbox-tab-unread');

it('shows a remote completion on the inactive tab until the result is read, scoped to its device', () => {
  const remote = task('shared', { deviceLinkDeviceId: 'studio' });
  const other = task('shared', { deviceLinkDeviceId: 'other', status: 'archived' });
  const update = (phase: 'running' | 'completed', attention: boolean) => act(() => {
    applyRemoteSessionActivity('studio', { sessionId: remote.id, phase, attention });
  });
  update('running', false);
  const view = render(inbox([remote, other]));
  fireEvent.click(tab('working'));
  expect(hasDot('working')).toBe(false);
  expect(hasDot('inbox')).toBe(false);
  update('completed', true);
  expect(tab('working').getAttribute('aria-selected')).toBe('true');
  expect(hasDot('inbox')).toBe(true);
  expect(hasDot('archived')).toBe(false);
  view.rerender(inbox([other]));
  expect(hasDot('inbox')).toBe(false);
  view.rerender(inbox([remote, other]));
  fireEvent.click(tab('inbox'));
  expect(hasDot('inbox')).toBe(true);
  update('completed', false);
  expect(hasDot('inbox')).toBe(false);
});

it('tracks the last unread result per section without treating a held rank, prompt or running task as unread', () => {
  const tasks = [task('first'), task('second'), task('later', { snoozedUntil: '2099-01-01T00:00:00Z' }),
    task('old', { status: 'archived' }), task('waiting'), task('busy'), task('deleted', { status: 'deleted' })];
  const renderState = (...ids: string[]) => inbox(tasks, [...ids, 'waiting', 'busy', 'deleted'], {
    heldPriorityRanks: new Map([['first', LIVE_TASK_PRIORITY.unread]]),
    waitingSessionIds: new Set(['waiting']), runningSessionIds: new Set(['busy']),
  });
  const view = render(renderState('first', 'second', 'later', 'old'));
  const dots = () => ['inbox', 'working', 'snoozed', 'archived'].map(hasDot);
  expect(dots()).toEqual([true, false, true, true]);
  const counts = screen.getAllByRole('tab').map(button => button.textContent);
  view.rerender(renderState('second', 'later'));
  expect(dots()).toEqual([true, false, true, false]);
  view.rerender(renderState());
  expect(dots()).toEqual([false, false, false, false]);
  expect(screen.getAllByRole('tab').map(button => button.textContent)).toEqual(counts);
});
