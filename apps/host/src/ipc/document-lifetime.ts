import { createMediaRoster } from '../agent/wave4/mediaRosterCore.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { onAppSessionCommitted } from '../../../desktop/src/main/appSessionState.js';
import type { createAccountDeletionCommit } from '../agent/wave4/accountDeletionCommit.js';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { createImRegionalHandover } from '../agent/wave4/imRegionalHandover.js';
import { randomUUID, verify, type KeyObject } from 'node:crypto';
import path from 'node:path';
import { isRegionalRequest, regionalConnectionId, regionalDesktopId, regionalSigningBytes, validRegionalReply,
  type RegionalRequest, type RegionalReply } from '../../../desktop/src/main/im/regionalControlProtocolCore.js';
import { assertProjectRootSync, type ProjectRootIdentity } from '@cindy/maker-core/project-root-identity';
import {
  isCaptureChannelAllowedForRole,
  isCaptureTrafficChannel,
  matchesHostIpcOwnerStamp,
  type CaptureTrafficStreamSpec,
  type CaptureTrafficWindowRole,
  type HostIpcOwnerStamp,
} from '@cindy/maker-shared/host-ipc-registry';
import { CROSS_PROCESS_CLOCK_SKEW_MS, DOCUMENT_LIFETIME_MS, PICKER_GRANT_TTL_MS, type ClientDirectorySelection } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

type WindowBinding = Readonly<{ windowRole: 'main' | 'secondary'; connectionGeneration: number }>;
export type CaptureTrafficWindowBinding = Readonly<{
  kind: 'capture-traffic';
  windowRole: CaptureTrafficWindowRole;
  connectionGeneration: number;
  streams: readonly CaptureTrafficStreamSpec[];
  windowKey?: string;
}>;
type AnyWindowBinding = WindowBinding | CaptureTrafficWindowBinding;
export function isCaptureTrafficWindowBinding(value: unknown): value is CaptureTrafficWindowBinding {
  return !!value && typeof value === 'object' && (value as { kind?: unknown }).kind === 'capture-traffic';
}
type Stream = {
  id: string;
  signal: AbortSignal;
  current?(stamp: HostIpcOwnerStamp): boolean;
  readonly windowSignal?: AbortSignal;
  readonly windowKey?: KeyObject;
  isTransportDisconnectOnly?(): boolean;
  takeWindowBinding?(stamp: HostIpcOwnerStamp): AnyWindowBinding | undefined;
  authorizeCaptureRetiring?(
    document: string,
    body: { captureRetireProof?: unknown; owner: HostIpcOwnerStamp; ticket: string },
    expectedRole: CaptureTrafficWindowRole,
    expectedConnectionGeneration: number,
  ): boolean;
};
type Scope = { stream?: Stream; document: string; instance: string; owner: HostIpcOwnerStamp };
const deny = (): never => { throwIpcError('PERMISSION_DENIED', 'The window document or directory selection is no longer authorized'); };
const regionalTickets = new WeakMap<object, (original: Stream, ticket: unknown, instance: string, stamp: HostIpcOwnerStamp) => string>();
const contexts = new WeakMap<object, {
  scope: Scope;
  binding?: AnyWindowBinding;
  isCaptureRetiring?: () => boolean;
  documentId: string;
  streamId?: string;
  signal: AbortSignal;
  endedNormally(): boolean;
  check(): void;
  capture(sessionId: string, retained: readonly ProjectRootIdentity[]): {
    assertCurrent(): void;
    assertDirectories(dirs: readonly string[]): void;
  };
  capturePicked(sessionId: string, directory: string): { assertCurrent(): void } | undefined;
}>();

export function requireHostWindowBinding(context: object): WindowBinding {
  const life = contexts.get(context) ?? deny();
  life.check();
  const binding = life.binding;
  if (!binding || isCaptureTrafficWindowBinding(binding)) return deny();
  return binding;
}

export function getHostCaptureTrafficBinding(context: object): {
  readonly binding: CaptureTrafficWindowBinding;
  isRetiring(): boolean;
} | null {
  const life = contexts.get(context);
  if (!life) return null;
  life.check();
  if (!life.binding || !isCaptureTrafficWindowBinding(life.binding)) return null;
  return { binding: life.binding, isRetiring: () => life.isCaptureRetiring?.() === true };
}

export function hostDocumentEnding(context: object): () => boolean {
  const life = contexts.get(context) ?? deny();
  life.check();
  return life.endedNormally;
}

export function requireHostWindowDocument(context: object) {
  const life = contexts.get(context) ?? deny();
  life.check();
  const binding = life.binding;
  if (!binding || isCaptureTrafficWindowBinding(binding)) return deny();
  const streamId = life.streamId ?? deny();
  return Object.freeze({ documentId: life.documentId, streamId, signal: life.signal, ...binding });
}

