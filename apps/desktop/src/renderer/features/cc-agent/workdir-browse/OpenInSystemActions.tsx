import { Button } from '@/components/ui/button';
import { openCindyPackageFile } from '@/cindy-brain/importCindyFile';
import { isCindyPackageFilePath } from '../../../../shared/cindyFile';
import { shouldShowOpenPathError } from '../../../../shared/openPathResult';
import { Eye, ExternalLink, FolderOpen, Package } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { MouseEvent } from 'react';

import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

export interface OpenInSystemActionsProps {
  absPath: string;
  fileName?: string;
  className?: string;
  systemPreview?: boolean;
  canOpen?: boolean;
  primaryOnly?: boolean;
  onOpened?: () => void;
}

export function canOpenSystemPreview() {
  return typeof window.electronAPI.openSystemPreview === 'function' &&
    ['darwin', 'win32'].includes(window.electronAPI.platform);
}

export async function openSystemPreview(absPath: string, errorMessage: string) {
  if (!(await window.electronAPI.openSystemPreview(absPath).catch(() => false))) toast.error(errorMessage);
}

export async function revealFileInFolder(params: { filePath: string; chatFile?: boolean }, t: TFunction) {
  try {
    const result = await window.electronAPI.showItemInFolder(params);
    if (!result.success) toast.error(result.error || t('ccAgent.common.openFolderFailed'));
  } catch (err) {
    toast.error(
      t('ccAgent.common.openFolderFailedWith', {
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

export function OpenInSystemActions({
  absPath,
  fileName,
  className,
  systemPreview = true,
  canOpen = true,
  primaryOnly = false,
  onOpened,
}: OpenInSystemActionsProps) {
  const { t } = useTranslation();
  const isCindyPackage = isCindyPackageFilePath(fileName ?? absPath);

  const onOpenFile = async (event: MouseEvent<HTMLButtonElement>) => {
    const button = event.currentTarget;
    if (isCindyPackage) {
      if (button.isConnected) onOpened?.();
      await openCindyPackageFile(absPath, undefined, { t });
      return;
    }
    try {
      const r = await window.electronAPI.openPath(absPath);
      if (shouldShowOpenPathError(r)) toast.error(r.error || t('ccAgent.common.openFailed'));
      if (r.success && button.isConnected) onOpened?.();
    } catch (err) {
      toast.error(
        t('ccAgent.common.openFailedWith', {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  };

  return (
    <div className={cn('flex flex-wrap items-center justify-center gap-2', className)}>
      {!primaryOnly && !isCindyPackage && systemPreview && canOpenSystemPreview() && (
        <Button variant="secondary" size="md" compact type="button"
          onClick={() => void openSystemPreview(absPath, t('ccAgent.common.openFailed'))}>
          <Eye size={14} />{t('ccAgent.workdirBrowse.systemPreview')}
        </Button>
      )}
      {canOpen && (
        <Button variant="cta" size="md" compact type="button" onClick={onOpenFile}>
          {isCindyPackage ? <Package size={14} /> : <ExternalLink size={14} />}
          {t(isCindyPackage ? 'cindyFiles.installInCindy' : 'ccAgent.workdirBrowse.unrenderable.openInSystem')}
        </Button>
      )}
      {!primaryOnly && (
        <Button variant="secondary" size="md" compact type="button" onClick={() => void revealFileInFolder({ filePath: absPath }, t)}>
          <FolderOpen size={14} />
          {t('ccAgent.workdirBrowse.unrenderable.revealFolder')}
        </Button>
      )}
    </div>
  );
}
