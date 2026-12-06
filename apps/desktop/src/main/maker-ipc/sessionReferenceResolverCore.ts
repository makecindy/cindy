/**
 * 会话引用解析器。
 *
 * 普通会话链接（无 `messageClientId`）只传递 sessionId，由模型按需调用
 * `get_task_digest` / `get_chat_history` 读取；已在正文内联的消息芯片
 * 同样不再重复注入。这里仅对未内联的原始 `?message=` 锚点读取那一条目标消息，
 * 整次用户请求共享约 8k token 的硬预算。
 */
import { DL_HISTORY_MESSAGES_CHANNEL } from '@cindy/device-link';
import { and, desc, eq, gt, inArray, isNull, type SQL } from 'drizzle-orm';
import type { getSelfDeviceId, remoteInvoke } from '../device-link/index.js';
import { getDbClient } from '../localDb/client/current.js';
import { messages, sessions } from '../localDb/schema.js';
import { messageToCamel } from '../localDb/mapper.js';
import { isSyntheticTriggerText } from '../../shared/interruptedTurn.js';
import {
  MAX_SESSION_REFERENCES,
  selectSessionRefsForHydration,
  serializeSessionReferencePayload,
  type AgentInputSessionRef,
  type AgentInputSessionReferenceContext,
  type AgentInputSessionReferenceMessage,
} from '../../shared/agentInputQueue.js';

/** The cross-device reads (the desktop: device-link/index.ts), passed in by the caller. */
export interface SessionReferenceRemotePorts {
  getSelfDeviceId: typeof getSelfDeviceId;
  invokeRemote: typeof remoteInvoke;
}

export { MAX_SESSION_REFERENCES };
export const MAX_REFERENCE_MESSAGES = 20;
export const MAX_REFERENCE_TOKENS = 8_000;
/** Per-reference budget for compact fallback summaries when a session lacks `cindy_helper` (~≤2KB). */
export const COMPACT_FALLBACK_REF_MAX_TOKENS = 512;
const COMPACT_FALLBACK_FETCH_LIMIT = 20;
const FINAL_REFERENCE_PAYLOAD_TOKENS = MAX_REFERENCE_TOKENS - 128;
const MAX_REFERENCE_ID_LENGTH = 256;
const MAX_REFERENCE_TITLE_LENGTH = 128;

const ALLOWED_ROLES = ['user', 'assistant'] as const;

export class SessionReferenceError extends Error {
  constructor(
    readonly code:
      | 'SESSION_REFERENCE_INVALID'
      | 'SESSION_REFERENCE_NOT_FOUND'
      | 'SESSION_REFERENCE_OFFLINE'
      | 'SESSION_REFERENCE_ACCESS_DENIED'
      | 'SESSION_REFERENCE_UNSUPPORTED',
    message: string,
  ) {
    super(`[${code}] ${message}`);
    this.name = 'SessionReferenceError';
  }
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (!part || typeof part !== 'object') return '';
        const record = part as Record<string, unknown>;
        return typeof record.text === 'string'
          ? record.text
          : typeof record.content === 'string'
            ? record.content
            : '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object') {
    const record = content as Record<string, unknown>;
    if (typeof record.text === 'string') return record.text;
    if (typeof record.content === 'string') return record.content;
  }
  return '';
}

function timestampToMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** 保守 token 估算：CJK/非 ASCII 按 1 token，ASCII 按约 4 字符 1 token。 */
export function estimateReferenceTokens(text: string): number {
  let wide = 0;
  let ascii = 0;
  for (const ch of text) {
    if (ch.charCodeAt(0) <= 0x7f) ascii += 1;
    else wide += 1;
  }
  return wide + Math.ceil(ascii / 4);
}

function sliceTailToTokenBudget(text: string, budget: number): string {
  if (budget <= 0) return '';
  if (estimateReferenceTokens(text) <= budget) return text;
  if (budget === 1) return '…';
  const payloadBudget = budget - 1;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateReferenceTokens(text.slice(text.length - mid)) <= payloadBudget) low = mid;
    else high = mid - 1;
  }
  return `…${text.slice(text.length - low)}`;
}

