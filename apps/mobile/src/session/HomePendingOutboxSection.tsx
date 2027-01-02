import React, { useMemo, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, StyleSheet, View } from 'react-native';
import { Text } from '@/components/AppText';
import { fontWeight, radius, spacing, textStyles, useThemedStyles, type ThemeColors } from '@/theme';
import {
  getCurrentMobileOutboxRecords,
  mobileDurableOutbox,
} from './mobileDurableOutbox';
import {
  selectPendingHomeOutboxEntries,
  type PendingHomeOutboxEntry,
  type PendingHomeOutboxPhase,
} from './pendingHomeOutboxEntries';

export interface HomePendingOutboxSectionProps {
  accountKey: string;
  formalSessionIds?: ReadonlySet<string>;
  formalSessionKeys?: ReadonlySet<string>;
  deviceIdFilter?: string;
  onOpenEntry: (entry: PendingHomeOutboxEntry) => void;
}

const PHASE_LABEL_KEY: Record<PendingHomeOutboxPhase, string> = {
  pending: 'pendingOutbox.pending',
  uploading: 'pendingOutbox.uploading',
  creating: 'pendingOutbox.creating',
  failed: 'pendingOutbox.failed',
};

function subscribeOutbox(listener: () => void): () => void {
  return mobileDurableOutbox.subscribe(listener);
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    container: {
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.xs,
      gap: spacing.xs,
    },
    row: {
      borderRadius: radius.container,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      backgroundColor: colors.surface,
    },
    title: {
      ...textStyles.bodySmall,
      fontWeight: fontWeight.medium,
      color: colors.textPrimary,
    },
    meta: {
      ...textStyles.caption,
      color: colors.textSecondary,
      marginTop: spacing.xs,
    },
  });

/**
 * Renders independent, user-recoverable pending new-session entries derived
 * strictly from the current account durable outbox without mutating formal
 * visibleSessions or mobileHomeListCache.
 */
export function HomePendingOutboxSection({
  accountKey,
  formalSessionIds,
  formalSessionKeys,
  deviceIdFilter,
  onOpenEntry,
}: HomePendingOutboxSectionProps) {
  const { t } = useTranslation('home');
  const styles = useThemedStyles(createStyles);
  const records = useSyncExternalStore(
    subscribeOutbox,
    getCurrentMobileOutboxRecords,
    getCurrentMobileOutboxRecords,
  );

  const entries = useMemo(
    () =>
      selectPendingHomeOutboxEntries({
        records,
        accountKey,
        formalSessionIds,
        formalSessionKeys,
        deviceIdFilter,
      }),
    [records, accountKey, formalSessionIds, formalSessionKeys, deviceIdFilter],
  );

  if (entries.length === 0) return null;

  return (
    <View testID="home-pending-outbox-section" style={styles.container}>
      {entries.map((entry) => {
        const phaseLabel = t(PHASE_LABEL_KEY[entry.phase]);
        return (
          <Pressable
            key={`${entry.deviceId}:${entry.sessionId}`}
            testID={`home-pending-outbox-row-${entry.sessionId}`}
            accessibilityRole="button"
            accessibilityLabel={`${entry.title || entry.sessionId} ${phaseLabel}`}
            onPress={() => onOpenEntry(entry)}
            style={styles.row}
          >
            <Text numberOfLines={1} style={styles.title}>
              {entry.title || entry.sessionId}
            </Text>
            <Text numberOfLines={1} style={styles.meta}>
              {entry.deviceName ? `${entry.deviceName} · ${phaseLabel}` : phaseLabel}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
