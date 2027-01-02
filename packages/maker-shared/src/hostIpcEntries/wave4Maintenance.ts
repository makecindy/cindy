import type { HostIpcEntry } from '../hostIpcRegistry.js';

const read = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', access: 'read',
  nativeOnly: true, documentScope: 'connection' } as const;
const write = { ...read, access: 'write', awaitsAcceptedWork: true } as const;
const text = { type: 'string' } as const;
const id = { ...text, nonBlank: true, maxLength: 256 } as const;
const buddyId = { ...text, nonBlank: true, maxLength: 200 } as const;
const optionalText = { ...text, optional: true } as const;
const maybeText = { ...text, nullable: true } as const;
const number = { type: 'number' } as const;
const nullableNumber = { ...number, nullable: true } as const;
const count = { ...number, integer: true } as const;
const flag = { type: 'boolean' } as const;
const option = { ...flag, optional: true } as const;
const strings = { type: 'array', items: text } as const;
const directory = { ...text, nonBlank: true, maxLength: 32768 } as const;

const cadence = { ...text, enum: ['weekly', 'biweekly', 'monthly', 'off'] } as const;
const tidyStatus = { type: 'object', properties: {
  cadence, isCustomCadence: flag, running: flag, lastRunAt: nullableNumber, lastOutcome: maybeText,
  lastSummary: text, lastTouchedBots: strings, nextEligibleAt: nullableNumber,
} } as const;
const tidyStatusWithRuns = { type: 'object', properties: {
  ...tidyStatus.properties,
  recentRuns: { type: 'array', optional: true, maxItems: 20, items: { type: 'object', properties: {
    trigger: { ...text, enum: ['manual', 'scheduled'] }, startedAt: number, finishedAt: number,
    outcome: { ...text, enum: ['idle', 'updated', 'error'] },
    reason: { ...text, optional: true, enum: ['usage-limited', 'timeout', 'not-ready', 'no-model', 'failed'] },
  } } },
} } as const;
const tidyStatusWithChanges = { type: 'object', properties: {
  ...tidyStatus.properties,
  undoing: option,
  recentRuns: { type: 'array', optional: true, maxItems: 20, items: { type: 'object', properties: {
    id: { ...text, optional: true },
    trigger: { ...text, enum: ['manual', 'scheduled'] }, startedAt: number, finishedAt: number,
    outcome: { ...text, enum: ['idle', 'updated', 'error'] },
    reason: { ...text, optional: true, enum: ['usage-limited', 'timeout', 'not-ready', 'no-model', 'failed'] },
    changeStatus: { ...text, optional: true, enum: ['recorded', 'unavailable'] },
    changedFileCount: { ...count, optional: true },
    undoableFileCount: { ...count, optional: true },
    undoneAt: { ...number, optional: true },
  } } },
} } as const;
const cindyMemoryEntry = { type: 'object', properties: {
  scopeName: maybeText, type: { ...text, enum: ['user', 'feedback', 'project', 'reference'] }, title: text, body: text,
} } as const;
const cindyMemoryStatus = { type: 'object', properties: {
  enabled: flag, running: flag, lastRunAt: nullableNumber,
  failure: { ...text, nullable: true, enum: ['no-model', 'timeout', 'failed'] },
  changes: { type: 'array', items: { type: 'object', properties: {
    id, kind: { ...text, enum: ['duplicate', 'conflict', 'misplaced', 'outdated'] },
    status: { ...text, enum: ['applying', 'done', 'undone'] }, reason: text, at: number,
    before: { type: 'array', items: cindyMemoryEntry }, after: { ...cindyMemoryEntry, nullable: true },
  } } },
} } as const;
const cindyMemoryRun = { type: 'object', properties: {
  outcome: { ...text, enum: ['updated', 'none', 'skipped', 'failed'] }, changed: count, status: cindyMemoryStatus,
} } as const;
const cindyMemoryUndo = { type: 'object', properties: {
  outcome: { ...text, enum: ['done', 'changed', 'not-found'] }, status: cindyMemoryStatus,
} } as const;
const tidySkipReason = { ...text, enum: [
  'modified-after-tidy', 'missing-after-tidy', 'exists-after-delete', 'symlink', 'invalid-path',
  'too-large', 'unrecorded', 'concurrent-activity', 'bot-missing', 'workspace-missing', 'write-failed',
  'rollback-preserved',
] } as const;
const tidySkippedFile = { type: 'object', properties: {
  botId: text, displayName: text, relativePath: text, reason: tidySkipReason,
} } as const;
const tidyUndoRecord = { type: 'object', optional: true, properties: {
  undoneAt: number, restoredCount: count, skippedCount: count,
  skippedFiles: { type: 'array', items: tidySkippedFile },
} } as const;
const tidyRunChangeDetail = { type: 'object', nullable: true, properties: {
  runId: text, startedAt: number, finishedAt: number,
  bots: { type: 'array', items: { type: 'object', properties: {
    botId: text, displayName: text, concurrentActivity: flag,
    files: { type: 'array', items: { type: 'object', properties: {
      relativePath: text,
      status: { ...text, enum: ['added', 'modified', 'deleted'] },
      beforeContent: optionalText,
      afterContent: optionalText,
      tooLarge: option,
      unrecorded: option,
      undoable: flag,
    } } },
  } } },
  undo: tidyUndoRecord,
} } as const;
const tidyRunUndoResult = { type: 'object', properties: {
  runId: text,
  status: { ...text, enum: ['undone', 'already-undone', 'none-restored', 'not-found', 'not-undoable', 'busy'] },
  undoneAt: nullableNumber,
  restoredCount: count,
  skippedCount: count,
  skippedFiles: { type: 'array', items: tidySkippedFile },
  blockedReason: { ...text, optional: true, enum: [
    'bot-missing', 'workspace-missing', 'concurrent-activity', 'too-large', 'unrecorded', 'tidy-running', 'undo-running',
  ] },
} } as const;
const tidyRunResult = { type: 'object', properties: {
  outcome: { ...text, enum: ['idle', 'updated', 'skipped', 'error'] },
  summary: text,
  touchedBots: strings,
} } as const;

