import {
  REMOTE_RESOURCE_GET_CHANNEL,
  REMOTE_RESOURCE_INVOKE_CHANNEL,
  REMOTE_RESOURCE_LIST_CHANNEL,
  REMOTE_RESOURCE_MANIFEST_CHANNEL,
  parseRemoteActionInvokeRequest,
  parseRemoteCollectionListRequest,
  parseRemoteResourceGetRequest,
  parseRemoteResourceManifestRequest,
} from '@cindy/device-link';

import { getDeviceLinkInvokeContext } from './invoke-context.js';
import {
  RemoteResourceRegistryError,
  type RemoteResourceRegistry,
  type RemoteResourceHostContext,
} from './remoteResourceRegistry.js';
import type { IpcHandlerRegistry } from '../maker-ipc/ipcHandlerRegistry.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { createLogger } from '../logger.js';

const log = createLogger('device-link:remote-resources-ipc');

function requireRemoteContext(expectedChannel: string): RemoteResourceHostContext {
  const context = getDeviceLinkInvokeContext();
  if (!context || context.channel !== expectedChannel) {
    throwIpcError('PERMISSION_DENIED', 'remote resource API is only available through device-link');
  }
  return { controllerDeviceId: context.controllerDeviceId };
}

function rethrowRegistryError(error: unknown): never {
  if (error instanceof RemoteResourceRegistryError && error.code !== 'INTERNAL') {
    throwIpcError(error.code, error.message);
  }
  log.warn('remote resource provider failed', {
    error: error instanceof Error ? error.message : String(error),
  });
  throwIpcError('INTERNAL', 'remote resource provider failed');
}

export function registerRemoteResourceHandlers(
  handlers: IpcHandlerRegistry,
  registry: RemoteResourceRegistry,
  assertAccess?: (context: RemoteResourceHostContext) => void,
): void {
  handlers.handle(REMOTE_RESOURCE_MANIFEST_CHANNEL, async (_event, raw: unknown) => {
    const context = requireRemoteContext(REMOTE_RESOURCE_MANIFEST_CHANNEL);
    assertAccess?.(context);
    const request = parseRemoteResourceManifestRequest(raw);
    if (!request) throwIpcError('INVALID_PARAMS', 'invalid remote resource manifest request');
    return registry.manifest(context, request);
  });

  handlers.handle(REMOTE_RESOURCE_LIST_CHANNEL, async (_event, raw: unknown) => {
    const context = requireRemoteContext(REMOTE_RESOURCE_LIST_CHANNEL);
    assertAccess?.(context);
    const request = parseRemoteCollectionListRequest(raw);
    if (!request) throwIpcError('INVALID_PARAMS', 'invalid remote resource list request');
    try {
      return await registry.list(context, request);
    } catch (error) {
      rethrowRegistryError(error);
    }
  });

  handlers.handle(REMOTE_RESOURCE_GET_CHANNEL, async (_event, raw: unknown) => {
    const context = requireRemoteContext(REMOTE_RESOURCE_GET_CHANNEL);
    assertAccess?.(context);
    const request = parseRemoteResourceGetRequest(raw);
    if (!request) throwIpcError('INVALID_PARAMS', 'invalid remote resource get request');
    try {
      return await registry.get(context, request);
    } catch (error) {
      rethrowRegistryError(error);
    }
  });

  handlers.handle(REMOTE_RESOURCE_INVOKE_CHANNEL, async (_event, raw: unknown) => {
    const context = requireRemoteContext(REMOTE_RESOURCE_INVOKE_CHANNEL);
    assertAccess?.(context);
    const request = parseRemoteActionInvokeRequest(raw);
    if (!request) throwIpcError('INVALID_PARAMS', 'invalid remote resource action request');
    try {
      return await registry.invoke(context, request);
    } catch (error) {
      rethrowRegistryError(error);
    }
  });
}

export const __testing = { rethrowRegistryError };
