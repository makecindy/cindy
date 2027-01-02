import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import type { TaskActionDispatchReceipt } from './taskActionAuthorization.js';

export type DispatchReceiptStatus = 'done' | 'failed' | 'blocked';

export const DISPATCH_RECEIPT_STATUSES: readonly DispatchReceiptStatus[] = ['done', 'failed', 'blocked'];

const RECEIPT_ROUTE_ARG_KEYS: ReadonlySet<string> = new Set([
  'target_session_id',
  'message',
  'delivery',
  'silent',
  'receipt_status',
]);

type DispatchReplySource = Partial<Pick<AgentInputQueuedMessage,
  'origin' | 'sourcePlugin' | 'botTaskCoordination' | 'sharedTaskAuthor' | 'feishuGuestScope' | 'channelGuestInput'
  | 'directSessionRecovery'>>;

export function dispatchReplyTargetOf(item: DispatchReplySource | null | undefined): string | undefined {
  const origin = item?.origin;
  if (!item || origin?.kind !== 'session') return undefined;
  const sender = origin.senderSessionId;
  if (!sender || sender.includes('::')) return undefined;
  if (origin.dispatchReceipt || origin.replyUnavailable || origin.groupReplyUnavailable || origin.groupThread || origin.groupRequest || origin.pluginReply) {
    return undefined;
  }
  if (
    item.sourcePlugin
    || item.botTaskCoordination
    || item.sharedTaskAuthor
    || item.feishuGuestScope
    || item.channelGuestInput
    || item.directSessionRecovery
  ) {
    return undefined;
  }
  return sender;
}

export function readDispatchReceiptStatus(value: unknown): DispatchReceiptStatus | undefined {
  return typeof value === 'string' && (DISPATCH_RECEIPT_STATUSES as readonly string[]).includes(value)
    ? value as DispatchReceiptStatus
    : undefined;
}

export function localSendToSessionTarget(call: { server: string; tool: string; args: unknown }): string | undefined {
  if (call.server !== 'cindy_helper' || call.tool !== 'send_to_session') return undefined;
  const value = (call.args as Record<string, unknown> | null)?.target_session_id;
  if (typeof value !== 'string' || value.length === 0) return undefined;
  const target = value.startsWith('local::') ? value.slice('local::'.length) : value;
  return target.length > 0 && !target.includes('::') && !target.includes('://') ? target : undefined;
}

export function resolveSendToSessionDispatchReceipt(
  call: { server: string; tool: string; args: unknown },
  dispatcherSessionId: string | undefined,
): TaskActionDispatchReceipt | undefined {
  if (!dispatcherSessionId || localSendToSessionTarget(call) !== dispatcherSessionId) return undefined;
  const args = call.args;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;
  const record = args as Record<string, unknown>;
  const status = readDispatchReceiptStatus(record.receipt_status);
  return { targetSessionId: dispatcherSessionId, ...(status ? { status } : {}) };
}

export function isReceiptRouteEligibleArgs(args: unknown): boolean {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  return Object.keys(args).every((key) => RECEIPT_ROUTE_ARG_KEYS.has(key));
}
