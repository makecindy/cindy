import { useTranslation } from 'react-i18next';
import type { ReactNode } from 'react';
import {
  ChevronsDownUp,
  RefreshCw,
  Search,
  X as XIcon,
} from 'lucide-react';

import { Tip } from '@/components/ui/tooltip';
import { FILE_TREE_HEADER_ICON_BUTTON_CLASS } from './fileTreeHeaderButtonClass';
import { FileTreeIgnoredDirsToggle } from './FileTreeIgnoredDirsToggle';

export interface FileTreeHeaderActionsProps {
  mode: 'tree' | 'search';
  onToggleSearch: () => void;
  onCollapseAll: () => void;
  onRefresh: () => void;
  ignoredDirsUnsupported?: boolean;
}

export function FileTreeHeaderActions({
  mode,
  onToggleSearch,
  onCollapseAll,
  onRefresh,
  ignoredDirsUnsupported = false,
}: FileTreeHeaderActionsProps) {
  const { t } = useTranslation();

  if (mode === 'search') {
    return (
      <HeaderIconButton
        label={t('ccAgent.workdirBrowse.searchPanel.exit')}
        onClick={onToggleSearch}
      >
        <XIcon size={14} strokeWidth={2} />
      </HeaderIconButton>
    );
  }

  return (
    <>
      <HeaderIconButton
        label={t('ccAgent.workdirBrowse.searchPanel.searchFiles')}
        onClick={onToggleSearch}
      >
        <Search size={14} strokeWidth={2} />
      </HeaderIconButton>
      <FileTreeIgnoredDirsToggle unsupported={ignoredDirsUnsupported} />
      <HeaderIconButton
        label={t('ccAgent.workdirBrowse.treeAction.collapseAll')}
        onClick={onCollapseAll}
      >
        <ChevronsDownUp size={14} strokeWidth={2} />
      </HeaderIconButton>
      <HeaderIconButton
        label={t('ccAgent.workdirBrowse.treeAction.refresh')}
        onClick={onRefresh}
      >
        <RefreshCw size={14} strokeWidth={2} />
      </HeaderIconButton>
    </>
  );
}

function HeaderIconButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tip text={label}>
      <button
        type="button"
        aria-label={label}
        onClick={onClick}
        className={FILE_TREE_HEADER_ICON_BUTTON_CLASS}
      >
        {children}
      </button>
    </Tip>
  );
}
