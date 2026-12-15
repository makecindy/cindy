import { deviceDisplayName } from '@/lib/deviceName';
import { Button } from '@/components/ui/button';

import { useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';
import { GraduationCap, ArrowRight } from 'lucide-react';
import { toast } from '@/lib/toast';

import { Spinner } from '@/components/ui/spinner';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import type { LearnRunPublic } from '../../../shared/learnTypes';
import { useLearnRun } from './useLearnRun';
import { LearnReviewPanel } from './LearnReviewPanel';
import { isLearnResultUnknown, learnApiFor, readLearnRunAfterUnknown } from './learnTransport';
import { getSessionDeviceId, remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { refreshRemoteDeviceSessions } from '@/features/device-link/refreshRemoteSessions';
import { ERROR_REASON_I18N_KEYS } from '@/components/chat/errorReasonI18n';
import { getToolLoopI18nKey } from '@/components/chat/toolLoopI18n';
import { parseToolLoopErrorDetails } from '@cindy/maker-shared/tool-loop-error';

const autoNavigatedRuns = new Set<string>();

interface LearnStatusCardProps {
  data?: Record<string, unknown>;
  contextSessionId?: string;
}

export function LearnStatusCard({ data, contextSessionId }: LearnStatusCardProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { sessionId: routeSessionId } = useParams<{ sessionId: string }>();
  const cardSessionId = contextSessionId ?? routeSessionId;
  const runId = typeof data?.runId === 'string' ? data.runId : undefined;
  const [run, reconcileRun] = useLearnRun(runId, cardSessionId);
  const [reviewOpen, setReviewOpen] = useState(false);

  const isOriginCard = !!run && run.originSessionId === cardSessionId && run.sessionId !== cardSessionId;
  const distillSessionOrigin = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    () => (run?.sessionId ? getSessionDeviceId(run.sessionId) : undefined),
  );
  useEffect(() => {
    if (!run || !isOriginCard) return;
    if (run.status !== 'distilling' || !run.sessionId) return;
    if (autoNavigatedRuns.has(run.runId)) return;
    const cardDeviceId = getStickySessionDeviceId(cardSessionId);
    if (cardDeviceId && distillSessionOrigin === undefined) {
      void refreshRemoteDeviceSessions(
        cardDeviceId,
        deviceDisplayName(cardDeviceId, remoteProjectsStore.getDeviceName(cardDeviceId)),
      );
      return;
    }
    autoNavigatedRuns.add(run.runId);
    navigate(`/cc-agent/${run.sessionId}`);
  }, [isOriginCard, navigate, run, cardSessionId, distillSessionOrigin]);

  if (!runId || !run) return null;

  const isRunning = run.status === 'collecting' || run.status === 'distilling';
  const errorI18nKey = run.errorReason ? ERROR_REASON_I18N_KEYS[run.errorReason] : undefined;
  const toolLoop = parseToolLoopErrorDetails(run.toolLoop);
  const toolLoopI18nKey = run.errorReason === 'tool_use_loop_detected'
    ? getToolLoopI18nKey(toolLoop)
    : undefined;
  const errorText = toolLoopI18nKey && toolLoop
    ? t(toolLoopI18nKey, { count: toolLoop.count })
    : errorI18nKey
      ? t(errorI18nKey)
      : run.error;

  const handleCancel = async (): Promise<void> => {
    const api = learnApiFor(cardSessionId, { pinAction: true });
    try {
      await api.cancel({ runId });
    } catch (err) {
      const current = await readLearnRunAfterUnknown(api, err, runId);
      if (current) reconcileRun(current);
      if (current?.status === 'cancelled') return;
      toast.error(t(isLearnResultUnknown(err)
        ? 'scheduler.toast.runOutcomeUnknown'
        : mapIpcErrorToI18nKey(err, { namespace: 'learn.ipcError', fallback: 'learn.toast.failed' })));
    }
  };

  return (
    <div className="my-2 rounded-lg border border-border bg-[var(--surface-chip)] px-3.5 py-3 text-sm">
      <div className="flex items-center gap-2">
        {isRunning ? (
          <Spinner size={15} className="text-muted-foreground" />
        ) : (
          <GraduationCap size={15} className="shrink-0 text-muted-foreground" />
        )}
        <span className="flex-1 min-w-0 truncate font-medium">
          {t(statusTitleKey(run), { name: run.skillName ?? '' })}
        </span>
        {isRunning && (
          <Button
            variant="secondary"
            size="xs"
            compact
            tone="quiet"
            type="button"
            onClick={() => void handleCancel()}
          >
            {t('learn.card.cancel')}
          </Button>
        )}
        {isOriginCard && run.sessionId && (
          <Button
            variant="secondary"
            size="xs"
            compact
            tone="quiet"
            type="button"
            onClick={() => navigate(`/cc-agent/${run.sessionId}`)}
          >
            {t('learn.card.openSession')}
            <ArrowRight size={12} />
          </Button>
        )}
        {run.status === 'awaiting-review' && (
          <Button variant="cta" size="xs" compact type="button" onClick={() => setReviewOpen(true)}>
            {t('learn.card.review')}
          </Button>
        )}
      </div>

      <p className="mt-1 truncate pl-[23px] text-xs text-muted-foreground">
        {run.status === 'awaiting-review' && !isOriginCard
          ? t('learn.card.continueHint')
          : run.sourceKind === 'hub' && run.hubSlug
            ? `hub:${run.hubCatalogScope ? `${run.hubCatalogScope}:` : ''}${run.hubSlug}`
            : run.sourceKind === 'session'
              ? t('learn.card.fromConversation')
              : run.input}
      </p>

      {errorText && (run.status === 'failed' || run.status === 'awaiting-review') && (
        <p className="mt-1.5 pl-[23px] text-xs text-[var(--error-fg)]">{errorText}</p>
      )}

      {run.status === 'awaiting-review' && (
        <LearnReviewPanel open={reviewOpen} onClose={() => setReviewOpen(false)} run={run} contextSessionId={cardSessionId} />
      )}
    </div>
  );
}

function statusTitleKey(run: LearnRunPublic): string {
  switch (run.status) {
    case 'collecting':
      return 'learn.card.collecting';
    case 'distilling':
      return 'learn.card.distilling';
    case 'awaiting-review':
      return 'learn.card.awaitingReview';
    case 'applied':
      return 'learn.card.applied';
    case 'discarded':
      return 'learn.card.discarded';
    case 'cancelled':
      return 'learn.card.cancelled';
    case 'expired':
      return 'learn.card.expired';
    case 'failed':
    default:
      return 'learn.card.failed';
  }
}
