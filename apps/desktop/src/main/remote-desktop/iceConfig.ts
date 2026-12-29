import {
  REMOTE_DESKTOP_ICE_CONFIG_PATH,
  REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS,
  desktopStunServers,
  resolveDesktopIceServers,
  resolveDesktopVideoIceConfig,
  remoteDesktopVideoIcePath,
  type DesktopIceConfigDiagnostic,
  type DesktopVideoIceConfig,
} from '@cindy/device-link';
import { activeSelfHostedRelay } from '../device-link/selfHostedRelayRouting.js';
import { deviceLinkApiFetch } from '../device-link/deviceLinkApi.desktop.js';
import { recordTurnDiagnostic } from '../log-upload/diagnosticSink';

const TURN_UNAVAILABLE_404_TTL_MS = 10 * 60_000;
let turnUnavailableCache: { key: string; until: number } | null = null;

function iceRouteCacheKey(): string {
  const relay = activeSelfHostedRelay();
  return relay ? `relay:${relay.baseUrl}` : 'official';
}

function isTurnUnavailableCached(): boolean {
  if (!turnUnavailableCache) return false;
  if (turnUnavailableCache.key !== iceRouteCacheKey() || Date.now() >= turnUnavailableCache.until) {
    turnUnavailableCache = null;
    return false;
  }
  return true;
}

function noteTurnUnavailable404(): void {
  turnUnavailableCache = {
    key: iceRouteCacheKey(),
    until: Date.now() + TURN_UNAVAILABLE_404_TTL_MS,
  };
}

function fetchIceConfig(path: string) {
  return deviceLinkApiFetch(path, {
    timeoutMs: REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS,
    cache: 'no-store',
    redactErrorDetails: true,
    expectedErrors: [{ status: 404 }],
  });
}

export function recordIceConfigDiagnostic(phase: 'ice-config' | 'video-ice-config', result: DesktopIceConfigDiagnostic): void {
  if (result.outcome === 'configured') return;
  if (result.outcome === 'empty' && result.status === 404) {
    noteTurnUnavailable404();
    return;
  }
  recordTurnDiagnostic({
    phase,
    timeout: result.outcome === 'timeout',
    networkError: result.outcome === 'request-failed' && result.status === undefined,
    status: result.status,
    invalidResponse: result.outcome === 'invalid',
    emptyServers: result.outcome === 'empty',
    elapsedMs: result.elapsedMs,
    serverCount: result.serverCount,
  });
}

export function loadDesktopIceServers() {
  if (isTurnUnavailableCached()) return Promise.resolve(desktopStunServers());
  return resolveDesktopIceServers(
    () => fetchIceConfig(REMOTE_DESKTOP_ICE_CONFIG_PATH),
    (result) => recordIceConfigDiagnostic('ice-config', result),
  );
}

export function loadDesktopVideoIceConfig(
  peerDeviceId?: string,
  diagnostic?: (result: DesktopIceConfigDiagnostic) => void,
): Promise<DesktopVideoIceConfig> {
  if (isTurnUnavailableCached()) {
    const stunServers = desktopStunServers();
    diagnostic?.({
      outcome: 'empty',
      elapsedMs: 0,
      serverCount: stunServers.length,
      turnUrlCount: 0,
      turnUdpUrlCount: 0,
      turnTcpUrlCount: 0,
      turnTlsUrlCount: 0,
      status: 404,
    });
    return Promise.resolve({ kind: 'stun' });
  }
  return resolveDesktopVideoIceConfig(
    () =>
      fetchIceConfig(
        peerDeviceId
          ? remoteDesktopVideoIcePath(peerDeviceId)
          : REMOTE_DESKTOP_ICE_CONFIG_PATH,
      ),
    (result) => {
      recordIceConfigDiagnostic('video-ice-config', result);
      diagnostic?.(result);
    },
  );
}
