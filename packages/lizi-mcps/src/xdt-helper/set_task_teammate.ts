import { z } from 'zod';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { ControlResult, LiziMcpSessionContext } from '../types.js';
import { stringArrayParam } from './_array-param.js';
import { errorPayload, okPayload } from './_payload.js';

const MAX_BATCH_SIZE = 50;

export type SetTaskTeammateCallback = (params: {
  callerSessionId?: string;
  sessionIds: string[];
  teammateId: string | null;
}) => Promise<ControlResult<{
  botId: string | null;
  updatedSessionIds: string[];
  unchangedSessionIds: string[];
}, string>>;

export interface SetTaskTeammateDeps {
  getSessionContext: () => LiziMcpSessionContext;
  setTaskTeammate: SetTaskTeammateCallback;
}

const DESCRIPTION = [
  '把存量本机普通任务挂靠到指定伙伴名下，或传 teammate_id=null 取消挂靠并恢复为普通任务（最多一次 50 个）。',
  '挂靠后：该任务在 list_tasks 中会标出 ownerBotId 并进入对应伙伴名下任务视图（scope="mine" / teammate_id）与桌面伙伴工作台，且原对话历史与所在项目目录不变。',
  '挂靠后该伙伴可检索此任务的历史记录。',
  '仅支持本机普通任务（desktop / plugin）；不支持伙伴原生对话/渠道/群聊、协同 Worker、伙伴专属工作区内的任务、由其他伙伴发起创建的任务或带设备前缀的远端任务。',
  '写操作固定走逐次确认。',
].join('\n');

export function registerSetTaskTeammateTool(
  registry: XdtHelperToolRegistry,
  deps: SetTaskTeammateDeps,
): void {
  registry.register({
    name: 'set_task_teammate',
    category: 'control',
    description: DESCRIPTION,
    inputShape: {
      teammate_id: z
        .string()
        .trim()
        .min(1)
        .max(128)
        .nullable()
        .describe('目标伙伴 ID（来自 list_teammates 或 list_agents，不带设备前缀）；传 null 取消挂靠并恢复为普通任务。'),
      session_ids: stringArrayParam(z.array(z.string().trim().min(1).max(128)).min(1).max(MAX_BATCH_SIZE))
        .optional()
        .describe(`要挂靠或取消挂靠的本机普通任务 ID 列表（最多 ${MAX_BATCH_SIZE} 个）；省略表示当前任务。`),
    },
    handler: async ({ teammate_id, session_ids }) => {
      const ctx = deps.getSessionContext();
      if (ctx.remoteHostId) {
        return errorPayload('LOCAL_SESSION_REQUIRED', '仅支持在本机 Cindy 任务中调用，不支持 SSH 远端任务。');
      }
      if (!ctx.sessionId && ctx.hostCaller?.kind !== 'plugin') {
        return errorPayload('NO_SESSION_CONTEXT', '当前调用未绑定有效的本机 Cindy 任务。');
      }
      const targetIds = session_ids ?? (ctx.sessionId ? [ctx.sessionId] : null);
      if (!targetIds || targetIds.length === 0) {
        return errorPayload('INVALID_ARGS', '缺少当前任务上下文时必须传入 session_ids。');
      }
      const result = await deps.setTaskTeammate({
        ...(ctx.sessionId ? { callerSessionId: ctx.sessionId } : {}),
        sessionIds: targetIds,
        teammateId: teammate_id,
      });
      if (!result.ok) {
        return errorPayload(result.errorCode, result.message);
      }
      return okPayload({
        teammate_id: result.botId,
        updated_session_ids: result.updatedSessionIds,
        unchanged_session_ids: result.unchangedSessionIds,
      });
    },
  });
}
