import { useTranslation } from 'react-i18next';
import { Eye, EyeOff } from 'lucide-react';

import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/tooltip';
import { useFileBrowserPreference } from '@/hooks/useFileBrowserPreference';
import { FILE_TREE_HEADER_ICON_BUTTON_CLASS } from './fileTreeHeaderButtonClass';

export interface FileTreeIgnoredDirsToggleProps {
  unsupported?: boolean;
}

export function FileTreeIgnoredDirsToggle({
  unsupported = false,
}: FileTreeIgnoredDirsToggleProps) {
  const { t } = useTranslation();
  const { showIgnoredDirs, setShowIgnoredDirs } = useFileBrowserPreference();

  const pressed = !unsupported && showIgnoredDirs;

  const label = unsupported
    ? t('ccAgent.workdirBrowse.treeAction.showIgnoredDirsUnsupported')
    : t(
        pressed
          ? 'ccAgent.workdirBrowse.treeAction.hideIgnoredDirs'
          : 'ccAgent.workdirBrowse.treeAction.showIgnoredDirs',
      );

  return (
    <Tip text={label}>
      <button
        type="button"
        aria-pressed={pressed}
        aria-label={label}
        aria-disabled={unsupported || undefined}
        onClick={() => {
          if (unsupported) return;
          setShowIgnoredDirs(!showIgnoredDirs);
        }}
        className={cn(
          FILE_TREE_HEADER_ICON_BUTTON_CLASS,
          pressed && 'bg-sidebar-item-active text-sidebar-item-active-foreground',
          unsupported && 'cursor-not-allowed opacity-45 hover:bg-transparent',
        )}
      >
        {pressed ? (
          <Eye size={14} strokeWidth={2} />
        ) : (
          <EyeOff size={14} strokeWidth={2} />
        )}
      </button>
    </Tip>
  );
}
