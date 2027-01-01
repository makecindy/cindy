import { Search } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { ChromeIconButton } from '@/components/title-bar/ChromeIconButton';
import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';

export function SidebarSearchButton({
  open,
  onClick,
}: {
  open: boolean;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  const searchShortcut = useAppShortcutDisplay('search-tasks');
  const label = t('ccAgent.search.open');
  return (
    <ChromeIconButton
      aria-label={label}
      aria-pressed={open}
      tooltip={label}
      tooltipShortcut={searchShortcut}
      tooltipSide="bottom"
      data-sidebar-search-button=""
      onClick={onClick}
      className="relative shrink-0 aria-pressed:text-[var(--text-primary)] aria-pressed:[--button-face-bg:var(--surface-hover)]"
    >
      <Search size={15} aria-hidden="true" />
    </ChromeIconButton>
  );
}
