import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { isCindyPackageFilePath } from '../../../../shared/cindyFile';
import { isRemoteFileOpenBlocked } from '../../../../shared/remoteFileOpenSafety';
import { OpenInSystemActions } from './OpenInSystemActions';
import { FileTypeTile } from '@/components/ui/file-type-tile';
import { basename, formatBytes, formatMtime, joinPath } from './lib/fileMeta';

export interface UnrenderablePlaceholderProps {
  workdir: string;
  relPath: string;
  size: number;
  mtimeMs: number;
  remote?: boolean;
  oversize?: boolean;
  localCopyPath?: string | null;
}

export function UnrenderablePlaceholder({
  workdir,
  relPath,
  size,
  mtimeMs,
  remote = false,
  oversize = false,
  localCopyPath = null,
}: UnrenderablePlaceholderProps) {
  const { t } = useTranslation();
  const name = basename(relPath);
  const absPath = joinPath(workdir, relPath);
  const isCindyPackage =
    isCindyPackageFilePath(relPath) && !oversize && (!remote || Boolean(localCopyPath));
  const canOpenCopy =
    localCopyPath !== null && ![relPath, localCopyPath].some(isRemoteFileOpenBlocked);

  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-5 px-8">
      <div
        className={cn(
          'flex size-16 items-center justify-center rounded-full',
          'bg-[var(--chat-input-chip-bg)]',
        )}
      >
        <FileTypeTile name={name} />
      </div>
      <div className="flex flex-col items-center gap-1.5">
        <div className="text-base font-semibold text-foreground">{name}</div>
        <div className="text-xs text-[var(--cmd-palette-item-meta)]">
          {formatBytes(size)} · {t('ccAgent.workdirBrowse.unrenderable.modifiedAt', { time: formatMtime(mtimeMs) })}
        </div>
        <div className="text-13 text-[var(--cmd-palette-item-meta)]">
          {t(
            isCindyPackage
              ? 'cindyFiles.packageReadyHint'
              : localCopyPath
                ? canOpenCopy
                  ? 'ccAgent.workdirBrowse.unrenderable.cachedLocally'
                  : 'ccAgent.workdirBrowse.unrenderable.cachedProgram'
                : oversize
                  ? 'ccAgent.workdirBrowse.unrenderable.remoteOversize'
                  : remote
                    ? 'ccAgent.workdirBrowse.unrenderable.remoteNotSupported'
                    : 'ccAgent.workdirBrowse.unrenderable.notSupported',
          )}
        </div>
      </div>
      {localCopyPath ? (
        <OpenInSystemActions absPath={localCopyPath} fileName={relPath} systemPreview={false} canOpen={canOpenCopy} />
      ) : (
        !remote && <OpenInSystemActions absPath={absPath} fileName={relPath} />
      )}
    </div>
  );
}
