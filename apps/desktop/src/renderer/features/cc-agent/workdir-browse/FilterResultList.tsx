import { FileTypeIcon } from '@/components/ui/file-type-icon';

import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { FILTER_RESULT_LIMIT } from './lib/filterFiles';

export interface FilterResultListProps {
  files: readonly string[];
  truncated: boolean;
  skippedPaths?: boolean;
  isLoading: boolean;
  indexError?: string | null;
  selectedPath: string | null;
  onSelectFile: (relPath: string) => void;
}

export function FilterResultList({
  files,
  truncated,
  skippedPaths,
  isLoading,
  indexError = null,
  selectedPath,
  onSelectFile,
}: FilterResultListProps) {
  const { t } = useTranslation();

  if (isLoading && files.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center px-4 py-6 text-11 text-sidebar-muted">
        {t('rightSidebar.fileBrowser.filterIndexing')}
      </div>
    );
  }
  if (files.length === 0 && indexError) {
    return (
      <div className="flex flex-1 items-center justify-center px-4 py-6 text-center text-11 text-sidebar-muted">
        {indexError === 'RG_UNAVAILABLE'
          ? t('rightSidebar.fileBrowser.filterRgUnavailable')
          : t('rightSidebar.fileBrowser.filterIndexFailed')}
      </div>
    );
  }
  if (files.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center px-4 py-6 text-11 text-sidebar-muted">
        <div>{t('rightSidebar.fileBrowser.filterNoMatch')}{skippedPaths && <div>{t('rightSidebar.fileBrowser.skippedPaths')}</div>}</div>
      </div>
    );
  }
  return (
    <div className="rsb-fbody-tree-scroll min-h-0 flex-1">
      <div className="flex h-full w-full flex-col gap-px overflow-y-auto py-2">
        {files.map((relPath) => {
          const slash = relPath.lastIndexOf('/');
          const basename = slash < 0 ? relPath : relPath.slice(slash + 1);
          const dirname = slash < 0 ? '' : relPath.slice(0, slash);
          const selected = relPath === selectedPath;
          return (
            <button
              type="button"
              key={relPath}
              onClick={() => onSelectFile(relPath)}
              title={relPath}
              className={cn(
                'flex w-full items-center gap-1.5 rounded-lg px-2 py-1 text-left text-sm',
                selected
                  ? 'bg-sidebar-item-active font-medium text-sidebar-item-active-foreground'
                  : 'text-foreground hover:bg-sidebar-item-hover',
              )}
            >
              <FileTypeIcon name={basename} size={14} className="shrink-0 text-sidebar-muted" />
              <span className="flex min-w-0 flex-1 flex-col leading-tight">
                <span className="truncate">{basename}</span>
                {dirname && (
                  <span className="truncate text-10 text-sidebar-muted">{dirname}</span>
                )}
              </span>
            </button>
          );
        })}
        {skippedPaths && <div className="px-2 py-2 text-10 text-sidebar-muted">{t('rightSidebar.fileBrowser.skippedPaths')}</div>}
        {truncated && (
          <div className="px-2 py-2 text-10 text-sidebar-muted">
            {t('rightSidebar.fileBrowser.filterTruncated', { limit: FILTER_RESULT_LIMIT })}
          </div>
        )}
      </div>
    </div>
  );
}
