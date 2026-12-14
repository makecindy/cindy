import { realpathSync } from 'node:fs';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { DeviceOpsPorts } from './deviceOpsBridge.js';
import { createAgentTerminationExecutor } from '../../assembly/agent-termination-executor.js';
import { createOrcaWorkerLifecycleCommands } from '../../../../desktop/src/main/maker-ipc/orcaWorkerLifecycleCore.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { createOfficialAndTeammateRuntime, type ImOwnerPorts } from './officialAndTeammateRuntime.js';
import type { createHostModelAccess } from '../model-access.js';
import { bindGitReviewWriteSource, type GitReviewSourceWrite } from '../m10/gitReviewWriteSource.js';
import type { MediaDocument, createMediaDraftProtector } from './mediaDraftProtector.js';

type Request = HostIpcHandlerContext;
type Check = () => void;
type Lease = NonNullable<ReturnType<DeviceOpsPorts['admission']>>;
type Rotate = ReturnType<typeof createHostModelAccess>['rotateForOwner'];
type DeviceInputs = Pick<DeviceOpsPorts, 'profileDir' | 'admission' | 'heldReason' | 'orca' | 'maker' | 'git'
  | 'readOwnerStamp' | 'assertWritable' | 'isOwnerBoundaryPending' | 'profileHoldGeneration'>;
type Media = Pick<ReturnType<typeof createMediaDraftProtector>, 'enrollDocument' | 'capture'>;
type Owner = Request['owner'];

export interface Wave4Scope extends RequestDocumentScope {
  readonly document: MediaDocument;
  assertBeforeCommit(): void;
}

type ExternalArea = 'accountMarket' | 'chatRooms' | 'sessionTools' | 'plugins' | 'cloudSsh' | 'credentials' | 'models' | 'wallpaper';
type RequestOperation = (payload: unknown) => Promise<unknown>;
type CaptureOperation = (operation: string, request: Request, scope: Wave4Scope) => RequestOperation | null;

export interface Wave4OwnerSources {
  current(): boolean;
  rotate(scope: Parameters<Rotate>[0]): ReturnType<Rotate>;
  im: ImOwnerPorts;
  extensions?: Partial<Record<ExternalArea, CaptureOperation>>;
}

interface OwnerPorts extends DeviceInputs {
  instanceId: string;
  captureDocument(req: Request, lease: { assertCurrent(): void }): RequestDocumentScope | null;
}

function retired(): never {
  throw new Error('[PRECONDITION_FAILED] Original Host runtime unavailable');
}