const policy = { type: 'object', properties: {
  enabled: flag, idleDays: number, deleteMergedBranches: flag, customized: flag,
} } as const;
const policyPatch = { type: 'object', properties: {
  enabled: option, idleDays: { ...count, optional: true }, deleteMergedBranches: option,
} } as const;

const counts = { additions: number, deletions: number };
const action = { ...text, enum: ['undo', 'reapply'] } as const;
const changeSummary = { type: 'object', properties: {
  id: text, sessionId: text, anchorClientId: text, provider: text, providerTurnId: maybeText, cwd: text,
  state: text, workspaceState: text, isReversible: flag, incompleteReasons: strings, createdAt: number,
  completedAt: number, fileCount: number, ...counts, files: { type: 'array', items: { type: 'object', properties: {
    id: text, path: text, oldPath: maybeText, status: text, ...counts,
  } } },
} } as const;

const maintenance = {
  id: text, finishedAt: number, archiveAgeMonths: { type: 'oneOf', variants: [count, { ...text, enum: ['7-days'] }] },
} as const;
const lastResult = { type: 'oneOf', nullable: true, variants: [
  { type: 'object', properties: {
    ...maintenance, status: { ...text, enum: ['completed'] }, activeTaskCount: { ...count, optional: true },
    deletedTaskCount: count, archivedTaskCount: count, messageCount: count, beforeBytes: number,
    afterBytes: number, reclaimedBytes: number, backupCreated: flag,
    backupLocation: { ...text, enum: ['database-directory', 'custom-directory'], optional: true },
  } },
  { type: 'object', properties: {
    ...maintenance, status: { ...text, enum: ['failed'] }, reason: { ...text, enum: [
      'backup-failed', 'cleanup-failed', 'database-in-use', 'insufficient-space', 'integrity-check-failed',
      'replacement-failed', 'recovery-failed',
    ] }, originalDatabaseRestored: flag,
  } },
] } as const;

