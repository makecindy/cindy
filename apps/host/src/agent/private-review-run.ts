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

interface LocalReviewRun {
  readonly revision: number;
  inactive(): boolean;
  close(): void;
}
const runsByDatabase = new WeakMap<object, Map<string, LocalReviewRun>>();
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
  const runs = runsByDatabase.get(snapshot) ?? new Map<string, LocalReviewRun>();
  runsByDatabase.set(snapshot, runs);
  return { assertCurrent, tx, ownerScope: snapshot.userId, runs };
}

export function createPrivateReviewRun(ports: PrivateReviewPorts, action: PrivateReviewAction, signal?: AbortSignal) {
  const { childId, operationId, sourceSessionId } = action;
  const basis = structuredClone(action.basis);
  const captured = capture(ports, action.owner);
  const key = { operationId, sourceSessionId, ownerScope: captured.ownerScope };
  const maker = ports.runtime.getAgentGraph()?.maker;
  let receipt: ReviewStartReceipt | null = null;
  let runtime: Session | undefined;
  let interrupted = false;
  let closing = false;
  let accepted = false;
  let unresolved = false;
  const canSettle = () => {
    if (unresolved) return false;
    try { captured.assertCurrent(); action.assertSource(); return true; } catch { return false; }
  };
  const sameRuntime = () => !!maker && maker === ports.runtime.getAgentGraph()?.maker &&
    (!runtime || (ports.currentSession(childId) === runtime && !runtime.hasStartedClosing()));
  const close = () => {
    if (!receipt) return;
    interrupted = true;
    if (closing || !runtime) return;
    closing = true;
    const original = runtime;
    void Promise.resolve().then(() => maker?.closeSessionIfCurrent?.(original, 'runtime-refresh')).catch(error =>
      ports.warn('reviewer runtime cleanup failed', { childId, error: error instanceof Error ? error.message : String(error) }));
  };
  const check = () => {
    captured.assertCurrent();
    action.assertSource();
    if (!accepted) signal?.throwIfAborted();
    if (interrupted || !sameRuntime()) throw new Error('Review runtime replaced');
  };
  const tx = (args: ReviewStartTransaction) => { check(); return captured.tx(args, check); };
  const step = async (command: ReviewRunStep) => {
    if (!receipt) throw new Error('Review reservation unavailable');
    const terminal = command.step === 'finish' || command.step === 'release';
    if (terminal && !canSettle()) return;
    if (command.step === 'finish' && (interrupted || !sameRuntime() || command.failureCode === 'interrupted'))
      command = { step: 'interrupt', completedAt: command.completedAt };
    const mutation = { ...key, action: 'transition' as const, token: receipt.originalToken, revision: receipt.revision, command };
    const write = command.step === 'release' || command.step === 'interrupt' ? captured.tx : tx;
    const next = await write(mutation);
    if (!next && terminal) return;
    if (!next) throw new Error('Review receipt changed');
    receipt = next;
    if (!receipt.holderToken) captured.runs.delete(runKey(receipt));
  };
  const control = createReviewStartHandler({
    onTerminalWriteError: close, assertCaller: check, captureSourceAccessGuard: () => async () => check(), waitUntilReady: async () => check(),
    createRunId: () => operationId, createReviewerSessionId: () => childId, owner: ports.processOwner, now: Date.now,
    prepareRun: action.prepare, warn: ports.warn, drainPersistQueue: ports.drain, readReviewerResult: ports.readResult,
    async acquireSourceLease({ owner, createdAt }) {
      receipt = await tx({ ...key, action: 'reserveNew', owner, createdAt, childId, messageId: randomUUID() });
      if (receipt) captured.runs.set(runKey(receipt), {
        close, get revision() { return receipt?.revision ?? -1; },
        inactive: () => !unresolved && (interrupted || !canSettle() || !sameRuntime()),
      });
      return receipt !== null;
    },
    async releaseSourceLease() {
      if (!receipt || !canSettle()) return;
      if (receipt.phase === 'reserved') {
        if (await captured.tx({ ...key, action: 'abandonReservation', revision: receipt.revision, token: receipt.originalToken })) captured.runs.delete(runKey(receipt));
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
      try { check(); } catch (error) { close(); throw error; }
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
    async closeReviewer() { close(); },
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
  const { tx, assertCurrent, ownerScope, runs } = capture(ports, owner);
  const key = { ownerScope, sourceSessionId, operationId };
  let row = await tx({ ...key, action: 'read' });
  const original = row?.ownerJson && readReviewRunOwner(JSON.parse(row.ownerJson));
  if (!row || !original) return row;
  const id = runKey(row);
  const terminal = ['completed', 'failed', 'interrupted'].includes(row.phase);
  const own = original.processId === ports.processOwner.processId && original.instanceId === ports.processOwner.instanceId;
  const evidence = own ? runs.get(id) : undefined;
  if (own && (!evidence || (!terminal && evidence.revision !== row.revision))) return row;
  const started = own && ['linked', 'accepted', 'dispatch-intent'].includes(row.phase);
  if (!evidence?.inactive() && !started && !(own && terminal)) {
    if (original.processId === ports.processOwner.processId && !ports.isRetiredAndDrained?.(original.instanceId)) return row;
    if (await reviewRunOwnerStatus(original, ports.processOwner) !== 'ended') return row;
  }
  assertCurrent();
  if (!terminal) {
    const childId = row.childId;
    const command: ReviewRunStep = own
      ? { step: 'interrupt', completedAt: Date.now() }
      : { step: 'recover', completedAt: Date.now() };
    row = await tx({ ...key, action: 'transition', revision: row.revision, token: row.originalToken, command }, () => {
      assertCurrent();
      if (command.step === 'interrupt') command.inactiveChildOnly = !evidence?.inactive() && !!ports.currentSession(childId);
    });
    if (!row) return tx({ ...key, action: 'read' });
    evidence?.close();
  }
  if (!row.holderToken) { runs.delete(id); return row; }
  const released = await tx({ ...key, action: 'transition', revision: row.revision, token: row.originalToken, command: { step: 'release' } });
  if (released) runs.delete(id);
  return released;
}
