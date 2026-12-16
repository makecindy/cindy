import { z } from 'zod';
import {
  MAX_ORCA_TEAM_FAVORITE_MEMBERS, MAX_ORCA_TEAM_FAVORITE_NAME_LENGTH,
  type OrcaSavedTeam, type OrcaTeamFavoriteMember,
} from '@cindy/maker-shared/orca-saved-teams';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { LiziMcpSessionContext } from '../types.js';
import { errorPayload, okPayload } from '../xdt-helper/_payload.js';

const nonBlank = z.string().refine(value => value.trim().length > 0);
const name = z.string().trim().min(1).max(MAX_ORCA_TEAM_FAVORITE_NAME_LENGTH);
const revision = z.number().int().positive();
const member = z.strictObject({
  role: nonBlank, bot_id: nonBlank.optional(), agent: z.enum(['claude-code', 'codex', 'pi', 'acp']),
  model: z.string(), model_group: nonBlank.optional(), effort: z.string().optional(),
  fast: z.union([z.boolean(), z.literal('ultrafast')]).optional(), provider_id: nonBlank.nullable(),
  worker_permission_mode: z.enum(['auto', 'bypassPermissions']).optional(),
  follows_worker_permission_default: z.literal(true).optional(),
  execution_device_id: nonBlank.optional(), agent_device_id: nonBlank.nullable().optional(),
  working_dir: nonBlank.optional(), project_path: nonBlank.optional(),
  worktree: z.strictObject({ source_branch: nonBlank }).optional(), worker_dialogue: z.literal(true).optional(),
});

function toMember(input: z.infer<typeof member>): OrcaTeamFavoriteMember {
  const { bot_id, model_group, provider_id, worker_permission_mode, follows_worker_permission_default,
    execution_device_id, agent_device_id, working_dir, project_path, worktree, worker_dialogue, ...rest } = input;
  return {
    ...rest, providerId: provider_id,
    ...(bot_id !== undefined ? { botId: bot_id } : {}),
    ...(model_group !== undefined ? { modelGroup: model_group } : {}),
    ...(worker_permission_mode !== undefined ? { workerPermissionMode: worker_permission_mode } : {}),
    ...(follows_worker_permission_default !== undefined ? { followsWorkerPermissionDefault: follows_worker_permission_default } : {}),
    ...(execution_device_id !== undefined ? { executionDeviceId: execution_device_id } : {}),
    ...(agent_device_id !== undefined ? { agentDeviceId: agent_device_id } : {}),
    ...(working_dir !== undefined ? { workingDir: working_dir } : {}),
    ...(project_path !== undefined ? { projectPath: project_path } : {}),
    ...(worktree ? { worktree: { sourceBranch: worktree.source_branch } } : {}),
    ...(worker_dialogue !== undefined ? { workerDialogue: worker_dialogue } : {}),
  };
}

function toToolTeam({ id, name, revision, members }: OrcaSavedTeam) {
  return {
    saved_team_id: id, name, revision,
    members: members.map(({ botId, modelGroup, providerId, workerPermissionMode, followsWorkerPermissionDefault,
      executionDeviceId, agentDeviceId, workingDir, projectPath, worktree, workerDialogue, ...rest }) => ({
      ...rest, bot_id: botId, model_group: modelGroup, provider_id: providerId,
      worker_permission_mode: workerPermissionMode, follows_worker_permission_default: followsWorkerPermissionDefault,
      execution_device_id: executionDeviceId, agent_device_id: agentDeviceId, working_dir: workingDir,
      project_path: projectPath, worktree: worktree && { source_branch: worktree.sourceBranch },
      worker_dialogue: workerDialogue,
    })),
  };
}

type Members = readonly OrcaTeamFavoriteMember[] | { source: 'current'; workerIds?: readonly string[] };
export type SavedTeamsToolRequest =
  | { kind: 'list'; id?: string }
  | { kind: 'use'; id: string; expectedRevision?: number }
  | { kind: 'add'; name: string; members: Members }
  | { kind: 'rename'; id: string; expectedRevision: number; name: string }
  | { kind: 'overwrite'; id: string; expectedRevision: number; members: Members }
  | { kind: 'delete'; id: string; expectedRevision: number };

export type SavedTeamsToolErrorCode = 'PERMISSION_DENIED' | 'OWNER_SCOPE_CHANGED' | 'UNSUPPORTED_CAPABILITY' |
  'STORAGE_UNAVAILABLE' | 'NOT_FOUND' | 'INVALID_PARAMS' | 'CONFLICT' | 'LIMIT_REACHED' |
  'MEMBER_CONFIG_UNAVAILABLE' | 'USER_CANCELLED';

export type SavedTeamsToolPort = (
  context: LiziMcpSessionContext & { sessionId: string },
  request: SavedTeamsToolRequest,
  signal?: AbortSignal,
) => Promise<
  | { ok: true; teams: readonly OrcaSavedTeam[]; activeTeamId?: string; labels?: readonly string[]; assertCurrent?(): void; assertReplayCurrent?(): void; checkRevision?(): Promise<boolean>; isTeamCurrent?(id: string): Promise<boolean> }
  | { ok: false; errorCode: SavedTeamsToolErrorCode; message: string }
>;

