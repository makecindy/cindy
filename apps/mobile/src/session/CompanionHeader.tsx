import { useEffect, useMemo, useRef, useState } from 'react';
import { Keyboard, StyleSheet, View } from 'react-native';
import { LayoutGrid, MessagesSquare } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { resolveRemoteText, type RemoteResource } from '@cindy/device-link';
import { useAuth } from '@/auth/AuthContext';
import { RemoteCompanionAvatar } from '@/components/RemoteCompanionAvatar';
import { Text } from '@/components/AppText';
import { fontWeight, iconSize, navigationChrome, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { CHAT_HEADER_GLYPH_STROKE, CHAT_HEADER_MARK_SIZE, ChatIdentityHeader, ChatIdentitySubtitle } from './ChatIdentityHeader';
import { HomeHeaderGlassButton } from './HomeHeaderGlassButton';
import type { SessionSidebarToggleState } from './sessionSidebarIntent';
import { CompanionThreadIndex, companionTopicUnreadCount, type ProfileSession } from './CompanionThreadIndex';
import { CompanionPinnedTopics } from './CompanionPinnedTopics';
import { useCompanionTopicPins } from './companionTopicPins';
import { unreadCountLabel } from './teammateUnread';
import { useRemoteCompanionQuery } from './useRemoteCompanionQuery';
import { CompanionGlanceSheet } from './CompanionGlanceSheet';
import { CompanionPresenceRing } from './CompanionPresenceRing';
import { CompanionProfileSheet } from './CompanionProfileSheet';
import { useTeammateNavigation } from './useTeammateNavigation';
import { CloudHomeSwitchSheet } from './CloudHomeSwitchSheet';
import { useCloudCompanionHome } from '@/chat/useCloudCompanion';
import { deviceDisplayName, knownMobileDeviceName } from '@/device-link/deviceName';
import { useRouter } from 'expo-router';

const PRESENCE_DOT = 6;
const THREADS_BADGE_SIZE = 15;

export function CompanionHeader(props: {
  nativeHeader?: boolean;
  sidebarToggle?: SessionSidebarToggleState;
  topicsEnabled?: boolean;
  resource: RemoteResource; deviceId: string; deviceName: string; online: boolean;
  avatarOnline?: boolean;
  working?: boolean;
  settingsRequest?: { page: 'memory' | 'capabilities'; sequence: number };
  sessionId: string;
  onSearch(): void; onBack(): void;
  beginDeletion?: () => () => void;
  onTopicsCoverChange?(covering: boolean): void;
}) {
  const { accountGeneration } = useAuth();
  return <CompanionHeaderContent key={accountGeneration} {...props} />;
}

function CompanionHeaderContent({ nativeHeader, sidebarToggle, topicsEnabled = false, resource, deviceId, deviceName, online, avatarOnline = online, working = false, sessionId, onSearch, onBack, settingsRequest, beginDeletion, onTopicsCoverChange }: Parameters<typeof CompanionHeader>[0]) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const navigation = useTeammateNavigation();
  const router = useRouter();
  const cloud = useCloudCompanionHome(true, { deviceId, botId: resource.ref.id });
  const isCloudCompanion = Boolean(
    cloud.supported && cloud.actors.some(actor => actor.kind === 'bot' && actor.externalId === resource.ref.id),
  );
  const homed = Boolean(
    cloud.supported && cloud.actors.some(actor => actor.kind === 'bot' && actor.externalId === resource.ref.id && actor.homeDeviceId === deviceId),
  );
  const [topicsRevision, refreshTopics] = useState(0);
  const { topicUnreadCount, topicPreview, topicTimestamp } = resource.display;
  const [topics, setTopics] = useState(false);
  const summary = JSON.stringify([topicUnreadCount, topicPreview, topicTimestamp]);
  const topicsRead = useRef({ resource, summary, count: 0 });
  if (topicsRead.current.resource !== resource || topicsRead.current.summary !== summary) {
    const changed = topics || topicsRead.current.summary !== summary;
    topicsRead.current = { resource, summary, count: topicsRead.current.count + Number(changed) };
  }
  const profileQuery = useRemoteCompanionQuery<{ dmThreadsSupported?: boolean; canonicalSessionId?: string; sessions?: ProfileSession[] }>(
    deviceId, 'local-db:bots:get', [resource.ref.id], { enabled: topicsEnabled, clearedWith: sessionId, refreshKey: `${topicsRevision}:${topicsRead.current.count}` });
  const canBrowse = topicsEnabled && profileQuery.value?.dmThreadsSupported === true && profileQuery.value.canonicalSessionId === sessionId;
  const sessions = profileQuery.value?.sessions;
  const unreadTopics = useMemo(() => companionTopicUnreadCount(sessions ?? []), [sessions]);
  const topicPins = useCompanionTopicPins(deviceId, sessions, { enabled: canBrowse, refreshKey: topicsRevision });
  const [homeSheet, setHomeSheet] = useState(false);
  const [profile, setProfile] = useState(false);
  const [glance, setGlance] = useState(false);
  const [initialPage, setInitialPage] = useState<'home' | 'memory' | 'capabilities'>('home');
  useEffect(() => { if (settingsRequest) { setInitialPage(settingsRequest.page); setProfile(true); } }, [settingsRequest]);
  const pending = useRef<(() => void) | null>(null);
  const name = resolveRemoteText(resource.display.title, i18n.language);
  const afterProfile = (action: () => void) => { pending.current = action; setProfile(false); };
  const resolvedDeviceName = knownMobileDeviceName(deviceId, deviceName)
    ?? knownMobileDeviceName(deviceId, cloud.deviceNames?.get(deviceId));
  const displayDeviceName = resolvedDeviceName ?? deviceDisplayName(deviceId);
  const connection = online || homed ? '' : t('devices.resources.hostOffline');
  const location = homed
    ? (resolvedDeviceName ? t('devices.cloudCompanion.runsOn', { device: resolvedDeviceName }) : '')
    : displayDeviceName;
  const subtitleText = [connection, location].filter(Boolean).join(' · ');
  const subtitle = homed && !subtitleText ? null : <View style={styles.subtitleRow}>
    {homed ? null : <View style={[styles.presence, online ? styles.presenceOn : styles.presenceOff]} testID="companion.header.presence" />}
    <ChatIdentitySubtitle>{subtitleText}</ChatIdentitySubtitle>
  </View>;
  return <>
    <ChatIdentityHeader testIDPrefix="companion" routeOwnsBackdrop nativeHeader={nativeHeader} sidebarToggle={sidebarToggle}
      mark={<>
        <RemoteCompanionAvatar avatar={resource.display.avatar} name={name} deviceId={deviceId} online={avatarOnline} size={CHAT_HEADER_MARK_SIZE} framed />
        <CompanionPresenceRing active={working} width={1.5} />
      </>}
      title={name}
      subtitle={subtitle}
      identityLabel={[name, resolvedDeviceName ?? (homed ? '' : displayDeviceName), connection].filter(Boolean).join(', ')}
      identityHint={t('devices.glance.open', { name })}
      additionalAccessory={canBrowse && <View><HomeHeaderGlassButton testID="companion.threadsButton" disabled={!online}
        accessibilityLabel={t('groupChat.thread.openIndex')}
        accessibilityValue={unreadTopics > 0 ? t('devices.detail.badge.unread', { count: unreadTopics }) : undefined} onPress={() => {
          Keyboard.dismiss();
          refreshTopics(revision => revision + 1);
          setTopics(true);
        }}>
        <MessagesSquare size={iconSize.lg} strokeWidth={CHAT_HEADER_GLYPH_STROKE} color={colors.textPrimary} />
      </HomeHeaderGlassButton>{unreadTopics > 0 ? <View pointerEvents="none" style={styles.threadsBadge}>
        <Text style={styles.threadsBadgeText} testID="companion.threadsUnread">{unreadCountLabel(unreadTopics)}</Text>
      </View> : null}</View>}
      accessory={<HomeHeaderGlassButton testID="companion.glance.open" accessibilityLabel={t('devices.glance.open', { name })}
        onPress={() => { Keyboard.dismiss(); setGlance(true); }}>
        <LayoutGrid size={iconSize.lg} strokeWidth={CHAT_HEADER_GLYPH_STROKE} color={colors.textPrimary} />
      </HomeHeaderGlassButton>}
      onBack={onBack}
      onOpenIdentity={() => setGlance(true)}
      onOpenSettings={() => { setInitialPage('home'); setProfile(true); }}
      settingsLabel={t('devices.companionProfile.settingsTitle')} />
    {canBrowse && <CompanionPinnedTopics deviceId={deviceId} deviceName={deviceName} botId={resource.ref.id}
      topics={topicPins.pinned} online={online && profileQuery.online} />}
    {canBrowse && <CompanionThreadIndex key={JSON.stringify([deviceId, resource.ref.id, sessionId])} deviceId={deviceId} deviceName={deviceName}
      botId={resource.ref.id} sessions={profileQuery.value?.sessions ?? []} pinnedAt={topicPins.pinnedAt} titleOf={topicPins.titleOf} online={online && profileQuery.online && !profileQuery.error} visible={topics} onClose={() => setTopics(false)} onCoverChange={onTopicsCoverChange} />}
    <CompanionGlanceSheet visible={glance} onClose={() => setGlance(false)} name={name} avatar={resource.display.avatar} botId={resource.ref.id}
      deviceId={deviceId} deviceName={displayDeviceName} sessionId={sessionId} online={online} cloudHome={homed}
      onOpenTask={(taskId, taskDeviceId) => router.push({ pathname: '/sessions/[sessionId]', params: { sessionId: taskId, deviceId: taskDeviceId ?? deviceId } })}
      onOpenCindy={hosted => void navigation.openTeammate(hosted, { replace: true })}
      onSwitchHome={() => setHomeSheet(true)} />
    <CompanionProfileSheet initialPage={initialPage} visible={profile} onClose={() => setProfile(false)} onClosed={() => { const action = pending.current; pending.current = null; action?.(); }}
      resource={resource} collectionId={resource.ref.collectionId} deviceId={deviceId} deviceName={displayDeviceName} online={online}
      isCloudCompanion={isCloudCompanion}
      beginDeletion={beginDeletion} onDeleted={() => navigation.returnHome()}
      onOpenSearch={() => afterProfile(onSearch)}
      {...(homed && online ? { onOpenHome: () => afterProfile(() => setHomeSheet(true)) } : {})} />
    {homed ? <CloudHomeSwitchSheet visible={homeSheet} onClose={() => setHomeSheet(false)} botId={resource.ref.id} name={name}
      homeDeviceId={deviceId} homeName={resolvedDeviceName ?? ''} readHome={() => cloud.readHome(resource.ref.id)}
      onMoved={() => { setHomeSheet(false); navigation.returnHome(); }} /> : null}
  </>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  subtitleRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  presence: { width: PRESENCE_DOT, height: PRESENCE_DOT, borderRadius: radius.pill },
  presenceOn: { backgroundColor: colors.statusReady },
  presenceOff: { backgroundColor: colors.borderStrong },
  threadsBadge: { position: 'absolute', left: navigationChrome.target / 2 + spacing.xs, top: spacing.xs, minWidth: THREADS_BADGE_SIZE, height: THREADS_BADGE_SIZE, paddingHorizontal: 3, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.botUnread },
  threadsBadgeText: { color: colors.swipeActionText, fontSize: typeScale.micro, lineHeight: THREADS_BADGE_SIZE, fontWeight: fontWeight.medium, fontVariant: ['tabular-nums'] },
});
