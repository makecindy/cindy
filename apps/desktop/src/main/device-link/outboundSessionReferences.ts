/**
 * 控制端出方向会话引用解析。
 *
 * queued item 中的 deviceId 是相对控制端 renderer 的地址，不能交给被控端
 * 再解释。这里在越过 device-link 前由控制端 main 仅对未内联的原始 `?message=`
 * 锚点读取目标单条消息并固化快照；普通会话链接与已内联消息芯片直接透传正文，
 * 不走 side-channel 快照。
 */
import { collectInlineMessageReferenceKeys } from '@cindy/maker-shared/agent-input-projection';
import {
  extractSessionRefDevices,
  reconcileSessionRefsForText,
  sanitizeSessionRefDevices,
  selectSessionRefsForHydration,
  type AgentInputQueuedMessage,
  type AgentInputTextEditOpts,
} from '../../shared/agentInputQueue.js';
import { createLogger } from '../logger.js';
import { resolveSessionReferences } from '../maker-ipc/sessionReferenceResolver.js';

export interface OutboundSessionReferenceRewriteOptions {
  /** Target device receiving the Device Link IPC invoke. */
  targetDeviceId?: string;
  /** Controller device sending the invoke; used to qualify controller-local references. */
  selfDeviceId?: string | null;
}

const QUEUED_CHANNELS = new Set(['maker:input:enqueue', 'maker:input:steer', 'maker:input:update-content']);
const log = createLogger('device-link:session-reference');

function usesTargetStoredSnapshot(channel: string, args: unknown[], item: AgentInputQueuedMessage): boolean {
  if (channel !== 'maker:input:steer') return false;
  const opts = args[2];
  return (
    !!opts &&
    typeof opts === 'object' &&
    !Array.isArray(opts) &&
    (opts as { removeFromQueue?: unknown }).removeFromQueue === true &&
    item.sessionRefs !== undefined &&
    item.trustedSessionReferenceContexts === undefined
  );
}

/** 是否需要在发送前确认目标端能消费可信引用快照。 */
export function outboundSessionReferencesRequested(channel: string, args: unknown[]): boolean {
  if (channel === 'maker:input:update-text') {
    return Array.isArray(args[3]) && args[3].length > 0;
  }
  if (!QUEUED_CHANNELS.has(channel)) return false;
  const itemIndex = channel === 'maker:input:update-content' ? 2 : 1;
  const item = args[itemIndex];
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const queued = item as AgentInputQueuedMessage;
  if (usesTargetStoredSnapshot(channel, args, queued)) return false;
  const refs = queued.sessionRefs;
  return Array.isArray(refs) && refs.length > 0;
}

/** Preserve user-authored text while removing every trusted-reference side channel. */
export function stripOutboundSessionReferenceSideChannels(
  channel: string,
  args: unknown[],
): unknown[] {
  if (channel === 'maker:input:update-text') {
    if (!Array.isArray(args[3])) return args;
    const next = [...args];
    next[3] = [];
    next[4] = [];
    return next;
  }
  if (!QUEUED_CHANNELS.has(channel)) return args;
  const itemIndex = channel === 'maker:input:update-content' ? 2 : 1;
  const item = args[itemIndex];
  if (!item || typeof item !== 'object' || Array.isArray(item)) return args;
  const nextItem: AgentInputQueuedMessage = { ...(item as AgentInputQueuedMessage) };
  delete nextItem.sessionRefs;
  delete nextItem.trustedSessionReferenceContexts;
  delete nextItem.sessionReferencesRequireTrustedSnapshot;
  const next = [...args];
  next[itemIndex] = nextItem;
  return next;
}

function computeOutboundSessionRefDevices(
  queued: Pick<AgentInputQueuedMessage, 'text' | 'sessionRefs' | 'sessionRefDevices'>,
  options?: OutboundSessionReferenceRewriteOptions,
): Record<string, string> | undefined {
  const existing = sanitizeSessionRefDevices(queued.sessionRefDevices);
  const targetDeviceId = options?.targetDeviceId?.trim() || undefined;
  const selfDeviceId = options?.selfDeviceId?.trim() || undefined;
  const allRefs = reconcileSessionRefsForText(
    queued.text,
    queued.sessionRefs,
    existing ? (id) => existing[id] : undefined,
  );
  if (allRefs.length === 0) {
    // Preserve explicit non-target hints only when no text links could be parsed (e.g. unit fixtures).
    if (!existing) return undefined;
    const filtered: Record<string, string> = {};
    let count = 0;
    for (const [sessionId, deviceId] of Object.entries(existing)) {
      if (targetDeviceId && deviceId === targetDeviceId) continue;
      filtered[sessionId] = deviceId;
      count += 1;
    }
    return count > 0 ? filtered : undefined;
  }
  const qualified = allRefs
    .map((ref) => {
      if (ref.messageClientId) return null;
      const originDeviceId = ref.deviceId ?? selfDeviceId;
      if (!originDeviceId) return null;
      // A reference that lives on the target device itself is local there.
      if (targetDeviceId && originDeviceId === targetDeviceId) return null;
      return { sessionId: ref.sessionId, deviceId: originDeviceId };
    })
    .filter((ref): ref is { sessionId: string; deviceId: string } => ref !== null);
  return extractSessionRefDevices(qualified);
}

