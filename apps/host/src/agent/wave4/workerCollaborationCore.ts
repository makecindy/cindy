import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import {
  isScopedPeer,
  ORCA_WORKER_ROLES_APPLY,
  ORCA_WORKER_ROLES_GET,
} from '@cindy/device-link';
import { assertProjectRootSync, captureProjectRoot } from '@cindy/maker-core/at-resources';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import {
  currentDeviceOperation,
  withDeviceOperation,
} from '../../../../desktop/src/main/commands/remoteTaskCommandsCore.js';
import { createOrcaMemberCommands } from '../../../../desktop/src/main/maker-ipc/orcaMemberCommandsCore.js';
import { probeWorkerProject, resolveWorkerWorktreeSourceSelection } from '../../../../desktop/src/main/maker-ipc/orcaWorkerWorktreeCore.js';
import { buildHookCommand } from '../../../../desktop/src/main/scheduler-host/hook-script-generator.js';
import { parseCindyNodeScriptPath } from '../../../../desktop/src/main/scheduler-host/pre-run-hook-protocol.js';
import { executePreRunHook } from '../../../../desktop/src/main/scheduler-host/pre-run-hook.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { RemoteSubscriptionArchiveProtection } from '../../../../desktop/src/main/device-link/subscriptions.js';
import { TASK_ARCHIVE_NOTICE, TASK_MANAGEMENT_CHANGED } from '../../../../desktop/src/shared/taskManagement.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import { bindDeviceArchive } from '../../assembly/device-operations-stage5.js';
import { createDeviceCommandExecutor } from '../../assembly/device-command-executor.js';
import type { DomainAdmissionLease } from '../../assembly/domain-admission.js';
import type { HostOrca } from '../orca.js';
import type { HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';
import {
  captureLocalSession,
  captureWindow,
  current,
  type OperationAdmission,
  type OperationAuthority,
} from '../m10/deviceOperationOrigin.js';
import {
  createDeviceTaskOperations,
  type TaskArchiveDocument,
  type TaskArchiveRuntime,
} from '../m10/deviceTaskOperations.js';
import { createOrcaProjectGrant } from '../m10/orcaProjectGrant.js';
import { createScheduleHookAuthority } from '../m10/scheduleHookAuthority.js';
import { createWorkerRoleRuntime, type WorkerRoleChannel } from './workerRoleRuntime.js';

type Check = () => void;
type Lease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };
type RoleOrca = Pick<
  HostOrca,
  'workerRoles' | 'workerRolesOwnerId' | 'memberPorts' | 'controllerInvoke' | 'captureMemberRequest'
>;

export interface CollaborationScope {
  readonly registration: DocumentRegistration;
  readonly document: { readonly generation: number };
  readonly signal: AbortSignal;
  assertCurrent(): void;
  assertBeforeCommit(): void;
}

export interface TaskArchiveHostPorts {
  runtime(): TaskArchiveRuntime | null;
  remoteProtection(): RemoteSubscriptionArchiveProtection;
  hostDrafts(): readonly string[];
  onRemoteProtectionRelaxed(listener: () => void): () => void;
  canRun(): boolean;
  publish(event: Record<string, unknown>): void;
  warn(message: string): void;
}

export interface WorkerCollaborationCorePorts extends HostTaskWriteAdmissionDeps {
  profileDir: string;
  admission(): Lease | null;
  heldReason(): unknown;
  orca(): RoleOrca | null;
  documents(): readonly TaskArchiveDocument[];
  taskArchive?: TaskArchiveHostPorts;
}

type PinnedProjectRoot = Awaited<ReturnType<typeof captureProjectRoot>>;

interface ApprovedGeneratedHook {
  readonly registration: DocumentRegistration;
  readonly ownerId: string;
  readonly ownerGeneration: number;
  readonly holdGeneration: number;
  readonly targetSessionId: string;
  readonly cwd: string;
  readonly command: string;
  readonly script: string;
  readonly canonicalFile: string;
  readonly fileIdentity: string;
  readonly contentSha256: string;
  readonly cwdRoot: PinnedProjectRoot;
  readonly parentRoot: PinnedProjectRoot;
  readonly assertSession: Check;
}

