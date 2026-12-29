import { X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

import { MY_ISSUES_REPOSITORY, myIssueUrl, type IssueReceipt } from '@/../shared/myIssues';
import {
  isDataOwnerPushStampCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

export function IssueReceiptHost() {
  const { t } = useTranslation();
  const [queue, setQueue] = useState<IssueReceipt[]>([]);
  useEffect(() => {
    const reset = subscribeDataOwnerGeneration(() => setQueue([]));
    const stop = window.electronAPI.maker?.onIssueReceipt?.((receipt, stamp) => {
      if (isDataOwnerPushStampCurrent(stamp)) setQueue((items) => [...items, receipt]);
    });
    return () => {
      stop?.();
      reset();
    };
  }, []);

  const receipt = queue[0];
  if (!receipt) return null;
  const dismiss = () => setQueue((items) => items.slice(1));
  const { owner, repo } = MY_ISSUES_REPOSITORY;
  return (
    <aside className="fixed bottom-4 right-4 z-dropdown flex w-80 max-w-[calc(100vw-32px)] items-start gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-3 text-13 text-foreground shadow-[shadow:var(--shadow-menu)]">
      <div className="flex min-w-0 flex-1 flex-col items-start gap-2" role="status">
        <strong>{t(`issueTracker.receipt.${receipt.status}`)}</strong>
        {receipt.status === 'created' && (
          <>
            <button
              type="button"
              className="underline"
              onClick={() => window.electronAPI.openExternal(myIssueUrl(receipt.number))}
            >
              {owner}/{repo}#{receipt.number}
            </button>
            {receipt.identity === 'platform' && (
              <p className="text-sidebar-muted">{t('issueTracker.receipt.subscribe')}</p>
            )}
          </>
        )}
        <Link className="underline" to="/issues" onClick={dismiss}>
          {t('issueTracker.receipt.history')}
        </Link>
      </div>
      <button type="button" aria-label={t('titleBar.close')} onClick={dismiss}>
        <X size={16} />
      </button>
    </aside>
  );
}
