import { enforceReviewCreateOptions } from '../../../desktop/src/main/reviewer/reviewSessionPolicy.js';
import path from 'node:path';
import fs from 'node:fs';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { resolveBusinessSessionId } from '../../../desktop/src/main/sessionIds.js';
import type { CreateSessionOptions, Maker, Session } from '@cindy/maker-core';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { buildDialogueWorkspaceDir, ensureDialogueWorkspaceDir } from '../../../desktop/src/main/localDb/dialogueWorkspace.js';
import type { LocalRouteAdmissionOpts } from '../../../desktop/src/main/maker-ipc/localRouteAdmission.ts';
import { readHostCreateSessionOpts } from '../create-session-request.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { parseTypedError } from '../typed-error.mjs';
import { isDeviceAgentTask, type HostTaskExecutionFacts } from './send-preflight.js';
import { storedSessionOptions } from './input-queue.mjs';
import type { HostTaskCreateGuard } from './taskCreateCore.js';
import { assertCreateRemoteTargetSupported, remoteTargetKindOf, throwRemoteTargetUnavailable } from './remoteTargetCore.js';

const log = createLogger('host-session-create');

const sameDir = (a?: string | null, b?: string | null) => (a ? path.resolve(a) : '') === (b ? path.resolve(b) : '');

export interface StoredTaskRow {
  status: string;
  workingDir: string | null;
  agentKind: string;
  model: string | null;
  effort: string | null;
  permissionMode: string | null;
  providerId: string | null;
  fastMode: boolean | 'ultrafast' | null;
  planModeEnabled: boolean | null;
  sdkSessionId: string | null;
  extraDirs?: string[];
  writableDirs?: string[];
  source?: string | null;
  remoteHostId?: string | null;
  agentDeviceId?: string | null;
  workspaceKind?: string | null;
  orcaRole?: string | null;
  parentSessionId?: string | null;
  orcaRemoteLead?: string | null;
}

export interface HostRuntimeSessionCreatePorts {
  serverDeps: { createSession(input: Record<string, unknown>, guard?: HostTaskCreateGuard): Promise<{ id: string; workingDir?: string | null }> };
  getAgentGraph(): {
    maker: Pick<Maker, 'createSession'> & Partial<Pick<Maker, 'closeSessionIfCurrent'>> & { listAvailableAgents?: Maker['listAvailableAgents'] };
    hasEngine?(kind: 'claude-code' | 'codex' | 'pi' | 'acp'): boolean;
  } | null;
  isPiSelectionInvalid(): boolean;
  assertProviderExecutionSupported(id: string, providerId?: string | null, nativeId?: string | null, agentDeviceId?: string | null): void;
  admitLocalRoute(opts: LocalRouteAdmissionOpts): Promise<void>;
  prepareDeviceAgentAccess?(agentDeviceId: string): Promise<() => void>;
  isDirectoryUnclaimed?(id: string, path: string): Promise<boolean>;
  readStoredSession(id: string): Promise<StoredTaskRow | null>;
}

export function throwHostEngineUnavailable(piSelectionInvalid: boolean): never {
  if (piSelectionInvalid) {
    throwIpcError('PRECONDITION_FAILED', 'pi_selection_invalid: Could not create the task.');
  }
  throwIpcError('PRECONDITION_FAILED', 'binary_not_ready: No Agent engine is available on this computer. Install an engine and restart Cindy.');
}

export function assertHostSshTaskUnsupported(input: unknown): void {
  if (input && typeof input === 'object' && 'remoteHostId' in input && input.remoteHostId) {
    throwRemoteTargetUnavailable('ssh', 'Remote SSH tasks are not yet supported in Host client mode');
  }
}

const privateReviewerStart = Symbol('privateReviewerStart');
type ReviewerStartGrant = { childId: string; parentId: string; consumed: boolean };