export async function rewriteOutboundSessionReferences(
  channel: string,
  args: unknown[],
  options?: OutboundSessionReferenceRewriteOptions,
): Promise<unknown[]> {
  if (channel === 'maker:input:update-text') {
    const next = [...args];
    if (typeof args[2] === 'string') {
      const editOpts = args[5] as AgentInputTextEditOpts | undefined;
      const devices = computeOutboundSessionRefDevices({ text: args[2], sessionRefDevices: editOpts?.sessionRefDevices }, options);
      if (devices || editOpts?.sessionRefDevices) next[5] = { ...editOpts, sessionRefDevices: devices ?? {} };
    }
    if (!Array.isArray(args[3])) return next[5] !== args[5] ? next : args;
    const refs = args[3] as AgentInputQueuedMessage['sessionRefs'];
    const hydratable = selectSessionRefsForHydration(refs);
    if (hydratable.length === 0) {
      next[3] = [];
      next[4] = [];
      return next;
    }
    try {
      const contexts = await resolveSessionReferences(hydratable);
      if (contexts.length !== hydratable.length) {
        return stripOutboundSessionReferenceSideChannels(channel, next);
      }
      next[3] = hydratable;
      next[4] = contexts;
    } catch (error) {
      // Preserve the edited text, but do not ask the target to trust an
      // unresolved controller-side reference or reject the whole edit.
      log.warn('session reference enrichment skipped; sending raw link text', {
        channel,
        referenceCount: hydratable.length,
        error: error instanceof Error ? error.message : String(error),
      });
      return stripOutboundSessionReferenceSideChannels(channel, next);
    }
    return next;
  }
  if (!QUEUED_CHANNELS.has(channel)) return args;
  const itemIndex = channel === 'maker:input:update-content' ? 2 : 1;
  const item = args[itemIndex];
  if (!item || typeof item !== 'object' || Array.isArray(item)) return args;
  const queued = item as AgentInputQueuedMessage;
  if (usesTargetStoredSnapshot(channel, args, queued)) return args;
  const nextItem: AgentInputQueuedMessage = { ...queued };
  // renderer 永远不能夹带可信正文；无论是否有 refs 都先清掉。
  delete nextItem.trustedSessionReferenceContexts;
  const outboundRefDevices = computeOutboundSessionRefDevices(queued, options);
  if (outboundRefDevices) nextItem.sessionRefDevices = outboundRefDevices;
  else delete nextItem.sessionRefDevices;
  const next = [...args];
  next[itemIndex] = nextItem;
  const inlineMessageKeys = collectInlineMessageReferenceKeys(queued.agentReferences);
  const hydratable = selectSessionRefsForHydration(queued.sessionRefs, inlineMessageKeys);
  if (hydratable.length === 0) {
    delete nextItem.sessionRefs;
    delete nextItem.sessionReferencesRequireTrustedSnapshot;
    return next;
  }
  try {
    const contexts = await resolveSessionReferences(hydratable, { inlineMessageKeys });
    if (contexts.length !== hydratable.length) {
      return stripOutboundSessionReferenceSideChannels(channel, next);
    }
    nextItem.sessionRefs = hydratable;
    nextItem.trustedSessionReferenceContexts = contexts;
  } catch (error) {
    // The raw deep link remains in `text`.  Dropping both side-channel
    // fields keeps the target from reinterpreting a foreign session id in
    // its own account while still letting the Agent handle the link.
    log.warn('session reference enrichment skipped; sending raw link text', {
      channel,
      referenceCount: hydratable.length,
      error: error instanceof Error ? error.message : String(error),
    });
    return stripOutboundSessionReferenceSideChannels(channel, next);
  }
  return next;
}
