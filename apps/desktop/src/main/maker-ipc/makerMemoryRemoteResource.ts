import { isSharedTaskPeer, type RemoteActionInvokeRequest, type RemoteActionInvokeResponse } from '@cindy/device-link';
import { USER_MEMORY_SCOPE_KEY } from '@cindy/maker-core';
import {
  MAKER_MEMORY_REMOTE_ACTION,
  MAKER_MEMORY_REMOTE_COLLECTION_ID,
  MAKER_MEMORY_REMOTE_RESOURCE_KIND,
  type MakerMemoryRemoteEnvelope,
  type MakerMemoryRemoteReadResult,
} from '@cindy/maker-shared/maker-memory-remote';

import { isIpcError } from '../../shared/ipc-errors.js';
import {
  RemoteResourceRegistryError,
  remoteResourceRegistry,
  type RemoteResourceHostContext,
  type RemoteResourceProvider,
} from '../device-link/remoteResourceRegistry.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { MakerMemoryEntriesService } from './makerMemoryEntriesService.js';

const DOMAIN_ERROR_CODES = new Set([
  'NOT_FOUND',
  'PRECONDITION_FAILED',
  'INVALID_PARAMS',
  'MAKER_MEMORY_NOT_READY',
  'OWNER_CHANGED',
  'CONFLICT',
  'PERMISSION_DENIED',
]);

function stripCodePrefix(code: string, message: string): string {
  const prefix = `[${code}] `;
  return message.startsWith(prefix) ? message.slice(prefix.length) : message;
}

function responseOf<T>(envelope: MakerMemoryRemoteEnvelope<T>): RemoteActionInvokeResponse {
  return { effects: [], result: envelope };
}

function recordOf(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new RemoteResourceRegistryError('INVALID_PARAMS', 'Invalid memory request payload');
  }
  return value as Record<string, unknown>;
}

async function resolveAndRead(
  service: MakerMemoryEntriesService,
  input: Record<string, unknown>,
): Promise<MakerMemoryRemoteReadResult> {
  const filename = input.filename;
  if (typeof input.scopeKey === 'string' && input.scopeKey.length > 0) {
    const [{ scopes }, detail] = await Promise.all([
      service.scopes(undefined),
      service.read(input.scopeKey, filename),
    ]);
    const scope = scopes.find((item) => item.scopeKey === input.scopeKey) ?? null;
    return { scopeKey: input.scopeKey, scope, detail };
  }
  const requestedScope = input.scope;
  if (requestedScope !== undefined && requestedScope !== 'user' && requestedScope !== 'project') {
    throw new RemoteResourceRegistryError('INVALID_PARAMS', 'Invalid memory scope');
  }
  if (requestedScope === 'user') {
    const [{ scopes }, detail] = await Promise.all([
      service.scopes(undefined),
      service.read(USER_MEMORY_SCOPE_KEY, filename),
    ]);
    const scope = scopes.find((item) => item.scopeKey === USER_MEMORY_SCOPE_KEY) ?? null;
    return { scopeKey: USER_MEMORY_SCOPE_KEY, scope, detail };
  }
  const task = input.task ?? undefined;
  const { scopes, taskScopeKey } = await service.scopes(task);
  if (requestedScope === 'project') {
    if (!taskScopeKey) {
      throwIpcError('NOT_FOUND', 'Memory scope not found');
    }
    const detail = await service.read(taskScopeKey, filename);
    const scope = scopes.find((item) => item.scopeKey === taskScopeKey) ?? null;
    return { scopeKey: taskScopeKey, scope, detail };
  }
  if (taskScopeKey) {
    try {
      const detail = await service.read(taskScopeKey, filename);
      const scope = scopes.find((item) => item.scopeKey === taskScopeKey) ?? null;
      return { scopeKey: taskScopeKey, scope, detail };
    } catch (error) {
      if (!isIpcError(error) || error.code !== 'NOT_FOUND') throw error;
    }
  }
  const detail = await service.read(USER_MEMORY_SCOPE_KEY, filename);
  const scope = scopes.find((item) => item.scopeKey === USER_MEMORY_SCOPE_KEY) ?? null;
  return { scopeKey: USER_MEMORY_SCOPE_KEY, scope, detail };
}

