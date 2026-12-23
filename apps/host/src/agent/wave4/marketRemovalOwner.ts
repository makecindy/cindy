import { realpathSync } from 'node:fs';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot, onCurrentDbClientInstalled } from '../../../../desktop/src/main/localDb/client/current.js';
import type { PluginMarketLedger } from '../../../../desktop/src/main/plugin-market/ledger.js';
import type { PluginMarketService } from '../../../../desktop/src/main/plugin-market/service.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';

const available = 'plugin-market:removal-notice-available';
type Lease = AdmissionLease & { assertDeliveryCurrent(): void };
type Source = {
  readonly service: PluginMarketService;
  readonly ledger: PluginMarketLedger;
  readonly owner: HostIpcOwnerStamp;
  readonly retired: AbortSignal;
  current(): boolean;
  onSnapshotSettled(listener: (source: PluginMarketService) => void): () => void;
};

export interface MarketRemovalPorts {
  runtime(): Source | null;
  admission(): Lease | null;
  authority: HostTaskWriteAdmissionDeps;
  captureDocument(ctx: HostIpcHandlerContext, lease: { assertCurrent(): void }): RequestDocumentScope | null;
  publish(target: DocumentRegistration, channel: typeof available, payload: undefined): void;
}

type Binding = {
  source: Source;
  ledger: PluginMarketLedger;
  owner: HostIpcOwnerStamp;
  lease: Lease;
  db: NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>;
  active: boolean;
};
const bindings = new WeakMap<PluginMarketService, Binding>();

function changed(): never {
  return throwIpcError('PRECONDITION_FAILED', 'Plugin market removal context changed');
}

export function createMarketRemovalFeed() {
  const listeners = new Set<(service: PluginMarketService) => void>();
  return {
    onSnapshotSettled(listener: (service: PluginMarketService) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async observe<T>(origin: PluginMarketService, snapshot: Promise<T>): Promise<T> {
      try { return await snapshot; }
      finally {
        for (const listener of [...listeners]) listener(origin);
      }
    },
  };
}

export function createMarketRemovalOwner(ports: MarketRemovalPorts) {
  const source = ports.runtime() ?? changed();
  const { service, ledger, retired } = source;
  const lease = ports.admission() ?? changed();
  const db = getCurrentDbClientSnapshot() ?? changed();
  const owner = Object.freeze({ ...getActiveDataOwnerPushStamp() });
  const previous = bindings.get(service);
  if (!ledger || !owner.dataOwnerId || owner.dataOwnerId !== db.userId ||
      previous && (previous.active || previous.source !== source || previous.ledger !== ledger ||
        previous.lease !== lease || previous.db !== db || !matchesHostIpcOwnerStamp(previous.owner, owner))) changed();
  const binding = { source, ledger, owner, lease, db, active: true };
  const listeners = new Map<DocumentRegistration, () => void>();
  const releases: Array<() => void> = [];
  let tail = Promise.resolve();

  function close() {
    if (!binding.active) return;
    binding.active = false;
    for (const stop of listeners.values()) stop();
    retired.removeEventListener('abort', close);
    for (const release of releases.splice(0)) release();
  }

  function current() {
    try {
      if (!binding.active || retired.aborted || ports.runtime() !== source || source.retired !== retired ||
          source.service !== service || source.ledger !== ledger || !source.current() ||
          ports.admission() !== lease || lease.profile !== realpathSync.native(getUserDataDir()) ||
          getCurrentDbClientSnapshot() !== db || isAppSessionBoundaryPending() || ports.authority.isOwnerBoundaryPending() ||
          !matchesHostIpcOwnerStamp(owner, source.owner) || !matchesHostIpcOwnerStamp(owner, getActiveDataOwnerPushStamp()) ||
          !matchesHostIpcOwnerStamp(owner, ports.authority.readOwnerStamp())) changed();
      lease.assertDeliveryCurrent();
    } catch (error) {
      close();
      throw error;
    }
  }

  function notify(target: DocumentRegistration) {
    if (!listeners.has(target) || target.signal.aborted || !matchesHostIpcOwnerStamp(target.owner, owner)) return;
    current();
    if (service.hasPendingRemovalNotice()) ports.publish(target, available, undefined);
  }

  function settled(origin: PluginMarketService) {
    if (origin !== service || !binding.active) return;
    for (const registration of [...listeners.keys()]) {
      try { notify(registration); }
      catch { listeners.get(registration)?.(); }
    }
  }

  current();
  service.hasPendingRemovalNotice();
  bindings.set(service, binding);
  try {
    retired.addEventListener('abort', close, { once: true });
    releases.push(onCurrentDbClientInstalled(close), onAppSessionInvalidated(close));
    const unsubscribe = source.onSnapshotSettled(settled);
    if (!binding.active) { unsubscribe(); changed(); }
    releases.push(unsubscribe);
    current();
  } catch (error) {
    close();
    throw error;
  }

  function capture(ctx: HostIpcHandlerContext) {
    current();
    if (getDeviceLinkInvokeContext() || ctx.caller !== 'local' || !ctx.callerDocument || !ctx.assertCallerAuthorized ||
        !ctx.registerReplyCheck || !ctx.onReplyFinished || !matchesHostIpcOwnerStamp(ctx.owner, owner)) changed();
    const life = getHostDocumentLifetime(ctx);
    const scope = ports.captureDocument(ctx, { assertCurrent: current }) ?? changed();
    const { registration, signal } = scope;
    const deliver = () => {
      current();
      if (signal.aborted || registration.signal.aborted || scope.registration !== registration ||
          registration.document !== ctx.callerDocument || getHostDocumentLifetime(ctx) !== life || life.aborted ||
          !matchesHostIpcOwnerStamp(registration.owner, owner) || !matchesHostIpcOwnerStamp(ctx.owner, owner)) changed();
      scope.assertCurrent();
    };
    deliver();
    ctx.registerReplyCheck(() => {
      try { deliver(); return true; } catch { return false; }
    });
    return { registration, life, deliver };
  }

  function subscribe(ctx: HostIpcHandlerContext) {
    const { registration, life } = capture(ctx);
    listeners.get(registration)?.();
    const signal = AbortSignal.any([life, registration.signal]);
    const stop = () => {
      signal.removeEventListener('abort', stop);
      if (listeners.get(registration) === stop) listeners.delete(registration);
    };
    signal.addEventListener('abort', stop, { once: true });
    listeners.set(registration, stop);
    try { notify(registration); }
    catch (error) { stop(); throw error; }
    return stop;
  }

  async function consumeRemovalNotice(ctx: HostIpcHandlerContext) {
    const { deliver } = capture(ctx);
    const admit = captureHostTaskWriteAdmission(ports.authority, { owner, signal: ctx.signal });
    const write = () => {
      admit();
      lease.assertCurrent();
      deliver();
    };
    write();
    const task = tail.then(() => {
      write();
      return service.consumeRemovalNotice();
    });
    tail = task.then(() => undefined, () => undefined);
    const receipt = await task;
    deliver();
    return receipt;
  }

  return { consumeRemovalNotice, subscribe, close };
}
