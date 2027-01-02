import path from 'node:path';
import { eq } from 'drizzle-orm';
import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields, ResultFields } from './index.js';
import { gitWorktreeRepositoryAccess } from './git-worktree.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { validateWorktreeName } from '../../../desktop/src/main/worktree/nameGenerator.js';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { registerPrecreatedWorktreeDiscardHandler } from '../../../desktop/src/main/maker-ipc/precreatedWorktreeDiscardHandler.js';
import { isInSystemTemporaryDirectory } from '../../../desktop/src/main/worktree/temporaryLocation.js';
import { hasReadableGitHead } from '../../../desktop/src/main/git-context/headReader.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import type { CreateWorktreeReq, CreateWorktreeResp, WorktreeError, WorktreeMeta } from '../../../desktop/src/main/worktree/types.js';
import { isValidWorktreeSparseProfileId } from '../../../desktop/src/shared/worktreeSparseProfile.js';
import type { WorktreeProvisioningProgress } from '../../../desktop/src/shared/worktreeProvisioning.js';
import { controlWorktreeDependencies, readWorktreeDependencyStatus } from '../../../desktop/src/main/worktree/dependencyPrepCore.js';
import { parseWorktreeDependencyControl, type WorktreeDependencyStatus } from '../../../desktop/src/shared/worktreeDependencies.js';
import { captureHostWorktreeWrite, type HostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import type { HostCreatedWorktreeMeta } from '../agent/worktree-read-scope.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import type { HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';

export interface HostWorktreeWritePorts extends HostTaskWriteAdmissionDeps {
  getLifecycle(): HostWorktreeLifecycle;
  hasLiveSession(sessionId: string): boolean;
  onProfileWritable?(listener: () => void): void;
  publishProgress?(payload: { sessionId: string; progress: WorktreeProvisioningProgress; document: string },
    owner: HostIpcHandlerContext['owner']): void;
  isWorktreePathBusy?(sessionId: string, worktreePath: string): boolean | Promise<boolean>;
  publishWorktreeChanged?(sessionId: string, owner: HostIpcHandlerContext['owner']): void;
}

const discardResult = { result: { discarded: 'required', branchDeleted: 'optional' } } as const;

const dependencyStatusResult = { result: {
  state: 'required', manager: 'optional', command: 'optional', lockfile: 'optional', fingerprint: 'optional',
  approval: 'optional', scripts: 'optional', scriptCount: 'optional', failure: 'optional', output: 'optional',
} satisfies ResultFields<WorktreeDependencyStatus> } as const;

const worktreeMetaFields = {
  sessionId: 'required', name: 'required', path: 'required', baseRepo: 'required', branch: 'required',
  sourceBranch: 'required', createdAt: 'required', generation: 'optional', recoveryKey: 'optional',
  quarantinePath: 'optional', backgroundCheckoutPending: 'optional', ephemeral: 'optional', pendingCommit: 'optional', creationMs: 'optional', sparseProfile: 'optional', multibox: 'optional',
  multiboxEnv: 'optional', multiboxWarnings: 'optional', pendingSessionTransfer: 'optional', ownerStamp: 'optional',
} as const satisfies ResultFields<HostCreatedWorktreeMeta>;

function sanitizeCreatedWorktreeMeta(meta: WorktreeMeta): HostCreatedWorktreeMeta {
  const {
    activatingBranch: _activatingBranch,
    longPathRecovery: _longPathRecovery,
    checkoutTimeoutRecovery: _checkoutTimeoutRecovery,
    projectSubdir: _projectSubdir,
    baseStale: _baseStale,
    ...wire
  } = meta;
  return wire;
}
const pendingSessionTransferFields = { sessionId: 'required', delegationId: 'required', requestingBotId: 'required' } as const;
const ownerStampFields = { dataOwnerId: 'required' } as const;

export const WORKTREE_LIFECYCLE_RESULT_FIELDS = {
  'worktree:create': {
    'result|0': { ok: 'required', meta: 'required', temporaryLocation: 'optional' } satisfies
      ResultFields<Extract<CreateWorktreeResp, { ok: true }>>,
    'result|0.meta': worktreeMetaFields,
    'result|0.meta.pendingSessionTransfer': pendingSessionTransferFields,
    'result|0.meta.ownerStamp': ownerStampFields,
    'result|1': { ok: 'required', error: 'required', recoverable: 'optional', meta: 'optional' } satisfies
      ResultFields<Extract<CreateWorktreeResp, { ok: false }>>,
    'result|1.meta': worktreeMetaFields,
    'result|1.meta.pendingSessionTransfer': pendingSessionTransferFields,
    'result|1.meta.ownerStamp': ownerStampFields,
    'result|1.error': { kind: 'required', message: 'required', hint: 'optional' } satisfies
      ResultFields<Omit<WorktreeError, 'rawStderr'>>,
  },
  'worktree:cancel-precreated': discardResult,
  'worktree:dependencies:control': dependencyStatusResult,
  'worktree:dependencies:status': dependencyStatusResult,
  'worktree:discard-precreated': discardResult,
} satisfies HostIpcResultFields;

const PROGRESS_INTERVAL_MS = 500;

export function matchesPhysicalProjectSuffix(
  repoRoot: string,
  requestedPath: string,
  physicalPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const normalize = (value: string) => (platform === 'win32' ? value.toLowerCase() : value);
  return normalize(pathApi.relative(repoRoot, requestedPath)) === normalize(pathApi.relative(repoRoot, physicalPath));
}

export function hostPrimaryRepository<T>(ports: HostWorktreeWritePorts, request: CreateWorktreeReq, ctx: HostIpcHandlerContext,
  run: (root: string, physical: string) => Promise<T>): Promise<T> {
  const { withRepository, authorizeGitDir } = gitWorktreeRepositoryAccess({
    getWorktree: () => ports.getLifecycle(),
    assertWritable: () => ports.assertWritable(),
    profileHoldGeneration: () => ports.profileHoldGeneration(),
  });
  return withRepository([request], ctx, async (repo, input) => {
    if (repo.gitDir !== repo.commonDir || !(await hasReadableGitHead(repo.root, async dir =>
      dir === repo.gitDir && authorizeGitDir(input.scope)(dir)))) {
      throwIpcError('PERMISSION_DENIED', 'The primary repository could not be verified');
    }
    return run(repo.root, repo.physical);
  }, { allowRegisteredProjects: true });
}

export function worktreeLifecycleIpcBindings(deps: { writes?: HostWorktreeWritePorts }): Record<string, HostIpcBinding> {
  const write = async <T,>(ctx: HostIpcHandlerContext, committed: (result: T) => boolean, run: (
    ports: HostWorktreeWritePorts,
    scope: ReturnType<typeof captureHostWorktreeWrite>,
  ) => Promise<T>): Promise<T> => {
    const ports = deps.writes;
    if (!ports) throwIpcError('UNSUPPORTED_CAPABILITY', 'Host worktree writes are not available');
    const scope = captureHostWorktreeWrite(ports, ctx);
    const result = await run(ports, scope);
    const refusal = scope.refusal();
    if (refusal && !committed(result)) throw refusal.error;
    return result;
  };

  const compensate = (channel: string, raw: unknown, ctx: HostIpcHandlerContext) => write(ctx,
    (result: unknown) => (result as { discarded?: unknown } | null)?.discarded === true, async (ports, scope) => {
    const lifecycle = ports.getLifecycle();
    const handlers: Record<string, (event: unknown, ...args: unknown[]) => unknown> = {};
    registerPrecreatedWorktreeDiscardHandler({ handle: (key, action) => { handlers[key] = action; } }, {
      assertCaller: scope.assertWriteAllowed,
      captureWriteScope: () => scope,
      withSessionLock: withSendToSessionLock,
      async isSessionClaimed(id) {
        scope.assertWriteAllowed();
        return ports.hasLiveSession(id) || Boolean(scope.client.client.drizzle.select({ id: sessions.id })
          .from(sessions).where(eq(sessions.id, id)).get());
      },
      cancel: lifecycle.cancelPrecreatedWorktree,
      discard: lifecycle.discardPrecreatedWorktree,
      discardByRecoveryKey: lifecycle.discardPrecreatedWorktreeByRecoveryKey,
      reclaimFailedCreate: lifecycle.reclaimFailedCreate,
    });
    return handlers[channel](undefined, raw);
  });

  return {
    'worktree:create': (args, ctx) => write(ctx, (result: { ok: boolean }) => result.ok, async (ports, scope) => {
      const request = args[0] as CreateWorktreeReq;
      const key = request.recoveryKey;
      if ((request.name.trim() && validateWorktreeName(request.name)) || request.sourceBranch.startsWith('-')
        || /[\x00-\x1f]/.test(request.sourceBranch) || /[\x00-\x1f]/.test(request.sessionId)
        || (key !== undefined && !/^[A-Za-z0-9_-]{16,256}$/.test(key))
        || (request.sparseProfile !== undefined && !isValidWorktreeSparseProfileId(request.sparseProfile))) {
        throwIpcError('INVALID_PARAMS', 'Invalid worktree creation parameters');
      }
      const lifecycle = ports.getLifecycle();
      return hostPrimaryRepository(ports, request, ctx, async (root, physical) => {
        if (!matchesPhysicalProjectSuffix(root, request.baseRepo, physical)) {
          throwIpcError('PERMISSION_DENIED', 'Select the physical project directory to create a worktree');
        }
        scope.assertWriteAllowed();
        const document = ctx.callerDocument;
        const publish = ports.publishProgress;
        let last: { at: number; phase: WorktreeProvisioningProgress['phase']; percent?: number } | undefined;
        const result = await lifecycle.createWorktree({ ...request, baseRepo: root }, {
          awaitFullCheckout: true,
          refreshDefaultSource: true,
          projectDir: physical,
          signal: ctx.signal,
          assertWriteAllowed: scope.assertWriteAllowed,
          ...(document && publish ? { onProgress(progress: WorktreeProvisioningProgress) {
            const now = Date.now();
            if (last && now - last.at < PROGRESS_INTERVAL_MS && progress.phase === last.phase
              && (progress.percent !== 100 || last.percent === 100)) return;
            scope.assertWriteAllowed();
            last = { at: now, phase: progress.phase, percent: progress.percent };
            publish({ sessionId: request.sessionId, progress, document }, ctx.owner);
          } } : {}),
        });
        if (!result.ok) {
          const { rawStderr: _raw, ...error } = result.error;
          return {
            ok: false,
            error,
            ...(result.recoverable
              ? { recoverable: true, ...(result.meta ? { meta: sanitizeCreatedWorktreeMeta(result.meta) } : {}) }
              : {}),
          };
        }
        const sanitized = { ...result, meta: sanitizeCreatedWorktreeMeta(result.meta) };
        return await isInSystemTemporaryDirectory(root) ? { ...sanitized, temporaryLocation: true } : sanitized;
      });
    }),
    'worktree:cancel-precreated': ([raw], ctx) => compensate('worktree:cancel-precreated', raw, ctx),
    'worktree:dependencies:control': ([raw], ctx) => write(ctx, () => true, async (_ports, scope) => {
      const request = parseWorktreeDependencyControl(raw);
      if (!request) throwIpcError('INVALID_PARAMS', 'Invalid dependency preparation request');
      return controlWorktreeDependencies(request, scope.assertWriteAllowed);
    }),
    'worktree:dependencies:status': ([raw]) => readWorktreeDependencyStatus(raw as string),
    'worktree:discard-precreated': ([raw], ctx) => compensate('worktree:discard-precreated', raw, ctx),
  };
}
