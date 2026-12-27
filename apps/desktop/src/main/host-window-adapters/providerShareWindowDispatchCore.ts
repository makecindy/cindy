import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { PROVIDER_GROUP_IPC } from '../../shared/providerGroup.js';
import { PROVIDER_SHARE_IPC } from '../../shared/providerShare.js';
import {
  PROVIDER_SHARE_HOST_PUSH_CHANNELS, createProviderShareWindowPush,
  type ProviderShareWindowPushPorts, type ProviderShareWindowRole, type ProviderShareWindowTarget,
} from './providerShareWindowPushCore.js';

export const PROVIDER_SHARE_WINDOW_DISPATCH_NOTES = {
  dormant: '7b 前置：不被 bootstrap 引用、不注册 IPC；切换单在 bootstrap 调一次 createProviderShareWindowDispatch，这是分享窗口事件的唯一注册点。',
  ownership: '接管条件不是客户端模式本身，而是 hostOwnsShareEvents：只有 Host 已承接分享命令、事件发布者已 attach、本机旧写者已停（GAPS §4 同包退役）时才为真。客户端模式的过渡期分享命令仍在本机执行，此时为假，本机旧事件照常走、Host 推送不认领，避免本机事件被丢而 Host 又没发。',
  registration: '切换时改四处调用：onPluginPush 在 relayHost 之后先调 route，认领了就 return；startProviderShareRuntime 的 broadcast 和 broadcastLocal 外包 legacyBroadcast；旧运行时的系统通知外包 legacyNotify；Host 的 create-link 回包调 issuedLink。onPluginPush 其余分支不动。',
  mode: '独立桌面与过渡期客户端 hostOwnsShareEvents 为假：route 不认领，legacyBroadcast、legacyNotify 原样透传，行为与现状一致；探测抛错按假处理。',
  deepLink: '加入链接的深链已由 deepLink.ts 以 deep-link:navigate 只发主窗，窗口未就绪时缓存、按属主范围等渲染端拉取，客户端模式同样可达，这里复用、不另开入口；openProviderShareJoin 在主干没有调用者。',
  single: 'Host 接管后分享窗口事件只认 Host 推送：本机遗留运行时发出的同名分享事件丢弃，系统通知只由 Host notice 弹一次，OPEN_JOIN、OPEN_MANAGE 改由接收壳聚焦主窗后只发主窗一次，NOTES_CHANGED 只经 m7 原广播发一次。',
  reuse: 'PROVIDER_CHANGED 主干已由 deliverPluginPush 分派，受控目录与 REMOTE_PUSH 属设备与目录域，route 都不认领，legacyBroadcast 也原样透传，避免重复。',
  group: '主干 onPluginPush 没有分组 CHANGED 分支。分组归 7a，只在 hostOwnsGroupEvents 为真（Host 承接分组写、本机分组 IPC 已退）时认领：核属主后发给主窗和侧栏，载荷只认 {providerId}、{refreshProviders:true}、{}；Host 自己 tap 远端，这里不再 tap。未提供该端口按假处理，7a 自带桥时不传即可。',
  catalog: '本机窗口的目录失效靠三条已有消费：RECEIVED_CHANGED 触发渲染端重读 received-snapshot（带 receivedChangeSequence），分组 CHANGED 触发分组缓存失效，PROVIDER_CHANGED 走主干分支。属主设备目录变化（原 REMOTE_PUSH maker:provider:changed）Host 尚无发布者，留作剩余接线。',
  legacyHost: '旧版 Host 不声明接管，事件不被认领、照旧走现有分支；接管后缺信封的分享事件认领后丢弃，不漏进末尾兜底；NOTES_CHANGED 旧载荷（裸属主戳）照收。',
} as const;

export type ProviderShareBroadcast = (channel: string, payload: unknown) => void;

export interface ProviderShareWindowDispatchPorts<W extends ProviderShareWindowTarget> extends ProviderShareWindowPushPorts<W> {
  hostOwnsShareEvents(): boolean;
  hostOwnsGroupEvents?(): boolean;
}

export interface ProviderShareWindowRoleInput {
  sidebar: boolean;
  trustedApp: boolean;
  trustedRenderer: boolean;
  prewarmed: boolean;
}

export function providerShareWindowRole(input: ProviderShareWindowRoleInput): ProviderShareWindowRole | null {
  if (input.prewarmed) return null;
  if (input.sidebar) return input.trustedRenderer ? 'sidebar' : null;
  return input.trustedApp ? 'app' : null;
}

