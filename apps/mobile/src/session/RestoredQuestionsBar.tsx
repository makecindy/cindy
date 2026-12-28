import { useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { isRestoredQuestionAlreadyAnswered } from '@cindy/maker-shared/interaction';
import { classifySyncErrorCode, type SyncErrorCode } from '@/debug/syncErrorCode';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from 'lucide-react-native';
import { Text } from '@/components/AppText';
import { iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { AskUserHistoryCard, type AskUserFollowUpSubmission } from './AskUserHistoryCard';
import { restoredAskUserCard } from './messageNormalize';
import type { RemoteMessage } from './types';

type LoadedCard = {
  clientId: string;
  askedAt: string | null;
  card: NonNullable<ReturnType<typeof restoredAskUserCard>> | null;
};

const REFUSED_FOLLOW_UP_CODES = new Set<SyncErrorCode>([
  'SYNC_PRECONDITION_FAILED', 'SYNC_PERMISSION_DENIED', 'SYNC_ACCESS_REVOKED', 'SYNC_INVALID_PARAMS', 'SYNC_BAD_REQUEST',
  'SYNC_NOT_FOUND', 'SYNC_CHANNEL_NOT_ALLOWED', 'SYNC_VERSION_MISMATCH', 'SYNC_PAYLOAD_TOO_LARGE', 'SYNC_RATE_LIMITED',
  'SYNC_AUTH_EXPIRED', 'SYNC_REMOTE_DISABLED',
]);

export type RestoredFollowUpFailure = 'handled' | 'refused' | 'unconfirmed';

export function restoredFailureStillNeedsNotice(latestRestoredIds: readonly string[] | undefined, clientId: string): boolean {
  return !latestRestoredIds || latestRestoredIds.includes(clientId);
}

export function settleRestoredFollowUpFailure(
  error: unknown,
  onAlreadyHandled: () => void,
  onRefused: () => void,
  onUnconfirmed: () => void,
): void {
  if (isRestoredQuestionAlreadyAnswered(error)) onAlreadyHandled();
  else if (REFUSED_FOLLOW_UP_CODES.has(classifySyncErrorCode(error))) onRefused();
  else onUnconfirmed();
}

export async function readRestoredQuestionRow({ sessionId, clientId, around, hasLocalRow, merge }: {
  sessionId: string;
  clientId: string;
  around: (sessionId: string, clientId: string, opts: { radius: number }) => Promise<RemoteMessage[]>;
  hasLocalRow: (clientId: string) => boolean;
  merge: (row: RemoteMessage) => void;
}): Promise<RemoteMessage | null> {
  const rows = await around(sessionId, clientId, { radius: 0 });
  const row = rows.find((item) => item.sessionId === sessionId && item.clientId === clientId && item.role === 'ask_user');
  if (row && hasLocalRow(clientId)) merge(row);
  return row ?? null;
}

export function RestoredQuestionsBar({
  sessionId,
  deviceId,
  clientIds,
  batch,
  liveQuestionActive,
  load,
  recheck,
  onFollowUp,
  onDismiss,
  onNotice,
  onDetachedFailure,
  onDismissed,
}: {
  sessionId: string;
  deviceId?: string;
  clientIds: readonly string[];
  batch?: string;
  liveQuestionActive: boolean;
  load: (clientId: string) => Promise<RemoteMessage | null>;
  recheck: () => Promise<readonly string[] | undefined>;
  onFollowUp: (submission: AskUserFollowUpSubmission, report: (failure: RestoredFollowUpFailure) => void) => Promise<boolean>;
  onDismiss: (batch: string) => Promise<boolean>;
  onNotice: (message: string) => void;
  onDetachedFailure: (clientId: string) => void;
  onDismissed: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { height } = useWindowDimensions();
  const [collapsed, setCollapsed] = useState<boolean | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [closing, setClosing] = useState(false);
  const [cards, setCards] = useState<LoadedCard[]>([]);
  const [attempt, setAttempt] = useState(0);
  const key = clientIds.join('\u0000');

  useEffect(() => {
    let current = true;
    void Promise.all(clientIds.map(async (clientId): Promise<LoadedCard | null> => {
      const message = await load(clientId).catch(() => undefined);
      if (message === undefined) return { clientId, askedAt: null, card: null };
      const card = message ? restoredAskUserCard(message) : null;
      return message && card ? { clientId, askedAt: message.createdAt, card } : null;
    })).then((loaded) => {
      if (current) setCards(loaded.filter((card): card is LoadedCard => card !== null));
    });
    return () => { current = false; };
  }, [key, sessionId, attempt]);
  const [cardNotices, setCardNotices] = useState<Readonly<Record<string, string>>>({});
  const setCardNotice = (clientId: string, message: string | null) => setCardNotices((notices) => {
    if (message === null && !(clientId in notices)) return notices;
    const next = { ...notices };
    if (message === null) delete next[clientId];
    else next[clientId] = message;
    return next;
  });
  useEffect(() => { setCardNotices({}); }, [sessionId, batch]);
  useEffect(() => {
    setCardNotices((notices) => Object.fromEntries(Object.entries(notices).filter(([clientId]) => clientIds.includes(clientId))));
  }, [key]);
  const clientIdsRef = useRef(clientIds);
  clientIdsRef.current = clientIds;
  const cardsRef = useRef(cards);
  cardsRef.current = cards;
  const shownRef = useRef<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  if (!cards.length) return null;
  const expanded = collapsed === null ? !liveQuestionActive : !collapsed;
  const total = cards.length;
  const index = Math.max(0, cards.findIndex((entry) => entry.clientId === selected));
  const current = cards[index]!;
  shownRef.current = current.clientId;
  const timeFormat = new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' });
  const Chevron = expanded ? ChevronUp : ChevronDown;
  const step = (delta: number) => setSelected(cards[(index + delta + total) % total]!.clientId);
  const dropCard = (clientId: string) => {
    setCardNotice(clientId, null);
    setCards((loaded) => loaded.filter((item) => item.clientId !== clientId));
  };

  const submit = async (entry: LoadedCard, submission: AskUserFollowUpSubmission) => {
    setCardNotice(entry.clientId, null);
    let latest: readonly string[] | undefined;
    try {
      latest = await recheck();
    } catch {
      setCardNotice(entry.clientId, t('interaction.panel.restoredVerifyFailed'));
      return false;
    }
    if (!latest?.includes(entry.clientId)) {
      dropCard(entry.clientId);
      onNotice(t('interaction.panel.restoredStale'));
      return false;
    }
    const next = cards[cards.findIndex((item) => item.clientId === entry.clientId) + 1];
    const accepted = await onFollowUp(submission, (failure) => {
      if (!mounted.current) {
        if (failure !== 'handled') onDetachedFailure(entry.clientId);
        return;
      }
      if (failure === 'handled') {
        dropCard(entry.clientId);
        onNotice(t('interaction.panel.restoredStale'));
        return;
      }
      if (!clientIdsRef.current.includes(entry.clientId)) return;
      const message = t(failure === 'refused' ? 'interaction.panel.restoredSendFailed' : 'interaction.panel.restoredSendUnconfirmed');
      setCardNotice(entry.clientId, message);
      const position = cardsRef.current.findIndex((item) => item.clientId === entry.clientId);
      if (shownRef.current === entry.clientId || position < 0) return;
      onNotice(`${t('interaction.panel.restoredPage', { index: position + 1, total: cardsRef.current.length })} · ${message}`);
    });
    if (accepted && next) setSelected(next.clientId);
    return accepted;
  };

  const close = async () => {
    if (!batch || closing) return;
    setClosing(true);
    try {
      if (await onDismiss(batch)) onDismissed();
      else onNotice(t('interaction.panel.restoredStale'));
    } finally {
      setClosing(false);
    }
  };

  return (
    <View style={styles.container} testID="session.restoredQuestions">
      <View style={styles.header}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={expanded ? t('interaction.panel.restoredCollapse') : t('interaction.panel.restoredExpand')}
          accessibilityState={{ expanded }}
          onPress={() => setCollapsed(expanded)}
          style={styles.toggle}
          testID="session.restoredQuestions.toggle"
        >
          <Chevron color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
          <Text numberOfLines={1} style={styles.title}>{t('interaction.panel.restoredTitle', { count: total })}</Text>
          <View style={styles.dot} testID="session.restoredQuestions.dot" />
        </Pressable>
        {batch ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('interaction.panel.restoredDismiss')}
            accessibilityHint={t('interaction.panel.restoredDismissHint')}
            disabled={closing}
            onPress={() => { void close(); }}
            style={styles.close}
            testID="session.restoredQuestions.close"
          >
            <Text style={styles.closeText}>{t('interaction.panel.restoredDismiss')}</Text>
          </Pressable>
        ) : null}
      </View>
      {expanded ? (
        <ScrollView
          style={[styles.body, { maxHeight: Math.max(200, Math.round(height * 0.45)) }]}
          contentContainerStyle={styles.bodyContent}
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
        >
          <View style={styles.metaRow}>
            <Text numberOfLines={1} style={styles.askedAt}>
              {current.askedAt === null ? '' : t('interaction.panel.restoredAskedAt', { time: timeFormat.format(new Date(current.askedAt)) })}
            </Text>
            {total > 1 ? (
              <View style={styles.pager} testID="session.restoredQuestions.pager">
                <Pressable accessibilityRole="button" accessibilityLabel={t('interaction.panel.restoredPrevious')}
                  hitSlop={8} onPress={() => step(-1)} style={styles.pageButton}>
                  <ChevronLeft color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                </Pressable>
                <Text style={styles.pageText}>{t('interaction.panel.restoredPage', { index: index + 1, total })}</Text>
                <Pressable accessibilityRole="button" accessibilityLabel={t('interaction.panel.restoredNext')}
                  hitSlop={8} onPress={() => step(1)} style={styles.pageButton}>
                  <ChevronRight color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                </Pressable>
              </View>
            ) : null}
          </View>
          <View testID="session.restoredQuestions.card">
            {current.card ? (
              <AskUserHistoryCard
                key={current.clientId}
                sessionId={sessionId}
                deviceId={deviceId}
                requestId={current.card.requestId}
                classification={current.card.classification}
                restored
                notice={cardNotices[current.clientId] ?? null}
                onAnswerChange={() => setCardNotice(current.clientId, null)}
                onFollowUp={(submission) => submit(current, submission)}
              />
            ) : (
              <View style={styles.unavailable} testID="session.restoredQuestions.unavailable">
                <Text style={styles.unavailableText}>{t('interaction.panel.restoredLoadFailed')}</Text>
                <Pressable accessibilityRole="button" onPress={() => setAttempt((value) => value + 1)}
                  style={styles.retry} testID="session.restoredQuestions.retry">
                  <Text style={styles.closeText}>{t('interaction.panel.restoredRetry')}</Text>
                </Pressable>
              </View>
            )}
          </View>
        </ScrollView>
      ) : null}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    container: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      marginBottom: spacing.sm,
      marginHorizontal: spacing.md,
    },
    header: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.sm,
      minHeight: 44,
      paddingHorizontal: spacing.sm,
    },
    toggle: {
      alignItems: 'center',
      flex: 1,
      flexDirection: 'row',
      gap: spacing.xs,
      minHeight: 44,
      minWidth: 0,
    },
    title: {
      color: colors.textPrimary,
      flexShrink: 1,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
    },
    dot: {
      backgroundColor: colors.statusAwaiting,
      borderRadius: radius.pill,
      height: 8,
      width: 8,
    },
    close: {
      justifyContent: 'center',
      minHeight: 44,
      paddingHorizontal: spacing.sm,
    },
    closeText: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
    },
    body: {
      borderTopColor: colors.border,
      borderTopWidth: StyleSheet.hairlineWidth,
    },
    bodyContent: { gap: spacing.sm, padding: spacing.sm },
    metaRow: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm, justifyContent: 'space-between' },
    askedAt: {
      color: colors.textTertiary,
      flexShrink: 1,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
    },
    pager: { alignItems: 'center', flexDirection: 'row', gap: spacing.xs },
    pageButton: { alignItems: 'center', justifyContent: 'center', minHeight: 32, minWidth: 32 },
    pageText: {
      color: colors.textSecondary,
      fontSize: typeScale.caption,
      fontVariant: ['tabular-nums'],
      lineHeight: lineHeight.caption,
    },
    unavailable: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm, justifyContent: 'space-between' },
    unavailableText: {
      color: colors.textSecondary,
      flex: 1,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
    },
    retry: { justifyContent: 'center', minHeight: 44, paddingHorizontal: spacing.sm },
  });
