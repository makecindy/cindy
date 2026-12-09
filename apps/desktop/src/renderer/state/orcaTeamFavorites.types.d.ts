import type { CreateWorkerForm } from '@/features/cc-agent/CreateWorkerPopover';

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
  | { ok: false; reason: 'owner-changed' }
  | { ok: false; reason: 'limit' | 'not-found' | 'invalid-input' | 'storage-unavailable' | 'unsupported-version' };
