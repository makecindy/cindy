import type {
  RemoteVoiceCallModelOption,
  RemoteVoiceCallSelection,
  RemoteVoiceCallSettingsResult,
} from '@cindy/device-link';
import {
  buildPermissionDecision,
  buildPermissionReviewPresentation,
  permissionRiskSummary,
  readRequestId,
  remoteInteractionHandling,
  sessionScopedPermissionSuggestions,
  type PendingInteractionLike,
} from '@cindy/maker-shared/interaction';
import type { ChatActor } from '@/chat/chatServerClient';
import type { RemoteMessage, RemoteSession } from '@/session/types';
import {
  resolveRemoteVoiceOptions,
  visibleRemoteVoiceModels,
} from '@/voice-call/mobileVoiceSettingsModel';
import {
  WATCH_VOICE_MAX_APPROVALS,
  WATCH_VOICE_MAX_DETAIL_MESSAGES,
  WATCH_VOICE_MAX_SESSIONS,
  WATCH_VOICE_MAX_SETTINGS_MODELS,
  WATCH_VOICE_MAX_SETTINGS_VOICES,
  type WatchApprovalDecision,
  type WatchApprovalItem,
  type WatchSessionMessagePreview,
  type WatchSessionStatus,
  type WatchSessionSummary,
  type WatchVoiceSelection,
  type WatchVoiceSettingModelOption,
  type WatchVoiceSettingsSnapshot,
} from './protocol';

export type WatchHostMeta = { name?: string; online?: boolean | null };

export function formatWatchShortClock(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return '';
  const d = new Date(timestampMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function parseTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.round(raw);
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

const WATCH_EXTRA_HIGH_RISK_COMMAND_RE =
  /(^|[;&|]\s*)(rm\s+-[a-zA-Z]*r[a-zA-Z]*|sudo|git\s+reset\s+--hard|git\s+push|chmod\s+-R|chown\s+-R|mkfs\b|dd\s+if=)/i;

function resolveWatchRiskSummary(
  request: PendingInteractionLike['request'],
  fallbackCommandText?: string | null,
): string | null {
  const shared = permissionRiskSummary(request);
  if (shared) return shared;
  const input = request && typeof request.input === 'object' && request.input !== null
    ? (request.input as Record<string, unknown>)
    : null;
  const rawCmd =
    typeof input?.command === 'string'
      ? input.command
      : typeof input?.cmd === 'string'
        ? input.cmd
        : (fallbackCommandText ?? '');
  if (rawCmd && WATCH_EXTRA_HIGH_RISK_COMMAND_RE.test(rawCmd)) {
    return 'High-risk command may modify system or repository state. Confirm before allowing.';
  }
  return null;
}

/**
 * Projects a single host `PendingInteraction` into a compact Apple Watch approval card.
 * Returns null for non-permission or non-resolvable interactions so Watch only renders
 * actionable permission prompts with the exact same high-risk safety guard as Mobile.
 */
export function projectWatchApprovalItem(
  item: PendingInteractionLike,
  context: {
    sessionId: string;
    deviceId: string;
    sessionTitle: string;
    hostName?: string;
    fallbackCreatedAtMs?: number;
  },
): WatchApprovalItem | null {
  if (!item?.request || item.request.kind !== 'permission') return null;
  if (remoteInteractionHandling(item) !== 'resolvable') return null;
  const requestId = readRequestId(item);
  if (!requestId) return null;

  const presentation = buildPermissionReviewPresentation(item.request);
  const detailSource = (presentation.code || presentation.description || presentation.summary.detail || '').trim();
  const riskSummary = presentation.riskSummary || resolveWatchRiskSummary(item.request, presentation.code);
  const createdAtMs =
    parseTimestampMs(item.request.createdAt) ||
    parseTimestampMs(item.request.timestamp) ||
    context.fallbackCreatedAtMs ||
    Date.now();

  return {
    requestId,
    sessionId: context.sessionId,
    deviceId: context.deviceId,
    sessionTitle: (context.sessionTitle || 'Cindy').slice(0, 160),
    ...(context.hostName ? { hostName: context.hostName.slice(0, 128) } : {}),
    toolName: presentation.toolName.slice(0, 128),
    title: presentation.title.slice(0, 200),
    detail: detailSource.slice(0, 320),
    ...(riskSummary ? { riskSummary: riskSummary.slice(0, 240) } : {}),
    // Security invariant: never allow "Always Allow" for high-risk commands.
    canAlwaysAllow: presentation.canAlwaysAllow && !riskSummary,
    createdAtMs,
  };
}

/**
 * Builds a plain text message payload compatible with Desktop Main's `maker:input:enqueue`
 * without pulling Mobile's full composer / i18n dependency graph into the Watch bridge.
 */
export function buildWatchQueuedTextMessage(
  text: string,
  clientId: string,
  now = new Date(),
): Record<string, unknown> {
  return {
    clientId,
    text,
    createdAt: now.toISOString(),
    attachments: [],
  };
}

function isRetryableWatchResolveError(error: unknown): boolean {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : '';
  return code === 'NOT_CONNECTED' || code === 'BACKPRESSURE';
}

/**
 * Lightweight, i18n-free resilient `maker:resolve-interaction` helper matching
 * `resolveInteractionResilient`: retries transient NOT_CONNECTED/BACKPRESSURE sends,
 * and on ambiguous transport errors checks the host's authoritative pending list so
 * an already-applied one-shot decision converges cleanly instead of double-failing.
 */
export async function resolveWatchInteractionResilient(
  transport: {
    resolveInteraction(requestId: string, decision: Record<string, unknown>): Promise<unknown>;
    getPendingInteractions(): Promise<readonly PendingInteractionLike[]>;
  },
  requestId: string,
  decision: Record<string, unknown>,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= 2; attempt += 1) {
    try {
      const receipt = (await transport.resolveInteraction(requestId, decision)) as
        | { accepted?: boolean }
        | undefined;
      if (receipt && receipt.accepted === false) {
        throw new Error('Interaction decision was not accepted');
      }
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 2 && isRetryableWatchResolveError(error)) {
        await sleep(300 * (attempt + 1));
        continue;
      }
      try {
        const pending = await transport.getPendingInteractions();
        if (
          Array.isArray(pending) &&
          !pending.some((item) => readRequestId(item) === requestId)
        ) {
          return;
        }
      } catch {
        /* keep original error */
      }
      throw lastError;
    }
  }
}

