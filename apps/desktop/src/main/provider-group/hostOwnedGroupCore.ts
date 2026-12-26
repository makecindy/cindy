import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createIpcError } from '../../shared/ipc-errors.js';
import { PROVIDER_GROUP_IPC } from '../../shared/providerGroup.js';

export const HOST_OWNED_GROUP_NOTES = {
  writer: 'Host 承接分组后（客户端模式且 Host 合同声明 provider-group:command），分组文件、绑定文件、Fast 策略、会话偏好与分组冷却只由 Host 写：桌面这一侧的对应写口一律按 PRECONDITION_FAILED 拒绝，不论来自窗口、远控、MCP 还是脚本；读照旧按文件 stat 重载。主干未声明合同时开关为假，独立桌面与过渡期客户端行为不变。',
  remote: 'Host 承接分组后桌面仍登记对端处理入口（remoteRegistration）：分组读、续跑协商、manage-share、receive-share、用量回报（replaceReported）留到 7b 与分享同迁；manage-group 的写和换组偏好、换组决定两项写经同一开关拒绝，窗口分组 IPC 与转分享执行者不登记。',
  push: 'Host 每次改分组推一条 provider-group:changed。桌面只在开关为真时认领，校验载荷形态与当前属主戳（属主不符、载荷非法或账号边界中直接吞掉丢弃）；收下后逐窗复核属主发给非预热受信任的主窗与侧栏一次，并通知仍在桌面的分享侧（共享目录缓存失效与进程内分组变更监听）一次。',
} as const;

export type HostGroupChangePayload =
  | { providerId: string }
  | { refreshProviders: true }
  | Record<string, never>;

export interface HostGroupPushWindow {
  webContents: { send(channel: string, ...args: unknown[]): void };
}

export interface HostGroupWindowDeliveryCheck {
  destroyed: boolean;
  prewarmed: boolean;
  sidebar: boolean;
  trustedApp: boolean;
  trustedRenderer: boolean;
}

export function canDeliverHostGroupChangedToWindow(input: HostGroupWindowDeliveryCheck): boolean {
  if (input.destroyed || input.prewarmed) return false;
  if (input.sidebar) return input.trustedRenderer;
  return input.trustedApp;
}

export function hostOwnedGroupWrite<A extends unknown[], R>(
  isHostOwned: () => boolean,
  write: (...args: A) => Promise<R>,
) {
  return (...args: A): Promise<R> => isHostOwned()
    ? Promise.reject(createIpcError('PRECONDITION_FAILED', 'Provider groups on this computer are saved by Cindy Host'))
    : write(...args);
}

export function parseHostGroupChangePayload(raw: unknown): HostGroupChangePayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const keys = Object.keys(value);
  if (keys.length === 0) return {};
  if (keys.length !== 1) return null;
  if (keys[0] === 'providerId') {
    const id = value.providerId;
    return typeof id === 'string' && id.length > 0 && id.length <= 256 ? { providerId: id } : null;
  }
  return keys[0] === 'refreshProviders' && value.refreshProviders === true
    ? { refreshProviders: true }
    : null;
}

export interface HostGroupChangedBridgeDeps {
  currentOwner(): HostIpcOwnerStamp | null;
  deliver(channel: string, payload: HostGroupChangePayload, ownerStamp: HostIpcOwnerStamp): void;
  groupChanged(providerId: string): void;
  catalogChanged(): void;
}

export function createHostGroupChangedBridge(deps: HostGroupChangedBridgeDeps) {
  return {
    receive(channel: string, payload: unknown, ownerStamp: unknown): boolean {
      if (channel !== PROVIDER_GROUP_IPC.CHANGED) return false;
      const change = parseHostGroupChangePayload(payload);
      const current = change ? deps.currentOwner() : null;
      if (!change || !current?.dataOwnerId || !ownerStamp || typeof ownerStamp !== 'object'
        || !matchesHostIpcOwnerStamp(ownerStamp as HostIpcOwnerStamp, current)) return true;
      const stamp: HostIpcOwnerStamp = {
        dataOwnerId: current.dataOwnerId,
        ownerGeneration: current.ownerGeneration,
      };
      deps.deliver(channel, { ...change }, stamp);
      const live = deps.currentOwner();
      if (!live?.dataOwnerId || !matchesHostIpcOwnerStamp(stamp, live)) return true;
      deps.catalogChanged();
      if ('providerId' in change) deps.groupChanged(change.providerId);
      return true;
    },
  };
}

export function deliverHostGroupChangedToWindows<W extends HostGroupPushWindow>(input: {
  channel: string;
  payload: HostGroupChangePayload;
  ownerStamp: HostIpcOwnerStamp;
  windows: readonly W[];
  acceptsWindow: (window: W) => boolean;
  currentOwner: () => HostIpcOwnerStamp | null;
}): number {
  let delivered = 0;
  for (const win of input.windows) {
    let accepted = false;
    try {
      accepted = input.acceptsWindow(win);
    } catch { continue; }
    if (!accepted) continue;
    const live = input.currentOwner();
    if (!live?.dataOwnerId || !matchesHostIpcOwnerStamp(input.ownerStamp, live)) break;
    try {
      win.webContents.send(input.channel, { ...input.payload }, input.ownerStamp);
      delivered += 1;
    } catch { continue; }
  }
  return delivered;
}
