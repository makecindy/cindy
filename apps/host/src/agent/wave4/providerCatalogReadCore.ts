import { registerCatalogCheck } from '../../device-link/receivedCatalogDeliveryCore.js';
import { isScopedPeer, PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL, type ProviderShareReceivedCatalog } from '@cindy/device-link';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';

type Register = (check: () => boolean) => void;
export interface CatalogReadScope {
  signal: AbortSignal;
  assertCurrent(): void;
  registerReplyCheck?: Register;
}

export type CatalogReader = (args: readonly unknown[], scope: CatalogReadScope) =>
  Promise<{ ready: boolean; shares: ProviderShareReceivedCatalog[] }>;

function denied(): never {
  throwIpcError('PERMISSION_DENIED', 'Original catalog controller required');
}

export function catalogOptions(args: readonly unknown[]) {
  if (!Array.isArray(args) || args.length > 1) denied();
  if (!args.length) return [{ capabilities: [] }];
  const input = args[0];
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => key !== 'includeCatalog' && key !== 'capabilities')) denied();
  const { includeCatalog, capabilities } = input;
  if (includeCatalog !== undefined && typeof includeCatalog !== 'boolean') denied();
  if (capabilities !== undefined && (!Array.isArray(capabilities) || capabilities.length > 64 ||
      capabilities.some(value => typeof value !== 'string' || !value.trim().length || value.length > 128))) denied();
  if (includeCatalog === false) return [{ includeCatalog: false }];
  return [{ capabilities: capabilities ? [...capabilities] : [] }];
}

export function controlledCatalogReader(read: CatalogReader) {
  return async (args: readonly unknown[], assertAuthorized: () => void, signal: AbortSignal) => {
    const source = getDeviceLinkInvokeContext();
    if (!source || source.sharedTask || source.channel !== PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL ||
        !source.controllerDeviceId || isScopedPeer(source.controllerDeviceId) ||
        typeof assertAuthorized !== 'function' || !(signal instanceof AbortSignal)) denied();
    const controller = source.controllerDeviceId;
    const checkController = () => {
      signal.throwIfAborted();
      if (source.sharedTask || source.channel !== PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL ||
          controller !== source.controllerDeviceId || assertAuthorized() !== undefined) denied();
    };
    checkController();
    const input = catalogOptions(args);
    const result = await read(input, { signal, assertCurrent: checkController,
      registerReplyCheck: check => registerCatalogCheck(signal, check),
    });
    checkController();
    return result;
  };
}