const LEGACY_SHARE_WINDOW_CHANNELS: ReadonlySet<string> = new Set([
  ...PROVIDER_SHARE_HOST_PUSH_CHANNELS,
  PROVIDER_SHARE_IPC.NOTES_CHANGED,
  PROVIDER_SHARE_IPC.OPEN_JOIN,
  PROVIDER_SHARE_IPC.OPEN_MANAGE,
]);

const SHARE_ROUTE_CHANNELS: ReadonlySet<string> = new Set([
  ...PROVIDER_SHARE_HOST_PUSH_CHANNELS,
  PROVIDER_SHARE_IPC.NOTES_CHANGED,
]);

type GroupChange = { providerId: string } | { refreshProviders: true } | Record<string, never>;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function groupChange(raw: unknown): GroupChange | null {
  const value = record(raw);
  if (!value) return null;
  const keys = Object.keys(value);
  if (keys.length === 0) return {};
  if (keys.length !== 1) return null;
  if (keys[0] === 'providerId') {
    const id = value.providerId;
    return typeof id === 'string' && id.length > 0 && id.length <= 256 ? { providerId: id } : null;
  }
  return keys[0] === 'refreshProviders' && value.refreshProviders === true ? { refreshProviders: true } : null;
}

export function createProviderShareWindowDispatch<W extends ProviderShareWindowTarget>(
  ports: ProviderShareWindowDispatchPorts<W>,
) {
  const push = createProviderShareWindowPush(ports);

  const probe = (check: (() => boolean) | undefined): boolean => {
    try {
      return check?.() === true;
    } catch {
      return false;
    }
  };
  const client = (): boolean => probe(() => ports.hostOwnsShareEvents());
  const ownsGroup = (): boolean => probe(ports.hostOwnsGroupEvents && (() => ports.hostOwnsGroupEvents!()));

  const liveOwner = (stamp: unknown): HostIpcOwnerStamp | null => {
    const owner = ports.currentOwner();
    return owner?.dataOwnerId && matchesHostIpcOwnerStamp(stamp, owner) ? owner : null;
  };

  function deliverGroup(payload: unknown, ownerStamp: unknown): number {
    const change = groupChange(payload);
    const owner = change ? liveOwner(ownerStamp) : null;
    if (!change || !owner) return 0;
    const stamp = { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration };
    let delivered = 0;
    for (const window of ports.windows()) {
      if (!ports.role(window)) continue;
      if (!liveOwner(stamp)) break;
      try {
        window.webContents.send(PROVIDER_GROUP_IPC.CHANGED, { ...change }, stamp);
        delivered += 1;
      } catch { continue; }
    }
    return delivered;
  }

  return {
    claims(channel: string): boolean {
      if (channel === PROVIDER_GROUP_IPC.CHANGED) return ownsGroup();
      return SHARE_ROUTE_CHANNELS.has(channel) && client();
    },
    route(channel: string, payload: unknown, ownerStamp: unknown): boolean {
      if (channel === PROVIDER_GROUP_IPC.CHANGED) {
        if (!ownsGroup()) return false;
        deliverGroup(payload, ownerStamp);
        return true;
      }
      if (!SHARE_ROUTE_CHANNELS.has(channel) || !client()) return false;
      return push.receive(channel, payload, ownerStamp);
    },
    legacyBroadcast(broadcast: ProviderShareBroadcast): ProviderShareBroadcast {
      return (channel, payload) => {
        if (!LEGACY_SHARE_WINDOW_CHANNELS.has(channel) || !client()) {
          broadcast(channel, payload);
          return;
        }
        if (channel === PROVIDER_SHARE_IPC.OPEN_JOIN) push.openJoin(record(payload)?.link);
        else if (channel === PROVIDER_SHARE_IPC.OPEN_MANAGE) push.openManage(record(payload)?.providerId);
      };
    },
    legacyNotify<A extends unknown[], R>(notify: (...args: A) => R): (...args: A) => R | undefined {
      return (...args) => client() ? undefined : notify(...args);
    },
    openManage(providerId: unknown): boolean {
      return client() && push.openManage(providerId);
    },
    issuedLink(command: unknown, result: unknown, owner: unknown): boolean {
      return client() && push.issuedLink(command, result, owner);
    },
  };
}

export type ProviderShareWindowDispatch = ReturnType<typeof createProviderShareWindowDispatch>;
