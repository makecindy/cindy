import { AsyncLocalStorage } from 'node:async_hooks';
import type { createMaintenanceServices } from '../maintenance-services.js';
import type { createHostConfirmations } from '../../host-confirmations.js';
import type { createHostModelAccess } from '../../agent/model-access.js';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { RequestDocumentScope } from '../request-document.js';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { createLogger } from '../../../../desktop/src/main/logger.js';
import type { User as AccountUser } from '../../../../desktop/src/shared/authUser.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { createInputQueue } from '../../agent/input-queue.mjs';
import type { createOwnerBoundaryStop } from '../../agent/owner-boundary.ts';
import type { createHostWriteAdmission, createProfileHoldNotifier } from '../../agent/profile-hold.js';
import type { createProviderCatalog } from '../../agent/providers.mjs';
import type { createHostAgentGraph } from '../../agent/runtime.js';
import type { SessionControlAdmission } from '../../agent/session-control-admission.js';
import type { createEventHub } from '../../events.mjs';
import type { createHostMessageStore } from '../../message-store.js';
import type { createHostServerApi } from '../../server-api.js';
import type { createHostSshRuntime } from '../../ssh/runtime.js';
import type { HostAssemblySources } from '../context.js';

export interface SharedWiringServices {
  readonly pluginSkillProjection: import('../../../../desktop/src/main/scheduler-host/hookCommandCore.js').PluginSkillProjectionRemapTarget | undefined;
  readonly captureMaintenance: ReturnType<typeof createMaintenanceServices>['capture'];
  captureDocument(context: HostIpcHandlerContext): RequestDocumentScope | null;
  readonly targetedConfirmations: Pick<ReturnType<typeof createHostConfirmations>, 'confirmDocument' | 'installDocument'> | null;
  readonly modelAccessSync: Pick<ReturnType<typeof createHostModelAccess>['sync'], 'rotate'> | null;
  readonly account: { authenticated: boolean; realm: string | null };
  readonly accountUser: AccountUser | null;
  readonly admission: AdmissionLease | null;
  readonly agentGraph: ReturnType<typeof createHostAgentGraph> | null;
  readonly currentGateway: NonNullable<HostAssemblySources['learn']>['readGateway'];
  readonly documentScope: { readonly signal: AbortSignal; assertCurrent(): void } | null;
  readonly eventHub: ReturnType<typeof createEventHub>;
  readonly hostLog: ReturnType<typeof createLogger>;
  readonly hostSsh: ReturnType<typeof createHostSshRuntime> | null;
  readonly hostWriteRefusal: ReturnType<typeof createHostWriteAdmission>['reason'];
  readonly inputQueue: ReturnType<typeof createInputQueue>;
  readonly insertSessionMessage: ReturnType<typeof createHostMessageStore>;
  readonly listProviders: ReturnType<typeof createProviderCatalog>;
  readonly ownerBoundary: ReturnType<typeof createOwnerBoundaryStop>;
  readonly profileDir: string;
  readonly profileHolds: ReturnType<typeof createProfileHoldNotifier>;
  readonly readSessionOwnerStamp: () => HostIpcOwnerStamp | null;
  readonly runtime: HostAssemblySources['runtime'] & { readonly state: string };
  readonly serverApi: ReturnType<typeof createHostServerApi>;
  readonly sessionControlAdmission: SessionControlAdmission | undefined;
  readonly taskWriteAdmission: HostAssemblySources['localDbAdmission'];
}

type SessionLease = NonNullable<ReturnType<SessionControlAdmission['current']>> & { assertDeliveryCurrent?(): void };

export function createSessionControlAdmission(
  lease: Pick<AdmissionLease, 'profile' | 'assertCurrent'> & { assertDeliveryCurrent?(): void } | null | undefined,
  readOwner: () => HostIpcOwnerStamp | null,
  onInvalidated: (listener: () => void) => () => void,
): (SessionControlAdmission & { dispose(): void }) | undefined {
  if (!lease) return undefined;
  let epoch: { readonly key: string; readonly lease: SessionLease } | null = null;
  let closed = false;
  const ownerKey = () => {
    const owner = readOwner();
    return owner?.dataOwnerId ? `${owner.ownerGeneration}\u0000${owner.dataOwnerId}` : null;
  };
  const stopListening = onInvalidated(() => { epoch = null; });
  return {
    profile: lease.profile,
    dispose() {
      closed = true;
      epoch = null;
      stopListening();
    },
    current() {
      const key = closed ? null : ownerKey();
      if (key === null) return epoch = null;
      if (epoch?.key === key) return epoch.lease;
      const checkOwner = () => {
        if (epoch?.lease !== issued || ownerKey() !== key) {
          if (epoch?.lease === issued) epoch = null;
          throwIpcError('PRECONDITION_FAILED', 'Session writer lease retired');
        }
      };
      const issued: SessionLease = {
        profile: lease.profile,
        assertCurrent() {
          checkOwner();
          lease.assertCurrent();
        },
        assertDeliveryCurrent() {
          checkOwner();
          if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
          else lease.assertCurrent();
        },
      };
      epoch = { key, lease: issued };
      return issued;
    },
  };
}

export function createModelOperationScope() {
  const operation = new AsyncLocalStorage<() => void>();
  return {
    current: () => operation.getStore(),
    capture(sync: Pick<ReturnType<typeof createHostModelAccess>['sync'], 'rotate'>, check: () => void, deliver: () => void = check) {
      return { async rotate() {
        check();
        const result = await operation.run(check, () => sync.rotate());
        deliver();
        return result;
      } };
    },
  };
}
