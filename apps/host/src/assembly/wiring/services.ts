import { MakerMemoryManager } from '@cindy/maker-core';
import { parseAnswerPluginCall } from '../../../../desktop/src/main/mcp-apps/answerPluginCall.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import type { createCredentialStore } from '../../credentials/store.mjs';
import type { createHostDeviceLink } from '../../device-link.js';
import type { createHostPluginGateway } from '../../plugins/gateway.js';
import type { createWave4RuntimeOwners } from '../../agent/wave4/runtimeOwners.js';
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

type LivePorts = ReturnType<typeof createLiveRuntimePorts>['ports'];
export interface SharedWiringServices extends LivePorts {
  captureWave4: ReturnType<typeof createWave4RuntimeOwners>['capture'];
  registerWave4Media: ReturnType<typeof createWave4RuntimeOwners>['registerMedia'];
  captureOfficialIm(): ReturnType<Awaited<ReturnType<typeof import('../../telegram-runtime.js').createHostTelegramRuntime>>['captureOfficialConnection']>;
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
    run<T>(check: () => void, task: () => T) { return operation.run(check, task); },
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

type Check = () => void;
type Credentials = Pick<Awaited<ReturnType<typeof createCredentialStore>>, 'encrypt' | 'decrypt' | 'read' | 'write' | 'remove'>;
type KeyGrant = { key: string; authorize(key: string, operation: 'read' | 'write' | 'remove'): void };
type Gateway = Pick<ReturnType<typeof createHostPluginGateway>, 'answerPluginCall'>;
type DeviceLink = ReturnType<typeof createHostDeviceLink>;
type Link = Pick<DeviceLink, 'captureOrcaCatalogAuthority'> & {
  captureRemoteAgentAccess(...args: Parameters<DeviceLink['captureRemoteAgentAccess']>): Check & { assertDeliveryCurrent?: Check };
};
type Memory = Pick<MakerMemoryManager, 'getStore' | 'resetAll'>;
type Store = NonNullable<Awaited<ReturnType<Memory['getStore']>>>;
type RuntimeBinding = { credentials: Credentials; current(): boolean; accountSnapshot?(): {
  owner: string; generation: number; realm: string; passportId?: string | null;
  savedAccounts: ReturnType<typeof import('../../../../desktop/src/main/authAccountVaultCore.js').listSavedAccountsFromVault>;
} };

export function createLiveRuntimePorts(source: {
  lease(): { assertCurrent(): void; assertDeliveryCurrent(): void } | null;
  holdGeneration(): number; assertWritable(): void;
  device(): Link | null; memory(): Memory | null; gateway(): Gateway | null;
  pluginRevision(plugin: string, namespace?: string): string | null;
  protection(): ((id: string) => boolean) | null;
}) {
  let binding: RuntimeBinding | null = null;
  let generation = 0;
  function retire() { binding = null; generation++; }
  function beginStartup() {
    retire();
    const epoch = generation;
    return (ready: RuntimeBinding) => {
      if (epoch === generation) binding = ready;
    };
  }
  function capture<T>(read: () => T | null, authorize: Check) {
    const ready = binding;
    const epoch = generation;
    const lease = source.lease();
    if (!ready || !lease) return null;
    const instance = read();
    if (!instance) return null;
    const hold = source.holdGeneration();
    const deliver = () => {
      if (generation !== epoch || ready !== binding || !ready.current() || lease !== source.lease() || read() !== instance)
        throwIpcError('PRECONDITION_FAILED', 'Host service retired');
      lease.assertDeliveryCurrent();
      authorize();
    };
    const check = () => {
      deliver();
      if (source.holdGeneration() !== hold) throwIpcError('PRECONDITION_FAILED', 'Profile writer changed');
      lease.assertCurrent();
      source.assertWritable();
    };
    try { check(); } catch { return null; }
    return { instance, deliver, check, sameHold: () => source.holdGeneration() === hold };
  }
  function captureOwnerCredentials(grant: 'codec', authorize: Check): Pick<Credentials, 'encrypt' | 'decrypt'> | null;
  function captureOwnerCredentials(grant: KeyGrant & { access: 'read' }, authorize: Check): { read(): string | null } | null;
  function captureOwnerCredentials(grant: KeyGrant & { access: 'write' }, authorize: Check): {
    read(): string | null; write(value: string): void; remove(): void;
  } | null;
  function captureOwnerCredentials(grant: 'codec' | (KeyGrant & { access: 'read' | 'write' }), authorize: Check) {
    const c = capture(() => binding?.credentials ?? null, authorize);
    if (!c) return null;
    if (grant === 'codec') {
      const apply = (method: 'encrypt' | 'decrypt', value: string) => {
        c.deliver();
        const result = c.instance[method](value);
        c.deliver();
        return result;
      };
      return { encrypt: (v: string) => apply('encrypt', v), decrypt: (v: string) => apply('decrypt', v) };
    }
    const { key, authorize: allow } = grant;
    const read = () => {
      c.deliver(); allow(key, 'read');
      const value = c.instance.read(key);
      c.deliver(); allow(key, 'read');
      return value;
    };
    if (grant.access === 'read') return { read };
    return {
      read,
      write(value: string) {
        const admit = () => { c.check(); allow(key, 'write'); };
        admit(); c.instance.write(key, value, admit); c.deliver(); allow(key, 'write');
      },
      remove() {
        const admit = () => { c.check(); allow(key, 'remove'); };
        admit(); c.instance.remove(key, admit); c.deliver(); allow(key, 'remove');
      },
    };
  }
  return { retire, beginStartup, ports: {
    captureOwnerCredentials,
    captureAccountSnapshot(authorize: Check) {
      const c = capture(() => binding?.accountSnapshot ?? null, authorize);
      return c && (() => { c.deliver(); const snapshot = c.instance(); c.deliver(); return snapshot; });
    },
    captureDeviceAuthority(peer: string, access: 'read' | 'write', authorize: Check) {
      const origin = getDeviceLinkInvokeContext();
      if (access === 'write' && (!origin || origin.controllerDeviceId !== peer || origin.sharedTask)) return null;
      const c = capture(source.device, authorize);
      if (!c) return null;
      const catalog = c.instance.captureOrcaCatalogAuthority()(peer);
      if (!catalog?.()) return null;
      const guard = c.instance.captureRemoteAgentAccess(peer, access === 'read');
      const checkConnection = () => {
        if (!catalog() || (access === 'write' && origin !== getDeviceLinkInvokeContext()))
          throwIpcError('PERMISSION_DENIED', 'Original device connection retired');
      };
      const check = () => {
        c.check();
        checkConnection();
        guard();
      };
      const assertDeliveryCurrent = () => {
        c.deliver();
        checkConnection();
        if (typeof guard.assertDeliveryCurrent !== 'function') return check();
        guard.assertDeliveryCurrent();
      };
      check();
      return { check, assertDeliveryCurrent, catalogCurrent() { try { check(); return true; } catch { return false; } } };
    },
    captureMakerMemory(directory: string, authorize: (operation: 'read' | 'update' | 'reset', path?: string, opening?: boolean) => void) {
      const c = capture(source.memory, () => {});
      if (!c) return null;
      const guard = (operation: 'read' | 'update' | 'reset') => (path?: string, opening?: boolean) => {
        c.check();
        authorize(operation, path, opening);
        c.check();
      };
      const store = () => c.instance.getStore(directory, { skipDisabledCheck: true, createIfMissing: false });
      return {
        async read(filename: string) {
          const original = await MakerMemoryManager.withRequestAdmission(guard('read'), store);
          const deliverRead = (path?: string) => { c.deliver(); authorize('read', path); };
          const result = original && await MakerMemoryManager.withRequestAdmission(deliverRead, () => original.read(filename));
          c.deliver(); authorize('read'); return result;
        },
        async update(filename: string, revision: string, changes: Parameters<Store['update']>[2]) {
          const result = await MakerMemoryManager.withRequestAdmission(guard('update'), async () => {
            const original = await store();
            if (!original) throwIpcError('MAKER_MEMORY_NOT_READY', 'Memory store unavailable');
            guard('update')();
            return original.update(filename, revision, changes, () => {
              if (!c.sameHold()) { c.deliver(); authorize('update'); return false; }
              guard('update')();
              return true;
            });
          });
          c.deliver(); authorize('update'); return result;
        },
        async resetAll() {
          const admit = guard('reset');
          admit();
          const result = await c.instance.resetAll(admit);
          c.deliver(); authorize('reset'); return result;
        },
      };
    },
    capturePluginAnswer(caller: string, session: string, request: unknown, authorize: NonNullable<Parameters<Gateway['answerPluginCall']>[3]>) {
      const c = capture(source.gateway, () => {});
      if (!c) return null;
      try { authorize(); } catch { return null; }
      const input = parseAnswerPluginCall(request);
      if (!input) return null;
      const original = structuredClone(input);
      const revision = source.pluginRevision(original.plugin, original.namespace);
      if (!revision) return null;
      const assertRevision = () => {
        if (source.pluginRevision(original.plugin, original.namespace) !== revision)
          throwIpcError('PRECONDITION_FAILED', 'Plugin approval changed');
      };
      const check = (confirmed?: Parameters<typeof authorize>[0]) => {
        c.check(); assertRevision(); authorize(confirmed);
      };
      const receipt = authorize.receipt;
      const scoped = Object.assign(check, { receipt: receipt && {
        get committed() { return receipt.committed; },
        set committed(value: boolean) { receipt.committed = value; },
        assertTarget: (instance: string, revision: string) => { check(); receipt.assertTarget(instance, revision); },
        ...(receipt.assertDeliveryCurrent && { assertDeliveryCurrent(confirmed?: Parameters<typeof authorize>[0]) {
          c.deliver(); assertRevision(); receipt.assertDeliveryCurrent!(confirmed);
        } }),
      } });
      return () => { check(); return c.instance.answerPluginCall(caller, session, original, scoped); };
    },
    captureWorktreeProtection() {
      const c = capture(source.protection, () => {});
      return c && ((id: string) => {
        try { c.check(); return c.instance(id) !== false; } catch { return true; }
      });
    },
  } };
}
