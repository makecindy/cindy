import type { HostIpcHandlerContext, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { RelayHandoverProof } from '../../../desktop/src/main/device-link/selfHostedRelayHandoverCore.js';
import type { RelayHostServer, RelayHostStopResult } from '../../../desktop/src/main/device-link/selfHostedRelayHostRunnerCore.js';
import type { DocumentRegistration, RequestDocumentScope } from '../assembly/request-document.js';
import type {
  HostRelayHandBackResult,
  HostRelayHandoverStatus,
  HostRelayHostAdmission,
  HostRelayTakeOverResult,
} from './selfHostedRelayHostCore.js';
import type { HostRelayRuntime } from './selfHostedRelayStateCore.js';

export interface HostRelayOwnedHost<T extends RelayHostServer> {
  takeOver(ctx: HostIpcHandlerContext, proof: RelayHandoverProof | null | undefined, options: { port: number }):
    Promise<HostRelayTakeOverResult<T>>;
  handBack(handoverId: string, origin: DocumentRegistration): Promise<HostRelayHandBackResult>;
  revalidate(): boolean;
  handoverStatus(): HostRelayHandoverStatus;
  stop(): Promise<RelayHostStopResult>;
  holdsLock(): boolean;
}

export type HostRelayOwnerRetirement = 'owner-changed' | 'held' | 'shutdown';

export interface HostRelayOwnerPorts<T extends RelayHostServer> {
  owner(): HostIpcOwnerStamp | null;
  ownerBoundaryPending(): boolean;
  holdGeneration(): unknown;
  isHeldForDesktop(): boolean;
  remote(): boolean;
  captureDocument(ctx: HostIpcHandlerContext): RequestDocumentScope | null;
  createHost(input: {
    owner: string;
    admission: HostRelayHostAdmission;
    onRetired(event: { handoverId: string; reason: string; returned: HostRelayHandBackResult }): void;
  }): HostRelayOwnedHost<T>;
  bundledRelayVersion?(): string | null;
  onRetired?(event: { owner: string; reason: string; result: RelayHostStopResult | HostRelayHandBackResult }): void;
}

interface Running {
  readonly handoverId: string;
  readonly generation: number;
  readonly signal: AbortSignal;
  runtime: HostRelayRuntime | null;
}

interface Entry<T extends RelayHostServer> {
  readonly owner: HostIpcOwnerStamp;
  readonly hold: unknown;
  readonly host: HostRelayOwnedHost<T>;
  readonly retired: AbortController;
  running: Running | null;
  stopping: Promise<RelayHostStopResult> | null;
}

const IDLE_AGENT_NET = Object.freeze({
  identityRefused: () => false,
  reenrollmentApprovalRequired: () => false,
  refusalReason: () => null,
  identityUnreadable: () => false,
  sharingVaultUnreadable: () => false,
  active: () => false,
});

function sameOwner(left: HostIpcOwnerStamp | null | undefined, right: HostIpcOwnerStamp | null | undefined) {
  return !!left && !!right && !!left.dataOwnerId && left.dataOwnerId === right.dataOwnerId &&
    left.ownerGeneration === right.ownerGeneration;
}

export function createHostRelayOwner<T extends RelayHostServer>(ports: HostRelayOwnerPorts<T>) {
  let current: Entry<T> | null = null;
  let disposed = false;
  const retiring = new Set<Promise<RelayHostStopResult>>();
  const listeners = new Set<() => void>();
  let notifying = false;

  function changed() {
    if (notifying) return;
    notifying = true;
    queueMicrotask(() => {
      notifying = false;
      for (const listener of [...listeners]) {
        try { listener(); } catch { continue; }
      }
    });
  }

  function settled(): HostIpcOwnerStamp | null {
    if (disposed || ports.ownerBoundaryPending() || ports.isHeldForDesktop()) return null;
    let owner: HostIpcOwnerStamp | null;
    try { owner = ports.owner(); } catch { return null; }
    return owner?.dataOwnerId ? { ...owner } : null;
  }

  function retire(entry: Entry<T>, reason: HostRelayOwnerRetirement | string) {
    if (current === entry) current = null;
    if (entry.stopping) return entry.stopping;
    entry.retired.abort();
    entry.running = null;
    const stopping = entry.host.stop();
    entry.stopping = stopping;
    retiring.add(stopping);
    void stopping.then(result => {
      ports.onRetired?.({ owner: entry.owner.dataOwnerId!, reason, result });
    }, () => undefined).finally(() => {
      retiring.delete(stopping);
      changed();
    });
    changed();
    return stopping;
  }

  function retirement(): HostRelayOwnerRetirement {
    if (disposed) return 'shutdown';
    return ports.isHeldForDesktop() ? 'held' : 'owner-changed';
  }

  function create(owner: HostIpcOwnerStamp, hold: unknown): Entry<T> {
    const ownerId = owner.dataOwnerId!;
    const retired = new AbortController();
    let entry: Entry<T> | null = null;
    const admission: HostRelayHostAdmission = {
      readOwnerStamp: () => {
        try { return ports.owner(); } catch { return null; }
      },
      isOwnerBoundaryPending: () => ports.ownerBoundaryPending(),
      profileHoldGeneration: () => ports.holdGeneration(),
      isHeldForDesktop: () => ports.isHeldForDesktop(),
      captureDocument: ctx => (retired.signal.aborted || ports.remote() ? null : ports.captureDocument(ctx)),
    };
    const host = ports.createHost({
      owner: ownerId,
      admission,
      onRetired(event) {
        if (entry?.running?.handoverId === event.handoverId) entry.running = null;
        ports.onRetired?.({ owner: ownerId, reason: event.reason, result: event.returned });
        changed();
      },
    });
    entry = { owner, hold, host, retired, running: null, stopping: null };
    return entry;
  }

  function sync(): Entry<T> | null {
    const owner = settled();
    const hold = owner ? ports.holdGeneration() : null;
    if (current && (!owner || !sameOwner(current.owner, owner) || current.hold !== hold)) retire(current, retirement());
    if (!owner) return null;
    current ??= create(owner, hold);
    return current;
  }

  function admit(ctx: HostIpcHandlerContext): Entry<T> {
    if (ctx.caller !== 'local' || ports.remote()) throwIpcError('PERMISSION_DENIED', 'The local relay is handed over only on this computer');
    const entry = sync();
    if (!entry) throwIpcError('PRECONDITION_FAILED', 'The relay account is not ready on this Host');
    if (!sameOwner(ctx.owner, entry.owner)) throwIpcError('OWNER_CHANGED', 'Relay account changed');
    return entry;
  }

  async function takeOver(ctx: HostIpcHandlerContext, proof: RelayHandoverProof | null | undefined,
    options: { port: number }): Promise<HostRelayTakeOverResult<T>> {
    const entry = admit(ctx);
    const result = await entry.host.takeOver(ctx, proof, options);
    if (result.status === 'running') {
      if (current !== entry || entry.retired.signal.aborted) {
        await retire(entry, 'owner-changed');
        return { status: 'window-retired' };
      }
      const signal = AbortSignal.any([entry.retired.signal, result.lease.signal]);
      const running: Running = { handoverId: result.lease.handoverId, generation: result.lease.generation, signal, runtime: null };
      entry.running = running;
      signal.addEventListener('abort', () => {
        if (entry.running === running) entry.running = null;
        changed();
      }, { once: true });
      changed();
    }
    return result;
  }

  async function handBack(ctx: HostIpcHandlerContext, handoverId: string): Promise<HostRelayHandBackResult> {
    const entry = admit(ctx);
    const document = ports.captureDocument(ctx);
    if (!document) throwIpcError('PRECONDITION_FAILED', 'Original relay window required');
    const result = await entry.host.handBack(handoverId, document.registration);
    if (entry.running?.handoverId === handoverId && result.status === 'returned') entry.running = null;
    changed();
    return result;
  }

  function runtime(ownerId: string): HostRelayRuntime | null {
    const entry = sync();
    const running = entry?.running;
    if (!entry || !running || entry.owner.dataOwnerId !== ownerId || running.signal.aborted) return null;
    if (!entry.host.revalidate() || !entry.host.holdsLock()) return null;
    const status = entry.host.handoverStatus();
    if (status.status !== 'record' || status.handoverId !== running.handoverId || !status.live) return null;
    running.runtime ??= {
      owner: ownerId,
      generation: running.generation,
      signal: running.signal,
      facts: () => ({
        hostRunning: entry.running === running && !running.signal.aborted, hostError: null, joinLink: null,
        pendingRequests: [], tenants: null, join: { status: 'idle' }, deployJob: null, accountRelays: [],
      }),
      agentNet: IDLE_AGENT_NET,
      connectionIssue: () => null,
      bundledRelayVersion: () => ports.bundledRelayVersion?.() ?? null,
      onChange(listener) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    };
    return running.runtime;
  }

  function status(): HostRelayHandoverStatus | null {
    return sync()?.host.handoverStatus() ?? null;
  }

  function revalidate() {
    const entry = sync();
    if (entry?.running && !entry.host.revalidate()) changed();
  }

  function retireCurrent(reason: HostRelayOwnerRetirement): Promise<RelayHostStopResult[]> {
    if (current) retire(current, reason);
    return Promise.all([...retiring].map(stopping => stopping.catch((): RelayHostStopResult => 'unconfirmed')));
  }

  async function dispose(): Promise<RelayHostStopResult[]> {
    disposed = true;
    const settledStops = await retireCurrent('shutdown');
    listeners.clear();
    return settledStops;
  }

  return {
    takeOver,
    handBack,
    runtime,
    status,
    revalidate,
    retire: retireCurrent,
    dispose,
    onChange(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    current: () => current?.owner ?? null,
    retiring: () => retiring.size,
  };
}

export type HostRelayOwner<T extends RelayHostServer> = ReturnType<typeof createHostRelayOwner<T>>;
