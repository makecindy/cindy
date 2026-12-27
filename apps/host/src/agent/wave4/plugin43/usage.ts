import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { activeOwnerScopeKey } from '../../../../../desktop/src/main/appSessionState.js';
import { withGhostInstallLock } from '../../../../../desktop/src/main/cindy-brain/ghostInstallLock.js';
import { recordCurrentViewActivation } from '../../../../../desktop/src/main/cindy-brain/pluginInteractionCommandsCore.js';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { readInstalledGhostManifestSnapshot } from '../../../../../desktop/src/main/installedGhostManifest.js';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { tx } from '../../../../../desktop/src/main/localDb/worker/opHandlers/tx.js';
import { installedMarketManifestIdentity } from '../../../../../desktop/src/main/plugin-market/installedManifestIdentity.js';
import { pluginUsageIdentity } from '../../../../../desktop/src/main/plugin-usage/identity.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { GHOST_INSTALL_MANIFEST_MAX_BYTES } from '../../../../../desktop/src/shared/ghost.js';
import { installedGhostMutationTargetToken, installedGhostStoragePart } from '../../../../../desktop/src/shared/pluginIdentity.js';
import {
  parsePluginViewUsageActivation, type PluginUsageHandle, type PluginUsageTransaction, type PluginViewUsageActivation,
} from '../../../../../desktop/src/shared/pluginUsage.js';
import type { DomainAdmissionLease } from '../../../assembly/domain-admission.js';
import type { RequestDocumentScope } from '../../../assembly/request-document.js';
import type { createHostPluginRuntime } from '../../../plugins/runtime.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../../provisional-session-commit.js';

type Plugins = Awaited<ReturnType<typeof createHostPluginRuntime>>;
type Lease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };

interface Ports {
  profileDir: string;
  admission: HostTaskWriteAdmissionDeps;
  lease(): Lease | null;
  plugins(): (Pick<Plugins, 'ownerId' | 'profileDir' | 'current' | 'manager' | 'identity' | 'getGhostReadOnly'
    | 'isAvailableForSessionReadOnly' | 'captureManagementMutation'> & Partial<Pick<Plugins, 'reportRecordedUsage'>>) | null;
  pluginBaseUrl(): string;
  captureDocument(caller: HostIpcHandlerContext, replyLease: Pick<Lease, 'assertCurrent'>): RequestDocumentScope | null;
  onUsageRecorded(event: PluginViewUsageActivation & { subjectId: string }): void;
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Plugin usage target changed');
}

