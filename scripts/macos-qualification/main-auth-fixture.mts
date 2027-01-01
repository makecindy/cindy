import { createIpcError } from '../../apps/desktop/src/shared/ipc-errors.ts';
import { AuthRefreshBackoff } from '../../apps/desktop/src/main/authRefreshBackoff.ts';
import { isDefinitiveRefreshError } from '../../apps/desktop/src/main/authRefreshError.ts';
import { accessTokenRefreshDelayMs } from '../../apps/desktop/src/main/authTokenClaims.ts';
import { getActiveAppSession, commitVolatileAppSession } from '../../apps/desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../apps/desktop/src/main/userDataPath.ts';
import { projectHostAuthState } from '../../apps/host/src/auth-state.ts';
import { HostSessionMissingError, HostRefreshCommitError, HostRefreshDeferredError } from '../../apps/host/src/auth/refresh.mjs';
import {
  ACCOUNT_BOUNDARY_REFRESH_GRACE_MS,
  createAuthRefreshAbortControl,
  settleAuthRefreshFlightForBoundary,
} from '../../apps/host/src/auth/refresh-shutdown.ts';
import { HostCrossRegionPersonalAccountError } from '../../apps/host/src/auth/region-policy.ts';
import { createHostServerApi } from '../../apps/host/src/server-api.ts';

declare const serverApi: ReturnType<typeof createHostServerApi>, invalidation: Promise<void> | null;
declare function projectAuthState(): ReturnType<typeof projectHostAuthState>;

export function openRuntime(renew: () => Promise<{ sessionToken: string }>, initial: string, restoredNotice = false) {
  configureUserDataDir(process.cwd());
  commitVolatileAppSession('cloud', 'A', true);
  let now = Date.now(), currentSessionToken = initial, remoteIdentityReady = true;
  const hostDeviceIdentity = { clearRemoteIdentity: () => { remoteIdentityReady = false; } };
  const authRefreshBackoff = new AuthRefreshBackoff(() => now, () => 0);
  const authRefreshControl = createAuthRefreshAbortControl();
  const shuttingDown = false;
  const accountUser = { id: 'A' }, runtime = { owner: 'A', state: 'running', detail: '' };
  let account: { authenticated: boolean; realm: string; error?: string } = { authenticated: true, realm: 'global' };
  const currentDeviceId = 'fixture';
  const hostAssemblyContext = {
    accountRestoredNotice: { readAuthStateProjection: () => restoredNotice },
  };
  const resolveAccountUser = async () => { currentSessionToken = (await renew()).sessionToken; return accountUser; };
  const noop = () => {}, adoptAccountRead = () => false, syncHostRemoteDaemonEdgeConfig = noop;
  const retireRemoteDaemon = async (_reason: 'logout' | 'account-switch' | 'user') => undefined;
  const reasons: string[] = [];
  const ownerBoundary = { begin: () => noop }, disposeOwnerRuntime = noop, beginHostOwnerHandoff = () => noop;
  const server = { freezeOwnerRequests: noop, pauseOwnerRequests: noop }, fileConfirmation = { cleanupAll: noop };
  const cloudGuestCommands = { stop: noop };
  const interactionBroker = { dispose: noop }, eventHub = { clear: noop, publish: noop };
  let stopPluginAuthorization = null, plugins = null, pluginGateway = null;

  return { request: serverApi, reasons, settled: () => invalidation, projection: projectAuthState,
    detail: () => account.error, resumeAfterBackoff: () => { now += 600_000; } };
}