const cleanup = { type: 'object', properties: {
  baseRepo: directory, paths: { type: 'array', items: directory, maxItems: 200 },
  allowUnpushed: option, force: option, deleteMergedBranches: option,
} } as const;
const cleaned = { type: 'object', properties: {
  removedCount: count, reclaimedBytes: nullableNumber,
  results: { type: 'array', items: { type: 'object', properties: {
    path: text, name: text, ok: flag, reclaimedBytes: nullableNumber, branchDeleted: option,
    skippedReason: { ...text, optional: true, enum: ['not-managed', 'active-session', 'keep-sentinel', 'locked',
      'dirty', 'unpushed', 'missing', 'busy', 'file-locked', 'failed'] },
  } } },
} } as const;

const migrationStatus = { type: 'object', properties: {
  botId: buddyId, source: text, currentTarget: optionalText, workspaceAvailable: flag, startupWarning: optionalText,
  phase: { ...text, enum: ['none', 'pending', 'copying', 'prepared', 'switching', 'linked', 'completed', 'failed', 'cancelled'] },
  target: optionalText, error: optionalText, backupRemaining: option, backup: optionalText,
  canSchedule: { ...flag, literal: false },
} } as const;

const recycleStatus = { type: 'object', properties: {
  id: text, generation: text, name: text, path: text,
  state: { ...text, enum: ['retrying', 'waiting', 'paused', 'kept'] },
  failures: count,
  reason: { ...text, enum: [
    'in-use', 'pi-subagent-reference', 'changed', 'kept', 'integrity', 'storage',
    'identity', 'conflict', 'submodule', 'missing', 'locked', 'failed', 'pending',
  ] },
} } as const;
const recycleControl = { type: 'object', properties: {
  id: { ...text, nonBlank: true, maxLength: 64 },
  generation: { ...text, nonBlank: true, maxLength: 512 },
  action: { ...text, enum: ['retry', 'keep'] },
} } as const;

export const WAVE4_MAINTENANCE_IPC: readonly HostIpcEntry[] = [
  { ...write, channel: 'local-db:bots:workspace-migration:cancel', params: [buddyId], result: migrationStatus },
  { ...read, channel: 'local-db:bots:workspace-migration:status', params: [buddyId], result: migrationStatus },
  { ...read, channel: 'local-db:maintenance:last-result', params: [], result: lastResult },
  { ...write, channel: 'maker:memory:cindy-tidy-run', timeoutMs: 780_000, params: [], result: cindyMemoryRun },
  { ...write, channel: 'maker:memory:cindy-tidy-set-enabled', params: [flag], result: cindyMemoryStatus },
  { ...read, channel: 'maker:memory:cindy-tidy-status', params: [], result: cindyMemoryStatus },
  { ...write, channel: 'maker:memory:cindy-tidy-undo', params: [id], result: cindyMemoryUndo },
  { ...write, channel: 'maker:memory:tidy-run', timeoutMs: 780_000, params: [], result: tidyRunResult },
  { ...read, channel: 'maker:memory:tidy-run-detail', params: [id], result: tidyRunChangeDetail },
  { ...write, channel: 'maker:memory:tidy-run-undo', params: [id], result: tidyRunUndoResult },
  { ...write, channel: 'maker:memory:tidy-set-cadence', params: [{ ...cadence, nullable: true }], result: tidyStatus },
  { ...read, channel: 'maker:memory:tidy-status', params: [], result: tidyStatus },
  { ...read, channel: 'maker:memory:tidy-status:v2', params: [], result: tidyStatusWithRuns },
  { ...read, channel: 'maker:memory:tidy-status:v3', params: [], result: tidyStatusWithChanges },
  { ...write, channel: 'maker:turn-change-set:apply', params: [id, id, action],
    result: { type: 'object', properties: { action, changed: flag, summary: changeSummary } } },
  { ...write, channel: 'worktree-recycle:control', params: [recycleControl], result: { type: 'void' } },
  { ...read, channel: 'worktree-recycle:list', params: [], result: { type: 'array', items: recycleStatus } },
  { ...write, channel: 'worktree:cleanup-idle', params: [cleanup], result: cleaned },
  { ...read, channel: 'worktree:get-auto-cleanup-policy', params: [], result: policy },
  { ...write, channel: 'worktree:set-auto-cleanup-policy', params: [policyPatch], result: policy },
];
