import { shell } from 'electron';
import { getActiveAppSession, isAppSessionBoundaryPending, onAppSessionInvalidated, ownerScopedUserDataPath } from '../appSessionState.js';
import { getReadyBinaryPath } from '../agent-binaries/index.js';
import { defaultPtySpawn } from '../terminal/ptyFactory.js';
import { ensureCliProxyBridge } from './cli-proxy-bridge.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { resolveDesktopOutboundProxy } from './outbound-proxy-resolver.js';
import { createPiGoogleAiUltraLogin, PI_GOOGLE_AI_ULTRA_CREDENTIAL_PATH } from './piGoogleAiUltraLoginCore.js';

export const {
  hasLocalPiGoogleAiUltraLogin, piGoogleAiUltraAuthFile, resolvePiGoogleAiUltraAuth,
  cancelPiGoogleAiUltraLogin, logoutPiGoogleAiUltra, loginPiGoogleAiUltra,
} = createPiGoogleAiUltraLogin({
  ownerDirectory: () => isAppSessionBoundaryPending() || !getActiveAppSession().dataOwnerId
    ? undefined : ownerScopedUserDataPath(...PI_GOOGLE_AI_ULTRA_CREDENTIAL_PATH),
  sessionGeneration: () => getActiveAppSession().generation,
  onOwnerInvalidated: listener => onAppSessionInvalidated(listener),
  piBinaryPath: () => getReadyBinaryPath('pi'),
  spawnTerminal: defaultPtySpawn,
  outboundProxy: () => ensureCliProxyBridge(resolveDesktopOutboundProxy),
  openBrowser: url => shell.openExternal(url),
  log: desktopMakerLogger.child('pi-google-ai-ultra'),
});
