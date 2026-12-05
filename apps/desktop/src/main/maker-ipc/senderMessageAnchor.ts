import { and, desc, eq, gt, inArray, isNull, type SQL } from 'drizzle-orm';

import { isAnsweredAsyncQuestionClientId } from '@cindy/maker-shared/interaction';
import { sanitizeSourceMessageClientId } from '@cindy/maker-shared/message-source';
import {
  isRemoteExecBackgroundWakeupClientId,
  UI_ACTION_TRIGGER_PREFIX,
} from '@cindy/maker-shared/synthetic-trigger';

import type { DbClient } from '../localDb/client/DbClient.js';
import { messageRowid } from '../localDb/retriedUserTurnSupersede.js';
import { messages, sessions } from '../localDb/schema.js';

export interface SenderAnchorMessageRow {
  clientId: string | null;
  role: string;
  content: string | null;
  agentMeta: unknown;
}

function parseMetaRecord(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
}

function startsWithSyntheticTrigger(content: string | null): boolean {
  if (typeof content !== 'string' || !content) return false;
  if (content.startsWith(UI_ACTION_TRIGGER_PREFIX)) return true;
  if (content.startsWith('{')) {
    try {
      const parsed = JSON.parse(content) as { text?: unknown };
      if (typeof parsed?.text === 'string' && parsed.text.startsWith(UI_ACTION_TRIGGER_PREFIX)) {
        return true;
      }
    } catch {
      // Plain text that happens to start with '{' is not a JSON envelope.
    }
  }
  return false;
}

/**
 * Whether a stored message row can serve as a visible jump anchor on both Desktop and Mobile.
 * Hidden synthetic triggers, answered async-question echoes, auto-resume envelopes, internal
 * bot coordination turns, private bot prose and subagent rows render null or stay hidden, so
 * anchoring to them would fail to scroll/highlight.
 */
export function isVisibleSenderAnchorRow(row: SenderAnchorMessageRow): boolean {
  const clientId = sanitizeSourceMessageClientId(row.clientId);
  if (!clientId) return false;
  if (row.role !== 'user' && row.role !== 'assistant') return false;
  const meta = parseMetaRecord(row.agentMeta);
  if (meta?.parentUuid) return false;
  if (row.role === 'user') {
    if (isAnsweredAsyncQuestionClientId(clientId)) return false;
    if (isRemoteExecBackgroundWakeupClientId(clientId)) return false;
    if (meta?.botTaskCoordinationInput === true) return false;
    if (meta?.autoResume === true) return false;
    if (startsWithSyntheticTrigger(row.content)) return false;
    return true;
  }
  if (meta?.botPrivateReply === true) return false;
  if (typeof meta?.systemCardType === 'string' && meta.systemCardType.trim()) return true;
  return typeof row.content === 'string' && row.content.trim().length > 0;
}

export interface ResolveSenderMessageAnchorInput {
  explicitClientId?: string | null;
  candidateClientIds?: ReadonlyArray<string | null | undefined>;
  readMessageByClientId(clientId: string): Promise<SenderAnchorMessageRow | null>;
  readRecentMessages(): Promise<readonly SenderAnchorMessageRow[]>;
}

/**
 * Resolve the sender conversation turn's visible message clientId so clicking a message source
 * navigates not only to the sending task, but directly to the conversation segment where this
 * message was sent. Purely a UI navigation hint — never a permission or authority signal.
 */
export async function resolveSenderMessageAnchor(
  input: ResolveSenderMessageAnchorInput,
): Promise<string | undefined> {
  const explicit = sanitizeSourceMessageClientId(input.explicitClientId);
  if (explicit) return explicit;

  const seen = new Set<string>();
  for (const raw of input.candidateClientIds ?? []) {
    const candidate = sanitizeSourceMessageClientId(raw);
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    const row = await input.readMessageByClientId(candidate);
    if (row && isVisibleSenderAnchorRow(row)) return candidate;
  }

  const recent = await input.readRecentMessages();
  for (const row of recent) {
    if (row.role === 'user' && isVisibleSenderAnchorRow(row)) {
      return sanitizeSourceMessageClientId(row.clientId);
    }
  }
  for (const row of recent) {
    if (row.role === 'assistant' && isVisibleSenderAnchorRow(row)) {
      return sanitizeSourceMessageClientId(row.clientId);
    }
  }
  return undefined;
}

