import { useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { CircleAlert, CircleCheck, ShieldCheck } from 'lucide-react-native';
import { Animated, Easing, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Text } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import {
  APP_BINARY_VERSION,
  DESKTOP_PACKAGE_VERSION,
  ENDPOINT_MANIFEST_BASE_URL,
} from '@/config/env';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { NativeSheetContext } from '@/session/NativeSheetContext';
import { SheetModal } from '@/session/SheetModal';
import { FloatingSheetContext, usePaneViewport } from '@/platform/AdaptiveWindowContext';
import {
  fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors,
} from '@/theme';
import { androidInstaller } from './androidInstaller';
import type { AndroidInstallState } from './androidInstallController';
import { indeterminateSweepRange, presentAndroidUpdate, type AndroidUpdatePresentation } from './androidUpdatePresentation';
import { androidUpdateSheetFrameWidth } from './androidUpdateSheetLayout';
import { MobileNoticeBody } from './MobileNoticeBody';
import { mobileReleaseNotesClient, type MobileReleaseNotes } from './mobileReleaseNotes';
import { writePreviewedNoticeVersion } from './mobileReleaseNoticeStorage';
import {
  mobileUpdateNoticeStore,
  registerAndroidUpdateSheetVisibilityReader,
  type NoticeLoadStatus,
} from './mobileUpdateNoticeStore';
import { UpdateSheetHeader } from './UpdateSheetHeader';

const INDETERMINATE_FRACTION = 0.36;
const SHEET_HORIZONTAL_PADDING = 20;

registerAndroidUpdateSheetVisibilityReader(() => {
  const snap = androidInstaller.getSnapshot();
  return snap.phase !== 'idle' && !snap.silent;
});

type Note = NonNullable<AndroidUpdatePresentation['note']>;
type PrimaryLabel = NonNullable<AndroidUpdatePresentation['primary']>['label'];
const NOTE_COPY: Record<Note, { title: string; body: string }> = {
  permission: { title: 'update.android.permissionTitle', body: 'update.android.permissionBody' },
  denied: { title: 'update.android.deniedTitle', body: 'update.android.deniedBody' },
  error: { title: 'update.android.failedTitle', body: 'update.android.failedBody' },
};
const PRIMARY_COPY: Record<PrimaryLabel, string> = {
  updateNow: 'update.android.updateNow',
  grantAndUpdate: 'update.android.grantAndUpdate',
  grantAgain: 'update.android.grantAgain',
  install: 'update.android.install',
  retry: 'update.android.retry',
};

export function AndroidUpdateSheet() {
  const state = useSyncExternalStore(androidInstaller.subscribe, androidInstaller.getSnapshot);
  const lastShown = useRef<AndroidInstallState | null>(null);
  const visible = state.phase !== 'idle' && !state.silent;
  if (visible) lastShown.current = state;
  const shown = lastShown.current;

  useEffect(() => {
    if (visible) {
      mobileUpdateNoticeStore.dismissAutoNotice();
    }
  }, [visible]);

  return (
    <SheetModal
      nativePresentation
      backdropTestID="update.android.backdrop"
      onBackdropPress={androidInstaller.close}
      onRequestClose={androidInstaller.close}
      visible={visible}
    >
      {shown ? <AndroidUpdateCard state={shown} /> : null}
    </SheetModal>
  );
}

function AndroidUpdateCard({ state }: { state: AndroidInstallState }) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const nativeSheet = useContext(NativeSheetContext);
  const viewport = usePaneViewport();
  const floating = useContext(FloatingSheetContext);
  const view = presentAndroidUpdate(state.phase, state.progress);
  const version = state.target?.version ?? '';
  const notes = state.target?.releaseNotes?.trim();
  const noticeVersion = state.target?.noticeVersion?.trim();
  const versionLine = APP_BINARY_VERSION && APP_BINARY_VERSION !== version
    ? t('update.android.versionChange', { current: APP_BINARY_VERSION, version })
    : t('update.android.version', { version });
  const NoteIcon = view.note === 'error' ? CircleAlert : ShieldCheck;

  const [structuredNotice, setStructuredNotice] = useState<MobileReleaseNotes | null>(null);
  const [footerHeight, setFooterHeight] = useState(0);
  const [noticeStatus, setNoticeStatus] = useState<NoticeLoadStatus>('idle');

  useEffect(() => {
    if (!ENDPOINT_MANIFEST_BASE_URL || !version) {
      setStructuredNotice(null);
      setNoticeStatus('empty');
      return;
    }
    let cancelled = false;
    setNoticeStatus('loading');
    void mobileReleaseNotesClient.fetchPreviewNoticeForUpdate(ENDPOINT_MANIFEST_BASE_URL, {
      currentDesktopVersion: DESKTOP_PACKAGE_VERSION,
      preferredNoticeVersion: noticeVersion,
      locale: i18n.language || '',
    }).then((result) => {
      if (cancelled) return;
      setStructuredNotice(result);
      setNoticeStatus(result ? 'loaded' : 'empty');
    });
    return () => {
      cancelled = true;
    };
  }, [i18n.language, noticeVersion, version]);

  const inProgressPhase = state.phase === 'downloading' || state.phase === 'installing';
  const persistingPreviewRef = useRef(false);
  const runAfterPersistingPreview = async (action: () => void | Promise<void>) => {
    if (persistingPreviewRef.current) return;
    persistingPreviewRef.current = true;
    try {
      if (noticeStatus === 'loaded' && structuredNotice?.version) {
        await writePreviewedNoticeVersion(structuredNotice.version).catch(() => undefined);
      }
    } finally {
      persistingPreviewRef.current = false;
    }
    await action();
  };
  const handlePrimaryPress = () => {
    void runAfterPersistingPreview(() => androidInstaller.retry());
  };
  const handleBrowserPress = () => {
    void runAfterPersistingPreview(() => androidInstaller.browser());
  };

  const maxHeight = nativeSheet ? nativeSheet.height : viewport.height - insets.top;
  const paddingBottom = nativeSheet ? spacing.lg : Math.max(insets.bottom, spacing.md) + spacing.sm;
  const bodyRoom = maxHeight - paddingBottom - styles.cardCompatible.paddingTop - 2 * StyleSheet.hairlineWidth - footerHeight;
  const bodyLines = Math.floor(bodyRoom / lineHeight.body);
  const scrollFooter = !nativeSheet && bodyLines < 4;
  const footer = (
    <View onLayout={nativeSheet ? undefined : event => setFooterHeight(Math.ceil(event.nativeEvent.layout.height))}>
      <View style={[styles.actions, !nativeSheet && styles.actionsCompatible]} testID="update.android.actions">
        <MainWindowActionButton
          grow
          numberOfLines={0}
          action={{
            label: view.dismiss === 'cancel' ? t('update.android.cancel') : t('update.later'),
            onPress: androidInstaller.close,
            testID: 'update.android.cancel',
          }}
          style={[styles.actionButton, styles.secondaryButton]}
          textStyle={styles.actionLabel}
        />
        {view.primary ? (
          <MainWindowActionButton
            grow
            numberOfLines={0}
            action={{
              busy: view.primary.busy,
              label: t(PRIMARY_COPY[view.primary.label]),
              onPress: handlePrimaryPress,
              tone: 'primary',
              testID: 'update.android.retry',
            }}
            style={styles.actionButton}
            textStyle={styles.actionLabel}
          />
        ) : null}
      </View>

      {view.browser ? (
        <Pressable
          accessibilityRole="button"
          onPress={handleBrowserPress}
          style={({ pressed }) => [styles.browser, pressed && styles.pressed]}
          testID="update.android.browser"
        >
          <Text style={styles.browserText}>{t('update.android.browser')}</Text>
        </Pressable>
      ) : null}
    </View>
  );

  return (
    <View
      style={[
        styles.card,
        !nativeSheet && styles.cardCompatible,
        !nativeSheet && floating && styles.cardFloating,
        { maxHeight, paddingBottom },
        { width: androidUpdateSheetFrameWidth(Boolean(nativeSheet), viewport.width) },
      ]}
      testID="update.android"
    >
      <ScrollView nestedScrollEnabled style={styles.body}>
        <UpdateSheetHeader subtitle={versionLine} title={t('update.newVersionTitle')} />

        <MobileNoticeBody
          collapsedByDefault={inProgressPhase}
          collapsible
          compactMaxHeight
          fallbackNotes={notes}
          notice={structuredNotice}
          status={noticeStatus}
        />

        <View accessibilityLiveRegion="polite">
          {view.note ? (
            <View style={styles.note} testID={`update.android.note.${view.note}`}>
              <NoteIcon color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} style={styles.noteIcon} />
              <View style={styles.noteText}>
                <Text style={styles.noteTitle}>{t(NOTE_COPY[view.note].title)}</Text>
                <Text style={styles.noteBody}>{t(NOTE_COPY[view.note].body)}</Text>
              </View>
            </View>
          ) : null}

          {view.progress ? (
            <View style={styles.progress} testID="update.android.progress">
              <ProgressTrack value={view.progress.value} />
              <View style={styles.progressLine}>
                <Text style={styles.progressText}>
                  {t(view.progress.label === 'installing' ? 'update.android.installing' : 'update.android.downloading')}
                </Text>
                {view.progress.value !== null && view.progress.label === 'downloading' ? (
                  <Text style={styles.progressText}>
                    {t('update.android.percent', { percent: Math.floor(view.progress.value * 100) })}
                  </Text>
                ) : null}
              </View>
            </View>
          ) : null}

          {view.ready ? (
            <View style={styles.ready}>
              <CircleCheck color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
              <Text style={styles.readyText}>{t('update.android.ready')}</Text>
            </View>
          ) : null}
        </View>
        {scrollFooter ? footer : null}
      </ScrollView>
      {scrollFooter ? null : footer}
    </View>
  );
}