export function consumeHostReviewerStart(id: string, opts: CreateSessionOptions & { [privateReviewerStart]?: ReviewerStartGrant },
  row: (HostTaskExecutionFacts & { status: string; parentSessionId: string | null }) | null | undefined): boolean {
  const grant = opts[privateReviewerStart];
  if (!grant && !opts.reviewMode) return false;
  if (!grant || grant.consumed || opts.reviewMode !== true || grant.childId !== id || !grant.parentId ||
      grant.parentId !== opts.parentSessionId || row?.parentSessionId !== grant.parentId || row.source !== 'review' ||
      row.status !== 'active' || row.botId || row.remoteHostId || row.agentDeviceId || row.orcaRole || row.orcaRemoteLead ||
      opts.remoteHostId || opts.agentDeviceId || opts.botRuntimeProfile || ('orcaRole' in opts && opts.orcaRole))
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Reviewer startup requires its private local creation');
  grant.consumed = true;
  return true;
}

type RowState = 'absent' | 'existing' | 'inserted' | 'unknown';
type CreateSignal = { assertCurrent(): void; assertReply?(): void; assertCleanup?(): void; signal?: AbortSignal };

export class HostSessionCreationFailure extends Error {
  constructor(readonly sessionId: string, readonly row: RowState, cause: unknown) {
    super('Host session creation failed', { cause });
  }
}

export async function queryHostSessionUnderLock(ports: HostRuntimeSessionCreatePorts, id: string, guard: CreateSignal) {
  guard.assertCurrent();
  const row = await ports.readStoredSession(id);
  guard.assertCurrent();
  return row;
}

