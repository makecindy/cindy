import { BrowserWindow } from 'electron';
import { and, count, desc, eq, gt, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';

import { getMaker } from './maker-host/index.js';
import { isAgentOneShotRouteDisabled } from './maker-host/model-route-guard-live.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from './appSessionState.js';
import { agentSupportsOneShot, requestUtilityText } from './utility-model/oneShotCandidates.js';
import {
  getEffectiveAuxiliaryModelChain,
  getEffectiveAuxiliaryModelChainSnapshot,
} from './utility-model/resolveAuxiliaryModelChain.js';
import { getDbClient } from './localDb/client/current.js';
import { latestMessageText, latestVisiblePreview } from './localDb/latestMessageText.js';
import { messages, sessions } from './localDb/schema.js';
import { createLogger } from './logger.js';
import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
  tapWindowBroadcast,
  type DataOwnerBroadcastScope,
} from './device-link/broadcast-tap.js';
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

let pinnedSectionIsCard = false;
let backfillDone = false;

const inFlight = new Map<string, Promise<void>>();
const lastGeneratedAt = new Map<string, number>();

function captureOwnerScope(): DataOwnerBroadcastScope | null {
  try {
    return captureDataOwnerBroadcastScope();
  } catch {
    return null;
  }
}

function isOwnerScopeCurrent(scope: DataOwnerBroadcastScope | null): boolean {
  if (scope === null) return true;
  try {
    return isDataOwnerBroadcastScopeCurrent(scope);
  } catch {
    return false;
  }
}

function isAuxiliaryOwnerScopeCurrent(scopeKey: string, chainSnapshot?: string): boolean {
  try {
    return !isAppSessionBoundaryPending()
      && activeOwnerScopeKey() === scopeKey
      && (chainSnapshot === undefined || getEffectiveAuxiliaryModelChainSnapshot() === chainSnapshot);
  } catch {
    return false;
  }
}

function broadcastPatched(
  sessionId: string,
  patch: Record<string, unknown>,
  ownerScope?: DataOwnerBroadcastScope | null,
): void {
  if (ownerScope !== undefined && !isOwnerScopeCurrent(ownerScope)) return;
  const hasCapturedScope = ownerScope !== undefined && ownerScope !== null;
  const ownerStamp = hasCapturedScope ? ownerScope.ownerStamp : undefined;
  if (hasCapturedScope) {
    tapWindowBroadcast('local-db:sessions:patched', { sessionId, patch }, ownerStamp);
  } else {
    tapWindowBroadcast('local-db:sessions:patched', { sessionId, patch });
  }
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      if (hasCapturedScope) {
        win.webContents.send('local-db:sessions:patched', { sessionId, patch }, ownerStamp);
      } else {
        win.webContents.send('local-db:sessions:patched', { sessionId, patch });
      }
    } catch {
    }
  }
}

export function broadcastSessionListPreview(
  sessionId: string,
  preview: string | null,
  ownerScope?: DataOwnerBroadcastScope | null,
): void {
  broadcastPatched(sessionId, sessionListPreviewPatch(preview), ownerScope);
}

export async function refreshSessionListPreview(sessionId: string): Promise<void> {
  const ownerScope = captureOwnerScope();
  try {
    const preview = await latestVisiblePreview(sessionId);
    if (!isOwnerScopeCurrent(ownerScope)) return;
    broadcastSessionListPreview(sessionId, preview, ownerScope);
  } catch (err) {
    log.warn('refresh session list preview failed (swallowed)', {
      sessionId,
      error: String(err),
    });
  }
}