/**
 * Builds the authoritative `maker:resolve-interaction` payload from the host's
 * live pending interaction so Watch cannot forge `always_allow` on high-risk or
 * non-session-scoped requests.
 */
export function buildAuthoritativeWatchApprovalDecision(
  livePendingItem: PendingInteractionLike,
  decision: WatchApprovalDecision,
): Record<string, unknown> {
  if (decision === 'deny') {
    return buildPermissionDecision('deny', { reason: 'User denied on Apple Watch' });
  }
  const suggestions = sessionScopedPermissionSuggestions(livePendingItem.request.suggestions);
  const isHighRisk = Boolean(resolveWatchRiskSummary(livePendingItem.request));
  if (decision === 'always_allow' && !isHighRisk && suggestions.length > 0) {
    return buildPermissionDecision('allow', { permissionUpdates: suggestions });
  }
  return buildPermissionDecision('allow');
}

export function buildWatchApprovalsAndSessions(input: {
  sessions: readonly RemoteSession[];
  actors: readonly ChatActor[];
  getPendingInteractions: (sessionId: string, deviceId?: string) => readonly PendingInteractionLike[];
  isSessionRunning: (sessionId: string, deviceId?: string) => boolean;
  hasTerminalError: (sessionId: string) => boolean;
  getPreview: (session: RemoteSession) => string;
  hostMetaForDevice: (deviceId: string | null) => WatchHostMeta | undefined;
}): {
  sessions: WatchSessionSummary[];
  approvals: WatchApprovalItem[];
} {
  const approvals: WatchApprovalItem[] = [];
  const seenRequestIds = new Set<string>();
  const projectedSessions: WatchSessionSummary[] = [];

  for (const session of input.sessions) {
    if (!session?.id || session.status === 'archived' || session.status === 'deleted') continue;
    const deviceId = session.canonicalDeviceId || session.deviceLinkDeviceId || '';
    if (!deviceId) continue;
    const hostName = input.hostMetaForDevice(deviceId)?.name || session.deviceLinkDeviceName || undefined;
    const title = (session.title || 'Session').trim().slice(0, 160);
    const updatedAtMs =
      parseTimestampMs(session.updatedAt) ||
      parseTimestampMs(session.lastTurnEndedAt) ||
      parseTimestampMs(session.createdAt) ||
      Date.now();

    const pending = input.getPendingInteractions(session.id, deviceId);
    let sessionApprovalCount = 0;
    for (const item of pending) {
      const card = projectWatchApprovalItem(item, {
        sessionId: session.id,
        deviceId,
        sessionTitle: title,
        hostName,
        fallbackCreatedAtMs: updatedAtMs,
      });
      if (!card || seenRequestIds.has(card.requestId)) continue;
      seenRequestIds.add(card.requestId);
      sessionApprovalCount += 1;
      approvals.push(card);
    }

    const running = input.isSessionRunning(session.id, deviceId);
    const hasError = input.hasTerminalError(session.id);
    const status: WatchSessionStatus =
      sessionApprovalCount > 0
        ? 'waiting_approval'
        : running
          ? 'running'
          : hasError
            ? 'error'
            : 'idle';

    const companionBotId = session.companion?.id ?? session.taskTeammate?.id;
    const matchedActor = companionBotId
      ? input.actors.find(
          (a) =>
            a.externalId === companionBotId && (!a.homeDeviceId || a.homeDeviceId === deviceId),
        ) ?? input.actors.find((a) => a.externalId === companionBotId)
      : undefined;

    projectedSessions.push({
      id: session.id,
      deviceId,
      ...(hostName ? { hostName } : {}),
      title,
      preview: input.getPreview(session).trim().slice(0, 240),
      status,
      updatedAtMs,
      pendingApprovalCount: sessionApprovalCount,
      ...(matchedActor ? { companionId: matchedActor.id } : {}),
    });
  }

  const priorityOf = (s: WatchSessionSummary): number => {
    if (s.status === 'waiting_approval') return 0;
    if (s.status === 'running') return 1;
    if (s.unread) return 2;
    return 3;
  };
  projectedSessions.sort((a, b) => {
    const p = priorityOf(a) - priorityOf(b);
    if (p !== 0) return p;
    return b.updatedAtMs - a.updatedAtMs;
  });

  approvals.sort((a, b) => b.createdAtMs - a.createdAtMs);

  return {
    sessions: projectedSessions.slice(0, WATCH_VOICE_MAX_SESSIONS),
    approvals: approvals.slice(0, WATCH_VOICE_MAX_APPROVALS),
  };
}

