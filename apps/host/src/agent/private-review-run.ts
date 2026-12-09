import { randomUUID } from 'node:crypto';
import type { Session } from '@cindy/maker-core';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createReviewStartHandler, type PreparedReviewRun } from '../../../desktop/src/main/maker-ipc/reviewStartHandler.js';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createUserSession } from '../../../desktop/src/main/localDb/ipc/createUserSession.js';
import type { ReviewStartReceipt, ReviewStartTransaction } from '../../../desktop/src/main/localDb/worker/opHandlers/reviewStartReceiptTx.js';
import type { ReviewRunStep } from '../../../desktop/src/main/localDb/worker/opHandlers/reviewRunTransition.js';
import { readReviewRunOwner, type ReviewRunOwner } from '../../../desktop/src/shared/reviewRun.js';
import { reviewRunOwnerStatus } from '../../../desktop/src/main/reviewer/reviewRunRecovery.js';
import { captureHostTaskWriteAdmission } from './provisional-session-commit.js';
import { createHostSessionUnderLock, HostSessionCreationFailure, type HostRuntimeSessionCreatePorts } from './create-runtime-session.js';

export interface PrivateReviewPorts {
  admission: Parameters<typeof captureHostTaskWriteAdmission>[0];
  runtime: HostRuntimeSessionCreatePorts;
  userDataDir: string;
  processOwner: ReviewRunOwner;
  isRetiredAndDrained?(instanceId: string): boolean;
  currentSession(id: string): Session | undefined;
  readResult(id: string): Promise<string>;
  drain(): Promise<void>;
  warn(message: string, fields: Record<string, unknown>): void;
}

export interface PrivateReviewAction {
  sourceSessionId: string;
  operationId: string;
  childId: string;
  owner: HostIpcOwnerStamp;
  assertSource(): void;
  prepare(): Promise<PreparedReviewRun>;
  basis: { version: 1; [field: string]: unknown };
}

type Finish = Extract<ReviewRunStep, { step: 'finish' }>;
interface DrainedRun {
  revision: number;
  closed: Promise<boolean>;
  result(): Finish | undefined;
}
const drainedByDatabase = new WeakMap<object, Map<string, DrainedRun>>();
const runKey = (r: ReviewStartReceipt) => JSON.stringify([r.sourceSessionId, r.operationId, r.originalToken]);

function capture(ports: PrivateReviewPorts, owner: HostIpcOwnerStamp) {
  const snapshot = getCurrentDbClientSnapshot();
  if (!snapshot || snapshot.userId !== owner.dataOwnerId) throw new Error('Review database unavailable');
  const check = captureHostTaskWriteAdmission(ports.admission, { owner: { ...owner } });
  const assertCurrent = () => {
    check();
    if (snapshot !== getCurrentDbClientSnapshot()) throw new Error('Review database replaced');
  };
  const tx = (args: ReviewStartTransaction, guard = assertCurrent) =>
    snapshot.client.tx<ReviewStartReceipt | null>('reviewStart.receipt', args, undefined, guard);
  const drained = drainedByDatabase.get(snapshot) ?? new Map<string, DrainedRun>();
  drainedByDatabase.set(snapshot, drained);
  return { assertCurrent, tx, ownerScope: snapshot.userId, drained };
}

