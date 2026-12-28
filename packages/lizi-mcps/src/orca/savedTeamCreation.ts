import { createWorkerLabel } from '@cindy/maker-shared/orca-team';
import { MAX_ORCA_TEAM_FAVORITE_MEMBERS, type OrcaSavedTeam } from '@cindy/maker-shared/orca-saved-teams';
import { z } from 'zod';
import { createWorkerSpecSchema, type CreateWorkerSpec } from '../xdt-helper/create_worker.js';

export const savedTeamCreationInput = {
  saved_team_id: z.string().refine(id => id.trim().length > 0).optional()
    .describe('list_saved_teams 返回的确切 ID，不按名称匹配。'),
  expected_revision: z.number().int().positive().optional()
    .describe('可选，只能和 saved_team_id 一起传。填写读取该条目时看到的 revision；不一致时先重新读取并确认目标。'),
};

type WorkerPermissionMode = 'auto' | 'bypassPermissions';

export interface SavedTeamWorkerCreation {
  teamId: string;
  carriedFast?: boolean | 'ultrafast';
  workerDialogue?: true;
  permissionMode: WorkerPermissionMode;
  assertCurrent(): void;
}

export interface SavedTeamStart {
  assertCurrent(): void;
  checkRevision(): Promise<boolean>;
  confirmedUpgrade: boolean;
  persistWorkerPermissionMode?: false;
}

export interface SavedTeamBatchApproval {
  leadSessionId: string;
  batchId: string;
  teamId?: string;
  tool: 'start_team' | 'create_workers';
  workerPermissionMode?: WorkerPermissionMode;
  approval: Record<string, unknown>;
  workers: readonly {
    label: string;
    requestedMode?: WorkerPermissionMode;
    preview: Record<string, unknown>;
  }[];
  assertCurrent(): void;
  isTeamCurrent(): Promise<boolean>;
  signal?: AbortSignal;
}

export type SavedTeamBatchApprovalResult =
  | {
    ok: true;
    permissionByLabel: ReadonlyMap<string, WorkerPermissionMode>;
    confirmedUpgrade: boolean;
    persistWorkerPermissionMode?: false;
  }
  | { ok: false; errorCode: string; message: string };

export type SavedTeamBatchMember = CreateWorkerSpec & {
  savedTeam?: SavedTeamWorkerCreation;
  templateError?: string;
};

export type SavedTeamLookup = (
  id: string, expectedRevision: number | undefined, signal?: AbortSignal,
) => Promise<
  | { ok: true; team: OrcaSavedTeam; activeTeamId?: string; labels: readonly string[]; assertCurrent(): void; assertReplayCurrent(): void; checkRevision(): Promise<boolean>; isTeamCurrent(teamId: string): Promise<boolean> }
  | { ok: false; errorCode: string; message: string }
>;

export function validSavedTeamSize(team: OrcaSavedTeam): boolean {
  return team.members.length >= 1 && team.members.length <= MAX_ORCA_TEAM_FAVORITE_MEMBERS;
}

export function savedTeamBatchMembers(
  template: Extract<Awaited<ReturnType<SavedTeamLookup>>, { ok: true }>,
): (SavedTeamBatchMember & {
  approval: Record<string, unknown>;
  requestedMode?: WorkerPermissionMode;
  workerDialogue?: true;
  carriedFast?: boolean | 'ultrafast';
})[] {
  const labels = [...template.labels];
  return template.team.members.map(member => {
    const label = createWorkerLabel(member.role, labels);
    labels.push(label);
    const workingDir = member.workingDir ?? member.projectPath;
    const input = {
      role: member.role, label,
      ...(member.modelGroup ? { model_group: member.modelGroup } : {
        agent: member.agent,
        ...(member.model ? { model: member.model } : {}),
        ...(member.providerId ? { provider_id: member.providerId } : {}),
        ...(member.agentDeviceId !== undefined ? { agent_device_id: member.agentDeviceId ?? 'local' } : {}),
      }),
      ...(member.botId ? { bot_id: member.botId } : {}),
      ...(member.effort ? { effort: member.effort } : {}),
      ...(member.fast !== undefined && member.agent !== 'acp' ? { fast: member.fast } : {}),
      ...(workingDir !== undefined ? { working_dir: workingDir } : {}),
      ...(member.worktree ? { new_worktree: { source_branch: member.worktree.sourceBranch } } : {}),
      ...(member.executionDeviceId ? { execution_device_id: member.executionDeviceId } : {}),
    };
    const carriedFast = member.agent === 'acp' && !member.modelGroup ? member.fast : undefined;
    const approval = {
      ...input,
      ...(carriedFast ? { fast: carriedFast } : {}),
      ...(member.projectPath ? { project_path: member.projectPath } : {}),
      ...(member.workerDialogue ? { worker_dialogue: true } : {}),
      ...(member.followsWorkerPermissionDefault ? { follows_worker_permission_default: true }
        : member.workerPermissionMode ? { worker_permission_mode: member.workerPermissionMode } : {}),
    };
    const parsed = createWorkerSpecSchema.safeParse(input);
    const incompatibleDialogue = member.workerDialogue && (workingDir !== undefined || member.worktree || member.executionDeviceId);
    if (!parsed.success || incompatibleDialogue) {
      return {
        role: member.role, label, agent: member.agent, approval,
        templateError: !parsed.success ? parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('；')
          : '独立对话不能同时使用项目目录、工作树或远端执行设备。',
      };
    }
    return {
      ...parsed.data, approval,
      workerDialogue: member.workerDialogue,
      ...(carriedFast ? { carriedFast } : {}),
      requestedMode: member.followsWorkerPermissionDefault ? undefined : member.workerPermissionMode,
    };
  });
}
