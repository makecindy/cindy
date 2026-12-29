import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parsePeerAttachmentRef, type PeerAttachment } from '@cindy/device-link';
import { PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES } from '@cindy/plugin-protocol';
import { createPluginResourceProjection } from '../../../desktop/src/main/cindy-brain/pluginResourceProjection.js';
import { RemotePluginManagement } from '../../../desktop/src/main/cindy-brain/remotePluginManagement.js';
import { RemoteResourceRegistryError, type RemoteResourceProvider } from '../../../desktop/src/main/device-link/remoteResourceRegistry.js';
import { ghostInstallApprovalToken } from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart, LOCAL_PLUGIN_NAMESPACE, findInstalledGhostForDeliveryTarget } from '../../../desktop/src/shared/pluginIdentity.js';
import { installApprovedGhostPackage } from '../../../desktop/src/main/cindy-brain/ghostPackageInstallCore.js';
import { recordGhostAdded, recordGhostUpdated } from '../../../desktop/src/main/cindy-brain/ghostRecommendationStore.js';
import { ghostInstallTargetContext } from '../../../desktop/src/main/cindy-brain/ghostInstallTarget.js';
import { obtainGhostInstallConsent, type GhostInstallConsentPrompt } from '../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import { isReservedConnectionPluginSlug } from '../../../desktop/src/main/cindy-brain/connectionAudienceResolver.js';
import { ghostTokenBrokerInstallError } from '../../../desktop/src/main/cindy-brain/ghostTokenBrokerInstallError.js';
import { ghostBrokerRedirectPortInstallError } from '../../../desktop/src/main/cindy-brain/ghostBrokerRedirectPort.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { throwHostPluginInstallError } from './remote-mutation-errors.js';
import { ghostReconnectSuggestion } from './roster-changed.js';
import type { createHostPluginRuntime } from './runtime.js';
import type { ContributionDevicePublication } from '../agent/wave4/plugin43/contributionExecutionCore.js';

type Runtime = Awaited<ReturnType<typeof createHostPluginRuntime>>;

function hostPublication(current: () => ContributionDevicePublication | null): ContributionDevicePublication {
  const executor = () => current() ?? throwIpcError('PRECONDITION_FAILED', 'Original contribution executor unavailable');
  return {
    offered: () => current()?.offered() === true,
    prepare: async (...args) => executor().prepare(...args),
    submit: async (...args) => executor().submit(...args),
    status: async (...args) => executor().status(...args),
    discard: async (...args) => executor().discard(...args),
  };
}

