import { useCallback, useMemo, useRef, useState } from 'react';
import type { ResolveChatServerMedia } from '@/chat/chatServerClient';
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native';
import { ChevronRight, CornerDownRight, Lock, MoreHorizontal, Pencil, Unlock } from 'lucide-react-native';
import { Stack } from 'expo-router';
import { useTranslation } from 'react-i18next';
import type { BotGroupAttachment, BotGroupMessageView, BotGroupThreadShareView } from '@cindy/maker-shared/botGroupChat';
import { Text } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { SessionActionSheetFrame } from './SessionActionSheetFrame';
import { ChatThreadSummary } from './ChatThreadSummary';
import { BotGroupAvatar } from './BotGroupAvatars';
import type { BotGroupIdentityLookup } from './BotGroupPlan';
import { BotGroupMessageAttachments } from './BotGroupMessageAttachments';
import { useTriggerMessageLongPress } from './botGroupMessageGestureContext';
import { BotGroupMarkdownText } from './BotGroupMessageText';
import { GroupPluginCard } from './GroupPluginShare';
import { useGroupPluginPreview, useGroupPluginSummary } from './useGroupPluginPreview';
import { groupPluginSummary } from '@cindy/maker-shared/botGroupChat';
import type { BotGroupMentionContext } from './botGroupMentions';
import type { ResolveRemoteMediaFn } from './remoteMedia';

type BotGroupThreadSummary = Pick<BotGroupMessageView, 'replyCount' | 'threadPreview'>;

