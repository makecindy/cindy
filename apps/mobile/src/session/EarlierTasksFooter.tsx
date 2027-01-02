import { useLayoutEffect, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { Text } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import type { ThemeColors } from '@/theme';
import { lineHeight, spacing, typeScale } from '@/theme/tokens';
import { useReadingThemedStyles } from '@/theme/useReadingStyles';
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
  const styles = useReadingThemedStyles(makeStyles);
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
      const sideChatCountOrder = remoteSessionStore.captureSideChatCountOrder();
      const next = await readEarlierTaskPages({ deviceId, invoke, pages: expected, current, projectWorkingDir, limit });
      if (next && current()) {
        remoteSessionStore.appendDeviceTaskPage(deviceId, expected, next.pages, next.sessions, sideChatCountOrder);
      }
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
    <View style={styles.footer}>
      <Text style={styles.hint}>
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

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  footer: { alignItems: 'center', gap: spacing.sm, paddingHorizontal: spacing.xl, paddingVertical: spacing.lg },
  hint: { color: colors.textSecondary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, textAlign: 'center' },
});
