import { UsersRound } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { AttentionDot } from '@/components/sidebar/AttentionDot';
import {
  useWorkerProjection,
  type WorkerInfo,
} from '@/features/cc-agent/hooks/workerProjectionStore';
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

/**
 * 仅汇总需要用户介入的协同状态（出错 > 等待确认），不订阅也不显示完成未读绿点。
 * 用于右侧栏收起时的展开按钮提醒，避免 Worker 正常完成回报时产生多余绿点打扰。
 */
export function useOrcaWorkersUrgentAttentionTone(
  sessionId: string | null,
): 'error' | 'awaiting' | null {
  const projection = useWorkerProjection(sessionId ?? '');
  return useOrcaWorkersUrgentKind(sessionId, projection.workers) ?? null;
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