export function registerSavedTeamsTools(
  registry: XdtHelperToolRegistry,
  call: SavedTeamsToolPort,
  getContext: () => LiziMcpSessionContext,
): void {
  const invoke = async (request: SavedTeamsToolRequest, signal?: AbortSignal) => {
    const context = getContext();
    if (!context.sessionId) return errorPayload('CAPABILITY_NOT_AVAILABLE', '无法识别调用任务。');
    if (context.vendorOptions?.orcaRole === 'worker') {
      return errorPayload('PERMISSION_DENIED', '只有账号持有者的任务可以使用常用团队。');
    }
    const result = await call({ ...context, sessionId: context.sessionId }, request, signal);
    if (!result.ok) return errorPayload(result.errorCode, result.message);
    if (request.kind === 'delete') return okPayload({ saved_team_id: request.id });
    return request.kind === 'list'
      ? okPayload({ saved_teams: result.teams.map(toToolTeam) })
      : okPayload({ saved_team: toToolTeam(result.teams[0]!) });
  };
  registry.register({
    name: 'list_saved_teams', category: 'control',
    description: '列出当前账号在这台任务宿主上的常用团队，包括 ID、revision 和成员设置。可用成员的 role、agent、model 和 effort 与 list_workers 对照，effort 可能缺省。\n失败码: NOT_FOUND / PERMISSION_DENIED / CAPABILITY_NOT_AVAILABLE / HOST_NOT_READY / TASK_UNAVAILABLE / OWNER_SCOPE_CHANGED / UNSUPPORTED_CAPABILITY / STORAGE_UNAVAILABLE。\n注: 按 ID 选择；有同名条目时，先问用户选哪一条。拿到 ID 后，用户要使用这条常用团队时，可把 ID 传给 start_team 或 create_workers 的 saved_team_id。',
    inputShape: { saved_team_id: nonBlank.optional().describe('只读取这个确切 ID；省略则列出全部。') },
    handler: ({ saved_team_id }, signal) => invoke({ kind: 'list', ...(saved_team_id ? { id: saved_team_id } : {}) }, signal),
  });
  registry.register({
    name: 'save_team', category: 'control',
    description: '保存或更新当前账号在这台任务宿主上的常用团队。\n失败码: CONFLICT / LIMIT_REACHED / INVALID_PARAMS / MEMBER_CONFIG_UNAVAILABLE / NOT_FOUND / PERMISSION_DENIED / CAPABILITY_NOT_AVAILABLE / HOST_NOT_READY / TASK_UNAVAILABLE / OWNER_SCOPE_CHANGED / UNSUPPORTED_CAPABILITY / STORAGE_UNAVAILABLE。\n注: 仅在用户要求保存或更新常用团队时调用。只保存成员配置，不保存任务、附件或对话；保存当前团队时，成员权限一律记为「跟随默认」。改名和覆盖必须提供确切 ID 与 expected_revision，不按名称匹配。保存不会开启团队、创建成员或派活。',
    inputShape: {
      name: name.optional().describe('新增或改名时的名称；覆盖成员时省略。'),
      saved_team_id: nonBlank.optional().describe('改名或覆盖时的确切 ID。'),
      expected_revision: revision.optional().describe('读取该条目时看到的 revision。'),
      members: z.array(member).min(1).max(MAX_ORCA_TEAM_FAVORITE_MEMBERS).optional().describe('要保存的成员配置。'),
      use_current_team: z.literal(true).optional().describe('保存当前团队成员时传 true，不与 members 同用。'),
      worker_ids: z.array(nonBlank).min(1).max(MAX_ORCA_TEAM_FAVORITE_MEMBERS).optional()
        .describe('只保存当前团队中的这些 Worker，按给定 ID 顺序；不与 members 同用。'),
    },
    handler: async ({ name: requestedName, saved_team_id, expected_revision, members, use_current_team, worker_ids }, signal) => {
      const invalid = () => errorPayload('INVALID_PARAMS', '新增需要名称和成员；改名或覆盖须同时提供 ID 和 revision，并且每次只改名称或成员。');
      if ((members && (use_current_team || worker_ids)) || (worker_ids && new Set(worker_ids).size !== worker_ids.length)) return invalid();
      const source = use_current_team || worker_ids ? { source: 'current' as const, workerIds: worker_ids } : members?.map(toMember);
      if (saved_team_id === undefined && expected_revision === undefined) {
        return requestedName && source ? invoke({ kind: 'add', name: requestedName, members: source }, signal) : invalid();
      }
      if (saved_team_id === undefined || expected_revision === undefined || Boolean(requestedName) === Boolean(source)) return invalid();
      const target = { id: saved_team_id, expectedRevision: expected_revision };
      return requestedName
        ? invoke({ kind: 'rename', ...target, name: requestedName }, signal)
        : invoke({ kind: 'overwrite', ...target, members: source! }, signal);
    },
  });
  registry.register({
    name: 'delete_saved_team', category: 'control',
    description: '删除当前账号在这台任务宿主上的一条常用团队。\n失败码: CONFLICT / NOT_FOUND / USER_CANCELLED / PERMISSION_DENIED / CAPABILITY_NOT_AVAILABLE / HOST_NOT_READY / TASK_UNAVAILABLE / OWNER_SCOPE_CHANGED / UNSUPPORTED_CAPABILITY / STORAGE_UNAVAILABLE。\n注: 仅在用户明确要求删除某一条时调用。必须提供确切 ID 与 expected_revision，不按名称匹配；revision 变化时，重新读取并确认目标。删除不影响正在运行的团队、成员或文件。',
    inputShape: {
      saved_team_id: nonBlank.describe('要删除的确切 ID。'),
      expected_revision: revision.describe('读取该条目时看到的 revision。'),
    },
    handler: ({ saved_team_id, expected_revision }, signal) =>
      invoke({ kind: 'delete', id: saved_team_id, expectedRevision: expected_revision }, signal),
  });
}