export function BotGroupThreadEntry({ message, summary, topicExcerpt, identityFor, onPress }: {
  message: BotGroupMessageView; summary?: BotGroupThreadSummary; topicExcerpt?: string; identityFor: BotGroupIdentityLookup; onPress(): void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const triggerMessageLongPress = useTriggerMessageLongPress();
  const replyCount = summary?.replyCount ?? message.replyCount ?? (message.threadShare ? 1 : 0);
  const threadPreview = summary?.threadPreview ?? message.threadPreview ?? message.threadShare?.threadPreview;
  const topicLabel = useGroupPluginSummary(topicExcerpt ?? '');
  const responders = threadPreview?.responders ?? threadPreview?.replies ?? [];
  const fromTopic = !!message.threadShare;
  return <ChatThreadSummary compact pill={fromTopic}
    leadingIcon={fromTopic ? <CornerDownRight size={iconSize.xs} strokeWidth={iconStroke.regular} color={colors.textTertiary} /> : undefined}
    leadingLabel={fromTopic ? t('groupChat.thread.repliedToTopic') : undefined}
    leadingTestID={fromTopic ? 'botGroup.thread.shareOrigin' : undefined}
    topicExcerpt={fromTopic ? topicLabel || undefined : undefined}
    replyCount={replyCount}
    trailing={<ChevronRight size={iconSize.xs} strokeWidth={iconStroke.regular} color={colors.textTertiary} />}
    avatars={fromTopic ? [] : responders.slice(0, 3).map(reply => <BotGroupAvatar key={reply.id} deviceId="" online identity={identityFor(reply.authorBotId ?? '', reply.authorName)} size={iconSize.md} />)}
    onPress={onPress} onLongPress={fromTopic ? (triggerMessageLongPress ?? undefined) : undefined} testID={`botGroup.thread.${message.id}`}
    accessibilityHint={threadPreview?.replies.map(reply => `${reply.authorName}: ${groupPluginSummary(reply.text, t('plugins.title'))}`).join(' · ')} />;
}

export function BotGroupThreadFollow({ nativeHeader = false, following: saved, online, onChange, onError, onRenameTopic, onToggleLockTopic, topicLocked = false }: {
  nativeHeader?: boolean; following?: boolean; online: boolean; onChange?: (value: boolean) => Promise<boolean>; onError(error: unknown): void;
  onRenameTopic?: () => void; onToggleLockTopic?: () => void; topicLocked?: boolean;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const [chosen, setChosen] = useState<boolean | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const pendingAction = useRef<(() => void) | null>(null);
  const saving = useRef(false);
  const wanted = useRef<boolean | null>(null);
  const following = !onChange || saved === undefined ? undefined : chosen ?? saved;
  const label = t(following ? 'groupChat.thread.following' : 'groupChat.thread.follow');
  const disabled = following === undefined || !online;
  const hasMoreActions = Boolean(onRenameTopic || onToggleLockTopic);
  const toggle = () => {
    if (disabled || !onChange) return;
    const next = !following;
    setChosen(next); wanted.current = next;
    if (saving.current) return;
    saving.current = true;
    void (async () => {
      let sent: boolean | null = null;
      try {
        while (wanted.current !== null && wanted.current !== sent) { sent = wanted.current; await onChange(sent); }
      } catch (error) { onError(error); }
      finally {
        saving.current = false; wanted.current = null; setChosen(null);
      }
    })();
  };
  const triggerMenuAction = (action: () => void) => {
    pendingAction.current = action;
    setMenuOpen(false);
  };
  if (nativeHeader) {
    if (following === undefined && !hasMoreActions) return null;
    return <Stack.Toolbar placement="right">
      {following === undefined ? null : <Stack.Toolbar.Button icon={following ? 'bell.fill' : 'bell'}
        accessibilityLabel={label} selected={following} disabled={disabled} onPress={toggle}>{label}</Stack.Toolbar.Button>}
      {hasMoreActions ? (
        <Stack.Toolbar.Menu icon="ellipsis" title={t('groupChat.thread.moreActions')}>
          {onRenameTopic ? (
            <Stack.Toolbar.MenuAction key="renameTopic" icon="pencil" disabled={!online} onPress={onRenameTopic}>
              {t('groupChat.thread.renameTopic')}
            </Stack.Toolbar.MenuAction>
          ) : null}
          {onToggleLockTopic ? (
            <Stack.Toolbar.MenuAction key="lockTopic" icon={topicLocked ? 'lock.open' : 'lock'} disabled={!online} onPress={onToggleLockTopic}>
              {t(topicLocked ? 'groupChat.thread.unlockTopic' : 'groupChat.thread.lockTopic')}
            </Stack.Toolbar.MenuAction>
          ) : null}
        </Stack.Toolbar.Menu>
      ) : null}
    </Stack.Toolbar>;
  }
  if (following === undefined && !hasMoreActions) return null;
  return (
    <View style={styles.headerActions}>
      {following !== undefined ? (
        <MainWindowActionButton density="compact" action={{ label, active: following,
          disabled, testID: 'botGroup.thread.follow', onPress: toggle }} />
      ) : null}
      {hasMoreActions ? (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('groupChat.thread.moreActions')}
            disabled={!online}
            hitSlop={spacing.xs}
            onPress={() => setMenuOpen(true)}
            style={({ pressed }) => [styles.moreButton, !online && styles.moreButtonDisabled, pressed && styles.moreButtonPressed]}
            testID="botGroup.thread.moreButton"
          >
            <MoreHorizontal size={iconSize.md} strokeWidth={iconStroke.regular} color={online ? colors.textPrimary : colors.textTertiary} />
          </Pressable>
          <SessionActionSheetFrame
            visible={menuOpen}
            onClose={() => setMenuOpen(false)}
            onClosed={() => {
              const next = pendingAction.current;
              pendingAction.current = null;
              next?.();
            }}
          >
            <View style={styles.moreSheet} testID="botGroup.thread.moreSheet">
              {onRenameTopic ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={!online}
                  onPress={() => triggerMenuAction(onRenameTopic)}
                  style={({ pressed }) => [styles.moreSheetItem, pressed && styles.moreSheetItemPressed]}
                  testID="botGroup.thread.more.renameTopic"
                >
                  <Pencil size={iconSize.md} strokeWidth={iconStroke.regular} color={online ? colors.textPrimary : colors.textTertiary} />
                  <Text style={styles.moreSheetLabel}>{t('groupChat.thread.renameTopic')}</Text>
                </Pressable>
              ) : null}
              {onToggleLockTopic ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={!online}
                  onPress={() => triggerMenuAction(onToggleLockTopic)}
                  style={({ pressed }) => [styles.moreSheetItem, pressed && styles.moreSheetItemPressed]}
                  testID="botGroup.thread.more.lockTopic"
                >
                  {topicLocked
                    ? <Unlock size={iconSize.md} strokeWidth={iconStroke.regular} color={online ? colors.textPrimary : colors.textTertiary} />
                    : <Lock size={iconSize.md} strokeWidth={iconStroke.regular} color={online ? colors.textPrimary : colors.textTertiary} />}
                  <Text style={styles.moreSheetLabel}>{t(topicLocked ? 'groupChat.thread.unlockTopic' : 'groupChat.thread.lockTopic')}</Text>
                </Pressable>
              ) : null}
            </View>
          </SessionActionSheetFrame>
        </>
      ) : null}
    </View>
  );
}