export function createPrivateReviewRun(ports: PrivateReviewPorts, action: PrivateReviewAction, signal?: AbortSignal) {
  const { childId, operationId, sourceSessionId } = action;
  const basis = structuredClone(action.basis);
  const captured = capture(ports, action.owner);
  const key = { operationId, sourceSessionId, ownerScope: captured.ownerScope };
  const maker = ports.runtime.getAgentGraph()?.maker;
  let receipt: ReviewStartReceipt | null = null;
  let runtime: Session | undefined;
  const ownerGeneration = action.owner.ownerGeneration;
  let closing: Promise<boolean> | undefined;
  let closedByRun = false;
  let displaced = false;
  let finish: Finish | undefined;
  let accepted = false;
  let unresolved = false;
  const canSettle = () => {
    if (unresolved) return false;
    try { captured.assertCurrent(); action.assertSource(); return true; } catch { return false; }
  };
  const sameRuntime = () => {
    const current = ports.currentSession(childId);
    if (maker !== ports.runtime.getAgentGraph()?.maker || (runtime && current !== runtime && !(closedByRun && !current))) displaced = true;
    return !!maker && !displaced;
  };
  const check = () => {
    captured.assertCurrent();
    action.assertSource();
    if (!accepted) signal?.throwIfAborted();
    if (!sameRuntime()) throw new Error('Review runtime replaced');
  };
  const tx = (args: ReviewStartTransaction) => { check(); return captured.tx(args, check); };
  const step = async (command: ReviewRunStep) => {
    if (!receipt) throw new Error('Review reservation unavailable');
    const terminal = command.step === 'finish' || command.step === 'release';
    if (command.step === 'finish') {
      if (closing) await closing;
      finish = command;
    }
    if (terminal && !canSettle()) return;
    if (command.step === 'finish' && (command.status === 'completed' || command.result) && !sameRuntime())
      command = { ...command, status: 'failed', result: '', failureCode: 'reviewer-closed' };
    const mutation = { ...key, action: 'transition' as const, token: receipt.originalToken, revision: receipt.revision, command };
    const next = command.step === 'finish' && (command.status === 'completed' || command.result) ? await tx(mutation) : await (terminal ? captured.tx : tx)(mutation);
    if (!next && terminal) return;
    if (!next) throw new Error('Review receipt changed');
    receipt = next;
    if (!receipt.holderToken) captured.drained.delete(runKey(receipt));
  };
  const control = createReviewStartHandler({
    assertCaller: check, captureSourceAccessGuard: () => async () => check(), waitUntilReady: async () => check(),
    createRunId: () => operationId, createReviewerSessionId: () => childId, owner: ports.processOwner, now: Date.now,
    prepareRun: action.prepare, warn: ports.warn, drainPersistQueue: ports.drain, readReviewerResult: ports.readResult,
    async acquireSourceLease({ owner, createdAt }) {
      receipt = await tx({ ...key, action: 'reserveNew', owner, createdAt, childId, messageId: randomUUID() });
      return receipt !== null;
    },
    async releaseSourceLease() {
      if (!receipt || !canSettle()) return;
      if (receipt.phase === 'reserved') {
        if (await captured.tx({ ...key, action: 'abandonReservation', revision: receipt.revision, token: receipt.originalToken })) captured.drained.delete(runKey(receipt));
      } else if (receipt.holderToken) await step({ step: 'release' });
    },
    async createSourceCard({ meta, sourceAgentKind }) {
      if (!receipt) throw new Error('Review reservation unavailable');
      receipt = await tx({ ...key, action: 'createCard', token: receipt.originalToken, revision: receipt.revision,
        messageId: randomUUID(), targetKind: meta.targetKind, workspace: meta.workspace, agentKind: sourceAgentKind });
      if (!receipt) throw new Error('Review reservation changed');
    },
    async startReviewer(opts) {
      if (!opts.workingDir) throw new Error('Missing approved review directory');
      const readPaths = [...(opts.reviewReadPaths ?? [])];
      const privatePorts: HostRuntimeSessionCreatePorts = { ...ports.runtime, serverDeps: {
        createSession: (body, guard) => createUserSession(body, { review: { parentId: sourceSessionId, operationId, token: receipt!.originalToken },
          senderId: 0, userDataDir: ports.userDataDir, ignoreLocalDraftDefaults: true, assertCurrent: guard?.assertCurrent,
          assertBeforeInsert: guard?.beforeInsert, didInsert: guard?.didInsert, notifyPluginSessionCreated() {} }),
      } };
      const create = () => {
        if (ports.currentSession(childId)) throw new Error('Reviewer runtime already exists');
        return createHostSessionUnderLock(privatePorts, {
          agentKind: opts.agentKind, model: opts.model, workingDir: opts.workingDir, workspaceKind: opts.workspaceKind,
          title: opts.title, fastMode: opts.fastMode, extraDirs: opts.extraDirs, effort: opts.effort, providerId: opts.providerId,
        }, childId, { assertCurrent: check, signal }, { parentId: sourceSessionId, readPaths });
      };
      const result = await withSendToSessionLock(childId, create, undefined, signal).catch(async error => {
        if (error instanceof HostSessionCreationFailure && error.row === 'unknown') {
          unresolved = true;
          check();
          const stored = await ports.runtime.readStoredSession(childId);
          check();
          unresolved = !!stored && (stored.source !== 'review' || stored.status !== 'active' || stored.parentSessionId !== sourceSessionId);
        }
        throw error;
      });
      if (result.row !== 'inserted' || !result.createdRuntime || result.createdRuntime !== result.runtime)
        throw new Error('Reviewer creation is not owned by this run');
      runtime = result.createdRuntime;
      try { check(); } catch (error) {
        await maker?.closeSessionIfCurrent?.(runtime, 'runtime-refresh');
        throw error;
      }
      return runtime;
    },
    markReviewerStarted: async () => check(), broadcastReviewerCreated: check,
    publishReviewerLink: async () => step({ step: 'link' }),
    async persistReviewerPrompt({ prompt }) {
      await step({ step: 'accept', prompt, basis });
      accepted = true;
      await step({ step: 'dispatch' });
      check();
    },
    async updateSourceCard({ result, meta }) {
      if (meta.status === 'running') throw new Error('Expected terminal review');
      await step({ step: 'finish', result, status: meta.status, failureCode: meta.failureCode,
        error: meta.error, completedAt: meta.completedAt ?? Date.now() });
    },
    async closeReviewer() {
      const owned = sameRuntime();
      closing = (async () => {
        if (!runtime) return !ports.currentSession(childId);
        const closed = await maker?.closeSessionIfCurrent?.(runtime, 'runtime-refresh') === 'closed';
        closedByRun = owned && closed;
        return closed || runtime.getStatus() === 'closed';
      })();
      if (receipt?.holderToken && !unresolved) captured.drained.set(runKey(receipt), {
        revision: receipt.revision, closed: closing, result() {
          try { action.assertSource(); } catch { return; }
          if (sameRuntime() && ownerGeneration === ports.admission.readOwnerStamp().ownerGeneration) return finish;
        },
      });
      await closing;
    },
  }, id => 'host-review-card:' + id);
  return { noteReviewerStopRequested: control.noteReviewerStopRequested, async start() {
    const observe = () => tx({ ...key, action: 'read' });
    const original = await observe();
    if (original) {
      if (original.childId !== childId) throw new Error('Review child binding changed');
      return original;
    }
    try {
      await control.start(undefined, { sourceSessionId });
    } catch (error) {
      if (!receipt) {
        const concurrent = await observe();
        if (concurrent?.childId === childId) return concurrent;
      }
      throw error;
    }
    return captured.tx({ ...key, action: 'read' });
  } };
}

