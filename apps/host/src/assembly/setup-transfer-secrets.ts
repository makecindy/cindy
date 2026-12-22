import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { listCustomProviders } from '../../../desktop/src/main/maker-host/custom-provider-store.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type { createHostProviderConfig } from '../agent/provider-config.js';
import { hostSetupSecretPorts, type HostSetupCustomMcp } from '../agent/wave4/setupTransferSecretsCore.js';
import { providerWriters, type WriterSource } from './wiring/profile-models.js';

type Grant = { key: string; authorize(key: string, operation: 'read' | 'write' | 'remove'): void };

export interface SetupTransferSecretServices extends WriterSource {
  readonly taskWriteAdmission: { readOwnerStamp(): HostIpcOwnerStamp };
  readonly pluginGateway?: { readonly customMcp: HostSetupCustomMcp } | null;
  readonly plugins?: {
    readonly manager: { listReadOnly(): readonly InstalledGhost[] };
    readonly secret: { ghostSecretSaved(id: string, key: string): boolean; storeGhostSecret(id: string, key: string, value: string): boolean };
    readonly authorization: { changed(id: string, source: 'secret', ref: string): void };
  } | null;
  readonly broadcastMcpChanged?: (owner: HostIpcOwnerStamp) => void;
  readonly refreshMcpHarnesses?: (owner: HostIpcOwnerStamp) => Promise<void>;
  captureOwnerCredentials?(grant: Grant & { access: 'write' }, authorize: () => void): { write(value: string): void } | null;
}

export function hostSetupTransferSecrets(s: SetupTransferSecretServices,
  config: ReturnType<typeof createHostProviderConfig> | null, assertCurrent: () => void) {
  const owner = s.taskWriteAdmission.readOwnerStamp();
  const { broadcastMcpChanged, refreshMcpHarnesses, captureOwnerCredentials } = s;
  const admin = providerWriters(s).admin;
  if (!config || !admin || !owner.dataOwnerId || !broadcastMcpChanged || !refreshMcpHarnesses || !captureOwnerCredentials
    || s.providerConfig !== config || !s.pluginGateway?.customMcp) return null;
  const sameOwner = () => {
    assertCurrent();
    const now = s.taskWriteAdmission.readOwnerStamp();
    if (now.dataOwnerId !== owner.dataOwnerId || now.ownerGeneration !== owner.ownerGeneration) {
      throwIpcError('OWNER_CHANGED', 'Active account changed');
    }
  };
  return hostSetupSecretPorts({
    ownerId: () => owner.dataOwnerId,
    provider: () => (s.providerConfig === config ? { config, admin } : null),
    listProviders: () => listCustomProviders(),
    providerChanged: () => s.hostProviderSettings.broadcastProviderChanged(),
    customMcp: () => s.pluginGateway?.customMcp ?? null,
    async mcpChanged() {
      broadcastMcpChanged(owner);
      await refreshMcpHarnesses(owner).catch(() => {});
    },
    credential(key, check) {
      return captureOwnerCredentials.call(s, { key, access: 'write', authorize(requested, operation) {
        if (requested !== key || operation !== 'write') throwIpcError('PRECONDITION_FAILED', 'Credential grant mismatch');
      } }, check);
    },
    plugins() {
      const runtime = s.plugins;
      return runtime ? {
        roster: () => runtime.manager.listReadOnly(),
        saved: (id, key) => runtime.secret.ghostSecretSaved(id, key),
        store: (id, key, value) => runtime.secret.storeGhostSecret(id, key, value),
        changed: (id, key) => runtime.authorization.changed(id, 'secret', key),
      } : null;
    },
  }, sameOwner);
}
