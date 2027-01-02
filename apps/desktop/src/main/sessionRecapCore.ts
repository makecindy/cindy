import { and, desc, eq, gt, inArray, isNull } from 'drizzle-orm';

import type { SessionRecap, SessionRecapRequest, SessionRecapResult } from '../shared/sessionRecap.js';
import { ownerScopedUserDataPath } from './appSessionState.js';
import {
  firstUserMessageWithClearedAt,
  latestVisiblePreviewRow,
  recentConversationMessages,
} from './localDb/latestMessageText.js';
import { messages, sessions } from './localDb/schema.js';
import { createLogger } from './logger.js';
import {
  RECAP_RECENT_MESSAGES,
  buildRecapPrompt,
  hasRealProgress,
  isQuietLongEnough,
  isRecapSession,
  parseStoredRecaps,
  pendingInteractionText,
  readRecapOutput,
  serializeStoredRecaps,
  type StoredRecap,
} from './sessionRecap.logic.js';
import type { SessionTaskSummaryPorts, TaskSummaryScope } from './sessionTaskSummaryCore.js';
import { atomicWriteFileSync, readAtomicFileSync } from './utils/atomicWriteFile.js';

const log = createLogger('sessionRecap');

const RECAP_MAX_TOKENS = 220;
const RECAP_TIMEOUT_MS = 20_000;
const FAILURE_BACKOFF_MS = 10 * 60_000;
const FAILURE_LIMIT = 200;
const NO_RECAP: SessionRecapResult = { recap: null };

export interface SessionRecapPorts
  extends Pick<SessionTaskSummaryPorts, 'captureScope' | 'readAuxiliaryChain' | 'requestUtilityText'> {
  isSessionBusy(sessionId: string): boolean;
}

export interface SessionRecapCore {
  request(request: SessionRecapRequest): Promise<SessionRecapResult>;
}

interface RecapPosition {
  title: string;
  clearedAt: number | null;
  revision: string;
  coveredUntil: number;
  pending: string | null;
}

function recapFile(): string {
  return ownerScopedUserDataPath('session-recaps.json');
}

function readStore(): Map<string, StoredRecap> {
  return parseStoredRecaps(readAtomicFileSync(recapFile()));
}

function writeStore(entries: ReadonlyMap<string, StoredRecap>): void {
  atomicWriteFileSync(recapFile(), serializeStoredRecaps(entries));
}

function visibleRecap(stored: StoredRecap): SessionRecapResult {
  if (stored.dismissed || !stored.text) return NO_RECAP;
  const recap: SessionRecap = { revision: stored.revision, text: stored.text };
  return { recap };
}

