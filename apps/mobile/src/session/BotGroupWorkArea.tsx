import { type ReactNode, useCallback, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { Square } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { canStopBotGroupSpeaker, type BotGroupRemoteChatData, type BotGroupSpeaker } from '@cindy/maker-shared/botGroupChat';
import { interleaveBotGroupWork } from '@cindy/maker-shared/botGroupPresentation';
import { isControllableDevice } from '@cindy/maker-shared/device-list';
import { isScopedPeer } from '@cindy/device-link';
import { useAuth } from '@/auth/AuthContext';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { getRemoteResource } from '@/device-link/remoteResources';
import { startFocusedTopicSubscription } from '@/device-link/focusedTopicSubscription';
import { BOT_GROUP_CLIENT_PRIMITIVES, botGroupChatDataFromResource, botGroupResourceRef } from './botGroupRemote';

import { BotGroupSpeakerRow } from './BotGroupSpeakerRow';
import { BOT_GROUP_MESSAGE_AVATAR_SIZE, type BotGroupIdentity } from './BotGroupAvatars';
import { BotGroupAuthorAvatar } from './BotGroupAuthorAvatar';
import { Text } from '@/components/AppText';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';

export interface BotGroupWorkRow { key: string; executionId?: string; sourceMessageId?: string; startedAt?: number; timelineAt?: number; node: ReactNode }
const EMPTY_WORK_ROWS: BotGroupWorkRow[] = [];

export function BotGroupWorkArea({ group, deviceId, online, identityFor, onMentionMember, onStop, stopping = false, onError, children, enabled = true }: {
  enabled?: boolean;
  children?: (rows: BotGroupWorkRow[]) => ReactNode;
  group: BotGroupRemoteChatData; deviceId: string; online: boolean;
  identityFor(botId: string, name: string): BotGroupIdentity;
  onMentionMember?(botId: string): void;
  onStop?(scope?: 'all'): Promise<void>;
  stopping?: boolean;
  onError(message: string | null): void;
}) {
  const { accountGeneration } = useAuth();
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { invoke, openLink, readDeviceList, rosterVersion, connectionEpoch, presenceVersion, getPresenceAvailability, subscribe, unsubscribe, onRemoteResourceChanged } = useDeviceLink();
  const candidates = (enabled && group.round.status === 'running' ? group.round.speakers : []).flatMap(speaker => {
    const member = group.members.find(member => member.botId === speaker.botId);
    if (member?.assistant && speaker.isSelfRequested === true && speaker.executionId
      && !speaker.stopping && speaker.executionStatus !== 'queued' && speaker.executionStatus !== 'stopping') {
      return [{ executionId: speaker.executionId, deviceId: '', assistant: true, sessionId: speaker.sessionId }];
    }
    return !speaker.sessionId && speaker.executionId && member?.isOwned && member.homeDeviceId
      ? [{ executionId: speaker.executionId, deviceId: member.homeDeviceId, assistant: false, sessionId: null }] : [];
  });
  const scope = JSON.stringify([accountGeneration, group.id, deviceId, rosterVersion, connectionEpoch, presenceVersion, candidates]);
  const [resolved, setResolved] = useState<{ scope: string; targets: Map<string, { deviceId: string; sessionId: string; botId: string; inputClientId?: string }> }>();
  useFocusEffect(useCallback(() => {
    if (!online || !candidates.length) return;
    let cancelled = false;
    let reading = false;
    let again = false;
    const hosts = new Set(candidates.flatMap(candidate => candidate.deviceId ? [candidate.deviceId] : []));
    const assistantHosts = new Set<string>();
    const offTopics: Array<() => void> = [];
    const read = async () => {
      if (cancelled) return;
      if (reading) { again = true; return; }
      reading = true;
      const targets = new Map<string, { deviceId: string; sessionId: string; botId: string; inputClientId?: string }>();
      const ambiguous = new Set<string>();
      await Promise.all([...hosts].map(async host => {
        if (getPresenceAvailability(host) === false) return;
        try {
          await openLink(host);
          if (cancelled) return;
          const resource = await getRemoteResource(invoke, { deviceId: host, deviceName: '' }, botGroupResourceRef(group.id), i18n.language, BOT_GROUP_CLIENT_PRIMITIVES);
          const remote = botGroupChatDataFromResource(resource);
          if (remote?.id !== group.id) return;
          for (const candidate of candidates.filter(candidate => candidate.assistant ? assistantHosts.has(host) : candidate.deviceId === host)) {
            const speaker = remote.round.speakers.find(speaker => speaker.executionId === candidate.executionId);
            if (candidate.assistant && (remote.round.status !== 'running' || speaker?.isSelfRequested !== true
              || !remote.members.some(member => member.botId === speaker.botId && member.assistant === true)
              || speaker.stopping || speaker.executionStatus === 'queued' || speaker.executionStatus === 'stopping')) continue;
            if (speaker?.sessionId) {
              if (targets.has(candidate.executionId)) ambiguous.add(candidate.executionId);
              targets.set(candidate.executionId, { deviceId: host, sessionId: speaker.sessionId, botId: speaker.botId, inputClientId: speaker.inputClientId });
            }
          }
        } catch { }
      }));
      for (const executionId of ambiguous) targets.delete(executionId);
      if (!cancelled) setResolved({ scope, targets });
      reading = false;
      if (again) { again = false; void read(); }
    };
    const off = onRemoteResourceChanged((host, payload) => {
      if (hosts.has(host) && payload.collectionId === 'bot-groups'
        && (!payload.resourceRefs?.length || payload.resourceRefs.some(ref => ref.id === group.id))) void read();
    });
    void (async () => {
      if (candidates.some(candidate => candidate.assistant)) {
        try {
          const directory = await readDeviceList();
          if (cancelled) return;
          for (const device of directory.devices) {
            if (isControllableDevice(device) && !isScopedPeer(device.deviceId)) {
              assistantHosts.add(device.deviceId);
              hosts.add(device.deviceId);
            }
          }
        } catch { }
      }
      if (cancelled) return;
      for (const host of hosts) offTopics.push(startFocusedTopicSubscription({ deviceId: host, owner: `group-work:${group.id}`, topic: 'sessions', subscribe, unsubscribe }));
      void read();
    })();
    return () => { cancelled = true; off(); offTopics.forEach(offTopic => offTopic()); };
  }, [scope, online, rosterVersion, connectionEpoch, presenceVersion, invoke, openLink, readDeviceList, subscribe, unsubscribe, onRemoteResourceChanged, getPresenceAvailability, i18n.language]));
  if (!enabled || group.round.status !== 'running' || !group.round.speakers.length) return children?.(EMPTY_WORK_ROWS) ?? null;
  const speakers = interleaveBotGroupWork(group.messages ?? [], group.round.speakers.filter(speaker =>
    group.members.some(member => member.botId === speaker.botId))).flatMap(entry => entry.kind === 'work' ? [entry.value] : []);
  if (!speakers.length) return children?.(EMPTY_WORK_ROWS) ?? null;
  const executionSpeakers = speakers.filter(speaker => speaker.activity !== 'planning');
  const stopPending = stopping || executionSpeakers.filter(speaker => canStopBotGroupSpeaker(group, speaker)).every(speaker => speaker.stopping || speaker.executionStatus === 'stopping');
  const stopButton = (onPress: (() => void) | undefined) => <Pressable testID="botGroup.work.stop" accessibilityRole="button"
    accessibilityLabel={t('groupChat.composer.stop')} accessibilityState={{ disabled: stopPending, busy: stopPending }}
    disabled={stopPending}
    style={({ pressed }) => [styles.stop, pressed && mobileInteractionStyles.pressed, stopPending && styles.stopDisabled]}
    onPress={onPress}>
    <View style={styles.stopFace}>
      <Square size={iconSize.xs} color={colors.textSecondary} fill={colors.textSecondary} strokeWidth={iconStroke.thin} />
      <Text style={styles.stopText}>{t(stopPending ? 'groupChat.speaking.stopping' : 'groupChat.progress.stop')}</Text>
    </View>
  </Pressable>;
  const canStopMine = group.round.canStop !== false && executionSpeakers.some(speaker => canStopBotGroupSpeaker(group, speaker));
  const controlSpeaker = canStopMine ? [...executionSpeakers].reverse().find(speaker => canStopBotGroupSpeaker(group, speaker)) : undefined;
  const stopControl = online && onStop && canStopMine ? stopButton(() => { void onStop(); }) : null;
  const targetOf = (speaker: BotGroupSpeaker) => speaker.executionId && resolved?.scope === scope ? resolved.targets.get(speaker.executionId) : undefined;
  const laneOf = (speaker: BotGroupSpeaker) => {
    const member = group.members.find(member => member.botId === speaker.botId);
    if (member?.assistant) return speaker.isSelfRequested === true ? targetOf(speaker)?.sessionId ?? null : null;
    return member?.isOwned === false ? null : speaker.sessionId ?? targetOf(speaker)?.sessionId ?? null;
  };
  const revealsOf = (speaker: BotGroupSpeaker) => speaker.isSelfRequested === true || !group.serverBacked && !speaker.executionId;
  const openOnItsOwn = speakers.filter(speaker => laneOf(speaker) && revealsOf(speaker) && speaker.executionStatus !== 'queued')
    .reduce<BotGroupSpeaker | undefined>((newest, speaker) => !newest || (speaker.startedAt ?? 0) >= (newest.startedAt ?? 0) ? speaker : newest, undefined);
  const rows: BotGroupWorkRow[] = speakers.flatMap((speaker) => {
        const member = group.members.find(member => member.botId === speaker.botId);
        if (!member) return [];
        const target = targetOf(speaker);
        const host = target?.deviceId ?? deviceId;
        const plan = speaker.activity === 'step' ? group.plans?.find(plan => plan.status === 'running' && plan.kind !== 'talk'
          && plan.steps.some(step => step.position === plan.currentStep && step.status === 'running' && step.botId === speaker.botId
            && (step.executionId ? step.executionId === speaker.executionId : speakers.filter(candidate => candidate.activity === 'step'
              && candidate.botId === step.botId && !candidate.stopping && candidate.executionStatus !== 'queued'
              && candidate.executionStatus !== 'stopping').length === 1))
          && !speaker.stopping && speaker.executionStatus !== 'queued' && speaker.executionStatus !== 'stopping') : undefined;
        const step = plan?.steps.find(step => step.position === plan.currentStep);
        const identity = identityFor(member.botId, member.name);
        const displayName = speaker.requesterName ? t('groupChat.assistant.actingFor', { name: identity.name, person: speaker.requesterName }) : identity.name;
        const speakerIdentity = { ...identity, name: displayName, ...(target ? { botId: target.botId } : {}) };
        const speakerOnline = online && !!host && getPresenceAvailability(host) !== false;
        const key = `${accountGeneration}:${group.id}:${deviceId}:${speaker.executionId ?? `${speaker.botId}:${speaker.activity}`}`;
        return [{ key, executionId: speaker.executionId, sourceMessageId: speaker.sourceMessageId, startedAt: speaker.startedAt, timelineAt: speaker.timelineAt, node: <BotGroupSpeakerRow key={key}
          deviceId={host} online={speakerOnline}
          avatar={<BotGroupAuthorAvatar style={styles.avatar} deviceId={host} identity={speakerIdentity} online={speakerOnline} member={member} assistantEnabled={group.assistantEnabled} onMention={onMentionMember} />}
          identity={speakerIdentity} sessionId={laneOf(speaker)} autoExpand={speaker === openOnItsOwn}
          executionId={speaker.executionId} inputClientId={target ? target.inputClientId : speaker.inputClientId} startedAt={speaker.startedAt} groupId={group.id}
          workStep={plan && step ? { position: step.position + 1, total: plan.steps.length, task: step.task } : undefined}
          revealWaiting={revealsOf(speaker)} footer={speaker === controlSpeaker ? stopControl : undefined}
          activity={speaker.activity} executionStatus={speaker.executionStatus} stopping={speaker.stopping} onError={onError} /> }];
      });
  return children ? children(rows) : <View testID="botGroup.work" style={styles.container}>{rows.map(row => row.node)}</View>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  container: { flexShrink: 0, gap: spacing.sm },
  avatar: { width: BOT_GROUP_MESSAGE_AVATAR_SIZE, height: BOT_GROUP_MESSAGE_AVATAR_SIZE, marginTop: spacing.sm },
  stop: { alignSelf: 'flex-start', minHeight: 44, minWidth: 48, justifyContent: 'center' },
  stopDisabled: { opacity: 0.6 },
  stopFace: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs + 2,
    minHeight: 28,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceElevated,
  },
  stopText: { color: colors.textPrimary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
});
