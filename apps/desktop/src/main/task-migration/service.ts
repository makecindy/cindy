import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { app, ipcMain } from 'electron';
import {
  TASK_MIGRATION_CHANNEL,
  TASK_MIGRATION_LOCAL_CHANNEL,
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
import { upsertRecentWorkdir } from '../localDb/ipc/recentWorkdirs';
import { readDialogueWorkspaceSettings } from '../dialogue-workspace-settings';
import { collapseWorktreeDirForGrouping, sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import { emitSessionCreated } from '../localDb/ipc/sessionCreatedBroadcast';
import { withSessionRouteLocks } from '../localDb/sessionRouteLock';
import { getActiveTeamByLead } from '../localDb/orcaTeamStore';
import { getSelfDeviceId, remoteInvoke } from '../device-link';
import { getDeviceLinkInvokeContext, runOutsideDeviceLinkInvokeContext } from '../device-link/invoke-context';
import { readDeviceLinkSettings } from '../device-link/settings-store.desktop';
import { withCrossProcessLock } from '../device-link/crossProcessLock';
import { tryUploadPeerAttachment } from '../device-link/filePeer';
import { uploadLocalFile, removeRemote, MAX_MEDIA_BYTES } from '../device-link/mediaTransfer.desktop';
import { withAgentNetMediaTarget } from '../device-link/agentNetMediaRouting';
import {
  materializeRemoteAttachment,
  parseRemoteAttachmentRef,
} from '../device-link/remoteAttachment';
import { createLogger } from '../logger';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer';
import { throwIpcError } from '../utils/ipcValidate';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile';
import { captureMediaRefCompensationScope } from '../cindy-media/refCompensationJournal.desktop';
import { exportSessionShare } from '../session-share/sessionShareExport';
import {
  commitShareImport,
  inspectShareFile,
  cancelShareDraft,
  type ShareImportDraftPrefs,
} from '../session-share/sessionShareImport';
import type { XdtshareAgentKind, XdtshareFidelity } from '../session-share/xdtshareFormat.pure';
import type { moveSessionProjectFromHost } from '../mcp-integrations/moveSession';
import { physicalWorktreeKey, withWorktreeResourceLocks } from '../worktree/resourceLock';
import { GitExecError } from '../worktree/gitExec';
import { getMakerIfReady } from '../maker-host';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService';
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
import { setTaskMoveRunningProbe } from './moveFence';
import {
  readTaskMoveBindings,
  type MovedBindingTarget,
  type RestoredBindings,
  type TaskMoveBindingsBundle,
} from './moveBindingsBundle';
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
import {
  createWorktree,
  getForSession as getWorktreeForSession,
  removeWorktreeForSession,
} from '../worktree/WorktreeManager';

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
/** Native transcripts this large travel as separate streamed files, not inside the package. */
const EXTERNAL_TRANSCRIPT_MIN_BYTES = 32 * 1024 * 1024;
/** The finished copy lists this many left-behind entries; the count covers the rest. */
const MAX_REPORTED_SKIPPED = 100;

type MoveProject = (
  sessionId: string,
  workingDir: string | null,
  assertAuthority: () => void,
) => ReturnType<typeof moveSessionProjectFromHost>;
// Bootstrap supplies the existing business handler; importing maker IPC here creates a cycle.
let moveProjectOnHost: MoveProject | undefined;
let sourceBoundary: { isBusy(sessionId: string): boolean; drain(): Promise<void> } | undefined;
interface RunningCopy {
  progress?: TaskMigrationView['progress'];
  /** The target may commit from here on; cancelling would orphan its copy. */
  committing?: boolean;
  cancelRequested?: boolean;
  /** Aborted together with cancelRequested so the file in flight stops, not just the next checkpoint. */
  abort: AbortController;
}
const running = new Map<string, RunningCopy>();
setTaskMoveRunningProbe((sessionId) => {
  for (const key of running.keys()) if (key.endsWith(`:${sessionId}`)) return true;
  return false;
});

/** Display-only line in a moved task's conversation: "Moved from A to B". */
export interface TaskMoveDivider {
  direction: 'out' | 'in';
  from: string;
  to: string;
  /** The task's model is unavailable on the target, which continues on this one. */
  model?: { from: string; to: string };
}
/** What a move needs from the rest of the app. Bootstrap supplies it; importing it here cycles. */
export interface TaskMoveHost {
  /** Every dispatch-idle transition (a turn ended, was stopped, or the task closed). */
  onIdle(listener: (sessionId: string) => void): () => void;
  /** Stops the running turn; queued input stays (and keeps the task here). */
  stopTurn(sessionId: string, moveId: string): Promise<void>;
  /** Whether the user wrote to any of these tasks after `since` (ms). */
  hasInputSince(sessionIds: string[], since: number): Promise<boolean>;
  /** Starts the moved task's first turn here with a hidden prompt; idempotent by client id. */
  continueTask(sessionId: string, clientId: string, message: string): Promise<void>;
  /** Writes the divider row; idempotent by client id. */
  writeDivider(sessionId: string, clientId: string, divider: TaskMoveDivider): Promise<void>;
  bindings: {
    list(sessionIds: string[]): Promise<TaskMoveBinding[]>;
    /** Source, while packing: the automations and goals that go along. */
    pack(sessionIds: string[], moveId: string): Promise<TaskMoveBindingsBundle>;
    /** Target, on arrival: sets them up again for the tasks here. Never throws. */
    restore(
      bundle: TaskMoveBindingsBundle,
      members: ReadonlyMap<string, MovedBindingTarget>,
    ): Promise<RestoredBindings>;
    /**
     * Source, once the target has the task: removes what the target set up again and pauses
     * what stays. Never throws for one binding.
     */
    settle(
      sessionIds: string[],
      restored: RestoredBindings | undefined,
    ): Promise<{ moved: TaskMoveBinding[]; paused: TaskMoveBinding[] }>;
    /** Target, after the moved task continued by itself: its running goals run on. */
    resumeGoals(sessionIds: string[]): Promise<void>;
  };
  /** The task's move state changed; renderers read the task again. */
  patched(sessionId: string): void;
  /**
   * Closes the engine runtime of a task that moved away. The input fence stops what this app
   * sends; this stops the engine's own wake-ups (a background command finishing) from starting a
   * turn on the read-only copy.
   */
  closeRuntime(sessionId: string): Promise<void>;
  deviceName(deviceId: string): string | undefined;
  selfName(): string;
}
let moveHost: TaskMoveHost | undefined;
/** Member session id → lead session id, for moves waiting for a turn to end. */
const waitingMoves = new Map<string, string>();
const settling = new Set<string>();
export function setTaskMoveHost(host: TaskMoveHost): void {
  moveHost = host;
  host.onIdle((sessionId) => {
    const lead = waitingMoves.get(sessionId);
    // Let the idle transition finish (pending completion, queue hand-off) before deciding.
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
/** The target's cause never crosses the wire (only its code does), so keep it in this log. */
const logTargetFailure =
  (action: 'preflight' | 'receive', copyId: string | null) =>
  (error: unknown): never => {
    log.warn('task copy target step failed', {
      action,
      copyId,
      code: errorCode(error),
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    });
    throw error;
  };
const errorCode = (error: unknown): string => {
  if ((error as NodeJS.ErrnoException)?.code === 'ENOSPC') return 'MIGRATION_NO_SPACE';
  // Preserve only the known transport reason, never arbitrary remote error text.
  if (error instanceof DeviceLinkError && error.code === 'DEVICE_OFFLINE') return 'DEVICE_OFFLINE';
  const message = error instanceof Error ? error.message : '';
  if (/\bDEVICE_LINK_DEVICE_OFFLINE\b/.test(message)) return 'DEVICE_LINK_DEVICE_OFFLINE';
  return /\bMIGRATION_[A-Z_]+\b/.exec(message)?.[0] ?? 'MIGRATION_FAILED';
};
function selfId(): string {
  const id = getSelfDeviceId();
  if (!id) throw new Error('MIGRATION_NOT_CONNECTED');
  return id;
}
function captureScope() {
  const scope = migrationScope(),
    db = getDbClient();
  const caller = getDeviceLinkInvokeContext();
  const assertCurrent = () => {
    scope.assertCurrent();
    if (db !== tryGetDbClient()) throw new Error('MIGRATION_OWNER_CHANGED');
    if (caller) {
      const settings = readDeviceLinkSettings();
      if (
        caller.sharedTask ||
        isSharedTaskPeer(caller.controllerDeviceId) ||
        !settings.remoteControlEnabled ||
        settings.revokedControllers.includes(caller.controllerDeviceId)
      )
        throw new Error('MIGRATION_ACCESS_REVOKED');
    }
  };
  assertCurrent();
  return { ...scope, db, assertCurrent };
}
type Scope = ReturnType<typeof captureScope>;
async function projects(scope: Scope): Promise<string[]> {
  const rows = await scope.db.query<{ path: string }>(
    'SELECT path FROM recent_workdirs ORDER BY last_used_at DESC LIMIT 100',
    [],
  );
  scope.assertCurrent();
  const available: string[] = [];
  // Recent paths are history, not proof that a mount or directory still exists.
  // Reuse this check for capabilities, preflight and receive-time validation.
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
    // The source may still be working; tell the user it was slow, not that it is offline.
    if (error instanceof DeviceLinkError && error.code === 'INVOKE_TIMEOUT')
      throw new Error('MIGRATION_TIMEOUT');
    throw error;
  }
  scope.assertCurrent();
  if (!response.ok)
    throw new Error(
      response.error.code === 'CHANNEL_NOT_ALLOWED'
        ? 'MIGRATION_UNSUPPORTED'
        : errorCode(new Error(response.error.message)),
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
  /** A move may be accepted mid-turn: it waits for the turn to end (or stops it). */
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
    // 含另一台电脑上 Worker 的团队也在此被拒：那名 Worker 的本机代理行没有目录。
    !row.workingDir ||
    row.remoteHostId ||
    // Agent 在另一台电脑运行的任务：Agent 会话记录在那台，本机无法完整复制。
    row.agentDeviceId ||
    // 另一台电脑上协同 Lead 派来的 Worker：协同归属在那台，不随任务复制。
    row.orcaRemoteLead ||
    (worker ? row.orcaRole !== 'worker' : row.orcaRole === 'worker') ||
    !['desktop', 'shared', 'feishu'].includes(row.source)
  )
    throw new Error('MIGRATION_TASK_UNSUPPORTED');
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
  /**
   * Native transcripts sent beside the package (`files.transcripts`, same order): `path` is the
   * transcript ref they stand for, `file` the staged name in the outgoing directory.
   */
  transcripts?: Array<{ path: string; file: string; bytes: number }>;
  /**
   * Where a copy lands when no target project is chosen: the dialogue workspace, or a new project
   * at the source folder's path under the home directory. Older sources omit it.
   */
  destination?: { kind: 'dialogue' } | { kind: 'project'; path: string[] };
  /** A move: how the target continues the task. Absent on copies and from older sources. */
  move?: {
    autoContinue: boolean;
    sourceDeviceName?: string;
    sourceWorkingDir: string;
    /** Each member's route and permission mode, by source session id. */
    prefs: Record<string, MovedPrefs>;
    /** Automations and goals going along. Absent from sources that leave them behind. */
    bindings?: TaskMoveBindingsBundle;
  };
}
/** A member's route and permission mode; the target keeps what it can run. */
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
  // Preserve explicit identity exactly; only legacy tasks infer a project from cwd.
  const directory = sessionProjectDirectory(lead) ?? lead.workingDir;
  const project = lead.projectDir != null ? directory : collapseWorktreeDirForGrouping(directory);
  const relative = path.relative(app.getPath('home'), project);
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
  /** Makes `parent` usable; rejects when this place cannot hold the copy. */
  prepare(): Promise<unknown>;
}
/**
 * Places a copy may land, in order. A chosen project or the dialogue workspace is the only place.
 * A new project mirrors the source path under home, then tries the source folder name alone,
 * then an app-managed folder, which is also where copies from older sources land.
 */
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
        // A custom root is never recreated: an unmounted volume may leave a writable mount point.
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
        const parent = path.join(app.getPath('home'), ...candidate.slice(0, -1));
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
/**
 * Creates the copy folder at the first place that accepts it. `mkdir` is the reservation: an
 * existing entry is never reused (`name`, then `name 2`…), so concurrent copies cannot share one.
 * Any other failure, such as a parent that is a file or a name the file system rejects, moves on.
 */
async function createWorkingDir(places: Placement[]): Promise<{ dir: string; place: Placement }> {
  let failure: unknown = new Error('MIGRATION_TARGET_UNKNOWN');
  for (const place of places) {
    try {
      await place.prepare();
      // Each EEXIST is another existing entry, so numbering ends within the folder's entries.
      for (let n = 1; ; n++) {
        const dir = path.join(place.parent, n === 1 ? place.name : `${place.name} ${n}`);
        try {
          await fs.mkdir(dir);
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
  // Preparing owns no published transfer references. Replace only its staging copy.
  await fs.rm(directory, { recursive: true, force: true });
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await withWorktreeResourceLocks(
    members.map((member) => member.workingDir),
    async () => {
      scope.assertCurrent();
      // Fork siblings can share cwd. Never snapshot while any known task is writing that tree.
      const sourceKeys = [
        ...new Set(
          await Promise.all(members.map((member) => physicalWorktreeKey(member.workingDir))),
        ),
      ];
      // A task inside another managed worktree under a copied root does not touch copied files.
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
      // Decided per preparation (not at start), so retrying after updating the target uses it.
      const caps = await invoke(record.targetDeviceId, { action: 'caps' }, scope);
      const external = caps.externalTranscripts === true;
      // A project moving from one repository sends only its changes when the target can rebuild
      // the rest. A chat stays a chat there, so it keeps its own folder.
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
        // An older target needs transcripts inside the package. Ask to update it only when the
        // transcripts an updated target would move out actually bring the package within budget.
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
      // The target rejects more transcripts than the protocol allows; stop before uploading them.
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
        // Other members' worktrees are named by folder; the task's own paths stay project-relative.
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
      // Copy does not freeze input. Discard preparation if the task or team changed
      // while capturing conversation and files, including a turn that already finished.
      await sourceBoundary!.drain();
      if (JSON.stringify(await sourceGroup(scope, record.sessionId)) !== sourceRevision)
        throw new Error('MIGRATION_SOURCE_CHANGED');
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
                ...(moveHost
                  ? {
                      bindings: await moveHost.bindings.pack(
                        members.map((member) => member.id),
                        record.id,
                      ),
                    }
                  : {}),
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
    Math.min(FILE_PEER_MAX_BYTES, MAX_MEDIA_BYTES, (space.bavail * space.bsize) / 4),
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
  onProgress?.(0); // OSS fallback starts this part again, not a second completed part.
  const result = await withAgentNetMediaTarget(device, async () => uploadLocalFile(file, {
    maxBytes: (await fs.stat(file)).size,
    onProgress,
    signal,
    assertCurrent: scope.assertCurrent,
  }));
  // Record the upload before the checkpoint so a cancelled copy still deletes it.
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
  /** Where the files land; null before the target knows (the receive step checks it again). */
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
      path: app.getPath('temp'),
      bytes: Math.min(resources.transferBytes, FILE_PEER_MAX_BYTES) * 2,
    },
    // Restored native transcripts land under the user's agent homes (codex-home, ~/.claude, Pi).
    ...(resources.transcriptBytes
      ? [{ path: app.getPath('home'), bytes: resources.transcriptBytes }]
      : []),
  ]);
  scope.assertCurrent();
}
async function transfer(scope: Scope, record: MigrationHandoff) {
  const live = running.get(`${scope.root}:${record.sessionId}`)!;
  // A retried transfer may follow a lost receive reply; until the target proves it has
  // no receipt for this copy, it may be importing or already committed.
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
  // startBackground holds this handoff's existing cross-process lock. A crash
  // skips sendParts' finally; reclaim only its temporary directories, including
  // separate Worker workspaces, before disk budgets or uploads are retried.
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
  // A cancel accepted before this point still aborts in invoke's preSend check.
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
  // Saved with the completed stage; finalizeMove removes this computer's copies of them.
  if (result.restoredBindings) record.restoredBindings = result.restoredBindings;
}

async function cleanupOutgoing(scope: Scope, record: MigrationHandoff) {
  const directory = path.join(scope.root, 'outgoing', record.id);
  const keys = JSON.parse(
    readAtomicFileSync(path.join(directory, 'transfer-keys.json')) ?? '[]',
  ) as string[];
  for (const key of keys) {
    scope.assertCurrent();
    // Reuse the existing best-effort deletion and OSS lifecycle backstop.
    await removeRemote(key);
  }
  scope.assertCurrent();
  await fs.rm(directory, { recursive: true, force: true });
}

function launch(scope: Scope, record: MigrationHandoff & { kind: 'outgoing' }) {
  const key = `${scope.root}:${record.sessionId}`;
  if (running.has(key)) return;
  // See transfer(): a resumed transfer stays non-cancellable until its receipt is checked.
  const live: RunningCopy = {
    committing: record.stage !== 'preparing',
    abort: new AbortController(),
  };
  running.set(key, live);
  // A move takes no input from here on (moveFence.ts); renderers lock the task now.
  notifyMove(record);
  // Every existing checkpoint doubles as a cancellation point for this copy.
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
              if (r.wholeFolder || errorCode(error) !== 'MIGRATION_REPOSITORY_UNAVAILABLE')
                throw error;
              // The target could not get the repository and imported nothing: pack the whole
              // folder instead. Saved first, so a restart packs it again rather than resending.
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
        // The target has the task; never let a later step undo that.
        if (current.move) await finalizeMove(scope, current.id, current.sessionId);
      } catch (error) {
        if (!live.cancelRequested) throw error;
        // Same cleanup as cancelling a stopped copy, still under this copy's lock.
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
      // The journal keeps the code and any blamed entry; the cause (git stderr, fs errno) exists only here.
      log.warn('task copy failed', {
        copyId: record.id,
        code: errorCode(error),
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
          error: errorCode(error),
          // A name can be up to 4096 characters; the start is enough to find it.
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
          // The target may have the task. Stay fenced until it says (retry or cancel ask it).
          saveOutgoing(scope, { ...failed, confirming: true });
          return;
        }
        // Nothing reached the target: the task stays here and takes input again. A retry packs
        // it afresh, since it may change from now on.
        await cleanupOutgoing(scope, latest).catch(() => undefined);
        scope.assertCurrent();
        saveOutgoing(scope, { ...failed, stage: 'cancelled', waitingForTurn: undefined });
      } catch {
        /* Preserve the old-owner journal; never write under a replacement account. */
      }
    })
    .finally(() => {
      running.delete(key);
      notifyMove(record);
    });
}

/**
 * The target has the moved task: mark this copy, pause what would act on it here, and lock it
 * for good. Idempotent; a crash before `finalized` is finished by the next status read.
 */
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
  for (const member of members)
    await host
      .writeDivider(member, `task-move:${record.id}:out`, {
        direction: 'out',
        from: host.selfName(),
        to,
      })
      .catch((error) => log.warn('task move divider failed', { moveId: record.id, error }));
  let settled: { moved: TaskMoveBinding[]; paused: TaskMoveBinding[] } = { moved: [], paused: [] };
  try {
    settled = await host.bindings.settle(members, record.restoredBindings);
  } catch (error) {
    log.warn('task move could not settle bindings', { moveId: record.id, error });
  }
  for (const member of members)
    await host
      .closeRuntime(member)
      .catch((error) => log.warn('task move could not close the runtime', { moveId: record.id, error }));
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

function watchWaitingMove(record: MigrationHandoff) {
  for (const id of moveMembers(record)) waitingMoves.set(id, record.sessionId);
}
function unwatchWaitingMove(leadId: string) {
  for (const [member, lead] of waitingMoves) if (lead === leadId) waitingMoves.delete(member);
}
/**
 * A move accepted mid-turn starts once every member is idle. The user writing to the task, or
 * leaving input queued, in the meantime keeps it here.
 */
async function settleWaitingMove(leadId: string): Promise<void> {
  if (settling.has(leadId)) return;
  settling.add(leadId);
  try {
    let scope: Scope;
    try {
      scope = captureScope();
    } catch {
      return;
    }
    const record = scope.read(leadId);
    if (
      record?.kind !== 'outgoing' ||
      !record.move ||
      !record.waitingForTurn ||
      record.stage !== 'preparing'
    ) {
      unwatchWaitingMove(leadId);
      return;
    }
    const host = moveHost;
    if (running.has(`${scope.root}:${leadId}`) || !sourceBoundary || !host) return;
    watchWaitingMove(record);
    const members = moveMembers(record);
    let keep: string | null = null;
    if (await host.hasInputSince(members, record.waitingForTurn)) keep = 'MIGRATION_KEPT_HERE';
    else if (members.some(isMemberBusy)) return;
    else {
      await sourceBoundary.drain();
      try {
        await sourceGroup(scope, leadId);
      } catch (error) {
        const code = errorCode(error);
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
    // Launch takes the same lock, so only once it is released (as start does).
    if (next) launch(scope, next);
    if (keep || next) unwatchWaitingMove(leadId);
  } catch (error) {
    log.warn('task move could not settle its wait', { sessionId: leadId, code: errorCode(error) });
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

/** This process, as a commit marker names it. The import transaction runs in this process's DB worker. */
const importWriter = { pid: process.pid, nonce: randomUUID() };

/**
 * Whether the process that marked an import's commit is gone, and its DB worker with it. A live
 * PID stays fenced even if reused, as the receipt lock it left (`withIncomingLock`) already is.
 */
function importWriterStopped(writer: IncomingMigration['commitWriter']): boolean {
  if (!writer || !Number.isSafeInteger(writer.pid) || writer.pid <= 0 || typeof writer.nonce !== 'string') return false;
  if (writer.nonce === importWriter.nonce) return false;
  // Another run that held this PID before this process did.
  if (writer.pid === process.pid) return true;
  try {
    process.kill(writer.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/**
 * A commit marker whose writer is gone can no longer commit: clear it, so the `committedImport`
 * read that follows decides alone. Read the row only after this, never before.
 */
function settleStoppedImport(scope: Scope, record: IncomingMigration | null) {
  if (record?.commitPending !== true || !importWriterStopped(record.commitWriter)) return record;
  const settled: IncomingMigration = { ...record, commitPending: false, commitWriter: undefined };
  scope.assertCurrent();
  scope.save(settled);
  return settled;
}

async function cancelReceive(scope: Scope, request: IncomingRequest, peer: string) {
  return withIncomingLock(scope, request.id, async () => {
    let record = incomingRecord(scope, request, peer);
    if (record?.stage === 'active' || record?.stage === 'cancelled') {
      scheduleArrival(record);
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
      // The existing receipt lock owns one staging path across attempts. Reclaim an
      // interrupted receive before either reimporting or adopting an already committed task.
      const directory = path.join(scope.root, 'incoming', request.id);
      await fs.rm(directory, { recursive: true, force: true });
      scope.assertCurrent();
      if (record?.stage === 'active') {
        scheduleArrival(record);
        return view(scope, record);
      }
      record = settleStoppedImport(scope, record);
      // Lost final DB acknowledgement: adopt only the row identified by our persisted incoming intent.
      const committed = await committedImport(scope, request.id, record);
      if (committed) return activate(scope, committed);
      if (record?.commitPending === true) throw new Error('MIGRATION_CANNOT_CANCEL');
      const knownProjects = await projects(scope);
      if (request.targetProject && !knownProjects.includes(request.targetProject))
        throw new Error('MIGRATION_TARGET_UNKNOWN');
      if (request.targetProject && !(await fs.stat(request.targetProject)).isDirectory())
        throw new Error('MIGRATION_TARGET_UNKNOWN');
      scope.assertCurrent();
      const previous = record;
      // A cell: the worktree is recorded inside a callback, outside TypeScript's narrowing.
      const placed = { worktree: null as { path: string; branch: string } | null };
      let importing = false;
      try {
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        assertMemoryCapacity(request.files.manifest.size);
        await receiveFile(scope, request.files.manifest, path.join(directory, 'workspace.json'));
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
        // Each delivered transcript is listed once, in order, with its transcript ref path.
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
        // Each failed attempt owns only its new directory. It never replaces a user's existing folder.
        // The record names a folder only after this copy created it, so a retry may reuse its own
        // still-empty folder rather than leaving `name 2` behind. (A process exit between creating
        // and recording leaves at most one empty folder.)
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
        // Changes only: a new worktree of this computer's copy of the repository, when it has one.
        const repository = workspace.gitMove
          ? await findMoveRepository(
              request.targetProject
                ? [request.targetProject]
                : [
                    ...(workspace.destination?.kind === 'project' &&
                    Array.isArray(workspace.destination.path) &&
                    workspace.destination.path.every(folderName)
                      ? [path.join(app.getPath('home'), ...workspace.destination.path)]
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
          // An earlier attempt that never became a task may have left its worktree.
          await discardUnusedWorktree(scope, request.id);
          scope.assertCurrent();
          await restoreIntoRepository(
            workspace,
            dir,
            repository,
            async (baseRepo, name, head) => {
              const created = await createWorktree(
                { sessionId: request.id, baseRepo, name, sourceBranch: head },
                { awaitFullCheckout: true, assertCurrent: scope.assertCurrent },
              );
              if (!created.ok) {
                log.warn('task move could not create a worktree', {
                  moveId: request.id,
                  kind: created.error.kind,
                  error: created.error.message,
                });
                throw new Error('MIGRATION_WORKTREE_FAILED');
              }
              // Known before the files land, so a failure from here on removes it again.
              placed.worktree = { path: created.meta.path, branch: created.meta.branch };
              return placed.worktree;
            },
          );
          scope.assertCurrent();
        }
        const worktree = placed.worktree;
        const places = placements(scope, request, workspace.destination);
        const own = previous
          ? places.find((place) => place.parent === path.dirname(previous.workingDir))
          : undefined;
        const reused =
          own &&
          previous &&
          (await fs.readdir(previous.workingDir).then(
            (entries) => entries.length === 0,
            () => false,
          ))
            ? { dir: previous.workingDir, place: own }
            : null;
        const { dir: workingDir, place } = worktree
          ? { dir: worktree.path, place: null }
          : (reused ?? (await createWorkingDir(places)));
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
        // Worker folders stay app-managed unless the user chose a project for the copy.
        const workerParent = request.targetProject ?? path.join(scope.root, 'projects');
        if (snapshots.length > 1) await fs.mkdir(workerParent, { recursive: true, mode: 0o700 });
        for (let index = 1; index < snapshots.length; index++) {
          const dir = path.join(workerParent, `cindy-${request.id.slice(0, 8)}-${randomUUID()}`);
          // Persist intent before allocation: even a process exit cannot orphan a directory.
          record = {
            ...record,
            retainedWorkingDirs: [...(record.retainedWorkingDirs ?? []), dir],
          };
          scope.save(record);
          await fs.mkdir(dir);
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
          if (workspace.gitMove) await restoreByCloning(entry, dir, targetDirs[index]);
          else await restoreWorkspace(entry, dir, targetDirs[index]);
        }
        await receiveFile(scope, request.files.session, path.join(directory, 'session.cshare'));
        // Names come from the index, never from the source-supplied ref paths.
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
          const providers = await getDesktopProviderService().listProviders({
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
          // A move keeps each member's route and permission mode where this computer can run it.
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
        // Only a task row uses the new worktree. While the import's database outcome is unknown the row
        // may still be committed, so it stays; otherwise it goes unless the row is already there.
        const outcomeUnknown = importing && isDbTransportOutcomeUnknown(error);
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
        // These are transfer artifacts only. Keep project files on all outcomes, including an unknown DB commit.
        // Confirm the active copy only after cleanup: the source can query the receipt after a lost reply.
        await fs.rm(directory, { recursive: true, force: true });
      }
      scope.assertCurrent();
      return activate(scope, record);
    },
  );
}
/** Lets a failed receive remove only a worktree that no task has taken. */
const noTaskRow = (scope: Scope, sessionId: string) => async () =>
  !(await scope.db.queryOne('SELECT id FROM sessions WHERE id = ?', [sessionId]));

/** Removes a move's worktree that no task has taken, then the branch it was made with. */
async function discardUnusedWorktree(scope: Scope, sessionId: string): Promise<void> {
  const worktree = getWorktreeForSession(sessionId);
  if (!worktree) return;
  await removeWorktreeForSession(sessionId, { canRemove: noTaskRow(scope, sessionId) });
  if (!getWorktreeForSession(sessionId)) await deleteMoveBranch(worktree.baseRepo, worktree.branch);
}

/** The branch a changes-only move landed on, and where to push when its name differs. */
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

/** Publishes an imported copy, including one adopted after its acknowledgement was lost. */
async function activate(scope: Scope, record: IncomingMigration) {
  // A new project joins the recent projects, like a task started in a chosen folder.
  if (record.newProject)
    await upsertRecentWorkdir(record.workingDir, Date.now(), undefined, scope.db);
  scope.assertCurrent();
  let active: IncomingMigration = { ...record, stage: 'active', commitPending: undefined, receiveFailed: undefined };
  // Before confirming: the source removes its own copies of what is set up here.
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
    const restored = await moveHost.bindings.restore(active.move.bindings, members);
    scope.assertCurrent();
    active = { ...active, move: { ...active.move, restored } };
  }
  scope.save(active);
  emitSessionCreated(active.sessionId);
  for (const worker of active.workers ?? [])
    emitSessionCreated(worker.sessionId, { includeArchived: true });
  // The source waits for this reply before it locks its copy; continue without holding it up.
  scheduleArrival(active);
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
  ReturnType<ReturnType<typeof getDesktopProviderService>['listProviders']>
>;
/**
 * The member's own route when this computer can run it, else the nearest one it can (the same
 * model through another source, then the engine default). The permission mode always carries.
 */
function keptPrefs(
  providers: ProviderViews,
  kept: MovedPrefs | undefined,
  fallback: ShareImportDraftPrefs | undefined,
): { prefs: ShareImportDraftPrefs; model?: { from: string; to: string } } | null {
  if (!kept) return null;
  const permissionMode = kept.permissionMode ?? undefined;
  // Plugin engines keep their own model and engine; only the permission mode is ours to keep.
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

/** Hidden first prompt of a moved task on its new computer. */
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

/** On the target: the divider, then the first turn when the user asked for it. */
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

export async function recoverTaskMoveArrivals(): Promise<void> {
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
    log.warn('task move arrivals could not be recovered', { code: errorCode(error) });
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
        const move = { ...current.move };
        if (!move.divided) {
          const divider: TaskMoveDivider = {
            direction: 'in',
            from: move.sourceDeviceName ?? '',
            to: host.selfName(),
          };
          await host.writeDivider(current.sessionId, `task-move:${current.id}:in`, {
            ...divider,
            ...(move.model ? { model: move.model } : {}),
          });
          for (const worker of current.workers ?? []) {
            scope.assertCurrent();
            await host.writeDivider(worker.sessionId, `task-move:${current.id}:in`, divider);
          }
          scope.assertCurrent();
          move.divided = true;
          scope.save({ ...current, move });
        }
        if (!move.autoContinue || move.continued) return;
        await host.continueTask(
          current.sessionId,
          `task-move-continue:${current.id}`,
          continuationPrompt(move, host.selfName(), current.workingDir),
        );
        scope.assertCurrent();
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
        if (runningGoals.length) await host.bindings.resumeGoals(runningGoals);
        scope.assertCurrent();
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

/** What the move dialog shows before starting: whether the task runs, what stays behind. */
async function moveInfo(scope: Scope, sessionId: string): Promise<TaskMigrationView> {
  const record = scope.read(sessionId);
  let blocked: string | undefined;
  let members: SourceSession[] = [];
  try {
    members = await sourceGroup(scope, sessionId, true);
  } catch (error) {
    blocked = errorCode(error);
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

export async function requestTaskMigration(raw: unknown): Promise<TaskMigrationView> {
  const request = parseTaskMigrationRequest(raw),
    scope = captureScope();
  if (request.action === 'move-project') {
    if (!moveProjectOnHost) throw new Error('MIGRATION_HOST_NOT_READY');
    const result = await moveProjectOnHost(
      request.sessionId,
      request.workingDir,
      scope.assertCurrent,
    );
    scope.assertCurrent();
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
    // Same budget as the remote wait, enforced here so a local or orphaned scan also stops.
    const deadline = Date.now() + TASK_MIGRATION_ESTIMATE_TIMEOUT_MS;
    const check = () => {
      scope.assertCurrent();
      if (Date.now() > deadline) throw new Error('MIGRATION_TIMEOUT');
    };
    // What prepare would pack for a move: one repository's changes when they can go alone.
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
      // The cap covers every copied directory together.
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
      // Without a chosen project the landing folder depends on the task the manifest describes.
      request.targetProject,
      request.resources,
    ).catch(logTargetFailure('preflight', null));
    return view(scope, null);
  }
  if (request.action === 'caps') {
    const providers = await getDesktopProviderService().listProviders({ allowSideEffects: true });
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
    scheduleArrival(record);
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
      // Picks up what an app restart (or a missed idle event) left behind.
      if (record.waitingForTurn && record.stage === 'preparing') {
        watchWaitingMove(record);
        void settleWaitingMove(record.sessionId);
      }
      if (record.stage === 'complete' && !record.finalized)
        void finalizeMove(scope, record.id, record.sessionId).catch((error) =>
          log.warn('task move could not finish', { moveId: record.id, code: errorCode(error) }),
        );
    }
    return view(scope, record);
  }
  if (request.action === 'cancel') {
    // A running copy holds the source lock; signal it instead of waiting for the lock.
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
    // Say so before anything else (a busy lock, a source check): this copy only reads now.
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
              // The target may already have it: ask before letting this copy take input again.
              const { targetDeviceId, id, sessionId: sourceSessionId } = record;
              const receipt = await invoke(
                targetDeviceId,
                { action: 'cancel-receive', id, sourceSessionId },
                scope,
              ).catch(async (error: unknown) => {
                const code = errorCode(error);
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
            // Closing a failed copy cancels it; keep its error code as the only trace of why.
            const cancelled = {
              ...record,
              stage: 'cancelled' as const,
              waitingForTurn: undefined,
              confirming: undefined,
            };
            // Keep the journal retryable until its staging data is gone.
            await cleanupOutgoing(scope, record);
            scope.assertCurrent();
            saveOutgoing(scope, cancelled);
            if (record.move) unwatchWaitingMove(record.sessionId);
            return view(scope, cancelled);
          }

          if (request.action === 'start') {
            // A moved task continues elsewhere; this copy is only for reading.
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
            // Only a host that moves tasks can be trusted not to keep a second live copy.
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
            // Its Feishu conversation would bring it back to life here, next to the moved one.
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
    await finalizeMove(scope, done.id, done.sessionId);
    return view(scope, scope.read(done.sessionId));
  }
  if (waiting) {
    watchWaitingMove(waiting);
    if (move?.whenRunning === 'stop' && moveHost) {
      const host = moveHost;
      const moveId = waiting.id;
      // Stopping ends the turn; the idle event then starts the move.
      await Promise.all(
        moveMembers(waiting)
          .filter(isMemberBusy)
          .map((id) =>
            host
              .stopTurn(id, moveId)
              .catch((error) => log.warn('task move could not stop the turn', { error })),
          ),
      );
    }
    // The turn may have ended while this was accepted.
    setImmediate(() => void settleWaitingMove(waiting!.sessionId));
    return view(scope, scope.read(waiting.sessionId));
  }
  // Release admission before starting the background operation on the same lock.
  if (nextCopy) {
    launch(scope, nextCopy);
    // Start/retry acknowledgements must include the operation just registered by launch.
    return view(scope, nextCopy);
  }
  return result;
}

export function registerTaskMigrationIpc(
  moveProject: MoveProject,
  boundary: { isBusy(sessionId: string): boolean; drain(): Promise<void> },
) {
  moveProjectOnHost = moveProject;
  sourceBoundary = boundary;
  ipcMain.handle(TASK_MIGRATION_LOCAL_CHANNEL, async (event, device: unknown, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const request = parseTaskMigrationRequest(raw);
    if (request.action === 'receive' || request.action === 'receipt' || request.action === 'cancel-receive')
      throwIpcError('PERMISSION_DENIED', 'MIGRATION_ACCESS_REVOKED');
    try {
      if (device == null || device === getSelfDeviceId())
        return await requestTaskMigration(request);
      if (
        typeof device !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(device) ||
        isSharedTaskPeer(device)
      )
        throw new Error('MIGRATION_TARGET_INVALID');
      return await invoke(device, request, captureScope());
    } catch (error) {
      throwIpcError('PRECONDITION_FAILED', errorCode(error));
    }
  });
}
