import { bindHistoryDirectory } from '../../../desktop/src/main/maker-orchestration/sessionBranchCreationCore.js';
import Database from 'better-sqlite3';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { readForkRequestSession } from '../../../desktop/src/main/maker-orchestration/forkRequestResult.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
import type { ForkReceipt, ForkRequest, ForkTarget } from '@cindy/maker-shared/fork-request';
import type { ForkOrchestration } from '../../../desktop/src/main/maker-orchestration/fork.js';
import {
  forkDigest, forkRequestIdentity, readForkRequestRecord, type ForkRequestRecord,
} from '../../../desktop/src/main/maker-orchestration/forkRequestRecord.js';
import { ForkReceiptPublication } from './fork-receipt-publication.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { HistoryWriteTargetBusy, type HistoryWriteIsolation, type HistoryWriteTarget, type HistoryWriteVerifier } from './history-write-isolation.js';

type Fork = ForkOrchestration['forkSessionAtMessage'];
type ForkSession = Awaited<ReturnType<Fork>>;
type Receipt = ForkReceipt<Omit<ForkSession, 'forkOutcome'>>;

interface ForkExecution {
  caller: string;
  assertWrite(): void;
  assertReply(): void;
  enqueue<T>(work: () => Promise<T>): Promise<T>;
  db: DbClient;
  bindExecution(childId: string, execution: string): {
    target: HistoryWriteTarget;
    fork: Fork;
    admitTarget?(target: ForkTarget, childId: string): Promise<ForkTarget>;
  };
  verify: HistoryWriteVerifier;
}

type RecoveryScope = {
  owner: string;
  profileRoot: string;
  ownerDirectory: string;
  assertOwner(): void;
  assertEmbeddedWriterQuiesced(): void;
  isolation: HistoryWriteIsolation;
};

function reserved(record: ForkRequestRecord): boolean {
  const slot = record.reservation;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  return slot?.version === 2 && slot.state === 'reserved' && typeof slot.execution === 'string'
    && uuid.test(slot.execution) && uuid.test(record.childId) && /^[0-9a-f]{64}$/.test(record.fingerprint)
    && (record.snapshot === undefined || /^[0-9a-f]{64}$/.test(record.snapshot))
    && record.outcome === undefined && record.nativeSessionId === undefined
    && record.phase === 'preparing';
}

