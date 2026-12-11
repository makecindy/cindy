import {
  REMOTE_DESKTOP_ICE_CONFIG_PATH,
  REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS,
  resolveDesktopIceServers,
  resolveDesktopVideoIceConfig,
  remoteDesktopVideoIcePath,
  type DesktopIceConfigDiagnostic,
} from '@cindy/device-link';
import { deviceLinkApiFetch } from '../device-link/deviceLinkApi.desktop.js';
import { recordTurnDiagnostic } from '../log-upload/diagnosticSink';

function fetchIceConfig(path: string) {
  return deviceLinkApiFetch(path, {
    timeoutMs: REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS,
    cache: 'no-store',
    redactErrorDetails: true,
  });
}

export function recordIceConfigDiagnostic(phase: 'ice-config' | 'video-ice-config', result: DesktopIceConfigDiagnostic): void {
  if (result.outcome === 'configured') return;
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
  return resolveDesktopIceServers(
    () => fetchIceConfig(REMOTE_DESKTOP_ICE_CONFIG_PATH),
    (result) => recordIceConfigDiagnostic('ice-config', result),
  );
}

export function loadDesktopVideoIceConfig(
  peerDeviceId?: string,
  diagnostic?: (result: DesktopIceConfigDiagnostic) => void,
) {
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