export function captureMediaWindow(context: object) {
  const { scope, check } = contexts.get(context) ?? deny();
  const { connectionGeneration } = requireHostWindowBinding(context);
  const stream = scope.stream;
  if (!stream?.windowKey || !stream.windowSignal || stream.windowSignal.aborted) return deny();
  return { instanceId: scope.instance, documentId: scope.document, streamId: stream.id,
    connectionGeneration, key: stream.windowKey, signal: stream.windowSignal, check };
}

export function getHostDocumentLifetime(context: object) {
  const life = contexts.get(context) ?? deny();
  life.check();
  return life.signal;
}

type MainWindowWatch = Readonly<{ instance: string; listener: () => void }>;
const mainWindowWatches = new Set<MainWindowWatch>();
const mainWindowInstances = new Set<string>();

function mainWindowConnected(instance: string, watches: Iterable<MainWindowWatch> = [...mainWindowWatches]) {
  mainWindowInstances.add(instance);
  for (const watch of watches) {
    if (watch.instance !== instance || !mainWindowWatches.has(watch)) continue;
    try { watch.listener(); } catch {}
  }
}

export function onHostMainWindowConnected(instance: string, listener: () => void): () => void {
  const watch = { instance, listener };
  mainWindowWatches.add(watch);
  if (mainWindowInstances.has(instance)) mainWindowConnected(instance, [watch]);
  return () => { mainWindowWatches.delete(watch); };
}

const nativeWindows = new WeakMap<object, { ticket: string; key: KeyObject }>();

export function requireSignedNativeWindow(context: object) {
  const signal = getHostDocumentLifetime(context);
  const window = nativeWindows.get(context) ?? deny();
  return { ...window, signal };
}

type Request = HostIpcHandlerContext;
type ReplyTransport = { connected(): boolean; next(): boolean; excludeSelf(): void };
type Settlement = ReturnType<typeof captureDeletion>;
const deletions = new WeakMap<Request, Settlement>();

function captureDeletion(ctx: Request, transport: ReplyTransport, original: () => boolean, lifetime: AbortSignal,
  retain: (pending?: () => boolean) => void) {
  if (ctx.caller !== 'local' || !ctx.onReplyFinished || !ctx.assertCallerAuthorized || !ctx.owner.dataOwnerId ||
      !Number.isSafeInteger(ctx.owner.ownerGeneration + 1) || deletions.has(ctx)) return deny();
  let started = false;
  let committed = false;
  let consumed = false;
  let payload: unknown;
  let delivery: (() => void) | undefined;
  const signal = AbortSignal.any([ctx.signal, lifetime]);
  function finish() {
    if (!deletions.delete(ctx)) return;
    signal.removeEventListener('abort', finish);
    delivery = undefined;
    retain();
  }
  function check() {
    if (!deletions.has(ctx) || signal.aborted || !original() || !transport.connected() || (committed && !transport.next())) {
      finish();
      deny();
    }
  }
  const settlement = {
    finish,
    begin() {
      if (started) return deny();
      started = true;
      check();
      ctx.assertCallerAuthorized!();
    },
    excludeSelf: transport.excludeSelf,
    detached() {
      check();
      retain(transport.next);
      const unsubscribe = onAppSessionCommitted(() => {
        unsubscribe();
        if (transport.next()) committed = true;
        else finish();
      });
      queueMicrotask(unsubscribe);
    },
    authorize() {
      check();
      if (!committed) ctx.assertCallerAuthorized!();
    },
    seal(value: unknown, verify: () => void) {
      if (!committed || delivery) deny();
      check();
      delivery = verify;
      payload = value;
    },
    consume() { consumed = true; },
    current(value: unknown) {
      if (consumed || !delivery || value !== payload) return false;
      try { check(); delivery(); check(); return true; }
      catch { finish(); return false; }
    },
  };
  deletions.set(ctx, settlement);
  ctx.onReplyFinished(finish);
  signal.addEventListener('abort', finish, { once: true });
  check();
  return settlement;
}

