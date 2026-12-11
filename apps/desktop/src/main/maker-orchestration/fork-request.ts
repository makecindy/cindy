import { bindHistoryDirectory } from './sessionBranchCreationCore.js';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, renameSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { DeviceLinkError } from '@cindy/device-link';
import {
  extractForkErrorCode, isForkTransportFailure,
  type ForkRequest, type ForkReceipt, type ForkTarget,
} from '@cindy/maker-shared/fork-request';
import { getDbClient } from '../localDb/client/current';
import { isDbTransportOutcomeUnknown } from '../localDb/client/DbTransport';
import { readForkRequestSession } from './forkRequestResult.js';
import { activeDataOwnerId, ownerGeneration, isOwnerBoundaryPending, ownerScopedPath } from '../ownerContext';
import { getUserDataDir } from '../userDataPath.js';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context';
import { assertTaskActionCurrent, taskActionCallerKey } from '../maker-ipc/taskActionAuthorization';
import { throwIpcError } from '../utils/ipcValidate';
import { forkDigest, forkRequestIdentity, readForkRequestRecord, type ForkRequestRecord } from './forkRequestRecord.js';
import { forkSessionAtMessage } from './fork.desktop.js';
import type { Session } from '../../renderer/lib/ccAgent.types';

const inFlight = new Map<string, { fingerprint: string; operation: Promise<ForkReceipt<Session>> }>();
let admitTarget: ((target: ForkTarget, childId: string) => Promise<ForkTarget>) | undefined;
export function configureForkTargetAdmission(admit: NonNullable<typeof admitTarget>): void {
  admitTarget = admit;
}

export function forkRequestCapabilities() {
  return { forkRequestVersion: 1, historyHandoff: Boolean(admitTarget) };
}

const REMOTE_LINK_UNKNOWN_CODES = new Set([
  'REMOTE_AGENT_TIMEOUT',
  'REMOTE_AGENT_UNRESPONSIVE',
  'REMOTE_AGENT_OFFLINE',
  'REMOTE_AGENT_LINK_BUSY',
  'REMOTE_AGENT_UNAVAILABLE',
]);

function isNotInFlightDeviceLinkError(error: unknown): boolean {
  if (error instanceof DeviceLinkError && error.inFlight === false) return true;
  const cause = error && typeof error === 'object' && 'cause' in error ? (error as { cause?: unknown }).cause : undefined;
  return cause instanceof DeviceLinkError && cause.inFlight === false;
}

function isRemoteNativeOutcomeUnknown(error: unknown): boolean {
  if (isNotInFlightDeviceLinkError(error)) return false;
  if (isForkTransportFailure(error)) return true;
  const field = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined;
  if (typeof field === 'string' && field !== 'UNKNOWN' && field !== 'IPC_ERROR') return false;
  const code = extractForkErrorCode(error);
  return Boolean(code && REMOTE_LINK_UNKNOWN_CODES.has(code));
}

