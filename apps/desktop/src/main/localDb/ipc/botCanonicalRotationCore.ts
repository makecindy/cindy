import { and, eq, inArray, sql } from 'drizzle-orm';
import { extractIpcError } from '../../../shared/ipcError.js';
import type { DbClient } from '../client/DbClient.js';
import { botDelegations, botProfiles, botSessionLinks, messages, sessions } from '../schema.js';
import type {
  CreateBotCanonicalSessionInput,
  CreateBotCanonicalSessionResult,
} from './botCanonicalSessionCore.js';

export const BOT_CANONICAL_ROTATE_SOFT_MESSAGES = 800;
export const BOT_CANONICAL_ROTATE_HARD_MESSAGES = 2_000;
export const BOT_CANONICAL_ROTATE_SOFT_BYTES = 8 * 1024 * 1024;
export const BOT_CANONICAL_ROTATE_HARD_BYTES = 16 * 1024 * 1024;
export const BOT_CANONICAL_ROTATE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const BOT_CANONICAL_ROTATE_AGE_MIN_MESSAGES = 40;
export const BOT_CANONICAL_ROTATE_IDLE_MS = 30 * 60 * 1000;
export const BOT_CANONICAL_ROTATE_INITIAL_DELAY_MS = 90_000;
export const BOT_CANONICAL_ROTATE_INTERVAL_MS = 60 * 60 * 1000;

export type BotCanonicalRotationReason =
  | 'hard-messages'
  | 'hard-bytes'
  | 'soft-messages'
  | 'soft-bytes'
  | 'age';

export interface BotCanonicalRotationPolicy {
  softMessages: number;
  hardMessages: number;
  softBytes: number;
  hardBytes: number;
  maxAgeMs: number;
  ageMinMessages: number;
  idleMs: number;
}

export const DEFAULT_BOT_CANONICAL_ROTATION_POLICY: BotCanonicalRotationPolicy = {
  softMessages: BOT_CANONICAL_ROTATE_SOFT_MESSAGES,
  hardMessages: BOT_CANONICAL_ROTATE_HARD_MESSAGES,
  softBytes: BOT_CANONICAL_ROTATE_SOFT_BYTES,
  hardBytes: BOT_CANONICAL_ROTATE_HARD_BYTES,
  maxAgeMs: BOT_CANONICAL_ROTATE_MAX_AGE_MS,
  ageMinMessages: BOT_CANONICAL_ROTATE_AGE_MIN_MESSAGES,
  idleMs: BOT_CANONICAL_ROTATE_IDLE_MS,
};

export interface BotCanonicalRotationMetrics {
  messageCount: number;
  contentBytes: number;
  createdAt: number;
  lastActivityAt: number;
}

export type BotCanonicalRotationDecision =
  | { shouldRotate: false }
  | { shouldRotate: true; reason: BotCanonicalRotationReason };

export function evaluateBotCanonicalRotation(
  metrics: BotCanonicalRotationMetrics,
  now: number,
  policy: BotCanonicalRotationPolicy = DEFAULT_BOT_CANONICAL_ROTATION_POLICY,
): BotCanonicalRotationDecision {
  if (metrics.messageCount >= policy.hardMessages) {
    return { shouldRotate: true, reason: 'hard-messages' };
  }
  if (metrics.contentBytes >= policy.hardBytes) {
    return { shouldRotate: true, reason: 'hard-bytes' };
  }
  if (now - metrics.lastActivityAt < policy.idleMs) {
    return { shouldRotate: false };
  }
  if (metrics.messageCount >= policy.softMessages) {
    return { shouldRotate: true, reason: 'soft-messages' };
  }
  if (metrics.contentBytes >= policy.softBytes) {
    return { shouldRotate: true, reason: 'soft-bytes' };
  }
  if (
    metrics.messageCount >= policy.ageMinMessages
    && now - metrics.createdAt >= policy.maxAgeMs
  ) {
    return { shouldRotate: true, reason: 'age' };
  }
  return { shouldRotate: false };
}

export interface BotCanonicalRotationPorts {
  client: DbClient;
  assertCurrent(): void;
  rotate(input: CreateBotCanonicalSessionInput): Promise<CreateBotCanonicalSessionResult>;
  hasDraft?(sessionId: string): Promise<boolean> | boolean;
  now?: () => number;
  policy?: BotCanonicalRotationPolicy;
  log?: {
    info?(message: string, fields?: Record<string, unknown>): void;
    warn?(message: string, fields?: Record<string, unknown>): void;
  };
}

export interface BotCanonicalRotationOutcome {
  botId: string;
  previousSessionId: string;
  nextSessionId: string;
  reason: BotCanonicalRotationReason;
  messageCount: number;
  contentBytes: number;
}

function isHardRotationReason(reason: BotCanonicalRotationReason): boolean {
  return reason === 'hard-messages' || reason === 'hard-bytes';
}

async function hasActiveBotDelegation(client: DbClient, sessionId: string): Promise<boolean> {
  try {
    const rows = await client.drizzle
      .select({ id: botDelegations.id })
      .from(botDelegations)
      .where(
        and(
          eq(botDelegations.parentSessionId, sessionId),
          inArray(botDelegations.status, ['queued', 'running', 'waiting']),
        ),
      )
      .limit(1);
    return rows.length > 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(message)) return false;
    throw error;
  }
}

function isSkippableRotationError(error: unknown): boolean {
  const code = extractIpcError(error)?.code
    ?? (error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : '');
  return code === 'SESSION_RUNNING' || code === 'PRECONDITION_FAILED';
}

