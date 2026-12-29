import { createIpcError, isIpcError } from '../../shared/ipc-errors.js';
import { randomUUID } from 'node:crypto';
import { getLiveReviewOwner } from './reviewOwnerLiveness.js';
import { lstat } from 'node:fs/promises';
import { selectReviewWorkspace } from './reviewWorkspaceSelection.js';
import type { IpcMainInvokeEvent } from 'electron';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { artifactDigest, requireArtifact, type ReviewArtifactScope } from '@cindy/maker-shared/review-artifact-transfer';
import { readStartReviewRequest } from '../maker-ipc/reviewStartHandler.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { authorizeReviewExplicitArtifacts, reviewArtifactPathIdentityMatches, type ReviewArtifactConfirmationItem, type ResolvedReviewArtifactPath } from './reviewArtifactAuthorization.js';
import { confirmReviewArtifacts } from './confirmReviewArtifacts.js';
import { createReviewTransferGrants } from './reviewTransferGrant.js';
import { reviewTransferDirectory, sendConfirmedReviewArtifacts, verifyReviewTransferDirectory } from './sendReviewArtifacts.js';

type Document = { id: string; signal: AbortSignal };
type Call = (request: Record<string, unknown>) => Promise<unknown>;
type Action = {
  source: string; doc: Document; current(): boolean; check(): void; description: Promise<{ databaseId: string; workingDir: string; sourceStamp: string | null }>;
  digest?: string; result?: Promise<unknown>; observe?: () => Promise<unknown>;
  ownerId: string; generation: number; uncertain?: boolean; admitting?: boolean;
  operation?: string; child?: string; manifest?: string; handoffPending?: boolean; consumed?: boolean; retired?: boolean;
  request?: (method: string, payload: unknown) => Promise<unknown>;
  consume?: (operation: string, child: string) => 'consumed' | 'unknown';
  retire?: () => void;
};
const actions = new Map<string, Action>();
const lastSequence = new WeakMap<AbortSignal, number>();

export function requestWindowReview(ticket: string, operation: string, child: string, method: string, payload: unknown) {
  const action = actions.get(ticket);
  requireArtifact(action?.request && !action.retired && action.operation === operation && action.child === child);
  action.check();
  return action.request(method, payload);
}

export function consumeWindowReview(ticket: string, operation: string, child: string) {
  const action = actions.get(ticket);
  if (!action) return 'never-granted';
  if (action.operation !== operation || action.child !== child) return 'unknown';
  if (!action.current() || action.retired) return action.consumed ? 'unknown' : 'never-granted';
  const result = action.consume?.(operation, child) ?? 'never-granted';
  if (result === 'consumed') {
    action.consumed = true;
    action.handoffPending = false;
  }
  return result;
}

export function releaseWindowReview(ticket: string, operation: string, child: string) {
  const action = actions.get(ticket);
  if (!action || action.operation !== operation || action.child !== child) return false;
  action.retired = true;
  action.handoffPending = false;
  action.retire?.();
  return true;
}