export function createHostRemotePluginManagement(options: {
  runtime: Runtime;
  capture(peer: string): () => boolean;
  captureLink(peer: string): () => boolean;
  captureReceipt(peer: string): () => boolean;
  takePackage?: (peer: string, ref: PeerAttachment, destination: string, assertCurrent: () => void) => Promise<void>;
  publication?: () => ContributionDevicePublication | null;
}) {
  const { runtime, takePackage } = options;
  const i18n = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  const list = () => { runtime.assertPluginAvailable(); return runtime.manager.list(); };
  const listForRead = () => { runtime.assertPluginAvailable(); return runtime.list(); };
  const find = (id: string) => {
    runtime.assertPluginAvailable();
    const ghost = runtime.getGhost(id);
    return ghost && installedGhostStoragePart(ghost) === id ? ghost : undefined;
  };
  const unavailable = (): never => {
    throw new RemoteResourceRegistryError('NOT_FOUND', 'Plugin management request is no longer available');
  };
  async function installFile(
    peer: string, attachment: string, target: string | undefined, approval: string | undefined,
    prompt: GhostInstallConsentPrompt, checkPeer: () => void,
  ) {
    const ref = parsePeerAttachmentRef(attachment);
    if (!ref || ref.size > PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES)
      throwIpcError('GHOST_FILE_INVALID', 'Invalid plugin attachment');
    const available = runtime.captureManagementMutation();
    const check = () => { checkPeer(); available(); };
    check();
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-remote-plugin-'));
    try {
      const file = path.join(directory, 'package.cindy');
      try { await takePackage!(peer, ref, file, check); }
      catch {
        check();
        throwIpcError('GHOST_FILE_INVALID', 'Plugin attachment is unavailable. Select the file again.');
      }
      check();
      const manager = runtime.manager;
      const inspected = await manager.inspect(file);
      check();
      if ('rejection' in inspected) throwHostPluginInstallError(inspected.rejection);
      if (isReservedConnectionPluginSlug(inspected.manifest.id))
        throwIpcError('GHOST_ID_RESERVED', 'This plugin ID is reserved');
      const brokerError = ghostBrokerRedirectPortInstallError(inspected.manifest);
      if (brokerError) throwIpcError(brokerError.code, brokerError.reason);
      if (inspected.canonicalManifest.network?.secrets?.some(secret => secret.oauth?.tokenBroker !== undefined)) {
        const error = ghostTokenBrokerInstallError();
        throwIpcError(error.code, error.reason);
      }
      const ghosts = await listForRead();
      check();
      const existing = target ? find(target) : findInstalledGhostForDeliveryTarget(ghosts, {
        ghostId: inspected.manifest.id, namespace: LOCAL_PLUGIN_NAMESPACE,
      });
      if (target && (!existing || existing.manifest.id !== inspected.manifest.id ||
          ghostInstallApprovalToken(existing.approval) !== approval))
        throwIpcError('PRECONDITION_FAILED', 'Plugin installation changed');
      if (existing) runtime.assertLocalPackageUpdate(existing, inspected);
      const consent = await obtainGhostInstallConsent({
        mode: 'prompt', prompt, initiator: 'user', origin: 'local-file',
        trust: inspected.trust.level, force: Boolean(existing),
        target: ghostInstallTargetContext(ghosts, inspected.manifest.id, LOCAL_PLUGIN_NAMESPACE, existing, false),
      }, existing, inspected.manifest, inspected.packageSha256);
      check();
      if (existing) {
        await runtime.updateLocalPackage(file, existing, inspected, consent, check);
        return;
      }
      const release = runtime.acquireMutationLease(runtime.captureMutationOwner());
      try {
        await installApprovedGhostPackage(manager, file, {
          ghostId: inspected.manifest.id, namespace: LOCAL_PLUGIN_NAMESPACE, enable: true,
          expectedPackageSha256: inspected.packageSha256, consent: { decision: consent, manifest: inspected.manifest },
          beforePackagePlacement: check,
        }, {
          reject: throwHostPluginInstallError,
          committed: (ghost, prior) => {
            const instanceKey = installedGhostStoragePart(ghost);
            try {
              if (prior) recordGhostUpdated(instanceKey);
              else recordGhostAdded(instanceKey);
              runtime.refreshRoster(check);
            } catch {
            }
          },
        });
      } finally { release(); }
    } finally {
      await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  }

  const management = new RemotePluginManagement({
    list, listForRead, find, exposeLocation: false, reconnectSuggestion: ghostReconnectSuggestion,
    advertiseFileInstall: true,
    capture: options.capture,
    captureReceipt: options.captureReceipt,
    async setEnabled(id, enabled, approval, check) { await runtime.setEnabled(id, enabled, approval, check); },
    uninstall: (id, approval, check, fingerprint) => runtime.uninstall(id, approval, check, fingerprint),
    prepareAgentPluginUninstall: (...args) => runtime.prepareAgentPluginUninstall(...args),
    ...(takePackage ? { installFile } : {}),
    ...(options.publication ? {
      publication: hostPublication(options.publication),
      publicationOffered: () => options.publication?.()?.offered() === true,
    } : {}),
  });
  async function onLink<T>(peer: string, run: () => Promise<T>): Promise<T> {
    const current = options.captureLink(peer);
    if (!current()) return unavailable();
    const result = await run();
    if (!current()) return unavailable();
    return result;
  }
  const projection = createPluginResourceProjection({
    list: listForRead, find,
    revision: ghost => JSON.stringify([ghost.manifest.version, ghostInstallApprovalToken(ghost.approval)]),
    unread: () => null, translate: i18n.t, pages: false, showLocation: false, reconnectSuggestion: ghostReconnectSuggestion,
  }, [{ id: 'management:snapshot', label: 'Manage plugins' }]);
  return {
    provider: {
      ...projection,
      list: (context, request) => onLink(context.controllerDeviceId, () => projection.list(context, request)),
      get: (context, request) => onLink(context.controllerDeviceId, () => projection.get(context, request)),
      invoke: (context, request) => onLink(context.controllerDeviceId, async () => {
        const peer = context.controllerDeviceId;
        if (request.actionId.startsWith('management:'))
          return management.invoke(peer, request);
        if (request.actionId !== 'enable' && request.actionId !== 'disable') {
          throw new RemoteResourceRegistryError('UNSUPPORTED_CAPABILITY', 'Plugin action is unavailable on this computer');
        }
        const current = options.capture(peer);
        const check = () => { if (!current()) unavailable(); };
        check();
        const id = request.resourceRef?.id;
        const ghost = id ? find(id) : undefined;
        if (!id || !ghost) return unavailable();
        await runtime.setEnabled(id, request.actionId === 'enable', ghostInstallApprovalToken(ghost.approval), check);
        return { effects: [{ kind: 'refresh-collection', collectionId: projection.collection.id }] };
      }),
    } satisfies RemoteResourceProvider,
    invalidate: () => management.invalidate(),
    activeCount: () => management.activeCount(),
    drain: () => management.drain(),
  };
}
