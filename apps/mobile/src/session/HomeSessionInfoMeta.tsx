import { PR_STATUS_REFRESH_INTERVAL_MS, prNumberLabel, shouldShowPrAttentionDot } from '@cindy/maker-shared';
import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useSyncExternalStore,
} from 'react';
import { AppState, StyleSheet, View, type StyleProp, type TextStyle } from 'react-native';
import { useAuth } from '@/auth/AuthContext';
import { useDeviceLinkPeerConnection } from '@/device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { useTheme } from '@/theme';
import { iconSize, iconStroke, radius, spacing } from '@/theme/tokens';
import { useMinuteNow } from '@/utils/useMinuteNow';
import {
  buildHomeSessionInfoPieces,
  DEFAULT_HOME_TASK_INFO_FIELDS,
  type HomeListViewMode,
  type HomePinnedView,
  type HomeTaskInfoField,
} from './homeDisplaySettings';
import {
  expireHomeSessionPr,
  guardPrReads,
  homeSessionPrCacheKey,
  hydrateHomeSessionPr,
  loadHomeSessionPr,
  prReadLinkGeneration,
  readHomeSessionPr,
  refreshHomeSessionPr,
  subscribeHomeSessionPr,
  subscribeHomeSessionPrInvalidation,
  type HomeSessionPrInfo,
} from './homeSessionPrStore';
import { createHomeSessionPrScheduler } from './homeSessionPrScheduler';
import { prStatusVisual } from './prStatusVisual';
import { useRemoteSessionStoreVisibility, useRemoteSessionUsage, type RemoteSessionUsage } from './remoteSessionStore';
import { formatRemoteSessionSidebarTime, type RemoteSessionListItem } from './sessionList';

export interface HomeRowDisplay {
  viewMode: HomeListViewMode;
  pinnedView?: HomePinnedView;
  taskInfoFields: readonly HomeTaskInfoField[];
}

export const HomeRowDisplayContext = createContext<HomeRowDisplay>({
  taskInfoFields: DEFAULT_HOME_TASK_INFO_FIELDS,
  viewMode: 'list',
});

export function useHomeRowDisplay(): HomeRowDisplay {
  return useContext(HomeRowDisplayContext);
}

export function SessionRelativeTime({ lastActivityAt, style }: { lastActivityAt: string; style: StyleProp<TextStyle> }) {
  useMinuteNow();
  return (
    <Text style={style} numberOfLines={1}>
      {formatRemoteSessionSidebarTime(lastActivityAt)}
    </Text>
  );
}

type InfoSession = RemoteSessionListItem['session'] & {
  deviceLinkDeviceId?: string;
  totalCostUsd?: number;
  totalMoney?: unknown;
  totalTokenUsage?: number;
};

interface InfoMetaProps {
  item: RemoteSessionListItem;
  textStyle: StyleProp<TextStyle>;
}

export function HomeSessionInfoMeta(props: InfoMetaProps) {
  const { taskInfoFields } = useHomeRowDisplay();
  const needsPr = taskInfoFields.includes('pr');
  const needsUsage = taskInfoFields.includes('tokens') || taskInfoFields.includes('cost');
  if (needsPr) return <InfoMetaWithPr {...props} fields={taskInfoFields} needsUsage={needsUsage} />;
  if (needsUsage) return <InfoMetaWithUsage {...props} fields={taskInfoFields} />;
  return <InfoMetaContent {...props} fields={taskInfoFields} pr={null} usage={null} />;
}

function InfoMetaWithUsage(props: InfoMetaProps & { fields: readonly HomeTaskInfoField[] }) {
  const usage = useRemoteSessionUsage(props.item.session.id);
  return <InfoMetaContent {...props} pr={null} usage={usage} />;
}

function InfoMetaWithPr({
  needsUsage,
  ...props
}: InfoMetaProps & { fields: readonly HomeTaskInfoField[]; needsUsage: boolean }) {
  const session = props.item.session as InfoSession;
  const pr = useHomeSessionPr(session.deviceLinkDeviceId, session.id, true, session.updatedAt);
  const usage = useRemoteSessionUsage(session.id, needsUsage);
  return <InfoMetaContent {...props} pr={pr} usage={needsUsage ? usage : null} />;
}

