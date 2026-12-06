import {
  DL_SESSION_REFERENCE_CAPABILITY_CHANNEL,
  isSharedTaskPeer,
} from '@cindy/device-link';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import {
  createSessionLinkPattern,
  parseSessionDeepLinkUrl,
  resolveSessionLinkDeviceId,
  trimSessionLinkMatch,
} from '@/session/sessionLinks';
import { isSyntheticTriggerText } from '@cindy/maker-shared/synthetic-trigger';
import {
  agentInputMessageReferenceKey,
  collectInlineMessageReferenceKeys,
  type AgentInputReference,
} from '@cindy/maker-shared/agent-input-projection';

export const MAX_MOBILE_SESSION_REFERENCES = 8;
export const MAX_MOBILE_REFERENCE_MESSAGES = 20;
export const MAX_MOBILE_REFERENCE_TOKENS = 8_000;

const FINAL_REFERENCE_PAYLOAD_TOKENS = MAX_MOBILE_REFERENCE_TOKENS - 128;
const MAX_REFERENCE_ID_LENGTH = 256;
const MAX_REFERENCE_TITLE_LENGTH = 128;
const ALLOWED_ROLES = ['user', 'assistant'] as const;

export interface MobileSessionReference {
  sessionId: string;
  messageClientId?: string;
  deviceId?: string;
}

export interface MobileSessionReferenceMessage {
  role: 'user' | 'assistant';
  content: string;
  createdAt?: number;
}

/**
 * Safe terminal-state hint for a quoted session.
 *
 * The persisted error row is intentionally not copied into the quote: its
 * body may contain provider-specific details.  This additive marker lets the
 * receiving agent distinguish a genuinely interrupted turn from a response
 * that simply ended at the last visible text.
 */
export interface MobileSessionReferenceTerminal {
  status: 'error';
  createdAt?: number;
}

export interface MobileSessionReferenceContext {
  sessionId: string;
  title?: string;
  source: 'device-link';
  deviceId: string;
  messageClientId?: string;
  messages: MobileSessionReferenceMessage[];
  range: 'recent' | 'around-anchor';
  messageCount: number;
  truncated: boolean;
  /** Present only when the recent snapshot ends in a persisted turn error on the source device. */
  terminal?: MobileSessionReferenceTerminal;
}

/** 展示安全的落库摘要；不含任何被引用消息正文。 */
export interface MobilePersistedSessionReferenceMetadata {
  sessionId: string;
  messageClientId?: string;
  range: 'recent' | 'around-anchor';
  messageCount: number;
  truncated: boolean;
}

interface MobileQueuedReferenceCarrier {
  text: string;
  sessionRefs?: MobileSessionReference[];
  sessionRefDevices?: Record<string, string>;
  trustedSessionReferenceContexts?: MobileSessionReferenceContext[];
  sessionReferencesRequireTrustedSnapshot?: boolean;
  /** Composer references already delivered verbatim in the message text. */
  agentReferences?: readonly AgentInputReference[];
}

function buildMobileSessionRefDevices(
  refs: readonly MobileSessionReference[],
  targetDeviceId: string,
): Record<string, string> | undefined {
  const devices: Record<string, string> = {};
  let count = 0;
  for (const ref of refs) {
    if (!ref.sessionId || !ref.deviceId || ref.messageClientId) continue;
    if (ref.deviceId === targetDeviceId) continue;
    if (ref.sessionId.length > 256 || ref.deviceId.length > 256) continue;
    if (Object.prototype.hasOwnProperty.call(devices, ref.sessionId)) continue;
    devices[ref.sessionId] = ref.deviceId;
    count += 1;
    if (count >= 100) break;
  }
  return count > 0 ? devices : undefined;
}

export type MobileSessionReferenceErrorCode =
  | 'SESSION_REFERENCE_INVALID'
  | 'SESSION_REFERENCE_NOT_FOUND'
  | 'SESSION_REFERENCE_OFFLINE'
  | 'SESSION_REFERENCE_ACCESS_DENIED'
  | 'SESSION_REFERENCE_UNSUPPORTED';

/** Stable, UI-independent error surfaced by mobile session-reference resolution. */
export class MobileSessionReferenceError extends Error {
  constructor(
    readonly code: MobileSessionReferenceErrorCode,
    message: string,
  ) {
    super(`[${code}] ${message}`);
    this.name = 'MobileSessionReferenceError';
  }
}

