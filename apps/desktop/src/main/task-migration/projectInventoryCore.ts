import { PROJECT_OMISSION_KINDS, type ProjectOmissions } from '@cindy/device-link';
import type { DbClient } from '../localDb/client/DbClient.js';

interface Task {
  id: string;
  status: string;
  workingDir: string;
  orcaRole: string | null;
  updatedAt: number;
  source: string;
  companion: number;
  remote: number;
  remoteModel: number;
  agentKind: string;
  model: string | null;
}

export interface ProjectInventory {
  sessions: number;
  workers: number;
  omitted: ProjectOmissions;
}

export function listProjectTasks(db: Pick<DbClient, 'query'>, roots: string[]) {
  const slots = roots.map(() => '?').join(',');
  return db.query<Task>(
    `SELECT id, status, working_dir AS workingDir, orca_role AS orcaRole, updated_at AS updatedAt, source,
       EXISTS(SELECT 1 FROM bot_session_links b WHERE b.session_id=sessions.id) AS companion,
       (remote_host_id IS NOT NULL) AS remote, (agent_device_id IS NOT NULL) AS remoteModel,
       agent_kind AS agentKind, model
     FROM sessions WHERE workspace_kind='project' AND status <> 'deleted'
       AND (project_dir IN (${slots}) OR working_dir IN (${slots})) ORDER BY id`,
    [...roots, ...roots],
  );
}

const detachable = new Set([
  'feishu',
  'slack',
  'telegram',
  'x',
  'discord',
  'discord-hook',
  'wechat',
  'dingtalk',
  'wecom',
  'wecom-hook',
  'dingtalk-hook',
  'imessage',
  'scheduler',
  'plugin',
  'plugin-page',
  'bot',
]);

export function isProjectHistorySource(source: string) {
  return source === 'desktop' || source === 'shared' || detachable.has(source);
}

export function exclusion(task: Task, projectHistory = false, projectReplay = false): keyof ProjectOmissions | undefined {
  if (
    projectHistory &&
    !task.remote &&
    (!task.remoteModel || projectReplay) &&
    ['active', 'archived'].includes(task.status) &&
    isProjectHistorySource(task.source)
  )
    return;
  if (task.companion || task.source === 'bot') return 'companion';
  if (task.remote || task.remoteModel) return 'remote';
  if (task.source === 'feishu') return 'feishu';
  if (task.source === 'plugin' || task.source === 'plugin-page') return 'plugin';
  if (task.source === 'scheduler') return 'scheduler';
  if (!['desktop', 'shared'].includes(task.source) || !['active', 'archived'].includes(task.status))
    return 'other';
}

export function projectInventory(tasks: Task[], packed: Set<string>, replay = false): ProjectInventory {
  const omitted: ProjectOmissions = {};
  let workers = 0;
  for (const task of tasks) {
    const worker = task.orcaRole === 'worker';
    if (worker) workers++;
    if (packed.has(task.id)) continue;
    const attempted = replay && task.remoteModel && !exclusion(task, true, true);
    const kind = worker ? 'worker' : (attempted ? 'exportFailed' : exclusion(task) ?? 'exportFailed');
    omitted[kind] = (omitted[kind] ?? 0) + 1;
  }
  return { sessions: tasks.length - workers, workers, omitted };
}

export function matchesInventory(inventory: ProjectInventory, groups: number, members: number) {
  const { sessions, workers, omitted } = inventory;
  if (
    !Number.isSafeInteger(sessions) ||
    !Number.isSafeInteger(workers) ||
    !omitted ||
    typeof omitted !== 'object' ||
    Array.isArray(omitted)
  )
    return false;
  let missing = 0;
  for (const [kind, count] of Object.entries(omitted)) {
    if (
      !PROJECT_OMISSION_KINDS.some((name) => name === kind) ||
      !Number.isSafeInteger(count) ||
      count <= 0
    )
      return false;
    if (kind !== 'worker') missing += count;
  }
  return sessions === groups + missing && workers === members - groups + (omitted.worker ?? 0);
}
