import { requireString, throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { ForkRequest } from '@cindy/maker-shared/fork-request';
import { captureDomainAdmission, type DomainAdmissionLease } from './domain-admission.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { commitContextRebuildWithPorts } from '../../../desktop/src/main/localDb/contextRebuildPersistence.js';
import { listMessagesForAgentHandoff } from '../../../desktop/src/main/localDb/agentHandoffHistory.js';
import type Database from 'better-sqlite3';
import { pendingAcpRebuild } from '../../../desktop/src/main/localDb/manualAcpRebuild.js';
import { buildHandoff } from '../../../desktop/src/main/maker-ipc/agentHandoff.js';
import { runManualSessionCompaction, type ManualCompactionPorts, type ManualHandoff } from '../../../desktop/src/main/maker-ipc/manualSessionCompactionCore.js';
import type { ForkOrchestration } from '../../../desktop/src/main/maker-orchestration/fork.js';
import type { openHostForkRequests } from '../agent/fork-request-recovery.js';
import type { HostRecoveryPorts } from '../agent/context-recovery-assembly.js';

type Receipts = Awaited<ReturnType<typeof openHostForkRequests>>;
type ForkExecution = Parameters<Receipts['run']>[1];
type Runtime = Omit<ManualCompactionPorts, 'assertReply' | 'assertWrite' | 'handoff'>;
interface HistoryRequest {
  lease: DomainAdmissionLease;
  assertOwner(): void;
  assertReply(): void;
  assertHistoryWriter(): void;
}

export async function compactHostAcpSession(id: string, instructions: string | undefined, ports: {
  runtime: Runtime;
  drain(id: string): Promise<void>;
  pendingHandoff: HostRecoveryPorts['pendingHandoff'];
  publish: HostRecoveryPorts['publish'];
  assertWrite(): void;
  assertReply(): void;
}) {
  const snapshot = getCurrentDbClientSnapshot();
  if (!snapshot?.client.withMemberDatabase) throw new Error('The original local history writer is unavailable');
  const withDatabase = snapshot.client.withMemberDatabase.bind(snapshot.client);
  const reply = () => {
    ports.assertReply();
    if (getCurrentDbClientSnapshot() !== snapshot) throw new Error('Session history owner changed');
  };
  const write = () => { reply(); ports.assertWrite(); };
  write();
  const [row] = await snapshot.client.drizzle.select().from(sessions).where(eq(sessions.id, id)).limit(1);
  write();
  if (!row) throw new Error('Session not found');
  const handoff: ManualHandoff = {
    pending: async () => { write(); return withDatabase(database => pendingAcpRebuild(database, id, row.clearedAt) !== undefined); },
    generation: () => ports.pendingHandoff.readGeneration(id),
    async rebuild(original, usage, generation, focus, close, check, confirmReply) {
      await ports.drain(id);
      check();
      const source = (await listMessagesForAgentHandoff(id, null, undefined, 'replay')).filter(m => m.role !== 'error');
      check();
      if (!source.length) return { noop: true };
      const built = buildHandoff(source, { sessionId: id, fromLabel: 'the plugin engine', toLabel: 'the plugin engine',
        fromAgentKind: 'acp', targetContextWindow: usage?.contextWindow || original.contextWindow, reason: 'native-session-recovery' });
      const text = focus?.trim() ? built.handoff + '\n\n[Compaction Focus]\n' + focus.trim() : built.handoff;
      await close();
      check();
      let reused = false;
      await commitContextRebuildWithPorts({ now: Date.now, createId: randomUUID,
        tx: async (name, args) => {
          const result = await snapshot.client.tx(name, { ...args, manualAcp: { sdkSessionId: original.sdkSessionId } }, undefined, check);
          if (!result) throw new Error('Manual handoff transaction receipt unavailable');
          reused = result.reused === true;
          return result;
        },
      }, id, text, { reason: 'native-session-recovery', sourceAgentKind: 'acp', expectedClearedAt: original.clearedAt,
        sourceModel: original.model, sourceProviderId: original.providerId, handoffCoverage: built.handoffCoverage,
        sourceUserClientId: source.findLast(m => m.role === 'user')?.clientId ?? null });
      if (!reused && getCurrentDbClientSnapshot() === snapshot) ports.pendingHandoff.set(id, text, generation);
      confirmReply();
      if (reused) return { noop: true };
      ports.publish({ type: 'session_changed', sessionId: id });
      const tokensBefore = usage?.contextTokens || original.contextTokens;
      return { ...(tokensBefore ? { tokensBefore } : {}), estimatedTokensAfter: Math.ceil(text.length / 4) };
    },
  };
  return runManualSessionCompaction(id, instructions, row, { ...ports.runtime, handoff, assertWrite: write, assertReply: reply });
}

export function createSessionHistoryCommands(ports: {
  profile: string;
  ownerDatabase(): Database.Database;
  enqueue<T>(id: string, run: () => Promise<T>): Promise<T>;
  runtime(id: string): Runtime;
  drain(id: string): Promise<void>;
  pendingHandoff: HostRecoveryPorts['pendingHandoff'];
  publish: HostRecoveryPorts['publish'];
  receipts: Receipts;
  forkExecution: (request: ForkRequest) => ForkExecution;
  branches: Pick<ForkOrchestration, 'createSideChat' | 'forkSessionStripEncrypted'>;
}) {
  function capture(request: HistoryRequest) {
    const snapshot = getCurrentDbClientSnapshot();
    const admit = captureDomainAdmission(ports.profile, request.lease);
    const database = ports.ownerDatabase();
    if (!database.open || !snapshot?.client.withMemberDatabase?.(db => db === database))
      throw new Error('The original local history writer is unavailable');
    const reply = () => {
      request.assertOwner();
      request.assertReply();
      if (snapshot !== getCurrentDbClientSnapshot()) throw new Error('Session history owner changed');
    };
    const write = () => {
      reply();
      admit();
      request.assertHistoryWriter();
      if (!database.open || ports.ownerDatabase() !== database) throw new Error('Session history writer changed');
    };
    write();
    return { snapshot, write, reply };
  }

  return {
    compact(id: string, instructions: string | undefined, request: HistoryRequest) {
      const { write, reply } = capture(request);
      return ports.enqueue(id, async () => {
        return compactHostAcpSession(id, instructions, { ...ports, runtime: ports.runtime(id), assertWrite: write, assertReply: reply });
      });
    },
    async fork(command: ForkRequest, request: HistoryRequest) {
      const { write, reply, snapshot } = capture(request);
      const execution = ports.forkExecution(command);
      if (execution.db !== snapshot.client) throw new Error('Fork execution database changed');
      const result = await ports.receipts.run(command, { ...execution,
        assertWrite: () => { write(); execution.assertWrite(); }, assertReply: () => { reply(); execution.assertReply(); },
      });
      reply();
      return result;
    },
    async forkStripEncrypted(id: string, request: HistoryRequest) {
      const { write, reply } = capture(request);
      const source = requireString(id, 'sourceSessionId');
      try {
        const result = await ports.enqueue(source, () => { write(); return ports.branches.forkSessionStripEncrypted(source, write); });
        reply();
        return result;
      } catch (error) {
        reply();
        const message = error instanceof Error ? error.message : String(error);
        switch ((error as { code?: string })?.code) {
          case 'SOURCE_NOT_FOUND': throwIpcError('NOT_FOUND', message);
          case 'NOT_CODEX_SESSION':
          case 'REMOTE_NOT_SUPPORTED': throwIpcError('INVALID_PARAMS', message);
          case 'SOURCE_NEVER_RAN': throwIpcError('SOURCE_NEVER_RAN', '原会话尚未运行，无法 fork');
          case 'CODEX_FORK_STATE_UNAVAILABLE': throwIpcError('CODEX_FORK_STATE_UNAVAILABLE', message);
          case 'UNSUPPORTED_HISTORY': throwIpcError('FORK_UNSUPPORTED_HISTORY', message);
          default: throw error;
        }
      }
    },
    async sideChat(id: string, childId: string | undefined, request: HistoryRequest) {
      const { write, reply } = capture(request);
      const result = await ports.enqueue(id, () => { write(); return ports.branches.createSideChat(id, childId, write); });
      reply();
      return result;
    },
  };
}