export function createDeletionReplyOwner(
  ports: Parameters<typeof createAccountDeletionCommit>[0],
  createCommit: typeof createAccountDeletionCommit,
) {
  if (typeof createCommit !== 'function') return deny();
  const operation = new AsyncLocalStorage<Settlement>();
  const originals = new WeakMap<Request, Request>();
  const owner = createCommit({
    ...ports,
    get store() { return ports.store; },
    get nativeInstance() { return ports.nativeInstance; },
    get profileDir() { return ports.profileDir; },
    registeredDocument: ctx => ports.registeredDocument(originals.get(ctx) ?? ctx),
    suspend(account) {
      const settlement = operation.getStore() ?? deny();
      settlement.excludeSelf();
      const retirement = ports.suspend(account);
      return {
        drain: check => retirement.drain(check),
        restore: () => retirement.restore(),
        detach() {
          if (retirement.detach() !== undefined) return deny();
          settlement.detached();
        },
      };
    },
  });
  return {
    requestChallenge: owner.requestChallenge, recover: owner.recover, close: owner.close,
    async confirm(ctx: Request, input: unknown) {
      const settlement = deletions.get(ctx) ?? deny();
      settlement.begin();
      const view = Object.freeze({ ...ctx, assertCallerAuthorized: settlement.authorize });
      originals.set(view, ctx);
      try {
        const { result, receipt } = await operation.run(settlement, () => owner.confirm(view, input));
        if (receipt) {
          if (!result || typeof result !== 'object' || !('success' in result) || result.success !== true) return deny();
          if ('value' in result) Object.freeze(result.value);
          settlement.seal(Object.freeze(result), receipt.activate(view));
        }
        return result;
      } catch (error) {
        settlement.finish();
        throw error;
      }
    },
  };
}

type WritableDirectoryTarget = {
  retained: readonly ProjectRootIdentity[];
  workingDir: string | undefined;
  apply(dirs: string[], beforeMutation: () => void): Promise<void>;
  persist(dirs: string[], beforeCommit: () => void): Promise<void>;
  terminate(): Promise<unknown>;
};

export function captureWritableGrant(context: object, sessionId: string, target: WritableDirectoryTarget) {
  const guard = (contexts.get(context) ?? deny()).capture(sessionId, target.retained);
  const checked = (dirs: string[], admission: () => void) => () => {
    admission();
    guard.assertDirectories(dirs);
  };
  return { ...guard, workingDir: target.workingDir,
    apply(dirs: string[], beforeMutation: () => void) {
      const check = checked(dirs, beforeMutation);
      check();
      return target.apply(dirs, check);
    },
    persist(dirs: string[], beforeCommit: () => void) {
      const check = checked(dirs, beforeCommit);
      check();
      return target.persist(dirs, check);
    },
    terminate() {
      guard.assertCurrent();
      return target.terminate();
    },
  };
}

export function captureNewTaskDirectories(context: object, sessionId: string) {
  return (contexts.get(context) ?? deny()).capture(sessionId, []);
}

export function capturePickedDirectory(context: object, sessionId: string, directory: string) {
  return (contexts.get(context) ?? deny()).capturePicked(sessionId, directory);
}

function isRoot(value: unknown): value is ProjectRootIdentity {
  if (!value || typeof value !== 'object') return false;
  const r = value as ProjectRootIdentity;
  return typeof r.path === 'string' && path.isAbsolute(r.path) && typeof r.canonical === 'string' && path.isAbsolute(r.canonical)
    && Array.isArray(r.ancestors) && r.ancestors.length > 0 && r.ancestors.length <= 1024
    && r.ancestors.every(id => typeof id === 'string' && /^\d+:\d+$/.test(id));
}

function verifyRoot(root: ProjectRootIdentity) {
  try { assertProjectRootSync(root); } catch { deny(); }
}

