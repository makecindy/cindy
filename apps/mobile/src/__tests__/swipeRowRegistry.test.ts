import { describe, expect, it } from 'vitest';
import { i18n } from '@/i18n';
import {
  buildSessionActionMenu,
  sessionOptionsInboxMode,
  statusToggleAction,
  swipeActionPatch,
} from '@/session/swipeRowRegistry';

describe('statusToggleAction', () => {
  it('archives active tasks and restores archived ones', () => {
    expect(statusToggleAction('active')).toEqual({
      action: 'archive',
      label: i18n.t('session.menu.archive'),
    });
    expect(statusToggleAction('archived')).toEqual({
      action: 'restore',
      label: i18n.t('session.menu.restore'),
    });
  });
});

describe('buildSessionActionMenu', () => {
  it('switches the status item with the session status', () => {
    expect(buildSessionActionMenu(null, 'active').map((item) => item.action))
      .toEqual(['rename', 'pin', 'archive', 'delete']);
    expect(buildSessionActionMenu('2026-01-01T00:00:00.000Z', 'archived').map((item) => item.action))
      .toEqual(['rename', 'unpin', 'restore', 'delete']);
  });

  it('offers snooze on pinned inbox tasks without changing the pin item', () => {
    const snooze = { snoozedUntil: null, snoozedAt: null, userSendAt: null };
    expect(buildSessionActionMenu('2026-01-01T00:00:00.000Z', 'active', snooze).map((item) => item.action))
      .toEqual(['rename', 'unpin', 'snooze', 'archive', 'delete']);
  });

  it('includes markUnread only on active sessions when eligible', () => {
    expect(
      buildSessionActionMenu(null, 'active', undefined, false, false, true).map((item) => item.action),
    ).toEqual(['rename', 'pin', 'markUnread', 'archive', 'delete']);
    expect(
      buildSessionActionMenu(null, 'archived', undefined, false, false, true).map((item) => item.action),
    ).toEqual(['rename', 'pin', 'restore', 'delete']);
  });
});

describe('sessionOptionsInboxMode', () => {
  it('drops inbox actions for pinned and working sections while other rows keep the list mode', () => {
    expect(sessionOptionsInboxMode(true, { pinnedSection: true })).toBe(false);
    expect(sessionOptionsInboxMode(true, { workingSection: true })).toBe(false);
    expect(sessionOptionsInboxMode(true)).toBe(true);
    expect(sessionOptionsInboxMode(false)).toBe(false);
  });
});

describe('swipeActionPatch', () => {
  it('restores archived tasks back to active without touching pin state', () => {
    expect(swipeActionPatch('restore')).toEqual({ status: 'active' });
  });
});