function InfoMetaContent({
  fields: taskInfoFields,
  item,
  pr,
  textStyle,
  usage,
}: InfoMetaProps & {
  fields: readonly HomeTaskInfoField[];
  pr: HomeSessionPrInfo | null;
  usage: RemoteSessionUsage | null;
}) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const session = item.session as InfoSession;
  const pieces = buildHomeSessionInfoPieces(usage ? { ...session, ...pickDefinedUsage(usage) } : session, taskInfoFields)
    .filter((piece) => piece.key !== 'pr' || pr);
  if (pieces.length === 0) return null;
  return (
    <View style={styles.row} testID={`home.sessionInfo.${session.id}`}>
      {pieces.map((piece, index) => (
        <Fragment key={piece.key}>
          {index > 0 ? <Text accessible={false} style={textStyle}>·</Text> : null}
          {piece.key === 'time' ? (
            <SessionRelativeTime lastActivityAt={item.lastActivityAt} style={textStyle} />
          ) : piece.key === 'pr' && pr ? (
            <PrPiece
              color={prStatusVisual(
                pr.status?.ok ? pr.status.status : null,
                colors,
                pr.status?.ok ? pr.status.conflicts : null,
              )}
              dotColor={colors.statusAccent}
              label={`${prNumberLabel(pr.ref)}`}
              showDot={shouldShowPrAttentionDot(
                pr.status?.ok ? pr.status.status : null,
                pr.status?.ok ? pr.status.unresolvedCount : null,
                pr.status?.ok ? pr.status.checks?.failed : null,
              )}
              testID={`home.sessionInfo.pr.${session.id}`}
              textStyle={textStyle}
            />
          ) : 'text' in piece ? (
            <Text numberOfLines={1} style={textStyle}>{piece.text}</Text>
          ) : null}
        </Fragment>
      ))}
    </View>
  );
}

function pickDefinedUsage(usage: RemoteSessionUsage): RemoteSessionUsage {
  const out: RemoteSessionUsage = {};
  if (usage.totalMoney !== undefined) out.totalMoney = usage.totalMoney;
  if (usage.totalCostUsd !== undefined) out.totalCostUsd = usage.totalCostUsd;
  if (usage.totalCostUsdIsApproximate !== undefined) out.totalCostUsdIsApproximate = usage.totalCostUsdIsApproximate;
  if (usage.totalTokenUsage !== undefined) out.totalTokenUsage = usage.totalTokenUsage;
  return out;
}

const subscribeHomeSessionPrSchedule = createHomeSessionPrScheduler({
  addAppStateListener: (listener) => AppState.addEventListener('change', listener),
  startInterval: (fn, ms) => setInterval(fn, ms),
  stopInterval: (timer) => clearInterval(timer),
  intervalMs: PR_STATUS_REFRESH_INTERVAL_MS,
});

