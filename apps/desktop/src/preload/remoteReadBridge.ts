import type { IpcRenderer } from 'electron';
import type { LinkAcceptPayload } from '@cindy/device-link';
import { DEVICE_LINK_INVOKE, DEVICE_LINK_PUSH } from '../shared/deviceLinkIpc';
import { extractRemoteOptionalReadMiss } from '../shared/ipcError';

const missingHandlerReads = new Set([
  'maker:remote-resources:list', 'local-db:history:query',
  'maker:schedule:list-sidebar-index-runs', 'maker:schedule:list',
  'maker:git-safety:get', 'model-groups:get',
]);

// `maker:model-context-limit:get` 在 `registerMakerIpcsAfterSplash` 才注册：
// 只记远端 `REMOTE_INVOKE_ALLOWLIST` 明确拒绝，不记冷启动期间的 `NOT_FOUND` 缺 handler。
// 下列周期读取（侧栏 PR 徽标与顶栏分支 60–90 秒、远程任务状态栏后台模式 15 秒，另加聚焦）在 Cindy Host 上
// 没有 handler：Host 按建链前定好的注册表答 `channel '<channel>' not allowed remotely`，旧桌面由 allowlist 答同一句。
// `local-db:sessions:get-many` 不在此列：Host 按请求形态放行，数组请求被拒是改走逐条读取的兼容信号。
const optionalReads = new Set([
  ...missingHandlerReads,
  'maker:model-context-limit:get',
  'git-context:get-for-session',
  'git-context:pr-refs:list',
  'git-context:pr-status',
  'git-context:mr-status',
  'maker:session-background-activity',
  'maker:session-background-tasks:list',
]);

interface PeerReads {
  missing: Map<string, string>;
  version?: string;
  offer?: string;
}

type BridgeIpc = Pick<IpcRenderer, 'invoke'> & { on: (...args: Parameters<IpcRenderer['on']>) => void };

export function createRemoteReadBridge(ipc: BridgeIpc) {
  const peers = new Map<string, PeerReads>();
  const knownVersions = new Map<string, string>();

  function forgetPeer(deviceId: string): void {
    peers.delete(deviceId);
    knownVersions.delete(deviceId);
  }

  function forgetAll(): void {
    peers.clear();
    knownVersions.clear();
  }

  function observe(): void {
    for (const event of [DEVICE_LINK_PUSH.PEER_LINK_RESET, DEVICE_LINK_PUSH.PEER_LINK_REOPENED,
      DEVICE_LINK_PUSH.ACCESS_REVOKED, DEVICE_LINK_PUSH.CONTROL_TARGET_CHANGED]) {
      ipc.on(event, (_event, { deviceId }) => { forgetPeer(deviceId); });
    }
    ipc.on(DEVICE_LINK_PUSH.PRESENCE_CHANGED, (_event, { deviceId, online, remoteControlEnabled, appVersion }) => {
      if (!online || remoteControlEnabled === false) {
        forgetPeer(deviceId);
        return;
      }
      if (typeof appVersion === 'string') {
        if (!knownVersions.has(deviceId) && knownVersions.size >= 256) {
          knownVersions.delete(knownVersions.keys().next().value!);
        }
        knownVersions.set(deviceId, appVersion);
      }
      const peer = peers.get(deviceId);
      if (!peer || typeof appVersion !== 'string') return;
      if (peer.version !== appVersion) {
        peers.set(deviceId, { missing: new Map(), version: appVersion });
      }
    });
    ipc.on(DEVICE_LINK_PUSH.STATUS_CHANGED, (_event, { status, dataPathChangedDeviceId }) => {
      if (dataPathChangedDeviceId) forgetPeer(dataPathChangedDeviceId);
      else if (status !== 'online') forgetAll();
    });
    ipc.on(DEVICE_LINK_PUSH.REMOTE_PUSH, (_event, { deviceId, channel, payload }) => {
      if (channel !== 'maker:schedule:event' || payload?.type !== 'ready') return;
      const peer = peers.get(deviceId);
      if (!peer) return;
      const missing = new Map(peer.missing);
      missing.delete('maker:schedule:list');
      missing.delete('maker:schedule:list-sidebar-index-runs');
      peers.set(deviceId, { ...peer, missing });
    });
    for (const event of ['auth:state-change', 'auth:session-expired', DEVICE_LINK_PUSH.OWNERSHIP_CHANGED]) {
      ipc.on(event, () => forgetAll());
    }
  }

  function scope(deviceId: string): PeerReads {
    const existing = peers.get(deviceId);
    if (existing) return existing;
    if (peers.size >= 256) peers.delete(peers.keys().next().value!);
    const peer: PeerReads = { missing: new Map<string, string>(), version: knownVersions.get(deviceId) };
    peers.set(deviceId, peer);
    return peer;
  }

  // Presence can arrive before the first read or openLink call.
  observe();

  return {
    async openLink(deviceId: string): Promise<LinkAcceptPayload> {
      const peer = scope(deviceId);
      const accepted: LinkAcceptPayload = await ipc.invoke(DEVICE_LINK_INVOKE.OPEN_LINK, { deviceId });
      const offer = JSON.stringify([accepted.allowlistHash, Array.isArray(accepted.capabilities) ? [...accepted.capabilities].sort() : []]);
      if (peers.get(deviceId) === peer) {
        if (typeof accepted.appVersion === 'string') {
          if (!knownVersions.has(deviceId) && knownVersions.size >= 256) {
            knownVersions.delete(knownVersions.keys().next().value!);
          }
          knownVersions.set(deviceId, accepted.appVersion);
        }
        if (peer.version !== accepted.appVersion || peer.offer !== offer) {
          peers.set(deviceId, { missing: new Map(), version: accepted.appVersion, offer });
        }
      }
      return accepted;
    },
    closeLink(deviceId: string): Promise<{ ok: true }> {
      forgetPeer(deviceId);
      return ipc.invoke(DEVICE_LINK_INVOKE.CLOSE_LINK, { deviceId });
    },
    async invoke(deviceId: string, channel: string, args: unknown[], scheduling?: { background?: boolean; requireStructuredHistoryMiss?: boolean }): Promise<unknown> {
      const send = () => ipc.invoke(DEVICE_LINK_INVOKE.INVOKE, { deviceId, channel, args, ...(scheduling ? { scheduling } : {}) });
      if (!optionalReads.has(channel)) return send();
      const peer = scope(deviceId);
      const missing = peer.missing.get(channel);
      if (missing) throw new Error(missing);
      try {
        const result = await send();
        if (peers.get(deviceId) === peer) peer.missing.delete(channel);
        return result;
      } catch (error) {
        if (peers.get(deviceId) === peer) {
          const remembered = extractRemoteOptionalReadMiss(error, channel, {
            allowMissingHandler: missingHandlerReads.has(channel),
          });
          if (remembered) peer.missing.set(channel, remembered);
        }
        throw error;
      }
    },
  };
}
