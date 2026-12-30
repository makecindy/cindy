import { describe, expect, it } from 'vitest';

import { collectSidebarNotificationIds } from '../sidebarNotificationIds';

describe('collectSidebarNotificationIds', () => {
  it('keeps the notification set identity when nothing is added', () => {
    const notifications = new Set(['task']);
    expect(
      collectSidebarNotificationIds({
        notifications,
        orcaLeadWorkerAttention: new Map(),
        scheduleIndexes: [new Map([['idle', { hasUnreadRun: false }]])],
        unreadPluginPageIds: [],
      }),
    ).toBe(notifications);
  });

  it('adds waiting leads, unread schedule runs and unread plugin pages', () => {
    const ids = collectSidebarNotificationIds({
      notifications: new Set(['task']),
      orcaLeadWorkerAttention: new Map([['lead', 'awaiting']]),
      scheduleIndexes: [
        new Map([['local-run', { hasUnreadRun: true }]]),
        new Map([['remote-run', { hasUnreadRun: true }]]),
      ],
      unreadPluginPageIds: ['page'],
    });
    expect([...ids].sort()).toEqual(['lead', 'local-run', 'page', 'remote-run', 'task']);
  });
});
