import { useLayoutEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { Text } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { useTheme } from '@/theme';
import { lineHeight, spacing, typeScale } from '@/theme/tokens';
import { remoteSessionStore, useDeviceTaskPages } from './remoteSessionStore';
import { readEarlierTaskPages, type RemoteTaskPages } from './remoteTaskPages';

export function EarlierTasksFooter({ deviceId, label, filter, invoke, projectWorkingDir, limit }: {
  deviceId: string;
  label?: string;
  filter: RemoteTaskPages['filter'];
  invoke: RemoteInvoke;
  projectWorkingDir?: string;
  limit: number;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const pages = useDeviceTaskPages(deviceId);
  const request = useRef<symbol | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'retry'>('idle');
  useLayoutEffect(() => {
    setState('idle');
    return () => { request.current = null; };
  }, [deviceId, filter, pages, projectWorkingDir]);
  if (!pages || pages.filter !== filter || (!pages.cursors.length && !pages.legacy)) return null;

  async function load(expected: RemoteTaskPages) {
    if (request.current) return;
    const token = Symbol();
    request.current = token;
    const owner = getMobileAuthOwner();
    const epoch = remoteSessionStore.captureDeviceSessionListMutationEpoch(deviceId);
    const current = () => request.current === token && isMobileAuthOwnerCurrent(owner)
      && remoteSessionStore.getDeviceTaskPages(deviceId) === expected
      && remoteSessionStore.isDeviceSessionListMutationEpochCurrent(deviceId, epoch);
    setState('loading');
    try {
      const next = await readEarlierTaskPages({ deviceId, invoke, pages: expected, current, projectWorkingDir, limit });
      if (next && current()) remoteSessionStore.appendDeviceTaskPage(deviceId, expected, next.pages, next.sessions);
      if (request.current === token) setState('idle');
    } catch {
      if (request.current === token) setState(current() ? 'retry' : 'idle');
    } finally {
      if (request.current === token) request.current = null;
    }
  }

  const hint = pages.cursors.length ? t('devices.detail.earlierTasks.moreOnDevice') : t('devices.detail.earlierTasks.update');
  const action = state === 'loading' ? t('devices.detail.earlierTasks.loading')
    : state === 'retry' ? t('devices.detail.earlierTasks.retry') : t('devices.detail.earlierTasks.load');
  return (
    <View style={{ alignItems: 'center', gap: spacing.sm, paddingHorizontal: spacing.xl, paddingVertical: spacing.lg }}>
      <Text style={{ color: colors.textSecondary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, textAlign: 'center' }}>
        {label ? label + ' · ' + hint : hint}
      </Text>
      {pages.cursors.length > 0 ? (
        <MainWindowActionButton action={{
          label: action,
          accessibilityLabel: label ? label + ' · ' + action : action,
          busy: state === 'loading',
          onPress: () => { void load(pages); },
          testID: 'tasks.loadEarlier.' + deviceId,
        }} numberOfLines={2} />
      ) : null}
    </View>
  );
}
