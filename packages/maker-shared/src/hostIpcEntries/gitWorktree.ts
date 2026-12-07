import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

/**
 * Git context and Worktree state reads.
 *
 * The window reads Git and worktree state through the Host. Recorded worktree recovery
 * is the only write in this family; it uses the same local audience and an explicit write contract.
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

const detectCwd = object({ cwd: absolutePath });
const candidate = object({
  path: text,
  name: text,
  branch: optional(text),
  managed: boolean,
  category: choice('safe', 'caution', 'protected'),
  sizeBytes: optional(number),
  sizeApproximate: optional(boolean),
  dirtyFiles: number,
  unpushedCommits: number,
  merged: boolean,
  hasKeepSentinel: boolean,
  failedRecycle: boolean,
  idleDays: number,
  protectedReason: optional(choice('running-session', 'active-session', 'keep-sentinel', 'locked', 'check-unavailable')),
});
const removalPreview = object({
  hasWorktree: boolean,
  dirty: boolean,
  state: optional(choice('clean', 'dirty', 'git-operation', 'timed-out', 'check-failed')),
  orphanRebaseHead: optional(boolean),
  unmerged: optional(boolean),
});
const clutterSummary = object({
  localBranchCount: number,
  cindyBranchCount: number,
  worktreeCount: number,
  idleWorktreeCount: number,
  activeWorktreeCount: number,
  failedCleanupCount: number,
  protectedWorktreePaths: array(text),
  estimatedIdleBytes: optional(number),
  tier: choice('healthy', 'suggest', 'urgent'),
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
  { ...read, channel: 'worktree:cleanup-candidates', params: [object({ baseRepo: absolutePath })], result: object({
    baseRepo: text,
    items: array(candidate),
    totalIdleBytes: number,
    safeReclaimableBytes: number,
    isMacOs: boolean,
  }) },
  { ...read, channel: 'worktree:detect-cwd', params: [detectCwd], result: object({
    isGitRepo: boolean,
    isInsideWorktree: boolean,
    gitInstalled: boolean,
    currentBranch: optional(text),
    repoRoot: optional(text),
    supportsRecoveryKeyDiscard: optional(boolean),
    supportsCheckout: optional(boolean),
  }) },
  { ...read, channel: 'worktree:get-for-session', params: [sessionId], result: nullable(worktreeMeta) },
  { ...read, channel: 'worktree:list-all', params: [], result: array(worktreeMeta) },
  { ...read, channel: 'worktree:list-branches', params: [object({ baseRepo: absolutePath })], result: object({
    branches: array(text),
    current: text,
    remoteDefaultBranch: optional(text),
  }) },
  { ...read, channel: 'worktree:provisioning:list', params: [], result: array(object({
    sessionId: text,
    status: choice('provisioning', 'failed'),
    stage: optional(choice('queued', 'creating')),
    name: optional(text),
    startedAt: number,
    progress: optional(object({
      phase: choice('cloning', 'checkout', 'refreshing'),
      percent: optional(number),
      filesDone: optional(number),
      filesTotal: optional(number),
      bytesText: optional(text),
    })),
    error: optional(text),
    interruptedOnRestart: optional(boolean),
  })) },
  { ...read, channel: 'worktree:removal-preview', params: [sessionId], result: removalPreview },
  { ...read, channel: 'worktree:restore-for-session', access: 'write', timeoutMs: 300_000,
    awaitsAcceptedWork: true, params: [sessionId], result: object({
      ok: boolean, snapshotApplied: optional(boolean), reason: optional(choice('gone', 'no-worktree', 'git-error')),
    }) },
  { ...read, channel: 'worktree:restore-status', params: [sessionId], result: {
    type: 'oneOf', variants: [
      object({ state: choice('no-worktree') }),
      object({ state: choice('present'), worktreePath: absolutePath, hasSnapshot: optional(boolean) }),
      object({ state: choice('restorable'), worktreePath: absolutePath, hasSnapshot: boolean }),
      object({ state: choice('gone'), worktreePath: absolutePath }),
    ],
  } },
  { ...read, channel: 'worktree:storage-overview', params: [], result: object({
    repos: array(object({
      baseRepo: text, name: text, idleCount: number, safeCount: number, activeCount: number,
      totalIdleBytes: number, safeReclaimableBytes: number, safePaths: array(text),
    })),
    totalIdleBytes: number,
    safeReclaimableBytes: number,
    unavailableCount: optional(number),
    isMacOs: boolean,
  }) },
  { ...read, channel: 'worktree:suggest-name', params: [object({ baseRepo: absolutePath })], result: object({ name: text }) },
  { ...read, channel: 'worktree:workspace-clutter-summary', params: [object({ baseRepo: absolutePath })], result: clutterSummary },
];
