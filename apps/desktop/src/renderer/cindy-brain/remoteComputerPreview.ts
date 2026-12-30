import {
  isSharedTaskPeer,
  isProviderSharePeer,
  parsePluginPreviewOpenPush,
  PLUGIN_PREVIEW_OPEN_CHANNEL,
  webTunnelAddress,
  type PluginComputerPreview,
} from '@cindy/device-link';
import { remoteWebPageFailure } from '@/components/chat/taskWebLink';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { openPluginPreviewInSidebar } from '@/features/right-sidebar/lib/openInSidebarBrowser';
import { i18n } from '@/i18n';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { toast } from '@/lib/toast';
import { classifyRemotePluginPreviewUrl } from '../../shared/remotePluginPreview';
import { readRemoteCardIdentity } from './useRemoteCardIdentity';

export interface RemoteComputerPreview {
  deviceId: string;
  sessionId: string;
  pluginId: string;
  name: string;
  preview: PluginComputerPreview;
  fromCard?: { isCurrent(): boolean; tunnelSessionId?: string };
}

export type RemoteComputerPreviewResult = { status: 'opened' | 'skipped' } | { status: 'failed'; message: string };

type DeviceLinkRemotePush = Parameters<Parameters<typeof window.electronAPI.deviceLink.onRemotePush>[0]>[0];

function documentLocale(): string {
  return document.documentElement?.lang || navigator.language || 'en';
}

export async function openRemoteComputerPreview(target: RemoteComputerPreview): Promise<RemoteComputerPreviewResult> {
  const { deviceId, sessionId, pluginId, preview, fromCard } = target;
  const owner = getDataOwnerGeneration();
  const isCurrent = () => isDataOwnerGenerationCurrent(owner) && (fromCard?.isCurrent() ?? true);
  let page: { url: string; pageUrl?: string } = { url: preview.url };
  if (webTunnelAddress(preview.url)) {
    try {
      page = await window.electronAPI.deviceLink.openWebPage({ deviceId, sessionId: fromCard?.tunnelSessionId ?? sessionId, url: preview.url, pluginPreview: true });
    } catch (error) {
      return { status: 'failed', message: remoteWebPageFailure(error, deviceId, i18n.t) };
    }
  } else if (classifyRemotePluginPreviewUrl(preview.url) !== 'external') {
    return { status: 'failed', message: i18n.t('chat.remoteFile.previewFailed') };
  }
  if (!isCurrent()) return { status: 'skipped' };
  const outcome = await openPluginPreviewInSidebar(sessionId, page.url, {
    instanceId: pluginId,
    ownerStamp: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation },
    ...(preview.reuseExisting ? { reuseExisting: true as const } : {}),
    ...(preview.slot ? { slot: preview.slot } : {}),
    ...(preview.reload ? { reload: true as const } : {}),
    ...(preview.pauseWhenHidden ? { pauseWhenHidden: true as const } : {}),
    ...(page.pageUrl ? { pageUrl: page.pageUrl } : {}),
    ...(fromCard ? { remoteCard: 'external' as const } : {}),
  }, { isCurrent });
  if (outcome === 'failed' || outcome === 'stale-context' || !isCurrent()) return { status: 'skipped' };
  const identity = await readRemoteCardIdentity(deviceId, sessionId, pluginId, documentLocale()).catch(() => null);
  if (!isCurrent()) return { status: 'opened' };
  toast.info(i18n.t('chat.ghostPreview.opened'), {
    duration: 3000,
    source: identity ? { name: identity.name, ...(identity.icon ? { iconDataUrl: identity.icon } : {}) } : { name: target.name },
  });
  return { status: 'opened' };
}

export function handleRemotePreviewPush(raw: unknown, ownerStamp?: unknown): void {
  const push = raw as DeviceLinkRemotePush | null;
  if (push?.channel !== PLUGIN_PREVIEW_OPEN_CHANNEL || !isDeviceLinkRemotePushCurrent(push, ownerStamp)
    || isSharedTaskPeer(push.deviceId) || isProviderSharePeer(push.deviceId)) return;
  const event = parsePluginPreviewOpenPush(push.payload);
  if (!event) return;
  void openRemoteComputerPreview({ deviceId: push.deviceId, ...event }).then((result) => {
    if (result.status === 'failed') toast.error(result.message);
  });
}
