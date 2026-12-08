/**
 * companionCatState — maps a companion's live roster/session status into the
 * expression & morph state played by the WebGL2 SDF Cindy Black Cat avatar.
 */
import type { TeammateStatus } from '@cindy/maker-shared/teammate-status';
import type { WorkingPhase } from '../../../shared/workingStatus';

export type CompanionCatState =
  | 'idle'
  | 'listening'
  | 'thinking'
  | 'replying'
  | 'voice'
  | 'searching'
  | 'working'
  | 'awaiting'
  | 'error'
  | 'done'
  | 'unread'
  | 'offline';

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
  /** True ONLY when microphone voice input, TTS read-aloud, or a live voice call is active. */
  voiceActive?: boolean;
  /** True briefly while the user is actively typing in this companion's composer. */
  typingActive?: boolean;
}): CompanionCatState {
  if (voiceActive) return 'voice';
  if (online === false) return 'offline';
  if (status === 'awaiting' || activity?.phase === 'needs-interaction') return 'awaiting';
  if (status === 'error' || activity?.phase === 'error') return 'error';

  const effectiveWorking = (workingPhase ?? activity?.workingPhase ?? null) as WorkingPhase | null;
  if (status === 'running' || activity?.phase === 'running' || effectiveWorking) {
    if (effectiveWorking === 'replying') return 'replying';
    if (effectiveWorking && SEARCHING_PHASES.has(effectiveWorking)) return 'searching';
    if (effectiveWorking && WORKING_PHASES.has(effectiveWorking)) return 'working';
    // Unclassified tool/command execution ('processing' or tool-sourced detail) maps to searching or working,
    // keeping pure model reasoning ('thinking' / 'compacting' / no tool yet) in the 3-dot thinking morph.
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
