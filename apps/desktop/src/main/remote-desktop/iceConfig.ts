import {
  REMOTE_DESKTOP_ICE_CONFIG_PATH,
  REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS,
  REMOTE_DESKTOP_ICE_NODES_PATH,
  REMOTE_DESKTOP_ICE_NODES_TIMEOUT_MS,
  REMOTE_DESKTOP_ICE_TELEMETRY_PATH,
  REMOTE_DESKTOP_ICE_TELEMETRY_TIMEOUT_MS,
  resolveDesktopIceNodes,
  resolveDesktopIceServers,
  resolveDesktopVideoIceConfig,
  remoteDesktopVideoIcePath,
  sanitizeDesktopIceTelemetry,
  type DesktopIceConfigDiagnostic,
  type DesktopIceNodeCatalog,
  type DesktopIceTelemetryEvent,
} from '@cindy/device-link';
import { deviceLinkApiFetch } from '../device-link/deviceLinkApi.desktop.js';
import { activeSelfHostedRelay } from '../device-link/selfHostedRelayRouting.js';

function fetchIceConfig(path: string, timeoutMs = REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS) {
  return deviceLinkApiFetch(path, {
    timeoutMs,
    cache: 'no-store',
    redactErrorDetails: true,
  });
}

export function loadDesktopIceServers() {
  return resolveDesktopIceServers(() => fetchIceConfig(REMOTE_DESKTOP_ICE_CONFIG_PATH));
}

export function loadDesktopVideoIceConfig(
  peerDeviceId?: string,
  diagnostic?: (result: DesktopIceConfigDiagnostic) => void,
  nodeIds?: readonly string[],
) {
  return resolveDesktopVideoIceConfig(
    () => fetchIceConfig(remoteDesktopVideoIcePath(peerDeviceId, nodeIds)),
    diagnostic,
  );
}

export function loadDesktopIceNodes(): Promise<DesktopIceNodeCatalog | null> {
  if (activeSelfHostedRelay() !== null) return Promise.resolve(null);
  return resolveDesktopIceNodes(() =>
    fetchIceConfig(REMOTE_DESKTOP_ICE_NODES_PATH, REMOTE_DESKTOP_ICE_NODES_TIMEOUT_MS),
  );
}

export function reportDesktopIceTelemetry(event: DesktopIceTelemetryEvent): void {
  if (activeSelfHostedRelay() !== null) return;
  const sanitized = sanitizeDesktopIceTelemetry(event);
  if (!sanitized) return;
  void deviceLinkApiFetch(REMOTE_DESKTOP_ICE_TELEMETRY_PATH, {
    method: 'POST',
    body: sanitized,
    timeoutMs: REMOTE_DESKTOP_ICE_TELEMETRY_TIMEOUT_MS,
    cache: 'no-store',
    redactErrorDetails: true,
  }).catch(() => {});
}
