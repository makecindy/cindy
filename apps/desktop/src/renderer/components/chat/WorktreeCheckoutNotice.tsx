import { Info } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { useWorktreeForSession } from '@/contexts/WorktreeContext';
import { insertPromptIntoComposer } from '@/lib/composerActionsBus';
import { toast } from '@/lib/toast';

export function WorktreeCheckoutNotice({
  sessionId,
  canRequestCheckout,
  style,
}: {
  sessionId: string;
  canRequestCheckout?: boolean;
  style?: React.CSSProperties;
}) {
  const { t } = useTranslation();
  const worktree = useWorktreeForSession(sessionId, { includeInvalid: true });
  if (!worktree?.pendingCommit || !worktree.branch) return null;

  return (
    <div
      role="status"
      className="mx-auto flex max-w-full items-start gap-2 rounded-xl border border-border bg-[var(--surface)] px-3 py-2 text-xs text-[var(--text-secondary)]"
      style={style}
    >
      <Info aria-hidden="true" size={14} className="mt-0.5 shrink-0" />
      <span className="min-w-0 break-words">
        {t('chat.worktreeCheckoutPending', { workspace: worktree.name, branch: worktree.branch })}
        {canRequestCheckout && (
          <span className="mt-1 block">
            {t('chat.worktreeCheckoutRecovery')}{' '}
            <Button
              variant="secondary"
              size="xs"
              compact
              className="h-auto min-h-6 max-w-full whitespace-normal text-12"
              onClick={() => {
                if (!insertPromptIntoComposer({ targetSessionId: sessionId, text: t('chat.worktreeCheckoutRequest') })) {
                  toast.warning(t('chat.worktreeCheckoutInsertFailed'));
                }
              }}
            >
              {t('chat.worktreeCheckoutInsert')}
            </Button>
          </span>
        )}
      </span>
    </div>
  );
}
