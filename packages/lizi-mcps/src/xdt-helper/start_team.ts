import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { z } from 'zod';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { ControlResult } from '../lizi_xdtHelperMcpServer.js';
import { runWorkerCreationBatch, type WorkerBatchContext } from './create_workers.js';
import type { CreateWorkerDeps } from './create_worker.js';
import { savedTeamBatchMembers, savedTeamCreationInput, validSavedTeamSize, type SavedTeamLookup } from '../orca/savedTeamCreation.js';
import { okPayload, errorPayload } from './_payload.js';

export interface StartTeamDeps {
  sessionId: string | undefined;
  vendorOptions: Record<string, unknown> | undefined;
  getSessionContext?: () => {
    sessionId?: string;
    vendorOptions?: Record<string, unknown>;
  };
  savedTeam?: { lookup: SavedTeamLookup; batch: CreateWorkerDeps & WorkerBatchContext };
  startTeam: (params: {
    leadSessionId: string;
    workerPermissionMode?: 'auto' | 'bypassPermissions';
    savedTeam?: { assertCurrent(): void };
  }) => Promise<
    ControlResult<{
      teamId: string;
      workerPermissionMode: 'auto' | 'bypassPermissions';
      reused?: boolean;
    }, 'USER_CANCELLED' | 'CONFIRM_TIMEOUT' | 'ALREADY_ENABLED'>
  >;
}

const DESCRIPTION =
  '为当前 session 创建 orca team, 进入多 worker 协同模式。' +
  '失败码: LEAD_NOT_SUPPORTED / WORKER_CANNOT_NEST / ALREADY_ENABLED / USER_CANCELLED / CONFIRM_TIMEOUT。' +
  'worker_permission_mode 可选:auto(Auto-review)或 bypassPermissions(Full access);省略时若当前 Lead 本身处于完全访问(bypassPermissions)则默认 bypassPermissions,否则沿用上次 Worker 创建偏好。没有保存过偏好时默认 bypassPermissions,但这只是可选初始值,可以显式选择 auto;手动选择后继续沿用该选择。当前 session 已是 Lead 时,必须显式指定模式才能更新默认值。' +
  '显式指定后,它会成为 UI 与 agent tool 后续创建 Worker 的共同默认权限;不改变 Lead 自己的权限。从 auto 升级到 bypassPermissions 时,若 Lead 本身不是完全访问,主机会等待用户确认;取消或超时不会更新偏好、也不会开启 team。' +
  '注:start_team 开启的是 session 级、持久、UI 可见的多 worker 协同。若用户要的是一个 subagent(一次性、用完即弃的子任务执行体),请用你自己的原生 subagent 机制(如 Codex 的 spawn_agent、Claude Code 的 Task 工具),不要为此 start_team 开协同。' +
  'Orca 协同永远不是 subagent 的替代品;你没有原生 subagent 机制时,如实告知用户并请他决定,不要拿 Orca 顶替,也不要自己起进程冒充。';

const SAVED_TEAM_DESCRIPTION = '\n注: 用户要用常用团队开启协同时，传入 list_saved_teams 返回的 saved_team_id。可同时传 expected_revision；找不到模板或版本冲突时不会开启协同。协同已开启时，请改用 create_workers。协同开启后按模板顺序创建成员；已创建的成员会保留，请按回执如实报告成功数量和逐项失败原因。模板只创建成员，不派发任务；成员建好后，有具体任务再派。仍须通过现有权限、目录和成员审批；模板里的 Full access 不代表用户已授权。';

export function registerStartTeamTool(
  registry: XdtHelperToolRegistry,
  deps: StartTeamDeps,
): void {
  registry.register({
    name: 'start_team',
    category: 'control',
    description: DESCRIPTION + (deps.savedTeam ? SAVED_TEAM_DESCRIPTION : ''),
    inputShape: {
      ...(deps.savedTeam ? savedTeamCreationInput : {}),
      worker_permission_mode: z
        .enum(['auto', 'bypassPermissions'])
        .optional()
        .describe(
          'Worker 创建默认权限。省略时沿用已保存偏好；没有保存过偏好时初始为 bypassPermissions，但可显式选择 auto，手动选择后 UI 与后续 create_worker/create_workers 都沿用该模式。当前 session 已是 Lead 时须显式指定才能更新默认值。',
        ),
    },
    handler: async ({ worker_permission_mode, saved_team_id, expected_revision }, signal) => {
      const ctx = deps.getSessionContext?.() ?? deps;
      if (!ctx.sessionId) {
        return errorPayload(
          'LEAD_NOT_SUPPORTED',
          `当前 MCP 调用没有绑定 ${BRAND_NAME} session, 无法作为 Lead 启动协同。`,
        );
      }
      const role = ctx.vendorOptions?.orcaRole;
      if (role === 'worker') {
        return errorPayload(
          'WORKER_CANNOT_NEST',
          'start_team 是 Orca worker 协同入口,不是 subagent 入口。若用户明确要求 subagent / 子代理,请使用你自己的原生 subagent 机制(如 Codex 的 spawn_agent、Claude Code 的 Task/Agent 工具),不要使用 Orca start_team / create_worker。没有原生 subagent 机制时如实告知用户,Orca 协同不是它的替代品。',
        );
      }
      if (role === 'lead' && worker_permission_mode === undefined && saved_team_id === undefined) {
        return errorPayload(
          'ALREADY_ENABLED',
          '当前 session 已是 Lead, 已有 active workflow。',
        );
      }

      if (expected_revision !== undefined && saved_team_id === undefined) {
        return errorPayload('INVALID_PARAMS', 'expected_revision 只能与 saved_team_id 一起传。');
      }
      const alreadyEnabled = () => errorPayload('ALREADY_ENABLED', '当前协同已开启，请使用 create_workers。');
      let template: Extract<Awaited<ReturnType<SavedTeamLookup>>, { ok: true }> | undefined;
      if (typeof saved_team_id === 'string' && deps.savedTeam) {
        if (role === 'lead') return alreadyEnabled();
        const found = await deps.savedTeam.lookup(saved_team_id, typeof expected_revision === 'number' ? expected_revision : undefined, signal);
        if (!found.ok) return errorPayload(found.errorCode, found.message);
        if (found.activeTeamId) return alreadyEnabled();
        if (!validSavedTeamSize(found.team)) return errorPayload('INVALID_PARAMS', '常用团队必须有 1–20 位成员。');
        template = found;
      }

      const result = await deps.startTeam({
        leadSessionId: ctx.sessionId,
        workerPermissionMode: worker_permission_mode,
        ...(template ? { savedTeam: { assertCurrent: template.assertCurrent } } : {}),
      });
      if (!result.ok) {
        if (template && result.errorCode === 'ALREADY_ENABLED') return alreadyEnabled();
        if (
          result.errorCode === 'HOST_NOT_READY' ||
          result.errorCode === 'USER_CANCELLED' ||
          result.errorCode === 'CONFIRM_TIMEOUT'
        ) {
          return errorPayload(result.errorCode, result.message);
        }
        return errorPayload('INTERNAL', result.message);
      }

      if (template && deps.savedTeam) {
        if (result.reused) return alreadyEnabled();
        return runWorkerCreationBatch(deps.savedTeam.batch, ctx.sessionId, savedTeamBatchMembers(template, result.teamId), {
          team_id: result.teamId, worker_permission_mode: result.workerPermissionMode, reused: false,
        });
      }
      return okPayload({
        team_id: result.teamId,
        worker_permission_mode: result.workerPermissionMode,
        reused: result.reused === true,
      });
    },
  });
}
