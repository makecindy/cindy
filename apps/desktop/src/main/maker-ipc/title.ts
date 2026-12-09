import { ipcMain } from 'electron';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { dbToMakerAgentKind } from '../../shared/agentKindConversion.js';
import { eq } from 'drizzle-orm';

import { connectedProvidersForAgent, type ProviderView } from '@cindy/model-providers';
import type { AgentKind } from '@cindy/maker-core';

import { getResolvedMainLocale } from '../i18n.desktop.js';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import {
  generateTitleWithAuxiliaryModel,
  generateTitleWithAuxiliaryModelResult,
} from '../maker-host/auxiliary-title-one-shot.js';
import { regenerateTitleMaterial } from '../localDb/latestMessageText.js';
import { createLogger } from '../logger.js';
import { drainPersistQueue } from '../messagePersistBroadcaster.desktop.js';
import { isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { buildAutoTitlePrompt } from './title-prompt.js';
import {
  AUTO_TITLE_MESSAGE_SLICE,
  TITLE_AGENT_KINDS,
  parseAutoTitleRequest,
  parseGenerateTitleRequest,
  parseRegenerateTitleRequest,
  readSessionAgentKindFromDb,
  regenerateMakerSessionTitleCore,
  type RegenerateTitleDeps,
} from './titleCore.js';

import { MAKER_INVOKE } from './channels.js';
import {
  runSessionAutoTitle,
  type SessionAutoTitleRequest,
  type SessionAutoTitleResult,
} from './sessionAutoTitle.js';
import { generatePromptPrediction } from './promptPrediction.js';
import {
  notePromptPredictionSessionCancelled,
  wasPromptPredictionSessionCancelled,
  wasPromptPredictionSessionStopped,
} from './promptPredictionStopLedger.js';

const log = createLogger('maker-ipc/title');

async function readSessionProviderIdFromDb(sessionId: string): Promise<string | null> {
  if (!sessionId) return null;
  try {
    const [row] = await getDbClient()
      .drizzle.select({ providerId: sessions.providerId })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    return row?.providerId ?? null;
  } catch {
    return null;
  }
}

async function listConnectedProvidersForAgent(agentKind: AgentKind): Promise<ProviderView[]> {
  try {
    const all = await getDesktopProviderService().listProviders({ allowSideEffects: true });
    return connectedProvidersForAgent(all, agentKind);
  } catch {
    return [];
  }
}

export async function generateMakerSessionTitle(
  message: string,
  agentKind: AgentKind | null,
  sessionId?: string,
): Promise<string | null> {
  const trimmed = message.trim();
  if (!trimmed) return null;
  return generateTitleWithAuxiliaryModel(
    {
      sessionId: sessionId ?? '',
      agentKind,
      prompt: buildAutoTitlePrompt(
        trimmed.slice(0, AUTO_TITLE_MESSAGE_SLICE),
        getResolvedMainLocale(),
      ),
    },
    {
      readSessionProviderId: readSessionProviderIdFromDb,
      listConnectedProviders: listConnectedProvidersForAgent,
    },
  );
}

export type { RegenerateTitleDeps };

const defaultRegenerateDeps: RegenerateTitleDeps = {
  readSessionAgentKind: readSessionAgentKindFromDb,
  collectMaterial: (sessionId, recentLimit, latestTurnIsInFlight) =>
    regenerateTitleMaterial(sessionId, recentLimit, latestTurnIsInFlight, {
      preferHookUserText: true,
    }),
  generateTitle: (sessionId, agentKind, prompt) =>
    generateTitleWithAuxiliaryModelResult(
      { sessionId, agentKind, prompt },
      {
        readSessionProviderId: readSessionProviderIdFromDb,
        listConnectedProviders: listConnectedProvidersForAgent,
      },
    ),
};

export function regenerateMakerSessionTitle(
  sessionId: string,
  deps: RegenerateTitleDeps = defaultRegenerateDeps,
  latestTurnIsInFlight: boolean | (() => boolean) = false,
): Promise<string> {
  return regenerateMakerSessionTitleCore(sessionId, deps, latestTurnIsInFlight, getResolvedMainLocale);
}

const SESSION_ID_MAX = 128;

function parseSessionId(raw: unknown, optional = false): string | undefined {
  if (optional && raw === undefined) return undefined;
  if (typeof raw !== 'string' || !raw || raw.length > SESSION_ID_MAX) {
    throwIpcError('INVALID_PARAMS', 'invalid sessionId');
  }
  return raw;
}

function assertTitleIpcCaller(event: Electron.IpcMainInvokeEvent): void {
  if (!isDeviceLinkInvoke()) {
    assertTrustedAppRendererEvent(event);
  }
}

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
  ownerScope: ReturnType<typeof activeOwnerScopeKey>;
  agentKind: PredictionAgentKind;
  workingDir: string | null;
  promise: Promise<string | null>;
}

const _promptPredictionCache = new Map<string, PromptPredictionCacheEntry>();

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

