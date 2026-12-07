import { useEffect, useRef, useState } from 'react';
import { Keyboard, StyleSheet, View } from 'react-native';
import { LayoutGrid, MessagesSquare } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { resolveRemoteText, type RemoteResource } from '@cindy/device-link';
import { useAuth } from '@/auth/AuthContext';
import { RemoteCompanionAvatar } from '@/components/RemoteCompanionAvatar';
import { iconSize, radius, spacing, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { CHAT_HEADER_GLYPH_STROKE, CHAT_HEADER_MARK_SIZE, ChatIdentityHeader, ChatIdentitySubtitle } from './ChatIdentityHeader';
import { HomeHeaderGlassButton } from './HomeHeaderGlassButton';
import { CompanionThreadIndex, type ProfileSession } from './CompanionThreadIndex';
import { useRemoteCompanionQuery } from './useRemoteCompanionQuery';
import { CompanionGlanceSheet } from './CompanionGlanceSheet';
import { CompanionPresenceRing } from './CompanionPresenceRing';
import { CompanionProfileSheet } from './CompanionProfileSheet';
import { useTeammateNavigation } from './useTeammateNavigation';
import { CloudHomeSwitchSheet } from './CloudHomeSwitchSheet';
import { useCloudCompanionHome } from '@/chat/useCloudCompanion';
import { useRouter } from 'expo-router';

/** Presence dot before the computer name (the list's dot, sized for a 12pt line). */
const PRESENCE_DOT = 6;

/**
 * 伙伴私聊顶栏（C1，与群聊顶栏同一个 ChatIdentityHeader）：返回 + 身份（32 头像、名字、在线点与
 * 电脑名）+ 近况 + 伙伴设置。四宫格与身份区打开同一近况，设置按钮打开伙伴资料。
 */
export function CompanionHeader(props: {
  nativeHeader?: boolean;
  topicsEnabled?: boolean;
  resource: RemoteResource; deviceId: string; deviceName: string; online: boolean;
  avatarOnline?: boolean;
  /** The companion is working on a reply (the avatar breathes). */
  working?: boolean;
  settingsRequest?: { page: 'memory' | 'capabilities'; sequence: number };
  /** The teammate's conversation (this chat), whose delegations carry 近况's outputs. */
  sessionId: string;
  onSearch(): void; onBack(): void;
  beginDeletion?: () => () => void;
}) {
  const { accountGeneration } = useAuth();
  return <CompanionHeaderContent key={accountGeneration} {...props} />;
}

function CompanionHeaderContent({ nativeHeader, topicsEnabled = false, resource, deviceId, deviceName, online, avatarOnline = online, working = false, sessionId, onSearch, onBack, settingsRequest, beginDeletion }: Parameters<typeof CompanionHeader>[0]) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const navigation = useTeammateNavigation();
  const router = useRouter();
  // A cloud companion is one teammate wherever it runs: name its main computer and offer to change it.
  const cloud = useCloudCompanionHome(true);
  const isCloudCompanion = Boolean(
    cloud.supported && cloud.actors.some(actor => actor.kind === 'bot' && actor.externalId === resource.ref.id),
  );
  const homed = Boolean(
    cloud.supported && cloud.actors.some(actor => actor.kind === 'bot' && actor.externalId === resource.ref.id && actor.homeDeviceId === deviceId),
  );
  const profileQuery = useRemoteCompanionQuery<{ dmThreadsSupported?: boolean; canonicalSessionId?: string; sessions?: ProfileSession[] }>(
    deviceId, 'local-db:bots:get', [resource.ref.id], { enabled: topicsEnabled });
  const canBrowse = topicsEnabled && profileQuery.value?.dmThreadsSupported === true && profileQuery.value.canonicalSessionId === sessionId;
  const [topics, setTopics] = useState(false);
  const [homeSheet, setHomeSheet] = useState(false);
  const [profile, setProfile] = useState(false);
  const [glance, setGlance] = useState(false);
  const [initialPage, setInitialPage] = useState<'home' | 'memory' | 'capabilities'>('home');
  useEffect(() => { if (settingsRequest) { setInitialPage(settingsRequest.page); setProfile(true); } }, [settingsRequest]);
  const pending = useRef<(() => void) | null>(null);
  const name = resolveRemoteText(resource.display.title, i18n.language);
  const afterProfile = (action: () => void) => { pending.current = action; setProfile(false); };
  // A cloud companion does not show its computer's presence (it belongs to the account, like an IM
  // contact); a message that cannot get through is what asks to switch computers.
  const connection = online || homed ? '' : t('devices.resources.hostOffline');
  return <>
    <ChatIdentityHeader testIDPrefix="companion" routeOwnsBackdrop nativeHeader={nativeHeader}
      mark={<>
        <RemoteCompanionAvatar avatar={resource.display.avatar} name={name} deviceId={deviceId} online={avatarOnline} size={CHAT_HEADER_MARK_SIZE} framed />
        <CompanionPresenceRing active={working} width={1.5} />
      </>}
      title={name}
      subtitle={<View style={styles.subtitleRow}>
        {homed ? null : <View style={[styles.presence, online ? styles.presenceOn : styles.presenceOff]} testID="companion.header.presence" />}
        <ChatIdentitySubtitle>{[connection, homed ? t('devices.cloudCompanion.runsOn', { device: deviceName }) : deviceName].filter(Boolean).join(' · ')}</ChatIdentitySubtitle>
      </View>}
      identityLabel={[name, deviceName, connection].filter(Boolean).join(', ')}
      identityHint={t('devices.glance.open', { name })}
      accessoryCount={canBrowse ? 2 : 1}
      accessory={<>{canBrowse && <HomeHeaderGlassButton testID="companion.threadsButton" disabled={!online}
        accessibilityLabel={t('groupChat.thread.openIndex')} onPress={() => { Keyboard.dismiss(); setTopics(true); }}>
        <MessagesSquare size={iconSize.lg} strokeWidth={CHAT_HEADER_GLYPH_STROKE} color={colors.textPrimary} />
      </HomeHeaderGlassButton>}<HomeHeaderGlassButton testID="companion.glance.open" accessibilityLabel={t('devices.glance.open', { name })}
        onPress={() => { Keyboard.dismiss(); setGlance(true); }}>
        <LayoutGrid size={iconSize.lg} strokeWidth={CHAT_HEADER_GLYPH_STROKE} color={colors.textPrimary} />
      </HomeHeaderGlassButton></>}
      onBack={onBack}
      onOpenIdentity={() => setGlance(true)}
      onOpenSettings={() => { setInitialPage('home'); setProfile(true); }}
      settingsLabel={t('devices.companionProfile.settingsTitle')} />
    {canBrowse && <CompanionThreadIndex key={JSON.stringify([deviceId, resource.ref.id, sessionId])} deviceId={deviceId} deviceName={deviceName}
      botId={resource.ref.id} sessions={profileQuery.value?.sessions ?? []} online={online && profileQuery.online && !profileQuery.error} visible={topics} onClose={() => setTopics(false)} />}
    <CompanionGlanceSheet visible={glance} onClose={() => setGlance(false)} name={name} avatar={resource.display.avatar} botId={resource.ref.id}
      deviceId={deviceId} deviceName={deviceName} sessionId={sessionId} online={online} cloudHome={homed}
      onOpenTask={(taskId, taskDeviceId) => router.push({ pathname: '/sessions/[sessionId]', params: { sessionId: taskId, deviceId: taskDeviceId ?? deviceId } })}
      onOpenCindy={hosted => void navigation.openTeammate(hosted, { replace: true })}
      onSwitchHome={() => setHomeSheet(true)} />
    <CompanionProfileSheet initialPage={initialPage} visible={profile} onClose={() => setProfile(false)} onClosed={() => { const action = pending.current; pending.current = null; action?.(); }}
      resource={resource} collectionId={resource.ref.collectionId} deviceId={deviceId} deviceName={deviceName} online={online}
      isCloudCompanion={isCloudCompanion}
      beginDeletion={beginDeletion} onDeleted={() => navigation.returnHome()}
      onOpenSearch={() => afterProfile(onSearch)}
      {...(homed && online ? { onOpenHome: () => afterProfile(() => setHomeSheet(true)) } : {})} />
    {homed ? <CloudHomeSwitchSheet visible={homeSheet} onClose={() => setHomeSheet(false)} botId={resource.ref.id} name={name}
      homeDeviceId={deviceId} homeName={deviceName} readHome={() => cloud.readHome(resource.ref.id)}
      onMoved={() => { setHomeSheet(false); navigation.returnHome(); }} /> : null}
  </>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  subtitleRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  presence: { width: PRESENCE_DOT, height: PRESENCE_DOT, borderRadius: radius.pill },
  // Same tones as the list's StatusDot: ready when connected, the quiet border tone when not.
  presenceOn: { backgroundColor: colors.statusReady },
  presenceOff: { backgroundColor: colors.borderStrong },
});
