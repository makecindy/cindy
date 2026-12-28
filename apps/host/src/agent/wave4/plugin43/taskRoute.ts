import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { ProviderView } from '@cindy/model-providers';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { activeOwnerScopeKey } from '../../../../../desktop/src/main/appSessionState.js';
import {
  createGhostNewTaskRouter, createScopedGhostNewTaskRoute, type GhostNewTaskReadScope,
} from '../../../../../desktop/src/main/cindy-brain/ghostNewTaskRouteCore.js';
import { publishedRouteModelsForGhost } from '../../../../../desktop/src/main/cindy-brain/ghostRuntimeQueriesCore.js';
import type { GhostSubscriptionGateway } from '../../../../../desktop/src/main/cindy-brain/subscriptionGateway.js';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { readInstalledGhostManifestSnapshot } from '../../../../../desktop/src/main/installedGhostManifest.js';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { tx } from '../../../../../desktop/src/main/localDb/worker/opHandlers/tx.js';
import { installedMarketManifestIdentity } from '../../../../../desktop/src/main/plugin-market/installedManifestIdentity.js';
import { pluginUsageIdentity } from '../../../../../desktop/src/main/plugin-usage/identity.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import {
  GHOST_INSTALL_MANIFEST_MAX_BYTES, ghostInstallApprovalToken, type GhostControlPointResult,
  type GhostStartTaskRouteResult, type InstalledGhost,
} from '../../../../../desktop/src/shared/ghost.js';
import { findInstalledGhostByInstanceId, installedGhostStoragePart } from '../../../../../desktop/src/shared/pluginIdentity.js';
import type { PluginUsageHandle, PluginUsageTransaction } from '../../../../../desktop/src/shared/pluginUsage.js';
import type { DomainAdmissionLease } from '../../../assembly/domain-admission.js';
import type { RequestDocumentScope } from '../../../assembly/request-document.js';
import type { createHostPluginRuntime } from '../../../plugins/runtime.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../../provisional-session-commit.js';

type Plugins = Awaited<ReturnType<typeof createHostPluginRuntime>>;
type Lease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };
type Harness = 'claude-code' | 'pi' | 'codex';

export interface TaskRouteCatalog {
  localViews(scope: GhostNewTaskReadScope): Promise<ProviderView[]>;
  localAgents(): readonly string[];
  remoteViews(agentDeviceId: string, scope: GhostNewTaskReadScope): Promise<ProviderView[]>;
  harnessInstalled(agent: Harness, agentDeviceId: string | undefined, scope: GhostNewTaskReadScope): Promise<boolean>;
}

export interface TaskRouteUsage {
  instanceId: string;
  subjectId: string;
  eventId: string;
}

interface Ports {
  profileDir: string;
  admission: HostTaskWriteAdmissionDeps;
  lease(): Lease | null;
  plugins(): (Pick<Plugins, 'ownerId' | 'profileDir' | 'current' | 'identity' | 'availableGhosts'
    | 'readPublishedModels' | 'isAvailableForSessionReadOnly'> & Partial<Pick<Plugins, 'reportRecordedUsage'>>) | null;
  gateway(): Pick<GhostSubscriptionGateway, 'screenControlPoint'> | null;
  catalog(): TaskRouteCatalog | null;
  pluginBaseUrl(): string;
  captureDocument(caller: HostIpcHandlerContext, replyLease: Pick<Lease, 'assertCurrent'>): RequestDocumentScope | null;
  onUsageRecorded(usage: TaskRouteUsage): void;
  warn(message: string, fields: Record<string, unknown>): void;
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Plugin task route target changed');
}

function passes(check: () => void) {
  try { check(); return true; } catch { return false; }
}

