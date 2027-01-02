import { MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.js';
import { setTurnChangeSetWindowBroadcast } from '../../../desktop/src/main/turn-change-set/store.js';
import type { WorktreeRecycleStatus } from '../../../desktop/src/shared/worktreeRecycle.js';
import type { ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { wireWave4Maintenance } from './wiring/wave4-maintenance.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly maintenanceOperation: ReturnType<typeof wireWave4Maintenance>['maintenanceOperation'];
  }
}

const tidyStatus = { result: {
  cadence: 'required', isCustomCadence: 'required', running: 'required', lastRunAt: 'required',
  lastOutcome: 'required', lastSummary: 'required', lastTouchedBots: 'required', nextEligibleAt: 'required',
} } as const;
const tidyStatusWithRuns = {
  result: { ...tidyStatus.result, recentRuns: 'optional' },
  'result.recentRuns[]': {
    trigger: 'required', startedAt: 'required', finishedAt: 'required', outcome: 'required', reason: 'optional',
  },
} as const;
const tidyStatusWithChanges = {
  result: { ...tidyStatus.result, undoing: 'optional', recentRuns: 'optional' },
  'result.recentRuns[]': {
    id: 'optional', trigger: 'required', startedAt: 'required', finishedAt: 'required', outcome: 'required', reason: 'optional',
    changeStatus: 'optional', changedFileCount: 'optional', undoableFileCount: 'optional', undoneAt: 'optional',
  },
} as const;
const cindyMemoryFields = (at: string): Record<string, Record<string, 'required'>> => ({
  [at]: { enabled: 'required', running: 'required', lastRunAt: 'required', failure: 'required', changes: 'required' },
  [`${at}.changes[]`]: {
    id: 'required', kind: 'required', status: 'required', reason: 'required', at: 'required', before: 'required', after: 'required',
  },
  [`${at}.changes[].before[]`]: { scopeName: 'required', type: 'required', title: 'required', body: 'required' },
  [`${at}.changes[].after`]: { scopeName: 'required', type: 'required', title: 'required', body: 'required' },
});
const tidySkippedFileFields = {
  botId: 'required', displayName: 'required', relativePath: 'required', reason: 'required',
} as const;
const tidyRunDetailFields = {
  result: { runId: 'required', startedAt: 'required', finishedAt: 'required', bots: 'required', undo: 'optional' },
  'result.bots[]': { botId: 'required', displayName: 'required', concurrentActivity: 'required', files: 'required' },
  'result.bots[].files[]': {
    relativePath: 'required', status: 'required', beforeContent: 'optional', afterContent: 'optional', tooLarge: 'optional', unrecorded: 'optional', undoable: 'required',
  },
  'result.undo': { undoneAt: 'required', restoredCount: 'required', skippedCount: 'required', skippedFiles: 'required' },
  'result.undo.skippedFiles[]': tidySkippedFileFields,
} as const;
const tidyRunUndoFields = {
  result: {
    runId: 'required', status: 'required', undoneAt: 'required', restoredCount: 'required',
    skippedCount: 'required', skippedFiles: 'required', blockedReason: 'optional',
  },
  'result.skippedFiles[]': tidySkippedFileFields,
} as const;
function withoutRecentRuns(status: unknown): unknown {
  if (!status || typeof status !== 'object') return status;
  const { recentRuns: _recentRuns, undoing: _undoing, ...legacy } = status as Record<string, unknown>;
  return legacy;
}
function withoutRunChangeFields(status: unknown): unknown {
  if (!status || typeof status !== 'object') return status;
  const { undoing: _undoing, recentRuns, ...rest } = status as Record<string, unknown>;
  if (!Array.isArray(recentRuns)) return rest;
  return {
    ...rest,
    recentRuns: recentRuns.map((entry) => {
      if (!entry || typeof entry !== 'object') return entry;
      const { trigger, startedAt, finishedAt, outcome, reason } = entry as Record<string, unknown>;
      return {
        trigger,
        startedAt,
        finishedAt,
        outcome,
        ...(reason !== undefined ? { reason } : {}),
      };
    }),
  };
}
const tidyRun = { result: {
  outcome: 'required', summary: 'required', touchedBots: 'required',
} } as const;
const policy = { result: {
  enabled: 'required', idleDays: 'required', deleteMergedBranches: 'required', customized: 'required',
} } as const;
const migration = { result: {
  botId: 'required', source: 'required', currentTarget: 'optional', workspaceAvailable: 'required',
  startupWarning: 'optional', phase: 'required', target: 'optional', error: 'optional',
  backupRemaining: 'optional', backup: 'optional', canSchedule: 'required',
} } as const;
const maintenance = { id: 'required', finishedAt: 'required', archiveAgeMonths: 'required' } as const;

