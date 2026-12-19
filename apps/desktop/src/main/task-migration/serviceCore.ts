import { createWaitingDeviceMoves, currentDeviceOperation, routeTaskCopy, withDeviceOperation } from '../commands/remoteTaskCommandsCore.js';
import { randomUUID } from 'node:crypto';
import type { DeviceLinkSettings } from '../device-link/settings-store';
import type { MediaRefCompensationScope } from '../cindy-media/refCompensationJournal';
import type { ShareImportDraftPrefs } from '../session-share/sessionShareImport';
import path from 'node:path';
import {
  TASK_MIGRATION_CHANNEL,
  TASK_MIGRATION_MAX_FILES,
  TASK_MIGRATION_MAX_TRANSCRIPTS,
  TASK_MIGRATION_ESTIMATE_TIMEOUT_MS,
  DeviceLinkError,
  parseTaskMigrationRequest,
  buildAttachmentOssRef,
  parsePeerAttachmentRef,
  isSharedTaskPeer,
  FILE_PEER_MAX_BYTES,
  type MigrationFile,
  type MigrationResources,
  type MigrationFileRef,
  type MigrationFiles,
  type TaskMigrationRequest,
  type TaskMigrationView,
  type TaskMoveBinding,
} from '@cindy/device-link';
import { fastModeFromStorage } from '@cindy/maker-shared';
import { getDbClient, tryGetDbClient } from '../localDb/client/current';
import { isDbTransportOutcomeUnknown } from '../localDb/client/DbTransport';
import { isOrcaReportStopSnapshotMarker } from '../localDb/agentInputQueueSnapshots';
import { dialogueWorkspaceDayKey } from '../localDb/dialogueWorkspace';
import { readDialogueWorkspaceSettings } from '../dialogue-workspace-settings';
import { collapseWorktreeDirForGrouping, sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import { withSessionRouteLocks } from '../localDb/sessionRouteLock';
import { getActiveTeamByLead } from '../localDb/orcaTeamStore';
import { getDeviceLinkInvokeContext, runOutsideDeviceLinkInvokeContext } from '../device-link/invoke-context';
import { withCrossProcessLock } from '../device-link/crossProcessLock';
import { withAgentNetMediaTarget } from '../device-link/agentNetMediaRouting';
import { createLogger } from '../logger';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile';
import type { XdtshareAgentKind, XdtshareFidelity } from '../session-share/xdtshareFormat.pure';
import type { moveSessionProjectFromHost } from '../mcp-integrations/moveSession';
import { physicalWorktreeKey, withWorktreeResourceLocks } from '../worktree/resourceLock';
import { GitExecError } from '../worktree/gitExec';
import { pickEnabledFallbackModel, resolveLenientRoute } from '../maker-host/model-route-guard';
import { acpHarnessKeyFromProviderId, acpProviderIdForHarness } from '@cindy/maker-core';
import { getPluginHarnessRegistry } from '../cindy-brain/pluginHarnesses';
import { advanceHandoff, canCancelHandoff, type MigrationHandoff } from './handoff';
import {
  migrationScope,
  type MigrationRecord,
  type IncomingMigration,
  type IncomingMove,
} from './journal';
import { createMoveScope, isWaitingMoveRecord } from './moveScopeCore';
import {
  readTaskMoveBindings,
  type MovedBindingTarget,
  type RestoredBindings,
  type TaskMoveBindingsBundle,
} from './moveBindingsBundle';
import type { TaskMoveBindingBasis } from './moveBindingsBasisCore';
import {
  snapshotWorkspace,
  restoreWorkspace,
  estimateWorkspace,
  isExcludedFromWorkspace,
  managedWorktreeExclusions,
  MigrationPathError,
  type PortableWorkspace,
} from './workspace';
import {
  assertGitMove,
  deleteMoveBranch,
  findMoveRepository,
  restoreByCloning,
  restoreIntoRepository,
  estimateGitMove,
  snapshotGitMove,
} from './gitMove';
import { captureExistingProject, verifyActiveProject } from './existingProjectCore.js';
import {
  memoryBudget,
  memoryBudgetDetail,
  assertMemoryCapacity,
  assertDiskCapacity,
  MigrationSizeError,
} from './resources';
import { sendParts, receiveParts } from './transferParts';
import type { SkippedEntry } from './portableEntries';

const log = createLogger('task-migration');
const EXTERNAL_TRANSCRIPT_MIN_BYTES = 32 * 1024 * 1024;
const MAX_REPORTED_SKIPPED = 100;

export const migrationErrorCode = (error: unknown): string => {
  if ((error as NodeJS.ErrnoException)?.code === 'ENOSPC') return 'MIGRATION_NO_SPACE';
  if (error instanceof DeviceLinkError && error.code === 'DEVICE_OFFLINE') return 'DEVICE_OFFLINE';
  const message = error instanceof Error ? error.message : '';
  if (/\bDEVICE_LINK_DEVICE_OFFLINE\b/.test(message)) return 'DEVICE_LINK_DEVICE_OFFLINE';
  return /\bMIGRATION_[A-Z_]+\b/.exec(message)?.[0] ?? 'MIGRATION_FAILED';
};

type MoveProject = (
  sessionId: string,
  workingDir: string | null,
  assertAuthority: () => void,
) => ReturnType<typeof moveSessionProjectFromHost>;
export interface TaskMoveDivider {
  direction: 'out' | 'in';
  from: string;
  to: string;
  model?: { from: string; to: string };
}
export interface TaskMoveHost {
  onIdle(listener: (sessionId: string) => void): () => void;
  stopTurn(sessionId: string, moveId: string): Promise<void>;
  hasInputSince(sessionIds: string[], since: number): Promise<boolean>;
  continueTask(sessionId: string, clientId: string, message: string): Promise<void>;
  writeDivider(sessionId: string, clientId: string, divider: TaskMoveDivider): Promise<void>;
  bindings: {
    list(sessionIds: string[]): Promise<TaskMoveBinding[]>;
    pack(
      sessionIds: string[],
      moveId: string,
    ): Promise<{ bundle: TaskMoveBindingsBundle; basis: TaskMoveBindingBasis }>;
    restore(
      bundle: TaskMoveBindingsBundle,
      members: ReadonlyMap<string, MovedBindingTarget>,
    ): Promise<RestoredBindings>;
    settle(
      sessionIds: string[],
      restored: RestoredBindings | undefined,
      basis: TaskMoveBindingBasis | undefined,
    ): Promise<{ moved: TaskMoveBinding[]; paused: TaskMoveBinding[] }>;
    resumeGoals(sessionIds: string[]): Promise<void>;
  };
  patched(sessionId: string): void;
  closeRuntime(sessionId: string): Promise<void>;
  deviceName(deviceId: string): string | undefined;
  selfName(): string;
}

type MediaTransfer = ReturnType<typeof import('../device-link/mediaTransfer').createMediaTransfer>;

export interface TaskMigrationPorts {
  fs: typeof import('node:fs/promises');
  getPath(name: 'temp' | 'home'): string;
  upsertRecentWorkdir: typeof import('../localDb/ipc/recentWorkdirs').upsertRecentWorkdir;
  emitSessionCreated: typeof import('../localDb/ipc/sessionCreatedBroadcast').emitSessionCreated;
  getSelfDeviceId: typeof import('../device-link').getSelfDeviceId;
  remoteInvoke: typeof import('../device-link').remoteInvoke;
  readDeviceLinkSettings: () => Pick<DeviceLinkSettings, 'remoteControlEnabled' | 'revokedControllers'>;
  tryUploadPeerAttachment: typeof import('../device-link/filePeer').tryUploadPeerAttachment;
  uploadLocalFile: MediaTransfer['uploadLocalFile'];
  removeRemote: MediaTransfer['removeRemote'];
  readonly maxMediaBytes: number;
  materializeRemoteAttachment: typeof import('../device-link/remoteAttachment').materializeRemoteAttachment;
  parseRemoteAttachmentRef: typeof import('../device-link/remoteAttachment').parseRemoteAttachmentRef;
  captureMediaRefCompensationScope: () => MediaRefCompensationScope;
  exportSessionShare: typeof import('../session-share/sessionShareExport').exportSessionShare;
  commitShareImport: typeof import('../session-share/sessionShareImport').commitShareImport;
  inspectShareFile: typeof import('../session-share/sessionShareImport').inspectShareFile;
  cancelShareDraft: typeof import('../session-share/sessionShareImport').cancelShareDraft;
  getMakerIfReady: typeof import('../maker-host').getMakerIfReady;
  getProviderService: () => Pick<ReturnType<typeof import('../maker-host/createDesktopProviderService').getDesktopProviderService>, 'listProviders'>;
  createWorktree: typeof import('../worktree/WorktreeManager').createWorktree;
  getWorktreeForSession: typeof import('../worktree/WorktreeManager').getForSession;
  removeWorktreeForSession: typeof import('../worktree/WorktreeManager').removeWorktreeForSession;
}

export interface TaskMigrationAdmission {
  assertWritable(): void;
  assertDelivery(): void;
}

export function createTaskMigrationService(ports: TaskMigrationPorts) {
  const {
    fs, getPath,
    upsertRecentWorkdir, emitSessionCreated, getSelfDeviceId,
    remoteInvoke, readDeviceLinkSettings, tryUploadPeerAttachment,
    uploadLocalFile, removeRemote,
    materializeRemoteAttachment, parseRemoteAttachmentRef, captureMediaRefCompensationScope,
    exportSessionShare, commitShareImport, inspectShareFile,
    cancelShareDraft, getMakerIfReady, getProviderService,
    createWorktree, getWorktreeForSession, removeWorktreeForSession,
  } = ports;
  let moveProjectOnHost: MoveProject | undefined;
  let sourceBoundary: { isBusy(sessionId: string): boolean; drain(): Promise<void> } | undefined;
  interface RunningCopy {
    progress?: TaskMigrationView['progress'];
    committing?: boolean;
    cancelRequested?: boolean;
    abort: AbortController;
  }
  const running = new Map<string, RunningCopy>();

  function isRunning(sessionId: string) {
    for (const key of running.keys()) if (key.endsWith(`:${sessionId}`)) return true;
    return false;
  }

  let moveHost: TaskMoveHost | undefined;
  type WaitingMove = { recordId: string; sessionId: string; scope: Scope };
  const waitingMoves = createWaitingDeviceMoves<Scope>();
  const settling = new Set<string>();
  function setTaskMoveHost(host: TaskMoveHost): void {
    moveHost = host;
    host.onIdle((sessionId) => {
      const lead = waitingMoves.get(sessionId);
      if (lead) setImmediate(() => void settleWaitingMove(lead));
    });
  }
  const moveMembers = (record: MigrationHandoff) => [
    record.sessionId,
    ...(record.workers ?? []).map((worker) => worker.sessionId),
  ];
  function notifyMove(record: MigrationHandoff) {
    if (!record.move) return;
    for (const id of moveMembers(record)) moveHost?.patched(id);
  }
  function saveOutgoing(scope: Scope, record: MigrationHandoff & { kind: 'outgoing' }) {
    scope.save(record);
    notifyMove(record);
  }
  const logTargetFailure =
    (action: 'preflight' | 'receive', copyId: string | null) =>
    (error: unknown): never => {
      log.warn('task copy target step failed', {
        action,
        copyId,
        code: migrationErrorCode(error),
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });
      throw error;
    };
  function selfId(): string {
    const id = getSelfDeviceId();
    if (!id) throw new Error('MIGRATION_NOT_CONNECTED');
    return id;
  }
  function captureScope(checkRequest?: () => void, admission?: TaskMigrationAdmission) {
    const original = {
      journal: migrationScope(),
      db: getDbClient(),
      currentDb: () => tryGetDbClient(),
      caller: getDeviceLinkInvokeContext(),
      executor: moveHost,
      currentExecutor: () => moveHost,
      readSettings: () => readDeviceLinkSettings(),
      isSharedTaskPeer,
      checkRequest,
      checkOperation: currentDeviceOperation(),
    };
    const owner = createMoveScope(original);
    if (!admission) return { ...owner, assertDelivery: owner.assertCurrent };
    const writable = createMoveScope({
      ...original,
      checkOperation() {
        original.checkOperation?.();
        admission.assertWritable();
      },
    });
    return {
      ...writable,
      assertDelivery() {
        owner.assertCurrent();
        admission.assertDelivery();
      },
    };
  }
  type Scope = ReturnType<ReturnType<typeof captureScope>['forBackground']>;
  async function projects(scope: Scope): Promise<string[]> {
    const rows = await scope.db.query<{ path: string }>(
      'SELECT path FROM recent_workdirs ORDER BY last_used_at DESC LIMIT 100',
      [],
    );
    scope.assertCurrent();
    const available: string[] = [];
    for (const row of rows) {
      if (
        await fs.stat(row.path).then(
          (stat) => stat.isDirectory(),
          () => false,
        )
      )
        available.push(row.path);
    }
    scope.assertCurrent();
    return available;
  }
  async function invoke(
    device: string,
    request: TaskMigrationRequest,
    scope: Scope,
  ): Promise<TaskMigrationView> {
    scope.assertCurrent();
    let response: Awaited<ReturnType<typeof remoteInvoke>>;
    try {
      response = await remoteInvoke(device, TASK_MIGRATION_CHANNEL, [request], {
        preSend: scope.assertCurrent,
      });
    } catch (error) {
      if (error instanceof DeviceLinkError && error.code === 'INVOKE_TIMEOUT')
        throw new Error('MIGRATION_TIMEOUT');
      throw error;
    }
    scope.assertCurrent();
    if (!response.ok)
      throw new Error(
        response.error.code === 'CHANNEL_NOT_ALLOWED'
          ? 'MIGRATION_UNSUPPORTED'
          : migrationErrorCode(new Error(response.error.message)),
      );
    const result = response.result as TaskMigrationView;
    if (result?.supported !== true || result.deviceId !== device)
      throw new Error('MIGRATION_UNSUPPORTED');
    return result;
  }
  function view(scope: Scope, record: MigrationRecord | null): TaskMigrationView {
    const live = record ? running.get(`${scope.root}:${record.sessionId}`) : undefined;
    return {
      supported: true,
      deviceId: selfId(),
      ...(record
        ? {
            stage: record.stage,
            running: !!live,
            progress: live?.progress,
            ...(live?.cancelRequested
              ? { cancelling: true as const }
              : live && !live.committing && record.kind === 'outgoing'
                ? { cancellable: true as const }
                : {}),
            ...(record.kind === 'outgoing'
              ? {
                  targetDeviceId: record.targetDeviceId,
                  targetSessionId: record.targetSessionId,
                  ...(record.move
                    ? {
                        moving: true as const,
                        ...(record.waitingForTurn ? { waitingForTurn: true as const } : {}),
                        ...(record.confirming ? { confirming: true as const } : {}),
                        ...(record.targetDeviceName
                          ? { targetDeviceName: record.targetDeviceName }
                          : {}),
                        ...(record.finalized || record.pausedBindings?.length
                          ? { pausedBindings: record.pausedBindings ?? [] }
                          : {}),
                        ...(record.movedBindings?.length
                          ? { movedBindings: record.movedBindings }
                          : {}),
                      }
                    : {}),
                  ...(record.error ? { error: record.error } : {}),
                  ...(record.error && record.errorPath ? { errorPath: record.errorPath } : {}),
                  ...(record.skipped ? { skipped: record.skipped } : {}),
                  ...(record.error &&
                  record.errorSize &&
                  Number.isSafeInteger(record.errorSize.needed) &&
                  Number.isSafeInteger(record.errorSize.limit)
                    ? { errorSize: record.errorSize }
                    : {}),
                }
              : {}),
            ...(record.kind === 'incoming' && record.move?.restored
              ? { restoredBindings: record.move.restored }
              : {}),
          }
        : {}),
    };
  }

  function canonicalAcpProviderId(providerId: string | null | undefined): string | null {
    const key = acpHarnessKeyFromProviderId(providerId);
    return key ? acpProviderIdForHarness(key) : null;
  }

  function listAvailableAcpProviders(): string[] {
    return [
      ...new Set(
        getPluginHarnessRegistry()
          .list()
          .filter((harness) => harness.availability.state !== 'unavailable')
          .map((harness) => acpProviderIdForHarness(harness.key)),
      ),
    ];
  }

  interface SourceSession {
    id: string;
    workingDir: string;
    projectDir: string | null;
    workspaceKind: string;
    remoteHostId: string | null;
    agentDeviceId: string | null;
    orcaRemoteLead: string | null;
    status: string;
    source: string;
    orcaRole: string | null;
    agentKind: XdtshareAgentKind;
    providerId: string | null;
    updatedAt: number;
  }
  async function assertSource(
    scope: Scope,
    sessionId: string,
    worker = false,
    allowRunning = false,
  ): Promise<SourceSession> {
    const row = await scope.db.queryOne<SourceSession>(
      'SELECT id, working_dir AS workingDir, project_dir AS projectDir, workspace_kind AS workspaceKind, remote_host_id AS remoteHostId, agent_device_id AS agentDeviceId, orca_remote_lead AS orcaRemoteLead, status, source, orca_role AS orcaRole, agent_kind AS agentKind, provider_id AS providerId, updated_at AS updatedAt FROM sessions WHERE id = ?',
      [sessionId],
    );
    scope.assertCurrent();
    if (
      !row ||
      !(row.status === 'active' || (worker && row.status === 'archived')) ||
      !row.workingDir ||
      row.remoteHostId ||
      row.orcaRemoteLead ||
      (worker ? row.orcaRole !== 'worker' : row.orcaRole === 'worker') ||
      !['desktop', 'shared', 'feishu'].includes(row.source)
    )
      throw new Error('MIGRATION_TASK_UNSUPPORTED');
    if (row.agentDeviceId) throw new Error('MIGRATION_REMOTE_AGENT_UNSUPPORTED');
    const queued = await scope.db.queryOne<{ payload: string }>(
      'SELECT payload FROM agent_input_queue_snapshots WHERE session_id = ?',
      [sessionId],
    );
    scope.assertCurrent();
    if (queued?.payload) {
      let messages: unknown;
      try {
        messages = JSON.parse(queued.payload);
      } catch {
        throw new Error('MIGRATION_TASK_QUEUED');
      }
      if (!Array.isArray(messages) || messages.some(item => !isOrcaReportStopSnapshotMarker(item)))
        throw new Error('MIGRATION_TASK_QUEUED');
    }
    const live = getMakerIfReady()?.getSession(sessionId);
    if (!sourceBoundary) throw new Error('MIGRATION_HOST_NOT_READY');
    if (!allowRunning && (live?.isTurnRunning() || sourceBoundary.isBusy(sessionId)))
      throw new Error('MIGRATION_TASK_RUNNING');
    return row;
  }
  function isMemberBusy(sessionId: string): boolean {
    return (
      !!getMakerIfReady()?.getSession(sessionId)?.isTurnRunning() ||
      !!sourceBoundary?.isBusy(sessionId)
    );
  }

  async function sourceGroup(
    scope: Scope,
    sessionId: string,
    allowRunning = false,
  ): Promise<SourceSession[]> {
    const lead = await assertSource(scope, sessionId, false, allowRunning);
    if (lead.orcaRole !== 'lead') return [lead];
    const team = await getActiveTeamByLead(sessionId);
    scope.assertCurrent();
    if (!team) throw new Error('MIGRATION_TEAM_CHANGED');
    const reservations = await scope.db.queryOne<{ n: number }>(
      'SELECT count(*) AS n FROM orca_worker_creation_reservations WHERE team_id = ? AND expires_at > ?',
      [team.id, Date.now()],
    );
    if (reservations?.n) throw new Error('MIGRATION_TASK_BUSY');
    const rows = await scope.db.query<{ sessionId: string }>(
      'SELECT session_id AS sessionId FROM orca_workers WHERE team_id = ? ORDER BY created_at ASC, id ASC',
      [team.id],
    );
    const members = [lead];
    for (const row of rows)
      members.push(await assertSource(scope, row.sessionId, true, allowRunning));
    scope.assertCurrent();
    return members;
  }

  interface WorkspaceBundle extends PortableWorkspace {
    additionalWorkspaces?: PortableWorkspace[];
    workers?: Array<{ sourceSessionId: string; sessionId: string; workspace: number; sourceWorkingDir?: string }>;
    transcripts?: Array<{ path: string; file: string; bytes: number }>;
    destination?: { kind: 'dialogue' } | { kind: 'project'; path: string[] };
    move?: {
      autoContinue: boolean;
      sourceDeviceName?: string;
      sourceWorkingDir: string;
      prefs: Record<string, MovedPrefs>;
      bindings?: TaskMoveBindingsBundle;
    };
  }
  interface MovedPrefs {
    agentKind: XdtshareAgentKind;
    model: string | null;
    effort: string | null;
    permissionMode: string | null;
    planMode: boolean;
    fastMode: boolean | 'ultrafast';
    providerId: string | null;
  }
  async function readMovedPrefs(
    scope: Scope,
    members: SourceSession[],
  ): Promise<Record<string, MovedPrefs>> {
    const prefs: Record<string, MovedPrefs> = {};
    for (const member of members) {
      const row = await scope.db.queryOne<{
        model: string | null;
        effort: string | null;
        permissionMode: string | null;
        planMode: number | null;
        fastMode: number | null;
        providerId: string | null;
      }>(
        'SELECT model, effort, permission_mode AS permissionMode, plan_mode_enabled AS planMode, fast_mode AS fastMode, provider_id AS providerId FROM sessions WHERE id = ?',
        [member.id],
      );
      scope.assertCurrent();
      if (!row) throw new Error('MIGRATION_TEAM_CHANGED');
      prefs[member.id] = {
        agentKind: member.agentKind,
        model: row.model || null,
        effort: row.effort || null,
        permissionMode: row.permissionMode || null,
        planMode: row.planMode === 1,
        fastMode: fastModeFromStorage(row.fastMode),
        providerId: row.providerId || null,
      };
    }
    return prefs;
  }
  function copyDestination(lead: SourceSession): NonNullable<WorkspaceBundle['destination']> {
    if (lead.workspaceKind === 'dialogue') return { kind: 'dialogue' };
    const directory = sessionProjectDirectory(lead) ?? lead.workingDir;
    const project = lead.projectDir != null ? directory : collapseWorktreeDirForGrouping(directory);
    const relative = path.relative(getPath('home'), project);
    const segments = relative ? relative.split(path.sep) : [];
    return {
      kind: 'project',
      path:
        segments.length && segments[0] !== '..' && !path.isAbsolute(relative)
          ? segments
          : [path.basename(project)],
    };
  }
  const folderName = (name: unknown): name is string =>
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 255 &&
    name !== '.' &&
    name !== '..' &&
    !/[\\/\0]/.test(name) &&
    (process.platform !== 'win32' || !/[<>:"|?*\x00-\x1f]|[. ]$/.test(name));
  interface Placement {
    parent: string;
    name: string;
    project?: true;
    prepare(): Promise<unknown>;
  }
  function placements(
    scope: Scope,
    request: { id: string; targetProject: string | null },
    destination: WorkspaceBundle['destination'],
  ): Placement[] {
    const managedName = `cindy-${request.id.slice(0, 8)}-${randomUUID()}`;
    if (request.targetProject)
      return [{ parent: request.targetProject, name: managedName, prepare: async () => {} }];
    if (destination?.kind === 'dialogue') {
      const { directory, isCustomized } = readDialogueWorkspaceSettings();
      const parent = path.join(directory, dialogueWorkspaceDayKey(Date.now()));
      return [
        {
          parent,
          name: request.id,
          prepare: () =>
            fs
              .mkdir(parent, { recursive: !isCustomized })
              .catch(async (error: NodeJS.ErrnoException) => {
                if (error.code !== 'EEXIST' || !(await fs.stat(parent)).isDirectory()) throw error;
              }),
        },
      ];
    }
    const managed = path.join(scope.root, 'projects');
    const fallback: Placement = {
      parent: managed,
      name: managedName,
      prepare: () => fs.mkdir(managed, { recursive: true, mode: 0o700 }),
    };
    if (destination?.kind !== 'project' || !Array.isArray(destination.path)) return [fallback];
    const segments = destination.path;
    return [
      ...[segments.length <= 32 ? segments : [], segments.slice(-1)]
        .filter((candidate) => candidate.length && candidate.every(folderName))
        .map((candidate): Placement => {
          const parent = path.join(getPath('home'), ...candidate.slice(0, -1));
          return {
            parent,
            name: candidate[candidate.length - 1],
            project: true,
            prepare: () => fs.mkdir(parent, { recursive: true }),
          };
        }),
      fallback,
    ];
  }
  async function createWorkingDir(places: Placement[], selected?: ReturnType<typeof captureExistingProject>): Promise<{ dir: string; place: Placement }> {
    let failure: unknown = new Error('MIGRATION_TARGET_UNKNOWN');
    for (const place of places) {
      try {
        await place.prepare();
        for (let n = 1; ; n++) {
          const dir = path.join(place.parent, n === 1 ? place.name : `${place.name} ${n}`);
          try {
            if (selected) selected.create(dir);
            else await fs.mkdir(dir);
            return { dir, place };
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          }
        }
      } catch (error) {
        failure = error;
      }
    }
    throw failure;
  }
  const workspaces = (workspace: WorkspaceBundle) => [
    workspace,
    ...(workspace.additionalWorkspaces ?? []),
  ];
  const workspaceDirectory = (root: string, index: number) =>
    index ? path.join(root, String(index)) : root;
  const transferFiles = (files: MigrationFiles) => [
    files.session,
    files.manifest,
    files.workspace,
    ...(files.repository ? [files.repository] : []),
    ...(files.additionalWorkspaces ?? []).flatMap((entry) => [
      entry.workspace,
      ...(entry.repository ? [entry.repository] : []),
    ]),
    ...(files.transcripts ?? []),
  ];

  async function prepare(scope: Scope, record: MigrationHandoff) {
    const members = await sourceGroup(scope, record.sessionId);
    const sourceRevision = JSON.stringify(members);
    const expected = [
      { sessionId: record.sessionId, workingDir: record.workingDir },
      ...(record.workers ?? []),
    ];
    if (
      members.length !== expected.length ||
      (record.workers !== undefined) !== (members[0].orcaRole === 'lead') ||
      members.some(
        (member, index) =>
          member.id !== expected[index].sessionId || member.workingDir !== expected[index].workingDir,
      )
    )
      throw new Error('MIGRATION_TEAM_CHANGED');
    const directory = path.join(scope.root, 'outgoing', record.id);
    await fs.rm(directory, { recursive: true, force: true });
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await withWorktreeResourceLocks(
      members.map((member) => member.workingDir),
      async () => {
        scope.assertCurrent();
        const sourceKeys = [
          ...new Set(
            await Promise.all(members.map((member) => physicalWorktreeKey(member.workingDir))),
          ),
        ];
        const excluded = await Promise.all(sourceKeys.map(managedWorktreeExclusions));
        for (const session of getMakerIfReady()?.listActiveSessions() ?? []) {
          if (!session.isTurnRunning() && !sourceBoundary!.isBusy(session.id)) continue;
          const row = await scope.db.queryOne<{
            workingDir: string | null;
            remoteHostId: string | null;
          }>(
            'SELECT working_dir AS workingDir, remote_host_id AS remoteHostId FROM sessions WHERE id = ?',
            [session.id],
          );
          if (row?.workingDir && !row.remoteHostId) {
            const key = await physicalWorktreeKey(row.workingDir);
            if (
              sourceKeys.some(
                (sourceKey, index) =>
                  key === sourceKey ||
                  (key.startsWith(sourceKey + path.sep) &&
                    !isExcludedFromWorkspace(sourceKey, key, excluded[index])) ||
                  sourceKey.startsWith(key + path.sep),
              )
            )
              throw new Error('MIGRATION_SHARED_DIRECTORY_BUSY');
          }
        }
        scope.assertCurrent();
        await sourceBoundary!.drain();
        scope.assertCurrent();
        if (members.some((member) => sourceBoundary!.isBusy(member.id)))
          throw new Error('MIGRATION_TASK_RUNNING');
        const caps = await invoke(record.targetDeviceId, { action: 'caps' }, scope);
        const external = caps.externalTranscripts === true;
        const changesOnly =
          !!record.move &&
          !record.wholeFolder &&
          caps.gitMove === true &&
          sourceKeys.length === 1 &&
          members[0].workspaceKind !== 'dialogue';
        const result = await exportSessionShare({
          sessionId: record.sessionId,
          targetPath: path.join(directory, 'session.cshare'),
          sizeLimitBytes: memoryBudget(),
          migration: true,
          ...(external
            ? {
                externalTranscripts: { dir: directory, minBytes: EXTERNAL_TRANSCRIPT_MIN_BYTES },
              }
            : {}),
        });
        scope.assertCurrent();
        if (result.status === 'oversize') {
          const { status: _status, ...sizes } = result;
          log.warn('task copy package exceeds the memory budget', {
            copyId: record.id,
            externalTranscripts: external,
            ...sizes,
            budget: memoryBudgetDetail(),
          });
          const movable = (result.transcriptFileBytes ?? [])
            .filter((bytes) => bytes >= EXTERNAL_TRANSCRIPT_MIN_BYTES)
            .reduce((sum, bytes) => sum + bytes, 0);
          if (!external && movable > 0 && result.totalBytes - movable <= result.limitBytes)
            throw new Error('MIGRATION_UNSUPPORTED');
          throw new MigrationSizeError('MIGRATION_NO_MEMORY', result.totalBytes, result.limitBytes);
        }
        const hasAcpMember = members.some((member) => member.agentKind === 'acp');
        const hasBuiltinMember = members.some((member) => member.agentKind !== 'acp');
        const expectedFidelity: XdtshareFidelity = !hasAcpMember
          ? 'full'
          : hasBuiltinMember
            ? 'partial'
            : 'db-only';
        if (
          result.status !== 'ok' ||
          result.fidelity !== expectedFidelity ||
          (result.missingTranscripts?.length ?? 0) > 0 ||
          result.mediaDropped
        )
          throw new Error('MIGRATION_INCOMPLETE_CONTEXT');
        if ((result.externalTranscripts?.length ?? 0) > TASK_MIGRATION_MAX_TRANSCRIPTS)
          throw new Error('MIGRATION_NO_MEMORY');
        const snapshots: PortableWorkspace[] = [];
        const skipped: SkippedEntry[] = [];
        for (const [index, dir] of sourceKeys.entries()) {
          const target = workspaceDirectory(directory, index);
          const { skipped: left, ...snapshot } =
            (changesOnly ? await snapshotGitMove(dir, target, record.id) : null) ??
            (await snapshotWorkspace(dir, target, record.id));
          snapshots.push(snapshot);
          for (const entry of left)
            skipped.push(index ? { ...entry, path: `${path.basename(dir)}/${entry.path}` } : entry);
        }
        if (skipped.length)
          log.warn('task copy leaves entries behind', {
            copyId: record.id,
            count: skipped.length,
          });
        record.skipped = skipped.length
          ? { total: skipped.length, entries: skipped.slice(0, MAX_REPORTED_SKIPPED) }
          : undefined;
        await sourceBoundary!.drain();
        if (JSON.stringify(await sourceGroup(scope, record.sessionId)) !== sourceRevision)
          throw new Error('MIGRATION_SOURCE_CHANGED');
        const packed =
          record.move && moveHost
            ? await moveHost.bindings.pack(
                members.map((member) => member.id),
                record.id,
              )
            : null;
        record.bindingBasis = packed?.basis;
        const workspace: WorkspaceBundle = {
          ...snapshots[0],
          destination: copyDestination(members[0]),
          ...(record.move
            ? {
                move: {
                  autoContinue: record.autoContinue !== false,
                  ...(moveHost ? { sourceDeviceName: moveHost.selfName() } : {}),
                  sourceWorkingDir: members[0].workingDir,
                  prefs: await readMovedPrefs(scope, members),
                  ...(packed ? { bindings: packed.bundle } : {}),
                },
              }
            : {}),
          ...(result.externalTranscripts?.length
            ? {
                transcripts: result.externalTranscripts.map(({ path: ref, file, bytes }) => ({
                  path: ref,
                  file,
                  bytes,
                })),
              }
            : {}),
          ...(record.workers
            ? {
                additionalWorkspaces: snapshots.slice(1),
                workers: await Promise.all(
                  record.workers.map(async (worker) => ({
                    sourceSessionId: worker.sessionId,
                    sessionId: worker.targetSessionId,
                    workspace: sourceKeys.indexOf(await physicalWorktreeKey(worker.workingDir)),
                    ...(record.move ? { sourceWorkingDir: worker.workingDir } : {}),
                  })),
                ),
              }
            : {}),
        };
        scope.assertCurrent();
        workspace.contextBytes =
          result.unpackedBytes ?? (await fs.stat(path.join(directory, 'session.cshare'))).size;
        atomicWriteFileSync(path.join(directory, 'workspace.json'), JSON.stringify(workspace));
        await preflight(scope, record, workspace, directory);
      },
    );
  }

  async function sendFile(
    scope: Scope,
    device: string,
    file: string,
    artifacts = path.dirname(file),
    onProgress?: (bytes: number) => void,
    signal?: AbortSignal,
  ): Promise<MigrationFile> {
    const space = await fs.statfs(path.dirname(file));
    const partBytes = Math.floor(
      Math.min(FILE_PEER_MAX_BYTES, ports.maxMediaBytes, (space.bavail * space.bsize) / 4),
    );
    let completed = 0;
    return sendParts(
      file,
      partBytes,
      async (part) => {
        const result = await sendPart(
          scope,
          device,
          part,
          artifacts,
          (bytes) => onProgress?.(completed + bytes),
          signal,
        );
        completed += result.size;
        onProgress?.(completed);
        return result;
      },
      signal,
    );
  }
  async function sendPart(
    scope: Scope,
    device: string,
    file: string,
    artifacts: string,
    onProgress?: (bytes: number) => void,
    signal?: AbortSignal,
  ): Promise<MigrationFileRef> {
    scope.assertCurrent();
    const peer = await tryUploadPeerAttachment(
      device,
      file,
      'application/octet-stream',
      (deviceId, channel, args) =>
        remoteInvoke(deviceId, channel, args, { preSend: scope.assertCurrent }),
      onProgress,
      signal,
    );
    scope.assertCurrent();
    if (peer) {
      const result = parsePeerAttachmentRef(peer);
      if (!result) throw new Error('MIGRATION_TRANSFER_FAILED');
      return { ref: peer, size: result.size, sha256: result.sha256 };
    }
    onProgress?.(0);
    const result = await withAgentNetMediaTarget(device, async () => uploadLocalFile(file, {
      maxBytes: (await fs.stat(file)).size,
      onProgress,
      signal,
      assertCurrent: scope.assertCurrent,
    }));
    const keysFile = path.join(artifacts, 'transfer-keys.json');
    const keys = JSON.parse(readAtomicFileSync(keysFile) ?? '[]') as string[];
    atomicWriteFileSync(keysFile, JSON.stringify([...keys, result.key]));
    scope.assertCurrent();
    return {
      ref: buildAttachmentOssRef({ ossKey: result.key, size: result.size, sha256: result.sha256 }),
      size: result.size,
      sha256: result.sha256,
    };
  }
  async function preflight(
    scope: Scope,
    record: MigrationHandoff,
    workspace: WorkspaceBundle,
    directory: string,
  ) {
    const statSize = async (name: string) => (await fs.stat(path.join(directory, name))).size;
    const sizes = await Promise.all(
      [
        'session.cshare',
        'workspace.json',
        ...workspaces(workspace).flatMap((entry, index) => [
          path.join(index ? String(index) : '', entry.archive.file),
          ...(entry.git ? [path.join(index ? String(index) : '', 'repository.bundle')] : []),
        ]),
      ].map(statSize),
    );
    const transcriptSizes = await Promise.all(
      (workspace.transcripts ?? []).map((transcript) => statSize(transcript.file)),
    );
    const transcriptBytes = transcriptSizes.reduce((a, b) => a + b, 0);
    const resources: MigrationResources = {
      ...(transcriptSizes.length ? { transcriptBytes } : {}),
      transferBytes: sizes.reduce((a, b) => a + b, 0) + transcriptBytes,
      unpackedBytes: workspaces(workspace).reduce((sum, entry) => sum + entry.unpackedBytes, 0),
      contextBytes: Math.max(workspace.contextBytes ?? sizes[0], sizes[0]),
      manifestBytes: sizes[1],
      repositoryBytes: (
        await Promise.all(
          workspaces(workspace).map(async (entry, index) =>
            entry.git
              ? (await fs.stat(path.join(workspaceDirectory(directory, index), 'repository.bundle')))
                  .size
              : 0,
          ),
        )
      ).reduce((a, b) => a + b, 0),
      entries: workspaces(workspace).reduce(
        (sum, entry) => sum + Object.keys(entry.archive.files ?? {}).length,
        0,
      ),
    };
    await invoke(
      record.targetDeviceId,
      { action: 'preflight', targetProject: record.targetProject, resources },
      scope,
    );
    return resources;
  }
  async function checkTargetResources(
    scope: Scope,
    targetProject: string | null,
    destination: string | null,
    resources: MigrationResources,
  ) {
    if (targetProject && !(await projects(scope)).includes(targetProject))
      throw new Error('MIGRATION_TARGET_UNKNOWN');
    assertMemoryCapacity(resources.contextBytes + resources.manifestBytes);
    await fs.mkdir(scope.root, { recursive: true });
    await assertDiskCapacity([
      { path: scope.root, bytes: resources.transferBytes * 2 + resources.contextBytes * 2 },
      ...(destination
        ? [
            {
              path: destination,
              bytes:
                resources.unpackedBytes + resources.repositoryBytes * 3 + resources.entries * 4096,
            },
          ]
        : []),
      {
        path: getPath('temp'),
        bytes: Math.min(resources.transferBytes, FILE_PEER_MAX_BYTES) * 2,
      },
      ...(resources.transcriptBytes
        ? [{ path: getPath('home'), bytes: resources.transcriptBytes }]
        : []),
    ]);
    scope.assertCurrent();
  }
  async function transfer(scope: Scope, record: MigrationHandoff) {
    const live = running.get(`${scope.root}:${record.sessionId}`)!;
    live.committing = true;
    const existing = await invoke(
      record.targetDeviceId,
      { action: 'receipt', id: record.id, sourceSessionId: record.sessionId },
      scope,
    );
    if (existing.stage === 'active') {
      if (existing.restoredBindings) record.restoredBindings = existing.restoredBindings;
      return;
    }
    if (!existing.stage) live.committing = false;
    if (existing.stage === 'cancelled') throw new Error('MIGRATION_CANNOT_CANCEL');
    const directory = path.join(scope.root, 'outgoing', record.id);
    const workspace = JSON.parse(
      readAtomicFileSync(path.join(directory, 'workspace.json')) ?? 'null',
    ) as WorkspaceBundle;
    if (!workspace) throw new Error('MIGRATION_SNAPSHOT_MISSING');
    for (const [index] of workspaces(workspace).entries()) {
      const artifacts = workspaceDirectory(directory, index);
      for (const entry of await fs.readdir(artifacts, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^parts-[A-Za-z0-9]{6}$/.test(entry.name)) continue;
        scope.assertCurrent();
        await fs.rm(path.join(artifacts, entry.name), { recursive: true, force: true });
      }
    }
    scope.assertCurrent();
    const resources = await preflight(scope, record, workspace, directory);
    const startedAt = Date.now();
    let completed = 0;
    live.progress = {
      phase: 'sending',
      sentBytes: 0,
      totalBytes: resources.transferBytes,
      bytesPerSecond: 0,
    };
    const send = async (file: string, artifacts = path.dirname(file)) => {
      const result = await sendFile(
        scope,
        record.targetDeviceId,
        file,
        artifacts,
        (bytes) => {
          const sentBytes = Math.min(resources.transferBytes, completed + bytes);
          live.progress = {
            phase: 'sending',
            sentBytes,
            totalBytes: resources.transferBytes,
            bytesPerSecond: (sentBytes * 1000) / Math.max(1, Date.now() - startedAt),
          };
        },
        live.abort.signal,
      );
      completed += result.size;
      return result;
    };
    const files: MigrationFiles = {
      session: await send(path.join(directory, 'session.cshare')),
      workspace: await send(path.join(directory, workspace.archive.file)),
      manifest: await send(path.join(directory, 'workspace.json')),
      ...(workspace.git
        ? {
            repository: await send(path.join(directory, 'repository.bundle')),
          }
        : {}),
    };
    if (workspace.additionalWorkspaces?.length) {
      files.additionalWorkspaces = [];
      for (const [index, entry] of workspace.additionalWorkspaces.entries()) {
        const dir = workspaceDirectory(directory, index + 1);
        files.additionalWorkspaces.push({
          workspace: await send(path.join(dir, entry.archive.file), directory),
          ...(entry.git
            ? {
                repository: await send(path.join(dir, 'repository.bundle'), directory),
              }
            : {}),
        });
      }
    }
    if (workspace.transcripts?.length) {
      files.transcripts = [];
      for (const transcript of workspace.transcripts)
        files.transcripts.push(await send(path.join(directory, transcript.file)));
    }
    live.progress = { ...live.progress!, phase: 'finishing', bytesPerSecond: 0 };
    live.committing = true;
    const result = await invoke(
      record.targetDeviceId,
      {
        action: 'receive',
        id: record.id,
        sourceSessionId: record.sessionId,
        targetProject: record.targetProject,
        files,
      },
      scope,
    );
    if (result.stage !== 'active') throw new Error('MIGRATION_TARGET_NOT_READY');
    if (result.restoredBindings) record.restoredBindings = result.restoredBindings;
  }

  async function cleanupOutgoing(scope: Scope, record: MigrationHandoff) {
    const directory = path.join(scope.root, 'outgoing', record.id);
    const keys = JSON.parse(
      readAtomicFileSync(path.join(directory, 'transfer-keys.json')) ?? '[]',
    ) as string[];
    for (const key of keys) {
      scope.assertCurrent();
      await removeRemote(key);
    }
    scope.assertCurrent();
    await fs.rm(directory, { recursive: true, force: true });
  }

  function launch(scope: Scope, record: MigrationHandoff & { kind: 'outgoing' }) {
    const key = `${scope.root}:${record.sessionId}`;
    if (running.has(key)) return;
    const live: RunningCopy = {
      committing: record.stage !== 'preparing',
      abort: new AbortController(),
    };
    running.set(key, live);
    notifyMove(record);
    const copyScope: Scope = {
      ...scope,
      assertCurrent: () => {
        scope.assertCurrent();
        if (live.cancelRequested) throw new Error('MIGRATION_CANCELLED');
      },
    };
    void withCrossProcessLock(
      path.join(scope.root, `source-${record.sessionId}.lock`),
      { label: 'task-migration', waitMs: 0 },
      async (lock) => {
        if (!lock.held) return;
        copyScope.assertCurrent();
        const current = scope.read(record.sessionId);
        if (!current || current.kind !== 'outgoing' || current.id !== record.id) return;
        try {
          await advanceHandoff(current, {
            assertCurrent: copyScope.assertCurrent,
            save: async (next) => saveOutgoing(scope, { ...next, kind: 'outgoing' }),
            prepare: (r) => prepare(copyScope, r),
            import: async (r) => {
              try {
                await transfer(copyScope, r);
              } catch (error) {
                if (r.wholeFolder || migrationErrorCode(error) !== 'MIGRATION_REPOSITORY_UNAVAILABLE')
                  throw error;
                log.info('task move sends the whole folder', { moveId: r.id });
                live.committing = false;
                live.progress = undefined;
                await cleanupOutgoing(copyScope, r);
                Object.assign(r, { stage: 'preparing', wholeFolder: true });
                saveOutgoing(scope, { ...r, kind: 'outgoing' });
                await prepare(copyScope, r);
                Object.assign(r, { stage: 'transferring' });
                saveOutgoing(scope, { ...r, kind: 'outgoing' });
                await transfer(copyScope, r);
              }
            },
            cleanup: (r) => cleanupOutgoing(copyScope, r),
          });
          if (current.move) await finalizeMove(scope, current.id, current.sessionId);
        } catch (error) {
          if (!live.cancelRequested) throw error;
          scope.assertCurrent();
          const latest = scope.read(record.sessionId);
          if (latest?.kind !== 'outgoing' || latest.id !== record.id) return;
          await cleanupOutgoing(scope, latest);
          scope.assertCurrent();
          saveOutgoing(scope, {
            ...latest,
            stage: 'cancelled',
            error: undefined,
            errorPath: undefined,
            errorSize: undefined,
            waitingForTurn: undefined,
            confirming: undefined,
          });
        }
      },
    )
      .catch(async (error) => {
        log.warn('task copy failed', {
          copyId: record.id,
          code: migrationErrorCode(error),
          error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
          ...(error instanceof GitExecError
            ? { gitArgs: error.args.slice(0, 2).join(' '), stderr: error.stderr.slice(0, 2000) }
            : {}),
        });
        try {
          scope.assertCurrent();
          const latest = scope.read(record.sessionId);
          if (latest?.kind !== 'outgoing' || latest.id !== record.id) return;
          const failed = {
            ...latest,
            error: migrationErrorCode(error),
            errorPath:
              error instanceof MigrationPathError ? error.relPath.slice(0, 1024) : undefined,
            errorSize:
              error instanceof MigrationSizeError
                ? { needed: error.neededBytes, limit: error.limitBytes }
                : undefined,
          };
          if (!latest.move || latest.stage === 'complete') {
            scope.save(failed);
            return;
          }
          if (live.committing) {
            saveOutgoing(scope, { ...failed, confirming: true });
            return;
          }
          await cleanupOutgoing(scope, latest).catch(() => undefined);
          scope.assertCurrent();
          saveOutgoing(scope, { ...failed, stage: 'cancelled', waitingForTurn: undefined });
        } catch {
        }
      })
      .finally(() => {
        running.delete(key);
        notifyMove(record);
      });
  }

  async function finalizeMove(scope: Scope, id: string, sessionId: string): Promise<void> {
    const record = scope.read(sessionId);
    if (
      record?.kind !== 'outgoing' ||
      record.id !== id ||
      !record.move ||
      record.stage !== 'complete' ||
      record.finalized ||
      !moveHost
    )
      return;
    const host = moveHost;
    const members = moveMembers(record);
    const to = record.targetDeviceName ?? host.deviceName(record.targetDeviceId) ?? '';
    for (const member of members) {
      scope.assertCurrent();
      await withDeviceOperation(scope.assertCurrent, () => host.writeDivider(member, `task-move:${record.id}:out`, {
        direction: 'out',
        from: host.selfName(),
        to,
      }))
        .catch((error) => log.warn('task move divider failed', { moveId: record.id, error }));
    }
    scope.assertCurrent();
    let settled: { moved: TaskMoveBinding[]; paused: TaskMoveBinding[] } = { moved: [], paused: [] };
    try {
      settled = await withDeviceOperation(scope.assertCurrent, () => host.bindings.settle(members, record.restoredBindings, record.bindingBasis));
    } catch (error) {
      log.warn('task move could not settle bindings', { moveId: record.id, error });
    }
    for (const member of members) {
      scope.assertCurrent();
      await host
        .closeRuntime(member)
        .catch((error) => log.warn('task move could not close the runtime', { moveId: record.id, error }));
    }
    scope.assertCurrent();
    const latest = scope.read(sessionId);
    if (latest?.kind !== 'outgoing' || latest.id !== id) return;
    saveOutgoing(scope, {
      ...latest,
      finalized: true,
      ...(settled.paused.length ? { pausedBindings: settled.paused } : {}),
      ...(settled.moved.length ? { movedBindings: settled.moved } : {}),
    });
  }

  function watchWaitingMove(record: MigrationHandoff, scope: Scope) {
    return waitingMoves.watch(record, moveMembers(record), scope);
  }

  async function settleWaitingMove(pending: WaitingMove): Promise<void> {
    const { scope, sessionId: leadId } = pending;
    if (settling.has(leadId)) return;
    settling.add(leadId);
    try {
      if (!waitingMoves.resume(pending)) return;
      const record = scope.read(leadId);
      if (!isWaitingMoveRecord(record, pending.recordId)) {
        waitingMoves.release(leadId, pending);
        return;
      }
      const host = moveHost;
      if (running.has(`${scope.root}:${leadId}`) || !sourceBoundary || !host) return;
      const members = moveMembers(record);
      let keep: string | null = null;
      if (await host.hasInputSince(members, record.waitingForTurn)) keep = 'MIGRATION_KEPT_HERE';
      else if (members.some(isMemberBusy)) return;
      else {
        await sourceBoundary.drain();
        try {
          await sourceGroup(scope, leadId);
        } catch (error) {
          const code = migrationErrorCode(error);
          if (code === 'MIGRATION_TASK_RUNNING') return;
          keep = code === 'MIGRATION_TASK_QUEUED' ? 'MIGRATION_KEPT_HERE' : code;
        }
      }
      let next: (MigrationHandoff & { kind: 'outgoing' }) | undefined;
      await withSessionRouteLocks(members, () =>
        withCrossProcessLock(
          path.join(scope.root, `source-${leadId}.lock`),
          { label: 'task-copy', waitMs: 0 },
          async (lock) => {
            if (!lock.held) return;
            scope.assertCurrent();
            const latest = scope.read(leadId);
            if (
              latest?.kind !== 'outgoing' ||
              latest.id !== record.id ||
              !latest.waitingForTurn ||
              latest.stage !== 'preparing'
            )
              return;
            if (!keep && await host.hasInputSince(members, latest.waitingForTurn))
              keep = 'MIGRATION_KEPT_HERE';
            scope.assertCurrent();
            if (!keep && members.some(isMemberBusy)) return;
            if (keep) {
              saveOutgoing(scope, {
                ...latest,
                stage: 'cancelled',
                error: keep,
                waitingForTurn: undefined,
              });
              return;
            }
            next = { ...latest, waitingForTurn: undefined };
            scope.save(next);
          },
        ),
      );
      if (next) launch(scope, next);
      if (keep || next) waitingMoves.release(leadId, pending);
    } catch (error) {
      log.warn('task move could not settle its wait', { sessionId: leadId, code: migrationErrorCode(error) });
    } finally {
      settling.delete(leadId);
    }
  }

  async function receiveFile(scope: Scope, file: MigrationFile, destination: string) {
    await assertDiskCapacity([{ path: path.dirname(destination), bytes: file.size * 2 }]);
    return receiveParts(file, destination, (part, target) => receivePart(scope, part, target));
  }
  async function receivePart(scope: Scope, file: MigrationFileRef, destination: string) {
    const ref = parseRemoteAttachmentRef(file.ref);
    if (!ref || ref.size !== file.size || ref.sha256 !== file.sha256)
      throw new Error('MIGRATION_INVALID_FILE');
    scope.assertCurrent();
    await materializeRemoteAttachment(ref, destination, { size: file.size, sha256: file.sha256 });
    scope.assertCurrent();
  }
  type IncomingRequest = { id: string; sourceSessionId: string };

  function incomingRecord(scope: Scope, request: IncomingRequest, peer: string) {
    const record = scope.readIncoming(request.id);
    if (record && (record.sourceDeviceId !== peer || record.sourceSessionId !== request.sourceSessionId))
      throw new Error('MIGRATION_ID_CONFLICT');
    return record;
  }

  async function withIncomingLock<T>(scope: Scope, id: string, run: () => Promise<T>): Promise<T> {
    await fs.mkdir(scope.root, { recursive: true, mode: 0o700 });
    scope.assertCurrent();
    return withCrossProcessLock(path.join(scope.root, id + '.lock'),
      { label: 'task-migration', waitMs: 0 }, async (lock) => {
        if (!lock.held) throw new Error('MIGRATION_TARGET_BUSY');
        scope.assertCurrent();
        return run();
      });
  }

  async function committedImport(scope: Scope, id: string, record: IncomingMigration | null) {
    const existing = await scope.db.queryOne<{ workingDir: string }>(
      'SELECT working_dir AS workingDir FROM sessions WHERE id = ?', [id],
    );
    scope.assertCurrent();
    if (!existing) return null;
    if (!record || existing.workingDir !== record.workingDir) throw new Error('MIGRATION_ID_CONFLICT');
    for (const worker of record.workers ?? []) {
      const row = await scope.db.queryOne<{ workingDir: string }>(
        'SELECT working_dir AS workingDir FROM sessions WHERE id = ?', [worker.sessionId],
      );
      scope.assertCurrent();
      if (row?.workingDir !== worker.workingDir) throw new Error('MIGRATION_ID_CONFLICT');
    }
    return record;
  }

  function mayHavePendingImport(record: IncomingMigration | null): boolean {
    return !!record && (record.commitPending ?? !record.receiveFailed);
  }

  const importWriter = { pid: process.pid, nonce: randomUUID() };

  function importWriterStopped(writer: IncomingMigration['commitWriter']): boolean {
    if (!writer || !Number.isSafeInteger(writer.pid) || writer.pid <= 0 || typeof writer.nonce !== 'string') return false;
    if (writer.nonce === importWriter.nonce) return false;
    if (writer.pid === process.pid) return true;
    try {
      process.kill(writer.pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH';
    }
  }

  function settleStoppedImport(scope: Scope, record: IncomingMigration | null) {
    if (record?.selectedProject || record?.commitPending !== true || !importWriterStopped(record.commitWriter))
      return record;
    const settled: IncomingMigration = { ...record, commitPending: false, commitWriter: undefined };
    scope.assertCurrent();
    scope.save(settled);
    return settled;
  }

  async function cancelReceive(scope: Scope, request: IncomingRequest, peer: string) {
    return withIncomingLock(scope, request.id, async () => {
      let record = incomingRecord(scope, request, peer);
      if (record?.stage === 'active' || record?.stage === 'cancelled') {
        return view(scope, record);
      }
      record = settleStoppedImport(scope, record);
      const committed = await committedImport(scope, request.id, record);
      if (committed) return activate(scope, committed);
      if (mayHavePendingImport(record)) throw new Error('MIGRATION_CANNOT_CANCEL');
      for (const worker of record?.workers ?? []) {
        const existing = await scope.db.queryOne('SELECT id FROM sessions WHERE id = ?', [worker.sessionId]);
        if (existing) throw new Error('MIGRATION_CANNOT_CANCEL');
      }
      const cancelled: IncomingMigration = {
        kind: 'incoming', id: request.id, sessionId: request.id,
        sourceDeviceId: peer, sourceSessionId: request.sourceSessionId,
        stage: 'cancelled', workingDir: record?.workingDir ?? scope.root,
      };
      scope.assertCurrent();
      scope.save(cancelled);
      return view(scope, cancelled);
    });
  }

  async function receive(
    scope: Scope,
    request: Extract<TaskMigrationRequest, { action: 'receive' }>,
    peer: string,
  ) {
    return withIncomingLock(scope, request.id,
      async () => {
        let record = incomingRecord(scope, request, peer);
        if (record?.stage === 'cancelled') return view(scope, record);
        if (record?.selectedProject && record.selectedProject.project !== request.targetProject)
          throw new Error('MIGRATION_ID_CONFLICT');
        if (record?.stage === 'active') return view(scope, record);
        const directory = path.join(scope.root, 'incoming', request.id);
        await fs.rm(directory, { recursive: true, force: true });
        scope.assertCurrent();
        record = settleStoppedImport(scope, record);
        const committed = await committedImport(scope, request.id, record);
        if (committed) return activate(scope, committed);
        if (record?.commitPending === true) throw new Error('MIGRATION_CANNOT_CANCEL');
        const selected = request.targetProject
          ? captureExistingProject(scope, request.targetProject, record?.selectedProject)
          : undefined;
        if (selected) {
          const target = selfId();
          if (record?.selectedProject && record.selectedProject.targetDeviceId !== target)
            throw new Error('MIGRATION_ACCESS_REVOKED');
          selected.proof.targetDeviceId = target;
        }
        const knownProjects = await projects(scope);
        if (request.targetProject && !knownProjects.includes(request.targetProject))
          throw new Error('MIGRATION_TARGET_UNKNOWN');
        selected?.check();
        scope.assertCurrent();
        const previous = record;
        const placed = { worktree: null as { path: string; branch: string } | null };
        let importing = false;
        try {
          await fs.mkdir(directory, { recursive: true, mode: 0o700 });
          assertMemoryCapacity(request.files.manifest.size);
          await receiveFile(scope, request.files.manifest, path.join(directory, 'workspace.json'));
          selected?.check();
          const workspace = JSON.parse(
            await fs.readFile(path.join(directory, 'workspace.json'), 'utf8'),
          ) as WorkspaceBundle;
          if (
            !workspace ||
            (workspace.additionalWorkspaces !== undefined &&
              !Array.isArray(workspace.additionalWorkspaces)) ||
            (workspace.workers !== undefined && !Array.isArray(workspace.workers))
          )
            throw new Error('MIGRATION_INVALID_MANIFEST');
          const snapshots = workspaces(workspace);
          if (
            snapshots.some(
              (entry) =>
                !/^[a-f0-9-]+\.tar\.gz\.enc$/.test(entry?.archive?.file ?? '') ||
                !Number.isSafeInteger(entry.unpackedBytes) ||
                entry.unpackedBytes < 0,
            ) ||
            snapshots.length !== 1 + (request.files.additionalWorkspaces?.length ?? 0)
          )
            throw new Error('MIGRATION_INVALID_MANIFEST');
          const memberIds = new Set([request.id]);
          const sourceIds = new Set([request.sourceSessionId]);
          for (const worker of workspace.workers ?? []) {
            if (
              !worker ||
              !/^[a-f0-9-]{36}$/.test(worker.sessionId) ||
              !/^[a-zA-Z0-9_-]{1,128}$/.test(worker.sourceSessionId) ||
              memberIds.has(worker.sessionId) ||
              sourceIds.has(worker.sourceSessionId) ||
              !Number.isInteger(worker.workspace) ||
              worker.workspace < 0 ||
              worker.workspace >= snapshots.length ||
              (worker.sourceWorkingDir !== undefined && !validSourceWorkingDir(worker.sourceWorkingDir))
            )
              throw new Error('MIGRATION_INVALID_MANIFEST');
            memberIds.add(worker.sessionId);
            sourceIds.add(worker.sourceSessionId);
            if (await scope.db.queryOne('SELECT id FROM sessions WHERE id = ?', [worker.sessionId]))
              throw new Error('MIGRATION_ID_CONFLICT');
          }
          if (
            snapshots.some(
              (_entry, index) =>
                index > 0 && !workspace.workers?.some((worker) => worker.workspace === index),
            )
          )
            throw new Error('MIGRATION_INVALID_MANIFEST');
          const transcripts = workspace.transcripts ?? [];
          const transcriptFiles = request.files.transcripts ?? [];
          if (
            !Array.isArray(transcripts) ||
            transcripts.length !== transcriptFiles.length ||
            new Set(transcripts.map((transcript) => transcript?.path)).size !== transcripts.length ||
            transcripts.some(
              (transcript, index) =>
                !transcript ||
                typeof transcript.path !== 'string' ||
                !transcript.path ||
                transcript.path.length > 1024 ||
                transcript.bytes !== transcriptFiles[index].size,
            )
          )
            throw new Error('MIGRATION_INVALID_MANIFEST');
          const move = readMoveBundle(workspace.move, sourceIds);
          if (workspace.gitMove !== undefined) {
            assertGitMove(workspace);
            if (snapshots.length !== 1 || !move || !request.files.repository)
              throw new Error('MIGRATION_INVALID_MANIFEST');
          }
          const resources: MigrationResources = {
            ...(transcriptFiles.length
              ? { transcriptBytes: transcriptFiles.reduce((sum, file) => sum + file.size, 0) }
              : {}),
            transferBytes: transferFiles(request.files).reduce((sum, file) => sum + file.size, 0),
            unpackedBytes: snapshots.reduce((sum, entry) => sum + entry.unpackedBytes, 0),
            contextBytes: Math.max(
              workspace.contextBytes ?? request.files.session.size,
              request.files.session.size,
            ),
            manifestBytes: request.files.manifest.size,
            repositoryBytes: [request.files, ...(request.files.additionalWorkspaces ?? [])].reduce(
              (sum, entry) => sum + (entry.repository?.size ?? 0),
              0,
            ),
            entries: snapshots.reduce(
              (sum, entry) => sum + Object.keys(entry.archive.files ?? {}).length,
              0,
            ),
          };
          const repository = workspace.gitMove
            ? await findMoveRepository(
                request.targetProject
                  ? [request.targetProject]
                  : [
                      ...(workspace.destination?.kind === 'project' &&
                      Array.isArray(workspace.destination.path) &&
                      workspace.destination.path.every(folderName)
                        ? [path.join(getPath('home'), ...workspace.destination.path)]
                        : []),
                      ...knownProjects.map((dir) => collapseWorktreeDirForGrouping(dir)),
                    ],
                workspace.gitMove.url,
                scope.assertCurrent,
              )
            : null;
          if (repository && workspace.gitMove) {
            await checkTargetResources(scope, request.targetProject, repository.root, resources);
            const dir = workspaceDirectory(directory, 0);
            await fs.mkdir(dir, { recursive: true });
            await receiveFile(scope, request.files.workspace, path.join(dir, workspace.archive.file));
            await receiveFile(scope, request.files.repository!, path.join(dir, 'repository.bundle'));
            selected?.check();
            await discardUnusedWorktree(scope, request.id);
            selected?.check();
            scope.assertCurrent();
            await restoreIntoRepository(
              workspace,
              dir,
              repository,
              async (baseRepo, name, head) => {
                selected?.check();
                const created = await createWorktree(
                  { sessionId: request.id, baseRepo, name, sourceBranch: head },
                  { awaitFullCheckout: true, assertCurrent: selected?.check ?? scope.assertCurrent },
                );
                if (!created.ok) {
                  log.warn('task move could not create a worktree', {
                    moveId: request.id,
                    kind: created.error.kind,
                    error: created.error.message,
                  });
                  throw new Error('MIGRATION_WORKTREE_FAILED');
                }
                placed.worktree = { path: created.meta.path, branch: created.meta.branch };
                return placed.worktree;
              },
            );
            scope.assertCurrent();
          }
          const worktree = placed.worktree;
          if (worktree) selected?.trackWorktree(worktree.path);
          selected?.check();
          const places = placements(scope, request, workspace.destination);
          const own = previous
            ? places.find((place) => place.parent === path.dirname(previous.workingDir))
            : undefined;
          const reused =
            !worktree && own &&
            previous &&
            (await fs.readdir(previous.workingDir).then(
              (entries) => entries.length === 0,
              () => false,
            )) && (!selected || selected.reuse(previous.workingDir))
              ? { dir: previous.workingDir, place: own }
              : null;
          const { dir: workingDir, place } = worktree
            ? { dir: worktree.path, place: null }
            : (reused ?? (await createWorkingDir(places, selected)));
          selected?.check();
          scope.assertCurrent();
          const retainedWorkingDirs = previous
            ? [
                ...new Set([
                  ...(previous.retainedWorkingDirs ?? []),
                  previous.workingDir,
                  ...(previous.workers ?? []).map((worker) => worker.workingDir),
                ]),
              ].filter((dir) => dir !== workingDir)
            : [];
          record = {
            kind: 'incoming',
            id: request.id,
            sessionId: request.id,
            sourceDeviceId: peer,
            sourceSessionId: request.sourceSessionId,
            stage: 'receiving',
            commitPending: mayHavePendingImport(previous),
            workingDir,
            ...(selected && { selectedProject: selected.proof }),
            ...(place?.project ? { newProject: true } : {}),
            ...(retainedWorkingDirs.length ? { retainedWorkingDirs } : {}),
            ...(move
              ? {
                  move: {
                    autoContinue: move.autoContinue,
                    ...(move.sourceDeviceName ? { sourceDeviceName: move.sourceDeviceName } : {}),
                    sourceWorkingDir: move.sourceWorkingDir,
                    ...(move.bindings ? { bindings: move.bindings } : {}),
                    ...(workspace.gitMove
                      ? { changesOnly: changesOnlyNote(workspace, worktree, repository) }
                      : {}),
                  },
                }
              : {}),
          };
          scope.save(record);
          if (!worktree)
            await checkTargetResources(
              scope,
              request.targetProject,
              path.dirname(workingDir),
              resources,
            );
          const targetDirs = [workingDir];
          const workerParent = request.targetProject ?? path.join(scope.root, 'projects');
          if (!selected && snapshots.length > 1) await fs.mkdir(workerParent, { recursive: true, mode: 0o700 });
          for (let index = 1; index < snapshots.length; index++) {
            const dir = path.join(workerParent, `cindy-${request.id.slice(0, 8)}-${randomUUID()}`);
            record = {
              ...record,
              retainedWorkingDirs: [...(record.retainedWorkingDirs ?? []), dir],
            };
            scope.save(record);
            if (selected) selected.create(dir);
            else await fs.mkdir(dir);
            targetDirs.push(dir);
          }
          record = {
            ...record,
            retainedWorkingDirs: record.retainedWorkingDirs?.filter(
              (dir) => !targetDirs.includes(dir),
            ),
            workers: workspace.workers?.map((worker) => ({
              sourceSessionId: worker.sourceSessionId,
              sessionId: worker.sessionId,
              workingDir: targetDirs[worker.workspace],
              ...(worker.sourceWorkingDir ? { sourceWorkingDir: worker.sourceWorkingDir } : {}),
            })),
          };
          scope.save(record);
          for (const [index, entry] of snapshots.entries()) {
            const dir = workspaceDirectory(directory, index);
            await fs.mkdir(dir, { recursive: true });
            if (worktree) continue;
            const files = index ? request.files.additionalWorkspaces![index - 1] : request.files;
            await receiveFile(scope, files.workspace, path.join(dir, entry.archive.file));
            if (entry.git) {
              if (!files.repository) throw new Error('MIGRATION_INVALID_MANIFEST');
              await receiveFile(scope, files.repository, path.join(dir, 'repository.bundle'));
            }
            const restore = (target: string) => workspace.gitMove
              ? restoreByCloning(entry, dir, target, selected ? { projectDirectory: targetDirs[index] } : undefined)
              : restoreWorkspace(entry, dir, target);
            if (selected) await selected.restore(targetDirs[index], restore);
            else await restore(targetDirs[index]);
          }
          await receiveFile(scope, request.files.session, path.join(directory, 'session.cshare'));
          const externalTranscripts = new Map<string, string>();
          for (const [index, transcript] of transcripts.entries()) {
            const file = path.join(directory, `transcript-${index}.jsonl`);
            await receiveFile(scope, transcriptFiles[index], file);
            externalTranscripts.set(transcript.path, file);
          }
          scope.assertCurrent();
          const inspected = await inspectShareFile(path.join(directory, 'session.cshare'), {
            resourceBudgetBytes: memoryBudget(),
          });
          try {
            if (inspected.encrypted) throw new Error('MIGRATION_INCOMPLETE_CONTEXT');
            const preview = inspected.preview;
            const leadIsAcp = preview.agentKind === 'acp';
            const expectedFidelity: XdtshareFidelity = leadIsAcp
              ? 'db-only'
              : preview.hasAcpWorker
                ? 'partial'
                : 'full';
            const previewFidelityOk = leadIsAcp
              ? preview.fidelity === 'db-only' ||
                (preview.orcaWorkerCount > 0 && preview.fidelity === 'partial')
              : preview.fidelity === expectedFidelity;
            if (!previewFidelityOk || preview.orcaWorkerCount !== (record.workers?.length ?? 0))
              throw new Error('MIGRATION_INCOMPLETE_CONTEXT');
            const providers = await getProviderService().listProviders({
              allowSideEffects: true,
            });
            scope.assertCurrent();
            const availableAcpProviders = new Set(listAvailableAcpProviders());
            let leadDraftPrefs: ShareImportDraftPrefs;
            if (preview.agentKind === 'acp') {
              const requiredLeadAcpProvider = canonicalAcpProviderId(preview.providerId);
              if (!requiredLeadAcpProvider || !availableAcpProviders.has(requiredLeadAcpProvider)) {
                throw new Error('MIGRATION_TARGET_MODEL_UNAVAILABLE');
              }
              leadDraftPrefs = {
                permissionMode: 'ask',
                planMode: false,
                fastMode: false,
              };
            } else {
              const agentKind = preview.agentKind === 'cc' ? 'claude-code' : preview.agentKind;
              const route = pickEnabledFallbackModel(providers, agentKind);
              if (!route) throw new Error('MIGRATION_TARGET_MODEL_UNAVAILABLE');
              const effort =
                getMakerIfReady()
                  ?.getCapabilities(agentKind)
                  .availableModels.find((m) => m.id === route.model)?.defaultEffort ?? 'high';
              leadDraftPrefs = {
                ...route,
                effort,
                permissionMode: agentKind === 'claude-code' ? 'default' : 'ask',
                planMode: false,
                fastMode: false,
              };
            }
            if (preview.hasAcpWorker) {
              const workerProviders = preview.acpWorkerProviderIds ?? [];
              if (
                workerProviders.length === 0 ||
                workerProviders.some((providerId) => {
                  const required = canonicalAcpProviderId(providerId);
                  return !required || !availableAcpProviders.has(required);
                })
              ) {
                throw new Error('MIGRATION_TARGET_MODEL_UNAVAILABLE');
              }
            }
            const agentPrefs: Partial<Record<XdtshareAgentKind, ShareImportDraftPrefs>> = {
              ...(availableAcpProviders.size > 0
                ? {
                    acp: {
                      permissionMode: 'ask',
                      planMode: false,
                      fastMode: false,
                    },
                  }
                : {}),
            };
            for (const agent of ['cc', 'codex', 'pi'] as const) {
              const kind = agent === 'cc' ? 'claude-code' : agent;
              const selected = pickEnabledFallbackModel(providers, kind);
              if (selected)
                agentPrefs[agent] = {
                  ...selected,
                  effort:
                    getMakerIfReady()
                      ?.getCapabilities(kind)
                      .availableModels.find((m) => m.id === selected.model)?.defaultEffort ?? 'high',
                  permissionMode: agent === 'cc' ? 'default' : 'ask',
                  planMode: false,
                  fastMode: false,
                };
            }
            let memberPrefs: Map<string, ShareImportDraftPrefs> | undefined;
            if (move) {
              const lead = keptPrefs(
                providers,
                move.prefs[request.sourceSessionId],
                agentPrefs[preview.agentKind] ?? leadDraftPrefs,
              );
              if (lead) {
                leadDraftPrefs = lead.prefs;
                if (lead.model) {
                  record = { ...record, move: { ...record.move!, model: lead.model } };
                  scope.save(record);
                }
              }
              memberPrefs = new Map();
              for (const worker of record.workers ?? []) {
                const kept = move.prefs[worker.sourceSessionId];
                const resolved = kept && keptPrefs(providers, kept, agentPrefs[kept.agentKind]);
                if (resolved) memberPrefs.set(worker.sessionId, resolved.prefs);
              }
            }
            selected?.check();
            const result = await commitShareImport(
              {
                draftId: inspected.draftId,
                workingDir,
                draftPrefs: leadDraftPrefs,
              },
              {
                dbClient: scope.db,
                assertStillValid: scope.assertCurrent,
                refCompensationScope: captureMediaRefCompensationScope(),
                migration: {
                  sessionId: request.id,
                  workingDir,
                  ...(worktree ? { worktreePath: worktree.path } : {}),
                  workers: record.workers,
                  agentPrefs,
                  ...(memberPrefs ? { memberPrefs } : {}),
                  availableAcpProviders,
                  externalTranscripts,
                  beforeCommit: () => {
                    scope.assertCurrent();
                    selected?.check();
                    if (selected && selected.proof.targetDeviceId !== selfId())
                      throw new Error('MIGRATION_ACCESS_REVOKED');
                    record = { ...record!, commitPending: true, commitWriter: importWriter };
                    scope.save(record);
                    importing = true;
                  },
                },
              },
            );
            const resultFidelityOk = leadIsAcp
              ? result.fidelity === 'db-only' ||
                (preview.orcaWorkerCount > 0 && result.fidelity === 'partial')
              : result.fidelity === expectedFidelity;
            if (!resultFidelityOk) throw new Error('MIGRATION_INCOMPLETE_CONTEXT');
          } finally {
            cancelShareDraft(inspected.draftId);
          }
        } catch (error) {
          const outcomeUnknown = importing && isDbTransportOutcomeUnknown(error);
          if (selected && !importing) {
            try {
              selected.rollbackEmpty();
            } catch {
              log.warn('task move preserved an unverified project directory', { moveId: request.id });
            }
          }
          if (placed.worktree && !outcomeUnknown)
            await discardUnusedWorktree(scope, request.id).catch((cleanup: unknown) =>
              log.warn('task move left an unused worktree', {
                moveId: request.id,
                error: cleanup instanceof Error ? cleanup.message : String(cleanup),
              }),
            );
          if (record && record !== previous && !outcomeUnknown) {
            scope.assertCurrent();
            scope.save({ ...record, commitPending: mayHavePendingImport(previous) });
          }
          throw error;
        } finally {
          await fs.rm(directory, { recursive: true, force: true });
        }
        scope.assertCurrent();
        return activate(scope, record);
      },
    );
  }
  const noTaskRow = (scope: Scope, sessionId: string) => async () =>
    !(await scope.db.queryOne('SELECT id FROM sessions WHERE id = ?', [sessionId]));

  async function discardUnusedWorktree(scope: Scope, sessionId: string): Promise<void> {
    const worktree = getWorktreeForSession(sessionId);
    if (!worktree) return;
    await removeWorktreeForSession(sessionId, { canRemove: noTaskRow(scope, sessionId) });
    if (!getWorktreeForSession(sessionId)) await deleteMoveBranch(worktree.baseRepo, worktree.branch);
  }

  function changesOnlyNote(
    workspace: PortableWorkspace,
    worktree: { branch: string } | null,
    repository: { remote: string } | null,
  ): NonNullable<IncomingMove['changesOnly']> {
    const branch = worktree?.branch ?? workspace.git?.headRef?.slice('refs/heads/'.length) ?? null;
    const upstream = workspace.gitMove?.upstream;
    return {
      branch,
      ...(upstream && upstream !== branch
        ? { push: { remote: repository?.remote ?? 'origin', branch: upstream } }
        : {}),
    };
  }

  function checkTarget(scope: Scope, record: IncomingMigration) {
    scope.assertCurrent();
    if (!record.selectedProject) return;
    const settings = readDeviceLinkSettings();
    if (record.selectedProject.targetDeviceId !== selfId() || !settings.remoteControlEnabled ||
        settings.revokedControllers.includes(record.sourceDeviceId) || isSharedTaskPeer(record.sourceDeviceId))
      throw new Error('MIGRATION_ACCESS_REVOKED');
    verifyActiveProject(scope, record);
  }

  async function activate(scope: Scope, record: IncomingMigration) {
    if (record.selectedProject && (!record.commitWriter || record.id !== record.sessionId))
      throw new Error('MIGRATION_ID_CONFLICT');
    const check = () => checkTarget(scope, record);
    check();
    if (record.newProject)
      await upsertRecentWorkdir(record.workingDir, Date.now(), undefined, scope.db);
    scope.assertCurrent();
    let active: IncomingMigration = { ...record, stage: 'active', commitPending: undefined, receiveFailed: undefined };
    if (active.move?.bindings && !active.move.restored && moveHost) {
      const members = new Map<string, MovedBindingTarget>();
      const leadSourceDir = active.move.sourceWorkingDir;
      for (const member of [
        { ...active, sourceWorkingDir: leadSourceDir },
        ...(active.workers ?? []),
      ]) {
        const from = member.sourceWorkingDir ?? (member.workingDir === active.workingDir ? leadSourceDir : undefined);
        members.set(member.sourceSessionId, {
          sessionId: member.sessionId,
          ...(from ? { folders: { from, to: member.workingDir } } : {}),
        });
      }
      const { bindings } = moveHost;
      const bundle = active.move.bindings;
      const restored = await withDeviceOperation(check, () => bindings.restore(bundle, members));
      check();
      active = { ...active, move: { ...active.move, restored } };
    }
    scope.save(active);
    emitSessionCreated(active.sessionId);
    for (const worker of active.workers ?? [])
      emitSessionCreated(worker.sessionId, { includeArchived: true });
    return view(scope, active);
  }

  function validSourceWorkingDir(value: unknown): value is string {
    return typeof value === 'string' && value.length <= 4096 && !value.includes('\0') &&
      (path.posix.isAbsolute(value) || path.win32.isAbsolute(value));
  }

  function readMoveBundle(
    value: unknown,
    sourceIds: ReadonlySet<string>,
  ): WorkspaceBundle['move'] | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const move = value as Record<string, unknown>;
    const text = (v: unknown, max: number) =>
      typeof v === 'string' && v.length > 0 && v.length <= max && !v.includes('\0');
    if (
      typeof move.autoContinue !== 'boolean' ||
      !text(move.sourceWorkingDir, 4096) ||
      (move.sourceDeviceName !== undefined && !text(move.sourceDeviceName, 256)) ||
      !move.prefs ||
      typeof move.prefs !== 'object' ||
      Array.isArray(move.prefs)
    )
      throw new Error('MIGRATION_INVALID_MANIFEST');
    const prefs: Record<string, MovedPrefs> = {};
    for (const [id, raw] of Object.entries(move.prefs as Record<string, unknown>)) {
      if (!raw || typeof raw !== 'object') throw new Error('MIGRATION_INVALID_MANIFEST');
      const entry = raw as Record<string, unknown>;
      const optional = (v: unknown) => v === null || text(v, 256);
      if (
        !['cc', 'codex', 'pi', 'acp'].includes(String(entry.agentKind)) ||
        !optional(entry.model) ||
        !optional(entry.effort) ||
        !optional(entry.permissionMode) ||
        !optional(entry.providerId) ||
        typeof entry.planMode !== 'boolean' ||
        !(typeof entry.fastMode === 'boolean' || entry.fastMode === 'ultrafast')
      )
        throw new Error('MIGRATION_INVALID_MANIFEST');
      prefs[id] = entry as unknown as MovedPrefs;
    }
    const bindings = readTaskMoveBindings(move.bindings, sourceIds);
    return {
      autoContinue: move.autoContinue,
      ...(move.sourceDeviceName ? { sourceDeviceName: move.sourceDeviceName as string } : {}),
      sourceWorkingDir: move.sourceWorkingDir as string,
      prefs,
      ...(bindings ? { bindings } : {}),
    };
  }

  type ProviderViews = Awaited<
    ReturnType<ReturnType<typeof getProviderService>['listProviders']>
  >;
  function keptPrefs(
    providers: ProviderViews,
    kept: MovedPrefs | undefined,
    fallback: ShareImportDraftPrefs | undefined,
  ): { prefs: ShareImportDraftPrefs; model?: { from: string; to: string } } | null {
    if (!kept) return null;
    const permissionMode = kept.permissionMode ?? undefined;
    if (kept.agentKind === 'acp')
      return { prefs: { ...fallback, permissionMode: permissionMode ?? 'ask' } };
    const agent = kept.agentKind === 'cc' ? 'claude-code' : kept.agentKind;
    const options = kept.effort ? { desiredEffort: kept.effort } : {};
    let route = kept.model
      ? resolveLenientRoute(providers, agent, kept.model, kept.providerId, options)
      : null;
    if (kept.model && !route?.model && kept.providerId)
      route = resolveLenientRoute(providers, agent, kept.model, null, options);
    const model = route?.model ?? fallback?.model;
    if (!model) return null;
    const sameModel = model === kept.model;
    return {
      prefs: {
        model,
        providerId: route?.model ? route.providerId : (fallback?.providerId ?? null),
        effort: route?.model ? (route.effort ?? kept.effort ?? undefined) : fallback?.effort,
        ...(permissionMode ? { permissionMode } : {}),
        planMode: kept.planMode,
        fastMode: sameModel ? kept.fastMode : false,
      },
      ...(kept.model && !sameModel ? { model: { from: kept.model, to: model } } : {}),
    };
  }

  function continuationPrompt(move: IncomingMove, to: string, workingDir: string): string {
    const from = move.sourceDeviceName ? `"${move.sourceDeviceName}"` : 'another computer';
    const moved =
      move.sourceWorkingDir && move.sourceWorkingDir !== workingDir
        ? ` The working directory is now ${workingDir} (it was ${move.sourceWorkingDir}).`
        : ` The working directory is ${workingDir}.`;
    const outside =
      'other folders, running processes or servers, installed tools, environment variables and credentials';
    const changes = move.changesOnly;
    const project = changes
      ? [
          `The conversation came along, and the project came as its Git changes: commits, staged and unstaged edits and new files are all here${changes.branch ? `, on branch ${changes.branch}` : ''}. Ignored files did not come along (dependencies, build output, caches), except those listed in .worktreeinclude; install or rebuild what the work needs. Nothing outside the project folder came either: ${outside}.`,
          ...(changes.push
            ? [
                `On the other computer this branch was pushed to ${changes.push.branch} on ${changes.push.remote}; push there with \`git push ${changes.push.remote} HEAD:${changes.push.branch}\`.`,
              ]
            : []),
        ]
      : [
          `The conversation and the project folder came along. Anything outside the project folder did not: ${outside}.`,
        ];
    return [
      `This task was just moved from ${from} to this computer ("${to}"), and continues here.${moved}`,
      ...project,
      'Continue where the task left off. If the previous work was already done, check that the project is in place here, say so in a sentence or two, and wait for the next message.',
    ].join('\n\n');
  }

  function arrivalPending(record: IncomingMigration | null): boolean {
    return !!(
      record?.stage === 'active' &&
      record.move &&
      (!record.move.divided || (record.move.autoContinue && !record.move.continued))
    );
  }

  function scheduleArrival(record: IncomingMigration | null): void {
    if (!record || !arrivalPending(record)) return;
    runOutsideDeviceLinkInvokeContext(() => {
      const scope = captureScope();
      setImmediate(() => void arriveMoved(scope, record.sessionId));
    });
  }

  async function recoverTaskMoveArrivals(): Promise<void> {
    try {
      const scope = captureScope();
      const files = await fs.readdir(path.join(scope.root, 'receipts')).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return [];
          throw error;
        },
      );
      for (const file of files) {
        if (!/^[a-f0-9-]{36}\.json$/.test(file)) continue;
        scope.assertCurrent();
        await arriveMoved(scope, file.slice(0, -5));
      }
    } catch (error) {
      log.warn('task move arrivals could not be recovered', { code: migrationErrorCode(error) });
    }
  }

  async function arriveMoved(scope: Scope, sessionId: string): Promise<void> {
    const host = moveHost;
    if (!host) return;
    try {
      scope.assertCurrent();
      if (!arrivalPending(scope.readIncoming(sessionId))) return;
      await withCrossProcessLock(
        path.join(scope.root, `arrival-${sessionId}.lock`),
        { label: 'task-move-arrival', beforeAttempt: scope.assertCurrent },
        async (lock) => {
          if (!lock.held) return;
          const current = scope.readIncoming(sessionId);
          if (!current?.move || !arrivalPending(current)) return;
          let expected = current.selectedProject && JSON.stringify(current);
          const check = () => {
            if (current.selectedProject && JSON.stringify(scope.readIncoming(sessionId)) !== expected)
              throw new Error('MIGRATION_ID_CONFLICT');
            checkTarget(scope, current);
          };
          check();
          const move = { ...current.move };
          if (!move.divided) {
            const divider: TaskMoveDivider = {
              direction: 'in',
              from: move.sourceDeviceName ?? '',
              to: host.selfName(),
            };
            await withDeviceOperation(check, () => host.writeDivider(current.sessionId, `task-move:${current.id}:in`, {
              ...divider,
              ...(move.model ? { model: move.model } : {}),
            }));
            for (const worker of current.workers ?? []) {
              await withDeviceOperation(check, () => host.writeDivider(worker.sessionId, `task-move:${current.id}:in`, divider));
            }
            check();
            move.divided = true;
            scope.save({ ...current, move });
            if (expected) expected = JSON.stringify({ ...current, move });
          }
          if (!move.autoContinue || move.continued) return;
          const resume = () => host.continueTask(
            current.sessionId,
            `task-move-continue:${current.id}`,
            continuationPrompt(move, host.selfName(), current.workingDir),
          );
          if (current.selectedProject) await withDeviceOperation(check, resume);
          else await resume();
          check();
          const members = new Map([
            [current.sourceSessionId, current.sessionId],
            ...(current.workers ?? []).map((worker) => [worker.sourceSessionId, worker.sessionId] as const),
          ]);
          const runningGoals = (move.bindings?.goals ?? [])
            .filter(
              (goal) =>
                move.restored?.goals.includes(goal.sessionId) &&
                (goal.status === 'active' || goal.status === 'usageLimited'),
            )
            .map((goal) => members.get(goal.sessionId))
            .filter((id): id is string => !!id);
          if (runningGoals.length) await withDeviceOperation(check, () => host.bindings.resumeGoals(runningGoals));
          check();
          scope.save({ ...current, move: { ...move, continued: true } });
        },
      );
    } catch (error) {
      log.warn('moved task could not continue by itself', {
        sessionId,
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });
    }
  }

  async function moveInfo(scope: Scope, sessionId: string): Promise<TaskMigrationView> {
    const record = scope.read(sessionId);
    let blocked: string | undefined;
    let members: SourceSession[] = [];
    try {
      members = await sourceGroup(scope, sessionId, true);
    } catch (error) {
      blocked = migrationErrorCode(error);
    }
    if (!moveHost) blocked = 'MIGRATION_HOST_NOT_READY';
    else if (record?.kind === 'outgoing' && record.move && record.stage === 'complete')
      blocked = 'MIGRATION_TASK_MOVED';
    else if (members[0]?.source === 'feishu') blocked = 'MIGRATION_FEISHU_TASK';
    const ids = members.length ? members.map((member) => member.id) : [sessionId];
    const bindings = moveHost ? await moveHost.bindings.list(ids).catch(() => []) : [];
    scope.assertCurrent();
    return {
      ...view(scope, record),
      moveInfo: {
        running: members.some((member) => isMemberBusy(member.id)),
        bindings,
        ...(blocked ? { blocked } : {}),
      },
    };
  }

  async function requestTaskMigration(
    raw: unknown, check?: () => void, admission?: TaskMigrationAdmission,
  ): Promise<TaskMigrationView> {
    const request = parseTaskMigrationRequest(raw);
    const scope = captureScope(check, admission);
    const result = await execute(request, scope);
    if (admission) scope.assertDelivery();
    if (result.stage === 'active' &&
        (request.action === 'receive' || request.action === 'receipt' || request.action === 'cancel-receive')) {
      const peer = getDeviceLinkInvokeContext()?.controllerDeviceId;
      if (!peer) throw new Error('MIGRATION_ACCESS_REVOKED');
      const record = incomingRecord(scope, request, peer);
      if (record?.stage !== 'active') throw new Error('MIGRATION_ID_CONFLICT');
      if (record.selectedProject) checkTarget({ ...scope, assertCurrent: scope.assertDelivery }, record);
      scheduleArrival(record);
    }
    return result;
  }

  async function execute(request: TaskMigrationRequest, scope: ReturnType<typeof captureScope>): Promise<TaskMigrationView> {
    if (request.action === 'move-project') {
      if (!moveProjectOnHost) throw new Error('MIGRATION_HOST_NOT_READY');
      const result = await moveProjectOnHost(
        request.sessionId,
        request.workingDir,
        scope.assertCurrent,
      );
      scope.assertDelivery();
      if (!result.ok) throw new Error(`MIGRATION_PROJECT_${result.errorCode}`);
      return {
        ...view(scope, null),
        projectMove: {
          sessionId: result.sessionId,
          workingDir: result.workingDir,
          projectDir: result.projectDir ?? null,
          workspaceKind: result.workspaceKind,
        },
      };
    }
    if (request.action === 'estimate') {
      const members = await sourceGroup(scope, request.sessionId);
      const roots = new Set(
        await Promise.all(members.map((member) => physicalWorktreeKey(member.workingDir))),
      );
      const estimate = { fileCount: 0, bytes: 0 };
      const deadline = Date.now() + TASK_MIGRATION_ESTIMATE_TIMEOUT_MS;
      const check = () => {
        scope.assertCurrent();
        if (Date.now() > deadline) throw new Error('MIGRATION_TIMEOUT');
      };
      if (request.changesOnly && roots.size === 1 && members[0].workspaceKind !== 'dialogue') {
        const changes = await estimateGitMove([...roots][0], check);
        scope.assertCurrent();
        if (changes)
          return {
            ...view(scope, null),
            estimate: {
              fileCount: changes.fileCount,
              bytes: changes.bytes,
              changesOnly: { commits: changes.commits },
            },
          };
      }
      for (const root of roots) {
        const next = await estimateWorkspace(
          root,
          check,
          TASK_MIGRATION_MAX_FILES - estimate.fileCount,
        );
        estimate.fileCount += next.fileCount;
        estimate.bytes += next.bytes;
      }
      scope.assertCurrent();
      return { ...view(scope, null), estimate };
    }
    if (request.action === 'preflight') {
      await checkTargetResources(
        scope,
        request.targetProject,
        request.targetProject,
        request.resources,
      ).catch(logTargetFailure('preflight', null));
      return view(scope, null);
    }
    if (request.action === 'caps') {
      const providers = await getProviderService().listProviders({ allowSideEffects: true });
      scope.assertCurrent();
      const acpProviders = listAvailableAcpProviders();
      return {
        ...view(scope, null),
        projects: await projects(scope),
        teamMigration: true,
        externalTranscripts: true,
        gitMove: true,
        copyEstimate: true,
        ...(moveHost ? { taskMove: true as const } : {}),
        agents: [
          ...(['cc', 'codex', 'pi'] as const).filter(
            (agent) => !!pickEnabledFallbackModel(providers, agent === 'cc' ? 'claude-code' : agent),
          ),
          ...(acpProviders.length > 0 ? (['acp'] as const) : []),
        ],
        acpProviders,
      };
    }
    if (request.action === 'receive' || request.action === 'receipt' || request.action === 'cancel-receive') {
      const peer = getDeviceLinkInvokeContext()?.controllerDeviceId;
      if (!peer || isSharedTaskPeer(peer)) throw new Error('MIGRATION_ACCESS_REVOKED');
      if (request.action === 'receive')
        return receive(scope, request, peer).catch(logTargetFailure('receive', request.id));
      if (request.action === 'cancel-receive') return cancelReceive(scope, request, peer);
      const record = incomingRecord(scope, request, peer);
      if (record?.stage === 'receiving' && record.selectedProject && record.commitWriter) {
        return withIncomingLock(scope, request.id, async () => {
          const current = incomingRecord(scope, request, peer);
          if (current?.stage !== 'receiving' || !current.selectedProject || !current.commitWriter)
            return view(scope, current);
          const committed = await committedImport(scope, request.id, current);
          if (committed) return activate(scope, committed);
          if (current.commitPending) throw new Error('MIGRATION_CANNOT_CANCEL');
          return view(scope, current);
        });
      }
      return view(scope, record);
    }
    if (request.action === 'move-info') return moveInfo(scope, request.sessionId);
    if (request.action === 'status') {
      const record = scope.read(request.sessionId);
      if (record?.kind === 'incoming') scheduleArrival(record);
      if (
        record?.kind === 'outgoing' &&
        record.move &&
        !running.has(`${scope.root}:${record.sessionId}`)
      ) {
        if (record.waitingForTurn && record.stage === 'preparing') {
          void settleWaitingMove(watchWaitingMove(record, scope.forBackground()));
        }
        if (record.stage === 'complete' && !record.finalized)
          void finalizeMove(scope.forBackground(), record.id, record.sessionId).catch((error) =>
            log.warn('task move could not finish', { moveId: record.id, code: migrationErrorCode(error) }),
          );
      }
      return view(scope, record);
    }
    if (request.action === 'cancel') {
      const live = running.get(`${scope.root}:${request.sessionId}`);
      if (live) {
        if (live.committing) throw new Error('MIGRATION_CANNOT_CANCEL');
        live.cancelRequested = true;
        live.abort.abort();
        return view(scope, scope.read(request.sessionId));
      }
    }
    await fs.mkdir(scope.root, { recursive: true, mode: 0o700 });
    scope.assertCurrent();
    const move = request.action === 'start' ? request.move : undefined;
    if (request.action === 'start') {
      const record = scope.read(request.sessionId);
      if (record?.kind === 'outgoing' && record.move && record.stage === 'complete')
        throw new Error('MIGRATION_TASK_MOVED');
    }
    const initialMembers =
      request.action === 'start' ? await sourceGroup(scope, request.sessionId, !!move) : [];
    let nextCopy: (MigrationHandoff & { kind: 'outgoing' }) | undefined;
    let waiting: (MigrationHandoff & { kind: 'outgoing' }) | undefined;
    let finishedMove: (MigrationHandoff & { kind: 'outgoing' }) | undefined;
    const result = await withSessionRouteLocks(
      [request.sessionId, ...initialMembers.map((member) => member.id)],
      () =>
        withCrossProcessLock(
          path.join(scope.root, `source-${request.sessionId}.lock`),
          { label: 'task-copy', waitMs: 0 },
          async (lock) => {
            if (!lock.held) throw new Error('MIGRATION_TASK_BUSY');
            scope.assertCurrent();
            let record = scope.read(request.sessionId);
            if (request.action === 'cancel') {
              if (
                !record ||
                record.kind !== 'outgoing' ||
                !canCancelHandoff(record) ||
                running.has(`${scope.root}:${record.sessionId}`)
              )
                throw new Error('MIGRATION_CANNOT_CANCEL');
              if (record.move && record.stage === 'transferring') {
                const { targetDeviceId, id, sessionId: sourceSessionId } = record;
                const receipt = await invoke(
                  targetDeviceId,
                  { action: 'cancel-receive', id, sourceSessionId },
                  scope,
                ).catch(async (error: unknown) => {
                  const code = migrationErrorCode(error);
                  if (code === 'MIGRATION_INVALID_REQUEST') {
                    const previous = await invoke(targetDeviceId, { action: 'receipt', id, sourceSessionId }, scope);
                    if (previous.stage === 'active') return previous;
                  }
                  if (['MIGRATION_CANNOT_CANCEL', 'MIGRATION_TARGET_BUSY', 'MIGRATION_INVALID_REQUEST'].includes(code))
                    throw new Error('MIGRATION_CANNOT_CANCEL');
                  throw new Error('MIGRATION_TARGET_UNREACHABLE');
                });
                if (receipt.stage === 'active') {
                  await cleanupOutgoing(scope, record);
                  scope.assertCurrent();
                  const done = {
                    ...record,
                    stage: 'complete' as const,
                    error: undefined,
                    errorPath: undefined,
                    errorSize: undefined,
                    confirming: undefined,
                    restoredBindings: receipt.restoredBindings,
                  };
                  saveOutgoing(scope, done);
                  finishedMove = done;
                  return view(scope, done);
                }
                if (receipt.stage !== 'cancelled') throw new Error('MIGRATION_CANNOT_CANCEL');
              }
              const cancelled = {
                ...record,
                stage: 'cancelled' as const,
                waitingForTurn: undefined,
                confirming: undefined,
              };
              await cleanupOutgoing(scope, record);
              scope.assertCurrent();
              saveOutgoing(scope, cancelled);
              if (record.move) waitingMoves.release(record.sessionId);
              return view(scope, cancelled);
            }

            if (request.action === 'start') {
              if (record?.kind === 'outgoing' && record.move && record.stage === 'complete')
                throw new Error('MIGRATION_TASK_MOVED');
              if (move && !moveHost) throw new Error('MIGRATION_HOST_NOT_READY');
              if (
                record &&
                !(record.kind === 'outgoing' && ['cancelled', 'complete'].includes(record.stage)) &&
                !(record.kind === 'incoming' && record.stage === 'active')
              )
                throw new Error('MIGRATION_ALREADY_STARTED');
              if (request.targetDeviceId === selfId() || isSharedTaskPeer(request.targetDeviceId))
                throw new Error('MIGRATION_TARGET_INVALID');
              const target = await invoke(request.targetDeviceId, { action: 'caps' }, scope);
              if (request.targetProject && !target.projects?.includes(request.targetProject))
                throw new Error('MIGRATION_TARGET_UNKNOWN');
              if (move && target.taskMove !== true) throw new Error('MIGRATION_UNSUPPORTED');
              const members = await sourceGroup(scope, request.sessionId, !!move);
              if (
                members.length !== initialMembers.length ||
                members.some((member, index) => member.id !== initialMembers[index].id)
              )
                throw new Error('MIGRATION_TEAM_CHANGED');
              const source = members[0];
              if (source.orcaRole === 'lead' && target.teamMigration !== true)
                throw new Error('MIGRATION_UNSUPPORTED');
              if (move && source.source === 'feishu') throw new Error('MIGRATION_FEISHU_TASK');
              const targetAcpProviders = new Set(
                Array.isArray(target.acpProviders) ? target.acpProviders : [],
              );
              if (
                members.some((member) => {
                  if (!target.agents?.includes(member.agentKind)) return true;
                  if (member.agentKind !== 'acp') return false;
                  const required = canonicalAcpProviderId(member.providerId);
                  return !required || !targetAcpProviders.has(required);
                })
              )
                throw new Error('MIGRATION_TARGET_MODEL_UNAVAILABLE');
              const id = randomUUID();
              record = {
                kind: 'outgoing',
                id,
                sessionId: request.sessionId,
                sourceDeviceId: selfId(),
                targetDeviceId: request.targetDeviceId,
                targetSessionId: id,
                targetProject: request.targetProject ?? null,
                workingDir: source.workingDir,
                ...(source.orcaRole === 'lead'
                  ? {
                      workers: members.slice(1).map((member) => ({
                        sessionId: member.id,
                        targetSessionId: randomUUID(),
                        workingDir: member.workingDir,
                      })),
                    }
                  : {}),
                stage: 'preparing',
                ...(move
                  ? {
                      move: true as const,
                      autoContinue: move.autoContinue,
                      ...(moveHost!.deviceName(request.targetDeviceId)
                        ? { targetDeviceName: moveHost!.deviceName(request.targetDeviceId) }
                        : {}),
                      ...(members.some((member) => isMemberBusy(member.id))
                        ? { waitingForTurn: Date.now() }
                        : {}),
                    }
                  : {}),
              };
              scope.save(record);
              if (record.waitingForTurn) {
                waiting = record;
                return view(scope, record);
              }
            }
            if (!record || record.kind !== 'outgoing') throw new Error('MIGRATION_NOT_FOUND');
            if (request.action === 'retry' && record.waitingForTurn) {
              waiting = record;
              return view(scope, record);
            }
            nextCopy = record;
            return view(scope, record);
          },
        ),
    );
    if (finishedMove) {
      const done = finishedMove;
      const settlement = scope.forBackground();
      await finalizeMove(settlement, done.id, done.sessionId);
      settlement.assertCurrent();
      return view(settlement, settlement.read(done.sessionId));
    }
    if (waiting) {
      scope.assertCurrent();
      const pending = watchWaitingMove(waiting, scope.forBackground());
      if (move?.whenRunning === 'stop' && moveHost) {
        const host = moveHost;
        const moveId = waiting.id;
        await Promise.all(
          moveMembers(waiting)
            .filter(isMemberBusy)
            .map((id) =>
              withDeviceOperation(scope.assertCurrent, () => host.stopTurn(id, moveId))
                .catch((error) => log.warn('task move could not stop the turn', { error })),
            ),
        );
      }
      setImmediate(() => void settleWaitingMove(pending));
      return view(scope, scope.read(waiting.sessionId));
    }
    if (nextCopy) {
      launch(scope.forBackground(), nextCopy);
      return view(scope, nextCopy);
    }
    return result;
  }

  function configure(moveProject: MoveProject, boundary: NonNullable<typeof sourceBoundary>) {
    moveProjectOnHost = moveProject;
    sourceBoundary = boundary;
  }

  function route(request: TaskMigrationRequest, device: unknown, check: () => void) {
    return routeTaskCopy(request, device, getSelfDeviceId, isSharedTaskPeer,
      req => requestTaskMigration(req, check), (id, req) => invoke(id, req, captureScope(check)), check);
  }

  return { configure, route, requestTaskMigration, setTaskMoveHost, recoverTaskMoveArrivals, isRunning };
}
