import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { z } from 'zod';

import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { LiziMcpSessionContext } from '../types.js';
import { stringArrayParam } from './_array-param.js';
import { errorPayload, okPayload } from './_payload.js';

const MAX_BATCH_SIZE = 50;

export interface CompleteSessionItem {
  sessionId: string;
  title: string | null;
  workingDir: string | null;
  mode: 'handled' | 'archived';
  inboxHandledAt?: string | null;
}

export type CompleteSessionsResult =
  | { ok: true; changed: CompleteSessionItem[] }
  | {
      ok: false;
      errorCode: string;
      message: string;
      changed: CompleteSessionItem[];
      failedSessionId?: string;
      remainingSessionIds?: string[];
    };

export interface CompleteSessionsDeps {
  getSessionContext(): LiziMcpSessionContext;
  completeSessions(params: {
    deviceId: string | null;
    sessionIds: string[];
    callerSessionId?: string;
  }): Promise<CompleteSessionsResult>;
}

const DESCRIPTION =
  `批量将 ${BRAND_NAME} 任务在收件箱里标记「完成」，与界面收件箱「完成」按钮同一规则：` +
  '普通无 worktree 任务会归档（可逆、不删数据，可用 unarchive_sessions 恢复）；' +
  '带 worktree、已置顶、绑定 IM 或绑定启用中自动化的任务保持活跃、不归档也不回收工作目录，改为写入已处理时间移出「待处理」（带 worktree 与绑定 IM 任务移入「已完成」，有新消息时自动回到「待处理」）。' +
  '如果某条任务在提交前有新活动到达，会返回 PRECONDITION_FAILED 留在待处理中避免误清。' +
  '每批 1–50 个本机任务或同一台远程电脑的 deviceId::sessionId（来自 list_tasks / list_sessions），不能混传多台电脑；普通任务不能归档当前调用任务本身。' +
  '本机与远程均按顺序写入，首次失败即停止并返回已完成、失败及未执行项；REMOTE_RESULT_UNKNOWN 表示失败项可能已生效，先查询状态再决定是否重试。' +
  '失败码: NOT_FOUND / PRECONDITION_FAILED / NO_SESSION_CONTEXT / HOST_NOT_READY / INVALID_ARGS / REMOTE_*。';

function parseTarget(raw: string): { deviceId: string | null; sessionId: string } | null {
  const value = raw.trim();
  if (!value) return null;
  const split = value.indexOf('::');
  if (split < 0) return { deviceId: null, sessionId: value };
  const deviceId = value.slice(0, split).trim();
  const sessionId = value.slice(split + 2).trim();
  if (!deviceId || !sessionId || sessionId.includes('::')) return null;
  return { deviceId: deviceId === 'local' ? null : deviceId, sessionId };
}

export function registerCompleteSessionsTool(
  registry: XdtHelperToolRegistry,
  deps: CompleteSessionsDeps,
): void {
  registry.register({
    name: 'complete_sessions',
    category: 'control',
    description: DESCRIPTION,
    inputShape: {
      session_ids: stringArrayParam(z.array(z.string().min(1)).min(1).max(MAX_BATCH_SIZE)).describe(
        `同一台电脑的 session id 列表；远程用 deviceId::sessionId（来自 list_tasks / list_sessions）。一次最多 ${MAX_BATCH_SIZE} 个。`,
      ),
    },
    handler: async ({ session_ids }) => {
      const ctx = deps.getSessionContext();
      if (!ctx.sessionId && ctx.hostCaller?.kind !== 'plugin') {
        return errorPayload(
          'NO_SESSION_CONTEXT',
          `无法识别当前任务上下文；请确认由 ${BRAND_NAME} 任务调用。`,
        );
      }
      const seen = new Set<string>();
      const ids: string[] = [];
      let deviceId: string | null | undefined;
      for (const raw of session_ids) {
        const parsed = parseTarget(raw);
        if (!parsed) {
          return errorPayload('INVALID_ARGS', `session_ids 包含非法任务 ID: "${raw}"`);
        }
        if (deviceId === undefined) deviceId = parsed.deviceId;
        else if (deviceId !== parsed.deviceId) {
          return errorPayload('INVALID_ARGS', '一次调用只能操作同一台电脑上的任务，请按电脑分批调用。');
        }
        if (!seen.has(parsed.sessionId)) {
          seen.add(parsed.sessionId);
          ids.push(parsed.sessionId);
        }
      }
      if (ids.length === 0) {
        return errorPayload('INVALID_ARGS', 'session_ids 不能为空。');
      }
      const targetDeviceId = deviceId ?? null;
      const result = await deps.completeSessions({
        deviceId: targetDeviceId,
        sessionIds: ids,
        callerSessionId: ctx.sessionId,
      });
      const qualify = (id: string) => (targetDeviceId ? `${targetDeviceId}::${id}` : id);
      const changed = result.changed.map((item) => ({
        session_id: qualify(item.sessionId),
        title: item.title,
        working_dir: item.workingDir,
        mode: item.mode,
        ...(item.inboxHandledAt !== undefined ? { inbox_handled_at: item.inboxHandledAt } : {}),
      }));
      if (!result.ok) {
        if (result.errorCode === 'HOST_NOT_READY' && changed.length === 0 && !targetDeviceId) {
          return errorPayload(
            'HOST_NOT_READY',
            `${BRAND_NAME} 本地数据库尚未就绪，请稍等几秒后重试。`,
          );
        }
        return errorPayload(result.errorCode, result.message, {
          partial: changed.length > 0 || result.errorCode === 'REMOTE_RESULT_UNKNOWN',
          changed,
          ...(result.failedSessionId && { failed_session_id: qualify(result.failedSessionId) }),
          ...(result.remainingSessionIds && {
            remaining_session_ids: result.remainingSessionIds.map(qualify),
          }),
        });
      }
      return okPayload({
        count: changed.length,
        changed,
      });
    },
  });
}
