import { readMessageSourceGroup } from '@cindy/maker-shared/message-source';
import {
  readMemoryReadReceipts,
  redactMemoryReadReceiptsForSharedGuest,
} from '@cindy/maker-shared/memory-reads';
import { queueItemVisibleText } from '@cindy/maker-shared/queue';
import { projectMcpAppHistory } from '../mcp-apps/history.js';

const HOOK_SCHEDULE_ID_PREFIX = 'hook:';

const GUEST_HIDDEN_META_KEYS = ['autoReviewUserText', 'botTaskCoordinationInput', 'agentFacingWireContent', 'sourceDevice', 'sourcePlugin', 'sourceGroup', 'dispatchRoute'] as const;

function redactOriginForSharedGuest(origin: Record<string, unknown>): Record<string, unknown> | null {
  if (origin.kind === 'session') return { kind: 'session' };
  if (origin.kind === 'scheduler') {
    // Hook 渠道消息复用 scheduler 形态（scheduleId 为 `hook:<连接>`）：只保留 `hook:` 前缀，
    // 访客端据此仍显示渠道而不是「由自动化发送」，连接 id 与名字不下发。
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

/**
 * 共享任务访客只能直接访问被共享的这一个任务（docs/product-rules/shared-task-mode.md）。
 * 消息来源（agentMeta.origin）里指向房主其它任务或伙伴的身份——来源任务 id、标题、
 * 伙伴 id / 名字、Orca 发送方任务——都不属于访客可见范围，投递给访客前一律剥掉。
 * 任务来源降级为不带身份的 `{ kind: 'session' }`，访客端显示不可点击的「由其他任务发送」；
 * 自动化来源只保留 `{ kind: 'scheduler' }`（去掉 scheduleId / scheduleName / runId），
 * 访客端显示不可点击的「由自动化发送」；Hook 渠道消息只保留 `scheduleId: 'hook:'`，
 * 访客端仍显示渠道。
 *
 * 房主的设备（sourceDevice）与插件（sourcePlugin）同样不属于访客可见范围，一律不下发。
 * `agentFacingWireContent` 是主机内部的 Agent 原文副本（只用于上下文溢出后重放），
 * 访客端从不使用，一律不下发。
 */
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

/** Strip private attribution and MCP App data from message rows; never mutate stored history. */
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
  // Preserve independent reply visibility without disclosing source identity
  // or sealing unrelated prose in the canonical model turn.
  if (record.role === 'assistant' && readMessageSourceGroup(record.agentMeta)) {
    agentMeta = { ...(agentMeta as Record<string, unknown>), explicitDelivery: true };
  }
  return agentMeta === record.agentMeta && content === record.content
    ? message : ({ ...record, agentMeta, content } as T);
}

/** Orca 队列条目的访客可见正文：优先 origin.displayText（已去 worker_id），回退解析 {orcaSource,content} 信封。 */
function orcaGuestVisibleText(entry: Record<string, unknown>, origin: Record<string, unknown>): string {
  if (typeof origin.displayText === 'string') return origin.displayText;
  const persisted = typeof entry.persistedContent === 'string' ? entry.persistedContent : '';
  if (persisted) {
    try {
      const content = (JSON.parse(persisted) as { content?: unknown })?.content;
      if (typeof content === 'string') return content;
    } catch { /* persisted 本身就是可见正文 */ }
    return persisted;
  }
  return typeof entry.text === 'string' ? entry.text : '';
}

/**
 * 排队条目的访客视图。任务来源条目里，发给 Agent 的 `text` 与 `origin.displayText`
 * 可能带来源身份，访客只能拿到落库可见正文（`persistedContent`，带附件时是
 * `{text, images, files}` 信封里的 text）；来源降级为不带 id / 标题 / 伙伴的任务来源。
 * 自动化来源只保留 kind（Hook 渠道只保留 `hook:` 前缀），`text` 换成可见正文；Orca 来源
 * 去掉发送方任务 id，`text` 也换成可见正文（批次 agent text 含 worker_id，不下发）；
 * 房主的设备 / 插件来源不下发。
 * 无需改动时返回原引用。
 */
export function redactQueueItemForSharedGuest<T>(item: T): T {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
  const original = item as Record<string, unknown>;
  let entry = original;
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
    // 自动化条目的 `text` 是发给 Agent 的原文，带 `[Scheduled run context]`（含自动化名字与
    // schedule_id）等只给 Agent 的内容；访客只拿落库可见正文。
    const visible = queueItemVisibleText(entry);
    if (visible !== entry.text || redactedOrigin) {
      return { ...entry, text: visible, ...(redactedOrigin ? { origin: redactedOrigin } : {}) } as T;
    }
  }
  if (typed.kind === 'orca') {
    // Orca 的 text 是发给 Agent 的原文（批次保留 worker_id 供 Lead 路由）；访客只拿可见正文。
    const visible = orcaGuestVisibleText(entry, typed);
    if (visible !== entry.text || redactedOrigin) {
      return { ...entry, text: visible, ...(redactedOrigin ? { origin: redactedOrigin } : {}) } as T;
    }
  }
  if (redactedOrigin) return { ...entry, origin: redactedOrigin } as T;
  return (entry === original ? item : entry) as T;
}

/**
 * 排队快照（maker:input:projection 推送 / maker:input:get-projection 读取）的访客视图：
 * 待发送队列与失败恢复项（`recovery.item`）里的每个条目都经
 * {@link redactQueueItemForSharedGuest}。无需改动时返回原引用。
 */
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

/** Strip private session-level provenance (originating task / remote Orca Lead / smart routing / route history) for shared-task guests. */
export function redactSessionRowForSharedGuest<T>(session: T): T {
  if (!session || typeof session !== 'object' || Array.isArray(session)) return session;
  const record = session as Record<string, unknown>;
  const hasOrigin = record.createdBySession != null;
  const hasOrcaLead = record.orcaRemoteLead != null;
  const hasModelGroupBinding = 'modelGroupBinding' in record;
  const hasLastRouteChange = 'runtimeLastRouteChange' in record;
  if (!hasOrigin && !hasOrcaLead && !hasModelGroupBinding && !hasLastRouteChange) return session;
  const next: Record<string, unknown> = { ...record };
  if (hasOrigin) next.createdBySession = null;
  if (hasOrcaLead) next.orcaRemoteLead = null;
  if (hasModelGroupBinding) delete next.modelGroupBinding;
  if (hasLastRouteChange) delete next.runtimeLastRouteChange;
  return next as T;
}

/** 推往共享任务访客的单帧 payload：按 channel 套用对应的来源脱敏。 */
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
