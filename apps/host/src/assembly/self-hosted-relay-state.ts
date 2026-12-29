import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { isDeviceLinkInvoke } from '../../../desktop/src/main/device-link/invoke-context.js';
import type { DeviceLinkSettings } from '../../../desktop/src/main/device-link/settings-store.js';
import type { HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import type { createCredentialStore } from '../credentials/store.mjs';
import {
  createHostSelfHostedRelayState,
  type HostRelayPush,
  type HostRelayRuntime,
} from '../device-link/selfHostedRelayStateCore.js';
import type { RequestDocumentScope } from './request-document.js';

type CredentialStore = Pick<Awaited<ReturnType<typeof createCredentialStore>>, 'relayRecord'>;

export interface HostSelfHostedRelayAssemblyPorts {
  profileDir: string;
  admission: Pick<HostTaskWriteAdmissionDeps, 'readOwnerStamp' | 'isOwnerBoundaryPending' | 'profileHoldGeneration'>;
  isHeldForDesktop(): boolean;
  captureDocument(ctx: HostIpcHandlerContext): RequestDocumentScope | null;
  authenticated(): boolean;
  credentialStore(): CredentialStore | null;
  deviceLinkSettings(): Pick<DeviceLinkSettings, 'agentNetEnabled' | 'agentNetOnlyEncrypted' | 'agentNetChangedBy' | 'agentNetRemoved'>;
  relayRuntime?(owner: string): HostRelayRuntime | null;
  publish(event: HostRelayPush): void;
  watchFile?(file: string, onChange: () => void): () => void;
}

export function assembleHostSelfHostedRelayState(ports: HostSelfHostedRelayAssemblyPorts) {
  const credentials = new WeakMap<CredentialStore, { relayRecord: CredentialStore['relayRecord'] }>();
  return createHostSelfHostedRelayState({
    profileDir: ports.profileDir,
    owner: () => {
      try { return ports.admission.readOwnerStamp(); } catch { return null; }
    },
    ownerBoundaryPending: () => ports.admission.isOwnerBoundaryPending(),
    holdGeneration: () => ports.admission.profileHoldGeneration(),
    isHeld: () => ports.isHeldForDesktop(),
    remote: isDeviceLinkInvoke,
    captureDocument: ctx => ports.captureDocument(ctx),
    authenticated: () => ports.authenticated(),
    credentials() {
      const store = ports.credentialStore();
      if (!store) return null;
      let bound = credentials.get(store);
      if (!bound) {
        bound = { relayRecord: (owner, relayId, assertCurrent, root) => store.relayRecord(owner, relayId, assertCurrent, root) };
        credentials.set(store, bound);
      }
      return bound;
    },
    readSettings() {
      const settings = ports.deviceLinkSettings();
      return {
        agentNetEnabled: settings.agentNetEnabled,
        agentNetOnlyEncrypted: settings.agentNetOnlyEncrypted,
        agentNetChangedBy: settings.agentNetChangedBy,
        agentNetRemoved: settings.agentNetRemoved,
      };
    },
    runtime: owner => ports.relayRuntime?.(owner) ?? null,
    publish: event => ports.publish(event),
    ...(ports.watchFile ? { watchFile: ports.watchFile } : {}),
  });
}
