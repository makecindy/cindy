import path from 'node:path';
import { INDEFINITE_SNOOZE_UNTIL, taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';
import { messageSourceSenderFromMeta } from '@cindy/maker-shared/message-source';
import {
  isManagedWorktreeDirectoryName,
  MANAGED_WORKTREE_DIR_NAMES,
} from '@cindy/maker-shared/worktree-paths';
import {
  TASK_ARCHIVE_DAY_MS as DAY_MS,
  type TaskArchiveKeepReason,
} from '../../shared/taskManagement.js';

export function isWindowsPathLike(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('//');
}

function stripWindowsLongPathPrefix(value: string): string {
  if (value.startsWith('\\\\?\\UNC\\')) return `\\\\${value.slice('\\\\?\\UNC\\'.length)}`;
  if (value.startsWith('\\\\?\\')) return value.slice('\\\\?\\'.length);
  return value;
}

export function hasManagedWorktreePath(value: string | null | undefined): boolean {
  if (!value || !value.trim()) return false;
  const windows = isWindowsPathLike(value);
  const pathOps = windows ? path.win32 : path.posix;
  let current = pathOps.normalize(windows ? stripWindowsLongPathPrefix(value) : value);
  for (;;) {
    const parent = pathOps.dirname(current);
    if (parent === current) return false;
    const leaf = pathOps.basename(current);
    const parentName = pathOps.basename(parent);
    if (
      leaf
      && leaf !== '.'
      && leaf !== '..'
      && isManagedWorktreeDirectoryName(windows ? parentName.toLowerCase() : parentName)
    ) {
      return true;
    }
    current = parent;
  }
}

export function hasSessionWorktree(
  row: Pick<ArchiveCandidateRow, 'worktreePath' | 'workingDir' | 'remoteHostId'>,
): boolean {
  if (row.worktreePath) return true;
  return !row.remoteHostId && hasManagedWorktreePath(row.workingDir);
}

export interface ArchiveCandidateRow {
  id: string;
  status: string;
  updatedAt: number;
  lastActivityAt: number;
  pinnedAt: number | null;
  snoozedUntil: number | null;
  snoozedAt: number | null;
  userSendAt: number | null;
  hiddenAt: number | null;
  source: string;
  workingDir?: string | null;
  worktreePath: string | null;
  remoteHostId: string | null;
  agentDeviceId: string | null;
  orcaRole: string | null;
  orcaRemoteLead: string | null;
  activeTurnStartedAt: number | null;
  lastTurnEndedAt: number | null;
  automation: number;
  goal: number;
  shared: number;
  queued: number;
  attached: number;
}
export interface ArchiveProtection {
  ready: boolean;
  viewed: ReadonlySet<string>;
  drafts: ReadonlySet<string>;
  remoteUnknown: boolean;
}
const INDEFINITE_SNOOZE_UNTIL_MS = Date.parse(INDEFINITE_SNOOZE_UNTIL);

function toSnoozeIso(ms: number | null | undefined): string | null {
  if (ms == null || !Number.isFinite(ms)) return null;
  if (ms >= INDEFINITE_SNOOZE_UNTIL_MS) return INDEFINITE_SNOOZE_UNTIL;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function isTaskSnoozed(
  row: Pick<ArchiveCandidateRow, 'snoozedUntil' | 'snoozedAt' | 'userSendAt'>,
  now: number,
): boolean {
  if (row.snoozedUntil == null) return false;
  const snoozedUntil =
    row.snoozedUntil === Infinity ? INDEFINITE_SNOOZE_UNTIL : toSnoozeIso(row.snoozedUntil);
  return (
    taskSnoozeUntil({
      snoozedUntil,
      snoozedAt: toSnoozeIso(row.snoozedAt),
      userSendAt: toSnoozeIso(row.userSendAt),
    }) > now
  );
}

export function taskArchiveKeepReason(
  row: ArchiveCandidateRow,
  options: {
    now: number;
    days: number;
    restoredAt?: number;
    protection: ArchiveProtection;
    busy: boolean;
    waiting?: boolean;
  },
): TaskArchiveKeepReason | null {
  const { now, days, restoredAt, protection, busy } = options;
  if (row.status !== 'active' || !Number.isFinite(row.lastActivityAt)) return 'unknown';
  if (row.pinnedAt != null) return 'pinned';
  if (isTaskSnoozed(row, now)) return 'snoozed';
  if (protection.viewed.has(row.id)) return 'viewed';
  if (protection.drafts.has(row.id)) return 'draft';
  if (options.waiting || row.queued) return 'pending';
  if (busy || (row.activeTurnStartedAt ?? 0) > (row.lastTurnEndedAt ?? 0)) return 'running';
  if (row.automation) return 'automation';
  if (row.goal) return 'goal';
  if (
    row.hiddenAt != null ||
    row.orcaRole ||
    row.orcaRemoteLead ||
    !['desktop', 'scheduler', 'plugin', 'shared'].includes(row.source)
  )
    return 'managed';
  if (row.shared) return 'shared';
  if (hasSessionWorktree(row)) return 'worktree';
  if (
    !protection.ready ||
    protection.remoteUnknown ||
    row.remoteHostId ||
    row.agentDeviceId ||
    row.attached
  )
    return 'unknown';
  if (restoredAt && now - restoredAt < days * DAY_MS) return 'restored';
  return now - row.lastActivityAt < days * DAY_MS ? 'recent' : null;
}

export type SafeArchiveSkipReason =
  | Exclude<TaskArchiveKeepReason, 'recent' | 'restored' | 'snoozed'>
  | 'not_found'
  | 'already_archived'
  | 'deleted'
  | 'error'
  | 'user_engaged';

function parseMetaRecord(raw: string | null): Record<string, unknown> | null | 'invalid' {
  if (raw == null || raw === '') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : 'invalid';
  } catch {
    return 'invalid';
  }
}

export function isHandoffTakenOverByMessages(
  userMessages: readonly { agentMeta: string | null }[],
): boolean {
  if (userMessages.length < 2) return false;
  const first = parseMetaRecord(userMessages[0]!.agentMeta);
  if (first === null || first === 'invalid') return false;
  const firstOrigin = first.origin;
  if (!firstOrigin || typeof firstOrigin !== 'object' || Array.isArray(firstOrigin)) return false;
  if ((firstOrigin as Record<string, unknown>).kind !== 'session') return false;
  for (let i = 1; i < userMessages.length; i++) {
    const meta = parseMetaRecord(userMessages[i]!.agentMeta);
    if (meta === 'invalid' || meta === null) return true;
    if (messageSourceSenderFromMeta(meta)) continue;
    const origin = meta.origin;
    if (origin == null) return true;
    if (
      typeof origin === 'object' &&
      !Array.isArray(origin) &&
      (origin as Record<string, unknown>).kind === 'user'
    ) {
      return true;
    }
  }
  return false;
}

export function safeArchiveSkipReason(
  row: ArchiveCandidateRow | undefined,
  options: {
    protection: ArchiveProtection;
    busy: boolean;
    waiting?: boolean;
    pending?: boolean;
    hasErrorTail?: boolean;
    userEngaged?: boolean;
  },
): SafeArchiveSkipReason | null {
  if (!row) return 'not_found';
  if (row.status === 'archived') return 'already_archived';
  if (row.status === 'deleted') return 'deleted';
  if (row.status !== 'active') return 'unknown';
  if (row.pinnedAt != null) return 'pinned';
  if (options.protection.viewed.has(row.id)) return 'viewed';
  if (options.protection.drafts.has(row.id)) return 'draft';
  if (options.waiting || options.pending || row.queued) return 'pending';
  if (options.busy || (row.activeTurnStartedAt ?? 0) > (row.lastTurnEndedAt ?? 0)) return 'running';
  if (row.automation) return 'automation';
  if (row.goal) return 'goal';
  if (
    row.hiddenAt != null ||
    row.orcaRole ||
    row.orcaRemoteLead ||
    !['desktop', 'scheduler', 'plugin', 'shared'].includes(row.source)
  )
    return 'managed';
  if (row.shared) return 'shared';
  if (hasSessionWorktree(row)) return 'worktree';
  if (row.remoteHostId || row.attached) return 'managed';
  if (!options.protection.ready || options.protection.remoteUnknown) return 'unknown';
  if (options.hasErrorTail) return 'error';
  if (options.userEngaged) return 'user_engaged';
  return null;
}

const MANAGED_WORKTREE_DIR_SQL_LIST = MANAGED_WORKTREE_DIR_NAMES.map(
  (name) => `'${name}'`,
).join(', ');

const listActivitySql = 'COALESCE(s.last_activity_at, s.user_send_at, s.updated_at, s.created_at)';

const archiveCandidateSelect = (activitySql: string) => `SELECT s.id, s.status, s.updated_at AS updatedAt,
  ${activitySql} AS lastActivityAt,
  s.pinned_at AS pinnedAt, s.snoozed_until AS snoozedUntil, s.snoozed_at AS snoozedAt,
  s.user_send_at AS userSendAt, s.hidden_at AS hiddenAt, s.source,
  s.working_dir AS workingDir, s.worktree_path AS worktreePath,
  s.remote_host_id AS remoteHostId, s.agent_device_id AS agentDeviceId, s.orca_role AS orcaRole,
  s.orca_remote_lead AS orcaRemoteLead, s.active_turn_started_at AS activeTurnStartedAt,
  s.last_turn_ended_at AS lastTurnEndedAt,
  EXISTS(SELECT 1 FROM schedules a WHERE a.target_session_id = s.id AND a.status = 'active') AS automation,
  EXISTS(SELECT 1 FROM session_goals g WHERE g.session_id = s.id AND g.status != 'complete') AS goal,
  EXISTS(SELECT 1 FROM shared_task_events t WHERE t.session_id = s.id AND t.kind = 'authority' AND t.terminal = 0
    AND NOT EXISTS(SELECT 1 FROM shared_task_events newer WHERE newer.shared_task_id = t.shared_task_id
      AND ((newer.kind = 'authority' AND newer.revision > t.revision) OR (newer.kind = 'local-close' AND newer.terminal = 1)))) AS shared,
  EXISTS(SELECT 1 FROM agent_input_queue_snapshots q WHERE q.session_id = s.id AND q.payload != '[]') AS queued,
  (NULLIF(TRIM(s.im_channel), '') IS NOT NULL OR
    EXISTS(SELECT 1 FROM im_bindings b WHERE b.target_session_id = s.id)) AS attached
  FROM sessions s`;

export const ARCHIVE_CANDIDATE_SELECT = archiveCandidateSelect(listActivitySql);

export const IDLE_ARCHIVE_CANDIDATE_SELECT = archiveCandidateSelect(`MAX(${listActivitySql},
    CASE WHEN s.source = 'desktop' THEN COALESCE((
      SELECT MAX(CASE WHEN json_valid(m.agent_meta) THEN CASE
        WHEN json_type(m.agent_meta, '$.silentInput') = 'true'
          AND json_extract(m.agent_meta, '$.origin.kind') = 'session'
          AND json_type(m.agent_meta, '$.silentHandoffCompletedAt') = 'integer'
        THEN json_extract(m.agent_meta, '$.silentHandoffCompletedAt') END END)
      FROM messages m WHERE m.session_id = s.id AND m.role = 'user' AND m.rewind_at IS NULL
        AND m.created_at >= COALESCE(s.cleared_at, 0)
    ), 0) ELSE 0 END)`);

export const IDLE_ARCHIVE_GUARD_SQL = `WITH RECURSIVE candidate AS (
  ${IDLE_ARCHIVE_CANDIDATE_SELECT} WHERE s.id = ?
),
stripped_path AS (
  SELECT
    CASE
      WHEN SUBSTR(workingDir, 1, 8) = '\\\\?\\UNC\\' THEN '\\\\' || SUBSTR(workingDir, 9)
      WHEN SUBSTR(workingDir, 1, 4) = '\\\\?\\' THEN SUBSTR(workingDir, 5)
      ELSE workingDir
    END AS raw,
    CASE
      WHEN workingDir GLOB '[A-Za-z]:/*'
        OR workingDir GLOB '[A-Za-z]:\\*'
        OR SUBSTR(workingDir, 1, 2) IN ('\\\\', '//')
      THEN 1
      ELSE 0
    END AS is_win
  FROM candidate
  WHERE workingDir IS NOT NULL AND TRIM(workingDir) != ''
),
norm_input AS (
  SELECT
    CASE WHEN is_win = 1 THEN LOWER(REPLACE(raw, '\\', '/')) ELSE raw END AS norm,
    CASE
      WHEN is_win = 1 AND SUBSTR(REPLACE(raw, '\\', '/'), 1, 2) = '//' THEN 2
      WHEN is_win = 1 AND raw GLOB '[A-Za-z]:*' THEN 1
      ELSE 0
    END AS root_len
  FROM stripped_path
),
walk(rest, stack, root_len) AS (
  SELECT norm || '/', json_array(), root_len FROM norm_input
  UNION ALL
  SELECT
    SUBSTR(rest, INSTR(rest, '/') + 1),
    CASE
      WHEN SUBSTR(rest, 1, INSTR(rest, '/') - 1) IN ('', '.') THEN stack
      WHEN SUBSTR(rest, 1, INSTR(rest, '/') - 1) = '..' THEN
        CASE
          WHEN json_array_length(stack) > root_len THEN json_remove(stack, '$[#-1]')
          ELSE stack
        END
      ELSE json_insert(stack, '$[#]', SUBSTR(rest, 1, INSTR(rest, '/') - 1))
    END,
    root_len
  FROM walk
  WHERE rest != ''
),
final_stack AS (
  SELECT stack, root_len FROM walk WHERE rest = '' LIMIT 1
)
SELECT id FROM candidate
  WHERE status = 'active' AND lastActivityAt <= ?
    AND pinnedAt IS NULL AND hiddenAt IS NULL AND source IN ('desktop', 'scheduler', 'plugin', 'shared')
    AND (snoozedUntil IS NULL OR snoozedUntil <= ? OR (snoozedAt IS NOT NULL AND userSendAt IS NOT NULL AND userSendAt > snoozedAt))
    AND worktreePath IS NULL
    AND NOT EXISTS (
      SELECT 1
      FROM final_stack, json_each(final_stack.stack) seg
      WHERE seg.value IN (${MANAGED_WORKTREE_DIR_SQL_LIST})
        AND seg.key >= final_stack.root_len
        AND seg.key + 1 < json_array_length(final_stack.stack)
    )
    AND remoteHostId IS NULL AND agentDeviceId IS NULL
    AND orcaRole IS NULL AND orcaRemoteLead IS NULL
    AND COALESCE(activeTurnStartedAt, 0) <= COALESCE(lastTurnEndedAt, 0)
    AND automation = 0 AND goal = 0 AND shared = 0 AND queued = 0 AND attached = 0`;
