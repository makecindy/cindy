import { discardInterruptedTeamFork, forkTeamAtCheckpoint } from './team-fork';
import { withCrossProcessLock } from '../device-link/crossProcessLock';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { DeviceLinkError } from '@cindy/device-link';
import {
  extractForkErrorCode, isForkTransportFailure,
  type ForkRequest, type ForkReceipt, type ForkTarget, type ForkOutcome,
} from '@cindy/maker-shared/fork-request';
import { getDbClient } from '../localDb/client/current';
import { isDbTransportOutcomeUnknown } from '../localDb/client/DbTransport';
import { sessions } from '../localDb/schema';
import { sessionToCamel } from '../localDb/mapper';
import { activeDataOwnerId, ownerGeneration, isOwnerBoundaryPending, ownerScopedPath } from '../ownerContext';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context';
import { assertTaskActionCurrent, taskActionCallerKey } from '../maker-ipc/taskActionAuthorization';
import { throwIpcError } from '../utils/ipcValidate';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile';
import { forkSessionAtMessage } from './fork.desktop.js';
import type { Session } from '../../renderer/lib/ccAgent.types';

interface RecordV1 {
  version: 1;
  fingerprint: string;
  childId: string;
  phase: 'preparing' | 'native-write' | 'failed' | 'unknown' | 'complete';
  snapshot?: string;
  outcome?: ForkOutcome;
}

const inFlight = new Map<string, { fingerprint: string; operation: Promise<ForkReceipt<Session>> }>();
let admitTarget: ((target: ForkTarget, childId: string) => Promise<ForkTarget>) | undefined;
export function configureForkTargetAdmission(admit: NonNullable<typeof admitTarget>): void {
  admitTarget = admit;
}