export async function openHostForkRequests(scope: RecoveryScope) {
  scope.assertOwner();
  const checkRoot = bindHistoryDirectory(scope.profileRoot, scope.ownerDirectory, () => { scope.assertEmbeddedWriterQuiesced(); scope.assertOwner(); });
  checkRoot();
  const directory = path.join(scope.ownerDirectory, 'fork-requests');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const root = fs.lstatSync(directory, { bigint: true });
  if (!root.isDirectory() || !root.ino) throw new Error('Invalid fork receipt directory');
  const lease = createSqliteExclusiveFileLock(path.join(directory, 'writer.lock.db'), file => new Database(file, { timeout: 0 }));
  if (!lease.tryAcquire()) throwIpcError('PRECONDITION_FAILED', 'Another process owns fork receipts');
  function checkOwner() {
    scope.assertOwner();
    scope.assertEmbeddedWriterQuiesced();
    checkRoot();
    const current = fs.lstatSync(directory, { bigint: true });
    if (!lease.isHeld() || !current.isDirectory() || current.dev !== root.dev || current.ino !== root.ino) {
      throwIpcError('PRECONDITION_FAILED', 'Fork receipt writer changed');
    }
  }
  const running = new Map<string, { fingerprint: string; published: Promise<void>; done: Promise<Receipt> }>();
  const retryable = new Set<string>();
  let closing = false;
  let publication: ForkReceiptPublication;
  function allowRetryWhileOwned(file: string, record: ForkRequestRecord) {
    publication.save(file, { ...record, phase: 'failed', reservation: undefined }, checkOwner);
    retryable.add(file);
  }
  try {
    publication = new ForkReceiptPublication(directory);
    await publication.recover(checkOwner);
    for (const entry of fs.readdirSync(directory)) {
      checkOwner();
      if (/^\.cindy-[a-f0-9-]{36}\.fork\.tmp$/.test(entry)) {
        fs.unlinkSync(path.join(directory, entry));
        continue;
      }
      if (!/^[a-f0-9]{64}\.json$/.test(entry)) continue;
      const file = path.join(directory, entry);
      const record = await (async () => {
        publication.assertReadable(file);
        return readForkRequestRecord(file);
      })().catch(() => null);
      if (record && reserved(record) && !scope.isolation.hasExecution(record.reservation!.execution)) {
        retryable.add(file);
      } else if (record?.phase === 'failed') {
        publication.save(file, { ...record, phase: 'unknown' }, checkOwner);
      }
    }
    checkOwner();
  } catch (error) {
    publication!?.close();
    lease.release();
    throw error;
  }

  async function run(request: ForkRequest, ports: ForkExecution): Promise<Receipt> {
    checkOwner();
    ports.assertReply();
    if (closing) throwIpcError('PRECONDITION_FAILED', 'Fork receipt writer is closing');
    const { key, fingerprint } = forkRequestIdentity(scope.owner, ports.caller, request);
    const file = path.join(directory, key + '.json');
    publication.assertReadable(file);
    async function pending(active: { fingerprint: string; published: Promise<void> }): Promise<Receipt> {
      if (active.fingerprint !== fingerprint) throwIpcError('INVALID_PARAMS', 'Fork request does not match');
      await active.published;
      checkOwner();
      ports.assertReply();
      return { state: 'pending' };
    }
    const active = running.get(key);
    if (active) return pending(active);
    async function project(record: ForkRequestRecord): Promise<Receipt> {
      const session = await readForkRequestSession(ports.db, request, record.childId, ports.assertReply);
      checkOwner();
      ports.assertReply();
      if (session) {
        if (record.nativeSessionId && record.phase !== 'complete' && session.sdkSessionId !== record.nativeSessionId) {
          return { state: 'unknown' };
        }
        return { state: 'complete', session, outcome: record.outcome ?? (session.sdkSessionId ? 'native' : 'history-handoff') };
      }
      if (record.phase === 'complete') throwIpcError('NOT_FOUND', 'Fork result is unavailable');
      return { state: (reserved(record) || record.phase === 'failed') && retryable.has(file) ? 'failed' : 'unknown' };
    }
    if (request.action === 'status') {
      const record = await readForkRequestRecord(file, fingerprint);
      checkOwner();
      ports.assertReply();
      const publishing = running.get(key);
      if (publishing) return pending(publishing);
      return record ? project(record) : { state: 'not-sent' };
    }
    const checkWrite = () => { checkOwner(); ports.assertWrite(); };
    checkWrite();
    let published!: () => void;
    const admission = new Promise<void>(resolve => { published = resolve; });
    const done = (async (): Promise<Receipt> => {
      const existing = await readForkRequestRecord(file, fingerprint);
      checkWrite();
      if (existing) {
        const found = await project(existing);
        if (found.state !== 'failed') return found;
      }
      const execution = randomUUID();
      const record: ForkRequestRecord = {
        version: 1, phase: 'preparing', fingerprint, childId: existing?.childId ?? randomUUID(),
        snapshot: existing?.snapshot, reservation: { version: 2, execution, state: 'reserved' },
      };
      publication.save(file, record, checkWrite);
      retryable.delete(file);
      published();
      let claimed = false;
      let claimRejected = false;
      let bound: ReturnType<ForkExecution['bindExecution']>;
      const beforeEffect = () => {
        checkWrite();
        if (claimed) {
          if (!scope.isolation.hasExecution(execution)) throwIpcError('PRECONDITION_FAILED', 'History write is no longer current');
          return;
        }
        if (record.reservation?.state !== 'reserved') throwIpcError('PRECONDITION_FAILED', 'History write admission is unknown');
        const previous = { ...record, outcome: undefined, nativeSessionId: undefined };
        record.phase = 'native-write';
        record.reservation = { version: 2, execution, state: 'effect' };
        publication.save(file, record, checkWrite);
        try {
          scope.isolation.claim(execution, bound.target);
          claimed = true;
        } catch (error) {
          if (error instanceof HistoryWriteTargetBusy) {
            publication.save(file, previous, checkOwner);
            Object.assign(record, previous);
            claimRejected = true;
          }
          throw error;
        }
      };
      try {
        bound = ports.bindExecution(record.childId, execution);
        const session = await ports.enqueue(async () => {
          checkWrite();
          return bound.fork(request.sourceSessionId, request.messageClientId, {
            childId: record.childId, target: request.target,
            admitTarget: bound.admitTarget && (target => bound.admitTarget!(target, record.childId)),
            assertCurrent: async () => checkWrite(), beforeEffect,
            beforeNativeWrite: async scope => { if (scope === 'remote') beforeEffect(); else checkWrite(); },
            onPrepared: async snapshot => {
              const digest = forkDigest(snapshot);
              if (record.snapshot && record.snapshot !== digest) throwIpcError('PRECONDITION_FAILED', 'Source history changed');
              record.snapshot = digest;
              publication.save(file, record, checkWrite);
            },
            onOutcome: async (outcome, sdkSessionId) => {
              record.outcome = outcome;
              if (sdkSessionId) record.nativeSessionId = sdkSessionId;
              if (claimed) publication.save(file, record, checkWrite);
            },
          });
        });
        checkOwner();
        record.phase = 'complete';
        record.outcome = session.forkOutcome;
        publication.save(file, record, checkOwner);
        ports.assertReply();
        return { state: 'complete', session, outcome: session.forkOutcome };
      } catch (error) {
        checkOwner();
        if (!reserved(record) || scope.isolation.hasExecution(execution)) return project(record);
        if (claimRejected) retryable.add(file);
        else allowRetryWhileOwned(file, record);
        ports.assertReply();
        throw error;
      } finally {
        if (claimed) await scope.isolation.reconcile(execution, ports.verify).catch(() => false);
      }
    })();
    const visible = Promise.race([admission, done.then(() => {})]);
    void visible.catch(() => {});
    running.set(key, { fingerprint, published: visible, done });
    try {
      const result = await done;
      checkOwner();
      ports.assertReply();
      return result;
    } finally { running.delete(key); }
  }

  return {
    run,
    async close() {
      closing = true;
      await Promise.allSettled([...running.values()].map(operation => operation.done));
      publication.close();
      lease.release();
    },
  };
}
