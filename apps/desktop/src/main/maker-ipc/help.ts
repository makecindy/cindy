import { ipcMain } from 'electron';
import { and, desc, inArray, ne } from 'drizzle-orm';

import type { AgentKind, Maker } from '@cindy/maker-core';

import { createLogger } from '../logger.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { isAgentOneShotRouteDisabled } from '../maker-host/model-route-guard-live.js';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { agentSupportsOneShot, requestUtilityText } from '../utility-model/oneShotCandidates.js';
import {
  getEffectiveAuxiliaryModelChain,
  getEffectiveAuxiliaryModelChainSnapshot,
} from '../utility-model/resolveAuxiliaryModelChain.js';
import { MAKER_INVOKE } from './channels.js';
import { DESKTOP_VISIBLE_SESSION_SOURCES } from '../../shared/sessionSource.js';
import { createHelpAsk, pickHelpAgent as pickSupportedHelpAgent } from './helpOperationsCore.js';

export { buildHelpPrompt, buildRouterPrompt, parseAssistantOutput, parseRouterOutput } from './helpOperationsCore.js';

const log = createLogger('maker-ipc/help');

export function pickHelpAgent(
  maker: Pick<Maker, 'listAvailableAgents' | 'getAgentAuthState'>,
  preferredAgent: AgentKind | null,
): Promise<AgentKind | null> {
  return pickSupportedHelpAgent(maker, preferredAgent, agentSupportsOneShot);
}

async function getMostRecentSessionAgent(): Promise<AgentKind | null> {
  try {
    const db = getDbClient().drizzle;
    const [row] = await db
      .select({ agentKind: sessions.agentKind })
      .from(sessions)
      .where(
        and(
          inArray(sessions.source, DESKTOP_VISIBLE_SESSION_SOURCES),
          ne(sessions.status, 'deleted'),
        ),
      )
      .orderBy(desc(sessions.updatedAt))
      .limit(1);
    if (!row) return null;
    if (row.agentKind === 'cc' || row.agentKind === 'claude-code') return 'claude-code';
    if (row.agentKind === 'codex') return 'codex';
    if (row.agentKind === 'pi') return 'pi';
    return null;
  } catch (err) {
    log.debug('help recent-agent probe failed', { error: String(err) });
    return null;
  }
}

export function registerMakerHelpIpc(maker: Maker): void {
  const ask = createHelpAsk({
    maker,
    agentSupportsOneShot,
    readOwnerScopeKey: activeOwnerScopeKey,
    isBoundaryPending: isAppSessionBoundaryPending,
    readAuxiliaryChain: () => ({
      source: getEffectiveAuxiliaryModelChain().source,
      snapshot: getEffectiveAuxiliaryModelChainSnapshot(),
    }),
    readRecentSessionAgent: getMostRecentSessionAgent,
    requestUtilityText: (prompt, options) => requestUtilityText(maker, prompt, options),
    isAgentOneShotRouteDisabled,
  });
  ipcMain.handle(MAKER_INVOKE.HELP_ASK, async (event: Electron.IpcMainInvokeEvent, request: unknown) => {
    assertTrustedAppRendererEvent(event);
    const sender = event.sender;
    return ask(request, () => {
      if (sender.isDestroyed()) throw new Error('help caller is gone');
    });
  });
}
