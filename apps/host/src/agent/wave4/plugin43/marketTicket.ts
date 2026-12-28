import { realpathSync } from 'node:fs';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp } from '../../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { getUserDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import type { GhostInstallConsentPrompt } from '../../../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import type { PluginMarketInstallProgress } from '../../../../../desktop/src/shared/pluginMarket.js';
import type { createHostPluginLifecycle } from '../../../assembly/plugin-lifecycle-stage5.js';
import type { RequestDocumentScope } from '../../../assembly/request-document.js';
import type { MarketInstallAccess } from '../../../plugins/market-install.js';
import type { createHostPluginRuntime } from '../../../plugins/runtime.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../../provisional-session-commit.js';

type Runtime = Awaited<ReturnType<typeof createHostPluginRuntime>>;
type Lease = { profile: string; assertCurrent(): void; assertDeliveryCurrent(): void };
interface Ports {
  admission: HostTaskWriteAdmissionDeps;
  lease(): Lease | null;
  plugins(): Runtime | null;
  lifecycle(runtime: Runtime): Pick<ReturnType<typeof createHostPluginLifecycle>, 'installMarket'>;
  captureDocument(caller: HostIpcHandlerContext, reply: Pick<Lease, 'assertCurrent'>): RequestDocumentScope | null;
  access(runtime: Runtime, signal: AbortSignal): Pick<
    MarketInstallAccess, 'api' | 'endpoint' | 'fetch' | 'urlOptions' | 'onDeferredInstallCompleted'
  >;
  prompt(scope: RequestDocumentScope): GhostInstallConsentPrompt;
  progress(scope: RequestDocumentScope, event: PluginMarketInstallProgress): void;
  deferredProgress?(scope: RequestDocumentScope, event: PluginMarketInstallProgress): void;
  markInstalled(owner: HostIpcOwnerStamp, instanceId: string): void;
}

function expired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Market installation context expired');
}

export function createMarketTicketRuntime(ports: Ports) {
  return async function installMarket(caller: HostIpcHandlerContext, id: string, selection: unknown) {
    const { signal, callerDocument, assertCallerAuthorized, registerReplyCheck } = caller;
    if (caller.caller !== 'local' || !callerDocument || !assertCallerAuthorized || !registerReplyCheck ||
        getDeviceLinkInvokeContext()) expired();
    const owner = { ...caller.owner };
    const { admission } = ports;
    const lease = ports.lease() ?? expired();
    const runtime = ports.plugins() ?? expired();
    const db = getCurrentDbClientSnapshot() ?? expired();
    const manager = runtime.manager;
    const writable = captureHostTaskWriteAdmission(admission, { owner });
    function current() {
      assertHostTaskOwner(admission, owner);
      if (ports.admission !== admission || !matchesHostIpcOwnerStamp(owner, getActiveDataOwnerPushStamp()) ||
          !owner.dataOwnerId || db.userId !== owner.dataOwnerId || getCurrentDbClientSnapshot() !== db ||
          ports.plugins() !== runtime || runtime.manager !== manager || !runtime.current() ||
          runtime.ownerId !== owner.dataOwnerId || ports.lease() !== lease ||
          realpathSync.native(getUserDataDir()) !== lease.profile || realpathSync.native(runtime.profileDir) !== lease.profile) expired();
    }
    function deliver() {
      signal.throwIfAborted();
      current();
      if (caller.caller !== 'local' || caller.signal !== signal || caller.callerDocument !== callerDocument ||
          caller.assertCallerAuthorized !== assertCallerAuthorized || caller.registerReplyCheck !== registerReplyCheck ||
          !matchesHostIpcOwnerStamp(owner, caller.owner) || getDeviceLinkInvokeContext()) expired();
      assertCallerAuthorized!();
      lease.assertDeliveryCurrent();
    }
    function background() {
      current();
      writable();
      lease.assertCurrent();
    }
    deliver();
    background();
    const scope = ports.captureDocument(caller, { assertCurrent: deliver }) ?? expired();
    const { registration } = scope;
    function original() {
      scope.assertCurrent();
      if (scope.registration !== registration || registration.document !== callerDocument ||
          scope.signal.aborted || registration.signal.aborted || !matchesHostIpcOwnerStamp(owner, registration.owner)) expired();
    }
    function deferredDocument() {
      current();
      lease.assertDeliveryCurrent();
      if (scope.registration !== registration || registration.document !== callerDocument ||
          registration.signal.aborted || !matchesHostIpcOwnerStamp(owner, registration.owner)) expired();
    }
    function write() {
      original();
      writable();
      lease.assertCurrent();
    }
    write();
    const service = ports.lifecycle(runtime);
    const access = ports.access(runtime, scope.signal);
    const prompt = ports.prompt(scope);
    let receipt: (() => void) | undefined;
    const result = await service.installMarket(id, selection, prompt, {
      ...access, signal: scope.signal, assertWritable: write, assertDelivery: original, assertDeferred: background,
      registerReceipt(verify) { receipt = verify; },
      effects: {
        assertDocumentCurrent: original,
        progress(event) { original(); ports.progress(scope, event); },
        deferredFailure(event) { deferredDocument(); (ports.deferredProgress ?? ports.progress)(scope, event); },
        markInstalled(instanceId) { write(); ports.markInstalled(owner, instanceId); },
      },
    });
    original();
    receipt?.();
    registerReplyCheck(() => {
      try { original(); receipt?.(); return true; } catch { return false; }
    });
    return result;
  };
}
