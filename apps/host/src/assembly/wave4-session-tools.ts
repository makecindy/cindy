import path from 'node:path';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { isDeviceLinkInvoke } from '../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createHelpFeedbackDrafts } from '../../../desktop/src/main/maker-ipc/helpOperationsCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { BranchSyncResult, BranchSyncStatus } from '../../../desktop/src/shared/worktreeBranchSync.js';
import type { CheckoutReceipt, CheckoutResult, CheckoutSession, CheckoutStatus, LinkedWorktreeInfo } from '../../../desktop/src/shared/worktreeCheckout.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import type { NewMakerWorktreeBranchPreferenceSnapshot } from '../agent/worktree-branch-preferences.js';
import { getHostDocumentLifetime } from '../ipc/document-lifetime.js';
import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields, ResultFields } from '../ipc-bindings/index.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import type { Wave4SessionToolsServices } from './wiring/wave4-session-tools.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly sessionToolMemory: Wave4SessionToolsServices['captureMakerMemory'];
    readonly sessionToolOwner: Wave4SessionToolsServices['captureWave4'];
  }
}

type HelpFeedbackDraft = Awaited<ReturnType<ReturnType<typeof createHelpFeedbackDrafts>['create']>>;
type MemoryResetResult = Awaited<ReturnType<NonNullable<ReturnType<Wave4SessionToolsServices['captureMakerMemory']>>['resetAll']>>;

function captureSessionToolsRequest(ctx: HostAssemblyContext, request: HostIpcHandlerContext) {
  const lease: typeof ctx.admission & { assertDeliveryCurrent?(): void } = ctx.admission;
  const db = getCurrentDbClientSnapshot();
  const admit = captureHostTaskWriteAdmission(ctx.localDbAdmission, request);
  const deliver = () => {
    if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'Session tools are local only');
    request.signal.throwIfAborted();
    getHostDocumentLifetime(request);
    assertHostTaskOwner(ctx.localDbAdmission, request.owner);
    if (!db || db.userId !== request.owner.dataOwnerId || getCurrentDbClientSnapshot() !== db)
      throwIpcError('PRECONDITION_FAILED', 'Original account database unavailable');
    if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
    else lease.assertCurrent();
  };
  deliver();
  request.registerReplyCheck?.(() => { deliver(); return true; });
  return { deliver, write() { deliver(); admit(); } };
}

function capture(ctx: HostAssemblyContext, req: HostIpcHandlerContext) {
  const owner = ctx.sessionToolOwner(req);
  const db = getCurrentDbClientSnapshot();
  if (!owner || !db || db.userId !== req.owner.dataOwnerId || !req.registerReplyCheck)
    throwIpcError('PRECONDITION_FAILED', 'Session tools unavailable');
  const deliver = () => {
    owner.scope.assertCurrent();
    if (getCurrentDbClientSnapshot() !== db) throwIpcError('PRECONDITION_FAILED', 'Session database replaced');
  };
  const write = () => { deliver(); owner.scope.assertBeforeCommit(); };
  write();
  req.registerReplyCheck(() => { try { deliver(); return true; } catch { return false; } });
  return { owner, write, deliver };
}

const required = 'required', optional = 'optional';
const session = { id: required, name: required, running: required } as const satisfies ResultFields<CheckoutSession>;
const pending = { pending: required, operationId: required } as const;
const issue = { number: required, url: required, title: required, type: required, state: required, createdAt: required,
  updatedAt: required, commentCount: required, sources: required } as const;
const list = { items: required, success: required, githubEnhancement: required, degraded: required, truncated: required } as const;
const github = { login: required, source: required } as const;
const imports = (key: string): HostIpcResultFields[string] => ({
  [key]: { workingDir: required, configHash: required, schedules: required, removedNames: required },
  [key + '.schedules[]']: { id: required, name: required, prompt: required, cronExpr: required, timezone: optional,
    recurring: optional, manual: optional, intervalMs: optional, expireAt: optional, agentKind: optional,
    modelAgentKind: optional, modelAgentDeviceId: optional, followTeammateModel: optional, model: optional,
    providerId: optional, agentDeviceId: optional, effort: optional, modelGroup: optional, fastMode: optional,
    useWorktree: optional, persistentSession: optional, silentWhenIdle: optional, preRunHook: optional, notify: optional },
  [key + '.schedules[].preRunHook']: { command: required, timeoutMs: optional },
  [key + '.schedules[].notify']: { desktop: optional, feishu: optional, wecomGroup: optional },
});
const reconciled = {
  result: { workingDir: required, inserted: required, updated: required, deleted: required, skipped: required, pendingImport: optional },
  ...imports('result.pendingImport'),
} as const;

