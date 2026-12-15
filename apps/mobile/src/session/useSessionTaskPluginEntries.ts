import { useEffect, useMemo, useState } from 'react';
import { isSharedTaskPeer } from '@cindy/device-link';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { useDeviceLinkPeerConnection } from '@/device-link/deviceLinkStateStore';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import {
  EMPTY_PLUGIN_MESSAGE_MENU_ENTRIES,
  EMPTY_PLUGIN_TASK_ENTRIES,
  resolveMessageMenuPluginEntries,
  resolveSessionHeaderPluginEntries,
  type PluginMessageMenuEntries,
  type PluginTaskEntry,
} from './pluginTaskEntries';
import { readCachedComposerPluginCommands, type ComposerPlugin } from './remoteComposerPlugins';

export function useSessionTaskPluginEntries({
  deviceId,
  workingDir,
  enabled,
  maker,
}: {
  deviceId?: string;
  workingDir?: string;
  enabled: boolean;
  maker: Pick<MobileMakerTransport, 'listComposerPlugins'>;
}): {
  sessionHeaderEntries: readonly PluginTaskEntry[];
  messageMenuEntries: PluginMessageMenuEntries;
} {
  const { accountGeneration } = useAuth();
  const { connectionEpoch, online } = useDeviceLinkPeerConnection(deviceId);
  const eligible = enabled && Boolean(deviceId) && !isSharedTaskPeer(deviceId);
  const scope = eligible ? JSON.stringify([accountGeneration, deviceId, workingDir ?? '', connectionEpoch]) : '';
  const [loaded, setLoaded] = useState<{ scope: string; plugins: readonly ComposerPlugin[] } | null>(null);

  useEffect(() => {
    if (!eligible || !deviceId) return;
    const owner = getMobileAuthOwner();
    const cached = readCachedComposerPluginCommands(deviceId, workingDir, owner);
    if (cached) {
      setLoaded({ scope, plugins: cached });
      return;
    }
    if (!online) return;
    let cancelled = false;
    void maker.listComposerPlugins(workingDir, { omitIcons: true }).then((plugins) => {
      if (cancelled || !isMobileAuthOwnerCurrent(owner)) return;
      setLoaded({ scope, plugins });
    }).catch(() => {
      if (cancelled || !isMobileAuthOwnerCurrent(owner)) return;
      setLoaded({ scope, plugins: [] });
    });
    return () => { cancelled = true; };
  }, [deviceId, eligible, maker, online, scope, workingDir]);

  const plugins = eligible && loaded?.scope === scope ? loaded.plugins : undefined;

  return useMemo(() => {
    if (!plugins?.length) {
      return {
        sessionHeaderEntries: EMPTY_PLUGIN_TASK_ENTRIES,
        messageMenuEntries: EMPTY_PLUGIN_MESSAGE_MENU_ENTRIES,
      };
    }
    const header = resolveSessionHeaderPluginEntries(plugins);
    const user = resolveMessageMenuPluginEntries(plugins, 'user');
    const assistant = resolveMessageMenuPluginEntries(plugins, 'assistant');
    return {
      sessionHeaderEntries: header.length ? header : EMPTY_PLUGIN_TASK_ENTRIES,
      messageMenuEntries: user.length || assistant.length
        ? {
            user: user.length ? user : EMPTY_PLUGIN_TASK_ENTRIES,
            assistant: assistant.length ? assistant : EMPTY_PLUGIN_TASK_ENTRIES,
          }
        : EMPTY_PLUGIN_MESSAGE_MENU_ENTRIES,
    };
  }, [plugins]);
}
