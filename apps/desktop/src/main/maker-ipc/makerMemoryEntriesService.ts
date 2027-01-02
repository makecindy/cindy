import path from 'node:path';

import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import {
  findListedMemoryProject,
  type MakerMemoryManager,
  type MakerMemoryStore,
} from '@cindy/maker-core';

import type { BotMemoryDetail, BotMemorySummary } from '../../shared/botMemory.js';
import type {
  MakerMemoryScopesResult,
  MakerMemoryScopeSummary,
  MakerMemorySharingResult,
} from '../../shared/makerMemoryEntries.js';
import { requireObject, throwIpcError } from '../utils/ipcValidate.js';
import { MAKER_INVOKE } from './channels.js';
import {
  createMemoryEntryAccess,
  parseMemoryEntryDelete,
  parseMemoryEntryUpdate,
  readMemoryFilename,
  translateMemoryStoreError,
  type MemoryEntryTarget,
} from './memoryEntries.js';
import { trackManualTeammateWrite } from './memoryTidyWriteActivityCore.js';

const SSH_SCOPE_KEY_RE = /^ssh:([^:]*):(.*)$/s;
const SCOPE_KEY_MAX = 4096;

export interface MakerMemoryEntriesDeps {
  getManager(): Pick<MakerMemoryManager, 'listScopes' | 'listSharedUserMemories' | 'setUserMemorySharing'> & {
    getStore(scopeKey: string, opts?: { skipDisabledCheck?: boolean }): Promise<MakerMemoryStore>;
  };
  resolveTaskScopeKey(workingDir: string, remoteHostId: string | null): Promise<string | null>;
  captureOwner(): { assertCurrent(): void };
}

function describeScope(scope: {
  scopeKey: string;
  kind: 'user' | 'project';
  count: number;
}): MakerMemoryScopeSummary {
  if (scope.kind === 'user') return { ...scope };
  const ssh = SSH_SCOPE_KEY_RE.exec(scope.scopeKey);
  if (ssh) {
    let host = ssh[1]!;
    try {
      host = decodeURIComponent(host);
    } catch {
    }
    const remotePath = ssh[2]!;
    return { ...scope, name: path.posix.basename(remotePath) || remotePath, path: remotePath, host };
  }
  return { ...scope, name: path.basename(scope.scopeKey) || scope.scopeKey, path: scope.scopeKey };
}

function readTaskLocation(raw: unknown): { workingDir: string; remoteHostId: string | null } | null {
  if (raw === undefined || raw === null) return null;
  const body = requireObject(raw);
  const { workingDir, remoteHostId } = body;
  if (
    typeof workingDir !== 'string' ||
    !workingDir ||
    workingDir.length > SCOPE_KEY_MAX ||
    workingDir.includes('\0') ||
    !(path.isAbsolute(workingDir) || path.posix.isAbsolute(workingDir))
  ) {
    throwIpcError('INVALID_PARAMS', 'Invalid working directory');
  }
  if (remoteHostId !== undefined && remoteHostId !== null && (typeof remoteHostId !== 'string' || !remoteHostId || remoteHostId.length > 256)) {
    throwIpcError('INVALID_PARAMS', 'Invalid remote host');
  }
  return { workingDir, remoteHostId: remoteHostId ?? null };
}

