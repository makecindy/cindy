import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { openCindyPackageFile } from '@/cindy-brain/importCindyFile';
import { isCindyPackageFilePath } from '../../../../shared/cindyFile';
import { shouldShowOpenPathError } from '../../../../shared/openPathResult';
import { Eye, ExternalLink, FolderOpen, Package } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { useState, type MouseEvent } from 'react';

import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import type { VideoStreamActions } from './hooks/useFileContent';

export interface OpenInSystemActionsProps {
  absPath: string | VideoStreamActions['fetchCopy'];
  fileName?: string;
  className?: string;
  systemPreview?: boolean;
  canOpen?: boolean;
  primaryOnly?: boolean;
  onOpened?: () => void;
  onFetchingChange?: (fetching: boolean) => void;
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
  onFetchingChange,
}: OpenInSystemActionsProps) {
  const { t } = useTranslation();
  const isCindyPackage = isCindyPackageFilePath(fileName ?? (typeof absPath === 'string' ? absPath : ''));
  const [fetching, setFetching] = useState(false);
  const [pendingOpen, setPendingOpen] = useState<{ path: string; button: HTMLButtonElement } | null>(null);
  const openLabel = t(isCindyPackage ? 'cindyFiles.installInCindy' : 'ccAgent.workdirBrowse.unrenderable.openInSystem');

  const withLocalPath = async (
    event: MouseEvent<HTMLButtonElement>,
    action: (path: string, button: HTMLButtonElement) => Promise<void>,
    confirmStale = false,
  ) => {
    const button = event.currentTarget;
    if (typeof absPath === 'string') return action(absPath, button);
    setFetching(true);
    onFetchingChange?.(true);
    const copy = await absPath().catch(() => null);
    setFetching(false);
    onFetchingChange?.(false);
    if (!button.isConnected) return;
    if (!copy) {
      toast.error(t('ccAgent.common.openFailed'));
      return;
    }
    if (confirmStale && copy.stale) {
      setPendingOpen({ path: copy.cachePath, button });
      return;
    }
    await action(copy.cachePath, button);
  };

  const openFile = async (path: string, button: HTMLButtonElement) => {
    if (isCindyPackage) {
      if (button.isConnected) onOpened?.();
      await openCindyPackageFile(path, undefined, { t });
      return;
    }
    try {
      const r = await window.electronAPI.openPath(path);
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
      {!primaryOnly && !isCindyPackage && systemPreview && typeof absPath === 'string' && canOpenSystemPreview() && (
        <Button variant="secondary" size="md" compact type="button"
          onClick={() => void openSystemPreview(absPath, t('ccAgent.common.openFailed'))}>
          <Eye size={14} />{t('ccAgent.workdirBrowse.systemPreview')}
        </Button>
      )}
      {canOpen && (
        <Button variant="cta" size="md" compact type="button" disabled={fetching}
          onClick={(event) => void withLocalPath(event, openFile, true)}>
          {isCindyPackage ? <Package size={14} /> : <ExternalLink size={14} />}
          {openLabel}
        </Button>
      )}
      {pendingOpen && (
        <ConfirmDialog
          open
          onOpenChange={(open) => { if (!open) setPendingOpen(null); }}
          title={openLabel}
          description={t('ccAgent.workdirBrowse.fileBody.cachedStaleNotice')}
          confirmText={openLabel}
          onConfirm={() => {
            setPendingOpen(null);
            if (pendingOpen.button.isConnected) void openFile(pendingOpen.path, pendingOpen.button);
          }}
        />
      )}
      {!primaryOnly && (
        <Button variant="secondary" size="md" compact type="button" disabled={fetching}
          onClick={(event) => void withLocalPath(event, (path) => revealFileInFolder({ filePath: path }, t))}>
          <FolderOpen size={14} />
          {t('ccAgent.workdirBrowse.unrenderable.revealFolder')}
        </Button>
      )}
    </div>
  );
}
