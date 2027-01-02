import type { TFunction } from 'i18next';
import type { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';

export async function confirmWorktreeSubmoduleDelete(
  dialog: ReturnType<typeof useOptionalConfirmDialog>,
  t: TFunction,
  name: string,
): Promise<boolean> {
  if (!dialog) return false;
  return dialog.confirm({
    title: t('settings.worktreeRecycle.confirmDelete.title', { name }),
    description: t('settings.worktreeRecycle.confirmDelete.description'),
    confirmText: t('settings.worktreeRecycle.confirmDelete.confirm'),
    confirmVariant: 'destructive',
  });
}
