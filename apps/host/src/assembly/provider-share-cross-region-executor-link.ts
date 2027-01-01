import { createHostCrossRegionInvokePorts } from '../agent/wave4/providerShareCrossRegionInvokeCore.js';
import type { HostCrossRegionLiveCore } from '../agent/wave4/providerShareCrossRegionLiveCore.js';
import { createCrossRegionShareExecutorLink } from '../agent/wave4/providerShareCrossRegionExecutorLinkCore.js';
import type { HostShareExecutorLink } from '../agent/wave4/providerShareExecutorLinkContract.js';

export const HOST_CROSS_REGION_SHARE_EXECUTOR_LINK_NOTES = {
  dormant: '跨区执行电脑发送口休眠装配：不进 hostIpcEntries、不被生产模块导入、不改 device-link.ts / packages/device-link / D6 / D8 / 桌面 / main.ts。',
  noContinuity: '内部独立构造无 wrapContinuity 的 createHostCrossRegionInvokePorts(live)，避免名额申请、释放与对话请求被元数据续接层缓存或重放。',
  contract: '返回 crossRegion(): HostShareExecutorLink | null 与直接链路实例，四个方法与同区同形，不改变 #24948 属主对话口签名。',
} as const;

export interface HostCrossRegionShareExecutorLinkDeps {
  readonly live: HostCrossRegionLiveCore;
  current(): boolean;
  assertWritable(): void;
  ownerScopeKey(): string;
  holdGeneration(): number | undefined;
  isSameRegionShare?(shareId: string): boolean;
  timeoutMs?: number;
  readonly extraChanges?: readonly ((listener: () => void) => () => void)[];
}

export function createHostCrossRegionShareExecutorLink(
  deps: HostCrossRegionShareExecutorLinkDeps,
): { link: HostShareExecutorLink; crossRegion(): HostShareExecutorLink | null } {
  const invokePorts = createHostCrossRegionInvokePorts(deps.live);
  const link = createCrossRegionShareExecutorLink({
    session: deps.live,
    invokePorts,
    current: () => deps.current(),
    assertWritable: () => deps.assertWritable(),
    ownerScopeKey: () => deps.ownerScopeKey(),
    holdGeneration: () => deps.holdGeneration(),
    ...(deps.isSameRegionShare ? { isSameRegionShare: shareId => deps.isSameRegionShare!(shareId) } : {}),
    ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
    ...(deps.extraChanges ? { extraChanges: deps.extraChanges } : {}),
  });
  return {
    link,
    crossRegion() {
      try {
        if (!deps.current()) return null;
        deps.assertWritable();
        return deps.live.activeClientCount() > 0 ? link : null;
      } catch {
        return null;
      }
    },
  };
}
