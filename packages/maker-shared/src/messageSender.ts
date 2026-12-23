import {
  forwardedRequestDisplayText,
  orcaAutoBridgeBatchCount,
  parseSourceSessionTarget,
  readMessageSourceGroupRequest,
  readMessageSourceGroupThread,
  readMessageSourcePlugin,
  sanitizeSourceMessageClientId,
} from './messageSource.js';

export type MessageSender =
  | { kind: 'lead'; sessionId?: string; deviceId?: string; messageClientId?: string }
  | {
      kind: 'worker';
      role?: string;
      sessionId?: string;
      deviceId?: string;
      messageClientId?: string;
      auto?: boolean;
    }
  | { kind: 'workers'; count: number }
  | { kind: 'task'; title?: string; buddyName?: string; sessionId?: string; deviceId?: string; messageClientId?: string };

export function isOrcaMessageSender(
  sender: MessageSender | null | undefined,
): sender is Exclude<MessageSender, { kind: 'task' }> {
  return sender?.kind === 'lead' || sender?.kind === 'worker' || sender?.kind === 'workers';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function parseEnvelope(content: unknown): Record<string, unknown> | null {
  if (typeof content !== 'string') return asRecord(content);
  if (!content.startsWith('{')) return null;
  try {
    return asRecord(JSON.parse(content));
  } catch {
    return null;
  }
}

function readSenderTarget(origin: Record<string, unknown>): {
  sessionId?: string;
  deviceId?: string;
  messageClientId?: string;
} {
  const target = parseSourceSessionTarget(readText(origin.senderSessionId));
  if (!target) return {};
  const messageClientId = sanitizeSourceMessageClientId(origin.senderMessageClientId);
  return {
    sessionId: target.sessionId,
    ...(target.deviceId ? { deviceId: target.deviceId } : {}),
    ...(messageClientId ? { messageClientId } : {}),
  };
}

export function readMessageSender(content: unknown, agentMeta: unknown): MessageSender | null {
  const meta = asRecord(agentMeta);
  const origin = asRecord(meta?.origin);
  if (!origin) return null;

  if (origin.kind === 'orca') {
    const batchCount = orcaAutoBridgeBatchCount(origin);
    if (batchCount !== undefined) return { kind: 'workers', count: batchCount };
    const envelope = parseEnvelope(content);
    const orcaSource =
      envelope && typeof envelope.content === 'string'
        && (envelope.orcaSource === 'lead' || envelope.orcaSource === 'worker')
        ? envelope.orcaSource
        : undefined;
    const label = readText(origin.senderLabel);
    const target = readSenderTarget(origin);
    if ((orcaSource ?? (label?.toLowerCase() === 'lead' ? 'lead' : 'worker')) === 'lead') {
      return { kind: 'lead', ...target };
    }
    return {
      kind: 'worker',
      ...(label && !/^(lead|worker)$/i.test(label) ? { role: label } : {}),
      ...target,
      ...(origin.autoBridge === true && origin.followUpEvent !== true ? { auto: true } : {}),
    };
  }

  if (origin.kind !== 'session' || readMessageSourcePlugin(meta)) return null;
  if (readMessageSourceGroupRequest(origin) || readMessageSourceGroupThread(origin)) return null;
  const title = readText(origin.senderSessionTitle);
  const buddyName = readText(origin.senderBotName);
  return {
    kind: 'task',
    ...(title ? { title } : {}),
    ...(buddyName ? { buddyName } : {}),
    ...readSenderTarget(origin),
  };
}

export const ORCA_FOLLOW_UP_EVENT_MARKER = '[Auto-bridged: 跟进事件]';
export const ORCA_AUTO_BRIDGE_FAILURE_MARKER = '[Auto-bridged: worker 异常终止]';
const AUTO_REPORT_MARKER = /^\[Auto-bridged: [^\]\n]*\]\n+/;

export type AutoReportOutcome = 'done' | 'failed';

export interface MessageSenderDisplay {
  text: string;
  autoReport?: AutoReportOutcome;
}

export function messageSenderDisplay(sender: MessageSender, text: string): MessageSenderDisplay {
  if (sender.kind !== 'worker' || !sender.auto) return { text: forwardedRequestDisplayText(text) };
  const marker = AUTO_REPORT_MARKER.exec(text)?.[0];
  if (!marker) return { text, autoReport: 'done' };
  const body = text.slice(marker.length);
  return {
    text: body.trim() ? body : text,
    autoReport: marker.trimEnd() === ORCA_AUTO_BRIDGE_FAILURE_MARKER ? 'failed' : 'done',
  };
}

export function sameMessageSender(a: MessageSender | null | undefined, b: MessageSender | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  return ['sessionId', 'deviceId', 'messageClientId', 'role', 'auto', 'count', 'title', 'buddyName'].every(
    (field) => ra[field] === rb[field],
  );
}
