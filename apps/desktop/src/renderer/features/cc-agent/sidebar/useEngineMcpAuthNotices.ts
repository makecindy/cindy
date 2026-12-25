import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ENGINE_MCP_AUTH_CHANGED_CHANNEL, isScopedPeer } from '@cindy/device-link';
import {
  ENGINE_MCP_AUTH_DISMISS_CHANNEL,
  ENGINE_MCP_AUTH_LIST_CHANNEL,
  ENGINE_MCP_AUTH_LOGIN_CHANNEL,
  parseEngineMcpAuthNotices,
  type EngineMcpAuthNotice,
} from '@cindy/maker-shared/engine-mcp-auth';
import { useAuth } from '@/contexts/AuthContext';
import { isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import type { Session } from '@/lib/ccAgent.types';

export interface EngineMcpAuthSourceNotice {
  deviceId: string | null;
  deviceName: string | null;
  notice: EngineMcpAuthNotice;
}

const LOCAL = '';

export function useEngineMcpAuthNotices(enabled: boolean, sessions: readonly Session[]) {
  const { dataOwnerId, dataOwnerGeneration } = useAuth();
  const deviceKey = useMemo(() => {
    if (!enabled) return '[]';
    const devices = new Map<string, string>();
    for (const { deviceLinkDeviceId: id, deviceLinkDeviceName: name } of sessions) {
      if (id && !isScopedPeer(id)) devices.set(id, name || devices.get(id) || '');
    }
    return JSON.stringify([...devices].sort(([left], [right]) => left.localeCompare(right)));
  }, [enabled, sessions]);
  const devices = useMemo(() => new Map(JSON.parse(deviceKey) as Array<[string, string]>), [deviceKey]);
  const [bySource, setBySource] = useState<ReadonlyMap<string, EngineMcpAuthNotice[]>>(new Map());
  const refreshRef = useRef<(source: string) => void>(() => {});

  useEffect(() => {
    setBySource(new Map());
    const local = window.electronAPI?.engineMcpAuth;
    const remote = window.electronAPI?.deviceLink;
    if (!enabled || !local) return;
    let disposed = false;
    const revisions = new Map<string, number>();
    const show = (source: string, notices: EngineMcpAuthNotice[]) => setBySource(previous => {
      if (notices.length === 0 && !previous.get(source)?.length) return previous;
      return new Map(previous).set(source, notices);
    });
    const refresh = (source: string) => {
      const revision = (revisions.get(source) ?? 0) + 1;
      revisions.set(source, revision);
      const apply = (notices: EngineMcpAuthNotice[]) => {
        if (!disposed && revisions.get(source) === revision) show(source, notices);
      };
      void (source === LOCAL ? local.list() : remote.invoke(source, ENGINE_MCP_AUTH_LIST_CHANNEL, []))
        .then(raw => apply(parseEngineMcpAuthNotices(raw)), error => {
          if (String(error).includes('CHANNEL_NOT_ALLOWED')) apply([]);
        });
    };
    refreshRef.current = refresh;
    refresh(LOCAL);
    for (const id of devices.keys()) refresh(id);
    const offLocal = local.onChanged((_payload, ownerStamp) => {
      if (isDataOwnerPushCurrent(ownerStamp)) refresh(LOCAL);
    });
    const offRemote = devices.size === 0 ? undefined : remote?.onRemotePush?.((push, ownerStamp) => {
      if (push.channel === ENGINE_MCP_AUTH_CHANGED_CHANNEL && devices.has(push.deviceId)
        && isDeviceLinkRemotePushCurrent(push, ownerStamp)) refresh(push.deviceId);
    });
    const online = new Map<string, boolean>();
    const offPresence = devices.size === 0 ? undefined : remote?.onPresenceChanged?.(presence => {
      if (!devices.has(presence.deviceId) || online.get(presence.deviceId) === presence.online) return;
      online.set(presence.deviceId, presence.online);
      if (presence.online) {
        refresh(presence.deviceId);
        return;
      }
      revisions.set(presence.deviceId, (revisions.get(presence.deviceId) ?? 0) + 1);
      show(presence.deviceId, []);
    });
    return () => {
      disposed = true;
      refreshRef.current = () => {};
      offLocal();
      offRemote?.();
      offPresence?.();
    };
  }, [enabled, devices, dataOwnerId, dataOwnerGeneration]);

  const notices = useMemo<EngineMcpAuthSourceNotice[]>(() =>
    [...bySource].flatMap(([source, items]) => items.map(notice => ({
      deviceId: source || null,
      deviceName: source ? devices.get(source) || null : null,
      notice,
    }))), [bySource, devices]);

  const run = useCallback(async (kind: 'login' | 'dismiss', deviceId: string | null, id: string) => {
    try {
      if (deviceId) {
        const channel = kind === 'login' ? ENGINE_MCP_AUTH_LOGIN_CHANNEL : ENGINE_MCP_AUTH_DISMISS_CHANNEL;
        await window.electronAPI.deviceLink.invoke(deviceId, channel, [{ id }]);
      } else {
        await window.electronAPI.engineMcpAuth?.[kind]({ id });
      }
    } finally {
      refreshRef.current(deviceId ?? LOCAL);
    }
  }, []);

  return { notices, run };
}
