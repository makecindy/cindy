import type { createHostDeviceLink } from '../device-link.js';
import type { HostProviderShareCommand, wireHostShares } from './provider-share-command.js';
import type { createHostProviderShareGuestCrossRegionLive } from './provider-share-guest-cross-region-live.js';
import { createHostProviderShareLocalPorts, type HostShareLocalPortsSources } from './provider-share-local-ports.js';
import { createHostProviderShareSessionHooks, type HostProviderShareSessionHooksSources } from './provider-share-session-hooks.js';

export const HOST_PROVIDER_SHARE_LOCAL_DOMAIN_NOTES = {
  dormant: 'B14b 本机分享域的休眠装配：把本机端口和分享会话附属端口合成一份，直接交给 wireHostShares。只导出工厂，不被生产模块加载、不注册通道、不起计时器。',
  use: '切换单调用 wireHostShares({ lifecycle, relay, ...domain.share, ... }, { ...domain.inputs, attribution: domain.attribution(...), ... })。lifecycle 与 relay 必须就是传给本工厂的那一份，hold、代次、账号作用域和上线状态因此只有一个来源。remoteManage 交给分组远程管理，session 供提供电脑查询，crossRegion 供分组与执行读取当前会话的跨区实例。',
  crossRegion: '跨区实例由调用方用公共工厂创建，每个分享会话一个；不传就只有同区读取，跨区分享一律拒绝。',
  closing: '停止顺序：先摘通道，再等 wireHostShares 返回的服务 close()，最后 domain.close()。',
} as const;

type WireDeps = Parameters<typeof wireHostShares>[0];
type WireInputs = Parameters<typeof wireHostShares>[1];
type CrossInput = Parameters<NonNullable<WireInputs['cross']>>[0];
type CrossRegion = ReturnType<typeof createHostProviderShareGuestCrossRegionLive>;
type DeviceLink = NonNullable<ReturnType<HostShareLocalPortsSources['deviceLink']>>
  & NonNullable<ReturnType<HostProviderShareSessionHooksSources['deviceLink']>>
  & Pick<ReturnType<typeof createHostDeviceLink>, 'createReceivedCatalogInvoke'>;

export interface HostProviderShareLocalDomainSources
  extends Omit<HostShareLocalPortsSources, 'session' | 'events' | 'held' | 'holdGeneration' | 'sessionHooks' | 'deviceLink'>,
    Omit<HostProviderShareSessionHooksSources, 'session' | 'sameRegionInsights' | 'deviceLink' | 'events'> {
  events: HostProviderShareSessionHooksSources['events'] & NonNullable<ReturnType<HostShareLocalPortsSources['events']>>;
  lifecycle: WireDeps['lifecycle'];
  relay: WireDeps['relay'];
  deviceLink(): DeviceLink | null;
  crossRegion?(input: CrossInput): CrossRegion;
}

export function createHostProviderShareLocalDomain(sources: HostProviderShareLocalDomainSources) {
  const { lifecycle, relay, crossRegion } = sources;
  const hooks = createHostProviderShareSessionHooks<HostProviderShareCommand>({
    ...sources,
    session: { lifecycle, relay },
    sameRegionInsights: () => sources.deviceLink()?.createReceivedCatalogInvoke(undefined, 'insights') ?? null,
  });
  const ports = createHostProviderShareLocalPorts({
    ...sources,
    session: hooks.session,
    events: () => sources.events,
    held: () => lifecycle.lists.isProfileHeld(),
    holdGeneration: () => lifecycle.owned.profileHoldGeneration(),
    sessionHooks: hooks,
  });
  return {
    share: ports.share,
    attribution: ports.attribution,
    inputs: {
      management: ports.management,
      events: hooks.events,
      ...(crossRegion ? { cross: (input: CrossInput) => hooks.openCrossRegion(input, crossRegion) } : {}),
    },
    remoteManage: hooks.remoteManage,
    reads: ports.reads,
    session: hooks.session,
    crossRegion: hooks.crossRegion,
    close(): void {
      hooks.close();
      ports.close();
    },
  };
}

export type HostProviderShareLocalDomain = ReturnType<typeof createHostProviderShareLocalDomain>;