const RECENT_ANCHOR_SCAN_LIMIT = 120;

type SenderAnchorCandidateReader = (
  sessionId: string,
) => ReadonlyArray<string | null | undefined>;

let registeredCandidateReader: SenderAnchorCandidateReader | null = null;

/**
 * Register the live turn-input candidate reader (Desktop main / Node Host).
 * Keeps `readSessionSenderMessageAnchor` usable via static imports without circular deps.
 */
export function setSessionSenderAnchorCandidateReader(
  reader: SenderAnchorCandidateReader | null,
): void {
  registeredCandidateReader = reader;
}

/**
 * Shared Desktop + Node Host DB helper to resolve the visible anchor message clientId in a
 * sender session. Respects `sessions.clearedAt` and `messages.rewindAt` (matching
 * `local-db:messages:around-client-id`), and degrades cleanly to undefined on read errors.
 */
export async function readSessionSenderMessageAnchor(
  db: DbClient['drizzle'] | null | undefined,
  sessionId: string | undefined,
  options?: {
    /** Trusted anchor that bypasses local DB lookup (e.g. remote Worker inputClientId or review card). */
    explicitClientId?: string | null;
    /** Local candidates validated against DB visibility; falls back to registered live-turn reader when omitted. */
    candidateClientIds?: ReadonlyArray<string | null | undefined>;
    capturedTurnOnly?: boolean;
  },
): Promise<string | undefined> {
  const explicit = sanitizeSourceMessageClientId(options?.explicitClientId);
  if (explicit) return explicit;
  if (!db || !sessionId) return undefined;
  try {
    const [sessionRow] = await db
      .select({ clearedAt: sessions.clearedAt })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (!sessionRow) return undefined;
    const clearedAtMs = sessionRow.clearedAt ?? null;
    const visibleConds = clearedAtMs === null ? [] : [gt(messages.createdAt, clearedAtMs)];
    const selectVisibleRows = (condition: SQL) => db
      .select({
        clientId: messages.clientId,
        role: messages.role,
        content: messages.content,
        agentMeta: messages.agentMeta,
      })
      .from(messages)
      .where(and(eq(messages.sessionId, sessionId), isNull(messages.rewindAt), ...visibleConds, condition));
    if (options?.capturedTurnOnly) {
      const candidateIds = [...new Set(options.candidateClientIds?.flatMap((value) => {
        const clientId = sanitizeSourceMessageClientId(value);
        return clientId ? [clientId] : [];
      }))];
      if (!candidateIds.length) return undefined;
      const rows = await selectVisibleRows(inArray(messages.clientId, candidateIds));
      const visibleIds = new Set(rows.filter(isVisibleSenderAnchorRow).map((row) => row.clientId));
      return candidateIds.find((id) => visibleIds.has(id));
    }
    const liveCandidates = registeredCandidateReader?.(sessionId) ?? [];
    const candidateClientIds = options?.candidateClientIds
      ? [...options.candidateClientIds, ...liveCandidates]
      : liveCandidates;
    return await resolveSenderMessageAnchor({
      candidateClientIds,
      readMessageByClientId: async (clientId) => {
        const [row] = await selectVisibleRows(eq(messages.clientId, clientId)).limit(1);
        return row ?? null;
      },
      readRecentMessages: async () =>
        selectVisibleRows(inArray(messages.role, ['user', 'assistant']))
          .orderBy(desc(messages.createdAt), desc(messageRowid))
          .limit(RECENT_ANCHOR_SCAN_LIMIT),
    });
  } catch {
    return undefined;
  }
}
