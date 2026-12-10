import { readClaudeCliLoginStatusBySpawn } from '@cindy/maker-core/claude-cli-login-status';
import { publishClaudeCliLoginStatus } from '../../../desktop/src/main/maker-host/claude-native-cli-status.ts';
import { hasClaudeNativeLogin } from '../../../desktop/src/main/maker-host/claude-native-auth.ts';
import { configureOwnerContext } from '../../../desktop/src/main/ownerContext.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { commitVolatileAppSession, getActiveAppSession, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.ts';

export function configureHostOwner(options) {
  configureUserDataDir(options.userDataDir);
  commitVolatileAppSession(options.ownerId ? 'cloud' : 'signed-out', options.ownerId, true);
  configureOwnerContext({
    read: () => ({
      dataOwnerId: getActiveAppSession().dataOwnerId,
      generation: getActiveAppSession().generation,
      boundaryPending: isAppSessionBoundaryPending(),
    }),
    fallbackBaseDir: () => {
      throw new Error('cindy-host has no active owner yet; run `cindy-host login`');
    },
  });
}

/**
 * @param {{binary: string, env: NodeJS.ProcessEnv, timeoutMs?: number}} options
 * @returns {Promise<{cliLoggedIn: boolean, allowed: boolean, connected: boolean}>}
 */
export async function readClaudeSubscriptionState(options) {
  const status = await readClaudeCliLoginStatusBySpawn({
    binary: options.binary,
    env: options.env,
    timeoutMs: options.timeoutMs ?? 20_000,
  }).catch(() => null);
  if (status) publishClaudeCliLoginStatus(status);
  const cliLoggedIn = status?.loggedIn === true;
  const connected = hasClaudeNativeLogin();
  return { cliLoggedIn, allowed: cliLoggedIn && connected, connected };
}
