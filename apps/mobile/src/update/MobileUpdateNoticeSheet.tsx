import { useContext, useEffect, useRef, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { useStartupSplash } from '@/components/StartupSplashOverlay';
import { FloatingSheetContext, usePaneViewport } from '@/platform/AdaptiveWindowContext';
import { NativeSheetContext } from '@/session/NativeSheetContext';
import { SheetModal } from '@/session/SheetModal';
import { radius, spacing, useThemedStyles, type ThemeColors } from '@/theme';
import { androidUpdateSheetFrameWidth } from './androidUpdateSheetLayout';
import { MobileNoticeBody } from './MobileNoticeBody';
import { formatNoticeVersionDate } from './mobileReleaseNotes';
import { writePreviewedNoticeVersion } from './mobileReleaseNoticeStorage';
import {
  mobileUpdateNoticeStore,
  registerPreviewedNoticeWriter,
  type MobileUpdateNoticeState,
  type MobileUpdateSheetEntry,
} from './mobileUpdateNoticeStore';
import { UpdateSheetHeader } from './UpdateSheetHeader';

const SHEET_HORIZONTAL_PADDING = 20;

registerPreviewedNoticeWriter((version) => writePreviewedNoticeVersion(version));

export function MobileUpdateNoticeSheet() {
  const state = useSyncExternalStore(
    mobileUpdateNoticeStore.subscribe,
    mobileUpdateNoticeStore.getSnapshot,
  );
  const { splashActive } = useStartupSplash();
  const { i18n } = useTranslation();

  useEffect(() => {
    if (i18n.language) {
      mobileUpdateNoticeStore.syncLocale(i18n.language);
    }
  }, [i18n.language]);

  const lastShown = useRef<MobileUpdateNoticeState | null>(null);
  const visible = state.entry !== null && !splashActive;
  if (visible) {
    lastShown.current = state;
  }
  const shown = lastShown.current;

  return (
    <SheetModal
      nativePresentation
      backdropTestID="update.notice.backdrop"
      onBackdropPress={() => mobileUpdateNoticeStore.close()}
      onRequestClose={() => mobileUpdateNoticeStore.close()}
      visible={visible}
    >
      {shown && shown.entry ? (
        <MobileUpdateNoticeCard entry={shown.entry} state={shown} />
      ) : null}
    </SheetModal>
  );
}

function MobileUpdateNoticeCard({
  entry,
  state,
}: {
  entry: MobileUpdateSheetEntry;
  state: MobileUpdateNoticeState;
}) {
  const { t, i18n } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const nativeSheet = useContext(NativeSheetContext);
  const viewport = usePaneViewport();
  const floating = useContext(FloatingSheetContext);

  const isPreUpdate = entry.mode === 'bundle-update' || entry.mode === 'testflight-update';

  let title = t('update.newVersionTitle');
  let subtitle = '';
  let badge: string | undefined;
  let primaryLabel = t('update.notice.gotIt');
  let defaultMessage: string | undefined;

  if (entry.mode === 'bundle-update') {
    title = t('update.newVersionTitle');
    subtitle = entry.currentVersion && entry.currentVersion !== entry.version
      ? t('update.android.versionChange', { current: entry.currentVersion, version: entry.version })
      : t('update.android.version', { version: entry.version });
    primaryLabel = entry.isAppStore ? t('update.openAppStore') : t('update.goUpdate');
    defaultMessage = t('update.bundleAvailableBody');
  } else if (entry.mode === 'testflight-update') {
    title = t('update.newVersionTitle');
    badge = 'TestFlight';
    const versionLabel = entry.formalVersion
      ? `${entry.formalVersion} (${entry.buildNumber})`
      : entry.buildNumber;
    subtitle = entry.currentBuildNumber && entry.currentBuildNumber !== entry.buildNumber
      ? `${entry.formalVersion ? `${entry.formalVersion} · ` : ''}${entry.currentBuildNumber} → ${entry.buildNumber}`
      : versionLabel;
    primaryLabel = t('update.openTestFlight');
    defaultMessage = entry.nativeShellChanged
      ? t('update.testFlightNativeAvailableBody', { version: versionLabel })
      : t('update.testFlightAvailableBody', { version: versionLabel });
  } else if (entry.mode === 'post-update-notice') {
    title = t('update.notice.updatedTitle');
    const activeVer = state.notice?.version || entry.selectedVersion;
    const activeDate = state.notice?.date || state.versionDates[activeVer];
    subtitle = formatNoticeVersionDate(activeVer, activeDate);
    primaryLabel = t('update.notice.gotIt');
  } else {
    title = t('update.notice.changelogTitle');
    const activeVer = state.notice?.version || entry.selectedVersion;
    const activeDate = state.notice?.date || state.versionDates[activeVer];
    subtitle = activeVer ? formatNoticeVersionDate(activeVer, activeDate) : '';
    primaryLabel = t('update.notice.gotIt');
  }

  return (
    <View
      style={[
        styles.card,
        !nativeSheet && styles.cardCompatible,
        !nativeSheet && floating && styles.cardFloating,
        { paddingBottom: nativeSheet ? spacing.lg : Math.max(insets.bottom, spacing.md) + spacing.sm },
        { maxHeight: nativeSheet ? nativeSheet.height : viewport.height - insets.top },
        { width: androidUpdateSheetFrameWidth(Boolean(nativeSheet), viewport.width) },
      ]}
      testID={`update.notice.sheet.${entry.mode}`}
    >
      <ScrollView nestedScrollEnabled style={styles.body}>
        <UpdateSheetHeader
          badge={badge}
          badgeTestID={badge ? 'update.notice.channelBadge' : undefined}
          subtitle={subtitle}
          title={title}
        />

        <MobileNoticeBody
          compactMaxHeight={isPreUpdate}
          defaultMessage={defaultMessage}
          fallbackNotes={isPreUpdate ? entry.fallbackNotes : undefined}
          notice={state.notice}
          onRetry={!isPreUpdate ? () => mobileUpdateNoticeStore.retry(i18n.language) : undefined}
          onSelectVersion={
            !isPreUpdate
              ? (ver) => mobileUpdateNoticeStore.selectVersion(ver, i18n.language)
              : undefined
          }
          selectedVersion={!isPreUpdate ? entry.selectedVersion : undefined}
          showExplicitEmptyAndError={!isPreUpdate}
          status={state.noticeStatus}
          versionDates={state.versionDates}
          versions={!isPreUpdate ? entry.versions : undefined}
        />
      </ScrollView>

      <View style={styles.actions} testID="update.notice.actions">
        {isPreUpdate ? (
          <MainWindowActionButton
            grow
            numberOfLines={0}
            action={{
              label: t('update.later'),
              onPress: () => mobileUpdateNoticeStore.close(),
              testID: 'update.notice.later',
            }}
            style={[styles.actionButton, styles.secondaryButton]}
            textStyle={styles.actionLabel}
          />
        ) : null}
        <MainWindowActionButton
          grow
          numberOfLines={0}
          action={{
            label: primaryLabel,
            onPress: () => mobileUpdateNoticeStore.confirmPrimary(),
            tone: 'primary',
            testID: 'update.notice.primary',
          }}
          style={styles.actionButton}
          textStyle={styles.actionLabel}
        />
      </View>
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  card: {
    alignSelf: 'stretch',
    paddingHorizontal: SHEET_HORIZONTAL_PADDING,
    paddingTop: spacing.sm,
  },
  cardCompatible: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderTopLeftRadius: radius.container,
    borderTopRightRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    paddingTop: spacing.xl,
  },
  cardFloating: {
    borderRadius: radius.container,
  },
  body: {
    alignSelf: 'stretch',
    flexGrow: 0,
    flexShrink: 1,
    width: '100%',
  },
  actions: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: spacing.xl,
    width: '100%',
  },
  actionButton: {
    paddingVertical: spacing.sm,
  },
  actionLabel: {
    textAlign: 'center',
  },
  secondaryButton: {
    backgroundColor: colors.surfaceChip,
    borderColor: colors.surfaceChip,
  },
});