export function createHostDocumentRegistry(now = Date.now) {
  type Document = {
    document: string; created: number; born: number; ticket: string; abort: AbortController; expires: number; timer?: NodeJS.Timeout;
    pending?: () => boolean; instance: string; windowBinding?: AnyWindowBinding; captureRetiring?: boolean;
    closeReason?: 'explicit' | 'expired' | 'stream-closed'; streamOutlived?: boolean; stream?: Stream; used: Map<string, number>;
  };
  const trackDocument = createMediaRoster();
  const active = new Map<string, Document>();
  const retired = new Map<string, number>();
  const reopenable = new Map<string, { stream: Stream; instance: string; ticket: string; windowRole?: WindowBinding['windowRole'] }>();
  const preservedUsed = new Map<string, { created: number; expires: number; ids: Map<string, number> }>();
  const retiredCaptureTickets = new Map<string, { stream: Stream; instance: string; ticket: string }>();
  let refuseBefore = -Infinity;
  const key = (s: Scope) => JSON.stringify([s.document, s.owner.dataOwnerId, s.owner.ownerGeneration, !!s.stream]);
  const createdAt = (document: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(document)
    ? Number.parseInt(document.slice(0, 8) + document.slice(9, 13), 16) : 0;
  function evictOldestRetired() {
    const oldest = retired.keys().next().value!;
    refuseBefore = Math.max(refuseBefore, retired.get(oldest)!);
    retired.delete(oldest);
    retiredCaptureTickets.delete(oldest);
    reopenable.delete(oldest);
    preservedUsed.delete(oldest);
  }
  function prunePreservedUsed(time: number) {
    for (const [docKey, record] of preservedUsed) {
      if (record.expires <= time) preservedUsed.delete(docKey);
    }
  }
  function close(id: string, created: number, reason: 'explicit' | 'expired' | 'stream-closed' = 'explicit') {
    const life = active.get(id);
    active.delete(id);
    const mayReopen = Boolean(
      life?.stream
      && !isCaptureTrafficWindowBinding(life.windowBinding)
      && (reason !== 'explicit' || (!life.windowBinding && life.stream.signal.aborted)),
    );
    if (life?.stream && reason !== 'explicit' && !isCaptureTrafficWindowBinding(life.windowBinding)) {
      if (reopenable.size >= 4096 && !reopenable.has(id)) {
        const oldestReopenable = reopenable.keys().next().value!;
        reopenable.delete(oldestReopenable);
        preservedUsed.delete(oldestReopenable);
      }
      reopenable.set(id, {
        stream: life.stream,
        instance: life.instance,
        ticket: life.ticket,
        windowRole: life.windowBinding?.windowRole,
      });
    } else {
      reopenable.delete(id);
    }
    if (retired.size >= 4096 && !retired.has(id)) evictOldestRetired();
    retired.set(id, created);
    if (life) {
      if (mayReopen && life.used.size > 0) {
        const time = now();
        let maxExpiry = 0;
        for (const [usedId, expiry] of life.used) {
          if (expiry <= time) life.used.delete(usedId);
          else if (expiry > maxExpiry) maxExpiry = expiry;
        }
        if (life.used.size > 0) {
          prunePreservedUsed(time);
          if (preservedUsed.size >= 4096 && !preservedUsed.has(id)) {
            const oldestKey = preservedUsed.keys().next().value!;
            const oldestRecord = preservedUsed.get(oldestKey)!;
            preservedUsed.delete(oldestKey);
            reopenable.delete(oldestKey);
            if (!retired.has(oldestKey)) {
              if (retired.size >= 4096) evictOldestRetired();
              retired.set(oldestKey, oldestRecord.created);
            }
          }
          preservedUsed.set(id, { created: life.created, expires: maxExpiry, ids: new Map(life.used) });
        } else {
          preservedUsed.delete(id);
        }
      } else {
        preservedUsed.delete(id);
      }
      life.closeReason = reason;
      life.streamOutlived = !!life.stream && !life.stream.signal.aborted;
      if (life.stream && isCaptureTrafficWindowBinding(life.windowBinding)) {
        retiredCaptureTickets.set(id, { stream: life.stream, instance: life.instance, ticket: life.ticket });
      }
      clearTimeout(life.timer);
      life.used.clear();
      life.abort.abort();
    } else {
      preservedUsed.delete(id);
    }
  }
  function get(id: string) {
    const life = active.get(id);
    if (life && life.expires <= now()) { close(id, life.created, 'expired'); return undefined; }
    return life;
  }
  function arm(id: string, life: Document, until: number) {
    clearTimeout(life.timer);
    life.expires = until;
    life.timer = setTimeout(() => { if (active.get(id) === life) close(id, life.created, 'expired'); }, Math.max(1, until - now()));
    life.timer.unref();
  }
  return {
    authenticated(streamId: string, document: string, owner: HostIpcOwnerStamp, ownerIsCurrent: () => boolean) {
      const id = JSON.stringify([document, owner.dataOwnerId, owner.ownerGeneration, true]);
      const life = get(id);
      const stream = life?.stream;
      if (!life || !stream || stream.id !== streamId || life.document !== document) return null;
      const live = () => get(id) === life && !stream.signal.aborted && !life.abort.signal.aborted
        && stream.current?.(owner) !== false && ownerIsCurrent();
      if (!live()) return null;
      const handle = Object.freeze({
        id: document, signal: life.abort.signal,
        assertCurrent() { if (!live()) deny(); },
        ...(life.windowBinding && {
          windowBinding: life.windowBinding,
          retire() { if (active.get(id) === life) close(id, life.created); },
          ...(isCaptureTrafficWindowBinding(life.windowBinding) ? {
            isCaptureRetiring: () => life.captureRetiring === true,
            wasStreamDisconnectOnly: () => life.closeReason === 'stream-closed',
          } : {}),
        }),
      });
      regionalTickets.set(handle, (original, ticket, instance, stamp) => {
        if (!live() || stream !== original || life.instance !== instance || !matchesHostIpcOwnerStamp(owner, stamp) || life.ticket !== ticket) return deny();
        return regionalConnectionId(streamId, document, life.ticket);
      });
      return handle;
    },
    control(scope: Scope, operation: unknown, born: unknown, ticket: unknown, sent: unknown, revokeOnly = false, captureRetireProof?: unknown) {
      const id = key(scope);
      const created = createdAt(scope.document);
      const stream = scope.stream;
      if (stream?.signal.aborted || (!revokeOnly && stream && stream.current?.(scope.owner) === false)) return deny();
      const life = get(id);
      if (revokeOnly && (!stream || !life?.pending || (operation !== 'retire' && operation !== 'release'))) return deny();
      if (life && life.instance !== scope.instance) return deny();
      if (operation === 'mark-retiring') {
        if (revokeOnly || !stream || !life || life.stream !== stream || ticket !== life.ticket
          || !isCaptureTrafficWindowBinding(life.windowBinding)) return deny();
        if (stream.authorizeCaptureRetiring?.(
          scope.document,
          { captureRetireProof, owner: scope.owner, ticket: life.ticket },
          life.windowBinding.windowRole,
          life.windowBinding.connectionGeneration,
        ) !== true) return deny();
        life.captureRetiring = true;
        return true;
      }
      if (stream && (operation === 'retire' || operation === 'release')) {
        if (!life) {
          const prior = retiredCaptureTickets.get(id);
          if (prior && prior.stream === stream && prior.instance === scope.instance && prior.ticket === ticket) {
            return true;
          }
          const pendingReopen = reopenable.get(id);
          if (pendingReopen && pendingReopen.stream === stream && pendingReopen.instance === scope.instance && pendingReopen.ticket === ticket) {
            reopenable.delete(id);
            preservedUsed.delete(id);
          }
          return deny();
        }
        if (life.stream !== stream || ticket !== life.ticket) return deny();
        close(id, created);
        return true;
      }
      if (operation === 'retire') {
        close(scope.document, created);
        for (const [key, life] of active) if (!life.stream && life.document === scope.document) close(key, created);
        return true;
      }
      if (operation === 'release') { close(id, created); return true; }
      const time = now();
      if (operation === 'renew') {
        if (!life || life.stream !== stream || ticket !== life.ticket || typeof sent !== 'number' || !Number.isSafeInteger(sent)
          || sent > time + CROSS_PROCESS_CLOCK_SKEW_MS || sent + DOCUMENT_LIFETIME_MS <= time) return deny();
        arm(id, life, Math.max(life.expires, Math.min(sent, time) + DOCUMENT_LIFETIME_MS));
        return true;
      }
      const reopen = stream ? reopenable.get(id) : undefined;
      const canReopen = Boolean(reopen && reopen.stream !== stream && reopen.instance === scope.instance);
      if (operation !== 'open' || typeof born !== 'number' || !Number.isSafeInteger(born)
        || born > time + CROSS_PROCESS_CLOCK_SKEW_MS || born + DOCUMENT_LIFETIME_MS <= time || (retired.has(id) && !canReopen)
        || (!stream && retired.has(scope.document)) || (!life && !canReopen && created <= refuseBefore)) return deny();
      const windowBinding = stream?.takeWindowBinding?.(scope.owner);
      if (life) return !windowBinding && !life.windowBinding && life.stream === stream && life.born === born ? life.ticket : deny();
      if (canReopen && reopen?.windowRole
        && (!windowBinding || isCaptureTrafficWindowBinding(windowBinding) || windowBinding.windowRole !== reopen.windowRole)) {
        return deny();
      }
      if (windowBinding && (!created || ticket !== undefined || !stream?.windowSignal || stream.windowSignal.aborted)) return deny();
      if (active.size >= 4096) return deny();
      if (canReopen) {
        retired.delete(id);
        reopenable.delete(id);
      }
      const used = new Map<string, number>();
      const priorUsed = stream ? preservedUsed.get(id) : undefined;
      if (priorUsed) {
        preservedUsed.delete(id);
        if (priorUsed.expires > time) {
          for (const [usedId, expiry] of priorUsed.ids) {
            if (expiry > time) used.set(usedId, expiry);
          }
        }
      }
      const next: Document = { instance: scope.instance, windowBinding, stream, document: scope.document, born, created,
        ticket: randomUUID(), abort: new AbortController(), expires: 0, used };
      active.set(id, next);
      if (stream) trackDocument({ signal: next.abort.signal, owner: scope.owner, document: scope.document });
      const lifetime = windowBinding ? stream?.windowSignal : stream?.signal;
      lifetime?.addEventListener('abort', () => {
        if (active.get(id) === next && (stream?.signal.aborted || !next.pending?.())) {
          const reason = stream?.isTransportDisconnectOnly?.() === true ? 'stream-closed' : 'explicit';
          close(id, created, reason);
          if (!windowBinding) {
            retired.delete(id);
            reopenable.delete(id);
          }
        }
      }, { once: true, signal: next.abort.signal });
      arm(id, next, Math.min(born, time) + DOCUMENT_LIFETIME_MS);
      if (windowBinding?.windowRole === 'main' && !isCaptureTrafficWindowBinding(windowBinding)) mainWindowConnected(scope.instance);
      return next.ticket;
    },
    bind(context: object, scope: Scope, ticket: unknown, checkOwner: () => boolean, writable: boolean, args: unknown[], packet?: unknown, reply?: ReplyTransport, relocate = false) {
      const id = key(scope);
      const life = get(id);
      if (!life || life.instance !== scope.instance || life.stream !== scope.stream || life.ticket !== ticket) return deny();
      const check = () => { if (!checkOwner() || get(id) !== life) deny(); };
      const session = args[0];
      const dirs = args[1];
      const relocateRequest = relocate && !writable && args.length === 1 && session && typeof session === 'object' && !Array.isArray(session)
        && typeof (session as { sessionId?: unknown }).sessionId === 'string' && (session as { sessionId: string }).sessionId
        && typeof (session as { workingDir?: unknown }).workingDir === 'string' && (session as { workingDir: string }).workingDir
        ? session as { sessionId: string; workingDir: string } : null;
      const selectionDirs = relocateRequest ? [relocateRequest.workingDir] : dirs;
      const selectionSession = relocateRequest ? relocateRequest.sessionId : session;
      const picks: Array<{ readonly id: string; readonly root: ClientDirectorySelection['root']; readonly expiresAt: number; readonly retainedUntil: number }> = [];
      if (packet !== undefined) {
        if ((!writable && !relocateRequest) || !Array.isArray(packet) || packet.length > 256 || !Array.isArray(selectionDirs)) return deny();
        const bindTime = now();
        for (const p of packet) {
          if (!p || typeof p !== 'object' || !isRoot(p.root) || !selectionDirs.includes(p.root.path)
            || p.instance !== scope.instance || p.document !== scope.document || typeof selectionSession !== 'string' || p.sessionId !== selectionSession
            || !matchesHostIpcOwnerStamp(p.owner, scope.owner) || typeof p.id !== 'string' || !/^[0-9a-f-]{36}$/.test(p.id)
            || !Number.isSafeInteger(p.expiresAt) || p.expiresAt <= bindTime
            || p.expiresAt > bindTime + PICKER_GRANT_TTL_MS + CROSS_PROCESS_CLOCK_SKEW_MS
            || picks.some(prior => prior.id === p.id || prior.root.path === p.root.path)) return deny();
          picks.push({
            id: p.id,
            root: p.root,
            get expiresAt() { return Math.min(p.expiresAt, bindTime + PICKER_GRANT_TTL_MS); },
            get retainedUntil() { return p.expiresAt; },
          });
        }
      }
      let captured = false;
      contexts.set(context, {
        scope,
        binding: life.windowBinding,
        documentId: life.document,
        streamId: life.stream?.id,
        isCaptureRetiring: isCaptureTrafficWindowBinding(life.windowBinding) ? () => life.captureRetiring === true : undefined,
        signal: life.abort.signal,
        endedNormally: () => life.abort.signal.aborted && life.closeReason === 'explicit' && life.streamOutlived === true,
        check,
        capture(sessionId, retained) {
        check();
        if (captured || !writable || session !== sessionId || !Array.isArray(dirs)) return deny();
        const time = now();
        for (const [used, expiry] of life.used) if (expiry <= time) life.used.delete(used);
        const allowed = new Map(retained.map(root => [root.path, { root, expiresAt: Infinity }]));
        if (life.used.size + picks.length > 2048) return deny();
        for (const pick of picks) {
          if (life.used.has(pick.id) || pick.expiresAt <= time) return deny();
          verifyRoot(pick.root);
          allowed.set(pick.root.path, pick);
        }
        const assertDirectories = (paths: readonly string[]) => {
          check();
          for (const directory of paths) {
            const selected = allowed.get(directory) ?? deny();
            if (selected.expiresAt <= now()) deny();
            verifyRoot(selected.root);
          }
        };
        assertDirectories(dirs);
        for (const pick of picks) life.used.set(pick.id, pick.retainedUntil);
        captured = true;
        return { assertCurrent() {
          check();
          if (picks.some(pick => pick.expiresAt <= now())) deny();
        }, assertDirectories };
      },
        capturePicked(sessionId, directory) {
          check();
          if (captured || writable || !relocateRequest || relocateRequest.sessionId !== sessionId
            || relocateRequest.workingDir !== directory || !picks.length) return undefined;
          const time = now();
          for (const [used, expiry] of life.used) if (expiry <= time) life.used.delete(used);
          if (life.used.size + picks.length > 2048) return deny();
          const pick = picks.find(item => item.root.path === directory);
          if (!pick || pick.expiresAt <= time || life.used.has(pick.id)) return deny();
          verifyRoot(pick.root);
          life.used.set(pick.id, pick.retainedUntil);
          captured = true;
          return { assertCurrent() {
            check();
            if (pick.expiresAt <= now()) deny();
            verifyRoot(pick.root);
          } };
        },
      });
      if (life.windowBinding && !isCaptureTrafficWindowBinding(life.windowBinding) && life.stream?.windowKey) {
        nativeWindows.set(context, { ticket: life.ticket, key: life.stream.windowKey });
      }
      if (reply) {
        const ctx = context as Request;
        const { stream, born, document, instance, windowBinding } = life;
        if (!stream || ctx.nativeHostInstance !== instance || ctx.callerDocument !== document || ctx.owner !== scope.owner) return deny();
        if (isCaptureTrafficWindowBinding(windowBinding)) return deny();
        let pinned = false;
        const streamId = stream.id;
        const lifetime = AbortSignal.any([life.abort.signal, stream.signal]);
        return captureDeletion(ctx, reply, () => get(id) === life && stream.id === streamId && life.stream === stream &&
          life.born === born && life.ticket === ticket && life.document === document && life.instance === instance &&
          life.windowBinding === windowBinding, lifetime, pending => {
            if (pending && life.pending) deny();
            if (!pending && !pinned) return;
            pinned = !!pending;
            life.pending = pending;
            if (!pending && windowBinding && stream.windowSignal?.aborted && active.get(id) === life) close(id, life.created);
          });
      }
    },
    assertChannelAllowed(context: object, channel: string) {
      const life = contexts.get(context);
      const capture = life?.binding && isCaptureTrafficWindowBinding(life.binding) ? life.binding : null;
      if (capture) {
        if (!isCaptureChannelAllowedForRole(capture.windowRole, channel)) deny();
        return;
      }
      if (isCaptureTrafficChannel(channel)) deny();
    },
  };
}

type RegionalRuntime = ReturnType<typeof createImRegionalHandover>;
type RegionalTake = Awaited<ReturnType<ReturnType<RegionalRuntime['forRequest']>['take']>>;
interface RegionalEndpoint extends Pick<RegionalRuntime, 'forRequest'> {
  readonly controlV2?: RegionalController;
  readonly peerInstance: string;
  readonly profile: string;
  readonly realm: string;
  assertReady(): void;
  acceptLease(lease: NonNullable<RegionalTake['lease']>, receipt: RegionalTake['receipt']): Promise<void>;
}
type RegionalConnection = NonNullable<ReturnType<Parameters<typeof createImRegionalHandover>[0]['captureConnection']>>;
const regionalHolders = new WeakMap<RegionalEndpoint, AbortSignal>();
const regionalConnections = new WeakMap<HostIpcHandlerContext, RegionalConnection>();

export function captureRegionalConnection(ctx: HostIpcHandlerContext) {
  return regionalConnections.get(ctx) ?? null;
}

type LiveDocument = NonNullable<ReturnType<ReturnType<typeof createHostDocumentRegistry>['authenticated']>>;
export type RegionalControlContext = Readonly<{
  documentId: string; documentSignal: AbortSignal; connectionId: string; windowBinding: WindowBinding; assertCurrent(): void;
}>;
export type RegionalController = (request: RegionalRequest, context: RegionalControlContext, signal: AbortSignal,
  registerReplyCheck: (check: () => boolean) => void) => Promise<RegionalReply>;
const controls = new WeakSet<RegionalControlContext>();
const claimed = new WeakMap<AbortSignal, Map<string, number>>();

export function assertRegionalControlContext(context: RegionalControlContext) {
  if (!controls.has(context)) deny();
  context.assertCurrent();
}

function reserve(signal: AbortSignal, request: RegionalRequest) {
  const now = Date.now();
  const used = claimed.get(signal) ?? new Map<string, number>();
  for (const [key, until] of used) if (until <= now) used.delete(key);
  if (request.expiresAt <= now || request.expiresAt > now + 30_000 + CROSS_PROCESS_CLOCK_SKEW_MS
    || used.has(request.requestId) || used.size >= 2048)
    throwIpcError('PRECONDITION_FAILED', 'Regional request unavailable');
  used.set(request.requestId, request.expiresAt);
  claimed.set(signal, used);
  return Math.min(request.expiresAt, now + 30_000);
}

export async function runSignedRegionalControl(
  endpoint: RegionalEndpoint, instanceId: string, stream: Stream, document: LiveDocument, publicKey: KeyObject,
  input: Record<string, unknown>, signal: AbortSignal, current: () => boolean, send: (body: object) => void,
) {
  const { proof, ...request } = input;
  const binding = document.windowBinding;
  const control = endpoint.controlV2;
  if (!control || !binding || isCaptureTrafficWindowBinding(binding) || !isRegionalRequest(request) || typeof proof !== 'string'
    || !/^[A-Za-z0-9_-]{86}$/.test(proof) || !publicKey || request.peerInstance !== regionalDesktopId(instanceId, publicKey)
    || !(binding.windowRole === 'main' || (binding.windowRole === 'secondary' && request.operation.startsWith('wx.')))) return deny();
  const connectionId = (regionalTickets.get(document) ?? deny())(stream, request.documentTicket, instanceId, request.owner);
  const frame = { instanceId, streamId: stream.id, documentId: document.id,
    connectionGeneration: binding.connectionGeneration, connectionId };
  const signature = Buffer.from(proof, 'base64url');
  if (signature.toString('base64url') !== proof || !verify(null, regionalSigningBytes(frame, request), publicKey, signature)) return deny();
  const effectiveExpiresAt = reserve(document.signal, request);
  Object.freeze(request.owner);
  if (request.operation === 'wx.commit') Object.freeze(request.payload[3]);
  Object.freeze(request.payload);
  Object.freeze(request);
  const assertCurrent = () => {
    document.assertCurrent();
    if (!current() || endpoint.controlV2 !== control || endpoint.peerInstance !== request.peerInstance
      || endpoint.realm !== request.realm || endpoint.profile !== request.profile) deny();
  };
  const scope = Object.freeze({ documentId: document.id, documentSignal: document.signal, connectionId,
    windowBinding: binding, assertCurrent });
  const active = AbortSignal.any([signal, stream.signal, document.signal]);
  const checks: (() => boolean)[] = [];
  assertCurrent();
  active.throwIfAborted();
  controls.add(scope);
  const reply = await control(request, scope, active, check => checks.push(check));
  assertCurrent();
  active.throwIfAborted();
  if (!checks.length || !checks.every(check => check() === true) || Date.now() >= effectiveExpiresAt
    || !validRegionalReply(frame, request, reply))
    throwIpcError('PRECONDITION_FAILED', 'Regional response unavailable');
  if (request.preflight && reply.result === null && endpoint.assertReady() !== undefined) return deny();
  assertCurrent();
  active.throwIfAborted();
  send({ instance: instanceId, document: document.id, operationId: request.operationId,
    requestId: request.requestId, epoch: request.epoch, ...reply });
}

export async function runRegionalControl(
  endpoint: RegionalEndpoint, instance: string, stream: Stream,
  document: LiveDocument,
  input: Record<string, unknown> & { owner: HostIpcOwnerStamp }, signal: AbortSignal, current: () => boolean,
  reply: (receipt: RegionalTake['receipt'] | null) => void,
) {
  if (endpoint.controlV2 !== undefined || Object.hasOwn(input, 'version') || isCaptureTrafficWindowBinding(document.windowBinding)) return deny();
  const { operation, operationId, epoch, owner, profile, realm, peerInstance } = input;
  if (typeof operationId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(operationId)
    || typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 1
    || typeof profile !== 'string' || !profile || typeof realm !== 'string' || !realm
    || typeof peerInstance !== 'string' || !peerInstance || peerInstance === instance
    || typeof endpoint.acceptLease !== 'function') return deny();
  const connectionId = (regionalTickets.get(document) ?? deny())(stream, input.documentTicket, instance, owner);
  const assertCurrent = () => {
    document.assertCurrent();
    if (!current() || endpoint.profile !== profile || endpoint.realm !== realm || endpoint.peerInstance !== peerInstance) deny();
  };
  const checks: (() => boolean)[] = [];
  const ctx: HostIpcHandlerContext = {
    caller: 'local', callerDocument: document.id, nativeHostInstance: instance, owner,
    signal: AbortSignal.any([signal, stream.signal, document.signal]), assertCallerAuthorized: assertCurrent,
    registerReplyCheck: check => checks.push(check),
  };
  assertCurrent();
  ctx.signal.throwIfAborted();
  regionalConnections.set(ctx, { peerInstance, connectionId, signal: document.signal, assertCurrent });
  const control = endpoint.forRequest(ctx);
  let receipt;
  switch (operation) {
    case 'query':
      receipt = control.query(operationId);
      if (!receipt && input.preflight === true && endpoint.assertReady() !== undefined) deny();
      break;
    case 'prepare':
      if (regionalHolders.get(endpoint) !== document.signal) return deny();
      receipt = control.prepare(operationId, epoch);
      break;
    case 'drained': case 'active': case 'abort':
      receipt = control[operation](operationId, epoch);
      break;
    case 'take': {
      const taken = await control.take(operationId, epoch);
      if (taken.lease) {
        regionalHolders.set(endpoint, document.signal);
        await endpoint.acceptLease(taken.lease, taken.receipt);
      }
      receipt = taken.receipt;
      break;
    }
    default: return deny();
  }
  assertCurrent();
  ctx.signal.throwIfAborted();
  if (!checks.length || !checks.every(check => check()) || (receipt && (receipt.operationId !== operationId
    || receipt.generation !== owner.ownerGeneration || receipt.epoch !== (operation === 'prepare' ? epoch + 1 : epoch)))) deny();
  reply(receipt);
}