/** Fail closed when persisted metadata is malformed or exceeds the shared limits. */
export function parseMobilePersistedSessionReferenceMetadata(
  value: unknown,
): MobilePersistedSessionReferenceMetadata[] {
  if (!Array.isArray(value) || value.length > MAX_MOBILE_SESSION_REFERENCES) return [];
  const result: MobilePersistedSessionReferenceMetadata[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
    const item = raw as Record<string, unknown>;
    if (
      typeof item.sessionId !== 'string' || !item.sessionId ||
      (item.messageClientId !== undefined &&
        (typeof item.messageClientId !== 'string' || !item.messageClientId)) ||
      (item.range !== 'recent' && item.range !== 'around-anchor') ||
      typeof item.messageCount !== 'number' ||
      !Number.isInteger(item.messageCount) ||
      item.messageCount < 0 ||
      item.messageCount > MAX_MOBILE_REFERENCE_MESSAGES ||
      typeof item.truncated !== 'boolean'
    ) return [];
    result.push({
      sessionId: item.sessionId,
      ...(typeof item.messageClientId === 'string' ? { messageClientId: item.messageClientId } : {}),
      range: item.range,
      messageCount: item.messageCount,
      truncated: item.truncated,
    });
  }
  return result;
}

export function mobileSessionReferenceMetadataKey(
  sessionId: string,
  messageClientId?: string | null,
): string {
  return `${sessionId}\u0000${messageClientId ?? ''}`;
}

/** Extract visible session links and bind each one to the mobile store's source device. */
export function extractMobileSessionReferences(
  text: string,
  deviceIdForSession: (sessionId: string) => string | undefined,
  previous?: readonly MobileSessionReference[],
): MobileSessionReference[] {
  const refs: MobileSessionReference[] = [];
  const seen = new Set<string>();
  const previousDeviceIds = new Map<string, string>();
  const previousDeviceIdsBySession = new Map<string, string>();
  for (const ref of previous ?? []) {
    if (!ref.deviceId) continue;
    previousDeviceIds.set(
      mobileSessionReferenceMetadataKey(ref.sessionId, ref.messageClientId),
      ref.deviceId,
    );
    if (!previousDeviceIdsBySession.has(ref.sessionId)) {
      previousDeviceIdsBySession.set(ref.sessionId, ref.deviceId);
    }
  }
  const pattern = createSessionLinkPattern();
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const target = parseSessionDeepLinkUrl(trimSessionLinkMatch(match[0]));
    if (!target) continue;
    // Keep the complete guest link for get_shared_task_progress on the task host.
    if (!target.messageClientId && isSharedTaskPeer(target.deviceId)) continue;
    const key = mobileSessionReferenceMetadataKey(target.sessionId, target.messageClientId);
    if (seen.has(key)) continue;
    seen.add(key);
    // 与打开链接使用同一顺序:重新连接后的设备或共享任务本地句柄优先,
    // 未同步的归档任务仍用链接冻结值,最后保留队列里的来源提示。
    const deviceId = resolveSessionLinkDeviceId({
      listedDeviceId: deviceIdForSession(target.sessionId),
      linkedDeviceId: target.deviceId,
    })
      ?? previousDeviceIds.get(key)
      ?? previousDeviceIdsBySession.get(target.sessionId);
    refs.push({
      sessionId: target.sessionId,
      ...(target.messageClientId ? { messageClientId: target.messageClientId } : {}),
      ...(deviceId ? { deviceId } : {}),
    });
  }
  return refs;
}

/**
 * Select only raw, un-inlined message-anchor references for eager side-channel
 * hydration, matching desktop semantics.
 *
 * Plain session links pass only the session ID (and remote device when
 * applicable) so the agent can read history on demand; already-inlined message
 * chips carry their verbatim body in `[Referenced message]`. Extra raw anchors
 * beyond `MAX_MOBILE_SESSION_REFERENCES` stay intact in `text`.
 */
