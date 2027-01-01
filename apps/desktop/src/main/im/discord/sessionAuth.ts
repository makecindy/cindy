import { ipcMain } from 'electron';

import { createLogger } from '../../logger';
import { getMaker } from '../../maker-host';
import { getDesktopProviderService } from '../../maker-host/createDesktopProviderService';
import { listPluginEngineViews } from '../../maker-ipc/pluginEnginesIpc.js';
import { assertTrustedAppRendererEvent } from '../../security/trustedAppRenderer';
import { hasCustomProviderKey } from '../../maker-host/provider-route';
import { resolveImSessionDefaults } from '../defaultSessionSettings';
import { captureLocalAccount, checkImSessionAuth, type ImSessionAuthCheckResult, type ImSessionAuthPorts } from '../imSessionAuthCore';
import { readXdGatewayApiKey } from '../shared/apiKey';
import { checkImRouteAuth, type ImAuthCheckDeps } from '../shared/authCheck';
import type { ImOrchestratorConfig } from '../shared/types';

export const DISCORD_SESSION_AUTH_CHECK_CHANNEL = 'discordBot:check-session-auth';

export type DiscordSessionAuthCheckResult = ImSessionAuthCheckResult;

export interface DiscordSessionAuthCheckDeps {
  resolveDefaults?: typeof resolveImSessionDefaults;
  checkAuth?: ImSessionAuthPorts['checkAuth'];
  authDeps?: ImAuthCheckDeps;
  assertCurrent?: () => void;
}

const log = createLogger('main:im:discord:session-auth');
let registered = false;

export function checkDiscordSessionAuth(
  config: ImOrchestratorConfig,
  deps: DiscordSessionAuthCheckDeps = {},
): Promise<DiscordSessionAuthCheckResult> {
  return checkImSessionAuth('discord', config, {
    resolveDefaults: deps.resolveDefaults ?? resolveImSessionDefaults,
    checkAuth: deps.checkAuth ?? checkImRouteAuth,
    authDeps: deps.authDeps ?? createDefaultAuthDeps(),
    pluginEngineName: (providerId) => listPluginEngineViews().find((engine) => engine.providerId === providerId)?.name ?? null,
    assertCurrent: deps.assertCurrent ?? captureLocalAccount(),
  });
}

export function registerDiscordSessionAuthIpc(config: ImOrchestratorConfig): void {
  if (registered) return;
  registered = true;
  ipcMain.handle(DISCORD_SESSION_AUTH_CHECK_CHANNEL, async (event) => {
    assertTrustedAppRendererEvent(event);
    return checkDiscordSessionAuth(config);
  });
}

function createDefaultAuthDeps(): ImAuthCheckDeps {
  return {
    readXdGatewayApiKey,
    hasCustomProviderKey,
    getAgentAuthState: (agentKind) => getMaker().getAgentAuthState(agentKind),
    listProviders: () => getDesktopProviderService().listProviders({ allowSideEffects: true }),
    warn: (message) => log.warn(message),
  };
}
