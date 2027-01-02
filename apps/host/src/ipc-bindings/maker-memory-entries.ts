import { resolveMemoryScopeKey, type MakerMemoryManager } from '@cindy/maker-core';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createMakerMemoryEntriesService } from '../../../desktop/src/main/maker-ipc/makerMemoryEntriesService.js';
import type { BotMemoryDetail, BotMemorySummary } from '../../../desktop/src/shared/botMemory.js';
import type { MakerMemoryScopesResult, MakerMemoryScopeSummary, MakerMemorySharingResult } from '../../../desktop/src/shared/makerMemoryEntries.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { holdError, type ProfileHold } from '../agent/profile-hold.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields, ResultFields } from './index.js';

export interface MakerMemoryEntriesDeps {
  memoryEntries: HostTaskWriteAdmissionDeps & {
    getManager(): MakerMemoryManager | null;
    profileHold(): ProfileHold | null;
  };
}

const SCOPE_SUMMARY_FIELDS = {
  scopeKey: 'required',
  kind: 'required',
  count: 'required',
  name: 'optional',
  path: 'optional',
  host: 'optional',
} as const satisfies ResultFields<MakerMemoryScopeSummary>;

const SCOPES_RESULT_FIELDS = {
  scopes: 'required',
  taskScopeKey: 'required',
} as const satisfies ResultFields<MakerMemoryScopesResult>;

const ENTRY_SUMMARY_FIELDS = {
  filename: 'required',
  type: 'required',
  title: 'required',
  preview: 'required',
  updatedAt: 'required',
} as const satisfies ResultFields<BotMemorySummary>;

const ENTRY_DETAIL_FIELDS = {
  filename: 'required',
  type: 'required',
  title: 'required',
  body: 'required',
  updatedAt: 'required',
} as const satisfies ResultFields<BotMemoryDetail>;

const SHARING_RESULT_FIELDS = {
  approved: 'required',
} as const satisfies ResultFields<MakerMemorySharingResult>;

export const MAKER_MEMORY_ENTRIES_RESULT_FIELDS: HostIpcResultFields = {
  'maker:memory-entries:list': {
    'result[]': ENTRY_SUMMARY_FIELDS,
  },
  'maker:memory-entries:read': {
    result: ENTRY_DETAIL_FIELDS,
  },
  'maker:memory-entries:scopes': {
    result: SCOPES_RESULT_FIELDS,
    'result.scopes[]': SCOPE_SUMMARY_FIELDS,
  },
  'maker:memory-entries:set-sharing': {
    result: SHARING_RESULT_FIELDS,
  },
  'maker:memory-entries:sharing': {
    result: SHARING_RESULT_FIELDS,
  },
  'maker:memory-entries:update': {
    result: ENTRY_DETAIL_FIELDS,
  },
};

export function makerMemoryEntriesIpcBindings({ memoryEntries: deps }: MakerMemoryEntriesDeps): Record<string, HostIpcBinding> {
  function assertNotHeld() {
    const held = deps.profileHold();
    if (held) throw holdError(held);
  }

  function serviceFor(ctx: HostIpcHandlerContext, mode: 'read' | 'write') {
    ctx.signal.throwIfAborted();
    const ownerId = ctx.owner.dataOwnerId;
    const db = getCurrentDbClientSnapshot();
    const writeGuard = mode === 'write' ? captureHostTaskWriteAdmission(deps, ctx) : null;
    const assertCurrent = () => {
      ctx.signal.throwIfAborted();
      assertNotHeld();
      writeGuard?.();
      const stillCurrent = !deps.isOwnerBoundaryPending()
        && matchesHostIpcOwnerStamp(ctx.owner, deps.readOwnerStamp())
        && db === getCurrentDbClientSnapshot()
        && db?.userId === ownerId;
      if (!ownerId || !stillCurrent) {
        throwIpcError('OWNER_CHANGED', 'Active memory entries account changed');
      }
    };
    assertCurrent();
    return createMakerMemoryEntriesService({
      getManager: () => {
        assertCurrent();
        const manager = deps.getManager();
        if (!manager) throwIpcError('MAKER_MEMORY_NOT_READY', 'maker memory not initialized');
        return manager;
      },
      resolveTaskScopeKey: async (workingDir, remoteHostId) => {
        assertCurrent();
        const manager = deps.getManager();
        return manager?.memoryScopesFor(await resolveMemoryScopeKey(workingDir, remoteHostId)).project ?? null;
      },
      captureOwner: () => ({ assertCurrent }),
    });
  }

  return {
    'maker:memory-entries:delete': async ([body], ctx) => {
      await serviceFor(ctx, 'write').delete(body);
    },
    'maker:memory-entries:list': ([scopeKey, query], ctx) =>
      serviceFor(ctx, 'read').list(scopeKey, query),
    'maker:memory-entries:read': ([scopeKey, filename], ctx) =>
      serviceFor(ctx, 'read').read(scopeKey, filename),
    'maker:memory-entries:scopes': ([task], ctx) =>
      serviceFor(ctx, 'read').scopes(task),
    'maker:memory-entries:set-sharing': ([body], ctx) =>
      serviceFor(ctx, 'write').setSharing(body),
    'maker:memory-entries:sharing': (_args, ctx) =>
      serviceFor(ctx, 'read').sharing(),
    'maker:memory-entries:update': ([body], ctx) =>
      serviceFor(ctx, 'write').update(body),
  };
}
