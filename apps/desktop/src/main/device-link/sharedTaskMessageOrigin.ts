import { readMessageSourceGroup } from '@cindy/maker-shared/message-source';
import {
  readMemoryReadReceipts,
  redactMemoryReadReceiptsForSharedGuest,
} from '@cindy/maker-shared/memory-reads';
import { queueItemVisibleText } from '@cindy/maker-shared/queue';
import { restoreSentAttachmentRefs } from '../maker-ipc/localAttachmentRefs.js';
import { projectMcpAppHistory } from '../mcp-apps/history.js';

const HOOK_SCHEDULE_ID_PREFIX = 'hook:';

const GUEST_HIDDEN_META_KEYS = ['autoReviewUserText', 'botTaskCoordinationInput', 'agentFacingWireContent', 'sourceDevice', 'sourcePlugin', 'sourceGroup', 'dispatchRoute'] as const;

function redactOriginForSharedGuest(origin: Record<string, unknown>): Record<string, unknown> | null {
  if (origin.kind === 'session') return { kind: 'session' };
  if (origin.kind === 'scheduler') {
    if (typeof origin.scheduleId === 'string' && origin.scheduleId.startsWith(HOOK_SCHEDULE_ID_PREFIX)) {
      return origin.scheduleId === HOOK_SCHEDULE_ID_PREFIX && Object.keys(origin).length === 2
        ? null
        : { kind: 'scheduler', scheduleId: HOOK_SCHEDULE_ID_PREFIX };
    }
    return Object.keys(origin).some((key) => key !== 'kind') ? { kind: 'scheduler' } : null;
  }
  if (origin.kind === 'orca' && ('senderSessionId' in origin || 'senderMessageClientId' in origin)) {
    const orcaRest = { ...origin };
    delete orcaRest.senderSessionId;
    delete orcaRest.senderMessageClientId;
    return orcaRest;
  }
  return null;
}

export function redactMessageOriginForSharedGuest(agentMeta: unknown): unknown {
  if (!agentMeta || typeof agentMeta !== 'object' || Array.isArray(agentMeta)) return agentMeta;
  const meta = agentMeta as Record<string, unknown>;
  const hidden = GUEST_HIDDEN_META_KEYS.some((key) => key in meta);
  const rest: Record<string, unknown> = { ...meta };
  for (const key of GUEST_HIDDEN_META_KEYS) delete rest[key];
  let memoryReadsRedacted = false;
  if ('memoryReads' in meta) {
    const raw = readMemoryReadReceipts(meta.memoryReads);
    const visible = redactMemoryReadReceiptsForSharedGuest(meta.memoryReads);
    if (!Array.isArray(meta.memoryReads) || visible.length !== meta.memoryReads.length || visible.length !== raw.length) {
      memoryReadsRedacted = true;
      if (visible.length > 0) rest.memoryReads = visible;
      else delete rest.memoryReads;
    }
  }
  const origin = meta.origin;
  const redactedOrigin = origin && typeof origin === 'object' && !Array.isArray(origin)
    ? redactOriginForSharedGuest(origin as Record<string, unknown>)
    : null;
  if (redactedOrigin) return { ...rest, origin: redactedOrigin };
  return hidden || memoryReadsRedacted ? rest : agentMeta;
}

export function redactMessageRowForSharedGuest<T>(message: T): T {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return message;
  const record = message as Record<string, unknown>;
  let agentMeta = redactMessageOriginForSharedGuest(record.agentMeta);
  let content = projectMcpAppHistory(record.content,
    !!record.agentMeta && typeof record.agentMeta === 'object' &&
    (record.agentMeta as Record<string, unknown>).mcpApp === true);
  if (record.role === 'agent_switch') {
    const serialized = typeof content === 'string';
    let parsed: unknown = content;
    if (serialized) {
      try { parsed = JSON.parse(content as string); } catch { parsed = null; }
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'attribution' in parsed) {
      const { attribution: _privateAttribution, ...visible } = parsed as Record<string, unknown>;
      content = serialized ? JSON.stringify(visible) : visible;
    }
  }
  if (record.role === 'assistant' && readMessageSourceGroup(record.agentMeta)) {
    agentMeta = { ...(agentMeta as Record<string, unknown>), explicitDelivery: true };
  }
  return agentMeta === record.agentMeta && content === record.content
    ? message : ({ ...record, agentMeta, content } as T);
}

