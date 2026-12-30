import type { TeammateStatus } from '@cindy/maker-shared/teammate-status';
import type { WorkingPhase } from '../../../shared/workingStatus';
import type { BotSessionProjection } from './botStore';

import type { CompanionCatState } from '../../../shared/catMini';
export type { CompanionCatState } from '../../../shared/catMini';

export function activeCatActivities<T>(
  activities: ReadonlyMap<string, T>,
  sessions: readonly BotSessionProjection[],
): ReadonlyMap<string, T> {
  let filtered: Map<string, T> | undefined;
  for (const session of sessions) {
    if (session.status !== 'archived' && session.status !== 'deleted' && !session.threadLinkArchived) continue;
    if (!activities.has(session.id)) continue;
    filtered ??= new Map(activities);
    filtered.delete(session.id);
  }
  return filtered ?? activities;
}

const SEARCHING_PHASES: ReadonlySet<WorkingPhase> = new Set([
  'searching',
  'searching-files',
  'reading-web',
  'reading-file',
  'reading-memory',
]);

const WORKING_PHASES: ReadonlySet<WorkingPhase> = new Set([
  'saving-file',
  'testing',
  'checking',
  'saving-memory',
  'deleting-memory',
  'organizing-memory',
  'reviewing-memory',
  'reviewing-files',
  'reviewing-sources',
  'reviewing-checks',
]);

const SEARCH_DETAIL_RE =
  /(?:search|find|grep|glob|read|list|fetch|browse|query|inspect|lookup|wiki|docs|history|搜索|查找|检索|读取|查看|浏览|获取|查询|翻找|目录|历史)/i;
const WRITE_DETAIL_RE =
  /(?:write|edit|save|create|update|delete|remove|patch|build|deploy|run|exec|bash|command|install|send|post|修改|写入|编辑|保存|创建|更新|删除|运行|执行|构建|部署|发送)/i;

export function resolveCompanionCatState({
  status,
  activity,
  workingPhase,
  online = true,
  hasPendingChoice = false,
  voiceActive = false,
  typingActive = false,
}: {
  status?: TeammateStatus;
  activity?: {
    phase?: string;
    workingPhase?: WorkingPhase | string;
    detail?: string;
    detailSource?: string | null;
  } | null;
  workingPhase?: WorkingPhase | string | null;
  online?: boolean;
  hasPendingChoice?: boolean;
  voiceActive?: boolean;
  typingActive?: boolean;
}): CompanionCatState {
  if (voiceActive) return 'voice';
  if (online === false) return 'offline';
  if (hasPendingChoice) {
    if (status === 'error' || activity?.phase === 'error') return 'error';
    return 'awaiting';
  }
  if (status === 'awaiting' || activity?.phase === 'needs-interaction') return 'awaiting';
  if (status === 'error' || activity?.phase === 'error') return 'error';

  const effectiveWorking = (workingPhase ?? activity?.workingPhase ?? null) as WorkingPhase | null;
  if (status === 'running' || activity?.phase === 'running' || (!activity?.phase && effectiveWorking)) {
    if (effectiveWorking === 'replying') return 'replying';
    if (effectiveWorking && SEARCHING_PHASES.has(effectiveWorking)) return 'searching';
    if (effectiveWorking && WORKING_PHASES.has(effectiveWorking)) return 'working';
    if (effectiveWorking === 'processing' || activity?.detailSource === 'tool') {
      const detail = (activity?.detail ?? '').trim();
      if (detail && SEARCH_DETAIL_RE.test(detail) && !WRITE_DETAIL_RE.test(detail)) {
        return 'searching';
      }
      return 'working';
    }
    return 'thinking';
  }

  if (typingActive) return 'listening';
  if (status === 'unread') return 'unread';
  if (status === 'done' || activity?.phase === 'completed') return 'done';
  return 'idle';
}
