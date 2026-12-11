import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { z } from 'zod';

import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { LiziMcpSessionContext } from '../types.js';
import type { XdtHelperHistoryDeps } from './_history_types.js';
import { resolveHistoryScope } from './_history_scope.js';
import { errorPayload, okPayload } from './_payload.js';

export type OpenSessionResult =
  | { ok: true; sessionId: string; title?: string }
  | { ok: false; errorCode: string; message: string };

export interface OpenSessionDeps {
  getSessionContext(): LiziMcpSessionContext;
  history?: Pick<XdtHelperHistoryDeps, 'resolveSessionScope' | 'sessionUrl'>;
  openSession(params: {
    sessionId: string;
    deviceId: string | null;
    callerSessionId?: string;
  }): Promise<OpenSessionResult>;
}

const DESCRIPTION =
  `在当前电脑的 ${BRAND_NAME} 桌面主窗口中打开并切换到指定的可见任务或伙伴对话（与语音通话 open_task 对齐）。` +
  '支持本机任务 ID 或同账号其他电脑的 deviceId::sessionId（来自 list_tasks / list_sessions）。' +
  '只切换界面导航，不发送消息、不修改任务状态。无桌面窗口的宿主（如无界面云主机）不提供本工具。';

function parseSessionTarget(raw: string): { deviceId: string | null; sessionId: string } | null {
  const value = raw.trim();
  if (!value || value.length > 512) return null;
  const split = value.indexOf('::');
  if (split < 0) return { deviceId: null, sessionId: value };
  const deviceId = value.slice(0, split).trim();
  const sessionId = value.slice(split + 2).trim();
  if (!deviceId || !sessionId || sessionId.includes('::')) return null;
  return { deviceId: deviceId === 'local' ? null : deviceId, sessionId };
}

export function registerOpenSessionTool(
  registry: XdtHelperToolRegistry,
  deps: OpenSessionDeps,
): void {
  registry.register({
    name: 'open_session',
    category: 'control',
    description: DESCRIPTION,
    inputShape: {
      session_id: z
        .string()
        .min(1)
        .max(512)
        .describe('要打开的任务 ID；另一台电脑上的任务传 deviceId::sessionId（来自 list_tasks / list_sessions）。'),
    },
    handler: async ({ session_id }) => {
      const parsed = parseSessionTarget(session_id);
      if (!parsed) {
        return errorPayload('INVALID_ARGS', `session_id 格式无效: "${session_id}"`);
      }
      const ctx = deps.getSessionContext();
      if (!ctx.sessionId && ctx.hostCaller?.kind !== 'plugin') {
        return errorPayload(
          'NO_SESSION_CONTEXT',
          `无法识别当前任务上下文；请确认由 ${BRAND_NAME} 任务调用。`,
        );
      }
      if (deps.history?.resolveSessionScope) {
        const scope = await resolveHistoryScope(
          deps.history as XdtHelperHistoryDeps,
          deps.getSessionContext,
          [parsed.deviceId ? `${parsed.deviceId}::${parsed.sessionId}` : parsed.sessionId],
        );
        if (!scope.ok) return errorPayload(scope.errorCode, scope.message);
        if (scope.sessionIds !== null && (parsed.deviceId !== null || scope.deniedSessionIds.length > 0)) {
          return errorPayload('HISTORY_SCOPE_DENIED', '该任务不在当前可访问范围内。');
        }
      }
      const result = await deps.openSession({
        sessionId: parsed.sessionId,
        deviceId: parsed.deviceId,
        callerSessionId: ctx.sessionId,
      });
      if (!result.ok) {
        if (result.errorCode === 'HOST_NOT_READY') {
          return errorPayload(
            'HOST_NOT_READY',
            `${BRAND_NAME} 桌面窗口或本地数据库尚未就绪，请稍后重试。`,
          );
        }
        return errorPayload(result.errorCode, result.message);
      }
      const qualified = parsed.deviceId ? `${parsed.deviceId}::${result.sessionId}` : result.sessionId;
      return okPayload({
        opened: true,
        session_id: qualified,
        ...(result.title ? { title: result.title } : {}),
        ...(deps.history?.sessionUrl ? { sessionUrl: deps.history.sessionUrl(qualified) } : {}),
      });
    },
  });
}