export async function forkRequestCapabilities(sourceSessionId?: unknown, messageClientId?: unknown) {
  await assertTaskActionCurrent();
  const team = typeof sourceSessionId === 'string' && await getDbClient().queryOne<{ id: string }>(
    "SELECT t.id FROM orca_teams t JOIN sessions s ON s.id = t.lead_session_id WHERE s.id = ? AND s.orca_role = 'lead' AND s.status != 'deleted' AND t.status = 'active'",
    [sourceSessionId],
  );
  const checkpoint = team && typeof messageClientId === 'string' && await getDbClient().queryOne<{ roster: string }>(
    'SELECT c.roster FROM orca_fork_checkpoints c JOIN messages m ON c.message_id=m.id WHERE m.session_id=? AND m.client_id=? AND m.rewind_at IS NULL',
    [sourceSessionId as string, messageClientId],
  );
  const roster = checkpoint ? JSON.parse(checkpoint.roster) as {
    lead: { agentKind: string }; members: { emptyAtCut?: number; agentKind: string; role: string; label: string | null }[];
  } : undefined;
  const handoffMembers = roster ? [
    ...(roster.lead.agentKind === 'acp' ? ['Lead'] : []),
    ...roster.members.filter(member => member.agentKind === 'acp' && member.emptyAtCut !== 1).map(member => member.label || member.role),
  ] : [];
  await assertTaskActionCurrent();
  return { ...(handoffMembers.length ? { handoffMembers } : {}), ...(team ? { forkTeamContext: true } : {}), forkRequestVersion: 1, historyHandoff: Boolean(admitTarget) };
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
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
  const key = digest([owner, caller, request.requestId]);
  const file = ownerScopedPath('fork-requests', `${key}.json`);
  const fingerprint = digest([request.sourceSessionId, request.messageClientId, request.target ?? null, ...(request.forkTeamContext ? [true] : []), ...(request.allowPluginHandoff ? ['plugin-handoff'] : [])]);
  const assertCurrent = async () => {
    await assertTaskActionCurrent();
    if (activeDataOwnerId() !== owner || ownerGeneration() !== generation || isOwnerBoundaryPending()
      || getDbClient() !== client) throwIpcError('PERMISSION_DENIED', 'The task owner changed');
  };
  const running = inFlight.get(key);
  if (running) {
    if (running.fingerprint !== fingerprint) throwIpcError('INVALID_PARAMS', 'Fork request does not match its original source, message or target');
    return { state: 'pending' };
  }
  const read = async (): Promise<RecordV1 | null> => {
    try {
      const bytes = await readBoundedFileNoFollow(file, 32_768, { nonBlocking: true, rejectHardLinks: true });
      if (!bytes) {
        try { await fs.lstat(file); } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw error;
        }
        throwIpcError('PRECONDITION_FAILED', 'The fork receipt cannot be read safely');
      }
      const data = bytes.toString('utf8');
      const record = JSON.parse(data) as RecordV1;
      if (record.version !== 1 || record.fingerprint !== fingerprint || !record.childId
        || !['preparing', 'native-write', 'failed', 'unknown', 'complete'].includes(record.phase)) {
        throwIpcError('INVALID_PARAMS', 'Fork request does not match its original source, message or target');
      }
      return record;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  };
  const write = async (record: RecordV1) => {
    await assertCurrent();
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      const handle = await fs.open(temporary, 'wx', 0o600);
      try { await handle.writeFile(JSON.stringify(record)); await handle.sync(); } finally { await handle.close(); }
      await assertCurrent();
      await fs.rename(temporary, file);
    } finally { await fs.unlink(temporary).catch(() => undefined); }
  };
  const result = async (record: RecordV1): Promise<ForkReceipt<Session>> => {
    await assertCurrent();
    const [source] = await client.drizzle.select({ id: sessions.id, status: sessions.status }).from(sessions)
      .where(eq(sessions.id, request.sourceSessionId)).limit(1);
    const [child] = await client.drizzle.select().from(sessions).where(eq(sessions.id, record.childId)).limit(1);
    await assertCurrent();
    if (request.forkTeamContext && !inFlight.has(key) && !child && record.phase !== 'complete') {
      await discardInterruptedTeamFork(client, record.childId, assertCurrent);
      await assertCurrent();
      const published = await client.queryOne<{id:string}>('SELECT id FROM sessions WHERE id = ?', [record.childId]);
      if (published) return result({ ...record, phase: 'complete' });
      if (record.phase !== 'failed') {
        record.phase = 'failed';
        await write(record);
      }
    }
    if (!source || source.status === 'deleted') throwIpcError('NOT_FOUND', 'Source task is unavailable');
    if (child) {
      if (child.parentSessionId !== request.sourceSessionId || child.forkedAtMessageId !== request.messageClientId
        || child.status === 'deleted') throwIpcError('NOT_FOUND', 'Fork result is unavailable');
      const counts = await client.queryOne<{ n: number }>('SELECT count(*) AS n FROM messages WHERE session_id = ? AND rewind_at IS NULL', [child.id]);
      await assertCurrent();
      return { state: 'complete', session: sessionToCamel({ ...child, messageCount: counts?.n ?? 0 }),
        outcome: record.outcome ?? (child.sdkSessionId ? 'native' : 'history-handoff') };
    }
    if (record.phase === 'complete') throwIpcError('NOT_FOUND', 'Fork result is unavailable');
    return { state: record.phase === 'failed' ? 'failed' : inFlight.has(key) ? 'pending' : 'unknown' };
  };
  const execute = async (): Promise<ForkReceipt<Session>> => {
    const existing = await read();
    await assertCurrent();
    if (request.action === 'status') return existing ? result(existing) : { state: 'not-sent' };
    if (existing && (existing.phase !== 'failed' || request.forkTeamContext)) {
      const recovered = await result(existing);
      if (!request.forkTeamContext || recovered.state !== 'failed') return recovered;
    }
    if (inFlight.has(key)) return { state: 'pending' };
    const operation = (async (): Promise<ForkReceipt<Session>> => {
      let record: RecordV1 = existing ?? { version: 1, fingerprint, childId: randomUUID(), phase: 'preparing' };
      let remoteNativeWriteDispatched = false;
      if (!existing) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await assertCurrent();
        try {
          const handle = await fs.open(file, 'wx', 0o600);
          try { await handle.writeFile(JSON.stringify(record)); await handle.sync(); } finally { await handle.close(); }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          const winner = await read();
          if (!winner) throw error;
          return result(winner);
        }
      }
      record.phase = 'preparing';
      try {
        const onPrepared = async (snapshot: string, outcome?: ForkOutcome) => {
          if (record.snapshot && record.snapshot !== digest(snapshot)) {
            throwIpcError('PRECONDITION_FAILED', 'Source history changed; choose the fork point again');
          }
          record.snapshot = digest(snapshot);
          if (outcome) record.outcome = outcome;
          await write(record);
        };
        if (request.forkTeamContext && request.target) throwIpcError('PRECONDITION_FAILED', '[TEAM_FORK_UNAVAILABLE] NATIVE_HISTORY');
        const session = request.forkTeamContext
          ? await forkTeamAtCheckpoint(client, request.sourceSessionId, request.messageClientId, record.childId, assertCurrent, onPrepared, { allowPluginHandoff: request.allowPluginHandoff })
          : await forkSessionAtMessage(request.sourceSessionId, request.messageClientId, {
          childId: record.childId,
          ...(request.target ? { target: request.target,
            admitTarget: async target => {
              if (!admitTarget) throwIpcError('UNSUPPORTED_CAPABILITY', 'History handoff is unavailable');
              const admitted = await admitTarget(target, record.childId);
              await assertCurrent();
              return admitted;
            } } : {}),
          assertCurrent,
          onPrepared,
          beforeNativeWrite: async scope => {
            record.phase = 'native-write';
            await write(record);
            await assertCurrent();
            if (scope === 'remote') remoteNativeWriteDispatched = true;
          },
          onOutcome: async outcome => {
            remoteNativeWriteDispatched = false;
            record.outcome = outcome;
            await write(record);
          },
        });
        await assertCurrent();
        record.phase = 'complete';
        record.outcome = session.forkOutcome;
        await write(record).catch(() => undefined);
        return { state: 'complete', session, outcome: session.forkOutcome };
      } catch (error) {
        const completed = await result(record);
        if (completed.state === 'complete') return completed;
        record.phase = isDbTransportOutcomeUnknown(error)
          || (remoteNativeWriteDispatched && isRemoteNativeOutcomeUnknown(error))
          ? 'unknown' : 'failed';
        await write(record);
        if (record.phase === 'unknown') return { state: 'unknown' };
        throw error;
      }
    })();
    inFlight.set(key, { fingerprint, operation });
    try { return await operation; } finally { if (inFlight.get(key)?.operation === operation) inFlight.delete(key); }
  };
  if (!request.forkTeamContext) return execute();
  await fs.mkdir(path.dirname(file), { recursive: true });
  return withCrossProcessLock(file + '.lock', { label: 'team fork', waitMs: 0 }, async lock => {
    if (!lock.held) {
      if (lock.reason === 'busy') return { state: 'pending' };
      throwIpcError('PRECONDITION_FAILED', 'Fork receipt lock unavailable');
    }
    await assertCurrent();
    return execute();
  });
}
