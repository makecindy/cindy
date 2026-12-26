import { lstatSync, realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { pluginHasToolUi } from '@cindy/plugin-protocol';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../../desktop/src/main/appSessionState.js';
import { withGhostInstallLock } from '../../../../../desktop/src/main/cindy-brain/ghostInstallLock.js';
import { ensurePluginTaskApproval, pluginCapabilityApproval } from '../../../../../desktop/src/main/cindy-brain/taskCapability.js';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { readInstalledGhostManifestSnapshot } from '../../../../../desktop/src/main/installedGhostManifest.js';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { desktopMakerLogger } from '../../../../../desktop/src/main/maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../../../../../desktop/src/main/maker-host/override-settings-file.js';
import { getUserDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { ghostPermissionItems, GHOST_INSTALL_MANIFEST_MAX_BYTES } from '../../../../../desktop/src/shared/ghost.js';
import type { GhostInstallConsentRequest } from '../../../../../desktop/src/shared/ghostInstallConsent.js';
import { installedGhostMutationTargetToken, installedGhostStoragePart, isGhostInstanceId } from '../../../../../desktop/src/shared/pluginIdentity.js';
import type { DomainAdmissionLease } from '../../../assembly/domain-admission.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../../assembly/request-document.js';
import type { createHostPluginRuntime } from '../../../plugins/runtime.js';
import { pluginTaskApprovalGate, pluginTaskApprovalIdentity } from '../../../plugins/pluginTaskApprovalGates.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../../provisional-session-commit.js';

type Plugins = Awaited<ReturnType<typeof createHostPluginRuntime>>;
type Lease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };
type Prompt = Omit<GhostInstallConsentRequest, 'requestId'>;
type Capability = 'tasks' | 'observe' | 'companions' | 'checks' | 'ui';

interface Ports {
  admission: HostTaskWriteAdmissionDeps;
  lease(): Lease | null;
  plugins(): Plugins | null;
  captureDocument(caller: HostIpcHandlerContext, reply: Pick<Lease, 'assertCurrent'>): RequestDocumentScope | null;
  installDocument(scope: RequestDocumentScope, prompt: Prompt,
    onDecision: (registration: DocumentRegistration, confirmed: boolean) => void): Promise<boolean>;
  broadcast(owner: HostIpcOwnerStamp, id: string, projectionOnly: boolean): void;
}

function expired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Plugin approval expired');
}

async function rememberDecline(id: string, version: string, check: () => void) {
  const file = ownerScopedUserDataPath('plugin-ui-prompts.json');
  const store = createOverrideSettingsFile<Record<string, string>>({
    filePath: () => file, defaults: {}, scopeKey: activeOwnerScopeKey,
    label: 'plugin-ui-prompts', log: desktopMakerLogger.child('plugin-ui-prompts'),
    preserveUnreadableFile: true, logLoadedValue: false,
    normalize: raw => Object.fromEntries(Object.entries(raw ?? {}).filter(([key, value]) =>
      key !== '__proto__' && typeof value === 'string')),
  });
  let modified = false;
  await store.updateAtomic(current => {
    if (current.value[id] === version) return null;
    const size = lstatSync(file, { bigint: true, throwIfNoEntry: false })?.size ?? 0n;
    if (BigInt(Buffer.byteLength(JSON.stringify({ ...current.value, [id]: version }, null, 2))) > size + 65536n) expired();
    modified = true;
    return { [id]: version };
  }, {
    assertWritable: check,
    prepareLockedWrite() {
      const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (stat && !stat.isFile()) expired();
    },
  });
  return modified;
}

