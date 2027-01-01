import { describe, expect, it } from 'vitest';
import { mergeTeammateTaskStatus, partnerTaskDoneAckKey } from '@cindy/maker-shared/teammate-status';
import { resolveCompanionCatState } from '../companionCatState';
import { companionCatTaskStatus } from '../companionCatTaskStatus';

const summary = (counts: Partial<{ workingCount: number; awaitingCount: number; errorCount: number; unreadDoneCount: number }>) => ({
  sidebarTasks: [{}],
  workingCount: 0,
  awaitingCount: 0,
  errorCount: 0,
  unreadDoneCount: 0,
  ...counts,
});

describe('companionCatTaskStatus', () => {
  it('does not let a running task the companion created put an idle cat into thinking', () => {
    const working = summary({ workingCount: 2 });
    expect(mergeTeammateTaskStatus('idle', working)).toBe('running');
    expect(companionCatTaskStatus('idle', working)).toBe('idle');
    expect(resolveCompanionCatState({ status: companionCatTaskStatus('idle', working) })).toBe('idle');
    expect(resolveCompanionCatState({ status: companionCatTaskStatus('unread', working) })).toBe('unread');
  });

  it('still raises attention from created tasks', () => {
    expect(companionCatTaskStatus('idle', summary({ workingCount: 1, awaitingCount: 1 }))).toBe('awaiting');
    expect(companionCatTaskStatus('idle', summary({ workingCount: 1, errorCount: 1 }))).toBe('error');
    expect(companionCatTaskStatus('idle', summary({ workingCount: 1, unreadDoneCount: 1 }))).toBe('done');
  });

  it('clears acknowledged completions while a delegated task runs and shows the next completion', () => {
    const partnerKey = 'local:mate';
    const options = { taskDoneAck: { partnerKey, acknowledgements: { [partnerTaskDoneAckKey(partnerKey, 'first')]: 1 } } };
    const tasks = { ...summary({ workingCount: 1, unreadDoneCount: 1 }), unreadDoneKeys: ['first'] };
    expect(mergeTeammateTaskStatus('idle', tasks, 'bot', options)).toBe('running');
    expect(companionCatTaskStatus('idle', tasks, options)).toBe('idle');
    expect(companionCatTaskStatus('idle', { ...tasks, unreadDoneKeys: ['next'] }, options)).toBe('done');
  });

  it('keeps the companion thinking while its own turn runs', () => {
    expect(companionCatTaskStatus('running', summary({}))).toBe('running');
    expect(resolveCompanionCatState({ status: companionCatTaskStatus('running', undefined) })).toBe('thinking');
    expect(companionCatTaskStatus('idle', undefined)).toBe('idle');
  });
});