function redactNavRailAutomationOriginForSharedGuest(
  origin: Record<string, unknown>,
): Record<string, unknown> | null {
  if (origin.kind === 'scheduler') {
    if (typeof origin.scheduleId === 'string' && origin.scheduleId.startsWith(HOOK_SCHEDULE_ID_PREFIX)) {
      return origin.scheduleId === HOOK_SCHEDULE_ID_PREFIX && Object.keys(origin).length === 2
        ? null
        : { kind: 'scheduler', scheduleId: HOOK_SCHEDULE_ID_PREFIX };
    }
    return Object.keys(origin).some((key) => key !== 'kind') ? { kind: 'scheduler' } : null;
  }
  if (origin.kind === 'session') {
    if (origin.orca === true) {
      const next: Record<string, unknown> = { kind: 'session', orca: true };
      if (typeof origin.orcaSenderLabel === 'string') next.orcaSenderLabel = origin.orcaSenderLabel;
      if (origin.orcaAutoBridge === true) next.orcaAutoBridge = true;
      if (typeof origin.orcaAutoBridgeBatchCount === 'number') {
        next.orcaAutoBridgeBatchCount = origin.orcaAutoBridgeBatchCount;
      }
      const sameLength = Object.keys(next).length === Object.keys(origin).length;
      const sameValues = sameLength && Object.keys(next).every((key) => origin[key] === next[key]);
      return sameValues ? null : next;
    }
    return Object.keys(origin).some((key) => key !== 'kind') ? { kind: 'session' } : null;
  }
  return null;
}

export function redactNavRailEntryForSharedGuest<T>(entry: T): T {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const record = entry as Record<string, unknown>;
  const rawSender = record.sender;
  if (!rawSender || typeof rawSender !== 'object' || Array.isArray(rawSender)) return entry;
  const sender = rawSender as Record<string, unknown>;
  const hasHiddenDevice = 'sourceDevice' in sender;
  const hasHiddenPlugin = 'sourcePlugin' in sender;
  const origin = sender.automationOrigin;
  const redactedOrigin =
    origin && typeof origin === 'object' && !Array.isArray(origin)
      ? redactNavRailAutomationOriginForSharedGuest(origin as Record<string, unknown>)
      : null;
  if (!hasHiddenDevice && !hasHiddenPlugin && !redactedOrigin) return entry;
  const nextSender: Record<string, unknown> = { ...sender };
  delete nextSender.sourceDevice;
  delete nextSender.sourcePlugin;
  if (hasHiddenPlugin) delete nextSender.hookSource;
  if (redactedOrigin) nextSender.automationOrigin = redactedOrigin;
  return { ...record, sender: nextSender } as T;
}

function orcaGuestVisibleText(entry: Record<string, unknown>, origin: Record<string, unknown>): string {
  if (typeof origin.displayText === 'string') return origin.displayText;
  const persisted = typeof entry.persistedContent === 'string' ? entry.persistedContent : '';
  if (persisted) {
    try {
      const content = (JSON.parse(persisted) as { content?: unknown })?.content;
      if (typeof content === 'string') return content;
    } catch { }
    return persisted;
  }
  return typeof entry.text === 'string' ? entry.text : '';
}

export function redactQueueItemForSharedGuest<T>(item: T): T {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
  const original = item as Record<string, unknown>;
  let entry = restoreSentAttachmentRefs(original);
  if ('sourceDevice' in entry || 'sourcePlugin' in entry || 'botTaskCoordination' in entry) {
    entry = { ...entry };
    delete entry.sourceDevice;
    delete entry.sourcePlugin;
    delete entry.botTaskCoordination;
  }
  const origin = entry.origin;
  if (!origin || typeof origin !== 'object' || Array.isArray(origin)) {
    return (entry === original ? item : entry) as T;
  }
  const typed = origin as Record<string, unknown>;
  if (typed.kind === 'session') {
    const visible = queueItemVisibleText(entry);
    return {
      ...entry,
      text: visible,
      origin: { kind: 'session', senderSessionId: '', displayText: visible },
    } as T;
  }
  const redactedOrigin = redactOriginForSharedGuest(typed);
  if (typed.kind === 'scheduler') {
    const visible = queueItemVisibleText(entry);
    if (visible !== entry.text || redactedOrigin) {
      return { ...entry, text: visible, ...(redactedOrigin ? { origin: redactedOrigin } : {}) } as T;
    }
  }
  if (typed.kind === 'orca') {
    const visible = orcaGuestVisibleText(entry, typed);
    if (visible !== entry.text || redactedOrigin) {
      return { ...entry, text: visible, ...(redactedOrigin ? { origin: redactedOrigin } : {}) } as T;
    }
  }
  if (redactedOrigin) return { ...entry, origin: redactedOrigin } as T;
  return (entry === original ? item : entry) as T;
}