export function selectMobileSessionRefsForHydration(
  refs: readonly MobileSessionReference[] | undefined,
  inlineReferences?: ReadonlySet<string> | readonly AgentInputReference[],
): MobileSessionReference[] {
  if (!refs || refs.length === 0) return [];
  const inlineKeys = inlineReferences instanceof Set
    ? inlineReferences
    : Array.isArray(inlineReferences)
      ? collectInlineMessageReferenceKeys(inlineReferences)
      : undefined;
  const selected: MobileSessionReference[] = [];
  for (const ref of refs) {
    if (!ref?.messageClientId) continue;
    if (inlineKeys?.has(agentInputMessageReferenceKey(ref.sessionId, ref.messageClientId))) {
      continue;
    }
    selected.push(ref);
    if (selected.length >= MAX_MOBILE_SESSION_REFERENCES) break;
  }
  return selected;
}

/** Conservative token estimate shared semantically with the desktop resolver. */
export function estimateMobileReferenceTokens(text: string): number {
  let wide = 0;
  let ascii = 0;
  for (const character of text) {
    if (character.charCodeAt(0) <= 0x7f) ascii += 1;
    else wide += 1;
  }
  return wide + Math.ceil(ascii / 4);
}

/** Stable serialization used by the final exact-payload budget check. */
export function serializeMobileSessionReferencePayload(
  contexts: readonly MobileSessionReferenceContext[],
): string {
  return JSON.stringify({
    version: 1,
    kind: 'quoted_session_references',
    references: contexts,
  });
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

function toReferenceMessage(row: Record<string, unknown>): MobileSessionReferenceMessage | null {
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
    ...(createdAt !== undefined ? { createdAt } : {}),
  };
}

function sliceFromCodePointBoundary(text: string, start: number): string {
  const code = text.charCodeAt(start);
  const previous = text.charCodeAt(start - 1);
  // 截点落在低代理项时连同高代理项一起丢弃；向后包含它可能超出预算，
  // 还会让已带省略号的内容在序列化预算循环中不再缩短。
  const safeStart = start > 0 &&
    code >= 0xdc00 && code <= 0xdfff &&
    previous >= 0xd800 && previous <= 0xdbff
    ? start + 1
    : start;
  return text.slice(safeStart);
}

function sliceTailToTokenBudget(text: string, budget: number): string {
  if (budget <= 0) return '';
  if (estimateMobileReferenceTokens(text) <= budget) return text;
  if (budget === 1) return '…';
  const payloadBudget = budget - 1;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (estimateMobileReferenceTokens(text.slice(text.length - middle)) <= payloadBudget) low = middle;
    else high = middle - 1;
  }
  // 估算按 code point 计数，补上低代理项前的高代理项不增加 token，
  // 二分得到的最长后缀因此不会从代理对中间开始。
  return `…${text.slice(text.length - low)}`;
}