export async function windowReviewStart(event: IpcMainInvokeEvent, doc: Document, owner: () => HostIpcOwnerStamp | null,
  input: unknown, call: Call, peer: () => string | undefined) {
  assertTrustedAppRendererEvent(event);
  const stamp = { ...owner() };
  requireArtifact(stamp.dataOwnerId && typeof stamp.ownerGeneration === 'number' && input && typeof input === 'object');
  const raw = input as Record<string, unknown>;
  const { dataOwnerId: ownerId, ownerGeneration } = stamp;
  const originalPeer = peer();
  requireArtifact(originalPeer);
  const current = () => {
    if (doc.signal.aborted) return false;
    const now = owner();
    return peer() === originalPeer && now?.dataOwnerId === ownerId && now.ownerGeneration === ownerGeneration;
  };
  if (raw.capture === true) {
    requireArtifact(raw.dataOwnerId === ownerId && raw.generation === stamp.ownerGeneration &&
      typeof raw.sourceId === 'string' && raw.sourceId.length > 0 && raw.sourceId.length <= 512);
    requireArtifact(typeof raw.clientActionId === 'string' && /^[a-f0-9-]{36}$/.test(raw.clientActionId) &&
      typeof raw.sequence === 'number' && Number.isSafeInteger(raw.sequence));
    const ticket = doc.id + '/' + raw.clientActionId;
    const previous = actions.get(ticket);
    if (previous) {
      previous.check();
      requireArtifact(previous.doc.signal === doc.signal && previous.source === raw.sourceId);
      await previous.description;
      previous.check();
      return ticket;
    }
    requireArtifact(raw.sequence > (lastSequence.get(doc.signal) ?? 0));
    if (!lastSequence.has(doc.signal)) doc.signal.addEventListener('abort', () => {
      for (const [key, item] of actions) if (item.doc.signal === doc.signal) actions.delete(key);
    }, { once: true });
    lastSequence.set(doc.signal, raw.sequence);
    for (const [key, prior] of actions) {
      if ((prior.uncertain || prior.admitting) && prior.doc.signal === doc.signal && prior.source === raw.sourceId && prior.ownerId === ownerId && prior.generation === ownerGeneration && prior.current()) {
        prior.check();
        return key;
      }
    }
    const check = () => { doc.signal.throwIfAborted(); requireArtifact(current() && actions.has(ticket)); };
    if (actions.size >= 256) {
      const disposable = [...actions].find(([, candidate]) =>
        (!candidate.uncertain && !candidate.admitting && !candidate.handoffPending) || !candidate.current());
      requireArtifact(disposable);
      actions.delete(disposable[0]);
    }
    const description = call({ step: 'describe', source: raw.sourceId }).then(value => {
      check();
      const d = value as { databaseId: string; workingDir: string; sourceStamp: string | null };
      requireArtifact(d && typeof d.databaseId === 'string' && typeof d.workingDir === 'string');
      return d;
    });
    actions.set(ticket, { source: raw.sourceId, doc, description, current, check, ownerId, generation: ownerGeneration });
    try { await description; return ticket; } catch (error) { actions.delete(ticket); throw error; }
  }
  const ticket = raw.ticket;
  requireArtifact(typeof ticket === 'string');
  const action = actions.get(ticket);
  const request = readStartReviewRequest(raw.request);
  requireArtifact(action && action.doc.id === doc.id && action.doc.signal === doc.signal && action.source === request.sourceSessionId);
  action.check();
  const digest = artifactDigest(JSON.stringify(request));
  requireArtifact(!action.digest || action.digest === digest);
  const observe = async () => {
    try {
      const result = await action.observe!();
      action.uncertain = false;
      action.result = Promise.resolve(result);
      return result;
    } catch {
      action.check();
      throw createIpcError('RESULT_UNKNOWN', 'Review acceptance is unconfirmed');
    }
  };
  if (action.result) return action.uncertain ? observe() : action.result;
  action.digest = digest;
  action.result = Promise.resolve().then(async () => {
    const { databaseId, workingDir, sourceStamp } = await action.description;
    action.check();
    const directory = await reviewTransferDirectory(workingDir);
    const checkedCall = async (step: string, fields: Record<string, unknown>) => {
      action.check();
      const value = await call({ step, source: action.source, databaseId, ...fields });
      action.check();
      return value;
    };
    const resolvePath = async (path: string) => {
      const value = await checkedCall('resolve', { path }) as ResolvedReviewArtifactPath | null;
      if (/^(cindy-media|xdt-image):/i.test(path)) requireArtifact(value?.managed);
      return value;
    };
    const grant = await authorizeReviewExplicitArtifacts({ ...request, workingDir, resolvePath,
      confirm: async items => { action.check(); const ok = await confirmReviewArtifacts(event, items); action.check(); return ok; } });
    action.check();
    action.request = async (method, payload) => {
      action.check();
      if (method === 'review.workspace') {
        const selected = await selectReviewWorkspace(event, workingDir);
        action.check(); return selected;
      }
      if (method === 'review.confirm') {
        const pending: ReviewArtifactConfirmationItem[] = [];
        for (const item of payload as ReviewArtifactConfirmationItem[]) {
          const identity = item.kind === 'external-path' && item.path ? grant.pathIdentities.get(item.path) : undefined;
          if (!identity) { pending.push(item); continue; }
          requireArtifact(reviewArtifactPathIdentityMatches(identity, await lstat(item.path!)));
          action.check();
        }
        const allowed = pending.length === 0 || await confirmReviewArtifacts(event, pending);
        action.check(); return allowed;
      }
      requireArtifact(method === 'review.verify' && action.manifest && Array.isArray(payload) && payload[0] === action.manifest && payload[1] === (request.focus ?? null) && payload[2] === sourceStamp);
      await verifyReviewTransferDirectory(workingDir, directory);
      for (const [path, identity] of grant.pathIdentities) requireArtifact(reviewArtifactPathIdentityMatches(identity, await lstat(path)));
      action.check(); return true;
    };
    const grants = createReviewTransferGrants(() => { action.check(); return { dataOwnerId: ownerId, ownerGeneration }; });
    const binding = grants.confirm(databaseId, action.source);
    const child = randomUUID();
    requireArtifact(grants.bind(binding, child));
    action.operation = binding.operationId; action.child = child;
    action.consume = (operation, id) => operation === binding.operationId && grants.consume(binding, id) ? 'consumed' : 'unknown';
    action.retire = () => { grants.retire(); };
    const scope: ReviewArtifactScope = { ownerId, generation: ownerGeneration, databaseId, sourceId: action.source,
      documentId: doc.id, operationId: binding.operationId };
    const invoke = (step: string, fields: Record<string, unknown> = {}) => checkedCall(step, { scope, child, ticket, ...fields });
    return sendConfirmedReviewArtifacts({ scope, directory, grant, attachments: request.attachments, owner: await getLiveReviewOwner(),
      signal: doc.signal, assertCurrent: action.check,
      resolveGrantedPath: async (_, a) => {
        for (const path of new Set([a.url, a.path])) { if (path) { const file = await resolvePath(path); if (file) return file.absPath; } }
        return null;
      },
      async open(_, wire, digest) {
        action.manifest = digest;
        await invoke('manifest', { wire: Buffer.from(wire).toString('base64'), digest });
        return { append: async (_, bytes) => { await invoke('chunk', { wire: Buffer.from(bytes).toString('base64') }); },
          finish: async () => {
            action.observe = () => invoke('observe');
            action.admitting = true;
            action.handoffPending = !!sourceStamp;
            try { return await invoke('start', { focus: request.focus, sourceStamp }); }
            catch (error) {
              action.check();
              if (isIpcError(error) && !['RESULT_UNKNOWN','CONNECTION_TIMEOUT','CONNECTION_FAILED'].includes(error.code)) throw error;
              action.uncertain = true;
              return observe();
            } finally { action.admitting = false; }
          } };
      } });
  }).catch(error => {
    if (!action.uncertain) action.handoffPending = false;
    throw error;
  });
  return action.result;
}
