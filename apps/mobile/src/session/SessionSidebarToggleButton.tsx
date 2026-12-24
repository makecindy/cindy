import { PanelLeftClose, PanelLeftOpen } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { iconSize, iconStroke, useTheme } from '@/theme';
import { HomeHeaderGlassButton } from './HomeHeaderGlassButton';

export interface SessionSidebarToggleState {
  collapsed: boolean;
  onToggle(): void;
}

export function SessionSidebarToggleButton({
  collapsed,
  onPress,
  testID = 'session.sidebarToggle',
}: {
  collapsed: boolean;
  onPress(): void;
  testID?: string;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const Icon = collapsed ? PanelLeftOpen : PanelLeftClose;
  return (
    <HomeHeaderGlassButton
      accessibilityLabel={t(collapsed ? 'home.drawer.openA11y' : 'home.drawer.closeA11y')}
      expanded={!collapsed}
      onPress={onPress}
      testID={testID}
    >
      <Icon color={colors.textPrimary} size={iconSize.action} strokeWidth={iconStroke.regular} />
    </HomeHeaderGlassButton>
  );
}
