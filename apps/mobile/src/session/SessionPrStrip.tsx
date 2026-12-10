import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, Animated, AppState, Linking, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Check, CircleX, Clock } from 'lucide-react-native';
import {
  PR_STATUS_REFRESH_INTERVAL_MS,
  prNumberLabel,
  prStatusKey,
  prChecksInFlight,
} from '@cindy/maker-shared';
import { SessionPrDetailsSheet } from './SessionPrDetailsSheet';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { Text } from '@/components/AppText';
import { useAuth } from '@/auth/AuthContext';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { iconSize, iconStroke, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import {
  expireHomeSessionPr,
  readHomeSessionPr,
  refreshHomeSessionPr,
  subscribeHomeSessionPr,
  type HomeSessionPrInfo,
} from './homeSessionPrStore';
import { prStatusVisual } from './prStatusVisual';
import {
  MAX_PR_STRIP_CARDS,
  loadSessionPrStrip,
  okStatus,
  prChecksSegments,
  prStripRows,
  sessionPrStripCacheKey,
  subscribeSessionPrStripEdits,
  type PrChecksSegmentKind,
} from './sessionPrStripModel';

const CARD_HEIGHT = 52;
const CARD_MIN_WIDTH = 160;
const CARD_MAX_WIDTH = 240;
const CI_TRACK_HEIGHT = 3;

export function useSessionPrStrip(
  deviceId: string | undefined,
  sessionId: string,
  enabled: boolean,
  refreshKey?: string,
): HomeSessionPrInfo[] {
  const link = useDeviceLink();
  const { accountGeneration } = useAuth();
  const scope = String(accountGeneration);
  const key = enabled && deviceId && sessionId ? sessionPrStripCacheKey(scope, deviceId, sessionId) : null;
  const subscribe = useCallback(
    (listener: () => void) => (key ? subscribeHomeSessionPr(key, listener) : () => undefined),
    [key],
  );
  const value = useSyncExternalStore(subscribe, () => (key ? readHomeSessionPr(key) : null));
  const online = !!deviceId
    && link.status === 'online'
    && link.getPresenceAvailability(deviceId) !== false;
  const getRefreshKey = useEffectEvent(() => refreshKey);
  const refreshCurrent = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!key || !deviceId || !online) return;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let pending: ReturnType<typeof loadSessionPrStrip> | undefined;
    let editPending = false;
    const refresh = (eventful = false) => {
      if (AppState.currentState !== 'active') return;
      const retryIn = refreshHomeSessionPr(
        key,
        (previous, load) => {
          editPending = false;
          const next = loadSessionPrStrip(link.invoke, deviceId, sessionId, previous, load?.reuseStatuses);
          pending = next;
          const clearPending = () => { if (pending === next) pending = undefined; };
          void next.then(clearPending, clearPending);
          return next;
        },
        { eventful: eventful || editPending, now: Date.now(), refreshKey: getRefreshKey() },
      );
      if (retryIn > 0 && retry === undefined) {
        retry = setTimeout(() => {
          retry = undefined;
          refresh(eventful);
        }, retryIn);
      }
    };
    const stopInFlight = () => {
      if (retry !== undefined) clearTimeout(retry);
      retry = undefined;
      if (pending || editPending) expireHomeSessionPr(key);
      pending = undefined;
    };
    refreshCurrent.current = refresh;
    const unsubscribe = subscribeSessionPrStripEdits(key, () => {
      editPending = true;
      if (AppState.currentState === 'active') refresh();
      else expireHomeSessionPr(key);
    });
    refresh();
    const timer = setInterval(() => refresh(), PR_STATUS_REFRESH_INTERVAL_MS);
    const appState = AppState.addEventListener('change', (state) => {
      if (state === 'active') refresh(true);
      else stopInFlight();
    });
    return () => {
      clearInterval(timer);
      stopInFlight();
      refreshCurrent.current = null;
      unsubscribe();
      appState.remove();
    };
  }, [deviceId, key, link.connectionEpoch, link.invoke, online, sessionId]);
  useEffect(() => { refreshCurrent.current?.(); }, [refreshKey]);
  return useMemo(() => prStripRows(value), [value]);
}

