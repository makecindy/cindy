import type { PluginTaskRequest } from '../../shared/pluginTasks.js';
import type { getMessagesForHistory } from '../localDb/chatHistoryReader.js';
import { PluginTaskError, type PluginTaskService } from './pluginTaskService.js';

export async function readPluginTaskMessages(
  pluginId: string,
  request: Extract<PluginTaskRequest, { kind: 'readMessages' }>,
  deps: {
    service: Pick<PluginTaskService, 'captureImAdmission' | 'readLaneTask' | 'get' | 'getRun'>;
    assertAccountCurrent(): void;
    drainPersistQueue(): Promise<unknown>;
    readHistory: typeof getMessagesForHistory;
  },
) {
  const { service } = deps;
  const scoped = request.lane && await service.captureImAdmission(pluginId, request.lane, request.taskId);
  const assertReadTask = () => scoped
    ? service.readLaneTask(pluginId, request.taskId, scoped.admission)
    : service.get(pluginId, request.taskId);
  await assertReadTask();
  deps.assertAccountCurrent();
  let cursor: { createdAt: number; id: string; rowid?: number } | null = null;
  if (request.after) {
    try {
      cursor = JSON.parse(request.after);
      if (!cursor || typeof cursor.id !== 'string' || !Number.isSafeInteger(cursor.createdAt)
        || (cursor.rowid !== undefined && !Number.isSafeInteger(cursor.rowid))) throw new Error('Invalid cursor');
    } catch { throw new PluginTaskError('INVALID_REQUEST', 'Invalid message cursor'); }
  }
  const canonical = scoped?.admission.target === 'canonical';
  const progressRun = request.progressForRun
    ? await service.getRun(pluginId, request.progressForRun, request.lane) : undefined;
  if (canonical && !progressRun) throw new PluginTaskError('PERMISSION_DENIED', 'Canonical history requires a plugin run');
  if (progressRun && progressRun.taskId !== request.taskId) throw new PluginTaskError('TASK_NOT_FOUND', 'Run does not belong to this task');
  await deps.drainPersistQueue();
  deps.assertAccountCurrent();
  const page = await deps.readHistory({ sessionIds: [request.taskId], workdir: null, fromMs: progressRun?.acceptedAt ?? null, toMs: null,
    pluginProgressInputId: progressRun?.inputMessageId,
    pluginOutputMessageId: canonical && progressRun?.status === 'completed' ? progressRun.outputMessageId : undefined,
    agentKind: null, roles: null, includeRewound: false, limit: request.limit ?? 50, cursor, order: 'asc' });
  await assertReadTask();
  deps.assertAccountCurrent();
  return { ...(progressRun ? { progressForRun: progressRun.runId } : {}),
    items: page.items.map(({ id, clientId, role, content, createdAt }) => ({ id: clientId ?? id, role, content, createdAt })),
    nextCursor: page.nextCursor ? JSON.stringify(page.nextCursor) : null };
}
