import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Maker } from '@cindy/maker-core';
import type { DbClient } from '../../../../desktop/src/main/localDb/client/DbClient.js';
import type { createInputQueue } from '../input-queue.mjs';

type Check = () => void;
type Queue = Pick<ReturnType<typeof createInputQueue>,
  'isTurnRunning' | 'isTurnSettling' | 'hasPendingQueuedWork' | 'isTurnContinuationPending' | 'stop'>;
export type TaskTurns = NonNullable<ReturnType<typeof taskTurns>>;
export type Turn = NonNullable<ReturnType<TaskTurns['capture']>>;
export type TaskWait = { inputs: string; witness: string };

const retryable = new Set([
  'MIGRATION_HOST_NOT_READY', 'MIGRATION_TARGET_UNREACHABLE', 'MIGRATION_TIMEOUT', 'MIGRATION_TRANSFER_FAILED',
  'MIGRATION_TASK_BOUND', 'MIGRATION_TASK_BUSY', 'MIGRATION_TASK_RUNNING', 'MIGRATION_TASK_QUEUED',
  'MIGRATION_NO_SPACE', 'MIGRATION_SHARED_DIRECTORY_BUSY', 'MIGRATION_TARGET_NOT_READY',
]);
const terminal = new Set([
  'MIGRATION_ACCESS_REVOKED', 'MIGRATION_TARGET_UNKNOWN', 'MIGRATION_UNSUPPORTED', 'MIGRATION_TASK_UNSUPPORTED',
  'MIGRATION_REMOTE_AGENT_UNSUPPORTED',
  'MIGRATION_SOURCE_CHANGED', 'MIGRATION_WORKSPACE_CHANGED', 'MIGRATION_TEAM_CHANGED', 'MIGRATION_NO_MEMORY',
  'MIGRATION_INCOMPLETE_CONTEXT', 'MIGRATION_EXTERNAL_LINK', 'MIGRATION_REQUIRES_REPOSITORY_ROOT',
  'MIGRATION_SUBMODULE_UNSUPPORTED', 'MIGRATION_NONPORTABLE_PATH', 'MIGRATION_PATH_COLLISION',
]);

export function validTaskWaitError(code: unknown) {
  return typeof code === 'string' && retryable.has(code);
}

export function taskWaitFailure(error: unknown) {
  const detail = error as { code?: unknown; message?: unknown } | null;
  const message = typeof detail?.message === 'string' && /^(?:Error: )?(MIGRATION_[A-Z_]+)\b/.exec(detail.message)?.[1];
  const code = message || detail?.code;
  if (typeof code === 'string' && (retryable.has(code) || terminal.has(code))) return code;
  switch (code) {
    case 'NOT_CONNECTED': case 'DEVICE_OFFLINE': case 'LINK_NOT_OPEN': case 'PEER_RESET': case 'MIGRATION_DISCONNECTED':
      return 'MIGRATION_TARGET_UNREACHABLE';
    case 'ACCESS_REVOKED': case 'REMOTE_DISABLED': case 'PERMISSION_DENIED':
      return 'MIGRATION_ACCESS_REVOKED';
    case 'CHANNEL_NOT_ALLOWED': return 'MIGRATION_UNSUPPORTED';
    case 'INVOKE_TIMEOUT': return 'MIGRATION_TIMEOUT';
    case 'ENOSPC': return 'MIGRATION_NO_SPACE';
    default: return 'MIGRATION_TRANSFER_FAILED';
  }
}

function running(): never { throw new Error('MIGRATION_TASK_RUNNING'); }

export function taskTurns(input: Partial<Queue>, maker: () => Maker | null | undefined) {
  if (typeof input.isTurnRunning !== 'function' || typeof input.isTurnSettling !== 'function' ||
      typeof input.hasPendingQueuedWork !== 'function' || typeof input.isTurnContinuationPending !== 'function' ||
      typeof input.stop !== 'function') return;
  const queue = input as Queue;
  const live = (id: string) => maker()?.getSession(id);
  const queued = (id: string) => queue.hasPendingQueuedWork(id);
  const active = (id: string) =>
    queue.isTurnRunning(id) || queue.isTurnSettling(id) || queue.isTurnContinuationPending(id) || !!live(id)?.isTurnRunning();
  const pending = (id: string) => queued(id) || queue.isTurnContinuationPending(id);
  const busy = (id: string) => active(id) || queued(id);
  return {
    queued,
    pending,
    busy,
    capture(id: string, workingDir: string) {
      const session = live(id);
      if (!session?.isTurnRunning() || !queue.isTurnRunning(id) || session.agentKind !== 'acp' || session.workDir !== workingDir ||
          pending(id) || session.listBackgroundTasks().length || session.countPendingWakeContinuations()) return;
      const generation = session.getTurnGeneration();
      const same = () => live(id) === session && session.getTurnGeneration() === generation;
      return {
        same,
        current() {
          if (!same() || pending(id) || session.listBackgroundTasks().length || session.countPendingWakeContinuations()) running();
        },
        async stop(check: Check) {
          check();
          if (!same()) return;
          await queue.stop(id, { keepQueue: true }, undefined, () => {
            check();
            if (!same()) running();
          });
        },
        async idle(signal: AbortSignal, check: Check) {
          let wake!: () => void;
          let ended = new Promise<void>(resolve => { wake = resolve; });
          const off = session.onEvent(event => {
            if (event.type === 'done' || event.type === 'error') wake();
          });
          try {
            for (;;) {
              check();
              if (!same() || !active(id)) return;
              const timer = new AbortController();
              try {
                await Promise.race([ended, delay(1000, undefined, { signal: AbortSignal.any([signal, timer.signal]) })]);
              } finally { timer.abort(); }
              ended = new Promise<void>(resolve => { wake = resolve; });
            }
          } finally { off(); }
        },
      };
    },
  };
}

export async function taskWaitInputs(db: Pick<DbClient, 'query'>, id: string, check: Check) {
  check();
  const rows = await db.query(
    "SELECT id, client_id, created_at, rewind_at FROM messages WHERE session_id = ? AND role = 'user' ORDER BY id", [id],
  );
  check();
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

export function taskWaitWitness(owner: string, record: { id: string; sessionId: string; targetDeviceId: string;
  targetProject: string | null; autoContinue?: boolean }, directory: string, providerId: string | null | undefined) {
  return createHash('sha256').update(JSON.stringify([
    owner, record.id, record.sessionId, record.targetDeviceId, record.targetProject, record.autoContinue, directory, providerId ?? null,
  ])).digest('hex');
}

export function validTaskWait(wait: unknown): wait is TaskWait {
  const value = wait as Partial<TaskWait> | null;
  return !!value && typeof value === 'object' && Object.keys(value).length === 2 &&
    /^[0-9a-f]{64}$/.test(value.inputs ?? '') && /^[0-9a-f]{64}$/.test(value.witness ?? '');
}
