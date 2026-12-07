/**
 * Who sent a `role: 'user'` row when it was not the person at the keyboard: an agent in the
 * same collaboration (Lead / Worker), several Workers' merged automatic reports, or another
 * task. Desktop and Mobile both read it from here, from host-stamped fields only — the same
 * `agentMeta.origin` the source labels and the model's source note use
 * (`docs/product-rules/message-source.md`).
 *
 * Display only: never a permission or trust signal. Anyone can type the `{ orcaSource, content }`
 * envelope by hand, so the envelope alone never makes a row an agent's.
 */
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
      /** The Worker's role as the host resolved it; absent when it only knew "Worker". */
      role?: string;
      sessionId?: string;
      deviceId?: string;
      messageClientId?: string;
      /** The host forwarded the Worker's result itself (`origin.autoBridge`), not the Worker. */
      auto?: boolean;
    }
  /** Several Workers' automatic reports merged into one row, which no single Worker sent. */
  | { kind: 'workers'; count: number }
  | { kind: 'task'; title?: string; buddyName?: string; sessionId?: string; deviceId?: string; messageClientId?: string };

/** The collaboration senders (everything except an ordinary task's message). */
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

/** The sender's task; a `device::task` id means it runs on another device. */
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

/**
 * @param content the row's content: the persisted string, or its parsed value. Collaboration
 * rows are saved as `{ orcaSource, content }`; the envelope only tells the direction.
 * @param agentMeta the row's `agentMeta`; only its host-stamped `origin` (and `sourcePlugin`)
 * decides whether an agent sent it.
 */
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
      // The host falls back to "Worker" / "Lead" when it cannot find the role.
      ...(label && !/^(lead|worker)$/i.test(label) ? { role: label } : {}),
      ...target,
      ...(origin.autoBridge === true ? { auto: true } : {}),
    };
  }

  // A plugin that dispatches from a task is the sender; the task is only where it ran.
  if (origin.kind !== 'session' || readMessageSourcePlugin(meta)) return null;
  // Words a person said in a group chat reach the task this way too; no agent sent them.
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

/**
 * The fixed first line the host gives a Worker's report it forwarded because the Worker's turn
 * ended in an error (Desktop `ORCA_AUTO_BRIDGE_FAILURE_HEADER`). Written for the Lead's model.
 */
export const ORCA_AUTO_BRIDGE_FAILURE_MARKER = '[Auto-bridged: worker 异常终止]';
const AUTO_REPORT_MARKER = /^\[Auto-bridged: [^\]\n]*\]\n+/;

export type AutoReportOutcome = 'done' | 'failed';

export interface MessageSenderDisplay {
  /** What to draw; the stored text, copy and history keep the original. */
  text: string;
  /** Set for a result the host forwarded itself (`origin.autoBridge`). */
  autoReport?: AutoReportOutcome;
}

/**
 * What to show for a row an agent sent. The host opens a result it forwarded itself with a
 * bracketed line written for the Lead's model: take it off the visible text and keep what it said
 * as an outcome. Only rows the host stamped `autoBridge` lose that line; a row without the line,
 * or with nothing after it, stays whole.
 */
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

/** Same sender, field by field (for keeping memoised rows stable). */
export function sameMessageSender(a: MessageSender | null | undefined, b: MessageSender | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  return ['sessionId', 'deviceId', 'messageClientId', 'role', 'auto', 'count', 'title', 'buddyName'].every(
    (field) => ra[field] === rb[field],
  );
}
