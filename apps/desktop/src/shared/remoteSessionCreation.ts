import { z } from 'zod';

export const remoteSessionCreationSchema = z.object({
  title: z.string().max(500).optional(),
  projectDir: z.string().trim().min(1).max(4096).nullable().optional(),
  workingDir: z.string().trim().min(1).max(4096).optional(),
  useWorktree: z.boolean().optional(),
  sparseProfile: z.string().max(64).optional(),
  baseRef: z.string().trim().min(1).max(1024).optional(),
  agentKind: z.enum(['claude-code', 'codex', 'pi', 'acp']).optional(),
  model: z.string().min(1).max(512).optional(),
  modelGroup: z.string().trim().min(1).max(64).optional(),
  providerId: z.string().trim().min(1).max(256).optional(),
  effort: z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']).optional(),
  fast: z.union([z.boolean(), z.literal('ultrafast')]).optional(),
  agentDeviceId: z.string().trim().min(1).max(128).nullable().optional(),
  permissionMode: z.enum(['ask', 'default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']),
}).strict();
export type RemoteSessionCreation = z.infer<typeof remoteSessionCreationSchema>;

export function creationOperation(input: RemoteSessionCreation): string {
  const parsed = remoteSessionCreationSchema.parse(input);
  return `create:${JSON.stringify(parsed)}`;
}

export interface RemoteSessionCreated {
  targetSessionId: string;
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
  targetTitle: string | null;
  projectDir: string | null;
  workspaceKind: 'project' | 'dialogue';
  workingDir: string;
  worktreePath: string | null;
  worktreeBaseRef?: string;
  worktreeSparseProfile?: string;
  worktreeBaseStaleReason?: string;
  agentDeviceId?: string | null;
  model: string;
  modelGroup?: string;
  providerId: string | null;
  effort: RemoteSessionCreation['effort'] | null;
  fastMode: boolean | 'ultrafast';
  worktreeStatus?: 'provisioning';
}
