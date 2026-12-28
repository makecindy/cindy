import { FileTypeTile } from '@/components/ui/file-type-tile';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/kbd';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Folder, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { shouldCardShortcutYield } from '@/lib/editableKeyboardTarget';
import { useSplitPaneFocus } from '@/features/cc-agent/splitPaneFocus';
import { cn } from '@/lib/utils';
import type { PendingGhostGrantConfirm } from '@/lib/makerChatStore';
import { Checkbox } from '@/components/ui/checkbox';

interface GhostGrantConfirmCardProps {
  pending: PendingGhostGrantConfirm;
  onRespond: (
    requestId: string,
    result: { confirmed: true; allowDirs?: boolean } | { confirmed: false },
  ) => void;
  shortcutsEnabled?: boolean;
  readOnly?: boolean;
  sshTask?: boolean;
}

export function GhostGrantConfirmCard({
  pending,
  onRespond,
  shortcutsEnabled = true,
  readOnly = false,
  sshTask = false,
}: GhostGrantConfirmCardProps) {
  const { t } = useTranslation();
  const isPaneFocused = useSplitPaneFocus();
  const cardRef = useRef<HTMLFieldSetElement>(null);
  const actionsDisabled = readOnly || Boolean(pending.submitting);
  const showShortcutHint = !readOnly && shortcutsEnabled && isPaneFocused;
  const [allowDirs, setAllowDirs] = useState(false);

  useEffect(() => {
    setAllowDirs(false);
  }, [pending.requestId]);

  const handleAllow = useCallback(() => {
    if (actionsDisabled) return;
    onRespond(pending.requestId, { confirmed: true, ...(allowDirs ? { allowDirs: true } : {}) });
  }, [onRespond, pending.requestId, allowDirs, actionsDisabled]);

  const handleDeny = useCallback(() => {
    if (actionsDisabled) return;
    onRespond(pending.requestId, { confirmed: false });
  }, [onRespond, pending.requestId, actionsDisabled]);

  useEffect(() => {
    if (!showShortcutHint || actionsDisabled) return;
    const handler = (e: KeyboardEvent) => {
      if (e.repeat) return;
      if (e.key !== 'Enter' && e.key !== 'Escape') return;
      if (e.key === 'Enter' && !(e.ctrlKey || e.metaKey)) return;
      const shortcutKind = e.key === 'Escape' ? 'dismiss' : 'modifiedActivate';
      if (shouldCardShortcutYield(e, shortcutKind, cardRef.current)) return;
      e.preventDefault();
      if (e.key === 'Escape') handleDeny();
      else handleAllow();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [showShortcutHint, actionsDisabled, handleAllow, handleDeny]);

  const descriptionKey =
    pending.lane === 'attachments'
      ? 'ghostGrant.confirm.descriptionAttachments'
      : pending.lane === 'dir'
        ? 'ghostGrant.confirm.descriptionDir'
        : pending.lane === 'reveal_path'
          ? 'ghostGrant.confirm.descriptionRevealPath'
          : pending.lane === 'fs_write'
            ? 'ghostGrant.confirm.descriptionFsWrite'
            : pending.lane === 'workspace'
              ? 'ghostGrant.confirm.descriptionWorkspace'
              : pending.lane === 'forge_source'
                ? pending.sourceTool === 'ghost_forge_install'
                  ? 'ghostGrant.confirm.descriptionForgeInstall'
                  : pending.sourceTool === 'ghost_forge_scaffold'
                    ? 'ghostGrant.confirm.descriptionForgeScaffold'
                    : pending.sourceTool === 'ghost_forge_pack'
                      ? 'ghostGrant.confirm.descriptionForgePack'
                      : 'ghostGrant.confirm.descriptionForgeSource'
                : pending.lane === 'outside_workdir'
                  ? pending.operation === 'read'
                    ? 'ghostGrant.confirm.descriptionOutsideRead'
                    : pending.operation === 'write'
                      ? 'ghostGrant.confirm.descriptionOutsideWrite'
                      : 'ghostGrant.confirm.descriptionOutsideWorkdir'
                  : pending.lane === 'handoff'
                    ? 'ghostGrant.confirm.descriptionHandoff'
                    : 'ghostGrant.confirm.descriptionSaveDir';

  return (
    <fieldset
      ref={cardRef}
      disabled={actionsDisabled}
      aria-busy={pending.submitting}
      className={cn(
        'w-full min-w-0 max-w-[914px] rounded-xl border p-4',
        'border-[var(--chat-input-border)] bg-[var(--chat-input-bg)]',
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-15 font-medium leading-tight text-[var(--chat-input-text)]">
            {t(
              pending.lane === 'reveal_path'
                ? 'ghostGrant.confirm.titleRevealPath'
                : 'ghostGrant.confirm.title',
              { name: pending.ghostName },
            )}
          </p>
          <p className="mt-1 text-12 leading-relaxed text-[var(--status-bar-meta)]">
            {t(descriptionKey)}
          </p>
          {sshTask ? (
            <p className="mt-1 text-12 font-medium leading-relaxed text-[var(--chat-input-text)]">
              {t('ghostGrant.confirm.sshLocalFiles')}
            </p>
          ) : null}
        </div>
        <Badge tone="outline" size="md">
          {t('ghostGrant.confirm.count', { count: pending.items.length })}
        </Badge>
      </div>

      <div className="mt-3 max-h-[296px] overflow-y-auto rounded-lg border border-[var(--perm-code-border)] bg-[var(--perm-code-bg)]">
        {pending.items.map((item, idx) => (
          <div
            key={`${item.absPath}#${idx}`}
            className="flex items-center gap-3 border-b border-[var(--chat-input-border)] px-3 py-2 last:border-b-0"
          >
            {item.previewDataUrl ? (
              <img
                src={item.previewDataUrl}
                alt={item.name}
                className="size-12 shrink-0 rounded-lg border border-[var(--chat-input-border)] object-cover"
              />
            ) : (
              <span className="flex size-12 shrink-0 items-center justify-center rounded-lg border border-[var(--chat-input-border)] text-[var(--status-bar-meta)]">
                {item.isDirectory ? <Folder className="size-5" /> : <FileTypeTile name={item.name} mimeType={item.mimeType} />}
              </span>
            )}
            <div className="min-w-0">
              <p className="truncate text-13 font-medium text-[var(--chat-input-text)]">{item.name}</p>
              <p className="mt-0.5 truncate text-11 text-[var(--status-bar-meta)]" title={item.absPath}>
                {item.absPath}
              </p>
              <p className="mt-0.5 text-11 text-[var(--status-bar-meta)]">
                {item.isDirectory && typeof item.fileCount === 'number'
                  ? t('ghostGrant.confirm.dirMeta', {
                      count: item.fileCount,
                      size: formatBytes(item.size),
                    })
                  : item.isDirectory
                    ? t('ghostGrant.confirm.directory')
                    : formatBytes(item.size)}
              </p>
            </div>
          </div>
        ))}
      </div>

      {pending.lane === 'attachments' ? (
        <label className="mt-3 flex cursor-pointer items-center gap-2 text-12 text-[var(--status-bar-meta)]">
          <Checkbox
            checked={allowDirs}
            disabled={actionsDisabled}
            onChange={(e) => setAllowDirs(e.target.checked)}
          />
          <span>{t('ghostGrant.confirm.allowDirs')}</span>
        </label>
      ) : null}

      <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
        <Button
          variant="secondary"
          size="md"
          compact
          type="button"
          disabled={actionsDisabled}
          onClick={handleDeny}
        >
          <X className="size-4" />
          <span>{t('ghostGrant.confirm.deny')}</span>
        </Button>
        <Button
          variant="cta"
          palette="permission"
          size="md"
          compact
          type="button"
          disabled={actionsDisabled}
          aria-busy={pending.submitting}
          onClick={handleAllow}
        >
          <Check className="size-4" />
          <span>
            {pending.submitting
              ? t('newChat.permissionPrompt.submitting')
              : t('ghostGrant.confirm.allow')}
          </span>
          {showShortcutHint ? (
            <Kbd tone="onSolid">
              {window.electronAPI?.platform === 'darwin' ? '⌘↵' : 'Ctrl+Enter'}
            </Kbd>
          ) : null}
        </Button>
      </div>
    </fieldset>
  );
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes;
  let unit = '';
  for (const u of units) {
    value /= 1024;
    unit = u;
    if (value < 1024) break;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${unit}`;
}