export function createPluginUsageRuntime(ports: Ports) {
  async function recordViewActivation(caller: HostIpcHandlerContext, raw: unknown): Promise<void> {
    const event = parsePluginViewUsageActivation(raw);
    if (!event) throwIpcError('INVALID_PARAMS', 'Invalid plugin view activation');
    const { owner, instanceId, eventId, kind } = event;
    const { callerDocument, signal, assertCallerAuthorized, registerReplyCheck } = caller;
    if (!callerDocument || caller.caller !== 'local' || !assertCallerAuthorized || !registerReplyCheck ||
        getDeviceLinkInvokeContext() || !owner.dataOwnerId || !matchesHostIpcOwnerStamp(owner, caller.owner))
      throwIpcError('PERMISSION_DENIED', 'Original plugin document required');

    const admission = ports.admission;
    const writable = captureHostTaskWriteAdmission(admission, caller);
    const lease = ports.lease() ?? changed();
    const runtime = ports.plugins() ?? changed();
    const { manager, identity } = runtime;
    const db = getCurrentDbClientSnapshot() ?? changed();
    const { client, clientEpoch } = db;
    const scopeKey = activeOwnerScopeKey();
    const serverRoot = () => ports.pluginBaseUrl().replace(/\/+$/, '');
    const realm = serverRoot();

    function deliver() {
      signal.throwIfAborted();
      assertHostTaskOwner(admission, owner);
      if (caller.caller !== 'local' || caller.callerDocument !== callerDocument || caller.signal !== signal ||
          caller.assertCallerAuthorized !== assertCallerAuthorized || caller.registerReplyCheck !== registerReplyCheck ||
          !matchesHostIpcOwnerStamp(owner, caller.owner) || getDeviceLinkInvokeContext() ||
          ports.admission !== admission || ports.lease() !== lease || ports.plugins() !== runtime ||
          runtime.manager !== manager || runtime.identity !== identity || !runtime.current() ||
          activeOwnerScopeKey() !== scopeKey || runtime.ownerId !== owner.dataOwnerId ||
          db !== getCurrentDbClientSnapshot() || db.userId !== owner.dataOwnerId ||
          client !== db.client || db.clientEpoch !== clientEpoch || realm !== serverRoot() ||
          realpathSync.native(ports.profileDir) !== lease.profile || realpathSync.native(runtime.profileDir) !== lease.profile) changed();
      assertCallerAuthorized!();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    }
    deliver();
    const document = ports.captureDocument(caller, { assertCurrent: deliver }) ?? changed();
    const { registration } = document;
    const checkDocument = () => {
      document.assertCurrent();
      if (registration !== document.registration || registration.document !== callerDocument ||
          registration.signal.aborted || document.signal.aborted || !matchesHostIpcOwnerStamp(owner, registration.owner)) changed();
    };
    checkDocument();
    writable();
    lease.assertCurrent();
    const management = runtime.captureManagementMutation();
    const ghost = runtime.getGhostReadOnly(instanceId) ?? changed();
    if (installedGhostStoragePart(ghost) !== instanceId || !runtime.isAvailableForSessionReadOnly(instanceId, [ghost])) changed();
    let accepted = false;
    recordCurrentViewActivation(event, ghost, () => { accepted = true; });
    if (!accepted) changed();
    const token = installedGhostMutationTargetToken(ghost, scopeKey) ?? changed();
    const snapshot = readInstalledGhostManifestSnapshot(ghost.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
    if (!snapshot.ok) changed();
    const manifest = installedMarketManifestIdentity(snapshot.snapshot);
    const usage = pluginUsageIdentity(ghost, identity.marketInstallation(ghost), manifest, realm) ?? changed();

    function verify() {
      deliver();
      checkDocument();
      const target = manager.readInstalledInstanceTarget(instanceId) ?? changed();
      if (!target.enabled || installedGhostMutationTargetToken(target, scopeKey) !== token) changed();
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
    await withGhostInstallLock(ghost.manifest.id, async () => {
      write();
      const current = runtime.getGhostReadOnly(instanceId) ?? changed();
      const disk = readInstalledGhostManifestSnapshot(current.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
      if (!disk.ok || disk.snapshot.rawManifestSha256 !== manifest.rawManifestSha256 ||
          !current.enabled || installedGhostMutationTargetToken(current, scopeKey) !== token ||
          !runtime.isAvailableForSessionReadOnly(instanceId, [current]) ||
          JSON.stringify(pluginUsageIdentity(current, identity.marketInstallation(current), manifest, realm)) !== JSON.stringify(usage)) changed();

      if (!client.withMemberDatabase) changed();
      const recorded = client.withMemberDatabase(handle => handle.transaction(() => {
        const execute = (args: PluginUsageTransaction) =>
          tx(handle, { name: 'pluginUsage.execute', args }) as PluginUsageHandle | null;
        if (handle.prepare('SELECT 1 FROM plugin_usage_events WHERE call_id=?').get(eventId)) return null;
        if (usage.stableKey && handle.prepare(
          'SELECT 1 FROM plugin_usage_subjects WHERE stable_key=? AND ghost_id<>?',
        ).get(usage.stableKey, instanceId)) changed();
        write();
        const now = Date.now();
        const binding = execute({ action: 'bind', identity: usage, newId: randomUUID(), now }) ?? changed();
        write();
        const saved = execute({ action: 'accept', handle: binding, callId: eventId, toolName: kind,
          sessionId: null, occurredAt: now, entryKind: kind });
        if (!saved?.recorded) changed();
        write();
        return saved.subjectId;
      }).immediate());
      if (recorded) runtime.reportRecordedUsage?.({ pluginId: instanceId, identity: usage, subjectId: recorded, kind, source: event.source });
      verify();
      if (recorded) ports.onUsageRecorded({ ...event, owner: { ...owner }, subjectId: recorded });
    });
    verify();
  }
  return { recordViewActivation };
}
