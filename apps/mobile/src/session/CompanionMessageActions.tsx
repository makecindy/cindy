import { iconSize, iconStroke } from '@/theme';
import { type ReactNode, useRef, useState } from 'react';
import { Pressable, View } from 'react-native';
import { Copy, Check, Ellipsis } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { ChatReplyIcon } from '@/components/ChatReplyIcon';
import { NativePullDownMenu, usesNativePullDownMenu, type NativePullDownAction } from '@/platform/chrome/NativePullDownMenu';
import { useTheme, spacing, radius } from '@/theme';
import { fontWeight, lineHeight, typeScale } from '@/theme/tokens';

const menuItemText = { fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.medium } as const;
import { CompanionSheet } from './CompanionSheet';

export function CompanionMessageActions({ user, copied, copying, disabled, onCopy, readButton, actions, onAction }: {
  user: boolean; copied: boolean; copying: boolean; disabled: boolean;
  readButton?: ReactNode;
  onCopy?: () => void; actions: NativePullDownAction[]; onAction(id: string): void;
}) {
  const { t } = useTranslation(); const { colors } = useTheme();
  const [open, setOpen] = useState(false);
  const pending = useRef<string | null>(null);
  const reply = actions.find(action => action.id === 'add-to-chat');
  const menuActions = actions.filter(action => action.id !== 'add-to-chat');
  const hit = ({ pressed }: { pressed: boolean }) => ({ width: 44, height: 44, borderRadius: radius.pill, alignItems: 'center' as const, justifyContent: 'center' as const, backgroundColor: pressed ? colors.surfaceChip : 'transparent', opacity: disabled ? 0.5 : 1 });
  const more = <Pressable style={hit} disabled={disabled} accessibilityRole="button" accessibilityState={{ disabled }} accessibilityLabel={t('message.renderer.moreActions')} testID="companion.messageMore" onPress={() => { if (!usesNativePullDownMenu()) setOpen(true); }}>
    <Ellipsis size={iconSize.sm} color={colors.textSecondary} />
  </Pressable>;
  return <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: user ? 'flex-end' : 'flex-start', marginTop: spacing.xs, ...(user ? { marginRight: spacing.md + 1 - (44 - iconSize.sm) / 2 } : { marginLeft: -(44 - iconSize.sm) / 2 }) }} testID="companion.messageActions">
    {onCopy ? <Pressable style={hit} disabled={disabled || copying} accessibilityRole="button" accessibilityLabel={t(copied ? 'message.renderer.copyStateCopied' : 'message.renderer.copyStateCopy')} onPress={onCopy} testID="message.copyButton">
      {copied ? <Check size={iconSize.sm} color={colors.textSecondary} /> : <Copy size={iconSize.sm} color={colors.textSecondary} />}
    </Pressable> : null}
    {readButton}
    {reply ? <Pressable style={hit} disabled={disabled || reply.disabled} accessibilityRole="button"
      accessibilityState={{ disabled: disabled || !!reply.disabled }} accessibilityLabel={t('message.renderer.reply')}
      onPress={() => onAction(reply.id)} testID="companion.messageReply">
      <ChatReplyIcon size={iconSize.sm} color={colors.textSecondary} strokeWidth={iconStroke.regular} />
    </Pressable> : null}
    {disabled ? more : <NativePullDownMenu actions={menuActions} onAction={onAction}>{more}</NativePullDownMenu>}
    <CompanionSheet visible={open} title="" onClose={() => { pending.current = null; setOpen(false); }} onClosed={() => { const id = pending.current; pending.current = null; if (id) onAction(id); }}>
      {menuActions.map(action => <Pressable key={action.id} disabled={action.disabled} accessibilityRole="button" style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: spacing.md }} onPress={() => { pending.current = action.id; setOpen(false); }}>
        <Text style={{ ...menuItemText, color: action.destructive ? colors.destructive : action.disabled ? colors.textSecondary : colors.textPrimary }}>{action.title}</Text>
      </Pressable>)}
    </CompanionSheet>
  </View>;
}
