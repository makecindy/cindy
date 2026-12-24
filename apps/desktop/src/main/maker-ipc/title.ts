import { createPromptRecommendationCore, type RegisterMakerTitleIpcOptions } from './promptRecommendationCore.js';
export type { RegisterMakerTitleIpcOptions } from './promptRecommendationCore.js';
import { ipcMain } from 'electron';
import { activeOwnerScopeKey } from '../appSessionState.js';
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
import { drainPersistQueue } from '../messagePersistBroadcaster.desktop.js';
import { isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { buildAutoTitlePrompt } from './title-prompt.js';
import {
  AUTO_TITLE_MESSAGE_SLICE,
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
  wasPromptPredictionSessionStopped,
} from './promptPredictionStopLedger.js';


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

function assertTitleIpcCaller(event: Electron.IpcMainInvokeEvent): void {
  if (!isDeviceLinkInvoke()) {
    assertTrustedAppRendererEvent(event);
  }
}

const recommendations = createPromptRecommendationCore({
  drain: () => drainPersistQueue(),
  generate: (params) => generatePromptPrediction(params),
  ownerScope: () => activeOwnerScopeKey(),
  stopped: (id) => wasPromptPredictionSessionStopped(id),
});
export const _resetPromptPredictionCacheForTests = recommendations.reset;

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
      if (request && typeof request === 'object' && 'groupContext' in request) {
        if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'Group prediction is local only');
        assertTrustedAppRendererEvent(event);
      } else {
        assertTitleIpcCaller(event);
      }
      return recommendations.predict(request, options);
    },
  );
}
