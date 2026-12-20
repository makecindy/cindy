import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { i18n } from '@/i18n';
import {
  buildSessionActionMenu,
  sessionOptionsInboxMode,
  statusToggleAction,
  swipeActionPatch,
} from '@/session/swipeRowRegistry';

const LOCALES = ['de', 'en', 'es', 'fr', 'id', 'ja', 'ko', 'pt-BR', 'pt-PT', 'zh-CN', 'zh-Hans-x-lzh', 'zh-Hant-x-lzh', 'zh-TW'];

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

  it('includes markRead with the translated swipe label only when the task is unread', async () => {
    const actions = (allowMarkRead: boolean, allowMarkUnread = false) =>
      buildSessionActionMenu(null, 'active', undefined, false, false, allowMarkUnread, allowMarkRead);
    expect(actions(true).map((item) => item.action)).toEqual(['rename', 'pin', 'markRead', 'archive', 'delete']);
    expect(actions(true, true).map((item) => item.action)).toEqual(['rename', 'pin', 'markRead', 'markUnread', 'archive', 'delete']);
    expect(actions(false).some((item) => item.action === 'markRead')).toBe(false);
    for (const locale of LOCALES) {
      await i18n.changeLanguage(locale);
      const resource = JSON.parse(readFileSync(resolve(process.cwd(), `src/i18n/locales/${locale}/session.json`), 'utf8'));
      expect(actions(true).find((item) => item.action === 'markRead')?.label).toBe(resource.row.markRead);
    }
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