export function redactInputProjectionForSharedGuest<T>(projection: T): T {
  if (!projection || typeof projection !== 'object' || Array.isArray(projection)) return projection;
  const record = projection as Record<string, unknown>;
  let changed = 'unsentInputs' in record;
  const next: Record<string, unknown> = { ...record };
  delete next.unsentInputs;
  if (Array.isArray(record.pendingQueue)) {
    const pendingQueue = record.pendingQueue.map((item: unknown) =>
      redactQueueItemForSharedGuest(item),
    );
    if (pendingQueue.some((item, index) => item !== (record.pendingQueue as unknown[])[index])) {
      next.pendingQueue = pendingQueue;
      changed = true;
    }
  }
  const recovery = record.recovery;
  if (recovery && typeof recovery === 'object' && !Array.isArray(recovery) && 'item' in recovery) {
    const item = (recovery as { item: unknown }).item;
    const redacted = redactQueueItemForSharedGuest(item);
    if (redacted !== item) {
      next.recovery = { ...(recovery as Record<string, unknown>), item: redacted };
      changed = true;
    }
  }
  return changed ? (next as T) : projection;
}

export function restoreSentAttachmentRefsInReply<T>(reply: T): T {
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return reply;
  let changed = false;
  const restore = (item: unknown): unknown => {
    const restored = restoreSentAttachmentRefs(item);
    changed ||= restored !== item;
    return restored;
  };
  const wrapped = (entry: unknown): unknown =>
    entry && typeof entry === 'object' && 'item' in entry
      ? { ...entry, item: restore((entry as { item: unknown }).item) }
      : entry;
  const next: Record<string, unknown> = { ...(reply as Record<string, unknown>) };
  if (Array.isArray(next.pendingQueue)) next.pendingQueue = next.pendingQueue.map(restore);
  if (Array.isArray(next.unsentInputs)) next.unsentInputs = next.unsentInputs.map(wrapped);
  if (next.recovery) next.recovery = wrapped(next.recovery);
  return changed ? (next as T) : reply;
}

export function redactSessionRowForSharedGuest<T>(session: T): T {
  if (!session || typeof session !== 'object' || Array.isArray(session)) return session;
  const record = session as Record<string, unknown>;
  const hasOrigin = record.createdBySession != null;
  const hasOrcaLead = record.orcaRemoteLead != null;
  const hasModelGroupBinding = 'modelGroupBinding' in record || 'modelGroupCurrentBinding' in record;
  const hasLastRouteChange = 'runtimeLastRouteChange' in record;
  if (!hasOrigin && !hasOrcaLead && !hasModelGroupBinding && !hasLastRouteChange) return session;
  const next: Record<string, unknown> = { ...record };
  if (hasOrigin) next.createdBySession = null;
  if (hasOrcaLead) next.orcaRemoteLead = null;
  if (hasModelGroupBinding) {
    delete next.modelGroupBinding;
    delete next.modelGroupCurrentBinding;
  }
  if (hasLastRouteChange) delete next.runtimeLastRouteChange;
  return next as T;
}

export function redactSharedGuestPush(channel: string, payload: unknown): unknown {
  if (channel === 'maker:input:projection') return redactInputProjectionForSharedGuest(payload);
  if (channel === 'local-db:sessions:created' && payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>;
    if ('session' in record) {
      const redacted = redactSessionRowForSharedGuest(record.session);
      return redacted === record.session ? payload : { ...record, session: redacted };
    }
    return redactSessionRowForSharedGuest(payload);
  }
  if (channel === 'local-db:sessions:patched' && payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>;
    if ('patch' in record) {
      const redacted = redactSessionRowForSharedGuest(record.patch);
      return redacted === record.patch ? payload : { ...record, patch: redacted };
    }
    return payload;
  }
  if (
    channel !== 'local-db:messages:created' ||
    !payload ||
    typeof payload !== 'object' ||
    !('message' in payload)
  ) {
    return payload;
  }
  const message = (payload as { message: unknown }).message;
  const redacted = redactMessageRowForSharedGuest(message);
  return redacted === message
    ? payload
    : { ...(payload as Record<string, unknown>), message: redacted };
}
