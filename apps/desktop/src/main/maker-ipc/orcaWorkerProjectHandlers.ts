import path from 'node:path';
import type {
  WorkerProjectContext,
  WorkerProjectInfo,
  WorkerWorktreeRequest,
} from '../../shared/orca-worker-project';
import { throwIpcError } from '../utils/ipcValidate';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context';

interface ProjectSession {
  id: string;
  workingDir: string | null;
  worktreePath?: string | null;
  workspaceKind?: string | null;
  remoteHostId?: string | null;
  orcaRole?: string | null;
}

interface WorkerProjectHandlerDeps<Event, Owner> {
  isDeviceLinkInvoke(): boolean;
  assertTrustedAppRendererEvent(event: Event): void;
  getOwner(): Owner | null;
  getSession(owner: Owner, id: string): Promise<ProjectSession | undefined>;
  getTeamByWorkerSession(id: string): Promise<{ leadSessionId: string } | null>;
  readContext(lead: ProjectSession, remote: boolean): Promise<WorkerProjectContext>;
  probe(directory: string, details: boolean): Promise<WorkerProjectInfo>;
  remember(directory: string, ownerId: string): Promise<void>;
  log: { warn(message: string, meta: Record<string, unknown>): void };
}

/** Project IPC adapters on the Lead computer. Legacy requests retain their wire semantics. */
export function createOrcaWorkerProjectHandlers<Event, Owner extends { userId: string }>(
  deps: WorkerProjectHandlerDeps<Event, Owner>,
) {
  async function workerProjectLead(event: Event, id: unknown) {
    if (deps.isDeviceLinkInvoke()) {
      if (getDeviceLinkInvokeContext()?.sharedTask)
        throwIpcError('PERMISSION_DENIED', 'not available to shared task guests');
    } else {
      deps.assertTrustedAppRendererEvent(event);
    }
    if (typeof id !== 'string' || !id || id.length > 128)
      throwIpcError('INVALID_PARAMS', 'leadSessionId required');
    const owner = deps.getOwner();
    if (!owner) throwIpcError('INTERNAL', 'Task storage unavailable');
    const lead = await deps.getSession(owner, id);
    if (deps.getOwner() !== owner) throwIpcError('PERMISSION_DENIED', 'Account changed');
    if (!lead || lead.remoteHostId) throwIpcError('INVALID_PARAMS', 'Local project required');
    return { lead, owner };
  }

  async function context(event: Event, id: unknown, directory?: unknown) {
    const { lead, owner } = await workerProjectLead(event, id);
    if (
      directory !== undefined &&
      (typeof directory !== 'string' || !path.isAbsolute(directory) || directory.length > 32768)
    ) {
      throwIpcError('INVALID_PARAMS', 'Absolute project directory required');
    }
    // A project change reads only its target; the renderer retains this opening's list.
    const context =
      typeof directory === 'string'
        ? await deps.probe(directory, true)
        : await deps.readContext(lead, deps.isDeviceLinkInvoke());
    if (deps.getOwner() !== owner) throwIpcError('PERMISSION_DENIED', 'Account changed');
    return context;
  }

  async function label(event: Event, workerSessionId: unknown) {
    if (deps.isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'Local project UI required');
    const { lead: worker, owner } = await workerProjectLead(event, workerSessionId);
    // Independent dialogues have no project badge (their directory is an internal session ID).
    if (worker.orcaRole !== 'worker' || worker.workspaceKind === 'dialogue') return null;
    const team = await deps.getTeamByWorkerSession(worker.id);
    if (!team) return null;
    const { lead } = await workerProjectLead(event, team.leadSessionId);
    if (!worker.workingDir || !lead.workingDir) return null;
    const [workerProject, leadProject] = await Promise.all([
      deps.probe(worker.workingDir, false),
      deps.probe(lead.workingDir, false),
    ]);
    if (deps.getOwner() !== owner) throwIpcError('PERMISSION_DENIED', 'Account changed');
    const workerBase = workerProject.baseRepo ?? worker.workingDir;
    const leadBase = leadProject.baseRepo ?? lead.workingDir;
    const sameProject =
      process.platform === 'win32'
        ? workerBase.toLowerCase() === leadBase.toLowerCase()
        : workerBase === leadBase;
    return sameProject ? null : { name: path.basename(workerBase), path: workerBase };
  }

  // Parse only the local project extension; callers retain legacy request parsing and
  // lifecycle dispatch, and invoke remember only after successful Worker creation.
  async function workerProjectOptions(
    event: Event,
    id: string,
    body: Record<string, unknown>,
  ) {
    const requested =
      body.workerDialogue !== undefined ||
      body.worktree !== undefined ||
      body.projectPath !== undefined ||
      (body.workingDir !== undefined && !body.executionDeviceId);
    if (!requested) return { fields: {}, remember: async () => {} };
    const { lead, owner } = await workerProjectLead(event, id);
    const remote = deps.isDeviceLinkInvoke();
    if (body.workerDialogue !== undefined) {
      if (body.workerDialogue !== true || body.workingDir !== undefined
        || body.projectPath !== undefined || body.worktree !== undefined
        || body.executionDeviceId !== undefined)
        throwIpcError('INVALID_PARAMS', 'Worker dialogue requires local execution without project or worktree options');
      return { fields: { workerDialogue: true as const }, remember: async () => {} };
    }
    if (body.executionDeviceId)
      throwIpcError('INVALID_PARAMS', 'Worker project options require local execution');
    if (
      body.workingDir !== undefined &&
      (typeof body.workingDir !== 'string' ||
        !path.isAbsolute(body.workingDir) ||
        body.workingDir.length > 32768)
    ) {
      throwIpcError('INVALID_PARAMS', 'Absolute workingDir required');
    }
    if (
      body.projectPath !== undefined &&
      (typeof body.projectPath !== 'string' ||
        !path.isAbsolute(body.projectPath) ||
        body.projectPath.length > 32768)
    ) {
      throwIpcError('INVALID_PARAMS', 'Absolute projectPath required');
    }
    let worktree: WorkerWorktreeRequest | undefined;
    if (body.worktree !== undefined) {
      const source = (body.worktree as WorkerWorktreeRequest | null)?.sourceBranch;
      if (
        typeof source !== 'string' ||
        !source ||
        source.length > 1024 ||
        source.startsWith('-') ||
        Array.from(source).some((character) => character.charCodeAt(0) < 32)
      ) {
        throwIpcError('INVALID_PARAMS', 'Worktree sourceBranch required');
      }
      if (lead.workspaceKind === 'dialogue' && body.workingDir === undefined)
        throwIpcError('INVALID_PARAMS', 'Worker worktree requires a project');
      worktree = { sourceBranch: source };
    }
    return {
      fields: {
        ...(typeof body.workingDir === 'string' ? { workingDir: body.workingDir } : {}),
        ...(worktree ? { worktree } : {}),
      },
      remember: async () => {
        if (typeof body.projectPath !== 'string' || deps.getOwner() !== owner) return;
        try {
          await deps.remember(body.projectPath, owner.userId);
        } catch (error) {
          deps.log.warn('Worker project history could not be saved', {
            ...(remote ? {} : { error: error instanceof Error ? error.message : String(error) }),
          });
        }
      },
    };
  }

  return { context, label, options: workerProjectOptions };
}
