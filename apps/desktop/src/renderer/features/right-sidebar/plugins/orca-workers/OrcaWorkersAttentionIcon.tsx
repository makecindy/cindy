import { UsersRound } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { useWorkerProjection } from '@/features/cc-agent/hooks/workerProjectionStore';
import { useWorkerAttentionSnapshot } from '@/features/cc-agent/lib/workerAttentionStore';
import type { AttentionKind } from '@/lib/sessionAttentionStore';
import {
  isLocalOrcaWorkerTask,
  localOrcaWorkerSessionIds,
  useOrcaWorkerTaskAttentionKinds,
} from '@/features/cc-agent/lib/orcaWorkerTaskAttention';

/**
 * 多个 Worker 时取最高一档:出错(红)> 等待确认(蓝)> 完成未读(绿)。
 * 出错跟随任务 attention，等待确认同时读取 Worker 未处理交互,tab 激活时同样显示(与侧栏 Lead 行同口径);
 * 完成未读沿用原语义,tab 激活即视为看到。
 */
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

export function useOrcaWorkersAttentionTone(
  sessionId: string | null,
  active: boolean,
  { includeUnacknowledgedDone = false }: { includeUnacknowledgedDone?: boolean } = {},
): AttentionKind | null {
  const attention = useWorkerAttentionSnapshot();
  const projection = useWorkerProjection(sessionId ?? '');
  const taskAttention = useOrcaWorkerTaskAttentionKinds(
    sessionId ? localOrcaWorkerSessionIds(projection.workers, sessionId) : [],
  );
  const hasRemoteError = Boolean(
    sessionId &&
      projection.workers.some(
        (worker) => !isLocalOrcaWorkerTask(worker, sessionId) && worker.status === 'error',
      ),
  );
  const urgentKind =
    hasRemoteError || [...taskAttention.values()].includes('error')
      ? 'error'
      : taskAttention.size > 0
        ? 'awaiting'
        : undefined;
  const hasDoneAttention = Boolean(
    sessionId &&
      projection.workers.some(
        (worker) =>
          attention.has(worker.workerId) || (includeUnacknowledgedDone && worker.status === 'done'),
      ),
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