function fitAnchorToTokenBudget(
  anchor: AgentInputSessionReferenceMessage,
  tokenBudget: number,
): {
  messages: AgentInputSessionReferenceMessage[];
  usedTokens: number;
  truncated: boolean;
} {
  const anchorTokens = estimateReferenceTokens(anchor.content);
  if (anchorTokens <= tokenBudget) {
    return {
      messages: [anchor],
      usedTokens: anchorTokens,
      truncated: false,
    };
  }
  const content = sliceTailToTokenBudget(anchor.content, tokenBudget);
  return {
    messages: content ? [{ ...anchor, content }] : [],
    usedTokens: tokenBudget,
    truncated: true,
  };
}

/** Enforce the budget on the exact JSON that will be injected, including escaping and metadata. */
function fitSerializedPayloadBudget(
  input: readonly AgentInputSessionReferenceContext[],
): AgentInputSessionReferenceContext[] {
  const contexts = input.map((context) => ({
    ...context,
    messages: context.messages.map((message) => ({ ...message })),
  }));
  let tokens = estimateReferenceTokens(serializeSessionReferencePayload(contexts));
  while (tokens > FINAL_REFERENCE_PAYLOAD_TOKENS) {
    let targetContext: AgentInputSessionReferenceContext | undefined;
    let targetMessage: AgentInputSessionReferenceMessage | undefined;
    for (const context of contexts) {
      for (const message of context.messages) {
        if (message.content.length <= 1) continue;
        if (!targetMessage || message.content.length > targetMessage.content.length) {
          targetContext = context;
          targetMessage = message;
        }
      }
    }
    if (targetMessage) {
      const excess = tokens - FINAL_REFERENCE_PAYLOAD_TOKENS;
      const drop = Math.min(targetMessage.content.length - 1, Math.max(1, excess));
      targetMessage.content = `…${targetMessage.content.slice(drop + 1)}`;
      if (targetContext) targetContext.truncated = true;
    } else {
      const titled = contexts.find((context) => context.title);
      if (titled) delete titled.title;
      else {
        throw new SessionReferenceError(
          'SESSION_REFERENCE_INVALID',
          '任务引用元数据超过整次请求预算',
        );
      }
    }
    tokens = estimateReferenceTokens(serializeSessionReferencePayload(contexts));
  }
  return contexts;
}

function toReferenceMessage(row: Record<string, unknown>): AgentInputSessionReferenceMessage | null {
  if (!ALLOWED_ROLES.includes(String(row.role) as typeof ALLOWED_ROLES[number])) return null;
  const content = contentToText(row.content);
  if (!content.trim()) return null;
  if (
    row.role === 'user' &&
    ((row.agentMeta && typeof row.agentMeta === 'object' && !Array.isArray(row.agentMeta) &&
      (row.agentMeta as Record<string, unknown>).autoResume === true) ||
      isSyntheticTriggerText(content))
  ) {
    return null;
  }
  const createdAt = timestampToMs(row.createdAt);
  return {
    role: String(row.role) as 'user' | 'assistant',
    content,
    ...(Number.isFinite(createdAt) ? { createdAt } : {}),
  };
}

async function resolveLocalAnchor(
  ref: AgentInputSessionRef & { messageClientId: string },
  tokenBudget: number,
): Promise<{ context: AgentInputSessionReferenceContext; usedTokens: number }> {
  const db = getDbClient().drizzle;
  const [session] = await db
    .select({
      id: sessions.id,
      title: sessions.title,
      clearedAt: sessions.clearedAt,
    })
    .from(sessions)
    .where(eq(sessions.id, ref.sessionId))
    .limit(1);
  if (!session) {
    throw new SessionReferenceError('SESSION_REFERENCE_NOT_FOUND', `找不到本机任务 ${ref.sessionId}`);
  }
  const clearedAt = session.clearedAt ?? null;
  const visible: SQL<unknown>[] = [
    eq(messages.sessionId, ref.sessionId),
    eq(messages.clientId, ref.messageClientId),
    isNull(messages.rewindAt),
    inArray(messages.role, [...ALLOWED_ROLES]),
  ];
  if (clearedAt !== null) visible.push(gt(messages.createdAt, clearedAt));

  const [anchorRow] = await db
    .select()
    .from(messages)
    .where(and(...visible))
    .limit(1);
  const anchorMessage = anchorRow
    ? toReferenceMessage(messageToCamel(anchorRow) as unknown as Record<string, unknown>)
    : null;
  if (!anchorMessage) {
    throw new SessionReferenceError('SESSION_REFERENCE_NOT_FOUND', `找不到消息锚点 ${ref.messageClientId}`);
  }

  const fitted = fitAnchorToTokenBudget(anchorMessage, tokenBudget);
  return {
    context: {
      sessionId: ref.sessionId,
      ...(session.title?.trim() ? { title: session.title.trim().slice(0, MAX_REFERENCE_TITLE_LENGTH) } : {}),
      source: 'local',
      messageClientId: ref.messageClientId,
      messages: fitted.messages,
      range: 'around-anchor',
      messageCount: fitted.messages.length,
      truncated: fitted.truncated,
    },
    usedTokens: fitted.usedTokens,
  };
}