export async function runForkRequest(request: ForkRequest): Promise<ForkReceipt<Session>> {
  await assertTaskActionCurrent();
  const owner = activeDataOwnerId();
  const generation = ownerGeneration();
  if (!owner || isOwnerBoundaryPending()) throwIpcError('PERMISSION_DENIED', 'The task owner is unavailable');
  const client = getDbClient();
  const caller = getDeviceLinkInvokeContext()?.controllerDeviceId ?? taskActionCallerKey() ?? 'renderer';
  const { key, fingerprint } = forkRequestIdentity(owner, caller, request);
  const file = ownerScopedPath('fork-requests', `${key}.json`);
  const ownerRoot = path.dirname(path.dirname(file));
  let checkRoot = () => {};
  let checkDirectory: (() => void) | undefined;
  const checkWriter = () => {
    checkRoot();
    checkDirectory?.();
    if (activeDataOwnerId() !== owner || ownerGeneration() !== generation || isOwnerBoundaryPending()
      || getDbClient() !== client) throwIpcError('PERMISSION_DENIED', 'The task owner changed');
  };
  const assertCurrent = async () => { await assertTaskActionCurrent(); checkWriter(); };
  const running = inFlight.get(key);
  if (running) {
    if (running.fingerprint !== fingerprint) throwIpcError('INVALID_PARAMS', 'Fork request does not match its original source, message or target');
    return { state: 'pending' };
  }
  const read = () => readForkRequestRecord(file, fingerprint);
  const result = async (record: ForkRequestRecord): Promise<ForkReceipt<Session>> => {
    const session = await readForkRequestSession(client, request, record.childId, assertCurrent);
    if (session) return { state: 'complete', session, outcome: record.outcome ?? (session.sdkSessionId ? 'native' : 'history-handoff') };
    if (record.phase === 'complete') throwIpcError('NOT_FOUND', 'Fork result is unavailable');
    return { state: record.phase === 'failed' ? 'failed' : inFlight.has(key) ? 'pending' : 'unknown' };
  };
  if (request.action === 'status' && !lstatSync(ownerRoot, { bigint: true, throwIfNoEntry: false })) {
    await assertCurrent();
    return { state: 'not-sent' };
  }
  checkRoot = bindHistoryDirectory(getUserDataDir(), ownerRoot, checkWriter);
  if (lstatSync(path.dirname(file), { bigint: true, throwIfNoEntry: false }))
    checkDirectory = bindHistoryDirectory(ownerRoot, path.dirname(file), checkRoot);
  checkWriter();
  const existing = checkDirectory ? await read() : null;
  await assertCurrent();
  if (request.action === 'status') return existing ? result(existing) : { state: 'not-sent' };
  if (existing && existing.phase !== 'failed') return result(existing);
  if (inFlight.has(key)) return { state: 'pending' };
  const operation = (async (): Promise<ForkReceipt<Session>> => {
    let record: ForkRequestRecord = existing ?? { version: 1, fingerprint, childId: randomUUID(), phase: 'preparing' };
    let remoteNativeWriteDispatched = false;
    const discardRecord = (destination: string, written: BigIntStats) => {
      try {
        checkRoot();
        checkDirectory?.();
        const entry = lstatSync(destination, { bigint: true, throwIfNoEntry: false });
        if (entry?.isFile() && written.ino && entry.dev === written.dev && entry.ino === written.ino
          && entry.ctimeNs === written.ctimeNs && entry.nlink === 1n) unlinkSync(destination);
      } catch {}
    };
    const createRecord = (destination: string) => {
      checkWriter();
      const fd = openSync(destination, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
      let written: BigIntStats | undefined;
      let closing = false;
      try {
        checkWriter();
        writeFileSync(fd, JSON.stringify(record));
        fsyncSync(fd);
        written = fstatSync(fd, { bigint: true });
        closing = true;
        closeSync(fd);
        return written;
      } catch (error) {
        if (!closing) {
          try { written = fstatSync(fd, { bigint: true }); } catch {}
          try { closeSync(fd); } catch {}
        }
        if (written) discardRecord(destination, written);
        throw error;
      }
    };
    const write = async () => {
      const temporary = file + '.' + randomUUID() + '.tmp';
      await assertCurrent();
      const written = createRecord(temporary);
      try {
        await assertCurrent();
        checkWriter();
        renameSync(temporary, file);
      } finally {
        discardRecord(temporary, written);
      }
    };
    if (!existing) {
      checkRoot();
      checkDirectory ??= bindHistoryDirectory(ownerRoot, path.dirname(file), checkRoot);
      await assertCurrent();
      try {
        createRecord(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const winner = await read();
        if (!winner) throw error;
        return result(winner);
      }
    }
    record.phase = 'preparing';
    try {
      const session = await forkSessionAtMessage(request.sourceSessionId, request.messageClientId, {
        childId: record.childId,
        ...(request.target ? { target: request.target,
          admitTarget: async target => {
            if (!admitTarget) throwIpcError('UNSUPPORTED_CAPABILITY', 'History handoff is unavailable');
            const admitted = await admitTarget(target, record.childId);
            await assertCurrent();
            return admitted;
          } } : {}),
        assertCurrent, beforeEffect: checkWriter,
        onPrepared: async snapshot => {
          if (record.snapshot && record.snapshot !== forkDigest(snapshot)) {
            throwIpcError('PRECONDITION_FAILED', 'Source history changed; choose the fork point again');
          }
          record.snapshot = forkDigest(snapshot);
          await write();
        },
        beforeNativeWrite: async scope => {
          record.phase = 'native-write';
          await write();
          await assertCurrent();
          if (scope === 'remote') remoteNativeWriteDispatched = true;
        },
        onOutcome: async outcome => {
          remoteNativeWriteDispatched = false;
          record.outcome = outcome;
          await write();
        },
      });
      await assertCurrent();
      record.phase = 'complete';
      record.outcome = session.forkOutcome;
      await write().catch(() => undefined);
      return { state: 'complete', session, outcome: session.forkOutcome };
    } catch (error) {
      const completed = await result(record);
      if (completed.state === 'complete') return completed;
      record.phase = isDbTransportOutcomeUnknown(error)
        || (remoteNativeWriteDispatched && isRemoteNativeOutcomeUnknown(error))
        ? 'unknown' : 'failed';
      await write();
      if (record.phase === 'unknown') return { state: 'unknown' };
      throw error;
    }
  })();
  inFlight.set(key, { fingerprint, operation });
  try { return await operation; } finally { if (inFlight.get(key)?.operation === operation) inFlight.delete(key); }
}
