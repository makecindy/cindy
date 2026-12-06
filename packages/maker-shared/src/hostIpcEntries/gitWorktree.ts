import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

/**
 * Git context and Worktree state reads.
 *
 * Every channel here is a read: the window needs the current HEAD, the session's resolved
 * working directory, Worktree metadata, restore state or branch sync counters, and none of them
 * changes user data. Writes (create/checkout/sync/restore/cleanup) stay on their desktop-only
 * channels until a later batch carries their guards.
 */

const text = { type: 'string' } as const;
const number = { type: 'number' } as const;
const boolean = { type: 'boolean' } as const;
const bounded = (maxLength: number) => ({ type: 'string', maxLength, nonBlank: true }) as const;
const choice = (...values: string[]) => ({ type: 'string', enum: values }) as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;
const array = (items: HostIpcSchema, maxItems?: number) => ({ type: 'array', items, maxItems }) as const;
const optional = <T extends HostIpcSchema>(schema: T) => ({ ...schema, optional: true }) as const;
const nullable = <T extends HostIpcSchema>(schema: T) => ({ ...schema, nullable: true }) as const;

const sessionId = bounded(512);
const absolutePath = bounded(32768);
const environment = { type: 'record', values: text } as const;

const head = object({
  kind: choice('branch', 'detached'),
  branch: nullable(text),
  shortSha: nullable(text),
});
const prRef = object({
  id: text,
  sessionId: text,
  firstSeenAt: number,
  lastSeenAt: number,
  provider: optional(choice('github', 'gitlab')),
  host: optional(text),
  owner: text,
  repo: text,
  prNumber: number,
  url: text,
  pinned: optional(boolean),
  priority: optional(number),
  manuallyAdded: optional(boolean),
  removedAt: optional(nullable(number)),
  associationSource: optional(text),
  associationOrigin: optional(nullable(text)),
});
const worktreeMeta = object({
  sessionId: text,
  name: text,
  path: text,
  baseRepo: text,
  branch: text,
  sourceBranch: text,
  createdAt: text,
  generation: optional(text),
  recoveryKey: optional(text),
  quarantinePath: optional(text),
  backgroundCheckoutPending: optional(boolean),
  ephemeral: optional(boolean),
  multibox: optional(boolean),
  multiboxEnv: optional(environment),
  pendingSessionTransfer: optional(object({ sessionId: text, delegationId: text, requestingBotId: text })),
  ownerStamp: optional(object({ dataOwnerId: text })),
});
const branchSyncStatus = object({
  branch: text,
  remote: optional(text),
  remoteBranch: optional(text),
  remoteRef: optional(text),
  remoteOnly: boolean,
  ahead: number,
  behind: number,
  dirtyFiles: number,
  checkoutPath: optional(text),
  blocked: optional(choice('no-remote', 'missing-remote', 'diverged', 'conflict', 'not-local', 'multiple-checkouts', 'changed')),
  divergedConflict: optional(boolean),
  divergedConflictFiles: optional(array(text)),
  inProgressOp: optional(boolean),
});

const read = { contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-app-renderer' } as const;

export const GIT_WORKTREE_IPC: readonly HostIpcEntry[] = [
  { ...read, channel: 'git-context:find-linked-worktree', params: [object({ sessionId })],
    result: nullable(object({ workdir: text, branch: nullable(text) })) },
  { ...read, channel: 'git-context:get', params: [absolutePath],
    result: object({ workdir: text, head: nullable(head) }) },
  { ...read, channel: 'git-context:get-for-session', params: [object({
    sessionId,
    workingDir: optional(nullable(text)),
    worktreePath: optional(nullable(text)),
    remoteHostId: optional(nullable(text)),
  })], result: object({
    workdir: nullable(text),
    head: nullable(head),
    source: nullable(choice('telemetry', 'worktree', 'workingDir', 'remote')),
  }) },
  { ...read, channel: 'git-context:pr-refs:list', params: [sessionId], result: array(prRef) },
  { ...read, channel: 'git-context:pr-refs:list-all', params: [], result: nullable(array(prRef)) },
  { ...read, channel: 'worktree:branch-sync-status', params: [object({
    baseRepo: absolutePath,
    branch: bounded(1024),
    strategy: optional(choice('ff-only', 'rebase')),
  })], result: branchSyncStatus },
  { ...read, channel: 'worktree:get-for-session', params: [sessionId], result: nullable(worktreeMeta) },
  { ...read, channel: 'worktree:list-all', params: [], result: array(worktreeMeta) },
];