function remoteFailure(ref: AgentInputSessionRef, response: Awaited<ReturnType<typeof remoteInvoke>>): never {
  const code = response.ok === false ? response.error.code : 'UNKNOWN';
  const message = response.ok === false ? response.error.message : '未知错误';
  if (code === 'ACCESS_REVOKED' || code === 'REMOTE_DISABLED') {
    throw new SessionReferenceError('SESSION_REFERENCE_ACCESS_DENIED', `来源设备拒绝访问：${message}`);
  }
  if (code === 'CHANNEL_NOT_ALLOWED') {
    throw new SessionReferenceError('SESSION_REFERENCE_UNSUPPORTED', `来源设备版本不支持任务引用：${message}`);
  }
  if (
    code === 'DEVICE_OFFLINE' ||
    code === 'LINK_NOT_OPEN' ||
    code === 'INVOKE_TIMEOUT' ||
    code === 'NOT_CONNECTED' ||
    code === 'BACKPRESSURE'
  ) {
    throw new SessionReferenceError('SESSION_REFERENCE_OFFLINE', `来源设备 ${ref.deviceId} 当前不可用：${message}`);
  }
  if (code === 'PAYLOAD_TOO_LARGE') {
    throw new SessionReferenceError(
      'SESSION_REFERENCE_UNSUPPORTED',
      `任务 ${ref.sessionId} 的远程历史响应过大，无法安全引用：${message}`,
    );
  }
  throw new SessionReferenceError('SESSION_REFERENCE_NOT_FOUND', `无法读取任务 ${ref.sessionId}：${message}`);
}

function remoteRowsWereTrimmed(rows: readonly Record<string, unknown>[]): boolean {
  return rows.some((row) => {
    const agentMeta = row.agentMeta;
    return !!agentMeta && typeof agentMeta === 'object' && !Array.isArray(agentMeta) && (
      (agentMeta as Record<string, unknown>).remoteRowsTrimmed === true ||
      (agentMeta as Record<string, unknown>).remoteContentTruncated === true
    );
  });
}

