import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';
import { GIT_REVIEW_IPC } from './gitReview.js';

const text = { type: 'string' } as const;
const number = { type: 'number' } as const;
const boolean = { type: 'boolean' } as const;
const json = { type: 'json' } as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;
const array = (items: HostIpcSchema) => ({ type: 'array', items }) as const;
const enumText = (...values: string[]) => ({ type: 'string', enum: values }) as const;
const optional = <T extends HostIpcSchema>(schema: T) => ({ ...schema, optional: true });
const maybe = <T extends HostIpcSchema>(schema: T) => ({ ...schema, optional: true, nullable: true });

const sessionId = { type: 'string', maxLength: 512, nonBlank: true } as const;
const gitText = { type: 'string', maxLength: 4096 } as const;
const repoPath = maybe(gitText);
const reviewData = GIT_REVIEW_IPC.find(entry => entry.channel === 'git-review:get')!.result;

const targets = object({
  sessionId,
  targets: array(object({ path: gitText, oldPath: { ...gitText, nullable: true }, source: enumText('staged', 'unstaged') })),
});
const targetsV2 = object({ ...targets.properties, repoPath });
const hunk = object({ sessionId, diff: json, hunkIndex: { type: 'number', integer: true }, ignoreWhitespace: optional(boolean) });
const hunkV2 = object({ ...hunk.properties, repoPath });
const stageResult = object({
  data: reviewData,
  operation: object({
    action: enumText('stage', 'unstage', 'discard'),
    succeeded: array(text),
    failed: array(object({ path: text, error: text, stderr: optional(text) })),
    partial: boolean,
  }),
});

const ledgerRecord = object({
  deviceId: text,
  sessionId: text,
  createdAt: number,
  phase: enumText('reserved', 'precreated', 'session-create-started'),
  dataOwnerId: optional(text),
  deviceName: optional(text),
  lastFailureKind: optional(enumText('offline', 'in-progress', 'preserved', 'mismatch', 'unsupported', 'create-started',
    'storage', 'unknown')),
  lastFailureReason: optional(enumText('claimed', 'in-progress', 'dirty', 'keep-sentinel', 'live-reference',
    'branch-mismatch', 'include-files-changed', 'ignored-files', 'ephemeral', 'pending-transfer', 'invalid-quarantine',
    'quarantine-failed', 'remove-failed')),
  lastFailureAt: optional(number),
  path: optional(text),
  recoveryKey: optional(text),
});
const persisted = object({ persisted: boolean });

const local = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', nativeOnly: true } as const;
const gitWrite = { ...local, access: 'write', timeoutMs: 120_000, awaitsAcceptedWork: true } as const;

export const WORKTREE_AUTOMATION_MOUNT_IPC: readonly HostIpcEntry[] = [
  {
    ...gitWrite, channel: 'git-review:commit',
    params: [object({ sessionId, message: text, includeUnstaged: optional(boolean) })],
    result: object({ data: reviewData, commitOid: text, stdout: text, stderr: text }),
  },
  {
    ...gitWrite, channel: 'git-review:commit:v2',
    params: [object({ sessionId, message: text, includeUnstaged: optional(boolean), repoPath })],
    result: object({ data: reviewData, commitOid: text, stdout: text, stderr: text }),
  },
  { ...gitWrite, channel: 'git-review:stage-all', params: [targets], result: stageResult },
  { ...gitWrite, channel: 'git-review:stage-all:v2', params: [targetsV2], result: stageResult },
  { ...gitWrite, channel: 'git-review:stage-file', params: [targets], result: stageResult },
  { ...gitWrite, channel: 'git-review:stage-file:v2', params: [targetsV2], result: stageResult },
  { ...gitWrite, channel: 'git-review:stage-hunk', params: [hunk], result: stageResult },
  { ...gitWrite, channel: 'git-review:stage-hunk:v2', params: [hunkV2], result: stageResult },
  { ...gitWrite, channel: 'git-review:unstage-all', params: [targets], result: stageResult },
  { ...gitWrite, channel: 'git-review:unstage-all:v2', params: [targetsV2], result: stageResult },
  { ...gitWrite, channel: 'git-review:unstage-file', params: [targets], result: stageResult },
  { ...gitWrite, channel: 'git-review:unstage-file:v2', params: [targetsV2], result: stageResult },
  { ...gitWrite, channel: 'git-review:unstage-hunk', params: [hunk], result: stageResult },
  { ...gitWrite, channel: 'git-review:unstage-hunk:v2', params: [hunkV2], result: stageResult },
  {
    ...local, access: 'write', awaitsAcceptedWork: true, channel: 'remote-precreated-worktree-ledger:forget',
    params: [json], result: persisted,
  },
  {
    ...local, access: 'read', channel: 'remote-precreated-worktree-ledger:list',
    params: [], result: object({ records: array(ledgerRecord), storageReadable: boolean }),
  },
  {
    ...local, access: 'write', awaitsAcceptedWork: true, channel: 'remote-precreated-worktree-ledger:register',
    params: [json], result: persisted,
  },
];
