import { app } from 'electron';
import { createHeartbeatClient, type HeartbeatHandle } from '@cindy/heartbeat-client';
import * as authManager from './authManager';
import { createLogger } from './logger';
import { onQuit } from './lifecycle';
import { getClientEndpoint } from './clientEndpointsService';
import { outboundFetch } from './maker-host/outbound-fetch.desktop';

const log = createLogger('heartbeat');

const DEFAULT_INTERVAL_MS = 60_000;

type AuthStateSnapshot = ReturnType<typeof authManager.getAuthState>;

let handle: HeartbeatHandle | null = null;
let handleUid: string | null = null;
let handleRealm: ReturnType<typeof authManager.getActiveAuthRealm> | null = null;
let unsubscribeAuth: (() => void) | null = null;

function verifiedCloudUserId(state: AuthStateSnapshot): string | null {
  return state.mode === 'cloud' && state.isAuthenticated && state.user ? state.user.id : null;
}

function startCloudHeartbeat(uid: string): void {
  const endpoint = getClientEndpoint('heartbeatUrl');
  handleUid = uid;
  handleRealm = authManager.getActiveAuthRealm();
  handle = createHeartbeatClient({
    endpoint,
    intervalMs: DEFAULT_INTERVAL_MS,
    fetchImpl: outboundFetch,
    host: {
      getUid: () => verifiedCloudUserId(authManager.getAuthState()),
      getPlatform: () => process.platform,
      getVersion: () => app.getVersion(),
      logger: {
        debug: (...args) => log.debug(...args),
        warn: (...args) => log.warn(...args),
      },
    },
  });
  log.info(
    `heartbeat client started → ${endpoint} (interval=${DEFAULT_INTERVAL_MS}ms, uid=${uid})`,
  );
}

function stopCloudHeartbeat(): void {
  handle?.stop();
  handle = null;
  handleUid = null;
  handleRealm = null;
}

function applyAuthState(state: AuthStateSnapshot): void {
  const uid = verifiedCloudUserId(state);
  if (!uid) {
    if (handle) {
      stopCloudHeartbeat();
      log.info('heartbeat client stopped (left verified cloud session)');
    }
    return;
  }
  const realm = authManager.getActiveAuthRealm();
  if (handle && handleUid === uid && handleRealm === realm) return;
  if (handle) stopCloudHeartbeat();
  if (!getClientEndpoint('heartbeatUrl')) return;
  startCloudHeartbeat(uid);
}

export function initHeartbeatService(): void {
  if (handle || unsubscribeAuth) {
    log.warn('initHeartbeatService called twice, ignoring');
    return;
  }

  unsubscribeAuth = authManager.onAuthStateChange((state) => {
    applyAuthState(state);
  });
  applyAuthState(authManager.getAuthState());

  onQuit('heartbeat', () => {
    stopCloudHeartbeat();
    unsubscribeAuth?.();
    unsubscribeAuth = null;
  });
}
