import { Maximize2, Minimize2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

interface RightSidebarMaximizeProps {
  onMaximize: () => void;
  isMaximized?: boolean;
}

export function RightSidebarMaximize({
  onMaximize,
  isMaximized = false,
}: RightSidebarMaximizeProps) {
  const { t } = useTranslation();
  const Icon = isMaximized ? Minimize2 : Maximize2;
  const label = t(
    isMaximized
      ? 'rightSidebar.tabs.controls.restoreAria'
      : 'rightSidebar.tabs.controls.maximizeAria',
  );

  return (
    <Tip text={label} side="bottom">
      <button
        type="button"
        className={cn(
          'pointer-events-auto flex h-7 w-7 items-center justify-center rounded-full',
          'text-titlebar-icon',
          'transition-colors',
          'hover:bg-titlebar-button-hover',
        )}
        onClick={onMaximize}
        aria-label={label}
      >
        <Icon size={14} />
      </button>
    </Tip>
  );
}