export function createPluginTaskRouteRuntime(ports: Ports) {
  async function route(caller: HostIpcHandlerContext, pluginId: unknown, data: unknown): Promise<GhostStartTaskRouteResult> {
    const { callerDocument, signal, assertCallerAuthorized, registerReplyCheck, owner } = caller;
    if (!callerDocument || caller.caller !== 'local' || !assertCallerAuthorized || !registerReplyCheck ||
        getDeviceLinkInvokeContext() || !owner?.dataOwnerId)
      throwIpcError('PERMISSION_DENIED', 'Original plugin document required');

    const admission = ports.admission;
    const writable = captureHostTaskWriteAdmission(admission, caller);
    const lease = ports.lease() ?? changed();
    const runtime = ports.plugins() ?? changed();
    const gateway = ports.gateway() ?? changed();
    const catalog = ports.catalog() ?? changed();
    const db = getCurrentDbClientSnapshot() ?? changed();
    const { client, clientEpoch } = db;
    const scopeKey = activeOwnerScopeKey();
    const serverRoot = () => ports.pluginBaseUrl().replace(/\/+$/, '');
    const realm = serverRoot();

    function current() {
      signal.throwIfAborted();
      assertHostTaskOwner(admission, owner);
      if (caller.caller !== 'local' || caller.callerDocument !== callerDocument || caller.signal !== signal ||
          caller.assertCallerAuthorized !== assertCallerAuthorized || !matchesHostIpcOwnerStamp(owner, caller.owner) ||
          getDeviceLinkInvokeContext() || ports.admission !== admission || ports.lease() !== lease ||
          ports.plugins() !== runtime || ports.gateway() !== gateway || ports.catalog() !== catalog || !runtime.current() ||
          activeOwnerScopeKey() !== scopeKey || runtime.ownerId !== owner.dataOwnerId ||
          db !== getCurrentDbClientSnapshot() || db.userId !== owner.dataOwnerId || client !== db.client ||
          db.clientEpoch !== clientEpoch || realm !== serverRoot() ||
          realpathSync.native(ports.profileDir) !== lease.profile || realpathSync.native(runtime.profileDir) !== lease.profile) changed();
      assertCallerAuthorized!();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    }
    current();
    const document = ports.captureDocument(caller, { assertCurrent: current }) ?? changed();
    function write() {
      current();
      writable();
      lease.assertCurrent();
    }

    const findPlugin = (id: string) => {
      const ghost = findInstalledGhostByInstanceId(runtime.availableGhosts(), id);
      return ghost && installedGhostStoragePart(ghost) === id && runtime.isAvailableForSessionReadOnly(id, [ghost]) ? ghost : null;
    };
    const routeSignal = AbortSignal.any([signal, document.signal]);
    const reading: GhostNewTaskReadScope = { signal: routeSignal, isCurrent: () => passes(current) };

    function recordUsage(ghost: InstalledGhost) {
      if (ghost.approval.state !== 'approved') return;
      write();
      const instanceId = installedGhostStoragePart(ghost);
      const target = findPlugin(instanceId);
      if (!target?.enabled || target.approval.state !== 'approved' ||
          ghostInstallApprovalToken(target.approval) !== ghostInstallApprovalToken(ghost.approval)) changed();
      const snapshot = readInstalledGhostManifestSnapshot(target.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
      if (!snapshot.ok) changed();
      const usage = pluginUsageIdentity(target, runtime.identity.marketInstallation(target),
        installedMarketManifestIdentity(snapshot.snapshot), realm) ?? changed();
      if (!client.withMemberDatabase) changed();
      const eventId = randomUUID();
      const subjectId = client.withMemberDatabase(handle => handle.transaction(() => {
        const execute = (args: PluginUsageTransaction) =>
          tx(handle, { name: 'pluginUsage.execute', args }) as PluginUsageHandle | null;
        if (usage.stableKey && handle.prepare(
          'SELECT 1 FROM plugin_usage_subjects WHERE stable_key=? AND ghost_id<>?',
        ).get(usage.stableKey, instanceId)) changed();
        write();
        const now = Date.now();
        const binding = execute({ action: 'bind', identity: usage, newId: randomUUID(), now }) ?? changed();
        const saved = execute({ action: 'accept', handle: binding, callId: eventId, toolName: 'control-point',
          sessionId: null, occurredAt: now, entryKind: 'control-point' });
        if (!saved?.recorded) changed();
        write();
        return saved.subjectId;
      }).immediate());
      runtime.reportRecordedUsage?.({ pluginId: instanceId, identity: usage, subjectId, kind: 'control-point', source: 'user' });
      current();
      ports.onUsageRecorded({ instanceId, subjectId, eventId });
    }

    const router = createGhostNewTaskRouter({
      ownerScope: activeOwnerScopeKey,
      findPlugin,
      readPublishedModels: ghost => publishedRouteModelsForGhost(ghost, runtime.readPublishedModels),
      screen: (point, target) => gateway.screenControlPoint('will-start-task', point, target) as Promise<GhostControlPointResult>,
      localViews: scope => catalog.localViews(scope ?? reading),
      localAgents: () => catalog.localAgents(),
      remoteViews: (deviceId, scope) => catalog.remoteViews(deviceId, scope ?? reading),
      harnessInstalled: (agent, deviceId, scope) => catalog.harnessInstalled(agent, deviceId, scope ?? reading),
      recordUsage,
      warn: (message, fields) => ports.warn(message, fields),
    });
    let settled = false;
    const scoped = createScopedGhostNewTaskRoute(async (id, point, scope) => {
      try { return await router(id, point, scope); } finally { settled = true; }
    });
    const result = await scoped(pluginId, data, {
      signal: routeSignal,
      isAuthorized: () => passes(current),
      assertWritable: () => settled ? current() : write(),
    });
    current();
    return result;
  }
  return { route };
}
