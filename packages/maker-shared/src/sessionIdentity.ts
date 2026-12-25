import { stripTrailingPathSeparators } from './pathText.js';

export interface SessionCollaborationLike {
  orcaRole?: 'lead' | 'worker' | string | null;
}

export interface SessionWorktreeLike {
  worktreePath?: string | null;
}

export interface SessionWorkspaceLike {
  workingDir: string | null;
}

export interface SessionWorktreeInfo {
  path: string;
  name: string;
}

export function sessionCollaborationLabel(session: SessionCollaborationLike): string | null {
  if (session.orcaRole === 'lead') return '协作 Lead';
  if (session.orcaRole === 'worker') return '协作 Worker';
  if (typeof session.orcaRole === 'string' && session.orcaRole.trim()) {
    return `协作 ${session.orcaRole.trim()}`;
  }
  return null;
}

export function isCollaborationSession(session: SessionCollaborationLike | null): boolean {
  return !!session && !!sessionCollaborationLabel(session);
}

export function sessionWorktreeInfo(session: SessionWorktreeLike): SessionWorktreeInfo | null {
  const path = session.worktreePath?.trim();
  if (!path) return null;
  return {
    path,
    name: basename(path),
  };
}

export function sessionWorktreeLabel(session: SessionWorktreeLike): string | null {
  const info = sessionWorktreeInfo(session);
  return info ? `Worktree ${info.name}` : null;
}

export function sessionWorkspaceTitle(session: SessionWorkspaceLike): string {
  if (!session.workingDir) return 'Dialogue';
  return basename(session.workingDir);
}

function basename(value: string): string {
  const trimmed = stripTrailingPathSeparators(value);
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || value;
}

export interface TaskListSessionIdentity extends SessionCollaborationLike {
  orcaRemoteLead?: { releasedAt?: number | null } | null;
  status?: string;
}

export type SessionSearchScope = 'active' | 'archived' | 'all';

export function isTaskListSession(row: TaskListSessionIdentity): boolean {
  return row.orcaRole !== 'worker' && row.orcaRemoteLead == null;
}

export function isSearchableSession(row: TaskListSessionIdentity, scope: SessionSearchScope = 'all'): boolean {
  if (isTaskListSession(row)) return true;
  if (row.status === 'archived') return scope !== 'active';
  return row.orcaRole !== 'worker' && row.orcaRemoteLead?.releasedAt != null && scope === 'all';
}

export function isOrcaWorkerVendorOptions(vo?: Readonly<Record<string, unknown>> | null): boolean {
  return vo?.orcaRole === 'worker' || vo?.orcaRemoteWorker === true;
}

export const ORCA_WORKER_USER_QUESTION_NOT_ALLOWED = 'ORCA_WORKER_USER_QUESTION_NOT_ALLOWED';
export const ORCA_WORKER_USER_QUESTION_HINT =
  'No question was delivered. Ask the Lead via send_to_lead and include "please reply via send_to_worker" if needed.';
export const ORCA_WORKER_USER_QUESTION_DENIAL =
  `[${ORCA_WORKER_USER_QUESTION_NOT_ALLOWED}] ${ORCA_WORKER_USER_QUESTION_HINT}`;
export const ORCA_WORKER_USER_QUESTION_RULE =
  'While assigned as an Orca Worker, never open or manage user question cards (sync or async, including request_user_input_async). '
  + 'No question reaches the user even if a tool appears to succeed. Ask your Lead via send_to_lead. '
  + 'If you need a reply, include "please reply via send_to_worker". Keep required permission checks, plan reviews and login or verification handoffs intact.';
