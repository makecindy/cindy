import { BotGroupProcessEntries } from './BotGroupProcess';
import { TeammateProcess, useTeammateElapsedTitle } from './TeammateProcess';
import { BOT_GROUP_CLIENT_ID, readBotGroupProcessMessages, isBotGroupProcessMessageVisible, type BotGroupProcessMessage } from '@cindy/maker-shared/botGroupChat';
import { useRemoteSessionMessages } from './remoteSessionStore';
import { useCallback, useState, useSyncExternalStore, type ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { useTranslation } from 'react-i18next';
import type { BotGroupSpeakerActivity, BotGroupSpeaker } from '@cindy/maker-shared/botGroupChat';
import { Text } from '@/components/AppText';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { startFocusedTopicSubscription } from '@/device-link/focusedTopicSubscription';
import { useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, spacing, typeScale } from '@/theme/tokens';
import {
  BOT_GROUP_INLINE_AVATAR_SIZE,
  BotGroupAvatar,
  type BotGroupIdentity,
} from './BotGroupAvatars';
import { InteractionPanel } from './InteractionPanel';
import { remoteSessionStore, useSessionPendingInteractions } from './remoteSessionStore';
import type { PendingInteraction } from './types';

export function BotGroupSpeakerRow({ deviceId, avatar, identity, requesterName, sessionId, activity, online, executionStatus, stopping, executionId, inputClientId, groupId, startedAt, workStep, revealWaiting = true, autoExpand = true, headerAction, footer, onError }: {
  deviceId: string;
  autoExpand?: boolean;
  avatar: ReactNode;
  executionId?: string;
  inputClientId?: string;
  groupId?: string;
  startedAt?: number;
  workStep?: { position: number; total: number; task: string };
  identity: BotGroupIdentity;
  requesterName?: string;
  sessionId: string | null;
  activity: BotGroupSpeakerActivity;
  online: boolean;
  executionStatus?: BotGroupSpeaker['executionStatus'];
  stopping?: boolean;
  revealWaiting?: boolean;
  headerAction?: ReactNode;
  footer?: ReactNode;
  onError(message: string | null): void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { invoke, subscribe, unsubscribe } = useDeviceLinkActions();
  const lane = revealWaiting && executionStatus !== 'queued' ? sessionId ?? '' : '';
  useFocusEffect(useCallback(() => {
    if (!lane || !online) return;
    let cancelled = false;
    const offTopic = startFocusedTopicSubscription({ deviceId, owner: `bot-group-speaker:${lane}`, topic: `session:${lane}`, subscribe, unsubscribe });
    void remoteSessionStore.syncPendingInteractions(
      lane,
      deviceId,
      () => invoke<PendingInteraction[]>(deviceId, 'maker:get-pending-interactions', [lane]),
      () => !cancelled,
    ).catch(() => undefined);
    return () => { cancelled = true; offTopic(); };
  }, [deviceId, invoke, lane, online, subscribe, unsubscribe]));
  const pending = useSessionPendingInteractions(lane);
  const live = useSyncExternalStore(remoteSessionStore.subscribe, () => lane ? remoteSessionStore.getSessionLiveActivity(lane, deviceId) : null);
  const isStopping = stopping || executionStatus === 'stopping';
  const waiting = !isStopping && (pending.length > 0 || live?.phase === 'needs-interaction' || executionStatus === 'needs_input');
  const requester = requesterName?.trim();
  const hasElapsed = executionStatus !== 'queued' && startedAt !== undefined && Number.isFinite(startedAt) && startedAt > 0;
  const elapsedTitle = useTeammateElapsedTitle(true, hasElapsed ? startedAt : undefined);
  const label = isStopping ? t('groupChat.speaking.stopping')
    : executionStatus === 'queued' ? t('groupChat.speaking.queued')
    : activity === 'planning'
    ? t('groupChat.speaking.planning')
    : t('chat.teammateProcess.processing');
  const status = waiting ? t(revealWaiting ? 'groupChat.waitingConfirm' : 'groupChat.waitingForOwner', { name: '' }).trim()
    : isStopping || executionStatus === 'queued' || activity === 'planning' ? label
    : hasElapsed ? elapsedTitle
    : null;
  const requesterLabel = requester
    ? t(status === null ? 'groupChat.progress.replyingTo' : 'groupChat.progress.replyTo', { person: requester })
    : null;
  const fallbackStatus = status ?? (requesterLabel ? null : elapsedTitle);
  const subtitleLabel = [requesterLabel, fallbackStatus].filter(Boolean).join(' ');
  const spokenState = waiting
    ? [requesterLabel, t(revealWaiting ? 'groupChat.waitingConfirm' : 'groupChat.waitingForOwner', { name: identity.name })].filter(Boolean).join(', ')
    : requesterLabel
      ? [requesterLabel, status && !hasElapsed ? status : null].filter(Boolean).join(', ')
      : label;
  return <View style={styles.row} testID="botGroup.speaking" accessibilityLabel={`${identity.name}, ${spokenState}`}>
    {avatar}
    <View style={styles.body}>
      <View style={styles.header} testID="botGroup.speaking.header">
        <Text numberOfLines={1} ellipsizeMode="tail" style={styles.processName}>{identity.name}</Text>
        {headerAction ? <View style={styles.headerAction}>{headerAction}</View> : null}
      </View>
      <View style={styles.subtitle}>
        <TeammateProcess id={`group-process:${executionId ?? lane}`} running compact autoExpand={autoExpand}
          expandable={!!lane || !!workStep}
          title={subtitleLabel}
          titleContent={<Text style={styles.processState}>{requesterLabel ?? fallbackStatus}</Text>}
          titleAccessory={requesterLabel && fallbackStatus ? <Text numberOfLines={1} style={styles.processState}>{fallbackStatus}</Text> : undefined}>
          {workStep ? <Text style={styles.statusText}>{t('groupChat.progress.step', { step: workStep.position, total: workStep.total })} · {workStep.task}</Text> : null}
          {lane && groupId && executionId ? <BotGroupLiveNotes key={`${deviceId}:${lane}:${executionId}`} deviceId={deviceId} sessionId={lane}
            clientId={inputClientId ?? BOT_GROUP_CLIENT_ID.memberTurn(groupId, executionId, identity.botId)}
            groupId={groupId} executionId={executionId} since={startedAt} running={!waiting && !isStopping} />
            : live?.compactDetail?.trim() && !/^(?:NO_REPLY|SILENT)$/i.test(live.compactDetail.trim())
              ? <Text style={styles.statusText}>{live.compactDetail}</Text> : null}
        </TeammateProcess>
      </View>
      {revealWaiting && pending.length > 0 && lane ? <InteractionPanel embedded companion
        companionIdentity={{ name: identity.name, avatar: <BotGroupAvatar deviceId={deviceId} identity={identity} size={BOT_GROUP_INLINE_AVATAR_SIZE} online={online} /> }}
        deviceId={deviceId} sessionId={lane} interactions={pending} onError={onError} />
        : null}
      {footer ? <View style={styles.actions}>{footer}</View> : null}
    </View>
  </View>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm },
  body: { flex: 1, minWidth: 0 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm, minHeight: 44 },
  headerAction: { flexShrink: 0, marginLeft: 'auto' },
  subtitle: { marginTop: 2 },
  processName: { flexShrink: 1, minWidth: 0, color: colors.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.regular },
  processState: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  actions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: spacing.xs },
  statusText: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
});

