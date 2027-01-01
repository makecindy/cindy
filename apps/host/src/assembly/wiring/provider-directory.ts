import { readDeviceProviderCatalog } from '../../../../desktop/src/main/remote-agent/controller/deviceCatalog.js';
import { isProviderShareAgentDeviceId } from '../../../../desktop/src/shared/providerShare.js';
import type { createHostDeviceLink } from '../../device-link.js';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { requireHostWindowBinding } from '../../ipc/document-lifetime.js';
import { catalogOptions } from '../../agent/wave4/providerCatalogReadCore.js';
import {
  createReceivedDirectory,
  type ProviderDirectoryServices,
  type ReceivedShareHostSession,
} from '../../agent/wave4/receivedCatalogCore.js';

export type { ProviderDirectoryServices, ReceivedShareHostSession };
export type ProviderDirectoryResult = Awaited<ReturnType<ReturnType<typeof createReceivedDirectory>['read']>>;
export interface ProviderShareDirectoryOverride {
  readonly directory: {
    providerDirectory(args: readonly unknown[], caller: HostIpcHandlerContext): Promise<ProviderDirectoryResult>;
  };
  readRemoteContextWindowCatalog(
    deviceId: string,
    explicitLink?: Pick<ReturnType<typeof createHostDeviceLink>, 'invokeRemoteWorker'> | null,
  ): ReturnType<typeof readDeviceProviderCatalog>;
}
const directories = new WeakMap<ProviderDirectoryServices, ReturnType<typeof createReceivedDirectory>>();
const shareDirectoryOverrides = new WeakMap<ProviderDirectoryServices, () => ProviderShareDirectoryOverride | null>();

export function attachProviderShareDirectory(
  services: ProviderDirectoryServices,
  override: () => ProviderShareDirectoryOverride | null,
): () => void {
  if (shareDirectoryOverrides.has(services)) throw new Error('Provider share directory override is already attached');
  shareDirectoryOverrides.set(services, override);
  return () => { if (shareDirectoryOverrides.get(services) === override) shareDirectoryOverrides.delete(services); };
}

export function attachReceivedCatalogTransport(...ports: Parameters<typeof createReceivedDirectory>) {
  const [services, link, ...rest] = ports;
  const directory: ReturnType<typeof createReceivedDirectory> = createReceivedDirectory(services,
    () => directories.get(services) === directory ? link() : null, ...rest);
  directories.set(services, directory);
  return directory.devicePorts;
}

export function wireProviderDirectory(services: ProviderDirectoryServices) {
  return {
    async providerDirectory(args: readonly unknown[], caller: HostIpcHandlerContext): Promise<ProviderDirectoryResult> {
      const override = shareDirectoryOverrides.get(services)?.() ?? null;
      if (override) return override.directory.providerDirectory(args, caller);
      if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Local catalog document required');
      requireHostWindowBinding(caller);
      const scope = services.captureDocument(caller);
      if (!scope || !caller.registerReplyCheck) throwIpcError('PERMISSION_DENIED', 'Missing catalog document');
      const input = catalogOptions(args);
      const directory = directories.get(services);
      if (!directory) return { ready: false, shares: [] };
      return directory.read(input, { ...scope, registerReplyCheck: caller.registerReplyCheck });
    },
  };
}

export function readHostRemoteContextWindowCatalog(
  services: ProviderDirectoryServices,
  link: Pick<ReturnType<typeof createHostDeviceLink>, 'invokeRemoteWorker'>,
  deviceId: string,
) {
  const override = shareDirectoryOverrides.get(services)?.() ?? null;
  if (override) return override.readRemoteContextWindowCatalog(deviceId, link);
  return readDeviceProviderCatalog(
    async (peer, channel, args) => {
      if (!isProviderShareAgentDeviceId(peer)) return link.invokeRemoteWorker(peer, channel, args);
      const directory = directories.get(services);
      if (!directory) throw new Error('SHARE_CATALOG_UNAVAILABLE');
      const result = await directory.read(catalogOptions(args), {
        signal: AbortSignal.timeout(15_000),
        assertCurrent() {
          if (directories.get(services) !== directory) throw new Error('SHARE_CATALOG_UNAVAILABLE');
        },
      }, peer);
      const share = result.ready ? result.shares.find(row => row.agentDeviceId === peer) : undefined;
      if (share?.status !== 'active' || !share.catalog) throw new Error('SHARE_CATALOG_UNAVAILABLE');
      return { ok: true, result: share.catalog };
    },
    deviceId,
  );
}
