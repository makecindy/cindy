import { describe, expect, it } from 'vitest';
import { createNotificationDismissalLedger, trackedNotification, type NotificationDismissalState } from '../notificationDismissal';

describe('notification retirement', () => {
  it('binds an issue alert only to its request when two requests are already pending', () => {
    const ledger = createNotificationDismissalLedger({ pending: [], retired: [] }, () => {});
    const pending = () => ['a', 'b'];
    const payload = { sessionId: 'task', kind: 'needs-reply' as const };
    expect(trackedNotification('legacy', payload, pending).requestIds).toEqual(['a', 'b']);
    ledger.record(trackedNotification('first', { ...payload, requestId: 'a' }, pending));
    ledger.record(trackedNotification('second', { ...payload, requestId: 'b' }, pending));
    ledger.resolve('task', 'b');
    expect(ledger.batch()).toEqual(['second']);
  });

  it('keeps unanswered questions and later results, and resumes unacknowledged retirement', () => {
    let stored: NotificationDismissalState = { pending: [], retired: [] };
    const save = (state: NotificationDismissalState) => { stored = structuredClone(state); };
    let ledger = createNotificationDismissalLedger(stored, save);
    ledger.record({ id: 'old', sessionId: 'task', kind: 'done', requestIds: [] });
    ledger.record({ id: 'question', sessionId: 'task', kind: 'needs-reply', requestIds: ['request'] });
    ledger.read('task');
    expect(ledger.batch()).toEqual(['old']);
    ledger.record({ id: 'new', sessionId: 'task', kind: 'done', requestIds: [] });
    ledger = createNotificationDismissalLedger(stored, save);
    const sending = ledger.batch();
    ledger.resolve('task', 'request');
    ledger.acknowledged(sending);
    expect(ledger.batch()).toEqual(['question']);
    expect(stored.pending.map(item => item.id)).toEqual(['new']);
    ledger.resolve('another-task', 'request');
    expect(stored.pending.map(item => item.id)).toEqual(['new']);
  });
});

it('retires one answered question while preserving a newer pending question', () => {
  const ledger = createNotificationDismissalLedger({ pending: [], retired: [] }, () => {});
  ledger.record({ id: 'first', sessionId: 'task', kind: 'needs-reply', requestIds: ['a'] });
  ledger.record({ id: 'second', sessionId: 'task', kind: 'needs-reply', requestIds: ['a', 'b'] });
  expect(ledger.batch()).toEqual([]);
  ledger.resolve('task', 'a');
  expect(ledger.batch()).toEqual(['first']);
  ledger.read('task');
  expect(ledger.batch()).toEqual(['first']);
  ledger.resolve('task', 'b');
  expect(ledger.batch()).toEqual(['first', 'second']);
  ledger.record({ id: 'cancelled', sessionId: 'task', kind: 'needs-reply', requestIds: ['cancelled-request'] });
  ledger.resolve('task', 'cancelled-request');
  ledger.record({ id: 'replacement', sessionId: 'task', kind: 'needs-reply', requestIds: ['c'] });
  expect(ledger.batch()).toEqual(['first', 'second', 'cancelled']);
});
