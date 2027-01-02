import type { GatewayVideoBillingTarget } from './gatewayMediaBillingCore.js';
import type { GatewayVideoBillingProjection } from './gatewayVideoSettlementHeader.js';
import type { GatewayVideoSettlementBinding } from './gatewayVideoSettlementRecord.js';

export type VideoSettlementTask = Pick<GatewayVideoSettlementBinding, 'owner' | 'taskId' | 'gatewayOrigin' | 'pollPath'>;

export interface VideoSettlementObserver {
  register(binding: GatewayVideoSettlementBinding, projection: GatewayVideoBillingProjection): Promise<boolean>;
  observe(task: VideoSettlementTask, projection: GatewayVideoBillingProjection): Promise<void>;
}

let desktopObserver: VideoSettlementObserver | undefined;

export function bindVideoSettlementObserver(observer: VideoSettlementObserver): void {
  desktopObserver = observer;
}

export function getVideoSettlementObserver(): VideoSettlementObserver | undefined {
  return desktopObserver;
}

const TASK_QUERY_TEMPLATE = /^[A-Za-z0-9_.-]{1,64}=\{taskId\}$/;

function isTaskQueryTemplate(template: string): boolean {
  const split = template.indexOf('?');
  const pathname = template.slice(0, split);
  return !/[\\?#]/.test(pathname) && !pathname.includes('{taskId}') && TASK_QUERY_TEMPLATE.test(template.slice(split + 1));
}

export function videoSettlementTask(input: {
  owner: string | null;
  baseUrl: string;
  path: string;
  method: 'GET' | 'POST';
  taskId: string;
  model: string;
}): VideoSettlementTask | null {
  if (!input.owner || input.method !== 'GET' || !input.taskId || !input.path.includes('{taskId}')) return null;
  const taskQuery = input.path.includes('?');
  if (taskQuery && !isTaskQueryTemplate(input.path)) return null;
  try {
    const base = new URL(input.baseUrl);
    const path = input.path.replaceAll('{taskId}', encodeURIComponent(input.taskId))
      .replaceAll('{model}', encodeURIComponent(input.model));
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password ||
        !path.startsWith('/') || path.startsWith('//') || (!taskQuery && /[\\?#]/.test(path))) return null;
    const url = new URL(path, base.origin);
    if (url.origin !== base.origin || url.pathname + url.search !== path) return null;
    return { owner: input.owner, taskId: input.taskId, gatewayOrigin: base.origin, pollPath: path };
  } catch {
    return null;
  }
}

export function videoSettlementBinding(task: VideoSettlementTask, target: GatewayVideoBillingTarget): GatewayVideoSettlementBinding | null {
  if (!target.db || target.dbOwnerId !== task.owner) return null;
  return { ...task, model: target.model, providerName: target.providerName, sessionId: target.sessionId,
    userClientId: target.userClientId, scheduleId: target.scheduleId, createdAt: target.createdAt };
}