function readPinnedScript(file: string): { identity: string; sha256: string; bytes: Buffer; dev: bigint; ino: bigint } {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    const lstat = lstatSync(file, { bigint: true });
    if (!lstat.isFile() || lstat.nlink !== 1n || !lstat.ino) denied('Schedule hook file identity invalid');
    fd = openSync(file, flags);
    const fstat = fstatSync(fd, { bigint: true });
    if (!fstat.isFile() || fstat.nlink !== 1n || fstat.dev !== lstat.dev || fstat.ino !== lstat.ino) {
      denied('Schedule hook file identity changed');
    }
    const bytes = readFileSync(fd);
    if (BigInt(bytes.byteLength) !== fstat.size) denied('Schedule hook file size changed');
    return {
      identity: [fstat.dev, fstat.ino, fstat.size, fstat.mtimeNs, fstat.ctimeNs].join(':'),
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes,
      dev: fstat.dev,
      ino: fstat.ino,
    };
  } catch (error) {
    if (error instanceof Error && error.message.includes('PERMISSION_DENIED')) throw error;
    return denied('Schedule hook file unreadable');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function unavailable(message = 'Worker collaboration service unavailable'): never {
  return throwIpcError('PRECONDITION_FAILED', message);
}

function denied(message = 'Worker collaboration authorization rejected'): never {
  return throwIpcError('PERMISSION_DENIED', message);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function createWorkerCollaborationCore(ports: WorkerCollaborationCorePorts) {
  const generatedHooks = new WeakMap<DocumentRegistration, Map<string, ApprovedGeneratedHook>>();
  const activeRoles = new Set<ReturnType<typeof createWorkerRoleRuntime>>();
  let archiveRuntime: ReturnType<typeof createDeviceTaskOperations> | undefined;
  let retired = false;

  function windowAuthority(request: HostIpcHandlerContext, grant: CollaborationScope): OperationAuthority {
    const lease = ports.admission();
    if (retired || !lease) unavailable();
    const hold = ports.profileHoldGeneration();
    const deliverLease: Check = () => {
      if (retired || ports.admission() !== lease) unavailable();
      grant.assertCurrent();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    };
    const writeLease: Check = () => {
      deliverLease();
      grant.assertBeforeCommit();
      ports.assertWritable();
      if (ports.heldReason() || ports.profileHoldGeneration() !== hold) unavailable('Profile hold changed');
      lease.assertCurrent();
    };
    const source = {
      connection: grant.registration,
      assertCurrent: writeLease,
      assertDeliveryCurrent: deliverLease,
    };
    const admission: OperationAdmission = {
      profile: lease.profile,
      assertCurrent: writeLease,
      assertDeliveryCurrent: deliverLease,
    };
    return {
      profileDir: ports.profileDir,
      profileHoldGeneration: () => ports.profileHoldGeneration(),
      isOwnerBoundaryPending: () => ports.isOwnerBoundaryPending(),
      readOwnerStamp: () => ports.readOwnerStamp(),
      admission: () => admission,
      assertWritable: writeLease,
      document: ctx => (ctx === request ? source : null),
      controller: () => null,
    };
  }

  async function recordGeneratedHook(
    grant: CollaborationScope,
    targetSessionId: unknown,
    command: unknown,
    filePath: unknown,
    content: unknown,
  ): Promise<void> {
    if (retired || grant.registration.signal.aborted || ports.isOwnerBoundaryPending() || ports.heldReason()) return;
    if (typeof targetSessionId !== 'string' || !targetSessionId.trim() || typeof content !== 'string') return;
    if (typeof command !== 'string' || !command.trim() || typeof filePath !== 'string' || !path.isAbsolute(filePath)) return;
    const ownerId = grant.registration.owner.dataOwnerId;
    const ownerGeneration = grant.registration.owner.ownerGeneration;
    const liveBefore = ports.readOwnerStamp();
    if (!ownerId || liveBefore.dataOwnerId !== ownerId || liveBefore.ownerGeneration !== ownerGeneration) return;
    const holdGeneration = ports.profileHoldGeneration();
    const sessionId = targetSessionId.trim();
    let session: ReturnType<typeof captureLocalSession>;
    try {
      session = captureLocalSession(sessionId, ownerId);
    } catch {
      return;
    }
    const sessionCwd = session.cwd;
    if (!sessionCwd || !path.isAbsolute(sessionCwd)) return;
    const resolvedFile = path.resolve(filePath);
    let cwdRoot: PinnedProjectRoot;
    let parentRoot: PinnedProjectRoot;
    let pinned: ReturnType<typeof readPinnedScript>;
    let directStat: ReturnType<typeof lstatSync>;
    try {
      [cwdRoot, parentRoot] = await Promise.all([
        captureProjectRoot(sessionCwd),
        captureProjectRoot(path.dirname(resolvedFile)),
      ]);
      const canonicalFile = path.join(parentRoot.canonical, path.basename(resolvedFile));
      if (!canonicalFile.startsWith(cwdRoot.canonical + path.sep)) return;
      directStat = lstatSync(resolvedFile, { bigint: true });
      if (!directStat.isFile() || directStat.nlink !== 1n) return;
      pinned = readPinnedScript(canonicalFile);
      if (pinned.dev !== directStat.dev || pinned.ino !== directStat.ino) return;
      const expectedNl = Buffer.from(content.endsWith('\n') ? content : `${content}\n`, 'utf8');
      const expectedRaw = Buffer.from(content, 'utf8');
      if (!pinned.bytes.equals(expectedNl) && !pinned.bytes.equals(expectedRaw)) return;
      assertProjectRootSync(cwdRoot);
      assertProjectRootSync(parentRoot);
      session.assertCurrent();
    } catch {
      return;
    }
    const liveAfter = ports.readOwnerStamp();
    if (retired || grant.registration.signal.aborted || ports.isOwnerBoundaryPending() || ports.heldReason() ||
        ports.profileHoldGeneration() !== holdGeneration ||
        liveAfter.dataOwnerId !== ownerId || liveAfter.ownerGeneration !== ownerGeneration) {
      return;
    }
    const canonicalFile = path.join(parentRoot.canonical, path.basename(resolvedFile));
    const trimmedCommand = command.trim();
    const cindyScript = parseCindyNodeScriptPath(trimmedCommand);
    const relativeScript = path.relative(cwdRoot.canonical, canonicalFile);
    if (!relativeScript || relativeScript.split(/[\\/]/).includes('..') || path.isAbsolute(relativeScript)) return;
    const matchesCindy = Boolean(cindyScript && path.resolve(sessionCwd, cindyScript) === resolvedFile);
    const matchesNode = trimmedCommand === buildHookCommand(resolvedFile)
      || trimmedCommand === buildHookCommand(canonicalFile)
      || trimmedCommand === buildHookCommand(resolvedFile, sessionCwd)
      || trimmedCommand === buildHookCommand(canonicalFile, cwdRoot.canonical);
    if (!matchesCindy && !matchesNode) return;
    const script = matchesCindy ? cindyScript! : relativeScript;
    let entries = generatedHooks.get(grant.registration);
    if (!entries) {
      entries = new Map();
      generatedHooks.set(grant.registration, entries);
      grant.registration.signal.addEventListener('abort', () => {
        generatedHooks.delete(grant.registration);
      }, { once: true });
    }
    const key = `${sessionId}\u0000${sessionCwd}\u0000${command}`;
    entries.set(key, Object.freeze({
      registration: grant.registration,
      ownerId,
      ownerGeneration,
      holdGeneration,
      targetSessionId: sessionId,
      cwd: sessionCwd,
      command,
      script,
      canonicalFile,
      fileIdentity: pinned.identity,
      contentSha256: pinned.sha256,
      cwdRoot,
      parentRoot,
      assertSession: session.assertCurrent,
    }));
  }

  async function nativeRoles(
    request: HostIpcHandlerContext,
    grant: CollaborationScope,
    channel: WorkerRoleChannel,
    args: readonly unknown[],
  ) {
    if (retired) unavailable();
    const authority = windowAuthority(request, grant);
    const runtime = createWorkerRoleRuntime({
      ...authority,
      orca: () => ports.orca(),
      held: () => Boolean(ports.heldReason()),
    });
    activeRoles.add(runtime);
    let cleaned = false;
    const release = () => {
      if (cleaned) return;
      cleaned = true;
      activeRoles.delete(runtime);
      runtime.retire();
    };
    if (typeof request.onReplyFinished === 'function') request.onReplyFinished(release);
    grant.signal.addEventListener('abort', release, { once: true });
    try {
      const result = await runtime.native(request, channel, args);
      if (typeof request.onReplyFinished !== 'function') release();
      return result;
    } catch (error) {
      release();
      throw error;
    }
  }

  async function testPreRunHook(request: HostIpcHandlerContext, grant: CollaborationScope, raw: unknown) {
    if (retired) unavailable();
    if (!isPlainRecord(raw)) throwIpcError('INVALID_PARAMS', 'Hook test payload required');
    const command = typeof raw.command === 'string' ? raw.command : '';
    const targetSessionId = typeof raw.targetSessionId === 'string' ? raw.targetSessionId.trim() : '';
    const workingDir = raw.workingDir === undefined ? undefined
      : typeof raw.workingDir === 'string' ? raw.workingDir : throwIpcError('INVALID_PARAMS', 'Invalid workingDir');
    const timeoutMs = raw.timeoutMs === undefined ? undefined
      : typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0
        ? Math.min(Math.floor(raw.timeoutMs), 300_000)
        : throwIpcError('INVALID_PARAMS', 'Invalid timeoutMs');
    const scheduleName = typeof raw.scheduleName === 'string' && raw.scheduleName.trim() ? raw.scheduleName.trim() : 'test';
    if (!targetSessionId || !command.trim()) denied('Schedule hook approval requires a bound local session');
    const authority = windowAuthority(request, grant);
    const scope = captureWindow(authority, request);
    const hooks = createScheduleHookAuthority({
      ...authority,
      approvedHook(ctx, sessionId, cwd, cmd) {
        if (ctx !== request) return null;
        const key = `${sessionId}\u0000${cwd}\u0000${cmd}`;
        const entry = generatedHooks.get(grant.registration)?.get(key);
        if (!entry) return null;
        return {
          scripts: [entry.script],
          assertApproved() {
            const revoke = (message: string): never => {
              generatedHooks.get(grant.registration)?.delete(key);
              denied(message);
            };
            if (retired || grant.registration.signal.aborted || generatedHooks.get(grant.registration)?.get(key) !== entry) {
              revoke('Schedule hook approval expired');
            }
            const live = ports.readOwnerStamp();
            if (ports.isOwnerBoundaryPending() || ports.heldReason() ||
                ports.profileHoldGeneration() !== entry.holdGeneration ||
                live.dataOwnerId !== entry.ownerId || live.ownerGeneration !== entry.ownerGeneration) {
              revoke('Schedule hook authorization changed');
            }
            try {
              entry.assertSession();
              assertProjectRootSync(entry.cwdRoot);
              assertProjectRootSync(entry.parentRoot);
              const liveFile = readPinnedScript(entry.canonicalFile);
              if (liveFile.identity !== entry.fileIdentity || liveFile.sha256 !== entry.contentSha256) {
                revoke('Schedule hook file modified after generation');
              }
            } catch (error) {
              generatedHooks.get(grant.registration)?.delete(key);
              if (error instanceof Error && error.message.includes('PERMISSION_DENIED')) throw error;
              denied('Schedule hook physical identity changed');
            }
          },
        };
      },
    });
    try {
      await hooks.authorize(request, { targetSessionId, command, workingDir });
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('[PERMISSION_DENIED] ')) {
        denied(error.message.slice('[PERMISSION_DENIED] '.length));
      }
      throw error;
    }
    const hook = hooks.capture(request, targetSessionId, workingDir ?? null, command);
    if (!hook) unavailable();
    const result = await executePreRunHook({
      command: hook.command,
      cwd: hook.workingDir,
      signal: grant.signal,
      timeoutMs,
      executionPaths: { cwd: hook.workingDir, scripts: hook.scripts },
      assertCurrent: () => hook.assertCurrent(),
      stdinPayload: {
        event: 'schedule-pre-run',
        scheduleId: 'test',
        runId: 'test',
        scheduleName,
        firedAt: Date.now(),
        workingDir: hook.workingDir,
      },
    });
    scope.deliver();
    return result;
  }

  async function createWorker(request: HostIpcHandlerContext, grant: CollaborationScope, raw: unknown) {
    if (retired) unavailable();
    if (!isPlainRecord(raw)) throwIpcError('INVALID_PARAMS', 'Worker creation payload required');
    const leadSessionId = typeof raw.leadSessionId === 'string' ? raw.leadSessionId : '';
    if (!leadSessionId) throwIpcError('INVALID_PARAMS', 'leadSessionId required');
    const authority = windowAuthority(request, grant);
    const scope = captureWindow(authority, request);
    const orca = ports.orca();
    if (!orca || orca.workerRolesOwnerId !== scope.owner.dataOwnerId) unavailable('Collaboration service unavailable');
    const deliver: Check = () => {
      scope.deliver();
      if (ports.orca() !== orca) unavailable('Collaboration service retired');
    };
    const check: Check = () => {
      scope.check();
      deliver();
    };
    request.registerReplyCheck?.(() => current(deliver));
    const localProjectRequested =
      raw.projectPath !== undefined ||
      raw.worktree !== undefined ||
      (raw.workingDir !== undefined && !raw.executionDeviceId);
    if (raw.workerDialogue !== undefined) {
      if (raw.workerDialogue !== true || raw.workingDir !== undefined || raw.projectPath !== undefined ||
          raw.worktree !== undefined || raw.executionDeviceId !== undefined) {
        throwIpcError('INVALID_PARAMS', 'Worker dialogue requires local execution without project or worktree options');
      }
      const guard = orca.captureMemberRequest(check);
      const commands = createOrcaMemberCommands({
        ...orca.memberPorts,
        async projectOptions() {
          guard();
          return { fields: { workerDialogue: true as const }, async remember() {} };
        },
      }, guard);
      const result = await orca.controllerInvoke(guard, () => commands.create(request, raw));
      deliver();
      return result;
    }
    if (localProjectRequested) {
      if (raw.executionDeviceId !== undefined) {
        throwIpcError('INVALID_PARAMS', 'Worker project options require local execution');
      }
      if (raw.workingDir === undefined && raw.projectPath === undefined && raw.worktree !== undefined) {
        const session = captureLocalSession(leadSessionId, scope.owner.dataOwnerId);
        const cwd = session.cwd;
        if (!cwd || !path.isAbsolute(cwd)) throwIpcError('INVALID_PARAMS', 'Worker worktree requires a project');
        const branch = isPlainRecord(raw.worktree) ? raw.worktree.sourceBranch : undefined;
        if (typeof branch !== 'string' || !branch || branch.length > 1024 || branch.startsWith('-')) {
          throwIpcError('INVALID_PARAMS', 'Worktree sourceBranch required');
        }
        const root = await captureProjectRoot(cwd);
        const checkRoot = () => {
          check();
          session.assertCurrent();
          assertProjectRootSync(root);
        };
        checkRoot();
        const probe = () => probeWorkerProject(root.canonical, false, checkRoot, true);
        const selection = await resolveWorkerWorktreeSourceSelection(root.canonical, branch, probe);
        checkRoot();
        if (!selection.sourceBranch) denied('Worker worktree source branch is unavailable');
        const guard = orca.captureMemberRequest(checkRoot);
        const commands = createOrcaMemberCommands({
          ...orca.memberPorts,
          async projectOptions() {
            guard();
            return { fields: { worktree: { sourceBranch: selection.sourceBranch } }, async remember() {} };
          },
        }, guard);
        const result = await orca.controllerInvoke(guard, () => commands.create(request, raw));
        deliver();
        return result;
      }
      const grantRunner = await createOrcaProjectGrant(authority).authorize(request, 'maker:worker:create', leadSessionId, raw);
      const guard = orca.captureMemberRequest(check);
      const result = await orca.controllerInvoke(guard, () => grantRunner(orca.memberPorts));
      deliver();
      return result;
    }
    const guard = orca.captureMemberRequest(check);
    const commands = createOrcaMemberCommands(orca.memberPorts, guard);
    const result = await orca.controllerInvoke(guard, () => commands.create(request, raw));
    deliver();
    return result;
  }

  function ensureTaskArchive() {
    if (retired || !ports.taskArchive) unavailable('Task management unavailable');
    if (archiveRuntime) return archiveRuntime;
    const target = ports.taskArchive;
    archiveRuntime = createDeviceTaskOperations({
      authority: {
        profileHoldGeneration: () => ports.profileHoldGeneration(),
        assertWritable: () => ports.assertWritable(),
        readOwnerStamp: () => ports.readOwnerStamp(),
        isOwnerBoundaryPending: () => ports.isOwnerBoundaryPending(),
      },
      documents: () => ports.documents(),
      runtime: () => target.runtime(),
      remoteProtection: () => target.remoteProtection(),
      hostDrafts: () => target.hostDrafts(),
      onRemoteProtectionRelaxed: listener => target.onRemoteProtectionRelaxed(listener),
      canRun: () => target.canRun(),
      notice: value => target.publish({ type: 'plugin_push', channel: TASK_ARCHIVE_NOTICE, payload: value }),
      changed: ownerId => target.publish({ type: 'plugin_push', channel: TASK_MANAGEMENT_CHANGED, payload: { ownerId } }),
      publish: event => target.publish(event),
      warn: message => target.warn(message),
    });
    return archiveRuntime;
  }

  async function taskManagement(request: HostIpcHandlerContext, grant: CollaborationScope, raw: unknown) {
    if (retired) unavailable('Task management unavailable');
    const lease = ports.admission();
    if (!lease) unavailable('Task management lease unavailable');
    const operations = ensureTaskArchive();
    const doc: TaskArchiveDocument = { id: grant.registration.document, generation: grant.document.generation };
    const isRead = isPlainRecord(raw) && (raw.operation === 'read' || raw.operation === 'preview');
    const deliver: Check = () => {
      if (retired || ports.admission() !== lease) unavailable('Task management retired');
      grant.assertCurrent();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    };
    const writeCheck: Check = () => {
      deliver();
      grant.assertBeforeCommit();
      ports.assertWritable();
      lease.assertCurrent();
    };
    const scopedLease: DomainAdmissionLease = {
      profile: lease.profile,
      assertCurrent: isRead ? writeCheck : deliver,
    };
    request.registerReplyCheck?.(() => current(isRead ? writeCheck : deliver));
    const execute = bindDeviceArchive(ports.profileDir, () => operations.archiveOwner(doc), scopedLease);
    const result = await withDeviceOperation(writeCheck, () => execute(raw));
    if (isRead) writeCheck();
    else deliver();
    return result;
  }

  return {
    recordGeneratedHook,
    nativeRoles,
    testPreRunHook,
    createWorker,
    taskManagement,
    checkTaskArchive: (force = true) => ensureTaskArchive().check(force),
    readArchiveProtection() {
      if (retired || !ports.taskArchive) return null;
      return ensureTaskArchive().readArchiveProtection();
    },
    retireDocument(documentId: string) {
      archiveRuntime?.retire(documentId);
    },
    close() {
      retired = true;
      for (const runtime of activeRoles) runtime.retire();
      activeRoles.clear();
      archiveRuntime?.dispose();
      archiveRuntime = undefined;
    },
  };
}

export interface DeviceLinkWorkerCollaborationPorts {
  profileDir: string;
  getOrca(): Pick<HostOrca, 'workerRoles' | 'workerRolesOwnerId'> | null;
  profileHoldGeneration(): number;
  held(): boolean;
  assertCurrent(): void;
  refuseWhileHeld(): void;
  captureControllerAccess(peer: string, write: boolean): Check;
}

export function createDeviceLinkWorkerCollaboration(ports: DeviceLinkWorkerCollaborationPorts) {
  const physicalProfile = realpathSync.native(ports.profileDir);

  function controllerAuthority(peer: string) {
    const owner = { ...getActiveDataOwnerPushStamp() };
    const db = getCurrentDbClientSnapshot();
    if (!owner.dataOwnerId || !db || db.userId !== owner.dataOwnerId || isAppSessionBoundaryPending()) {
      denied('Account owner unavailable');
    }
    const hold = ports.profileHoldGeneration();
    const deliverPeer = ports.captureControllerAccess(peer, false);
    const writePeer = ports.captureControllerAccess(peer, true);
    const deliver: Check = () => {
      ports.assertCurrent();
      const live = getActiveDataOwnerPushStamp();
      if (isAppSessionBoundaryPending() || getCurrentDbClientSnapshot() !== db ||
          live.dataOwnerId !== owner.dataOwnerId || live.ownerGeneration !== owner.ownerGeneration) {
        denied('Account owner changed');
      }
      deliverPeer();
    };
    const check: Check = () => {
      deliver();
      ports.refuseWhileHeld();
      if (ports.held() || ports.profileHoldGeneration() !== hold) unavailable('Profile hold changed');
      writePeer();
    };
    const source = {
      connection: { peer },
      assertCurrent: check,
      assertDeliveryCurrent: deliver,
    };
    const admission: OperationAdmission = {
      profile: physicalProfile,
      assertCurrent: check,
      assertDeliveryCurrent: deliver,
    };
    const authority: OperationAuthority = {
      profileDir: ports.profileDir,
      profileHoldGeneration: () => ports.profileHoldGeneration(),
      isOwnerBoundaryPending: () => isAppSessionBoundaryPending(),
      readOwnerStamp: () => getActiveDataOwnerPushStamp(),
      admission: () => admission,
      assertWritable: check,
      document: () => null,
      controller: id => (id === peer ? source : null),
    };
    return { authority, check, deliver, admission };
  }

  async function invokeWorkerRoles(channel: WorkerRoleChannel, args: readonly unknown[]) {
    const caller = getDeviceLinkInvokeContext();
    if (!caller || caller.sharedTask || !caller.controllerDeviceId || isScopedPeer(caller.controllerDeviceId)) {
      denied('Same-account controller required');
    }
    if (caller.channel !== channel || !caller.assertWorkerPreferenceAccess) {
      denied('Worker preference link required');
    }
    const { authority } = controllerAuthority(caller.controllerDeviceId);
    const runtime = createWorkerRoleRuntime({
      ...authority,
      orca: () => ports.getOrca(),
      held: () => ports.held(),
    });
    let replyCheck: (() => boolean) | undefined;
    try {
      const result = await runtime.device(args, check => {
        replyCheck = check;
      });
      if (replyCheck && !replyCheck()) denied('Worker roles reply authorization changed');
      return result;
    } finally {
      runtime.retire();
    }
  }

  async function invokeDesktopCmd(raw: unknown, signal = new AbortController().signal) {
    const caller = getDeviceLinkInvokeContext();
    if (!caller || caller.sharedTask || !caller.controllerDeviceId || isScopedPeer(caller.controllerDeviceId)) {
      denied('Paired controller required');
    }
    const { check, admission } = controllerAuthority(caller.controllerDeviceId);
    const execute = createDeviceCommandExecutor({
      profileDir: ports.profileDir,
      admission: () => admission,
      captureController: deviceId => (deviceId === caller.controllerDeviceId ? check : null),
    });
    const active = currentDeviceOperation();
    const run = () => execute(raw, signal);
    return active ? run() : withDeviceOperation(check, run);
  }

  return {
    workerRolesGet: (args: readonly unknown[]) => invokeWorkerRoles(ORCA_WORKER_ROLES_GET, args),
    workerRolesApply: (args: readonly unknown[]) => invokeWorkerRoles(ORCA_WORKER_ROLES_APPLY, args),
    desktopCmdRun: invokeDesktopCmd,
  };
}