async function stopClearBecauseCard(sessionId: string): Promise<boolean> {
  if (!pinnedSectionIsCard) return false;
  const sessionGenerateInFlight = inFlight.has(sessionId);
  if (
    shouldForceGenerateOnClear({
      pinnedSectionIsCard: true,
      sessionGenerateInFlight,
    })
  ) {
    await maybeGenerateSessionTaskSummary(sessionId, { force: true });
    return true;
  }
  if (
    shouldScheduleForceGenerateAfterInFlight({
      pinnedSectionIsCard: true,
      sessionGenerateInFlight,
    })
  ) {
    const pending = inFlight.get(sessionId);
    if (pending) {
      void pending
        .catch(() => undefined)
        .then(() => {
          if (!pinnedSectionIsCard) return;
          return maybeGenerateSessionTaskSummary(sessionId, { force: true });
        });
    }
  }
  return true;
}

async function clearSessionTaskSummary(sessionId: string): Promise<void> {
  try {
    if (await stopClearBecauseCard(sessionId)) return;
    let preview: string | null = null;
    try {
      preview = await latestVisiblePreview(sessionId);
    } catch (err) {
      log.warn('latest visible preview for list settle failed (swallowed)', {
        sessionId,
        error: String(err),
      });
    }
    if (await stopClearBecauseCard(sessionId)) return;
    const db = getDbClient().drizzle;
    const [row] = await db
      .select({ summary: sessions.summary })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (row?.summary) {
      if (await stopClearBecauseCard(sessionId)) return;
      await db.update(sessions).set({ summary: null }).where(eq(sessions.id, sessionId));
      if (await stopClearBecauseCard(sessionId)) return;
    }
    lastGeneratedAt.delete(sessionId);
    broadcastPatched(sessionId, nonCardTurnDisplayPatch(preview));
  } catch (err) {
    log.warn('clear stale task summary failed (swallowed)', {
      sessionId,
      error: String(err),
    });
  }
}

export function setPinnedSectionCardMode(enabled: boolean): void {
  const next = enabled === true;
  const was = pinnedSectionIsCard;
  pinnedSectionIsCard = next;
  if (next && !was) {
    backfillDone = false;
    void backfillPinnedSessionSummaries();
  }
}

export async function maybeGenerateSessionTaskSummary(
  sessionId: string,
  opts: { force?: boolean } = {},
): Promise<void> {
  if (!pinnedSectionIsCard) {
    if (opts.force) await clearSessionTaskSummary(sessionId);
    return;
  }
  const existing = inFlight.get(sessionId);
  if (existing) {
    if (!opts.force) return;
    await existing.catch(() => undefined);
  }
  if (!opts.force) {
    const last = lastGeneratedAt.get(sessionId);
    if (last !== undefined && Date.now() - last < THROTTLE_MS) return;
  }

  const run = generateSummaryOnce(sessionId);
  inFlight.set(sessionId, run);
  try {
    await run;
  } finally {
    if (inFlight.get(sessionId) === run) inFlight.delete(sessionId);
  }
}

