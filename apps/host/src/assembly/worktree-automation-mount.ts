import fs from 'node:fs';
import path from 'node:path';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { runGit } from '../../../desktop/src/main/git-review/gitRunner.js';
import { parseSessionId } from '../../../desktop/src/main/git-review/readCore.js';
import type { ReviewScope } from '../../../desktop/src/main/git-review/types.js';
import { createRemotePrecreatedLedger } from '../../../desktop/src/main/remotePrecreatedWorktreeLedgerCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { ProfileJsonStore } from '../../../desktop/src/main/worktree/profileJsonStoreCore.js';
import {
  coercePendingRemotePrecreatedWorktree,
  coercePendingRemotePrecreatedWorktreeTarget,
} from '../../../desktop/src/shared/remotePrecreatedWorktreeLedger.js';
import { admittedOperation, type AdmissionLease, type DomainAdmission } from '../agent/maintenance/admissionCore.js';
import { holdError, type createHostWriteAdmission } from '../agent/profile-hold.js';
import type { SessionControlAdmission } from '../agent/session-control-admission.js';
import { createGitReviewReadOperation, GIT_REVIEW_RESULT_FIELDS, type GitReviewReadDeps } from '../ipc-bindings/git-review.js';
import type { HostIpcHandlerContext as HostBindingContext } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import { assembleGitReviewWrites } from './git-review-commands-stage5.js';

export interface WorktreeAutomationMountSources {
  readonly sessionControl: SessionControlAdmission | undefined;
  readonly heldReason: ReturnType<typeof createHostWriteAdmission>['reason'];
  readonly holdGeneration: () => number;
  readonly readOwner: () => HostIpcOwnerStamp | null;
  readonly ownerRoot: () => string;
  readonly isTurnRunning: (sessionId: string) => boolean;
  readonly getWorktree: GitReviewReadDeps['getWorktree'];
}

declare module './family-ports.js' {
  interface HostFamilySources { readonly worktreeAutomationMount: WorktreeAutomationMountSources; }
}

const GIT_WRITES = [
  'git-review:commit', 'git-review:stage-all', 'git-review:stage-file', 'git-review:stage-hunk',
  'git-review:unstage-all', 'git-review:unstage-file', 'git-review:unstage-hunk',
] as const;

function writerLeases(sources: () => WorktreeAutomationMountSources) {
  let issued: { control: object; hold: number; lease: AdmissionLease } | null = null;
  return (): AdmissionLease | null => {
    const control = sources().sessionControl?.current() ?? null;
    if (!control) return issued = null;
    const hold = sources().holdGeneration();
    if (issued?.control === control && issued.hold === hold) return issued.lease;
    const lease = {
      assertCurrent() {
        const held = sources().heldReason();
        if (held) throw holdError(held);
        control.assertCurrent();
      },
    };
    issued = { control, hold, lease };
    return lease;
  };
}

function precreatedLedger(sources: () => WorktreeAutomationMountSources, admission: DomainAdmission) {
  const ledger = createRemotePrecreatedLedger(() => sources().readOwner()?.dataOwnerId || null, () => {
    const file = path.join(sources().ownerRoot(), 'remote-precreated-worktree-ledger', 'remote-precreated-worktree-ledger.json');
    const store = new ProfileJsonStore(file, false, { repairReads: false });
    return { get: (key, fallback) => store.getValue(key, fallback), set: (key, value) => store.setValue(key, value) };
  });
  return {
    'remote-precreated-worktree-ledger:list': admittedOperation(admission, 'remote-precreated-worktree-ledger:list',
      async () => ledger.listRemotePrecreatedWorktreeLedger({ persist: false })),
    'remote-precreated-worktree-ledger:register': admittedOperation(admission, 'remote-precreated-worktree-ledger:register',
      async (_, value: unknown) => {
        if (!coercePendingRemotePrecreatedWorktree(value)) throwIpcError('INVALID_PARAMS', 'invalid remote pre-created worktree record');
        return { persisted: ledger.registerRemotePrecreatedWorktreeLedgerRecord(value) };
      }),
    'remote-precreated-worktree-ledger:forget': admittedOperation(admission, 'remote-precreated-worktree-ledger:forget',
      async (_, value: unknown) => {
        if (!coercePendingRemotePrecreatedWorktreeTarget(value)) throwIpcError('INVALID_PARAMS', 'invalid remote pre-created worktree target');
        return { persisted: ledger.forgetRemotePrecreatedWorktreeLedgerRecord(value) };
      }),
  };
}

