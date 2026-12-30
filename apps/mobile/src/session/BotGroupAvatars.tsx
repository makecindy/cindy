import { TEAMMATE_AVATAR } from '@cindy/maker-shared/teammate-status';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { StyleSheet, View } from 'react-native';
import { Users } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { resolveRemoteText, type RemoteResourceAvatar } from '@cindy/device-link';
import type { BotGroupMemberView } from '@cindy/maker-shared/botGroupChat';
import { useAuth } from '@/auth/AuthContext';
import { RemoteCompanionAvatar } from '@/components/RemoteCompanionAvatar';
import {
  cachedBotItem,
  readRemoteResourceSnapshot,
  remoteResourceCacheRevision,
  subscribeRemoteResourceCache,
} from '@/device-link/remoteResourceCache';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { useReadingMultiplier } from '@/theme/ReadingScaleContext';
import { iconSize, radius } from '@/theme/tokens';
import { BOT_GROUP_AVATAR_MEMBERS, BOT_GROUP_TEAMMATES_COLLECTION_ID, botGroupMemberAvatar } from './botGroupRemote';
import { CompanionPresenceRing } from './CompanionPresenceRing';

export interface BotGroupIdentity {
  botId: string;
  name: string;
  avatar?: RemoteResourceAvatar;
  avatarUrl?: string | null;
}

export const BOT_GROUP_MESSAGE_AVATAR_SIZE = 28;
export const BOT_GROUP_STEP_AVATAR_SIZE = 24;
export const BOT_GROUP_INLINE_AVATAR_SIZE = 20;
export const BOT_GROUP_ROW_AVATAR_SIZE = 32;
export const BOT_GROUP_MENTION_AVATAR_SIZE = 48;
const DUO_SIZES = { row: { box: TEAMMATE_AVATAR.row, avatar: 30 }, strip: { box: TEAMMATE_AVATAR.strip, avatar: 26 }, header: { box: 32, avatar: 22 } } as const;
const STACK_RING = 2;

export function useBotGroupIdentities(deviceId: string) {
  const { user } = useAuth();
  const userId = user?.id ?? '';
  const { i18n } = useTranslation();
  const revision = useSyncExternalStore(subscribeRemoteResourceCache, remoteResourceCacheRevision);
  const [loaded, setLoaded] = useState(0);
  useEffect(() => {
    if (!userId) return;
    let current = true;
    void readRemoteResourceSnapshot(userId).then(() => { if (current) setLoaded((value) => value + 1); });
    return () => { current = false; };
  }, [userId]);
  return useCallback((botId: string, fallbackName = '', member?: Pick<BotGroupMemberView, 'name' | 'avatar' | 'avatarColor' | 'avatarUrl'>): BotGroupIdentity => {
    void revision; void loaded;
    const cached = botId ? cachedBotItem(userId, BOT_GROUP_TEAMMATES_COLLECTION_ID, deviceId, botId) : null;
    const cachedName = cached ? resolveRemoteText(cached.display.title, i18n.language) : '';
    const name = fallbackName.trim() || member?.name.trim() || cachedName || '';
    const avatar = cached?.display.avatar ?? (member ? botGroupMemberAvatar({ ...member, name: member.name || name }) : undefined);
    return { botId, name, ...(avatar ? { avatar } : {}), ...(member?.avatarUrl ? { avatarUrl: member.avatarUrl } : {}) };
  }, [deviceId, i18n.language, loaded, revision, userId]);
}

export function BotGroupAvatar({ deviceId, identity, size, online }: {
  deviceId: string; identity: BotGroupIdentity; size: number; online: boolean;
}) {
  return <RemoteCompanionAvatar avatar={identity.avatar} imageUrl={identity.avatarUrl} deviceId={deviceId} name={identity.name} online={online} size={size} framed />;
}

export function BotGroupDuoAvatar({ deviceId, members, online, variant = 'row', working = false, picture }: {
  deviceId: string; members: readonly BotGroupIdentity[]; online: boolean; variant?: keyof typeof DUO_SIZES; working?: boolean;
  picture?: { name: string; url: string | null };
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const readingMultiplier = useReadingMultiplier();
  const compactScale = readingMultiplier < 1 ? readingMultiplier : 1;
  const base = DUO_SIZES[variant];
  const box = compactScale < 1 ? Math.round(base.box * compactScale * 2) / 2 : base.box;
  const avatar = compactScale < 1 ? Math.round(base.avatar * compactScale * 2) / 2 : base.avatar;
  const emptyIconSize = compactScale < 1 ? Math.round(iconSize.md * compactScale) : iconSize.md;
  const [first, second] = members;
  const frame = { width: box, height: box };
  if (picture?.url) {
    return <View style={frame} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <RemoteCompanionAvatar imageUrl={picture.url} deviceId={deviceId} name={picture.name} online={online} size={box} framed />
      <CompanionPresenceRing active={working} />
    </View>;
  }
  if (!first) {
    return <View style={[frame, styles.duoEmpty]} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Users size={emptyIconSize} color={colors.textTertiary} />
    </View>;
  }
  if (members.length >= 3) {
    const visible = members.slice(0, BOT_GROUP_AVATAR_MEMBERS).reverse();
    const diameter = box * (visible.length === 3 ? 0.6 : visible.length === 4 ? 0.55 : 0.5);
    const imageDiameter = diameter - STACK_RING * 2;
    const orbit = (box - diameter) / 2;
    return <View style={frame} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {visible.map((member, index) => {
        const angle = (-3 * Math.PI) / 4 + (index * 2 * Math.PI) / visible.length;
        return <View key={member.botId} style={[styles.ring, {
          position: 'absolute', width: diameter, height: diameter,
          left: orbit * (1 + Math.cos(angle)), top: orbit * (1 + Math.sin(angle)),
        }]}>
          <BotGroupAvatar deviceId={deviceId} identity={member} size={imageDiameter} online={online} />
          {index === visible.length - 1 ? <CompanionPresenceRing active={working} gap={0} width={STACK_RING} /> : null}
        </View>;
      })}
    </View>;
  }
  const front = avatar + STACK_RING * 2;
  return <View style={frame} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
    <View style={styles.duoBack}><BotGroupAvatar deviceId={deviceId} identity={second ?? first} size={second ? avatar : box} online={online} /></View>
    {second ? <View style={[styles.ring, { position: 'absolute', left: box - front, top: box - front }]}>
      <BotGroupAvatar deviceId={deviceId} identity={first} size={avatar} online={online} />
      <CompanionPresenceRing active={working} gap={0} width={STACK_RING} />
    </View> : <CompanionPresenceRing active={working} />}
  </View>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  ring: { borderRadius: radius.pill, borderWidth: STACK_RING, borderColor: colors.surface, overflow: 'hidden' },
  duoEmpty: { alignItems: 'center', justifyContent: 'center', borderRadius: radius.pill, backgroundColor: colors.surfaceChip },
  duoBack: { position: 'absolute', left: 0, top: 0 },
});
