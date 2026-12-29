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
  { ...write, channel: 'maker:memory:tidy-run', timeoutMs: 780_000, params: [], result: tidyRunResult },
  { ...write, channel: 'maker:memory:tidy-set-cadence', params: [{ ...cadence, nullable: true }], result: tidyStatus },
  { ...read, channel: 'maker:memory:tidy-status', params: [], result: tidyStatus },
  { ...read, channel: 'maker:memory:tidy-status:v2', params: [], result: tidyStatusWithRuns },
  { ...write, channel: 'maker:turn-change-set:apply', params: [id, id, action],
    result: { type: 'object', properties: { action, changed: flag, summary: changeSummary } } },
  { ...write, channel: 'worktree-recycle:control', params: [recycleControl], result: { type: 'void' } },
  { ...read, channel: 'worktree-recycle:list', params: [], result: { type: 'array', items: recycleStatus } },
  { ...write, channel: 'worktree:cleanup-idle', params: [cleanup], result: cleaned },
  { ...read, channel: 'worktree:get-auto-cleanup-policy', params: [], result: policy },
  { ...write, channel: 'worktree:set-auto-cleanup-policy', params: [policyPatch], result: policy },
];
