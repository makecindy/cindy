import type { TFunction } from 'i18next';
import { webTunnelAddress } from '@cindy/device-link';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import type { SessionFileOrigin } from '@/lib/sessionFileOrigin';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';

export interface TaskWebLinkContext {
  origin: SessionFileOrigin;
  sessionId: string | undefined;
}

const FAILURE_KEYS: Partial<Record<string, string>> = {
  DEVICE_LINK_CHANNEL_NOT_ALLOWED: 'unsupported',
  DEVICE_LINK_VERSION_MISMATCH: 'unsupported',
  WEB_TUNNEL_UNAVAILABLE: 'unsupported',
  WEB_TUNNEL_RUNS_ELSEWHERE: 'runsElsewhere',
  WEB_TUNNEL_TASK_UNAVAILABLE: 'taskUnavailable',
  WEB_TUNNEL_NOT_IN_TASK: 'notInTask',
  WEB_TUNNEL_PORT_BLOCKED: 'portBlocked',
  WEB_TUNNEL_UNREACHABLE: 'unreachable',
  WEB_TUNNEL_LIMIT: 'limit',
  DEVICE_LINK_NOT_CONNECTED: 'disconnected',
  DEVICE_LINK_DEVICE_OFFLINE: 'disconnected',
  DEVICE_LINK_DEVICE_UNRESPONSIVE: 'disconnected',
  DEVICE_LINK_UNAVAILABLE: 'disconnected',
  DEVICE_LINK_TIMEOUT: 'disconnected',
  DEVICE_LINK_CONTROL_DISABLED: 'controlDisabled',
  DEVICE_LINK_REMOTE_DISABLED: 'controlDisabled',
  DEVICE_LINK_ACCESS_REVOKED: 'controlDisabled',
};

const deviceLabel = (deviceId: string) => remoteProjectsStore.getDeviceName(deviceId) ?? deviceId.slice(0, 8);

export function remoteWebPageFailure(error: unknown, deviceId: string, t: TFunction): string {
  const failure = FAILURE_KEYS[extractIpcError(error)?.code ?? ''] ?? 'failed';
  return t(`chat.remoteWebPage.${failure}`, { device: deviceLabel(deviceId) });
}

const OPENED_NOTICE_MS = 3_000;
const pending = new Set<string>();

export async function resolveTaskWebUrl(url: string, context: TaskWebLinkContext, t: TFunction): Promise<string | null> {
  const { origin, sessionId } = context;
  if (origin.kind !== 'device' || !sessionId || !webTunnelAddress(url)) return url;
  const { deviceId } = origin;
  const device = deviceLabel(deviceId);
  if (origin.ssh) {
    toast.error(t('chat.remoteWebPage.runsElsewhere', { device }));
    return null;
  }
  const key = JSON.stringify([deviceId, sessionId, url]);
  if (pending.has(key)) return null;
  pending.add(key);
  const message = t('chat.remoteWebPage.opening', { device });
  const notice = toast.loading(message);
  try {
    const page = await window.electronAPI.deviceLink.openWebPage({ deviceId, sessionId, url });
    toast.update(notice, message, { variant: 'info', duration: OPENED_NOTICE_MS });
    return page.url;
  } catch (error) {
    toast.dismiss(notice);
    toast.error(remoteWebPageFailure(error, deviceId, t));
    return null;
  } finally {
    pending.delete(key);
  }
}
