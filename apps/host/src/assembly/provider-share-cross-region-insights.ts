import type { ProviderShareGuestInvoke } from '../../../desktop/src/main/device-link/providerShareGuestReadCore.js';
import {
  createCrossRegionShareInsightsInvoke,
  createRoutedShareInsightsInvoke,
  type CrossRegionShareInsightsPort,
  type RoutedShareInsightsInvokePorts,
} from '../agent/wave4/providerShareCrossRegionInsightsCore.js';
import { createHostCrossRegionInvokePorts } from '../agent/wave4/providerShareCrossRegionInvokeCore.js';
import type { HostCrossRegionLiveCore } from '../agent/wave4/providerShareCrossRegionLiveCore.js';

export const HOST_CROSS_REGION_SHARE_INSIGHTS_NOTES = {
  dormant: '跨区分享额度与用量出站休眠装配：不进 hostIpcEntries、不被生产模块加载、不改 main.ts / device-link.ts / 桌面；切换单注入到 guestRead.invokeShare。',
  noContinuity: '内部独立构造无 wrapContinuity 的 createHostCrossRegionInvokePorts(live)，复用已有跨区长连接与凭据/撤权复核，不另建链路、不缓存或重放额度请求。',
  routing: '按桌面 index.ts:4115 口径在调用开始时一次性按归属分流：跨区分享走跨区长连接且失败不回落同区，同区分享走同区受控读取口。',
} as const;

export interface HostCrossRegionShareInsightsDeps {
  readonly live: HostCrossRegionLiveCore;
  current(): boolean;
  assertWritable(): void;
  ownerScopeKey(): string;
  holdGeneration(): number | undefined;
  isSameRegionShare(shareId: string): boolean;
  timeoutMs?: number;
  readonly extraChanges?: readonly ((listener: () => void) => () => void)[];
}

export function createHostCrossRegionShareInsightsInvoke(deps: HostCrossRegionShareInsightsDeps) {
  const invokePorts = createHostCrossRegionInvokePorts(deps.live);
  const isSameRegionShare = (shareId: string) => deps.isSameRegionShare(shareId);
  const port = createCrossRegionShareInsightsInvoke({
    session: deps.live,
    invokePorts,
    current: () => deps.current(),
    assertWritable: () => deps.assertWritable(),
    ownerScopeKey: () => deps.ownerScopeKey(),
    holdGeneration: () => deps.holdGeneration(),
    isSameRegionShare,
    ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
    ...(deps.extraChanges ? { extraChanges: deps.extraChanges } : {}),
  });

  function activePort(): CrossRegionShareInsightsPort | null {
    try {
      if (!deps.current()) return null;
      deps.assertWritable();
      return deps.live.activeClientCount() > 0 ? port : null;
    } catch {
      return null;
    }
  }

  return {
    port,
    activePort,
    isCrossRegionShare: (shareId: string) => port.isCrossRegionShare(shareId),
    invoke: port.invoke,
    routed: (sameRegion: () => ProviderShareGuestInvoke | null): ProviderShareGuestInvoke =>
      createRoutedShareInsightsInvoke({
        crossRegion: () => port,
        sameRegion,
        isSameRegionShare,
        assertWritable: () => deps.assertWritable(),
      }),
  };
}

export {
  createRoutedShareInsightsInvoke,
  type CrossRegionShareInsightsPort,
  type RoutedShareInsightsInvokePorts,
};
