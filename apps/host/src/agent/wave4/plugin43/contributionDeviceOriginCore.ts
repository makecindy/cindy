import { isScopedPeer } from '@cindy/device-link';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { ActiveAppSession } from '../../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../../provisional-session-commit.js';
import type { HostPluginContribRuntime } from '../pluginContribRuntime.js';

export interface ContributionDeviceCaller {
  readonly peer: string;
  current(): boolean;
  visible(): boolean;
}

export interface ContributionDeviceLink {
  readonly peer: string;
  readonly connection: symbol;
  readonly signal: AbortSignal;
}

export interface ContributionDeviceOriginPorts {
  assertSource?(caller: ContributionDeviceCaller): void;
  authority: HostTaskWriteAdmissionDeps;
  admission(): (AdmissionLease & { assertDeliveryCurrent(): void }) | null;
  runtime(): HostPluginContribRuntime | null;
  session(): ActiveAppSession;
  ownerScopeKey(): string | null;
}

interface LinkEntry {
  readonly link: ContributionDeviceLink;
  readonly controller: AbortController;
  readonly current: () => boolean;
  readonly owner: HostIpcOwnerStamp;
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original contribution executor unavailable');
}

export function assertContributionDeviceSource(caller: ContributionDeviceCaller): void {
  const source = getDeviceLinkInvokeContext();
  if (!source || source.controllerDeviceId !== caller.peer || source.sharedTask || isScopedPeer(caller.peer))
    throwIpcError('PERMISSION_DENIED', 'An authorized same-account device link is required');
  if (!caller.visible()) unavailable();
}

export function createContributionDeviceOrigins(ports: ContributionDeviceOriginPorts) {
  const assertSource = ports.assertSource ?? assertContributionDeviceSource;
  const links = new Map<string, LinkEntry>();
  let disposed = false;

  function sameOwner(owner: HostIpcOwnerStamp): boolean {
    if (ports.authority.isOwnerBoundaryPending()) return false;
    const now = ports.authority.readOwnerStamp();
    return now.dataOwnerId === owner.dataOwnerId && now.ownerGeneration === owner.ownerGeneration;
  }

  function alive(entry: LinkEntry): boolean {
    try { return !disposed && entry.current() && sameOwner(entry.owner); }
    catch { return false; }
  }

  function drop(peer: string, entry: LinkEntry) {
    if (links.get(peer) === entry) links.delete(peer);
    entry.controller.abort();
  }

  function sweep(): void {
    for (const [peer, entry] of [...links]) if (!alive(entry)) drop(peer, entry);
  }

  function capture(caller: ContributionDeviceCaller) {
    if (disposed) unavailable();
    sweep();
    assertSource(caller);
    if (!caller.current()) unavailable();
    const lease = ports.admission() ?? unavailable();
    const runtime = ports.runtime() ?? unavailable();
    const key = ports.ownerScopeKey();
    const session = { ...ports.session() };
    const stamp = ports.authority.isOwnerBoundaryPending() ? null : ports.authority.readOwnerStamp();
    const db = getCurrentDbClientSnapshot();
    if (!key || !stamp?.dataOwnerId || !db || db.userId !== stamp.dataOwnerId ||
        session.dataOwnerId !== stamp.dataOwnerId || session.generation !== stamp.ownerGeneration) unavailable();
    const owner: HostIpcOwnerStamp = { dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration };
    let entry = links.get(caller.peer);
    if (!entry) {
      const controller = new AbortController();
      entry = { link: Object.freeze({ peer: caller.peer, connection: Symbol(caller.peer), signal: controller.signal }),
        controller, current: caller.current, owner };
      links.set(caller.peer, entry);
    }
    const bound = entry;
    const snapshot = db;
    const database = snapshot.client.drizzle;
    const writable = captureHostTaskWriteAdmission(ports.authority, { owner });

    function delivery() {
      assertHostTaskOwner(ports.authority, owner);
      lease.assertDeliveryCurrent();
      const now = ports.session();
      if (disposed || bound.controller.signal.aborted || links.get(caller.peer) !== bound || !caller.visible() ||
          now.dataOwnerId !== session.dataOwnerId || now.generation !== session.generation || now.mode !== session.mode ||
          ports.ownerScopeKey() !== key || ports.runtime() !== runtime || ports.admission() !== lease ||
          getCurrentDbClientSnapshot() !== snapshot || snapshot.client.drizzle !== database) unavailable();
    }
    function admit() {
      delivery();
      if (!caller.current() || !bound.current()) unavailable();
      writable();
      lease.assertCurrent();
    }
    admit();
    return { link: bound.link, runtime, owner, admit, delivery };
  }

  return {
    capture,
    assertSource,
    sweep,
    dispose(): void {
      disposed = true;
      for (const [peer, entry] of [...links]) drop(peer, entry);
    },
  };
}
