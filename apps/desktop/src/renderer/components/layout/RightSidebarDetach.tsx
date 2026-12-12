import { PictureInPicture2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

interface RightSidebarDetachProps {
  onDetach: () => void;
}

export function RightSidebarDetach({ onDetach }: RightSidebarDetachProps) {
  const { t } = useTranslation();
  const label = t('rightSidebar.tabs.controls.detachAria');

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
        onClick={onDetach}
        aria-label={label}
      >
        <PictureInPicture2 size={14} />
      </button>
    </Tip>
  );
}