export function createMakerMemoryEntriesService(deps: MakerMemoryEntriesDeps) {
  const access = createMemoryEntryAccess();

  async function listed(rawScopeKey: unknown) {
    if (typeof rawScopeKey !== 'string' || !rawScopeKey || rawScopeKey.length > SCOPE_KEY_MAX) {
      throwIpcError('INVALID_PARAMS', 'Invalid memory scope');
    }
    const owner = deps.captureOwner();
    const manager = deps.getManager();
    const scopes = await manager.listScopes().catch(translateMemoryStoreError);
    owner.assertCurrent();
    if (!scopes.some((scope) => scope.scopeKey === rawScopeKey)) {
      throwIpcError('NOT_FOUND', 'Memory scope not found');
    }
    return { scopeKey: rawScopeKey, manager, owner };
  }

  async function open(rawScopeKey: unknown): Promise<MemoryEntryTarget> {
    const { scopeKey, manager, owner } = await listed(rawScopeKey);
    const store = await manager
      .getStore(scopeKey, { skipDisabledCheck: true })
      .catch(translateMemoryStoreError);
    owner.assertCurrent();
    return { store, lockKey: scopeKey };
  }

  async function bound<T>(run: () => Promise<T>): Promise<T> {
    const owner = deps.captureOwner();
    const result = await run();
    owner.assertCurrent();
    return result;
  }

  return {
    async scopes(rawTask?: unknown): Promise<MakerMemoryScopesResult> {
      const task = readTaskLocation(rawTask);
      return bound(async () => {
        const manager = deps.getManager();
        const scopes = (await manager.listScopes().catch(translateMemoryStoreError)).map(describeScope);
        const resolved = task
          ? await deps.resolveTaskScopeKey(task.workingDir, task.remoteHostId).catch(() => null)
          : null;
        const match = findListedMemoryProject(scopes, resolved);
        return { scopes, taskScopeKey: match?.scopeKey ?? null };
      });
    },

    async list(rawScopeKey: unknown, rawQuery?: unknown): Promise<BotMemorySummary[]> {
      if (rawQuery !== undefined && rawQuery !== null && (typeof rawQuery !== 'string' || rawQuery.length > 200)) {
        throwIpcError('INVALID_PARAMS', 'Invalid query');
      }
      return bound(async () => access.list((await open(rawScopeKey)).store, rawQuery));
    },

    async read(rawScopeKey: unknown, rawFilename: unknown): Promise<BotMemoryDetail> {
      const filename = readMemoryFilename(rawFilename);
      return bound(async () => access.read((await open(rawScopeKey)).store, filename));
    },

    async update(raw: unknown): Promise<BotMemoryDetail> {
      const body = requireObject(raw);
      const update = parseMemoryEntryUpdate({
        filename: body.filename,
        title: body.title,
        body: body.body,
        expectedUpdatedAt: body.expectedUpdatedAt,
      });
      return bound(async () => {
        const target = await open(body.scopeKey);
        return trackManualTeammateWrite({ workspace: target.lockKey }, () => access.update(target, update));
      });
    },

    async delete(raw: unknown): Promise<void> {
      const body = requireObject(raw);
      const target = parseMemoryEntryDelete({
        filename: body.filename,
        expectedUpdatedAt: body.expectedUpdatedAt,
      });
      return bound(async () => {
        const opened = await open(body.scopeKey);
        return trackManualTeammateWrite({ workspace: opened.lockKey }, () => access.delete(opened, target));
      });
    },

    async sharing(): Promise<MakerMemorySharingResult> {
      return bound(async () => {
        const records = await deps.getManager().listSharedUserMemories().catch(translateMemoryStoreError);
        return { approved: records.map((record) => record.filename) };
      });
    },

    async setSharing(raw: unknown): Promise<MakerMemorySharingResult> {
      const body = requireObject(raw);
      const { filename, expected } = parseMemoryEntryDelete({
        filename: body.filename,
        expectedUpdatedAt: body.expectedUpdatedAt,
      });
      const { shared } = body;
      if (typeof shared !== 'boolean') throwIpcError('INVALID_PARAMS', 'Invalid memory sharing');
      const owner = deps.captureOwner();
      return access.serialized('sharing', async () => {
        owner.assertCurrent();
        const records = await deps.getManager()
          .setUserMemorySharing({ filename, expectedUpdatedAt: expected, shared }, () => owner.assertCurrent())
          .catch(translateMemoryStoreError);
        return { approved: records.map((record) => record.filename) };
      });
    },
  };
}

export type MakerMemoryEntriesService = ReturnType<typeof createMakerMemoryEntriesService>;

export function registerMakerMemoryEntriesIpc(
  ipc: Pick<IpcMain, 'handle'>,
  deps: {
    service: MakerMemoryEntriesService;
    assertTrustedSender(event: IpcMainInvokeEvent): void;
  },
): void {
  const { service, assertTrustedSender } = deps;
  ipc.handle(MAKER_INVOKE.MEMORY_ENTRIES_SCOPES, async (event, task: unknown) => {
    assertTrustedSender(event);
    return service.scopes(task);
  });
  ipc.handle(MAKER_INVOKE.MEMORY_ENTRIES_LIST, async (event, scopeKey: unknown, query: unknown) => {
    assertTrustedSender(event);
    return service.list(scopeKey, query);
  });
  ipc.handle(MAKER_INVOKE.MEMORY_ENTRIES_READ, async (event, scopeKey: unknown, filename: unknown) => {
    assertTrustedSender(event);
    return service.read(scopeKey, filename);
  });
  ipc.handle(MAKER_INVOKE.MEMORY_ENTRIES_UPDATE, async (event, body: unknown) => {
    assertTrustedSender(event);
    return service.update(body);
  });
  ipc.handle(MAKER_INVOKE.MEMORY_ENTRIES_DELETE, async (event, body: unknown) => {
    assertTrustedSender(event);
    await service.delete(body);
  });
  ipc.handle(MAKER_INVOKE.MEMORY_ENTRIES_SHARING, async (event) => {
    assertTrustedSender(event);
    return service.sharing();
  });
  ipc.handle(MAKER_INVOKE.MEMORY_ENTRIES_SET_SHARING, async (event, body: unknown) => {
    assertTrustedSender(event);
    return service.setSharing(body);
  });
}
