import {
  CONNECTION_NOTICE_DELAY_MS,
  isBlockingConnectionIssue,
  resolveConnectionBannerSyncActionVisibility,
  resolveConnectionBannerVisibility,
  resolveHomeAvatarNoticeState,
  resolveHomeDeviceDisconnected,
} from './protocol.generated';
import { managementText } from './homeManagement';

export { CONNECTION_NOTICE_DELAY_MS };

const BLOCKING_ISSUE_KEYS = {
  'auth-failed': ['connectionNotice.authFailedTitle', 'connectionNotice.authFailedHint'],
  'device-removed': ['connectionNotice.deviceRemovedTitle', 'connectionNotice.deviceRemovedHint'],
  'too-many-connections': ['connectionNotice.tooManyConnectionsTitle', 'connectionNotice.tooManyConnectionsHint'],
  'version-mismatch': ['connectionNotice.versionMismatchTitle', 'connectionNotice.versionMismatchHint'],
};

const HIDDEN_NOTICE = {
  visible: false,
  tone: 'off',
  title: '',
  hint: '',
  showRefresh: false,
  errorTone: false,
};

export function homeAvatarNotice(connection, networkUnavailable = false, issueKind = '', backgrounded = false) {
  return resolveHomeAvatarNoticeState(
    connection || 'connecting',
    networkUnavailable === true,
    issueKind || undefined,
    backgrounded === true,
  );
}

export function homeConnectionNotice(input, locale = 'zh-CN') {
  if (!input || input.networkUnavailable === true) return HIDDEN_NOTICE;
  const relay = input.relay || 'connecting';
  const relayOnline = relay === 'online';
  const issue = input.connectionIssue ? { kind: input.connectionIssue } : null;
  const activeIssue = isBlockingConnectionIssue(issue) ? issue : null;
  const devices = Array.isArray(input.devices) ? input.devices : [];
  const homeIndex = Array.isArray(input.homeIndex) ? input.homeIndex : [];
  const scope = input.scope || '';
  const manualUnsynced = (Array.isArray(input.manualUnsyncedHosts) ? input.manualUnsyncedHosts : [])
    .filter(id => (!scope || scope === id) && devices.some(d => d.id === id && !d.offline));
  const hasError = manualUnsynced.length > 0;

  let deviceDisconnected = false;
  if (relayOnline) {
    const counts = new Map();
    for (const row of homeIndex) {
      if (row?.host) counts.set(row.host, (counts.get(row.host) || 0) + 1);
    }
    deviceDisconnected = resolveHomeDeviceDisconnected(
      devices.map(d => ({
        deviceId: d.id,
        sessionCount: counts.get(d.id) || 0,
        available: !d.offline,
      })),
      scope || null,
      false,
    );
  }

  const visible = deviceDisconnected || resolveConnectionBannerVisibility({
    offline: !relayOnline,
    connecting: relay === 'connecting',
    offlineLongEnough: true,
    hasError,
    hasIssue: activeIssue !== null,
    hasUnstableIssue: false,
    deviceUnresponsive: false,
  });
  if (!visible) return HIDDEN_NOTICE;

  if (!relayOnline && activeIssue) {
    const keys = BLOCKING_ISSUE_KEYS[activeIssue.kind];
    const title = keys ? managementText(locale, keys[0]) : '';
    const hint = keys ? managementText(locale, keys[1]) : '';
    if (!title) return HIDDEN_NOTICE;
    return { visible: true, tone: 'off', title, hint, showRefresh: false, errorTone: true };
  }

  if (relayOnline && deviceDisconnected) {
    return {
      visible: true,
      tone: 'off',
      title: managementText(locale, 'connectionNotice.cachedHistoryTitle'),
      hint: managementText(locale, 'connectionNotice.cachedHistoryHint'),
      showRefresh: false,
      errorTone: false,
    };
  }

  if (relayOnline && hasError) {
    const resolveName = typeof input.hostName === 'function'
      ? input.hostName
      : (id => devices.find(d => d.id === id)?.title || '');
    const names = manualUnsynced.slice(0, 2).map(id => resolveName(id)).filter(Boolean).join(' · ');
    return {
      visible: true,
      tone: 'muted',
      title: managementText(locale, 'connectionNotice.syncFailed'),
      hint: names,
      showRefresh: resolveConnectionBannerSyncActionVisibility({
        online: true,
        hasActiveIssue: false,
        deviceUnresponsive: false,
        hasRequestError: true,
        requestErrorAutoRecovering: false,
      }),
      errorTone: true,
    };
  }

  return HIDDEN_NOTICE;
}
