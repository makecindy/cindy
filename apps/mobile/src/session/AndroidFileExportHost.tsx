import { createContext, useContext, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { Text } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { getEffectiveAppState, subscribeAppForegroundState } from '@/platform/appForegroundState';
import { controlRegion } from '@/platform/windowGeometry';
import { useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, navigationChrome, radius, spacing, typeScale } from '@/theme/tokens';
import { createAndroidFileExport, type AndroidFileExport } from './androidFileExport';

const ExportContext = createContext<AndroidFileExport | null>(null);

export function useAndroidFileExport() {
  return useContext(ExportContext);
}

export function AndroidFileExportProvider({ children }: { children: ReactNode }) {
  const { getUserCloseEpoch, onUserClose } = useDeviceLinkActions();
  const [store] = useState(() => createAndroidFileExport({
    captureScope(deviceId) {
      const owner = getMobileAuthOwner();
      const revocation = revokedDevicesStore.getRevocationToken(deviceId);
      const closeEpoch = getUserCloseEpoch?.(deviceId);
      return {
        isCurrent: () => Boolean(owner.accountKey)
          && isMobileAuthOwnerCurrent(owner)
          && !revokedDevicesStore.has(deviceId)
          && revokedDevicesStore.getRevocationToken(deviceId) === revocation
          && getUserCloseEpoch?.(deviceId) === closeEpoch,
        subscribe(invalidate) {
          const auth = subscribeMobileAuthOwner(invalidate);
          const device = revokedDevicesStore.subscribe(invalidate);
          const close = onUserClose?.(deviceId, invalidate);
          return () => { auth(); device(); close?.(); };
        },
      };
    },
    isForeground: () => getEffectiveAppState() === 'active',
    loadShare: async () => {
      const { shareAsync } = await import('expo-sharing');
      return ({ uri, mime }) => shareAsync(uri, { mimeType: mime });
    },
  }));
  useLayoutEffect(() => {
    const listener = subscribeAppForegroundState(state => {
      if (state === 'background') store.inBackground();
    });
    return () => { listener.remove(); store.clear(); };
  }, [store]);
  return (
    <ExportContext.Provider value={store}>
      {children}
      <ExportNotice store={store} />
    </ExportContext.Provider>
  );
}

function ExportNotice({ store }: { store: AndroidFileExport }) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [collapsed, setCollapsed] = useState<number | null>(null);
  const { t } = useTranslation();
  const region = controlRegion(useAdaptiveWindow());
  const styles = useThemedStyles(makeStyles);
  if (!snapshot) return null;
  const { id, status, name, stage, percent, shareFailed } = snapshot;
  const expanded = collapsed !== id;
  const title = t(status === 'downloading' && stage === 'remote' ? 'files.background.preparing' : `files.background.${status}`);
  const canShare = status === 'ready';
  const busy = status === 'downloading';
  return (
    <View
      pointerEvents="box-none"
      style={[styles.host, {
        top: region.y + navigationChrome.target + spacing.lg,
        left: region.x + spacing.md,
        width: Math.max(0, region.width - spacing.md * 2),
      }]}
      testID="fileExport.host"
    >
      {expanded ? (
        <View style={styles.panel} testID="fileExport.notice">
          <View style={styles.heading}>
            <Text accessibilityLiveRegion="polite" style={styles.title}>{title}</Text>
            {busy && percent !== null ? <Text style={styles.progress}>{percent}%</Text> : null}
          </View>
          <Text numberOfLines={1} style={styles.detail}>{name}</Text>
          {busy || status === 'interrupted' || shareFailed ? (
            <Text style={styles.detail}>
              {t(shareFailed ? 'files.browser.shareFailed'
                : busy ? 'files.background.foregroundHint' : 'files.background.interruptedHint')}
            </Text>
          ) : null}
          <View style={styles.actions}>
            {status !== 'sharing' ? (
              <MainWindowActionButton action={{
                label: t(busy ? 'files.browser.cancel' : canShare ? 'files.background.discard' : 'shared.closePanel'),
                onPress: () => store.dismiss(id),
                testID: 'fileExport.dismiss',
              }} density="compact" />
            ) : null}
            <MainWindowActionButton action={{
              label: t('files.background.collapse'),
              onPress: () => setCollapsed(id),
              testID: 'fileExport.collapse',
            }} density="compact" />
            {canShare ? (
              <MainWindowActionButton action={{
                label: t('files.background.share'),
                tone: 'primary',
                onPress: () => { void store.share(id); },
                testID: 'fileExport.share',
              }} density="compact" />
            ) : null}
          </View>
        </View>
      ) : (
        <View style={styles.pill}>
          <MainWindowActionButton action={{
            label: busy && percent !== null ? `${title} · ${percent}%` : title,
            accessibilityHint: t('files.background.expand'),
            onPress: () => setCollapsed(null),
            testID: 'fileExport.expand',
          }} />
        </View>
      )}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  host: { position: 'absolute', alignItems: 'flex-end' },
  panel: {
    width: '100%',
    maxWidth: 360,
    padding: spacing.md,
    gap: spacing.xs,
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.container,
  },
  pill: {
    maxWidth: '100%',
    backgroundColor: colors.surfaceElevated,
    borderRadius: radius.pill,
  },
  heading: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  title: {
    flexShrink: 1,
    color: colors.textPrimary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.semibold,
    lineHeight: lineHeight.caption,
  },
  progress: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontVariant: ['tabular-nums'],
  },
  detail: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    alignItems: 'center',
    gap: spacing.sm,
  },
});
