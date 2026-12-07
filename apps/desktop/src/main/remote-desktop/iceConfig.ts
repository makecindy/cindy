import {
  REMOTE_DESKTOP_ICE_CONFIG_PATH,
  REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS,
  resolveDesktopIceServers,
  resolveDesktopVideoIceConfig,
  remoteDesktopVideoIcePath,
  type DesktopIceConfigDiagnostic,
} from '@cindy/device-link';
import { deviceLinkApiFetch } from '../device-link/deviceLinkApi.desktop.js';

// 未启用媒体中继的旧部署返回 404，由共享解析器保留原有 STUN。
function fetchIceConfig(path: string) {
  return deviceLinkApiFetch(path, {
    timeoutMs: REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS,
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
) {
  return resolveDesktopVideoIceConfig(
    () =>
      fetchIceConfig(
        peerDeviceId
          ? remoteDesktopVideoIcePath(peerDeviceId)
          : REMOTE_DESKTOP_ICE_CONFIG_PATH,
      ),
    diagnostic,
  );
}
