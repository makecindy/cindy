import { z } from 'zod';
import type { AgentKind } from '@cindy/maker-core';
import { eq } from 'drizzle-orm';
import { dbToMakerAgentKind } from '../../shared/agentKindConversion.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { regenerateTitleMaterial } from '../localDb/latestMessageText.js';
import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { TITLE_AGENT_KINDS } from './titleCore.js';
import type { PromptPredictionParams } from './promptPredictionCore.js';
import { notePromptPredictionSessionCancelled, wasPromptPredictionSessionCancelled } from './promptPredictionStopLedger.js';

const log = createLogger('maker-ipc/title');
const SESSION_ID_MAX = 128;
const groupRequest = z.object({
  groupContext: z.array(z.object({
    role: z.enum(['user', 'assistant']), content: z.string().trim().min(1).max(600),
  }).strict()).min(1).max(6),
  completedTask: z.object({ id: z.string().min(1).max(128), revision: z.number().int().positive() }).strict().optional(),
}).strict();

const PREDICTION_RECENT_MESSAGE_LIMIT = 6;

type PredictionAgentKind = AgentKind | 'acp';
const predictionAgentKindOf = (dbKind: typeof sessions.agentKind._.data): PredictionAgentKind =>
  dbKind === 'acp' ? 'acp' : dbToMakerAgentKind(dbKind);

interface PredictPromptRequest {
  sessionId: string;
  agentKind: PredictionAgentKind;
  turnGen: number;
  completionRevision: number;
  cacheOnly?: boolean;
  cancel?: false;
}
type CancelPromptRequest = { sessionId: string; completionRevision: number; cancel: true };

interface PromptPredictionCacheEntry {
  revision: number;
  ownerScope: string;
  agentKind: PredictionAgentKind;
  workingDir: string | null;
  promise: Promise<string | null>;
}



function parsePredictPromptRequest(raw: unknown): PredictPromptRequest | CancelPromptRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throwIpcError('INVALID_PARAMS', 'predict-prompt request must be a non-null object');
  }
  const { sessionId, agentKind, turnGen, completionRevision, cacheOnly, cancel } = raw as Record<string, unknown>;
  if (cacheOnly !== undefined && typeof cacheOnly !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'cacheOnly must be a boolean');
  }
  if (cancel !== undefined && typeof cancel !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'cancel must be a boolean');
  }
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > SESSION_ID_MAX) {
    throwIpcError('INVALID_PARAMS', 'invalid or missing sessionId for predict-prompt');
  }
  if (cancel === true) {
    if (typeof completionRevision !== 'number' || !Number.isSafeInteger(completionRevision) || completionRevision <= 0) {
      throwIpcError('INVALID_PARAMS', 'invalid completionRevision for cancellation');
    }
    return { sessionId, completionRevision, cancel: true };
  }
  if (agentKind !== 'acp' && !TITLE_AGENT_KINDS.includes(agentKind as AgentKind)) {
    throwIpcError('INVALID_PARAMS', `invalid agentKind for predict-prompt: ${String(agentKind)}`);
  }
  if (typeof turnGen !== 'number' || !Number.isFinite(turnGen) || turnGen < 0) {
    throwIpcError(
      'INVALID_PARAMS',
      `invalid or missing turnGen for predict-prompt: ${String(turnGen)}`,
    );
  }
  if (
    typeof completionRevision !== 'number' ||
    !Number.isFinite(completionRevision) ||
    !Number.isInteger(completionRevision) ||
    completionRevision <= 0
  ) {
    throwIpcError(
      'INVALID_PARAMS',
      `invalid or missing completionRevision for predict-prompt: ${String(completionRevision)}`,
    );
  }
  return {
    sessionId,
    agentKind: agentKind as PredictionAgentKind,
    turnGen,
    completionRevision,
    cacheOnly,
    cancel: false,
  };
}



export interface RegisterMakerTitleIpcOptions {
  isSessionTurnPendingCompletion?: (sessionId: string) => boolean;
}

class PromptPredictionPendingError extends Error {}

async function readPromptPredictionSession(sessionId: string) {
  const [row] = await getDbClient()
    .drizzle.select({
      remoteHostId: sessions.remoteHostId,
      source: sessions.source,
      agentKind: sessions.agentKind,
      providerId: sessions.providerId,
      workingDir: sessions.workingDir,
      status: sessions.status,
      updatedAt: sessions.updatedAt,
      userSendAt: sessions.userSendAt,
      clearedAt: sessions.clearedAt,
      activeTurnStartedAt: sessions.activeTurnStartedAt,
      lastTurnEndedAt: sessions.lastTurnEndedAt,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId));
  return row;
}

