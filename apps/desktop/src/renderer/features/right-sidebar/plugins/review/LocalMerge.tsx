import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { LocalMergeRequest, LocalMergeResult, ReviewBranchBaseCandidate } from '@/lib/gitReview.types';

interface Props {
  sessionId: string;
  sourceBranch: string;
  candidates: ReviewBranchBaseCandidate[];
  disabled?: boolean;
  repoPath?: string | null;
  preview: (params: LocalMergeRequest) => Promise<LocalMergeResult>;
  merge: (params: LocalMergeRequest & { lease: string }) => Promise<LocalMergeResult>;
  refresh: () => void;
}

export function LocalMerge({ sessionId, sourceBranch, candidates, disabled, repoPath = null, preview, merge, refresh }: Props) {
  const { t } = useTranslation();
  const [target, setTarget] = useState('');
  const [result, setResult] = useState<LocalMergeResult>();
  const [pending, setPending] = useState(false);
  const ready = result?.kind === 'ready' ? result : null;
  const targets = candidates
    .filter(c => c.refName !== sourceBranch && (c.kind === 'local' || (c.kind === 'upstream' && c.isLocalUpstream)))
    .map(c => c.refName);
  const valid = targets.includes(target);
  const run = async () => {
    if (pending || disabled || !valid) return;
    setPending(true);
    const params = { sessionId, target, ...(repoPath ? { repoPath } : {}) };
    try {
      const next = await (ready ? merge({ ...params, lease: ready.lease }) : preview(params));
      setResult(next);
      if (next.kind === 'merged') refresh();
    } catch {
      setResult({ kind: 'blocked' });
    } finally {
      setPending(false);
    }
  };

  const button = 'rounded border border-[var(--border-default)] px-2 py-1 disabled:opacity-50 hover:bg-[var(--surface-hover)]';
  return (
    <div className="mt-2 space-y-1 text-12 text-[var(--text-secondary)]" aria-busy={pending}>
      <div className="flex flex-wrap items-center gap-1">
        <select
          className="min-w-0 flex-1 rounded bg-[var(--surface)] p-1"
          aria-label={t('rightSidebar.review.localMerge.target')}
          value={valid ? target : ''}
          disabled={pending}
          onChange={event => {
            setTarget(event.target.value);
            setResult(undefined);
          }}
        >
          <option value="">{t('rightSidebar.review.localMerge.target')}</option>
          {targets.map(name => <option key={name} value={name}>{name}</option>)}
        </select>
        {!ready && (
          <button className={button} disabled={disabled || pending || !valid} onClick={run}>
            {t('rightSidebar.review.localMerge.preview')}
          </button>
        )}
      </div>
      <div role="status" className="max-h-40 overflow-auto break-all">
        {ready ? (
          <>
            <div><bdi>{ready.source}</bdi> · <code>{ready.sourceOid}</code></div>
            <div>→ <bdi>{ready.target}</bdi> · <code>{ready.targetOid}</code></div>
            <div>{t('rightSidebar.review.localMerge.summary', { commits: ready.commits, files: ready.files })}</div>
            <div className={ready.dirty ? 'text-[var(--warning-fg)]' : undefined}>
              {t('rightSidebar.review.localMerge.excluded')}
            </div>
          </>
        ) : result && result.kind !== 'ready' && (
          <>
            <div>{t(`rightSidebar.review.localMerge.${result.kind}`)}</div>
            {result.kind === 'conflict' && result.paths.map(path => <div key={path}>{path}</div>)}
          </>
        )}
      </div>
      {ready && (
        <div className="flex flex-wrap gap-1">
          <button className={button} disabled={pending} onClick={() => setResult(undefined)}>
            {t('rightSidebar.review.push.forceCancel')}
          </button>
          <button className={button} disabled={disabled || pending || !valid} onClick={run}>
            {t('rightSidebar.review.localMerge.confirm')}
          </button>
        </div>
      )}
    </div>
  );
}