export function bindWorktreeAutomationMount(sources: () => WorktreeAutomationMountSources) {
  const currentLease = writerLeases(sources);
  const admission: DomainAdmission = {
    async withLease(_channel, run) {
      const lease = currentLease();
      if (!lease) throwIpcError('PRECONDITION_FAILED', 'Session writer admission is required');
      return run(lease);
    },
  };
  const prepared = new Map<string, { scope: ReviewScope; gitDir: string; commonDir: string; users: number }>();
  const writes = assembleGitReviewWrites(sessionId => {
    const target = prepared.get(sessionId);
    const owner = sources().readOwner();
    const lease = currentLease();
    if (!target || !owner?.dataOwnerId || !lease) return null;
    return {
      owner: owner.dataOwnerId, generation: owner.ownerGeneration, scope: target.scope, gitDir: target.gitDir,
      commonDir: target.commonDir, running: sources().isTurnRunning(sessionId), lease,
    };
  });
  const review = createGitReviewReadOperation({ getWorktree: () => sources().getWorktree() }, 'local-only');
  async function write(channel: string, payload: unknown, ctx: HostBindingContext) {
    const sessionId = parseSessionId(payload);
    const target = await review(ctx, 'git', () => ({ sessionId }), async (input, deps) => {
      const scope = await deps.resolveScope(input.sessionId);
      if (scope.disabledReason || !scope.repoRoot) {
        throwIpcError('PRECONDITION_FAILED', scope.disabledMessage ?? 'git review is unavailable');
      }
      const [gitDir, commonDir] = (await runGit(['rev-parse', '--absolute-git-dir', '--git-common-dir'], { cwd: scope.repoRoot }))
        .stdout.split(/\r?\n/);
      if (!gitDir || !commonDir) throwIpcError('PRECONDITION_FAILED', 'Git review writer or repository changed');
      return {
        scope, gitDir: fs.realpathSync.native(gitDir), commonDir: fs.realpathSync.native(path.resolve(scope.repoRoot, commonDir)),
      };
    }, 'SSH workspace review is view-only');
    const entry = { ...target, users: (prepared.get(sessionId)?.users ?? 0) + 1 };
    prepared.set(sessionId, entry);
    try {
      return await writes.write(channel, payload);
    } finally {
      const current = prepared.get(sessionId);
      if (current && --current.users === 0) prepared.delete(sessionId);
    }
  }
  return {
    ...Object.fromEntries(GIT_WRITES.map(channel =>
      [channel, (args: readonly unknown[], ctx: HostBindingContext) => write(channel, args[0], ctx)])),
    ...Object.fromEntries(Object.entries(precreatedLedger(sources, admission)).map(([channel, operation]) =>
      [channel, (args: readonly unknown[]) => operation(args[0])])),
  };
}

const at = (prefix: string, fields: Record<string, Record<string, 'optional' | 'required'>>) =>
  Object.fromEntries(Object.entries(fields).map(([key, value]) => [key.replace(/^result/, prefix), value]));
const reviewData = GIT_REVIEW_RESULT_FIELDS['git-review:get'];
const stageResult = {
  result: { data: 'required', operation: 'required' },
  ...at('result.data', reviewData),
  'result.operation': { action: 'required', succeeded: 'required', failed: 'required', partial: 'required' },
  'result.operation.failed[]': { path: 'required', error: 'required', stderr: 'optional' },
} as const;
const persisted = { result: { persisted: 'required' } } as const;
const LEDGER_RECORD = {
  deviceId: 'required', sessionId: 'required', createdAt: 'required', phase: 'required', dataOwnerId: 'optional',
  deviceName: 'optional', lastFailureKind: 'optional', lastFailureReason: 'optional', lastFailureAt: 'optional',
  path: 'optional', recoveryKey: 'optional',
} as const;

export const worktreeAutomationMountFamily = {
  ports: { worktreeAutomationMount: 'lazy' },
  family: 'worktree-automation-mount',
  resultFields: {
    'git-review:commit': {
      result: { data: 'required', commitOid: 'required', stdout: 'required', stderr: 'required' },
      ...at('result.data', reviewData),
    },
    ...Object.fromEntries(GIT_WRITES.filter(channel => channel !== 'git-review:commit').map(channel => [channel, stageResult])),
    'remote-precreated-worktree-ledger:forget': persisted,
    'remote-precreated-worktree-ledger:list': {
      result: { records: 'required', storageReadable: 'required' },
      'result.records[]': LEDGER_RECORD,
    },
    'remote-precreated-worktree-ledger:register': persisted,
  },
  bind: ctx => bindWorktreeAutomationMount(() => ctx.worktreeAutomationMount),
} satisfies HostFamilyAssembly;