export const wave4MaintenanceAssembly = {
  family: 'wave4-maintenance',
  ports: { maintenanceOperation: 'lazy' },
  nativeOwnerPushChannels: ['maker:turn-change-set:updated'],
  resultFields: {
    'local-db:bots:workspace-migration:cancel': migration,
    'local-db:bots:workspace-migration:status': migration,
    'local-db:maintenance:last-result': {
      'result|0': {
        ...maintenance, status: 'required', activeTaskCount: 'optional', deletedTaskCount: 'required',
        archivedTaskCount: 'required', messageCount: 'required', beforeBytes: 'required', afterBytes: 'required',
        reclaimedBytes: 'required', backupCreated: 'required', backupLocation: 'optional',
      },
      'result|1': { ...maintenance, status: 'required', reason: 'required', originalDatabaseRestored: 'required' },
    },
    'maker:memory:cindy-tidy-run': {
      result: { outcome: 'required', changed: 'required', status: 'required' }, ...cindyMemoryFields('result.status'),
    },
    'maker:memory:cindy-tidy-set-enabled': cindyMemoryFields('result'),
    'maker:memory:cindy-tidy-status': cindyMemoryFields('result'),
    'maker:memory:cindy-tidy-undo': { result: { outcome: 'required', status: 'required' }, ...cindyMemoryFields('result.status') },
    'maker:memory:tidy-run': tidyRun,
    'maker:memory:tidy-run-detail': tidyRunDetailFields,
    'maker:memory:tidy-run-undo': tidyRunUndoFields,
    'maker:memory:tidy-set-cadence': tidyStatus,
    'maker:memory:tidy-status': tidyStatus,
    'maker:memory:tidy-status:v2': tidyStatusWithRuns,
    'maker:memory:tidy-status:v3': tidyStatusWithChanges,
    'maker:turn-change-set:apply': {
      result: { action: 'required', changed: 'required', summary: 'required' },
      'result.summary': {
        id: 'required', sessionId: 'required', anchorClientId: 'required', provider: 'required',
        providerTurnId: 'required', cwd: 'required', state: 'required', workspaceState: 'required',
        isReversible: 'required', incompleteReasons: 'required', createdAt: 'required', completedAt: 'required',
        files: 'required', fileCount: 'required', additions: 'required', deletions: 'required',
      },
      'result.summary.files[]': {
        id: 'required', path: 'required', oldPath: 'required', status: 'required', additions: 'required', deletions: 'required',
      },
    },
    'worktree-recycle:list': {
      'result[]': {
        id: 'required', generation: 'required', name: 'required', path: 'required',
        state: 'required', failures: 'required', reason: 'required',
      } satisfies ResultFields<WorktreeRecycleStatus>,
    },
    'worktree:cleanup-idle': {
      result: { removedCount: 'required', reclaimedBytes: 'required', results: 'required' },
      'result.results[]': {
        path: 'required', name: 'required', ok: 'required', reclaimedBytes: 'required',
        skippedReason: 'optional', branchDeleted: 'optional',
      },
    },
    'worktree:get-auto-cleanup-policy': policy,
    'worktree:set-auto-cleanup-policy': policy,
  },
  bind(ctx) {
    setTurnChangeSetWindowBroadcast((payload, ownerStamp) => {
      ctx.publish({ type: 'plugin_push', channel: MAKER_PUSH.TURN_CHANGE_SET_UPDATED, payload, ownerStamp });
    });
    return {
      'local-db:bots:workspace-migration:cancel': ([id], req) =>
        ctx.maintenanceOperation(req, 'local-db:bots:workspace-migration:cancel', id),
      'local-db:bots:workspace-migration:status': ([id], req) =>
        ctx.maintenanceOperation(req, 'local-db:bots:workspace-migration:status', id),
      'local-db:maintenance:last-result': (_, req) => ctx.maintenanceOperation(req, 'local-db:maintenance:last-result'),
      'maker:memory:cindy-tidy-run': (_, req) => ctx.maintenanceOperation(req, 'maker:memory:cindy-tidy-run'),
      'maker:memory:cindy-tidy-set-enabled': ([enabled], req) => ctx.maintenanceOperation(req, 'maker:memory:cindy-tidy-set-enabled', enabled),
      'maker:memory:cindy-tidy-status': (_, req) => ctx.maintenanceOperation(req, 'maker:memory:cindy-tidy-status'),
      'maker:memory:cindy-tidy-undo': ([id], req) => ctx.maintenanceOperation(req, 'maker:memory:cindy-tidy-undo', id),
      'maker:memory:tidy-run': (_, req) => ctx.maintenanceOperation(req, 'maker:memory:tidy-run'),
      'maker:memory:tidy-run-detail': ([runId], req) => ctx.maintenanceOperation(req, 'maker:memory:tidy-run-detail', runId),
      'maker:memory:tidy-run-undo': ([runId], req) => ctx.maintenanceOperation(req, 'maker:memory:tidy-run-undo', runId),
      'maker:memory:tidy-set-cadence': async ([cadence], req) =>
        withoutRecentRuns(await ctx.maintenanceOperation(req, 'maker:memory:tidy-set-cadence', cadence)),
      'maker:memory:tidy-status': async (_, req) =>
        withoutRecentRuns(await ctx.maintenanceOperation(req, 'maker:memory:tidy-status')),
      'maker:memory:tidy-status:v2': async (_, req) =>
        withoutRunChangeFields(await ctx.maintenanceOperation(req, 'maker:memory:tidy-status')),
      'maker:memory:tidy-status:v3': (_, req) => ctx.maintenanceOperation(req, 'maker:memory:tidy-status'),
      'maker:turn-change-set:apply': (args, req) => ctx.maintenanceOperation(req, 'maker:turn-change-set:apply', args),
      'worktree-recycle:control': ([input], req) => ctx.maintenanceOperation(req, 'worktree-recycle:control', input),
      'worktree-recycle:list': (_, req) => ctx.maintenanceOperation(req, 'worktree-recycle:list'),
      'worktree:cleanup-idle': ([input], req) => ctx.maintenanceOperation(req, 'worktree:cleanup-idle', input),
      'worktree:get-auto-cleanup-policy': (_, req) => ctx.maintenanceOperation(req, 'worktree:get-auto-cleanup-policy'),
      'worktree:set-auto-cleanup-policy': ([patch], req) => ctx.maintenanceOperation(req, 'worktree:set-auto-cleanup-policy', patch),
    };
  },
} satisfies HostFamilyAssembly;