export async function reconcilePrivateReview(ports: PrivateReviewPorts, owner: HostIpcOwnerStamp,
  sourceSessionId: string, operationId: string) {
  const { tx, assertCurrent, ownerScope, drained } = capture(ports, owner);
  const key = { ownerScope, sourceSessionId, operationId };
  let row = await tx({ ...key, action: 'read' });
  const original = row?.ownerJson && readReviewRunOwner(JSON.parse(row.ownerJson));
  if (!row || !original) return row;
  const id = runKey(row);
  const terminal = ['completed', 'failed', 'interrupted'].includes(row.phase);
  const local = original.processId === ports.processOwner.processId && original.instanceId === ports.processOwner.instanceId ? drained.get(id) : undefined;
  if (local) {
    if (!await local.closed || (!terminal && local.revision !== row.revision)) return row;
  } else {
    if (original.processId === ports.processOwner.processId && !ports.isRetiredAndDrained?.(original.instanceId)) return row;
    if (await reviewRunOwnerStatus(original, ports.processOwner) !== 'ended') return row;
  }
  assertCurrent();
  if (!terminal) {
    const result = local?.result();
    const command: ReviewRunStep = result ?? (local
      ? { step: 'finish', status: 'failed', result: '', failureCode: 'interrupted', completedAt: Date.now() }
      : { step: 'recover', completedAt: Date.now() });
    row = await tx({ ...key, action: 'transition', revision: row.revision, token: row.originalToken, command }, () => {
      assertCurrent();
      if (result && local?.result() !== result) throw new Error('Review result no longer current');
    });
  }
  if (!row?.holderToken) return row;
  const released = await tx({ ...key, action: 'transition', revision: row.revision, token: row.originalToken, command: { step: 'release' } });
  if (released) drained.delete(id);
  return released;
}
