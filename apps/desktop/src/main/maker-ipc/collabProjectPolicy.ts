import { throwIpcError } from '../utils/ipcValidate.js';
import { normalizeWorkingDirForProjectSettings } from '../../shared/workingDir.js';

export interface CollabProjectPolicyContext {
  workingDir?: string | null;
  workspaceKind?: string | null;
  remoteHostId?: string | null;
  agentKind?: string | null;
}

export function resolveLocalCollabPolicyWorkingDir(
  workingDir: string,
  workspaceKind: string | null | undefined,
  isManagedDialogueWorkspace: (workingDir: string) => boolean,
): string | undefined {
  if (
    workingDir.trim() === '' ||
    (workspaceKind === 'dialogue' && isManagedDialogueWorkspace(workingDir))
  ) {
    return undefined;
  }
  return normalizeWorkingDirForProjectSettings(workingDir) ?? workingDir;
}

export function collabProjectUnavailableReason(
  context: CollabProjectPolicyContext,
  isPluginEnabled: (pluginId: 'collab', workingDir?: string) => boolean,
  isManagedDialogueWorkspace: (workingDir: string) => boolean,
): string | null {
  const workingDir = typeof context.workingDir === 'string' ? context.workingDir : null;
  if (context.workspaceKind !== 'project' && context.workspaceKind !== 'dialogue') {
    return 'collaboration requires a supported lead session';
  }
  if (workingDir === null || workingDir.trim() === '') {
    return 'collaboration requires a session working directory';
  }

  if (context.remoteHostId) {
    return isPluginEnabled('collab') ? null : 'collaboration is disabled for this session';
  }

  const policyWorkingDir = resolveLocalCollabPolicyWorkingDir(
    workingDir,
    context.workspaceKind,
    isManagedDialogueWorkspace,
  );
  return isPluginEnabled('collab', policyWorkingDir) ? null : 'collaboration is disabled for this session';
}

export function assertCollabProjectEnabled(
  context: CollabProjectPolicyContext,
  isPluginEnabled: (pluginId: 'collab', workingDir?: string) => boolean,
  isManagedDialogueWorkspace: (workingDir: string) => boolean,
): void {
  const reason = collabProjectUnavailableReason(context, isPluginEnabled, isManagedDialogueWorkspace);
  if (reason) throwIpcError('PRECONDITION_FAILED', reason);
}

export async function readCollabEnableState<T extends object>(
  id: string,
  workingDir: unknown,
  workspaceKind: unknown,
  getEnableState: (id: string, dir?: string) => Promise<T>,
  isManagedDialogue: (dir: string) => boolean,
) {
  const dir = typeof workingDir === 'string' ? workingDir : undefined;
  const kind = workspaceKind === 'project' || workspaceKind === 'dialogue' ? workspaceKind : null;
  const policyDir = id === 'collab' && dir !== undefined
    ? resolveLocalCollabPolicyWorkingDir(dir, kind, isManagedDialogue)
    : dir;
  const state = await getEnableState(id, policyDir);
  return id === 'collab' && kind ? { ...state, collabWorkspaceKind: kind } : state;
}
