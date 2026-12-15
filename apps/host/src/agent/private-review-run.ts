import { randomUUID } from 'node:crypto';
import type { Session } from '@cindy/maker-core';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createReviewStartHandler, type PreparedReviewRun, type ReviewStartHandlerDeps } from '../../../desktop/src/main/maker-ipc/reviewStartHandler.js';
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
  sendReviewer?(session: Session, message: Parameters<Session['send']>[0], options: NonNullable<Parameters<Session['send']>[1]>, check: () => void): ReturnType<Session['send']>;
  changed?(id: string): void;
  readResult(id: string): Promise<string>;
  drain(): Promise<void>;
  warn(message: string, fields: Record<string, unknown>): void;
}

export interface PrivateReviewAction {
  deliver?(input: Parameters<NonNullable<ReviewStartHandlerDeps['forwardResultToSource']>>[0], assertCurrent: () => void): Promise<'unknown' | 'delivered' | 'not-sent'>;
  releaseGrant?(): void;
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
  stop(child: string): void;
  inactive(): boolean;
  close(): void;
}
const runsByDatabase = new WeakMap<object, Map<string, LocalReviewRun>>();
const runKey = (r: ReviewStartReceipt) => JSON.stringify([r.sourceSessionId, r.operationId, r.originalToken]);

export function notePrivateReviewerStop(childId: string) {
  const db = getCurrentDbClientSnapshot();
  if (db) for (const run of runsByDatabase.get(db)?.values() ?? []) run.stop(childId);
}

function isTerminalPhase(phase: string) {
  return ['completed', 'failed', 'interrupted'].includes(phase);
}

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
  return { snapshot, assertCurrent, tx, ownerScope: snapshot.userId, runs };
}

