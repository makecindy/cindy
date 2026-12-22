import { Pressable, StyleSheet } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Ellipsis, Trash2 } from 'lucide-react-native';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { AnchoredPullDownMenu } from '@/platform/chrome/AnchoredPullDownMenu';
import { NativePullDownMenu, usesNativePullDownMenu } from '@/platform/chrome/NativePullDownMenu';
import { iconSize, iconStroke, useTheme } from '@/theme';

export function MessageDeleteMenu({ onDelete, disabled, testID }: {
  onDelete(): void;
  disabled?: boolean;
  testID: string;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  if (disabled) return null;
  const Menu = usesNativePullDownMenu() ? NativePullDownMenu : AnchoredPullDownMenu;
  return (
    <Menu testID={testID}
      actions={[{ id: 'delete', title: t('message.queue.delete'), icon: Trash2, image: 'trash', destructive: true }]}
      onAction={id => { if (id === 'delete') onDelete(); }}>
      <Pressable accessibilityLabel={t('message.renderer.moreActions')} accessibilityRole="button"
        style={({ pressed }) => [styles.more, pressed && mobileInteractionStyles.pressed]}>
        <Ellipsis color={colors.textSecondary} size={iconSize.action} strokeWidth={iconStroke.regular} />
      </Pressable>
    </Menu>
  );
}

const styles = StyleSheet.create({
  more: { minWidth: 44, minHeight: 44, justifyContent: 'center', alignItems: 'center' },
});