export function createMakerMemoryRemoteProvider(
  resolveService: (context: RemoteResourceHostContext, write: boolean) => MakerMemoryEntriesService,
): RemoteResourceProvider {
  return {
    collection: {
      id: MAKER_MEMORY_REMOTE_COLLECTION_ID,
      resourceKind: MAKER_MEMORY_REMOTE_RESOURCE_KIND,
      title: 'Saved Memories',
      placement: 'hidden',
      actions: [
        { id: MAKER_MEMORY_REMOTE_ACTION.SCOPES, label: 'List memory scopes' },
        { id: MAKER_MEMORY_REMOTE_ACTION.LIST, label: 'List memories' },
        { id: MAKER_MEMORY_REMOTE_ACTION.READ, label: 'Read memory' },
        { id: MAKER_MEMORY_REMOTE_ACTION.UPDATE, label: 'Update memory' },
        { id: MAKER_MEMORY_REMOTE_ACTION.DELETE, label: 'Delete memory' },
      ],
    },
    async list(context) {
      if (isSharedTaskPeer(context.controllerDeviceId)) {
        throw new RemoteResourceRegistryError('UNSUPPORTED_CAPABILITY', 'Shared task peers cannot access maker memory');
      }
      return {
        collectionId: MAKER_MEMORY_REMOTE_COLLECTION_ID,
        revision: '1',
        items: [],
      };
    },
    async invoke(
      context: RemoteResourceHostContext,
      request: RemoteActionInvokeRequest,
    ): Promise<RemoteActionInvokeResponse> {
      if (isSharedTaskPeer(context.controllerDeviceId)) {
        throw new RemoteResourceRegistryError('UNSUPPORTED_CAPABILITY', 'Shared task peers cannot access maker memory');
      }
      const actionId = request.actionId;
      const write = actionId === MAKER_MEMORY_REMOTE_ACTION.UPDATE || actionId === MAKER_MEMORY_REMOTE_ACTION.DELETE;
      if (write) context.assertWrite?.();
      const input = request.input === undefined ? {} : recordOf(request.input);
      try {
        const service = resolveService(context, write);
        if (actionId === MAKER_MEMORY_REMOTE_ACTION.SCOPES) {
          const value = await service.scopes(input.task);
          return responseOf({ ok: true, value });
        }
        if (actionId === MAKER_MEMORY_REMOTE_ACTION.LIST) {
          const value = await service.list(input.scopeKey, input.query);
          return responseOf({ ok: true, value });
        }
        if (actionId === MAKER_MEMORY_REMOTE_ACTION.READ) {
          const value = await resolveAndRead(service, input);
          return responseOf({ ok: true, value });
        }
        if (actionId === MAKER_MEMORY_REMOTE_ACTION.UPDATE) {
          const value = await service.update({
            scopeKey: input.scopeKey,
            filename: input.filename,
            title: input.title,
            body: input.body,
            expectedUpdatedAt: input.expectedUpdatedAt,
          });
          context.assertWrite?.();
          return responseOf({ ok: true, value });
        }
        if (actionId === MAKER_MEMORY_REMOTE_ACTION.DELETE) {
          await service.delete({
            scopeKey: input.scopeKey,
            filename: input.filename,
            expectedUpdatedAt: input.expectedUpdatedAt,
          });
          context.assertWrite?.();
          return responseOf({ ok: true, value: { deleted: true } });
        }
        throw new RemoteResourceRegistryError('UNSUPPORTED_CAPABILITY', 'Unknown maker memory action');
      } catch (error) {
        if (error instanceof RemoteResourceRegistryError) throw error;
        if (isIpcError(error) && DOMAIN_ERROR_CODES.has(error.code)) {
          return responseOf({
            ok: false,
            code: error.code,
            message: stripCodePrefix(error.code, error.message),
          });
        }
        throw error;
      }
    },
  };
}

let unregisterMakerMemoryRemote: (() => void) | null = null;

export function registerMakerMemoryRemoteResource(service: MakerMemoryEntriesService): () => void {
  unregisterMakerMemoryRemote?.();
  const unregister = remoteResourceRegistry.register(createMakerMemoryRemoteProvider(() => service));
  unregisterMakerMemoryRemote = unregister;
  return () => {
    unregister();
    if (unregisterMakerMemoryRemote === unregister) unregisterMakerMemoryRemote = null;
  };
}