export async function createHostSessionUnderLock(ports: HostRuntimeSessionCreatePorts, input: Record<string, unknown>,
  id: string, guard: CreateSignal, review?: { parentId: string; readPaths: readonly string[] }) {
  let rowState: RowState = 'unknown';
  let createdDirectory: { path: string; identity: fs.BigIntStats } | undefined;
  try {
    const assertCurrent = guard.assertCurrent;
    assertCurrent();
    assertHostSshTaskUnsupported(input);
    const graph = ports.getAgentGraph();
    if (!graph) throwIpcError('PRECONDITION_FAILED', 'Agent runtime is not ready');
    const hasAnyEngine = typeof graph.hasEngine === 'function'
      ? (graph.maker.listAvailableAgents?.().length ?? 0) > 0 || graph.hasEngine('acp')
      : (graph.maker.listAvailableAgents?.().length ?? 1) > 0;
    const wantsRemoteAgent = remoteTargetKindOf(input) !== null;
    if (!hasAnyEngine && !wantsRemoteAgent) throwHostEngineUnavailable(ports.isPiSelectionInvalid());
    const stored = await queryHostSessionUnderLock(ports, id, guard);
    rowState = stored ? 'existing' : 'absent';
    if (review && stored) {
      if (stored.status !== 'active' || stored.source !== 'review' || stored.parentSessionId !== review.parentId ||
          stored.remoteHostId || stored.agentDeviceId || stored.orcaRole || stored.orcaRemoteLead)
        throwIpcError('PRECONDITION_FAILED', 'Reviewer ID already in use');
      return { row: rowState, runtime: undefined, createdRuntime: undefined, result: { sessionId: id } };
    }
    if (stored?.orcaRemoteLead) throwIpcError('PRECONDITION_FAILED', 'This Worker must be opened from its Lead');
    if (stored && (stored.status !== 'active' || stored.remoteHostId ||
        (stored.agentDeviceId && !isDeviceAgentTask({ ...stored, source: stored.source ?? 'desktop' })) ||
        (stored.source && stored.source !== 'desktop'))) {
      throwIpcError('PRECONDITION_FAILED', 'This task id already belongs to a different task');
    }
    let allocateAt: number | undefined;
    const opts = readHostCreateSessionOpts({ ...input, id }, (sid, now) => {
      if (stored?.workingDir) return stored.workingDir;
      allocateAt = typeof input.intentStartedAt === 'number' && Number.isFinite(new Date(input.intentStartedAt).getTime())
        ? input.intentStartedAt : now;
      return buildDialogueWorkspaceDir(sid, allocateAt);
    });
    if (review) {
      enforceReviewCreateOptions(opts);
      opts.reviewReadPaths = [...review.readPaths];
      opts.parentSessionId = review.parentId;
      opts.deferRuntimeStart = false;
      opts.writableDirs = [];
    }
    if (stored && opts.agentDeviceId === undefined && stored.agentDeviceId) opts.agentDeviceId = stored.agentDeviceId;
    assertCreateRemoteTargetSupported(opts);
    const agentDeviceId = opts.agentDeviceId || null;
    let assertAgentAccess: (() => void) | undefined;
    if (agentDeviceId) {
      ports.assertProviderExecutionSupported(id, opts.providerId, stored?.sdkSessionId, agentDeviceId);
      if (review || !ports.prepareDeviceAgentAccess)
        throwRemoteTargetUnavailable(remoteTargetKindOf(opts)!, 'This execution route is not assembled in the Host yet');
      assertAgentAccess = await ports.prepareDeviceAgentAccess(agentDeviceId);
      assertCurrent();
    }
    if (opts.orcaRole)
      throw new Error('[NOT_SUPPORTED] This execution route is not assembled in the Host yet');
    if (stored && (!sameDir(stored.workingDir, opts.workingDir) || stored.orcaRole || stored.parentSessionId ||
        (stored.agentDeviceId || null) !== agentDeviceId ||
        (stored.workspaceKind && opts.workspaceKind && stored.workspaceKind !== opts.workspaceKind) ||
        (stored.agentKind === 'cc' ? 'claude-code' : stored.agentKind) !== opts.agentKind))
      throwIpcError('PRECONDITION_FAILED', 'This task id already belongs to a different task');
    if (!agentDeviceId) ports.assertProviderExecutionSupported(id, stored ? stored.providerId : opts.providerId, stored?.sdkSessionId);
    const startOpts = stored ? {
      ...opts, ...storedSessionOptions(stored), extraDirs: stored.extraDirs, writableDirs: stored.writableDirs, id,
      workspaceKind: stored.workspaceKind === 'dialogue' ? 'dialogue' as const : opts.workspaceKind ?? 'project' as const,
    } : opts;
    if (assertAgentAccess) assertAgentAccess();
    else {
      await ports.admitLocalRoute(startOpts);
      assertCurrent();
      ports.assertProviderExecutionSupported(id, startOpts.providerId, stored?.sdkSessionId);
    }
    if (allocateAt !== undefined) {
      ensureDialogueWorkspaceDir(id, allocateAt, (path, identity) => { createdDirectory = { path, identity }; });
    }
    const row = stored ? { id } : await ports.serverDeps.createSession({
      id, title: opts.title, agentKind: opts.agentKind, workingDir: opts.workingDir, workspaceKind: opts.workspaceKind,
      model: opts.model, permissionMode: opts.permissionMode, effort: opts.effort, providerId: opts.providerId,
      fastMode: opts.fastMode, planModeEnabled: opts.planMode, extraDirs: opts.extraDirs, writableDirs: opts.writableDirs,
      ...(agentDeviceId ? { agentDeviceId } : {}),
    }, {
      assertCurrent, expectedWorkspaceKind: input.intentStartedAt !== undefined ? opts.workspaceKind : undefined,
      beforeInsert() { assertCurrent(); rowState = 'unknown'; },
      didInsert() { rowState = 'inserted'; },
    });

    if (!stored && opts.deferRuntimeStart === true && opts.workspaceKind === 'dialogue' &&
        !opts.resumeSessionId && opts.agentKind !== 'acp') {
      (guard.assertReply ?? assertCurrent)();
      return { row: rowState, runtime: undefined, createdRuntime: undefined, agentGraph: undefined, result: { sessionId: id, agentKind: opts.agentKind,
        workDir: opts.workingDir, session: { ...row, turnElapsedMs: null, imAttached: false } } };
    }
    assertCurrent();
    const agentGraph = ports.getAgentGraph();
    if (!agentGraph) throwIpcError('OWNER_CHANGED', 'Host account changed');
    let createdRuntime: Session | undefined;
    const launch = review ? { ...startOpts, [privateReviewerStart]: { childId: id, parentId: review.parentId, consumed: false } } : startOpts;
    const runtime = await agentGraph.maker.createSession(launch, guard.signal, { assertStartCurrent: assertCurrent,
      onCreated(session) { createdRuntime = session; } });
    try { (guard.assertReply ?? assertCurrent)(); }
    catch (cause) {
      if (createdRuntime === runtime) await agentGraph.maker.closeSessionIfCurrent?.(runtime, 'runtime-refresh', { onlyIfIdle: true });
      throw cause;
    }
    return { row: rowState as RowState, runtime, createdRuntime, agentGraph, result: { sessionId: runtime.id, agentKind: runtime.agentKind,
      workDir: runtime.workDir, capabilities: runtime.capabilities, usedProjectContext: false } };
  } catch (cause) {
    if (createdDirectory && rowState === 'absent' && ports.isDirectoryUnclaimed) {
      const dir = createdDirectory;
      try {
        const check = guard.assertCleanup ?? guard.assertCurrent;
        check();
        const unclaimed = await ports.isDirectoryUnclaimed(id, dir.path);
        check();
        const current = fs.lstatSync(dir.path, { bigint: true });
        if (unclaimed && current.dev === dir.identity.dev && current.ino === dir.identity.ino && current.ino !== 0n) fs.rmdirSync(dir.path);
      } catch (cleanupError) {
        if ((cleanupError as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw new HostSessionCreationFailure(id, rowState, cause);
        }
      }
    }
    throw new HostSessionCreationFailure(id, rowState, cause);
  }
}

export interface HostRuntimeSessionCreateOutcome {
  created: boolean;
  closeCreatedRuntime?: () => Promise<void>;
}

export async function createHostRuntimeSession(ports: HostRuntimeSessionCreatePorts, input: unknown,
  guard?: CreateSignal, locked = false, onOutcome?: (outcome: HostRuntimeSessionCreateOutcome) => void) {
  assertHostSshTaskUnsupported(input);
  const raw = input as Record<string, unknown>;
  const id = resolveBusinessSessionId(raw?.id);
  const scope = activeOwnerScopeKey();
  const admission: CreateSignal = guard ?? { assertCurrent() {
    if (activeOwnerScopeKey() !== scope || isAppSessionBoundaryPending()) throwIpcError('OWNER_CHANGED', 'Host account changed');
  } };
  const create = () => createHostSessionUnderLock(ports, raw, id, admission);
  try {
    const outcome = await (locked ? create() : withSendToSessionLock(id, create, undefined, admission.signal));
    const { createdRuntime, agentGraph } = outcome;
    onOutcome?.({
      created: outcome.row === 'inserted',
      ...(createdRuntime && agentGraph ? {
        closeCreatedRuntime: async () => {
          if (ports.getAgentGraph()?.maker !== agentGraph.maker) return;
          await agentGraph.maker.closeSessionIfCurrent?.(createdRuntime, 'runtime-refresh', { onlyIfIdle: true });
        },
      } : {}),
    });
    return outcome.result;
  } catch (error) {
    const cause = error instanceof HostSessionCreationFailure ? error.cause : error;
    log.warn('session creation failed', {
      sessionId: id, target: remoteTargetKindOf(raw) ?? 'local',
      row: error instanceof HostSessionCreationFailure ? error.row : 'unknown',
      code: parseTypedError(cause)?.code ?? 'UNKNOWN',
    });
    throw cause;
  }
}
