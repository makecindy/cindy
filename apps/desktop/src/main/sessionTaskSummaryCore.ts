import { and, count, eq, gt, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import type { AgentKind } from '@cindy/maker-core';

import type { DbClient } from './localDb/client/DbClient.js';
import { isBotDmThreadSql } from './localDb/botDmThreadAuthorityCore.js';
import { latestMessageText, latestVisiblePreview } from './localDb/latestMessageText.js';
import { messages, sessions } from './localDb/schema.js';
import { createLogger } from './logger.js';
import {
  STALE_SHORT_MS,
  SUMMARY_STALE_MAX_CHARS,
  SUMMARY_PROMPT,
  sanitize,
  isScheduledSession,
  pickTier,
  maxCharsForTier,
  hasSummarizableMaterial,
  shouldGeneratePinnedCardSummary,
  shouldVoidSummaryAfterGenerationAttempt,
  nonCardTurnDisplayPatch,
  sessionListPreviewPatch,
  shouldForceGenerateOnClear,
  shouldScheduleForceGenerateAfterInFlight,
} from './sessionTaskSummary.logic.js';

const log = createLogger('sessionTaskSummary');

const THROTTLE_MS = 20_000;
const BACKFILL_MAX = 20;
const taskSummarySession = sql`NOT ${sql.raw(isBotDmThreadSql)}`;
const SUMMARY_MAX_TOKENS = 120;
const UTILITY_TIMEOUT_MS = 30_000;

export interface TaskSummaryScope {
  readonly client: DbClient;
  isCurrent(): boolean;
  publish(sessionId: string, patch: Record<string, unknown>): void;
}

export interface TaskSummaryUtilityRequest {
  source: 'task-summary';
  sessionId: string;
  maxTokens: number;
  timeoutMs: number;
  disableReasoning?: boolean;
  reasoningEffort?: 'minimal';
  beforeDispatch: () => Promise<boolean>;
}

export interface TaskSummaryOneShotRequest {
  source: 'task-summary';
  sessionId: string;
  maxTokens: number;
  beforeDispatch: (route?: { model?: string }) => Promise<boolean>;
}

export interface SessionTaskSummaryPorts {
  captureScope(): TaskSummaryScope | null;
  readAuxiliaryChain(): { source: string; snapshot: string };
  requestUtilityText(prompt: string, request: TaskSummaryUtilityRequest): Promise<{ ok: true; text: string } | { ok: false }>;
  agentSupportsOneShot(agentKind: AgentKind): boolean;
  isAgentOneShotRouteDisabled(agentKind: AgentKind, model?: string): Promise<boolean>;
  oneShot(agentKind: AgentKind, prompt: string, request: TaskSummaryOneShotRequest): Promise<string>;
}

export interface SessionTaskSummaryCore {
  setPinnedSectionCardMode(enabled: boolean): void;
  isPinnedSectionCard(): boolean;
  maybeGenerate(sessionId: string, opts?: { force?: boolean }): Promise<void>;
  backfill(): Promise<void>;
}

export function createSessionTaskSummaryCore(ports: SessionTaskSummaryPorts): SessionTaskSummaryCore {
  let pinnedSectionIsCard = false;
  let backfilledClient: DbClient | null = null;
  const inFlight = new Map<string, Promise<void>>();
  const lastGeneratedAt = new Map<string, number>();

  function captureScope(): TaskSummaryScope | null {
    try {
      const scope = ports.captureScope();
      return scope && scope.isCurrent() ? scope : null;
    } catch {
      return null;
    }
  }

  function isScopeCurrent(scope: TaskSummaryScope, chainSnapshot?: string): boolean {
    try {
      return scope.isCurrent() && (chainSnapshot === undefined || ports.readAuxiliaryChain().snapshot === chainSnapshot);
    } catch {
      return false;
    }
  }

  function publish(scope: TaskSummaryScope, sessionId: string, patch: Record<string, unknown>): void {
    if (!isScopeCurrent(scope)) return;
    try {
      scope.publish(sessionId, patch);
    } catch (err) {
      log.warn('publish task summary patch failed (swallowed)', { sessionId, error: String(err) });
    }
  }

  async function stopClearBecauseCard(sessionId: string): Promise<boolean> {
    if (!pinnedSectionIsCard) return false;
    const sessionGenerateInFlight = inFlight.has(sessionId);
    if (shouldForceGenerateOnClear({ pinnedSectionIsCard: true, sessionGenerateInFlight })) {
      await maybeGenerate(sessionId, { force: true });
      return true;
    }
    if (shouldScheduleForceGenerateAfterInFlight({ pinnedSectionIsCard: true, sessionGenerateInFlight })) {
      const pending = inFlight.get(sessionId);
      if (pending) {
        void pending
          .catch(() => undefined)
          .then(() => {
            if (!pinnedSectionIsCard) return;
            return maybeGenerate(sessionId, { force: true });
          });
      }
    }
    return true;
  }

  async function clearSummary(scope: TaskSummaryScope, sessionId: string): Promise<void> {
    try {
      if (await stopClearBecauseCard(sessionId)) return;
      let preview: string | null = null;
      try {
        preview = await latestVisiblePreview(sessionId, scope.client);
      } catch (err) {
        log.warn('latest visible preview for list settle failed (swallowed)', { sessionId, error: String(err) });
      }
      if (await stopClearBecauseCard(sessionId)) return;
      if (!isScopeCurrent(scope)) return;
      const db = scope.client.drizzle;
      const [row] = await db
        .select({ summary: sessions.summary, topic: sql<number>`${sql.raw(isBotDmThreadSql)}` })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      if (row?.topic) {
        publish(scope, sessionId, sessionListPreviewPatch(preview));
        return;
      }
      if (row?.summary) {
        if (await stopClearBecauseCard(sessionId)) return;
        if (!isScopeCurrent(scope)) return;
        await db.update(sessions).set({ summary: null }).where(eq(sessions.id, sessionId));
        if (await stopClearBecauseCard(sessionId)) return;
      }
      lastGeneratedAt.delete(sessionId);
      publish(scope, sessionId, nonCardTurnDisplayPatch(preview));
    } catch (err) {
      log.warn('clear stale task summary failed (swallowed)', { sessionId, error: String(err) });
    }
  }

  function setPinnedSectionCardMode(enabled: boolean): void {
    const next = enabled === true;
    const was = pinnedSectionIsCard;
    pinnedSectionIsCard = next;
    if (next && !was) {
      backfilledClient = null;
      void backfill();
    }
  }

  async function maybeGenerate(sessionId: string, opts: { force?: boolean } = {}): Promise<void> {
    if (!pinnedSectionIsCard) {
      if (!opts.force) return;
      const scope = captureScope();
      if (scope) await clearSummary(scope, sessionId);
      return;
    }
    const existing = inFlight.get(sessionId);
    if (existing) {
      if (!opts.force) return;
      await existing.catch(() => undefined);
      const successor = inFlight.get(sessionId);
      if (successor) {
        await successor.catch(() => undefined);
        return;
      }
    }
    if (!opts.force) {
      const last = lastGeneratedAt.get(sessionId);
      if (last !== undefined && Date.now() - last < THROTTLE_MS) return;
    }
    const scope = captureScope();
    if (!scope) return;
    const run = generateOnce(scope, sessionId);
    inFlight.set(sessionId, run);
    try {
      await run;
    } finally {
      if (inFlight.get(sessionId) === run) inFlight.delete(sessionId);
    }
  }

  async function generateOnce(scope: TaskSummaryScope, sessionId: string): Promise<void> {
    let wroteFresh = false;
    try {
      const chain = ports.readAuxiliaryChain();
      const db = scope.client.drizzle;
      const [session] = await db
        .select({
          title: sessions.title,
          status: sessions.status,
          pinnedAt: sessions.pinnedAt,
          agentKind: sessions.agentKind,
          source: sessions.source,
          updatedAt: sessions.updatedAt,
          userSendAt: sessions.userSendAt,
          clearedAt: sessions.clearedAt,
        })
        .from(sessions)
        .where(and(eq(sessions.id, sessionId), taskSummarySession))
        .limit(1);
      if (!session || !shouldGeneratePinnedCardSummary({
        status: session.status,
        pinnedAt: session.pinnedAt,
        pinnedSectionIsCard,
      })) {
        return;
      }
      const isScheduled = isScheduledSession(session.source, session.title);
      const msgCountConds = [eq(messages.sessionId, sessionId), isNull(messages.rewindAt)];
      if (session.clearedAt != null) msgCountConds.push(gt(messages.createdAt, session.clearedAt));
      const [userMsg, assistantMsg, [msgCount]] = await Promise.all([
        latestMessageText(sessionId, 'user', scope.client),
        latestMessageText(sessionId, 'assistant', scope.client),
        db.select({ n: count() }).from(messages).where(and(...msgCountConds)),
      ]);
      if (!hasSummarizableMaterial(userMsg, assistantMsg)) return;
      const messageCount = msgCount?.n ?? 0;
      const inactiveMs = Date.now() - (session.userSendAt ?? session.updatedAt);
      const tier = pickTier({ inactiveMs, messageCount, isScheduled });
      const agentKind: AgentKind =
        session.agentKind === 'codex' || session.agentKind === 'pi' ? session.agentKind : 'claude-code';
      const prompt = SUMMARY_PROMPT(session.title, userMsg, assistantMsg, tier);
      const isCurrent = () => isScopeCurrent(scope, chain.snapshot);
      const utility = await ports.requestUtilityText(prompt, {
        source: 'task-summary',
        sessionId,
        maxTokens: SUMMARY_MAX_TOKENS,
        timeoutMs: UTILITY_TIMEOUT_MS,
        beforeDispatch: async () => isCurrent(),
      });
      if (!isCurrent()) return;
      const beforeSessionAgentDispatch = async (route?: { model?: string }) => {
        if (!isCurrent()) return false;
        if (await ports.isAgentOneShotRouteDisabled(agentKind, route?.model)) return false;
        return isCurrent();
      };
      const text = utility.ok
        ? utility.text
        : session.agentKind === 'acp' || chain.source !== 'auto' || !ports.agentSupportsOneShot(agentKind) || !(await beforeSessionAgentDispatch())
          ? ''
          : await ports.oneShot(agentKind, prompt, {
              source: 'task-summary',
              sessionId,
              maxTokens: SUMMARY_MAX_TOKENS,
              beforeDispatch: beforeSessionAgentDispatch,
            });
      const summary = sanitize(text, maxCharsForTier(tier));
      if (!summary || !isCurrent()) return;
      if (!pinnedSectionIsCard || session.pinnedAt == null) return;
      const saved = await db.update(sessions).set({ summary }).where(and(
        eq(sessions.id, sessionId),
        eq(sessions.status, 'active'),
        eq(sessions.pinnedAt, session.pinnedAt),
        session.clearedAt == null ? isNull(sessions.clearedAt) : eq(sessions.clearedAt, session.clearedAt),
        session.userSendAt == null ? isNull(sessions.userSendAt) : eq(sessions.userSendAt, session.userSendAt),
      )).run();
      if (!saved.changes || !isCurrent()) return;
      lastGeneratedAt.set(sessionId, Date.now());
      wroteFresh = true;
      publish(scope, sessionId, { summary });
    } catch (err) {
      log.warn('generate task summary failed (swallowed)', { sessionId, error: String(err) });
    } finally {
      if (shouldVoidSummaryAfterGenerationAttempt({ wroteFresh, pinnedSectionIsCard })) {
        await clearSummary(scope, sessionId);
      }
    }
  }

  async function backfill(): Promise<void> {
    if (!pinnedSectionIsCard) return;
    const scope = captureScope();
    if (!scope || backfilledClient === scope.client) return;
    backfilledClient = scope.client;
    try {
      const rows = await scope.client.drizzle
        .select({ id: sessions.id })
        .from(sessions)
        .where(and(
          eq(sessions.status, 'active'),
          isNotNull(sessions.pinnedAt),
          taskSummarySession,
          or(
            isNull(sessions.summary),
            and(
              lt(sql`coalesce(${sessions.userSendAt}, ${sessions.updatedAt})`, Date.now() - STALE_SHORT_MS),
              sql`length(${sessions.summary}) > ${SUMMARY_STALE_MAX_CHARS}`,
            ),
          ),
        ))
        .limit(BACKFILL_MAX);
      for (const row of rows) {
        if (!isScopeCurrent(scope)) return;
        await maybeGenerate(row.id);
      }
    } catch (err) {
      log.warn('backfill pinned summaries failed (swallowed)', { error: String(err) });
    }
  }

  return {
    setPinnedSectionCardMode,
    isPinnedSectionCard: () => pinnedSectionIsCard,
    maybeGenerate,
    backfill,
  };
}