export function createSessionRecapCore(ports: SessionRecapPorts): SessionRecapCore {
  const inFlight = new Map<string, { scope: TaskSummaryScope; run: Promise<SessionRecapResult> }>();
  const failedAt = new Map<string, number>();

  function captureScope(): TaskSummaryScope | null {
    try {
      const scope = ports.captureScope();
      return scope?.isCurrent() ? scope : null;
    } catch {
      return null;
    }
  }

  function isCurrent(scope: TaskSummaryScope, chainSnapshot?: string): boolean {
    try {
      return scope.isCurrent() && (chainSnapshot === undefined || ports.readAuxiliaryChain().snapshot === chainSnapshot);
    } catch {
      return false;
    }
  }

  async function readPosition(scope: TaskSummaryScope, sessionId: string): Promise<RecapPosition | null> {
    const db = scope.client.drizzle;
    const [session] = await db.select({
      title: sessions.title,
      status: sessions.status,
      source: sessions.source,
      orcaRole: sessions.orcaRole,
      remoteHostId: sessions.remoteHostId,
      agentDeviceId: sessions.agentDeviceId,
      hiddenAt: sessions.hiddenAt,
      clearedAt: sessions.clearedAt,
      lastTurnEndedAt: sessions.lastTurnEndedAt,
    }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    if (!session || !isRecapSession(session)) return null;
    const inConversation = [
      eq(messages.sessionId, sessionId),
      isNull(messages.rewindAt),
      ...(session.clearedAt == null ? [] : [gt(messages.createdAt, session.clearedAt)]),
    ];
    const [latest, [interaction]] = await Promise.all([
      latestVisiblePreviewRow(sessionId, scope.client),
      db.select({
        clientId: messages.clientId, role: messages.role, content: messages.content, createdAt: messages.createdAt,
      }).from(messages)
        .where(and(...inConversation, inArray(messages.role, ['ask_user', 'plan_review'])))
        .orderBy(desc(messages.createdAt))
        .limit(1),
    ]);
    if (!latest) return null;
    const pending = interaction && interaction.createdAt >= latest.createdAt
      ? pendingInteractionText(interaction.role, interaction.content)
      : null;
    if (!pending && ports.isSessionBusy(sessionId)) return null;
    const coveredUntil = pending ? interaction.createdAt : latest.createdAt;
    if (!isQuietLongEnough(Math.max(coveredUntil, session.lastTurnEndedAt ?? 0), Date.now())) return null;
    return {
      title: session.title,
      clearedAt: session.clearedAt,
      revision: pending ? `${latest.clientId}:${interaction.clientId}` : latest.clientId,
      coveredUntil,
      pending,
    };
  }

  async function dropObsolete(scope: TaskSummaryScope): Promise<void> {
    const known = readStore();
    if (!known.size) return;
    const rows = await scope.client.drizzle.select({ id: sessions.id, clearedAt: sessions.clearedAt }).from(sessions)
      .where(inArray(sessions.id, [...known.keys()]));
    if (!isCurrent(scope)) return;
    const clearedAt = new Map(rows.map(row => [row.id, row.clearedAt ?? 0]));
    const kept = new Map([...readStore()].filter(([id, stored]) =>
      !known.has(id) || (clearedAt.get(id) ?? Infinity) < stored.coveredUntil));
    if (kept.size < known.size) writeStore(kept);
  }

  function rememberFailure(key: string): void {
    failedAt.delete(key);
    failedAt.set(key, Date.now());
    if (failedAt.size > FAILURE_LIMIT) failedAt.delete(failedAt.keys().next().value as string);
  }

  async function generate(
    scope: TaskSummaryScope, sessionId: string, position: RecapPosition, previous: StoredRecap | undefined,
  ): Promise<SessionRecapResult> {
    const coveredUntil = Math.max(previous?.coveredUntil ?? 0, position.clearedAt ?? 0);
    const [recent, usedTool] = await Promise.all([
      recentConversationMessages(sessionId, RECAP_RECENT_MESSAGES, scope.client),
      scope.client.drizzle.select({ id: messages.id }).from(messages).where(and(
        eq(messages.sessionId, sessionId),
        eq(messages.role, 'tool_use'),
        isNull(messages.rewindAt),
        gt(messages.createdAt, coveredUntil),
      )).limit(1),
    ]);
    const userTurns = recent.filter(item => item.role === 'user' && (item.createdAt ?? 0) > coveredUntil).length;
    if (!recent.length || !hasRealProgress({ usedTools: usedTool.length > 0, userTurns })) return NO_RECAP;
    const opening = await firstUserMessageWithClearedAt(sessionId, position.clearedAt, undefined, true, scope.client);

    const failureKey = `${sessionId}\n${position.revision}`;
    const chain = ports.readAuxiliaryChain();
    const stillHere = async () => {
      if (!isCurrent(scope, chain.snapshot)) return false;
      const latest = await readPosition(scope, sessionId);
      return latest?.revision === position.revision && isCurrent(scope, chain.snapshot);
    };
    const prompt = buildRecapPrompt({ title: position.title, opening, recent, pending: position.pending });
    const answer = await ports.requestUtilityText(prompt, {
      source: 'task-summary',
      sessionId,
      maxTokens: RECAP_MAX_TOKENS,
      timeoutMs: RECAP_TIMEOUT_MS,
      disableReasoning: true,
      reasoningEffort: 'minimal',
      beforeDispatch: stillHere,
    });
    if (!(await stillHere())) return NO_RECAP;
    const output = answer.ok ? readRecapOutput(answer.text) : { kind: 'invalid' as const };
    if (output.kind === 'invalid') {
      rememberFailure(failureKey);
      return NO_RECAP;
    }
    const stored: StoredRecap = {
      revision: position.revision,
      coveredUntil: position.coveredUntil,
      text: output.kind === 'text' ? output.text : '',
      dismissed: false,
    };
    const entries = readStore();
    entries.delete(sessionId);
    entries.set(sessionId, stored);
    writeStore(entries);
    return visibleRecap(stored);
  }

  async function open(request: SessionRecapRequest, scope: TaskSummaryScope): Promise<SessionRecapResult> {
    const { sessionId, mode } = request;
    const position = await readPosition(scope, sessionId);
    if (mode === 'generate') await dropObsolete(scope);
    if (!position || !isCurrent(scope)) return NO_RECAP;
    const stored = readStore().get(sessionId);
    if (stored?.revision === position.revision) return visibleRecap(stored);
    if (mode === 'cached') return NO_RECAP;
    const key = `${sessionId}\n${position.revision}`;
    const failed = failedAt.get(key);
    if (failed !== undefined && Date.now() - failed < FAILURE_BACKOFF_MS) return NO_RECAP;
    const existing = inFlight.get(key);
    if (existing && isCurrent(existing.scope)) return existing.run;
    const entry = { scope, run: generate(scope, sessionId, position, stored) };
    inFlight.set(key, entry);
    try {
      return await entry.run;
    } finally {
      if (inFlight.get(key) === entry) inFlight.delete(key);
    }
  }

  function dismiss(sessionId: string, revision: string): void {
    const entries = readStore();
    const stored = entries.get(sessionId);
    if (stored?.revision !== revision || stored.dismissed) return;
    entries.set(sessionId, { ...stored, dismissed: true });
    writeStore(entries);
  }

  return {
    async request(request) {
      const scope = captureScope();
      if (!scope) return NO_RECAP;
      try {
        if (request.mode === 'dismiss') {
          if (request.revision) dismiss(request.sessionId, request.revision);
          return NO_RECAP;
        }
        return await open(request, scope);
      } catch (error) {
        log.warn('session recap unavailable', { sessionId: request.sessionId, errorType: error instanceof Error ? error.name : typeof error });
        return NO_RECAP;
      }
    },
  };
}