function BotGroupLiveNotes({ deviceId, sessionId, clientId, groupId, executionId, since, running }: {
  deviceId: string; sessionId: string; clientId: string; groupId: string; executionId: string; since?: number; running: boolean;
}) {
  const { invoke } = useDeviceLinkActions();
  const messages = useRemoteSessionMessages(sessionId);
  const [history, setHistory] = useState<BotGroupProcessMessage[]>([]);
  useFocusEffect(useCallback(() => {
    let cancelled = false;
    const lease = remoteSessionStore.acquireSessionMessageWork(sessionId, true);
    setHistory([]);
    void readBotGroupProcessMessages({ sessionId, clientId, groupId, executionId }, cursor => invoke<BotGroupProcessMessage[]>(deviceId,
      'local-db:messages:around-client-id', [sessionId, cursor, { radius: 80 }]), () => cancelled)
      .then(notes => { if (!cancelled) setHistory(notes); }).catch(() => { });
    return () => { cancelled = true; lease.release(); };
  }, [deviceId, sessionId, clientId, groupId, executionId, invoke]));
  const start = messages.findIndex(message => message.clientId === clientId);
  const live = messages.slice(start >= 0 ? start + 1 : 0).filter(message => {
    return isBotGroupProcessMessageVisible(message)
      && (start >= 0 || since !== undefined && Date.parse(message.createdAt) >= since);
  });
  const merged = [...new Map([...history, ...live].map(message => [message.clientId, message])).values()];
  return <BotGroupProcessEntries messages={merged} id={`group-process:${executionId}`} deviceId={deviceId} sessionId={sessionId} running={running} />;
}
