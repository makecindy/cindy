import { PanelLeft, PanelRight, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Tip } from '@/components/ui/tooltip';
import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import { cn } from '@/lib/utils';

export interface RightSidebarToggleProps {
  collapsed: boolean;
  onToggle: () => void;
  side?: 'left' | 'right';
  action?: 'toggle' | 'show' | 'close';
  attentionBadge?: ReactNode;
}

export function RightSidebarToggle({
  collapsed,
  onToggle,
  side = 'right',
  action = 'toggle',
  attentionBadge,
}: RightSidebarToggleProps) {
  const { t } = useTranslation();
  const Icon = action === 'close' ? X : side === 'left' ? PanelLeft : PanelRight;
  const label = t(
    action === 'close'
      ? 'rightSidebar.tabs.controls.closeAria'
      : action === 'show'
      ? 'rightSidebar.tabs.controls.showAria'
      : collapsed
        ? 'contentHeader.expandPanel'
        : 'contentHeader.collapsePanel',
  );

  const panelToggleShortcut = useAppShortcutDisplay('toggle-right-sidebar');

  return (
    <Tip text={label} shortcut={panelToggleShortcut} side="bottom">
      <button
        type="button"
        className={cn(
          'pointer-events-auto flex h-7 w-7 items-center justify-center rounded-full',
          'text-titlebar-icon',
          'transition-colors',
          'hover:bg-titlebar-button-hover',
        )}
        onClick={onToggle}
        aria-label={label}
        aria-expanded={action === 'close' ? undefined : !collapsed}
      >
        <span className="relative inline-flex">
          <Icon size={15} />
          {collapsed && action !== 'close' && attentionBadge}
        </span>
      </button>
    </Tip>
  );
}
