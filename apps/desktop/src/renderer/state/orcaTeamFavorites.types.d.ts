import type { CreateWorkerForm } from '@/features/cc-agent/CreateWorkerPopover';

/** The project follows Lead when workingDir, projectPath, and workerDialogue are all absent. A present field records an explicit project choice. */
export type OrcaTeamFavoriteMember = Pick<CreateWorkerForm,
  | 'role' | 'botId' | 'agent' | 'model' | 'modelGroup' | 'effort' | 'fast'
  | 'providerId' | 'workerPermissionMode' | 'followsWorkerPermissionDefault'
  | 'executionDeviceId' | 'agentDeviceId' | 'workingDir' | 'projectPath'
  | 'worktree' | 'workerDialogue'
>;

export interface OrcaTeamFavorite {
  id: string;
  name: string;
  createdAt: number;
  members: readonly OrcaTeamFavoriteMember[];
}

export type OrcaTeamFavoriteWriteResult<T> =
  | { ok: true; value: T }
  /** The result belongs to an earlier account generation. A write may already have completed for that account. */
  | { ok: false; reason: 'owner-changed' }
  | { ok: false; reason: 'limit' | 'not-found' | 'invalid-input' | 'storage-unavailable' | 'unsupported-version' };
