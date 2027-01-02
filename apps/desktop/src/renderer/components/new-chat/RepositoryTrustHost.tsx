import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { installRepositoryTrustPrompt } from '@/lib/repositoryTrust';
import { toast } from '@/lib/toast';

export function RepositoryTrustHost() {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();

  useEffect(() => installRepositoryTrustPrompt({
    reportFailure: () => { toast.error(t('newChat.repositoryTrust.failed')); },
    confirm: (repository) => confirm({
      title: t('newChat.repositoryTrust.title'),
      description: t('newChat.repositoryTrust.description'),
      content: (
        <div className="flex flex-col gap-3 text-13 text-[var(--confirm-desc)]">
          <code className="block select-text break-all font-mono text-12 text-[var(--confirm-title)]">{repository}</code>
          <p>{t('newChat.repositoryTrust.effect')}</p>
          <p>{t('newChat.repositoryTrust.declineHint')}</p>
        </div>
      ),
      describeContent: true,
      maxWidth: 460,
      confirmText: t('newChat.repositoryTrust.confirm'),
      cancelText: t('newChat.repositoryTrust.decline'),
      layer: 'modal-nested',
    }),
  }), [confirm, t]);

  return null;
}
