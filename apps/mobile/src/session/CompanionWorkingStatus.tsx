import { useCompanionGenerationCopy } from './useCompanionGenerationCopy';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { AccessibilityInfo, Platform, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { isCompactingWorkingStatus, readWorkingPhase } from '@cindy/maker-shared';
import { useAuth } from '@/auth/AuthContext';
import type { RemoteCollectionItem } from '@cindy/device-link';
import {
  cachedBotIdForSession,
  cachedBotItem,
  readRemoteResourceSnapshot,
  remoteResourceCacheRevision,
  subscribeRemoteResourceCache,
} from '@/device-link/remoteResourceCache';
import { spacing, typeScale, lineHeight, useThemedStyles, type ThemeColors } from '@/theme';
import { CompanionPresenceRing } from './CompanionPresenceRing';
import { ThinkingDots } from './ThinkingDots';
import { remoteRetryLabelKey } from './autoResumePresentation';
import { remoteSessionStore, type RemoteSessionRunStatus } from './remoteSessionStore';
import { companionWorkingPhase } from './companionWorkingPhase';
import { WorkingStatusText } from './WorkingStatusText';
import type { RemoteMessage } from './types';

const TEAMMATE_COLLECTION_ID = 'teammates';

function useCompanionRosterCache(needed: boolean): string {
  const { user } = useAuth();
  const userId = user?.id ?? '';
  useSyncExternalStore(subscribeRemoteResourceCache, remoteResourceCacheRevision);
  const [, setLoaded] = useState(0);
  useEffect(() => {
    if (!needed || !userId) return;
    let current = true;
    void readRemoteResourceSnapshot(userId).then(() => { if (current) setLoaded(value => value + 1); });
    return () => { current = false; };
  }, [needed, userId]);
  return userId;
}

function useCompanionBotId(deviceId: string, sessionId: string, resourceBotId: string, needed: boolean): string {
  const userId = useCompanionRosterCache(needed && !resourceBotId);
  return resourceBotId || cachedBotIdForSession(userId, TEAMMATE_COLLECTION_ID, deviceId, sessionId);
}

export function useCompanionDisplayResource(deviceId: string, sessionId: string, resource: RemoteCollectionItem | null,
  enabled: boolean): RemoteCollectionItem | null {
  const userId = useCompanionRosterCache(enabled && !resource);
  if (!enabled) return null;
  if (resource) return resource;
  const botId = cachedBotIdForSession(userId, TEAMMATE_COLLECTION_ID, deviceId, sessionId);
  return botId ? cachedBotItem(userId, TEAMMATE_COLLECTION_ID, deviceId, botId) : null;
}

const IDLE_PHASE = { phase: null, turnId: '' } as const;

export function useCompanionWorkingLabel({ sessionId, deviceId, botId, active, messages, reconnectAttempt, recoveryLabel }: {
  sessionId: string; deviceId: string; botId: string; active: boolean;
  messages: readonly RemoteMessage[]; reconnectAttempt: RemoteSessionRunStatus['reconnectAttempt']; recoveryLabel?: string;
}) {
  const { t } = useTranslation();
  const activity = useSyncExternalStore(remoteSessionStore.subscribe, () => remoteSessionStore.getSessionLiveActivity(sessionId));
  const { phase: fallbackPhase, turnId } = useMemo(() => (active ? companionWorkingPhase(messages) : IDLE_PHASE), [active, messages]);
  const phase = readWorkingPhase(activity?.workingPhase) ?? (isCompactingWorkingStatus(activity?.compactDetail) ? 'compacting' : fallbackPhase);
  const shown = active && activity?.phase !== 'needs-interaction' && activity?.phase !== 'error' && activity?.phase !== 'completed' && (!!recoveryLabel || !!reconnectAttempt || phase !== null);
  const companionBotId = useCompanionBotId(deviceId, sessionId, botId, active);
  const copy = useCompanionGenerationCopy({ deviceId, botId: companionBotId, phase, active: shown && !recoveryLabel && !reconnectAttempt, turnId });
  if (!shown) return null;
  if (recoveryLabel) return recoveryLabel;
  if (!reconnectAttempt) return copy;
  const label = t(remoteRetryLabelKey(reconnectAttempt));
  return reconnectAttempt.attempt === undefined ? label : `${label} · ${reconnectAttempt.attempt}/${reconnectAttempt.maxAttempts}`;
}

export const COMPANION_STATUS_AVATAR_SIZE = 20;

export function CompanionWorkingStatus({ label, avatar, focused = true }: {
  label: string | null; avatar?: ReactNode; focused?: boolean;
}) {
  const styles = useThemedStyles(makeStyles);
  const lastLabel = useRef(label);
  useEffect(() => {
    if (label === lastLabel.current) return;
    lastLabel.current = label;
    if (label && focused && Platform.OS === 'ios') AccessibilityInfo.announceForAccessibilityWithOptions(label, { queue: true });
  }, [focused, label]);
  if (!label) return null;
  return <View style={styles.row} accessibilityLiveRegion="polite" testID="companion.workingStatus">
    {avatar ? <View style={styles.avatar}>{avatar}<CompanionPresenceRing active width={1.5} /></View> : null}
    <ThinkingDots />
    <WorkingStatusText text={label} style={styles.text} />
  </View>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 32, paddingHorizontal: spacing.xs },
  avatar: { flexShrink: 0, width: COMPANION_STATUS_AVATAR_SIZE, height: COMPANION_STATUS_AVATAR_SIZE },
  text: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
});
