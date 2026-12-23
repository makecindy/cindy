import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import type { Session } from '@cindy/maker-core';
import type { ForkRequest, ForkTarget } from '@cindy/maker-shared/fork-request';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { isDbTransportOutcomeUnknown } from '../../../../desktop/src/main/localDb/client/DbTransport.js';
import { sessions } from '../../../../desktop/src/main/localDb/schema.js';
import { MAKER_INVOKE } from '../../../../desktop/src/main/maker-ipc/channels.js';
import { withSendToSessionLock } from '../../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import type { ForkOrchestration } from '../../../../desktop/src/main/maker-orchestration/fork.js';
import { bindHistoryDirectory } from '../../../../desktop/src/main/maker-orchestration/sessionBranchCreationCore.js';
import { readForkRequestSession } from '../../../../desktop/src/main/maker-orchestration/forkRequestResult.js';
import { activeDataOwnerId, isOwnerBoundaryPending, ownerGeneration, ownerScopedPath } from '../../../../desktop/src/main/ownerContext.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { requireString, throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { readBoundedFileNoFollowSyncWithStat } from '../../../../desktop/src/main/utils/readBoundedFile.js';
import { createSessionHistoryCommands } from '../../assembly/session-history-create.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { openHostForkRequests } from '../fork-request-recovery.js';
import { physicalHistoryDirectory, type HistoryWriteIsolation, type HistoryWriteVerifier } from '../history-write-isolation.js';
import type { createTurnExecutor } from '../turn-executor.mjs';
import { storedSessionOptions } from '../input-queue.mjs';
import { captureSessionControlLease, type SessionControlAdmission } from '../session-control-admission.js';

type Assembly = Parameters<typeof createSessionHistoryCommands>[0];
type Runtime = ReturnType<Assembly['runtime']>;
type Call = Pick<HostIpcHandlerContext, 'signal' | 'owner' | 'callerDocument' | 'assertCallerAuthorized'>;
type Guard = () => void;
type Executor = ReturnType<typeof createTurnExecutor>;
interface HistoryRuntime {
  branches: ForkOrchestration;
  getSession(id: string): Session | undefined;
  hasPending(id: string): boolean;
  pendingHandoff: Assembly['pendingHandoff'];
  executor: Pick<Executor, 'sessionBinding' | 'autoResumeHistory' | 'isRunning' | 'isSettling' | 'isRecovering'
    | 'pendingExclusiveSettlement' | 'restoreSession' | 'closeRuntime'>;
}

export interface SettledFork {
  owner: string;
  child: string;
  commitUnknown: boolean;
}

interface Sources {
  admission: SessionControlAdmission;
  isolation: HistoryWriteIsolation;
  settledForks?: Map<string, SettledFork>;
  runtime(): HistoryRuntime;
  profileHoldGeneration(): number;
  assertWritable(): void;
  assertEmbeddedWriterQuiesced(): void;
  captureTaskAuthority(call: Call, id: string): Guard;
  historyDirectory(id: string): string;
  admitTarget(target: ForkTarget, child: string, check: Guard): Promise<ForkTarget>;
  publish: Assembly['publish'];
  log: Runtime['log'];
}

const NATIVE_WINDOW_RECEIPT_CALLER = 'renderer';

function unavailable(reason: string): never {
  throwIpcError('PRECONDITION_FAILED', reason);
}

function budgetGuard(file: string, id: string): Guard {
  let verified: fs.BigIntStats | undefined;
  return () => {
    let custom = false;
    try {
      const current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!current) { verified = undefined; return; }
      if (verified && current.dev === verified.dev && current.ino === verified.ino && current.size === verified.size
        && current.ctimeNs === verified.ctimeNs && current.mtimeNs === verified.mtimeNs) return;
      const entry = readBoundedFileNoFollowSyncWithStat(file, 1_048_576, { containWithin: path.dirname(file) });
      if (!entry || entry.stat.nlink !== 1n) throw new Error();
      const prefs = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(entry.bytes));
      if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) throw new Error();
      if (Object.hasOwn(prefs, 'budgets')) {
        const values = prefs.budgets;
        if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error();
        custom = Object.hasOwn(values, id);
      }
      if (!custom) verified = entry.stat;
    } catch {
      unavailable('The session context budget file is unreadable');
    }
    if (custom) unavailable('Forking with a custom context budget is unavailable');
  };
}

