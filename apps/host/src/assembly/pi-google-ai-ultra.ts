import type { AgentDeps, AuthAdapter } from '@cindy/maker-core';
import { getActiveAppSession, onAppSessionInvalidated, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { ensureCliProxyBridge } from '../../../desktop/src/main/maker-host/cli-proxy-bridge.js';
import { createPiGoogleAiUltraLogin, PI_GOOGLE_AI_ULTRA_CREDENTIAL_PATH } from '../../../desktop/src/main/maker-host/piGoogleAiUltraLoginCore.js';
import {
  createPiGoogleAiUltraModels, withPiGoogleAiUltraAuth, withPiGoogleAiUltraProviders,
} from '../../../desktop/src/main/maker-host/piGoogleAiUltraRuntimeCore.js';
import { getSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.js';
import { defaultPtySpawn, type PtySpawnFn } from '../../../desktop/src/main/terminal/ptyFactory.js';
import { createPiGoogleAiUltraTurns } from '../agent/piGoogleAiUltraTurnCore.js';
import { resolveHostOutboundProxy } from '../outbound.mjs';

export interface HostPiGoogleAiUltraDeps {
  piBinaryPath(): string | null | undefined;
  isCurrent(): boolean;
  held(): boolean;
  changed(): void;
  spawnTerminal?: PtySpawnFn;
}

export function createHostPiGoogleAiUltra(deps: HostPiGoogleAiUltraDeps) {
  const log = createLogger('host-pi-google-ai-ultra');
  const login = createPiGoogleAiUltraLogin({
    ownerDirectory: () => deps.isCurrent() && getActiveAppSession().dataOwnerId
      ? ownerScopedUserDataPath(...PI_GOOGLE_AI_ULTRA_CREDENTIAL_PATH) : undefined,
    sessionGeneration: () => getActiveAppSession().generation,
    onOwnerInvalidated: listener => onAppSessionInvalidated(listener),
    piBinaryPath: deps.piBinaryPath,
    spawnTerminal: deps.spawnTerminal ?? defaultPtySpawn,
    outboundProxy: () => ensureCliProxyBridge(resolveHostOutboundProxy),
    openBrowser: async () => {},
    canPersistRefresh: () => !deps.held(),
    log,
  });
  const authFile = login.piGoogleAiUltraAuthFile;
  const models = createPiGoogleAiUltraModels({
    piBinaryPath: deps.piBinaryPath, authFile, activeCatalog: getActiveCatalog, modelsChanged: deps.changed, log,
  });
  const turns = createPiGoogleAiUltraTurns({ authFile, providerOf: getSessionProvider });
  return {
    projectCatalog: models.project,
    refreshModels: models.refresh,
    connected(readOnly: boolean): boolean {
      const connected = Boolean(authFile());
      if (connected && !readOnly) models.warm();
      return connected;
    },
    hasLocalLogin: login.hasLocalPiGoogleAiUltraLogin,
    login: login.loginPiGoogleAiUltra,
    cancelLogin: login.cancelPiGoogleAiUltraLogin,
    logout: login.logoutPiGoogleAiUltra,
    wrapAuth: (adapter: AuthAdapter) => withPiGoogleAiUltraAuth(adapter, authFile),
    wrapProviders: (resolve: NonNullable<AgentDeps['resolvePiNativeProviders']>) =>
      turns.recordStarts(withPiGoogleAiUltraProviders(resolve, {
        resolveAuth: login.resolvePiGoogleAiUltraAuth, piBinaryPath: deps.piBinaryPath, activeCatalog: getActiveCatalog,
      })),
    guardTurn: turns.guard,
  };
}
