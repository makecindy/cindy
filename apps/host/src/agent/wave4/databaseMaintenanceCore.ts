import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { onAppSessionInvalidated } from '../../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot, onCurrentDbClientInstalled } from '../../../../desktop/src/main/localDb/client/current.js';
import type { LocalDbMaintenanceIpcDeps } from '../../../../desktop/src/main/localDb/ipc/maintenance.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DbSlimmingScanInput } from '../../../../desktop/src/shared/localDbMaintenance.js';
import type { RequestDocumentScope } from '../../assembly/request-document.js';
import type { HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';
import { createDatabaseScanGrants } from './databaseScanGrants.js';

type DeliveryLease = AdmissionLease & { assertDeliveryCurrent(): void };

export interface HostDatabaseMaintenancePorts {
  readonly authority: HostTaskWriteAdmissionDeps;
  readonly admission: () => AdmissionLease | null;
  readonly captureDocument: (context: HostIpcHandlerContext) => RequestDocumentScope | null;
  readonly isHeld: () => boolean;
  readonly subscribeHold?: (listener: () => void) => () => void;
  readonly scanDatabase?: LocalDbMaintenanceIpcDeps['scanDatabase'];
}

interface ActiveSlot {
  readonly ownerId: string;
  readonly ownerGeneration: number;
  readonly lease: DeliveryLease;
  readonly database: NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>;
  readonly retirement: AbortController;
  readonly grants: ReturnType<typeof createDatabaseScanGrants>;
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Database maintenance runtime unavailable');
}

export function createHostDatabaseMaintenanceRuntime(ports: HostDatabaseMaintenancePorts) {
  const leaseViews = new WeakMap<AdmissionLease, DeliveryLease>();
  let active: ActiveSlot | null = null;
  let draining: Promise<void> | undefined;
  let disposed = false;

  function deliveryLease(): DeliveryLease | null {
    const raw = ports.admission();
    if (!raw) return null;
    let view = leaseViews.get(raw);
    if (!view) {
      const candidate = raw as AdmissionLease & { assertDeliveryCurrent?: () => void };
      view = {
        profile: raw.profile,
        release() {
          raw.release();
        },
        assertCurrent() {
          raw.assertCurrent();
        },
        assertDeliveryCurrent() {
          if (typeof candidate.assertDeliveryCurrent === 'function') candidate.assertDeliveryCurrent();
          else raw.assertCurrent();
        },
      };
      leaseViews.set(raw, view);
    }
    return view;
  }

  function retire(): Promise<void> {
    const prior = active;
    active = null;
    if (!prior) return draining ?? Promise.resolve();
    prior.retirement.abort();
    const closing = prior.grants.drain().catch(() => undefined);
    draining = closing;
    const clear = () => {
      if (draining === closing) draining = undefined;
    };
    void closing.then(clear, clear);
    return closing;
  }

  const offSession = onAppSessionInvalidated(() => {
    void retire();
  });
  const offDb = onCurrentDbClientInstalled(() => {
    void retire();
  });
  const offHold = ports.subscribeHold?.(() => {
    void retire();
  });

  function ensureSlot(): ActiveSlot {
    if (disposed || ports.isHeld() || ports.authority.isOwnerBoundaryPending()) unavailable();
    const stamp = ports.authority.readOwnerStamp();
    const ownerId = stamp.dataOwnerId;
    const lease = deliveryLease();
    const database = getCurrentDbClientSnapshot();
    if (!ownerId || !lease || !database || database.userId !== ownerId) unavailable();
    if (
      active
      && active.ownerId === ownerId
      && active.ownerGeneration === stamp.ownerGeneration
      && active.lease === lease
      && active.database === database
      && !active.retirement.signal.aborted
    ) {
      return active;
    }
    if (active) void retire();
    const retirement = new AbortController();
    const grants = createDatabaseScanGrants({
      authority: ports.authority,
      admission: () => (disposed || ports.isHeld() ? null : deliveryLease()),
      ownerLeaseRetired: retirement.signal,
      scanDatabase: ports.scanDatabase,
      captureDocument(ctx, readOwner, leaseCheck) {
        const scope = ports.captureDocument(ctx);
        if (!scope) return null;
        const assertCurrent = () => {
          const live = readOwner();
          if (
            !live?.dataOwnerId
            || live.dataOwnerId !== scope.registration.owner.dataOwnerId
            || live.ownerGeneration !== scope.registration.owner.ownerGeneration
          ) {
            throwIpcError('PRECONDITION_FAILED', 'Request document retired');
          }
          scope.assertCurrent();
          leaseCheck?.assertCurrent();
        };
        assertCurrent();
        return { registration: scope.registration, signal: scope.signal, assertCurrent };
      },
      confirm: async () => false,
    });
    const created: ActiveSlot = {
      ownerId,
      ownerGeneration: stamp.ownerGeneration,
      lease,
      database,
      retirement,
      grants,
    };
    active = created;
    return created;
  }

  return {
    async scan(input: unknown, ctx: HostIpcHandlerContext) {
      const slot = ensureSlot();
      return slot.grants.scan(input as DbSlimmingScanInput, ctx);
    },
    get pendingGrants() {
      return active?.grants.pendingGrants ?? 0;
    },
    drain: retire,
    async dispose() {
      if (disposed) return draining ?? Promise.resolve();
      disposed = true;
      offSession();
      offDb();
      offHold?.();
      await retire();
    },
  };
}
