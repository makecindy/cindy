import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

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
export const hostSessionPrRef = object({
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
const worktreeBaseStale = object({
  code: choice('network', 'auth', 'timeout', 'not-on-remote', 'local-ahead', 'no-default-branch', 'unknown'),
  legacyReason: optional(text),
  remote: optional(text),
  remoteBranch: optional(text),
  targetRef: optional(text),
  baseCommit: optional(text),
  errorSummary: optional(text),
  recordedAt: text,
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
  pendingCommit: optional(text), creationMs: optional(number),
  sparseProfile: optional(text),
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
const write = { ...read, access: 'write' } as const;
const yes = { type: 'boolean', literal: true } as const;
const no = { type: 'boolean', literal: false } as const;
const precreatedLocator = { type: 'oneOf', variants: [
  object({ sessionId: bounded(256), path: bounded(4096) }),
  object({ sessionId: bounded(256), recoveryKey: bounded(256) }),
] } as const satisfies HostIpcSchema;
const discardResult = object({ discarded: yes, branchDeleted: optional(boolean) });

const worktreeStoragePage = object({
  cursor: optional(bounded(64)), currentPath: optional(absolutePath), forceRefresh: optional(boolean),
});
const cleanupCandidates = object({
  baseRepo: text,
  items: array(candidate),
  totalIdleBytes: number,
  safeReclaimableBytes: number,
  isMacOs: boolean,
  usesMultibox: optional(boolean),
  diskFreeBytes: optional(number),
  diskTotalBytes: optional(number),
  mainBranch: optional(text),
  defaultBranch: optional(text),
});

const repoStorageOverview = object({
  baseRepo: text, name: text, idleCount: number, safeCount: number, activeCount: number,
  totalIdleBytes: number, safeReclaimableBytes: number, safePaths: array(text),
});

const storageOverview = object({
  repos: array(repoStorageOverview),
  totalIdleBytes: number,
  safeReclaimableBytes: number,
  unavailableCount: optional(number),
  isMacOs: boolean,
});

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
  { ...read, channel: 'git-context:pr-refs:list', params: [sessionId], result: array(hostSessionPrRef) },
  { ...read, channel: 'git-context:pr-refs:list-all', params: [], result: nullable(array(hostSessionPrRef)) },
  { ...read, channel: 'worktree:base-status', params: [sessionId], result: {
    type: 'oneOf', variants: [
      object({ state: choice('fresh') }),
      object({
        state: choice('stale'),
        staleBase: worktreeBaseStale,
        sourceBranch: text,
        branch: text,
        name: text,
        pendingCommit: optional(boolean),
      }),
    ],
  } },
  { ...read, channel: 'worktree:branch-sync-status', params: [object({
    baseRepo: absolutePath,
    branch: bounded(1024),
    strategy: optional(choice('ff-only', 'rebase')),
  })], result: branchSyncStatus },
  { ...read, timeoutMs: 150_000, channel: 'worktree:candidate-size:v1', params: [object({ viewId: bounded(64), path: absolutePath, refresh: optional(boolean) })],
    result: nullable(object({ bytes: number, approximate: boolean, measuredAt: number })) },
  { ...read, channel: 'worktree:cleanup-candidates', params: [object({ baseRepo: absolutePath })], result: cleanupCandidates },
  { ...read, channel: 'worktree:cleanup-candidates:v2', params: [object({ baseRepo: absolutePath, refreshSizes: optional(boolean), sizesStale: optional(boolean), cacheOnly: optional(boolean) })], result: object({ ...cleanupCandidates.properties, sizeMeasuredAt: optional(number), probesPending: optional(boolean) }) },
  { ...read, channel: 'worktree:cleanup-candidates:v3', params: [object({ baseRepo: absolutePath, refreshSizes: optional(boolean), sizesStale: optional(boolean), cacheOnly: optional(boolean), viewId: optional(bounded(64)), ...worktreeStoragePage.properties })], result: object({ ...cleanupCandidates.properties, items: array(object({ ...candidate.properties, unchecked: optional(boolean), sizeMeasuredAt: optional(number) })), nextCursor: optional(text), retryLater: optional(boolean), sizeMeasuredAt: optional(number), probesPending: optional(boolean), measuredCount: optional(number), candidateCount: optional(number) }) },
  { ...read, channel: 'worktree:current-size:v1', params: [object({ sessionId, viewId: bounded(64), cancel: optional(boolean) })], result: nullable(object({ bytes: number, measuredAt: number })) },
  { ...read, channel: 'worktree:current-size:v2', params: [object({ sessionId, viewId: bounded(64), cancel: optional(boolean) })], result: nullable(object({ bytes: number, approximate: boolean, measuredAt: number })) },
  { ...read, channel: 'worktree:detect-cwd', params: [detectCwd], result: object({
    isGitRepo: boolean,
    isInsideWorktree: boolean,
    gitInstalled: boolean,
    currentBranch: optional(text),
    repoRoot: optional(text),
    supportsRecoveryKeyDiscard: optional(boolean),
    supportsCheckout: optional(boolean), supportsOnDemand: optional(boolean), recommendOnDemand: optional(boolean),
  }) },
  { ...read, channel: 'worktree:get-for-session', params: [sessionId], result: nullable(worktreeMeta) },
  { ...read, channel: 'worktree:list-all', params: [], result: array(worktreeMeta) },
  { ...read, channel: 'worktree:list-branches', params: [object({ baseRepo: absolutePath })], result: object({
    branches: array(text),
    current: text,
    remoteDefaultBranch: optional(text),
  }) },
  { ...read, channel: 'worktree:list-sparse-profiles', params: [object({ baseRepo: absolutePath })], result: object({
    profiles: array(object({
      id: text,
      label: optional(text),
      summary: optional(text),
      pathCount: number,
    })),
    defaultProfile: optional(text),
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
  { ...read, access: 'write', timeoutMs: 300_000, awaitsAcceptedWork: true, channel: 'worktree:refresh-base', params: [sessionId], result: {
    type: 'oneOf', variants: [
      object({
        ok: yes,
        status: choice('updated', 'up-to-date'),
        previousCommit: optional(text),
        currentCommit: optional(text),
        updatedCommits: optional(number),
        targetRef: optional(text),
      }),
      object({
        ok: no,
        status: choice('fetch-failed'),
        staleBase: worktreeBaseStale,
      }),
      object({
        ok: no,
        status: choice('fetched-not-fast-forwarded'),
        blockedReason: choice(
          'no-worktree', 'pending-checkout', 'background-checkout', 'no-remote',
          'dirty', 'unmerged', 'git-operation-in-progress', 'local-commits',
          'diverged', 'detached-head', 'branch-changed', 'not-fast-forward',
          'busy', 'status-check-failed',
        ),
        targetRef: optional(text),
        remoteCommit: optional(text),
        currentCommit: optional(text),
        behindCommits: optional(number),
        aheadCommits: optional(number),
      }),
    ],
  } },
  { ...read, channel: 'worktree:removal-preview', params: [sessionId], result: removalPreview },
  { ...read, access: 'write', timeoutMs: 300_000, awaitsAcceptedWork: true, channel: 'worktree:restore-for-session', params: [sessionId], result: object({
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
  { ...read, channel: 'worktree:restore-status:v2', params: [sessionId], result: {
    type: 'oneOf', variants: [
      object({ state: choice('no-worktree') }),
      object({ state: choice('present'), worktreePath: absolutePath, hasSnapshot: optional(boolean) }),
      object({
        state: choice('restorable'), worktreePath: absolutePath, hasSnapshot: boolean,
        autoRestoreFailed: optional(boolean), autoRestoreFailureReason: optional(choice('in-use')),
      }),
      object({ state: choice('gone'), worktreePath: absolutePath }),
    ],
  } },
  { ...read, channel: 'worktree:storage-overview', params: [], result: storageOverview },
  { ...read, channel: 'worktree:storage-overview:v2', params: [boolean, optional(boolean)], result: object({ ...storageOverview.properties, sizeMeasuredAt: optional(number), probesPending: optional(boolean) }) },
  { ...read, channel: 'worktree:storage-overview:v3', params: [boolean, optional(boolean), optional(bounded(64)), optional(nullable(absolutePath)), optional(worktreeStoragePage)], result: object({ ...storageOverview.properties, repos: array(object({ ...repoStorageOverview.properties, nextCursor: optional(text), retryLater: optional(boolean), measuredCount: optional(number), candidateCount: optional(number) })), sizeMeasuredAt: optional(number), probesPending: optional(boolean) }) },
  { ...read, channel: 'worktree:suggest-name', params: [object({ baseRepo: absolutePath })], result: object({ name: text }) },
  { ...read, channel: 'worktree:unmerged-status:v1', params: [object({ sessionIds: array(sessionId, 8), refresh: optional(boolean) })], result: object({ items: array(object({ sessionId: text, state: choice('uncommitted', 'unmerged', 'none', 'unknown') })) }) },
  { ...read, channel: 'worktree:workspace-clutter-summary', params: [object({ baseRepo: absolutePath })], result: clutterSummary },
  { ...read, channel: 'worktree:workspace-clutter-summary:v2', params: [object({ baseRepo: absolutePath })], result: object({ ...clutterSummary.properties, sizeMeasuredAt: optional(number) }) },
  { ...read, channel: 'worktree:workspace-clutter-summary:v3', params: [object({ baseRepo: absolutePath })], result: object({ ...clutterSummary.properties, countsPartial: optional(boolean), sizeMeasuredAt: optional(number), measuredCount: optional(number) }) },
];

const createdWorktreeMeta = object({ ...worktreeMeta.properties, multiboxWarnings: optional(array(text)) });

const dependencyStatus = object({
  state: choice('none', 'checking', 'needs-approval', 'queued', 'running', 'done', 'failed', 'cancelled'),
  manager: optional(choice('pnpm', 'npm', 'yarn', 'bun')),
  command: optional(text),
  lockfile: optional(text),
  fingerprint: optional(text),
  approval: optional(choice('first', 'changed')),
  scripts: optional(array(text)),
  scriptCount: optional(number),
  failure: optional(choice('missing-manager', 'timeout', 'exit', 'start')),
  output: optional(text),
});

export const WORKTREE_LIFECYCLE_IPC: readonly HostIpcEntry[] = [
  { ...write, channel: 'worktree:cancel-precreated', params: [precreatedLocator], result: discardResult },
  { ...write, timeoutMs: 300_000, channel: 'worktree:create', params: [object({
    sessionId: bounded(256), baseRepo: absolutePath,
    name: { type: 'string', maxLength: 20 }, sourceBranch: bounded(1024),
    recoveryKey: optional(bounded(256)), ephemeral: optional(boolean),
    sparseProfile: optional(bounded(64)), onDemand: optional(boolean), agentKind: optional(bounded(64)),
  })], result: { type: 'oneOf', variants: [
    object({ ok: yes, meta: createdWorktreeMeta, temporaryLocation: optional(yes) }),
    object({ ok: no, error: object({
      kind: choice('permission-denied', 'git-crypt-locked', 'dubious-ownership', 'lfs-error',
        'not-a-git-repo', 'git-not-installed', 'unknown'),
      message: text, hint: optional(text),
    }), recoverable: optional(yes), meta: optional(createdWorktreeMeta) }),
  ] } },
  { ...write, timeoutMs: 60_000, channel: 'worktree:dependencies:control', params: [object({
    sessionId, action: choice('approve', 'skip', 'cancel', 'retry'), fingerprint: optional(bounded(64)),
  })], result: dependencyStatus },
  { ...read, channel: 'worktree:dependencies:status', params: [sessionId], result: dependencyStatus },
  { ...write, channel: 'worktree:discard-precreated', params: [precreatedLocator], result: discardResult },
];
