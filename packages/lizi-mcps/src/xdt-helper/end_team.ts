import { BRAND_NAME } from '@cindy/maker-shared/branding';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { ControlResult } from '../lizi_xdtHelperMcpServer.js';
import { okPayload, errorPayload } from './_payload.js';

export interface EndTeamDeps {
  sessionId: string | undefined;
  vendorOptions: Record<string, unknown> | undefined;
  getSessionContext?: () => {
    sessionId?: string;
    vendorOptions?: Record<string, unknown>;
  };
  endTeam: (params: { leadSessionId: string; retryOnly?: boolean }) => Promise<ControlResult<{
    pendingWorkerArchives?: Array<{ workerId: string; status: 'archive_pending' }>;
  }, 'NOT_ENABLED'>>;
}

const DESCRIPTION =
  '结束当前 team, 归档所有 worker。Lead 自身保留可继续单 session 对话。' +
  '若 pending_worker_archives 列出待归档成员，可重试 end_team，或用原 worker_id 调 archive_worker。' +
  '失败码: LEAD_NOT_SUPPORTED / WORKER_CANNOT_DISABLE / NOT_ENABLED。';

export function registerEndTeamTool(
  registry: XdtHelperToolRegistry,
  deps: EndTeamDeps,
): void {
  registry.register({
    name: 'end_team',
    category: 'control',
    description: DESCRIPTION,
    inputShape: {},
    handler: async () => {
      const ctx = deps.getSessionContext?.() ?? deps;
      if (!ctx.sessionId) {
        return errorPayload(
          'LEAD_NOT_SUPPORTED',
          '当前 session 类型不支持作为 Lead, 没有可结束的 workflow。',
        );
      }
      const role = ctx.vendorOptions?.orcaRole;
      if (role === 'worker') {
        return errorPayload(
          'WORKER_CANNOT_DISABLE',
          'Worker 不能结束自己所在的 workflow。',
        );
      }
      const result = await deps.endTeam({ leadSessionId: ctx.sessionId, ...(role !== 'lead' ? { retryOnly: true } : {}) });
      if (!result.ok) {
        if (result.errorCode === 'HOST_NOT_READY') {
          return errorPayload('HOST_NOT_READY', `${BRAND_NAME} 主进程协同服务尚未就绪。`);
        }
        return errorPayload(result.errorCode === 'NOT_ENABLED' ? 'NOT_ENABLED' : 'INTERNAL', result.message);
      }

      const pending = result.pendingWorkerArchives;
      return okPayload(pending?.length ? {
        instruction: 'Workflow ended. Some Worker archives are pending. Retry end_team or archive_worker with the original worker_id.',
        pending_worker_archives: pending.map(({ workerId, status }) => ({ worker_id: workerId, status })),
      } : {
        instruction: 'Workflow ended. All workers have been archived.',
      });
    },
  });
}
