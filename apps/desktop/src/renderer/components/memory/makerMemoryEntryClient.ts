import {
  REMOTE_RESOURCE_INVOKE_CHANNEL,
  REMOTE_RESOURCE_PROTOCOL_VERSION,
} from '@cindy/device-link';
import {
  MAKER_MEMORY_REMOTE_ACTION,
  MAKER_MEMORY_REMOTE_COLLECTION_ID,
  parseMakerMemoryRemoteEnvelope,
  type MakerMemoryRemoteActionId,
  type MakerMemoryRemoteDetail,
  type MakerMemoryRemoteReadResult,
  type MakerMemoryRemoteScopeSummary,
} from '@cindy/maker-shared/maker-memory-remote';

import type { MemoryEntriesSource } from './MemoryEntriesView';
import type { MakerMemoryEntryRequest } from './memoryEntryInspectorContext';
import type { BotMemoryDetail } from '../../../shared/botMemory';
import { createIpcError, isIpcErrorCode } from '../../../shared/ipc-errors';
import type { MakerMemoryScopeSummary } from '../../../shared/makerMemoryEntries';
import { extractIpcError } from '@/utils/ipcError';

export type { MakerMemoryEntryRequest } from './memoryEntryInspectorContext';

const REMOTE_CLIENT = {
  protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION,
  primitives: [],
};

export class MakerMemoryRemoteUnsupportedError extends Error {
  constructor() {
    super('Remote computer does not support maker memory inspection');
    this.name = 'MakerMemoryRemoteUnsupportedError';
  }
}

export interface LoadedMakerMemoryEntry {
  scopeKey: string;
  scope: MakerMemoryScopeSummary | null;
  detail: BotMemoryDetail;
  source: MemoryEntriesSource;
}

function toScopeSummary(scope: MakerMemoryRemoteScopeSummary | null): MakerMemoryScopeSummary | null {
  return scope ? { ...scope } : null;
}

async function invokeRemoteMakerMemory<T>(
  deviceId: string,
  actionId: MakerMemoryRemoteActionId,
  input: Record<string, unknown>,
): Promise<T> {
  let raw: unknown;
  try {
    raw = await window.electronAPI.deviceLink.invoke(deviceId, REMOTE_RESOURCE_INVOKE_CHANNEL, [
      {
        client: REMOTE_CLIENT,
        collectionId: MAKER_MEMORY_REMOTE_COLLECTION_ID,
        actionId,
        input,
      },
    ]);
  } catch (error) {
    const code = extractIpcError(error)?.code;
    if (code === 'NOT_FOUND' || code === 'UNSUPPORTED_CAPABILITY') {
      throw new MakerMemoryRemoteUnsupportedError();
    }
    throw error;
  }
  const envelope = parseMakerMemoryRemoteEnvelope<T>(
    raw && typeof raw === 'object' ? (raw as { result?: unknown }).result : null,
  );
  if (!envelope) {
    throw createIpcError('INTERNAL', 'Invalid remote memory response');
  }
  if (!envelope.ok) {
    throw createIpcError(
      isIpcErrorCode(envelope.code) ? envelope.code : 'INTERNAL',
      envelope.message,
    );
  }
  return envelope.value;
}

function createRemoteSource(deviceId: string, scopeKey: string): MemoryEntriesSource {
  return {
    key: `remote:${deviceId}:${scopeKey}`,
    list: () => Promise.resolve([]),
    read: async (filename) => {
      const loaded = await invokeRemoteMakerMemory<MakerMemoryRemoteReadResult>(
        deviceId,
        MAKER_MEMORY_REMOTE_ACTION.READ,
        { scopeKey, filename },
      );
      return loaded.detail;
    },
    update: (input) =>
      invokeRemoteMakerMemory<MakerMemoryRemoteDetail>(
        deviceId,
        MAKER_MEMORY_REMOTE_ACTION.UPDATE,
        { scopeKey, ...input },
      ),
    delete: async (input) => {
      await invokeRemoteMakerMemory<{ deleted: boolean }>(
        deviceId,
        MAKER_MEMORY_REMOTE_ACTION.DELETE,
        { scopeKey, ...input },
      );
    },
  };
}

function createLocalSource(scopeKey: string): MemoryEntriesSource {
  const api = window.electronAPI.maker.memoryEntries;
  return {
    key: `local:${scopeKey}`,
    list: (query) => api.list(scopeKey, query),
    read: (filename) => api.read(scopeKey, filename),
    update: (input) => api.update({ scopeKey, ...input }),
    delete: (input) => api.delete({ scopeKey, ...input }),
  };
}

export async function loadMakerMemoryEntry(
  request: MakerMemoryEntryRequest,
): Promise<LoadedMakerMemoryEntry> {
  if (request.deviceId) {
    const loaded = await invokeRemoteMakerMemory<MakerMemoryRemoteReadResult>(
      request.deviceId,
      MAKER_MEMORY_REMOTE_ACTION.READ,
      {
        filename: request.filename,
        ...(request.scope ? { scope: request.scope } : {}),
        ...(request.scope !== 'user' && request.task ? { task: request.task } : {}),
      },
    );
    return {
      scopeKey: loaded.scopeKey,
      scope: toScopeSummary(loaded.scope),
      detail: loaded.detail,
      source: createRemoteSource(request.deviceId, loaded.scopeKey),
    };
  }
  const api = window.electronAPI.maker.memoryEntries;
  const { scopes, taskScopeKey } = await api.scopes(
    request.scope === 'user' ? undefined : (request.task ?? undefined),
  );
  const userScope = scopes.find((item) => item.kind === 'user') ?? null;
  if (request.scope === 'user') {
    if (!userScope) throw createIpcError('NOT_FOUND', 'Memory scope not found');
    const detail = await api.read(userScope.scopeKey, request.filename);
    return {
      scopeKey: userScope.scopeKey,
      scope: userScope,
      detail,
      source: createLocalSource(userScope.scopeKey),
    };
  }
  if (request.scope === 'project') {
    if (!taskScopeKey) throw createIpcError('NOT_FOUND', 'Memory scope not found');
    const detail = await api.read(taskScopeKey, request.filename);
    const scope = scopes.find((item) => item.scopeKey === taskScopeKey) ?? null;
    return {
      scopeKey: taskScopeKey,
      scope,
      detail,
      source: createLocalSource(taskScopeKey),
    };
  }
  if (taskScopeKey) {
    try {
      const detail = await api.read(taskScopeKey, request.filename);
      const scope = scopes.find((item) => item.scopeKey === taskScopeKey) ?? null;
      return {
        scopeKey: taskScopeKey,
        scope,
        detail,
        source: createLocalSource(taskScopeKey),
      };
    } catch (error) {
      if (extractIpcError(error)?.code !== 'NOT_FOUND') throw error;
    }
  }
  if (!userScope) throw createIpcError('NOT_FOUND', 'Memory scope not found');
  const detail = await api.read(userScope.scopeKey, request.filename);
  return {
    scopeKey: userScope.scopeKey,
    scope: userScope,
    detail,
    source: createLocalSource(userScope.scopeKey),
  };
}