export async function rotateOversizedBotCanonicalSessions(
  ports: BotCanonicalRotationPorts,
): Promise<BotCanonicalRotationOutcome[]> {
  const now = (ports.now ?? Date.now)();
  const policy = ports.policy ?? DEFAULT_BOT_CANONICAL_ROTATION_POLICY;
  ports.assertCurrent();

  const boundaries = ports.client.drizzle.select({
    sessionId: messages.sessionId,
    at: sql<number>`max(${messages.createdAt})`.as('rebuilt_at'),
  }).from(messages).where(and(
    inArray(messages.role, ['context_rebuild', 'agent_switch']),
    sql`${messages.rewindAt} is null`,
  )).groupBy(messages.sessionId).as('boundaries');
  const rows = await ports.client.drizzle
    .select({
      botId: botProfiles.id,
      currentVersion: botProfiles.currentVersion,
      sessionId: sessions.id,
      createdAt: sql<number>`max(${sessions.createdAt}, coalesce(${boundaries.at}, 0))`,
      updatedAt: sessions.updatedAt,
      lastActivityAt: sessions.lastActivityAt,
      messageCount: sql<number>`count(${messages.id})`,
      contentBytes: sql<number>`coalesce(sum(length(cast(${messages.content} as blob))), 0)`,
      lastMessageAt: sql<number | null>`max(${messages.createdAt})`,
    })
    .from(botProfiles)
    .innerJoin(
      botSessionLinks,
      and(
        eq(botSessionLinks.botId, botProfiles.id),
        eq(botSessionLinks.role, 'canonical'),
      ),
    )
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .leftJoin(boundaries, eq(boundaries.sessionId, sessions.id))
    .leftJoin(messages, and(eq(messages.sessionId, sessions.id),
      sql`${messages.createdAt} > coalesce(${boundaries.at}, -1)`,
      sql`${messages.rewindAt} is null`))
    .where(
      and(
        eq(botProfiles.status, 'active'),
        eq(sessions.status, 'active'),
        eq(sessions.source, 'bot'),
      ),
    )
    .groupBy(
      botProfiles.id,
      botProfiles.currentVersion,
      sessions.id,
      sessions.createdAt,
      sql`${boundaries.at}`,
      sessions.updatedAt,
      sessions.lastActivityAt,
    );

  const rotated: BotCanonicalRotationOutcome[] = [];
  for (const row of rows) {
    ports.assertCurrent();
    const messageCount = Number(row.messageCount ?? 0);
    const contentBytes = Number(row.contentBytes ?? 0);
    const lastActivityAt = Math.max(
      Number(row.lastMessageAt ?? 0),
      Number(row.lastActivityAt ?? 0),
      Number(row.updatedAt ?? 0),
      Number(row.createdAt ?? 0),
    );
    const decision = evaluateBotCanonicalRotation(
      {
        messageCount,
        contentBytes,
        createdAt: Number(row.createdAt ?? 0),
        lastActivityAt,
      },
      now,
      policy,
    );
    if (!decision.shouldRotate) continue;
    if (ports.hasDraft && await ports.hasDraft(row.sessionId)) continue;
    if (!isHardRotationReason(decision.reason) && await hasActiveBotDelegation(ports.client, row.sessionId)) {
      continue;
    }
    ports.assertCurrent();
    try {
      const result = await ports.rotate({
        botId: row.botId,
        expectedCanonicalSessionId: row.sessionId,
        expectedProfileVersion: row.currentVersion,
        allowRotateActive: true,
      });
      if (!result.created || result.canonicalSessionId === row.sessionId) continue;
      const outcome: BotCanonicalRotationOutcome = {
        botId: row.botId,
        previousSessionId: row.sessionId,
        nextSessionId: result.canonicalSessionId,
        reason: decision.reason,
        messageCount,
        contentBytes,
      };
      rotated.push(outcome);
      ports.log?.info?.('Rotated oversized companion canonical session', {
        botId: outcome.botId,
        previousSessionId: outcome.previousSessionId,
        nextSessionId: outcome.nextSessionId,
        reason: outcome.reason,
        messageCount: outcome.messageCount,
        contentBytes: outcome.contentBytes,
      });
    } catch (error) {
      ports.assertCurrent();
      if (isSkippableRotationError(error)) continue;
      ports.log?.warn?.('Skipped companion canonical session rotation after unexpected error', {
        botId: row.botId,
        sessionId: row.sessionId,
        reason: decision.reason,
        error: String(error),
      });
    }
  }
  return rotated;
}

export function startBotCanonicalRotationMaintenance(
  read: () => BotCanonicalRotationPorts | null,
  options?: {
    initialDelayMs?: number;
    intervalMs?: number;
    log?: { warn?(message: string, fields?: Record<string, unknown>): void };
  },
): () => void {
  const initialDelayMs = options?.initialDelayMs ?? BOT_CANONICAL_ROTATE_INITIAL_DELAY_MS;
  const intervalMs = options?.intervalMs ?? BOT_CANONICAL_ROTATE_INTERVAL_MS;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const schedule = (delayMs: number) => {
    if (stopped) return;
    timer = setTimeout(() => {
      void scan();
    }, delayMs);
    timer.unref?.();
  };

  const scan = async () => {
    try {
      const ports = read();
      if (ports && !stopped) {
        await rotateOversizedBotCanonicalSessions({
          ...ports,
          assertCurrent() {
            if (stopped) throw new Error('Companion canonical rotation stopped');
            ports.assertCurrent();
          },
        });
      }
    } catch (error) {
      options?.log?.warn?.('Companion canonical rotation sweep postponed', {
        error: String(error),
      });
    } finally {
      if (!stopped) schedule(intervalMs);
    }
  };

  schedule(initialDelayMs);
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
}
