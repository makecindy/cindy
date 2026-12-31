import { realpathSync } from 'node:fs';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../../assembly/domain-admission.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../../assembly/request-document.js';
import type { PluginOpsPorts } from '../pluginOpsBridge.js';

type Caller = HostIpcHandlerContext;
type Grant = RequestDocumentScope & { assertBeforeCommit(): void };
type Lease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };
type Bridge = Required<Pick<PluginOpsPorts, 'windowForDocument' | 'captureDocument' | 'targetedConfirmations'>>;
type WindowView = NonNullable<ReturnType<Bridge['windowForDocument']>>;
type Confirmations = NonNullable<ReturnType<Bridge['targetedConfirmations']>>;
type Confirm = Parameters<Confirmations['confirmDocument']>[1];
type Install = Parameters<Confirmations['installDocument']>[1];

export interface PluginOriginPorts extends Pick<PluginOpsPorts, 'profileDir' | 'readOwnerStamp'
  | 'profileHoldGeneration' | 'isHeldForDesktop' | 'isOwnerBoundaryPending'> {
  readonly instanceId: string;
  admission(): Lease | null;
  scope(request: Caller): Grant | null;
  targetedConfirmations(): Confirmations | null;
  windowForRegistration?(registration: DocumentRegistration): WindowView | null;
}

export interface PluginOriginView {
  readonly registration: DocumentRegistration;
  readonly owner: HostIpcOwnerStamp;
  readonly callerDocument: string;
  readonly bridge: Readonly<Bridge>;
  assertCurrent(): void;
}

export interface PluginOriginRequest extends RequestDocumentScope {
  readonly view: PluginOriginView;
  readonly captureDeliveryDocument: Bridge['captureDocument'];
  assertBeforeCommit(): void;
  assertDeliveryCurrent(): void;
  confirm(prompt: Confirm): Promise<boolean>;
  install(prompt: Install): Promise<boolean>;
}

function expired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original plugin document required');
}