export function BotGroupThreadShare({ groupId, deviceId, historyRevision, share, mentionContext, resolveMedia, resolveServerMedia, onRetry, messageKey, messageId, onOpenDiagram, interactive = true, active = true, selectable = false, pluginShares }: {
  pluginShares?: boolean;
  deviceId?: string;
  groupId?: string;
  historyRevision?: string;
  messageKey?: string; messageId?: string;
  share: BotGroupThreadShareView; resolveMedia: ResolveRemoteMediaFn;
  onOpenDiagram?: (source: string) => void; interactive?: boolean; active?: boolean; selectable?: boolean;
  mentionContext?: BotGroupMentionContext;
  resolveServerMedia?: ResolveChatServerMedia; onRetry?(): void;
}) {
  const { t } = useTranslation(); const styles = useThemedStyles(makeStyles); const { colors } = useTheme();
  const [attachmentOpenRequest, setAttachmentOpenRequest] = useState<{ id: string; nonce: number } | null>(null);
  const preview = useGroupPluginPreview(share.content, !!pluginShares && share.status === 'available'
    && (share.authorKind === 'user' || share.authorKind === 'bot'), share.pluginCard, active, deviceId);
  const content = preview?.caption ?? share.content;
  const inlineAttachmentIds = useMemo(
    () => (share.status === 'available' && share.attachments.length ? new Set(share.attachments.map(item => item.id)) : undefined),
    [share],
  );
  const openInlineAttachment = useCallback((id: string) => {
    setAttachmentOpenRequest(prev => ({ id, nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);
  return (
    <View style={styles.share} testID="botGroup.thread.share">
      {share.status === 'loading' ? <View style={styles.entry}><ActivityIndicator color={colors.textSecondary} /><Text style={styles.note}>{t('groupChat.thread.sourceLoading')}</Text>{onRetry ? <MainWindowActionButton density="compact" action={{ label: t('groupChat.settings.retry'), onPress: onRetry }} /> : null}</View>
        : share.status === 'unavailable' ? <Text style={styles.note}>{t('groupChat.thread.sourceUnavailable')}</Text>
        : <>
          <Text numberOfLines={1} style={styles.shareAuthor}>
            {share.authorName}{share.edited ? ` · ${t('groupChat.thread.edited')}` : ''}
          </Text>
          {share.attachments.length ? <BotGroupMessageAttachments messageId={share.messageId} roomId={groupId} historyRevision={historyRevision} attachments={share.attachments} align="left" onResolveRemoteMedia={resolveMedia} resolveServerMedia={resolveServerMedia} openRequest={attachmentOpenRequest} /> : null}
          {content ? <BotGroupMarkdownText readOnly selectable={selectable} messageKey={messageKey} messageId={messageId} richContent active={active} interactive={interactive} inlineAttachmentIds={inlineAttachmentIds} onOpenInlineAttachment={inlineAttachmentIds ? openInlineAttachment : undefined} onOpenDiagram={onOpenDiagram} content={content} authorKind={share.authorKind} mentionContext={mentionContext} /> : null}
          {preview ? <GroupPluginCard {...preview} deviceId={deviceId} active={active} interactive={interactive} /> : null}
        </>}
    </View>
  );
}

export function BotGroupThreadPosted({ messageId, shared, onPress }: {
  messageId: string; shared: { messageId: string | null; bySelf: boolean }; onPress(): void;
}) {
  const { t } = useTranslation(); const styles = useThemedStyles(makeStyles); const { colors } = useTheme();
  return <Pressable onPress={onPress} disabled={!shared.messageId} accessibilityRole="button" hitSlop={spacing.xs} style={styles.postedEntry} testID={`botGroup.thread.shared.${messageId}`}>
    <CornerDownRight size={iconSize.xs} color={colors.textTertiary} /><Text style={styles.postedNote}>{t(shared.bySelf ? 'groupChat.thread.postedSelf' : 'groupChat.thread.postedOther')}</Text>
  </Pressable>;
}
const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  entry: { minHeight: 44, flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: spacing.sm },
  shareAuthor: { fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium, color: colors.textSecondary },
  note: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, color: colors.textSecondary },
  postedEntry: { minHeight: 36, flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  postedNote: { flexShrink: 1, fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, color: colors.textTertiary },
  share: { gap: spacing.xs },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  moreButton: {
    width: 32,
    height: 32,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  moreButtonPressed: { backgroundColor: colors.surfaceChip },
  moreButtonDisabled: { opacity: 0.45 },
  moreSheet: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    paddingVertical: spacing.xs,
  },
  moreSheetItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: 48,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  moreSheetItemPressed: { backgroundColor: colors.surfaceChip },
  moreSheetLabel: {
    color: colors.textPrimary,
    fontSize: typeScale.body,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.body,
  },
});
