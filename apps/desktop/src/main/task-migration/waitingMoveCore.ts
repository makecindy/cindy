import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createWaitingDeviceMoves } from '../commands/remoteTaskCommandsCore.js';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import { withSessionRouteLocks } from '../localDb/sessionRouteLock.js';
import type { MigrationRecord } from './journal.js';
import { QUEUE_QUIET_MS } from './moveRetryCore.js';
import { isWaitingMoveRecord } from './moveScopeCore.js';
import { migrationErrorCode } from './windowCore.js';

type Outgoing = Extract<MigrationRecord, { kind: 'outgoing' }>;
interface WaitingScope {
  root: string;
  db: object;
  read(id: string): MigrationRecord | null;
  save(record: Outgoing): void;
  assertCurrent(): void;
}

type Cause = 'check' | 'turn-ended' | 'quiet';

export function createWaitingMoveSettlement<S extends WaitingScope>(ports: {
  host(): { hasInputSince(members: string[], since: number): Promise<boolean> } | undefined;
  boundary(): { drain(): Promise<void> } | undefined;
  running(scope: S, id: string): boolean;
  busy(id: string): boolean;
  members(record: Outgoing): string[];
  inspect(scope: S, id: string, carriesQueue: boolean): Promise<unknown>;
  publish(scope: S, record: Outgoing): void;
  launch(scope: S, record: Outgoing): void;
  failed(id: string, code: string): void;
}) {
  const waiting = createWaitingDeviceMoves<S>();
  type Pending = ReturnType<typeof waiting.watch>;
  const inspecting = new WeakSet<Pending>();
  const missed = new WeakMap<Pending, Cause>();
  const quietChecks = new WeakMap<Pending, ReturnType<typeof setTimeout>>();
  const committing = new Set<Pending>();

  function matches(pending: Pending, scope: S, record: Outgoing) {
    return pending.scope.root === scope.root && pending.scope.db === scope.db &&
      pending.sessionId === record.sessionId && pending.recordId === record.id;
  }

  function closing(scope: S, record: MigrationRecord) {
    if (record.kind !== 'outgoing' || !record.move || record.stage !== 'cancelled') return false;
    for (const pending of committing) {
      if (matches(pending, scope, record)) return true;
    }
    return false;
  }

  function beginCancellation(scope: S, record: Outgoing) {
    const marker = { scope, sessionId: record.sessionId, recordId: record.id };
    committing.add(marker);
    return () => { committing.delete(marker); };
  }

  function release(scope: S, record: Outgoing) {
    const pending = waiting.get(record.sessionId);
    if (pending && matches(pending, scope, record)) waiting.release(record.sessionId, pending);
  }

  function notQuiet(pending: Pending) {
    clearTimeout(quietChecks.get(pending));
    quietChecks.delete(pending);
  }

  function settleWhenQuiet(pending: Pending) {
    if (quietChecks.has(pending)) return;
    const timer = setTimeout(() => {
      quietChecks.delete(pending);
      void settle(pending, 'quiet');
    }, QUEUE_QUIET_MS);
    timer.unref?.();
    quietChecks.set(pending, timer);
  }

  async function settle(pending: Pending, cause: Cause = 'check') {
    const { scope, sessionId } = pending;
    if (cause === 'turn-ended') notQuiet(pending);
    if (inspecting.has(pending)) {
      if (cause !== 'check' || !missed.has(pending)) missed.set(pending, cause);
      return;
    }
    inspecting.add(pending);
    let finishCancellation: (() => void) | undefined;
    try {
      if (!waiting.resume(pending)) return;
      const record = scope.read(sessionId);
      if (!isWaitingMoveRecord(record, pending.recordId)) {
        waiting.release(sessionId, pending);
        return;
      }
      const host = ports.host();
      const boundary = ports.boundary();
      if (!host || !boundary || ports.running(scope, sessionId)) return;
      const members = ports.members(record);
      let keep: string | undefined;
      let directoryBusy = false;
      let carriesQueue = record.carriesQueue === true;
      const wroteHere = async () =>
        record.waitingFor !== 'queue' && await host.hasInputSince(members, record.waitingForTurn);
      const input = await wroteHere();
      if (!waiting.resume(pending)) return;
      if (input) keep = 'MIGRATION_KEPT_HERE';
      else {
        if (members.some(ports.busy)) {
          notQuiet(pending);
          return;
        }
        await boundary.drain();
        if (!waiting.resume(pending)) return;
        const inspect = async () => {
          try {
            await ports.inspect(scope, sessionId, carriesQueue);
          } catch (error) {
            if (!record.mayCarryQueue || carriesQueue || migrationErrorCode(error) !== 'MIGRATION_TASK_QUEUED')
              throw error;
            if (cause !== 'quiet') {
              settleWhenQuiet(pending);
              throw error;
            }
            carriesQueue = true;
            await ports.inspect(scope, sessionId, true);
          }
        };
        try {
          await inspect();
        } catch (error) {
          const code = migrationErrorCode(error);
          directoryBusy = code === 'MIGRATION_SHARED_DIRECTORY_BUSY';
          if (code === 'MIGRATION_TASK_RUNNING' || (directoryBusy && record.waitingFor === 'directory')) return;
          if (code === 'MIGRATION_TASK_QUEUED' && record.waitingFor === 'queue') return;
          if (!directoryBusy) keep = code === 'MIGRATION_TASK_QUEUED' ? 'MIGRATION_KEPT_HERE' : code;
        }
      }
      if (!waiting.resume(pending)) return;
      const saved = await withSessionRouteLocks(members, () =>
        withCrossProcessLock(
          path.join(scope.root, `source-${sessionId}.lock`),
          { label: 'task-copy', waitMs: 0, beforeAttempt: scope.assertCurrent },
          async (lock) => {
            if (!lock.held || !waiting.resume(pending) || ports.running(scope, sessionId)) return;
            if (!isDeepStrictEqual(scope.read(sessionId), record)) return;
            if (!keep && await wroteHere())
              keep = 'MIGRATION_KEPT_HERE';
            if (!waiting.resume(pending) || !isDeepStrictEqual(scope.read(sessionId), record)) return;
            if (keep) {
              const cancelled: Outgoing = { ...record, stage: 'cancelled', error: keep, waitingForTurn: undefined, waitingFor: undefined };
              finishCancellation = beginCancellation(scope, cancelled);
              ports.publish(scope, cancelled);
              return cancelled;
            }
            if (directoryBusy) {
              ports.publish(scope, {
                ...record,
                ...(carriesQueue ? { carriesQueue: true as const } : {}),
                waitingForTurn: Date.now(),
                waitingFor: 'directory',
              });
              return;
            }
            if (members.some(ports.busy)) return;
            const next: Outgoing = { ...record, ...(carriesQueue ? { carriesQueue: true as const } : {}) };
            delete next.waitingForTurn;
            delete next.waitingFor;
            scope.save(next);
            return next;
          },
        ),
      );
      if (!saved) return;
      waiting.release(sessionId, pending);
      if (saved.stage !== 'cancelled') {
        scope.assertCurrent();
        if (isDeepStrictEqual(scope.read(sessionId), saved)) ports.launch(scope, saved);
      }
    } catch (error) {
      ports.failed(sessionId, migrationErrorCode(error));
    } finally {
      finishCancellation?.();
      inspecting.delete(pending);
      const again = missed.get(pending);
      missed.delete(pending);
      if (again) void settle(pending, again);
    }
  }

  function turnEnded(sessionId: string) {
    const own = waiting.get(sessionId);
    for (const pending of new Set([...(own ? [own] : []), ...waiting.all()]))
      setImmediate(() => void settle(pending, pending === own ? 'turn-ended' : 'check'));
  }

  return { watch: waiting.watch, get: waiting.get, settle, turnEnded, closing, beginCancellation, release };
}
