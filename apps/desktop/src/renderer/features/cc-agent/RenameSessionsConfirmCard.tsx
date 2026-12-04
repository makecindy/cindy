import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/kbd';
/**
 * RenameSessionsConfirmCard
 * ---------------------------------------------------------------------------
 * rename_sessions 工具的写入前确认卡片(kind='rename_sessions_confirm')。
 * agent 只能发起待改清单;用户在卡片上确认后 main 才继续写库。
 */

import { useCallback, useEffect } from 'react';
import { Check, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { useSplitPaneFocus } from './splitPaneFocus';
import type { PendingRenameSessionsConfirm } from '@/lib/makerChatStore';

interface RenameSessionsConfirmCardProps {
  /** Only the task owning hardware actions may consume window-level shortcuts. */
  keyboardShortcutsEnabled?: boolean;
  pending: PendingRenameSessionsConfirm;
  onRespond: (result: { confirmed: true } | { confirmed: false }) => void;
}

export function RenameSessionsConfirmCard({
  keyboardShortcutsEnabled: keyboardShortcutsRequested = true,
  pending,
  onRespond,
}: RenameSessionsConfirmCardProps) {
  const { t } = useTranslation();
  // A companion split pane (e.g. a group chat) reports whether it owns the route;
  // callers that already pass task ownership are unaffected outside such panes.
  const paneFocused = useSplitPaneFocus();
  const keyboardShortcutsEnabled = keyboardShortcutsRequested && paneFocused;

  const handleSubmit = useCallback(() => {
    onRespond({ confirmed: true });
  }, [onRespond]);

  const handleCancel = useCallback(() => {
    onRespond({ confirmed: false });
  }, [onRespond]);

  useEffect(() => {
    if (!keyboardShortcutsEnabled) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        handleSubmit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        handleCancel();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [keyboardShortcutsEnabled, handleSubmit, handleCancel]);

  return (
    <div
      className={cn(
        'w-full max-w-[914px] rounded-xl border p-4',
        'border-[var(--chat-input-border)] bg-[var(--chat-input-bg)]',
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-15 font-medium leading-tight text-[var(--chat-input-text)]">
            {t('renameSessions.confirm.title')}
          </p>
          <p className="mt-1 text-12 leading-relaxed text-[var(--status-bar-meta)]">
            {t('renameSessions.confirm.description', { count: pending.changes.length })}
          </p>
        </div>
        <Badge tone="outline" size="md">
          {t('renameSessions.confirm.count', { count: pending.changes.length })}
        </Badge>
      </div>

      <div className="mt-3 max-h-[280px] overflow-y-auto rounded-lg border border-[var(--perm-code-border)] bg-[var(--perm-code-bg)]">
        {pending.changes.map((change) => (
          <div
            key={change.sessionId}
            className="border-b border-[var(--chat-input-border)] px-3 py-2 last:border-b-0"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="truncate text-12 text-[var(--status-bar-meta)]">
                  {change.workingDir ?? t('renameSessions.confirm.noWorkingDir')}
                </p>
                <p className="mt-1 text-13 leading-snug text-[var(--chat-input-text)]">
                  <span className="text-[var(--status-bar-meta)]">
                    {t('renameSessions.confirm.from')}
                  </span>{' '}
                  <span className="break-words">
                    {change.currentTitle ?? t('renameSessions.confirm.untitled')}
                  </span>
                </p>
                <p className="mt-1 text-13 leading-snug text-[var(--chat-input-text)]">
                  <span className="text-[var(--status-bar-meta)]">
                    {t('renameSessions.confirm.to')}
                  </span>{' '}
                  <span className="break-words font-medium">{change.newTitle}</span>
                </p>
              </div>
              <time className="shrink-0 text-11 text-[var(--status-bar-meta)]">
                {formatTime(change.updatedAt)}
              </time>
            </div>
          </div>
        ))}
      </div>

      <div className="mt-4 flex items-center justify-end gap-2">
        <Button variant="secondary" size="md" compact type="button" onClick={handleCancel}>
          <X className="size-4" />
          <span>{t('renameSessions.confirm.cancel')}</span>
        </Button>
        <Button variant="cta"
          palette="permission" size="md" compact type="button" onClick={handleSubmit}>
          <Check className="size-4" />
          <span>{t('renameSessions.confirm.apply')}</span>
          <Kbd tone="onSolid">
            {window.electronAPI?.platform === 'darwin' ? '⌘↵' : 'Ctrl+Enter'}
          </Kbd>
        </Button>
      </div>
    </div>
  );
}

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}
