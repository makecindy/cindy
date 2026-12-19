import { useTranslation } from 'react-i18next';
import { NativeChromeButton } from '@/platform/chrome/NativeChromeButton.ios';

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
  return (
    <NativeChromeButton
      label={t(collapsed ? 'home.drawer.openA11y' : 'home.drawer.closeA11y')}
      onPress={onPress}
      systemImage="sidebar.left"
      testID={testID}
    />
  );
}
