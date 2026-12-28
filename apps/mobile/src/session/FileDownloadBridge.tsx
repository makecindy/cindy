import { useContext, useEffect, useRef } from 'react';
import { Platform } from 'react-native';
import { useAuth } from '@/auth/AuthContext';
import { holdBackgroundTransfers } from '@/device-link/backgroundTransferHold';
import { DeviceLinkStateStoreContext, useDeviceLinkPeerConnection } from '@/device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import i18n from '@/i18n';
import {
  beginBackgroundWork, beginContinuedWork, beginExpiringBackgroundWork, supportsContinuedWork,
} from '@/notifications/backgroundWork';
import { getEffectiveAppState, subscribeAppForegroundState } from '@/platform/appForegroundState';
import { createFileDownloadBackground } from './fileDownloadBackground';
import { downloadDeliveredFile, isPermanentDownloadError } from './fileDownloadRunner';
import { fileDownloads, installFileDownloadHost } from './fileDownloads';

const SHORT_BACKGROUND_MS = 30_000;

async function beginShortBackgroundWork(onExpiring: () => void) {
  if (Platform.OS === 'ios') return beginExpiringBackgroundWork(SHORT_BACKGROUND_MS, { name: 'file-download', onExpiring });
  const { budgetMs, end } = await beginBackgroundWork(SHORT_BACKGROUND_MS);
  const timer = setTimeout(onExpiring, budgetMs);
  return { granted: true, end: () => { clearTimeout(timer); end(); } };
}

export function FileDownloadBridge() {
  const { apiFetch, accountGeneration } = useAuth();
  const { invoke, holdBackgroundConnection } = useDeviceLinkActions();
  const { status } = useDeviceLinkPeerConnection();
  const linkStore = useContext(DeviceLinkStateStoreContext);
  const latest = useRef({ apiFetch, invoke, holdBackgroundConnection });
  latest.current = { apiFetch, invoke, holdBackgroundConnection };

  useEffect(() => {
    const background = createFileDownloadBackground({
      isBackground: () => getEffectiveAppState() === 'background',
      hold() {
        const releases = [holdBackgroundTransfers(), latest.current.holdBackgroundConnection?.()];
        return () => { for (const release of releases) release?.(); };
      },
      ...(supportsContinuedWork() ? { beginContinued: beginContinuedWork } : {}),
      beginShort: beginShortBackgroundWork,
      describe: ({ names }) => ({
        title: i18n.t('files.browser.downloadBackground'),
        subtitle: names.length > 1 ? names[0] + ' +' + (names.length - 1) : names[0] ?? '',
      }),
    });
    const uninstall = installFileDownloadHost({
      download: (...args) => downloadDeliveredFile(latest.current, ...args),
      isPermanent: isPermanentDownloadError,
      onActivity: background.setActivity,
    });
    const subscription = subscribeAppForegroundState(state => {
      if (state !== 'inactive') background.setBackground(state === 'background');
    });
    return () => {
      fileDownloads.clear();
      subscription.remove();
      background.setActivity(null);
      uninstall();
    };
  }, [accountGeneration]);

  useEffect(() => { fileDownloads.setConnected(status === 'online'); }, [status, accountGeneration]);
  useEffect(() => {
    if (!linkStore) return;
    fileDownloads.setAvailability(deviceId => linkStore.getSnapshot().getPresenceAvailability(deviceId) !== false);
    const unsubscribe = linkStore.subscribe(fileDownloads.refreshAvailability);
    return () => {
      unsubscribe();
      fileDownloads.setAvailability(() => true);
    };
  }, [linkStore, accountGeneration]);
  return null;
}