export function useHomeSessionPr(
  deviceId: string | undefined,
  sessionId: string,
  enabled: boolean,
  refreshKey?: string,
  foreground = false,
  includeRelated = false,
): HomeSessionPrInfo | null {
  const link = useDeviceLinkActions();
  const { connectionEpoch, online } = useDeviceLinkPeerConnection(deviceId);
  const { accountGeneration, user } = useAuth();
  const scope = String(accountGeneration);
  const userId = user?.id ?? '';
  const key = enabled && deviceId
    ? homeSessionPrCacheKey(scope, deviceId, sessionId, includeRelated)
    : null;
  useEffect(() => {
    if (key) void hydrateHomeSessionPr(scope, userId);
  }, [key, scope, userId]);
  const subscribe = useCallback(
    (listener: () => void) => (key ? subscribeHomeSessionPr(key, listener) : () => undefined),
    [key],
  );
  const value = useSyncExternalStore(subscribe, () => (key ? readHomeSessionPr(key) : null));
  const { isActive, onResume } = useRemoteSessionStoreVisibility();
  const linkGeneration = useEffectEvent((target: string) =>
    prReadLinkGeneration(
      {
        connectionEpoch,
        getConnectionEpoch: link.getConnectionEpoch,
        getDevicePresenceEpoch: link.getDevicePresenceEpoch,
        getPeerLinkIdentity: link.getPeerLinkIdentity,
      },
      scope,
      target,
    ),
  );
  const refreshKeyRef = useRef(refreshKey);
  refreshKeyRef.current = refreshKey;
  const refreshActionRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!key || !deviceId || !online) {
      refreshActionRef.current = null;
      return;
    }
    let disposed = false;
    let cancelPending: (() => void) | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let retryDeadline = Number.POSITIVE_INFINITY;
    let retryEventful = false;
    let retryReuseRecent = false;
    let retryForce = false;
    const invoke = guardPrReads(link.invoke, linkGeneration);
    const canRead = () => !disposed && AppState.currentState === 'active' && (foreground || isActive());
    const refresh = (eventful = false, periodic = false, reuseRecentStatuses = false, force = false) => {
      if (!canRead()) return;
      const now = Date.now();
      let started = false;
      const retryIn = refreshHomeSessionPr(key, (previous, load) => {
        started = true;
        const pending = loadHomeSessionPr(
          invoke,
          deviceId,
          sessionId,
          previous,
          includeRelated,
          load?.reuseStatuses,
          periodic,
          foreground ? undefined : { batchGenerationKey: linkGeneration(deviceId), shouldContinue: canRead },
        );
        cancelPending = pending?.cancel;
        return pending;
      }, {
        eventful: eventful || force,
        now,
        persist: userId ? { deviceId, related: includeRelated, scope, sessionId, userId } : undefined,
        refreshKey: refreshKeyRef.current,
        ...(reuseRecentStatuses && !force ? { reuseRecentStatuses: true } : {}),
        ...(force ? { bypassMinRefetch: true } : {}),
      });
      if (retryIn > 0) {
        const nextEventful = eventful || force;
        retryEventful = retryEventful || nextEventful;
        retryForce = retryForce || force;
        retryReuseRecent = retryForce ? false : (retry === undefined ? reuseRecentStatuses : retryReuseRecent && reuseRecentStatuses);
        const deadline = now + retryIn;
        if (retry === undefined || deadline < retryDeadline) {
          if (retry !== undefined) clearTimeout(retry);
          retryDeadline = deadline;
          retry = setTimeout(() => {
            const scheduledEventful = retryEventful;
            const scheduledReuseRecent = retryReuseRecent;
            const scheduledForce = retryForce;
            retryEventful = false;
            retryReuseRecent = false;
            retryForce = false;
            retryDeadline = Number.POSITIVE_INFINITY;
            retry = undefined;
            refresh(scheduledEventful, false, scheduledReuseRecent, scheduledForce);
          }, retryIn);
        }
      } else if (started) {
        if (retry !== undefined) {
          clearTimeout(retry);
          retry = undefined;
        }
        retryDeadline = Number.POSITIVE_INFINITY;
        retryEventful = false;
        retryReuseRecent = false;
        retryForce = false;
      }
    };
    refreshActionRef.current = () => refresh();
    const stopInvalidation = subscribeHomeSessionPrInvalidation(key, () => {
      if (canRead()) {
        refresh(true, false, false, true);
      } else {
        expireHomeSessionPr(key);
      }
    });
    refresh();
    const stopSchedule = subscribeHomeSessionPrSchedule({
      onPeriodic: () => refresh(false, true),
      onForeground: () => refresh(true, false, !foreground),
    });
    const stopResume = onResume(() => refresh(true, false, true));
    return () => {
      disposed = true;
      refreshActionRef.current = null;
      cancelPending?.();
      stopSchedule();
      if (retry !== undefined) clearTimeout(retry);
      stopInvalidation();
      stopResume();
    };
  }, [connectionEpoch, deviceId, foreground, includeRelated, isActive, key, link.invoke, onResume, online, scope, sessionId, userId]);
  const lastRefreshKeyRef = useRef(refreshKey);
  useEffect(() => {
    if (lastRefreshKeyRef.current === refreshKey) return;
    lastRefreshKeyRef.current = refreshKey;
    refreshActionRef.current?.();
  }, [refreshKey]);
  return value;
}

function PrPiece({
  color,
  dotColor,
  label,
  showDot,
  testID,
  textStyle,
}: {
  color: ReturnType<typeof prStatusVisual>;
  dotColor: string;
  label: string;
  showDot: boolean;
  testID: string;
  textStyle: StyleProp<TextStyle>;
}) {
  const { Icon } = color;
  return (
    <View style={styles.iconPiece} testID={testID}>
      <View style={styles.prIconWrap}>
        <Icon color={color.color} size={iconSize.xs} strokeWidth={iconStroke.thin} />
        {showDot ? (
          <View
            accessible={false}
            pointerEvents="none"
            style={[styles.prAttentionDot, { backgroundColor: dotColor }]}
            testID={`${testID}.dot`}
          />
        ) : null}
      </View>
      <Text numberOfLines={1} style={[textStyle, styles.tabular]}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  iconPiece: {
    alignItems: 'center',
    flexDirection: 'row',
    flexShrink: 0,
    gap: spacing.xs,
    paddingVertical: 2,
  },
  prAttentionDot: {
    borderRadius: radius.pill,
    height: 5,
    position: 'absolute',
    right: -1.5,
    top: -1.5,
    width: 5,
  },
  prIconWrap: {
    position: 'relative',
  },
  row: {
    alignItems: 'center',
    flexDirection: 'row',
    flexShrink: 0,
    gap: spacing.xs,
    maxWidth: '62%',
    overflow: 'hidden',
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
});