export function createPluginApprovalRuntime(ports: Ports) {
  async function request(caller: HostIpcHandlerContext, input: unknown, capability: Capability) {
    if (!isGhostInstanceId(input)) throwIpcError('INVALID_PARAMS', 'Invalid plugin instance');
    const id = input;
    const { callerDocument, signal, assertCallerAuthorized, registerReplyCheck } = caller;
    if (!callerDocument || caller.caller !== 'local' || !assertCallerAuthorized || !registerReplyCheck ||
        getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Original document required');
    const owner = { ...caller.owner };
    const { admission, installDocument } = ports;
    const writable = captureHostTaskWriteAdmission(admission, { owner, signal });
    const lease = ports.lease() ?? expired();
    const db = getCurrentDbClientSnapshot() ?? expired();
    const runtime = ports.plugins() ?? expired();
    const { manager } = runtime;
    const scope = activeOwnerScopeKey();
    function deliver() {
      signal.throwIfAborted();
      assertHostTaskOwner(admission, owner);
      if (caller.caller !== 'local' || caller.callerDocument !== callerDocument || caller.signal !== signal ||
          caller.assertCallerAuthorized !== assertCallerAuthorized || caller.registerReplyCheck !== registerReplyCheck ||
          !matchesHostIpcOwnerStamp(owner, caller.owner) || getDeviceLinkInvokeContext() ||
          !matchesHostIpcOwnerStamp(owner, getActiveDataOwnerPushStamp()) || scope !== activeOwnerScopeKey() ||
          !owner.dataOwnerId || db.userId !== owner.dataOwnerId || db !== getCurrentDbClientSnapshot() ||
          ports.plugins() !== runtime || manager !== runtime.manager || runtime.ownerId !== owner.dataOwnerId ||
          !runtime.current() || ports.admission !== admission || ports.lease() !== lease ||
          ports.installDocument !== installDocument || realpathSync.native(getUserDataDir()) !== lease.profile ||
          realpathSync.native(runtime.profileDir) !== lease.profile) expired();
      assertCallerAuthorized!();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    }
    deliver();
    const document = ports.captureDocument(caller, { assertCurrent: deliver }) ?? expired();
    const { registration } = document;
    function original() {
      deliver();
      document.assertCurrent();
      if (registration !== document.registration || registration.document !== callerDocument ||
          registration.signal.aborted || document.signal.aborted || !matchesHostIpcOwnerStamp(owner, registration.owner)) expired();
    }
    original();
    writable();
    lease.assertCurrent();
    const management = runtime.captureManagementMutation();
    const ghost = runtime.getGhostReadOnly(id) ?? expired();
    if (!ghost.enabled || installedGhostStoragePart(ghost) !== id || !runtime.isAvailableForSessionReadOnly(id, [ghost]) ||
        ghost.approval.state !== 'approved') expired();
    const revision = ghost.approval.revision;
    const token = installedGhostMutationTargetToken(ghost, scope) ?? expired();
    const snapshot = readInstalledGhostManifestSnapshot(ghost.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
    const receipt = manager.readApprovedInstallReceipt(id, revision);
    if (!snapshot.ok || !receipt || !isDeepStrictEqual(snapshot.snapshot.manifest, receipt.manifest)) expired();
    const sha = snapshot.snapshot.rawManifestSha256;
    function verify() {
      original();
      const target = runtime.getHostToolGhost(id) ?? expired();
      if (!target.enabled || installedGhostMutationTargetToken(target, scope) !== token) expired();
      const disk = readInstalledGhostManifestSnapshot(target.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
      if (!disk.ok || disk.snapshot.rawManifestSha256 !== sha) expired();
    }
    function write() {
      verify();
      management();
      writable();
      lease.assertCurrent();
    }
    registerReplyCheck(() => {
      try { verify(); return true; } catch { return false; }
    });
    write();
    const ui = capability === 'ui';
    if (ui && !pluginHasToolUi(ghost.manifest)) return { granted: false, state: 'unavailable' as const };
    const approved = (item: typeof ghost) => capability === 'ui' ? item.uiCapabilityApproved === true
      : pluginCapabilityApproval(capability)(item);
    let declined = false;
    let projectionOnly: boolean | undefined;
    const review = async (prompt: Prompt) => {
      write();
      let decision: boolean | undefined;
      let invalid = false;
      const answer = await ports.installDocument({ registration, signal: document.signal, assertCurrent: write }, prompt,
        (source, value) => {
          if (source !== registration || decision !== undefined || typeof value !== 'boolean') invalid = true;
          decision = value;
        });
      write();
      if (invalid || (decision !== undefined && answer !== decision)) expired();
      declined = decision === false;
      return answer === true;
    };
    const settle = (accept: boolean) => withGhostInstallLock(ghost.manifest.id, async () => {
      write();
      const current = runtime.getGhostReadOnly(id) ?? expired();
      if (!current.enabled || installedGhostMutationTargetToken(current, scope) !== token ||
          !runtime.isAvailableForSessionReadOnly(id, [current])) expired();
      if (approved(current)) return true;
      if (!accept) {
        if (await rememberDecline(id, ghost.manifest.version, write)) projectionOnly = true;
        return false;
      }
      const isCurrent = () => {
        try { write(); return true; } catch { return false; }
      };
      if (capability === 'ui') await manager.approveUiCapability(id, revision, isCurrent);
      else await manager.approveTaskCapability(id, revision, isCurrent, capability);
      verify();
      const saved = runtime.getGhostReadOnly(id) ?? expired();
      if (!approved(saved) || installedGhostMutationTargetToken(saved, scope) !== token) expired();
      projectionOnly = false;
      return true;
    });
    const attempt = async () => {
      if (capability !== 'ui') return ensurePluginTaskApproval(id, {
        getGhost: () => ghost, isCurrent: () => { write(); return true; },
        confirm: facts => review({ purpose: 'task-capability', initiator: 'user', origin: 'local-file', facts }),
        approve: () => settle(true),
      }, capability);
      const { manifest } = ghost;
      const added = ghostPermissionItems(manifest).filter(item => item.key === 'ui:pages');
      if (added.length !== 1) expired();
      const accepted = await review({
        installationSource: ghost.installationSource ?? { kind: 'unknown' }, trust: ghost.trust?.level,
        purpose: 'ui-capability', initiator: 'user', origin: 'local-file',
        facts: { kind: 'update', ghostId: id, name: manifest.name, version: manifest.version,
          previousVersion: manifest.version, added, removed: [], unchangedCount: 0, builtinOauthClientChanged: false },
      });
      return accepted || declined ? settle(accepted) : false;
    };
    let granted = approved(ghost);
    if (!granted) {
      let failure: { error: unknown } | undefined;
      await pluginTaskApprovalGate(manager).request(`${capability}:${id}`, pluginTaskApprovalIdentity(owner, ghost.approval), true, async () => {
        try {
          granted = await attempt();
        } catch (error) {
          failure = { error };
        }
        // The gate remembers false. Only an explicit decline should suppress first use.
        return !declined;
      });
      if (failure) throw failure.error;
    }
    verify();
    if (projectionOnly !== undefined) ports.broadcast({ ...owner }, id, projectionOnly);
    verify();
    return ui ? { granted, state: granted ? 'enabled' as const : declined ? 'declined' as const : 'pending' as const }
      : { granted };
  }

  return {
    requestTaskApproval(caller: HostIpcHandlerContext, id: unknown, capability: unknown = 'tasks') {
      if (capability !== 'tasks' && capability !== 'observe' && capability !== 'companions' && capability !== 'checks')
        throwIpcError('INVALID_PARAMS', 'Invalid task capability');
      return request(caller, id, capability);
    },
    requestUiApproval: (caller: HostIpcHandlerContext, id: unknown) => request(caller, id, 'ui'),
  };
}