export const wave4SessionToolsAssembly = {
  family: 'wave4-session-tools',
  ports: { sessionToolMemory: 'lazy', sessionToolOwner: 'lazy' },
  resultFields: {
    'maker:help:feedback:create': { result: { id: required, createdAt: required, question: required,
      answer: required, title: required, body: required, locale: required } satisfies ResultFields<HelpFeedbackDraft> },
    'maker:maker-memory:reset': { result: { removedCount: required } satisfies ResultFields<MemoryResetResult> },
    'maker:apply-new-maker-worktree-branch-pref': {
      result: { baseRepo: required, sourceBranch: required, revision: required } satisfies ResultFields<NewMakerWorktreeBranchPreferenceSnapshot>,
    },
    'maker:help:ask': {
      'result|0': { kind: required, answer: required, action: optional }, 'result|1': { kind: required },
      'result|0.action|0': { kind: required }, 'result|0.action|1': { kind: required, tab: required },
    },
    'maker:issues:list-mine': {
      'result|0': { ...list, githubEnhancementFailed: required }, 'result|1': { ...list, error: required },
      'result|0.items[]': issue, 'result|1.items[]': issue, 'result|0.githubEnhancement': github, 'result|1.githubEnhancement': github,
    },
    'worktree:checkout': {
      'result|0': { status: required, receipt: optional, undoApplied: optional, blocked: optional } satisfies ResultFields<CheckoutResult>,
      'result|1': pending,
      'result|0.status': { current: required, head: required, files: required, fileDetails: optional, fingerprint: required,
        sessions: required, occupied: required, linkedWorktrees: optional, blocked: optional, carryAllowed: required,
        ignoredCollision: optional, stashes: required } satisfies ResultFields<CheckoutStatus>,
      'result|0.status.fileDetails[*]': { kind: optional, added: optional, removed: optional },
      'result|0.status.sessions[]': session, 'result|0.status.linkedWorktrees[].sessions[]': session,
      'result|0.status.linkedWorktrees[]': { path: required, branch: required, managed: required, dirtyFiles: optional,
        sessions: required } satisfies ResultFields<LinkedWorktreeInfo>,
      'result|0.status.ignoredCollision': { branch: required, paths: required },
      'result|0.status.stashes[]': { id: required, branch: required },
      'result|0.receipt': { id: required, from: required, to: required, strategy: required, hadChanges: required,
        fetchedCommits: optional, sessions: required } satisfies ResultFields<CheckoutReceipt>,
      'result|0.receipt.sessions[]': session,
    },
    'worktree:sync-branch': {
      'result|0': { status: required, updated: required, syncedMode: optional } satisfies ResultFields<BranchSyncResult>,
      'result|1': pending,
      'result|0.status': { branch: required, remote: optional, remoteBranch: optional, remoteRef: optional,
        remoteOnly: required, ahead: required, behind: required, dirtyFiles: required, checkoutPath: optional, blocked: optional,
        divergedConflict: optional, divergedConflictFiles: optional, inProgressOp: optional } satisfies ResultFields<BranchSyncStatus>,
    },
    'maker:project-automation:pending-imports': imports('result[]'),
    'maker:project-automation:reconcile': reconciled,
    'maker:project-automation:upsert-schedule': reconciled,
    'maker:project-automation:remove-schedule': reconciled,
  },
  bind(ctx) {
    const drafts = createHelpFeedbackDrafts({ file: () => path.join(ctx.profileDir, 'help-feedback-drafts.json') });
    const operation = (name: string): HostIpcBinding => async ([input], req) => {
      const guard = capture(ctx, req);
      const run = guard.owner.operation('sessionTools', name);
      if (!run) throwIpcError('UNSUPPORTED_CAPABILITY', 'Session tool unavailable');
      const result = await run(input);
      guard.deliver();
      return result;
    };
    const spread = (name: string): HostIpcBinding => async (args, req) => {
      const guard = capture(ctx, req);
      const run = guard.owner.operation('sessionTools', name);
      if (!run) throwIpcError('UNSUPPORTED_CAPABILITY', 'Session tool unavailable');
      const result = await run([...args]);
      guard.deliver();
      return result;
    };
    return {
      'maker:apply-new-maker-worktree-branch-pref': operation('maker:apply-new-maker-worktree-branch-pref'),
      'maker:get-session-tree': spread('maker:get-session-tree'),
      'maker:rewind:preview': spread('maker:rewind:preview'),
      'maker:set-writable-dirs': spread('maker:set-writable-dirs'),
      'maker:help:ask': operation('maker:help:ask'),
      'maker:issues:list-mine': operation('maker:issues:list-mine'),
      'worktree:checkout': operation('worktree:checkout'),
      'worktree:sync-branch': operation('worktree:sync-branch'),
      'maker:project-automation:pending-imports': operation('maker:project-automation:pending-imports'),
      'maker:project-automation:reconcile': operation('maker:project-automation:reconcile'),
      'maker:project-automation:upsert-schedule': operation('maker:project-automation:upsert-schedule'),
      'maker:project-automation:remove-schedule': operation('maker:project-automation:remove-schedule'),
      'maker:help:feedback:create'([input], request) {
        const guard = captureSessionToolsRequest(ctx, request);
        return drafts.create(input, guard.write, guard.deliver);
      },
      async 'maker:maker-memory:reset'(_args, request) {
        const guard = captureSessionToolsRequest(ctx, request);
        guard.write();
        const memory = ctx.sessionToolMemory(ownerScopedUserDataPath(), operation => {
          if (operation !== 'reset') throwIpcError('PERMISSION_DENIED', 'Expected memory reset');
          guard.deliver();
        });
        if (!memory) throwIpcError('MAKER_MEMORY_NOT_READY', 'Memory manager unavailable');
        const result = await memory.resetAll();
        guard.deliver();
        return result;
      },
    };
  },
} satisfies HostFamilyAssembly;
