import { Button } from '@/components/ui/button';

import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FileDiff as FileDiffIcon, ShieldAlert, Replace } from 'lucide-react';
import { toast } from '@/lib/toast';

import { DiffPanelShell } from '@/components/diff-panel/DiffPanelShell';
import { FileChangeGroup, type FileChange } from '@/components/diff-panel/FileChangeGroup';
import { computeDiffStats } from '@/lib/agent-actions/diffStats';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import type { LearnRunPublic } from '../../../shared/learnTypes';
import { isLearnResultUnknown, learnApiFor, readLearnRunAfterUnknown } from './learnTransport';

interface LearnReviewPanelProps {
  open: boolean;
  onClose: () => void;
  run: LearnRunPublic;
  contextSessionId?: string | null;
}

type LoadState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; targetExists: boolean; changes: FileChange[] };

export function LearnReviewPanel({ open, onClose, run, contextSessionId }: LearnReviewPanelProps) {
  const { t } = useTranslation();
  const [state, setState] = useState<LoadState>({ kind: 'idle' });
  const [acting, setActing] = useState<'apply' | 'discard' | null>(null);

  useEffect(() => {
    if (!open) {
      setState({ kind: 'idle' });
      return;
    }
    if (acting) return;
    let cancelled = false;
    setState({ kind: 'loading' });
    learnApiFor(contextSessionId)
      .getProposalDiff({ runId: run.runId })
      .then((res) => {
        if (cancelled) return;
        setState({ kind: 'ready', targetExists: res.targetExists, changes: res.changes });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setState({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
      });
    return () => {
      cancelled = true;
    };
  }, [open, acting, run.runId, run.proposalFingerprint, run.updatedAt, contextSessionId]);

  const totals = useMemo(() => {
    if (state.kind !== 'ready') return null;
    let add = 0;
    let del = 0;
    for (const c of state.changes) {
      if (c.isBinary) continue;
      const s = computeDiffStats(c.oldContent, c.newContent);
      add += s.add;
      del += s.del;
    }
    return { files: state.changes.length, add, del };
  }, [state]);

  const handleApply = async (): Promise<void> => {
    setActing('apply');
    const api = learnApiFor(contextSessionId, { pinAction: true });
    try {
      const result = await api.apply({ runId: run.runId });
      toast.success(t('learn.review.appliedToast', { name: result.name }));
      onClose();
    } catch (err) {
      const current = await readLearnRunAfterUnknown(api, err, run.runId);
      if (current?.status === 'applied') {
        toast.success(t('learn.review.appliedToast', { name: current.skillName ?? run.skillName ?? '' }));
        onClose();
        return;
      }
      toast.error(t(isLearnResultUnknown(err)
        ? 'scheduler.toast.runOutcomeUnknown'
        : mapIpcErrorToI18nKey(err, { namespace: 'learn.ipcError', fallback: 'learn.review.applyFailed' })));
    } finally {
      setActing(null);
    }
  };

  const handleDiscard = async (): Promise<void> => {
    setActing('discard');
    const api = learnApiFor(contextSessionId, { pinAction: true });
    try {
      await api.discard({ runId: run.runId });
      toast.success(t('learn.review.discardedToast'));
      onClose();
    } catch (err) {
      const current = await readLearnRunAfterUnknown(api, err, run.runId);
      if (current?.status === 'discarded') {
        toast.success(t('learn.review.discardedToast'));
        onClose();
        return;
      }
      toast.error(t(isLearnResultUnknown(err)
        ? 'scheduler.toast.runOutcomeUnknown'
        : mapIpcErrorToI18nKey(err, { namespace: 'learn.ipcError', fallback: 'learn.review.discardFailed' })));
    } finally {
      setActing(null);
    }
  };

  return (
    <DiffPanelShell
      open={open}
      onClose={onClose}
      variant="floating"
      ariaLabel={t('learn.review.ariaLabel')}
      title={t('learn.review.title', { name: run.skillName ?? '' })}
      defaultWidth={560}
      storageKey="diff-panel-shell:learn-width"
      rightHeader={
        totals && totals.files > 0 ? (
          <span className="text-xs text-muted-foreground tabular-nums">
            {t('skillhub.diffPanel.filesCount', { count: totals.files })}
            <span className="text-[var(--diff-add-fg)]">+{totals.add}</span>{' '}
            <span className="text-[var(--diff-del-fg)]">-{totals.del}</span>
          </span>
        ) : null
      }
    >
      <div className="flex h-full flex-col">
        <div className="min-h-0 flex-1 overflow-y-auto">
          {run.redactionWarnings && run.redactionWarnings.length > 0 && (
            <div className="mx-3 mt-3 flex items-start gap-2 rounded-lg bg-[var(--warning-bg-soft)] px-3 py-2">
              <ShieldAlert size={14} className="mt-0.5 shrink-0 text-muted-foreground" />
              <p className="text-xs text-muted-foreground">
                {t('learn.review.redactionWarning', {
                  categories: run.redactionWarnings.join(', '),
                })}
              </p>
            </div>
          )}
          {state.kind === 'ready' && state.targetExists && (
            <div className="mx-3 mt-3 flex items-start gap-2 rounded-lg bg-[var(--warning-bg-soft)] px-3 py-2">
              <Replace size={14} className="mt-0.5 shrink-0 text-muted-foreground" />
              <p className="text-xs text-muted-foreground">{t('learn.review.overwriteWarning')}</p>
            </div>
          )}

          {state.kind === 'loading' && (
            <div className="flex h-full items-center justify-center">
              <p className="text-sm text-muted-foreground">{t('skillhub.diffPanel.loading')}</p>
            </div>
          )}
          {state.kind === 'error' && (
            <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
              <FileDiffIcon size={28} className="text-muted-foreground" />
              <p className="text-sm text-muted-foreground">{t('learn.review.errorTitle')}</p>
              <p className="max-w-xs break-all text-xs text-muted-foreground">{state.message}</p>
            </div>
          )}
          {state.kind === 'ready' && (
            <ul className="flex flex-col gap-2 p-3">
              {state.changes.map((c) => (
                <FileChangeGroup
                  key={c.path}
                  change={c}
                  defaultExpanded={c.path === 'SKILL.md' || c.path.endsWith('/SKILL.md') || state.changes.length <= 3}
                />
              ))}
            </ul>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border px-3 py-2.5">
          <span className="min-w-0 truncate text-xs text-muted-foreground">
            {t('learn.review.reviseHint')}
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              variant="secondary"
              size="md"
              compact
              tone="quiet"
              loading={acting === 'discard'}
              type="button"
              disabled={acting !== null}
              onClick={() => void handleDiscard()}
            >
              {acting === 'discard' ? t('learn.review.discarding') : t('learn.review.discard')}
            </Button>
            <Button
              variant="cta"
              size="md"
              compact
              loading={acting === 'apply'}
              type="button"
              disabled={acting !== null || state.kind !== 'ready'}
              onClick={() => void handleApply()}
            >
              {acting === 'apply' ? t('learn.review.applying') : t('learn.review.apply')}
            </Button>
          </div>
        </div>
      </div>
    </DiffPanelShell>
  );
}