export function createPromptRecommendationCore(ports: {
  drain(): Promise<unknown>;
  generate(params: PromptPredictionParams): Promise<string | null>;
  ownerScope(): string;
  stopped(id: string): boolean;
}) {
  const _promptPredictionCache = new Map<string, PromptPredictionCacheEntry>();
  async function predictPromptForCompletedRevision(
    request: PredictPromptRequest,
    options: RegisterMakerTitleIpcOptions,
  ): Promise<string | null> {
    const { sessionId, agentKind, completionRevision } = request;
    const ownerScope = ports.ownerScope();
    if (wasPromptPredictionSessionCancelled(sessionId, completionRevision, ownerScope)) return null;
    const sessionRow = await readPromptPredictionSession(sessionId);
    if (
      !sessionRow ||
      sessionRow.remoteHostId ||
      sessionRow.source === 'review' ||
      sessionRow.status === 'deleted' ||
      sessionRow.lastTurnEndedAt !== completionRevision ||
      (sessionRow.activeTurnStartedAt != null &&
        sessionRow.activeTurnStartedAt >= completionRevision) ||
      ports.stopped(sessionId) ||
      ports.ownerScope() !== ownerScope
    ) {
      return null;
    }
    if (options.isSessionTurnPendingCompletion?.(sessionId)) throw new PromptPredictionPendingError();

    const dbAgentKind = predictionAgentKindOf(sessionRow.agentKind);
    if (dbAgentKind !== agentKind) {
      log.warn('predict-prompt agentKind mismatch — rejecting', {
        sessionId,
        rendererAgentKind: agentKind,
        dbAgentKind,
      });
      return null;
    }

    const cached = _promptPredictionCache.get(sessionId);
    if (wasPromptPredictionSessionCancelled(sessionId, completionRevision, ownerScope)) return null;

    const validateResult = async (promise: Promise<string | null>): Promise<string | null> => {
      const prompt = await promise;
      if (!prompt || ports.ownerScope() !== ownerScope) return null;
      const latest = await readPromptPredictionSession(sessionId);
      if (!latest || ports.ownerScope() !== ownerScope || latest.remoteHostId ||
          latest.source === 'review' || latest.status === 'deleted' ||
          latest.lastTurnEndedAt !== completionRevision ||
          (latest.activeTurnStartedAt != null && latest.activeTurnStartedAt >= completionRevision) ||
          predictionAgentKindOf(latest.agentKind) !== agentKind ||
          (latest.workingDir ?? null) !== (sessionRow.workingDir ?? null) ||
          ports.stopped(sessionId) ||
          wasPromptPredictionSessionCancelled(sessionId, completionRevision, ownerScope)) return null;
      if (options.isSessionTurnPendingCompletion?.(sessionId)) throw new PromptPredictionPendingError();
      return prompt;
    };
    if (cached?.revision === completionRevision && cached.ownerScope === ownerScope) {
      if (cached.workingDir !== (sessionRow.workingDir ?? null) || cached.agentKind !== agentKind) return null;
      return validateResult(cached.promise);
    }
    if (request.cacheOnly) return null;
    if (cached?.ownerScope === ownerScope && cached.revision > completionRevision) {
      return null;
    }
    if (cached) {
      log.debug('predict-prompt replacing cached older completion', {
        sessionId,
        oldRevision: cached.revision,
        newRevision: completionRevision,
      });
    }

    const predictionPromise = (async () => {
      const pendingCompletionBeforeDrain =
        options.isSessionTurnPendingCompletion?.(sessionId) === true;
      await ports.drain();
      let pendingCompletionObserved = pendingCompletionBeforeDrain;
      const latestTurnIsPendingCompletion = (): boolean => {
        if (!pendingCompletionObserved) {
          pendingCompletionObserved = options.isSessionTurnPendingCompletion?.(sessionId) === true;
        }
        return pendingCompletionObserved;
      };
      if (ports.ownerScope() !== ownerScope) return null;
      if (latestTurnIsPendingCompletion()) throw new PromptPredictionPendingError();

      const latestSessionRow = await readPromptPredictionSession(sessionId);
      if (
        !latestSessionRow ||
        latestSessionRow.remoteHostId ||
        latestSessionRow.source === 'review' ||
        latestSessionRow.status === 'deleted' ||
        latestSessionRow.lastTurnEndedAt !== completionRevision ||
        (latestSessionRow.activeTurnStartedAt != null &&
          latestSessionRow.activeTurnStartedAt >= completionRevision) ||
        ports.stopped(sessionId) ||
        ports.ownerScope() !== ownerScope
      ) {
        return null;
      }
      const latestDbAgentKind = predictionAgentKindOf(latestSessionRow.agentKind);
      if (latestDbAgentKind !== agentKind) {
        log.warn('predict-prompt agentKind changed after drain — rejecting', {
          sessionId,
          rendererAgentKind: agentKind,
          dbAgentKind: latestDbAgentKind,
        });
        return null;
      }
      if (latestSessionRow.updatedAt !== sessionRow.updatedAt) {
        if (
          latestSessionRow.source !== sessionRow.source ||
          latestSessionRow.status !== sessionRow.status ||
          latestSessionRow.workingDir !== sessionRow.workingDir ||
          latestSessionRow.providerId !== sessionRow.providerId ||
          latestSessionRow.activeTurnStartedAt !== sessionRow.activeTurnStartedAt ||
          latestSessionRow.userSendAt !== sessionRow.userSendAt ||
          latestSessionRow.clearedAt !== sessionRow.clearedAt ||
          wasPromptPredictionSessionCancelled(sessionId, completionRevision, ownerScope)
        ) return null;
        throw new PromptPredictionPendingError();
      }

      const material = await regenerateTitleMaterial(
        sessionId,
        PREDICTION_RECENT_MESSAGE_LIMIT,
        latestTurnIsPendingCompletion,
      );
      if (ports.ownerScope() !== ownerScope) return null;
      if (latestTurnIsPendingCompletion()) throw new PromptPredictionPendingError();
      if (material.recent.at(-1)?.role !== 'assistant') return null;
      const messages = material.recent.map((message) => ({
        role: message.role,
        content: message.text,
      }));
      return ports.generate({
        sessionId,
        agentKind,
        messages,
        ...(latestSessionRow.workingDir ? { workingDir: latestSessionRow.workingDir } : {}),
        materialDrainUpdatedAt: latestSessionRow.updatedAt,
        completionRevision,
      });
    })().catch((error: unknown) => {
      const current = _promptPredictionCache.get(sessionId);
      if (current?.promise === predictionPromise) {
        _promptPredictionCache.delete(sessionId);
      }
      throw error;
    });

    _promptPredictionCache.set(sessionId, {
      revision: completionRevision,
      ownerScope,
      agentKind,
      workingDir: sessionRow.workingDir ?? null,
      promise: predictionPromise,
    });
    return validateResult(predictionPromise);
  }

  async function predict(request: unknown, options: RegisterMakerTitleIpcOptions = {}) {
    if (request && typeof request === 'object' && 'groupContext' in request) {
      const result = groupRequest.safeParse(request);
      if (!result.success) throwIpcError('INVALID_PARAMS', 'Invalid group prediction');
      const { completedTask, groupContext } = result.data;
      const owner = ports.ownerScope();
      // A matching local group task turn can reuse an existing task prediction.
      // Never generate from a task history on a cache miss.
      if (completedTask) {
        const cached = _promptPredictionCache.get(completedTask.id);
        if (cached && cached.ownerScope === owner && cached.revision === completedTask.revision) {
          const prompt = await predictPromptForCompletedRevision({
            sessionId: completedTask.id, agentKind: cached.agentKind, turnGen: 0,
            completionRevision: cached.revision, cacheOnly: true,
          }, options);
          if (prompt) return { prompt };
        }
      }
      if (ports.ownerScope() !== owner) return { prompt: null };
      return { prompt: await ports.generate({ group: true, messages: groupContext }) };
    }
    const parsed = parsePredictPromptRequest(request);
    try {
      if (parsed.cancel) {
        notePromptPredictionSessionCancelled(parsed.sessionId, parsed.completionRevision, ports.ownerScope());
        return { prompt: null };
      }
      return {
        prompt: await predictPromptForCompletedRevision(parsed, options),
      };
    } catch (error: unknown) {
      if (error instanceof PromptPredictionPendingError) return { prompt: null, retryable: true };
      if (isIpcError(error)) throw error;
      log.error('predict-prompt handler failed', { sessionId: parsed.sessionId, error });
      throwIpcError('INTERNAL', 'Prompt prediction failed');
    }
  }
  return { predict, reset: () => _promptPredictionCache.clear() };
}