export function createWave4RuntimeOwners(ports: OwnerPorts) {
  let next = 0;
  let active: ReturnType<typeof attach> | undefined;
  let draining: Promise<void> | undefined;
  let media: Media | undefined;
  function attach(sources: Wave4OwnerSources, epoch: number, originalLease: Lease, originalOwner: Owner) {
    const life = new AbortController();
    const calls = new Set<Promise<unknown>>();
    const requests = new WeakMap<Request, Wave4Scope>();
    const documents = new WeakMap<DocumentRegistration, MediaDocument>();
    const verify = () => {
      life.signal.throwIfAborted();
      const owner = ports.readOwnerStamp();
      if (epoch !== next || !sources.current() || ports.isOwnerBoundaryPending() ||
          owner.dataOwnerId !== originalOwner.dataOwnerId || owner.ownerGeneration !== originalOwner.ownerGeneration ||
          ports.admission() !== originalLease) retired();
      if (typeof originalLease.assertDeliveryCurrent === 'function') originalLease.assertDeliveryCurrent();
      else originalLease.assertCurrent();
    };
    const deliveryLease = { assertCurrent: verify };
    let documentGeneration = 0;
    const im = createOfficialAndTeammateRuntime(sources.im, verify);
    function scope(req: Request) {
      verify();
      if (getDeviceLinkInvokeContext() || req.caller !== 'local' || req.nativeHostInstance !== ports.instanceId || !req.callerDocument ||
          !req.assertCallerAuthorized || req.owner.dataOwnerId !== originalOwner.dataOwnerId ||
          req.owner.ownerGeneration !== originalOwner.ownerGeneration) return null;
      const existing = requests.get(req);
      if (existing) { existing.assertCurrent(); return existing; }
      const captured = ports.captureDocument(req, deliveryLease);
      if (!captured) return null;
      const registration = captured.registration;
      if (registration.document !== req.callerDocument || registration.owner.dataOwnerId !== originalOwner.dataOwnerId ||
          registration.owner.ownerGeneration !== originalOwner.ownerGeneration) return null;
      let doc = documents.get(registration);
      if (!doc) {
        const signal = AbortSignal.any([life.signal, registration.signal]);
        doc = { owner: originalOwner, documentId: registration.document, identity: registration,
          generation: ++documentGeneration, signal, assertCurrent() { signal.throwIfAborted(); verify(); } };
        documents.set(registration, doc);
      }
      const hold = ports.profileHoldGeneration();
      const signal = AbortSignal.any([captured.signal, life.signal]);
      const deliver = () => { signal.throwIfAborted(); verify(); captured.assertCurrent(); };
      const write = () => {
        deliver();
        ports.assertWritable();
        if (ports.profileHoldGeneration() !== hold) retired();
        originalLease.assertCurrent();
      };
      const result = { registration, document: doc, signal, assertCurrent: deliver, assertBeforeCommit: write };
      requests.set(req, result);
      return result;
    }
    const sessionLease = { profile: originalLease.profile, assertCurrent: verify };
    const worktree = ports.git;
    const review = worktree && bindGitReviewWriteSource(() => ({
      sessionControl: { profile: originalLease.profile, current: () => sessionLease },
      heldReason() { originalLease.assertCurrent(); ports.assertWritable(); return ports.heldReason(); },
      holdGeneration: ports.profileHoldGeneration, readOwner: ports.readOwnerStamp,
      isOwnerBoundaryPending: ports.isOwnerBoundaryPending, getWorktree: worktree.getWorktree,
      isTurnRunning(id) {
        const maker = ports.maker();
        if (!maker) retired();
        return worktree.isTurnRunning(id) || maker.getSession(id)?.isTurnRunning() === true;
      },
    }));
    const terminate = createAgentTerminationExecutor<Request>({ profileDir: ports.profileDir,
      admission: ports.admission, captureDocument: req => scope(req)?.assertBeforeCommit ?? null });
    function capture(req: Request) {
      const grant = scope(req);
      if (!grant) return null;
      const run = async <T>(operation: () => T | Promise<T>) => {
        grant.assertBeforeCommit();
        const result = Promise.resolve().then(() => { grant.assertBeforeCommit(); return operation(); });
        calls.add(result);
        try {
          const value = await result;
          grant.assertCurrent();
          return value;
        } finally { calls.delete(result); }
      };
      const serviceReceipt = (current: () => boolean) => {
        const deliver = () => { grant.assertCurrent(); if (!current()) retired(); };
        req.registerReplyCheck!(() => { try { deliver(); return true; } catch { return false; } });
        return deliver;
      };
      const worker = (name: 'archive' | 'acknowledgeDone', payload: unknown) => {
        const orca = ports.orca(), maker = ports.maker();
        if (!orca || !maker || orca.workerRolesOwnerId !== originalOwner.dataOwnerId) retired();
        const deliver = serviceReceipt(() => ports.orca() === orca && ports.maker() === maker);
        const write = () => { grant.assertBeforeCommit(); deliver(); };
        return run(async () => {
          const result = await createOrcaWorkerLifecycleCommands(orca.workerLifecyclePorts(write, deliver))[name](payload);
          deliver();
          return result;
        });
      };
      return {
        scope: grant,
        rotate: () => run(() => sources.rotate({ signal: grant.signal, assertBeforeCommit: grant.assertBeforeCommit })),
        git: (channel: GitReviewSourceWrite, payload: unknown) => run(async () => {
          if (!review || !worktree || !Object.hasOwn(review.handlers, channel)) retired();
          const original = worktree.getWorktree(), maker = ports.maker();
          if (!maker || !original) retired();
          const deliver = serviceReceipt(() => ports.maker() === maker && worktree.getWorktree() === original);
          const result = await review.handlers[channel]([payload], { ...req, signal: grant.signal, assertCallerAuthorized: deliver });
          deliver();
          return result;
        }),
        terminate: (payload: unknown) => run(() => terminate(req, payload, grant.signal)),
        acknowledgeDone: (payload: unknown) => worker('acknowledgeDone', payload),
        archive: (payload: unknown) => worker('archive', payload),
        official: () => im.official(grant),
        teammate: () => im.teammate(grant),
        captureMedia() {
          grant.assertCurrent();
          if (!media) return null;
          media.enrollDocument(grant.document);
          return media.capture(req);
        },
        operation(area: ExternalArea, name: string) {
          grant.assertCurrent();
          const factory = sources.extensions?.[area];
          const op = factory?.(name, req, grant);
          return op && ((payload: unknown) => run(() => {
            if (sources.extensions?.[area] !== factory) retired();
            return op(payload);
          }));
        },
      };
    }
    return { capture, async close() {
      life.abort();
      const results = await Promise.allSettled([review?.drain(), im.close(), ...calls]);
      for (const result of results.slice(0, 2)) if (result.status === 'rejected') throw result.reason;
    } };
  }
  function retire() {
    ++next;
    const prior = active;
    active = undefined;
    if (prior) {
      const closing = prior.close();
      draining = closing;
      void closing.then(() => { if (draining === closing) draining = undefined; }, () => {});
    }
    return draining ?? Promise.resolve();
  }
  return {
    async beginStartup() {
      const closing = retire();
      const epoch = next;
      await closing;
      return (sources: Wave4OwnerSources) => {
        if (epoch !== next || active) return;
        const lease = ports.admission();
        if (!lease) return;
        if (lease.profile !== realpathSync.native(ports.profileDir)) retired();
        const owner = ports.readOwnerStamp();
        if (!owner.dataOwnerId) return;
        active = attach(sources, epoch, lease, { ...owner });
      };
    },
    capture(req: Request) { return active?.capture(req) ?? null; },
    registerMedia(profile: string, original: Media) {
      if (profile !== ports.profileDir || (media && original !== media)) retired();
      media = original;
    },
    retire,
  };
}