function extractMessageText(message: RemoteMessage): string {
  const raw = message.content;
  if (typeof raw === 'string') return raw.trim();
  if (raw && typeof raw === 'object') {
    if ('text' in raw && typeof (raw as { text?: unknown }).text === 'string') {
      return String((raw as { text: string }).text).trim();
    }
    if ('message' in raw && typeof (raw as { message?: unknown }).message === 'string') {
      return String((raw as { message: string }).message).trim();
    }
  }
  return '';
}

export function projectWatchSessionMessages(
  messages: readonly RemoteMessage[],
): WatchSessionMessagePreview[] {
  const out: WatchSessionMessagePreview[] = [];
  for (const msg of messages) {
    if (!msg?.id) continue;
    const role: 'user' | 'assistant' | 'system' | null =
      msg.role === 'user'
        ? 'user'
        : msg.role === 'assistant'
          ? 'assistant'
          : msg.role === 'error' || msg.role === 'system'
            ? 'system'
            : null;
    if (!role) continue;
    const text = extractMessageText(msg);
    if (!text) continue;
    const time = formatWatchShortClock(parseTimestampMs(msg.createdAt));
    out.push({
      id: msg.id,
      role,
      text: text.slice(0, 512),
      ...(time ? { time } : {}),
    });
  }
  return out.slice(-WATCH_VOICE_MAX_DETAIL_MESSAGES);
}

function toWatchSelection(selection: RemoteVoiceCallSelection | null): WatchVoiceSelection | null {
  if (!selection) return null;
  return {
    providerId: selection.providerId,
    ...(selection.agent ? { agent: selection.agent } : {}),
    modelId: selection.modelId,
    voice: selection.voice,
    protocol: selection.protocol,
    ...(selection.speed !== undefined ? { speed: selection.speed } : {}),
  };
}

export function projectWatchVoiceSettings(input: {
  companionId: string;
  deviceId: string;
  result: RemoteVoiceCallSettingsResult;
}): WatchVoiceSettingsSnapshot {
  const visible = visibleRemoteVoiceModels(
    input.result.models,
    input.result.selection,
    input.result.previousSelection,
  ).slice(0, WATCH_VOICE_MAX_SETTINGS_MODELS);

  const models: WatchVoiceSettingModelOption[] = visible.map((model: RemoteVoiceCallModelOption) => {
    const protocol = model.protocol ?? 'openai-realtime';
    const voices = resolveRemoteVoiceOptions(model, protocol)
      .slice(0, WATCH_VOICE_MAX_SETTINGS_VOICES)
      .map((v) => ({ id: v.id, name: v.name }));
    return {
      id: model.id,
      name: model.name,
      providerId: model.providerId,
      providerName: model.providerName,
      ...(model.agent ? { agent: model.agent } : {}),
      protocol,
      voices,
    };
  });

  return {
    companionId: input.companionId,
    deviceId: input.deviceId,
    models,
    selection: toWatchSelection(input.result.selection),
    resolvedDefault: toWatchSelection(input.result.resolvedDefault),
  };
}