export function SessionPrStrip({
  deviceId,
  sessionId,
  enabled,
  hidden = false,
  refreshKey,
  horizontalInset,
}: {
  deviceId: string | undefined;
  sessionId: string;
  enabled: boolean;
  hidden?: boolean;
  refreshKey?: string;
  horizontalInset: number;
}) {
  const rows = useSessionPrStrip(deviceId, sessionId, enabled, refreshKey);
  if (hidden) return null;
  return <SessionPrStripView key={JSON.stringify([sessionId, deviceId])} deviceId={deviceId} horizontalInset={horizontalInset} rows={rows} />;
}

export function SessionPrStripView({
  rows,
  horizontalInset,
  deviceId,
  onOpen = openPrLink,
}: {
  rows: HomeSessionPrInfo[];
  deviceId?: string;
  horizontalInset: number;
  onOpen?: (url: string, failedMessage: string) => void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const [selected, setSelected] = useState<string | null>(null);
  const [visible, setVisible] = useState(false);
  const selectedRow = rows.find(item => prStatusKey(item.ref) === selected);
  if (rows.length === 0) return null;
  return (
    <>
    <ScrollView
      accessibilityLabel={t('session.githubPrs.strip')}
      contentContainerStyle={[styles.content, { paddingHorizontal: horizontalInset }]}
      horizontal
      keyboardShouldPersistTaps="handled"
      showsHorizontalScrollIndicator={false}
      style={styles.strip}
      testID="session.prStrip"
    >
      {rows.slice(0, MAX_PR_STRIP_CARDS).map((row) => (
        <PrStripCard key={prStatusKey(row.ref)} onSelect={() => {
          setSelected(prStatusKey(row.ref));
          setVisible(true);
        }} row={row} />
      ))}
    </ScrollView>
    {selectedRow && <SessionPrDetailsSheet row={selectedRow} deviceId={deviceId} visible={visible} onOpen={onOpen}
      onClose={() => setVisible(false)} onClosed={() => setSelected(null)} />}
    </>
  );
}

function openPrLink(url: string, failedMessage: string): void {
  if (!url) {
    Alert.alert(failedMessage);
    return;
  }
  void Linking.openURL(url).catch(() => Alert.alert(failedMessage));
}

const SEGMENT_COLOR: Record<PrChecksSegmentKind, (colors: ThemeColors) => string> = {
  passed: (colors) => colors.statusDone,
  skipped: (colors) => colors.borderStrong,
  failed: (colors) => colors.statusError,
  pending: (colors) => colors.statusAccent,
};

const CHECK_LABEL_KEYS: Record<PrChecksSegmentKind, string> = {
  failed: 'plugins.prStatus.checksFailed',
  pending: 'plugins.prStatus.checksPending',
  passed: 'plugins.prStatus.checksPassed',
  skipped: 'plugins.prStatus.checksSkipped',
};

function PrStripCard({
  row,
  onSelect,
}: {
  row: HomeSessionPrInfo;
  onSelect(): void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const status = okStatus(row.status);
  const { Icon, color } = prStatusVisual(status?.status ?? null, colors, status?.conflicts);
  const repo = `${row.ref.owner}/${row.ref.repo}`;
  const number = prNumberLabel(row.ref);
  const title = status?.title.trim() || repo;
  const segments = prChecksSegments(status?.checks);
  const checks = status?.checks;
  const stateLabel = status
    ? t(`session.githubPrs.status.${status.status}`)
    : t('session.githubPrs.statusUnavailable');
  const conflict = status?.conflicts === true && (status.status === 'open' || status.status === 'draft');
  const checkParts = (['failed', 'pending', 'passed', 'skipped'] as const)
    .map((kind) => segments.find((segment) => segment.kind === kind))
    .filter((segment) => segment !== undefined)
    .map((segment) => `${segment.count} ${t(CHECK_LABEL_KEYS[segment.kind])}`);
  const accessibilityLabel = [
    `${repo} ${number}`,
    title !== repo ? title : null,
    stateLabel,
    conflict ? t('plugins.prStatus.mergeConflict') : null,
    ...checkParts,
  ].filter(Boolean).join(' · ');
  const summary = checks && checks.failed > 0
    ? { Glyph: CircleX, tint: colors.statusError, count: checks.failed }
    : checks && checks.pending > 0
      ? { Glyph: Clock, tint: colors.statusAccent, count: checks.pending }
      : checks && checks.passed > 0
        ? { Glyph: Check, tint: colors.statusDone, count: null }
        : null;
  return (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="button"
      onPress={onSelect}
      style={({ pressed }) => [styles.card, pressed && styles.pressed]}
      testID={`session.prStrip.card.${row.ref.id}`}
    >
      <View>
        {prChecksInFlight(status) && <PendingHalo color={color} />}
        <Icon color={color} size={iconSize.md} strokeWidth={iconStroke.regular} />
      </View>
      <View style={styles.body}>
        <Text numberOfLines={1} style={styles.title}>{title}</Text>
        <View style={styles.meta}>
          <Text numberOfLines={1} style={styles.metaText}>
            {segments.length > 0 ? number : `${number} · ${stateLabel}`}
          </Text>
          {segments.length > 0 ? (
            <View style={styles.track} testID={`session.prStrip.checks.${row.ref.id}`}>
              {segments.map((segment) => (
                <View
                  key={segment.kind}
                  style={[styles.segment, { backgroundColor: SEGMENT_COLOR[segment.kind](colors), flexGrow: segment.count }]}
                  testID={`session.prStrip.segment.${segment.kind}`}
                />
              ))}
            </View>
          ) : null}
          {summary ? (
            <View style={styles.summary}>
              <summary.Glyph color={summary.tint} size={iconSize.xs} strokeWidth={iconStroke.regular} />
              {summary.count !== null ? <Text style={styles.metaText}>{summary.count}</Text> : null}
            </View>
          ) : null}
        </View>
      </View>
    </Pressable>
  );
}

function PendingHalo({ color }: { color: string }) {
  const animate = useLoopingAnimation();
  const [opacity] = useState(() => new Animated.Value(0.1));
  useEffect(() => {
    if (!animate) return;
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(opacity, { toValue: 0.24, duration: 1200, useNativeDriver: true, isInteraction: false }),
      Animated.timing(opacity, { toValue: 0.1, duration: 1200, useNativeDriver: true, isInteraction: false }),
    ]));
    loop.start();
    return () => { loop.stop(); opacity.setValue(0.1); };
  }, [animate, opacity]);
  return <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { borderRadius: radius.pill, backgroundColor: color, opacity }]} />;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  strip: { flexGrow: 0, marginBottom: spacing.sm },
  content: { gap: spacing.sm },
  card: {
    alignItems: 'center',
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: spacing.sm,
    height: CARD_HEIGHT,
    maxWidth: CARD_MAX_WIDTH,
    minWidth: CARD_MIN_WIDTH,
    paddingHorizontal: spacing.md,
  },
  pressed: { opacity: 0.72 },
  body: { flexShrink: 1, flexGrow: 1, minWidth: 0 },
  title: {
    color: colors.textPrimary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
  },
  meta: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm },
  metaText: {
    fontVariant: ['tabular-nums'],
    color: colors.textTertiary,
    flexShrink: 0,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
  track: {
    backgroundColor: colors.surfaceChip,
    borderRadius: radius.pill,
    flexDirection: 'row',
    flexGrow: 1,
    flexShrink: 1,
    gap: StyleSheet.hairlineWidth,
    height: CI_TRACK_HEIGHT,
    minWidth: spacing.xxl,
    overflow: 'hidden',
  },
  segment: { flexBasis: 0, height: '100%' },
  summary: { alignItems: 'center', flexDirection: 'row', flexShrink: 0, gap: spacing.xs },
});