export function createPrivateReviewRun(ports: PrivateReviewPorts, action: PrivateReviewAction, signal?: AbortSignal) {
  const { childId, operationId, sourceSessionId } = action;
  const captured = capture(ports, action.owner);
  const key = { operationId, sourceSessionId, ownerScope: captured.ownerScope };
  const maker = ports.runtime.getAgentGraph()?.maker;
  let receipt: ReviewStartReceipt | null = null;
  let runtime: Session | undefined;
  let interrupted = false;
  let closing = false;
  let accepted = false;
  let mayDeliver = false;
  let unresolved = false;
  let grantReleased = false;
  const releaseGrant = () => {
    if (grantReleased) return;
    grantReleased = true;
    action.releaseGrant?.();
  };
  const canSettle = () => {
    if (unresolved) return false;
    try { captured.assertCurrent(); action.assertSource(); return true; } catch { return false; }
  };
  const sameOwnerScope = () => captured.snapshot === getCurrentDbClientSnapshot() &&
    matchesHostIpcOwnerStamp(action.owner, ports.admission.readOwnerStamp());
  const settleTx = () => {
    const fresh = capture(ports, action.owner);
    if (fresh.snapshot !== captured.snapshot) throw new Error('Review database replaced');
    return fresh.tx;
  };
  const sameRuntime = () => !!maker && maker === ports.runtime.getAgentGraph()?.maker &&
    (!runtime || (ports.currentSession(childId) === runtime && !runtime.hasStartedClosing()));
  const close = () => {
    if (!receipt) return;
    interrupted = true;
    releaseGrant();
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
  const remember = (current: ReviewStartReceipt) => {
    receipt = current;
    if (!current.holderToken) captured.runs.delete(runKey(current));
  };
  const readOriginal = async (original: ReviewStartReceipt) => {
    const current = await settleTx()({ ...key, action: 'read' });
    if (!current || current.originalToken !== original.originalToken) {
      captured.runs.delete(runKey(original));
      return null;
    }
    remember(current);
    return current;
  };
  const step = async (command: ReviewRunStep) => {
    const original = receipt;
    if (!original) throw new Error('Review reservation unavailable');
    if (command.step === 'finish' && command.failureCode === 'interrupted' && !command.result)
      command = { step: 'interrupt', completedAt: command.completedAt };
    const cleanup = command.step === 'release' || command.step === 'interrupt';
    if (cleanup && (unresolved || !sameOwnerScope())) { close(); return; }
    if (command.step === 'finish' && unresolved) throw new Error('Review child unresolved');
    const write = cleanup ? settleTx() : tx;
    const next = await write({ ...key, action: 'transition', token: original.originalToken, revision: original.revision, command });
    if (next) {
      if (command.step === 'finish') mayDeliver = !!command.needsDelivery && next.phase === 'completed';
      remember(next);
      if (isTerminalPhase(next.phase) && !mayDeliver) releaseGrant();
      ports.changed?.(sourceSessionId);
    } else {
      if (!cleanup && command.step !== 'finish') throw new Error('Review receipt changed');
      const current = await readOriginal(original);
      if (!current) {
        if (command.step === 'finish' && command.status === 'completed') throw new Error('Review receipt changed');
        return;
      }
      if (!isTerminalPhase(current.phase)) throw new Error('Review terminal transition rejected');
      if (!mayDeliver) releaseGrant();
      if (command.step === 'release' && current.holderToken) throw new Error('Review lease still held');
    }
    if (command.step === 'finish' && command.status === 'completed' && receipt?.phase !== 'completed')
      throw new Error('Review did not complete');
  };
  const control = createReviewStartHandler({
    onTerminalWriteError: close, assertCaller: check, captureSourceAccessGuard: () => async () => check(), waitUntilReady: async () => check(),
    createRunId: () => operationId, createReviewerSessionId: () => childId, owner: ports.processOwner, now: Date.now,
    prepareRun: action.prepare, warn: ports.warn, drainPersistQueue: ports.drain, readReviewerResult: ports.readResult,
    async acquireSourceLease({ owner, createdAt }) {
      receipt = await tx({ ...key, action: 'reserveNew', owner, createdAt, childId, messageId: randomUUID() });
      if (receipt) captured.runs.set(runKey(receipt), {
        stop(id) { if (id === childId && sameRuntime()) control.noteReviewerStopRequested(id); },
        close, get revision() { return receipt?.revision ?? -1; },
        inactive: () => !unresolved && (interrupted || !canSettle() || !sameRuntime()),
      });
      return receipt !== null;
    },
    async releaseSourceLease() {
      if (!mayDeliver) releaseGrant();
      if (!receipt) return;
      if (unresolved || !sameOwnerScope()) { close(); return; }
      if (receipt.phase === 'reserved') {
        const original = receipt;
        const abandoned = await settleTx()({ ...key, action: 'abandonReservation', revision: original.revision, token: original.originalToken });
        if (abandoned) remember(abandoned);
        else if ((await readOriginal(original))?.holderToken) throw new Error('Review lease still held');
      } else if (receipt.holderToken) await step({ step: 'release' });
    },
    async createSourceCard({ meta, sourceAgentKind }) {
      if (!receipt) throw new Error('Review reservation unavailable');
      receipt = await tx({ ...key, action: 'createCard', token: receipt.originalToken, revision: receipt.revision,
        messageId: randomUUID(), targetKind: meta.targetKind, workspace: meta.workspace, agentKind: sourceAgentKind });
      if (!receipt) throw new Error('Review reservation changed');
      ports.changed?.(sourceSessionId);
    },
    async startReviewer(opts) {
      if (!opts.workingDir) throw new Error('Missing approved review directory');
      const readPaths = [...(opts.reviewReadPaths ?? [])];
      const privatePorts: HostRuntimeSessionCreatePorts = { ...ports.runtime, serverDeps: {
        createSession: (body, guard) => createUserSession({ ...body, agentKind: body.agentKind === 'claude-code' ? 'cc' : body.agentKind }, { review: { parentId: sourceSessionId, operationId, token: receipt!.originalToken },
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
      ports.changed?.(childId);
      const child = runtime;
      return ports.sendReviewer ? { onEvent: child.onEvent.bind(child), onStatusChange: child.onStatusChange.bind(child),
        send: (message, options) => ports.sendReviewer!(child, message, options, check) } : child;
    },
    markReviewerStarted: async () => check(), broadcastReviewerCreated: check,
    publishReviewerLink: async () => step({ step: 'link' }),
    async persistReviewerPrompt({ prompt }) {
      await step({ step: 'accept', prompt, basis: structuredClone(action.basis) });
      accepted = true;
      await step({ step: 'dispatch' });
      check();
    },
    async updateSourceCard({ result, meta, needsDelivery }) {
      if (meta.status === 'running') throw new Error('Expected terminal review');
      await step({ step: 'finish', result, needsDelivery: !!action.deliver && needsDelivery, status: meta.status, failureCode: meta.failureCode,
        error: meta.error, completedAt: meta.completedAt ?? Date.now() });
    },
    async forwardResultToSource(input) {
      let delivered = false;
      try {
        const original = receipt;
        if (!mayDeliver || !action.deliver || original?.phase !== 'completed' || original.childId !== childId || original.holderToken) return;
        mayDeliver = false;
        check();
        const result = await action.deliver(input, check);
        delivered = result === 'delivered';
        if (result === 'unknown') return;
        if (await tx({ ...key, action: 'transition', token: original.originalToken, revision: original.revision,
          command: { step: 'delivery', result } })) ports.changed?.(sourceSessionId);
      } finally {
        if (delivered) grantReleased = true;
        else releaseGrant();
      }
    },
    async closeReviewer() { close(); releaseGrant(); },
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
  const terminal = isTerminalPhase(row.phase);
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
