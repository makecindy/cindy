import { useState, type ReactNode } from 'react';
import { Platform, Pressable, View, type StyleProp, type ViewStyle } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { BotGroupMemberView } from '@cindy/maker-shared/botGroupChat';
import { canMentionBotGroupMember } from '@cindy/maker-shared/botGroupPresentation';
import { AnchoredPullDownMenu } from '@/platform/chrome/AnchoredPullDownMenu';
import { copyMessageText } from './messageActions';
import { botGroupMentionDisplayName } from './botGroupMentions';
import { BOT_GROUP_MESSAGE_AVATAR_SIZE, BotGroupAvatar, type BotGroupIdentity } from './BotGroupAvatars';

const MENTION_HIT_SLOP = (44 - BOT_GROUP_MESSAGE_AVATAR_SIZE) / 2;

export function BotGroupAuthorAvatar({ deviceId, identity, online, style, member, onMention, assistantEnabled, children }: {
  deviceId: string;
  identity: BotGroupIdentity;
  online: boolean;
  style: StyleProp<ViewStyle>;
  member?: BotGroupMemberView;
  assistantEnabled?: boolean;
  children?: ReactNode;
  onMention?: (botId: string) => void;
}) {
  const { t } = useTranslation();
  const [menuOpen, setMenuOpen] = useState(false);
  const avatar = children ?? <BotGroupAvatar deviceId={deviceId} identity={identity} size={BOT_GROUP_MESSAGE_AVATAR_SIZE} online={online} />;
  if (!onMention || !canMentionBotGroupMember(member, { assistantEnabled })) {
    return <View style={style}>{avatar}</View>;
  }
  const mention = () => onMention(member.botId);
  const name = botGroupMentionDisplayName(member);
  const mentionLabel = t('groupChat.mention.memberAction', { name });
  const openMenu = () => setMenuOpen(true);
  const trigger = <Pressable style={style}
    testID={`botGroup.avatarMention.${member.botId}`}
    hitSlop={MENTION_HIT_SLOP}
    accessibilityLabel={identity.name}
    accessibilityRole="button"
    accessibilityHint={t('groupChat.mention.avatarHint')}
    accessibilityActions={[
      { name: 'longpress', label: mentionLabel },
      ...(Platform.OS === 'android' ? [{ name: 'activate' }] : []),
    ]}
    onAccessibilityTap={openMenu}
    onAccessibilityAction={({ nativeEvent }) => {
      if (nativeEvent.actionName === 'activate') openMenu();
      if (nativeEvent.actionName === 'longpress') mention();
    }}
    onPress={openMenu}
    onLongPress={mention}>
    {avatar}
  </Pressable>;
  if (!menuOpen) return trigger;
  return <AnchoredPullDownMenu open onOpenChange={setMenuOpen}
    actions={[{ id: 'mention', title: mentionLabel }, { id: 'copy', title: t('groupChat.mention.copyName') }]}
    onAction={id => {
      if (id === 'mention') mention();
      else if (id === 'copy') void copyMessageText(name);
    }}>
    {trigger}
  </AnchoredPullDownMenu>;
}