export function _resetPromptPredictionCacheForTests(): void {
  _promptPredictionCache.clear();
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
      workingDir: sessions.workingDir,
      status: sessions.status,
      updatedAt: sessions.updatedAt,
      activeTurnStartedAt: sessions.activeTurnStartedAt,
      lastTurnEndedAt: sessions.lastTurnEndedAt,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId));
  return row;
}

async function predictPromptForCompletedRevision(
  request: PredictPromptRequest,
  options: RegisterMakerTitleIpcOptions,
): Promise<string | null> {
  const { sessionId, agentKind, completionRevision } = request;
  const ownerScope = activeOwnerScopeKey();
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
    wasPromptPredictionSessionStopped(sessionId) ||
    activeOwnerScopeKey() !== ownerScope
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
    if (!prompt || activeOwnerScopeKey() !== ownerScope) return null;
    const latest = await readPromptPredictionSession(sessionId);
    if (!latest || activeOwnerScopeKey() !== ownerScope || latest.remoteHostId ||
        latest.source === 'review' || latest.status === 'deleted' ||
        latest.lastTurnEndedAt !== completionRevision ||
        (latest.activeTurnStartedAt != null && latest.activeTurnStartedAt >= completionRevision) ||
        predictionAgentKindOf(latest.agentKind) !== agentKind ||
        (latest.workingDir ?? null) !== (sessionRow.workingDir ?? null) ||
        wasPromptPredictionSessionStopped(sessionId) ||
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
    await drainPersistQueue();
    let pendingCompletionObserved = pendingCompletionBeforeDrain;
    const latestTurnIsPendingCompletion = (): boolean => {
      if (!pendingCompletionObserved) {
        pendingCompletionObserved = options.isSessionTurnPendingCompletion?.(sessionId) === true;
      }
      return pendingCompletionObserved;
    };
    if (activeOwnerScopeKey() !== ownerScope) return null;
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
      wasPromptPredictionSessionStopped(sessionId) ||
      activeOwnerScopeKey() !== ownerScope
    ) {
      return null;
    }
    if (latestSessionRow.updatedAt !== sessionRow.updatedAt) {
      log.debug('predict-prompt session updated during drain — rejecting', { sessionId });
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

    const material = await regenerateTitleMaterial(
      sessionId,
      PREDICTION_RECENT_MESSAGE_LIMIT,
      latestTurnIsPendingCompletion,
    );
    if (activeOwnerScopeKey() !== ownerScope) return null;
    if (latestTurnIsPendingCompletion()) throw new PromptPredictionPendingError();
    if (material.recent.at(-1)?.role !== 'assistant') return null;
    const messages = material.recent.map((message) => ({
      role: message.role,
      content: message.text,
    }));
    return generatePromptPrediction({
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

export function registerMakerTitleIpc(options: RegisterMakerTitleIpcOptions = {}): void {
  ipcMain.handle(
    MAKER_INVOKE.GENERATE_TITLE,
    async (
      event: Electron.IpcMainInvokeEvent,
      rawRequest: unknown,
    ): Promise<{ title: string | null }> => {
      assertTitleIpcCaller(event);
      const { message, agentKind, sessionId } = parseGenerateTitleRequest(rawRequest);
      return { title: await generateMakerSessionTitle(message, agentKind, sessionId) };
    },
  );
  ipcMain.handle(
    MAKER_INVOKE.REGENERATE_TITLE,
    async (
      event: Electron.IpcMainInvokeEvent,
      rawRequest: unknown,
    ): Promise<{ title: string | null }> => {
      assertTitleIpcCaller(event);
      const { sessionId } = parseRegenerateTitleRequest(rawRequest);
      const pendingCompletionBeforeDrain =
        options.isSessionTurnPendingCompletion?.(sessionId) === true;
      await drainPersistQueue();
      let pendingCompletionObserved = pendingCompletionBeforeDrain;
      const latestTurnIsPendingCompletion = (): boolean => {
        if (!pendingCompletionObserved) {
          pendingCompletionObserved = options.isSessionTurnPendingCompletion?.(sessionId) === true;
        }
        return pendingCompletionObserved;
      };
      latestTurnIsPendingCompletion();
      return {
        title: await regenerateMakerSessionTitle(
          sessionId,
          defaultRegenerateDeps,
          latestTurnIsPendingCompletion,
        ),
      };
    },
  );
  ipcMain.handle(
    MAKER_INVOKE.AUTO_TITLE,
    async (
      event: Electron.IpcMainInvokeEvent,
      request: unknown,
    ): Promise<SessionAutoTitleResult> => {
      assertTrustedAppRendererEvent(event);
      return runSessionAutoTitle(parseAutoTitleRequest(request));
    },
  );
  ipcMain.handle(
    MAKER_INVOKE.PREDICT_PROMPT,
    async (
      event: Electron.IpcMainInvokeEvent,
      request: unknown,
    ): Promise<{ prompt: string | null; retryable?: boolean }> => {
      assertTitleIpcCaller(event);
      const parsed = parsePredictPromptRequest(request);
      try {
        if (parsed.cancel) {
          notePromptPredictionSessionCancelled(parsed.sessionId, parsed.completionRevision, activeOwnerScopeKey());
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
    },
  );
}