function ProgressTrack({ value }: { value: number | null }) {
  const styles = useThemedStyles(makeStyles);
  const reduceMotion = useReduceMotionEnabled();
  const [width, setWidth] = useState(0);
  const sweep = useRef(new Animated.Value(0)).current;
  const animating = value === null && reduceMotion === false && width > 0;
  useEffect(() => {
    if (!animating) return;
    sweep.setValue(0);
    const loop = Animated.loop(Animated.timing(sweep, {
      duration: 1200,
      easing: Easing.bezier(0.4, 0, 0.2, 1),
      toValue: 1,
      useNativeDriver: true,
    }));
    loop.start();
    return () => loop.stop();
  }, [animating, sweep]);
  const segment = width * INDETERMINATE_FRACTION;
  return (
    <View
      accessibilityRole="progressbar"
      accessibilityValue={value === null ? undefined : { min: 0, max: 100, now: Math.floor(value * 100) }}
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      style={styles.track}
    >
      {value === null ? (
        <Animated.View
          style={[styles.fill, {
            width: segment,
            transform: [{ translateX: sweep.interpolate({ inputRange: [0, 1], outputRange: indeterminateSweepRange(animating, segment, width) }) }],
          }]}
        />
      ) : (
        <View style={[styles.fill, { width: `${Math.max(0, Math.min(1, value)) * 100}%` }]} />
      )}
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
  body: { alignSelf: 'stretch', flexGrow: 0, flexShrink: 1, width: '100%' },
  cardFloating: { borderRadius: radius.container },
  note: {
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: spacing.lg,
    padding: spacing.md,
  },
  noteIcon: { marginTop: 2 },
  noteText: { flex: 1, gap: 2 },
  noteTitle: { color: colors.textPrimary, fontSize: typeScale.bodySmall, fontWeight: fontWeight.medium, lineHeight: lineHeight.bodySmall },
  noteBody: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  progress: { marginTop: spacing.lg },
  track: { backgroundColor: colors.surfaceChip, borderRadius: radius.pill, height: 4, overflow: 'hidden' },
  fill: { backgroundColor: colors.cta, borderRadius: radius.pill, height: '100%' },
  progressLine: { flexDirection: 'row', justifyContent: 'space-between', marginTop: spacing.sm },
  progressText: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    fontVariant: ['tabular-nums'],
    lineHeight: lineHeight.caption,
  },
  ready: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm, marginTop: spacing.lg },
  readyText: { color: colors.textSecondary, flex: 1, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  actions: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.xl, width: '100%' },
  actionsCompatible: { flexWrap: 'wrap' },
  actionButton: { paddingVertical: spacing.sm },
  actionLabel: { textAlign: 'center' },
  secondaryButton: { backgroundColor: colors.surfaceChip, borderColor: colors.surfaceChip },
  browser: { alignItems: 'center', justifyContent: 'center', marginTop: spacing.xs, minHeight: 44 },
  browserText: { color: colors.textSecondary, fontSize: typeScale.footnote, fontWeight: fontWeight.medium, lineHeight: lineHeight.caption },
  pressed: { opacity: 0.72 },
});
