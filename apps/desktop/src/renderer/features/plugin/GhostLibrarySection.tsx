/**
 * GhostLibrarySection — 插件资料中的存储管理行。
 * ---------------------------------------------------------------------------
 * 只在 manifest 声明 library 能力时渲染。职责:
 *   - 展示位置(默认/自定义)、占用、磁盘余量、状态横幅(漂移/只读/orphaned);
 *   - 更改位置(宿主弹原生选择器 → 候选校验 → 确认 → 迁移状态机);
 *   - 恢复默认位置(反向迁移 + 撤销 binding);漂移时的「解除位置记录」恢复;
 *   - 删除作品数据——与卸载是**两个独立操作**,独立破坏性确认,进 30 天回收站。
 * 全部动作走 window.electronAPI.ghosts.library*(宿主裁决,插件无权发起)。
 * 样式常量与 GhostPluginDetailView 同值(语义 token,Light/Dark 自动适配)。
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { HardDrive, Loader2, RefreshCw } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Tip } from '@/components/ui/tooltip';
import { toast } from '@/lib/toast';
import type { GhostLibraryOverview } from '../../../shared/ghost';
import { PluginDetailRecordRow } from './PluginDetailRecord';

const ROW_CLASS = 'flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-13 leading-5';
const ACTION_BUTTON_CLASS =
  'text-13 font-medium text-[var(--text-primary)] transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:cursor-not-allowed disabled:opacity-50';
const DANGER_BUTTON_CLASS =
  'text-13 font-medium text-[var(--error-fg)] transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:cursor-not-allowed disabled:opacity-50';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const mb = bytes / 1024 / 1024;
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  if (mb >= 1) return `${Math.round(mb)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function GhostLibrarySection({ ghostId }: { ghostId: string }) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const [open, setOpen] = useState(false);
  const [overview, setOverview] = useState<GhostLibraryOverview | null>(null);
  const [busy, setBusy] = useState<'relocate' | 'delete' | 'reattach' | null>(null);
  const [loadError, setLoadError] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const next = await window.electronAPI.ghosts.libraryOverview(ghostId);
      setOverview(next);
      setLoadError(false);
    } catch {
      setLoadError(true);
    }
  }, [ghostId]);

  useEffect(() => {
    if (open) void refresh();
  }, [open, refresh]);

  const drifted = overview !== null && overview.state === 'unavailable';

  const handleChangeLocation = async () => {
    if (busy) return;
    const picked = await window.electronAPI.ghosts.libraryPickLocation(ghostId);
    if (!picked.ok) {
      if (!picked.cancelled) toast.error(picked.message ?? t('settings.ghosts.library.pickFailed'));
      return;
    }
    const candidate = picked.candidate!;
    if (picked.warnings && picked.warnings.length > 0) {
      const proceed = await confirm({
        title: t('settings.ghosts.library.cloudWarningTitle'),
        description: picked.warnings.join('\n'),
        confirmText: t('settings.ghosts.library.cloudWarningProceed'),
        cancelText: t('settings.ghosts.library.cancel'),
      });
      if (!proceed) return;
    }
    const ok = await confirm({
      title: t('settings.ghosts.library.relocateConfirmTitle'),
      description: t('settings.ghosts.library.relocateConfirmDescription'),
      confirmText: t('settings.ghosts.library.relocateConfirmText'),
      cancelText: t('settings.ghosts.library.cancel'),
    });
    if (!ok) return;
    setBusy('relocate');
    try {
      const res = await window.electronAPI.ghosts.libraryRelocate(ghostId, candidate);
      if (res.ok) {
        toast.success(t('settings.ghosts.library.relocateDone'));
      } else {
        toast.error(`${t('settings.ghosts.library.relocateFailed')}:${res.message ?? ''}`);
      }
    } finally {
      setBusy(null);
      void refresh();
    }
  };

  const handleRevertDefault = async () => {
    if (busy) return;
    const ok = await confirm({
      title: t('settings.ghosts.library.revertConfirmTitle'),
      description: t('settings.ghosts.library.relocateConfirmDescription'),
      confirmText: t('settings.ghosts.library.revertConfirmText'),
      cancelText: t('settings.ghosts.library.cancel'),
    });
    if (!ok) return;
    setBusy('relocate');
    try {
      const res = await window.electronAPI.ghosts.libraryRevertDefault(ghostId);
      if (!res.ok) toast.error(`${t('settings.ghosts.library.relocateFailed')}:${res.message ?? ''}`);
      else toast.success(t('settings.ghosts.library.relocateDone'));
    } finally {
      setBusy(null);
      void refresh();
    }
  };

  const handleUnbind = async () => {
    if (busy) return;
    const ok = await confirm({
      title: t('settings.ghosts.library.unbindConfirmTitle'),
      description: t('settings.ghosts.library.unbindConfirmDescription'),
      confirmText: t('settings.ghosts.library.unbindConfirmText'),
      cancelText: t('settings.ghosts.library.cancel'),
    });
    if (!ok) return;
    await window.electronAPI.ghosts.libraryUnbind(ghostId);
    void refresh();
  };

  const handleDelete = async () => {
    if (busy) return;
    // 删除确认由 Main 原生确认框裁决(唯一有效确认):preload 即使被其它
    // trusted renderer 调用也绕不过去。Renderer 不再先弹一次,避免双重确认。
    setBusy('delete');
    try {
      const res = await window.electronAPI.ghosts.libraryDelete(ghostId);
      if (res.ok) toast.success(t('settings.ghosts.library.deleteDone'));
      else if (!res.cancelled) toast.error(`${t('settings.ghosts.library.deleteFailed')}:${res.message ?? ''}`);
    } finally {
      setBusy(null);
      void refresh();
    }
  };

  const handleReattachLegacy = async () => {
    if (busy) return;
    // 确认框由 Main 弹出(换掉当前作品数据，唯一有效确认在 Main)。
    setBusy('reattach');
    try {
      const res = await window.electronAPI.ghosts.libraryReattachLegacy(ghostId);
      if (res.ok) toast.success(t('settings.ghosts.library.legacyReattachDone'));
      else if (!res.cancelled) {
        const failed = t('settings.ghosts.library.legacyReattachFailed');
        toast.error(res.message ? `${failed}:${res.message}` : failed);
      }
    } finally {
      setBusy(null);
      void refresh();
    }
  };

  return (
    <PluginDetailRecordRow icon={HardDrive} title={t('settings.ghosts.library.title')} open={open} onOpenChange={setOpen}>
      {open && <div>
        {loadError ? (
          <div className={ROW_CLASS}>
            <p className="text-[var(--warning-fg)]" role="status">{t('settings.ghosts.library.loadFailed')}</p>
            <button type="button" className={ACTION_BUTTON_CLASS} onClick={() => void refresh()}>
              {t('settings.ghosts.library.refresh')}
            </button>
          </div>
        ) : overview === null ? (
          <p className="text-13 text-[var(--text-tertiary)]">{t('settings.ghosts.library.loading')}</p>
        ) : (
          <>
            {drifted ? (
              <p className="mb-3 text-13 text-[var(--warning-fg)]">
                {overview.reason === 'disk-missing'
                  ? t('settings.ghosts.library.stateDiskMissing')
                  : t('settings.ghosts.library.stateBindingMoved')}
              </p>
            ) : null}
            {overview.state === 'readonly' ? (
              <p className="mb-3 text-13 text-[var(--warning-fg)]">{t('settings.ghosts.library.stateReadonly')}</p>
            ) : null}
            {overview.orphaned ? (
              <p className="mb-3 text-13 text-[var(--text-secondary)]">{t('settings.ghosts.library.orphanedBanner')}</p>
            ) : null}
            {overview.legacyLibraryInUse ? (
              <p className="mb-3 text-13 text-[var(--text-secondary)]">{t('settings.ghosts.library.legacyInUseBanner')}</p>
            ) : null}
            {overview.legacyLibrary ? (
              <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                <p className="min-w-0 flex-1 text-13 text-[var(--text-secondary)]">
                  {t(
                    overview.legacyLibrary.provenance === 'unknown'
                      ? 'settings.ghosts.library.legacyFoundUnknownBanner'
                      : 'settings.ghosts.library.legacyFoundBanner',
                    {
                      size: formatBytes(overview.legacyLibrary.usedBytes),
                      count: overview.legacyLibrary.fileCount,
                    },
                  )}
                </p>
                <button
                  type="button"
                  className={ACTION_BUTTON_CLASS}
                  disabled={busy !== null}
                  onClick={() => void handleReattachLegacy()}
                >
                  {busy === 'reattach' ? t('settings.ghosts.library.legacyReattachBusy') : t('settings.ghosts.library.legacyReattach')}
                </button>
              </div>
            ) : null}
            <div className="space-y-2">
              <div className={ROW_CLASS}>
                <span className="text-[var(--text-secondary)]">{t('settings.ghosts.library.locationLabel')}</span>
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="min-w-0 break-all text-[var(--text-primary)]">
                    {overview.location === 'custom' && overview.customCandidate
                      ? overview.customCandidate
                      : t('settings.ghosts.library.locationDefault')}
                  </span>
                  <button type="button" className={ACTION_BUTTON_CLASS} disabled={busy !== null} onClick={() => void handleChangeLocation()}>
                    {t('settings.ghosts.library.changeLocation')}
                  </button>
                </div>
              </div>
              <div className={ROW_CLASS}>
                <span className="text-[var(--text-secondary)]">{t('settings.ghosts.library.usageLabel')}</span>
                <span className="inline-flex items-center gap-2 text-[var(--text-primary)]">
                  {formatBytes(overview.usedBytes)} · {overview.fileCount} {t('settings.ghosts.library.filesUnit')}
                  <Tip text={t('settings.ghosts.library.refresh')}>
                    <Button
                      type="button"
                      variant="secondary"
                      tone="quiet"
                      size="sm"
                      className="w-7 p-0"
                      disabled={busy !== null}
                      onClick={() => void refresh()}
                      aria-label={t('settings.ghosts.library.refresh')}
                    >
                      <RefreshCw size={14} aria-hidden="true" />
                    </Button>
                  </Tip>
                </span>
              </div>
              {overview.diskFreeBytes !== null ? (
                <div className={ROW_CLASS}>
                  <span className="text-[var(--text-secondary)]">{t('settings.ghosts.library.diskFreeLabel')}</span>
                  <span className="text-[var(--text-primary)]">{formatBytes(overview.diskFreeBytes)}</span>
                </div>
              ) : null}
            </div>
            {overview.softLimitExceeded ? (
              <p className="mt-3 text-12 text-[var(--warning-fg)]">
                {t('settings.ghosts.library.softLimitWarning', { limit: formatBytes(overview.softLimitBytes) })}
              </p>
            ) : null}
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-default)] pt-3">
              {busy === 'relocate' ? (
                <span className="inline-flex items-center gap-1.5 text-13 text-[var(--text-secondary)]">
                  <span className="inline-flex animate-spin">
                    <Loader2 size={14} aria-hidden="true" />
                  </span>
                  {t('settings.ghosts.library.relocateBusy')}
                </span>
              ) : (
                drifted ? (
                  <button type="button" className={ACTION_BUTTON_CLASS} disabled={busy !== null} onClick={() => void handleUnbind()}>
                    {t('settings.ghosts.library.unbind')}
                  </button>
                ) : overview.location === 'custom' ? (
                  <button type="button" className={ACTION_BUTTON_CLASS} disabled={busy !== null} onClick={() => void handleRevertDefault()}>
                    {t('settings.ghosts.library.revertDefault')}
                  </button>
                ) : null
              )}
              <button
                type="button"
                className={`ml-auto ${DANGER_BUTTON_CLASS}`}
                disabled={busy !== null}
                onClick={() => void handleDelete()}
              >
                {busy === 'delete' ? t('settings.ghosts.library.deleteBusy') : t('settings.ghosts.library.deleteData')}
              </button>
            </div>
          </>
        )}
      </div>}
    </PluginDetailRecordRow>
  );
}