export async function openSessionHistoryForkSources(ports: Sources) {
  const snapshot = getCurrentDbClientSnapshot();
  const db = snapshot?.client.withMemberDatabase?.(member => member);
  const owner = activeDataOwnerId();
  const generation = ownerGeneration();
  const profile = getUserDataDir();
  const directory = ownerScopedPath();
  const lease = ports.admission.current();
  if (!snapshot || !db || !owner || snapshot.userId !== owner || !lease || fs.realpathSync.native(profile) !== lease.profile)
    unavailable('The account history writer is unavailable');
  const checkLease = captureSessionControlLease(ports.admission, lease);
  const checkDirectory = bindHistoryDirectory(profile, directory, () => {
    checkLease();
    ports.assertWritable();
    ports.assertEmbeddedWriterQuiesced();
  });
  const checkOwner = () => {
    checkLease();
    checkDirectory();
    if (isOwnerBoundaryPending() || activeDataOwnerId() !== owner || ownerGeneration() !== generation
      || ownerScopedPath() !== directory || getCurrentDbClientSnapshot() !== snapshot || !db.open)
      throwIpcError('OWNER_CHANGED', 'The session owner changed');
  };
  checkOwner();
  ports.assertWritable();
  const receipts = await openHostForkRequests({
    profileRoot: profile, ownerDirectory: directory, owner, isolation: ports.isolation,
    assertOwner: checkOwner, assertEmbeddedWriterQuiesced: () => ports.assertEmbeddedWriterQuiesced(),
  });
  let closing = false;
  const pending = new Set<Promise<unknown>>();
  const settledForks = ports.settledForks ?? new Map<string, SettledFork>();
  const settled: HistoryWriteVerifier = {
    async terminated(op) {
      const fork = settledForks.get(op.execution);
      return fork?.owner === owner && fork.child === op.baseline;
    },
    async consistent(op) {
      const fork = settledForks.get(op.execution);
      if (fork?.owner !== owner || fork.child !== op.baseline) return false;
      checkOwner();
      const [row] = await snapshot.client.drizzle.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, op.baseline)).limit(1);
      checkOwner();
      return !!row || !fork.commitUnknown;
    },
  };
  const reconcileSettledForks = async () => {
    for (const [execution, fork] of settledForks) {
      if (fork.owner !== owner) continue;
      if (!ports.isolation.hasExecution(execution) || await ports.isolation.reconcile(execution, settled).catch(() => false))
        settledForks.delete(execution);
    }
  };

  type Commands = ReturnType<typeof createSessionHistoryCommands>;
  type Request = Parameters<Commands['compact']>[2];
  const elsewhere = (): never => throwIpcError('UNSUPPORTED_CAPABILITY', 'Native history is on another execution host');
  const run = async <T>(call: Call, id: string, compact: boolean,
    action: (commands: Commands, request: Request, remote: boolean) => Promise<T>) => {
    requireString(id, 'sessionId');
    const { callerDocument, assertCallerAuthorized, signal } = call;
    if (!callerDocument || !assertCallerAuthorized) throwIpcError('PERMISSION_DENIED', 'An authorized document is required');
    const authorize = () => {
      checkOwner();
      signal.throwIfAborted();
      if (call.owner.dataOwnerId !== owner || call.owner.ownerGeneration !== generation || callerDocument !== call.callerDocument)
        throwIpcError('PERMISSION_DENIED', 'The document or account changed');
      assertCallerAuthorized();
    };
    authorize();
    const task = ports.captureTaskAuthority(call, id);
    const reply = () => { authorize(); task(); };
    const held = ports.profileHoldGeneration();
    const runtime = ports.runtime();
    const { executor, branches, pendingHandoff } = runtime;
    const live = runtime.getSession(id);
    const turn = live?.getTurnGeneration();
    const binding = executor.sessionBinding(id);
    const history = compact ? executor.autoResumeHistory(id) : undefined;
    const budget = compact ? undefined : budgetGuard(path.join(directory, 'session-context-budget-prefs.json'), id);
    let managingRuntime = false;
    const write = () => {
      reply();
      ports.assertWritable();
      ports.assertEmbeddedWriterQuiesced();
      if (closing || ports.profileHoldGeneration() !== held || ports.runtime() !== runtime
        || executor !== runtime.executor || branches !== runtime.branches || pendingHandoff !== runtime.pendingHandoff)
        unavailable('The original history writer changed');
      if (!managingRuntime && (runtime.getSession(id) !== live || executor.sessionBinding(id) !== binding
        || live?.getTurnGeneration() !== turn)) unavailable('The original session changed');
      budget?.();
    };
    write();
    const idle = () => {
      write();
      if (executor.isRunning(id) || executor.isSettling(id) || executor.isRecovering(id)
        || executor.pendingExclusiveSettlement(id) || runtime.hasPending(id) || runtime.getSession(id)?.isTurnRunning()
        || runtime.getSession(id)?.hasStartedClosing() || history?.hasFailedWrites()) unavailable('The previous turn has not settled');
    };
    const drain = async () => {
      idle();
      await history?.drain();
      idle();
    };
    const enqueue = <R>(key: string, work: () => Promise<R>) =>
      withSendToSessionLock(key, async () => { write(); return work(); }, undefined, signal);
    const commands = createSessionHistoryCommands({
      profile, ownerDatabase: () => db, receipts, branches, enqueue, drain,
      pendingHandoff: {
        readGeneration: key => pendingHandoff.readGeneration(key),
        set: (...args) => { reply(); return pendingHandoff.set(...args); },
      },
      publish(event) { reply(); ports.publish(event); },
      runtime() {
        return {
          session: () => runtime.getSession(id), binding: () => executor.sessionBinding(id),
          hasPending: () => runtime.hasPending(id), log: ports.log,
          beforeMutation: drain, beforeDispatch: async () => idle(),
          async restore(observer) {
            const [row] = await snapshot.client.drizzle.select().from(sessions).where(eq(sessions.id, id)).limit(1);
            idle();
            if (!row || row.agentKind !== 'acp' || row.status !== 'active' || row.remoteHostId || row.agentDeviceId)
              unavailable('The local plugin session changed');
            const observe: typeof observer = {
              ...observer, onCreated(session) { managingRuntime = true; observer.onCreated(session); },
            };
            return Reflect.apply(executor.restoreSession, executor, [id, storedSessionOptions(row), write, observe]);
          },
          async close(session) {
            reply();
            if (ports.runtime() !== runtime || runtime.getSession(id) !== session) return 'deferred';
            managingRuntime = true;
            return await executor.closeRuntime(id, session) === 'closed' ? 'closed' : 'deferred';
          },
        };
      },
      forkExecution(command) {
        let completed: { execution: string; child: string; resource: string } | undefined;
        return {
          caller: NATIVE_WINDOW_RECEIPT_CALLER, db: snapshot.client, assertWrite: write, assertReply: reply,
          enqueue: work => enqueue(id, work),
          bindExecution(child, execution) {
            const resource = physicalHistoryDirectory(ports.historyDirectory(id));
            return {
              target: { resources: [resource], executor: execution, baseline: child },
              admitTarget: (target, targetChild) => ports.admitTarget(target, targetChild, write),
              async fork(source, message, options) {
                let returned = false;
                let commitUnknown = false;
                try {
                  const result = await branches.forkSessionAtMessage(source, message, {
                    ...options, beforeEffect() {
                      if (physicalHistoryDirectory(ports.historyDirectory(id)) !== resource) unavailable('History directory changed');
                      options?.beforeEffect?.();
                    },
                    async onOutcome(outcome, sdkSessionId) {
                      returned = true;
                      await options?.onOutcome?.(outcome, sdkSessionId);
                    },
                  });
                  if (result.id === child) completed = { execution, child, resource };
                  return result;
                } catch (error) {
                  commitUnknown = isDbTransportOutcomeUnknown(error);
                  throw error;
                } finally {
                  if (returned) settledForks.set(execution, { owner, child, commitUnknown });
                }
              },
            };
          },
          verify: {
            async terminated(op) { return completed?.execution === op.execution || settled.terminated(op); },
            async consistent(op) {
              if (completed?.execution !== op.execution) return settled.consistent(op);
              if (completed.child !== op.baseline || completed.resource !== physicalHistoryDirectory(ports.historyDirectory(id)))
                return false;
              return !!await readForkRequestSession(snapshot.client, command, completed.child, checkOwner);
            },
          },
        };
      },
    });
    const operation = enqueue(id, async () => {
      try {
        let remote = false;
        if (!compact) {
          const [source] = await snapshot.client.drizzle.select({ agentDeviceId: sessions.agentDeviceId, remoteHostId: sessions.remoteHostId })
            .from(sessions).where(eq(sessions.id, id)).limit(1);
          write();
          remote = !!(source?.agentDeviceId || source?.remoteHostId);
        }
        const result = await action(commands, { lease, assertOwner: checkOwner, assertReply: reply, assertHistoryWriter: write }, remote);
        reply();
        return result;
      } catch (error) {
        reply();
        if (isDbTransportOutcomeUnknown(error)) throwIpcError('RESULT_UNKNOWN', 'History commit could not be confirmed');
        throw error;
      }
    });
    pending.add(operation);
    try { return await operation; } finally { pending.delete(operation); }
  };

  return {
    async close() {
      closing = true;
      await Promise.allSettled([...pending]);
      await receipts.close();
    },
    [MAKER_INVOKE.FORK](call: Call, input: ForkRequest) {
      const command = structuredClone(input);
      return run(call, command.sourceSessionId, false, async (commands, request, remote) => {
        if (command.version !== 1 || !['create', 'status'].includes(command.action))
          throwIpcError('INVALID_PARAMS', 'Invalid fork request');
        requireString(command.requestId, 'requestId');
        requireString(command.messageClientId, 'messageClientId');
        if (remote && command.action === 'create') {
          const known = await commands.fork({ ...command, action: 'status' }, request);
          if (known.state === 'not-sent' || known.state === 'failed') elsewhere();
          if (known.state === 'unknown') throwIpcError('RESULT_UNKNOWN', 'Fork outcome is unknown');
          return known;
        }
        if (command.action === 'create') await reconcileSettledForks();
        const receipt = await commands.fork(command, request);
        if (receipt.state === 'unknown' && command.action === 'create') throwIpcError('RESULT_UNKNOWN', 'Fork outcome is unknown');
        return receipt;
      });
    },
    [MAKER_INVOKE.SIDE_CHAT](call: Call, parent: string, child?: string) {
      return run(call, parent, false, (commands, request, remote) => {
        if (remote) elsewhere();
        if (child !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(child))
          throwIpcError('INVALID_PARAMS', 'Invalid side chat ID');
        return commands.sideChat(parent, child, request);
      });
    },
    [MAKER_INVOKE.FORK_STRIP_ENCRYPTED]: (call: Call, id: string) =>
      run(call, id, false, (commands, request, remote) => remote ? elsewhere() : commands.forkStripEncrypted(id, request)),
    [MAKER_INVOKE.COMPACT_SESSION]: (call: Call, id: string, instructions?: string) =>
      run(call, id, true, (commands, request) => commands.compact(id, instructions, request)),
  };
}