async function resolveRemoteAnchor(
  remote: SessionReferenceRemotePorts,
  ref: AgentInputSessionRef & { messageClientId: string },
  tokenBudget: number,
): Promise<{ context: AgentInputSessionReferenceContext; usedTokens: number }> {
  if (!ref.deviceId) {
    throw new SessionReferenceError('SESSION_REFERENCE_NOT_FOUND', `任务 ${ref.sessionId} 没有在线来源设备`);
  }
  let sessionResponse: Awaited<ReturnType<typeof remoteInvoke>>;
  try {
    sessionResponse = await remote.invokeRemote(ref.deviceId, 'local-db:sessions:get', [ref.sessionId]);
  } catch (error) {
    throw new SessionReferenceError(
      'SESSION_REFERENCE_OFFLINE',
      `来源设备 ${ref.deviceId} 离线或连接不可用：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (sessionResponse.ok !== true) remoteFailure(ref, sessionResponse);
  if (!sessionResponse.result || typeof sessionResponse.result !== 'object') {
    throw new SessionReferenceError('SESSION_REFERENCE_NOT_FOUND', `来源设备上不存在任务 ${ref.sessionId}`);
  }
  const remoteSession = sessionResponse.result as Record<string, unknown>;
  const remoteClearedAt = timestampToMs(remoteSession.clearedAt);

  let anchorRows: Record<string, unknown>[];
  try {
    const anchorResponse = await remote.invokeRemote(ref.deviceId, 'local-db:messages:around-client-id', [
      ref.sessionId,
      ref.messageClientId,
      { radius: 0, contentCharLimit: 8_000 },
    ]);
    if (anchorResponse.ok !== true) remoteFailure(ref, anchorResponse);
    anchorRows = Array.isArray(anchorResponse.result)
      ? anchorResponse.result.filter((row): row is Record<string, unknown> =>
          !!row && typeof row === 'object' && !Array.isArray(row) && row.sessionId === ref.sessionId)
      : [];
  } catch (error) {
    if (error instanceof SessionReferenceError) throw error;
    throw new SessionReferenceError(
      'SESSION_REFERENCE_OFFLINE',
      `来源设备 ${ref.deviceId} 离线或连接不可用：${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const anchorRow = anchorRows.find((row) => row.clientId === ref.messageClientId);
  const anchorMessage = anchorRow ? toReferenceMessage(anchorRow) : null;
  const anchorCreatedAt = timestampToMs(anchorRow?.createdAt);
  if (
    !anchorMessage ||
    (remoteClearedAt !== undefined && (anchorCreatedAt === undefined || anchorCreatedAt <= remoteClearedAt))
  ) {
    throw new SessionReferenceError('SESSION_REFERENCE_NOT_FOUND', `找不到消息锚点 ${ref.messageClientId}`);
  }

  const sourceTruncated = remoteRowsWereTrimmed(anchorRows);
  const fitted = fitAnchorToTokenBudget(anchorMessage, tokenBudget);
  return {
    context: {
      sessionId: ref.sessionId,
      ...(typeof remoteSession.title === 'string' && remoteSession.title.trim()
        ? { title: remoteSession.title.trim().slice(0, MAX_REFERENCE_TITLE_LENGTH) }
        : {}),
      source: 'device-link',
      deviceId: ref.deviceId,
      messageClientId: ref.messageClientId,
      messages: fitted.messages,
      range: 'around-anchor',
      messageCount: fitted.messages.length,
      truncated: sourceTruncated || fitted.truncated,
    },
    usedTokens: fitted.usedTokens,
  };
}

/**
 * 解析未内联的原始 `?message=` 锚点引用（每个锚点仅注入目标单条消息）。
 * 普通会话引用与已内联消息芯片直接跳过；超过 `MAX_SESSION_REFERENCES` 的锚点
 * 仅解析前 8 条，不因数量超限拒绝整条消息。
 */
export async function resolveSessionReferencesWithPorts(
  remote: SessionReferenceRemotePorts,
  refs: readonly AgentInputSessionRef[] | undefined,
  options?: { inlineMessageKeys?: ReadonlySet<string> },
): Promise<AgentInputSessionReferenceContext[]> {
  const selectedRefs = selectSessionRefsForHydration(refs, options?.inlineMessageKeys);
  if (selectedRefs.length === 0) return [];
  const contexts: AgentInputSessionReferenceContext[] = [];
  let remainingTokens = MAX_REFERENCE_TOKENS;
  for (let index = 0; index < selectedRefs.length; index++) {
    const ref = selectedRefs[index] as AgentInputSessionRef & { messageClientId: string };
    if (!ref.sessionId.trim()) {
      throw new SessionReferenceError('SESSION_REFERENCE_INVALID', '任务引用缺少 sessionId');
    }
    if (
      ref.sessionId.length > MAX_REFERENCE_ID_LENGTH ||
      (ref.deviceId?.length ?? 0) > MAX_REFERENCE_ID_LENGTH ||
      ref.messageClientId.length > MAX_REFERENCE_ID_LENGTH
    ) {
      throw new SessionReferenceError('SESSION_REFERENCE_INVALID', '任务引用标识过长');
    }
    const refsLeft = selectedRefs.length - index;
    const tokenBudget = Math.max(1, Math.floor(remainingTokens / refsLeft));
    // 深链是可复制的字符串:控制端生成的 `?device=` 链接可能被带回归属设备
    // 本机粘贴发送,此时 deviceId 指向本机自己——按本地会话解析,不能对自己
    // 发起 device-link 隧道(本机不是自己的控制端,必然失败)。
    const remoteDeviceId = ref.deviceId && ref.deviceId !== remote.getSelfDeviceId()
      ? ref.deviceId
      : undefined;
    const resolved = remoteDeviceId
      ? await resolveRemoteAnchor(remote, { ...ref, deviceId: remoteDeviceId }, tokenBudget)
      : await resolveLocalAnchor(ref, tokenBudget);
    contexts.push(resolved.context);
    remainingTokens -= resolved.usedTokens;
  }
  return fitSerializedPayloadBudget(contexts);
}

function pickLatestExchange(
  rowsNewestFirst: readonly Record<string, unknown>[],
  clearedAt?: number,
): { messages: AgentInputSessionReferenceMessage[]; truncated: boolean } {
  let latestUser: AgentInputSessionReferenceMessage | null = null;
  let latestAssistant: AgentInputSessionReferenceMessage | null = null;
  let skippedVisible = 0;
  for (const row of rowsNewestFirst) {
    const msg = toReferenceMessage(row);
    if (!msg) continue;
    if (clearedAt !== undefined && (msg.createdAt === undefined || msg.createdAt <= clearedAt)) {
      continue;
    }
    if (msg.role === 'assistant' && !latestAssistant) {
      latestAssistant = msg;
    } else if (msg.role === 'user' && !latestUser) {
      latestUser = msg;
    } else {
      skippedVisible += 1;
    }
  }
  const picked = [latestUser, latestAssistant]
    .filter((msg): msg is AgentInputSessionReferenceMessage => msg !== null)
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  return { messages: picked, truncated: skippedVisible > 0 };
}

function fitCompactFallbackMessages(
  input: readonly AgentInputSessionReferenceMessage[],
  tokenBudget: number,
): { messages: AgentInputSessionReferenceMessage[]; usedTokens: number; truncated: boolean } {
  const cap = Math.max(1, Math.min(tokenBudget, COMPACT_FALLBACK_REF_MAX_TOKENS));
  if (input.length === 0) return { messages: [], usedTokens: 0, truncated: false };
  const perMessageBudget = Math.max(1, Math.floor(cap / input.length));
  const messagesOut: AgentInputSessionReferenceMessage[] = [];
  let usedTokens = 0;
  let truncated = false;
  for (let i = 0; i < input.length; i++) {
    const msg = input[i]!;
    const remaining = Math.max(1, cap - usedTokens);
    const budget = i === input.length - 1 ? remaining : Math.min(perMessageBudget, remaining);
    const fitted = fitAnchorToTokenBudget(msg, budget);
    if (fitted.messages.length > 0) messagesOut.push(fitted.messages[0]!);
    usedTokens += fitted.usedTokens;
    if (fitted.truncated) truncated = true;
  }
  return { messages: messagesOut, usedTokens, truncated };
}

async function resolveLocalCompactFallback(
  ref: { sessionId: string },
  tokenBudget: number,
): Promise<{ context: AgentInputSessionReferenceContext; usedTokens: number } | null> {
  const db = getDbClient().drizzle;
  const [session] = await db
    .select({
      id: sessions.id,
      title: sessions.title,
      clearedAt: sessions.clearedAt,
    })
    .from(sessions)
    .where(eq(sessions.id, ref.sessionId))
    .limit(1);
  if (!session) return null;
  const clearedAt = session.clearedAt ?? null;
  const visible: SQL<unknown>[] = [
    eq(messages.sessionId, ref.sessionId),
    isNull(messages.rewindAt),
    inArray(messages.role, [...ALLOWED_ROLES]),
  ];
  if (clearedAt !== null) visible.push(gt(messages.createdAt, clearedAt));

  const rows = await db
    .select()
    .from(messages)
    .where(and(...visible))
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(COMPACT_FALLBACK_FETCH_LIMIT);
  const camelRows = rows.map((row) => messageToCamel(row) as unknown as Record<string, unknown>);
  const picked = pickLatestExchange(camelRows);
  const fitted = fitCompactFallbackMessages(picked.messages, tokenBudget);
  return {
    context: {
      sessionId: ref.sessionId,
      ...(session.title?.trim() ? { title: session.title.trim().slice(0, MAX_REFERENCE_TITLE_LENGTH) } : {}),
      source: 'local',
      messages: fitted.messages,
      range: 'recent',
      messageCount: fitted.messages.length,
      truncated: picked.truncated || fitted.truncated || rows.length >= COMPACT_FALLBACK_FETCH_LIMIT,
    },
    usedTokens: fitted.usedTokens,
  };
}

async function resolveRemoteCompactFallback(
  remote: SessionReferenceRemotePorts,
  ref: { sessionId: string; deviceId: string },
  tokenBudget: number,
): Promise<{ context: AgentInputSessionReferenceContext; usedTokens: number } | null> {
  let sessionResponse: Awaited<ReturnType<typeof remoteInvoke>>;
  try {
    sessionResponse = await remote.invokeRemote(ref.deviceId, 'local-db:sessions:get', [ref.sessionId]);
  } catch {
    return null;
  }
  if (sessionResponse.ok !== true || !sessionResponse.result || typeof sessionResponse.result !== 'object') {
    return null;
  }
  const remoteSession = sessionResponse.result as Record<string, unknown>;
  const remoteClearedAt = timestampToMs(remoteSession.clearedAt);

  let pageRows: Record<string, unknown>[] = [];
  let hasMore = false;
  try {
    const historyResponse = await remote.invokeRemote(ref.deviceId, DL_HISTORY_MESSAGES_CHANNEL, [{
      sessionId: ref.sessionId,
      roles: [...ALLOWED_ROLES],
      limit: 10,
      order: 'desc',
      contentCharLimit: 2_000,
    }]);
    if (historyResponse.ok === true && historyResponse.result && typeof historyResponse.result === 'object') {
      const page = historyResponse.result as { items?: unknown; hasMore?: unknown };
      if (Array.isArray(page.items)) {
        pageRows = page.items.filter(
          (row): row is Record<string, unknown> =>
            !!row && typeof row === 'object' && !Array.isArray(row),
        );
      }
      hasMore = page.hasMore === true;
    }
  } catch {
    // Still return the session title if history fetch fails transiently.
  }

  const picked = pickLatestExchange(pageRows, remoteClearedAt);
  const fitted = fitCompactFallbackMessages(picked.messages, tokenBudget);
  return {
    context: {
      sessionId: ref.sessionId,
      ...(typeof remoteSession.title === 'string' && remoteSession.title.trim()
        ? { title: remoteSession.title.trim().slice(0, MAX_REFERENCE_TITLE_LENGTH) }
        : {}),
      source: 'device-link',
      deviceId: ref.deviceId,
      messages: fitted.messages,
      range: 'recent',
      messageCount: fitted.messages.length,
      truncated: hasMore || picked.truncated || fitted.truncated || remoteRowsWereTrimmed(pageRows),
    },
    usedTokens: fitted.usedTokens,
  };
}

/**
 * Compact fallback summary resolver for sessions without `cindy_helper`
 * (e.g., Review sessions, ordinary SSH Claude/Codex sessions, Local App tasks,
 * or ACP engines that did not accept `cindy_helper`).
 *
 * Returns at most `MAX_SESSION_REFERENCES` (8) tiny summaries (latest user +
 * latest assistant exchange, ≤512 tokens / ~≤2KB per ref) and fails softly per
 * reference so unavailable links never block sending.
 */
export async function resolveCompactSessionReferenceFallbacksWithPorts(
  remote: SessionReferenceRemotePorts,
  refs: readonly { sessionId: string; deviceId?: string }[] | undefined,
): Promise<AgentInputSessionReferenceContext[]> {
  if (!refs || refs.length === 0) return [];
  const bounded: Array<{ sessionId: string; deviceId?: string }> = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const sid = ref?.sessionId?.trim();
    if (!sid || sid.length > MAX_REFERENCE_ID_LENGTH) continue;
    const did = ref.deviceId?.trim() || undefined;
    if (did && did.length > MAX_REFERENCE_ID_LENGTH) continue;
    if (seen.has(sid)) continue;
    seen.add(sid);
    bounded.push(did ? { sessionId: sid, deviceId: did } : { sessionId: sid });
    if (bounded.length >= MAX_SESSION_REFERENCES) break;
  }
  if (bounded.length === 0) return [];

  const contexts: AgentInputSessionReferenceContext[] = [];
  let remainingTokens = MAX_REFERENCE_TOKENS;
  const selfDeviceId = remote.getSelfDeviceId();
  for (let index = 0; index < bounded.length; index++) {
    const ref = bounded[index]!;
    const refsLeft = bounded.length - index;
    const tokenBudget = Math.min(
      COMPACT_FALLBACK_REF_MAX_TOKENS,
      Math.max(1, Math.floor(remainingTokens / refsLeft)),
    );
    const remoteDeviceId = ref.deviceId && ref.deviceId !== selfDeviceId ? ref.deviceId : undefined;
    try {
      const resolved = remoteDeviceId
        ? await resolveRemoteCompactFallback(remote, { sessionId: ref.sessionId, deviceId: remoteDeviceId }, tokenBudget)
        : await resolveLocalCompactFallback(ref, tokenBudget);
      if (resolved) {
        contexts.push(resolved.context);
        remainingTokens = Math.max(0, remainingTokens - resolved.usedTokens);
      }
    } catch {
      // Fail softly per reference so one unreadable task never blocks the rest.
    }
  }
  if (contexts.length === 0) return [];
  try {
    return fitSerializedPayloadBudget(contexts);
  } catch {
    return [];
  }
}