export function createPluginOriginSource(ports: PluginOriginPorts) {
  const views = new WeakMap<DocumentRegistration, PluginOriginView>();
  const requests = new WeakMap<Caller, PluginOriginRequest>();

  function documentView(registration: DocumentRegistration): PluginOriginView {
    const cached = views.get(registration);
    if (cached) {
      if (cached.registration !== registration) expired();
      cached.assertCurrent();
      return cached;
    }
    const { connection, document, signal } = registration;
    const owner = Object.freeze({ ...registration.owner });
    const instance = ports.instanceId;
    const lease = ports.admission() ?? expired();
    const profile = lease.profile;
    const db = getCurrentDbClientSnapshot();
    if (!instance || !document || typeof connection !== 'symbol' || !owner.dataOwnerId ||
        !db || db.userId !== owner.dataOwnerId) expired();
    const binding = ports.windowForRegistration?.(registration) ?? null;
    const target = binding?.target;
    const frame = target?.document;
    const panel = binding?.panel;
    const replies = target?.replies;

    function current() {
      signal.throwIfAborted();
      if (registration.signal !== signal || registration.connection !== connection || registration.document !== document ||
          !matchesHostIpcOwnerStamp(owner, registration.owner) || !matchesHostIpcOwnerStamp(owner, ports.readOwnerStamp()) ||
          ports.isOwnerBoundaryPending() || ports.instanceId !== instance || ports.admission() !== lease ||
          lease.profile !== profile || realpathSync.native(ports.profileDir) !== profile ||
          getCurrentDbClientSnapshot() !== db) expired();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
      const active = ports.windowForRegistration?.(registration) ?? null;
      if (active !== binding) expired();
      if (active) {
        if (!frame || active.registration !== registration || active.callerDocument !== document ||
            !matchesHostIpcOwnerStamp(owner, active.owner) || active.target !== target ||
            active.target.document !== frame || active.target.replies !== replies || active.panel !== panel) expired();
        active.assertCurrent();
      }
    }
    current();
    const window = target && Object.freeze({ registration, owner, callerDocument: document, target, panel, assertCurrent: current });
    const writers = new WeakMap<AbortSignal, PluginOriginRequest>();
    function writer(scope: RequestDocumentScope) {
      const origin = writers.get(scope.signal);
      if (!origin || scope.registration !== registration) expired();
      scope.assertCurrent();
      return origin;
    }
    const prompts: Confirmations = {
      async confirmDocument(scope, prompt) { return writer(scope).confirm(prompt); },
      async installDocument(scope, prompt) { return writer(scope).install(prompt); },
    };
    Object.freeze(prompts);
    const bridge: Bridge = {
      windowForDocument(id) {
        if (id !== document) return null;
        current();
        return window ?? null;
      },
      captureDocument(caller, replyLease) {
        const origin = requests.get(caller);
        if (!origin || origin.registration !== registration) return null;
        const check = () => { replyLease.assertCurrent(); origin.assertBeforeCommit(); };
        check();
        writers.set(origin.signal, origin);
        return { registration, signal: origin.signal, assertCurrent: check };
      },
      targetedConfirmations() { current(); return ports.targetedConfirmations() ? prompts : null; },
    };
    const view = Object.freeze({ registration, owner, callerDocument: document, bridge: Object.freeze(bridge), assertCurrent: current });
    views.set(registration, view);
    return view;
  }

  return function capture(request: Caller): PluginOriginRequest {
    const cached = requests.get(request);
    if (cached) { cached.assertCurrent(); return cached; }
    const { registerReplyCheck, assertCallerAuthorized, signal: pending, callerDocument } = request;
    if (!callerDocument || request.caller !== 'local' || request.nativeHostInstance !== ports.instanceId ||
        getDeviceLinkInvokeContext() || !registerReplyCheck || !assertCallerAuthorized || !request.onReplyFinished) expired();
    const authorize = assertCallerAuthorized;
    const hold = ports.profileHoldGeneration();
    const held = ports.isHeldForDesktop();
    const lease = ports.admission() ?? expired();
    const grant = ports.scope(request) ?? expired();
    const { registration, signal: lifetime } = grant;
    const view = documentView(registration);
    const signal = AbortSignal.any([pending, lifetime, registration.signal]);
    let admitted: (() => void) | undefined;

    function writable() {
      grant.assertBeforeCommit();
      if (held || ports.isHeldForDesktop() || ports.profileHoldGeneration() !== hold) expired();
      (admitted ??= captureDomainAdmission(ports.profileDir, lease))();
    }
    function original() {
      signal.throwIfAborted();
      grant.assertCurrent();
      authorize();
      view.assertCurrent();
      if (getDeviceLinkInvokeContext() || request.caller !== 'local' || request.nativeHostInstance !== ports.instanceId ||
          request.signal !== pending || grant.signal !== lifetime || grant.registration !== registration ||
          request.callerDocument !== callerDocument || callerDocument !== view.callerDocument ||
          !matchesHostIpcOwnerStamp(view.owner, request.owner) || ports.admission() !== lease) expired();
    }
    function write() { original(); writable(); }
    function deliver() {
      original();
      if (typeof lease.assertDeliveryCurrent !== 'function') writable();
    }
    deliver();
    registerReplyCheck(() => { try { deliver(); return true; } catch { return false; } });

    const confirmations = ports.targetedConfirmations();
    let prompted = false;
    const scope = Object.freeze({ registration, signal, assertCurrent: write });
    async function ask(send: (source: Confirmations) => Promise<boolean>) {
      write();
      if (prompted || !confirmations || ports.targetedConfirmations() !== confirmations) expired();
      prompted = true;
      const allowed = await send(confirmations);
      write();
      if (ports.targetedConfirmations() !== confirmations) expired();
      return allowed === true;
    }
    const origin: PluginOriginRequest = {
      registration, signal, view, assertCurrent: deliver, assertDeliveryCurrent: deliver, assertBeforeCommit: write,
      captureDeliveryDocument(caller, replyLease) {
        if (caller !== request) return null;
        const check = () => { replyLease.assertCurrent(); deliver(); };
        check();
        return { registration, signal, assertCurrent: check };
      },
      confirm: prompt => ask(source => source.confirmDocument(scope, prompt)),
      install: prompt => ask(source => source.installDocument(scope, prompt)),
    };
    requests.set(request, Object.freeze(origin));
    return origin;
  };
}
