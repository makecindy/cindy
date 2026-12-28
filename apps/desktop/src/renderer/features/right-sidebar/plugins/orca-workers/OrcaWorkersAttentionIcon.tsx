import { UsersRound } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { AttentionDot } from '@/components/sidebar/AttentionDot';
import {
  useWorkerProjection,
  type WorkerInfo,
} from '@/features/cc-agent/hooks/workerProjectionStore';
import { directResultFor, useWorkerAttentionSnapshot } from '@/features/cc-agent/lib/workerAttentionStore';
import type { AttentionKind } from '@/lib/sessionAttentionStore';
import {
  isLocalOrcaWorkerTask,
  localOrcaWorkerSessionIds,
  useOrcaWorkerTaskAttentionKinds,
} from '@/features/cc-agent/lib/orcaWorkerTaskAttention';

export function resolveOrcaWorkersTabTone({
  urgentKind,
  hasDoneAttention,
  active,
}: {
  urgentKind: 'error' | 'awaiting' | undefined;
  hasDoneAttention: boolean;
  active: boolean;
}): AttentionKind | null {
  if (urgentKind) return urgentKind;
  return hasDoneAttention && !active ? 'done' : null;
}

export function getOrcaWorkersAttentionLabelKey(tone: AttentionKind): string {
  if (tone === 'error') return 'orca.rolePill.errorBadgeAria';
  if (tone === 'awaiting') return 'orca.rolePill.awaitingBadgeAria';
  return 'orca.rolePill.unread';
}

function useOrcaWorkersUrgentKind(
  sessionId: string | null,
  workers: readonly WorkerInfo[],
): 'error' | 'awaiting' | undefined {
  const taskAttention = useOrcaWorkerTaskAttentionKinds(
    sessionId ? localOrcaWorkerSessionIds(workers, sessionId) : [],
  );
  const hasRemoteError = Boolean(
    sessionId &&
      workers.some(
        (worker) => !isLocalOrcaWorkerTask(worker, sessionId) && worker.status === 'error',
      ),
  );
  if (hasRemoteError || [...taskAttention.values()].includes('error')) return 'error';
  return taskAttention.size > 0 ? 'awaiting' : undefined;
}

export function useOrcaWorkersUrgentAttentionTone(
  sessionId: string | null,
): AttentionKind | null {
  const projection = useWorkerProjection(sessionId ?? '');
  const attention = useWorkerAttentionSnapshot();
  const urgent = useOrcaWorkersUrgentKind(sessionId, projection.workers);
  return urgent ?? (sessionId && projection.workers.some(worker =>
    isLocalOrcaWorkerTask(worker, sessionId) && attention.has(worker.workerId) && directResultFor(worker.workerId)?.leadSessionId === sessionId
  ) ? 'done' : null);
}

export function useOrcaWorkersAttentionTone(
  sessionId: string | null,
  active: boolean,
): AttentionKind | null {
  const attention = useWorkerAttentionSnapshot();
  const projection = useWorkerProjection(sessionId ?? '');
  const urgentKind = useOrcaWorkersUrgentKind(sessionId, projection.workers);
  const hasDoneAttention = Boolean(
    sessionId && projection.workers.some((worker) => attention.has(worker.workerId)),
  );
  return resolveOrcaWorkersTabTone({ urgentKind, hasDoneAttention, active });
}

export function OrcaWorkersAttentionIcon({
  sessionId,
  active,
}: {
  sessionId: string | null;
  active: boolean;
}) {
  const { t } = useTranslation();
  const tone = useOrcaWorkersAttentionTone(sessionId, active);
  const toneLabel = tone ? t(getOrcaWorkersAttentionLabelKey(tone)) : undefined;

  return (
    <span className="relative inline-flex">
      <UsersRound size={13} />
      {tone && (
        <span
          aria-label={toneLabel}
          className="absolute -right-[3px] -top-[3px] inline-flex rounded-full"
          style={{ boxShadow: '0 0 0 1.5px var(--surface)' }}
        >
          <AttentionDot size={6} tone={tone} />
        </span>
      )}
    </span>
  );
}
