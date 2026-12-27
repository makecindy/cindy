import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  offlineInboxIntentKey,
  type OfflineInboxIntent,
  type OfflineInboxReplayRejectReason,
} from '@cindy/maker-shared/offline-inbox-intent';

type ReplayReason = OfflineInboxReplayRejectReason | 'snooze-failed';
type Notice = { title?: string; reason: ReplayReason };

const messages = {
  'new-activity': 'devices.list.menu.inbox.offlineCompleteRejectedNewActivity',
  'dirty-worktree': 'devices.list.menu.inbox.offlineCompleteRejectedDirty',
  running: 'devices.list.menu.inbox.offlineCompleteRejectedRunning',
  attached: 'devices.list.menu.inbox.offlineCompleteRejectedAttached',
  'preflight-unknown': 'devices.list.menu.inbox.offlineCompleteRejectedPreflight',
  automation: 'devices.list.menu.inbox.offlineCompleteRejectedPreflight',
  'complete-failed': 'devices.list.alert.actionFailed',
  'snooze-failed': 'devices.list.menu.inbox.snoozeFailed',
} as const;

export function useOfflineInboxReplayNotice(visible = true) {
  const { t } = useTranslation();
  const [notices, setNotices] = useState(() => new Map<string, Notice>());
  const report = useCallback((intent: Pick<OfflineInboxIntent, 'deviceId' | 'sessionId' | 'sessionTitle'>, reason: ReplayReason) => {
    const key = offlineInboxIntentKey(intent.deviceId, intent.sessionId);
    setNotices(current => {
      if (current.get(key)?.reason === reason) return current;
      return new Map(current).set(key, { title: intent.sessionTitle, reason });
    });
  }, []);

  useEffect(() => {
    if (!visible || !notices.size) return;
    const timer = setTimeout(() => setNotices(new Map()), 6000);
    return () => clearTimeout(timer);
  }, [notices, visible]);

  const count = notices.size;
  if (!count) return { report, message: null };
  const entries = [...notices.values()];
  if (count > 1) {
    const message = entries.every(entry => entry.reason === 'new-activity')
      ? t('devices.list.menu.inbox.offlineNewActivityCount', { count })
      : t('devices.list.menu.inbox.offlineChangesSkipped', { count });
    return { report, message };
  }
  const notice = entries[0]!;
  const title = Array.from(notice.title || t('session.menu.unnamedTitle'));
  return {
    report,
    message: t(messages[notice.reason], { title: title.length > 24 ? title.slice(0, 24).join('') + '…' : title.join('') }),
  };
}
