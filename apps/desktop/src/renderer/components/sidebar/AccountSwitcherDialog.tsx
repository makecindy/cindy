import { Button } from '@/components/ui/button';
import * as Dialog from '@radix-ui/react-dialog';
import { useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { Building2, Check, Plus, UserRound, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Spinner } from '@/components/ui/spinner';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Tip } from '@/components/ui/tooltip';
import { useAuth } from '@/contexts/AuthContext';
import {
  focusUnsavedAnnotationPreview,
  UnsavedAnnotationPreviewError,
} from '@/components/chat/messageStreamAnnotationGuard';
import type { DesktopSavedAccount } from '@/lib/authService';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { extractIpcError, hostProfileHoldI18nKey } from '@/utils/ipcError';

interface AccountSwitcherDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAddAccount: () => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
}

function AccountAvatar({ account }: { account: DesktopSavedAccount }) {
  const [imageFailed, setImageFailed] = useState(false);
  const imageUrl = account.kind === 'org' ? account.orgLogoUrl : account.avatarUrl;

  useEffect(() => setImageFailed(false), [imageUrl]);

  if (imageUrl && !imageFailed) {
    return (
      <img
        src={imageUrl}
        alt=""
        className="h-10 w-10 shrink-0 rounded-full object-cover"
        onError={() => setImageFailed(true)}
      />
    );
  }

  return (
    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-[var(--border-default)] bg-[var(--surface-hover)] text-[var(--text-secondary)]">
      {account.kind === 'org' ? (
        <Building2 className="h-5 w-5" aria-hidden="true" />
      ) : (
        <UserRound className="h-5 w-5" aria-hidden="true" />
      )}
    </span>
  );
}

