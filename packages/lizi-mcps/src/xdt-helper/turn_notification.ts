import { BRAND_NAME } from '@cindy/maker-shared/branding';

import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { ControlResult, LiziMcpSessionContext } from '../types.js';
import { errorPayload, okPayload } from './_payload.js';

export type TurnNotificationMode = 'notify' | 'silent';

export type SetCurrentTurnNotificationResult = ControlResult<
  {
    sessionId: string;
    mode: TurnNotificationMode;
  },
  'NOT_FOUND'
>;

export interface TurnNotificationCallbacks {
  setCurrentTurnNotification(params: {
    sessionId: string;
    mode: TurnNotificationMode;
  }): Promise<SetCurrentTurnNotificationResult> | SetCurrentTurnNotificationResult;
}

export interface TurnNotificationDeps extends TurnNotificationCallbacks {
  getSessionContext: () => LiziMcpSessionContext;
}

const SILENCE_DESCRIPTION =
  `把当前 ${BRAND_NAME} 任务正在执行的这一轮（turn）标记为静默：本轮正常完成后不发桌面/灵动岛/飞书/手机完成通知、不播放提示音、不亮未读绿点、不顶置任务列表，也不把任务放进收件箱「待处理」（对话记录照常保留）。` +
  '适用于普通任务、跨任务派发（send_to_session）、协同模式 Lead 收到无需惊动用户的 Worker 回报、伙伴任务以及定时任务（同步静默当前定时 run）。' +
  '只作用于当前调用任务，无需传任何参数。失败、中断或需要用户交互（权限审批、提问、计划确认、代输入）时静默自动失效，仍会正常提醒用户。';

const NOTIFY_DESCRIPTION =
  `恢复当前 ${BRAND_NAME} 任务正在执行的这一轮（turn）的正常完成提醒：本轮完成后照常推送完成通知、亮未读绿点并进入收件箱「待处理」（取消静默新建任务的自动归档，并唤醒已稍后处理的任务）。` +
  '适用于由 silent=true 触发的静默轮次（send_to_session / send_to_lead / silentWhenIdle 定时任务）在检查后发现需要用户关注的结果，或撤回本轮此前调用的 silence_current_turn。只作用于当前调用任务，无需传任何参数。';

export function registerTurnNotificationTools(
  registry: XdtHelperToolRegistry,
  deps: TurnNotificationDeps,
): void {
  const handle = async (mode: TurnNotificationMode) => {
    const ctx = deps.getSessionContext();
    if (!ctx.sessionId && ctx.hostCaller?.kind === 'plugin') {
      return errorPayload(
        'UNSUPPORTED_CAPABILITY',
        'This tool only controls the calling task turn; plugins have none.',
      );
    }
    if (!ctx.sessionId) {
      return errorPayload(
        'NO_SESSION_CONTEXT',
        `当前 MCP 调用没有绑定 ${BRAND_NAME} session，无法调整当前轮次的通知状态。`,
      );
    }

    const result = await deps.setCurrentTurnNotification({
      sessionId: ctx.sessionId,
      mode,
    });
    if (!result.ok) {
      if (result.errorCode === 'HOST_NOT_READY') {
        return errorPayload(
          'HOST_NOT_READY',
          `${BRAND_NAME} 主进程会话服务尚未就绪。请告知用户稍等几秒后重试。`,
        );
      }
      return errorPayload(result.errorCode, result.message);
    }

    return okPayload({
      session_id: result.sessionId,
      mode: result.mode,
      ...(result.mode === 'silent' ? { silenced: true } : { notified: true }),
    });
  };

  registry.register({
    name: 'silence_current_turn',
    category: 'control',
    description: SILENCE_DESCRIPTION,
    inputShape: {},
    handler: () => handle('silent'),
  });

  registry.register({
    name: 'notify_current_turn',
    category: 'control',
    description: NOTIFY_DESCRIPTION,
    inputShape: {},
    handler: () => handle('notify'),
  });
}
