import { z } from 'zod';

/** Only ordinary creation options cross this boundary: no role, parent, Bot or callback routing. */
export const remoteSessionCreationSchema = z.object({
  title: z.string().max(500).optional(),
  projectDir: z.string().trim().min(1).max(4096).nullable().optional(),
  workingDir: z.string().trim().min(1).max(4096).optional(),
  useWorktree: z.boolean().optional(),
  /**
   * Explicit worktree baseline (branch, remote ref or commit); only meaningful with `useWorktree`.
   * Sent only to hosts that advertise `ordinaryCreateBaseRef: 1`: older hosts reject unknown keys.
   */
  baseRef: z.string().trim().min(1).max(1024).optional(),
  agentKind: z.enum(['claude-code', 'codex', 'pi', 'acp']).optional(),
  model: z.string().min(1).max(512).optional(),
  /**
   * Custom route / model group id on the destination computer.
   * Sent only to hosts that advertise `ordinaryCreateModelGroup: 1`: older hosts reject unknown keys.
   */
  modelGroup: z.string().trim().min(1).max(64).optional(),
  /** Plugin engine provider id (`acp-plugin:...`) when `agentKind === 'acp'`. */
  providerId: z.string().trim().min(1).max(256).optional(),
  effort: z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']).optional(),
  fast: z.union([z.boolean(), z.literal('ultrafast')]).optional(),
  agentDeviceId: z.string().trim().min(1).max(128).nullable().optional(),
  permissionMode: z.enum(['ask', 'default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']),
}).strict();
export type RemoteSessionCreation = z.infer<typeof remoteSessionCreationSchema>;

/** Bind the source authorization to the complete creation request, not just its message. */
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
  /** Commit-ish the worktree was cut from. Absent without a worktree, and from older hosts. */
  worktreeBaseRef?: string;
  /** Set when that base could not be refreshed from its remote: it comes from the local copy. */
  worktreeBaseStaleReason?: string;
  /** Computer providing the task's model; null = the task computer itself. Absent from older hosts. */
  agentDeviceId?: string | null;
  model: string;
  modelGroup?: string;
  providerId: string | null;
  effort: RemoteSessionCreation['effort'] | null;
  fastMode: boolean | 'ultrafast';
  /** Set when worktree creation is continuing asynchronously in the background. */
  worktreeStatus?: 'provisioning';
}