function fitAnchorToTokenBudget(
  anchor: MobileSessionReferenceMessage,
  tokenBudget: number,
): {
  messages: MobileSessionReferenceMessage[];
  usedTokens: number;
  truncated: boolean;
} {
  const anchorTokens = estimateMobileReferenceTokens(anchor.content);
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

function fitSerializedPayloadBudget(
  input: readonly MobileSessionReferenceContext[],
): MobileSessionReferenceContext[] {
  const contexts = input.map((context) => ({
    ...context,
    messages: context.messages.map((message) => ({ ...message })),
  }));
  let tokens = estimateMobileReferenceTokens(serializeMobileSessionReferencePayload(contexts));
  while (tokens > FINAL_REFERENCE_PAYLOAD_TOKENS) {
    let targetContext: MobileSessionReferenceContext | undefined;
    let targetMessage: MobileSessionReferenceMessage | undefined;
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
      targetMessage.content = `…${sliceFromCodePointBoundary(targetMessage.content, drop + 1)}`;
      if (targetContext) targetContext.truncated = true;
    } else {
      const titled = contexts.find((context) => context.title);
      if (titled) delete titled.title;
      else {
        throw new MobileSessionReferenceError(
          'SESSION_REFERENCE_INVALID',
          'Session reference metadata exceeds the request budget',
        );
      }
    }
    tokens = estimateMobileReferenceTokens(serializeMobileSessionReferencePayload(contexts));
  }
  return contexts;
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

function sourceFailure(ref: MobileSessionReference, error: unknown): MobileSessionReferenceError {
  if (error instanceof MobileSessionReferenceError) return error;
  const code = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : 'UNKNOWN';
  const message = error instanceof Error ? error.message : String(error);
  if (code === 'ACCESS_REVOKED' || code === 'REMOTE_DISABLED') {
    return new MobileSessionReferenceError(
      'SESSION_REFERENCE_ACCESS_DENIED',
      `The source device denied access: ${message}`,
    );
  }
  if (code === 'CHANNEL_NOT_ALLOWED') {
    return new MobileSessionReferenceError(
      'SESSION_REFERENCE_UNSUPPORTED',
      `The source device version does not support session references: ${message}`,
    );
  }
  if (
    code === 'DEVICE_OFFLINE' ||
    code === 'LINK_NOT_OPEN' ||
    code === 'INVOKE_TIMEOUT' ||
    code === 'NOT_CONNECTED' ||
    code === 'BACKPRESSURE'
  ) {
    return new MobileSessionReferenceError(
      'SESSION_REFERENCE_OFFLINE',
      `The source device ${ref.deviceId ?? ''} is unavailable: ${message}`,
    );
  }
  if (code === 'PAYLOAD_TOO_LARGE') {
    return new MobileSessionReferenceError(
      'SESSION_REFERENCE_UNSUPPORTED',
      `Session ${ref.sessionId} returned too much history to reference safely: ${message}`,
    );
  }
  return new MobileSessionReferenceError(
    'SESSION_REFERENCE_NOT_FOUND',
    `Could not read session ${ref.sessionId}: ${message}`,
  );
}

async function invokeSource<T>(
  invoke: RemoteInvoke,
  ref: MobileSessionReference,
  channel: string,
  args: unknown[],
): Promise<T> {
  try {
    return await invoke<T>(ref.deviceId!, channel, args);
  } catch (error) {
    throw sourceFailure(ref, error);
  }
}

async function resolveRemoteAnchor(
  invoke: RemoteInvoke,
  ref: MobileSessionReference & { messageClientId: string },
  tokenBudget: number,
): Promise<{ context: MobileSessionReferenceContext; usedTokens: number }> {
  if (!ref.deviceId) {
    throw new MobileSessionReferenceError(
      'SESSION_REFERENCE_NOT_FOUND',
      `Session ${ref.sessionId} has no known source device`,
    );
  }

  const remoteSession = await invokeSource<unknown>(
    invoke,
    ref,
    'local-db:sessions:get',
    [ref.sessionId],
  );
  if (!remoteSession || typeof remoteSession !== 'object' || Array.isArray(remoteSession)) {
    throw new MobileSessionReferenceError(
      'SESSION_REFERENCE_NOT_FOUND',
      `Session ${ref.sessionId} does not exist on the source device`,
    );
  }
  const session = remoteSession as Record<string, unknown>;
  const remoteClearedAt = timestampToMs(session.clearedAt);

  const rawAnchorRows = await invokeSource<unknown>(
    invoke,
    ref,
    'local-db:messages:around-client-id',
    [ref.sessionId, ref.messageClientId, { radius: 0, contentCharLimit: 8_000 }],
  );
  const anchorRows = Array.isArray(rawAnchorRows)
    ? rawAnchorRows.filter((row): row is Record<string, unknown> =>
        !!row && typeof row === 'object' && !Array.isArray(row) && row.sessionId === ref.sessionId)
    : [];
  const anchorRow = anchorRows.find((row) => row.clientId === ref.messageClientId);
  const anchorMessage = anchorRow ? toReferenceMessage(anchorRow) : null;
  const anchorCreatedAt = timestampToMs(anchorRow?.createdAt);
  if (
    !anchorMessage ||
    (remoteClearedAt !== undefined && (anchorCreatedAt === undefined || anchorCreatedAt <= remoteClearedAt))
  ) {
    throw new MobileSessionReferenceError(
      'SESSION_REFERENCE_NOT_FOUND',
      `Message anchor ${ref.messageClientId} was not found`,
    );
  }

  const sourceTruncated = remoteRowsWereTrimmed(anchorRows);
  const fitted = fitAnchorToTokenBudget(anchorMessage, tokenBudget);
  return {
    context: {
      sessionId: ref.sessionId,
      ...(typeof session.title === 'string' && session.title.trim()
        ? { title: session.title.trim().slice(0, MAX_REFERENCE_TITLE_LENGTH) }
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
 * Resolve raw, un-inlined `?message=` anchors from their authoritative desktop
 * devices (fetching only the targeted message). Plain session links and
 * already-inlined message chips are skipped; extra anchors beyond 8 are capped.
 */
export async function resolveMobileSessionReferences(
  refs: readonly MobileSessionReference[] | undefined,
  invoke: RemoteInvoke,
  options?: { inlineMessageKeys?: ReadonlySet<string> },
): Promise<MobileSessionReferenceContext[]> {
  const selectedRefs = selectMobileSessionRefsForHydration(refs, options?.inlineMessageKeys);
  if (selectedRefs.length === 0) return [];

  const contexts: MobileSessionReferenceContext[] = [];
  let remainingTokens = MAX_MOBILE_REFERENCE_TOKENS;
  for (let index = 0; index < selectedRefs.length; index += 1) {
    const ref = selectedRefs[index] as MobileSessionReference & { messageClientId: string };
    if (!ref.sessionId.trim()) {
      throw new MobileSessionReferenceError(
        'SESSION_REFERENCE_INVALID',
        'Session reference is missing sessionId',
      );
    }
    if (
      ref.sessionId.length > MAX_REFERENCE_ID_LENGTH ||
      (ref.deviceId?.length ?? 0) > MAX_REFERENCE_ID_LENGTH ||
      ref.messageClientId.length > MAX_REFERENCE_ID_LENGTH
    ) {
      throw new MobileSessionReferenceError(
        'SESSION_REFERENCE_INVALID',
        'Session reference identifier is too long',
      );
    }

    const referencesLeft = selectedRefs.length - index;
    const tokenBudget = Math.max(1, Math.floor(remainingTokens / referencesLeft));
    const resolved = await resolveRemoteAnchor(invoke, ref, tokenBudget);
    contexts.push(resolved.context);
    remainingTokens -= resolved.usedTokens;
  }
  return fitSerializedPayloadBudget(contexts);
}

/**
 * Rebuild the reference fields for a queued payload from its current text.
 * This deliberately removes stale snapshots first, so editing a link away cannot retain
 * previously trusted history and steering a display-safe projection always re-reads source data.
 */
function stripMobileSessionReferenceSideChannels<T extends MobileQueuedReferenceCarrier>(
  item: T,
): T {
  const prepared = { ...item };
  delete prepared.sessionRefs;
  delete prepared.trustedSessionReferenceContexts;
  delete prepared.sessionReferencesRequireTrustedSnapshot;
  return prepared;
}

function warnMobileSessionReferenceFallback(
  phase: 'target-capability' | 'source-resolution' | 'stored-snapshot',
  error: unknown,
): void {
  console.warn('[session-references] trusted history unavailable; preserving raw link text', {
    phase,
    code: error instanceof MobileSessionReferenceError ? error.code : 'UNKNOWN',
  });
}

async function assertMobileTargetSessionReferenceCapability(
  invoke: RemoteInvoke,
  targetDeviceId: string,
): Promise<void> {
  try {
    const capability = await invoke<unknown>(
      targetDeviceId,
      DL_SESSION_REFERENCE_CAPABILITY_CHANNEL,
      [],
    );
    const capabilityVersion =
      capability && typeof capability === 'object' && !Array.isArray(capability)
        ? (capability as { version?: unknown }).version
        : undefined;
    if (
      !capability ||
      typeof capability !== 'object' ||
      Array.isArray(capability) ||
      (capability as { supported?: unknown }).supported !== true ||
      typeof capabilityVersion !== 'number' ||
      !Number.isFinite(capabilityVersion) ||
      capabilityVersion < 1
    ) {
      throw new MobileSessionReferenceError(
        'SESSION_REFERENCE_UNSUPPORTED',
        'The target device version does not support session references',
      );
    }
  } catch (error) {
    if (error instanceof MobileSessionReferenceError) throw error;
    const code = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : 'UNKNOWN';
    if (code === 'CHANNEL_NOT_ALLOWED' || code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') {
      throw new MobileSessionReferenceError(
        'SESSION_REFERENCE_UNSUPPORTED',
        'The target device version does not support session references',
      );
    }
    if (code === 'ACCESS_REVOKED' || code === 'REMOTE_DISABLED') {
      throw new MobileSessionReferenceError(
        'SESSION_REFERENCE_ACCESS_DENIED',
        'The target device denied access to session references',
      );
    }
    throw new MobileSessionReferenceError(
      'SESSION_REFERENCE_OFFLINE',
      `The target device is unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Prepare optional trusted anchor context for a queued mobile message.
 *
 * Plain session links and already-inlined message chips skip side-channel
 * hydration completely. When a raw `?message=` link points at another account
 * or an unavailable device, omit all trusted-reference side channels and let
 * the Agent handle the link itself.
 */
export async function prepareMobileQueuedSessionReferences<T extends MobileQueuedReferenceCarrier>(
  item: T,
  invoke: RemoteInvoke,
  deviceIdForSession: (sessionId: string) => string | undefined,
  targetDeviceId: string,
): Promise<T> {
  const inlineMessageKeys = collectInlineMessageReferenceKeys(item.agentReferences);
  const allRefs = extractMobileSessionReferences(item.text, deviceIdForSession, item.sessionRefs);
  const refs = selectMobileSessionRefsForHydration(allRefs, inlineMessageKeys);
  const sessionRefDevices = buildMobileSessionRefDevices(allRefs, targetDeviceId);
  const stripped = stripMobileSessionReferenceSideChannels(item);
  const prepared: T = sessionRefDevices
    ? { ...stripped, sessionRefDevices }
    : (() => {
        const next = { ...stripped };
        delete next.sessionRefDevices;
        return next;
      })();
  if (refs.length === 0) return prepared;
  try {
    await assertMobileTargetSessionReferenceCapability(invoke, targetDeviceId);
  } catch (error) {
    if (!(error instanceof MobileSessionReferenceError) ||
        error.code !== 'SESSION_REFERENCE_UNSUPPORTED') {
      throw error;
    }
    warnMobileSessionReferenceFallback('target-capability', error);
    return prepared;
  }
  try {
    const contexts = await resolveMobileSessionReferences(refs, invoke, {
      inlineMessageKeys,
    });
    if (contexts.length !== refs.length) return prepared;
    return {
      ...prepared,
      sessionRefs: refs,
      trustedSessionReferenceContexts: contexts,
    };
  } catch (error) {
    warnMobileSessionReferenceFallback('source-resolution', error);
    return prepared;
  }
}

/** Reuse the target's trusted snapshot only when the source cannot currently be read. */
export function canFallbackToStoredMobileSessionReferenceSnapshot(error: unknown): boolean {
  return error instanceof MobileSessionReferenceError && (
    error.code === 'SESSION_REFERENCE_OFFLINE' ||
    error.code === 'SESSION_REFERENCE_ACCESS_DENIED'
  );
}

/** Prepare a queued steer, retaining the projection only when the target can restore its snapshot. */
export async function prepareMobileQueuedSessionReferencesForSteer<T extends MobileQueuedReferenceCarrier>(
  item: T,
  invoke: RemoteInvoke,
  deviceIdForSession: (sessionId: string) => string | undefined,
  targetDeviceId: string,
): Promise<T> {
  const inlineMessageKeys = collectInlineMessageReferenceKeys(item.agentReferences);
  const allRefs = extractMobileSessionReferences(item.text, deviceIdForSession, item.sessionRefs);
  const refs = selectMobileSessionRefsForHydration(allRefs, inlineMessageKeys);
  const sessionRefDevices = buildMobileSessionRefDevices(allRefs, targetDeviceId);
  const stripped = stripMobileSessionReferenceSideChannels(item);
  const prepared: T = sessionRefDevices
    ? { ...stripped, sessionRefDevices }
    : (() => {
        const next = { ...stripped };
        delete next.sessionRefDevices;
        return next;
      })();
  if (refs.length === 0) return prepared;
  try {
    await assertMobileTargetSessionReferenceCapability(invoke, targetDeviceId);
  } catch (error) {
    if (!(error instanceof MobileSessionReferenceError) ||
        error.code !== 'SESSION_REFERENCE_UNSUPPORTED') {
      throw error;
    }
    warnMobileSessionReferenceFallback('target-capability', error);
    return prepared;
  }
  try {
    const contexts = await resolveMobileSessionReferences(refs, invoke, {
      inlineMessageKeys,
    });
    if (contexts.length !== refs.length) return prepared;
    return {
      ...prepared,
      sessionRefs: refs,
      trustedSessionReferenceContexts: contexts,
    };
  } catch (error) {
    if (canFallbackToStoredMobileSessionReferenceSnapshot(error)) {
      warnMobileSessionReferenceFallback('stored-snapshot', error);
      return item;
    }
    warnMobileSessionReferenceFallback('source-resolution', error);
    return prepared;
  }
}
