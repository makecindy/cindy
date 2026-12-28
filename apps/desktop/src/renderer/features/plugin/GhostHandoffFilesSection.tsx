import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FileText, FolderOpen, RefreshCw } from 'lucide-react';

import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { useOptionalDataOwnerGeneration } from '@/contexts/AuthContext';
import { toast } from '@/lib/toast';
import { SettingsCard } from '@/components/ui/settings-rows';
import type { GhostHandoffFile } from '../../../shared/ghost';
import { PluginLimitedList } from './PluginPermissionList';

const SECTION_CLASS = 'mt-10';
const DANGER_BUTTON_CLASS =
  'shrink-0 text-13 font-medium text-[var(--error-fg)] transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:cursor-not-allowed disabled:opacity-50';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  const mb = bytes / 1024 / 1024;
  if (mb >= 1) return `${mb >= 10 ? Math.round(mb) : mb.toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function GhostHandoffFilesSection({ ghostId, declared }: { ghostId: string; declared: boolean }) {
  const [files, setFiles] = useState<GhostHandoffFile[] | null>(null);
  const [folder, setFolder] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const ownerGeneration = useOptionalDataOwnerGeneration();
  const request = useRef(0);
  const receipt = useRef<string | null>(null);
  const shownGhost = useRef(ghostId);
  useLayoutEffect(() => {
    shownGhost.current = ghostId;
  }, [ghostId]);

  const refresh = useCallback(async () => {
    if (shownGhost.current !== ghostId) return;
    const current = ++request.current;
    setFolder(null);
    let source: string | null;
    try {
      const result = await window.electronAPI.ghosts.handoffList(ghostId, true);
      source = Array.isArray(result) ? null : result.source;
      if (current !== request.current) {
        if (source) void window.electronAPI.ghosts.handoffList(ghostId, source).catch(() => {});
        return;
      }
      receipt.current = source;
      setFiles(Array.isArray(result) ? result : result.files);
      setFailed(false);
    } catch {
      if (current === request.current) setFailed(true);
      return;
    }
    if (source && await window.electronAPI.ghosts.handoffFolder(ghostId, source).catch(() => null)
      && current === request.current) setFolder(source);
  }, [ghostId]);

  useLayoutEffect(() => {
    const api = window.electronAPI.ghosts;
    setFiles(null);
    setFolder(null);
    setFailed(false);
    void refresh();
    return () => {
      ++request.current;
      if (receipt.current) void Promise.resolve(api.handoffList(ghostId, receipt.current)).catch(() => {});
      receipt.current = null;
    };
  }, [refresh, ghostId, ownerGeneration]);

  if (!declared && !files?.length) return null;
  return <HandoffFilesBody ghostId={ghostId} files={files} folder={folder} clearFolder={source => setFolder(current => current === source ? null : current)} failed={failed} refresh={refresh} />;
}

function HandoffFilesBody({
  ghostId,
  files,
  folder,
  clearFolder,
  failed,
  refresh,
}: {
  ghostId: string;
  files: GhostHandoffFile[] | null;
  folder: string | null;
  clearFolder: (source: string) => void;
  failed: boolean;
  refresh: () => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const { confirm } = useConfirmDialog();
  const [deleting, setDeleting] = useState<string | null>(null);
  const ownerGeneration = useOptionalDataOwnerGeneration();
  const lifetime = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, [ghostId, ownerGeneration]);
  const formatTime = (value: number) =>
    new Date(value).toLocaleString(i18n.language, { dateStyle: 'medium', timeStyle: 'short' });

  const openLabel = t(
    window.electronAPI?.platform === 'darwin'
      ? 'settings.ghosts.handoff.openInFinder'
      : 'settings.ghosts.handoff.openInExplorer',
  );
  const openFolder = () => {
    if (!folder) return;
    void window.electronAPI.ghosts.handoffFolder(ghostId, folder, true).then(
      result => { if (!result) clearFolder(folder); },
      () => { clearFolder(folder); toast.error(t('settings.ghosts.errors.generic')); },
    );
  };

  const handleDelete = async (file: GhostHandoffFile) => {
    if (deleting) return;
    const signal = lifetime.current?.signal;
    const ok = await confirm({
      title: t('settings.ghosts.handoff.deleteTitle'),
      description: t('settings.ghosts.handoff.deleteDescription', { name: file.name }),
      confirmText: t('settings.ghosts.handoff.delete'),
      cancelText: t('settings.ghosts.handoff.cancel'),
      confirmVariant: 'destructive',
    }, signal);
    if (!ok || signal?.aborted) return;
    setDeleting(file.ref);
    try {
      await window.electronAPI.ghosts.handoffDelete(ghostId, file.ref);
    } catch {
      toast.error(t('settings.ghosts.handoff.deleteFailed'));
    } finally {
      setDeleting(null);
      void refresh();
    }
  };

  return (
    <section className={SECTION_CLASS} aria-labelledby="ghost-handoff-title">
      <div className="flex items-center justify-between gap-3">
        <h3 id="ghost-handoff-title" className="flex items-center gap-2 text-18 font-medium leading-[1.444] text-[var(--text-primary)]">
          <FileText size={18} className="shrink-0 text-[var(--text-secondary)]" aria-hidden="true" />
          {t('settings.ghosts.handoff.title')}
        </h3>
        <div className="flex items-center gap-1">
          <Tip text={openLabel}>
            <Button
              variant="secondary"
              tone="quiet"
              size="sm"
              className="w-7 p-0"
              disabled={!folder || !files?.length}
              onClick={openFolder}
              aria-label={openLabel}
            >
              <FolderOpen size={14} aria-hidden="true" />
            </Button>
          </Tip>
          <Tip text={t('settings.ghosts.handoff.refresh')}>
            <Button
              variant="secondary"
              tone="quiet"
              size="sm"
              className="w-7 p-0"
              onClick={() => void refresh()}
              aria-label={t('settings.ghosts.handoff.refresh')}
            >
              <RefreshCw size={14} aria-hidden="true" />
            </Button>
          </Tip>
        </div>
      </div>
      <SettingsCard className="mt-4">
        <p className="plugin-wallpaper-note px-4 pt-4 text-13 leading-[1.54] text-[var(--text-secondary)] last:pb-4">{t('settings.ghosts.handoff.description')}</p>
        {failed ? (
          <p className="p-4 text-13 text-[var(--warning-fg)]">{t('settings.ghosts.handoff.loadFailed')}</p>
        ) : files === null ? null : files.length === 0 ? (
          <p className="p-4 text-13 text-[var(--text-tertiary)]">{t('settings.ghosts.handoff.empty')}</p>
        ) : (
          <PluginLimitedList items={files} choiceKey="handoffFiles" buttonClassName="mx-4 mb-3" renderItem={file => (
              <li
                key={file.ref}
                className="flex items-center justify-between gap-4 border-b border-[var(--border-default)] px-4 py-3 last:border-b-0"
              >
                <div className="min-w-0">
                  <p className="truncate text-13 font-medium text-[var(--text-primary)]" title={file.name}>
                    {file.name}
                  </p>
                  <p className="mt-0.5 text-12 text-[var(--text-secondary)]">
                    {t('settings.ghosts.handoff.meta', {
                      size: formatBytes(file.size),
                      handedAt: formatTime(file.createdAt),
                      expiresAt: formatTime(file.expiresAt),
                    })}
                  </p>
                </div>
                <button
                  type="button"
                  className={DANGER_BUTTON_CLASS}
                  disabled={deleting !== null}
                  aria-label={t('settings.ghosts.handoff.deleteNamed', { name: file.name })}
                  onClick={() => void handleDelete(file)}
                >
                  {t('settings.ghosts.handoff.delete')}
                </button>
              </li>
          )} />
        )}
      </SettingsCard>
    </section>
  );
}