export function AccountSwitcherDialog({
  open,
  onOpenChange,
  onAddAccount,
  triggerRef,
}: AccountSwitcherDialogProps) {
  const { listAccounts, syncAccounts, switchAccount } = useAuth();
  const restoreAnnotationFocusRef = useRef(false);
  const confirmDialog = useOptionalConfirmDialog();
  const { t } = useTranslation();
  const [accounts, setAccounts] = useState<DesktopSavedAccount[]>([]);
  const [mutationAllowed, setMutationAllowed] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [switchingKey, setSwitchingKey] = useState<string | null>(null);
  const [addingAccount, setAddingAccount] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setSyncing(true);

    void listAccounts()
      .then((snapshot) => {
        if (!active) return;
        setAccounts(snapshot.accounts);
        setMutationAllowed(snapshot.mutationAllowed);
      })
      .then(() => syncAccounts())
      .then((snapshot) => {
        if (!active) return;
        setAccounts(snapshot.accounts);
        setMutationAllowed(snapshot.mutationAllowed);
      })
      .catch(() => {
        if (active) toast.error(t('sidebar.accountSwitcher.syncFailed'));
      })
      .finally(() => {
        if (active) setSyncing(false);
      });

    return () => {
      active = false;
    };
  }, [listAccounts, open, syncAccounts, t]);

  const promptRunningTaskInterruption = async (): Promise<boolean> => {
    if (!confirmDialog) return false;
    return confirmDialog.confirm({
      title: t('sidebar.accountSwitcher.runningTaskTitle'),
      description: t('sidebar.accountSwitcher.runningTaskDescription'),
      confirmText: t('sidebar.accountSwitcher.runningTaskConfirm'),
      cancelText: t('logic.confirm.cancel'),
      confirmVariant: 'destructive',
    });
  };

  const checkLocalRunningTaskInterruption = async (): Promise<'none' | 'confirmed' | 'cancelled'> => {
    const { makerChatStore } = await import('@/lib/makerChatStore');
    const hasRunningTask = [...makerChatStore.getRunningSnapshot().values()].some(
      (status) => status.isRunning,
    );
    if (!hasRunningTask) return 'none';
    return (await promptRunningTaskInterruption()) ? 'confirmed' : 'cancelled';
  };

  const handleSwitch = async (account: DesktopSavedAccount) => {
    if (account.isCurrent || switchingKey || addingAccount || !mutationAllowed) return;
    setSwitchingKey(account.accountKey);

    try {
      const localCheck = await checkLocalRunningTaskInterruption();
      if (localCheck === 'cancelled') return;

      try {
        await switchAccount(account.accountKey);
      } catch (error) {
        if (extractIpcError(error)?.code !== 'RUNNING_TURNS_CONFIRMATION_REQUIRED') throw error;
        const confirmed = localCheck === 'confirmed' || (await promptRunningTaskInterruption());
        if (!confirmed) return;
        await switchAccount(account.accountKey, { interruptConfirmed: true });
      }
      onOpenChange(false);
    } catch (error) {
      if (error instanceof UnsavedAnnotationPreviewError) {
        restoreAnnotationFocusRef.current = true;
        onOpenChange(false);
        return;
      }
      const holdKey = hostProfileHoldI18nKey(error);
      toast.error(t(holdKey ?? 'sidebar.accountSwitcher.switchFailed'));
    } finally {
      setSwitchingKey(null);
    }
  };

  const handleAddAccount = async () => {
    if (switchingKey || addingAccount || !mutationAllowed) return;
    setAddingAccount(true);
    try {
      if ((await checkLocalRunningTaskInterruption()) === 'cancelled') return;
      onAddAccount();
    } catch {
      toast.error(t('sidebar.accountSwitcher.switchFailed'));
    } finally {
      setAddingAccount(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay
          className="modal-scrim fixed inset-0 z-modal"
          style={{ WebkitAppRegion: 'no-drag' } as CSSProperties}
        />
        <Dialog.Content
          onPointerDownOutside={(event) => event.preventDefault()}
          ref={contentRef}
          tabIndex={-1}
          className={cn(
            'modal-panel fixed left-1/2 top-1/2 z-modal w-[420px] max-w-[calc(100vw-32px)] -translate-x-1/2 -translate-y-1/2',
            'select-none p-5',
          )}
          style={{ WebkitAppRegion: 'no-drag' } as CSSProperties}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            contentRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (restoreAnnotationFocusRef.current) {
              restoreAnnotationFocusRef.current = false;
              if (focusUnsavedAnnotationPreview()) return;
            }
            triggerRef.current?.focus();
          }}
        >
          <Dialog.Title className="pr-10 text-18 font-medium text-[var(--confirm-title)]">
            {t('sidebar.accountSwitcher.title')}
          </Dialog.Title>
          <Dialog.Description className="mt-1 pr-10 text-13 text-[var(--confirm-desc)]">
            {t('sidebar.accountSwitcher.description')}
          </Dialog.Description>
          <Dialog.Close asChild>
            <Tip
              text={t('sidebar.accountSwitcher.close')}
              side="bottom"
            >
              <button
                type="button"
                aria-label={t('sidebar.accountSwitcher.close')}
                className="absolute right-3 top-3 flex h-8 w-8 items-center justify-center rounded-full text-[var(--confirm-desc)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--confirm-title)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </Tip>
          </Dialog.Close>

          <div className="mt-4 max-h-[360px] space-y-1 overflow-y-auto" aria-live="polite">
            {accounts.map((account) => {
              const switching = switchingKey === account.accountKey;
              const hasDistinctOrgName =
                account.kind === 'org' &&
                Boolean(account.orgName?.trim()) &&
                account.orgName !== account.displayName;
              const primaryLabel = hasDistinctOrgName ? account.orgName : account.displayName;
              const secondaryLabel =
                account.kind === 'org' && hasDistinctOrgName ? account.displayName : account.email;
              return (
                <button
                  key={account.accountKey}
                  type="button"
                  disabled={
                    account.isCurrent ||
                    switchingKey !== null ||
                    addingAccount ||
                    !mutationAllowed
                  }
                  onClick={() => void handleSwitch(account)}
                  className={cn(
                    'flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors',
                    'hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                    'disabled:cursor-default disabled:opacity-100',
                  )}
                >
                  <AccountAvatar account={account} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-14 font-medium text-[var(--text-primary)]">
                      {primaryLabel}
                    </span>
                    {secondaryLabel ? (
                      <span className="mt-0.5 block truncate text-12 text-[var(--text-secondary)]">
                        {secondaryLabel}
                      </span>
                    ) : null}
                  </span>
                  {switching ? (
                    <Spinner size={16} className="text-[var(--text-secondary)]" />
                  ) : account.isCurrent ? (
                    <Check
                      className="h-4 w-4 shrink-0 text-[var(--text-primary)]"
                      aria-hidden="true"
                    />
                  ) : null}
                </button>
              );
            })}
            {syncing ? (
              <div className="flex items-center justify-center gap-2 py-3 text-12 text-[var(--text-secondary)]">
                <Spinner size={14} />
                {t('sidebar.accountSwitcher.syncing')}
              </div>
            ) : null}
          </div>

          <div className="mt-4 border-t border-[var(--border-default)] pt-4">
            <Button
              variant="secondary"
              size="lg"
              compact
              loading={addingAccount}
              type="button"
              disabled={!mutationAllowed || switchingKey !== null || addingAccount}
              onClick={() => void handleAddAccount()}
              title={t('sidebar.accountSwitcher.addAccount')}
              className="w-full min-w-0"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span className="min-w-0 truncate">{t('sidebar.accountSwitcher.addAccount')}</span>
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