async function generateSummaryOnce(sessionId: string): Promise<void> {
  let wroteFresh = false;
  try {
    const ownerScopeKey = activeOwnerScopeKey();
    const auxiliaryChain = getEffectiveAuxiliaryModelChain();
    const auxiliaryChainSnapshot = getEffectiveAuxiliaryModelChainSnapshot();
    const db = getDbClient().drizzle;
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
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (
      !session ||
      !shouldGeneratePinnedCardSummary({
        status: session.status,
        pinnedAt: session.pinnedAt,
        pinnedSectionIsCard,
      })
    ) {
      return;
    }
    const isScheduled = isScheduledSession(session.source, session.title);

    const msgCountConds = [eq(messages.sessionId, sessionId), isNull(messages.rewindAt)];
    if (session.clearedAt != null) msgCountConds.push(gt(messages.createdAt, session.clearedAt));

    const [userMsg, assistantMsg, [msgCount]] = await Promise.all([
      latestMessageText(sessionId, 'user'),
      latestMessageText(sessionId, 'assistant'),
      db
        .select({ n: count() })
        .from(messages)
        .where(and(...msgCountConds)),
    ]);
    if (!hasSummarizableMaterial(userMsg, assistantMsg)) return;

    const messageCount = msgCount?.n ?? 0;
    const inactiveMs = Date.now() - (session.userSendAt ?? session.updatedAt);
    const tier = pickTier({ inactiveMs, messageCount, isScheduled });

    const agentKind =
      session.agentKind === 'codex' || session.agentKind === 'pi'
        ? session.agentKind
        : 'claude-code';
    const prompt = SUMMARY_PROMPT(session.title, userMsg, assistantMsg, tier);
    const utility = await requestUtilityText(getMaker(), prompt, {
      source: 'task-summary', sessionId,
      maxTokens: 120,
      timeoutMs: 30_000,
      beforeDispatch: async () => isAuxiliaryOwnerScopeCurrent(ownerScopeKey, auxiliaryChainSnapshot),
    });
    if (!isAuxiliaryOwnerScopeCurrent(ownerScopeKey, auxiliaryChainSnapshot)) return;
    const beforeSessionAgentDispatch = async (route?: { model?: string }) => {
      if (!isAuxiliaryOwnerScopeCurrent(ownerScopeKey, auxiliaryChainSnapshot)) return false;
      if (await isAgentOneShotRouteDisabled(agentKind, route?.model)) return false;
      return isAuxiliaryOwnerScopeCurrent(ownerScopeKey, auxiliaryChainSnapshot);
    };
    const text = utility.ok
      ? utility.text
      : auxiliaryChain.source !== 'auto' ||
          !agentSupportsOneShot(agentKind) ||
          !(await beforeSessionAgentDispatch())
        ? ''
        : await getMaker().oneShot(agentKind, prompt, {
            source: 'task-summary', sessionId,
            maxTokens: 120,
            beforeDispatch: beforeSessionAgentDispatch,
          });
    const summary = sanitize(text, maxCharsForTier(tier));
    if (!summary) return;
    if (!isAuxiliaryOwnerScopeCurrent(ownerScopeKey, auxiliaryChainSnapshot)) return;

    if (!pinnedSectionIsCard || session.pinnedAt == null) return;
    const saved = await db.update(sessions).set({ summary }).where(and(
      eq(sessions.id, sessionId),
      eq(sessions.status, 'active'),
      eq(sessions.pinnedAt, session.pinnedAt),
      session.clearedAt == null ? isNull(sessions.clearedAt) : eq(sessions.clearedAt, session.clearedAt),
      session.userSendAt == null ? isNull(sessions.userSendAt) : eq(sessions.userSendAt, session.userSendAt),
    )).run();
    if (!saved.changes || !isAuxiliaryOwnerScopeCurrent(ownerScopeKey, auxiliaryChainSnapshot)) return;
    lastGeneratedAt.set(sessionId, Date.now());
    wroteFresh = true;
    broadcastPatched(sessionId, { summary });
  } catch (err) {
    log.warn('generate task summary failed (swallowed)', {
      sessionId,
      error: String(err),
    });
  } finally {
    if (
      shouldVoidSummaryAfterGenerationAttempt({
        wroteFresh,
        pinnedSectionIsCard,
      })
    ) {
      await clearSessionTaskSummary(sessionId);
    }
  }
}

const BACKFILL_MAX = 20;

export async function backfillPinnedSessionSummaries(): Promise<void> {
  if (!pinnedSectionIsCard) return;
  if (backfillDone) return;
  backfillDone = true;
  try {
    const db = getDbClient().drizzle;
    const rows = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          eq(sessions.status, 'active'),
          isNotNull(sessions.pinnedAt),
          or(
            isNull(sessions.summary),
            and(
              lt(
                sql`coalesce(${sessions.userSendAt}, ${sessions.updatedAt})`,
                Date.now() - STALE_SHORT_MS,
              ),
              sql`length(${sessions.summary}) > ${SUMMARY_STALE_MAX_CHARS}`,
            ),
          ),
        ),
      )
      .limit(BACKFILL_MAX);
    for (const row of rows) {
      await maybeGenerateSessionTaskSummary(row.id);
    }
  } catch (err) {
    log.warn('backfill pinned summaries failed (swallowed)', { error: String(err) });
  }
}
